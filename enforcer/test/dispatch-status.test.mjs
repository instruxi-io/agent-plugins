// `node --test test/dispatch-status.test.mjs`: `enforcer dispatch status` and `status --json` against a stub graph server.
// One plan with every state a person must act on at once (Graph Watch's "fixture" plan): a gate ready to decide, a gate
// held by its decision, a step that failed three times, a step over its cap while still running, and a gate waiting on a
// running step. Four things need a person, and every number the status prints must say four. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GRAPH = 'g1';
const lease = new Date(Date.now() + 5 * 60000).toISOString();

const plan = () => [
  { id: 'n-prep', key: 'prep', type: 'task', status: 'done', title: 'Prepare' },
  { id: 'n-ship', key: 'ship_gate', type: 'gate', status: 'active', title: 'Ship it?', data: { options: ['ship', 'hold'], proceed: ['ship'] } },
  { id: 'n-hold', key: 'hold_gate', type: 'gate', status: 'blocked', title: 'Budget ok?', data: { options: ['yes', 'no'], proceed: ['yes'] } },
  { id: 'n-after', key: 'after_hold', type: 'task', status: 'active', title: 'Spend it' },
  { id: 'n-flaky', key: 'flaky', type: 'task', status: 'needs_review', title: 'Flaky step' },
  { id: 'n-capped', key: 'capped', type: 'task', status: 'running', title: 'Long step', lease_expires_at: lease },
  { id: 'n-later', key: 'later', type: 'gate', status: 'active', title: 'Later gate' },
  { id: 'n-work', key: 'work', type: 'task', status: 'running', title: 'Running step', lease_expires_at: lease },
];

/** What Graph Watch Lite answers: rows list their actions, the frontier carries `held`. */
const liteShaped = () => ({
  nodes: plan(),
  frontier: ['ship_gate'],
  held: [
    { node_id: 'n-hold', key: 'hold_gate', why: 'gate_held' },
    { node_id: 'n-flaky', key: 'flaky', why: 'needs_review' },
    { node_id: 'n-capped', key: 'capped', why: 'over_cap' },
  ],
  review: [
    {
      id: 'rejections_exhausted:n-flaky:1',
      kind: 'rejections_exhausted',
      node_id: 'n-flaky',
      node_key: 'flaky',
      actions: ['retry'],
      reason: 'the node is in needs_review; attempt 3 failed',
    },
    {
      id: 'node_over_cap:run-9',
      kind: 'node_over_cap',
      node_id: 'n-capped',
      node_key: 'capped',
      actions: ['continue', 'split'],
      reason: 'over cap: max_turns 1 exceeded: 2 turns; attempt 1 is stopped until you answer',
      over_cap: { reason: 'max_turns 1 exceeded: 2 turns', caps: { max_turns: 1 }, run_id: 'run-9', run_status: 'running' },
    },
  ],
  runs: {},
});

/** What the hosted service answers before it sends `held` and `actions`: the kind's table and the decided run decide. */
const hostedShaped = () => {
  const m = liteShaped();
  return {
    ...m,
    held: undefined,
    review: m.review.map(({ actions, node_key, ...row }) => row), // no actions, no node key: the node id names the step
    runs: { 'n-hold': [{ id: 'r1', attempt: 1, epoch: 1, status: 'succeeded', data: { decided: true, proceed: false }, evidence: [{ decision: 'no' }] }] },
  };
};

const FLAKY_TITLE = '"Flaky step" is stopped until a person answers. Try it again, or approve the work?';
const FLAKY_REASON = 'the node is in needs_review; attempt 3 failed; 0 of 3 rejections, 3 of 3 failed reports this epoch';
const CAPPED_TITLE = '"Long step" went over its cap. Raise the cap and let it continue, or stop here?';
const CAPPED_REASON = 'over cap: max_turns 1 exceeded: 2 turns; attempt 1 is stopped until you answer';

/**
 * What the hosted service answers from enforcer-graph e3ffde1 (the spec the plugin pins): every review row lists the `actions`
 * that resolve it now, a `title` (the question a person is asked) and a `reason` (why it is open), and the frontier carries `held`.
 */
const hostedNowShaped = () => ({
  ...liteShaped(),
  review: [
    {
      id: 'rejections_exhausted:n-flaky:1',
      kind: 'rejections_exhausted',
      graph_id: GRAPH,
      node_id: 'n-flaky',
      node_key: 'flaky',
      created_at: '2026-12-21T17:08:58.697Z',
      actions: ['retry'],
      title: FLAKY_TITLE,
      reason: FLAKY_REASON,
    },
    {
      id: 'node_over_cap:run-9',
      kind: 'node_over_cap',
      graph_id: GRAPH,
      node_id: 'n-capped',
      node_key: 'capped',
      created_at: '2026-12-21T17:08:58.826Z',
      actions: ['continue', 'split'],
      title: CAPPED_TITLE,
      reason: CAPPED_REASON,
      over_cap: { reason: 'max_turns 1 exceeded: 2 turns', caps: { max_turns: 1 }, run_id: 'run-9', run_status: 'running' },
    },
  ],
});

/** A stub graph server on a free port; `m` is read on every request, so a test can change it. */
async function serve(m) {
  const srv = http.createServer((req, res) => {
    const send = (c, b) => {
      res.writeHead(c, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (req.headers['x-api-key'] !== 'good') return send(401, {});
    // the graph list: a server without work counts (Graph Watch Lite) refuses the includes, and is read plainly
    if (req.url.startsWith('/graphs?')) {
      if (req.url.includes('include=')) return send(400, { error: 'bad_query' });
      return send(200, { data: [{ id: GRAPH, name: 'Client fixture', slug: 'client-fixture', lifecycle: 'terminal' }] });
    }
    const rm = /^\/graphs\/g1\/nodes\/([^/?]+)\/runs/.exec(req.url);
    if (rm) return m.runs?.[rm[1]] ? send(200, { data: m.runs[rm[1]] }) : send(404, {});
    if (req.url.startsWith('/graphs/g1/nodes')) return send(200, { data: m.nodes, meta: { total: m.nodes.length } });
    if (req.url.startsWith('/graphs/g1/review')) return m.review ? send(200, { data: m.review }) : send(404, {});
    if (req.url.startsWith('/graphs/g1/frontier'))
      return m.frontier
        ? send(200, { data: m.nodes.filter((n) => m.frontier.includes(n.key)), ...(m.held !== undefined ? { held: m.held } : {}) })
        : send(404, {});
    send(404, {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

const cfg = mkdtempSync(join(tmpdir(), 'dispatch-status-'));
mkdirSync(join(cfg, 'dispatch', GRAPH), { recursive: true });
writeFileSync(join(cfg, 'dispatch', GRAPH, 'dispatcher.log'), 'first\nlast words\n');

const run = (url, args) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [join(ROOT, 'bin/enforcer'), 'dispatch', ...args], {
      env: { ...process.env, ENFORCER_CONFIG_HOME: cfg, ENFORCER_HOME: join(cfg, 'home'), GRAPH_BASE_URL: url, GRAPH_API_KEY: 'good' },
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });

const status = (url) => run(url, ['status', GRAPH]);
const statusJson = async (url) => {
  const r = await run(url, ['status', GRAPH, '--json']);
  assert.equal(r.code, 0, r.out);
  return JSON.parse(r.out);
};
/** The number in each of the lines other tools read. */
const counts = (out) => {
  const n = (re) => Number(re.exec(out)?.[1] ?? 0);
  return {
    needsYou: n(/^needs you: (\d+)$/m),
    nodesLine: n(/^nodes: .* (\d+) needs you$/m),
    review: n(/^review items \((\d+)\):/m),
    gates: n(/^gates open \((\d+)\):/m),
    held: n(/^gates held by a decision \((\d+)\):/m),
    other: n(/^held for a person \((\d+)\):/m),
    waiting: n(/^gates waiting on earlier nodes \((\d+)\):/m),
  };
};
const sections = (c) => c.review + c.gates + c.held + c.other;

test('the nodes line counts cancelled steps only when there are any', async () => {
  const m = liteShaped();
  const s = await serve(m);
  try {
    assert.match((await status(s.url)).out, /^nodes: 1 done, 7 open, /m);
    m.nodes.push({ id: 'n-closed', key: 'closed', type: 'task', status: 'cancelled', title: 'Not taken' });
    const r = await status(s.url);
    assert.match(r.out, /^nodes: 1 done, 1 cancelled, 7 open, /m, r.out);
  } finally {
    s.close();
  }
});

for (const [label, shape] of [
  ['Graph Watch Lite (rows list their actions, the frontier says what is held)', liteShaped],
  ['the hosted service before held and actions (the kind and the decided run decide)', hostedShaped],
]) {
  test(`status says needs you: 4 and lists four, on ${label}`, async () => {
    const s = await serve(shape());
    try {
      const r = await status(s.url);
      assert.equal(r.code, 0, r.out);
      const c = counts(r.out);
      assert.deepEqual(c, { needsYou: 4, nodesLine: 4, review: 2, gates: 1, held: 1, other: 0, waiting: 1 }, r.out);
      assert.equal(sections(c), c.needsYou, 'every number is the length of the one list');
      // the four, each with the command that answers it
      assert.match(r.out, /^  ship_gate: Ship it\?\n    answer: ! graphwatch decide g1 ship_gate ship\|hold --note "<why>"$/m);
      assert.match(r.out, /^  hold_gate: Budget ok\?[^\n]*\n    answer: ! graphwatch decide g1 hold_gate yes\|no --note "<why>"$/m);
      assert.match(r.out, /^  flaky: [^\n]*\n    answer: ! graphwatch resolve g1 rejections_exhausted:n-flaky:1 (retry|retry\|approve) --note "<why>"$/m);
      // an over-cap step is answered by raising its cap or splitting it: `continue` alone is refused by both servers
      assert.match(
        r.out,
        /^  capped: [^\n]*max_turns 1 exceeded[^\n]*\n    answer: ! graphwatch resolve g1 node_over_cap:run-9 continue --max-turns <n>\|split --note "<why>"$/m,
      );
      assert.match(r.out, /^gates waiting on earlier nodes \(1\): later$/m);
      assert.match(r.out, /^last line: last words$/m);
    } finally {
      s.close();
    }
  });
}

test('dispatch list --json says needs_you: 4 for the fixture while steps run, the same number status prints', async () => {
  const s = await serve(liteShaped());
  try {
    const listed = await run(s.url, ['list', '--json']);
    assert.equal(listed.code, 0, listed.out);
    const rows = JSON.parse(listed.out);
    assert.equal(rows.length, 1, listed.out);
    // two steps are running, so the row's state is running; the count is still the one list's, not the step statuses' (2)
    assert.equal(rows[0].state, 'running');
    assert.equal(rows[0].needs_you, 4);
    assert.equal(rows[0].needs_you, (await statusJson(s.url)).nodes.needs_you, 'the list and the status count the same list');
  } finally {
    s.close();
  }
});

test('the hosted shape names the held gate by its decision, from the run', async () => {
  const s = await serve(hostedShaped());
  try {
    const r = await status(s.url);
    assert.match(r.out, /^  hold_gate: Budget ok\? \(decided "no"\)$/m, r.out);
  } finally {
    s.close();
  }
});

test('status --json carries the same four, each with kind, ref, item id, why, actions and the exact answer command', async () => {
  const s = await serve(liteShaped());
  try {
    const text = await status(s.url);
    const j = await statusJson(s.url);
    assert.deepEqual(Object.keys(j), ['dispatcher', 'workers', 'nodes', 'needs_you', 'gates_waiting', 'stranded', 'last_line']);
    assert.equal(j.needs_you.length, 4);
    assert.equal(j.nodes.needs_you, 4);
    assert.equal(j.nodes.needs_you, counts(text.out).needsYou, 'the text and the JSON count the same list');
    assert.deepEqual(j.needs_you.map((i) => [i.kind, i.ref]).sort(), [
      ['gate', 'hold_gate'],
      ['gate', 'ship_gate'],
      ['review', 'capped'],
      ['review', 'flaky'],
    ]);
    const by = Object.fromEntries(j.needs_you.map((i) => [i.ref, i]));
    assert.deepEqual(by.ship_gate.actions, ['ship', 'hold']);
    assert.equal(by.ship_gate.answer, 'graphwatch decide g1 ship_gate ship|hold --note "<why>"');
    assert.equal(by.ship_gate.item, null, 'a gate has no review item');
    assert.equal(by.hold_gate.held, true);
    assert.equal(by.hold_gate.answer, 'graphwatch decide g1 hold_gate yes|no --note "<why>"');
    assert.equal(by.flaky.item, 'rejections_exhausted:n-flaky:1');
    assert.equal(by.flaky.review_kind, 'rejections_exhausted');
    assert.deepEqual(by.flaky.actions, ['retry']);
    assert.equal(by.capped.item, 'node_over_cap:run-9');
    assert.deepEqual(by.capped.actions, ['continue', 'split']);
    assert.equal(by.capped.answer, 'graphwatch resolve g1 node_over_cap:run-9 continue --max-turns <n>|split --note "<why>"');
    for (const i of j.needs_you) {
      assert.ok(i.why && i.id, `${i.ref} says why and has an id`);
      assert.ok(text.out.includes(`! ${i.answer}`), `the text prints the command the JSON holds for ${i.ref}`);
    }
    assert.deepEqual(j.gates_waiting, [{ key: 'later', title: 'Later gate' }]);
    assert.equal(j.dispatcher.running, false);
    assert.deepEqual(
      j.workers.map((w) => w.key),
      ['capped', 'work'],
    );
    assert.deepEqual(Object.keys(j.stranded), ['stranded', 'orphaned', 'quiet', 'gate_runs']);
    assert.equal(j.last_line, 'last words');
  } finally {
    s.close();
  }
});

test('a held entry no row covers is one item: held, with no action here', async () => {
  const m = liteShaped();
  m.review = m.review.filter((r) => r.node_key !== 'capped'); // the over-cap row is gone but the server still holds the step
  const s = await serve(m);
  try {
    const r = await status(s.url);
    const c = counts(r.out);
    assert.equal(c.needsYou, 4);
    assert.equal(c.other, 1);
    assert.equal(sections(c), c.needsYou);
    assert.match(r.out, /^  capped: held for a person \(over_cap\)\n    look in the app, or with: ! graphwatch inbox g1$/m, r.out);
    const j = await statusJson(s.url);
    const held = j.needs_you.find((i) => i.kind === 'held');
    assert.equal(held.ref, 'capped');
    assert.deepEqual(held.actions, []);
    assert.equal(held.answer, 'graphwatch inbox g1');
  } finally {
    s.close();
  }
});

test('a step that is only verifying is not counted when the queue was read and has no row for it', async () => {
  const m = liteShaped();
  m.nodes.push({ id: 'n-judged', key: 'judged', type: 'task', status: 'verifying', title: 'Being judged' });
  const s = await serve(m);
  try {
    assert.equal(counts((await status(s.url)).out).needsYou, 4, 'the judge is working; nobody is asked');
  } finally {
    s.close();
  }
});

test('an unreadable review queue is worked out from the steps, and says so', async () => {
  const m = liteShaped();
  m.review = null; // 404
  const s = await serve(m);
  try {
    const r = await status(s.url);
    const c = counts(r.out);
    // ship_gate, hold_gate, the step in needs_review (from its status; the frontier's held entry for it adds nothing) and
    // the over-cap step, which no status shows but the frontier holds: four, as with the queue
    assert.equal(c.needsYou, 4);
    assert.equal(c.review, 1);
    assert.equal(c.other, 1);
    assert.equal(sections(c), c.needsYou);
    assert.match(r.out, /the review queue could not be read/);
    const j = await statusJson(s.url);
    assert.deepEqual(
      j.needs_you.filter((i) => i.local).map((i) => i.ref),
      ['flaky'],
    );
  } finally {
    s.close();
  }
});

test('an over-cap row that went over its dollar cap is answered with --max-usd', async () => {
  const m = liteShaped();
  const row = m.review.find((r) => r.kind === 'node_over_cap');
  row.reason = 'over cap: max_usd 0.5 exceeded';
  row.over_cap = { reason: 'max_usd 0.5 exceeded: 0.61', caps: { max_usd: 0.5 } };
  const s = await serve(m);
  try {
    assert.match((await status(s.url)).out, / node_over_cap:run-9 continue --max-usd <usd>\|split --note/);
  } finally {
    s.close();
  }
});

test('an epoch over the graph budget is answered with a raised token budget or a dismissal', async () => {
  const m = liteShaped();
  m.review.push({
    id: 'graph_over_budget:g1:1',
    kind: 'graph_over_budget',
    node_key: 'g1',
    actions: ['continue', 'dismiss'],
    reason: 'epoch 1 used 90000 tokens of a 50000 budget; no agent claims until you answer',
  });
  const s = await serve(m);
  try {
    const r = await status(s.url);
    assert.equal(counts(r.out).needsYou, 5);
    assert.match(r.out, /^    answer: ! graphwatch resolve g1 graph_over_budget:g1:1 continue --token-budget <n>\|dismiss --note "<why>"$/m, r.out);
    const row = (await statusJson(s.url)).needs_you.find((i) => i.review_kind === 'graph_over_budget');
    assert.deepEqual(row.actions, ['continue', 'dismiss']);
    assert.equal(row.answer, 'graphwatch resolve g1 graph_over_budget:g1:1 continue --token-budget <n>|dismiss --note "<why>"');
    // the hosted queue lists no actions on a row: the kind's table answers it
    delete m.review.at(-1).actions;
    assert.match((await status(s.url)).out, / graph_over_budget:g1:1 continue --token-budget <n>\|dismiss --note/);
  } finally {
    s.close();
  }
});

test('a gate the frontier holds is a gate to decide in any status the servers take a decision in, not one waiting', async () => {
  for (const st of ['pending', 'ready', 'failed', 'needs_review']) {
    const m = liteShaped();
    m.nodes.push({ id: 'n-pg', key: 'pg', type: 'gate', status: st, title: `${st} gate`, data: { options: ['go', 'stop'] } });
    m.frontier = ['ship_gate', 'pg'];
    const s = await serve(m);
    try {
      const r = await status(s.url);
      const c = counts(r.out);
      assert.equal(c.needsYou, 5, `${st}: ${r.out}`);
      assert.equal(c.gates, 2, st);
      assert.equal(c.waiting, 1, `${st}: only the gate behind an undone step still waits`);
      assert.match(r.out, /^  pg: [^\n]*\n    answer: ! graphwatch decide g1 pg go\|stop --note "<why>"$/m, `${st}: ${r.out}`);
      assert.match(r.out, /^gates waiting on earlier nodes \(1\): later$/m);
      assert.equal((await statusJson(s.url)).needs_you.length, 5);
    } finally {
      s.close();
    }
  }
});

test('a failed step nothing will retry is said, and is not counted as something a person answers', async () => {
  const m = liteShaped();
  m.nodes.push({ id: 'n-dead', key: 'dead', type: 'task', status: 'failed', title: 'Gave up' });
  const s = await serve(m);
  try {
    const r = await status(s.url);
    assert.equal(counts(r.out).needsYou, 4);
    assert.match(r.out, /^failed, not waiting on a retry \(1;[^)]*\): dead$/m);
    assert.deepEqual((await statusJson(s.url)).nodes.failed, ['dead']);
    // one that the server will retry is waiting on the clock, not failed for good
    m.nodes.find((n) => n.key === 'dead').not_before = new Date(Date.now() + 3600000).toISOString();
    const again = await status(s.url);
    assert.doesNotMatch(again.out, /not waiting on a retry/);
    assert.match(again.out, /^retrying dead at /m);
  } finally {
    s.close();
  }
});

test('nothing needs a person: needs you: 0 and every section says none', async () => {
  const s = await serve({ nodes: [{ id: 'a', key: 'a', type: 'task', status: 'ready' }], frontier: ['a'], held: [], review: [] });
  try {
    const r = await status(s.url);
    assert.deepEqual(counts(r.out), { needsYou: 0, nodesLine: 0, review: 0, gates: 0, held: 0, other: 0, waiting: 0 });
    assert.match(r.out, /^review items \(0\):\n  none\ngates open \(0\):\n  none\n/m);
    assert.deepEqual((await statusJson(s.url)).needs_you, []);
  } finally {
    s.close();
  }
});

test('status --json with no graph lists the running dispatchers as JSON', async () => {
  const r = await run('http://127.0.0.1:9', ['status', '--json']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(r.out), []);
});

test("a hosted row with actions, title and reason is shown with them: the question, the reason, and the row's own answer", async () => {
  const s = await serve(hostedNowShaped());
  try {
    const r = await status(s.url);
    assert.equal(r.code, 0, r.out);
    const c = counts(r.out);
    assert.deepEqual(c, { needsYou: 4, nodesLine: 4, review: 2, gates: 1, held: 1, other: 0, waiting: 1 }, r.out);
    assert.equal(sections(c), c.needsYou);
    // the row's title is what is asked, its reason is why, and the command is the row's actions (retry alone: the table says retry|approve)
    assert.ok(
      r.out.includes(
        `  flaky: ${FLAKY_TITLE}\n    reason: ${FLAKY_REASON}\n    answer: ! graphwatch resolve g1 rejections_exhausted:n-flaky:1 retry --note "<why>"\n`,
      ),
      r.out,
    );
    assert.ok(
      r.out.includes(
        `  capped: ${CAPPED_TITLE}\n    reason: ${CAPPED_REASON}\n    answer: ! graphwatch resolve g1 node_over_cap:run-9 continue --max-turns <n>|split --note "<why>"\n`,
      ),
      r.out,
    );
    const by = Object.fromEntries((await statusJson(s.url)).needs_you.map((i) => [i.ref, i]));
    assert.deepEqual([by.flaky.title, by.flaky.reason, by.flaky.actions], [FLAKY_TITLE, FLAKY_REASON, ['retry']]);
    assert.deepEqual([by.capped.title, by.capped.reason, by.capped.actions], [CAPPED_TITLE, CAPPED_REASON, ['continue', 'split']]);
    assert.deepEqual([by.ship_gate.title, by.ship_gate.reason], [null, null], 'a gate has no row words');
  } finally {
    s.close();
  }
});

test("a row's own actions beat the kind's table; a row that sends none falls back to it", async () => {
  const m = hostedNowShaped();
  m.nodes.push({ id: 'n-judged', key: 'judged', type: 'task', status: 'verifying', title: 'Being judged' });
  // the run holds its node: accept is not offered (the table for this kind lists it first)
  m.review.push({
    id: 'verdict_unverified:run-4',
    kind: 'verdict_unverified',
    graph_id: GRAPH,
    node_id: 'n-judged',
    node_key: 'judged',
    actions: ['rejudge', 'approve', 'reject'],
  });
  const s = await serve(m);
  try {
    const r = await status(s.url);
    assert.equal(counts(r.out).needsYou, 5, r.out);
    assert.match(
      r.out,
      /^  judged: verdict_unverified\n    answer: ! graphwatch resolve g1 verdict_unverified:run-4 rejudge\|approve\|reject --note "<why>"$/m,
      r.out,
    );
    // the same row with no list at all (the hosted service before the change): the table, which still lists accept
    delete m.review.at(-1).actions;
    assert.match((await status(s.url)).out, /^    answer: ! graphwatch resolve g1 verdict_unverified:run-4 accept\|rejudge\|approve\|reject --note "<why>"$/m);
  } finally {
    s.close();
  }
});

test('a row whose list of actions is empty is counted and has no command the server would refuse', async () => {
  const m = hostedNowShaped();
  m.review.find((r) => r.kind === 'rejections_exhausted').actions = [];
  const s = await serve(m);
  try {
    const r = await status(s.url);
    assert.equal(counts(r.out).needsYou, 4, 'it still needs a person');
    assert.ok(
      r.out.includes(
        `  flaky: ${FLAKY_TITLE}\n    reason: ${FLAKY_REASON}\n    no action answers it as it stands; look in the app, or with: ! graphwatch inbox g1\n`,
      ),
      r.out,
    );
    assert.doesNotMatch(r.out, /resolve g1 rejections_exhausted/);
    const row = (await statusJson(s.url)).needs_you.find((i) => i.ref === 'flaky');
    assert.deepEqual([row.actions, row.answer], [[], 'graphwatch inbox g1']);
  } finally {
    s.close();
  }
});
