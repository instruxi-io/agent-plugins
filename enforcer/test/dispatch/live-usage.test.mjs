// `node --test test/dispatch/live-usage.test.mjs`: a claude worker's run usage (turns, tokens, cost_usd) is read from
// its stream while it runs and posted on the run's heartbeat, so the graph's node_caps fire; an over_cap answer stops
// the worker. A fake graph server (fetch stub) and a fake claude binary: no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamMeter, claudeRunUsage } from '../../src/dispatch/live-usage.mjs';
import { API } from '../../src/dispatch/api.mjs';
import { Dispatcher, defaultArgs } from '../../src/dispatch/run.mjs';
import { transcriptUsage, typedUsage } from '../../src/graph/hooks/common.mjs';

const FIX = (n) => fileURLToPath(new URL(`../fixtures/${n}`, import.meta.url));
const RUN = '0f6c2a1e-6b7d-4c3e-9a8b-1d2e3f4a5b6c';
const tmp = () => mkdtempSync(join(tmpdir(), 'lu-'));
const MODEL = 'claude-sonnet-5-5';

// ---- the stream as Claude Code writes it: one line per content block, a message id shared by its blocks
const claim = () => [
  { type: 'system', subtype: 'init', session_id: 's-1', model: MODEL },
  {
    type: 'assistant',
    message: {
      id: 'msg_claim',
      model: MODEL,
      content: [{ type: 'tool_use', id: 't-claim', name: 'mcp__enforcer__graph_next_work', input: {} }],
      usage: { input_tokens: 5, output_tokens: 9 },
    },
  },
  {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't-claim', content: [{ type: 'text', text: JSON.stringify({ run: { run_id: RUN } }) }] }] },
  },
];
const turn = (i, usage = { input_tokens: 10, output_tokens: 400, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 }) => [
  { type: 'assistant', message: { id: `msg_${i}`, model: MODEL, content: [{ type: 'thinking', thinking: 'x' }], usage } },
  {
    type: 'assistant',
    message: { id: `msg_${i}`, model: MODEL, content: [{ type: 'tool_use', id: `t-${i}`, name: 'Bash', input: { command: 'true' } }], usage },
  },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t-${i}`, content: 'ok' }] } },
];
const lines = (evs) => evs.map((e) => JSON.stringify(e)).join('\n') + '\n';

test('meter: turns count the responses after the claim, each once, whatever blocks it was written in', () => {
  const p = join(tmp(), 's.jsonl');
  writeFileSync(p, lines([...claim(), ...turn(1), ...turn(2), ...turn(3)]));
  const m = new StreamMeter(p).poll();
  assert.equal(m.runId, RUN);
  assert.equal(m.turns, 3);
  const u = m.usage();
  assert.equal(u.turns, 3);
  assert.equal(u.model, MODEL);
  assert.deepEqual(
    [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens],
    [30, 3000, 300, 1200],
    'the claiming response is not counted',
  );
  // Sonnet 5.5 (lib/governor/core/policy.mjs): $2 in, $10 out, cache read $0.10, a cache write 1.25x input
  const want = (30 * 2 + 1200 * 10 + 3000 * 0.1 + 300 * 2 * 1.25) / 1e6;
  assert.ok(Math.abs(u.cost_usd - want) < 1e-6, `${u.cost_usd} vs ${want}`);
  assert.equal(u.source, 'reported');
});

test('meter: reads forward only, a half-written line waits, and a second claim starts the count again', () => {
  const p = join(tmp(), 's.jsonl');
  writeFileSync(p, lines(claim()));
  const m = new StreamMeter(p);
  assert.equal(m.poll().usage(), null, 'claimed, no turn yet');
  const t1 = lines(turn(1));
  appendFileSync(p, t1.slice(0, 40));
  assert.equal(m.poll().turns, 0, 'half a line is not read');
  appendFileSync(p, t1.slice(40));
  assert.equal(m.poll().turns, 1);
  appendFileSync(p, lines([...turn(2), ...turn(3)]));
  assert.equal(m.poll().turns, 3);
  const RUN2 = '1f6c2a1e-6b7d-4c3e-9a8b-1d2e3f4a5b6c';
  const again = claim().slice(1);
  again[1].message.content[0].content[0].text = JSON.stringify({ run: { run_id: RUN2 } });
  appendFileSync(p, lines([...again, ...turn(4)]));
  m.poll();
  assert.equal(m.runId, RUN2);
  assert.equal(m.turns, 1);
});

test('meter: no cost_usd on an endpoint route (a self-hosted model has no price); no model is no body', () => {
  const p = join(tmp(), 's.jsonl');
  writeFileSync(p, lines([...claim(), ...turn(1)]));
  const u = new StreamMeter(p).poll().usage({ endpoint: true });
  assert.equal(u.turns, 1);
  assert.ok(!('cost_usd' in u));
  const q = join(tmp(), 's.jsonl');
  const bare = turn(1).map((e) => (e.message?.model ? { ...e, message: { ...e.message, model: undefined } } : e));
  writeFileSync(q, lines([...claim(), ...bare]));
  assert.equal(new StreamMeter(q).poll().usage(), null);
  assert.equal(new StreamMeter(q).poll().usage({ model: 'qwen3.8' }).model, 'qwen3.8');
});

test('meter: the recorded claude e2e stream (11 turns after its claim, reported)', () => {
  const m = new StreamMeter(FIX('dispatch/claude-e2e.jsonl')).poll();
  assert.equal(m.runId, '5a1c33f4-e7bd-4f6b-8b52-2ce6a3c92754');
  assert.equal(m.turns, 11);
  assert.equal(m.reported, true);
  const u = claudeRunUsage(FIX('dispatch/claude-e2e.jsonl'));
  assert.equal(u.turns, 11);
  assert.equal(typeof u.cost_usd, 'number');
  assert.ok(u.cost_usd > 0);
});

test('the heartbeat hook sends turns and cost_usd, counted as the dispatcher counts them', () => {
  // a transcript holds the same messages as the stream, with timestamps: the hook counts from the claim time
  const p = join(tmp(), 't.jsonl');
  const at = (i) => `2026-12-17T10:00:${String(10 + i).padStart(2, '0')}.000Z`;
  const rows = [...turn(1), ...turn(2)].filter((e) => e.type === 'assistant').map((e, i) => ({ ...e, timestamp: at(i) }));
  rows.unshift({ ...claim()[1], timestamp: '2026-12-17T10:00:00.000Z' });
  writeFileSync(p, lines(rows));
  const typed = typedUsage(transcriptUsage(p, '2026-12-17T10:00:05.000Z', {}));
  const s = join(tmp(), 's.jsonl');
  writeFileSync(s, lines([...claim(), ...turn(1), ...turn(2)]));
  assert.deepEqual(typed, new StreamMeter(s).poll().usage());
  assert.equal(typed.turns, 2);
  // a self-hosted endpoint in the worker's environment: no price
  assert.ok(!('cost_usd' in typedUsage(transcriptUsage(p, null, { ANTHROPIC_BASE_URL: 'http://spark:8000' }))));
  assert.ok('cost_usd' in typedUsage(transcriptUsage(p, null, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })));
});

// ---- end to end: a fake graph server holding node_caps {max_turns: 3}, a fake claude worker that keeps working

/** A graph server as both servers behave (hosted over_cap.go, Lite rule 16): a heartbeat's usage is the running total; past max_turns the answer is over_cap. */
function fakeGraph(maxTurns) {
  const s = { heartbeats: [], usagePosts: [], overCap: null };
  s.fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    let out = { data: init.method === 'GET' && !/\/graphs\/g$/.test(path) ? [] : {} };
    if (init.method === 'POST' && path.endsWith(`/runs/${RUN}/heartbeat`)) {
      s.heartbeats.push({ path, headers: init.headers, body });
      const t = body.usage?.turns;
      if (!s.overCap && typeof t === 'number' && t > maxTurns) s.overCap = `max_turns ${maxTurns} exceeded: ${t} turns`;
      out = { data: { state: s.overCap ? 'over_cap' : 'ok', run_id: RUN }, ...(s.overCap ? { over_cap: s.overCap } : {}) };
    } else if (init.method === 'POST' && path.endsWith(`/runs/${RUN}/usage`)) s.usagePosts.push(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return s;
}

/** A claude stand-in: claims RUN, then one turn every 60 ms, 40 of them, then a result. Never reports. */
function fakeClaude(dir) {
  const f = join(dir, 'fake-claude.mjs');
  const head = lines(claim());
  const turns = Array.from({ length: 40 }, (_, i) => lines(turn(i + 1)));
  writeFileSync(
    f,
    `#!${process.execPath}
const head = ${JSON.stringify(head)};
const turns = ${JSON.stringify(turns)};
process.stdout.write(head);
let i = 0;
const t = setInterval(() => {
  if (i === turns.length) { clearInterval(t); process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 41 }) + '\\n'); return; }
  process.stdout.write(turns[i++]);
}, 60);
`,
  );
  chmodSync(f, 0o755);
  return f;
}

test('end to end: the reported turns pass the cap, the heartbeat answers over_cap, and the worker is stopped', async () => {
  const state = tmp();
  const server = fakeGraph(3);
  const api = new API('http://graph.test/api/v1/graph', { headers: async () => ({}), fetchImpl: server.fetchImpl, retries: 0 });
  const args = defaultArgs({
    graph: 'g',
    stateDir: state,
    stopFile: join(state, 'STOP'),
    repoRoot: join(state, 'none'),
    agentBin: fakeClaude(state),
    model: MODEL,
    usageEvery: 0, // every new turn
    killGrace: 2,
    agentKey: 'ag_WORKERKEY0123456789',
  });
  const out = [];
  const d = new Dispatcher(api, args, () => {}, { call: undefined });
  d.say = (m) => out.push(m);
  d.drainLane = async () => {};
  mkdirSync(d.logs, { recursive: true });
  await d.launch({ key: 'k', id: 'id-k', type: 'task', title: 't', data: {} }, {});
  const w = d.workers.get('k');
  assert.ok(w, out.join('\n'));
  for (let i = 0; i < 300 && !w.hbStop; i++) {
    await d.usageTick();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(w.hbStop?.state, 'over_cap', out.join('\n'));
  for (let i = 0; i < 200 && w.proc.returncode == null && !w.proc.exited; i++) await new Promise((r) => setTimeout(r, 20));
  for (let i = 0; i < 200 && d.workers.size; i++) {
    await d.reap();
    await new Promise((r) => setTimeout(r, 20));
  }
  const turns = server.heartbeats.map((h) => h.body.usage.turns);
  assert.ok(turns.length >= 1);
  assert.deepEqual(
    turns,
    [...turns].sort((a, b) => a - b),
    'running totals only grow',
  );
  // one post past the cap (4 turns, or more when two turns landed between two ticks), and none after it
  assert.ok(turns.at(-1) > 3, `${turns}`);
  assert.equal(turns.filter((t) => t > 3).length, 1, `the post that passed the cap was the last: ${turns}`);
  for (const h of server.heartbeats) {
    assert.equal(h.headers['X-API-Key'], 'ag_WORKERKEY0123456789', "posted as the run's claimant, the worker's credential");
    assert.equal(h.body.usage.model, MODEL);
    assert.equal(typeof h.body.usage.cost_usd, 'number');
    assert.equal(h.body.usage.source, 'reported');
  }
  const stream = readFileSync(w.logPath, 'utf8');
  assert.ok(!stream.includes('"type":"result"'), 'stopped before it finished its 40 turns');
  assert.ok(new StreamMeter(w.logPath).poll().turns < 40);
  assert.ok(
    out.some((l) => /^heartbeat k: over_cap \(live usage run=.* turns=\d+ cost_usd=0\.\d+\)$/.test(l)),
    out.join('\n'),
  );
  assert.ok(
    out.some((l) => l === 'over cap: k stopped; not relaunched this session'),
    out.join('\n'),
  );
  // after the exit, the run's final total, with its turns and cost, on the usage route
  for (let i = 0; i < 100 && !server.usagePosts.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(server.usagePosts.length, 1, out.join('\n'));
  assert.ok(server.usagePosts[0].turns >= turns.at(-1));
  assert.equal(typeof server.usagePosts[0].cost_usd, 'number');
});

test('liveUsage: nothing is posted without a new turn, and a failed post is said once and never stops the worker', async () => {
  const state = tmp();
  const p = join(state, 's.jsonl');
  writeFileSync(p, lines([...claim(), ...turn(1)]));
  const posts = [];
  let fail = false;
  const api = {
    heartbeatUsage: async (g, n, r, usage) => {
      posts.push(usage.turns);
      if (fail) throw new Error('down');
      return { data: { state: 'ok' } };
    },
  };
  const d = new Dispatcher(api, defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), usageEvery: 0 }), () => {});
  const out = [];
  d.say = (m) => out.push(m);
  const w = { key: 'k', node: { id: 'id-k' }, meter: new StreamMeter(p), proc: { pid: process.pid, exited: null }, model: MODEL };
  await d.liveUsage(w);
  await d.liveUsage(w);
  assert.deepEqual(posts, [1], 'the same turn is not posted twice');
  fail = true;
  appendFileSync(p, lines(turn(2)));
  await d.liveUsage(w);
  appendFileSync(p, lines(turn(3)));
  await d.liveUsage(w);
  assert.deepEqual(posts, [1, 2, 3]);
  assert.equal(out.filter((l) => l.startsWith('usage k: live post on run')).length, 1);
  assert.equal(w.hbStop, undefined);
  // throttled: a new turn inside usageEvery seconds waits for the next tick
  d.args.usageEvery = 60;
  fail = false;
  appendFileSync(p, lines(turn(4)));
  await d.liveUsage(w);
  assert.deepEqual(posts, [1, 2, 3]);
});
