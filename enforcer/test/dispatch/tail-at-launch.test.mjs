// `node --test test/dispatch/tail-at-launch.test.mjs`: a worker is in pids.json from the moment it is launched, and `dispatch
// tail --workers` shows even a short one. The real dispatcher runs as its own process against the stand-in server
// (fixtures/server-e2e), with the stand-in worker holding its run ($HOME/stand-in-hold-ms), on an interval of a minute: the
// pass that launches a worker is then the only pass there is while the checks look, so what they find is what that pass left.
// No model, no network beyond 127.0.0.1.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DOT } from '../../hooks/claude/paths.mjs';
import { APIError } from '../../src/dispatch/api.mjs';
import { defaultArgs, Dispatcher } from '../../src/dispatch/run.mjs';
import { tail } from '../../src/dispatch/tail.mjs';
import { startStandIn } from '../fixtures/server-e2e/stand-in-enforcer.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAUDE = join(ROOT, 'test', 'fixtures', 'server-e2e', 'stand-in-claude.mjs');
const KEY = `env3_${'t'.repeat(43)}`;
chmodSync(CLAUDE, 0o755);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
    const v = await f();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
}

/** A machine signed in to `server`, as `enforcer login` leaves it (server-e2e.test.mjs). */
function machine(server) {
  const home = mkdtempSync(join(tmpdir(), 'enf-tal-'));
  const write = (p, v) => {
    mkdirSync(dirname(join(home, p)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, p), JSON.stringify(v), { mode: 0o600 });
  };
  write('.enforcer/credentials.json', { enforcer: { base_url: server, api_key: KEY } });
  write('.config/enforcer/governor/config.json', { centralUrl: server, shipOn: false });
  write(`${DOT}/settings.json`, { env: {} });
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return home;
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

async function plan(srv, keys = ['step-one']) {
  const call = rest(srv);
  const g = await call('POST', 'graphs', { slug: `tal-${Date.now()}`, name: 'Tail plan', mode: 'dag', dependency_edge_type: 'requires' });
  for (const key of keys) await call('POST', `graphs/${g.id}/nodes`, { key, type: 'task', title: key, data: { acceptance: ['it is done'] } });
  return g.id;
}
const statusOf = async (srv, graph, key) => (await rest(srv)('GET', `graphs/${graph}/nodes?limit=200`)).find((x) => x.key === key)?.status;

/** `enforcer dispatch run --graph <g>`: `workers` slots (one by default), an interval of a minute, as its own process in its own group. */
function dispatcher(srv, graph, { hold, workers = 1 }) {
  const home = machine(srv.url);
  const state = join(home, 'state');
  writeFileSync(join(home, 'stand-in-hold-ms'), String(hold));
  const env = {
    PATH: `${join(home, 'bin')}:${process.env.PATH}`,
    HOME: home,
    TMPDIR: process.env.TMPDIR || tmpdir(),
    LANG: 'C.UTF-8',
    CLAUDE_BIN: CLAUDE,
    ENFORCER_BASE_URL: srv.url,
    ENFORCER_API_KEY: KEY,
  };
  const args = [
    'dispatch',
    'run',
    '--graph',
    graph,
    '--interval',
    '60',
    '--workers',
    String(workers),
    '--repo-root',
    home,
    '--state-dir',
    state,
    '--types',
    'task',
  ];
  const p = spawn(process.execPath, [join(ROOT, 'bin', 'enforcer'), ...args, '--foreground'], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const exit = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
  const log = () => (existsSync(join(state, 'dispatcher.log')) ? readFileSync(join(state, 'dispatcher.log'), 'utf8') : '');
  const pids = () => {
    try {
      return JSON.parse(readFileSync(join(state, 'pids.json'), 'utf8'));
    } catch {
      return null;
    }
  };
  const why = () => `${out}\n${log()}\n${JSON.stringify(pids())}`;
  return { p, home, state, exit, log, pids, why };
}

/** What a test does at its end, last in first out: the dispatcher is stopped while the server it reports to still answers. */
function later(t) {
  const done = [];
  t.after(async () => {
    for (const f of done.reverse()) await f();
  });
  return (f) => done.push(f);
}

/** The end of a test, passed or failed: a stop that gives the step back (SIGHUP) and ends the worker, then nothing left over. */
async function stopped(d) {
  d.p.kill('SIGHUP');
  let timer;
  const gone = await Promise.race([d.exit, new Promise((r) => (timer = setTimeout(() => r(null), 15_000)))]);
  clearTimeout(timer);
  if (!gone) d.p.kill('SIGKILL');
}

test('pids.json lists a worker as soon as it is launched, not one interval later', { timeout: 120_000 }, async (t) => {
  const defer = later(t);
  const srv = await startStandIn({ key: KEY });
  defer(() => srv.close());
  const graph = await plan(srv);
  const d = dispatcher(srv, graph, { hold: 30_000 });
  defer(() => stopped(d));
  // the worker holds its run, so it is running; the next pass is a minute away
  await until(`step-one is claimed\n${d.why()}`, () => existsSync(join(d.home, 'claimed-step-one')));
  const pid = Number(/launch step-one pid=(\d+)/.exec(d.log())?.[1]);
  assert.ok(pid > 0, `the dispatcher says it launched step-one\n${d.why()}`);
  await until(`pids.json lists step-one\n${d.why()}`, () => d.pids()?.workers?.['step-one'] === pid, 10_000);
  const rec = d.pids();
  // the shape older dispatchers and the rescue process read is unchanged
  for (const k of ['dispatcher', 'dispatcherStart', 'host', 'workers', 'meta']) assert.ok(k in rec, `${k} is still in pids.json`);
  assert.equal(rec.dispatcher, d.p.pid);
  assert.deepEqual(Object.keys(rec.workers), ['step-one']);
  assert.equal(typeof rec.meta['step-one'].nonce, 'string', 'with what proves the pid is the worker we launched');
  assert.ok(rec.meta['step-one'].start !== undefined);
  // and it is what `dispatch tail` follows now: the worker's own lines, with no wait for the next pass
  let out = '';
  const ac = new AbortController();
  const tailed = tail({
    state: d.state,
    graph,
    workers: true,
    workersOnly: true,
    pollMs: 20,
    env: {},
    out: (s) => (out += s),
    signal: ac.signal,
  });
  try {
    await until(`tail shows the running worker\n${out}\n${d.why()}`, () => out.includes('[step-one] '), 10_000);
  } finally {
    ac.abort();
    await tailed;
  }
  // stop it: a stop gives the step back and takes the worker off the list
  d.p.kill('SIGHUP');
  await d.exit;
  assert.deepEqual(d.pids()?.workers, {}, 'a worker that has ended is not listed');
});

test('a worker that is done well within the interval still shows in `dispatch tail --workers-only`', { timeout: 120_000 }, async (t) => {
  const defer = later(t);
  const srv = await startStandIn({ key: KEY });
  defer(() => srv.close());
  const graph = await plan(srv);
  const d = dispatcher(srv, graph, { hold: 1500 });
  defer(() => stopped(d));
  let out = '';
  let err = '';
  const ac = new AbortController();
  const tailed = tail({
    state: d.state,
    graph,
    workers: true,
    workersOnly: true,
    pollMs: 20,
    env: {},
    out: (s) => (out += s),
    err: (s) => (err += s),
    signal: ac.signal,
  });
  try {
    await until(`the step is done\n${d.why()}`, async () => (await statusOf(srv, graph, 'step-one')) === 'done');
    await until(`the dispatcher has taken the worker off the list\n${d.why()}`, () => d.pids() && Object.keys(d.pids().workers).length === 0, 15_000);
  } finally {
    ac.abort();
    await tailed;
  }
  assert.match(out, /^\[step-one\] /m, `the short worker's lines came through tail\n${out}\n${err}\n${d.why()}`);
  assert.ok(!out.includes('launch step-one'), 'and they are the worker, not the dispatcher');
  await stopped(d);
});

test('workers launched in one pass are all listed, each with the pid its launch line gives', { timeout: 120_000 }, async (t) => {
  const defer = later(t);
  const srv = await startStandIn({ key: KEY });
  defer(() => srv.close());
  const graph = await plan(srv, ['step-one', 'step-two', 'step-three']);
  const d = dispatcher(srv, graph, { hold: 30_000, workers: 3 });
  defer(() => stopped(d));
  for (const key of ['step-one', 'step-two', 'step-three']) await until(`${key} is claimed\n${d.why()}`, () => existsSync(join(d.home, `claimed-${key}`)));
  const launched = Object.fromEntries([...d.log().matchAll(/launch (step-\w+) pid=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(Object.keys(launched).sort(), ['step-one', 'step-three', 'step-two'], d.why());
  await until(`pids.json lists all three\n${d.why()}`, () => sameWorkers(d.pids()?.workers, launched), 10_000);
  for (const key of Object.keys(launched)) assert.equal(typeof d.pids().meta[key].nonce, 'string', `${key} has its nonce`);
});

test('reap takes the workers it has reaped off pids.json also when the pass fails after the first of them', async () => {
  // no server and no process: the dispatcher's own list, and a reap that ends in an API error after it dropped one worker
  const state = mkdtempSync(join(tmpdir(), 'enf-tal-'));
  const args = defaultArgs({ graph: 'g', stateDir: state, stopFile: join(state, 'STOP'), repoRoot: join(state, 'none') });
  const d = new Dispatcher({}, args, () => {});
  const ended = (key, pid) => ({
    kind: 'merge',
    key,
    node: { id: `id-${key}`, key, type: 'merge' },
    logPath: join(state, `${key}.log`),
    proc: { pid, exited: 0, returncode: 0, start: null, nonce: null }, // not alive
    lastHb: 0,
  });
  d.workers.set('first', ended('first', 4101));
  d.workers.set('second', ended('second', 4102));
  d.finishMerge = async (w) => {
    if (w.key === 'second') throw new APIError(500, 'the server is down'); // the second is reached after the first was dropped
  };
  d.writePids();
  const listed = () => JSON.parse(readFileSync(join(state, 'pids.json'), 'utf8')).workers;
  assert.deepEqual(listed(), { first: 4101, second: 4102 });
  await assert.rejects(d.reap(), (e) => e instanceof APIError);
  assert.deepEqual([...d.workers.keys()], ['second'], 'the first is reaped, the second is kept for the next pass');
  // what `dispatch tail` reads, before the next pass an interval away: the reaped worker is not on it
  assert.deepEqual(listed(), { second: 4102 });
});

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const sameWorkers = (a, b) => Boolean(a) && JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
