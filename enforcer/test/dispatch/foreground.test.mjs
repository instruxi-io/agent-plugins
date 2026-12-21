// `node --test test/dispatch/foreground.test.mjs`: `enforcer dispatch <graph> --foreground` and what a stop does to the
// steps (plan WP2.1, enforcer-dag rule 3). The real dispatcher runs as its own process against the stand-in server
// (fixtures/server-e2e), with the stand-in worker holding its run ($HOME/stand-in-hold-ms); the signals are real. No model, no
// network beyond 127.0.0.1.
// ENFORCER_E2E_CORE=<gwlite binary> runs the give-back checks against a real Graph Watch Lite core instead of the stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startStandIn } from '../fixtures/server-e2e/stand-in-enforcer.mjs';
import { DOT } from '../../hooks/claude/paths.mjs';
import { foregroundOut, guardOutput, heldMessage, leaseHolder, signalExit, signalsFor } from '../../src/dispatch/foreground.mjs';
import { LEASE_KEY } from '../../src/dispatch/lease.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAUDE = join(ROOT, 'test', 'fixtures', 'server-e2e', 'stand-in-claude.mjs');
const KEY = `env3_${'f'.repeat(43)}`;
chmodSync(CLAUDE, 0o755);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await f();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
}

/** A machine signed in to `server`, as `enforcer login` leaves it (server-e2e.test.mjs). */
function machine(server, key) {
  const home = mkdtempSync(join(tmpdir(), 'enf-fg-'));
  const write = (p, v) => {
    mkdirSync(dirname(join(home, p)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, p), JSON.stringify(v), { mode: 0o600 });
  };
  write('.enforcer/credentials.json', { enforcer: { base_url: server, api_key: key } });
  write('.config/enforcer/governor/config.json', { centralUrl: server, shipOn: false });
  write(`${DOT}/settings.json`, { env: {} });
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return home;
}

/** The server the checks run on: the stand-in, or a Graph Watch Lite core of its own (ENFORCER_E2E_CORE). */
async function server(t, { stopRoute = true } = {}) {
  const bin = process.env.ENFORCER_E2E_CORE;
  if (!bin || !stopRoute) {
    const s = await startStandIn({ key: KEY, stopRoute });
    t.after(() => s.close());
    return { url: s.url, key: KEY, requests: s.requests };
  }
  const home = mkdtempSync(join(tmpdir(), 'enf-fg-core-'));
  const core = spawn(bin, ['serve', '--home', home, '--port', '0'], { stdio: 'ignore' });
  t.after(() => core.kill('SIGTERM'));
  const run = await until('the core starts', () => existsSync(join(home, 'run.json')) && JSON.parse(readFileSync(join(home, 'run.json'), 'utf8')));
  const url = `http://127.0.0.1:${run.port}`;
  await until('the core answers', () =>
    fetch(url).then(
      () => true,
      () => false,
    ),
  );
  return { url, key: readFileSync(join(home, 'token'), 'utf8').trim(), requests: null };
}

/** REST on the server in use. */
const rest = (srv) => async (method, path, body) => {
  const res = await fetch(`${srv.url}/api/v1/graph/${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-api-key': srv.key },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const out = await res.json();
  assert.ok(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(out)}`);
  return out.data;
};

/** Two steps that need nothing: one worker slot takes the first, so a drain shows the second is never started. */
async function plan(srv) {
  const call = rest(srv);
  const g = await call('POST', 'graphs', { slug: `fg-${Date.now()}`, name: 'Foreground plan', mode: 'dag', dependency_edge_type: 'requires' });
  for (const key of ['step-one', 'step-two'])
    await call('POST', `graphs/${g.id}/nodes`, { key, type: 'task', title: key, data: { acceptance: ['it is done'] } });
  return g.id;
}

async function nodeState(srv, graph, key) {
  const call = rest(srv);
  const n = (await call('GET', `graphs/${graph}/nodes?limit=200`)).find((x) => x.key === key);
  const runs = await call('GET', `graphs/${graph}/nodes/${n.id}/runs`);
  return { node: n, runs };
}

async function leaseOf(srv, graph) {
  return ((await rest(srv)('GET', `graphs/${graph}/nodes?limit=200`)).find((x) => x.key === LEASE_KEY) || {}).data?.dispatcher ?? null;
}

/**
 * `enforcer dispatch run --graph <g> [--foreground]`: the dispatcher itself, one worker slot, as its own process (the
 * front door's preflight is the background start's, tested elsewhere; the foreground front door runs the same runner).
 */
function dispatcher(srv, graph, { foreground = true, hold = 60_000 } = {}) {
  const home = machine(srv.url, srv.key);
  const state = join(home, 'state');
  writeFileSync(join(home, 'stand-in-hold-ms'), String(hold));
  const env = {
    PATH: `${join(home, 'bin')}:${process.env.PATH}`,
    HOME: home,
    TMPDIR: process.env.TMPDIR || tmpdir(),
    LANG: 'C.UTF-8',
    CLAUDE_BIN: CLAUDE,
    ENFORCER_BASE_URL: srv.url,
    ENFORCER_API_KEY: srv.key,
  };
  const args = ['dispatch', 'run', '--graph', graph, '--interval', '1', '--workers', '1', '--repo-root', home, '--state-dir', state, '--types', 'task'];
  const p = spawn(process.execPath, [join(ROOT, 'bin', 'enforcer'), ...args, ...(foreground ? ['--foreground'] : [])], {
    env,
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const exit = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
  const log = () => (existsSync(join(state, 'dispatcher.log')) ? readFileSync(join(state, 'dispatcher.log'), 'utf8') : '');
  const claimed = (key) =>
    until(`${key} is claimed`, () => existsSync(join(home, `claimed-${key}`))).catch((e) => assert.fail(`${e.message}\n${out}\n${log()}`));
  return { p, home, state, exit, out: () => out, log, claimed };
}

const givenBack = async (srv, graph, key, d) => {
  const { node, runs } = await nodeState(srv, graph, key);
  const why = `${d.out()}\n${d.log()}\n${JSON.stringify({ node, runs }, null, 1)}`;
  assert.equal(node.status, 'ready', `the stopped step is back in ready\n${why}`);
  assert.equal(runs.filter((r) => r.status === 'failed').length, 0, `no failed run, so no failure counted\n${why}`);
  const last = runs.find((r) => r.status === 'cancelled');
  assert.ok(last, `its run is cancelled\n${why}`);
  assert.equal(String(last.error).split(':')[0].trim(), 'stopped', why);
  if (node.rejections != null) assert.equal(node.rejections, 0, why);
  assert.equal(await leaseOf(srv, graph), null, `the dispatcher lease is released\n${why}`);
  return { node, runs };
};

test('SIGHUP twice (a closed pane): the step is back in ready with no failure counted, the second is harmless', { timeout: 120_000 }, async (t) => {
  const srv = await server(t);
  const graph = await plan(srv);
  const d = dispatcher(srv, graph);
  t.after(() => d.p.kill('SIGKILL'));
  await d.claimed('step-one');
  d.p.kill('SIGHUP');
  await sleep(40); // what Herdr sends when a pane closes: SIGHUP twice, a few tens of milliseconds apart
  d.p.kill('SIGHUP');
  const ex = await d.exit;
  assert.deepEqual(ex, { code: 129, signal: null }, `exits 129 on its own, not killed by the second SIGHUP\n${d.out()}\n${d.log()}`);
  await givenBack(srv, graph, 'step-one', d);
  if (srv.requests) assert.equal(srv.requests.filter((q) => q.path.endsWith('/cancel-request')).length, 1, 'the run was asked to stop once');
  assert.match(d.log(), /SIGHUP: step-one stopped -> run \S+ cancelled \(stopped\); the step is given back/);
  assert.ok(d.out().includes('given back'), 'the readable log reached the terminal too');
  assert.ok(readFileSync(join(d.state, 'dispatcher.out'), 'utf8').includes('given back'), 'and dispatcher.out');
});

test('the terminal closed mid-run (EPIPE): the stop still gives the step back', { timeout: 120_000 }, async (t) => {
  const srv = await server(t);
  const graph = await plan(srv);
  const d = dispatcher(srv, graph);
  t.after(() => d.p.kill('SIGKILL'));
  await d.claimed('step-one');
  d.p.stdout.destroy(); // the reading end goes away: every later write fails
  d.p.stderr.destroy();
  d.p.kill('SIGHUP');
  const ex = await d.exit;
  assert.deepEqual(ex, { code: 129, signal: null }, d.log());
  await givenBack(srv, graph, 'step-one', d);
  assert.match(d.log(), /given back/, 'the files carry on');
});

test('SIGINT once drains: no new worker, the running one finishes, exit 0', { timeout: 120_000 }, async (t) => {
  const srv = await server(t);
  const graph = await plan(srv);
  const d = dispatcher(srv, graph, { hold: 3000 });
  t.after(() => d.p.kill('SIGKILL'));
  await d.claimed('step-one');
  d.p.kill('SIGINT');
  const ex = await d.exit;
  assert.deepEqual(ex, { code: 0, signal: null }, `${d.out()}\n${d.log()}`);
  const one = await nodeState(srv, graph, 'step-one');
  assert.equal(one.node.status, 'done', 'the running worker finished its step');
  const two = await nodeState(srv, graph, 'step-two');
  assert.equal(two.runs.length, 0, 'nothing new started after the interrupt');
  assert.equal(await leaseOf(srv, graph), null, 'lease released');
  assert.match(d.log(), /SIGINT: no new workers; 1 running worker\(s\) finish/);
  assert.match(d.log(), /drained: interrupted and no worker running; exiting/);
});

test('SIGINT twice within a few seconds stops now and gives the step back', { timeout: 120_000 }, async (t) => {
  const srv = await server(t);
  const graph = await plan(srv);
  const d = dispatcher(srv, graph);
  t.after(() => d.p.kill('SIGKILL'));
  await d.claimed('step-one');
  d.p.kill('SIGINT');
  await sleep(300);
  d.p.kill('SIGINT');
  const ex = await d.exit;
  assert.deepEqual(ex, { code: 130, signal: null }, d.log());
  await givenBack(srv, graph, 'step-one', d);
});

test('the background dispatcher: SIGTERM gives the step back too', { timeout: 120_000 }, async (t) => {
  const srv = await server(t);
  const graph = await plan(srv);
  const d = dispatcher(srv, graph, { foreground: false });
  t.after(() => d.p.kill('SIGKILL'));
  await d.claimed('step-one');
  d.p.kill('SIGTERM');
  const ex = await d.exit;
  assert.deepEqual(ex, { code: 143, signal: null }, d.log());
  await givenBack(srv, graph, 'step-one', d);
  assert.ok(!existsSync(join(d.state, 'dispatcher.out')), 'the runner tees nothing in the background: its stdout is the file the front door gives it');
});

test('a server without the stop route keeps the old report: the run is failed as orphaned', { timeout: 120_000 }, async (t) => {
  const srv = await server(t, { stopRoute: false });
  const graph = await plan(srv);
  const d = dispatcher(srv, graph);
  t.after(() => d.p.kill('SIGKILL'));
  await d.claimed('step-one');
  d.p.kill('SIGTERM');
  const ex = await d.exit;
  assert.deepEqual(ex, { code: 143, signal: null }, d.log());
  const { node, runs } = await nodeState(srv, graph, 'step-one');
  assert.equal(node.status, 'failed', d.log());
  assert.deepEqual(
    runs.map((r) => [r.status, r.error]),
    [['failed', 'graph-dispatch: orphaned: the dispatcher received SIGTERM and stopped the worker']],
  );
  assert.match(d.log(), /this server cannot stop a run \(no cancel-request route\)/);
  assert.equal(await leaseOf(srv, graph), null, 'lease released');
});

test('--foreground refuses to start while another dispatcher holds the graph, and says who and how to follow it', { timeout: 120_000 }, async (t) => {
  const srv = await server(t);
  const graph = await plan(srv);
  const until = new Date(Date.now() + 600_000).toISOString();
  await rest(srv)('POST', `graphs/${graph}/nodes`, {
    key: LEASE_KEY,
    type: 'ops',
    status: 'done',
    title: 'graph-dispatch lease',
    data: { dispatcher_lease: true, dispatcher: { owner: 'graph-dispatch', host: 'other-box', pid: 4242, nonce: 'n', until } },
  });
  const home = machine(srv.url, srv.key);
  const env = { PATH: `${join(home, 'bin')}:${process.env.PATH}`, HOME: home, TMPDIR: process.env.TMPDIR || tmpdir(), LANG: 'C.UTF-8', CLAUDE_BIN: CLAUDE };
  const r = await new Promise((res) => {
    const p = spawn(process.execPath, [join(ROOT, 'bin', 'enforcer'), 'dispatch', graph, '--foreground', '--repo-root', home], { env, cwd: home });
    let out = '';
    p.stdout.on('data', (x) => (out += x));
    p.stderr.on('data', (x) => (out += x));
    p.on('close', (code) => res({ code, out }));
  });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /another dispatcher holds \S+ \(host other-box, pid 4242, lease until /);
  assert.ok(r.out.includes(`follow it: enforcer dispatch tail ${graph}`), r.out);
  assert.ok(!r.out.includes('in the foreground: pid'), `nothing started\n${r.out}`);
});

test('leaseHolder: a live lease held elsewhere, never this process, never a lapsed one', () => {
  const lease = (d) => [{ key: LEASE_KEY, data: { dispatcher_lease: true, dispatcher: d } }];
  const later = new Date(Date.now() + 60_000).toISOString();
  const before = new Date(Date.now() - 1000).toISOString();
  assert.deepEqual(leaseHolder(lease({ host: 'b', pid: 7, until: later }), { host: 'a' }), { host: 'b', pid: 7, until: later, stale: false });
  assert.equal(leaseHolder(lease({ host: 'b', pid: 7, until: before }), { host: 'a' }), null);
  assert.equal(leaseHolder(lease({ host: 'a', pid: process.pid, until: later }), { host: 'a' }), null);
  assert.equal(leaseHolder(lease(null), { host: 'a' }), null);
  assert.equal(leaseHolder([], { host: 'a' }), null);
  const dead = leaseHolder(lease({ host: hostname(), pid: 99999999, until: later }), { host: hostname(), alive: () => false });
  assert.equal(dead.stale, true);
  assert.match(heldMessage('g1', dead), /--takeover/);
});

test('signals: SIGHUP everywhere Node has it, SIGBREAK on Windows, and the exit codes', () => {
  assert.deepEqual(signalsFor('linux'), ['SIGINT', 'SIGTERM', 'SIGHUP']);
  assert.deepEqual(signalsFor('darwin'), ['SIGINT', 'SIGTERM', 'SIGHUP']);
  assert.deepEqual(signalsFor('win32'), ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']);
  assert.deepEqual(['SIGHUP', 'SIGINT', 'SIGTERM'].map(signalExit), [129, 130, 143]);
});

test('an output error (EIO from a gone terminal) is caught: later lines go to the file only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'enf-fg-out-'));
  const stream = new EventEmitter();
  const written = [];
  stream.write = (s) => written.push(s);
  const guard = guardOutput([stream]);
  const out = foregroundOut(dir, { stream, guard });
  out('one\n');
  stream.emit('error', Object.assign(new Error('write EIO'), { code: 'EIO' }));
  out('two\n');
  assert.deepEqual(written, ['one\n']);
  assert.equal(guard.code, 'EIO');
  assert.equal(readFileSync(join(dir, 'dispatcher.out'), 'utf8'), 'one\ntwo\n');
  const throwing = { on() {}, write: () => assert.fail('not after it threw') };
  throwing.write = () => {
    throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
  };
  const g2 = { gone: false, code: null };
  const out2 = foregroundOut(dir, { stream: throwing, guard: g2 });
  out2('three\n');
  assert.equal(g2.gone, true);
  out2('four\n');
  assert.match(readFileSync(join(dir, 'dispatcher.out'), 'utf8'), /three\nfour\n$/);
});

// the module loads with no signal registered at import time, on any platform
test('importing the dispatcher registers no signal listener', async () => {
  const before = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
  await import(pathToFileURL(join(ROOT, 'src', 'dispatch', 'run.mjs')).href);
  assert.deepEqual(
    ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s)),
    before,
  );
});
