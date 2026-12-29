// The plugin's actions (`enforcer herdr action <name>`, plan WP1.2): one per pane, which opens it with the flags its
// placement takes (herdr.mjs paneOpenArgs: split and zoomed --target-pane, the pane the action ran from or the context's
// focused pane; tab --workspace; overlay and popup neither; never --cwd), and `status`, one Herdr notification with the
// plan's counts, `stop` and `stop-now` for the plan's dispatcher, `start-lite`, which opens the Graph Watch Lite pane or shows
// the one that is open (lite-pane.mjs), and `open-layout`, which opens the plan, the dispatcher and
// the worker log together (layout.mjs). An action has no pane of its own and its output goes to Herdr's plugin log, so it prints one line and
// exits. The pane it opens finds the graph itself (resolve.mjs).
import { BASE_URL_VAR } from '../config.mjs';
import { herdr, notifyArgs, openPane, shownFrom } from './herdr.mjs';
import { ACTIONS, paneForAction } from './manifest.mjs';
import { chooseGraph, resolveTarget } from './resolve.mjs';

const STATUS_TIMEOUT_MS = 20000;

/** The notification's body for `dispatch status --json`'s answer: "2 need you, 1 running, 1 of 8 done". */
export function statusBody(st) {
  const n = Number(st?.nodes?.needs_you) || 0;
  const running = Array.isArray(st?.workers) ? st.workers.length : 0;
  return `${n} need${n === 1 ? 's' : ''} you, ${running} running, ${Number(st?.nodes?.done) || 0} of ${Number(st?.nodes?.total) || 0} done`;
}

/**
 * The counts `enforcer dispatch status <graph> --json` prints, read in this process (src/dispatch-command.mjs statusJson)
 * with the server and key resolved for the workspace held in a copy of the environment.
 */
async function statusOf(target, env) {
  const e = { ...env };
  delete e.GRAPH_ID;
  const { applyServer } = await import('../where.mjs');
  await applyServer(target.res, e);
  if (!e[BASE_URL_VAR]) e[BASE_URL_VAR] = target.server;
  const { statusJson } = await import('../dispatch-command.mjs');
  return Promise.race([
    statusJson(target.graph, e),
    new Promise((_, reject) =>
      /** @type {any} */ (setTimeout)(
        () => reject(new Error(`no answer from ${target.server} within ${STATUS_TIMEOUT_MS / 1000} s`)),
        STATUS_TIMEOUT_MS,
      ).unref(),
    ),
  ]);
}

/** `enforcer herdr action status`: one notification. Best effort: Herdr may have notifications turned off. */
export async function statusAction(
  ctx,
  { env = process.env, out = (s) => process.stdout.write(s), call = herdr, fetchImpl = globalThis.fetch, statusImpl = statusOf } = {},
) {
  let title = 'Graph Watch';
  let body;
  const choice = chooseGraph(ctx, { env });
  if (!choice) body = 'No plan for this workspace yet: use "Graph Watch: pick a plan".';
  else {
    const t = await resolveTarget(ctx, choice, { env, fetchImpl });
    title = `Graph Watch: ${t.graph}`;
    if (t.error || !t.server) body = `Cannot reach the server: ${t.error || 'none resolved'}`;
    else {
      try {
        body = statusBody(await statusImpl(t, env));
      } catch (e) {
        body = `Could not read the plan: ${/** @type {Error} */ (e).message}`;
      }
    }
  }
  const r = await call(ctx, notifyArgs(title, body));
  const s = r.ok ? shownFrom(r.out) : null;
  out(
    `${title}: ${body}${r.ok ? (s && !s.shown ? ` (not shown: ${s.reason || 'notifications are off'})` : '') : ` (herdr: ${(r.err || '').trim() || 'no answer'})`}\n`,
  );
  return 0;
}

/**
 * `enforcer herdr action stop` and `stop-now`: the plan's dispatcher on this machine (the one in a dispatcher pane, or a
 * background one) is asked to drain (the stop file: running workers finish, no new ones start) or to stop now (SIGTERM:
 * every worker is stopped and its step given back). Does not wait: the dispatcher pane shows the stop as it happens.
 */
export async function stopAction(ctx, { now = false, env = process.env, out = (s) => process.stdout.write(s), fetchImpl = globalThis.fetch } = {}) {
  const choice = chooseGraph(ctx, { env });
  if (!choice) {
    out('No plan for this workspace yet: use "Graph Watch: pick a plan".\n');
    return 1;
  }
  const t = await resolveTarget(ctx, choice, { env, fetchImpl });
  if (!t.server) {
    out(`Cannot tell which server graph ${t.graph} is on: ${t.error || 'none resolved'}\n`);
    return 1;
  }
  // the dispatcher's state dir is named by graph and server: an address, no key
  const e = { ...env };
  delete e.GRAPH_ID;
  e[BASE_URL_VAR] = t.server;
  const { requestStop } = await import('../dispatch-command.mjs');
  const r = requestStop(t.graph, e, { now });
  out(r.text);
  return r.pid ? 0 : 1;
}

/** `enforcer herdr action <name>`. */
export async function actionMain(name, ctx, { env = process.env, out = (s) => process.stdout.write(s), call = herdr } = {}) {
  if (name === 'status') return statusAction(ctx, { env, out, call });
  if (name === 'stop' || name === 'stop-now') return stopAction(ctx, { now: name === 'stop-now', env, out });
  if (name === 'open-layout') {
    if (!ctx.inHerdr) {
      out(`${name} opens Herdr panes: run it from Herdr (HERDR_ENV=1 and HERDR_BIN_PATH are not set here)\n`);
      return 2;
    }
    return (await import('./layout.mjs')).layoutAction(ctx, { env, out, call });
  }
  if (name === 'start-lite') {
    if (!ctx.inHerdr) {
      out(`${name} opens a Herdr pane: run it from Herdr (HERDR_ENV=1 and HERDR_BIN_PATH are not set here)\n`);
      return 2;
    }
    // opened once: pressed again it shows the Lite pane that is open (lite-pane.mjs)
    return (await import('./lite-pane.mjs')).startLiteAction(ctx, { out, call });
  }
  const pane = paneForAction(name);
  if (!pane) {
    out(`unknown action ${name}; the actions are: ${ACTIONS.map((a) => a.id).join(', ')}\n`);
    return 2;
  }
  if (!ctx.inHerdr) {
    out(`${name} opens a Herdr pane: run it from Herdr (HERDR_ENV=1 and HERDR_BIN_PATH are not set here)\n`);
    return 2;
  }
  const r = await openPane(ctx, pane.id, {}, { call });
  out(r.ok ? `opened ${pane.id} (${pane.placement})\n` : `could not open ${pane.id}: ${(r.err || '').trim() || 'no answer from herdr'}\n`);
  return r.ok ? 0 : 1;
}
