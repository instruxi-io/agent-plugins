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
 * Run `<bin> <args>` (a Herdr binary) with a timeout. Resolves {ok, out, err, code}; never rejects. For the commands
 * that run outside Herdr too (install, doctor); inside a pane `herdr()` below is the one to use.
 */
export function runHerdr(bin, args, { timeoutMs = HERDR_TIMEOUT_MS, spawnImpl = spawn, env = undefined } = {}) {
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
      child = spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env } : {}) });
    } catch (e) {
      resolve({ ok: false, out: '', err: `could not run ${bin}: ${/** @type {Error} */ (e).message}`, code: null });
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
    child.on('error', (e) => finish({ ok: false, out, err: `could not run ${bin}: ${e.message}`, code: null }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
  });
}

/** Names that hold a key, a token or a password: never passed to Herdr. */
const SECRET_NAME = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(_|$)/i;

/**
 * The environment a Herdr call gets: this process's, without anything that holds a key. The dispatcher pane runs the
 * dispatcher in its own process, and the dispatcher keeps the server's key in that process's environment for its workers
 * (as `enforcer dispatch` does); Herdr never needs it, and a Herdr command's environment is not a place for it.
 */
export function herdrEnv(env = process.env) {
  const e = {};
  for (const [k, v] of Object.entries(env)) if (!SECRET_NAME.test(k)) e[k] = v;
  return e;
}

/**
 * Run `herdr <args>` with the binary in ctx.bin. Resolves {ok, out, err, code}; never rejects. Outside Herdr (no
 * HERDR_ENV=1 or no binary) nothing is run and ok is false.
 */
export function herdr(ctx, args, { timeoutMs = HERDR_TIMEOUT_MS, spawnImpl = spawn } = {}) {
  if (!ctx?.inHerdr || !ctx.bin) return Promise.resolve({ ok: false, out: '', err: 'not running inside Herdr', code: null });
  return runHerdr(ctx.bin, args, { timeoutMs, spawnImpl, env: herdrEnv() });
}

/**
 * Start `herdr <args>` in a session of its own and do not wait for it: for the one thing a closing pane must still get done
 * (clearing a workspace's sidebar token, which outlives the pane). Closing a pane sends SIGHUP to the pane's whole process
 * group, twice within about twenty milliseconds, and then kills it: an ordinary child of the pane dies with the signal
 * before it has finished (seen on Herdr 0.9.5: spawnSync answered signal SIGHUP after 12 ms), while one in its own session
 * completes. Nothing is left running: the call is over in a few milliseconds.
 */
export function fireHerdr(ctx, args, { spawnImpl = spawn } = {}) {
  if (!ctx?.inHerdr || !ctx.bin) return false;
  try {
    const child = spawnImpl(ctx.bin, args, { detached: true, stdio: 'ignore', windowsHide: true, env: herdrEnv() });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * The arguments that open one of this plugin's panes with `placement` (the manifest's when not given), with the flags
 * that placement takes and no others (plan 5.4a item 3), and `env` as --env NAME=value (graph and server only: never a
 * key). Null when a split or zoomed pane has no pane to split, or a tab no workspace.
 *
 * A split or zoomed pane is of `target` (a pane id; else the pane the action ran from, else the context's focused pane),
 * and a split goes `direction` right or down of it (left to Herdr when not given). A tab is in `workspace` (else the
 * context's).
 */
export function paneOpenArgs(ctx, entrypoint, { placement = null, env = {}, focus = true, target = null, direction = null, workspace = null } = {}) {
  const pane = paneById(entrypoint);
  const where = placement || pane?.placement || 'overlay';
  const args = ['plugin', 'pane', 'open', '--plugin', PLUGIN_ID, '--entrypoint', entrypoint, '--placement', where];
  if (where === 'split' || where === 'zoomed') {
    const of = target || ctx.paneId || ctx.focusedPaneId;
    if (!of) return null;
    args.push('--target-pane', of);
    if (where === 'split' && direction) args.push('--direction', direction);
  } else if (where === 'tab') {
    const ws = workspace || ctx.workspaceId;
    if (!ws) return null;
    args.push('--workspace', ws);
  }
  if (where === 'popup') {
    if (pane?.width) args.push('--width', pane.width);
    if (pane?.height) args.push('--height', pane.height);
  }
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== null && v !== '') args.push('--env', `${k}=${v}`);
  args.push(focus ? '--focus' : '--no-focus');
  return args;
}

/**
 * The pane an `herdr plugin pane open` answer names: {pane_id, tab_id, terminal_id, workspace_id}, or null when the answer
 * does not say (Herdr 0.9.5 answers {result: {plugin_pane: {pane: {...}}, type: 'plugin_pane_opened'}}).
 */
export function openedPane(out) {
  try {
    const p = JSON.parse(out)?.result?.plugin_pane?.pane;
    if (!p || typeof p.pane_id !== 'string' || !p.pane_id) return null;
    const s = (x) => (typeof x === 'string' && x ? x : null);
    return { pane_id: p.pane_id, tab_id: s(p.tab_id), terminal_id: s(p.terminal_id), workspace_id: s(p.workspace_id) };
  } catch {
    return null;
  }
}

/** The message in a failed Herdr call: its JSON error ({error: {code, message}}, printed on stderr), else its text. */
export function herdrError(r) {
  const text = String(r?.err || r?.out || '').trim();
  try {
    const e = JSON.parse(text)?.error;
    if (e?.message) return e.code ? `${e.message} (${e.code})` : String(e.message);
  } catch {}
  return text || 'no answer from herdr';
}

/** The panes of a workspace: `herdr pane list --workspace <id>`. */
export const paneListArgs = (workspaceId) => ['pane', 'list', '--workspace', workspaceId];
/** The panes an `herdr pane list` answer holds, [] when it does not say. */
export function panesFrom(out) {
  try {
    const l = JSON.parse(out)?.result?.panes;
    return Array.isArray(l) ? l.filter((p) => p && typeof p.pane_id === 'string') : [];
  } catch {
    return [];
  }
}
/**
 * Give a plugin pane the keys, and bring a tab into view. Both are needed: seen on Herdr 0.9.5 with a client attached,
 * `plugin pane focus` makes the pane's tab the active one on the server but the client keeps drawing the tab it had, while
 * `tab focus` makes the client draw it.
 */
export const focusPaneArgs = (paneId) => ['plugin', 'pane', 'focus', paneId];
export const focusTabArgs = (tabId) => ['tab', 'focus', tabId];
/** Close a plugin pane (a tab's only pane closes the tab with it). */
export const closePaneArgs = (paneId) => ['plugin', 'pane', 'close', paneId];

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

/**
 * The sidebar token the plan pane reports, shown as `$needs` in the rows of the person's config (snippets.mjs prints
 * them): "4 need you", and nothing (the token cleared) while nothing needs a person. Herdr shows a token only when a row
 * lists it, and expires it after TOKEN_TTL_MS unless it is reported again (the pane that reports it can be killed).
 */
export const NEEDS_TOKEN = 'needs';
export const TOKEN_TTL_MS = 180000;

/**
 * `herdr pane report-metadata` (for this pane's Agent row) or `herdr workspace report-metadata` (for its Space row),
 * setting the `needs` token to `text`, or clearing it when `text` is empty. Null when there is nothing to address.
 */
export function tokenArgs(ctx, { scope, text, seq }) {
  const target = scope === 'workspace' ? ctx.workspaceId : ctx.paneId;
  if (!target) return null;
  const set = text ? ['--token', `${NEEDS_TOKEN}=${text}`, '--ttl-ms', String(TOKEN_TTL_MS)] : ['--clear-token', NEEDS_TOKEN];
  return [scope, 'report-metadata', target, '--source', REPORT_SOURCE, ...set, '--seq', String(seq)];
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
