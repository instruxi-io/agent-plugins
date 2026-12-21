// `node --test test/herdr/dispatch-pane.test.mjs`: the Herdr dispatcher pane (plan WP2.2). The pane command runs as its
// own process with a fake `herdr` that records its arguments and environment, against the stand-in server
// (fixtures/server-e2e) with the stand-in worker holding its run ($HOME/stand-in-hold-ms). The signals are real, and sent
// the way a terminal and Herdr send them: a Ctrl-C to the pane's whole process group, a closed pane SIGHUP twice, then
// SIGTERM and SIGKILL about half a second later (measured on Herdr 0.9.5, src/herdr/rescue.mjs). A made-up key is
// searched for in every recording. No model, no network beyond 127.0.0.1. Linux and macOS only, as the plugin is.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startStandIn } from '../fixtures/server-e2e/stand-in-enforcer.mjs';
import { DOT } from '../../hooks/claude/paths.mjs';
import { LEASE_KEY } from '../../src/dispatch/lease.mjs';
import { dispatchDir } from '../../src/dispatch/server.mjs';
import { fakeHerdr, lines, sleep, until } from './helpers.mjs';

const SKIP = process.platform === 'win32' ? 'the Herdr plugin runs on Linux and macOS only' : false;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = join(ROOT, 'bin', 'enforcer');
const CLAUDE = join(ROOT, 'test', 'fixtures', 'server-e2e', 'stand-in-claude.mjs');
// a made-up key: it must never appear in anything recorded
const KEY = `env3_${'q'.repeat(20)}NEVERSHOWN${'z'.repeat(13)}`;
chmodSync(CLAUDE, 0o755);

const { dispatcherCounts, dispatcherFlags, herdrNotifier, readPaneFile, removePaneFile, writePaneFile, dispatchPane } = await import(
  '../../src/herdr/dispatch-pane.mjs'
);
const { Dispatcher, defaultArgs } = await import('../../src/dispatch/run.mjs');
const { APIError } = await import('../../src/dispatch/api.mjs');
const { dispatcherPaneLive, reportFor, startReporter } = await import('../../src/herdr/panes.mjs');
const { paneOpenArgs, herdrEnv } = await import('../../src/herdr/herdr.mjs');
const { actionMain } = await import('../../src/herdr/actions.mjs');
const { rescue } = await import('../../src/herdr/rescue.mjs');

const alivePid = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (what, f, ms = 45_000) => {
  const v = await until(f, ms);
  assert.ok(v, `timed out: ${what}`);
  return v;
};

/**
 * A machine signed in to `server` (as `enforcer login` leaves it), a workspace whose .enforcer/graph.json names the graph
 * and that server, a fake herdr first on PATH, and the environment Herdr gives a pane. Nothing is exported: the pane
 * finds the server and key the way a person's pane does.
 */
function setup(srv, graph, { hold = 60_000, pane = 'w1:p9' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'enf-dpane-'));
  const write = (p, v) => {
    mkdirSync(dirname(join(home, p)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, p), typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 });
  };
  write('.enforcer/credentials.json', { enforcer: { base_url: srv.url, api_key: KEY } });
  write('.config/enforcer/governor/config.json', { centralUrl: srv.url, shipOn: false });
  write(`${DOT}/settings.json`, { env: {} });
  write('stand-in-hold-ms', String(hold));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'herdr'), fakeHerdr, { mode: 0o755 });
  const ws = join(home, 'ws');
  mkdirSync(join(ws, '.enforcer'), { recursive: true });
  writeFileSync(join(ws, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: graph, base_url: srv.url }));
  const pluginState = join(home, 'plugin-state');
  mkdirSync(pluginState);
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    ENFORCER_HOME: join(home, '.enforcer'),
    ENFORCER_CONFIG_HOME: join(home, '.config', 'enforcer'),
    GOVERNOR_HOME: join(home, '.governor'),
    TMPDIR: process.env.TMPDIR || tmpdir(),
    LANG: 'C.UTF-8',
    CLAUDE_BIN: CLAUDE,
    ENFORCER_DISPATCH_NOTIFY: '0',
    HERDR_ENV: '1',
    HERDR_BIN_PATH: join(bin, 'herdr'),
    HERDR_PANE_ID: pane,
    HERDR_WORKSPACE_ID: 'w1',
    HERDR_TAB_ID: 'w1:t1',
    HERDR_PLUGIN_ID: 'instruxi.graphwatch',
    HERDR_PLUGIN_ROOT: ROOT,
    HERDR_PLUGIN_STATE_DIR: pluginState,
    HERDR_PLUGIN_ENTRYPOINT_ID: 'dispatch',
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: ws, tab_id: 'w1:t1', focused_pane_id: 'w1:p1', invocation_source: 'api' }),
    FAKE_HERDR_LOG: join(home, 'herdr.jsonl'),
  };
  const state = dispatchDir(graph, { ...env, ENFORCER_BASE_URL: srv.url });
  return { home, ws, env, state, pane };
}

/** `enforcer herdr pane dispatch` as Herdr runs it: in a process group of its own, as a pane's processes are. */
function openPane(s) {
  const p = spawn(process.execPath, [CLI, 'herdr', 'pane', 'dispatch'], { env: s.env, cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const exit = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
  const log = () => (existsSync(join(s.state, 'dispatcher.log')) ? readFileSync(join(s.state, 'dispatcher.log'), 'utf8') : '');
  const claimed = (key) => waitFor(`${key} is claimed\n${out}\n${log()}`, () => existsSync(join(s.home, `claimed-${key}`)));
  /** What the terminal does with a Ctrl-C, and Herdr with a closed pane: to the whole group. */
  const group = (sg) => {
    try {
      process.kill(-p.pid, sg);
    } catch {}
  };
  return { p, exit, out: () => out, log, claimed, group };
}

/** Two steps that need nothing: one worker slot takes the first, so a drain shows the second is never started. */
async function plan(srv, keys = ['step-one', 'step-two']) {
  const call = rest(srv);
  const g = await call('POST', 'graphs', { slug: `dp-${Date.now()}`, name: 'Pane plan', mode: 'dag', dependency_edge_type: 'requires' });
  for (const key of keys) await call('POST', `graphs/${g.id}/nodes`, { key, type: 'task', title: key, data: { acceptance: ['it is done'] } });
  // each step requires the one before: the pane runs the person's default number of workers, and still one step at a time
  for (let i = 1; i < keys.length; i++) await call('POST', `graphs/${g.id}/edges`, { from_key: keys[i], to_key: keys[i - 1], type: 'requires' });
  return g.id;
}
const rest = (srv) => async (method, path, body) => {
  const res = await fetch(`${srv.url}/api/v1/graph/${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-api-key': KEY },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const out = await res.json();
  assert.ok(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(out)}`);
  return out.data;
};
async function nodeState(srv, graph, key) {
  const call = rest(srv);
  const n = (await call('GET', `graphs/${graph}/nodes?limit=200`)).find((x) => x.key === key);
  return { node: n, runs: await call('GET', `graphs/${graph}/nodes/${n.id}/runs`) };
}
const leaseOf = async (srv, graph) =>
  ((await rest(srv)('GET', `graphs/${graph}/nodes?limit=200`)).find((x) => x.key === LEASE_KEY) || {}).data?.dispatcher ?? null;

async function standIn(t) {
  const srv = await startStandIn({ key: KEY });
  t.after(() => srv.close());
  return srv;
}

/** The step is back in ready, its run cancelled (stopped), no failure counted, the lease released. */
async function assertGivenBack(srv, graph, key, why = '') {
  const { node, runs } = await nodeState(srv, graph, key);
  const all = `${why}\n${JSON.stringify({ node, runs }, null, 1)}`;
  assert.equal(node.status, 'ready', `the stopped step is back in ready\n${all}`);
  assert.equal(runs.filter((r) => r.status === 'failed').length, 0, `no failed run, so no failure counted\n${all}`);
  const c = runs.find((r) => r.status === 'cancelled');
  assert.ok(c, `its run is cancelled\n${all}`);
  assert.equal(String(c.error).split(':')[0].trim(), 'stopped', all);
  assert.equal(await leaseOf(srv, graph), null, `the lease is released\n${all}`);
}

/** No recording, file of the pane's or argument holds the key. */
function assertNoKey(s) {
  for (const l of lines(s.env.FAKE_HERDR_LOG)) {
    assert.ok(!l.argv.join(' ').includes(KEY), `the key is in a herdr argument: ${l.argv.join(' ')}`);
    for (const [k, v] of Object.entries(l.env || {})) assert.ok(!String(v).includes(KEY), `the key is in herdr's environment as ${k}`);
  }
  for (const d of [s.env.HERDR_PLUGIN_STATE_DIR, s.state])
    for (const name of existsSync(d) ? readdirSync(d) : [])
      if (name.endsWith('.json') || name.endsWith('.log') || name.endsWith('.out'))
        assert.ok(!readFileSync(join(d, name), 'utf8').includes(KEY), `the key is in ${name}`);
}

const workerPid = (s) => {
  try {
    return Object.values(JSON.parse(readFileSync(join(s.state, 'pids.json'), 'utf8')).workers || {})[0] ?? null;
  } catch {
    return null;
  }
};
const herdrCalls = (s, sub) => lines(s.env.FAKE_HERDR_LOG).filter((l) => l.argv[1] === sub);

// ---- end to end, real signals

test('a closed pane: SIGHUP twice then killed within half a second, and the step is still given back by the rescue', {
  skip: SKIP,
  timeout: 120_000,
}, async (t) => {
  const srv = await standIn(t);
  const graph = await plan(srv);
  const s = setup(srv, graph);
  const d = openPane(s);
  t.after(() => d.group('SIGKILL'));
  await d.claimed('step-one');
  // the pane records itself for the plan pane, and reports the plan to the sidebar from its own pane
  const pf = await waitFor('herdr-pane.json', () => readPaneFile(s.state));
  assert.deepEqual(pf, { pane_id: 'w1:p9', pid: d.p.pid });
  const working = await waitFor('a working report', () => herdrCalls(s, 'report-agent').find((l) => l.argv[8] === 'working'));
  assert.deepEqual(working.argv.slice(0, 11), [
    'pane',
    'report-agent',
    'w1:p9',
    '--source',
    'instruxi.graphwatch',
    '--agent',
    'graphwatch',
    '--state',
    'working',
    '--message',
    '0 need you, 1 running, 0 of 2 done',
  ]);
  const worker = await waitFor('the worker pid', () => workerPid(s));
  assert.ok(alivePid(worker));
  // what Herdr 0.9.5 did on pane close: SIGHUP to the pane process, SIGHUP to its group, SIGTERM, then SIGKILL
  d.p.kill('SIGHUP');
  await sleep(8);
  d.group('SIGHUP');
  await sleep(260);
  d.group('SIGTERM');
  await sleep(260);
  d.group('SIGKILL');
  const ex = await d.exit;
  assert.ok(ex.signal === 'SIGKILL' || ex.code !== null, JSON.stringify(ex));
  await waitFor('the step is back in ready', async () => (await nodeState(srv, graph, 'step-one')).node.status === 'ready', 20_000);
  await waitFor('the lease is released', async () => (await leaseOf(srv, graph)) === null, 20_000);
  await assertGivenBack(srv, graph, 'step-one', `${d.out()}\n${d.log()}`);
  await waitFor('the worker is gone', () => !alivePid(worker), 10_000);
  await waitFor('herdr-pane.json is gone', () => !existsSync(join(s.state, 'herdr-pane.json')), 10_000);
  assert.match(d.log(), /SIGHUP: step-one stopped -> run \S+ cancelled \(stopped\); the step is given back/);
  assert.ok(
    herdrCalls(s, 'report-metadata').some((l) => l.argv[0] === 'workspace' && l.argv.includes('--clear-token')) ||
      !herdrCalls(s, 'report-metadata').some((l) => l.argv[0] === 'workspace'),
    'a workspace token that was set is cleared',
  );
  assert.equal((await nodeState(srv, graph, 'step-two')).runs.length, 0, 'nothing else was started');
  assertNoKey(s);
});

test('Ctrl-C once (to the whole process group, as a terminal sends it) drains: the worker finishes, exit 0 after a key', {
  skip: SKIP,
  timeout: 120_000,
}, async (t) => {
  const srv = await standIn(t);
  const graph = await plan(srv);
  const s = setup(srv, graph, { hold: 3000 });
  const d = openPane(s);
  t.after(() => d.group('SIGKILL'));
  await d.claimed('step-one');
  d.group('SIGINT');
  await waitFor('the pane says the dispatcher stopped', () => d.out().includes('Press any key to close this pane'), 60_000);
  assert.match(d.log(), /SIGINT: no new workers; 1 running worker\(s\) finish/);
  assert.doesNotMatch(d.log(), /stopping \d+ worker\(s\) now/, 'one Ctrl-C reached the dispatcher once: no stop-now');
  assert.match(d.log(), /drained: interrupted and no worker running; exiting/);
  assert.equal((await nodeState(srv, graph, 'step-one')).node.status, 'done', 'the running worker finished its step');
  assert.equal((await nodeState(srv, graph, 'step-two')).runs.length, 0, 'nothing new started');
  assert.ok(!existsSync(join(s.state, 'herdr-pane.json')), 'herdr-pane.json is removed when the dispatcher ends');
  assert.ok(!existsSync(join(s.state, 'pids.json')), 'and pids.json: the pane waits for a key, but no dispatcher runs in it');
  assert.equal(herdrCalls(s, 'release-agent').at(-1)?.argv[2], 'w1:p9', 'the sidebar row is released');
  d.p.stdin.write('x');
  assert.deepEqual(await d.exit, { code: 0, signal: null }, d.out());
  assertNoKey(s);
});

test('Ctrl-C twice stops now and gives the step back; the pane says so and waits for a key', { skip: SKIP, timeout: 120_000 }, async (t) => {
  const srv = await standIn(t);
  const graph = await plan(srv);
  const s = setup(srv, graph);
  const d = openPane(s);
  t.after(() => d.group('SIGKILL'));
  await d.claimed('step-one');
  d.group('SIGINT');
  await sleep(400);
  d.group('SIGINT');
  await waitFor('the pane says it stopped now', () => d.out().includes('gave their steps back (exit 130)'), 60_000);
  await assertGivenBack(srv, graph, 'step-one', `${d.out()}\n${d.log()}`);
  assert.ok(!existsSync(join(s.state, 'herdr-pane.json')));
  d.p.stdin.write('x');
  assert.equal((await d.exit).code, 130);
  assertNoKey(s);
});

test('a second dispatcher pane for the same plan follows the first instead of starting, and says when it ends', { skip: SKIP, timeout: 120_000 }, async (t) => {
  const srv = await standIn(t);
  const graph = await plan(srv);
  const s = setup(srv, graph);
  const first = openPane(s);
  t.after(() => first.group('SIGKILL'));
  await first.claimed('step-one');
  const second = openPane({ ...s, env: { ...s.env, HERDR_PANE_ID: 'w1:p10' } });
  t.after(() => second.group('SIGKILL'));
  await waitFor('the second pane says who holds the plan', () => second.out().includes('This pane follows it instead of starting a second one'), 30_000);
  assert.match(second.out(), new RegExp(`another dispatcher holds ${graph} \\(host \\S+, pid ${first.p.pid}`));
  await waitFor("it follows the first one's log", () => second.out().includes('dispatching graph'), 30_000);
  assert.deepEqual(readPaneFile(s.state), { pane_id: 'w1:p9', pid: first.p.pid }, 'the follower does not take herdr-pane.json');
  // the first stops (Ctrl-C twice): the follower says so and waits for a key
  first.group('SIGINT');
  await sleep(300);
  first.group('SIGINT');
  await waitFor('the follower says the dispatcher ended', () => second.out().includes('The dispatcher this pane followed has ended'), 30_000);
  second.p.stdin.write('x');
  assert.equal((await second.exit).code, 0);
  first.p.stdin.write('x');
  await first.exit;
  assertNoKey(s);
});

// ---- the rescue, against the stand-in server

test('the rescue gives an open run back once; run again (or after the dispatcher did) it changes nothing', { skip: SKIP, timeout: 60_000 }, async (t) => {
  const srv = await standIn(t);
  const graph = await plan(srv, ['step-one']);
  const call = rest(srv);
  const c = await call('POST', `graphs/${graph}/nodes/step-one/claim`, { runner: 't' });
  const { API } = await import('../../src/dispatch/api.mjs');
  const api = new API(`${srv.url}/api/v1/graph`, { headers: () => ({ 'X-API-Key': KEY }), retries: 0 });
  const st = {
    graph,
    stateDir: null,
    dispatcher: 999999999,
    lease: null,
    workers: [{ key: 'step-one', nodeId: c.node.node_id, runId: c.run_id, pid: null }],
    why: 'SIGHUP',
  };
  const said = [];
  const deps = { api, say: (m) => said.push(m), alive: () => false, startOf: () => null, sleep: async () => {}, waitMs: 0 };
  await rescue(st, deps);
  await rescue(st, deps); // the second time, as when the dispatcher's own stop or a second rescue got there first
  const { node, runs } = await nodeState(srv, graph, 'step-one');
  assert.equal(node.status, 'ready');
  assert.deepEqual(
    runs.map((r) => r.status),
    ['cancelled'],
  );
  assert.equal(srv.requests.filter((q) => q.path.endsWith('/complete')).length, 1, 'reported once: the second rescue found the run ended');
  assert.ok(
    said.some((m) => /had already ended; nothing to report/.test(m)),
    said.join('\n'),
  );
});

// ---- the parts, with fakes

test('herdr-pane.json: written atomically as {pane_id, pid}, a dead pid is no pane, removed only by its own process', { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'enf-pf-'));
  assert.equal(readPaneFile(dir), null);
  assert.ok(writePaneFile(dir, { paneId: 'w1:p9' }));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'herdr-pane.json'), 'utf8')), { pane_id: 'w1:p9', pid: process.pid });
  assert.deepEqual(readdirSync(dir), ['herdr-pane.json'], 'no temporary file left');
  assert.deepEqual(readPaneFile(dir), { pane_id: 'w1:p9', pid: process.pid });
  assert.equal(dispatcherPaneLive(dir, 'w1:p3'), true, 'the plan pane sees it');
  assert.equal(dispatcherPaneLive(dir, 'w1:p9'), false, 'a pane is not its own dispatcher pane');
  assert.equal(removePaneFile(dir, 12345), false, "another process's file is left alone");
  assert.ok(existsSync(join(dir, 'herdr-pane.json')));
  assert.ok(removePaneFile(dir));
  assert.ok(!existsSync(join(dir, 'herdr-pane.json')));
  // a file whose process is gone (a dispatcher killed outright) is the same as none
  writeFileSync(join(dir, 'herdr-pane.json'), JSON.stringify({ pane_id: 'w1:p9', pid: 999999999 }));
  assert.equal(readPaneFile(dir), null);
  assert.equal(dispatcherPaneLive(dir, 'w1:p3'), false);
});

test('the dispatcher pane says blocked when something needs a person, working while a worker runs, idle otherwise', { skip: SKIP }, () => {
  const nodes = [
    { key: 'a', status: 'done' },
    { key: 'b', status: 'running' },
    { key: 'c', status: 'ready' },
    { key: LEASE_KEY, status: 'done', data: { dispatcher_lease: true } },
  ];
  const d = (needs, running) => ({ lastNodes: nodes, attentionOpen: needs, workers: new Map(Array.from({ length: running }, (_, i) => [`w${i}`, {}])) });
  assert.deepEqual(dispatcherCounts(d(1, 2)), { needs_you: 1, running: 2, done: 1, total: 3, state: 'live' });
  assert.deepEqual(reportFor(dispatcherCounts(d(1, 2))), { state: 'blocked', message: '1 needs you, 2 running, 1 of 3 done' });
  assert.deepEqual(reportFor(dispatcherCounts(d(0, 2))), { state: 'working', message: '0 need you, 2 running, 1 of 3 done' });
  assert.deepEqual(reportFor(dispatcherCounts(d(0, 0))), { state: 'idle', message: '0 need you, 0 running, 1 of 3 done' });
});

test('one source at a time: the plan pane stands back (report and its own token) while a dispatcher pane lives, and takes over after', {
  skip: SKIP,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'enf-one-'));
  const f = join(dir, 'g.w1_p3.json');
  writeFileSync(f, JSON.stringify({ needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you' }));
  let pidAliveNow = true;
  const calls = [];
  let t = 1_000_000;
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: true, out: '', err: '' };
  };
  const ctx = { paneId: 'w1:p3', workspaceId: 'w1' };
  const plan = startReporter({
    ctx,
    statusFile: f,
    call,
    now: () => t,
    everyMs: 1e9,
    dispatcherReports: () => dispatcherPaneLive(dir, 'w1:p3', { alive: () => pidAliveNow }),
  });
  // no dispatcher pane: the plan pane reports, and sets the token on its pane and its workspace
  await plan.tick();
  assert.equal(calls[0][1], 'report-agent');
  assert.deepEqual(
    calls.filter((a) => a[1] === 'report-metadata').map((a) => [a[0], a[2], a[6]]),
    [
      ['pane', 'w1:p3', 'needs=2 need you'],
      ['workspace', 'w1', 'needs=2 need you'],
    ],
  );
  // a dispatcher pane starts for the graph: the plan pane releases its row and its pane's token, not the workspace's
  writeFileSync(join(dir, 'herdr-pane.json'), JSON.stringify({ pane_id: 'w1:p9', pid: 4242 }));
  calls.length = 0;
  t += 3000;
  await plan.tick();
  assert.deepEqual(
    calls.map((a) => [a[0], a[1], a[2]]),
    [
      ['pane', 'report-metadata', 'w1:p3'],
      ['pane', 'release-agent', 'w1:p3'],
    ],
  );
  assert.ok(calls[0].includes('--clear-token'));
  calls.length = 0;
  t += 60_000;
  await plan.tick();
  assert.equal(calls.length, 0, 'it says nothing while the dispatcher pane reports, not even the workspace token');
  // the dispatcher pane's process is gone (the file left behind is stale): the plan pane takes over on its next tick
  pidAliveNow = false;
  t += 3000;
  await plan.tick();
  assert.equal(calls[0][1], 'report-agent');
  assert.equal(calls[0][8], 'blocked');
  assert.ok(
    calls.some((a) => a[0] === 'workspace' && a.includes('needs=2 need you')),
    'and sets the workspace token again',
  );
  await plan.stop();
  // the other direction: the dispatcher pane's reporter, fed from the dispatcher, sets the token for its pane and workspace
  const dcalls = [];
  const dctx = { paneId: 'w1:p9', workspaceId: 'w1' };
  const disp = startReporter({
    ctx: dctx,
    call: async (_c, a) => {
      dcalls.push(a);
      return { ok: true, out: '', err: '' };
    },
    read: () => ({ needs_you: 1, running: 1, done: 0, total: 4, state: 'live' }),
    everyMs: 1e9,
  });
  await disp.tick();
  assert.deepEqual(dcalls[0].slice(0, 11), [
    'pane',
    'report-agent',
    'w1:p9',
    '--source',
    'instruxi.graphwatch',
    '--agent',
    'graphwatch',
    '--state',
    'blocked',
    '--message',
    '1 needs you, 1 running, 0 of 4 done',
  ]);
  assert.ok(dcalls.some((a) => a[0] === 'workspace' && a[2] === 'w1' && a.includes('needs=1 needs you')));
  await disp.stop();
  assert.equal(dcalls.at(-1)[1], 'release-agent');
  assert.ok(
    dcalls.some((a) => a[0] === 'workspace' && a.includes('--clear-token')),
    'its workspace token is cleared when it ends',
  );
});

test('notifications: Herdr when it shows them, else the desktop, said once in the pane; the text is redacted', { skip: SKIP }, async () => {
  const { addSecret, redactText } = await import('../../src/dispatch/logs.mjs');
  addSecret(KEY);
  const run = async (answer) => {
    const herdrArgs = [];
    const desktop = [];
    const said = [];
    const n = herdrNotifier({
      ctx: { inHerdr: true, bin: '/bin/false' },
      call: async (_c, a) => {
        herdrArgs.push(a);
        return answer;
      },
      desktop: (t, b) => desktop.push([t, b]),
      say: (s) => said.push(s),
      redact: (s) => redactText(s)[0],
    });
    const r1 = await n('Enforcer: gate needs you', `ship_gate: decide it (key ${KEY})`);
    const r2 = await n('Enforcer: review needs you', 'flaky: three failures');
    return { r1, r2, herdrArgs, desktop, said };
  };
  const shown = await run({ ok: true, out: JSON.stringify({ shown: true, reason: 'shown' }), err: '' });
  assert.deepEqual([shown.r1, shown.r2], ['herdr', 'herdr']);
  assert.equal(shown.desktop.length, 0);
  assert.equal(shown.said.length, 1, 'said once');
  assert.match(shown.said[0], /Herdr shows them/);
  assert.deepEqual(shown.herdrArgs[0].slice(0, 3), ['notification', 'show', 'Enforcer: gate needs you']);
  const off = await run({ ok: true, out: JSON.stringify({ shown: false, reason: 'disabled' }), err: '' });
  assert.deepEqual([off.r1, off.r2], ['desktop', 'desktop']);
  assert.equal(off.desktop.length, 2, 'nothing is lost: the desktop gets each one');
  assert.equal(off.said.length, 1);
  assert.match(off.said[0], /the desktop's, since Herdr did not show it \(disabled\).*\[ui\.toast\] delivery = "herdr"/);
  const failed = await run({ ok: false, out: '', err: 'herdr did not answer within 4000 ms' });
  assert.deepEqual([failed.r1, failed.r2], ['desktop', 'desktop']);
  assert.match(failed.said[0], /Herdr could not be asked/);
  for (const x of [shown, off, failed]) assert.ok(!JSON.stringify([x.herdrArgs, x.desktop, x.said]).includes(KEY), 'no key in a notification');
});

test('a Herdr call is given no key: herdrEnv takes out every name that holds one', { skip: SKIP }, () => {
  const e = herdrEnv({
    PATH: '/bin',
    HERDR_ENV: '1',
    ENFORCER_API_KEY: KEY,
    GRAPH_API_KEY: KEY,
    GITHUB_TOKEN: KEY,
    OPENAI_API_KEY: KEY,
    MY_SECRET: KEY,
    HOME: '/h',
  });
  assert.deepEqual(e, { PATH: '/bin', HERDR_ENV: '1', HOME: '/h' });
});

test('the dispatch action opens the dispatcher pane as a split of the pane it ran from; never --cwd', { skip: SKIP }, async () => {
  const calls = [];
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: true, out: '{}', err: '' };
  };
  const out = [];
  const ctx = { inHerdr: true, bin: '/x/herdr', paneId: null, focusedPaneId: 'w1:p1', workspaceId: 'w1' };
  assert.equal(await actionMain('dispatch', ctx, { call, out: (s) => out.push(s) }), 0);
  assert.deepEqual(calls[0], [
    'plugin',
    'pane',
    'open',
    '--plugin',
    'instruxi.graphwatch',
    '--entrypoint',
    'dispatch',
    '--placement',
    'split',
    '--target-pane',
    'w1:p1',
    '--focus',
  ]);
  assert.ok(!calls[0].includes('--cwd') && !calls[0].includes('--workspace'));
  assert.equal(paneOpenArgs({ ...ctx, focusedPaneId: null }, 'dispatch'), null, 'no pane to split: nothing is opened');
});

test('stop and stop-now actions: the stop file (drain) and SIGTERM (stop now) for the dispatcher of this machine', {
  skip: SKIP,
  timeout: 30_000,
}, async (t) => {
  const srv = await standIn(t);
  const s = setup(srv, 'g-stop');
  // a process standing in for the dispatcher: it records the signal it gets
  const rec = join(s.home, 'sig.txt');
  const ready = join(s.home, 'ready.txt');
  const fake = spawn(
    process.execPath,
    [
      '-e',
      `const fs=require('fs');process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(rec)},'SIGTERM');process.exit(0)});fs.writeFileSync(${JSON.stringify(ready)},'');setInterval(()=>{},1000)`,
    ],
    { stdio: 'ignore' },
  );
  const gone = new Promise((r) => fake.on('exit', r));
  t.after(() => fake.kill('SIGKILL'));
  await waitFor('the stand-in dispatcher is up', () => existsSync(ready), 10_000);
  mkdirSync(s.state, { recursive: true });
  writeFileSync(join(s.state, 'pids.json'), JSON.stringify({ dispatcher: fake.pid, workers: {} }));
  const { herdrContext } = await import('../../src/herdr/context.mjs');
  const ctx = herdrContext(s.env);
  const out = [];
  assert.equal(await actionMain('stop', ctx, { env: s.env, out: (x) => out.push(x) }), 0, out.join(''));
  assert.ok(existsSync(join(s.state, 'STOP')), 'drain: the stop file');
  assert.match(out.join(''), /running workers finish, no new ones start/);
  assert.equal(await actionMain('stop-now', ctx, { env: s.env, out: (x) => out.push(x) }), 0, out.join(''));
  await waitFor('the dispatcher got SIGTERM', () => existsSync(rec), 10_000);
  assert.match(out.join(''), /stop now requested/);
  await gone;
  out.length = 0;
  assert.equal(await actionMain('stop', ctx, { env: s.env, out: (x) => out.push(x) }), 1);
  assert.match(out.join(''), /no dispatcher is running for g-stop/);
});

test('in process: a held plan is followed, and when the followed dispatcher ends the pane waits for a key', { skip: SKIP, timeout: 30_000 }, async (t) => {
  const srv = await standIn(t);
  const s = setup(srv, 'g-held');
  const { herdrContext } = await import('../../src/herdr/context.mjs');
  const ctx = herdrContext(s.env);
  const stdout = new PassThrough();
  let printed = '';
  stdout.on('data', (d) => (printed += d));
  const stdin = new PassThrough();
  const signals = new EventEmitter();
  const spawned = [];
  const child = new EventEmitter();
  child.kill = (sg) => {
    spawned.push(['kill', sg]);
    setImmediate(() => child.emit('exit', null, sg));
  };
  let heldNow = true;
  const done = dispatchPane(ctx, {
    env: { ...s.env },
    io: { stdout, stdin, signals },
    startImpl: async (argv, _e, { onHeld }) => {
      assert.deepEqual(argv, ['g-held', '--foreground', '--attend']);
      return onHeld('enforcer dispatch: another dispatcher holds g-held (host h, pid 7, lease until x); not starting a second one\n');
    },
    spawnImpl: (cmd, args, opts) => {
      spawned.push([cmd, args, opts.env]);
      return child;
    },
    heldImpl: async () => heldNow,
    followPollMs: 20,
  });
  await waitFor('it follows', () => spawned.length > 0, 10_000);
  assert.deepEqual(spawned[0][1].slice(1), ['dispatch', 'tail', 'g-held', '--workers']);
  assert.equal(spawned[0][2].ENFORCER_BASE_URL, srv.url, 'the tail is given the server address');
  assert.ok(!Object.values(spawned[0][2]).some((v) => String(v).includes(KEY)), 'and never the key');
  heldNow = false;
  await waitFor('the pane says the dispatcher ended', () => printed.includes('has ended'), 10_000);
  stdin.write('x');
  assert.equal(await done, 0);
  assert.match(printed, /another dispatcher holds g-held/);
});

test('the pane passes the dispatcher flags it was opened with, and only those', { skip: SKIP, timeout: 30_000 }, async (t) => {
  assert.deepEqual(dispatcherFlags([]), []);
  assert.deepEqual(
    dispatcherFlags([
      '--graph',
      'g',
      '--base',
      'http://x',
      '--lite',
      '--workers',
      '2',
      '--allow-lint-warnings',
      '--takeover',
      '--dry-run',
      '--model',
      '--agent',
      'a-1',
      '--context',
      'off',
    ]),
    ['--workers', '2', '--allow-lint-warnings', '--agent', 'a-1', '--context', 'off'],
    "the graph and server are the pane's own, --takeover and --dry-run are never passed, a value flag without a value is dropped",
  );
  const srv = await standIn(t);
  const s = setup(srv, 'g-flags');
  const { herdrContext } = await import('../../src/herdr/context.mjs');
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  let printed = '';
  stdout.on('data', (d) => (printed += d));
  let started = null;
  const done = dispatchPane(herdrContext(s.env), {
    argv: ['--workers', '2', '--allow-lint-warnings'],
    env: { ...s.env },
    io: { stdout, stdin, signals: new EventEmitter() },
    startImpl: async (argv) => {
      started = argv;
      return 0;
    },
  });
  await waitFor('the pane says the dispatcher stopped', () => printed.includes('Press any key'), 10_000);
  assert.deepEqual(started, ['g-flags', '--foreground', '--attend', '--workers', '2', '--allow-lint-warnings']);
  stdin.write('x');
  assert.equal(await done, 0);
});

test('a drain asked for with the stop action leaves no stop file behind once the dispatcher has ended', { skip: SKIP, timeout: 30_000 }, async (t) => {
  const srv = await standIn(t);
  const s = setup(srv, 'g-stopfile');
  const { herdrContext } = await import('../../src/herdr/context.mjs');
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  let printed = '';
  stdout.on('data', (d) => (printed += d));
  const done = dispatchPane(herdrContext(s.env), {
    env: { ...s.env },
    io: { stdout, stdin, signals: new EventEmitter() },
    // a dispatcher that started, was asked to drain (the stop action's file), and ended
    startImpl: async (_argv, _e, { hooks }) => {
      hooks.started({ workers: new Map(), lastNodes: [], attentionOpen: 0, say: () => {}, rescueState: () => ({}) });
      writeFileSync(join(s.state, 'STOP'), '');
      return 0;
    },
  });
  await waitFor('the pane says the dispatcher stopped', () => printed.includes('Press any key'), 10_000);
  assert.ok(!existsSync(join(s.state, 'STOP')), 'the stop file is gone');
  assert.ok(!existsSync(join(s.state, 'herdr-pane.json')));
  stdin.write('x');
  assert.equal(await done, 0);
});

test("a pass does not wait for the host's notifications (one at a time, in order); a failed read keeps the count", {
  skip: SKIP,
  timeout: 30_000,
}, async () => {
  const state = mkdtempSync(join(tmpdir(), 'enf-dnotice-'));
  const gate = (key) => ({ id: `id-${key}`, key, type: 'gate', status: 'active', epoch: 1, title: key, data: {} });
  const gates = [gate('gate-a'), gate('gate-b')];
  let failRead = false;
  const api = {
    async frontier() {
      if (failRead) throw new APIError(503, 'down');
      return gates;
    },
    async reviewOpen() {
      return [];
    },
  };
  const args = defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), repoRoot: join(state, 'none'), noLease: true, attend: true });
  const events = [];
  let release;
  const slow = new Promise((r) => (release = r));
  const hooks = {
    notify: async (title) => {
      events.push(`start ${title}`);
      if (title.includes('gate')) await slow; // Herdr taking its whole timeout
      events.push(`end ${title}`);
    },
  };
  const d = new Dispatcher(api, args, () => {}, api, hooks);
  const t0 = Date.now();
  assert.equal(await d.attention(gates, gates), 2);
  assert.ok(Date.now() - t0 < 2000, 'the pass came back while the first notification was still out');
  await until(() => events.length >= 1, 5000);
  assert.deepEqual(events, ['start Enforcer: gate needs you'], 'the second notification waits for the first: one at a time');
  assert.equal(d.attentionOpen, 2);
  release();
  await d.notices;
  assert.deepEqual(events, [
    'start Enforcer: gate needs you',
    'end Enforcer: gate needs you',
    'start Enforcer: gate needs you',
    'end Enforcer: gate needs you',
  ]);
  // a hook that throws changes nothing, and the next one still goes out
  d.hooks.notify = async () => {
    throw new Error('herdr is gone');
  };
  d.notify('t', 'b');
  let later = false;
  d.hooks.notify = async () => {
    later = true;
  };
  d.notify('t2', 'b2');
  await d.notices;
  assert.ok(later);
  // the plan could not be read this pass: the sidebar's count is what the last pass found, not zero
  failRead = true;
  assert.equal(await d.attention(gates, null), 0);
  assert.equal(d.attentionOpen, 2, 'unchanged by a pass that could not read the plan');
});
