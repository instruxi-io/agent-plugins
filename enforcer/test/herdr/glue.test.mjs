// The Herdr glue (src/herdr/), with no real Herdr: a fake `herdr` that records its arguments and environment, a fake
// `graphwatch`, and a fake Graph Watch Lite home whose token is a made-up string. Every recording is searched for that
// string: no key may reach a command line or an environment. Linux and macOS only, as the plugin is.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SKIP = process.platform === 'win32' ? 'the Herdr plugin runs on Linux and macOS only' : false;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = join(ROOT, 'bin', 'enforcer');
// a made-up key: it must never appear in anything recorded
const TOKEN = 'tok-NEVER-SHOWN-5f1c9e7a2b';
const INSTANCE = 'inst-herdr-test';

const D = mkdtempSync(join(tmpdir(), 'herdr-glue-'));
// Nothing of the machine's own may reach these tests: not its saved sign-in (read from HOME and ENFORCER_HOME), not an
// exported server or key. They are set before the glue is loaded, as the sign-in's legacy file is found at load.
for (const k of [
  'ENFORCER_BASE_URL',
  'ENFORCER_API_KEY',
  'ENFORCER_KEY',
  'GRAPH_API_KEY',
  'GRAPH_BASE_URL',
  'GRAPH_AUTH_HELPER',
  'GRAPH_ID',
  'ENFORCER_STATE_DIR',
  'ENFORCER_HERDR_GRAPH',
  'ENFORCER_HERDR_BASE',
  'ENFORCER_HERDR_LITE',
])
  delete process.env[k];
const HOME = join(D, 'home');
mkdirSync(HOME, { recursive: true });
Object.assign(process.env, {
  HOME,
  USERPROFILE: HOME,
  XDG_CONFIG_HOME: join(HOME, '.config'),
  ENFORCER_HOME: join(HOME, '.enforcer'),
  ENFORCER_CONFIG_HOME: join(HOME, '.config', 'enforcer'),
  GOVERNOR_HOME: join(HOME, '.governor'),
});
const { herdrContext, statusFilePath } = await import('../../src/herdr/context.mjs');
const { paneOpenArgs, releaseArgs, reportArgs } = await import('../../src/herdr/herdr.mjs');
const { actionMain, statusAction, statusBody } = await import('../../src/herdr/actions.mjs');
const { attendArgs, checkGraphwatch, logPane, needsYouPane, pickPane, planArgs, reportFor, startReporter, waitForKey } = await import(
  '../../src/herdr/panes.mjs'
);
const { NOT_SIGNED_IN, chooseRow, listPlans, pickLines, pickPlan, pickSources } = await import('../../src/herdr/pick.mjs');
const { chooseGraph, openedValues, readPick, resolveTarget, savePick } = await import('../../src/herdr/resolve.mjs');
const BIN = join(D, 'bin');
const LITE = join(D, 'lite-home');
const STATE = join(D, 'plugin-state');
const WS = join(D, 'workspace');
const REC = join(D, 'rec');
let server;
let port;

const fakeHerdr = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');
if (process.argv[2] === 'notification') process.stdout.write(JSON.stringify({ shown: false, reason: 'disabled' }));
else process.stdout.write('{"ok":true}');
process.exit(Number(process.env.FAKE_HERDR_EXIT || 0));
`;

const fakeGraphwatch = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write('graphwatch ' + (process.env.FAKE_GW_VERSION || 'v0.13.0') + '\\n'); process.exit(0); }
if (argv[0] === '--help') { process.stdout.write(process.env.FAKE_GW_HELP || ''); process.exit(0); }
const rec = (o) => fs.appendFileSync(process.env.FAKE_GW_LOG, JSON.stringify(o) + '\\n');
rec({ argv, env: process.env, pid: process.pid });
if (process.env.FAKE_GW_EXIT) process.exit(Number(process.env.FAKE_GW_EXIT));
const i = argv.indexOf('--status-file');
if (i >= 0) fs.writeFileSync(argv[i + 1], JSON.stringify({ graph: 'g-1', needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you', updated_at: 'now' }));
process.on('SIGHUP', () => { rec({ signal: 'SIGHUP' }); if (i >= 0) fs.writeFileSync(argv[i + 1], JSON.stringify({ graph: 'g-1', needs_you: 2, running: 1, done: 1, total: 8, state: 'stopped' })); process.exit(0); });
process.on('SIGINT', () => { rec({ signal: 'SIGINT' }); process.exit(0); });
setInterval(() => {}, 1000);
`;

before(async () => {
  for (const d of [BIN, LITE, STATE, join(WS, '.enforcer'), REC]) mkdirSync(d, { recursive: true });
  writeFileSync(join(BIN, 'herdr'), fakeHerdr);
  writeFileSync(join(BIN, 'graphwatch'), fakeGraphwatch);
  chmodSync(join(BIN, 'herdr'), 0o755);
  chmodSync(join(BIN, 'graphwatch'), 0o755);
  // the fake Lite app: answers its health call as the instance run.json names; the process run.json names is this one
  server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/gwlite.v1.SystemService/Health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', instance: INSTANCE }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  writeFileSync(join(LITE, 'run.json'), JSON.stringify({ pid: process.pid, port, started_at: 'now', version: 'test', instance: INSTANCE }));
  writeFileSync(join(LITE, 'token'), `${TOKEN}\n`);
  writeFileSync(join(WS, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'g-1', base_url: `http://127.0.0.1:${port}` }));
});

after(() => server?.close());

/** The environment Herdr gives a pane (plan Appendix C), with the fakes first on PATH. */
function herdrEnv(extra = {}, name = 'rec') {
  return {
    ...process.env,
    PATH: `${BIN}${delimiter}${process.env.PATH}`,
    GWLITE_HOME: LITE,
    HERDR_ENV: '1',
    HERDR_BIN_PATH: join(BIN, 'herdr'),
    HERDR_PANE_ID: 'w1:p3',
    HERDR_WORKSPACE_ID: 'w1',
    HERDR_TAB_ID: 'w1:t1',
    HERDR_PLUGIN_ID: 'instruxi.graphwatch',
    HERDR_PLUGIN_ROOT: ROOT,
    HERDR_PLUGIN_STATE_DIR: STATE,
    HERDR_PLUGIN_ENTRYPOINT_ID: 'plan',
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: WS, tab_id: 'w1:t1', focused_pane_id: 'w1:p1', invocation_source: 'api' }),
    FAKE_HERDR_LOG: join(REC, `${name}.herdr.jsonl`),
    FAKE_GW_LOG: join(REC, `${name}.gw.jsonl`),
    ...extra,
  };
}

const lines = (f) =>
  existsSync(f)
    ? readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(50);
  }
  return fn();
}

/** Every file recorded so far must be free of the key. */
function assertNoSecret() {
  for (const f of [REC, STATE]) {
    for (const name of existsSync(f) ? readdirSync(f).filter((n) => !n.endsWith('.tmp')) : []) {
      const text = readFileSync(join(f, name), 'utf8');
      assert.ok(!text.includes(TOKEN), `the key appears in ${name}`);
    }
  }
}

function run(args, env, { stdin = 'pipe' } = {}) {
  const child = spawn(process.execPath, [CLI, 'herdr', ...args], { env, stdio: [stdin, 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  return { child, exited, out: () => out };
}

// ---- placements

test('pane open flags per placement: split and zoomed a target pane, tab a workspace, overlay and popup neither; never --cwd', { skip: SKIP }, () => {
  const ctx = { paneId: 'w1:p3', focusedPaneId: 'w1:p1', workspaceId: 'w1' };
  const tail = (a) => a.slice(8);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'log')), ['split', '--target-pane', 'w1:p3', '--focus']);
  assert.deepEqual(paneOpenArgs(ctx, 'log').slice(0, 8), ['plugin', 'pane', 'open', '--plugin', 'instruxi.graphwatch', '--entrypoint', 'log', '--placement']);
  assert.equal(paneOpenArgs(ctx, 'log')[8], 'split');
  assert.deepEqual(tail(paneOpenArgs(ctx, 'log', { placement: 'zoomed' })), ['zoomed', '--target-pane', 'w1:p3', '--focus']);
  // an action run from no pane splits the context's focused pane
  assert.deepEqual(tail(paneOpenArgs({ ...ctx, paneId: null }, 'log')), ['split', '--target-pane', 'w1:p1', '--focus']);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'plan')), ['tab', '--workspace', 'w1', '--focus']);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'needs-you')), ['popup', '--width', '80%', '--height', '70%', '--focus']);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'plan', { placement: 'overlay' })), ['overlay', '--focus']);
  assert.equal(paneOpenArgs({ ...ctx, paneId: null, focusedPaneId: null }, 'log'), null, 'a split with nothing to split is not attempted');
  assert.equal(paneOpenArgs({ ...ctx, workspaceId: null }, 'plan'), null);
  for (const p of ['plan', 'needs-you', 'log', 'pick']) assert.ok(!paneOpenArgs(ctx, p).includes('--cwd'));
});

test('actions open their pane through HERDR_BIN_PATH with the flags of its placement', { skip: SKIP }, async () => {
  const env = herdrEnv({ HERDR_PLUGIN_ACTION_ID: 'open-log' }, 'actions');
  delete env.HERDR_PANE_ID; // an action invoked from the CLI runs in no pane
  const ctx = herdrContext(env);
  const calls = [];
  const call = async (_c, args) => {
    calls.push(args);
    return { ok: true, out: '{}', err: '' };
  };
  const out = [];
  for (const a of ['open-plan', 'open-needs-you', 'open-log', 'pick']) assert.equal(await actionMain(a, ctx, { env, out: (s) => out.push(s), call }), 0);
  assert.deepEqual(
    calls.map((a) => a.slice(6)),
    [
      ['plan', '--placement', 'tab', '--workspace', 'w1', '--focus'],
      ['needs-you', '--placement', 'popup', '--width', '80%', '--height', '70%', '--focus'],
      ['log', '--placement', 'split', '--target-pane', 'w1:p1', '--focus'],
      ['pick', '--placement', 'popup', '--width', '80%', '--height', '70%', '--focus'],
    ],
  );
  assert.equal(await actionMain('nope', ctx, { env, out: (s) => out.push(s), call }), 2);
  // outside Herdr an action does nothing Herdr-specific
  const none = [];
  assert.equal(
    await actionMain('open-plan', herdrContext({}), {
      env: {},
      out: () => {},
      call: async (_c, a) => {
        none.push(a);
        return { ok: true };
      },
    }),
    2,
  );
  assert.deepEqual(none, []);
});

test('the real herdr caller runs HERDR_BIN_PATH, records nothing secret, and never throws', { skip: SKIP }, async () => {
  const { herdr } = await import('../../src/herdr/herdr.mjs');
  const env = herdrEnv({}, 'caller');
  const prev = { ...process.env };
  Object.assign(process.env, { FAKE_HERDR_LOG: env.FAKE_HERDR_LOG });
  try {
    const ctx = herdrContext(env);
    const r = await herdr(ctx, ['pane', 'list']);
    assert.equal(r.ok, true);
    assert.deepEqual(lines(env.FAKE_HERDR_LOG).at(-1).argv, ['pane', 'list']);
    const missing = await herdr({ ...ctx, bin: join(D, 'no-such-herdr') }, ['pane', 'list']);
    assert.equal(missing.ok, false);
    assert.match(missing.err, /could not run/);
    const off = await herdr({ ...ctx, inHerdr: false }, ['pane', 'list']);
    assert.equal(off.ok, false);
  } finally {
    process.env.FAKE_HERDR_LOG = prev.FAKE_HERDR_LOG;
    if (prev.FAKE_HERDR_LOG === undefined) delete process.env.FAKE_HERDR_LOG;
  }
});

// ---- which graph

test('resolve order: values given at open, then the workspace graph.json, then the last pick, else none (the picker)', { skip: SKIP }, () => {
  const state = mkdtempSync(join(D, 'st-'));
  const bare = mkdtempSync(join(D, 'bare-'));
  const ctx = { workspaceCwd: WS, workspaceId: 'w1', stateDir: state };
  // opened with values: they win over graph.json
  assert.deepEqual(chooseGraph(ctx, { env: { ENFORCER_HERDR_GRAPH: 'g-opened', ENFORCER_HERDR_BASE: 'https://x.example/' } }), {
    graph: 'g-opened',
    base: 'https://x.example',
    lite: false,
    from: 'opened',
  });
  assert.equal(chooseGraph(ctx, { argv: ['--graph', 'g-arg', '--lite'], env: {} }).graph, 'g-arg');
  assert.deepEqual(openedValues(['--graph', 'g-arg', '--lite'], {}), { graph: 'g-arg', base: null, lite: true });
  // graph.json found from the workspace directory (also from below it), over a remembered pick
  savePick(ctx, { graph: 'g-picked', base: 'https://y.example', lite: false });
  const fromFile = chooseGraph(ctx, { env: {} });
  assert.equal(fromFile.graph, 'g-1');
  assert.equal(fromFile.from, join(WS, '.enforcer', 'graph.json'));
  mkdirSync(join(WS, 'sub', 'dir'), { recursive: true });
  assert.equal(chooseGraph({ ...ctx, workspaceCwd: join(WS, 'sub', 'dir') }, { env: {} }).graph, 'g-1');
  // no graph.json: the pick for this workspace
  const noFile = { ...ctx, workspaceCwd: bare, workspaceId: 'w2' };
  assert.equal(chooseGraph(noFile, { env: {} }), null, 'the pick was kept for the other workspace directory');
  savePick(noFile, { graph: 'g-picked', base: null, lite: true });
  assert.deepEqual(chooseGraph(noFile, { env: {} }), { graph: 'g-picked', base: null, lite: true, from: 'picked' });
  assert.deepEqual(readPick(noFile), { graph: 'g-picked', base: null, lite: true });
  // a context that does not know the directory (context.mjs) finds the pick by the workspace's id
  assert.deepEqual(readPick({ workspaceCwd: null, workspaceId: 'w2', stateDir: state }), { graph: 'g-picked', base: null, lite: true });
  // nothing at all: null, and the pane shows the picker
  assert.equal(chooseGraph({ workspaceCwd: bare, workspaceId: 'w9', stateDir: mkdtempSync(join(D, 'st-')) }, { env: {} }), null);
  // GRAPH_ID in Herdr's own environment is not a choice made here
  assert.equal(chooseGraph({ workspaceCwd: bare, stateDir: null }, { env: { GRAPH_ID: 'g-env' } }), null);
});

test('the server for graph.json naming the Lite port: its token file as a path, never the key', { skip: SKIP }, async () => {
  const env = herdrEnv();
  const ctx = herdrContext(env);
  const t = await resolveTarget(ctx, chooseGraph(ctx, { env }), { env });
  assert.equal(t.error, null);
  assert.equal(t.server, `http://127.0.0.1:${port}`);
  assert.equal(t.lite, true);
  assert.equal(t.tokenFile, join(LITE, 'token'));
  assert.ok(!JSON.stringify({ ...t, res: { ...t.res, lite: null } }).includes(TOKEN));
  assert.ok(!Object.values(env).some((v) => String(v).includes(TOKEN)), 'the environment was not given the key');
  assert.deepEqual(planArgs(t, join(STATE, 'g-1.json')), [
    '--graph',
    'g-1',
    '--base',
    `http://127.0.0.1:${port}`,
    '--stay',
    '--layout',
    'auto',
    '--status-file',
    join(STATE, 'g-1.json'),
    '--api-key-file',
    join(LITE, 'token'),
  ]);
  assert.deepEqual(attendArgs(t), ['attend', '--base', `http://127.0.0.1:${port}`, '--api-key-file', join(LITE, 'token'), 'g-1']);
});

// ---- graphwatch version

test('graphwatch must be v0.13.0 or later; a build with no version must have --status-file', { skip: SKIP }, () => {
  const env = (v, help = '') => ({ ...herdrEnv(), FAKE_GW_VERSION: v, FAKE_GW_HELP: help });
  assert.equal(checkGraphwatch({ env: env('v0.13.0') }).ok, true);
  assert.equal(checkGraphwatch({ env: env('v1.2.3') }).ok, true);
  const old = checkGraphwatch({ env: env('v0.12.1-epochs') });
  assert.equal(old.ok, false);
  assert.match(old.problem.join('\n'), /too old.*0\.13\.0/s);
  assert.match(old.problem.join('\n'), /releases/);
  assert.equal(checkGraphwatch({ env: env('dev', '  -status-file string') }).ok, true);
  assert.equal(checkGraphwatch({ env: env('dev', 'no such flag') }).ok, false);
  const none = checkGraphwatch({ env: { ...herdrEnv(), PATH: join(D, 'empty-path') } });
  assert.equal(none.ok, false);
  assert.match(none.problem[0], /not on PATH/);
});

// ---- the status file and the sidebar

test('status file to sidebar report: blocked when something needs you, working when something runs, idle otherwise', { skip: SKIP }, () => {
  assert.deepEqual(reportFor({ needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you' }), {
    state: 'blocked',
    message: '2 need you, 1 running, 1 of 8 done',
  });
  assert.deepEqual(reportFor({ needs_you: 1, running: 0, done: 3, total: 4, state: 'needs_you' }), {
    state: 'blocked',
    message: '1 needs you, 0 running, 3 of 4 done',
  });
  assert.equal(reportFor({ needs_you: 0, running: 2, done: 0, total: 5, state: 'running' }).state, 'working');
  assert.equal(reportFor({ needs_you: 0, running: 0, done: 5, total: 5, state: 'done' }).state, 'idle');
  assert.equal(reportFor({ needs_you: 0, running: 0, done: 0, total: 5, state: 'idle' }).state, 'idle');
  assert.equal(reportFor({ needs_you: 0, running: 0, done: 0, total: 5, state: 'offline' }).state, 'unknown');
  assert.equal(reportFor({ state: 'stopped', needs_you: 2 }), null, 'a viewer that stopped releases the report');
  assert.deepEqual(reportArgs({ paneId: 'w1:p3' }, { state: 'blocked', message: 'm', seq: 5 }), [
    'pane',
    'report-agent',
    'w1:p3',
    '--source',
    'instruxi.graphwatch',
    '--agent',
    'graphwatch',
    '--state',
    'blocked',
    '--message',
    'm',
    '--seq',
    '5',
  ]);
  assert.deepEqual(releaseArgs({ paneId: 'w1:p3' }, { seq: 6 }), [
    'pane',
    'release-agent',
    'w1:p3',
    '--source',
    'instruxi.graphwatch',
    '--agent',
    'graphwatch',
    '--seq',
    '6',
  ]);
});

test('the reporter reports changes only, rate limited, stands back for a dispatcher pane, ignores failures and releases on stop', { skip: SKIP }, async () => {
  const f = join(mkdtempSync(join(D, 'rep-')), 'g.json');
  const calls = [];
  let t = 1_000_000;
  let fail = false;
  let dispatcher = false;
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: !fail, out: '', err: fail ? 'boom' : '' };
  };
  const r = startReporter({ ctx: { paneId: 'w1:p3' }, statusFile: f, call, now: () => t, everyMs: 1e9, dispatcherReports: () => dispatcher });
  const write = (o) => writeFileSync(f, JSON.stringify(o));
  await r.tick();
  assert.equal(calls.length, 0, 'nothing before the file exists');
  write({ needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you' });
  await r.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][8], 'blocked');
  await r.tick();
  assert.equal(calls.length, 1, 'the same report is not sent again');
  write({ needs_you: 0, running: 1, done: 2, total: 8, state: 'running' });
  t += 500;
  await r.tick();
  assert.equal(calls.length, 1, 'at most one report every two seconds');
  t += 2000;
  await r.tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1][8], 'working');
  // a failed report is tried again, and does not throw
  fail = true;
  write({ needs_you: 0, running: 0, done: 8, total: 8, state: 'done' });
  t += 3000;
  await r.tick();
  fail = false;
  t += 3000;
  await r.tick();
  assert.equal(calls.at(-1)[8], 'idle');
  const sent = calls.length;
  // a dispatcher pane reports for this graph: release, and say nothing more
  dispatcher = true;
  t += 3000;
  await r.tick();
  assert.equal(calls.length, sent + 1);
  assert.equal(calls.at(-1)[1], 'release-agent');
  t += 3000;
  await r.tick();
  assert.equal(calls.length, sent + 1);
  dispatcher = false;
  t += 3000;
  await r.tick();
  assert.equal(calls.at(-1)[1], 'report-agent');
  await r.stop();
  assert.equal(calls.at(-1)[1], 'release-agent');
  for (const a of calls) assert.equal(a[2], 'w1:p3', 'reported from this pane');
});

// ---- the plan pane, end to end

test('plan pane: graphwatch owns the terminal with the token FILE, the sidebar shows the plan, SIGHUP stops it and releases the report', {
  skip: SKIP,
}, async () => {
  const env = herdrEnv({}, 'plan');
  const p = run(['pane', 'plan'], env);
  const started = await until(() => lines(env.FAKE_GW_LOG).find((l) => l.argv));
  assert.ok(started, `graphwatch was not started: ${p.out()}`);
  assert.deepEqual(started.argv, [
    '--graph',
    'g-1',
    '--base',
    `http://127.0.0.1:${port}`,
    '--stay',
    '--layout',
    'auto',
    '--status-file',
    join(STATE, 'g-1.w1_p3.json'),
    '--api-key-file',
    join(LITE, 'token'),
  ]);
  const report = await until(() => lines(env.FAKE_HERDR_LOG).find((l) => l.argv[1] === 'report-agent'));
  assert.ok(report, `no report: ${p.out()}`);
  assert.deepEqual(report.argv.slice(0, 11), [
    'pane',
    'report-agent',
    'w1:p3',
    '--source',
    'instruxi.graphwatch',
    '--agent',
    'graphwatch',
    '--state',
    'blocked',
    '--message',
    '2 need you, 1 running, 1 of 8 done',
  ]);
  // closing the pane: Herdr sends SIGHUP twice, a few tens of milliseconds apart
  p.child.kill('SIGHUP');
  await sleep(40);
  p.child.kill('SIGHUP');
  const { code } = await p.exited;
  assert.equal(code, 0, p.out());
  assert.ok(
    lines(env.FAKE_GW_LOG).some((l) => l.signal === 'SIGHUP'),
    'graphwatch was told to stop',
  );
  const last = lines(env.FAKE_HERDR_LOG).at(-1);
  assert.deepEqual(last.argv.slice(0, 7), ['pane', 'release-agent', 'w1:p3', '--source', 'instruxi.graphwatch', '--agent', 'graphwatch']);
  assert.ok(!existsSync(join(STATE, 'g-1.w1_p3.json')), 'the pane takes its status file away when it ends');
  // nothing recorded holds the key: not graphwatch's arguments or environment, not herdr's
  for (const l of [...lines(env.FAKE_GW_LOG), ...lines(env.FAKE_HERDR_LOG)]) {
    assert.ok(!JSON.stringify(l).includes(TOKEN));
    for (const [k, v] of Object.entries(l.env || {})) assert.ok(!String(v).includes(TOKEN), `the key is in ${k}`);
  }
  assertNoSecret();
});

test('the status file is one per plan pane: named by graph and pane, safe in a file name, none outside Herdr', { skip: SKIP }, () => {
  const ctx = (o) => ({ stateDir: STATE, paneId: 'w1:p3', ...o });
  assert.equal(statusFilePath(ctx({}), 'g-1'), join(STATE, 'g-1.w1_p3.json'));
  assert.notEqual(statusFilePath(ctx({}), 'g-1'), statusFilePath(ctx({ paneId: 'w1:p5' }), 'g-1'));
  assert.notEqual(statusFilePath(ctx({}), 'g-1'), statusFilePath(ctx({}), 'g-2'));
  assert.equal(dirname(statusFilePath(ctx({ paneId: '../x/y' }), '../g')), STATE, 'nothing escapes the state directory');
  // a pane with no pane id of its own is told apart by its process
  assert.equal(statusFilePath(ctx({ paneId: null }), 'g-1'), join(STATE, `g-1.pid${process.pid}.json`));
  assert.equal(statusFilePath(ctx({ stateDir: null }), 'g-1'), null);
});

test('two plan panes on one graph: closing one leaves the other its status file and its sidebar row', { skip: SKIP }, async () => {
  const a = herdrEnv({ HERDR_PANE_ID: 'w1:p3' }, 'two-a');
  const b = herdrEnv({ HERDR_PANE_ID: 'w1:p5' }, 'two-b');
  const fa = statusFilePath(herdrContext(a), 'g-1');
  const fb = statusFilePath(herdrContext(b), 'g-1');
  assert.notEqual(fa, fb);
  const pa = run(['pane', 'plan'], a);
  const pb = run(['pane', 'plan'], b);
  const reported = (env) => until(() => lines(env.FAKE_HERDR_LOG).find((l) => l.argv[1] === 'report-agent'));
  const startedA = await until(() => lines(a.FAKE_GW_LOG).find((l) => l.argv));
  const startedB = await until(() => lines(b.FAKE_GW_LOG).find((l) => l.argv));
  assert.ok(startedA && startedB, `${pa.out()} ${pb.out()}`);
  assert.equal(startedA.argv[startedA.argv.indexOf('--status-file') + 1], fa);
  assert.equal(startedB.argv[startedB.argv.indexOf('--status-file') + 1], fb);
  assert.equal((await reported(a))?.argv[2], 'w1:p3', pa.out());
  assert.equal((await reported(b))?.argv[2], 'w1:p5', pb.out());
  // the first pane closes: its viewer writes `stopped` into its own file, and Herdr sends SIGHUP twice
  pa.child.kill('SIGHUP');
  await sleep(40);
  pa.child.kill('SIGHUP');
  assert.equal((await pa.exited).code, 0, pa.out());
  assert.equal(lines(a.FAKE_HERDR_LOG).at(-1).argv[1], 'release-agent');
  assert.ok(!existsSync(fa), 'the closed pane took its own file away');
  assert.ok(existsSync(fb), 'the other pane still has its file');
  assert.notEqual(JSON.parse(readFileSync(fb, 'utf8')).state, 'stopped');
  // the other pane reads its file every second: a few ticks later it has not let go of its row
  await sleep(2500);
  assert.ok(
    !lines(b.FAKE_HERDR_LOG).some((l) => l.argv[1] === 'release-agent'),
    'the pane still open kept the sidebar row (the one that closed wrote its own file)',
  );
  assert.equal(pb.child.exitCode, null);
  pb.child.kill('SIGHUP');
  assert.equal((await pb.exited).code, 0, pb.out());
  assert.equal(lines(b.FAKE_HERDR_LOG).at(-1).argv[1], 'release-agent');
  assert.ok(!existsSync(fb));
});

test('plan pane: SIGINT is passed to graphwatch, and the pane ends with it', { skip: SKIP }, async () => {
  const env = herdrEnv({}, 'sigint');
  const p = run(['pane', 'plan'], env);
  assert.ok(await until(() => lines(env.FAKE_GW_LOG).find((l) => l.argv)), p.out());
  p.child.kill('SIGINT');
  const { code } = await p.exited;
  assert.equal(code, 0, p.out());
  assert.ok(lines(env.FAKE_GW_LOG).some((l) => l.signal === 'SIGINT'));
});

test('an error waits for a key: graphwatch too old, then a key closes the pane', { skip: SKIP }, async () => {
  const env = herdrEnv({ FAKE_GW_VERSION: 'v0.12.1' }, 'old');
  const p = run(['pane', 'plan'], env);
  await until(() => /Press any key/.test(p.out()));
  assert.match(p.out(), /too old/);
  assert.match(p.out(), /github\.com\/instruxi-io\/graphwatch\/releases/);
  await sleep(300);
  assert.equal(p.child.exitCode, null, 'the pane is still open, its message on screen');
  p.child.stdin.write('x');
  const { code } = await p.exited;
  assert.equal(code, 1);
  assert.equal(lines(env.FAKE_GW_LOG).length, 0, 'graphwatch was not started');
});

test('an error waits for a key: graphwatch failing, and a server that cannot be used', { skip: SKIP }, async () => {
  const env = herdrEnv({ FAKE_GW_EXIT: '3' }, 'fails');
  const p = run(['pane', 'plan'], env);
  await until(() => /Press any key/.test(p.out()));
  assert.match(p.out(), /graphwatch exited with 3/);
  p.child.stdin.end();
  assert.equal((await p.exited).code, 1);
  // graph.json names the app's port, and the app is not the one run.json names: refused, with the fix
  const other = mkdtempSync(join(D, 'ws-'));
  mkdirSync(join(other, '.enforcer'));
  writeFileSync(join(other, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'g-2', base_url: `http://127.0.0.1:${port}` }));
  const stale = mkdtempSync(join(D, 'lite-stale-'));
  writeFileSync(join(stale, 'run.json'), JSON.stringify({ pid: 2 ** 22 + 7, port, instance: 'gone' }));
  writeFileSync(join(stale, 'token'), TOKEN);
  const env2 = herdrEnv({ GWLITE_HOME: stale, HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: other }) }, 'stale');
  const q = run(['pane', 'plan'], env2);
  await until(() => /Press any key/.test(q.out()));
  assert.match(q.out(), /cannot reach the server for graph g-2/);
  q.child.stdin.write('\r');
  assert.equal((await q.exited).code, 1);
  assert.equal(lines(env2.FAKE_GW_LOG).length, 0);
});

test('waitForKey ends on a key, on the end of input and on SIGHUP', { skip: SKIP }, async () => {
  const sig = new PassThrough();
  const a = new PassThrough();
  const pa = waitForKey({ stdin: a, signals: sig });
  a.write('k');
  assert.equal(await pa, 'key');
  const b = new PassThrough();
  const pb = waitForKey({ stdin: b, signals: sig });
  b.end();
  assert.equal(await pb, 'end');
  const c = new PassThrough();
  const pc = waitForKey({ stdin: c, signals: sig });
  sig.emit('SIGHUP');
  assert.equal(await pc, 'hangup');
});

// ---- needs-you and log

test('needs-you pane: graphwatch attend with the token file, the graph last', { skip: SKIP }, async () => {
  const env = herdrEnv({ FAKE_GW_EXIT: '0' }, 'attend');
  delete env.HERDR_PANE_ID; // a popup has no pane id
  const p = run(['pane', 'needs-you'], env);
  assert.equal((await p.exited).code, 0, p.out());
  assert.deepEqual(lines(env.FAKE_GW_LOG)[0].argv, ['attend', '--base', `http://127.0.0.1:${port}`, '--api-key-file', join(LITE, 'token'), 'g-1']);
  assert.equal(lines(env.FAKE_HERDR_LOG).length, 0, 'a popup reports nothing');
  assertNoSecret();
});

test('needs-you and log panes in process: the child gets the server address, never the key', { skip: SKIP }, async () => {
  const env = herdrEnv();
  const ctx = herdrContext(env);
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => {
    spawned.push({ cmd, args, env: opts.env });
    const c = new PassThrough();
    // a stand-in child that exits at once
    c.kill = () => true;
    setImmediate(() => c.emit('exit', 0, null));
    return c;
  };
  const io = { stdin: new PassThrough(), stdout: new PassThrough(), signals: new PassThrough() };
  assert.equal(await logPane(ctx, { env, io, spawnImpl }), 0);
  assert.equal(spawned[0].cmd, process.execPath);
  assert.deepEqual(spawned[0].args, [CLI, 'dispatch', 'tail', 'g-1', '--workers']);
  assert.equal(spawned[0].env.ENFORCER_BASE_URL, `http://127.0.0.1:${port}`);
  assert.equal(await needsYouPane(ctx, { env, io, spawnImpl }), 0);
  assert.deepEqual(spawned[1].args, attendArgs({ graph: 'g-1', server: `http://127.0.0.1:${port}`, tokenFile: join(LITE, 'token') }));
  for (const s of spawned) {
    assert.ok(!s.args.join(' ').includes(TOKEN));
    for (const [k, v] of Object.entries(s.env)) assert.ok(!String(v).includes(TOKEN), `the key is in ${k}`);
    assert.equal(s.env.ENFORCER_API_KEY, process.env.ENFORCER_API_KEY);
  }
});

// ---- the picker

const ROWS = [
  { id: 'g-a', name: 'Alpha', state: 'running', needs_you: 0, server: 'https://api.instruxi.dev', label: 'hosted', lite: false },
  { id: 'g-b', name: 'Bravo', state: 'needs you', needs_you: 4, server: `http://127.0.0.1:7717`, label: 'Lite', lite: true },
];

test('picker lines name the server and how many need a person, and fit the width', { skip: SKIP }, () => {
  const l = pickLines(ROWS, 1, { width: 60 });
  assert.match(l[1], /^ {2}Alpha.*0 need you.*hosted/);
  assert.match(l[2], /^> Bravo.*4 need you.*Lite/);
  for (const x of pickLines(ROWS, 0, { width: 30 })) assert.ok(x.length <= 30, x);
});

test('picker: arrow keys choose, Enter opens, q cancels, and raw mode is put back every time', { skip: SKIP }, async () => {
  const sig = new PassThrough();
  const tty = () => {
    const s = new PassThrough();
    const modes = [];
    Object.assign(s, {
      isTTY: true,
      isRaw: false,
      setRawMode: (m) => {
        modes.push(m);
        return s;
      },
    });
    return { s, modes };
  };
  const a = tty();
  const pa = chooseRow(ROWS, { stdin: a.s, stdout: new PassThrough(), signals: sig });
  a.s.write('\x1b[B');
  a.s.write('\r');
  assert.equal((await pa).id, 'g-b');
  assert.deepEqual(a.modes, [true, false]);
  const b = tty();
  const pb = chooseRow(ROWS, { stdin: b.s, stdout: new PassThrough(), signals: sig });
  b.s.write('q');
  assert.equal(await pb, null);
  assert.deepEqual(b.modes, [true, false]);
  const c = tty();
  const pc = chooseRow(ROWS, { stdin: c.s, stdout: new PassThrough(), signals: sig });
  sig.emit('SIGHUP');
  assert.equal(await pc, null);
  assert.deepEqual(c.modes, [true, false]);
  const d = tty();
  const pd = chooseRow(ROWS, { stdin: d.s, stdout: new PassThrough(), signals: sig });
  d.s.write('\x03'); // Ctrl-C
  assert.equal(await pd, null);
  assert.deepEqual(d.modes, [true, false]);
});

test('picker: lists every server, names one that failed, and with nothing to show waits for a key', { skip: SKIP }, async () => {
  const sources = async () => [
    { server: 'https://api.instruxi.dev', lite: false, res: {} },
    { server: 'http://127.0.0.1:7717', lite: true, res: {} },
  ];
  const listImpl = async (s) => {
    if (s.lite) throw new Error('boom');
    return [ROWS[0]];
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let shown = '';
  stdout.on('data', (d) => (shown += d));
  const io = { stdin, stdout, signals: new PassThrough() };
  const p = pickPlan({}, { io, sourcesImpl: sources, listImpl });
  await until(() => shown.includes('Alpha'));
  assert.match(shown, /could not list Lite \(http:\/\/127\.0\.0\.1:7717\): boom/);
  stdin.write('\r');
  assert.deepEqual(await p, { graph: 'g-a', server: 'https://api.instruxi.dev', lite: false });
  // nothing anywhere: the reasons, then a key
  const stdin2 = new PassThrough();
  let shown2 = '';
  const out2 = new PassThrough();
  out2.on('data', (d) => (shown2 += d));
  const q = pickPlan({}, { io: { stdin: stdin2, stdout: out2, signals: new PassThrough() }, sourcesImpl: async () => [], listImpl });
  await until(() => shown2.includes('Press any key'));
  assert.match(shown2, /No server was found/);
  stdin2.write('x');
  assert.deepEqual(await q, { code: 1 });
});

test('picker sources: the workspace server, the signed-in (here hosted) server and the Lite app, each once, with no key', { skip: SKIP }, async () => {
  const env = herdrEnv();
  const ctx = herdrContext(env);
  const src = await pickSources(ctx, { env });
  assert.deepEqual(
    src.map((s) => [s.server, s.lite]),
    [
      [`http://127.0.0.1:${port}`, true],
      ['https://api.instruxi.dev', false],
    ],
  );
  // there is no sign-in here (HOME and the exported variables are this test's own): the hosted service is not asked
  assert.deepEqual(
    src.map((s) => s.signedOut),
    [false, true],
  );
  // with a credential for it, it is
  const signed = await pickSources(ctx, { env: { ...env, ENFORCER_API_KEY: 'made-up-key-not-sent-anywhere' } });
  assert.deepEqual(
    signed.map((s) => [s.lite, s.signedOut]),
    [
      [true, false],
      [false, false],
    ],
  );
  // a workspace naming nothing: hosted, then the Lite app
  const bare = { ...ctx, workspaceCwd: mkdtempSync(join(D, 'bare-')) };
  assert.deepEqual(
    (await pickSources(bare, { env })).map((s) => [s.server, s.lite]),
    [
      ['https://api.instruxi.dev', false],
      [`http://127.0.0.1:${port}`, true],
    ],
  );
  assert.ok(!JSON.stringify(src.map((s) => ({ ...s, res: { ...s.res, lite: null } }))).includes(TOKEN));
});

test('picker with no sign-in: the hosted service is not asked, and the picker says why beside the Lite plans', { skip: SKIP }, async () => {
  const sources = [
    { server: 'https://api.instruxi.dev', lite: false, res: {}, signedOut: true },
    { server: 'http://127.0.0.1:7717', lite: true, res: {}, signedOut: false },
  ];
  const asked = [];
  const listImpl = async (s) => {
    asked.push(s.server);
    return [ROWS[1]];
  };
  const { rows, errors } = await listPlans(sources, { listImpl, fetchImpl: async () => assert.fail('no request goes out for a server with no sign-in') });
  assert.deepEqual(asked, ['http://127.0.0.1:7717']);
  assert.deepEqual(
    rows.map((r) => r.id),
    ['g-b'],
  );
  assert.deepEqual(errors, [{ label: 'hosted (https://api.instruxi.dev)', error: NOT_SIGNED_IN }]);
  assert.match(
    pickLines(rows, 0, { errors, width: 200 }).at(-1),
    /could not list hosted \(https:\/\/api\.instruxi\.dev\): not signed in \(run `enforcer login`\)/,
  );
  // only the hosted service and no sign-in: nothing to choose, and the person is told
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let shown = '';
  stdout.on('data', (d) => (shown += d));
  const p = pickPlan({}, { io: { stdin, stdout, signals: new PassThrough() }, sourcesImpl: async () => [sources[0]], listImpl });
  await until(() => shown.includes('Press any key'));
  assert.match(shown, /Could not list hosted .*not signed in/);
  assert.equal(asked.length, 1, 'still not asked');
  stdin.write('x');
  assert.deepEqual(await p, { code: 1 });
});

test('pick pane: the choice is remembered for the workspace and opens the plan pane as a tab with the graph and server', { skip: SKIP }, async () => {
  const state = mkdtempSync(join(D, 'st-'));
  const env = herdrEnv({ HERDR_PLUGIN_STATE_DIR: state });
  const ctx = { ...herdrContext(env), workspaceCwd: mkdtempSync(join(D, 'ws-')) };
  const calls = [];
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: true, out: '{}', err: '' };
  };
  const io = { stdin: new PassThrough(), stdout: new PassThrough(), signals: new PassThrough() };
  const hosted = { graph: 'g-a', server: 'https://api.instruxi.dev', lite: false };
  assert.equal(await pickPane(ctx, { env, io, call, pickImpl: async () => hosted }), 0);
  assert.deepEqual(calls[0].slice(6), [
    'plan',
    '--placement',
    'tab',
    '--workspace',
    'w1',
    '--env',
    'ENFORCER_HERDR_GRAPH=g-a',
    '--env',
    'ENFORCER_HERDR_BASE=https://api.instruxi.dev',
    '--focus',
  ]);
  assert.deepEqual(readPick(ctx), { graph: 'g-a', base: 'https://api.instruxi.dev', lite: false });
  assert.deepEqual(chooseGraph(ctx, { env: {} }).from, 'picked');
  // a Lite plan is opened as --lite (its port may change), never with a key
  await pickPane(ctx, { env, io, call, pickImpl: async () => ({ graph: 'g-b', server: `http://127.0.0.1:${port}`, lite: true }) });
  assert.deepEqual(calls[1].slice(-4), ['ENFORCER_HERDR_GRAPH=g-b', '--env', 'ENFORCER_HERDR_LITE=1', '--focus']);
  assert.deepEqual(readPick(ctx), { graph: 'g-b', base: null, lite: true });
  for (const a of calls) assert.ok(!a.join(' ').includes(TOKEN));
});

// ---- status

test('status action: one notification with the counts of dispatch status --json; best effort when notifications are off', { skip: SKIP }, async () => {
  const env = herdrEnv({}, 'status');
  const ctx = herdrContext(env);
  const calls = [];
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: true, out: JSON.stringify({ shown: false, reason: 'disabled' }), err: '' };
  };
  const out = [];
  const st = { workers: [{ key: 'w' }], nodes: { total: 8, done: 1, needs_you: 4 } };
  assert.equal(statusBody(st), '4 need you, 1 running, 1 of 8 done');
  let asked = null;
  const code = await statusAction(ctx, {
    env,
    out: (s) => out.push(s),
    call,
    statusImpl: async (t) => {
      asked = t;
      return st;
    },
  });
  assert.equal(code, 0);
  assert.equal(asked.graph, 'g-1');
  assert.equal(asked.server, `http://127.0.0.1:${port}`);
  assert.deepEqual(calls, [['notification', 'show', 'Graph Watch: g-1', '--body', '4 need you, 1 running, 1 of 8 done']]);
  assert.match(out.join(''), /not shown: disabled/);
  // herdr failing is not an error of the action
  const failing = async () => ({ ok: false, out: '', err: 'socket gone' });
  assert.equal(await statusAction(ctx, { env, out: (s) => out.push(s), call: failing, statusImpl: async () => st }), 0);
  assert.match(out.at(-1), /herdr: socket gone/);
});

test('a workspace_cwd that is the plugin directory says nothing about the workspace (it follows the focused pane)', { skip: SKIP }, () => {
  const ctx = herdrContext(herdrEnv({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: ROOT }) }));
  assert.equal(ctx.workspaceCwd, null);
  assert.equal(ctx.workspaceId, 'w1');
});

test('the plan pane moves to the workspace directory, so Herdr keeps it as the workspace directory', { skip: SKIP }, async () => {
  const env = herdrEnv({}, 'cwd');
  const p = run(['pane', 'plan'], env);
  const started = await until(() => lines(env.FAKE_GW_LOG).find((l) => l.argv));
  assert.ok(started, p.out());
  const { readlinkSync } = await import('node:fs');
  if (process.platform === 'linux') assert.equal(readlinkSync(`/proc/${p.child.pid}/cwd`), WS);
  p.child.kill('SIGHUP');
  assert.equal((await p.exited).code, 0);
});

test('outside Herdr (no HERDR_ENV=1) nothing Herdr-specific runs', { skip: SKIP }, () => {
  const ctx = herdrContext({ ...herdrEnv(), HERDR_ENV: '' });
  assert.equal(ctx.inHerdr, false);
  assert.equal(herdrContext(herdrEnv()).inHerdr, true);
  assert.equal(herdrContext(herdrEnv()).workspaceCwd, WS);
});
