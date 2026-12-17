// One server per process, and each credential only to the server it belongs to. Every case runs both ways: a machine
// signed in to the hosted service with a local server in the environment, and the same machine without it. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DOT } from '../hooks/claude/paths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOSTED = 'https://api.instruxi.dev';
const LOCAL = 'http://127.0.0.1:7999';
const OTHER = 'https://enforcer.example.com';
const SAVED = `env3_${'s'.repeat(43)}`;
const KEY = 'local-server-key-000000000000000000000000000';

const home = mkdtempSync(join(tmpdir(), 'enf-binding-'));
for (const k of Object.keys(process.env)) if (/^(ENFORCER|GRAPH|GOVERNOR|OTEL|CLAUDE|CODEX|GEMINI|GROK)_/.test(k)) delete process.env[k];
Object.assign(process.env, { HOME: home, USERPROFILE: home, ENFORCER_HOME: join(home, '.enforcer'), ENFORCER_CONFIG_HOME: join(home, '.config', 'enforcer') });
const clean = { ...process.env };

const put = (p, v) => {
  mkdirSync(dirname(join(home, p)), { recursive: true });
  writeFileSync(join(home, p), typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 });
};
const GOVERNOR = '.config/enforcer/governor/config.json';

const cred = await import('../src/credentials.mjs');
const config = await import('../src/config.mjs');
const server = await import('../src/dispatch/server.mjs');
const launch = await import('../src/dispatch/launch.mjs');
const { headers } = await import('../src/preflight.mjs');
const { agentAccounts, readAgentKey } = await import('../src/dispatch/agent.mjs');
const { attentionLine } = await import('../src/dispatch/attention.mjs');
const { dispatchClients, parseDispatchArgs, Dispatcher, defaultArgs } = await import('../src/dispatch/run.mjs');
const { APIError } = await import('../src/dispatch/api.mjs');
const { shipOnce } = await import('../lib/governor/core/ship.mjs');
const { attributeSession } = await import('../lib/governor/core/attribution.mjs');
const claudeTelemetry = await import('../lib/governor/adapters/claude-code/telemetry.mjs');
const codexTelemetry = await import('../lib/governor/adapters/codex/telemetry.mjs');

/** The machine: a saved sign-in for `saved` (null: none), and what its shell exports. */
function machine({ saved = HOSTED, env = {} } = {}) {
  for (const k of Object.keys(process.env)) if (!(k in clean)) delete process.env[k];
  Object.assign(process.env, env);
  for (const d of ['.enforcer', '.config', DOT, '.codex', '.gemini', '.grok']) rmSync(join(home, d), { recursive: true, force: true });
  if (saved) put('.enforcer/credentials.json', { enforcer: { base_url: saved, api_key: SAVED } });
}
const local = { ENFORCER_BASE_URL: LOCAL, ENFORCER_API_KEY: KEY };

test('the environment names the server for everything, and without it the saved sign-in does', () => {
  machine({ env: local });
  assert.equal(cred.baseUrl({ centralUrl: OTHER }), LOCAL);
  assert.equal(config.resolveConfig({}).baseUrl, LOCAL);
  assert.equal(config.resolveConfig({}).mcpUrl, `${LOCAL}/mcp`);
  machine({ saved: OTHER, env: {} });
  assert.equal(cred.baseUrl(), OTHER);
  assert.equal(config.resolveConfig({}).baseUrl, OTHER);
  machine({ saved: null });
  put(GOVERNOR, { centralUrl: OTHER });
  assert.equal(cred.baseUrl(), OTHER, "the governor's own server, when nothing else names one");
  assert.equal(config.resolveConfig({}).baseUrl, OTHER, 'and the dispatcher resolves the same one');
  machine({ saved: null });
  assert.equal(config.resolveConfig({}).baseUrl, HOSTED);
});

test('authHeaders: each credential goes to its own server and to no other', async () => {
  machine({ env: local });
  assert.deepEqual(await cred.authHeaders(), { 'X-API-Key': KEY });
  assert.deepEqual(await cred.authHeaders({ to: `${LOCAL}/mcp` }), { 'X-API-Key': KEY });
  assert.deepEqual(await cred.authHeaders({ to: `${HOSTED}/mcp` }), { 'X-API-Key': SAVED }, 'the hosted server may have its own sign-in, never the local key');
  assert.deepEqual(await cred.authHeaders({ to: OTHER }), {});
  machine({ env: { ENFORCER_BASE_URL: LOCAL } });
  assert.deepEqual(await cred.authHeaders(), {}, 'no key set: the saved hosted sign-in is not lent to the local server');
  assert.equal(cred.isFederated(), false);
  machine();
  assert.deepEqual(await cred.authHeaders(), { 'X-API-Key': SAVED });
  assert.deepEqual(await cred.authHeaders({ to: LOCAL }), {});
});

test('authHeaders: a browser sign-in is bound the same way', async () => {
  machine();
  const oauth = {
    access_token: 'oauth-access-token',
    expires_at: new Date(Date.now() + 3600e3).toISOString(),
    refresh_token: 'r',
    client_id: 'c',
    token_endpoint: `${HOSTED}/oauth/token`,
  };
  put('.enforcer/credentials.json', { enforcer: { base_url: HOSTED, oauth } });
  assert.deepEqual(await cred.authHeaders(), { Authorization: 'Bearer oauth-access-token' });
  process.env.ENFORCER_BASE_URL = LOCAL;
  assert.deepEqual(await cred.authHeaders(), {});
});

test('the header helper answers for the server Claude Code names', () => {
  // the OTel helper is the same program, started through the shim `enforcer login` writes (otel-headers.mjs)
  put('shim/otel-headers.mjs', `await import(${JSON.stringify(pathToFileURL(join(ROOT, 'bin', 'enforcer-headers.mjs')).href)});`);
  const run = (file, env) => JSON.parse(spawnSync(process.execPath, [file], { encoding: 'utf8', env: { ...process.env, ...env } }).stdout || '{}');
  const ask = (env) => run(join(ROOT, 'bin', 'enforcer-headers.mjs'), env);
  const askOtel = (env) => run(join(home, 'shim', 'otel-headers.mjs'), env);
  const at = (u) => ({ CLAUDE_CODE_MCP_SERVER_URL: `${u}/mcp` });
  machine({ env: local });
  assert.equal(ask(at(LOCAL))['X-API-Key'], KEY);
  assert.equal(ask(at(HOSTED))['X-API-Key'], SAVED);
  machine({ env: { ENFORCER_BASE_URL: LOCAL } });
  assert.equal(ask(at(LOCAL))['X-API-Key'], undefined);
  machine({ saved: null, env: local });
  assert.equal(ask(at(HOSTED))['X-API-Key'], undefined, 'the local key never reaches the address in .mcp.json');
  assert.equal(askOtel({ OTEL_EXPORTER_OTLP_ENDPOINT: `${HOSTED}/api/v1/governance/otlp` })['X-API-Key'], undefined, 'nor the hosted exporter');
  machine();
  assert.equal(ask(at(HOSTED))['X-API-Key'], SAVED);
  assert.equal(askOtel({ OTEL_EXPORTER_OTLP_ENDPOINT: `${HOSTED}/api/v1/governance/otlp` })['X-API-Key'], SAVED);
});

test('graph calls: the local pair beats a key or a helper set up for the usual server', async () => {
  machine({ env: { ...local, GRAPH_API_KEY: 'hosted-graph-key', GRAPH_AUTH_HELPER: 'echo \'{"X-API-Key":"from-helper"}\'' } });
  assert.deepEqual(await headers(process.env), { 'X-API-Key': KEY });
  const { api, credApi } = await dispatchClients(process.env, headers);
  assert.ok(api.base.startsWith(LOCAL) && credApi.base.startsWith(LOCAL));
  machine({ env: { GRAPH_API_KEY: 'hosted-graph-key' } });
  assert.deepEqual(await headers(process.env), { 'X-API-Key': 'hosted-graph-key' }, 'as ever on the usual server');
  machine({ env: { ENFORCER_BASE_URL: LOCAL } });
  assert.deepEqual(await headers(process.env), {});
});

test("the governor's receipts and attributions go to the server in use, and its record stays with the machine's own", async (t) => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, o) => {
    sent.push([String(url), o?.headers?.['X-API-Key']]);
    return new Response('{"success":true,"data":{}}', { status: 200 });
  });
  machine({ env: local });
  assert.equal(cred.ingestBase({ centralUrl: HOSTED, ingestUrl: 'https://ingest.example.com' }), LOCAL);
  assert.match((await shipOnce({ centralUrl: HOSTED, shipOn: true })).skipped, /belongs to https:\/\/api\.instruxi\.dev/);
  const session = { agent: 'claude', client: 'acme', harness: 'claude', session: 's1' };
  const post = (u, o) => globalThis.fetch(u, o);
  await attributeSession(session, { centralUrl: HOSTED }, { fetchImpl: post });
  assert.ok(sent.length > 0, 'the attribution was sent');
  assert.deepEqual(
    sent.filter(([u, k]) => !u.startsWith(LOCAL) || k === SAVED),
    [],
  );
  machine();
  assert.equal(cred.ingestBase({ centralUrl: HOSTED, ingestUrl: 'https://ingest.example.com' }), 'https://ingest.example.com');
  sent.length = 0;
  await attributeSession(session, { centralUrl: HOSTED }, { fetchImpl: post });
  assert.ok(sent.length > 0 && sent.every(([u, key]) => u.startsWith(HOSTED) && key === SAVED));
});

test('a telemetry export on disk is not rewritten for one shell', async () => {
  machine({ env: local });
  put(`${DOT}/settings.json`, {});
  put('.codex/config.toml', 'model = "x"\n');
  assert.equal((await claudeTelemetry.ensure({ centralUrl: HOSTED })).skipped, claudeTelemetry.REDIRECTED);
  assert.ok((await codexTelemetry.ensure({ centralUrl: HOSTED })).skipped);
  assert.equal(readFileSync(join(home, `${DOT}/settings.json`), 'utf8'), '{}');
  assert.equal(readFileSync(join(home, '.codex/config.toml'), 'utf8'), 'model = "x"\n');
});

const planOf = (harness, args) => launch.adapterFor(harness).plan({ state: home, key: 'n1', args, route: null });
test('claude workers: an MCP connection of their own unless the plugin already names the server', () => {
  machine({ env: local });
  const args = { baseUrl: LOCAL, mcpUrl: `${LOCAL}/mcp`, operatorKey: server.operatorKey(process.env) };
  assert.equal(args.operatorKey, KEY);
  const plan = planOf('claude', args);
  assert.ok(plan.mcpConfig);
  launch.adapterFor('claude').prepare(plan, { state: home, key: 'n1', args, token: KEY });
  assert.deepEqual(JSON.parse(readFileSync(plan.mcpConfig, 'utf8')).mcpServers.enforcer, { type: 'http', url: `${LOCAL}/mcp`, headers: { 'X-API-Key': KEY } });
  const argv = launch.launchCmd('p', 'sonnet', args, 'n1', plan);
  assert.ok(argv.includes('--strict-mcp-config') && !argv.join(' ').includes(KEY));

  machine({ saved: OTHER });
  const own = { baseUrl: OTHER, mcpUrl: `${OTHER}/mcp`, operatorKey: server.operatorKey(process.env) };
  assert.equal(own.operatorKey, null, 'a saved sign-in covers this server');
  const p2 = planOf('claude', own);
  launch.adapterFor('claude').prepare(p2, { state: home, key: 'n1', args: own, token: null });
  const entry = JSON.parse(readFileSync(p2.mcpConfig, 'utf8')).mcpServers.enforcer;
  assert.equal(entry.url, `${OTHER}/mcp`);
  assert.match(entry.headersHelper, /enforcer-headers\.mjs"$/);
  assert.equal(entry.headers, undefined);

  machine();
  const hosted = { baseUrl: HOSTED, mcpUrl: `${HOSTED}/mcp`, operatorKey: server.operatorKey(process.env) };
  assert.deepEqual(planOf('claude', hosted), { mcpConfig: null }, 'hosted with a saved sign-in: exactly as before');
  assert.equal(launch.launchCmd('p', 'sonnet', hosted, 'n1', planOf('claude', hosted)).includes('--mcp-config'), false);
});

test('a graph API on a server of its own: its key is not given to workers', () => {
  machine({ saved: null, env: { GRAPH_BASE_URL: `${LOCAL}/api/v1/graph`, GRAPH_API_KEY: KEY } });
  assert.equal(server.graphElsewhere(process.env), `${LOCAL}/api/v1/graph`);
  assert.equal(server.operatorKey(process.env), null);
});

test('worker telemetry goes to the server in use or nowhere, and a third party collector is left alone', () => {
  const ours = (u) => `${u}/api/v1/governance/otlp`;
  assert.equal(server.exportsElsewhere(LOCAL, ours(HOSTED)), true);
  assert.equal(server.exportsElsewhere(LOCAL, null), true);
  assert.equal(server.exportsElsewhere(HOSTED, ours(LOCAL)), true);
  assert.equal(server.exportsElsewhere(LOCAL, ours(LOCAL)), false);
  assert.equal(server.exportsElsewhere(HOSTED, ours(HOSTED)), false);
  assert.equal(server.exportsElsewhere(HOSTED, null), false);
  assert.equal(server.exportsElsewhere(LOCAL, 'http://collector.example.com:4318'), false);

  machine({ env: local });
  put(`${DOT}/settings.json`, { env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: ours(HOSTED) } });
  put('.codex/config.toml', `[otel]\nexporter = { otlp-http = { endpoint = "${ours(HOSTED)}/v1/logs", protocol = "binary" } }\n`);
  const args = { baseUrl: LOCAL, mcpUrl: `${LOCAL}/mcp` };
  const settings = (a) => JSON.parse(a[a.indexOf('--settings') + 1]);
  // claude: pointed at the server in use for this worker only, credential from the helper (nothing secret in argv)
  const userSettings = readFileSync(join(home, DOT, 'settings.json'), 'utf8');
  const argv = launch.launchCmd('p', 'sonnet', args, 'n1', planOf('claude', args));
  const redirected = settings(argv);
  assert.equal(redirected.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(redirected.env.OTEL_EXPORTER_OTLP_ENDPOINT, ours(LOCAL));
  assert.equal(redirected.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, `${ours(LOCAL)}/v1/logs`);
  assert.equal(redirected.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, `${ours(LOCAL)}/v1/metrics`);
  assert.equal(redirected.env.OTEL_EXPORTER_OTLP_HEADERS, '', "the operator's static headers are not sent to another server");
  assert.match(redirected.otelHeadersHelper, /enforcer-headers\.mjs" --otel$/);
  assert.ok(!argv.join(' ').includes(KEY) && !argv.join(' ').includes(SAVED), 'no credential in argv');
  assert.equal(readFileSync(join(home, DOT, 'settings.json'), 'utf8'), userSettings, "the operator's settings file is untouched");
  // an operator who turned telemetry off keeps it off
  put(GOVERNOR, { telemetryOn: false });
  assert.equal(settings(launch.launchCmd('p', 'sonnet', args, 'n1', planOf('claude', args))).env.CLAUDE_CODE_ENABLE_TELEMETRY, '0');
  rmSync(join(home, GOVERNOR));
  assert.ok(launch.launchCmd('p', null, args, 'n1', { ...planOf('codex', args), harness: 'codex' }).includes('otel.exporter="none"'));
  assert.deepEqual(launch.adapterFor('gemini').prepare(planOf('gemini', args)).env, { GEMINI_TELEMETRY_ENABLED: 'false' });

  delete process.env.ENFORCER_BASE_URL;
  const hosted = { baseUrl: HOSTED, mcpUrl: `${HOSTED}/mcp` };
  assert.equal(settings(launch.launchCmd('p', 'sonnet', hosted, 'n1', planOf('claude', hosted))).env, undefined);
  assert.ok(!launch.launchCmd('p', null, hosted, 'n1', { ...planOf('codex', hosted), harness: 'codex' }).includes('otel.exporter="none"'));
  assert.deepEqual(planOf('gemini', hosted), {});
});

test("a redirected worker's OTel helper prints the key of the server its exporter names, and no other", () => {
  machine();
  const helper = join(ROOT, 'bin', 'enforcer-headers.mjs');
  const run = (env) => JSON.parse(spawnSync(process.execPath, [helper, '--otel'], { env: { ...process.env, ...env }, encoding: 'utf8' }).stdout);
  const otlp = `${LOCAL}/api/v1/governance/otlp`;
  // the worker's environment: the dispatch server, its key, and the exporter --settings points at it
  assert.deepEqual(run({ ...local, OTEL_EXPORTER_OTLP_ENDPOINT: otlp }), { 'X-API-Key': KEY });
  // an exporter that names another server never gets the local key
  assert.notDeepEqual(run({ ...local, OTEL_EXPORTER_OTLP_ENDPOINT: `${HOSTED}/api/v1/governance/otlp` }), { 'X-API-Key': KEY });
});

test('codex: the MCP address is the server in use, and ENFORCER_MCP_URL only when it is on that server', () => {
  const url = (args) => /url="([^"]+)"/.exec(launch.launchCmd('p', null, args, 'n1', { codexHome: null, harness: 'codex' }).join(' '))[1];
  machine({ env: { ENFORCER_MCP_URL: `${HOSTED}/mcp` } });
  assert.equal(url({ mcpUrl: `${LOCAL}/mcp` }), `${LOCAL}/mcp`);
  process.env.ENFORCER_MCP_URL = `${LOCAL}/other-mcp`;
  assert.equal(url({ mcpUrl: `${LOCAL}/mcp` }), `${LOCAL}/other-mcp`);
  assert.equal(url({ mcpUrl: `${HOSTED}/mcp` }), `${HOSTED}/mcp`);
});

test('gemini and grok take their server from their own files: refused unless those name the one in use', () => {
  machine();
  for (const [h, file] of [
    ['gemini', '.gemini/settings.json'],
    ['grok', '.grok/config.toml'],
  ]) {
    const problem = launch.adapterFor(h).serverProblem;
    assert.equal(problem(HOSTED), null);
    assert.match(problem(LOCAL), new RegExp(`^${h} takes its Enforcer server`));
    put(file, `url = "${LOCAL}/mcp"`);
    assert.equal(problem(LOCAL), null);
  }
});

test("a worker's governor lane carries no address of another server", () => {
  machine({ env: local });
  put(GOVERNOR, { centralUrl: OTHER, ingestUrl: 'https://ingest.example.com', shipOn: true });
  const lane = (key, base) => JSON.parse(readFileSync(join(launch.governorLane({ agentKey: key }, process.env, base), 'config.json'), 'utf8'));
  assert.deepEqual(lane(KEY, LOCAL), { shipOn: true });
  machine();
  put(GOVERNOR, { centralUrl: HOSTED, shipOn: true });
  assert.deepEqual(lane('agent-key', HOSTED), { centralUrl: HOSTED, shipOn: true });
  machine({ saved: OTHER });
  put(GOVERNOR, { shipOn: true });
  assert.deepEqual(lane('agent-key', OTHER), { shipOn: true, centralUrl: OTHER });
});

test("an agent's keychain key is looked up for the server in use", () => {
  machine({ env: { ENFORCER_BASE_URL: LOCAL } });
  assert.deepEqual(agentAccounts('Bot'), ['Bot@127.0.0.1:7999'], "the machine's own Bot key is for another server");
  const keychain = (have) => (_cmd, args) => ({
    status: have[args.at(-1) === '-w' ? args.at(-2) : args.at(-1)] ? 0 : 1,
    stdout: have[args.at(-1) === '-w' ? args.at(-2) : args.at(-1)] || '',
  });
  assert.equal(readAgentKey('Bot', process.env, keychain({ Bot: 'hosted-agent-key' })), null);
  assert.equal(readAgentKey('Bot', process.env, keychain({ 'Bot@127.0.0.1:7999': 'local-agent-key' })), 'local-agent-key');
  machine();
  assert.equal(readAgentKey('Bot', process.env, keychain({ Bot: 'hosted-agent-key' })), 'hosted-agent-key');
});

test('state: one directory per graph and server, the plain name on the hosted service', () => {
  machine();
  const root = join(home, '.config', 'enforcer', 'dispatch');
  const dir = () => parseDispatchArgs(['g1', '--repo-root', home]).stateDir;
  assert.equal(dir(), join(root, 'g1'));
  Object.assign(process.env, local);
  assert.equal(dir(), join(root, 'g1@127.0.0.1-7999'));
  put('.config/enforcer/dispatch/g1/pids.json', { dispatcher: 1 });
  put('.config/enforcer/dispatch/g1@127.0.0.1-7999/pids.json', { dispatcher: 2, server: LOCAL });
  assert.deepEqual(
    server.dispatchStates().map((s) => [s.graph, s.server, s.dispatcher]),
    [
      ['g1', HOSTED, 1],
      ['g1', LOCAL, 2],
    ],
  );
  assert.equal(server.onServer(LOCAL), '');
  assert.equal(server.onServer(HOSTED), `ENFORCER_BASE_URL=${HOSTED} `);
});

test('the command that answers a gate reaches the server in use', async () => {
  machine();
  const gate = { kind: 'gate', ref: 'ship', why: 'Ship it?' };
  assert.ok(attentionLine(gate, 'g1', { gw: server.graphwatch(HOSTED) }).includes('! graphwatch decide g1 ship'));
  assert.ok(attentionLine(gate, 'g1', { gw: server.graphwatch(LOCAL) }).includes(`GRAPH_BASE_URL=${LOCAL} graphwatch decide g1 ship`));
  const refuse = (status, error) => async () => {
    throw new APIError(status, JSON.stringify({ error }));
  };
  assert.equal(await server.takesDecisions(refuse(404, 'route_not_supported'), 'g1'), false);
  assert.equal(await server.takesDecisions(refuse(405, 'method_not_allowed'), 'g1'), true);
  const d = new Dispatcher(
    { call: refuse(404, 'route_not_supported') },
    { ...defaultArgs(), graph: 'g1', stateDir: join(home, 'st'), repoRoot: home, baseUrl: LOCAL },
  );
  assert.deepEqual(await d.answering(), { instead: `answer it in the app that serves ${LOCAL}` });
});

test('a server without worker credentials is an older server; a refusal by one that has them still stops the launch', () => {
  const e = (status, body) => new APIError(status, body);
  assert.equal(server.noSuchRoute(e(404, '{"error":"route_not_supported"}'), LOCAL), true);
  assert.equal(server.noSuchRoute(e(404, '404 page not found'), LOCAL), true);
  assert.equal(server.noSuchRoute(e(404, '{"error":"agent_not_found"}'), LOCAL), false);
  assert.equal(server.noSuchRoute(e(403, '{"error":"forbidden"}'), LOCAL), false);
  assert.equal(server.noSuchRoute(e(404, '404 page not found'), HOSTED), false);
});

test('login status on a server without accounts does not call the key refused', async () => {
  const bare = createServer((_q, res) => res.writeHead(404).end('404 page not found'));
  await new Promise((r) => bare.listen(0, '127.0.0.1', () => r(null)));
  const url = `http://127.0.0.1:${bare.address().port}`;
  machine({ env: { ENFORCER_BASE_URL: url, ENFORCER_API_KEY: KEY } });
  const { stdout } = await promisify(execFile)(process.execPath, [join(ROOT, 'bin', 'enforcer'), 'login', 'status'], { env: process.env });
  bare.close();
  assert.match(stdout, /does not say who it belongs to/);
  assert.ok(stdout.includes(url) && !stdout.includes(KEY));
});

test.after(() => existsSync(home) && rmSync(home, { recursive: true, force: true }));
