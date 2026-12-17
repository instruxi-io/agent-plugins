// The real dispatcher, end to end, against whichever server the environment or the saved sign-in names; nothing but the
// worker's model is replaced (fixtures/server-e2e). One server is the one this machine is signed in to, the other the one
// the environment names: whichever is in use does all the work, and the other is never called.
// ENFORCER_E2E_CORE=<gwlite binary> runs the same against a real Graph Watch Lite core instead of the second stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startStandIn } from '../fixtures/server-e2e/stand-in-enforcer.mjs';
import { DOT } from '../../hooks/claude/paths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAUDE = join(ROOT, 'test', 'fixtures', 'server-e2e', 'stand-in-claude.mjs');
const SAVED = `env3_${'s'.repeat(43)}`;
const LOCAL = 'local-key-of-the-other-server-0000000000000';
const STEPS = ['step-one', 'step-two', 'step-three'];
chmodSync(CLAUDE, 0o755);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await f();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
}

/** A machine signed in to `server`, whose Claude Code exports telemetry there too: the state `enforcer login` leaves. */
function machine(server) {
  const home = mkdtempSync(join(tmpdir(), 'enf-server-e2e-'));
  const write = (p, v) => {
    mkdirSync(dirname(join(home, p)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, p), JSON.stringify(v), { mode: 0o600 });
  };
  write('.enforcer/credentials.json', { enforcer: { base_url: server, api_key: SAVED } });
  write('.config/enforcer/governor/config.json', { centralUrl: server, shipOn: true });
  write(`${DOT}/settings.json`, {
    env: {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_ENDPOINT: `${server}/api/v1/governance/otlp`,
    },
    otelHeadersHelper: `node "${join(home, '.enforcer', 'otel-headers.mjs')}"`,
  });
  writeFileSync(
    join(home, '.enforcer', 'otel-headers.mjs'),
    `await import(${JSON.stringify(pathToFileURL(join(ROOT, 'bin', 'enforcer-headers.mjs')).href)});\n`,
  );
  // preflight asks gh whether it is signed in
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return home;
}
const envOf = (home, extra = {}) => ({
  PATH: `${join(home, 'bin')}:${process.env.PATH}`,
  HOME: home,
  TMPDIR: process.env.TMPDIR || tmpdir(),
  LANG: 'C.UTF-8',
  CLAUDE_BIN: CLAUDE,
  ...extra,
});
const enforcer = (args, env) =>
  new Promise((r) => {
    const p = spawn(process.execPath, [join(ROOT, 'bin', 'enforcer'), ...args], { env, cwd: env.HOME });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => r({ code, out }));
  });

/** Three steps in a row and a gate behind them, made over the API both servers speak. */
async function plan(url, key) {
  const post = async (path, body) => {
    const res = await fetch(`${url}/api/v1/graph/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
    });
    const out = await res.json();
    assert.ok(res.ok, `${path}: ${res.status} ${JSON.stringify(out)}`);
    return out.data;
  };
  const g = await post('graphs', { slug: 'e2e-plan', name: 'E2E plan', mode: 'dag' });
  const nodes = [
    ...STEPS.map((key) => ({ key, type: 'task', title: key, data: { acceptance: ['it is done'] } })),
    { key: 'ship', type: 'gate', title: 'Ship it?' },
  ];
  for (const n of nodes) await post(`graphs/${g.id}/nodes`, n);
  for (let i = 1; i < nodes.length; i++) await post(`graphs/${g.id}/edges`, { from_key: nodes[i].key, to_key: nodes[i - 1].key, type: 'requires' });
  return g.id;
}

async function dispatch(graph, env, name) {
  const dir = join(env.HOME, '.config', 'enforcer', 'dispatch', name);
  const log = () => (existsSync(join(dir, 'dispatcher.log')) ? readFileSync(join(dir, 'dispatcher.log'), 'utf8') : '');
  const started = await enforcer(['dispatch', graph, '--interval', '1', '--workers', '2', '--repo-root', env.HOME, '--attend'], env);
  assert.equal(started.code, 0, started.out);
  const pid = Number(/pid (\d+)/.exec(started.out)?.[1]);
  try {
    await until('the gate is announced', () => log().includes('ATTENTION gate')).catch((e) => assert.fail(`${e.message}\n${started.out}\n${log()}`));
    const status = await enforcer(['dispatch', 'status', graph], env);
    const list = await enforcer(['dispatch', 'status'], env);
    const stopped = await enforcer(['dispatch', 'stop', graph], env);
    assert.equal(stopped.code, 0, stopped.out);
    const workers = readFileSync(join(env.HOME, 'workers.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .sort((a, b) => a.claimed - b.claimed);
    for (let i = 1; i < workers.length; i++)
      assert.ok(workers[i].claimed >= workers[i - 1].reported, 'a step is claimed only after the one before it was reported');
    return { dir, log: log(), status: status.out, list: list.out, workers };
  } finally {
    try {
      process.kill(pid, 'SIGTERM'); // ours; gone already when stop worked
    } catch {}
  }
}

/** Every file under a directory that holds `secret`. */
const holding = (dir, secret) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name), 'utf8').includes(secret))
    .map((e) => join(e.parentPath, e.name));

/** The second server: a stand-in, or a core this test starts with a directory and a port of its own. */
async function otherServer(t) {
  const bin = process.env.ENFORCER_E2E_CORE;
  if (!bin) {
    const s = await startStandIn({ key: LOCAL });
    t.after(() => s.close());
    return { url: s.url, key: LOCAL, requests: s.requests };
  }
  const home = mkdtempSync(join(tmpdir(), 'enf-core-'));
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

test("a server named by base URL and key does all the work, and the saved sign-in's server is never called", { timeout: 120_000 }, async (t) => {
  const usual = await startStandIn({ key: SAVED });
  t.after(() => usual.close());
  const other = await otherServer(t);
  const graph = await plan(other.url, other.key);
  const home = machine(usual.url);
  const env = envOf(home, { ENFORCER_BASE_URL: other.url, ENFORCER_API_KEY: other.key });
  const r = await dispatch(graph, env, `${graph}@127.0.0.1-${new URL(other.url).port}`);

  assert.deepEqual(
    r.workers.map((w) => [w.node, w.error]),
    STEPS.map((s) => [s, null]),
    r.log,
  );
  // the operator exports to the saved sign-in's server; each worker exports to the one it works on, on that one's key
  for (const w of r.workers) assert.deepEqual([w.mcp, w.base, w.exported], [`${other.url}/mcp`, other.url, `${other.url}/api/v1/governance/otlp/v1/logs`]);
  assert.equal(
    JSON.parse(readFileSync(join(home, DOT, 'settings.json'), 'utf8')).env.OTEL_EXPORTER_OTLP_ENDPOINT,
    `${usual.url}/api/v1/governance/otlp`,
    "the operator's settings are untouched",
  );
  assert.deepEqual(usual.requests, [], 'nothing reached the server of the saved sign-in');
  if (other.requests) assert.deepEqual([...new Set(other.requests.map((q) => q.credential))], [other.key], 'one key, its own, reached the other');
  assert.match(r.status, /gates open \(1\)/);
  assert.ok(r.list.includes(`running: ${graph}`), r.list);
  if (process.env.ENFORCER_E2E_CORE) assert.ok(r.status.includes(`answer it in the app that serves ${other.url}`), r.status);
  else assert.ok(r.status.includes(`GRAPH_BASE_URL=${other.url} graphwatch decide ${graph} ship`), r.status);
  assert.deepEqual(holding(join(home, '.config', 'enforcer'), other.key), [], 'the key is in no file that outlives the run');
  if (process.env.ENFORCER_E2E_SHOW) t.diagnostic(`\n${r.log}\n${r.status}\nworkers ${JSON.stringify(r.workers, null, 1)}`);
});

test("without the variables the same machine works on the saved sign-in's server, and the other is never called", { timeout: 120_000 }, async (t) => {
  const usual = await startStandIn({ key: SAVED });
  const other = await startStandIn({ key: LOCAL });
  t.after(() => Promise.all([usual.close(), other.close()]));
  const graph = await plan(usual.url, SAVED);
  const home = machine(usual.url);
  const r = await dispatch(graph, envOf(home), `${graph}@127.0.0.1-${new URL(usual.url).port}`);
  assert.deepEqual(
    r.workers.map((w) => [w.node, w.error]),
    STEPS.map((s) => [s, null]),
    r.log,
  );
  for (const w of r.workers) assert.deepEqual([w.mcp, w.base, w.exported], [`${usual.url}/mcp`, usual.url, `${usual.url}/api/v1/governance/otlp/v1/logs`]);
  assert.deepEqual(other.requests, []);
  assert.deepEqual([...new Set(usual.requests.map((q) => q.credential))], [SAVED]);
  if (process.env.ENFORCER_E2E_SHOW) t.diagnostic(`\n${r.log}\n${[...new Set(usual.requests.map((q) => `${q.method} ${q.path}`))].join('\n')}`);
});
