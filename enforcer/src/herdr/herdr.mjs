// Calls into Herdr, through the binary HERDR_BIN_PATH names (plan 5.6): with a short timeout, never throwing, never
// adding anything to the environment. Every answer is {ok, out, err}; a caller carries on when ok is false.
//
// What the spike showed about the calls made here (plan 5.4a):
//   - placement flags: split and zoomed need --target-pane; tab takes --workspace only; overlay and popup take neither
//     (they use the active pane). A flag the placement does not take is an error, not ignored;
//   - never --cwd: the pane's command is relative to the plugin directory;
//   - a state report stays only when it comes from the process running in that pane, so the plan pane reports with its
//     own HERDR_PANE_ID; release-agent needs --agent as well as --source;
//   - notifications may be disabled (shown: false, reason: disabled): best effort.
import { spawn } from 'node:child_process';
import { PLUGIN_ID, paneById } from './manifest.mjs';

export const HERDR_TIMEOUT_MS = 4000;
/** Who reports: stable, and not starting with herdr: (Herdr's own integrations use that prefix). */
export const REPORT_SOURCE = PLUGIN_ID;
/** The name the sidebar shows. */
export const REPORT_AGENT = 'graphwatch';
const MAX_OUT = 64 * 1024;

/**
 * Run `herdr <args>` with the binary in ctx.bin. Resolves {ok, out, err, code}; never rejects. Outside Herdr (no
 * HERDR_ENV=1 or no binary) nothing is run and ok is false.
 */
export function herdr(ctx, args, { timeoutMs = HERDR_TIMEOUT_MS, spawnImpl = spawn } = {}) {
  if (!ctx?.inHerdr || !ctx.bin) return Promise.resolve({ ok: false, out: '', err: 'not running inside Herdr', code: null });
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child;
    try {
      child = spawnImpl(ctx.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ ok: false, out: '', err: `could not run ${ctx.bin}: ${/** @type {Error} */ (e).message}`, code: null });
      return;
    }
    const timer = /** @type {any} */ (setTimeout)(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish({ ok: false, out, err: `${err}herdr did not answer within ${timeoutMs} ms`.trim(), code: null });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (d) => {
      if (out.length < MAX_OUT) out += d;
    });
    child.stderr?.on('data', (d) => {
      if (err.length < MAX_OUT) err += d;
    });
    child.on('error', (e) => finish({ ok: false, out, err: `could not run ${ctx.bin}: ${e.message}`, code: null }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
  });
}

/**
 * The arguments that open one of this plugin's panes with `placement` (the manifest's when not given), with the flags
 * that placement takes and no others (plan 5.4a item 3), and `env` as --env NAME=value (graph and server only: never a
 * key). Null when a split or zoomed pane has no pane to split, or a tab no workspace.
 */
export function paneOpenArgs(ctx, entrypoint, { placement = null, env = {}, focus = true } = {}) {
  const pane = paneById(entrypoint);
  const where = placement || pane?.placement || 'overlay';
  const args = ['plugin', 'pane', 'open', '--plugin', PLUGIN_ID, '--entrypoint', entrypoint, '--placement', where];
  if (where === 'split' || where === 'zoomed') {
    const target = ctx.paneId || ctx.focusedPaneId;
    if (!target) return null;
    args.push('--target-pane', target);
  } else if (where === 'tab') {
    if (!ctx.workspaceId) return null;
    args.push('--workspace', ctx.workspaceId);
  }
  if (where === 'popup') {
    if (pane?.width) args.push('--width', pane.width);
    if (pane?.height) args.push('--height', pane.height);
  }
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== null && v !== '') args.push('--env', `${k}=${v}`);
  args.push(focus ? '--focus' : '--no-focus');
  return args;
}

/** Open one of this plugin's panes. {ok, out, err}. */
export async function openPane(ctx, entrypoint, opts = {}, { call = herdr } = {}) {
  const args = paneOpenArgs(ctx, entrypoint, opts);
  if (!args) return { ok: false, out: '', err: `no ${opts.placement || paneById(entrypoint)?.placement} target: Herdr gave no pane or workspace` };
  return call(ctx, args);
}

/** A sequence number that grows with every report from this process, and across restarts (a timestamp, plan 5.4a). */
export function sequence(now = Date.now) {
  let last = 0;
  return () => (last = Math.max(last + 1, now()));
}

/** Report this pane's state to the sidebar, from the pane itself. Only with a pane id (a popup has none). */
export function reportArgs(ctx, { state, message = '', seq }) {
  const args = ['pane', 'report-agent', ctx.paneId, '--source', REPORT_SOURCE, '--agent', REPORT_AGENT, '--state', state];
  if (message) args.push('--message', message);
  args.push('--seq', String(seq));
  return args;
}

/** Clear this pane's report. release-agent needs --agent as well as --source. */
export const releaseArgs = (ctx, { seq }) => ['pane', 'release-agent', ctx.paneId, '--source', REPORT_SOURCE, '--agent', REPORT_AGENT, '--seq', String(seq)];

/** One Herdr notification. Best effort: Herdr answers shown: false when toasts are off. */
export const notifyArgs = (title, body) => ['notification', 'show', title, ...(body ? ['--body', body] : [])];

/** Whether a notification was shown, from its answer (JSON with `shown`), or null when the answer does not say. */
export function shownFrom(out) {
  try {
    const j = JSON.parse(out);
    const v = j?.shown ?? j?.result?.shown ?? j?.data?.shown;
    return typeof v === 'boolean' ? { shown: v, reason: j?.reason ?? j?.result?.reason ?? j?.data?.reason ?? null } : null;
  } catch {
    return null;
  }
}
