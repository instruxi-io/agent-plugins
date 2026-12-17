// `node --test test/dispatch/hookless-run-state.test.mjs`: a worker whose harness runs none of the plugin's hooks
// (gemini; codex on an endpoint route) writes no run-state file, so the dispatcher reads its run instead: the node's
// runs and its open node_over_cap review items, plain GETs on the hosted service and on Graph Watch Lite, never a
// heartbeat. Fake servers in both shapes; the workers are stub shell processes. No network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, appendFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API } from '../../src/dispatch/api.mjs';
import { Dispatcher, defaultArgs, runStatePath, hooklessPollSeconds, HOOKLESS_POLL_MIN } from '../../src/dispatch/run.mjs';
import { spawnWorker, alive, killGroup } from '../../src/dispatch/launch.mjs';
import { runReadState, workerRun, noteRunState, RUN_STATE_VAR, heartbeatAction } from '../../src/graph/run-state.mjs';
import { ADAPTERS } from '../../src/dispatch/harness/index.mjs';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'hrs-'));
const tmp = () => mkdtempSync(join(root, 'd-'));
const script = (dir, name, body) => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

const RUN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const iso = (s) => new Date(s * 1000).toISOString();

// A run row as each server lists it (GET /graphs/{g}/nodes/{n}/runs).
const ROW = {
  hosted: (id, status, started, extra = {}) => ({
    id,
    tenant_id: 't',
    graph_id: 'g',
    node_id: 'n',
    attempt: 1,
    epoch: 1,
    status,
    started_at: iso(started),
    data: { runner: 'mcp' },
    created_at: iso(started),
    updated_at: iso(started),
    client: 'enforcer-mcp',
    ...extra,
  }),
  lite: (id, status, started, extra = {}) => ({
    id,
    graph_id: 'g',
    node_id: 'n',
    attempt: 1,
    epoch: 1,
    status,
    started_at: iso(started),
    data: {},
    created_at: iso(started),
    client: null,
    ...extra,
  }),
};
// An open node_over_cap item (GET /graphs/{g}/review?kind=node_over_cap&node_id=): the hosted OverCapRef, which Lite's capRefs copies.
const CAP = {
  hosted: (runId, reason) => ({
    id: `cap:${runId}`,
    kind: 'node_over_cap',
    graph_id: 'g',
    node_id: 'n',
    node_key: 'k',
    over_cap: { run_id: runId, epoch: 1, attempt: 1, reason, run_status: 'running', caps: { max_usd: 2 } },
  }),
  lite: (runId, reason) => ({
    id: `cap:${runId}`,
    kind: 'node_over_cap',
    node_id: 'n',
    node_key: 'k',
    actions: ['continue', 'split'],
    over_cap: { run_id: runId, epoch: 1, attempt: 1, reason, run_status: 'running', caps: {} },
  }),
};

/** A fake graph server: `runs` and `caps` are what it lists; every call is recorded. */
function fakeServer(shape, { runs = [], caps = [] } = {}) {
  const calls = [];
  const st = { runs, caps };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const method = init?.method || 'GET';
    calls.push({ method, path: u.pathname, query: u.search, body: init?.body ? JSON.parse(init.body) : null });
    let data = {};
    if (method === 'GET' && /\/nodes\/[^/]+\/runs$/.test(u.pathname)) data = st.runs;
    else if (method === 'GET' && /\/review$/.test(u.pathname)) data = st.caps;
    else if (method === 'GET' && /\/observations$/.test(u.pathname)) data = [];
    const body = shape === 'hosted' ? { success: true, data, meta: { limit: 50, offset: 0, total: Array.isArray(data) ? data.length : 0 } } : { data };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return {
    st,
    calls,
    api: new API('http://graph.test/api', { fetchImpl, baseDelayMs: 1 }),
    hb: () => calls.filter((c) => /\/heartbeat$/.test(c.path)),
    writes: () => calls.filter((c) => c.method !== 'GET' && !/\/observations$/.test(c.path)),
    done: () => calls.filter((c) => /\/complete$/.test(c.path)),
  };
}

let n = 0;
/** A dispatcher holding one running worker (a stub process) on `harness`, launched at `started` (epoch seconds). */
function withWorker(api, { harness = 'gemini', hookless = true, started = Date.now() / 1000, body = 'sleep 30', poll = 0 } = {}) {
  const state = tmp();
  const lines = [];
  const d = new Dispatcher(
    api,
    defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), repoRoot: join(state, 'none'), killGrace: 0.3, hooklessPoll: poll }),
    (s) => lines.push(s),
  );
  const key = `task-${++n}`;
  const logPath = join(state, `${key}.log`);
  writeFileSync(logPath, '');
  const proc = spawnWorker([script(state, 'worker', body)], { cwd: state, logPath: join(state, `${key}.stderr`), env: { PATH: process.env.PATH } });
  const node = { id: `id-${key}`, key, type: 'task', status: 'running', data: {} };
  d.attempts.set(key, 1);
  const w = {
    kind: 'agent',
    node,
    key,
    logPath,
    proc,
    started,
    resources: [],
    path: state,
    harness,
    model: 'm',
    maxTurns: 1000,
    runState: runStatePath(state, key),
    runId: null,
    hookless,
  };
  d.workers.set(key, w);
  return { d, w, lines, key };
}

/** The worker's gemini stream: a graph_next_work claim card naming `runId`, and optionally a graph_report call. */
const claimed = (w, runId) =>
  appendFileSync(
    w.logPath,
    [
      { type: 'init', session_id: 's', model: 'gemini' },
      { type: 'tool_use', tool_name: 'graph_next_work', tool_id: 'c1', parameters: {} },
      { type: 'tool_result', tool_id: 'c1', status: 'success', output: JSON.stringify({ data: { run: { run_id: runId }, node: { key: w.key } } }) },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n',
  );
const reports = (w) =>
  appendFileSync(w.logPath, JSON.stringify({ type: 'tool_use', tool_name: 'graph_report', tool_id: 'r1', parameters: { status: 'succeeded' } }) + '\n');
const exited = async (w) => {
  for (let i = 0; i < 200 && alive(w.proc); i++) await new Promise((r) => setTimeout(r, 25));
};

test('which workers run no hooks: gemini always, codex only on an endpoint route, claude and grok never', () => {
  assert.equal(ADAPTERS.gemini.hookless({}), true);
  assert.equal(ADAPTERS.codex.hookless({ endpoint: { url: 'http://gpu:8000/v1' } }), true);
  assert.equal(ADAPTERS.codex.hookless({}), false);
  const { claude, grok } = ADAPTERS;
  assert.equal(claude.hookless, undefined);
  assert.equal(grok.hookless, undefined);
});

test('the poll interval: a third of the lease, never more often than 15 s', () => {
  assert.equal(hooklessPollSeconds({}), 100, 'the 300 s default lease');
  assert.equal(hooklessPollSeconds({ lease_seconds: 900 }), 300);
  assert.equal(hooklessPollSeconds({ lease_seconds: 30 }), HOOKLESS_POLL_MIN);
  assert.equal(hooklessPollSeconds({ lease_seconds: 900 }, 2), 2, 'the override (tests)');
});

test('runReadState maps a run row as the heartbeat would answer', () => {
  for (const shape of ['hosted', 'lite']) {
    const row = (s, x) => ROW[shape](RUN, s, 0, x);
    assert.equal(runReadState(row('running')).state, 'ok');
    assert.equal(runReadState(row('abandoned')).state, 'reclaimed');
    for (const s of ['succeeded', 'failed', 'cancelled']) assert.equal(runReadState(row(s)).state, 'finished');
    assert.deepEqual(runReadState(row('running'), [CAP[shape](RUN, 'max_usd 2 exceeded: 2.31')]), { state: 'over_cap', over_cap: 'max_usd 2 exceeded: 2.31' });
    assert.equal(runReadState(row('running'), [CAP[shape](OTHER, 'x')]).state, 'ok', "another run's item is not ours");
    assert.equal(runReadState(row('running', { cancel_requested: true }), [CAP[shape](RUN, 'x')]).state, 'cancel_requested', 'cancel wins over over_cap');
    assert.equal(runReadState(row('abandoned'), [CAP[shape](RUN, 'x')]).state, 'reclaimed');
    assert.equal(heartbeatAction(runReadState(row('running'), [CAP[shape](RUN, 'why')])).why, 'why');
  }
  assert.equal(runReadState(null).state, 'ok');
});

test('workerRun: the stream run id wins; else the only running run opened since the launch; ambiguous is none', () => {
  const t = 1_000_000;
  const rows = [ROW.hosted(RUN, 'running', t + 2), ROW.hosted(OTHER, 'failed', t - 600)];
  assert.equal(workerRun(rows, { runId: OTHER, since: t }).id, OTHER, 'by id, whatever its status');
  assert.equal(workerRun(rows, { runId: '33333333-3333-4333-8333-333333333333', since: t }), null, 'a run of another node');
  assert.equal(workerRun(rows, { since: t }).id, RUN);
  assert.equal(workerRun([ROW.lite(RUN, 'running', t - 3)], { since: t }).id, RUN, 'five seconds of clock skew');
  assert.equal(workerRun([ROW.lite(RUN, 'running', t - 60)], { since: t }), null, 'opened before the launch: not this worker');
  assert.equal(workerRun([ROW.hosted(RUN, 'running', t + 1), ROW.hosted(OTHER, 'running', t + 2)], { since: t }), null, 'two candidates: none');
  assert.equal(workerRun([], { since: t }), null);
});

for (const shape of ['hosted', 'lite']) {
  test(`${shape}: a claude worker (its hooks write the file) is never polled`, async () => {
    const srv = fakeServer(shape, { runs: [ROW[shape](RUN, 'abandoned', Date.now() / 1000)] });
    const { d, w } = withWorker(srv.api, { harness: 'claude', hookless: false });
    await d.reap();
    assert.ok(alive(w.proc));
    assert.equal(srv.calls.length, 0, 'no request at all');
    await killGroup(w.proc, 100);
  });

  test(`${shape}: ok carries on; reads only, never a heartbeat; at most one read per interval`, async () => {
    const srv = fakeServer(shape);
    const { d, w } = withWorker(srv.api, { poll: 60 });
    claimed(w, RUN);
    srv.st.runs = [ROW[shape](RUN, 'running', w.started)];
    await d.reap();
    assert.ok(alive(w.proc));
    assert.equal(w.runId, RUN, 'the run its stream claimed');
    assert.deepEqual(
      srv.calls.map((c) => `${c.method} ${c.path}${c.query}`),
      [`GET /api/graphs/g/nodes/${w.node.id}/runs`, `GET /api/graphs/g/review?kind=node_over_cap&node_id=${w.node.id}`],
    );
    assert.equal(srv.hb().length, 0, 'never a heartbeat: it would extend the lease on the worker');
    assert.equal(srv.writes().length, 0);
    await d.reap();
    assert.equal(srv.calls.length, 2, 'not again inside the interval');
    await killGroup(w.proc, 100);
  });

  test(`${shape}: over_cap stops the worker, spends no attempt, reports nothing, holds the node`, async () => {
    const srv = fakeServer(shape);
    const { d, w, lines, key } = withWorker(srv.api);
    claimed(w, RUN);
    srv.st.runs = [ROW[shape](RUN, 'running', w.started)];
    srv.st.caps = [CAP[shape](RUN, 'max_usd 2 exceeded: 2.31')];
    await d.reap();
    assert.ok(!alive(w.proc), 'stopped');
    await d.reap();
    assert.equal(d.workers.size, 0);
    assert.equal(srv.done().length, 0, 'not reported: a person holds it');
    assert.equal(srv.hb().length, 0);
    assert.equal(d.attempts.get(key), 0, 'no attempt spent');
    assert.ok(d.denied.has(key), 'not relaunched this session');
    assert.ok(
      lines.some((l) => new RegExp(`heartbeat ${key}: over_cap \\(read from run ${RUN}; gemini runs no hooks\\)`).test(l)),
      lines.join(''),
    );
    assert.ok(
      lines.some((l) => /over cap: .*max_usd 2 exceeded/.test(l)),
      lines.join(''),
    );
  });

  test(`${shape}: a cancel request on the run row stops it and reports the run cancelled once`, async () => {
    const srv = fakeServer(shape);
    const { d, w, key } = withWorker(srv.api);
    claimed(w, RUN);
    srv.st.runs = [ROW[shape](RUN, 'running', w.started, { cancel_requested: true })];
    await d.reap();
    await exited(w);
    await d.reap();
    assert.equal(d.workers.size, 0);
    assert.equal(srv.done().length, 1);
    assert.match(srv.done()[0].path, new RegExp(`/runs/${RUN}/complete$`));
    assert.equal(srv.done()[0].body.status, 'cancelled');
    assert.ok(d.stopped.has(key));
  });

  for (const [status, st] of [
    ['abandoned', 'reclaimed'],
    ['cancelled', 'finished'],
  ]) {
    test(`${shape}: run ${status} (${st}) stops the worker on the second read in a row, and is not reported`, async () => {
      const srv = fakeServer(shape);
      const { d, w, key } = withWorker(srv.api);
      claimed(w, RUN);
      srv.st.runs = [ROW[shape](RUN, status, w.started)];
      await d.reap();
      assert.ok(alive(w.proc), 'one read is not enough: the report may not be in the stream yet');
      await d.reap();
      await exited(w);
      await d.reap();
      assert.ok(!alive(w.proc), 'stopped');
      assert.equal(d.workers.size, 0);
      assert.equal(srv.done().length, 0, 'the run is not ours to report');
      assert.equal(d.attempts.get(key), 0, 'no attempt spent');
      assert.equal(srv.calls.filter((c) => /\/review$/.test(c.path)).length, 0, 'an ended run needs no over_cap read');
    });
  }

  test(`${shape}: a run the worker reported itself is never taken for one ended under it`, async () => {
    const srv = fakeServer(shape);
    const { d, w } = withWorker(srv.api);
    claimed(w, RUN);
    reports(w);
    srv.st.runs = [ROW[shape](RUN, 'succeeded', w.started)];
    for (let i = 0; i < 3; i++) await d.reap();
    assert.ok(alive(w.proc), 'left to finish');
    assert.equal(w.hbStop, undefined);
    await killGroup(w.proc, 100);
  });

  test(`${shape}: no run id in the stream: the only running run opened since the launch`, async () => {
    const srv = fakeServer(shape);
    const { d, w } = withWorker(srv.api);
    srv.st.runs = [ROW[shape](RUN, 'running', w.started + 1), ROW[shape](OTHER, 'failed', w.started - 900)];
    srv.st.caps = [CAP[shape](RUN, 'max_turns 60 exceeded: 61 turns')];
    await d.reap();
    assert.equal(w.runId, RUN);
    assert.ok(!alive(w.proc) || w.hbStop?.state === 'over_cap');
    await exited(w);
  });

  test(`${shape}: two running runs and no stream id: acts on nothing`, async () => {
    const srv = fakeServer(shape);
    const { d, w } = withWorker(srv.api);
    srv.st.runs = [ROW[shape](RUN, 'running', w.started + 1), ROW[shape](OTHER, 'running', w.started + 2)];
    srv.st.caps = [CAP[shape](RUN, 'x'), CAP[shape](OTHER, 'y')];
    await d.reap();
    assert.ok(alive(w.proc));
    assert.equal(w.runId, null);
    assert.equal(srv.calls.length, 1, 'only the runs read');
    await killGroup(w.proc, 100);
  });

  test(`${shape}: a hookless worker whose hooks write the file after all is left to the file`, async () => {
    const srv = fakeServer(shape);
    const { d, w } = withWorker(srv.api);
    process.env[RUN_STATE_VAR] = w.runState;
    noteRunState({ graph_id: 'g', node_id: w.node.id, run_id: RUN, state: 'ok' });
    delete process.env[RUN_STATE_VAR];
    await d.reap();
    assert.equal(srv.calls.length, 0);
    await killGroup(w.proc, 100);
  });

  test(`${shape}: a failed read is said and retried at the next interval; the worker keeps running`, async () => {
    const fetchImpl = async () => new Response('down', { status: 500 });
    const api = new API('http://graph.test/api', { fetchImpl, baseDelayMs: 1, retries: 0 });
    const { d, w, lines, key } = withWorker(api);
    await d.reap();
    assert.ok(alive(w.proc));
    assert.ok(lines.some((l) => new RegExp(`run read ${key} failed`).test(l)));
    await killGroup(w.proc, 100);
  });
}
