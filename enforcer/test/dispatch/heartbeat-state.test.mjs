// `node --test test/dispatch/heartbeat-state.test.mjs`: the dispatcher acts on a run heartbeat's state wherever the server
// puts it (the hosted service's `data.state`, Graph Watch Lite's `data.state` beside a top-level `over_cap` reason, a
// top-level `state`, the older top-level `over_cap`). Fake servers through the real API client and stub processes: no
// network, no gh, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API } from '../../src/dispatch/api.mjs';
import { Dispatcher, defaultArgs, heartbeatAction } from '../../src/dispatch/run.mjs';
import { spawnWorker, alive, killGroup } from '../../src/dispatch/launch.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'dhb-'));
const script = (dir, name, body) => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

// What each server answers for a heartbeat in `state`. The hosted service (enforcer-graph internal/runs/heartbeat.go)
// puts the state under `data`; Lite (core/internal/enforcerapi/runs.go) does too, and adds the over_cap reason at the top.
const HOSTED = (state) => ({ success: true, data: { run_id: 'r', state } });
const LITE = (state) => ({
  success: true,
  data: { run_id: 'r', attempt: 1, state, run_status: 'running', lease_expires_at: '2026-12-17T00:00:00Z' },
  ...(state === 'over_cap' ? { over_cap: 'max_turns 60 exceeded: 61 turns' } : {}),
});
const SHAPES = { hosted: HOSTED, lite: LITE };

/** A fake graph server: answers heartbeats with `answer`, records every call. */
function fakeServer(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ method: init?.method || 'GET', path, body });
    if (/\/heartbeat$/.test(path)) return new Response(JSON.stringify(answer), { status: 200 });
    if (/\/complete$/.test(path)) return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    if (/\/observations$/.test(path)) return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
  };
  const api = new API('http://graph.test/api', { fetchImpl, baseDelayMs: 1 });
  return { api, calls, hb: () => calls.filter((c) => /\/heartbeat$/.test(c.path)), done: () => calls.filter((c) => /\/complete$/.test(c.path)) };
}

/** A dispatcher holding one running merge worker (a stub lander), due a heartbeat. */
function withLander(api, body = 'sleep 30') {
  const state = tmp();
  const lines = [];
  const d = new Dispatcher(
    api,
    defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), repoRoot: join(state, 'none'), heartbeat: 0, killGrace: 0.3 }),
    (s) => lines.push(s),
  );
  const lander = script(state, 'land', body);
  const logPath = join(state, 'land.log');
  const proc = spawnWorker([lander], { cwd: state, logPath, env: { PATH: process.env.PATH } });
  const node = { id: 'id-m', key: 'merge-m', type: 'merge', status: 'running', data: {} };
  d.attempts.set(node.key, 1);
  const w = { kind: 'merge', node, key: node.key, logPath, proc, started: 0, resources: [], runId: 'run-1', cmd: [lander], lastHb: -1e9 };
  d.workers.set(node.key, w);
  return { d, w, lines };
}

test('heartbeatAction reads the state from data.state, a top-level state, or the older top-level over_cap', () => {
  for (const [shape, mk] of Object.entries(SHAPES)) {
    assert.equal(heartbeatAction(mk('ok')).act, 'continue', shape);
    assert.equal(heartbeatAction(mk('cancel_requested')).act, 'cancel', shape);
    assert.equal(heartbeatAction(mk('reclaimed')).act, 'drop', shape);
    assert.equal(heartbeatAction(mk('finished')).act, 'drop', shape);
    assert.equal(heartbeatAction(mk('over_cap')).act, 'over_cap', shape);
    assert.equal(heartbeatAction(mk('something_new')).act, 'continue', shape);
  }
  assert.equal(heartbeatAction(LITE('over_cap')).why, 'max_turns 60 exceeded: 61 turns');
  assert.equal(heartbeatAction(HOSTED('over_cap')).why, null);
  assert.equal(heartbeatAction({ state: 'cancel_requested' }).act, 'cancel');
  assert.deepEqual(heartbeatAction({ state: 'ok', over_cap: 'max_usd 5 exceeded' }), { act: 'over_cap', state: 'over_cap', why: 'max_usd 5 exceeded' });
  assert.equal(heartbeatAction({ over_cap: true }).act, 'over_cap');
  assert.equal(heartbeatAction({}).act, 'continue');
  assert.equal(heartbeatAction(null).act, 'continue');
  // cancel_requested wins over a cap, as both servers already answer
  assert.equal(heartbeatAction({ data: { state: 'cancel_requested' }, over_cap: 'x' }).act, 'cancel');
});

for (const [shape, mk] of Object.entries(SHAPES)) {
  test(`${shape}: ok and an unknown state carry on`, async () => {
    for (const st of ['ok', 'something_new']) {
      const srv = fakeServer(mk(st));
      const { d, w } = withLander(srv.api);
      await d.reap();
      assert.equal(srv.hb().length, 1);
      assert.ok(alive(w.proc), `${st}: the lander still runs`);
      assert.equal(d.workers.size, 1);
      assert.equal(srv.done().length, 0, 'nothing reported');
      await killGroup(w.proc, 100);
    }
  });

  test(`${shape}: over_cap stops the lander, spends no attempt, reports nothing, and holds the node`, async () => {
    const srv = fakeServer(mk('over_cap'));
    const { d, w, lines } = withLander(srv.api);
    await d.reap();
    assert.ok(!alive(w.proc), 'stopped');
    assert.equal(d.workers.size, 0);
    assert.equal(srv.done().length, 0, 'the run is not reported: a person holds it');
    assert.equal(d.attempts.get('merge-m'), 0, 'no attempt spent');
    assert.ok(d.denied.has('merge-m'), 'not relaunched this session');
    assert.ok(
      lines.some((l) => /over cap: merge-m.*stopping it/.test(l)),
      lines.join('\n'),
    );
    if (shape === 'lite')
      assert.ok(
        lines.some((l) => /max_turns 60 exceeded/.test(l)),
        'Lite reason is said',
      );
  });

  test(`${shape}: cancel_requested stops the lander and reports the run cancelled with the error stopped`, async () => {
    const srv = fakeServer(mk('cancel_requested'));
    const { d, w } = withLander(srv.api);
    await d.reap();
    assert.ok(!alive(w.proc), 'stopped');
    assert.equal(d.workers.size, 0);
    const done = srv.done();
    assert.equal(done.length, 1);
    assert.match(done[0].path, /\/runs\/run-1\/complete$/);
    assert.equal(done[0].body.status, 'cancelled');
    assert.equal(done[0].body.error, 'stopped');
    assert.ok(d.stopped.has('merge-m'), 'not relaunched this session');
  });

  for (const st of ['reclaimed', 'finished']) {
    test(`${shape}: ${st} stops the lander and does not report`, async () => {
      const srv = fakeServer(mk(st));
      const { d, w, lines } = withLander(srv.api);
      await d.reap();
      assert.ok(!alive(w.proc), 'stopped');
      assert.equal(d.workers.size, 0);
      assert.equal(srv.done().length, 0, 'the run is not ours');
      assert.equal(d.attempts.get('merge-m'), 0, 'no attempt spent');
      assert.ok(
        lines.some((l) => new RegExp(`${st}: merge-m stopped; run run-1 not reported`).test(l)),
        lines.join('\n'),
      );
    });
  }
}

test('a lander that finishes on its own while being stopped for cancel is reported as it finished', async () => {
  // traps TERM and exits 0: the work completed in the grace window
  const srv = fakeServer(HOSTED('cancel_requested'));
  // the worker marks when its trap is set, so the stop cannot arrive before it (macOS starts bash slowly)
  const ready = join(mkdtempSync(join(tmpdir(), 'hb-trap-')), 'ready');
  const { d, w } = withLander(srv.api, `trap 'exit 0' TERM\ntouch '${ready}'\nwhile true; do sleep 0.05; done`);
  for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(ready), 'the worker set its trap');
  await d.reap();
  assert.ok(!alive(w.proc));
  const done = srv.done();
  assert.equal(done.length, 1, 'one report, not two');
  assert.equal(done[0].body.status, 'succeeded');
});

test('reclaimed: a lander that exits 0 while being stopped is still not reported', async () => {
  const srv = fakeServer(LITE('reclaimed'));
  const ready = join(mkdtempSync(join(tmpdir(), 'hb-trap-')), 'ready');
  const { d } = withLander(srv.api, `trap 'exit 0' TERM\ntouch '${ready}'\nwhile true; do sleep 0.05; done`);
  for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 10));
  await d.reap();
  assert.equal(srv.done().length, 0);
});

test('a worker already being stopped is not heartbeated or stopped again', async () => {
  const srv = fakeServer(HOSTED('cancel_requested'));
  // ignores TERM so it outlives the grace and the kill wait is the only way out
  const { d, w } = withLander(srv.api, "trap '' TERM\nwhile true; do sleep 0.05; done");
  w.hbStop = { state: 'cancel_requested' };
  await d.heartbeatWorker(w);
  assert.equal(srv.hb().length, 0, 'no second heartbeat');
  assert.ok(alive(w.proc), 'no second stop');
  await killGroup(w.proc, 100);
  await d.reap();
  assert.equal(srv.done().length, 1, 'reported once');
  assert.equal(srv.done()[0].body.status, 'cancelled');
});

test('shutdown after a heartbeat stop reports by the answer, not as an orphan', async () => {
  const srv = fakeServer(HOSTED('reclaimed'));
  const { d, w } = withLander(srv.api);
  w.hbStop = { state: 'reclaimed' };
  d.lease = { release: async () => {} };
  await d.shutdown('SIGTERM');
  assert.ok(!alive(w.proc));
  assert.equal(srv.done().length, 0, 'a reclaimed run is not failed as an orphan');
});
