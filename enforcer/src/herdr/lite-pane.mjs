// Graph Watch Lite from Herdr: the `lite` pane (`enforcer herdr pane lite`), the `start-lite` action that opens it once, and
// where Graph Watch Lite's core binary is found (the doctor's "Lite core" line uses the same function).
//
// The pane, under the rules of plan section 5.6:
//   - A Lite that runs already (run.json names a live process, its port answers Health as the same instance: the plugin's one
//     Lite finder, lite-local.mjs checkLite) is FOLLOWED, never started again or stopped: the pane says which instance it
//     is and follows its log (<data dir>/logs/gwlite.log). Closing the pane leaves it running.
//   - Otherwise it finds the core (GWLITE_BIN, else `gwlite` on the PATH the pane has, else the app bundle's core where its
//     installer puts it) and starts `gwlite serve --parent-pid <this process>` (--port only when GWLITE_PORT is set, --home
//     only when GWLITE_HOME is) IN A SESSION OF ITS OWN, with the pane's terminal as its stdout and stderr. Measured on Herdr
//     0.9.5 (plan, Appendix D wave 4): a closing pane or a stopped session sends the pane's process group SIGHUP at about 10
//     to 90 ms, SIGTERM at about 280 to 360 ms and SIGKILL at about 540 to 610 ms, and leaves a process in its own session
//     alone. The core needs up to 5 s to drain, so as a plain child it would be killed mid-drain and leave run.json behind.
//     In its own session it is not killed; the pane forwards a clean stop (SIGTERM) on Ctrl-C, SIGHUP or SIGTERM, and when the
//     pane's process is killed before it could, --parent-pid ends the core by itself. Either way the core drains, removes
//     run.json and exits 0 (graphwatch-lite docs/CONTRACT.md section 4). Not a pipe for its output: a core whose stdout is a
//     pipe with nobody reading it once the pane is gone could be ended by SIGPIPE mid-drain; a terminal that is gone only
//     fails the write.
//   - The token is never read, printed or passed: the core reads its own file.
//   - A core it started that ends by itself (a crash, an error, exit 3 because another instance took the data directory in
//     the meantime) is shown with its exit code and the last lines of its log, and the pane waits for a key.
//
// The action records the pane it opened in the plugin's state directory (lite-pane.json: pane id, terminal, tab and the
// pane's process; no key), and the pane keeps that record while it runs. Pressed again while that pane is open, the action
// shows it and opens nothing; the record of a pane that is gone is dropped.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LITE_HOME_VAR, LITE_RUN_FILE, checkLite, liteHome, parseRunInfo, pidAlive } from '../lite-local.mjs';
import { focusPaneArgs, focusTabArgs, herdr, herdrError, openPane, openedPane, panesFrom } from './herdr.mjs';
import { childEnv, hangupGuard, pressKey, problem } from './panes.mjs';
import { startLiteHint } from './snippets.mjs';
import { which } from './tools.mjs';

/** The core binary a person names, the port it should take, and where the releases are. */
export const LITE_BIN_VAR = 'GWLITE_BIN';
export const LITE_PORT_VAR = 'GWLITE_PORT';
export const LITE_RELEASES = 'https://github.com/instruxi-io/graphwatch-lite/releases';
/** The record of the open Lite pane, in the plugin's state directory. */
export const LITE_PANE_FILE = 'lite-pane.json';
/** How long a started core has to write run.json and answer, and how long a stop is waited for (the core drains for 5 s). */
export const START_WAIT_MS = 30000;
export const STOP_WAIT_MS = 6000;
/** How long a pane that asked for Lite waits for it to answer, once its tab was opened. */
export const OFFER_WAIT_MS = 60000;
/** The lines of the core's log shown before following it, or after it ended. */
export const LOG_LINES = 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vText = (v) => (v ? (/^v/.test(v) ? v : `v${v}`) : '(version not given)');
/** The core's log in a data directory (its contract: <data dir>/logs/gwlite.log). */
export const liteLogFile = (home) => join(home, 'logs', 'gwlite.log');

// ---- where the core is

/**
 * Where the app bundle keeps its core: on Linux its install.sh puts the bundle in ~/.local/lib/graphwatch-lite, with gwlite
 * beside the app; on macOS the bundle is gwlite_app.app with gwlite in Contents/MacOS (the release notes, docs/RELEASE.md),
 * looked for in /Applications and ~/Applications, where a person puts an app (the release does not install it).
 */
export function bundleCores({ env = process.env, platform = process.platform, home = null } = {}) {
  const h = home ?? env.HOME ?? (platform === process.platform ? homedir() : '');
  const app = ['gwlite_app.app', 'Contents', 'MacOS', 'gwlite'];
  if (platform === 'linux') return h ? [join(h, '.local', 'lib', 'graphwatch-lite', 'gwlite')] : [];
  if (platform === 'darwin') return [join('/Applications', ...app), ...(h ? [join(h, 'Applications', ...app)] : [])];
  return [];
}

/**
 * Graph Watch Lite's core: GWLITE_BIN when it is set (and then only it: a path a person named that is not there is an
 * error, not a reason to take another), else `gwlite` on PATH, else the app bundle's. Returns {path, from, looked}: `from`
 * 'GWLITE_BIN', 'PATH' or 'the app bundle', and `looked` the places in the order they were looked at, for a message.
 */
export function findLiteCore({ env = process.env, platform = process.platform, home = null } = {}) {
  const own = String(env[LITE_BIN_VAR] || '').trim();
  if (own) {
    const p = which(own, env);
    return p
      ? { path: p, from: LITE_BIN_VAR, looked: [`${LITE_BIN_VAR}=${own}`] }
      : { path: null, from: null, looked: [`${LITE_BIN_VAR}=${own} (not an executable file)`] };
  }
  const looked = [`${LITE_BIN_VAR} (not set)`, 'gwlite on PATH'];
  const onPath = which('gwlite', env);
  if (onPath) return { path: onPath, from: 'PATH', looked };
  for (const f of bundleCores({ env, platform, home })) {
    looked.push(f);
    if (which(f, env)) return { path: f, from: 'the app bundle', looked };
  }
  return { path: null, from: null, looked };
}

/** What to tell a person whose core was not found: where it was looked for, and how to get it. */
export function notFoundLines(found) {
  return [
    `Graph Watch Lite's core (gwlite) was not found. Looked at: ${found.looked.join(', ')}.`,
    `Get it from ${LITE_RELEASES}: the app bundle (on Linux its ./install.sh puts the core in ~/.local/lib/graphwatch-lite), or the core on its own (gwlite_<version>_<os>_<arch>.tar.gz) put on the PATH Herdr's panes get.`,
    `Or set ${LITE_BIN_VAR} to the core's path in the environment Herdr's server was started with.`,
  ];
}

// ---- the record of the open pane

const recordFile = (ctx) => (ctx.stateDir ? join(ctx.stateDir, LITE_PANE_FILE) : null);

/** The record of the Lite pane ({pane_id, terminal_id, tab_id, pid}), or null. */
export function readLitePane(ctx) {
  const f = recordFile(ctx);
  if (!f) return null;
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    return j && typeof j.pane_id === 'string' && j.pane_id ? j : null;
  } catch {
    return null;
  }
}

/** Write the record (atomically). What a record for the same pane already says is kept where `rec` says nothing. */
export function writeLitePane(ctx, rec) {
  const f = recordFile(ctx);
  if (!f) return false;
  try {
    mkdirSync(/** @type {string} */ (ctx.stateDir), { recursive: true });
    const had = readLitePane(ctx);
    const same = had && had.pane_id === rec.pane_id ? had : {};
    const keep = (k) => rec[k] ?? same[k] ?? null;
    const body = { pane_id: rec.pane_id, terminal_id: keep('terminal_id'), tab_id: keep('tab_id'), pid: keep('pid'), at: new Date().toISOString() };
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    renameSync(tmp, f);
    return true;
  } catch {
    return false;
  }
}

/** Remove the record when it is this pane's (`paneId`), or whatever it says when no pane is named. */
export function removeLitePane(ctx, paneId = null) {
  const f = recordFile(ctx);
  if (!f) return;
  const had = readLitePane(ctx);
  if (paneId && had && had.pane_id !== paneId) return; // another Lite pane's
  try {
    rmSync(f, { force: true });
  } catch {}
}

/**
 * Open the Lite pane (a tab in this workspace), or show the one that is open: {ok, existing, pane_id, err}. The record's
 * pane is open when Herdr lists it (the same pane id and terminal); when Herdr cannot list its panes, when its process is
 * alive. `focus` false opens it without taking the keys (a pane that asked for Lite keeps them) and shows nothing.
 */
export async function openLite(ctx, { call = herdr, alive = pidAlive, focus = true } = {}) {
  const rec = readLitePane(ctx);
  if (rec) {
    const r = await call(ctx, ['pane', 'list']);
    const panes = r.ok ? panesFrom(r.out) : null;
    const p = panes?.find((x) => x.pane_id === rec.pane_id && (!rec.terminal_id || !x.terminal_id || x.terminal_id === rec.terminal_id)) || null;
    const open = panes ? !!p : Number.isInteger(rec.pid) && alive(rec.pid);
    if (open) {
      if (focus) {
        await call(ctx, focusPaneArgs(rec.pane_id));
        const tab = p?.tab_id || rec.tab_id;
        if (tab) await call(ctx, focusTabArgs(tab));
      }
      return { ok: true, existing: true, pane_id: rec.pane_id, err: null };
    }
    removeLitePane(ctx); // that pane is gone
  }
  const r = await openPane(ctx, 'lite', { focus }, { call });
  if (!r.ok) return { ok: false, existing: false, pane_id: null, err: herdrError(r) };
  const p = openedPane(r.out);
  if (p) writeLitePane(ctx, { pane_id: p.pane_id, terminal_id: p.terminal_id, tab_id: p.tab_id });
  return { ok: true, existing: false, pane_id: p?.pane_id ?? null, err: null };
}

/** `enforcer herdr action start-lite`: one line for Herdr's plugin log. */
export async function startLiteAction(ctx, { out = (s) => process.stdout.write(s), call = herdr } = {}) {
  const r = await openLite(ctx, { call });
  if (!r.ok) {
    out(`could not open the Graph Watch Lite pane: ${r.err}\n`);
    return 1;
  }
  out(
    r.existing
      ? `the Graph Watch Lite pane is open already (${r.pane_id}): shown, nothing opened\n`
      : `opened the Graph Watch Lite pane${r.pane_id ? ` (${r.pane_id})` : ''}\n`,
  );
  return 0;
}

// ---- the log

/** The last `n` lines of a file (at most its last 64 KiB), [] when there is none. */
export function lastLines(file, n = LOG_LINES) {
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const size = statSync(file).size;
    const len = Math.min(size, 65536);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const l = buf.toString('utf8').split('\n');
    if (l.at(-1) === '') l.pop();
    return l.slice(-n);
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Follow a log file: its last `lines` lines, then what is added, every `everyMs` (a file that shrank, as a rotated one does,
 * is read again from its start; one that is not there yet is waited for). Returns {stop}.
 */
export function followLog(file, write, { lines = LOG_LINES, everyMs = 500 } = {}) {
  let pos = -1;
  const step = () => {
    let size;
    try {
      size = statSync(file).size;
    } catch {
      return; // not written yet
    }
    if (pos < 0) {
      const l = lastLines(file, lines);
      if (l.length) write(`${l.join('\n')}\n`);
      pos = size;
      return;
    }
    if (size < pos) pos = 0;
    if (size === pos) return;
    let fd = null;
    try {
      fd = openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(size - pos, 1 << 20));
      const got = readSync(fd, buf, 0, buf.length, pos);
      pos += got;
      write(buf.subarray(0, got).toString('utf8'));
    } catch {
    } finally {
      if (fd !== null) closeSync(fd);
    }
  };
  step();
  const timer = /** @type {any} */ (setInterval)(step, everyMs);
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

// ---- the pane

/** The lines that say which instance runs: version, address, process, data directory and when it started. */
const instanceLines = (app) => [
  `Graph Watch Lite ${vText(app.version)} on 127.0.0.1:${app.port} (pid ${app.pid})`,
  `data directory: ${app.home}`,
  ...(app.startedAt ? [`started: ${app.startedAt}`] : []),
];

/** Whether run.json in `home` still names process `pid`. */
function runNames(home, pid) {
  try {
    const r = parseRunInfo(readFileSync(join(home, LITE_RUN_FILE), 'utf8'));
    return !('error' in r) && r.pid === pid;
  } catch {
    return false;
  }
}

/**
 * `enforcer herdr pane lite`. Returns the exit code: 0 after a stop, 1 after a problem the person has seen (and pressed a
 * key for). Everything it waits on can be replaced in a test: `check` (checkLite), `find` (findLiteCore), `spawnImpl`,
 * `coreStdio` (the core's stdin, stdout and stderr: the pane's terminal by default), the timings, and `pid` (the process the
 * core is tied to with --parent-pid: this one).
 */
export async function litePane(
  ctx,
  {
    env = process.env,
    io = process,
    fetchImpl = globalThis.fetch,
    spawnImpl = spawn,
    check = checkLite,
    find = findLiteCore,
    coreStdio = /** @type {any} */ (['ignore', 'inherit', 'inherit']),
    startWaitMs = START_WAIT_MS,
    stopWaitMs = STOP_WAIT_MS,
    pollMs = 200,
    logEveryMs = 500,
    pid = process.pid,
  } = {},
) {
  const out = io.stdout || process.stdout;
  // a closed pane's terminal is gone: a write then fails, and that must not cut a stop short
  /** @type {any} */ (out).on?.('error', () => {});
  const say = (s) => {
    try {
      out.write(s);
    } catch {}
  };
  const signals = io.signals || process;
  const opts = { env, io, say, signals, fetchImpl, spawnImpl, check, find, coreStdio, startWaitMs, stopWaitMs, pollMs, logEveryMs, pid };
  hangupGuard.n++; // a SIGHUP is this pane's to answer: a core it started gets a clean stop first
  if (ctx.inHerdr && ctx.paneId) writeLitePane(ctx, { pane_id: ctx.paneId, pid });
  try {
    for (;;) {
      const app = await check({ env, fetchImpl });
      const r = app.running ? await followLite(app, opts) : await serveLite(opts);
      if (r !== 'again') return r;
    }
  } finally {
    hangupGuard.n--;
    if (ctx.inHerdr && ctx.paneId) removeLitePane(ctx, ctx.paneId);
  }
}

/** A Lite this pane did not start: say which, follow its log, and leave it alone. 'again' when the person asks to start one. */
async function followLite(app, { io, say, signals, logEveryMs }) {
  const log = liteLogFile(/** @type {string} */ (app.home));
  say(`\n${instanceLines(app).join('\n')}\nIt runs already and was not started by this pane: closing this pane leaves it running.\nIts log, ${log}:\n\n`);
  const tail = followLog(log, say, { everyMs: logEveryMs });
  const why = await new Promise((resolve) => {
    const on = () => end('signal');
    const timer = /** @type {any} */ (setInterval)(() => {
      if (!pidAlive(/** @type {number} */ (app.pid))) end('gone');
    }, 1000);
    const end = (w) => {
      clearInterval(timer);
      for (const s of ['SIGINT', 'SIGHUP', 'SIGTERM']) signals.off(s, on);
      resolve(w);
    };
    for (const s of ['SIGINT', 'SIGHUP', 'SIGTERM']) signals.on(s, on);
  });
  tail.stop();
  if (why === 'signal') return 0;
  say(`\nGraph Watch Lite (pid ${app.pid}) has stopped.\nPress s to start it in this pane, any other key to close this pane.\n`);
  const k = await pressKey({ ...io, stopSignals: true });
  return k.why === 'key' && /^s$/i.test(k.key) ? 'again' : 0;
}

/** Start the core in a session of its own, say so once it answers, and stop it cleanly when the pane is stopped. */
async function serveLite({ env, io, say, signals, fetchImpl, spawnImpl, check, find, coreStdio, startWaitMs, stopWaitMs, pollMs, pid }) {
  const core = find({ env });
  if (!core.path) return problem(io, notFoundLines(core));
  const home = /** @type {string} */ (liteHome({ env }));
  const args = ['serve', '--parent-pid', String(pid)];
  if (env[LITE_PORT_VAR]) args.push('--port', String(env[LITE_PORT_VAR]));
  if (env[LITE_HOME_VAR]) args.push('--home', home);
  say(`Starting Graph Watch Lite: ${core.path} ${args.join(' ')}\n`);
  /** @type {any} */
  let child;
  try {
    child = spawnImpl(core.path, args, { detached: true, stdio: coreStdio, env: childEnv(env), windowsHide: true });
  } catch (e) {
    return problem(io, [`Could not start ${core.path}: ${/** @type {Error} */ (e).message}`]);
  }
  /** @type {{code: number|null, signal: string|null, error?: string}|null} */
  let exit = null;
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve((exit = { code, signal })));
    child.on('error', (e) => resolve((exit = { code: null, signal: null, error: e.message })));
  });
  /** @type {string|null} */
  let stopping = null;
  let onStop = (/** @type {string} */ _s) => {};
  const stopAsked = new Promise((r) => {
    onStop = r;
  });
  const stop = (sig) => {
    if (stopping) {
      if (sig === 'SIGINT') say('\nStill stopping Graph Watch Lite: it drains for up to 5 s.\n');
      return;
    }
    stopping = sig;
    if (sig === 'SIGINT') say(`\nStopping Graph Watch Lite (pid ${child.pid})...\n`);
    try {
      child.kill('SIGTERM');
    } catch {}
    onStop(sig);
  };
  const handlers = { SIGINT: () => stop('SIGINT'), SIGHUP: () => stop('SIGHUP'), SIGTERM: () => stop('SIGTERM') };
  for (const [s, f] of Object.entries(handlers)) signals.on(s, f);
  try {
    let app = null;
    const until = Date.now() + startWaitMs;
    while (!exit && !stopping && Date.now() < until) {
      const a = await check({ env, fetchImpl });
      if (a.running && a.pid === child.pid) {
        app = a;
        break;
      }
      await Promise.race([sleep(pollMs), exited, stopAsked]);
    }
    if (!exit && !stopping) {
      if (app) say(`\n${instanceLines(app).join('\n')}\nClosing this pane stops it (Ctrl-C too).\n\n`);
      else
        say(
          `\nGraph Watch Lite (pid ${child.pid}) has not answered as the instance its run.json names within ${Math.round(startWaitMs / 1000)} s; it is left running. Closing this pane stops it.\n`,
        );
      await Promise.race([exited, stopAsked]);
    }
    if (stopping) {
      // the core drains (up to 5 s), removes run.json and exits; this pane may be killed before then, and the core finishes anyway
      const end = Date.now() + stopWaitMs;
      while (Date.now() < end && (!exit || runNames(home, child.pid))) await Promise.race([sleep(100), exited]);
      const gone = !!exit && !runNames(home, child.pid);
      if (stopping !== 'SIGINT') return 0;
      if (gone) {
        say('Graph Watch Lite stopped.\n');
        return 0;
      }
      return problem(io, [
        `Graph Watch Lite (pid ${child.pid}) has not stopped within ${Math.round(stopWaitMs / 1000)} s.`,
        'It stops by itself when this pane closes (it was started with --parent-pid of this pane).',
      ]);
    }
    // it ended by itself
    const e = /** @type {{code: number|null, signal: string|null, error?: string}} */ (exit);
    if (e.code === 3) {
      const holder = await check({ env, fetchImpl });
      return problem(io, [
        `Graph Watch Lite exited with 3: another instance holds the data directory ${home}.`,
        ...(holder.running
          ? [...instanceLines(holder), 'Open this pane again to follow it.']
          : [`That instance does not answer: ${holder.reason}. Open this pane again in a moment.`]),
      ]);
    }
    const log = liteLogFile(home);
    const tail = lastLines(log);
    return problem(io, [
      e.error ? `Could not run ${core.path}: ${e.error}` : `Graph Watch Lite exited with ${e.code ?? e.signal}.`,
      tail.length ? `The last lines of its log (${log}):\n${tail.join('\n')}` : `Its log (${log}) has nothing to show.`,
    ]);
  } finally {
    for (const [s, f] of Object.entries(handlers)) signals.off(s, f);
  }
}

// ---- a pane that needs Lite

/**
 * For a pane whose plan is on Lite while Lite is not running (panes.mjs targetFor): show `lines`, and let the person press s
 * to open the Lite pane (without moving the keys there), then wait until Lite answers. Resolves true when it does (the pane
 * tries again), false when the person chose to close, the wait ran out, or Herdr would not open the pane (and the person has
 * pressed a key after reading why).
 */
export async function offerLite(
  ctx,
  io,
  lines,
  { env = process.env, fetchImpl = globalThis.fetch, call = herdr, check = checkLite, waitMs = OFFER_WAIT_MS, pollMs = 500 } = {},
) {
  const out = io.stdout || process.stdout;
  out.write(`\n${lines.filter(Boolean).join('\n')}\n\nPress s to start Graph Watch Lite (it opens in a tab of its own), any other key to close this pane.\n`);
  const k = await pressKey(io);
  if (k.why !== 'key' || !/^s$/i.test(k.key)) return false;
  const r = await openLite(ctx, { call, focus: false });
  if (!r.ok) {
    await problem(io, [`Herdr did not open the Graph Watch Lite pane: ${r.err}`, `Start it with ${startLiteHint()}, then open this pane again.`]);
    return false;
  }
  out.write(
    `${r.existing ? 'The Graph Watch Lite tab is open already' : 'Graph Watch Lite is starting in a tab of its own'}: waiting for it to answer (press any key to stop waiting).\n`,
  );
  const ac = new AbortController();
  let gaveUp = false;
  const key = pressKey({ ...io, stopSignals: true, cancel: ac.signal }).then((x) => {
    if (x.why !== 'aborted') gaveUp = true;
  });
  const end = Date.now() + waitMs;
  try {
    while (!gaveUp && Date.now() < end) {
      if ((await check({ env, fetchImpl })).running) return true;
      await Promise.race([sleep(pollMs), key]);
    }
  } finally {
    ac.abort();
  }
  if (gaveUp) return false;
  await problem(io, [`Graph Watch Lite did not answer within ${Math.round(waitMs / 1000)} s: its tab says why.`, 'Open this pane again once it runs.']);
  return false;
}
