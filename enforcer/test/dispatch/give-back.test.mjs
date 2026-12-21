// `node --test test/dispatch/give-back.test.mjs`: a stop-now gives each running step back (plan WP2.1, enforcer-dag rule 3)
// whatever the server says to the request to stop the run. The report `cancelled` with the error `stopped` is what gives
// the node back, on the hosted service and on Graph Watch Lite v0.1.18 (which has no cancel-request route), so a server
// that has no route, or refuses the request, still gets it and the run is not failed as orphaned. A fake graph server
// through the real API client and stub landers: no network, no gh, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API } from '../../src/dispatch/api.mjs';
import { Dispatcher, defaultArgs } from '../../src/dispatch/run.mjs';
import { spawnWorker } from '../../src/dispatch/launch.mjs';
import { askStop } from '../../src/dispatch/give-back.mjs';

const reply = (status, body) => new Response(JSON.stringify(body), { status });

/** A fake graph server: `stop` answers each cancel-request ((run id) -> Response), everything else is 200. */
function fakeServer(stop) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ method: init?.method || 'GET', path, body: init?.body ? JSON.parse(init.body) : null });
    const run = path.match(/\/runs\/([^/]+)\/cancel-request$/)?.[1];
    if (run) return stop(run);
    return reply(200, { success: true, data: {} });
  };
  const api = new API('http://graph.test/api', { fetchImpl, baseDelayMs: 1 });
  const on = (re) => calls.filter((c) => re.test(c.path));
  return { api, calls, asked: () => on(/\/cancel-request$/), reported: () => on(/\/complete$/) };
}

/** A dispatcher holding two running merge workers (stub landers that ignore nothing), runs run-1 and run-2. */
function twoLanders(api) {
  const state = mkdtempSync(join(tmpdir(), 'give-back-'));
  const lines = [];
  const d = new Dispatcher(
    api,
    defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), repoRoot: join(state, 'none'), heartbeat: 0, killGrace: 0.3 }),
    (s) => lines.push(s),
  );
  d.lease = { release: async () => {} };
  const lander = join(state, 'land');
  writeFileSync(lander, '#!/bin/sh\nsleep 30\n');
  chmodSync(lander, 0o755);
  for (const n of [1, 2]) {
    const logPath = join(state, `land-${n}.log`);
    const proc = spawnWorker([lander], { cwd: state, logPath, env: { PATH: process.env.PATH } });
    const node = { id: `id-${n}`, key: `merge-${n}`, type: 'merge', status: 'running', data: {} };
    d.attempts.set(node.key, 1);
    d.workers.set(node.key, { kind: 'merge', node, key: node.key, logPath, proc, started: 0, resources: [], runId: `run-${n}`, cmd: [lander], lastHb: -1e9 });
  }
  return { d, lines };
}

const givenBack = (srv) => {
  const done = srv.reported();
  assert.deepEqual(
    done.map((c) => [c.path.match(/\/runs\/([^/]+)\/complete$/)[1], c.body.status, c.body.error]),
    [
      ['run-1', 'cancelled', 'stopped'],
      ['run-2', 'cancelled', 'stopped'],
    ],
    'each run is reported cancelled with the error stopped, and none is failed as an orphan',
  );
};

test('the server takes the request: each run is asked to stop, then reported cancelled (stopped)', async () => {
  const srv = fakeServer((run) => reply(200, { success: true, data: { run_id: run, cancel_requested: true, delivered: true } }));
  const { d, lines } = twoLanders(srv.api);
  await d.shutdown('SIGTERM');
  assert.equal(srv.asked().length, 2);
  givenBack(srv);
  const order = srv.calls.map((c) => c.path.split('/').pop());
  assert.ok(order.indexOf('cancel-request') < order.indexOf('complete'), 'asked before reported');
  assert.ok(
    lines.some((l) => /SIGTERM: merge-1 stopped -> run run-1 cancelled \(stopped\); the step is given back/.test(l)),
    lines.join('\n'),
  );
  assert.equal(d.workers.size, 0);
});

test('a server with no cancel-request route (Lite v0.1.18) still gets the report, and is asked once', async () => {
  const srv = fakeServer(() => reply(404, { error: 'route_not_supported' }));
  const { d, lines } = twoLanders(srv.api);
  await d.shutdown('SIGHUP');
  assert.equal(srv.asked().length, 1, 'said once, not asked again for the second run');
  givenBack(srv);
  assert.equal(lines.filter((l) => /no cancel-request route/.test(l)).length, 1, lines.join('\n'));
  assert.ok(!lines.some((l) => /orphan/.test(l)), 'no orphan report');
  assert.ok(
    lines.some((l) => /SIGHUP: merge-2 stopped -> run run-2 cancelled \(stopped\); the step is given back/.test(l)),
    lines.join('\n'),
  );
});

test('a 405 is a missing route too', async () => {
  const srv = fakeServer(() => reply(405, { error: 'method_not_allowed' }));
  const { d } = twoLanders(srv.api);
  await d.shutdown('SIGTERM');
  assert.equal(srv.asked().length, 1);
  givenBack(srv);
});

test('a server that refuses the request (403) still gets the report, and is asked for each run', async () => {
  const srv = fakeServer(() => reply(403, { error: 'forbidden', message: 'editor role required' }));
  const { d, lines } = twoLanders(srv.api);
  await d.shutdown('SIGTERM');
  assert.equal(srv.asked().length, 2);
  givenBack(srv);
  assert.ok(
    lines.some((l) => /could not ask the server to stop run run-1 of merge-1 \(HTTP 403.*\); reporting it cancelled \(stopped\) all the same/.test(l)),
    lines.join('\n'),
  );
});

test('a run the server says had already ended is not reported', async () => {
  const srv = fakeServer((run) => reply(200, { success: true, data: { run_id: run, cancel_requested: false, delivered: false } }));
  const { d, lines } = twoLanders(srv.api);
  await d.shutdown('SIGTERM');
  assert.equal(srv.asked().length, 2);
  assert.equal(srv.reported().length, 0);
  assert.ok(
    lines.some((l) => /run run-1 had already ended, nothing to report/.test(l)),
    lines.join('\n'),
  );
  assert.equal(d.workers.size, 0);
});

test('askStop: taken, already ended, no route, refused', async () => {
  const api = (f) => ({ cancelRequest: f });
  assert.deepEqual(
    await askStop(
      api(async () => ({ delivered: true })),
      'g',
      'n',
      'r',
    ),
    { asked: true, delivered: true },
  );
  assert.deepEqual(
    await askStop(
      api(async () => ({ delivered: false })),
      'g',
      'n',
      'r',
    ),
    { asked: true, delivered: false },
  );
  assert.deepEqual(await askStop({}, 'g', 'n', 'r'), { asked: false, missing: true });
  const srv = fakeServer(() => reply(404, { error: 'route_not_supported' }));
  assert.deepEqual(await askStop(srv.api, 'g', 'n', 'r'), { asked: false, missing: true });
  const refused = await askStop(fakeServer(() => reply(403, { error: 'forbidden' })).api, 'g', 'n', 'r');
  assert.equal(refused.asked, false);
  assert.equal(refused.missing, false);
  assert.match(refused.why, /HTTP 403/);
});
