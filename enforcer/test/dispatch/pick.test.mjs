// `node --test test/dispatch/pick.test.mjs`: the graph list (counts, state, sort, lines), the hosted and Graph Watch Lite
// list reads against a stub API, the picker's keys, and `dispatch list` / bare `dispatch` off a terminal against a stub
// server. No network beyond 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APIError } from '../../src/dispatch/api.mjs';
import {
  NODE_READ_CAP,
  formatRows,
  graphRow,
  listGraphs,
  needsYouCount,
  nodeCounts,
  pick,
  pickerKey,
  pickerLines,
  rowStatus,
  sortRows,
} from '../../src/dispatch/pick.mjs';
import { HELP, pickAndStart } from '../../src/dispatch-command.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

const nodes = [
  { status: 'done', type: 'task' },
  { status: 'cancelled', type: 'task' },
  { status: 'running', type: 'task' },
  { status: 'ready', type: 'task' },
  { status: 'ready', type: 'gate' },
  { status: 'failed', type: 'task' },
  { status: 'pending', type: 'task' },
];

test('nodeCounts: cancelled is not a step, done is not left, a ready gate and a failed node need a person', () => {
  assert.deepEqual(nodeCounts(nodes), { total: 6, left: 5, running: 1, ready: 1, needsYou: 2, complete: false });
  assert.deepEqual(nodeCounts([]), { total: 0, left: 0, running: 0, ready: 0, needsYou: 0, complete: false });
});

test('graphRow: state from counts, finished vs idle by lifecycle, hosted row counts', () => {
  const g = { id: 'G1', name: 'Plan', lifecycle: 'terminal', epoch: 2 };
  assert.equal(graphRow(g, { total: 3, left: 2, running: 1, ready: 0, needsYou: 0 }).state, 'running');
  assert.equal(graphRow(g, { total: 3, left: 2, running: 0, ready: 1, needsYou: 0 }).state, 'ready');
  assert.equal(graphRow(g, { total: 3, left: 2, running: 0, ready: 0, needsYou: 1 }).state, 'needs you');
  assert.equal(graphRow(g, { total: 3, left: 2, running: 0, ready: 0, needsYou: 0 }).state, 'waiting');
  assert.equal(graphRow(g, { total: 3, left: 0, running: 0, ready: 0, needsYou: 0 }).state, 'finished');
  assert.equal(graphRow({ ...g, lifecycle: 'open' }, { total: 3, left: 0, running: 0, ready: 0, needsYou: 0 }).state, 'idle');
  assert.equal(graphRow(g, nodeCounts([])).state, 'empty');
  // no counts at all (a graph past the node-read cap): steps left unknown, not "finished"
  const unknown = graphRow({ ...g, node_count: 4 }, null);
  assert.equal(unknown.left, null);
  assert.equal(unknown.state, 'waiting');
  assert.match(rowStatus(unknown), /\? steps left/);
});

test('sortRows: running, ready, needs you, waiting, idle, empty, finished; newest first within a state', () => {
  const r = (id, state, updated = '') => ({ id, name: id, state, updated, lifecycle: 'terminal', left: 1, total: 1 });
  const out = sortRows([
    r('f', 'finished'),
    r('e', 'empty'),
    r('w', 'waiting'),
    r('n', 'needs you'),
    r('r1', 'ready', '2026-01-01'),
    r('r2', 'ready', '2026-02-01'),
    r('x', 'running'),
    r('i', 'idle'),
  ]);
  assert.deepEqual(
    out.map((x) => x.id),
    ['x', 'r2', 'r1', 'n', 'w', 'i', 'e', 'f'],
  );
});

test('formatRows: name, id, lifecycle/state, steps left; a finished graph says it needs a reset', () => {
  const rows = [
    graphRow({ id: 'G1', name: 'Ship it', lifecycle: 'terminal' }, { total: 4, left: 1, running: 1, ready: 0, needsYou: 0 }),
    graphRow({ id: 'G22', name: 'Done plan', lifecycle: 'terminal' }, { total: 2, left: 0, running: 0, ready: 0, needsYou: 0 }),
  ];
  const lines = formatRows(rows);
  assert.equal(lines[0], 'Ship it    G1   terminal/running, 1 step left');
  assert.equal(lines[1], 'Done plan  G22  terminal/finished, 0 steps left (finished: reset to a new epoch to run it again)');
  assert.deepEqual(formatRows([]), []);
});

/** A stub API: `graphs(counts)` answers `list`, or 400 for the includes when `lite`; nodes per id from `byId`. */
const stubApi = ({ list, lite = false, byId = {} }) => {
  const calls = [];
  return {
    calls,
    async graphs(counts) {
      calls.push(`graphs:${counts}`);
      if (counts && lite) throw new APIError(400, '{"error":"bad_query"}');
      return list;
    },
    async nodes(id) {
      calls.push(`nodes:${id}`);
      return byId[id] || [];
    },
  };
};

test('listGraphs (hosted): one list read with progress and work counts, no node reads', async () => {
  const api = stubApi({
    list: [
      {
        id: 'A',
        name: 'Old',
        lifecycle: 'terminal',
        complete: true,
        progress: { done: 3, live: 3 },
        work_counts: { ready: 0, running: 0, gates: 0, needs_me: 0 },
      },
      { id: 'B', name: 'Busy', lifecycle: 'terminal', progress: { done: 1, live: 5 }, work_counts: { ready: 2, running: 1, gates: 0, needs_me: 0 } },
    ],
  });
  const rows = await listGraphs(api);
  assert.deepEqual(api.calls, ['graphs:true']);
  assert.deepEqual(
    rows.map((r) => [r.id, r.state, r.left]),
    [
      ['B', 'running', 4],
      ['A', 'finished', 0],
    ],
  );
});

test('listGraphs (hosted): a graph waiting on a person is counted from the work counts it came with, with no further reads', async () => {
  const api = stubApi({
    list: [
      {
        id: 'W',
        name: 'Waiting',
        lifecycle: 'terminal',
        progress: { done: 1, live: 4 },
        work_counts: { ready: 0, running: 0, gates: 1, needs_me: 0, held: 1 },
      },
      { id: 'Z', name: 'Stuck', lifecycle: 'terminal', progress: { done: 1, live: 4 }, work_counts: { ready: 0, running: 0, gates: 0, needs_me: 0 } },
    ],
  });
  const rows = await listGraphs(api);
  assert.deepEqual(api.calls, ['graphs:true'], 'one list request, however many graphs wait');
  assert.deepEqual(
    rows.map((r) => [r.id, r.state]),
    [
      ['W', 'needs you'],
      ['Z', 'waiting'],
    ],
  );
});

test("listGraphs (Graph Watch Lite): a 400 on the includes reads the plain list, then each graph's nodes", async () => {
  const api = stubApi({
    lite: true,
    list: [
      { id: 'L1', name: 'lite one', slug: 'lite-one', lifecycle: 'terminal' },
      { id: 'L2', name: 'lite two', slug: 'lite-two', lifecycle: 'open' },
    ],
    byId: { L1: [{ status: 'done', type: 'task' }], L2: [{ status: 'ready', type: 'task' }] },
  });
  const rows = await listGraphs(api);
  assert.deepEqual(api.calls, ['graphs:true', 'graphs:false', 'nodes:L1', 'nodes:L2']);
  assert.deepEqual(
    rows.map((r) => [r.id, r.state, r.left, r.slug]),
    [
      ['L2', 'ready', 1, 'lite-two'],
      ['L1', 'finished', 0, 'lite-one'],
    ],
  );
});

test('listGraphs: node reads stop at the cap, and other errors are not swallowed', async () => {
  const list = Array.from({ length: NODE_READ_CAP + 2 }, (_, i) => ({ id: `g${i}`, name: `g${i}` }));
  const api = stubApi({ lite: true, list });
  await listGraphs(api);
  assert.equal(api.calls.filter((c) => c.startsWith('nodes:')).length, NODE_READ_CAP);
  const down = { graphs: async () => Promise.reject(new APIError(401, 'no')), nodes: async () => [] };
  await assert.rejects(listGraphs(down), /HTTP 401/);
});

test('listGraphs: "needs you" is the one list status counts (a gate the frontier holds counts; a failed step nothing answers does not)', async () => {
  const byId = {
    // a gate held by its decision: pending, so the step statuses alone said nothing needs a person
    H: [
      { id: 'h1', key: 'hold', type: 'gate', status: 'pending' },
      { id: 'h2', key: 'after', type: 'task', status: 'pending' },
    ],
    // a failed step with no review row and no held entry: status names it but does not count it
    F: [{ id: 'f1', key: 'flaky', type: 'task', status: 'failed' }],
  };
  const frontiers = { H: Object.assign([], { held: [{ node_id: 'h1', key: 'hold', why: 'gate_held' }] }), F: Object.assign([], { held: [] }) };
  const api = {
    ...stubApi({
      lite: true,
      list: [
        { id: 'H', name: 'held', lifecycle: 'terminal' },
        { id: 'F', name: 'failed', lifecycle: 'terminal' },
      ],
      byId,
    }),
    reviewOpen: async () => [],
    frontier: async (g) => frontiers[g],
    runs: async () => [],
  };
  assert.equal(nodeCounts(byId.H).needsYou, 0);
  assert.equal(nodeCounts(byId.F).needsYou, 1);
  const rows = await listGraphs(api);
  assert.deepEqual(
    rows.map((r) => [r.id, r.state]),
    [
      ['H', 'needs you'],
      ['F', 'waiting'],
    ],
  );
  assert.equal(await needsYouCount(api, 'H'), 1);
  // a server whose lists cannot be read keeps the count the row had
  assert.equal(await needsYouCount({ nodes: async () => Promise.reject(new Error('down')) }, 'H'), null);
});

test('pickerKey: up/down wrap, k/j, home/end, Enter picks, q/Esc/Ctrl-C cancel, empty list cancels on Enter', () => {
  let s = { index: 0 };
  s = pickerKey(s, { name: 'up' }, 3);
  assert.equal(s.index, 2);
  s = pickerKey(s, { name: 'down' }, 3);
  assert.equal(s.index, 0);
  s = pickerKey(s, { name: 'j' }, 3);
  assert.equal(s.index, 1);
  s = pickerKey(s, { name: 'k' }, 3);
  assert.equal(s.index, 0);
  assert.equal(pickerKey(s, { name: 'end' }, 3).index, 2);
  assert.equal(pickerKey({ index: 2 }, { name: 'home' }, 3).index, 0);
  assert.equal(pickerKey(s, { name: 'x' }, 3), s);
  assert.equal(pickerKey(s, { name: 'return' }, 3).done, true);
  assert.equal(pickerKey(s, { name: 'q' }, 3).cancelled, true);
  assert.equal(pickerKey(s, { name: 'escape' }, 3).cancelled, true);
  assert.equal(pickerKey(s, { name: 'c', ctrl: true }, 3).cancelled, true);
  assert.equal(pickerKey(s, { name: 'return' }, 0).cancelled, true);
});

test('pickerLines: a header and the chosen row marked', () => {
  const rows = [graphRow({ id: 'A', name: 'a' }, nodeCounts([{ status: 'ready' }])), graphRow({ id: 'B', name: 'b' }, nodeCounts([{ status: 'ready' }]))];
  const l = pickerLines(rows, 1);
  assert.match(l[0], /up\/down/);
  assert.match(l[1], /^ {2}a /);
  assert.match(l[2], /^> b /);
});

/** A fake TTY stdin: raw mode recorded, keys written as the bytes a terminal sends. */
const fakeTty = () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (on) => {
    input.isRaw = on;
    return input;
  };
  const output = new PassThrough();
  let drawn = '';
  output.on('data', (d) => (drawn += d));
  return { input, output, drawn: () => drawn };
};
const rows3 = ['one', 'two', 'three'].map((n) => graphRow({ id: n.toUpperCase(), name: n }, nodeCounts([{ status: 'ready' }])));

test('pick: down, down, up, Enter picks the second row and restores the terminal', async () => {
  const t = fakeTty();
  const p = pick(rows3, t);
  assert.equal(t.input.isRaw, true);
  t.input.write('\x1b[B');
  t.input.write('\x1b[B');
  t.input.write('\x1b[A');
  t.input.write('\r');
  const chosen = await p;
  assert.equal(chosen.id, 'TWO');
  assert.equal(t.input.isRaw, false);
  assert.match(t.drawn(), /> two/);
});

test('pick: q and Esc cancel with null', async () => {
  for (const key of ['q', '\x1b']) {
    const t = fakeTty();
    const p = pick(rows3, t);
    t.input.write(key);
    // a lone ESC is told from an escape sequence by a short wait: end the stream so readline flushes it
    if (key === '\x1b') setTimeout(() => t.input.write(''), 10);
    assert.equal(await p, null, JSON.stringify(key));
  }
});

test('pickAndStart: off a terminal the usage and exit 2, nothing listed', async () => {
  let out = '';
  const io = { stdin: { isTTY: false }, stdout: { isTTY: true, write: (s) => (out += s) } };
  const api = { graphs: async () => assert.fail('listed off a terminal') };
  assert.equal(await pickAndStart([], process.env, { io, api }), 2);
  assert.equal(out, HELP);
});

test('pickAndStart: on a terminal the chosen graph starts with the flags given', async () => {
  const t = fakeTty();
  t.input.isTTY = true;
  t.output.isTTY = true;
  const api = stubApi({ list: [{ id: 'G9', name: 'nine', progress: { done: 0, live: 1 }, work_counts: { ready: 1 } }] });
  let started = null;
  const p = pickAndStart(['--attend'], process.env, {
    io: { stdin: t.input, stdout: t.output },
    api,
    startFn: async (argv) => {
      started = argv;
      return 0;
    },
  });
  setTimeout(() => t.input.write('\r'), 20);
  assert.equal(await p, 0);
  assert.deepEqual(started, ['G9', '--attend']);
});

test('the /enforcer:dispatch command runs no `!` step (a bare dispatch would fail the command load) and lists first', () => {
  const md = readFileSync(join(ROOT, 'commands/dispatch.md'), 'utf8');
  assert.doesNotMatch(md, /^!`/m);
  assert.match(md, /dispatch list/);
  assert.match(md, /AskUserQuestion/);
  assert.match(md, /new epoch/);
});

// `enforcer dispatch list` and bare `enforcer dispatch` as a person runs them, against a stub server on 127.0.0.1
test('CLI: list against a hosted-shaped and a Lite-shaped server; bare dispatch off a terminal prints the usage, exit 2', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dispatch-pick-'));
  let lite = false;
  const srv = http.createServer((req, res) => {
    const send = (c, b) => {
      res.writeHead(c, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (req.headers['x-api-key'] !== 'good') return send(401, {});
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/graphs') {
      if (lite && u.searchParams.has('include')) return send(400, { error: 'bad_query' });
      return send(200, {
        data: lite
          ? [{ id: 'g-lite', name: 'Lite plan', slug: 'lite-plan', lifecycle: 'terminal' }]
          : [
              { id: 'g-done', name: 'Done', lifecycle: 'terminal', complete: true, progress: { done: 2, live: 2 }, work_counts: {} },
              { id: 'g-run', name: 'Running', lifecycle: 'terminal', progress: { done: 1, live: 4 }, work_counts: { running: 1 } },
            ],
      });
    }
    if (u.pathname === '/graphs/g-lite/nodes') return send(200, { data: [{ status: 'ready', type: 'task' }, { status: 'done' }], meta: { total: 2 } });
    send(404, {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const run = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [join(ROOT, 'bin/enforcer'), 'dispatch', ...args], {
        env: {
          ...process.env,
          ENFORCER_CONFIG_HOME: join(tmp, 'cfg'),
          GRAPH_BASE_URL: `http://127.0.0.1:${srv.address().port}`,
          GRAPH_API_KEY: 'good',
          GRAPH_AUTH_HELPER: '',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  try {
    let r = await run(['list']);
    assert.equal(r.code, 0, r.out);
    const lines = r.out.trim().split('\n');
    assert.match(lines[0], /^Running\s+g-run\s+terminal\/running, 3 steps left$/);
    assert.match(lines[1], /^Done\s+g-done\s+terminal\/finished, 0 steps left \(finished: reset to a new epoch/);
    lite = true;
    r = await run(['--list', '--json']);
    assert.equal(r.code, 0, r.out);
    const rows = JSON.parse(r.out);
    assert.deepEqual(
      rows.map((x) => [x.id, x.name, x.state, x.left]),
      [['g-lite', 'Lite plan', 'ready', 1]],
    );
    r = await run([]);
    assert.equal(r.code, 2);
    assert.match(r.out, /^usage: enforcer dispatch <graph>/);
    r = await run(['--attend']);
    assert.equal(r.code, 2);
    assert.match(r.out, /^usage: enforcer dispatch <graph>/);
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
