// The one-action layout (src/herdr/layout.mjs, plan WP2.3): `enforcer herdr action open-layout` opens a tab with the plan on
// the left, the dispatcher top right and the worker log bottom right, through a fake `herdr` that keeps panes the way Herdr
// 0.9.5 answered the spike (plan Appendix C) and refuses the flags it refused: a tab takes --workspace and nothing to split,
// a split needs an existing --target-pane, a popup takes neither, nothing takes --cwd. Every call it gets is recorded with
// its environment, and a made-up key is searched for in all of them. No Herdr, no model, no network beyond 127.0.0.1.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeGraphwatch, lines, startFakeLite } from './helpers.mjs';

const SKIP = process.platform === 'win32' ? 'the Herdr plugin runs on Linux and macOS only' : false;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = join(ROOT, 'bin', 'enforcer');
// a made-up key: it must never appear in anything recorded
const TOKEN = 'tok-NEVER-SHOWN-9d2e4c71a8';
const GRAPH = 'g-lay';

const D = mkdtempSync(join(tmpdir(), 'herdr-layout-'));
// Nothing of the machine's own may reach these tests (as glue.test.mjs): not its saved sign-in, not an exported server or key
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
  'ENFORCER_HERDR_CWD',
  'ENFORCER_HERDR_THEN',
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
const { herdrEnv, openedPane, paneOpenArgs, runHerdr } = await import('../../src/herdr/herdr.mjs');
const { actionMain } = await import('../../src/herdr/actions.mjs');
const { LAYOUT, findOpenPlan, layoutAction, layoutLines, openLayout } = await import('../../src/herdr/layout.mjs');
const { PANE_COMMANDS, childEnv, pickPane, tailArgs } = await import('../../src/herdr/panes.mjs');
const { ACTIONS } = await import('../../src/herdr/manifest.mjs');

/**
 * A fake herdr that keeps its panes in $FAKE_HERDR_STATE ({panes, next, tabs}) and records every call as {argv, env} to
 * $FAKE_HERDR_LOG. Failures are asked for with $FAKE_HERDR_FAIL, a comma list of `open:<entrypoint>`, `close:<pane id>`,
 * `focus` and `list`; $FAKE_HERDR_NOID makes an open answer without a pane id.
 */
const fakeHerdr = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify({ argv, env: process.env }) + '\\n');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_HERDR_STATE, 'utf8'));
const save = () => fs.writeFileSync(process.env.FAKE_HERDR_STATE, JSON.stringify(state));
const fail = (process.env.FAKE_HERDR_FAIL || '').split(',').filter(Boolean);
const out = (result) => { process.stdout.write(JSON.stringify({ id: 'cli:x', result })); process.exit(0); };
const err = (code, message) => { process.stderr.write(JSON.stringify({ error: { code, message }, id: 'cli:x' })); process.exit(1); };
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const TITLES = { plan: 'Plan', dispatch: 'Dispatcher', log: 'Dispatcher and workers', workers: 'Workers', pick: 'Pick a plan', 'needs-you': 'Needs you' };
const [a, b] = argv;
if (a === 'plugin' && b === 'pane' && argv[2] === 'open') {
  const e = flag('--entrypoint');
  const where = flag('--placement');
  if (argv.includes('--cwd')) err('invalid_params', 'a relative command fails with --cwd');
  if (fail.includes('open:' + e)) err('invalid_params', 'split refused for ' + e);
  let tab;
  if (where === 'tab') {
    if (argv.includes('--target-pane') || argv.includes('--direction')) err('invalid_params', 'tab plugin panes support workspace_id but not target_pane_id or direction');
    if (!flag('--workspace')) err('invalid_params', 'tab plugin panes need workspace_id');
    state.tabs += 1;
    tab = 'w1:t' + state.tabs;
  } else if (where === 'split') {
    const target = flag('--target-pane');
    if (!target) err('invalid_params', 'split and zoomed plugin panes target an existing pane; use target_pane_id');
    if (argv.includes('--workspace')) err('invalid_params', 'split plugin panes do not take workspace_id');
    const t = state.panes.find((p) => p.pane_id === target);
    if (!t) err('pane_not_found', 'pane ' + target + ' not found');
    tab = t.tab_id;
  } else {
    // a popup is not a Herdr pane: it takes neither a target nor a workspace, and is in no pane list
    if (argv.includes('--target-pane') || argv.includes('--workspace') || argv.includes('--direction')) err('invalid_params', 'overlay and popup plugin panes target the active pane');
    out({ plugin_pane: { entrypoint: e, plugin_id: 'instruxi.graphwatch' }, type: 'plugin_pane_opened' });
  }
  const pane = { pane_id: 'w1:p' + state.next, tab_id: tab, terminal_id: 'term_' + state.next, workspace_id: 'w1', label: TITLES[e] || e, focused: false, cwd: '/plugin' };
  state.next += 1;
  state.panes.push(pane);
  save();
  const shown = process.env.FAKE_HERDR_NOID ? { label: pane.label } : pane;
  out({ plugin_pane: { entrypoint: e, pane: shown, plugin_id: 'instruxi.graphwatch' }, type: 'plugin_pane_opened' });
}
if (a === 'tab' && b === 'focus') {
  if (fail.includes('tab-focus')) err('tab_not_found', 'tab not found');
  if (!state.panes.some((p) => p.tab_id === argv[2])) err('tab_not_found', 'tab ' + argv[2] + ' not found');
  state.focusedTab = argv[2];
  save();
  out({ tab: { tab_id: argv[2], focused: true }, type: 'tab_info' });
}
if (a === 'plugin' && b === 'pane' && argv[2] === 'focus') {
  if (fail.includes('focus')) err('plugin_pane_not_found', 'plugin pane not found');
  const p = state.panes.find((x) => x.pane_id === argv[3]);
  if (!p) err('plugin_pane_not_found', 'plugin pane not found');
  state.focused = p.pane_id;
  save();
  out({ plugin_pane: { entrypoint: 'plan', pane: p, plugin_id: 'instruxi.graphwatch' }, type: 'plugin_pane_focused' });
}
if (a === 'plugin' && b === 'pane' && argv[2] === 'close') {
  if (fail.includes('close:' + argv[3])) err('plugin_pane_not_found', 'plugin pane not found');
  const i = state.panes.findIndex((x) => x.pane_id === argv[3]);
  if (i < 0) err('plugin_pane_not_found', 'plugin pane not found');
  state.panes.splice(i, 1);
  save();
  out({ pane_id: argv[3], type: 'plugin_pane_closed' });
}
if (a === 'pane' && b === 'list') {
  if (fail.includes('list')) err('internal', 'pane list failed');
  out({ panes: state.panes.filter((p) => !flag('--workspace') || p.workspace_id === flag('--workspace')), type: 'pane_list' });
}
if (a === 'notification') out({ shown: false, reason: 'disabled' });
out({ ok: true });
`;

const BIN = join(D, 'bin');
const LITE = join(D, 'lite-home');
let lite;

before(async () => {
  mkdirSync(BIN, { recursive: true });
  writeFileSync(join(BIN, 'herdr'), fakeHerdr);
  writeFileSync(join(BIN, 'graphwatch'), fakeGraphwatch);
  chmodSync(join(BIN, 'herdr'), 0o755);
  chmodSync(join(BIN, 'graphwatch'), 0o755);
  lite = await startFakeLite(LITE, { token: TOKEN });
});
after(() => lite?.close());

let n = 0;
/**
 * One scenario: a workspace directory whose .enforcer/graph.json names the plan and the fake Lite app, a plugin state
 * directory, a fake herdr with one pane (w1:p1, in tab w1:t1), and the environment Herdr gives an action.
 */
function scenario({ graph = GRAPH, graphJson = true, state = {}, extra = {} } = {}) {
  const dir = join(D, `s${++n}`);
  const ws = join(dir, 'workspace');
  const stateDir = join(dir, 'plugin-state');
  for (const d of [join(ws, '.enforcer'), stateDir]) mkdirSync(d, { recursive: true });
  if (graphJson) writeFileSync(join(ws, '.enforcer', 'graph.json'), JSON.stringify({ graph_id: graph, base_url: `http://127.0.0.1:${lite.port}` }));
  const herdrState = join(dir, 'herdr-state.json');
  writeFileSync(
    herdrState,
    JSON.stringify({
      panes: [{ pane_id: 'w1:p1', tab_id: 'w1:t1', terminal_id: 'term_1', workspace_id: 'w1', label: null, focused: true }],
      next: 2,
      tabs: 1,
      ...state,
    }),
  );
  const log = join(dir, 'herdr.jsonl');
  const env = {
    ...process.env,
    PATH: `${BIN}${delimiter}${process.env.PATH}`,
    GWLITE_HOME: LITE,
    HERDR_ENV: '1',
    HERDR_BIN_PATH: join(BIN, 'herdr'),
    HERDR_WORKSPACE_ID: 'w1',
    HERDR_TAB_ID: 'w1:t1',
    HERDR_PLUGIN_ID: 'instruxi.graphwatch',
    HERDR_PLUGIN_ROOT: ROOT,
    HERDR_PLUGIN_STATE_DIR: stateDir,
    HERDR_PLUGIN_ACTION_ID: 'open-layout',
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: ws, tab_id: 'w1:t1', focused_pane_id: 'w1:p1', invocation_source: 'cli' }),
    FAKE_HERDR_LOG: log,
    FAKE_HERDR_STATE: herdrState,
    ...extra,
  };
  // an action runs in no pane
  delete env.HERDR_PANE_ID;
  const panes = () => JSON.parse(readFileSync(herdrState, 'utf8')).panes;
  const calls = () => lines(log).map((l) => l.argv);
  // the real caller (herdr.mjs), with this scenario's environment, minus anything that holds a key as it does
  const call = (ctx, args) => runHerdr(ctx.bin, args, { env: herdrEnv(env) });
  return { dir, ws, stateDir, env, ctx: herdrContext(env), log, panes, calls, herdrState, call };
}

/** The calls that open, close or focus a pane or show a notification, without the lookups. */
const doing = (calls) => calls.filter((a) => !(a[0] === 'pane' && a[1] === 'list'));
const flagsOf = (a, name) => a.flatMap((x, i) => (x === name ? [a[i + 1]] : []));

/** The recorded files and calls must be free of the key. */
function assertNoSecret(s) {
  for (const l of lines(s.log)) {
    assert.ok(!JSON.stringify(l.argv).includes(TOKEN), `the key is in an argument: ${JSON.stringify(l.argv)}`);
    for (const [k, v] of Object.entries(l.env)) assert.ok(!String(v).includes(TOKEN), `the key is in the environment of a herdr call: ${k}`);
  }
  for (const f of readdirSync(s.stateDir)) assert.ok(!readFileSync(join(s.stateDir, f), 'utf8').includes(TOKEN), `the key is in ${f}`);
}

const run = (s, extra = {}) => {
  const out = [];
  return layoutAction(s.ctx, { env: s.env, out: (t) => out.push(t), call: s.call, ...extra }).then((code) => ({ code, out: out.join('') }));
};

// ---- the sequence

test('open-layout: the plan is a tab, the dispatcher splits it to the right, the log splits the dispatcher downward, and nothing else is called', {
  skip: SKIP,
}, async () => {
  const s = scenario();
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  const calls = s.calls();
  // the lookup for an open layout first, then the three opens, in this order, with these flags and no others
  assert.deepEqual(calls[0], ['pane', 'list', '--workspace', 'w1']);
  const open = (e, where, ...more) => ['plugin', 'pane', 'open', '--plugin', 'instruxi.graphwatch', '--entrypoint', e, '--placement', where, ...more];
  const values = ['--env', `ENFORCER_HERDR_GRAPH=${GRAPH}`, '--env', 'ENFORCER_HERDR_LITE=1', '--env', `ENFORCER_HERDR_CWD=${s.ws}`];
  assert.deepEqual(doing(calls), [
    open('plan', 'tab', '--workspace', 'w1', ...values, '--focus'),
    open('dispatch', 'split', '--target-pane', 'w1:p2', '--direction', 'right', ...values, '--no-focus'),
    open('workers', 'split', '--target-pane', 'w1:p3', '--direction', 'down', ...values, '--no-focus'),
    // then the new tab is brought into view for a client that is attached (--focus alone does not do that on 0.9.5)
    ['tab', 'focus', 'w1:t2'],
  ]);
  for (const a of calls) assert.ok(!a.includes('--cwd'), 'a relative pane command fails with --cwd');
  // the layout is in one new tab: the plan, and the two splits of it
  const panes = s.panes();
  assert.deepEqual(
    panes.map((p) => [p.pane_id, p.tab_id, p.label]),
    [
      ['w1:p1', 'w1:t1', null],
      ['w1:p2', 'w1:t2', 'Plan'],
      ['w1:p3', 'w1:t2', 'Dispatcher'],
      ['w1:p4', 'w1:t2', 'Workers'],
    ],
  );
  assert.match(
    r.out,
    /Opened the layout for g-lay in tab w1:t2: the plan on the left \(w1:p2\), the dispatcher top right \(w1:p3\), the worker log bottom right \(w1:p4\)\./,
  );
  // remembered, as ids
  const rec = JSON.parse(readFileSync(join(s.stateDir, `layout.${GRAPH}.w1.json`), 'utf8'));
  assert.deepEqual([rec.plan.pane_id, rec.dispatch.pane_id, rec.workers.pane_id, rec.tab_id], ['w1:p2', 'w1:p3', 'w1:p4', 'w1:t2']);
  assertNoSecret(s);
});

test('open-layout: the graph and the server are found first, and only a Lite app on this machine is passed as `lite`; a hosted server goes as its address', {
  skip: SKIP,
}, async () => {
  const s = scenario({ graphJson: false, extra: { ENFORCER_HERDR_GRAPH: 'g-from-env', ENFORCER_HERDR_BASE: `http://127.0.0.1:${lite.port}` } });
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  const opens = doing(s.calls()).filter((a) => a[2] === 'open');
  assert.equal(opens.length, 3);
  for (const a of opens) {
    assert.ok(flagsOf(a, '--env').includes('ENFORCER_HERDR_GRAPH=g-from-env'));
    assert.ok(flagsOf(a, '--env').includes('ENFORCER_HERDR_LITE=1'), 'the Lite app the address names is found as Lite');
    assert.ok(!flagsOf(a, '--env').some((e) => e.startsWith('ENFORCER_HERDR_BASE=')));
  }
  // the order of every pane: nothing is opened before the lookups (the resolver ran before any call)
  assert.deepEqual(s.calls()[0], ['pane', 'list', '--workspace', 'w1']);
  assertNoSecret(s);
});

test('open-layout from the real command: the manifest runs it, and it opens the three panes', { skip: SKIP }, async () => {
  const s = scenario();
  const child = spawn(process.execPath, [CLI, 'herdr', 'action', 'open-layout'], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0, out);
  assert.equal(doing(s.calls()).length, 4, 'three opens and the tab brought into view');
  assert.deepEqual(
    s.panes().map((p) => p.label),
    [null, 'Plan', 'Dispatcher', 'Workers'],
  );
  assert.match(out, /Opened the layout for g-lay/);
  assertNoSecret(s);
});

// ---- the sizes and the placement flags

test('the layout steps follow plan 5.4a: a tab takes --workspace only, a split a target pane and a direction, none --cwd', { skip: SKIP }, () => {
  assert.deepEqual(
    LAYOUT.map((l) => [l.id, l.placement, l.of ?? null, l.direction ?? null]),
    [
      ['plan', 'tab', null, null],
      ['dispatch', 'split', 'plan', 'right'],
      ['workers', 'split', 'dispatch', 'down'],
    ],
  );
  const ctx = { paneId: 'w1:p9', workspaceId: 'w1' };
  const tail = (a) => a.slice(8);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'dispatch', { target: 'w1:p2', direction: 'right', focus: false })), [
    'split',
    '--target-pane',
    'w1:p2',
    '--direction',
    'right',
    '--no-focus',
  ]);
  // without a target the pane the action ran from is split, as before; a direction is for splits only
  assert.deepEqual(tail(paneOpenArgs(ctx, 'dispatch', { direction: 'right' })), ['split', '--target-pane', 'w1:p9', '--direction', 'right', '--focus']);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'plan', { target: 'w1:p2', direction: 'right', workspace: 'w2' })), ['tab', '--workspace', 'w2', '--focus']);
  assert.deepEqual(tail(paneOpenArgs(ctx, 'needs-you', { target: 'w1:p2', direction: 'down' })), ['popup', '--width', '80%', '--height', '70%', '--focus']);
});

// ---- idempotent

test('open-layout twice: the second finds the plan pane for the graph and shows it; nothing is opened and no second tab appears', { skip: SKIP }, async () => {
  const s = scenario();
  assert.equal((await run(s)).code, 0);
  const before = s.panes().length;
  const second = await run(s);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /The layout for g-lay is open already: showing its plan pane \(w1:p2\)\./);
  assert.equal(s.panes().length, before, 'no pane was opened');
  const last = doing(s.calls()).slice(4); // after the first run: three opens and the tab brought into view
  assert.deepEqual(last, [
    ['tab', 'focus', 'w1:t2'],
    ['plugin', 'pane', 'focus', 'w1:p2'],
  ]);
  const st = JSON.parse(readFileSync(s.herdrState, 'utf8'));
  assert.deepEqual([st.focusedTab, st.focused], ['w1:t2', 'w1:p2'], 'the tab is in view and the plan pane has the keys');
  // and again, from the real command
  const child = spawn(process.execPath, [CLI, 'herdr', 'action', 'open-layout'], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  assert.equal(await new Promise((r) => child.on('close', r)), 0);
  assert.match(out, /open already/);
  assert.equal(s.panes().length, before);
  assertNoSecret(s);
});

test('showing the layout that is open: either call is enough; when neither works it says so and opens nothing', { skip: SKIP }, async () => {
  const one = scenario();
  await run(one);
  one.env.FAKE_HERDR_FAIL = 'tab-focus';
  const a = await run(one);
  assert.equal(a.code, 0, 'the plan pane took the keys');
  one.env.FAKE_HERDR_FAIL = 'focus';
  const b = await run(one);
  assert.equal(b.code, 0, 'the tab came into view');
  one.env.FAKE_HERDR_FAIL = 'focus,tab-focus';
  const c = await run(one);
  assert.equal(c.code, 1);
  assert.match(c.out, /the plan pane w1:p2 is open already, but Herdr would not show it/);
  assert.equal(one.panes().length, 4, 'and no second layout');
});

test('open-layout after the layout was closed opens a new one: the plan pane the record names is gone', { skip: SKIP }, async () => {
  const s = scenario();
  await run(s);
  for (const id of ['w1:p4', 'w1:p3', 'w1:p2']) assert.equal((await s.call(s.ctx, ['plugin', 'pane', 'close', id])).ok, true);
  assert.equal(await findOpenPlan(s.ctx, GRAPH, { call: s.call }), null);
  assert.equal(existsSync(join(s.stateDir, `layout.${GRAPH}.w1.json`)), false, 'the stale record is dropped');
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(
    s.panes().map((p) => [p.pane_id, p.tab_id]),
    [
      ['w1:p1', 'w1:t1'],
      ['w1:p5', 'w1:t3'],
      ['w1:p6', 'w1:t3'],
      ['w1:p7', 'w1:t3'],
    ],
  );
});

test('a pane that came back under the same id (another terminal) is not the layout', { skip: SKIP }, async () => {
  const s = scenario();
  await run(s);
  // Herdr restarted: pane ids start over, and w1:p2 is another terminal now
  const st = JSON.parse(readFileSync(s.herdrState, 'utf8'));
  st.panes.find((p) => p.pane_id === 'w1:p2').terminal_id = 'term_other';
  writeFileSync(s.herdrState, JSON.stringify(st));
  assert.equal(await findOpenPlan(s.ctx, GRAPH, { call: s.call }), null);
});

/** What the plan key leaves: a tab with a plan pane, called Plan, and the status file its viewer keeps while it runs. */
async function planKeyTab(s) {
  const r = await s.call(s.ctx, [
    'plugin',
    'pane',
    'open',
    '--plugin',
    'instruxi.graphwatch',
    '--entrypoint',
    'plan',
    '--placement',
    'tab',
    '--workspace',
    'w1',
  ]);
  assert.equal(r.ok, true, r.err);
  const pane = /** @type {any} */ (openedPane(r.out));
  writeFileSync(statusFilePath({ stateDir: s.stateDir, paneId: pane.pane_id }, GRAPH), '{}');
  return pane;
}
const envFlags = (s) => ['--env', `ENFORCER_HERDR_GRAPH=${GRAPH}`, '--env', 'ENFORCER_HERDR_LITE=1', '--env', `ENFORCER_HERDR_CWD=${s.ws}`];
const openCall = (e, where, ...more) => ['plugin', 'pane', 'open', '--plugin', 'instruxi.graphwatch', '--entrypoint', e, '--placement', where, ...more];

test('a plan pane opened the other way (the plan action or the picker) is found by its status file for the graph', { skip: SKIP }, async () => {
  const s = scenario();
  // the plan pane the plan action opened: a pane called Plan in its own tab
  const st = JSON.parse(readFileSync(s.herdrState, 'utf8'));
  st.panes.push({ pane_id: 'w1:p5', tab_id: 'w1:t2', terminal_id: 'term_5', workspace_id: 'w1', label: 'Plan' });
  st.next = 6;
  st.tabs = 2;
  writeFileSync(s.herdrState, JSON.stringify(st));
  // a Plan pane of another graph does not count, and one with no status file (not running) does not either
  assert.equal(await findOpenPlan(s.ctx, GRAPH, { call: s.call }), null);
  writeFileSync(statusFilePath({ stateDir: s.stateDir, paneId: 'w1:p5' }, 'another-graph'), '{}');
  assert.equal(await findOpenPlan(s.ctx, GRAPH, { call: s.call }), null);
  writeFileSync(statusFilePath({ stateDir: s.stateDir, paneId: 'w1:p5' }, GRAPH), '{}');
  assert.deepEqual(await findOpenPlan(s.ctx, GRAPH, { call: s.call }), {
    pane_id: 'w1:p5',
    terminal_id: 'term_5',
    tab_id: 'w1:t2',
    from: 'plan pane',
    dispatch: null,
    workers: null,
  });
  // a dispatcher or a log in another tab is not this plan's tab's
  st.panes.push({ pane_id: 'w1:p6', tab_id: 'w1:t1', terminal_id: 'term_6', workspace_id: 'w1', label: 'Dispatcher' });
  st.panes.push({ pane_id: 'w1:p7', tab_id: 'w1:t1', terminal_id: 'term_7', workspace_id: 'w1', label: 'Workers' });
  writeFileSync(s.herdrState, JSON.stringify(st));
  const found = await findOpenPlan(s.ctx, GRAPH, { call: s.call });
  assert.deepEqual([found?.dispatch, found?.workers], [null, null]);
  // in the same tab they are, and so is the log pane as a worker log
  st.panes.find((p) => p.pane_id === 'w1:p6').tab_id = 'w1:t2';
  st.panes.find((p) => p.pane_id === 'w1:p7').tab_id = 'w1:t2';
  st.panes.find((p) => p.pane_id === 'w1:p7').label = 'Dispatcher and workers';
  writeFileSync(s.herdrState, JSON.stringify(st));
  const both = await findOpenPlan(s.ctx, GRAPH, { call: s.call });
  assert.deepEqual([both?.dispatch?.pane_id, both?.workers?.pane_id], ['w1:p6', 'w1:p7']);
  // a pane in another workspace is not this workspace's
  const other = scenario();
  const so = JSON.parse(readFileSync(other.herdrState, 'utf8'));
  so.panes.push({ pane_id: 'w2:p1', tab_id: 'w2:t1', terminal_id: 'term_w2', workspace_id: 'w2', label: 'Plan' });
  writeFileSync(other.herdrState, JSON.stringify(so));
  writeFileSync(statusFilePath({ stateDir: other.stateDir, paneId: 'w2:p1' }, GRAPH), '{}');
  assert.equal(await findOpenPlan(other.ctx, GRAPH, { call: other.call }), null);
});

test('the plan was opened first (the plan key): the layout key opens the dispatcher and the log beside that plan pane, and says so; it never says the layout is open', {
  skip: SKIP,
}, async () => {
  const s = scenario();
  const plan = await planKeyTab(s); // w1:p2 in tab w1:t2, on its own
  const setup = doing(s.calls()).length;
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /open already/);
  assert.match(
    r.out,
    /The plan for g-lay was open in tab w1:t2 \(w1:p2\) without all of the layout: opened beside it the dispatcher top right \(w1:p3\) and the worker log bottom right \(w1:p4\)\./,
  );
  assert.deepEqual(doing(s.calls()).slice(setup), [
    // the splits of that plan pane, not a new tab, with the plan and server it was found for
    openCall('dispatch', 'split', '--target-pane', 'w1:p2', '--direction', 'right', ...envFlags(s), '--no-focus'),
    openCall('workers', 'split', '--target-pane', 'w1:p3', '--direction', 'down', ...envFlags(s), '--no-focus'),
    // its tab comes into view and the plan pane has the keys
    ['tab', 'focus', 'w1:t2'],
    ['plugin', 'pane', 'focus', 'w1:p2'],
  ]);
  assert.deepEqual(
    s.panes().map((p) => [p.pane_id, p.tab_id, p.label]),
    [
      ['w1:p1', 'w1:t1', null],
      ['w1:p2', 'w1:t2', 'Plan'],
      ['w1:p3', 'w1:t2', 'Dispatcher'],
      ['w1:p4', 'w1:t2', 'Workers'],
    ],
  );
  const rec = JSON.parse(readFileSync(join(s.stateDir, `layout.${GRAPH}.w1.json`), 'utf8'));
  assert.deepEqual([rec.plan.pane_id, rec.dispatch.pane_id, rec.workers.pane_id, rec.tab_id], [plan.pane_id, 'w1:p3', 'w1:p4', 'w1:t2']);
  // now it is the whole layout, and pressing the key again shows it and opens nothing
  const before = s.panes().length;
  const again = await run(s);
  assert.match(again.out, /The layout for g-lay is open already: showing its plan pane \(w1:p2\)\./);
  assert.equal(s.panes().length, before);
  assertNoSecret(s);
});

test("the layout's dispatcher pane was closed (a preflight that stopped it): the key opens the dispatcher again right of the plan, and the log below it", {
  skip: SKIP,
}, async () => {
  const s = scenario();
  await run(s); // plan w1:p2, dispatcher w1:p3, workers w1:p4, all in tab w1:t2
  assert.equal((await s.call(s.ctx, ['plugin', 'pane', 'close', 'w1:p3'])).ok, true);
  const setup = doing(s.calls()).length;
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /open already/);
  assert.match(
    r.out,
    /The plan for g-lay was open in tab w1:t2 \(w1:p2\) without all of the layout: opened beside it the dispatcher top right \(w1:p5\) and the worker log bottom right \(w1:p6\)\./,
  );
  assert.deepEqual(doing(s.calls()).slice(setup), [
    openCall('dispatch', 'split', '--target-pane', 'w1:p2', '--direction', 'right', ...envFlags(s), '--no-focus'),
    // the log that had the right side to itself is closed and opened again below the dispatcher
    ['plugin', 'pane', 'close', 'w1:p4'],
    openCall('workers', 'split', '--target-pane', 'w1:p5', '--direction', 'down', ...envFlags(s), '--no-focus'),
    ['tab', 'focus', 'w1:t2'],
    ['plugin', 'pane', 'focus', 'w1:p2'],
  ]);
  assert.deepEqual(
    s.panes().map((p) => [p.pane_id, p.tab_id, p.label]),
    [
      ['w1:p1', 'w1:t1', null],
      ['w1:p2', 'w1:t2', 'Plan'],
      ['w1:p5', 'w1:t2', 'Dispatcher'],
      ['w1:p6', 'w1:t2', 'Workers'],
    ],
  );
  const rec = JSON.parse(readFileSync(join(s.stateDir, `layout.${GRAPH}.w1.json`), 'utf8'));
  assert.deepEqual([rec.plan.pane_id, rec.dispatch.pane_id, rec.workers.pane_id], ['w1:p2', 'w1:p5', 'w1:p6']);
  // when Herdr will not close the log, it stays where it is, and the dispatcher is still opened
  const t = scenario();
  await run(t);
  await t.call(t.ctx, ['plugin', 'pane', 'close', 'w1:p3']);
  t.env.FAKE_HERDR_FAIL = 'close:w1:p4';
  const kept = await run(t);
  assert.equal(kept.code, 0, kept.out);
  assert.match(kept.out, /opened beside it the dispatcher top right \(w1:p5\)\./);
  assert.deepEqual(
    t.panes().map((p) => [p.pane_id, p.label]),
    [
      ['w1:p1', null],
      ['w1:p2', 'Plan'],
      ['w1:p4', 'Workers'],
      ['w1:p5', 'Dispatcher'],
    ],
  );
});

test("only the layout's log pane was closed: the key opens it again below the dispatcher, and touches nothing else", { skip: SKIP }, async () => {
  const s = scenario();
  await run(s);
  assert.equal((await s.call(s.ctx, ['plugin', 'pane', 'close', 'w1:p4'])).ok, true);
  const setup = doing(s.calls()).length;
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /opened beside it the worker log bottom right \(w1:p5\)\./);
  assert.deepEqual(doing(s.calls()).slice(setup), [
    openCall('workers', 'split', '--target-pane', 'w1:p3', '--direction', 'down', ...envFlags(s), '--no-focus'),
    ['tab', 'focus', 'w1:t2'],
    ['plugin', 'pane', 'focus', 'w1:p2'],
  ]);
});

test('a step Herdr refuses while the plan pane was open already: what this opened is closed again, and the plan pane stays', { skip: SKIP }, async () => {
  const one = scenario();
  const plan = await planKeyTab(one);
  one.env.FAKE_HERDR_FAIL = 'open:dispatch';
  const a = await run(one);
  assert.equal(a.code, 1);
  assert.match(a.out, /did not open: Herdr would not open the dispatcher pane/);
  assert.match(a.out, /Nothing was opened\./);
  assert.match(a.out, new RegExp(`The plan pane \\(${plan.pane_id}\\) is open as it was\\.`));
  assert.deepEqual(
    one.panes().map((p) => p.pane_id),
    ['w1:p1', plan.pane_id],
  );
  const two = scenario();
  await planKeyTab(two);
  two.env.FAKE_HERDR_FAIL = 'open:workers';
  const b = await run(two);
  assert.equal(b.code, 1);
  assert.match(b.out, /Herdr would not open the worker log pane/);
  assert.match(b.out, /It closed what it had opened \(w1:p3\), so nothing is left half open\./);
  assert.match(b.out, /The plan pane \(w1:p2\) is open as it was\./);
  assert.deepEqual(
    two.panes().map((p) => p.pane_id),
    ['w1:p1', 'w1:p2'],
  );
  // and the next press, with Herdr well again, fills it in
  delete two.env.FAKE_HERDR_FAIL;
  const c = await run(two);
  assert.equal(c.code, 0, c.out);
  assert.equal(two.panes().filter((p) => p.tab_id === 'w1:t2').length, 3);
});

test('a layout for another graph in this workspace does not stop this one; and Herdr that cannot list panes does not stop it either', {
  skip: SKIP,
}, async () => {
  const s = scenario();
  await run(s);
  const other = join(s.ws, '.enforcer', 'graph.json');
  writeFileSync(other, JSON.stringify({ graph_id: 'g-two', base_url: `http://127.0.0.1:${lite.port}` }));
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Opened the layout for g-two/);
  assert.equal(s.panes().length, 7);
  // pane list fails: the layout is opened (a failing Herdr fails its own opens, which are reported)
  const f = scenario({ extra: { FAKE_HERDR_FAIL: 'list' } });
  assert.equal((await run(f)).code, 0);
  assert.equal(doing(f.calls()).filter((a) => a[2] === 'open').length, 3);
});

// ---- a step fails halfway

test('the dispatcher split is refused: the plan pane that was opened is closed again, nothing is left, and it is said (also as a notification)', {
  skip: SKIP,
}, async () => {
  const s = scenario({ extra: { FAKE_HERDR_FAIL: 'open:dispatch' } });
  const r = await run(s);
  assert.equal(r.code, 1);
  assert.deepEqual(
    doing(s.calls()).map((a) => a.slice(0, 4)),
    [
      ['plugin', 'pane', 'open', '--plugin'],
      ['plugin', 'pane', 'open', '--plugin'],
      ['plugin', 'pane', 'close', 'w1:p2'],
      ['notification', 'show', 'Graph Watch: the layout did not open', '--body'],
    ],
  );
  assert.deepEqual(
    s.panes().map((p) => p.pane_id),
    ['w1:p1'],
    'the pane it opened is closed, and with it the tab',
  );
  assert.equal(existsSync(join(s.stateDir, `layout.${GRAPH}.w1.json`)), false, 'no record of a layout that is not there');
  assert.match(r.out, /The layout for g-lay did not open: Herdr would not open the dispatcher pane \(split refused for dispatch \(invalid_params\)\)\./);
  assert.match(r.out, /It closed what it had opened \(w1:p2\), so nothing is left half open\./);
  const note = doing(s.calls()).at(-1);
  assert.ok(note.at(-1).includes('did not open') && note.at(-1).includes('dispatcher'));
  assertNoSecret(s);
});

test('the log split is refused: the dispatcher pane and then the plan pane are closed, last first', { skip: SKIP }, async () => {
  const s = scenario({ extra: { FAKE_HERDR_FAIL: 'open:workers' } });
  const r = await run(s);
  assert.equal(r.code, 1);
  assert.deepEqual(
    doing(s.calls())
      .filter((a) => a[2] === 'close')
      .map((a) => a[3]),
    ['w1:p3', 'w1:p2'],
  );
  assert.deepEqual(
    s.panes().map((p) => p.pane_id),
    ['w1:p1'],
  );
  assert.match(r.out, /would not open the worker log pane/);
  assert.match(r.out, /closed what it had opened \(w1:p3, w1:p2\)/);
});

test('the first open is refused: nothing was opened, and it says so', { skip: SKIP }, async () => {
  const s = scenario({ extra: { FAKE_HERDR_FAIL: 'open:plan' } });
  const r = await run(s);
  assert.equal(r.code, 1);
  assert.equal(s.panes().length, 1);
  assert.match(r.out, /would not open the plan pane/);
  assert.match(r.out, /Nothing was opened\./);
  assert.ok(doing(s.calls()).some((a) => a[0] === 'notification'));
});

test('a pane that cannot be closed again is named, so it can be closed by hand; its record stays, and the next try shows the plan pane', {
  skip: SKIP,
}, async () => {
  const s = scenario({ extra: { FAKE_HERDR_FAIL: 'open:workers,close:w1:p3' } });
  const r = await run(s);
  assert.equal(r.code, 1);
  assert.match(r.out, /It could not close w1:p3 again/);
  assert.match(r.out, /close that pane by hand/);
  assert.match(r.out, /It closed w1:p2\./);
  assert.deepEqual(
    s.panes().map((p) => p.pane_id),
    ['w1:p1', 'w1:p3'],
  );
  const text = layoutLines(GRAPH, { ok: false, error: 'x', step: 'workers', undone: [], stuck: ['w1:p3', 'w1:p2'], closeError: 'y' }).join('\n');
  assert.match(text, /close those panes by hand/);
});

test('an answer that names no pane is a failure, and nothing after it is opened', { skip: SKIP }, async () => {
  const s = scenario({ extra: { FAKE_HERDR_NOID: '1' } });
  const r = await run(s);
  assert.equal(r.code, 1);
  assert.match(r.out, /Herdr did not say which pane it opened/);
  assert.equal(doing(s.calls()).filter((a) => a[2] === 'open').length, 1);
});

test('a workspace with no id cannot take a tab: nothing is called to open, and it says so', { skip: SKIP }, async () => {
  const s = scenario();
  const ctx = { ...s.ctx, workspaceId: null };
  const r = await openLayout(ctx, { graph: GRAPH, server: 'http://127.0.0.1:1', lite: true }, { call: s.call });
  assert.equal(r.ok, false);
  assert.match(r.error, /no workspace/);
  assert.equal(doing(s.calls()).length, 0);
});

// ---- before anything is opened

test('no plan is set: the picker opens (a popup) with the layout as what comes next, and no pane of the layout is opened', { skip: SKIP }, async () => {
  const s = scenario({ graphJson: false });
  const r = await run(s);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /No plan is set for this workspace yet/);
  assert.deepEqual(s.calls(), [
    [
      'plugin',
      'pane',
      'open',
      '--plugin',
      'instruxi.graphwatch',
      '--entrypoint',
      'pick',
      '--placement',
      'popup',
      '--width',
      '80%',
      '--height',
      '70%',
      '--env',
      'ENFORCER_HERDR_THEN=layout',
      '--focus',
    ],
  ]);
});

test('the picker with the layout to follow: a chosen plan opens the layout for it (and is remembered); a layout that fails is shown and waits for a key', {
  skip: SKIP,
}, async () => {
  const s = scenario({ graphJson: false });
  // the popup's own environment: the action's, plus what the action opened it with, and no HERDR_PANE_ID
  const env = { ...s.env, ENFORCER_HERDR_THEN: 'layout' };
  const ctx = herdrContext(env);
  const picked = { graph: 'g-picked', server: `http://127.0.0.1:${lite.port}`, lite: true };
  const io = Object.assign(new PassThrough(), { stdout: new PassThrough(), stdin: new PassThrough(), signals: new PassThrough() });
  assert.equal(await pickPane(ctx, { env, io, call: s.call, pickImpl: async () => picked }), 0);
  const opens = doing(s.calls()).filter((a) => a[2] === 'open');
  assert.equal(opens.length, 3);
  assert.deepEqual(
    opens.map((a) => flagsOf(a, '--entrypoint')[0]),
    ['plan', 'dispatch', 'workers'],
  );
  for (const a of opens) assert.ok(flagsOf(a, '--env').includes('ENFORCER_HERDR_GRAPH=g-picked'));
  assert.ok(existsSync(join(s.stateDir, 'picks.json')), 'the choice is remembered for the workspace');
  assert.ok(!opens.some((a) => a.includes('ENFORCER_HERDR_THEN=layout')), 'the next pane is not told to open a layout');

  // a refused split in the popup: it says why and waits for a key
  const f = scenario({ graphJson: false, extra: { FAKE_HERDR_FAIL: 'open:dispatch' } });
  const fenv = { ...f.env, ENFORCER_HERDR_THEN: 'layout' };
  const fio = Object.assign(new PassThrough(), { stdout: new PassThrough(), stdin: new PassThrough(), signals: new PassThrough() });
  let shown = '';
  fio.stdout.on('data', (d) => (shown += d));
  const done = pickPane(herdrContext(fenv), { env: fenv, io: fio, call: f.call, pickImpl: async () => picked });
  await new Promise((r) => setTimeout(r, 400));
  assert.match(shown, /The layout for g-picked did not open/);
  assert.match(shown, /Press any key to close this pane\./);
  fio.stdin.write('x');
  assert.equal(await done, 1);
  assert.deepEqual(
    f.panes().map((p) => p.pane_id),
    ['w1:p1'],
  );
});

test('the server cannot be found: nothing is opened, a notification says why, exit 1', { skip: SKIP }, async () => {
  const empty = join(D, 'no-lite');
  mkdirSync(empty, { recursive: true });
  const s = scenario({ graphJson: false, extra: { ENFORCER_HERDR_GRAPH: 'g-x', ENFORCER_HERDR_LITE: '1', GWLITE_HOME: empty } });
  const r = await run(s);
  assert.equal(r.code, 1);
  assert.match(r.out, /Graph Watch cannot reach the server for graph g-x/);
  assert.match(r.out, /Nothing was opened\./);
  assert.match(r.out, /the Graph Watch Lite app/);
  assert.match(r.out, /"Graph Watch: start Lite" in Herdr \(prefix, Alt\+r, or `herdr plugin action invoke instruxi\.graphwatch\.start-lite`\)/);
  const calls = s.calls();
  assert.ok(
    calls.every((a) => a[0] === 'notification'),
    `only the notification: ${JSON.stringify(calls)}`,
  );
  assert.equal(s.panes().length, 1);
});

test('outside Herdr (no HERDR_ENV=1) nothing Herdr-specific runs', { skip: SKIP }, async () => {
  const s = scenario();
  const env = { ...s.env, HERDR_ENV: '' };
  const out = [];
  assert.equal(await actionMain('open-layout', herdrContext(env), { env, out: (t) => out.push(t), call: s.call }), 2);
  assert.match(out.join(''), /run it from Herdr/);
  assert.deepEqual(s.calls(), []);
  assert.equal(s.panes().length, 1);
});

// ---- the worker log, beside the dispatcher

test('the workers pane follows the workers only; the log pane on its own still follows the dispatcher and the workers', { skip: SKIP }, async () => {
  assert.deepEqual(tailArgs({ graph: 'g1' }).slice(-3), ['tail', 'g1', '--workers']);
  assert.deepEqual(tailArgs({ graph: 'g1' }, { workersOnly: true }).slice(-3), ['tail', 'g1', '--workers-only']);
  assert.equal(PANE_COMMANDS.workers.length, 2);
  const s = scenario();
  for (const [pane, want] of [
    ['workers', '--workers-only'],
    ['log', '--workers'],
  ]) {
    const env = { ...s.env, ENFORCER_HERDR_GRAPH: GRAPH, ENFORCER_HERDR_LITE: '1', ENFORCER_HERDR_CWD: s.ws, GRAPH_ID: 'not-this-one' };
    const seen = [];
    const io = Object.assign(new PassThrough(), { stdout: new PassThrough(), signals: new PassThrough() });
    const spawnImpl = (cmd, args, o) => {
      seen.push({ cmd, args, env: o.env });
      const ee = new EventEmitter();
      setImmediate(() => ee.emit('exit', 0, null));
      return Object.assign(ee, { kill() {} });
    };
    assert.equal(await PANE_COMMANDS[pane](herdrContext(env), { env, io, spawnImpl }), 0);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].args.slice(-3), ['tail', GRAPH, want]);
    assert.ok(!JSON.stringify(seen[0].env).includes(TOKEN), 'no key in what the tail is given');
    // what the pane was opened with is the pane's to read, not its child's: the plan, the server and the directory stay out of it
    for (const k of Object.keys(seen[0].env)) assert.ok(!k.startsWith('ENFORCER_HERDR_') && k !== 'GRAPH_ID', `${k} is in the tail's environment`);
    assert.equal(seen[0].env.HERDR_ENV, '1', 'what Herdr gave the pane still reaches it');
  }
});

test("a pane's children do not inherit the values the pane was opened with", { skip: SKIP }, () => {
  const env = {
    PATH: '/bin',
    HERDR_ENV: '1',
    HERDR_PANE_ID: 'w1:p3',
    GRAPH_ID: 'g',
    ENFORCER_HERDR_GRAPH: 'g',
    ENFORCER_HERDR_BASE: 'http://x',
    ENFORCER_HERDR_LITE: '1',
    ENFORCER_HERDR_CWD: '/ws',
    ENFORCER_HERDR_THEN: 'layout',
  };
  assert.deepEqual(childEnv(env), { PATH: '/bin', HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3' });
  assert.equal(childEnv(env, { server: 'http://y' }).ENFORCER_BASE_URL, 'http://y', "the log's server is its own address");
  assert.equal(env.ENFORCER_HERDR_CWD, '/ws', "the pane's own environment is not changed");
});

// ---- what the context says

test('a pane opened by the layout is told the workspace directory, and it beats the plugin directory Herdr reports right after the plan tab opens', {
  skip: SKIP,
}, () => {
  const s = scenario();
  const racing = {
    ...s.env,
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: 'w1', workspace_cwd: ROOT, focused_pane_id: 'w1:p2' }),
  };
  assert.equal(herdrContext(racing).workspaceCwd, null, 'on its own the plugin directory says nothing about the workspace');
  assert.equal(herdrContext({ ...racing, ENFORCER_HERDR_CWD: s.ws }).workspaceCwd, s.ws);
  assert.equal(herdrContext(s.env).workspaceCwd, s.ws);
});

test('the manifest has the action, the docs name it and its key, and the sizes are said', { skip: SKIP }, () => {
  const a = ACTIONS.find((x) => x.id === 'open-layout');
  assert.ok(a);
  assert.deepEqual(a.command, ['node', 'bin/enforcer', 'herdr', 'action', 'open-layout']);
  const docs = readFileSync(join(ROOT, 'docs', 'herdr.md'), 'utf8');
  for (const x of ACTIONS) assert.ok(docs.includes(x.id), `docs/herdr.md names the action ${x.id}`);
  assert.match(docs, /prefix, Alt\+o/);
  assert.match(docs, /half the width/);
});
