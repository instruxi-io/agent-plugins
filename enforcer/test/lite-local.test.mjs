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
import { fileURLToPath } from 'node:url';
import { checkLite, liteHealth, liteHome, loopbackPort, parseRunInfo, readLiteToken, userConfigDir } from '../src/lite-local.mjs';
import { LITE_TOKEN_LABEL, applyServer, resolveServer, useServer, whereInfo, whereText } from '../src/where.mjs';
import { scrubSecrets } from '../src/dispatch/logs.mjs';
import { findConfigLite } from '../src/graph/hooks/common.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'lite-token-0123456789abcdef';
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
 * call ({status:'ok'}, plus `instance` when given) and the graph API only for the token. Otherwise it is something else
 * on the port: 404 for everything.
 */
async function server({ lite = false, instance = null } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, headers: req.headers, body });
      const send = (code, b) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (!lite) return send(404, { error: 'not here' });
      if (req.method === 'POST' && req.url === '/gwlite.v1.SystemService/Health') return send(200, { status: 'ok', ...(instance ? { instance } : {}) });
      if (req.headers['x-api-key'] !== TOKEN) return send(401, { error: { code: 'unauthenticated' } });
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
