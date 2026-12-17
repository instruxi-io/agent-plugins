// `node --test test/dispatch/agent-run-state.test.mjs`: an agent worker heartbeats its own run through the plugin hooks,
// which leave the server's answer in the run-state file the dispatcher gave it (src/graph/run-state.mjs); the dispatcher
// reads that file and stops the worker on over_cap, cancel_requested, reclaimed and finished, with the same semantics as
// its own heartbeats (heartbeat-state.test.mjs). The hooks' real beat() writes the file from fake answers in the hosted
// shape (`data.state`) and the Lite shape (`data.state` plus a top-level `over_cap` reason); the workers are stub shell
// processes. No network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API } from '../../src/dispatch/api.mjs';
import { Dispatcher, defaultArgs, runStatePath } from '../../src/dispatch/run.mjs';
import { spawnWorker, alive, killGroup } from '../../src/dispatch/launch.mjs';
import { RUN_STATE_VAR, readRunState, noteReported, clearRunState } from '../../src/graph/run-state.mjs';
import { beat, heartbeat } from '../../src/graph/hooks/heartbeat.mjs';
import { trackRun } from '../../src/graph/hooks/track-run.mjs';
import { saveRun, loadRun } from '../../src/graph/run.mjs';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'ars-'));
Object.assign(process.env, {
  ENFORCER_STATE_DIR: join(root, 'hooks-state'),
  HOME: root,
  GRAPH_ID: 'g',
  ENFORCER_BASE_URL: 'http://127.0.0.1:9',
  GRAPH_API_KEY: 'k',
  ENFORCER_API_KEY: 'k',
});
const tmp = () => mkdtempSync(join(root, 'd-'));
const script = (dir, name, body) => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

const HOSTED = (state) => ({ success: true, data: { run_id: 'run-1', state } });
const LITE = (state) => ({
  success: true,
  data: { run_id: 'run-1', attempt: 1, state, run_status: 'running', lease_expires_at: '2026-12-17T00:00:00Z' },
  ...(state === 'over_cap' ? { over_cap: 'max_usd 2 exceeded: 2.31' } : {}),
});
const SHAPES = { hosted: HOSTED, lite: LITE };

/** A fake graph server for the dispatcher: records every call; a heartbeat would be a bug. */
function fakeServer() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ method: init?.method || 'GET', path, body: init?.body ? JSON.parse(init.body) : null });
    const data = /\/observations$/.test(path) && (init?.method || 'GET') === 'GET' ? [] : {};
    return new Response(JSON.stringify({ success: true, data }), { status: 200 });
  };
  const api = new API('http://graph.test/api', { fetchImpl, baseDelayMs: 1 });
  return {
    api,
    calls,
    hb: () => calls.filter((c) => /\/heartbeat$/.test(c.path)),
    done: () => calls.filter((c) => /\/complete$/.test(c.path)),
    notes: () => calls.filter((c) => c.method === 'POST' && /\/observations$/.test(c.path)),
  };
}

// the stub's process handle is unref'd, so wait on a timer rather than on proc.done alone
const exited = async (w) => {
  for (let i = 0; i < 200 && alive(w.proc); i++) await new Promise((r) => setTimeout(r, 25));
};
let n = 0;
/** A dispatcher holding one running agent worker (a stub process) with its run-state file. */
function withAgent(api, body = 'sleep 30') {
  const state = tmp();
  const lines = [];
  const d = new Dispatcher(
    api,
    defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), repoRoot: join(state, 'none'), killGrace: 0.3 }),
    (s) => lines.push(s),
  );
  const key = `task-${++n}`;
  const logPath = join(state, `${key}.log`);
  writeFileSync(logPath, '');
  const proc = spawnWorker([script(state, 'worker', body)], { cwd: state, logPath, env: { PATH: process.env.PATH } });
  const node = { id: `id-${key}`, key, type: 'task', status: 'running', data: {} };
  d.attempts.set(key, 1);
  const w = {
    kind: 'agent',
    node,
    key,
    logPath,
    proc,
    started: 0,
    resources: [],
    path: state,
    harness: 'claude',
    model: 'm',
    maxTurns: 1000,
    runState: runStatePath(state, key),
    runId: null,
  };
  d.workers.set(key, w);
  return { d, w, lines, key };
}

/** The worker's own hook heartbeats its run and the server answers `answer`: the real beat(), writing w's run-state file. */
async function hookBeat(w, answer, status = 200) {
  const sid = `s-${w.key}`;
  saveRun(sid, { graph_id: 'g', node_id: w.node.id, run_id: 'run-1', key: w.key, claimed_at: new Date().toISOString() });
  process.env[RUN_STATE_VAR] = w.runState;
  try {
    return await beat({ session_id: sid, cwd: root }, loadRun(sid), sid, Date.now() / 1000, async () => [status, status < 300 ? answer : null, null]);
  } finally {
    delete process.env[RUN_STATE_VAR];
  }
}

const reported = (w) => {
  process.env[RUN_STATE_VAR] = w.runState;
  noteReported({ run_id: 'run-1' });
  delete process.env[RUN_STATE_VAR];
};

for (const [shape, mk] of Object.entries(SHAPES)) {
  test(`${shape}: the hook writes the run id and state for the dispatcher`, async () => {
    const { w } = withAgent(null, 'exit 0');
    assert.equal(await hookBeat(w, mk('ok')), 'ok');
    assert.deepEqual({ ...readRunState(w.runState) }, { run_id: 'run-1', state: 'ok', why: null, reported: false });
    assert.equal(await hookBeat(w, mk('over_cap')), 'over_cap');
    const rs = readRunState(w.runState);
    assert.equal(rs.state, 'over_cap');
    assert.equal(rs.why, shape === 'lite' ? 'max_usd 2 exceeded: 2.31' : null);
    assert.equal(await hookBeat(w, null, 409), 'reclaimed');
    assert.equal(readRunState(w.runState).state, 'reclaimed');
  });

  test(`${shape}: ok carries on, and the dispatcher never heartbeats an agent's run`, async () => {
    const srv = fakeServer();
    const { d, w } = withAgent(srv.api);
    await hookBeat(w, mk('ok'));
    await d.reap();
    assert.ok(alive(w.proc), 'still running');
    assert.equal(w.runId, 'run-1', 'learned the run id from the hooks');
    assert.equal(srv.calls.length, 0, 'no request at all');
    await killGroup(w.proc, 100);
  });

  test(`${shape}: over_cap stops the worker, spends no attempt, reports nothing, holds the node, posts the stop note`, async () => {
    const srv = fakeServer();
    const { d, w, lines, key } = withAgent(srv.api);
    await hookBeat(w, mk('over_cap'));
    await d.reap();
    assert.ok(!alive(w.proc), 'stopped');
    assert.equal(d.workers.size, 0);
    assert.equal(srv.done().length, 0, 'not reported: a person holds it');
    assert.equal(srv.hb().length, 0);
    assert.equal(d.attempts.get(key), 0, 'no attempt spent');
    assert.ok(d.denied.has(key), 'not relaunched this session');
    assert.equal(srv.notes().length, 1, 'the dispatcher_note carries data.stop');
    assert.ok(srv.notes()[0].body.data?.stop, JSON.stringify(srv.notes()[0].body));
    assert.ok(
      lines.some((l) => new RegExp(`over cap: ${key}.*stopping it`).test(l)),
      lines.join('\n'),
    );
  });

  test(`${shape}: cancel_requested stops the worker and reports the run cancelled with the error stopped, once`, async () => {
    const srv = fakeServer();
    const { d, w, key } = withAgent(srv.api);
    await hookBeat(w, mk('cancel_requested'));
    await d.reap();
    assert.ok(!alive(w.proc), 'stopped');
    assert.equal(d.workers.size, 0);
    const done = srv.done();
    assert.equal(done.length, 1);
    assert.match(done[0].path, /\/runs\/run-1\/complete$/);
    assert.equal(done[0].body.status, 'cancelled');
    assert.equal(done[0].body.error, 'stopped');
    assert.ok(d.stopped.has(key), 'not relaunched this session');
    await d.reap();
    assert.equal(srv.done().length, 1, 'never twice');
  });

  for (const st of ['reclaimed', 'finished']) {
    test(`${shape}: ${st} stops the worker and does not report`, async () => {
      const srv = fakeServer();
      const { d, w, lines, key } = withAgent(srv.api);
      await hookBeat(w, mk(st));
      await d.reap();
      assert.ok(!alive(w.proc), 'stopped');
      assert.equal(d.workers.size, 0);
      assert.equal(srv.done().length, 0, 'the run is not ours');
      assert.equal(d.attempts.get(key), 0, 'no attempt spent');
      assert.ok(
        lines.some((l) => new RegExp(`${st}: ${key} stopped; run run-1 not reported`).test(l)),
        lines.join('\n'),
      );
    });
  }
}

test('race: the worker reports its run itself while being stopped for cancel: not reported again', async () => {
  const srv = fakeServer();
  // the worker's report lands in the grace window, then it exits
  const { d, w } = withAgent(srv.api, `trap 'exit 0' TERM\nwhile true; do sleep 0.05; done`);
  await hookBeat(w, HOSTED('cancel_requested'));
  const realStop = d.stopForServer.bind(d);
  d.stopForServer = async (wk, st) => {
    reported(wk);
    return realStop(wk, st);
  };
  await d.reap();
  assert.ok(!alive(w.proc));
  assert.equal(srv.done().length, 0, 'the worker reported it: no second report');
});

test('race: a worker that reported cancelled before the dispatcher looked is stopped, not reported again, not relaunched', async () => {
  const srv = fakeServer();
  const { d, w, key } = withAgent(srv.api);
  await hookBeat(w, LITE('cancel_requested'));
  reported(w);
  await d.reap();
  assert.ok(!alive(w.proc));
  assert.equal(srv.done().length, 0);
  assert.ok(d.stopped.has(key));
});

test('race: the worker exits on its own after its hook saw cancel: the run is reported cancelled, not failed as an orphan', async () => {
  const srv = fakeServer();
  const { d, w } = withAgent(srv.api, 'exit 0');
  await exited(w);
  await hookBeat(w, HOSTED('cancel_requested'));
  await d.reap();
  assert.equal(d.workers.size, 0);
  const done = srv.done();
  assert.equal(done.length, 1);
  assert.equal(done[0].body.status, 'cancelled');
});

test('race: the worker exits on its own over cap: nothing reported, no attempt spent', async () => {
  const srv = fakeServer();
  const { d, w, key } = withAgent(srv.api, 'exit 1');
  await exited(w);
  await hookBeat(w, LITE('over_cap'));
  await d.reap();
  assert.equal(srv.done().length, 0);
  assert.equal(d.attempts.get(key), 0);
  assert.ok(d.denied.has(key));
});

test('finished after the worker reported is its own report closing the run: the worker is left to finish', async () => {
  const srv = fakeServer();
  const { d, w } = withAgent(srv.api);
  await hookBeat(w, HOSTED('finished'));
  reported(w);
  await d.reap();
  assert.ok(alive(w.proc), 'not stopped');
  assert.ok(!w.hbStop);
  await killGroup(w.proc, 100);
});

test('shutdown after a run-state stop reports by the state, not as an orphan', async () => {
  const srv = fakeServer();
  const { d, w } = withAgent(srv.api);
  await hookBeat(w, HOSTED('cancel_requested'));
  d.lease = { release: async () => {} };
  await d.shutdown('SIGTERM');
  assert.ok(!alive(w.proc));
  const done = srv.done();
  assert.equal(done.length, 1);
  assert.equal(done[0].body.status, 'cancelled', 'cancelled, not failed as an orphan');
});

test('a stale run-state file is cleared; no file means no action', async () => {
  const srv = fakeServer();
  const { d, w } = withAgent(srv.api);
  await hookBeat(w, HOSTED('over_cap'));
  reported(w);
  clearRunState(w.runState);
  assert.ok(!existsSync(w.runState) && !existsSync(`${w.runState}.reported`));
  await d.reap();
  assert.ok(alive(w.proc));
  await killGroup(w.proc, 100);
});

test('the hook tells the model plainly that the run is over its cap and to stop without reporting', async () => {
  const sid = 'cap-msg';
  saveRun(sid, { graph_id: 'g', node_id: 'n1', run_id: 'r1', key: 'k', claimed_at: new Date().toISOString() });
  const out = await heartbeat({ session_id: sid, cwd: root, tool_name: 'Bash' }, async () => [200, LITE('over_cap'), null]);
  const msg = out?.systemMessage || '';
  assert.match(msg, /over its cap \(max_usd 2 exceeded: 2\.31\)/);
  assert.match(msg, /do not graph_report/);
  assert.doesNotMatch(msg, /treat as reclaimed/);
});

test('trackRun records a claim, a graph_heartbeat answer and a report in the run-state file', async () => {
  const path = join(tmp(), 'rs.json');
  process.env[RUN_STATE_VAR] = path;
  try {
    const sid = 'track';
    const claim = { state: 'claimed', graph_id: 'g', node: { node_id: 'n1', key: 'k' }, run: { run_id: 'r9' } };
    await trackRun({ session_id: sid, tool_name: 'mcp__plugin_enforcer_enforcer__graph_next_work', tool_response: JSON.stringify(claim), cwd: root });
    assert.deepEqual({ ...readRunState(path) }, { run_id: 'r9', state: 'claimed', why: null, reported: false });
    await trackRun({ session_id: sid, tool_name: 'mcp__enforcer__graph_heartbeat', tool_response: JSON.stringify({ state: 'cancel_requested' }), cwd: root });
    assert.equal(readRunState(path).state, 'cancel_requested');
    await trackRun({
      session_id: sid,
      tool_name: 'mcp__enforcer__graph_report',
      tool_response: JSON.stringify({ run_id: 'r9', status: 'cancelled' }),
      cwd: root,
    });
    assert.equal(readRunState(path).reported, true);
  } finally {
    delete process.env[RUN_STATE_VAR];
  }
});

test('outside a dispatched worker the hooks write nothing', async () => {
  const { w } = withAgent(null, 'exit 0');
  const sid = 'plain';
  saveRun(sid, { graph_id: 'g', node_id: 'n1', run_id: 'r1', key: 'k', claimed_at: new Date().toISOString() });
  await beat({ session_id: sid, cwd: root }, loadRun(sid), sid, Date.now() / 1000, async () => [200, HOSTED('over_cap'), null]);
  assert.equal(readRunState(w.runState), null);
});
