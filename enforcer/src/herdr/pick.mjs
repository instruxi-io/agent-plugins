// The plan picker of the Herdr panes (plan 5.4, step 4): the plans on the server the one resolver gives for the workspace
// (the hosted service, unless something names another), and on the Graph Watch Lite app on this machine when it runs,
// each marked with its server and how many things need a person. Arrow keys choose (raw mode, read from stdin); the
// terminal is put back on every way out (Enter, q, Escape, Ctrl-C, end of input, SIGHUP, an error).
import { emitKeypressEvents } from 'node:readline';
import { BASE_URL_VAR, resolveConfig } from '../config.mjs';
import { isHosted, sameServer } from '../other-server.mjs';
import { applyServer, resolveServer } from '../where.mjs';
import { herdr } from './herdr.mjs';
import { problem } from './panes.mjs';
import { startLiteHint } from './snippets.mjs';

/** How long one server's list may take. */
export const LIST_TIMEOUT_MS = 20000;
/** How many plans on a server without work counts are read one by one for their needs-you count. */
export const COUNT_CAP = 50;

/** A short name for a server: Lite, hosted, or its host and port. */
export function serverLabel(server, lite) {
  if (lite) return 'Lite';
  if (isHosted(server)) return 'hosted';
  try {
    return new URL(server).host;
  } catch {
    return String(server);
  }
}

/** What the picker says about the hosted service when there is no sign-in, instead of asking it. */
export const NOT_SIGNED_IN = 'not signed in (run `enforcer login`), so it was not asked';

/**
 * The servers to list, without secrets: [{server, lite, res, signedOut}], each once. The resolver's answer for the workspace
 * (an exported address, its graph.json, the saved sign-in, else hosted); the server of the saved sign-in (else hosted) when
 * the workspace names another; and the Lite app when it runs. `signedOut` marks the hosted service when no credential is
 * found for it: listing it would only send a request that is refused (401) to the hosted service, so it is not asked.
 */
export async function pickSources(ctx, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const e = { ...env };
  delete e.GRAPH_ID;
  const cwd = ctx.workspaceCwd || process.cwd();
  const out = [];
  const add = (res, lite) => {
    if (!res.error && res.server && !out.some((s) => sameServer(s.server, res.server)))
      out.push({ server: res.server, lite, res, signedOut: isHosted(res.server) && !lite && res.credential?.source === 'none' });
  };
  const res = await resolveServer({ env: e, cwd, fetchImpl });
  add(res, !!res.liteToken);
  // the signed-in (or hosted) server, as if nothing in the workspace named another
  const signedIn = await resolveServer({ env: { ...e, [BASE_URL_VAR]: resolveConfig({ env: e }).baseUrl }, cwd, fetchImpl });
  add(signedIn, !!signedIn.liteToken);
  if (!out.some((s) => s.lite)) add(await resolveServer({ lite: true, env: e, cwd, fetchImpl }), true);
  return out;
}

const timeout = (ms, what) =>
  new Promise((_, reject) => {
    const t = /** @type {any} */ (setTimeout)(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms);
    t.unref?.();
  });

/**
 * The plans on one server: rows {id, name, state, needs_you, server, label, lite}. The server's key is read into a copy
 * of the environment for the requests only (src/where.mjs applyServer), never into this process's environment.
 */
export async function serverPlans(source, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const e = { ...env };
  delete e.GRAPH_ID;
  await applyServer(source.res, e);
  const { API } = await import('../dispatch/api.mjs');
  const { headers } = await import('../preflight.mjs');
  const { listGraphs, needsYouCount } = await import('../dispatch/pick.mjs');
  const api = new API(resolveConfig({ env: e }).graphUrl, { headers: () => headers(e), retries: 0, fetchImpl });
  const rows = await listGraphs(api);
  const label = serverLabel(source.server, source.lite);
  const out = [];
  let read = 0;
  for (const r of rows) {
    let n = r.needs_you;
    // a server without work counts (Lite): the one list status counts, read per plan, up to a cap
    if (!isHosted(source.server) && !['finished', 'empty'].includes(r.state) && read < COUNT_CAP) {
      read++;
      const c = await needsYouCount(api, r.id);
      if (c !== null) n = c;
    }
    out.push({ id: r.id, name: r.name, state: r.state, needs_you: n ?? null, server: source.server, label, lite: source.lite });
  }
  return out;
}

/** Every source's plans: {rows, errors: [{label, error}]}. A server that fails is named, and the others are still listed. */
export async function listPlans(sources, { env = process.env, fetchImpl = globalThis.fetch, listImpl = serverPlans, timeoutMs = LIST_TIMEOUT_MS } = {}) {
  const rows = [];
  const errors = [];
  for (const s of sources) {
    if (s.signedOut) {
      errors.push({ label: `${serverLabel(s.server, s.lite)} (${s.server})`, error: NOT_SIGNED_IN });
      continue;
    }
    try {
      rows.push(...(await Promise.race([listImpl(s, { env, fetchImpl }), timeout(timeoutMs, s.server)])));
    } catch (err) {
      errors.push({ label: `${serverLabel(s.server, s.lite)} (${s.server})`, error: /** @type {Error} */ (err).message });
    }
  }
  return { rows, errors };
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}~` : s);
const needsText = (n) => (n === null || n === undefined ? '? need you' : `${n} need${n === 1 ? 's' : ''} you`);

/** The picker's lines for `width` columns: a header, one line per plan (the chosen one marked), and the problems. */
export function pickLines(rows, index, { width = 80, errors = [] } = {}) {
  const w = Math.max(20, width);
  const nameW = Math.min(36, Math.max(8, ...rows.map((r) => r.name.length)));
  const L = [clip('Pick a plan (up/down, Enter to open, q or Esc to cancel):', w)];
  rows.forEach((r, i) => {
    const line = `${i === index ? '>' : ' '} ${clip(r.name, nameW).padEnd(nameW)}  ${needsText(r.needs_you).padEnd(12)}  ${r.state.padEnd(9)}  ${r.label}  ${r.id}`;
    L.push(clip(line, w));
  });
  for (const e of errors) L.push(clip(`  could not list ${e.label}: ${e.error}`, w));
  return L;
}

/** One key of the picker: {index, done?, cancelled?}. */
export function pickKey(state, key, count) {
  const k = key || {};
  if ((k.ctrl && (k.name === 'c' || k.name === 'd')) || k.name === 'escape' || k.name === 'q') return { ...state, cancelled: true };
  if (k.name === 'return' || k.name === 'enter') return count ? { ...state, done: true } : { ...state, cancelled: true };
  if (!count) return state;
  if (k.name === 'up' || k.name === 'k') return { ...state, index: (state.index - 1 + count) % count };
  if (k.name === 'down' || k.name === 'j') return { ...state, index: (state.index + 1) % count };
  if (k.name === 'home') return { ...state, index: 0 };
  if (k.name === 'end') return { ...state, index: count - 1 };
  return state;
}

/**
 * Let the person choose one of `rows` with the arrow keys. Resolves the row, or null when cancelled. stdin goes to raw
 * mode on a terminal, and is put back however this ends.
 */
export function chooseRow(rows, { stdin = process.stdin, stdout = process.stdout, signals = process, errors = [] } = {}) {
  return new Promise((resolve) => {
    let state = { index: 0 };
    let drawn = 0;
    const tty = !!stdin.isTTY;
    const wasRaw = !!stdin.isRaw;
    const draw = () => {
      const lines = pickLines(rows, state.index, { width: (stdout.columns || 80) - 1, errors });
      stdout.write(`${drawn ? `\x1b[${drawn}A` : ''}${lines.map((l) => `\r\x1b[2K${l}\n`).join('')}`);
      drawn = lines.length;
    };
    const finish = (row) => {
      stdin.off('keypress', onKey);
      stdin.off('end', onEnd);
      signals.off('SIGHUP', onHup);
      if (tty) {
        try {
          stdin.setRawMode?.(wasRaw);
        } catch {}
      }
      stdin.pause();
      resolve(row);
    };
    const onKey = (_s, key) => {
      try {
        state = pickKey(state, key, rows.length);
        if (state.cancelled) return finish(null);
        if (state.done) return finish(rows[state.index]);
        draw();
      } catch {
        finish(null);
      }
    };
    const onEnd = () => finish(null);
    const onHup = () => finish(null);
    emitKeypressEvents(stdin);
    if (tty) {
      try {
        stdin.setRawMode?.(true);
      } catch {}
    }
    stdin.on('keypress', onKey);
    stdin.on('end', onEnd);
    signals.on('SIGHUP', onHup);
    stdin.resume();
    draw();
  });
}

/**
 * The picker: list, choose. Resolves {graph, server, lite} for the plan chosen, or {code} when there was none to choose
 * (the person was told why and pressed a key) or the person cancelled.
 */
export async function pickPlan(
  ctx,
  { env = process.env, io = process, fetchImpl = globalThis.fetch, sourcesImpl = pickSources, listImpl = serverPlans, call = herdr } = {},
) {
  const out = io.stdout || process.stdout;
  out.write('Looking for plans...\n');
  const sources = await sourcesImpl(ctx, { env, fetchImpl });
  const { rows, errors } = await listPlans(sources, { env, fetchImpl, listImpl });
  if (!rows.length) {
    const lines = ['No plan to show.'];
    if (!sources.length)
      lines.push(
        `No server was found: sign in with \`enforcer login\`, or start Graph Watch Lite${ctx.inHerdr ? ' (press s here)' : ''} with ${startLiteHint()} or the Graph Watch Lite app.`,
      );
    for (const e of errors) lines.push(`Could not list ${e.label}: ${e.error}`);
    if (sources.length && !errors.length) lines.push(`No plans on ${sources.map((s) => serverLabel(s.server, s.lite)).join(' or ')} yet.`);
    lines.push('Add .enforcer/graph.json with a graph_id to the workspace directory to open a plan without picking.');
    // inside Herdr, with nothing to list from, s opens the Lite pane and the picker looks again once Lite answers (lite-pane.mjs)
    if (!sources.length && ctx.inHerdr) {
      const { offerLite } = await import('./lite-pane.mjs');
      if (await offerLite(ctx, io, lines, { env, fetchImpl, call })) return pickPlan(ctx, { env, io, fetchImpl, sourcesImpl, listImpl, call });
      return { code: 1 };
    }
    return { code: await problem(io, lines) };
  }
  const row = await chooseRow(rows, { stdin: io.stdin || process.stdin, stdout: out, signals: io.signals || process, errors });
  if (!row) return { code: 0 };
  return { graph: row.id, server: row.server, lite: row.lite };
}
