// `enforcer herdr pane dispatch` (plan WP2.2, sections 5.5 and 5.6): the dispatcher of the workspace's plan, in this pane.
//
//   - It finds the graph and server as every pane does (resolve.mjs: values given at open, .enforcer/graph.json, the
//     plan picked for the workspace, else the picker), then runs what `enforcer dispatch <graph> --foreground --attend`
//     runs, IN THIS PROCESS. Not as a child: a Ctrl-C typed in the pane is delivered by the terminal to the whole
//     foreground process group, so a parent that also passed it on would hand the dispatcher two, and two within a few
//     seconds stop the workers now. In this process the dispatcher gets exactly one: the first drains, a second stops now.
//   - When another dispatcher already holds the plan, it says who and follows that dispatcher's log
//     (`enforcer dispatch tail <graph> --workers`) instead of starting a second one; when that dispatcher ends it says so
//     and waits for a key.
//   - It reports the plan to the sidebar from this pane (its HERDR_PANE_ID): blocked when something needs a person,
//     working while a worker runs, idle otherwise, "1 needs you, 2 running, 5 of 12 done", and the `needs` token on the
//     pane and the workspace (panes.mjs startReporter, the plan pane's reporter fed from the dispatcher). Rate limited,
//     failures ignored, released when it ends.
//   - It records itself in `<dispatch state dir>/herdr-pane.json` ({pane_id, pid}, written atomically): while that names a
//     live process, the plan pane for the same graph stands back from the report and the token (panes.mjs
//     dispatcherPaneLive). The file goes on every way out: here, or by the rescue when the pane is closed.
//   - Inside Herdr a new item that needs a person is announced with `herdr notification show`; when Herdr does not show
//     it (toasts are off unless the person turned them on: `[ui.toast] delivery`), the desktop notification goes out as
//     before, and the pane says once which of the two is in use.
//   - Closing the pane, or stopping Herdr, sends SIGHUP and then kills the pane within about half a second (rescue.mjs
//     has the numbers): on the first SIGHUP a process of its own (rescue.mjs) is started to end the workers and give
//     their steps back, while the dispatcher's own stop runs too.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { BASE_URL_VAR } from '../config.mjs';
import { pidAlive } from '../lite-local.mjs';
import { DISPATCHER_PANE_FILE } from './context.mjs';
import { fireHerdr, herdr, herdrEnv, notifyArgs, shownFrom } from './herdr.mjs';
import { PACKAGE_ROOT } from './manifest.mjs';
import { childEnv, hangupGuard, problem, runChild, startReporter, tailArgs, targetFor, waitForKey } from './panes.mjs';
import { removePaneFile } from './rescue.mjs';

export { removePaneFile };
/** The rescue script: run as a process of its own when the pane is closed. */
export const RESCUE_SCRIPT = join(PACKAGE_ROOT, 'src', 'herdr', 'rescue.mjs');
/** How often a followed dispatcher is checked, and how many checks in a row must find it gone. */
export const FOLLOW_POLL_MS = 2000;
export const FOLLOW_MISSES = 2;

// ---- dispatcher flags

const DISPATCH_VALUE_FLAGS = ['--workers', '--model', '--repo-root', '--worker-rules', '--context', '--agent'];
const DISPATCH_SWITCHES = ['--allow-lint-warnings', '--allow-browser-signin', '--allow-missing-ci-secrets'];

/**
 * The dispatcher flags the pane was opened with (`enforcer herdr pane dispatch --workers 2 --allow-lint-warnings`), as
 * `enforcer dispatch` takes them, and no others: not the graph or server (the pane's own values), not --takeover or
 * --dry-run. A value flag without a value is dropped, and none of them carries a key.
 */
export function dispatcherFlags(argv = []) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (DISPATCH_SWITCHES.includes(a)) out.push(a);
    else if (DISPATCH_VALUE_FLAGS.includes(a) && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(a, argv[++i]);
  }
  return out;
}

// ---- herdr-pane.json

/** Write `<dir>/herdr-pane.json` as {pane_id, pid}, atomically. False when it cannot be written. */
export function writePaneFile(dir, { paneId, pid = process.pid }) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = join(dir, DISPATCHER_PANE_FILE);
    const tmp = `${f}.${pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ pane_id: paneId, pid })}\n`, { mode: 0o600 });
    renameSync(tmp, f);
    return true;
  } catch {
    return false;
  }
}

/** The dispatcher pane `<dir>/herdr-pane.json` names, or null when there is none or its process is gone (a stale file). */
export function readPaneFile(dir, { alive = pidAlive } = {}) {
  try {
    const j = JSON.parse(readFileSync(join(dir, DISPATCHER_PANE_FILE), 'utf8'));
    return Number.isInteger(j?.pid) && alive(j.pid) ? { pane_id: j.pane_id ?? null, pid: j.pid } : null;
  } catch {
    return null;
  }
}

// ---- what the sidebar says

/**
 * The plan's counts in the status file's shape, from the dispatcher this pane runs: what needs a person (its --attend
 * list), its running workers, and done of total (the lease node left out).
 */
export function dispatcherCounts(d) {
  const nodes = (d.lastNodes || []).filter((n) => n && n.key !== 'dispatcher-lease' && !n.data?.dispatcher_lease);
  return {
    needs_you: Number(d.attentionOpen) || 0,
    running: d.workers?.size || 0,
    done: nodes.filter((n) => n.status === 'done').length,
    total: nodes.length,
    state: 'live',
  };
}

// ---- notifications

/**
 * A notifier for the dispatcher (its hooks.notify): Herdr's own notification, else the desktop's (attention.mjs notify)
 * when Herdr cannot be asked, or answers that it did not show it. The text is redacted first. `say` is told once which of
 * the two is in use, and again when that changes. Resolves 'herdr' or 'desktop'.
 */
export function herdrNotifier({ ctx, call = herdr, desktop, say = (_s) => {}, redact = (s) => s }) {
  let said = null;
  return async (title, body) => {
    const t = redact(String(title ?? ''));
    const b = redact(String(body ?? ''));
    const r = await call(ctx, notifyArgs(t, b));
    const s = r.ok ? shownFrom(r.out) : null;
    if (s?.shown) {
      if (said !== 'herdr') say('notifications: Herdr shows them (herdr notification show)');
      said = 'herdr';
      return 'herdr';
    }
    desktop(t, b);
    if (said !== 'desktop') {
      const why = !r.ok
        ? `Herdr could not be asked (${(r.err || '').trim() || 'no answer'})`
        : s
          ? `Herdr did not show it (${s.reason || 'not shown'})`
          : 'Herdr did not say it was shown';
      say(`notifications: the desktop's, since ${why}; to get them in Herdr, set [ui.toast] delivery = "herdr" in Herdr's config`);
    }
    said = 'desktop';
    return 'desktop';
  };
}

/** Remove `<dir>/pids.json` when it names this process and no worker of it is alive. */
export function forgetPids(dir, { pid = process.pid, alive = pidAlive } = {}) {
  try {
    const f = join(dir, 'pids.json');
    const p = JSON.parse(readFileSync(f, 'utf8'));
    if (p?.dispatcher !== pid || Object.values(p.workers || {}).some((w) => Number.isInteger(w) && alive(w))) return false;
    rmSync(f, { force: true });
    return true;
  } catch {
    return false;
  }
}

// ---- the rescue

/**
 * Start rescue.mjs in a session of its own with `state` on its stdin, and do not wait. Its environment is this one with
 * every key taken out (herdr.mjs herdrEnv): the key goes on the pipe. True when it was started.
 */
export function startRescue(state, { spawnImpl = spawn, script = RESCUE_SCRIPT, env = process.env } = {}) {
  try {
    const child = spawnImpl(process.execPath, [script], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: herdrEnv(env), windowsHide: true });
    child.on?.('error', () => {});
    child.stdin?.on?.('error', () => {});
    child.stdin?.end(JSON.stringify(state));
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

// ---- following another dispatcher

/**
 * Whether the dispatcher that held `graph` still does: this machine's pids.json names a live one, or the lease on the
 * server is held (and not by a process of this host that is gone). Null when the server cannot be asked (unknown).
 */
/** @param {string} graph @param {Record<string, string|undefined>} env @param {{dir: string, alive?: (pid: number) => boolean}} o */
export async function stillHeld(graph, env, { dir, alive = pidAlive }) {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8'));
    if (p?.dispatcher && alive(p.dispatcher)) return true;
  } catch {}
  try {
    const { leaseHolder } = await import('../dispatch/foreground.mjs');
    const { API } = await import('../dispatch/api.mjs');
    const { resolveConfig } = await import('../config.mjs');
    const { headers } = await import('../preflight.mjs');
    const api = new API(resolveConfig({ env }).graphUrl, { headers: () => headers(env), retries: 0 });
    const h = leaseHolder(await api.nodes(graph), { host: hostname(), alive });
    return !!h && !h.stale;
  } catch {
    return null;
  }
}

async function follow(ctx, t, heldText, { env, io, spawnImpl, signals, held, pollMs }) {
  const out = io.stdout || process.stdout;
  try {
    out.write(`${heldText}\nThis pane follows it instead of starting a second one (enforcer dispatch tail ${t.graph} --workers).\n\n`);
  } catch {}
  let child = null;
  let ended = false;
  let misses = 0;
  let busy = false;
  const timer = /** @type {any} */ (setInterval)(async () => {
    if (busy || ended) return;
    busy = true;
    try {
      const h = await held();
      misses = h === false ? misses + 1 : 0;
      if (misses >= FOLLOW_MISSES) {
        ended = true;
        try {
          child?.kill('SIGTERM');
        } catch {}
      }
    } finally {
      busy = false;
    }
  }, pollMs);
  const r = await runChild(process.execPath, tailArgs(t), {
    // the server's address for the tail, never its key (this process holds it for the dispatcher it did not start)
    env: childEnv(herdrEnv(env), { server: t.server }),
    cwd: ctx.workspaceCwd || undefined,
    signals,
    spawnImpl: (...a) => (child = spawnImpl(...a)),
  });
  clearInterval(timer);
  if (r.hungUp) return r.code ?? 0;
  if (ended) {
    try {
      out.write(`\nThe dispatcher this pane followed has ended. Open the dispatcher pane again to start one here.\n\nPress any key to close this pane.\n`);
    } catch {}
    await waitForKey(io);
    return 0;
  }
  if (r.error) return problem(io, [`Could not follow the dispatcher: ${r.error}`]);
  if (r.code !== 0) return problem(io, [`enforcer dispatch tail exited with ${r.code ?? r.signal}. What it printed is above.`]);
  return 0;
}

// ---- the pane

/** `enforcer herdr pane dispatch`. Returns the exit code; it has waited for a key unless the pane was closed. */
export async function dispatchPane(
  ctx,
  {
    argv = [],
    env = process.env,
    io = process,
    fetchImpl = globalThis.fetch,
    spawnImpl = spawn,
    call = herdr,
    fire = fireHerdr,
    pickImpl = null,
    startImpl = null,
    rescueImpl = startRescue,
    desktop = null,
    heldImpl = null,
    followPollMs = FOLLOW_POLL_MS,
  } = {},
) {
  const t = await targetFor(ctx, { argv, env, io, fetchImpl, pickImpl, call });
  if ('code' in t) return t.code;
  const signals = io.signals || process;
  // the dispatcher reads its server and key from its environment, as `enforcer dispatch` does (src/where.mjs). It is
  // this process's own: Herdr's record of the pane's environment, its command line and every Herdr call stay without it
  delete env.GRAPH_ID;
  try {
    const { applyServer } = await import('../where.mjs');
    await applyServer(t.res, env);
  } catch (e) {
    return problem(io, [`Graph Watch cannot use the server for graph ${t.graph}: ${/** @type {Error} */ (e).message}`, `Run: enforcer where ${t.graph}`]);
  }
  env[BASE_URL_VAR] = t.server;
  const { dispatchDir } = await import('../dispatch/server.mjs');
  const dir = dispatchDir(t.graph, env);
  const { redactText } = await import('../dispatch/logs.mjs');
  const { notify } = await import('../dispatch/attention.mjs');
  const out = io.stdout || process.stdout;
  const print = (s) => {
    try {
      out.write(`${s}\n`);
    } catch {}
  };

  let d = null; // the dispatcher, once it has started
  let passed = false;
  /** @type {{tick: () => any, stop: () => Promise<void>, hangup: () => void} | null} */
  let reporter = null;
  let wrotePane = false;
  let hungUp = false;
  let rescued = false;
  const onHup = () => {
    hungUp = true;
    reporter?.hangup(); // the workspace's token outlives the pane: cleared now, from a process of its own
    if (d && !rescued) {
      rescued = true;
      try {
        rescueImpl({ ...d.rescueState(), server: t.server, key: env.ENFORCER_API_KEY || env.GRAPH_API_KEY || null, why: 'SIGHUP' }, { env });
      } catch {}
    }
  };
  const inPane = ctx.inHerdr && !!ctx.paneId;
  const hooks = {
    started: (disp) => {
      d = disp;
      if (!inPane) return;
      wrotePane = writePaneFile(dir, { paneId: ctx.paneId });
      reporter = startReporter({ ctx, call, fire, read: () => (passed ? dispatcherCounts(d) : undefined) });
    },
    pass: () => {
      passed = true;
      reporter?.tick();
    },
    ...(ctx.inHerdr
      ? {
          notify: herdrNotifier({
            ctx,
            call,
            desktop: desktop || notify,
            say: (s) => (d ? d.say(s) : print(s)),
            redact: (s) => redactText(s)[0],
          }),
        }
      : {}),
  };
  let heldText = null;
  let code;
  hangupGuard.n++; // a SIGHUP is the dispatcher's to answer (stop now), not the pane command's plain exit
  signals.on('SIGHUP', onHup);
  try {
    const start = startImpl || (await import('../dispatch-command.mjs')).start;
    code = await start([t.graph, '--foreground', '--attend', ...dispatcherFlags(argv)], env, {
      hooks,
      onHeld: (text) => {
        heldText = text;
        return 0;
      },
    });
  } catch (e) {
    code = null;
    if (!hungUp) print(`The dispatcher failed: ${/** @type {Error} */ (e).message}`);
  } finally {
    signals.off('SIGHUP', onHup);
    try {
      if (reporter) await reporter.stop();
    } catch {}
    if (wrotePane) removePaneFile(dir);
    // a drain asked for with the stop action leaves its file where `enforcer dispatch stop` would have removed it once the
    // dispatcher was gone; only the dispatcher this pane ran is gone here, so the file is this one's
    if (d) rmSync(join(dir, 'STOP'), { force: true });
    // the dispatcher in this process has ended, but the process stays to show why: pids.json must not keep naming it, or
    // `dispatch status`, a pane that follows it and the next dispatcher pane would take it for a running dispatcher
    if (d) forgetPids(dir);
    hangupGuard.n--;
  }
  if (heldText !== null) {
    const held = heldImpl || (() => stillHeld(t.graph, env, { dir }));
    return follow(ctx, t, heldText, { env, io, spawnImpl, signals, held, pollMs: followPollMs });
  }
  if (hungUp) return code ?? 129;
  if (code === 0) {
    print('\nThe dispatcher has stopped: it drained, or nothing was left to run (exit 0).\n\nPress any key to close this pane.');
    await waitForKey(io);
    return 0;
  }
  if (code === 130 || code === 143) {
    print(`\nThe dispatcher stopped its workers now and gave their steps back (exit ${code}).\n\nPress any key to close this pane.`);
    await waitForKey(io);
    return code;
  }
  return problem(io, [
    `The dispatcher ended with ${code ?? 'an error'}. What it printed is above.`,
    'If it did not start, the check that failed is above. Flags such as --workers 2 or --allow-lint-warnings go on this',
    "pane's command (docs/herdr.md).",
    `A plan that waits only on a person cannot start: answer what needs you (the needs-you pane, or: enforcer dispatch status ${t.graph}), then open the dispatcher pane again.`,
  ]);
}
