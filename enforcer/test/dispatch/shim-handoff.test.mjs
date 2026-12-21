// A dispatch started through the Grok/Codex `enforcer` shim hands off to the installed Claude Code plugin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { handoffRoot, isClaudePlugin, preflight } from '../../src/preflight.mjs';
import { DOT } from '../../hooks/claude/paths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'shim-handoff-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

// a Grok runtime copy: plugin.json, no Claude Code manifest dir
const runtime = join(tmp, 'grok', '1.3.26');
mkdirSync(runtime, { recursive: true });
writeFileSync(join(runtime, 'plugin.json'), '{"name":"enforcer","version":"1.3.26"}');

// the installed Claude Code plugin, whose bin records how it was called
const cfg = join(tmp, 'claude');
const installed = join(cfg, 'plugins', 'cache', 'instruxi', 'enforcer', '1.3.29');
mkdirSync(join(installed, DOT + '-plugin'), { recursive: true });
mkdirSync(join(installed, 'bin'));
writeFileSync(join(installed, 'plugin.json'), '{"name":"enforcer","version":"1.3.29"}');
writeFileSync(join(installed, DOT + '-plugin', 'plugin.json'), '{"name":"enforcer","version":"1.3.29"}');
writeFileSync(
  join(installed, 'bin', 'enforcer'),
  'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), handoff: process.env.ENFORCER_DISPATCH_HANDOFF }));\n',
);

const env = { CLAUDE_CONFIG_DIR: cfg };

test('a runtime copy hands off to the installed Claude Code plugin', () => {
  assert.equal(isClaudePlugin(runtime), false);
  assert.equal(handoffRoot(runtime, env), installed);
});

test('a Claude Code plugin root does not hand off', () => {
  assert.equal(handoffRoot(installed, env), null);
  assert.equal(handoffRoot(ROOT, env), null);
});

test('CLAUDE_PLUGIN_ROOT pointing at the runtime copy is ignored', () => {
  assert.equal(handoffRoot(runtime, { ...env, CLAUDE_PLUGIN_ROOT: runtime }), installed);
});

test('no installed Claude Code plugin: no handoff', () => {
  assert.equal(handoffRoot(runtime, { CLAUDE_CONFIG_DIR: join(tmp, 'empty') }), null);
});

test('preflight fails worker-plugin for a runtime copy', async () => {
  const res = await preflight({ graph: 'g', env: { PATH: process.env.PATH, HOME: '/nonexistent' }, workerRoot: runtime });
  const l = res.find((r) => r.name === 'worker-plugin');
  assert.equal(l.ok, false);
  assert.match(l.line, /enforcer:graph-worker' not found/);
});

test('enforcer dispatch run from a runtime copy execs the installed plugin', () => {
  const copy = join(tmp, 'codex', '1.3.26');
  for (const d of ['bin', 'src', 'lib', 'hooks', 'plugin.json', 'package.json']) cpSync(join(ROOT, d), join(copy, d), { recursive: true });
  const r = spawnSync(process.execPath, [join(copy, 'bin', 'enforcer'), 'dispatch', 'status', 'g1'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: tmp, CLAUDE_CONFIG_DIR: cfg },
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { argv: ['dispatch', 'status', 'g1'], handoff: '1' });
  assert.match(r.stderr, /dispatching from the Claude Code plugin at .*1\.3\.29/);
});

// `--foreground` through the shim: the runtime copy stays in front of the dispatcher it handed off to, so what the terminal
// or a closing pane sends reaches the dispatcher as it would without the hop (the plan's WP2.1; Ctrl-C drains).
const live = join(tmp, 'claude-live');
const liveBin = join(live, 'plugins', 'cache', 'instruxi', 'enforcer', '1.3.30');
mkdirSync(join(liveBin, DOT + '-plugin'), { recursive: true });
mkdirSync(join(liveBin, 'bin'));
writeFileSync(join(liveBin, 'plugin.json'), '{"name":"enforcer","version":"1.3.30"}');
writeFileSync(join(liveBin, DOT + '-plugin', 'plugin.json'), '{"name":"enforcer","version":"1.3.30"}');
// a stand-in dispatcher: says what reached it, drains on SIGINT (exit 0 after a moment), stops on SIGTERM or SIGHUP
writeFileSync(
  join(liveBin, 'bin', 'enforcer'),
  `const { appendFileSync } = process.getBuiltinModule('node:fs');
const log = (s) => appendFileSync(process.env.HANDOFF_LOG, s + '\\n');
log('started ' + process.argv.slice(2).join(' '));
process.on('SIGINT', () => { log('SIGINT'); setTimeout(() => process.exit(0), 700); });
process.on('SIGTERM', () => { log('SIGTERM'); process.exit(143); });
process.on('SIGHUP', () => { log('SIGHUP'); process.exit(129); });
setInterval(() => {}, 1000);
`,
);

async function foregroundThroughShim(t, name) {
  const copy = join(tmp, name, '1.3.26');
  for (const d of ['bin', 'src', 'lib', 'hooks', 'plugin.json', 'package.json']) cpSync(join(ROOT, d), join(copy, d), { recursive: true });
  const logFile = join(tmp, `${name}.log`);
  writeFileSync(logFile, '');
  // its own process group, as a terminal's foreground job is: a signal to the group reaches the shim and the dispatcher both
  const p = spawn(process.execPath, [join(copy, 'bin', 'enforcer'), 'dispatch', 'g1', '--foreground'], {
    env: { PATH: process.env.PATH, HOME: tmp, CLAUDE_CONFIG_DIR: live, HANDOFF_LOG: logFile },
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  t.after(() => {
    try {
      process.kill(-p.pid, 'SIGKILL');
    } catch {}
  });
  const exit = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
  const lines = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
  for (const end = Date.now() + 20000; !lines().length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(lines(), ['started dispatch g1 --foreground'], 'the dispatcher started through the shim');
  return { p, exit, lines };
}

test('--foreground through the shim: Ctrl-C (the whole terminal group) drains the dispatcher and the shim waits for it', async (t) => {
  const s = await foregroundThroughShim(t, 'sigint');
  process.kill(-s.p.pid, 'SIGINT');
  const ex = await s.exit;
  assert.deepEqual(ex, { code: 0, signal: null }, `the shim outlived the Ctrl-C and exited with the dispatcher's status; saw ${s.lines()}`);
  assert.deepEqual(s.lines(), ['started dispatch g1 --foreground', 'SIGINT'], 'the dispatcher got one interrupt, so it drained rather than stopped now');
});

for (const [sg, code] of [
  ['SIGTERM', 143],
  ['SIGHUP', 129],
]) {
  test(`--foreground through the shim: a ${sg} sent to the shim alone reaches the dispatcher, and its exit status is the shim's`, async (t) => {
    const s = await foregroundThroughShim(t, `to-${sg.toLowerCase()}`);
    process.kill(s.p.pid, sg);
    const ex = await s.exit;
    assert.deepEqual(ex, { code, signal: null }, s.lines().join(','));
    assert.deepEqual(s.lines(), ['started dispatch g1 --foreground', sg]);
  });
}
