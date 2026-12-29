// The commands Herdr runs in this plugin's panes (`enforcer herdr pane <name>`, plan WP1.2), under the rules of plan
// section 5.6:
//   - never exit at once on an error: a pane whose command exits closes at once and takes its output with it, so print
//     what is wrong and the fix, then wait for a key;
//   - never put a key in the environment or on a command line: graphwatch is given the Lite app's token FILE
//     (--api-key-file), and this process never reads the key;
//   - call Herdr only through HERDR_BIN_PATH, with a timeout, and carry on when it fails (herdr.mjs);
//   - nothing Herdr-specific unless HERDR_ENV=1;
//   - SIGHUP (closing the pane, or stopping Herdr: twice, tens of milliseconds apart) means stop now; SIGINT is passed on.
//
//   plan       graphwatch --graph <id> --base <server> --stay --layout auto --status-file <state dir>/<graph>.<pane>.json
//              [--api-key-file <Lite token file>], as a child that owns the terminal. While it runs, and no dispatcher pane
//              reports for the same graph, this pane reports the plan to the sidebar from the status file
//              (pane report-agent with its own HERDR_PANE_ID, and the `needs` token for the person's sidebar rows:
//              src/herdr/snippets.mjs), and releases the report when it exits.
//   needs-you  graphwatch attend <graph>, in a popup.
//   log        enforcer dispatch tail <graph> --workers.
//   pick       the plans on the hosted service and on the local Lite app; choosing one opens the plan pane.
//   dispatch   the plan's dispatcher, in this pane, with the sidebar row and notifications (dispatch-pane.mjs).
//   lite       Graph Watch Lite's core: started here in a session of its own, or followed when it runs (lite-pane.mjs).
// A pane whose plan is on Lite while Lite is not running says how to start it and, inside Herdr, starts it on s (targetFor).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_URL_VAR } from '../config.mjs';
import { pidAlive } from '../lite-local.mjs';
import { DISPATCHER_PANE_FILE, OPEN_BASE_VAR, OPEN_CWD_VAR, OPEN_GRAPH_VAR, OPEN_LITE_VAR, OPEN_THEN_VAR, openEnv, statusFilePath } from './context.mjs';
import { fireHerdr, herdr, openPane, releaseArgs, reportArgs, sequence, tokenArgs } from './herdr.mjs';
import { PACKAGE_ROOT } from './manifest.mjs';
import { chooseGraph, resolveTarget, savePick } from './resolve.mjs';
import { startLiteHint } from './snippets.mjs';

/** The oldest graphwatch the panes work with: --status-file, --layout auto, small panes and SIGHUP (v0.13.0). */
export const MIN_GRAPHWATCH = [0, 13, 0];
export const GRAPHWATCH_RELEASES = 'https://github.com/instruxi-io/graphwatch/releases';
const VERSION_TIMEOUT_MS = 5000;
/** How often the status file is read, and the least time between two reports. */
export const REPORT_EVERY_MS = 1000;
export const REPORT_GAP_MS = 2000;
/** The longest a report goes unsent while the plan pane runs: the `needs` token expires after herdr.mjs TOKEN_TTL_MS. */
export const REPORT_REFRESH_MS = 60000;
/**
 * How often the plan pane sets its workspace's `needs` token again while something needs a person, whether or not its
 * report changed. Two plan panes in one workspace share that token (the Space row), and the one that closes clears it:
 * the one that stays puts it back within this long, not after REPORT_REFRESH_MS (seen on Herdr 0.9.5: 46 s).
 */
export const WORKSPACE_REASSERT_MS = 10000;
/** How long a child has after SIGHUP before it is killed. */
const HANGUP_GRACE_MS = 3000;

// ---- hang-up

/** While above zero, a SIGHUP does not end this process at once: a child is being stopped, or a report released. */
export const hangupGuard = { n: 0 };

/**
 * One SIGHUP subscription for the life of a pane command (Herdr sends SIGHUP twice when a pane closes). Unguarded, a
 * SIGHUP ends the process now, with 0; guarded (runChild, the report's release), the code doing the stopping finishes
 * first, and a second SIGHUP cannot cut it short.
 */
export function keepHangup(signals = process, exit = (c) => process.exit(c)) {
  signals.on('SIGHUP', () => {
    if (hangupGuard.n <= 0) exit(0);
  });
}

// ---- waiting for a key

/**
 * Wait for one key (raw mode on a terminal, restored after), the end of input, or SIGHUP. Resolves 'key', 'end' or
 * 'hangup'.
 */
export async function waitForKey(io = {}) {
  return (await pressKey(io)).why;
}

/**
 * waitForKey, and which key: resolves {why: 'key'|'end'|'hangup'|'aborted', key} with `key` the text the key sent ('' otherwise).
 * `signals` also ends it on SIGTERM and SIGINT when `stopSignals` is set (a pane that waits for a choice, not only a key), and
 * `cancel` (an AbortSignal; not `abort`, which a process object has) ends it with why 'aborted' (a wait that something else may end first).
 */
export function pressKey({ stdin = process.stdin, signals = process, stopSignals = false, cancel = /** @type {AbortSignal|null} */ (null) } = {}) {
  return new Promise((resolve) => {
    const tty = !!stdin.isTTY;
    const wasRaw = !!stdin.isRaw;
    let key = '';
    const done = (why) => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      signals.off('SIGHUP', onHup);
      if (stopSignals) for (const sig of ['SIGTERM', 'SIGINT']) signals.off(sig, onHup);
      cancel?.removeEventListener('abort', onAbort);
      if (tty) {
        try {
          stdin.setRawMode?.(wasRaw);
        } catch {}
      }
      stdin.pause();
      resolve({ why, key });
    };
    const onData = (d) => {
      key = String(d ?? '');
      done('key');
    };
    const onEnd = () => done('end');
    const onHup = () => done('hangup');
    const onAbort = () => done('aborted');
    if (cancel?.aborted) {
      resolve({ why: 'aborted', key });
      return;
    }
    cancel?.addEventListener('abort', onAbort);
    if (tty) {
      try {
        stdin.setRawMode?.(true);
      } catch {}
    }
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    signals.on('SIGHUP', onHup);
    if (stopSignals) for (const sig of ['SIGTERM', 'SIGINT']) signals.on(sig, onHup);
    stdin.resume();
  });
}

/** Print what is wrong and how to fix it, then wait for a key (a pane that closes at once loses its message). Exit 1. */
export async function problem(io, lines) {
  const out = io.stdout || process.stdout;
  out.write(`\n${lines.filter(Boolean).join('\n')}\n\nPress any key to close this pane.\n`);
  await waitForKey(io);
  return 1;
}

// ---- graphwatch

/** [major, minor, patch] from a `graphwatch --version` line, or null (a build from source says "dev"). */
export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
const atLeast = (v, min) => {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
};

/**
 * Whether the graphwatch on PATH can run the panes: {ok, version, problem}. A release is compared with MIN_GRAPHWATCH; a
 * build that names no version is accepted when its help lists --status-file (what v0.13.0 added).
 */
export function checkGraphwatch({ env = process.env, run = spawnSync } = {}) {
  const fix = `Install graphwatch v${MIN_GRAPHWATCH.join('.')} or later from ${GRAPHWATCH_RELEASES} and put it on the PATH Herdr's panes get.`;
  const r = run('graphwatch', ['--version'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, env, windowsHide: true });
  if (r.error) {
    const why = /** @type {any} */ (r.error).code === 'ENOENT' ? 'graphwatch is not on PATH' : `graphwatch --version failed: ${r.error.message}`;
    return { ok: false, version: null, problem: [why, fix] };
  }
  const text = `${r.stdout || ''}${r.stderr || ''}`.trim();
  const v = parseVersion(text);
  if (v) {
    if (atLeast(v, MIN_GRAPHWATCH)) return { ok: true, version: v.join('.'), problem: null };
    return { ok: false, version: v.join('.'), problem: [`graphwatch ${v.join('.')} is too old for this pane (it needs ${MIN_GRAPHWATCH.join('.')}).`, fix] };
  }
  const h = run('graphwatch', ['--help'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, env, windowsHide: true });
  if (/status-file/.test(`${h.stdout || ''}${h.stderr || ''}`)) return { ok: true, version: text || 'unknown', problem: null };
  return { ok: false, version: text || null, problem: [`graphwatch (${text || 'no version'}) has no --status-file: it is older than this pane needs.`, fix] };
}

/** The plan pane's graphwatch arguments. The key goes as the path of the Lite app's token file, never as a value. */
export function planArgs(target, statusFile) {
  return [
    '--graph',
    target.graph,
    '--base',
    target.server,
    '--stay',
    '--layout',
    'auto',
    ...(statusFile ? ['--status-file', statusFile] : []),
    ...(target.tokenFile ? ['--api-key-file', target.tokenFile] : []),
  ];
}

/** The needs-you pane's graphwatch arguments: flags first, the graph last. */
export const attendArgs = (target) => ['attend', '--base', target.server, ...(target.tokenFile ? ['--api-key-file', target.tokenFile] : []), target.graph];

/**
 * The log pane's command: this package's own CLI, so the tail is the same version as the glue. `workersOnly` leaves out the
 * dispatcher's own lines, for a log beside the pane that prints them (the layout, layout.mjs).
 */
export const tailArgs = (target, { workersOnly = false } = {}) => [
  join(PACKAGE_ROOT, 'bin', 'enforcer'),
  'dispatch',
  'tail',
  target.graph,
  workersOnly ? '--workers-only' : '--workers',
];

/**
 * The environment a pane's child gets: Herdr's, with GRAPH_ID taken out, the values the pane was opened with (which plan,
 * which server, the workspace's directory: the pane has read them, and they say nothing about the viewer or the tail it starts)
 * taken out too and, for the log pane, the server's address (an address, never a key). Nothing secret is added.
 */
export function childEnv(env, { server = null } = {}) {
  const e = { ...env };
  delete e.GRAPH_ID;
  for (const v of [OPEN_GRAPH_VAR, OPEN_BASE_VAR, OPEN_LITE_VAR, OPEN_CWD_VAR, OPEN_THEN_VAR]) delete e[v];
  if (server) e[BASE_URL_VAR] = server;
  return e;
}

// ---- running a child that owns the terminal

/**
 * Run `cmd args` with this terminal, until it exits. SIGHUP and SIGTERM are passed on (stop now; it is killed when it
 * has not gone after a grace period), SIGINT once (the terminal sends Ctrl-C to it as well). `onSignal(sig)` is told.
 * Resolves {code, signal, hungUp}.
 */
export function runChild(cmd, args, { env = process.env, cwd = undefined, signals = process, spawnImpl = spawn, onSignal = (_s) => {} } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: 'inherit', env, cwd });
    } catch (e) {
      resolve({ code: null, signal: null, hungUp: false, error: /** @type {Error} */ (e).message });
      return;
    }
    let hungUp = false;
    let interrupted = false;
    let killTimer = null;
    const pass = (sig) => {
      try {
        child.kill(sig);
      } catch {}
    };
    const onHup = () => {
      hungUp = true;
      onSignal('SIGHUP');
      pass('SIGHUP');
      if (!killTimer) {
        killTimer = /** @type {any} */ (setTimeout)(() => pass('SIGKILL'), HANGUP_GRACE_MS);
        killTimer.unref?.();
      }
    };
    const onTerm = () => {
      hungUp = true;
      onSignal('SIGTERM');
      pass('SIGTERM');
    };
    const onInt = () => {
      onSignal('SIGINT');
      if (!interrupted) pass('SIGINT');
      interrupted = true;
    };
    hangupGuard.n++;
    signals.on('SIGHUP', onHup);
    signals.on('SIGTERM', onTerm);
    signals.on('SIGINT', onInt);
    const end = (r) => {
      hangupGuard.n--;
      signals.off('SIGHUP', onHup);
      signals.off('SIGTERM', onTerm);
      signals.off('SIGINT', onInt);
      if (killTimer) clearTimeout(killTimer);
      resolve({ ...r, hungUp });
    };
    child.on('error', (e) => end({ code: null, signal: null, error: e.message }));
    child.on('exit', (code, signal) => end({ code, signal, error: null }));
  });
}

// ---- the sidebar report

/**
 * What the sidebar says for a status file's content: {state, message}, or null when the viewer has stopped (the report
 * is released). blocked when something needs a person, working when something runs, idle otherwise; unknown while the
 * server does not answer.
 */
export function reportFor(s) {
  if (!s || typeof s !== 'object' || s.state === 'stopped') return null;
  const n = Number(s.needs_you) || 0;
  const running = Number(s.running) || 0;
  const done = Number(s.done) || 0;
  const total = Number(s.total) || 0;
  const message = `${n} need${n === 1 ? 's' : ''} you, ${running} running, ${done} of ${total} done`;
  if (s.state === 'offline') return { state: 'unknown', message: `server not answering; ${message}` };
  if (n > 0) return { state: 'blocked', message };
  if (running > 0) return { state: 'working', message };
  return { state: 'idle', message };
}

/** The `needs` sidebar token for a status file's content: "4 need you", or '' while nothing needs a person (or offline). */
export function needsText(s) {
  const n = Number(s?.needs_you) || 0;
  return !s || s.state === 'stopped' || s.state === 'offline' || n <= 0 ? '' : `${n} need${n === 1 ? 's' : ''} you`;
}

/** Whether a dispatcher pane reports for this graph (plan WP2.2: its pane file names a live process and another pane). */
export function dispatcherPaneLive(stateDir, ownPane, { alive = pidAlive } = {}) {
  try {
    const j = JSON.parse(readFileSync(join(stateDir, DISPATCHER_PANE_FILE), 'utf8'));
    return Number.isInteger(j?.pid) && alive(j.pid) && j.pane_id !== ownPane;
  } catch {
    return false;
  }
}

/**
 * Report the plan to the sidebar from the status file, from this pane, while the viewer runs. Reports when what it says
 * changes, at most once every REPORT_GAP_MS, and again every `refreshMs` while it holds (Herdr expires the `needs` token
 * unless it is repeated); failures are ignored. Stands back (and releases what it reported) while a dispatcher pane
 * reports for the same graph. stop() releases the report. With `tokens` (the default) it also sets the `needs` token
 * ("4 need you", herdr.mjs tokenArgs) on this pane's Agent row and on its workspace's Space row, and clears it when
 * nothing needs a person, before the report is released. Two plan panes in one workspace share the Space row's token:
 * the last to set it wins, and the one that closes clears it for both. So while something needs a person each pane sets
 * the workspace's token again every `workspaceMs`, and the one that stays has it back within that long. Between two panes
 * with different counts the row shows whichever set it last.
 *
 * The Space row's token outlives the pane, and a pane being closed has about twenty milliseconds: Herdr sends SIGHUP to
 * its process group twice and kills it. hangup() is for that moment: it clears the workspace token at once, from a process
 * in a session of its own (herdr.mjs fireHerdr), without waiting; stop() then does the rest if the process is still there.
 * Returns {tick, stop, hangup}.
 *
 * `read` is where the plan's counts come from, in the status file's shape ({needs_you, running, done, total, state});
 * undefined while there is nothing to say yet. The default reads `statusFile` (the plan pane); the dispatcher pane reads
 * them from the dispatcher it runs (dispatch-pane.mjs). While a dispatcher pane reports, the plan pane stands back: it
 * releases its report and clears its own pane's token, and leaves the workspace's to the dispatcher pane, which sets it.
 */
export function startReporter({
  ctx,
  statusFile = null,
  read = () => {
    try {
      return JSON.parse(readFileSync(/** @type {string} */ (statusFile), 'utf8'));
    } catch {
      return undefined; // not written yet
    }
  },
  dispatcherReports = () => false,
  call = herdr,
  fire = fireHerdr,
  everyMs = REPORT_EVERY_MS,
  gapMs = REPORT_GAP_MS,
  refreshMs = REPORT_REFRESH_MS,
  workspaceMs = WORKSPACE_REASSERT_MS,
  tokens = true,
  now = Date.now,
}) {
  const seq = sequence(now);
  let last = ''; // what was last reported, as text
  let lastAt = 0;
  let holding = false; // a report was sent and not released
  let needs = ''; // the `needs` token as last set; '' when it is clear
  let needsAt = 0; // when the workspace's token was last set
  let workspaceClear = false; // hangup() has already cleared the workspace's token
  let busy = Promise.resolve();
  let stopped = false;
  const setNeeds = async (text) => {
    needs = text;
    workspaceClear = false;
    needsAt = now();
    for (const scope of ['pane', 'workspace']) {
      const a = tokenArgs(ctx, { scope, text, seq: seq() });
      if (a) await call(ctx, a);
    }
  };
  // the workspace's token only: another plan pane in the workspace may have cleared it when it closed
  const keepWorkspace = async () => {
    if (stopped || !tokens || !needs || workspaceClear || now() - needsAt < workspaceMs) return;
    needsAt = now();
    const a = tokenArgs(ctx, { scope: 'workspace', text: needs, seq: seq() });
    if (a) await call(ctx, a);
  };
  const release = async ({ workspace = true } = {}) => {
    if (!holding) return;
    holding = false;
    last = '';
    if (tokens && needs) {
      needs = '';
      // the workspace first: it is the one that outlives the pane, and the one a dying process may not reach. Standing back
      // for a dispatcher pane, the workspace's token is that pane's to set: it is left alone
      for (const scope of workspaceClear || !workspace ? ['pane'] : ['workspace', 'pane']) {
        const a = tokenArgs(ctx, { scope, text: '', seq: seq() });
        if (a) await call(ctx, a);
      }
      workspaceClear = false;
    }
    await call(ctx, releaseArgs(ctx, { seq: seq() }));
  };
  const report = async () => {
    if (stopped) return;
    if (dispatcherReports()) return release({ workspace: false });
    const s = read();
    if (s === undefined) return;
    const r = reportFor(s);
    if (!r) return release();
    const text = `${r.state}\n${r.message}`;
    const stale = holding && now() - lastAt >= refreshMs;
    if ((text === last && !stale) || now() - lastAt < gapMs) return;
    last = text;
    lastAt = now();
    holding = true;
    const a = await call(ctx, reportArgs(ctx, { ...r, seq: seq() }));
    if (!a.ok) {
      last = ''; // try again on the next tick
      return;
    }
    const want = needsText(s);
    if (tokens && (want !== needs || (want && stale))) await setNeeds(want);
  };
  const step = async () => {
    await report();
    await keepWorkspace();
  };
  const tick = () => (busy = busy.then(step, step));
  const timer = /** @type {any} */ (setInterval)(tick, everyMs);
  timer.unref?.();
  return {
    tick,
    hangup() {
      clearInterval(timer);
      stopped = true; // no report is started from here on: the pane is going
      if (!tokens || !needs || workspaceClear) return;
      const a = tokenArgs(ctx, { scope: 'workspace', text: '', seq: seq() });
      if (a && fire(ctx, a)) workspaceClear = true;
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await busy.catch(() => {});
      await release();
    },
  };
}

// ---- the panes

/**
 * The graph and server for a pane: the order of resolve.mjs, then the picker when none says. Returns the target, or
 * {code} when the person was told why there is none (and has pressed a key).
 */
export async function targetFor(ctx, { argv, env, io, fetchImpl, pickImpl, call = herdr }) {
  let choice = chooseGraph(ctx, { argv, env });
  if (!choice) {
    const { pickPlan } = await import('./pick.mjs');
    const picked = await (pickImpl || pickPlan)(ctx, { env, io, fetchImpl, call });
    if (picked.code !== undefined) return { code: picked.code };
    choice = { graph: picked.graph, base: picked.server, lite: picked.lite, from: 'picked' };
    savePick(ctx, { graph: choice.graph, base: choice.lite ? null : choice.base, lite: choice.lite });
  }
  const t = await resolveTarget(ctx, choice, { env, fetchImpl });
  if (t.error || !t.server) {
    const onLite = !!(t.lite || choice.lite);
    const lines = [
      `Graph Watch cannot reach the server for graph ${t.graph}: ${t.error || 'no server resolved'}.`,
      onLite
        ? `Start Graph Watch Lite${ctx.inHerdr ? ': press s here (this pane tries again once it answers), or use' : ' with'} ${startLiteHint()}, the Graph Watch Lite app or \`gwlite serve\`, then open this pane again.`
        : `Check the base_url in ${choice.from.endsWith('.json') ? choice.from : '.enforcer/graph.json'}, or run: enforcer where ${t.graph}`,
    ];
    // inside Herdr, s opens the Lite pane and this pane tries again once Lite answers (lite-pane.mjs)
    if (onLite && ctx.inHerdr) {
      const { offerLite } = await import('./lite-pane.mjs');
      if (await offerLite(ctx, io, lines, { env, fetchImpl, call })) return targetFor(ctx, { argv, env, io, fetchImpl, pickImpl, call });
      return { code: 1 };
    }
    return { code: await problem(io, lines) };
  }
  return t;
}

const exitCode = (r) => r.code ?? r.signal;

/** `enforcer herdr pane plan`. */
export async function planPane(
  ctx,
  { argv = [], env = process.env, io = process, fetchImpl = globalThis.fetch, spawnImpl = spawn, run = spawnSync, call = herdr, pickImpl = null } = {},
) {
  const t = await targetFor(ctx, { argv, env, io, fetchImpl, pickImpl, call });
  if ('code' in t) return t.code;
  const gw = checkGraphwatch({ env, run });
  if (!gw.ok) return problem(io, gw.problem);
  const statusFile = ctx.inHerdr ? statusFilePath(ctx, t.graph) : null;
  if (statusFile) {
    try {
      mkdirSync(/** @type {string} */ (ctx.stateDir), { recursive: true });
      rmSync(statusFile, { force: true }); // a file left by an earlier viewer in this pane says nothing about this one
    } catch {}
  }
  let reporter = null;
  hangupGuard.n++;
  if (statusFile && ctx.paneId) {
    const { dispatchDir } = await import('../dispatch/server.mjs');
    const dir = dispatchDir(t.graph, childEnv(env, { server: t.server }));
    reporter = startReporter({ ctx, statusFile, call, dispatcherReports: () => dispatcherPaneLive(dir, ctx.paneId) });
  }
  const r = await runChild('graphwatch', planArgs(t, statusFile), {
    env: childEnv(env),
    cwd: ctx.workspaceCwd || undefined,
    signals: io.signals || process,
    spawnImpl,
    // the pane is closing (or Herdr is stopping): its Space row's token is cleared first, while there is still time
    onSignal: (sig) => {
      if (sig === 'SIGHUP' || sig === 'SIGTERM') reporter?.hangup();
    },
  });
  try {
    if (reporter) await reporter.stop();
  } finally {
    hangupGuard.n--;
  }
  try {
    if (statusFile) rmSync(statusFile, { force: true }); // this viewer's file only: other plan panes keep theirs
  } catch {}
  if (r.hungUp) return r.code ?? 0;
  if (r.error) return problem(io, [`Could not start graphwatch: ${r.error}`]);
  if (r.code !== 0) return problem(io, [`graphwatch exited with ${exitCode(r)}. What it printed is above.`]);
  return 0;
}

/** `enforcer herdr pane needs-you`: graphwatch attend, in the popup. */
export async function needsYouPane(
  ctx,
  { argv = [], env = process.env, io = process, fetchImpl = globalThis.fetch, spawnImpl = spawn, run = spawnSync, pickImpl = null } = {},
) {
  const t = await targetFor(ctx, { argv, env, io, fetchImpl, pickImpl });
  if ('code' in t) return t.code;
  const gw = checkGraphwatch({ env, run });
  if (!gw.ok) return problem(io, gw.problem);
  const r = await runChild('graphwatch', attendArgs(t), { env: childEnv(env), cwd: ctx.workspaceCwd || undefined, signals: io.signals || process, spawnImpl });
  if (r.hungUp) return r.code ?? 0;
  if (r.error) return problem(io, [`Could not start graphwatch: ${r.error}`]);
  if (r.code !== 0) return problem(io, [`graphwatch attend exited with ${exitCode(r)}. What it printed is above.`]);
  return 0;
}

/**
 * `enforcer herdr pane log`: enforcer dispatch tail <graph> --workers. `enforcer herdr pane workers` (the layout's) is the same
 * with --workers-only.
 */
export async function logPane(
  ctx,
  { argv = [], env = process.env, io = process, fetchImpl = globalThis.fetch, spawnImpl = spawn, pickImpl = null, workersOnly = false } = {},
) {
  const t = await targetFor(ctx, { argv, env, io, fetchImpl, pickImpl });
  if ('code' in t) return t.code;
  const r = await runChild(process.execPath, tailArgs(t, { workersOnly }), {
    env: childEnv(env, { server: t.server }),
    cwd: ctx.workspaceCwd || undefined,
    signals: io.signals || process,
    spawnImpl,
  });
  if (r.hungUp) return r.code ?? 0;
  if (r.error) return problem(io, [`Could not start the log: ${r.error}`]);
  if (r.code !== 0) return problem(io, [`enforcer dispatch tail exited with ${exitCode(r)}. What it printed is above.`]);
  return 0;
}

/**
 * `enforcer herdr pane pick`: choose a plan, remember it for the workspace, and open the plan pane for it. When Herdr
 * does not open the plan pane, the plan is shown here instead. Opened by the layout action (ENFORCER_HERDR_THEN=layout) it
 * opens the whole layout for the plan instead (layout.mjs), and says why when it cannot.
 */
export async function pickPane(
  ctx,
  { env = process.env, io = process, fetchImpl = globalThis.fetch, spawnImpl = spawn, run = spawnSync, call = herdr, pickImpl = null } = {},
) {
  const { pickPlan } = await import('./pick.mjs');
  const picked = await (pickImpl || pickPlan)(ctx, { env, io, fetchImpl, call });
  if (picked.code !== undefined) return picked.code;
  savePick(ctx, { graph: picked.graph, base: picked.lite ? null : picked.server, lite: picked.lite });
  const values = openEnv(picked);
  if (ctx.inHerdr && env[OPEN_THEN_VAR] === 'layout') {
    const { openLayout, layoutLines } = await import('./layout.mjs');
    const r = await openLayout(ctx, picked, { call });
    if (r.ok) return 0;
    return problem(io, layoutLines(picked.graph, r));
  }
  if (ctx.inHerdr) {
    const r = await openPane(ctx, 'plan', { env: values }, { call });
    if (r.ok) return 0;
    (io.stdout || process.stdout).write(`Herdr did not open the plan pane (${(r.err || '').trim() || 'no answer'}); showing the plan here.\n`);
  }
  const argv = ['--graph', picked.graph, ...(picked.lite ? ['--lite'] : ['--base', picked.server])];
  return planPane(ctx, { argv, env, io, fetchImpl, spawnImpl, run, call });
}

/** `enforcer herdr pane dispatch`: the dispatcher in this pane (dispatch-pane.mjs, loaded when it is opened). */
const dispatchPaneCommand = async (ctx, opts) => (await import('./dispatch-pane.mjs')).dispatchPane(ctx, opts);
/** `enforcer herdr pane lite`: Graph Watch Lite's core, started here or followed (lite-pane.mjs). */
const litePaneCommand = async (ctx, opts) => (await import('./lite-pane.mjs')).litePane(ctx, opts);

export const PANE_COMMANDS = {
  plan: planPane,
  'needs-you': needsYouPane,
  log: logPane,
  workers: (ctx, opts) => logPane(ctx, { ...opts, workersOnly: true }),
  pick: pickPane,
  dispatch: dispatchPaneCommand,
  lite: litePaneCommand,
};
