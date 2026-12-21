// `node test/lite-local.test.mjs`: finding the Graph Watch Lite app on this machine without exported variables
// (src/lite-local.mjs, src/where.mjs; plan WP0.11). A fake Lite home in a temp directory, fake servers on 127.0.0.1 only:
// one that answers as Lite (with and without an instance id), one that holds the port and is not Lite. The token must
// reach the app and nothing else. No network beyond the loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkLite,
  liteHealth,
  liteHome,
  liteTokenFileFor,
  loopbackPort,
  parseRunInfo,
  pidHoldsPort,
  readLiteToken,
  userConfigDir,
} from '../src/lite-local.mjs';
import { dispatchCommand, dispatchDir, graphwatch } from '../src/dispatch/server.mjs';
import { LITE_TOKEN_LABEL, applyServer, resolveServer, useServer, whereInfo, whereText } from '../src/where.mjs';
import { addEnvSecrets, scrubSecrets } from '../src/dispatch/logs.mjs';
import { findConfigLite } from '../src/graph/hooks/common.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'lite-token-0123456789abcdef';
const LITE_HEALTH = '/gwlite.v1.SystemService/Health';
const tmp = () => mkdtempSync(join(tmpdir(), 'lite-local-'));

/** A fake Lite home: run.json (pid, port, optional instance) and the token file. */
function liteDir({ pid = process.pid, port, instance = null, token = TOKEN } = {}) {
  const home = tmp();
  writeFileSync(
    join(home, 'run.json'),
    JSON.stringify({ pid, port, started_at: '2026-12-21T00:00:00Z', version: 'v0.1.18', ...(instance ? { instance } : {}) }),
  );
  writeFileSync(join(home, 'token'), token);
  return home;
}

/**
 * A server on 127.0.0.1 that records every request (method, path, headers, body). `lite`: it answers the app's Health
 * call ({status:'ok'}, plus `instance` when given) and the graph API only for the token; with `gate` it holds a plan of
 * one gate on the frontier (graph g1). `devKey`: a server of its own that is not Lite (404 to Health) and answers the
 * graph list only for that key. Otherwise it is something else on the port: 404 for everything.
 */
async function server({ lite = false, instance = null, devKey = null, gate = false, lapsed = false } = {}) {
  const seen = [];
  const node = { id: 'n-ship', key: 'ship_gate', type: 'gate', status: 'active', title: 'Ship it?', data: { options: ['ship', 'hold'], proceed: ['ship'] } };
  // `lapsed`: a step marked running whose lease ran out, with no dispatcher to take it back (`status` says STRANDED)
  const lost = { id: 'n-lost', key: 'lost', type: 'task', status: 'running', title: 'Lost', lease_expires_at: new Date(Date.now() - 10 * 60000).toISOString() };
  const nodes = lapsed ? [node, lost] : [node];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, headers: req.headers, body });
      const send = (code, b) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (devKey) {
        if (req.headers['x-api-key'] !== devKey) return send(req.url === LITE_HEALTH ? 404 : 401, { error: 'not here' });
        return req.url.startsWith('/api/v1/graph/graphs') ? send(200, { data: [] }) : send(404, { error: 'not here' });
      }
      if (!lite) return send(404, { error: 'not here' });
      if (req.method === 'POST' && req.url === LITE_HEALTH) return send(200, { status: 'ok', ...(instance ? { instance } : {}) });
      if (req.headers['x-api-key'] !== TOKEN) return send(401, { error: { code: 'unauthenticated' } });
      if (gate && req.url.startsWith('/api/v1/graph/graphs/g1/nodes/')) return send(405, { error: 'method_not_allowed' });
      if (gate && req.url.startsWith('/api/v1/graph/graphs/g1/nodes')) return send(200, { data: nodes, meta: { total: nodes.length } });
      if (gate && req.url.startsWith('/api/v1/graph/graphs/g1/frontier')) return send(200, { data: [node] });
      if (req.url.startsWith('/api/v1/graph/graphs')) return req.url.includes('include=') ? send(400, { error: 'bad_query' }) : send(200, { data: [] });
      return send(404, { error: 'route_not_supported' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: /** @type {any} */ (srv.address()).port, seen, close: () => new Promise((r) => srv.close(r)) };
}

/** Whether the token appears anywhere in what a server received. */
const tokenSent = (seen) => seen.some((r) => JSON.stringify(r.headers).includes(TOKEN) || r.body.includes(TOKEN));

/** Run bin/enforcer without blocking this process's fake servers: {code, stdout, stderr}. */
function enforcer(args, { env, cwd }) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [join(ROOT, 'bin', 'enforcer'), ...args], { env: { ...process.env, ...env, ENFORCER_DISPATCH_HANDOFF: '1' }, cwd });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * `dispatch start` or `dispatch stop` in a process of its own, as main() runs them (useServer first, so the environment says
 * which server is in use). The preflight is passed over and the detached dispatcher is not launched (its pid is 4242), and
 * `stop` waits 100 ms for the dispatcher to end, not ten minutes. `env` is all it holds besides PATH: nothing of the shell
 * the test runs in. Returns {code, stdout, stderr}.
 */
function dispatchRun(mode, args, { env, cwd }) {
  const src = (f) => JSON.stringify(pathToFileURL(join(ROOT, 'src', f)).href);
  const script = `
    import { useServer } from ${src('where.mjs')};
    import { start, stop } from ${src('dispatch-command.mjs')};
    const env = { ...process.env };
    const u = await useServer(process.argv.slice(2), { env });
    if (u.error) { process.stderr.write(u.error + '\\n'); process.exit(2); }
    const [mode, ...argv] = u.argv;
    process.exitCode = mode === 'stop'
      ? await stop(argv[0], env, 100)
      : await start(argv, env, { check: async () => [], launch: () => ({ pid: 4242, unref() {} }) });
  `;
  const file = join(tmp(), 'dispatch-run.mjs');
  writeFileSync(file, script);
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [file, mode, ...args], {
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ENFORCER_DISPATCH_HANDOFF: '1', ...env },
      cwd,
    });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A pid that has ended: a child that exited. */
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(r.stdout);
}

test('liteHome: GWLITE_HOME, else the platform config directory plus graphwatch-lite (Go os.UserConfigDir)', () => {
  assert.equal(liteHome({ env: { XDG_CONFIG_HOME: '/x/cfg' }, platform: 'linux' }), '/x/cfg/graphwatch-lite');
  assert.equal(liteHome({ env: { HOME: '/home/me' }, platform: 'linux' }), '/home/me/.config/graphwatch-lite');
  assert.equal(userConfigDir({ env: { XDG_CONFIG_HOME: 'relative' }, platform: 'linux' }), null, 'Go refuses a relative XDG_CONFIG_HOME');
  assert.equal(liteHome({ env: { HOME: '/Users/me' }, platform: 'darwin' }), '/Users/me/Library/Application Support/graphwatch-lite');
  assert.equal(liteHome({ env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, platform: 'win32' }), 'C:\\Users\\me\\AppData\\Roaming\\graphwatch-lite');
  assert.equal(liteHome({ env: { AppData: 'D:\\Profiles\\me' }, platform: 'win32' }), 'D:\\Profiles\\me\\graphwatch-lite');
  assert.equal(liteHome({ env: {}, platform: 'win32' }), null, 'no AppData: no config dir, as in Go');
  assert.equal(liteHome({ env: { GWLITE_HOME: 'C:\\lite\\home', APPDATA: 'C:\\x' }, platform: 'win32' }), 'C:\\lite\\home');
  assert.equal(liteHome({ env: { GWLITE_HOME: 'lite' }, platform: 'win32', cwd: 'C:\\work' }), 'C:\\work\\lite');
  assert.equal(liteHome({ env: { GWLITE_HOME: '/srv/lite/' }, platform: 'linux' }), '/srv/lite/');
  assert.equal(liteHome({ env: { GWLITE_HOME: 'lite' }, platform: 'linux', cwd: '/work' }), '/work/lite');
});

test('parseRunInfo and loopbackPort', () => {
  assert.deepEqual(parseRunInfo('{"pid":12,"port":7717,"started_at":"t","version":"v1"}'), {
    pid: 12,
    port: 7717,
    started_at: 't',
    version: 'v1',
    instance: '',
  });
  assert.equal(parseRunInfo('{"pid":12,"port":7717,"instance":"abc"}').instance, 'abc');
  assert.match(parseRunInfo('nope').error, /not JSON/);
  assert.match(parseRunInfo('{"port":7717}').error, /no process/);
  assert.match(parseRunInfo('{"pid":1,"port":70000}').error, /no port/);
  assert.equal(loopbackPort('http://127.0.0.1:7717'), 7717);
  assert.equal(loopbackPort('http://localhost:9/x'), 9);
  assert.equal(loopbackPort('http://[::1]:9'), 9);
  assert.equal(loopbackPort('https://127.0.0.1:7717'), null);
  assert.equal(loopbackPort('https://api.instruxi.dev'), null);
  assert.equal(loopbackPort('http://10.0.0.1:7717'), null);
});

test('checkLite: no run.json, and a stale run.json whose process has ended, are "not running"; the token is not read', async () => {
  const empty = tmp();
  const none = await checkLite({ env: { GWLITE_HOME: empty } });
  assert.equal(none.running, false);
  assert.match(none.reason, /no run\.json/);
  const s = await server({ lite: true });
  try {
    const home = liteDir({ pid: deadPid(), port: s.port });
    const stale = await checkLite({ env: { GWLITE_HOME: home } });
    assert.equal(stale.running, false);
    assert.match(stale.reason, /has ended/);
    assert.equal(s.seen.length, 0, 'a dead process is not asked anything');
    assert.throws(() => readLiteToken(stale), /not verified/);
    // and the resolver does not take a key from it
    const r = await resolveServer({ env: { GWLITE_HOME: home, ENFORCER_BASE_URL: `http://127.0.0.1:${s.port}` }, cwd: empty });
    assert.equal(r.liteToken, false);
    assert.notEqual(r.credential.source, LITE_TOKEN_LABEL);
    const lite = await resolveServer({ lite: true, env: { GWLITE_HOME: home }, cwd: empty });
    assert.match(lite.error, /--lite: .*has ended/);
  } finally {
    await s.close();
  }
});

test('a port held by something that is not Lite: refused, and the token is never sent to it', async () => {
  const other = await server({ lite: false });
  const cfgHome = tmp();
  try {
    const home = liteDir({ port: other.port });
    const env = { GWLITE_HOME: home, ENFORCER_BASE_URL: `http://127.0.0.1:${other.port}`, ENFORCER_CONFIG_HOME: cfgHome };
    const c = await checkLite({ env, port: other.port });
    assert.equal(c.running, false);
    assert.match(c.reason, /does not answer as Graph Watch Lite/);
    const u = await useServer(['status', 'g1'], { env: { ...env }, cwd: cfgHome });
    assert.equal(u.res.liteToken, false);
    assert.equal(u.res.credential.source, 'none');
    // the dispatcher's own front door, end to end: it asks the port, and sends it no token
    const r = await enforcer(['dispatch', 'status', 'g1'], { env, cwd: cfgHome });
    assert.ok(other.seen.length >= 1, `the port was asked: ${r.stdout}${r.stderr}`);
    assert.equal(other.seen[0].path, '/gwlite.v1.SystemService/Health');
    assert.equal(other.seen[0].headers['x-api-key'], undefined);
    assert.equal(other.seen[0].headers.authorization, undefined);
    assert.equal(tokenSent(other.seen), false, JSON.stringify(other.seen.map((x) => x.path)));
    // --lite names that port too (run.json), and refuses it
    const l = await useServer(['list', '--lite'], { env: { ...env }, cwd: cfgHome });
    assert.match(l.error, /--lite: .*not answer as Graph Watch Lite/);
    assert.equal(tokenSent(other.seen), false);
  } finally {
    await other.close();
  }
});

test('instance: run.json and the Health answer must name the same one; none on either is an older Lite, said so', async () => {
  const a = await server({ lite: true, instance: 'inst-A' });
  const older = await server({ lite: true });
  try {
    const same = await checkLite({ env: { GWLITE_HOME: liteDir({ port: a.port, instance: 'inst-A' }) } });
    assert.equal(same.running, true);
    assert.equal(same.verified, 'instance');
    const other = await checkLite({ env: { GWLITE_HOME: liteDir({ port: a.port, instance: 'inst-B' }) } });
    assert.equal(other.running, false);
    assert.match(other.reason, /another instance/);
    // run.json names none but the port answers one: not the process run.json was written by
    const unnamed = await checkLite({ env: { GWLITE_HOME: liteDir({ port: a.port }) } });
    assert.equal(unnamed.running, false);
    const old = await checkLite({ env: { GWLITE_HOME: liteDir({ port: older.port }) } });
    assert.equal(old.running, true);
    assert.equal(old.verified, 'older');
    const w = await whereInfo({ env: { GWLITE_HOME: liteDir({ port: older.port }) }, cwd: tmp() });
    assert.match(whereText(w), /instance not verified \(older Lite\)/);
    // a mismatch never reads the token
    assert.throws(() => readLiteToken(other), /not verified/);
    assert.equal(tokenSent(a.seen), false);
    const h = await liteHealth(a.port);
    assert.deepEqual(h, { lite: true, instance: 'inst-A', why: null });
  } finally {
    await a.close();
    await older.close();
  }
});

test('an older Lite (no instance in run.json): its process must hold the port, where the system can say', async () => {
  const s = await server({ lite: true });
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    // the checks as their own: run.json's process holds the port, does not, or cannot be told
    for (const [holds, running] of [
      [() => true, true],
      [() => null, true],
      [() => false, false],
    ]) {
      const c = await checkLite({ env: { GWLITE_HOME: liteDir({ port: s.port }) }, holds });
      assert.equal(c.running, running);
      if (running) assert.equal(c.verified, 'older');
      else assert.match(c.reason, /is not held by process \d+, which run\.json names/);
    }
    // an instance id is the proof: the process is not asked about
    const withId = await server({ lite: true, instance: 'inst-A' });
    try {
      const c = await checkLite({ env: { GWLITE_HOME: liteDir({ port: withId.port, instance: 'inst-A' }) }, holds: () => false });
      assert.equal(c.running, true);
      assert.equal(c.verified, 'instance');
    } finally {
      await withId.close();
    }
    assert.equal(pidHoldsPort(process.pid, s.port, { platform: 'darwin' }), null);
    assert.equal(pidHoldsPort(process.pid, s.port, { procDir: join(tmp(), 'no-proc') }), null);
    if (process.platform === 'linux') {
      // on this system, for real: this process holds the app's port; another live process does not
      assert.equal(pidHoldsPort(process.pid, s.port), true);
      assert.equal(pidHoldsPort(other.pid, s.port), false);
      const mine = await checkLite({ env: { GWLITE_HOME: liteDir({ port: s.port }) } });
      assert.equal(mine.running, true);
      // a run.json written for some other process, with a live pid, in front of a Lite it never started: refused, token not read
      const borrowed = await checkLite({ env: { GWLITE_HOME: liteDir({ pid: other.pid, port: s.port }) } });
      assert.equal(borrowed.running, false);
      assert.match(borrowed.reason, /not held by process/);
      assert.throws(() => readLiteToken(borrowed), /not verified/);
      const r = await resolveServer({ lite: true, env: { GWLITE_HOME: liteDir({ pid: other.pid, port: s.port }) }, cwd: tmp() });
      assert.match(r.error, /--lite: .*not held by process/);
    }
  } finally {
    other.kill();
    await s.close();
  }
});

test('--lite and nothing exported: the app address and its token file; the key reaches env (as an export would) and log redaction', async () => {
  const s = await server({ lite: true, instance: 'i1' });
  const cfgHome = tmp();
  try {
    const home = liteDir({ port: s.port, instance: 'i1' });
    const env = { GWLITE_HOME: home, ENFORCER_CONFIG_HOME: cfgHome };
    const r = await resolveServer({ lite: true, graph: 'g1', env, cwd: cfgHome });
    assert.equal(r.server, `http://127.0.0.1:${s.port}`);
    assert.equal(r.serverSource, '--lite');
    assert.deepEqual(r.credential, { source: LITE_TOKEN_LABEL, file: join(home, 'token') });
    assert.ok(!JSON.stringify(r).includes(TOKEN), 'the resolution never carries the secret');
    const w = await whereInfo({ lite: true, graph: 'g1', env, cwd: cfgHome });
    assert.ok(!JSON.stringify(w).includes(TOKEN) && !whereText(w).includes(TOKEN));
    assert.match(w.state_dir, new RegExp(`g1@127\\.0\\.0\\.1-${s.port}$`));
    assert.equal(w.lite.instance, 'instance verified');
    const applied = await applyServer(r, { ...env });
    assert.equal(applied.ENFORCER_BASE_URL, `http://127.0.0.1:${s.port}`);
    assert.equal(applied.ENFORCER_API_KEY, TOKEN);
    assert.equal(scrubSecrets(`key ${TOKEN} here`)[0], 'key [redacted:secret] here');
    // end to end: `dispatch list --lite` reads the app's graphs with its token, nothing exported
    const run = await enforcer(['dispatch', 'list', '--lite'], { env, cwd: cfgHome });
    const out = { code: run.code, o: run.stdout + run.stderr };
    assert.equal(out.code, 0, out.o);
    assert.match(out.o, new RegExp(`no graphs on http://127\\.0\\.0\\.1:${s.port}`));
    const graphCalls = s.seen.filter((x) => x.path.startsWith('/api/v1/graph/'));
    assert.ok(graphCalls.length >= 1 && graphCalls.every((x) => x.headers['x-api-key'] === TOKEN));
    assert.ok(!out.o.includes(TOKEN));
  } finally {
    await s.close();
  }
});

test('the environment pair wins when set; a lone key is not taken for the app a graph.json names', async () => {
  const s = await server({ lite: true });
  try {
    const home = liteDir({ port: s.port });
    const base = `http://127.0.0.1:${s.port}`;
    const cwd = tmp();
    const pair = { GWLITE_HOME: home, ENFORCER_BASE_URL: base, ENFORCER_API_KEY: 'exported-key-123' };
    const r = await resolveServer({ env: pair, cwd });
    assert.equal(r.liteToken, false);
    assert.equal(r.credential.source, 'ENFORCER_API_KEY');
    const env = { ...pair };
    await applyServer(r, env);
    assert.equal(env.ENFORCER_API_KEY, 'exported-key-123');
    // --lite with the pair already naming the app: the pair still wins
    const lite = await resolveServer({ lite: true, env: pair, cwd });
    assert.equal(lite.liteToken, false);
    assert.equal(lite.credential.source, 'ENFORCER_API_KEY');
    // --lite with a pair for another server: the app's own key
    const away = await resolveServer({ lite: true, env: { ...pair, ENFORCER_BASE_URL: 'https://self.example' }, cwd });
    assert.equal(away.liteToken, true);
    // the base alone, no key: the app's token file (the second Lite rule)
    const bare = await resolveServer({ env: { GWLITE_HOME: home, ENFORCER_BASE_URL: `http://localhost:${s.port}/` }, cwd });
    assert.equal(bare.liteToken, true);
    assert.equal(bare.server, base, 'the app is addressed where it listens');
    // a project's graph.json naming the app, with a key exported for the usual server: the app's token, not that key
    mkdirSync(join(cwd, '.enforcer'));
    writeFileSync(join(cwd, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'gp', base_url: base }));
    const proj = await resolveServer({ env: { GWLITE_HOME: home, ENFORCER_API_KEY: 'hosted-key-456' }, cwd: join(cwd, '.enforcer') });
    assert.equal(proj.graph, 'gp');
    assert.equal(proj.liteToken, true);
    const penv = { GWLITE_HOME: home, ENFORCER_API_KEY: 'hosted-key-456' };
    await applyServer(proj, penv);
    assert.equal(penv.ENFORCER_API_KEY, TOKEN);
    assert.equal(penv.ENFORCER_BASE_URL, base);
  } finally {
    await s.close();
  }
});

test('a graph.json naming a loopback port the app does not hold is refused, not sent a key', async () => {
  const other = await server({ lite: false });
  try {
    const cwd = tmp();
    mkdirSync(join(cwd, '.enforcer'));
    writeFileSync(join(cwd, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'gp', base_url: `http://127.0.0.1:${other.port}` }));
    const home = liteDir({ port: other.port });
    const r = await resolveServer({ env: { GWLITE_HOME: home, ENFORCER_API_KEY: 'hosted-key-456' }, cwd });
    assert.match(r.error, /graph\.json names http:\/\/127\.0\.0\.1:\d+, but .*not answer as Graph Watch Lite/);
    assert.equal(tokenSent(other.seen), false);
    assert.ok(!other.seen.some((x) => JSON.stringify(x.headers).includes('hosted-key-456')));
  } finally {
    await other.close();
  }
});

/** A project directory whose .enforcer/graph.json says `cfg`. */
function project(cfg) {
  const cwd = tmp();
  mkdirSync(join(cwd, '.enforcer'));
  writeFileSync(join(cwd, '.enforcer', 'graph.json'), JSON.stringify(cfg));
  return cwd;
}

test('a graph.json naming a loopback server that is not the app is used as named, with the key it names; every dispatch command works there', async () => {
  const lite = await server({ lite: true });
  const dev = await server({ devKey: 'dev-key-789' });
  try {
    const home = liteDir({ port: lite.port });
    const devUrl = `http://127.0.0.1:${dev.port}`;
    const cwd = project({ graph_id: 'gd', base_url: devUrl, api_key_env: 'GRAPH_DEV_KEY' });
    const env = { GWLITE_HOME: home, GRAPH_DEV_KEY: 'dev-key-789', ENFORCER_API_KEY: 'hosted-key-456' };
    const r = await resolveServer({ env, cwd });
    assert.equal(r.error, null);
    assert.equal(r.server, devUrl);
    assert.equal(r.liteToken, false);
    assert.equal(r.credential.source, 'GRAPH_DEV_KEY (named by graph.json)');
    assert.equal(r.dropEnvKey, true, "the key exported for the usual server is not the dev server's");
    assert.ok(!JSON.stringify(r).includes('dev-key-789'), 'the resolution never carries the secret');
    const applied = await applyServer(r, { ...env });
    assert.equal(applied.ENFORCER_BASE_URL, devUrl);
    assert.equal(applied.ENFORCER_API_KEY, 'dev-key-789');
    assert.equal(scrubSecrets('key dev-key-789 here')[0], 'key [redacted:secret] here');
    // the app is reported as it is, on its own port, not as "port not Lite's"
    const w = await whereInfo({ env, cwd });
    assert.equal(w.error, null);
    assert.equal(w.server, devUrl);
    assert.equal(w.lite.running, true);
    assert.equal(w.lite.port, lite.port);
    // no key named, or the one it names is not set: only what the environment gives the usual server, which it does not get
    const noKey = await resolveServer({ env: { GWLITE_HOME: home }, cwd });
    assert.equal(noKey.error, null);
    assert.equal(noKey.credential.source, 'none');
    assert.equal(noKey.keyVar, null);
    // the usual server's own variables cannot be named as its key
    const usual = project({ graph_id: 'gd', base_url: devUrl, api_key_env: 'ENFORCER_API_KEY' });
    const u = await resolveServer({ env, cwd: usual });
    assert.equal(u.keyVar, null);
    assert.equal(u.credential.source, 'none');
    // end to end: list, and status of another graph, are not refused; the dev server gets its key and nothing else's
    const list = await enforcer(['dispatch', 'list'], { env: { ...env, ENFORCER_CONFIG_HOME: tmp() }, cwd });
    assert.equal(list.code, 0, list.stdout + list.stderr);
    assert.match(list.stdout, new RegExp(`no graphs on http://127\\.0\\.0\\.1:${dev.port}`));
    const graphCalls = dev.seen.filter((x) => x.path.startsWith('/api/v1/graph/'));
    assert.ok(graphCalls.length >= 1 && graphCalls.every((x) => x.headers['x-api-key'] === 'dev-key-789'));
    const other = await enforcer(['dispatch', 'status', 'some-other-graph'], { env: { ...env, ENFORCER_CONFIG_HOME: tmp() }, cwd });
    assert.doesNotMatch(other.stderr, /graph\.json names/, other.stdout + other.stderr);
    assert.ok(!dev.seen.some((x) => JSON.stringify(x.headers).includes('hosted-key-456') || JSON.stringify(x.headers).includes(TOKEN)));
    assert.equal(lite.seen.filter((x) => x.path.startsWith('/api/v1/graph/')).length, 0, 'the app was not asked for graphs');
  } finally {
    await lite.close();
    await dev.close();
  }
});

test('a graph.json naming a loopback port when no app runs, or when run.json names that very port but its process has ended', async () => {
  const dev = await server({ devKey: 'dev-key-789' });
  try {
    const devUrl = `http://127.0.0.1:${dev.port}`;
    const cwd = project({ graph_id: 'gd', base_url: devUrl });
    // no app at all: the port is somebody's own server, used as named
    const none = await resolveServer({ env: { GWLITE_HOME: tmp() }, cwd });
    assert.equal(none.error, null);
    assert.equal(none.server, devUrl);
    // run.json says the port is the app's, and its process has ended: refused, and nothing is sent the app's token
    const stale = await resolveServer({ env: { GWLITE_HOME: liteDir({ pid: deadPid(), port: dev.port }) }, cwd });
    assert.match(stale.error, /graph\.json names http:\/\/127\.0\.0\.1:\d+, but Graph Watch Lite is not running/);
    assert.equal(dev.seen.length, 0);
  } finally {
    await dev.close();
  }
});

test('the commands printed for a person reach the app with its key by path, never its value', async () => {
  const s = await server({ lite: true, gate: true });
  try {
    const home = liteDir({ port: s.port });
    const base = `http://127.0.0.1:${s.port}`;
    const gw = graphwatch(base, { GWLITE_HOME: home });
    assert.equal(gw, `ENFORCER_BASE_URL=${base} GRAPH_BASE_URL=${base} ENFORCER_API_KEY="$(cat '${join(home, 'token')}')" graphwatch`);
    assert.ok(!gw.includes(TOKEN));
    assert.equal(liteTokenFileFor(`http://localhost:${s.port}`, { env: { GWLITE_HOME: home } }), join(home, 'token'));
    // not the app's address, or the app is not there: no key to name
    assert.equal(graphwatch('http://127.0.0.1:1', { GWLITE_HOME: home }), 'ENFORCER_BASE_URL=http://127.0.0.1:1 GRAPH_BASE_URL=http://127.0.0.1:1 graphwatch');
    assert.equal(liteTokenFileFor(base, { env: { GWLITE_HOME: liteDir({ pid: deadPid(), port: s.port }) } }), null);
    assert.equal(liteTokenFileFor('https://self.example', { env: { GWLITE_HOME: home } }), null);
    // end to end: `status --lite`, nothing exported
    const cfgHome = tmp();
    const r = await enforcer(['dispatch', 'status', 'g1', '--lite'], { env: { GWLITE_HOME: home, ENFORCER_CONFIG_HOME: cfgHome }, cwd: cfgHome });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
    const m = /answer: ! (.*) decide g1 ship_gate ship\|hold --note "<why>"/.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.equal(m[1], gw);
    const j = await enforcer(['dispatch', 'status', 'g1', '--json', '--lite'], { env: { GWLITE_HOME: home, ENFORCER_CONFIG_HOME: cfgHome }, cwd: cfgHome });
    assert.equal(JSON.parse(j.stdout).needs_you[0].answer, `${gw} decide g1 ship_gate ship|hold --note "<why>"`);
    // the printed prefix, run by a shell, gives graphwatch the app's key
    if (process.platform !== 'win32') {
      const sh = spawnSync('sh', ['-c', `${m[1].replace(/ graphwatch$/, '')} sh -c 'printf %s "$ENFORCER_API_KEY"'`], { encoding: 'utf8' });
      assert.equal(sh.stdout, TOKEN);
    }
  } finally {
    await s.close();
  }
});

test('the enforcer commands printed for a person end in --lite when the server is the app, so they work pasted into a bare shell', async () => {
  const s = await server({ lite: true, gate: true, lapsed: true });
  try {
    const home = liteDir({ port: s.port });
    const base = `http://127.0.0.1:${s.port}`;
    // the command by itself: the app's address and key are found by --lite, so the line holds neither; the data directory goes in
    // front, quoted for the shell when it needs it (a Windows path does), or the pasted line would find the default app instead
    const q = (v) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);
    assert.equal(dispatchCommand('status g1', base, { GWLITE_HOME: home }), `GWLITE_HOME=${q(home)} enforcer dispatch status g1 --lite`);
    if (process.platform !== 'win32') {
      const odd = join(tmp(), "it's here");
      mkdirSync(odd);
      writeFileSync(join(odd, 'run.json'), JSON.stringify({ pid: process.pid, port: s.port, started_at: '2026-12-21T00:00:00Z', version: 'v0.1.18' }));
      writeFileSync(join(odd, 'token'), TOKEN);
      assert.equal(
        dispatchCommand('g1', base, { GWLITE_HOME: odd }),
        `GWLITE_HOME='${odd.replace(/'/g, "'\\''")}' enforcer dispatch g1 --lite`,
        'a path with a quote or a space is quoted for the shell',
      );
    }
    // not the app: its address in front as before, or nothing for the server in use
    assert.equal(dispatchCommand('stop g1', 'http://127.0.0.1:1', { GWLITE_HOME: home }), 'ENFORCER_BASE_URL=http://127.0.0.1:1 enforcer dispatch stop g1');
    assert.equal(dispatchCommand('stop g1', 'https://self.example', { ENFORCER_BASE_URL: 'https://self.example' }), 'enforcer dispatch stop g1');
    assert.equal(
      dispatchCommand('stop g1', base, { GWLITE_HOME: liteDir({ pid: deadPid(), port: s.port }) }),
      `ENFORCER_BASE_URL=${base} enforcer dispatch stop g1`,
    );
    // the key is never in a command it builds
    assert.ok(!dispatchCommand('status g1', base, { GWLITE_HOME: home }).includes(TOKEN));

    // end to end, `status --lite` on a plan with a stranded step and nothing exported: the restart hint is runnable as printed
    const cfgHome = tmp();
    const env = { GWLITE_HOME: home, ENFORCER_CONFIG_HOME: cfgHome };
    const r = await enforcer(['dispatch', 'status', 'g1', '--lite'], { env, cwd: cfgHome });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /STRANDED \(1\)/);
    assert.ok(
      r.stdout.includes(`  restart it: GWLITE_HOME=${q(home)} enforcer dispatch g1 --lite   (it re-claims lapsed nodes on its first pass)\n`),
      r.stdout,
    );
    // no graph named: the line says how to start one on the same server
    const none = await enforcer(['dispatch', 'status', '--lite'], { env, cwd: cfgHome });
    assert.ok(none.stdout.includes(`no dispatcher is running; start one with: GWLITE_HOME=${q(home)} enforcer dispatch <graph> --lite\n`), none.stdout);
    // the line, pasted as printed into a shell that has nothing exported, reaches the app and finds the same step
    if (process.platform !== 'win32') {
      const line = /restart it: (.*?) {3}\(/.exec(r.stdout)[1].replace(/ enforcer dispatch g1 --lite$/, '');
      // (async: the fake app answers from this process, which a synchronous spawn would block)
      const pasted = await new Promise((resolve) => {
        const c = spawn('sh', ['-c', `${line} node ${join(ROOT, 'bin', 'enforcer')} dispatch status g1 --lite`], {
          cwd: cfgHome,
          env: { PATH: process.env.PATH, HOME: cfgHome, ENFORCER_CONFIG_HOME: cfgHome, ENFORCER_DISPATCH_HANDOFF: '1' },
        });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (code) => resolve({ code, out }));
      });
      assert.equal(pasted.code, 0, pasted.out);
      assert.match(pasted.out, /lost: lease lapsed/);
    }
    // the key is on no line it prints, in the text or the JSON: only the path of its file
    const j = await enforcer(['dispatch', 'status', 'g1', '--json', '--lite'], { env, cwd: cfgHome });
    for (const out of [r.stdout, r.stderr, none.stdout, none.stderr, j.stdout, j.stderr]) assert.ok(!out.includes(TOKEN), 'the token value is never printed');
    assert.ok(r.stdout.includes(`ENFORCER_API_KEY="$(cat '${join(home, 'token')}')"`), 'the answer lines name the token file, for the shell to read');
  } finally {
    await s.close();
  }
});

test('start, stop and `one runs on` print commands that end in --lite when the server is the app: pasted into a bare shell they reach it', async () => {
  const s = await server({ lite: true, gate: true });
  try {
    const home = liteDir({ port: s.port });
    const base = `http://127.0.0.1:${s.port}`;
    const q = (v) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);
    const cfgHome = tmp();
    const env = { GWLITE_HOME: home, ENFORCER_CONFIG_HOME: cfgHome, HOME: cfgHome };
    const status = `GWLITE_HOME=${q(home)} enforcer dispatch status g1 --lite`;
    // the dispatcher's state directory for g1 on the app (a name of its own: the same graph id on two servers is two graphs)
    const dir = dispatchDir('g1', { ENFORCER_BASE_URL: base, ENFORCER_CONFIG_HOME: cfgHome });
    const pids = () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'pids.json'), JSON.stringify({ dispatcher: process.pid, server: base, workers: {} }));
    };

    const results = [];
    // `start` is not supported on Windows (it refuses before anything else); `stop` and `one runs on` are
    if (process.platform !== 'win32') {
      // nothing runs: it starts, and says how to see what it does
      const started = await dispatchRun('start', ['g1', '--lite', '--no-routes'], { env, cwd: cfgHome });
      assert.equal(started.code, 0, started.stdout + started.stderr);
      assert.ok(started.stdout.includes(`dispatching g1: pid 4242. See what it is doing: ${status}\n`), started.stdout);
      // one runs (this process stands for it): the refusal to start a second says where to look
      pids();
      const refused = await dispatchRun('start', ['g1', '--lite', '--no-routes'], { env, cwd: cfgHome });
      assert.equal(refused.code, 3, refused.stdout + refused.stderr);
      assert.ok(refused.stderr.includes(`already running for g1 (pid ${process.pid}); see: ${status}\n`), refused.stderr);
      results.push(started, refused);
    }
    pids();

    // stop: the dispatcher does not end within the wait, so it says how to check
    const stopped = await dispatchRun('stop', ['g1', '--lite'], { env, cwd: cfgHome });
    assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
    assert.ok(stopped.stdout.includes(`still draining (pid ${process.pid}); check: ${status}\n`), stopped.stdout);

    // the app is not the server in use (nothing names it): `stop g1` finds no dispatcher there, and names the one on the app
    const other = await dispatchRun('stop', ['g1'], { env, cwd: cfgHome });
    assert.equal(other.code, 0, other.stdout + other.stderr);
    assert.ok(other.stdout.includes('no dispatcher is running for g1\n'), other.stdout);
    assert.ok(other.stdout.includes(`one runs on ${base}: GWLITE_HOME=${q(home)} enforcer dispatch stop g1 --lite\n`), other.stdout);

    // the key is on none of these lines
    for (const r of [...results, stopped, other]) assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'the token value is never printed');
  } finally {
    await s.close();
  }
});

test('the detached dispatcher scrubs the key its environment holds from its logs (it is a process of its own, and a bare token matches no pattern)', () => {
  const key = 'lite-token-for-a-dispatcher-9876543210';
  const line = `worker said {"ENFORCER_API_KEY":"${key}"} and ${key}`;
  assert.equal(scrubSecrets(line)[0], line, 'nothing is registered yet, and no pattern matches a bare token');
  addEnvSecrets({ ENFORCER_API_KEY: `${key}\n`, GRAPH_API_KEY: '', OTHER: 'ignored-value-0000' });
  assert.equal(scrubSecrets(line)[0], 'worker said {"ENFORCER_API_KEY":"[redacted:secret]"} and [redacted:secret]');
  assert.equal(scrubSecrets('ignored-value-0000')[0], 'ignored-value-0000', 'only the two key variables');
  addEnvSecrets({});
});

test('graph hooks: a graph.json naming the app finds its token (findConfigLite); not for something else on the port', async () => {
  const s = await server({ lite: true });
  const other = await server({ lite: false });
  const saved = process.env.GWLITE_HOME;
  try {
    const cwd = tmp();
    mkdirSync(join(cwd, '.enforcer'));
    writeFileSync(join(cwd, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'gh', base_url: `http://localhost:${s.port}` }));
    process.env.GWLITE_HOME = liteDir({ port: s.port });
    const cfg = await findConfigLite(cwd);
    assert.equal(cfg?.api_key, TOKEN);
    assert.equal(cfg?.base_url, `http://127.0.0.1:${s.port}`);
    writeFileSync(join(cwd, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'gh', base_url: `http://127.0.0.1:${other.port}` }));
    process.env.GWLITE_HOME = liteDir({ port: other.port });
    assert.equal(await findConfigLite(cwd), null);
    assert.equal(tokenSent(other.seen), false);
  } finally {
    if (saved === undefined) delete process.env.GWLITE_HOME;
    else process.env.GWLITE_HOME = saved;
    await s.close();
    await other.close();
  }
});

test('enforcer where --json: graph, server, credential label, state dir, Lite state; never the token', async () => {
  const s = await server({ lite: true });
  try {
    const home = liteDir({ port: s.port });
    const cfgHome = tmp();
    const r = await enforcer(['where', 'g9', '--lite', '--json'], { env: { GWLITE_HOME: home, ENFORCER_CONFIG_HOME: cfgHome }, cwd: cfgHome });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!r.stdout.includes(TOKEN));
    const w = JSON.parse(r.stdout);
    assert.equal(w.graph, 'g9');
    assert.equal(w.server, `http://127.0.0.1:${s.port}`);
    assert.equal(w.credential.source, LITE_TOKEN_LABEL);
    assert.equal(w.lite.running, true);
    assert.equal(w.lite.instance, 'instance not verified (older Lite)');
    assert.equal(w.state_dir, join(cfgHome, 'dispatch', `g9@127.0.0.1-${s.port}`));
  } finally {
    await s.close();
  }
});
