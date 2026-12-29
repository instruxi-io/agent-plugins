// `enforcer herdr install` and `enforcer herdr doctor` (src/herdr/install.mjs, doctor.mjs), and the sidebar tokens the plan
// pane reports for the snippet install prints. No real Herdr: a fake `herdr` and a fake `graphwatch` that record their
// arguments and environment (helpers.mjs, the ones glue.test.mjs uses), a fake Graph Watch Lite app on loopback, and a
// made-up key that must never appear in anything printed or recorded. Linux and macOS only, as the plugin is.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lines, sleep, startFakeLite, until, writeFakes } from './helpers.mjs';

const SKIP = process.platform === 'win32' ? 'the Herdr plugin runs on Linux and macOS only' : false;
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI = join(ROOT, 'bin', 'enforcer');
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
// a made-up key: it must never appear in anything printed or recorded
const TOKEN = 'tok-NEVER-SHOWN-7d2e91c4a8';
const ENV_KEY = 'sk-env-NEVER-SHOWN-3b6f0a';

const D = mkdtempSync(join(tmpdir(), 'herdr-setup-'));
// Nothing of the machine's own may reach these tests: not its saved sign-in, not an exported server or key.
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
  'HERDR_ENV',
  'HERDR_BIN_PATH',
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
const { DOCTOR_HELP, runDoctor, doctorText, doctorMain, fill } = await import('../../src/herdr/doctor.mjs');
const { herdrConfigFile, installMain, linkFix } = await import('../../src/herdr/install.mjs');
const { pluginStateDir } = await import('../../src/herdr/context.mjs');
const { savePick } = await import('../../src/herdr/resolve.mjs');
const { ACTION_KEYS, keysSnippet, qualified, sidebarSnippet } = await import('../../src/herdr/snippets.mjs');
const { findHerdr, herdrError, versionAtLeast, which } = await import('../../src/herdr/tools.mjs');
const { ACTIONS, MIN_HERDR_VERSION, PLUGIN_ID } = await import('../../src/herdr/manifest.mjs');
const { tokenArgs, NEEDS_TOKEN, TOKEN_TTL_MS } = await import('../../src/herdr/herdr.mjs');
const { needsText, startReporter } = await import('../../src/herdr/panes.mjs');

const BIN = join(D, 'bin'); // the fake herdr and the fake graphwatch
const BIN_GW = join(D, 'bin-gw'); // graphwatch only
const BIN_HERDR = join(D, 'bin-herdr'); // herdr only
const NODEBIN = join(D, 'nodebin'); // node, and nothing else
const NONODE = join(D, 'no-node'); // an empty directory
const LITE = join(D, 'lite-home');
const NOLITE = join(D, 'no-lite'); // a data directory with nothing in it: the app is not running
const WS = join(D, 'ws'); // .enforcer/graph.json naming the fake Lite app
const WS_NOPLAN = join(D, 'ws-noplan'); // no graph.json
const WS_BAD = join(D, 'ws-bad'); // a graph.json with no graph_id
const WS_DEAD = join(D, 'ws-dead'); // graph.json naming a loopback port nothing answers on
const WS_DEV = join(D, 'ws-dev'); // graph.json naming a loopback server that is not Graph Watch Lite
const WS_HOSTED = join(D, 'ws-hosted'); // graph.json naming no server: the saved sign-in's
const WS_STALE = join(D, 'ws-stale'); // graph.json naming the port a dead Lite app had, where a dev server now answers
const WS_PICK = join(D, 'ws-pick'); // no graph.json: plans are picked for it by the tests
const REC = join(D, 'rec');
let lite;
let dev;
let deadPort;

before(async () => {
  for (const d of [REC, NOLITE, NODEBIN, NONODE, WS_NOPLAN, WS_PICK]) mkdirSync(d, { recursive: true });
  writeFakes(BIN);
  writeFakes(BIN_GW, { herdr: false });
  writeFakes(BIN_HERDR, { graphwatch: false });
  // node, as far as the doctor can tell: it says v22.12.0 whatever runs these tests (CI runs Node 20; engines says 22), and
  // runs the real node for everything else, which is what the fake herdr and graphwatch scripts start with
  writeFileSync(join(NODEBIN, 'node'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v22.12.0; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
  chmodSync(join(NODEBIN, 'node'), 0o755);
  lite = await startFakeLite(LITE, { token: TOKEN });
  // a loopback server that is not Graph Watch Lite
  dev = createServer((_req, res) => {
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => dev.listen(0, '127.0.0.1', r));
  // a port that was open and is not: the Lite app that has quit
  const probe = createNetServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const graphJson = (dir, cfg) => {
    mkdirSync(join(dir, '.enforcer'), { recursive: true });
    writeFileSync(join(dir, '.enforcer', 'graph.json'), JSON.stringify(cfg));
  };
  graphJson(WS, { graph_id: 'g-1', base_url: `http://127.0.0.1:${lite.port}` });
  graphJson(WS_BAD, { base_url: `http://127.0.0.1:${lite.port}` });
  graphJson(WS_DEAD, { graph_id: 'g-1', base_url: `http://127.0.0.1:${deadPort}` });
  graphJson(WS_DEV, { graph_id: 'g-1', base_url: `http://127.0.0.1:${dev.address().port}` });
  graphJson(WS_HOSTED, { graph_id: 'g-1' });
  graphJson(WS_STALE, { graph_id: 'g-1', base_url: `http://127.0.0.1:${dev.address().port}` });
});

after(async () => {
  await lite?.close();
  await new Promise((r) => dev?.close(r));
});

const linked = (over = {}) => ({
  plugin_id: PLUGIN_ID,
  version: PKG_VERSION,
  plugin_root: ROOT,
  manifest_path: join(ROOT, 'herdr-plugin.toml'),
  enabled: true,
  source: { kind: 'local' },
  ...over,
});

/**
 * The environment of a machine that is set up: both fakes on PATH with node, HERDR_BIN_PATH naming the fake herdr, the
 * plugin linked at this package's version, and the Lite app running. `extra` changes it; undefined removes a variable.
 */
function env(extra = {}, name = 'rec') {
  const e = {
    PATH: [BIN, NODEBIN].join(delimiter),
    HOME,
    USERPROFILE: HOME,
    XDG_CONFIG_HOME: join(HOME, '.config'),
    ENFORCER_HOME: join(HOME, '.enforcer'),
    ENFORCER_CONFIG_HOME: join(HOME, '.config', 'enforcer'),
    GOVERNOR_HOME: join(HOME, '.governor'),
    GWLITE_HOME: LITE,
    HERDR_BIN_PATH: join(BIN, 'herdr'),
    FAKE_HERDR_PLUGINS: JSON.stringify([linked()]),
    FAKE_HERDR_LOG: join(REC, `${name}.herdr.jsonl`),
    FAKE_GW_LOG: join(REC, `${name}.gw.jsonl`),
    ...extra,
  };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  return e;
}

const check = (d, id) => d.checks.find((c) => c.id === id);
const statuses = (d) => Object.fromEntries(d.checks.map((c) => [c.id, c.status]));
async function doctor(extra = {}, cwd = WS, name = 'rec') {
  return runDoctor({ env: env(extra, name), cwd });
}

// ---- keys and sidebar snippets

// Herdr 0.9.5's default keys (its config reference): the keys this plugin binds must not be among them
const HERDR_DEFAULT_KEYS = [
  'prefix+1..9',
  'prefix+?',
  'prefix+[',
  'prefix+b',
  'prefix+c',
  'prefix+e',
  'prefix+g',
  'prefix+h',
  'prefix+j',
  'prefix+k',
  'prefix+l',
  'prefix+minus',
  'prefix+n',
  'prefix+o',
  'prefix+p',
  'prefix+q',
  'prefix+r',
  'prefix+s',
  'prefix+shift+d',
  'prefix+shift+g',
  'prefix+shift+h',
  'prefix+shift+j',
  'prefix+shift+k',
  'prefix+shift+l',
  'prefix+shift+n',
  'prefix+shift+p',
  'prefix+shift+r',
  'prefix+shift+t',
  'prefix+shift+tab',
  'prefix+shift+w',
  'prefix+shift+x',
  'prefix+tab',
  'prefix+v',
  'prefix+w',
  'prefix+x',
  'prefix+z',
];

test('the keys snippet binds every action of the manifest once, to a key Herdr does not use', { skip: SKIP }, () => {
  const text = keysSnippet();
  const blocks = text.split('[[keys.command]]').slice(1);
  assert.equal(blocks.length, ACTIONS.length);
  const get = (b, k) => new RegExp(`^${k} = "([^"]*)"$`, 'm').exec(b)?.[1];
  const keys = blocks.map((b) => get(b, 'key'));
  assert.equal(new Set(keys).size, keys.length, 'no key twice');
  assert.deepEqual(blocks.map((b) => get(b, 'command')).sort(), ACTIONS.map((a) => qualified(a.id)).sort());
  for (const b of blocks) {
    assert.equal(get(b, 'type'), 'plugin_action');
    assert.ok(get(b, 'description'));
  }
  for (const k of keys) {
    assert.match(k, /^prefix\+alt\+[a-z]$/);
    assert.ok(!HERDR_DEFAULT_KEYS.includes(k), `${k} is one of Herdr's own`);
  }
  for (const a of ACTIONS) assert.ok(ACTION_KEYS[a.id], `${a.id} has a key`);
  assert.equal(Object.keys(ACTION_KEYS).length, ACTIONS.length, 'no key for an action the manifest does not have');
});

test('the sidebar snippet is the default rows with $needs added, in the agent and space rows', { skip: SKIP }, () => {
  const t = sidebarSnippet();
  assert.match(t, /^\[ui\.sidebar\.agents\]\nrows = \[\n {2}\["state_icon", "machine", "workspace", "tab"\],\n {2}\["agent"\],\n {2}\["\$needs"\],\n\]$/m);
  assert.match(t, /^\[ui\.sidebar\.spaces\]\nrows = \[\n {2}\["state_icon", "workspace", "\$needs"\],\n {2}\["branch", "git_status"\],\n\]$/m);
  assert.equal(NEEDS_TOKEN, 'needs');
  for (const s of [keysSnippet(), t]) assert.ok(!s.includes(TOKEN) && !/token|secret|password/i.test(s), 'no secret in a snippet');
});

// ---- tools

test('findHerdr takes HERDR_BIN_PATH, then PATH, and says why when it finds none', { skip: SKIP }, () => {
  assert.deepEqual(findHerdr({ HERDR_BIN_PATH: join(BIN, 'herdr'), PATH: '' }), { path: join(BIN, 'herdr'), from: 'HERDR_BIN_PATH', why: null });
  assert.deepEqual(findHerdr({ PATH: BIN }), { path: join(BIN, 'herdr'), from: 'PATH', why: null });
  const none = findHerdr({ PATH: NONODE });
  assert.equal(none.path, null);
  assert.match(none.why, /not on PATH/);
  const broken = findHerdr({ HERDR_BIN_PATH: join(D, 'nope'), PATH: BIN });
  assert.equal(broken.path, join(BIN, 'herdr'), 'a HERDR_BIN_PATH that is not there falls back to PATH, and says so');
  assert.match(broken.why, /not an executable file/);
  assert.equal(findHerdr({ HERDR_BIN_PATH: join(D, 'nope'), PATH: NONODE }).path, null);
  assert.equal(which('herdr', { PATH: `relative-dir${delimiter}${BIN}` }), join(BIN, 'herdr'), 'a relative PATH entry is skipped');
});

test('versions compare as numbers, and what Herdr prints on a failed command is read as the message', { skip: SKIP }, () => {
  assert.ok(versionAtLeast('0.9.5', '0.9.5') && versionAtLeast('0.10.0', '0.9.5') && versionAtLeast('1.0.0', '0.9.5'));
  assert.ok(!versionAtLeast('0.9.4', '0.9.5') && !versionAtLeast('0.8.9', '0.9.5') && !versionAtLeast('garbage', '0.9.5'));
  assert.equal(
    herdrError({ err: 'Error: Custom { kind: Other, error: "plugin requires Herdr 0.9.6 or newer; current Herdr is 0.9.5" }\n' }),
    'plugin requires Herdr 0.9.6 or newer; current Herdr is 0.9.5',
  );
  assert.equal(
    herdrError({ err: '{"id":"cli:plugin","error":{"code":"server_not_running","message":"no herdr server is running"}}' }),
    'no herdr server is running',
  );
  assert.equal(herdrError({ err: '', out: '' }), 'no answer');
});

// ---- install

const pluginCalls = (name) => lines(join(REC, `${name}.herdr.jsonl`)).map((l) => l.argv);

async function install(argv, extra = {}, name = 'inst') {
  let out = '';
  const code = await installMain(argv, { env: env(extra, name), out: (s) => (out += s) });
  return { code, out };
}

test('install links this copy of the package, prints the keys and the sidebar rows, and edits no config', { skip: SKIP }, async () => {
  const before = readdirSync(HOME, { recursive: true }).sort();
  const { code, out } = await install([], {}, 'install-ok');
  assert.equal(code, 0, out);
  // Herdr was asked its version and then to link the package directory (the one holding herdr-plugin.toml), nothing else
  assert.deepEqual(pluginCalls('install-ok'), [['--version'], ['plugin', 'link', ROOT]]);
  assert.ok(existsSync(join(ROOT, 'herdr-plugin.toml')));
  assert.match(out, new RegExp(`Linked ${PLUGIN_ID} ${PKG_VERSION.replace(/\./g, '\\.')} from ${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(out.includes(keysSnippet().trimEnd()), 'the keys are printed as they are');
  assert.ok(out.includes(sidebarSnippet().trimEnd()), 'the sidebar rows are printed as they are');
  assert.match(out, /Nothing in your Herdr config was changed/);
  assert.ok(out.includes(`${join(HOME, '.config', 'herdr', 'config.toml')} (`), 'the real config path is named, not a guess at ~');
  assert.match(out, /enforcer herdr doctor/);
  assert.deepEqual(readdirSync(HOME, { recursive: true }).sort(), before, 'nothing was written under the home directory');
  assert.ok(!existsSync(join(HOME, '.config', 'herdr')), 'no Herdr config was created');
});

test('install names the file to paste into: HERDR_CONFIG_PATH, else under XDG_CONFIG_HOME, else ~/.config', { skip: SKIP }, async () => {
  assert.equal(herdrConfigFile({ HERDR_CONFIG_PATH: '/c/h.toml', XDG_CONFIG_HOME: '/x', HOME: '/h' }), '/c/h.toml');
  assert.equal(herdrConfigFile({ XDG_CONFIG_HOME: '/x', HOME: '/h' }), '/x/herdr/config.toml');
  assert.equal(herdrConfigFile({ HOME: '/h' }), '/h/.config/herdr/config.toml');
  const xdg = join(D, 'xdg-config');
  const r = await install([], { XDG_CONFIG_HOME: xdg }, 'install-xdg');
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(join(xdg, 'herdr', 'config.toml')));
  assert.ok(!r.out.includes('~/.config/herdr'), 'not the default when the environment says another');
});

test('install --dry-run links nothing and prints the same snippets; --json has one shape', { skip: SKIP }, async () => {
  const dry = await install(['--dry-run'], {}, 'install-dry');
  assert.equal(dry.code, 0);
  assert.deepEqual(pluginCalls('install-dry'), [['--version']], 'only the version was asked');
  assert.match(dry.out, /Would link .*--dry-run: nothing was linked/);
  assert.ok(dry.out.includes(keysSnippet().trimEnd()));
  const j = await install(['--json'], {}, 'install-json');
  assert.equal(j.code, 0);
  const o = JSON.parse(j.out);
  assert.deepEqual(Object.keys(o), ['ok', 'dry_run', 'herdr', 'plugin', 'keys', 'sidebar']);
  assert.equal(o.ok, true);
  assert.equal(o.dry_run, false);
  assert.deepEqual(o.herdr, { path: join(BIN, 'herdr'), version: '0.9.5' });
  assert.deepEqual(o.plugin, { id: PLUGIN_ID, version: PKG_VERSION, root: ROOT });
  assert.equal(o.keys, keysSnippet());
  assert.equal(o.sidebar, sidebarSnippet());
});

test('install finds Herdr on PATH, outside Herdr and inside it (HERDR_ENV=1)', { skip: SKIP }, async () => {
  const onPath = await install([], { HERDR_BIN_PATH: undefined }, 'install-path');
  assert.equal(onPath.code, 0, onPath.out);
  assert.deepEqual(pluginCalls('install-path').at(-1), ['plugin', 'link', ROOT]);
  const inside = await install(
    [],
    { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_WORKSPACE_ID: 'w1', HERDR_SOCKET_PATH: '/nowhere/herdr.sock' },
    'install-inside',
  );
  assert.equal(inside.code, 0, inside.out);
  assert.deepEqual(pluginCalls('install-inside'), [['--version'], ['plugin', 'link', ROOT]]);
  const seen = lines(join(REC, 'install-inside.herdr.jsonl')).at(-1).env;
  assert.equal(seen.HERDR_ENV, '1', 'Herdr gets the environment it gave');
});

test('install fails with its fix: no Herdr, a Herdr that is too old or mute, a link Herdr refuses, a bad argument', { skip: SKIP }, async () => {
  const none = await install([], { HERDR_BIN_PATH: undefined, PATH: [BIN_GW, NODEBIN].join(delimiter) }, 'install-none');
  assert.equal(none.code, 1);
  assert.match(none.out, /Herdr was not found/);
  assert.match(none.out, /fix: Install Herdr \(curl -fsSL https:\/\/herdr\.dev\/install\.sh \| sh\)/);

  const old = await install([], { FAKE_HERDR_VERSION: '0.9.4' }, 'install-old');
  assert.equal(old.code, 1);
  assert.match(old.out, /Herdr 0\.9\.4 is older than the 0\.9\.5 the plugin needs/);
  assert.match(old.out, /fix: Update Herdr: `herdr update`/);
  assert.deepEqual(pluginCalls('install-old'), [['--version']], 'nothing was linked into a Herdr that is too old');

  const mute = await install([], { FAKE_HERDR_NOVERSION: '1' }, 'install-mute');
  assert.equal(mute.code, 1);
  assert.match(mute.out, /did not say its version/);

  const newer = await install([], { FAKE_HERDR_LINK_ERROR: 'plugin requires Herdr 0.9.6 or newer; current Herdr is 0.9.5' }, 'install-newer');
  assert.equal(newer.code, 1);
  assert.match(newer.out, /herdr plugin link failed: plugin requires Herdr 0\.9\.6 or newer/);
  assert.match(newer.out, /fix: Update Herdr/);

  const other = await install([], { FAKE_HERDR_LINK_ERROR: 'something new Herdr says' }, 'install-other');
  assert.equal(other.code, 1);
  assert.match(
    other.out,
    new RegExp(`fix: Run \`${join(BIN, 'herdr').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} plugin link ${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\` yourself`),
  );

  const json = await install(['--json'], { FAKE_HERDR_VERSION: '0.9.4' }, 'install-old-json');
  assert.equal(json.code, 1);
  const o = JSON.parse(json.out);
  assert.equal(o.ok, false);
  assert.ok(o.error && o.fix);

  const bad = await install(['--nope'], {}, 'install-bad');
  assert.equal(bad.code, 2);
  assert.match(bad.out, /usage: enforcer herdr install/);
  assert.match(linkFix('GitHub install', 'herdr'), /plugin uninstall instruxi\.graphwatch/);
});

// ---- doctor: all green

test('doctor on a machine that is set up: every check ok, exit 0', { skip: SKIP }, async () => {
  const d = await doctor();
  assert.equal(d.ok, true, doctorText(d));
  assert.deepEqual(statuses(d), {
    herdr: 'ok',
    plugin: 'ok',
    graphwatch: 'ok',
    server: 'ok',
    credential: 'ok',
    lite: 'ok',
    'lite-core': 'info',
    plan: 'ok',
    'pane-command': 'ok',
  });
  assert.match(check(d, 'herdr').detail, new RegExp(`^0\\.9\\.5 at ${join(BIN, 'herdr').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(check(d, 'plugin').detail, new RegExp(`${PLUGIN_ID} ${PKG_VERSION.replace(/\./g, '\\.')} linked from .*, enabled`));
  assert.match(check(d, 'graphwatch').detail, /^0\.13\.0 at .*graphwatch \(needs 0\.13\.0 or later\)$/);
  assert.match(check(d, 'server').detail, new RegExp(`^http://127\\.0\\.0\\.1:${lite.port} \\(from .*graph\\.json\\)$`));
  assert.equal(check(d, 'credential').detail, `Lite token file (${lite.tokenFile})`);
  assert.match(check(d, 'lite').detail, new RegExp(`running on port ${lite.port} \\(pid ${process.pid}, version test\\), instance verified`));
  assert.match(check(d, 'plan').detail, /^graph g-1 \(from .*graph\.json\)$/);
  assert.match(check(d, 'pane-command').detail, /not inside Herdr \(HERDR_ENV is not set\)/);
  const text = doctorText(d);
  assert.match(text, /All checks passed\./);
  assert.ok(!/ FAIL\]/.test(text) && !/fix:/.test(text));
  assert.match(text, /tip: A pane gets the PATH Herdr's server was started with/, 'the node line says what it could not look at');
});

test('doctor inside Herdr (HERDR_ENV=1) says so, and checks the same things', { skip: SKIP }, async () => {
  const d = await doctor({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p4', HERDR_WORKSPACE_ID: 'w1' });
  assert.equal(d.ok, true, doctorText(d));
  assert.equal(d.inside_herdr, true);
  assert.match(check(d, 'pane-command').detail, /inside Herdr \(HERDR_ENV=1, pane w1:p4\)/);
  assert.equal(check(d, 'pane-command').data.inside_herdr, true);
  // A shell in a pane has run the person's startup files (nvm and the like) on top of Herdr's own environment, and a pane
  // command is started by the server with the server's: what this process sees is not what the panes get, so it must not
  // say it is (seen on Herdr 0.9.5: node 22 passed in a shell pane, and the plan pane ran /usr/bin/node 20)
  for (const x of [d, await doctor({})]) {
    const c = check(x, 'pane-command');
    assert.match(c.detail, /^node 22\.12\.0 at .*, from this shell's PATH; /);
    assert.ok(!/environment the panes get|PATH the panes get/.test(c.detail), 'no claim to see the panes');
    assert.equal(c.status, 'ok');
    assert.match(c.fix, /A pane gets the PATH Herdr's server was started with, not what this shell's startup files \(nvm, asdf\) make of it/);
    assert.match(c.fix, /restart Herdr from a terminal/);
  }
  assert.ok(!/panes get/.test(DOCTOR_HELP), 'the help does not promise the panes environment either');
  assert.match(DOCTOR_HELP, /this shell's PATH and environment, which can differ/);
  // a Herdr that says it is here but gives no binary to call back
  const no = await doctor({ HERDR_ENV: '1', HERDR_BIN_PATH: undefined, PATH: [BIN, NODEBIN].join(delimiter) });
  assert.equal(check(no, 'pane-command').status, 'fail');
  assert.match(check(no, 'pane-command').detail, /HERDR_ENV=1 but HERDR_BIN_PATH is not set/);
  assert.match(check(no, 'pane-command').fix, /Start Herdr again/);
});

// ---- doctor: each check failing, and its fix

test('doctor herdr: not found, too old, mute', { skip: SKIP }, async () => {
  const none = await doctor({ HERDR_BIN_PATH: undefined, PATH: [BIN_GW, NODEBIN].join(delimiter) });
  assert.equal(check(none, 'herdr').status, 'fail');
  assert.match(check(none, 'herdr').detail, /^not found \(herdr is not on PATH\)$/);
  assert.match(check(none, 'herdr').fix, /Install Herdr \(curl -fsSL https:\/\/herdr\.dev\/install\.sh \| sh\), or set HERDR_BIN_PATH/);
  assert.equal(check(none, 'plugin').status, 'skip', 'the link cannot be checked without Herdr');
  assert.equal(none.ok, false);
  const old = await doctor({ FAKE_HERDR_VERSION: '0.9.4' });
  assert.equal(check(old, 'herdr').status, 'fail');
  assert.match(check(old, 'herdr').detail, /^0\.9\.4 at .*: older than the 0\.9\.5 the plugin needs$/);
  assert.match(check(old, 'herdr').fix, /herdr update/);
  const mute = await doctor({ FAKE_HERDR_NOVERSION: '1' });
  assert.equal(check(mute, 'herdr').status, 'fail');
  assert.match(check(mute, 'herdr').detail, /did not say its version/);
  assert.equal(check(await doctor({ FAKE_HERDR_VERSION: '0.10.0' }), 'herdr').status, 'ok', 'a later Herdr passes');
  assert.equal(MIN_HERDR_VERSION, '0.9.5');
});

test('doctor plugin: not linked, another version, disabled, with warnings, unreadable list', { skip: SKIP }, async () => {
  const not = await doctor({ FAKE_HERDR_PLUGINS: '[]' });
  assert.equal(check(not, 'plugin').status, 'fail');
  assert.equal(check(not, 'plugin').detail, `${PLUGIN_ID} is not linked into Herdr`);
  assert.equal(check(not, 'plugin').fix, 'Run `enforcer herdr install`.');
  const other = await doctor({ FAKE_HERDR_PLUGINS: JSON.stringify([{ plugin_id: 'someone.else', version: '1.0.0' }]) });
  assert.match(check(other, 'plugin').detail, /is not linked/, 'a plugin with another id is not this one');

  const old = await doctor({ FAKE_HERDR_PLUGINS: JSON.stringify([linked({ version: '1.15.5', plugin_root: '/old/enforcer' })]) });
  assert.equal(check(old, 'plugin').status, 'fail');
  assert.equal(check(old, 'plugin').detail, `linked at version 1.15.5 from /old/enforcer, but this copy of enforcer is ${PKG_VERSION}`);
  assert.match(check(old, 'plugin').fix, /Run `enforcer herdr install` \(it links this copy\)/);

  const off = await doctor({ FAKE_HERDR_PLUGINS: JSON.stringify([linked({ enabled: false })]) });
  assert.equal(check(off, 'plugin').status, 'fail');
  assert.match(check(off, 'plugin').detail, /linked from .* but disabled$/);
  assert.equal(check(off, 'plugin').fix, `Run \`${join(BIN, 'herdr')} plugin enable ${PLUGIN_ID}\`.`);

  const warn = await doctor({ FAKE_HERDR_PLUGINS: JSON.stringify([linked({ warnings: ['manifest file is missing'] })]) });
  assert.equal(check(warn, 'plugin').status, 'fail');
  assert.match(check(warn, 'plugin').detail, /Herdr reports a problem with the linked plugin from .*: manifest file is missing/);
  assert.match(check(warn, 'plugin').fix, /an update moves the plugin to a new directory/);

  const err = await doctor({ FAKE_HERDR_LIST_ERROR: 'Error: Custom { kind: Other, error: "boom" }' });
  assert.equal(check(err, 'plugin').status, 'fail');
  assert.match(check(err, 'plugin').detail, /could not ask Herdr for its plugins: boom/);
  assert.ok(check(err, 'plugin').fix);
  const raw = await doctor({ FAKE_HERDR_LIST_RAW: 'not json' });
  assert.equal(check(raw, 'plugin').status, 'fail');
  assert.ok(check(raw, 'plugin').fix);

  // a copy linked from another directory at the same version is fine, and says where this copy is
  const elsewhere = await doctor({ FAKE_HERDR_PLUGINS: JSON.stringify([linked({ plugin_root: '/elsewhere/enforcer' })]) });
  assert.equal(check(elsewhere, 'plugin').status, 'ok');
  assert.match(check(elsewhere, 'plugin').detail, new RegExp(`; this copy is ${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
});

test('doctor graphwatch: not on PATH, too old, a dev build', { skip: SKIP }, async () => {
  const none = await doctor({ PATH: [BIN_HERDR, NODEBIN].join(delimiter) });
  assert.equal(check(none, 'graphwatch').status, 'fail');
  assert.equal(check(none, 'graphwatch').detail, 'graphwatch is not on PATH');
  assert.match(check(none, 'graphwatch').fix, /Install graphwatch v0\.13\.0 or later from https:\/\/github\.com\/instruxi-io\/graphwatch\/releases/);
  const old = await doctor({ FAKE_GW_VERSION: 'v0.12.1' });
  assert.equal(check(old, 'graphwatch').status, 'fail');
  assert.match(check(old, 'graphwatch').detail, /graphwatch 0\.12\.1 is too old for this pane \(it needs 0\.13\.0\)/);
  assert.match(check(old, 'graphwatch').fix, /Install graphwatch v0\.13\.0 or later/);
  const newer = await doctor({ FAKE_GW_VERSION: 'v0.14.2' });
  assert.equal(check(newer, 'graphwatch').status, 'ok');
  const dev = await doctor({ FAKE_GW_VERSION: 'dev', FAKE_GW_HELP: '--status-file  write a summary' });
  assert.equal(check(dev, 'graphwatch').status, 'ok', 'a build from source that has --status-file passes');
  assert.match(
    check(dev, 'graphwatch').detail,
    /^graphwatch dev at .*graphwatch \(a build with no release number: it has --status-file, which 0\.13\.0 added\)$/,
  );
  const devOld = await doctor({ FAKE_GW_VERSION: 'dev', FAKE_GW_HELP: '--stay' });
  assert.equal(check(devOld, 'graphwatch').status, 'fail');
});

test('doctor server and credential: from the workspace, as a label and never the value', { skip: SKIP }, async () => {
  // a workspace that names a server with no key, a hosted one with a key in the environment, a saved sign-in missing
  const hostedKey = await doctor({ ENFORCER_API_KEY: ENV_KEY }, WS_HOSTED);
  assert.equal(check(hostedKey, 'server').status, 'ok');
  assert.match(check(hostedKey, 'server').detail, /^https:\/\/api\.instruxi\.dev /);
  assert.equal(check(hostedKey, 'credential').status, 'ok');
  assert.equal(check(hostedKey, 'credential').detail, 'ENFORCER_API_KEY');
  assert.ok(!JSON.stringify(hostedKey).includes(ENV_KEY), 'the value of the key is nowhere in the answer');
  const hostedNoLite = await doctor({ ENFORCER_API_KEY: ENV_KEY, GWLITE_HOME: NOLITE }, WS_HOSTED);
  assert.equal(check(hostedNoLite, 'lite').status, 'info', 'a hosted workspace does not need Lite');
  assert.match(check(hostedNoLite, 'lite').detail, /not needed here \(this workspace uses https:\/\/api\.instruxi\.dev\)/);

  const none = await doctor({}, WS_HOSTED);
  assert.equal(check(none, 'credential').status, 'fail');
  assert.match(check(none, 'credential').detail, /^none found for https:\/\/api\.instruxi\.dev/);
  assert.match(check(none, 'credential').fix, /Sign in with `enforcer login`.*export ENFORCER_API_KEY/);

  // a stale run.json that names this very port, whose process has ended: the server cannot be used
  const stale = join(D, 'stale-lite');
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, 'run.json'), JSON.stringify({ pid: 2 ** 22 + 12345, port: deadPort, started_at: 'then', version: 'old', instance: 'x' }));
  writeFileSync(join(stale, 'token'), `${TOKEN}\n`);
  const bad = await doctor({ GWLITE_HOME: stale }, WS_DEAD);
  assert.equal(check(bad, 'server').status, 'fail');
  assert.match(check(bad, 'server').detail, /graph\.json names http:\/\/127\.0\.0\.1:\d+, but Graph Watch Lite is not running/);
  assert.match(check(bad, 'server').fix, /Start the Graph Watch Lite app on this machine/);
  assert.equal(check(bad, 'credential').status, 'skip');
  assert.ok(!JSON.stringify(bad).includes(TOKEN));

  // a loopback server that is not the Lite app is used as named, with its own credential
  const devServer = await doctor({}, WS_DEV);
  assert.equal(check(devServer, 'server').status, 'ok');
  assert.equal(check(devServer, 'credential').status, 'fail', 'it has no key of its own here');
  assert.match(check(devServer, 'credential').fix, /Graph Watch Lite app.*or export ENFORCER_API_KEY/);
});

test('doctor with no graph.json resolves as the panes do: a Lite-only machine passes with no hosted sign-in', { skip: SKIP }, async () => {
  // the Lite app is running and verified; there is no sign-in to the hosted service and no graph.json: the Plan pane shows the
  // picker, which lists the Lite plans, and does not ask the hosted service
  const lonly = await doctor({}, WS_NOPLAN);
  assert.equal(lonly.ok, true, doctorText(lonly));
  assert.deepEqual(statuses(lonly), {
    herdr: 'ok',
    plugin: 'ok',
    graphwatch: 'ok',
    server: 'ok',
    credential: 'ok',
    lite: 'ok',
    'lite-core': 'info',
    plan: 'info',
    'pane-command': 'ok',
  });
  const server = check(lonly, 'server');
  assert.match(
    server.detail,
    new RegExp(`^no plan is chosen for this workspace, so the picker lists the plans on Lite \\(http://127\\.0\\.0\\.1:${lite.port}\\)$`),
  );
  assert.match(server.fix, /^hosted \(https:\/\/api\.instruxi\.dev\) is not listed: not signed in \(run `enforcer login`\), so it was not asked\.$/);
  assert.equal(server.data.source, 'picker');
  assert.deepEqual(
    server.data.picker.map((p) => [p.lite, p.signed_out]).sort(),
    [
      [false, true],
      [true, false],
    ],
    'the Lite app is listed; the hosted service is there, not signed in, and not asked',
  );
  assert.equal(check(lonly, 'credential').detail, `Lite: Lite token file (${lite.tokenFile})`);
  const text = doctorText(lonly);
  assert.ok(!/FAIL/.test(text) && !/Sign in with/.test(text), 'a Lite-only user is not told to sign in to hosted');
  assert.ok(!JSON.stringify(lonly).includes(TOKEN));
  assert.match(text, /tip: hosted \(https:\/\/api\.instruxi\.dev\) is not listed/);

  // the hosted service with a sign-in, and the Lite app: the picker lists both
  const both = await doctor({ ENFORCER_API_KEY: ENV_KEY }, WS_NOPLAN);
  assert.equal(both.ok, true, doctorText(both));
  assert.match(
    check(both, 'server').detail,
    /lists the plans on Lite \(http:\/\/127\.0\.0\.1:\d+\) and hosted \(https:\/\/api\.instruxi\.dev\)$|lists the plans on hosted \(https:\/\/api\.instruxi\.dev\) and Lite/,
  );
  assert.ok(!JSON.stringify(both).includes(ENV_KEY));

  // nothing for the picker to list: no Lite app, no sign-in. That does fail, and says what to do
  const nothing = await doctor({ GWLITE_HOME: NOLITE }, WS_NOPLAN);
  assert.equal(nothing.ok, false);
  assert.equal(check(nothing, 'server').status, 'fail');
  assert.match(check(nothing, 'server').detail, /the picker has no server to list plans from \(hosted \(https:\/\/api\.instruxi\.dev\): not signed in/);
  assert.match(check(nothing, 'server').fix, /Sign in with `enforcer login`.*or start the Graph Watch Lite app/);
  assert.match(check(nothing, 'server').fix, /instruxi\.graphwatch\.start-lite/, 'the fix names the action that starts Lite');
  assert.equal(check(nothing, 'credential').status, 'skip');
  assert.equal(check(nothing, 'lite').status, 'info');
  assert.equal(statuses(nothing).plan, 'info');
});

test('doctor with a plan picked for the workspace uses the pick, as the panes do', { skip: SKIP }, async () => {
  const stateDir = pluginStateDir(PLUGIN_ID, env());
  assert.equal(stateDir, join(HOME, '.local', 'state', 'herdr', 'plugins', PLUGIN_ID));
  const ctx = { workspaceCwd: WS_PICK, workspaceId: null, stateDir };
  // a plan on the Lite app
  assert.equal(savePick(ctx, { graph: 'g-picked', base: null, lite: true }), true);
  const onLite = await doctor({}, WS_PICK);
  assert.equal(onLite.ok, true, doctorText(onLite));
  assert.match(check(onLite, 'server').detail, new RegExp(`^http://127\\.0\\.0\\.1:${lite.port} \\(from the plan picked for this workspace\\)$`));
  assert.equal(check(onLite, 'server').data.graph, 'g-picked');
  assert.equal(check(onLite, 'credential').detail, `Lite token file (${lite.tokenFile})`);
  assert.equal(check(onLite, 'lite').status, 'ok');
  assert.equal(check(onLite, 'plan').status, 'ok');
  assert.equal(check(onLite, 'plan').detail, `graph g-picked (the plan picked for this workspace, from ${join(stateDir, 'picks.json')})`);
  assert.equal(check(onLite, 'plan').data.picked, 'g-picked');
  // the Lite app has quit: a pane would open the pick and fail, and so does the doctor
  const quit = await doctor({ GWLITE_HOME: NOLITE }, WS_PICK);
  assert.equal(quit.ok, false);
  assert.equal(check(quit, 'server').status, 'fail');
  assert.match(
    check(quit, 'server').detail,
    /^the plan g-picked is on the Lite app \(the plan picked for this workspace\), but Graph Watch Lite is not running/,
  );
  assert.equal(
    check(quit, 'server').fix,
    'Start the Graph Watch Lite app on this machine, `gwlite serve`, or "Graph Watch: start Lite" in Herdr (prefix, Alt+r, or `herdr plugin action invoke instruxi.graphwatch.start-lite`), then run doctor again.',
  );
  assert.equal(check(quit, 'credential').status, 'skip');
  assert.equal(check(quit, 'lite').status, 'fail');
  assert.match(check(quit, 'lite').fix, /Start the Graph Watch Lite app/);
  // a pick on the hosted service, with no sign-in: that one does fail, because the pane would open it and be refused
  assert.equal(savePick(ctx, { graph: 'g-hosted', base: 'https://api.instruxi.dev', lite: false }), true);
  const hosted = await doctor({}, WS_PICK);
  assert.equal(check(hosted, 'server').status, 'ok');
  assert.match(check(hosted, 'server').detail, /^https:\/\/api\.instruxi\.dev \(from the plan picked for this workspace\)$/);
  assert.equal(check(hosted, 'credential').status, 'fail');
  assert.match(check(hosted, 'credential').fix, /Sign in with `enforcer login`/);
  // a graph.json wins over a pick (resolve.mjs order), and a pick kept where XDG_STATE_HOME says is found there
  const other = join(D, 'xdg-state');
  assert.equal(pluginStateDir(PLUGIN_ID, { HOME, XDG_STATE_HOME: other }), join(other, 'herdr', 'plugins', PLUGIN_ID));
  assert.equal(pluginStateDir(PLUGIN_ID, { HOME, XDG_STATE_HOME: other, HERDR_PLUGIN_STATE_DIR: '/own' }), '/own', "a plugin's own directory, when it has one");
  assert.equal(savePick({ ...ctx, stateDir: join(other, 'herdr', 'plugins', PLUGIN_ID) }, { graph: 'g-xdg', base: null, lite: true }), true);
  const viaXdg = await doctor({ XDG_STATE_HOME: other }, WS_PICK);
  assert.equal(check(viaXdg, 'plan').data.picked, 'g-xdg');
  assert.equal(check(viaXdg, 'plan').data.picks_file, join(other, 'herdr', 'plugins', PLUGIN_ID, 'picks.json'));
  const pinned = await doctor({}, WS);
  assert.equal(check(pinned, 'plan').data.picked, null);
  assert.match(check(pinned, 'plan').detail, /^graph g-1 \(from .*graph\.json\)$/);
});

test('doctor: a stale run.json with another server on its port fails the Lite check too, not "used as named"', { skip: SKIP }, async () => {
  // run.json names a port whose process has ended, and a dev server (not the app) now answers on that port. The resolver
  // refuses it for a graph.json that names it; the Lite line must not say the server is used.
  const home = join(D, 'stale-dev-lite');
  const port = dev.address().port;
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'run.json'), JSON.stringify({ pid: 2 ** 22 + 12345, port, started_at: 'then', version: 'old', instance: 'x' }));
  writeFileSync(join(home, 'token'), `${TOKEN}\n`);
  const d = await doctor({ GWLITE_HOME: home }, WS_STALE);
  assert.equal(check(d, 'server').status, 'fail');
  assert.match(
    check(d, 'server').detail,
    /graph\.json names http:\/\/127\.0\.0\.1:\d+, but Graph Watch Lite is not running \(run\.json names process \d+, which has ended\)/,
  );
  assert.equal(check(d, 'credential').status, 'skip');
  assert.equal(check(d, 'lite').status, 'fail', 'the two lines do not contradict each other');
  assert.match(
    check(d, 'lite').detail,
    new RegExp(`another server answers on port ${port}, but .*graph\\.json may not use it, since run\\.json names that port as the app's`),
  );
  assert.ok(!/used as named/.test(check(d, 'lite').detail));
  assert.match(check(d, 'lite').fix, /Start the Graph Watch Lite app \(it writes a new run\.json\)/);
  assert.equal(d.ok, false);
  assert.ok(!JSON.stringify(d).includes(TOKEN));
  // with no run.json for that port, a dev server is used as named, and the Lite line says so
  const named = await doctor({ GWLITE_HOME: NOLITE }, WS_STALE);
  assert.equal(check(named, 'server').status, 'ok');
  assert.equal(check(named, 'lite').status, 'info');
  assert.match(check(named, 'lite').detail, /another server answers there and is used as named/);
});

test('doctor on Windows says so once, as install does, and checks nothing else', { skip: SKIP }, async () => {
  const d = await runDoctor({ env: env({}, 'win'), cwd: WS, platform: 'win32' });
  assert.equal(d.ok, false);
  assert.deepEqual(
    d.checks.map((c) => [c.id, c.status]),
    [['platform', 'fail']],
  );
  assert.match(d.checks[0].detail, /^Windows is not supported/);
  assert.match(d.checks[0].fix, /Linux or macOS/);
  assert.equal(pluginCalls('win').length, 0, 'Herdr was not asked anything');
  assert.match(doctorText(d), /1 of 1 checks failed: Platform\.\n$/);
});

test('doctor lite: running and verified, running with an older id, not running when needed, not needed, no token', { skip: SKIP }, async () => {
  const ok = await doctor();
  assert.equal(check(ok, 'lite').status, 'ok');
  assert.equal(check(ok, 'lite').data.verified, 'instance');
  assert.equal(check(ok, 'lite').data.token_file, lite.tokenFile);

  // the workspace names a port the app was on, and the app has quit (run.json went with it)
  const quit = await doctor({ GWLITE_HOME: NOLITE }, WS_DEAD);
  assert.equal(check(quit, 'lite').status, 'fail');
  assert.match(
    check(quit, 'lite').detail,
    /Graph Watch Lite is not running \(no run\.json in .*\); this workspace's server is on this machine \(http:\/\/127\.0\.0\.1:\d+\) and nothing answers there/,
  );
  assert.equal(
    check(quit, 'lite').fix,
    'Start the Graph Watch Lite app, `gwlite serve`, or "Graph Watch: start Lite" in Herdr (prefix, Alt+r, or `herdr plugin action invoke instruxi.graphwatch.start-lite`), then run doctor again.',
  );
  assert.equal(check(quit, 'server').status, 'ok', 'the server is named; it is the app that is missing');
  assert.equal(quit.ok, false);

  // not needed: the workspace has no plan, so the server is the saved sign-in's
  const notNeeded = await doctor({ GWLITE_HOME: NOLITE, ENFORCER_API_KEY: ENV_KEY }, WS_NOPLAN);
  assert.equal(check(notNeeded, 'lite').status, 'info');
  assert.equal(notNeeded.ok, true, 'a hosted workspace is not failed for a Lite app that is not running');

  // another server answers on that loopback port
  const other = await doctor({ GWLITE_HOME: NOLITE }, WS_DEV);
  assert.equal(check(other, 'lite').status, 'info');
  assert.match(check(other, 'lite').detail, /another server answers there and is used as named/);

  // an app that is running with no token file
  const empty = await startFakeLite(join(D, 'lite-empty'), { token: '' });
  try {
    writeFileSync(join(D, 'lite-empty', 'token'), '');
    mkdirSync(join(D, 'ws-empty', '.enforcer'), { recursive: true });
    writeFileSync(join(D, 'ws-empty', '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'g-1', base_url: `http://127.0.0.1:${empty.port}` }));
    const e = await doctor({ GWLITE_HOME: join(D, 'lite-empty') }, join(D, 'ws-empty'));
    assert.equal(check(e, 'lite').status, 'fail');
    assert.match(check(e, 'lite').detail, /token file is missing or empty/);
    assert.match(check(e, 'lite').fix, /Quit the Graph Watch Lite app and start it again/);
  } finally {
    await empty.close();
  }

  // an older app, whose run.json names no instance: running, and said not to be verified by instance
  const older = await startFakeLite(join(D, 'lite-older'), { token: TOKEN, instance: '' });
  try {
    writeFileSync(join(D, 'lite-older', 'run.json'), JSON.stringify({ pid: process.pid, port: older.port, started_at: 'now', version: 'v0.1.18' }));
    mkdirSync(join(D, 'ws-older', '.enforcer'), { recursive: true });
    writeFileSync(join(D, 'ws-older', '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'g-1', base_url: `http://127.0.0.1:${older.port}` }));
    const o = await doctor({ GWLITE_HOME: join(D, 'lite-older') }, join(D, 'ws-older'));
    assert.equal(check(o, 'lite').status, 'ok');
    assert.match(check(o, 'lite').detail, /instance not verified \(older Lite\)/);
  } finally {
    await older.close();
  }
});

test('doctor never reads the token file: it is only measured', { skip: SKIP || process.getuid?.() === 0 ? 'root can read anything' : false }, async () => {
  const home = join(D, 'lite-locked');
  const l = await startFakeLite(home, { token: TOKEN });
  mkdirSync(join(D, 'ws-locked', '.enforcer'), { recursive: true });
  writeFileSync(join(D, 'ws-locked', '.enforcer', 'graph.json'), JSON.stringify({ graph_id: 'g-1', base_url: `http://127.0.0.1:${l.port}` }));
  chmodSync(join(home, 'token'), 0o000);
  try {
    const d = await doctor({ GWLITE_HOME: home }, join(D, 'ws-locked'));
    assert.equal(check(d, 'lite').status, 'ok', 'a token file nobody can read still counts as there');
    assert.equal(check(d, 'credential').detail, `Lite token file (${join(home, 'token')})`);
  } finally {
    chmodSync(join(home, 'token'), 0o600);
    await l.close();
  }
});

test('doctor plan: graph.json found, none (not a failure), no graph_id', { skip: SKIP }, async () => {
  const noplan = await doctor({}, WS_NOPLAN);
  assert.equal(check(noplan, 'plan').status, 'info');
  assert.match(check(noplan, 'plan').detail, /no \.enforcer\/graph\.json from .* upward: the Plan pane will ask which plan to open \(the picker\)/);
  assert.match(check(noplan, 'plan').fix, /put its id in \.enforcer\/graph\.json/);
  const bad = await doctor({}, WS_BAD);
  assert.equal(check(bad, 'plan').status, 'fail');
  assert.match(check(bad, 'plan').detail, /names no graph_id/);
  assert.match(check(bad, 'plan').fix, /\{"graph_id": "<id>"\}/);
  // found from a directory below the one that holds it
  mkdirSync(join(WS, 'a', 'b'), { recursive: true });
  const below = await doctor({}, join(WS, 'a', 'b'));
  assert.equal(check(below, 'plan').status, 'ok');
  // and a workspace Herdr names in its context wins over the directory doctor was started in
  const ctx = JSON.stringify({ workspace_id: 'w1', workspace_cwd: WS_BAD });
  const viaContext = await doctor({ HERDR_ENV: '1', HERDR_PLUGIN_CONTEXT_JSON: ctx }, WS);
  assert.equal(viaContext.workspace, WS_BAD);
  assert.equal(check(viaContext, 'plan').status, 'fail');
});

test('doctor pane-command: node is not on PATH, node is too old', { skip: SKIP }, async () => {
  const no = await doctor({ PATH: [BIN_HERDR].join(delimiter) });
  assert.equal(check(no, 'pane-command').status, 'fail');
  assert.match(check(no, 'pane-command').detail, /^node is not on PATH: every pane command of the plugin starts with `node bin\/enforcer/);
  assert.match(check(no, 'pane-command').fix, /Install Node 22 or later and put it on the PATH Herdr's panes get/);
  // a node that says it is v20
  const old = join(D, 'oldnode');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'node'), '#!/bin/sh\necho v20.1.0\n');
  chmodSync(join(old, 'node'), 0o755);
  const o = await runDoctor({ env: env({ PATH: [old, BIN].join(delimiter) }), cwd: WS, run: undefined });
  assert.equal(check(o, 'pane-command').status, 'fail');
  assert.match(check(o, 'pane-command').detail, /node 20\.1\.0 at .* is older than 22/);
});

test('every failure a doctor can report names its fix', { skip: SKIP }, async () => {
  const scenarios = [
    ['no herdr', { HERDR_BIN_PATH: undefined, PATH: [BIN_GW, NODEBIN].join(delimiter) }, WS],
    ['old herdr', { FAKE_HERDR_VERSION: '0.9.4' }, WS],
    ['mute herdr', { FAKE_HERDR_NOVERSION: '1' }, WS],
    ['not linked', { FAKE_HERDR_PLUGINS: '[]' }, WS],
    ['old link', { FAKE_HERDR_PLUGINS: JSON.stringify([linked({ version: '0.0.1' })]) }, WS],
    ['disabled', { FAKE_HERDR_PLUGINS: JSON.stringify([linked({ enabled: false })]) }, WS],
    ['warnings', { FAKE_HERDR_PLUGINS: JSON.stringify([linked({ warnings: ['x'] })]) }, WS],
    ['list fails', { FAKE_HERDR_LIST_ERROR: 'nope' }, WS],
    ['list garbage', { FAKE_HERDR_LIST_RAW: 'x' }, WS],
    ['no graphwatch', { PATH: [BIN_HERDR, NODEBIN].join(delimiter) }, WS],
    ['old graphwatch', { FAKE_GW_VERSION: 'v0.12.1' }, WS],
    ['no credential', {}, WS_HOSTED],
    ['no lite', { GWLITE_HOME: NOLITE }, WS_DEAD],
    ['bad graph.json', {}, WS_BAD],
    ['no node', { PATH: BIN_HERDR }, WS],
  ];
  for (const [name, extra, cwd] of scenarios) {
    const d = await doctor(extra, cwd);
    const failed = d.checks.filter((c) => c.status === 'fail');
    assert.ok(failed.length > 0, `${name}: something failed`);
    assert.equal(d.ok, false, name);
    for (const c of failed) {
      assert.ok(c.fix && c.fix.length > 10, `${name}: ${c.id} names no fix`);
      assert.ok(c.fix.length < 400, `${name}: ${c.id}'s fix is one line, not a paragraph`);
      assert.ok(!c.fix.includes('\n'), `${name}: ${c.id}'s fix is one line`);
    }
    const text = doctorText(d);
    assert.equal((text.match(/fix: /g) || []).length, failed.length, `${name}: the text prints one fix for each failure`);
    assert.ok(!text.includes(TOKEN) && !text.includes(ENV_KEY), `${name}: no key in the text`);
    assert.ok(!JSON.stringify(d).includes(TOKEN), `${name}: no key in the JSON`);
  }
});

// ---- doctor through the command line: output, JSON, exit codes

function cli(args, e, cwd = WS) {
  const child = spawn(process.execPath, [CLI, 'herdr', ...args], { env: e, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  return new Promise((r) => child.on('exit', (code) => r({ code, out, err })));
}

test('doctor on the command line: text and exit codes, outside Herdr and inside it', { skip: SKIP }, async () => {
  const good = await cli(['doctor'], env({}, 'cli-good'));
  assert.equal(good.code, 0, good.out + good.err);
  assert.match(good.out, /^Graph Watch for Herdr: doctor \(instruxi\.graphwatch .*, outside Herdr\)\nworkspace: /);
  assert.match(good.out, /\[ {2}ok \] Herdr: 0\.9\.5 at /);
  assert.match(good.out, /\[ {2}ok \] Lite: running on port \d+ /);
  assert.match(good.out, /All checks passed\.\n$/);
  const inside = await cli(['doctor'], env({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p9', HERDR_WORKSPACE_ID: 'w1' }, 'cli-inside'));
  assert.equal(inside.code, 0, inside.out + inside.err);
  assert.match(inside.out, /inside Herdr\)/);
  const bad = await cli(['doctor'], env({ FAKE_GW_VERSION: 'v0.12.1', FAKE_HERDR_PLUGINS: '[]' }, 'cli-bad'));
  assert.equal(bad.code, 1);
  assert.match(bad.out, /\[ FAIL\] Plugin: .*\n {8}fix: Run `enforcer herdr install`\./);
  assert.match(bad.out, /\[ FAIL\] graphwatch: .*\n {8}fix: Install graphwatch v0\.13\.0/);
  assert.match(bad.out, /2 of 9 checks failed: Plugin, graphwatch\.\n$/);
  const usage = await cli(['doctor', '--nope'], env({}, 'cli-usage'));
  assert.equal(usage.code, 2);
  assert.match(usage.out, /usage: enforcer herdr doctor/);
  const help = await cli(['doctor', '--help'], env({}, 'cli-help'));
  assert.equal(help.code, 0);
  for (const f of [good, inside, bad, help]) assert.ok(!f.out.includes(TOKEN) && !f.err.includes(TOKEN));
});

test('doctor --json has one shape: ok, plugin, version, inside_herdr, workspace, and a check for each thing', { skip: SKIP }, async () => {
  const good = await cli(['doctor', '--json'], env({}, 'json-good'));
  assert.equal(good.code, 0, good.out + good.err);
  const d = JSON.parse(good.out);
  assert.deepEqual(Object.keys(d), ['ok', 'plugin', 'version', 'inside_herdr', 'workspace', 'checks']);
  assert.equal(d.ok, true);
  assert.equal(d.plugin, PLUGIN_ID);
  assert.equal(d.version, PKG_VERSION);
  assert.equal(d.inside_herdr, false);
  assert.equal(realpathSync(d.workspace), realpathSync(WS), 'the directory the command ran in (macOS names a temporary directory by its real path)');
  assert.deepEqual(
    d.checks.map((c) => c.id),
    ['herdr', 'plugin', 'graphwatch', 'server', 'credential', 'lite', 'lite-core', 'plan', 'pane-command'],
  );
  for (const c of d.checks) {
    assert.deepEqual(Object.keys(c), ['id', 'title', 'status', 'detail', 'fix', 'data']);
    assert.ok(['ok', 'fail', 'info', 'skip'].includes(c.status));
    assert.equal(typeof c.detail, 'string');
    assert.ok(c.fix === null || typeof c.fix === 'string');
  }
  assert.equal(good.out.includes(TOKEN), false);
  const bad = await cli(['doctor', '--json'], env({ FAKE_HERDR_PLUGINS: '[]' }, 'json-bad'));
  assert.equal(bad.code, 1);
  const b = JSON.parse(bad.out);
  assert.equal(b.ok, false);
  assert.equal(b.checks.find((c) => c.id === 'plugin').status, 'fail');
  assert.equal(b.checks.find((c) => c.id === 'plugin').fix, 'Run `enforcer herdr install`.');
});

test('install on the command line: link, exit codes, and the same answer with HERDR_ENV=1', { skip: SKIP }, async () => {
  const ok = await cli(['install'], env({}, 'cli-install'));
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /^Herdr 0\.9\.5 at /);
  assert.deepEqual(pluginCalls('cli-install'), [['--version'], ['plugin', 'link', ROOT]]);
  const inside = await cli(['install'], env({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p9' }, 'cli-install-inside'));
  assert.equal(inside.code, 0, inside.out + inside.err);
  const old = await cli(['install'], env({ FAKE_HERDR_VERSION: '0.8.0' }, 'cli-install-old'));
  assert.equal(old.code, 1);
  assert.match(old.out, /fix: Update Herdr/);
  const bad = await cli(['install', '--wat'], env({}, 'cli-install-bad'));
  assert.equal(bad.code, 2);
  // both usages list them: `enforcer herdr` alone, and the top-level one
  const herdrUsage = await cli([], env({}, 'cli-herdr-usage'));
  assert.equal(herdrUsage.code, 2);
  assert.match(herdrUsage.out, /enforcer herdr install \[--dry-run\] \[--json\]/);
  assert.match(herdrUsage.out, /enforcer herdr doctor \[--json\]/);
  const top = await new Promise((r) => {
    const c = spawn(process.execPath, [CLI], { env: env({}, 'cli-top'), stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => r({ code, err }));
  });
  assert.equal(top.code, 2);
  assert.match(top.err, /enforcer herdr install \[--dry-run\] \[--json\] \| doctor \[--json\]/);
  for (const f of [ok, inside, old, bad]) assert.ok(!f.out.includes(TOKEN) && !f.err.includes(TOKEN));
});

test('on a terminal the text wraps to its width, under the label, and breaks no word', { skip: SKIP }, async () => {
  const d = await doctor({ FAKE_GW_VERSION: 'v0.12.1' });
  const wrapped = doctorText(d, { columns: 60 });
  for (const l of wrapped.split('\n')) {
    const longest = Math.max(
      ...l
        .trim()
        .split(' ')
        .map((w) => w.length),
    );
    assert.ok(l.length <= 60 || l.trim().length === longest, `a line is cut at a space or holds one long word: ${l}`);
  }
  assert.match(
    wrapped,
    /\[ FAIL\] graphwatch: graphwatch 0\.12\.1 is too old for this\n {8}pane \(it needs 0\.13\.0\)\.\n {8}fix: Install graphwatch v0\.13\.0 or later from\n {13}https:/,
  );
  assert.equal(doctorText(d), doctorText(d, { columns: 0 }), 'no width, no wrapping');
  assert.equal(fill('[ ok ] ', 'a b c', 5, 7), '[ ok ] a b c', 'a width too small to use changes nothing');
});

test('doctorMain prints help and refuses other words without running a check', { skip: SKIP }, async () => {
  let out = '';
  assert.equal(await doctorMain(['--help'], { env: env(), out: (s) => (out += s) }), 0);
  assert.match(out, /usage: enforcer herdr doctor \[--json\]/);
  out = '';
  assert.equal(await doctorMain(['extra'], { env: env(), out: (s) => (out += s) }), 2);
  assert.match(out, /unexpected extra/);
});

// ---- the sidebar tokens the plan pane reports

test('needs token: text, and the arguments that set and clear it on the pane and on its workspace', { skip: SKIP }, () => {
  assert.equal(needsText({ needs_you: 4, state: 'needs_you' }), '4 need you');
  assert.equal(needsText({ needs_you: 1, state: 'needs_you' }), '1 needs you');
  assert.equal(needsText({ needs_you: 0, state: 'running' }), '');
  assert.equal(needsText({ needs_you: 3, state: 'offline' }), '', 'while the server does not answer the count is not known');
  assert.equal(needsText({ needs_you: 3, state: 'stopped' }), '');
  assert.equal(needsText(null), '');
  const ctx = { paneId: 'w1:p3', workspaceId: 'w1' };
  assert.deepEqual(tokenArgs(ctx, { scope: 'pane', text: '4 need you', seq: 7 }), [
    'pane',
    'report-metadata',
    'w1:p3',
    '--source',
    PLUGIN_ID,
    '--token',
    'needs=4 need you',
    '--ttl-ms',
    String(TOKEN_TTL_MS),
    '--seq',
    '7',
  ]);
  assert.deepEqual(tokenArgs(ctx, { scope: 'workspace', text: '', seq: 8 }), [
    'workspace',
    'report-metadata',
    'w1',
    '--source',
    PLUGIN_ID,
    '--clear-token',
    'needs',
    '--seq',
    '8',
  ]);
  assert.equal(tokenArgs({ paneId: 'w1:p3' }, { scope: 'workspace', text: 'x', seq: 1 }), null, 'no workspace, nothing to address');
  assert.equal(tokenArgs({ workspaceId: 'w1' }, { scope: 'pane', text: 'x', seq: 1 }), null, 'a popup has no pane');
});

test('the reporter sets the needs token after the report, refreshes it, clears it when nothing needs you, and clears it before it releases', {
  skip: SKIP,
}, async () => {
  const f = join(mkdtempSync(join(D, 'tok-')), 'g.json');
  const calls = [];
  let t = 1_000_000;
  let fail = false;
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: !fail, out: '', err: '' };
  };
  const write = (o) => writeFileSync(f, JSON.stringify(o));
  const kinds = () => calls.map((a) => `${a[0]} ${a[1]}`);
  const r = startReporter({ ctx: { paneId: 'w1:p3', workspaceId: 'w1' }, statusFile: f, call, now: () => t, everyMs: 1e9, refreshMs: 60_000 });
  write({ needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you' });
  await r.tick();
  assert.deepEqual(kinds(), ['pane report-agent', 'pane report-metadata', 'workspace report-metadata']);
  assert.equal(calls[1][calls[1].indexOf('--token') + 1], 'needs=2 need you');
  assert.equal(calls[2][2], 'w1');
  // seq grows across every call, so Herdr never sees an older one after a newer
  const seqs = calls.map((a) => Number(a[a.indexOf('--seq') + 1]));
  assert.deepEqual(
    seqs,
    [...seqs].sort((a, b) => a - b),
  );
  assert.equal(new Set(seqs).size, seqs.length);
  // the same plan again: nothing is sent
  t += 5000;
  await r.tick();
  assert.equal(calls.length, 3);
  // the count changes: the token follows
  write({ needs_you: 1, running: 1, done: 2, total: 8, state: 'needs_you' });
  t += 3000;
  await r.tick();
  assert.equal(calls.at(-2)[calls.at(-2).indexOf('--token') + 1], 'needs=1 needs you');
  // nothing changes for a minute: it is sent again, or Herdr lets the token expire
  const sent = calls.length;
  t += 61_000;
  await r.tick();
  assert.ok(calls.length > sent && kinds().slice(sent).includes('pane report-metadata'), 'refreshed after the refresh time');
  // a report Herdr refused does not send tokens
  fail = true;
  write({ needs_you: 5, running: 0, done: 2, total: 8, state: 'needs_you' });
  t += 3000;
  const before = calls.length;
  await r.tick();
  assert.equal(calls.length, before + 1, 'only the report was tried');
  fail = false;
  // nothing needs you any more: the token is cleared, not set to empty text
  write({ needs_you: 0, running: 1, done: 3, total: 8, state: 'running' });
  t += 3000;
  await r.tick();
  const clear = calls.filter((a) => a.includes('--clear-token'));
  assert.deepEqual(
    clear.map((a) => a[0]),
    ['pane', 'workspace'],
  );
  for (const a of clear) assert.ok(!a.includes('--ttl-ms'));
  // needs you again, then the pane closes: the token is cleared before the report is released, and release is last
  write({ needs_you: 2, running: 1, done: 3, total: 8, state: 'needs_you' });
  t += 3000;
  await r.tick();
  await r.stop();
  // the workspace's token first (it outlives the pane), then the pane's, then the release
  const tail = kinds().slice(-3);
  assert.deepEqual(tail, ['workspace report-metadata', 'pane report-metadata', 'pane release-agent']);
  assert.ok(calls.at(-2).includes('--clear-token') && calls.at(-3).includes('--clear-token'));
  for (const a of calls) assert.ok(!a.join(' ').includes(TOKEN), 'no key in a call');
  for (const a of calls.filter((x) => x[1] === 'report-metadata')) assert.ok(a.includes('--source') && a[a.indexOf('--source') + 1] === PLUGIN_ID);
});

test('hangup clears the workspace token at once from a process of its own, and stop does the rest without repeating it', { skip: SKIP }, async () => {
  const f = join(mkdtempSync(join(D, 'tok3-')), 'g.json');
  const calls = [];
  const fired = [];
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: true, out: '', err: '' };
  };
  const fire = (_c, a) => {
    fired.push(a);
    return true;
  };
  const ctx = { paneId: 'w1:p3', workspaceId: 'w1' };
  const r = startReporter({ ctx, statusFile: f, call, fire, now: () => 7_000_000, everyMs: 1e9 });
  r.hangup();
  assert.equal(fired.length, 0, 'nothing was set, nothing to clear');
  writeFileSync(f, JSON.stringify({ needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you' }));
  const r2 = startReporter({ ctx, statusFile: f, call, fire, now: () => 8_000_000, everyMs: 1e9 });
  await r2.tick();
  assert.equal(calls.length, 3, 'the report, the pane token, the workspace token');
  r2.hangup();
  r2.hangup();
  assert.equal(fired.length, 1, 'once, however many times it is asked');
  assert.deepEqual(fired[0].slice(0, 5), ['workspace', 'report-metadata', 'w1', '--source', PLUGIN_ID]);
  assert.ok(fired[0].includes('--clear-token') && fired[0].includes(NEEDS_TOKEN));
  const before = calls.length;
  await r2.stop();
  const after = calls.slice(before).map((a) => `${a[0]} ${a[1]}`);
  assert.deepEqual(after, ['pane report-metadata', 'pane release-agent'], 'the workspace token is not cleared a second time');
  await r.stop();
  // a report is not started once the pane is going
  const r3 = startReporter({ ctx, statusFile: f, call, fire, now: () => 9_000_000, everyMs: 1e9 });
  r3.hangup();
  const n = calls.length;
  await r3.tick();
  assert.equal(calls.length, n);
});

test('the reporter sets no token with nothing needing you, and none when told not to', { skip: SKIP }, async () => {
  const f = join(mkdtempSync(join(D, 'tok2-')), 'g.json');
  const calls = [];
  const call = async (_c, a) => {
    calls.push(a);
    return { ok: true, out: '', err: '' };
  };
  const r = startReporter({ ctx: { paneId: 'w1:p3', workspaceId: 'w1' }, statusFile: f, call, now: () => 5_000_000, everyMs: 1e9 });
  writeFileSync(f, JSON.stringify({ needs_you: 0, running: 2, done: 1, total: 8, state: 'running' }));
  await r.tick();
  await r.stop();
  assert.deepEqual(
    calls.map((a) => a[1]),
    ['report-agent', 'release-agent'],
    'no token was set, so none is cleared',
  );
  const calls2 = [];
  const r2 = startReporter({
    ctx: { paneId: 'w1:p3', workspaceId: 'w1' },
    statusFile: f,
    call: async (_c, a) => {
      calls2.push(a);
      return { ok: true };
    },
    now: () => 6_000_000,
    everyMs: 1e9,
    tokens: false,
  });
  writeFileSync(f, JSON.stringify({ needs_you: 3, running: 0, done: 1, total: 8, state: 'needs_you' }));
  await r2.tick();
  await r2.stop();
  assert.deepEqual(
    calls2.map((a) => a[1]),
    ['report-agent', 'release-agent'],
  );
});

test('two plan panes in one workspace: the one that stays puts the workspace token back soon after the other closes', { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(D, 'tok4-'));
  const status = (name, o) => {
    const f = join(dir, name);
    writeFileSync(f, JSON.stringify(o));
    return f;
  };
  const row = { token: '' }; // what Herdr shows on the workspace's Space row
  const mk = (pane, f, calls) =>
    startReporter({
      ctx: { paneId: pane, workspaceId: 'w1' },
      statusFile: f,
      call: async (_c, a) => {
        calls.push(a);
        if (a[0] === 'workspace' && a[1] === 'report-metadata') row.token = a.includes('--clear-token') ? '' : a[a.indexOf('--token') + 1];
        return { ok: true, out: '', err: '' };
      },
      now: () => t,
      everyMs: 1e9,
    });
  let t = 3_000_000;
  const needsFour = { needs_you: 4, running: 0, done: 1, total: 8, state: 'needs_you' };
  const callsA = [];
  const callsB = [];
  const A = mk('w1:p1', status('a.json', needsFour), callsA);
  const B = mk('w1:p2', status('b.json', needsFour), callsB);
  await A.tick();
  await B.tick();
  assert.equal(row.token, 'needs=4 need you');
  // A closes: it clears the row for both
  await A.stop();
  assert.equal(row.token, '', "the closing pane cleared the workspace's token");
  const sent = callsB.length;
  // B is not told; within the interval it sends nothing
  t += 4000;
  await B.tick();
  assert.equal(callsB.length, sent, 'nothing is sent while the interval has not passed');
  assert.equal(row.token, '');
  // after the interval it sets the workspace token again (that one only: its own pane's token is still there)
  t += 7000;
  await B.tick();
  assert.equal(row.token, 'needs=4 need you', 'the pane that stayed has the Space row back within ten seconds');
  const again = callsB.slice(sent);
  assert.deepEqual(
    again.map((a) => `${a[0]} ${a[1]}`),
    ['workspace report-metadata'],
  );
  // and not more often than that
  t += 3000;
  await B.tick();
  assert.equal(callsB.length, sent + 1);
  // with nothing needing a person there is nothing to put back
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ needs_you: 0, running: 1, done: 2, total: 8, state: 'running' }));
  t += 3000;
  await B.tick();
  assert.equal(row.token, '', 'cleared');
  const quiet = callsB.length;
  t += 30_000;
  await B.tick();
  assert.equal(callsB.length, quiet, 'a clear token is not set again');
  await B.stop();
  for (const a of [...callsA, ...callsB]) assert.ok(!a.join(' ').includes(TOKEN));
});

test('the plan pane sets the needs token on its pane and workspace, and clears it before it releases (SIGHUP)', { skip: SKIP }, async () => {
  const state = join(D, 'pane-state');
  mkdirSync(state, { recursive: true });
  const e = env(
    {
      HERDR_ENV: '1',
      HERDR_PANE_ID: 'w1:p3',
      HERDR_WORKSPACE_ID: 'w1',
      HERDR_TAB_ID: 'w1:t1',
      HERDR_PLUGIN_ID: PLUGIN_ID,
      HERDR_PLUGIN_ROOT: ROOT,
      HERDR_PLUGIN_STATE_DIR: state,
      HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: WS, focused_pane_id: 'w1:p1', invocation_source: 'api' }),
    },
    'pane-tokens',
  );
  const child = spawn(process.execPath, [CLI, 'herdr', 'pane', 'plan'], { env: e, cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const calls = () => lines(e.FAKE_HERDR_LOG).map((l) => l.argv);
  try {
    const set = await until(() => calls().find((a) => a[1] === 'report-metadata' && a[0] === 'pane'));
    assert.ok(set, `no token set: ${out}`);
    assert.equal(set[set.indexOf('--token') + 1], 'needs=2 need you');
    assert.ok(await until(() => calls().some((a) => a[0] === 'workspace' && a[1] === 'report-metadata' && a[2] === 'w1')), 'the workspace row too');
    child.kill('SIGHUP');
    await sleep(40);
    child.kill('SIGHUP');
    assert.equal(await exited, 0, out);
    // the workspace's token is cleared from a process of its own the moment SIGHUP arrives; the pane's token and the
    // report follow, in that order, from the pane's own process
    const all = await until(() => {
      const c = calls();
      return c.some((a) => a[1] === 'release-agent') && c.some((a) => a[0] === 'workspace' && a.includes('--clear-token')) ? c : null;
    });
    assert.ok(all, `no clear and release: ${JSON.stringify(calls())}`);
    const idx = (pred) => all.findIndex(pred);
    const wsClear = idx((a) => a[0] === 'workspace' && a[1] === 'report-metadata' && a.includes('--clear-token'));
    const paneClear = idx((a) => a[0] === 'pane' && a[1] === 'report-metadata' && a.includes('--clear-token'));
    const release = idx((a) => a[1] === 'release-agent');
    assert.ok(wsClear >= 0 && paneClear >= 0 && release > paneClear, `clears and release: ${JSON.stringify(all)}`);
    assert.equal(all.filter((a) => a[0] === 'workspace' && a.includes('--clear-token')).length, 1, 'the workspace token is cleared once');
    assert.ok(!all.slice(Math.min(wsClear, paneClear)).some((a) => a.includes('--token')), 'nothing is set after the clearing begins');
  } finally {
    child.kill('SIGKILL'); // a failed assertion must not leave the pane running
  }
  for (const l of lines(e.FAKE_HERDR_LOG)) {
    assert.ok(!JSON.stringify(l.argv).includes(TOKEN));
    for (const v of Object.values(l.env || {})) assert.ok(!String(v).includes(TOKEN), 'the key is in the environment herdr was run with');
  }
});
