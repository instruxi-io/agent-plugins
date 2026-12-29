// The whole layout in one action (`enforcer herdr action open-layout`, plan WP2.3): a tab with the plan on the left, the
// dispatcher top right and the worker log bottom right, built with Herdr's own calls.
//
//   plan       plugin pane open --entrypoint plan     --placement tab   --workspace <this one>
//   dispatch   plugin pane open --entrypoint dispatch --placement split --target-pane <plan>       --direction right
//   workers    plugin pane open --entrypoint workers  --placement split --target-pane <dispatcher> --direction down
//
// (the flags each placement takes are the spike's, plan 5.4a item 3: a tab takes --workspace and nothing to split, a split
// takes the pane to split, none takes --cwd). The panes are halves: Herdr's split takes no size, so the plan has half the
// width, and the dispatcher and the log a half of the other half each (docs/herdr.md says how to change that).
//
//   - Which plan and which server are found BEFORE anything is opened, by the order every pane uses (resolve.mjs), or by the
//     picker, a popup that opens this layout when a plan is chosen. Every pane is then opened WITH them (--env of the graph,
//     the server's address or `lite`, and the workspace's directory: addresses, names and paths, never a key), so none of
//     them has to find them again. The panes are opened within a moment of each other, and a pane opened just after the plan
//     tab sees the plugin directory as the workspace's (context.mjs), which is why the directory is passed too.
//   - The bottom right is the workers' log (the `workers` pane: `dispatch tail <graph> --workers-only`), not the log pane's
//     `--workers`: the dispatcher pane above it already prints the dispatcher's own lines, and the same lines twice are noise.
//   - The new tab is brought into view with `tab focus` once it is built (`--focus` selects it on the server, but a client that is
//     attached keeps drawing the tab it had, seen on Herdr 0.9.5).
//   - Idempotent, and it fills in what is missing: a layout is open when the tab of a plan pane for the graph holds the
//     dispatcher and the worker log too, and then it is shown and nothing is opened. The plan pane is found as the layout's own
//     (remembered in the plugin's state directory, layout.<graph>.<workspace>.json: pane ids, no key) or by the status file the
//     plan pane keeps while it runs (a plan opened with the plan key, or the picker). A tab that has the plan pane but not the
//     dispatcher or the log (a plan tab on its own, or a dispatcher pane that has been closed) gets them opened beside it, so
//     the key brings the whole layout back and never says it is open when it is not. A dispatcher that already runs for the graph
//     is not a case for this file: the dispatcher pane follows it by itself (dispatch-pane.mjs).
//   - A step Herdr refuses (a split of a pane that is gone, a plugin that is not linked) undoes what was opened, last first,
//     and says so; it never leaves half a layout without saying.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OPEN_CWD_VAR, OPEN_THEN_VAR, openEnv, statusFilePath } from './context.mjs';
import {
  closePaneArgs,
  focusPaneArgs,
  focusTabArgs,
  herdr,
  herdrError,
  notifyArgs,
  openPane,
  openedPane,
  paneListArgs,
  paneOpenArgs,
  panesFrom,
} from './herdr.mjs';
import { paneById } from './manifest.mjs';
import { chooseGraph, resolveTarget } from './resolve.mjs';
import { startLiteHint } from './snippets.mjs';

/**
 * The layout, in the order it is opened. `of` is the step whose pane this one splits, and `direction` where it goes. The plan
 * tab keeps the focus (it is what a person works in); the splits are opened without taking it.
 */
export const LAYOUT = [
  { id: 'plan', name: 'plan', placement: 'tab', focus: true },
  { id: 'dispatch', name: 'dispatcher', placement: 'split', of: 'plan', direction: 'right', focus: false },
  { id: 'workers', name: 'worker log', placement: 'split', of: 'dispatch', direction: 'down', focus: false },
];

const safe = (x) => String(x).replace(/[^A-Za-z0-9._-]/g, '_');
const recordFile = (ctx, graph) => join(/** @type {string} */ (ctx.stateDir), `layout.${safe(graph)}.${safe(ctx.workspaceId)}.json`);

function readRecord(ctx, graph) {
  try {
    const j = JSON.parse(readFileSync(recordFile(ctx, graph), 'utf8'));
    return j && typeof j === 'object' && typeof j.plan?.pane_id === 'string' ? j : null;
  } catch {
    return null;
  }
}

function writeRecord(ctx, graph, opened) {
  if (!ctx.stateDir || !ctx.workspaceId) return false;
  try {
    mkdirSync(ctx.stateDir, { recursive: true });
    const f = recordFile(ctx, graph);
    const tmp = `${f}.${process.pid}.tmp`;
    const pick = (p) => (p ? { pane_id: p.pane_id, terminal_id: p.terminal_id } : undefined);
    const body = {
      graph,
      workspace_id: ctx.workspaceId,
      tab_id: opened.plan?.tab_id ?? null,
      plan: pick(opened.plan),
      dispatch: pick(opened.dispatch),
      workers: pick(opened.workers),
      at: new Date().toISOString(),
    };
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, f);
    return true;
  } catch {
    return false;
  }
}

function removeRecord(ctx, graph) {
  try {
    if (ctx.stateDir && ctx.workspaceId) rmSync(recordFile(ctx, graph), { force: true });
  } catch {}
}

/**
 * The plan pane for `graph` that is open in this workspace, or null:
 *   {pane_id, terminal_id, tab_id, from, dispatch, workers}
 * `from` is 'layout' (one this action opened, still open: the same pane id AND terminal, as a pane id may come round again
 * after Herdr restarts) or 'plan pane' (the plan action or the picker opened it: a pane called Plan with a status file for
 * the graph, which the plan pane keeps while it runs and removes when it ends). `dispatch` and `workers` are the panes of the
 * plan pane's own tab that are the dispatcher and the worker log (by their titles; the log pane counts as a worker log),
 * or null: the layout is open only when both are there. Null too when Herdr cannot say which panes there are.
 */
export async function findOpenPlan(ctx, graph, { call = herdr } = {}) {
  if (!ctx.workspaceId || !ctx.stateDir) return null;
  const r = await call(ctx, paneListArgs(ctx.workspaceId));
  if (!r.ok) return null;
  const panes = panesFrom(r.out).filter((p) => !p.workspace_id || p.workspace_id === ctx.workspaceId);
  /** The plan pane's tab and what else is in it. */
  const found = (p, from) => {
    const tab = p.tab_id ?? null;
    const inTab = (...ids) => {
      const titles = ids.map((id) => paneById(id)?.title);
      return (tab && panes.find((x) => x.pane_id !== p.pane_id && x.tab_id === tab && titles.includes(x.label))) || null;
    };
    return { pane_id: p.pane_id, terminal_id: p.terminal_id ?? null, tab_id: tab, from, dispatch: inTab('dispatch'), workers: inTab('workers', 'log') };
  };
  const rec = readRecord(ctx, graph);
  if (rec) {
    const p = panes.find((x) => x.pane_id === rec.plan.pane_id && (!rec.plan.terminal_id || x.terminal_id === rec.plan.terminal_id));
    if (p) return found(p, 'layout');
    removeRecord(ctx, graph); // that layout was closed
  }
  const title = paneById('plan')?.title;
  for (const p of panes)
    if (p.label === title && existsSync(/** @type {string} */ (statusFilePath({ stateDir: ctx.stateDir, paneId: p.pane_id }, graph))))
      return found(p, 'plan pane');
  return null;
}

/**
 * Open the layout for `target` ({graph, server, lite}, found already), or what is missing of it, or show it. Resolves
 *   {ok: true, existing: false, panes: {plan, dispatch, workers}, tab}   opened, a new tab
 *   {ok: true, existing: false, panes, tab, added: [step ids]}            a plan pane was open, and these were opened beside it
 *   {ok: true, existing: true, pane, tab}                                  open already, all three: its plan pane was shown
 *   {ok: false, error, step, undone: [pane ids closed again], stuck: [pane ids that could not be closed], kept}
 * A pane is {pane_id, tab_id, terminal_id, workspace_id}. `kept` is the plan pane that was open before and still is. Never throws.
 */
export async function openLayout(ctx, target, { call = herdr } = {}) {
  const found = await findOpenPlan(ctx, target.graph, { call });
  /** @type {Record<string, any>} */
  const opened = {};
  if (found) {
    opened.plan = { pane_id: found.pane_id, tab_id: found.tab_id, terminal_id: found.terminal_id, workspace_id: ctx.workspaceId };
    if (found.dispatch) opened.dispatch = found.dispatch;
    if (found.workers) opened.workers = found.workers;
  }
  // the layout's own worker log, when its dispatcher was closed, has the whole right side now: once the dispatcher is open again it is closed and
  // opened below it, so the tab ends as the picture says (when Herdr will not close it, it stays where it is)
  const stale = found && !found.dispatch && found.workers?.label === paneById('workers')?.title ? found.workers : null;
  if (stale) delete opened.workers;
  const missing = LAYOUT.filter((step) => !opened[step.id]);
  if (found && !missing.length) {
    // the tab comes into view (what a client draws), then the plan pane has the keys; showing either is enough
    const tab = found.tab_id ? await call(ctx, focusTabArgs(found.tab_id)) : null;
    const r = await call(ctx, focusPaneArgs(found.pane_id));
    if (r.ok || tab?.ok) return { ok: true, existing: true, pane: found.pane_id, tab: found.tab_id };
    return {
      ok: false,
      error: `the plan pane ${found.pane_id} is open already, but Herdr would not show it: ${herdrError(r)}`,
      step: null,
      undone: [],
      stuck: [],
      kept: found.pane_id,
    };
  }
  const env = { ...openEnv(target), ...(ctx.workspaceCwd ? { [OPEN_CWD_VAR]: ctx.workspaceCwd } : {}) };
  /** @type {string[]} */
  const order = [];
  const added = [];
  let reclosed = null;
  let failed = null;
  for (const step of missing) {
    if (step.id === 'workers' && stale) {
      if ((await call(ctx, closePaneArgs(stale.pane_id))).ok) reclosed = stale.pane_id;
      else {
        opened.workers = stale;
        continue;
      }
    }
    const of = step.of ? opened[step.of] : null;
    const args = paneOpenArgs(ctx, step.id, {
      placement: step.placement,
      env: { ...env, ...step.env },
      focus: step.focus,
      ...(of ? { target: of.pane_id, direction: step.direction } : {}),
    });
    const r = args ? await call(ctx, args) : { ok: false, out: '', err: 'Herdr gave this action no workspace to open a tab in' };
    const pane = r.ok ? openedPane(r.out) : null;
    if (!pane) {
      failed = { step, error: r.ok ? 'Herdr did not say which pane it opened' : herdrError(r) };
      break;
    }
    opened[step.id] = pane;
    order.push(pane.pane_id);
    added.push(step.id);
    // remembered as soon as there is a plan pane: a second press of the key a moment later finds it
    if (step.id === 'plan') writeRecord(ctx, target.graph, opened);
  }
  if (!failed) {
    writeRecord(ctx, target.graph, opened);
    if (found) {
      // the plan's tab comes into view, and its plan pane has the keys, as when it is shown; neither failing undoes the splits
      if (found.tab_id) await call(ctx, focusTabArgs(found.tab_id));
      await call(ctx, focusPaneArgs(found.pane_id));
      return { ok: true, existing: false, panes: /** @type {any} */ (opened), tab: found.tab_id, added };
    }
    // `--focus` makes the new tab the active one on the server, but a client that is attached keeps drawing the tab it had
    // (seen on Herdr 0.9.5): bringing it into view is its own call, and its failure leaves the layout open and no worse
    if (opened.plan.tab_id) await call(ctx, focusTabArgs(opened.plan.tab_id));
    return { ok: true, existing: false, panes: /** @type {any} */ (opened), tab: opened.plan.tab_id };
  }
  // undo, last first: only what was opened here. A plan pane that was open before stays; a plan pane this opened is a tab's
  // only pane at that point, and closing it closes the tab
  const undone = [];
  const stuck = [];
  let why = '';
  for (const id of order.reverse()) {
    const r = await call(ctx, closePaneArgs(id));
    if (r.ok) undone.push(id);
    else {
      stuck.push(id);
      why = herdrError(r);
    }
  }
  // the record names the plan pane, so it stays while that pane does: a second try shows the plan pane (or fills it in) and
  // does not pile up another layout
  if (!found && !stuck.includes(opened.plan?.pane_id)) removeRecord(ctx, target.graph);
  return {
    ok: false,
    error: failed.error,
    step: failed.step.id,
    undone,
    stuck,
    ...(found ? { kept: found.pane_id } : {}),
    ...(reclosed ? { reclosed } : {}),
    ...(why ? { closeError: why } : {}),
  };
}

const WHERE = { dispatch: 'the dispatcher top right', workers: 'the worker log bottom right' };

/** What to tell the person about an openLayout answer, as lines. */
export function layoutLines(graph, r) {
  if (r.ok && r.existing) return [`The layout for ${graph} is open already: showing its plan pane (${r.pane}).`];
  if (r.ok && r.added)
    return [
      `The plan for ${graph} was open in tab ${r.tab} (${r.panes.plan.pane_id}) without all of the layout: opened beside it ${r.added.map((id) => `${WHERE[id]} (${r.panes[id].pane_id})`).join(' and ')}.`,
    ];
  if (r.ok)
    return [
      `Opened the layout for ${graph} in tab ${r.tab}: the plan on the left (${r.panes.plan.pane_id}), the dispatcher top right (${r.panes.dispatch.pane_id}), the worker log bottom right (${r.panes.workers.pane_id}).`,
    ];
  const name = LAYOUT.find((s) => s.id === r.step)?.name;
  const lines = [`The layout for ${graph} did not open${name ? `: Herdr would not open the ${name} pane` : ''} (${r.error}).`];
  if (r.stuck?.length) {
    lines.push(`It could not close ${r.stuck.join(', ')} again (${r.closeError}): close ${r.stuck.length === 1 ? 'that pane' : 'those panes'} by hand.`);
    if (r.undone.length) lines.push(`It closed ${r.undone.join(', ')}.`);
  } else if (r.undone?.length) lines.push(`It closed what it had opened (${r.undone.join(', ')}), so nothing is left half open.`);
  else if (r.step) lines.push('Nothing was opened.');
  if (r.reclosed) lines.push(`The worker log it had closed to open it again (${r.reclosed}) is gone: press the key again to get it back.`);
  if (r.kept) lines.push(`The plan pane (${r.kept}) is open as it was.`);
  return lines;
}

/**
 * `enforcer herdr action open-layout`: the plan and server first (the order every pane uses, else the picker, which opens the
 * layout once a plan is chosen), then the layout. An action has no terminal and its output goes to Herdr's plugin log, so a
 * failure is also a Herdr notification (best effort). Returns the exit code.
 */
export async function layoutAction(ctx, { env = process.env, out = (s) => process.stdout.write(s), call = herdr, fetchImpl = globalThis.fetch } = {}) {
  const say = (lines) => out(`${lines.join('\n')}\n`);
  const fail = async (lines) => {
    say(lines);
    await call(ctx, notifyArgs('Graph Watch: the layout did not open', lines.join(' ')));
    return 1;
  };
  const choice = chooseGraph(ctx, { env });
  if (!choice) {
    const r = await openPane(ctx, 'pick', { env: { [OPEN_THEN_VAR]: 'layout' } }, { call });
    if (!r.ok) return fail([`No plan is set for this workspace and the picker did not open: ${herdrError(r)}`]);
    say(['No plan is set for this workspace yet: pick one in the window that opened, and the layout opens with it.']);
    return 0;
  }
  const t = await resolveTarget(ctx, choice, { env, fetchImpl });
  if (t.error || !t.server)
    return fail([
      `Graph Watch cannot reach the server for graph ${t.graph}: ${t.error || 'no server resolved'}. Nothing was opened.`,
      t.lite || choice.lite
        ? `Start Graph Watch Lite with ${startLiteHint()}, the Graph Watch Lite app or \`gwlite serve\`, and try again.`
        : `Run: enforcer where ${t.graph}`,
    ]);
  const r = await openLayout(ctx, { graph: t.graph, server: t.server, lite: t.lite }, { call });
  if (r.ok) {
    say(layoutLines(t.graph, r));
    return 0;
  }
  return fail(layoutLines(t.graph, r));
}
