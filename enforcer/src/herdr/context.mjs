// What Herdr tells a plugin command about where it runs (plan 5.4a and Appendix C, seen on Herdr 0.9.5): the HERDR_*
// variables and HERDR_PLUGIN_CONTEXT_JSON. The workspace's directory is the context's `workspace_cwd`: the command's own
// working directory is the plugin directory, never the workspace's.
//
// Context JSON fields seen for an action and for a pane (same shape): workspace_id, workspace_label, workspace_cwd,
// tab_id, tab_label, focused_pane_id, focused_pane_cwd, focused_pane_status, invocation_source, correlation_id.
// A popup is not a Herdr pane: its process gets no HERDR_PANE_ID (the tiled pane under it is the context's focused pane).
//
// Seen while building the plugin (Herdr 0.9.5): workspace_cwd follows the FOCUSED pane's working directory. A pane whose
// process runs in the plugin directory (every plugin pane starts there) turns the workspace's directory into the plugin
// directory as soon as it is focused. So a pane command moves to the workspace's directory once it knows it
// (src/herdr/index.mjs), and a workspace_cwd that is the plugin directory says nothing about the workspace and is
// dropped here.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The file a dispatcher running in a Herdr pane writes in its state directory (plan WP2.2): {pane_id, pid}. While it
 * names a live process, that pane reports the plan to the sidebar and the plan pane does not. */
export const DISPATCHER_PANE_FILE = 'herdr-pane.json';

/** Values a pane is opened with (`herdr plugin pane open --env NAME=value`): which graph, which server. Never a key. */
export const OPEN_GRAPH_VAR = 'ENFORCER_HERDR_GRAPH';
export const OPEN_BASE_VAR = 'ENFORCER_HERDR_BASE';
export const OPEN_LITE_VAR = 'ENFORCER_HERDR_LITE';
/** The workspace's directory, for a pane opened by the layout action (see herdrContext). A path, never a key. */
export const OPEN_CWD_VAR = 'ENFORCER_HERDR_CWD';
/** `layout`: the picker, once a plan is chosen, opens the whole layout and not only the plan pane. */
export const OPEN_THEN_VAR = 'ENFORCER_HERDR_THEN';

/**
 * The values to open a pane with for a plan: its graph, and its server as the Lite app (found again by the pane) or as
 * an address. {NAME: value}; never a key.
 */
export function openEnv({ graph, server = null, lite = false }) {
  return { [OPEN_GRAPH_VAR]: graph, ...(lite ? { [OPEN_LITE_VAR]: '1' } : server ? { [OPEN_BASE_VAR]: server } : {}) };
}

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const s = (x) => (typeof x === 'string' && x ? x : null);

/** HERDR_PLUGIN_CONTEXT_JSON parsed, or {} when it is absent or not a JSON object. */
export function contextJson(env = process.env) {
  try {
    const j = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON || '');
    return isObj(j) ? j : {};
  } catch {
    return {};
  }
}

const same = (a, b) => {
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return !!a && !!b && real(a) === real(b);
};

/**
 * Where this command runs:
 *   {inHerdr, bin, pluginId, root, stateDir, configDir, paneId, tabId, workspaceId, workspaceCwd, workspaceLabel,
 *    focusedPaneId, entrypoint, action, json}
 * `inHerdr` is HERDR_ENV=1 with a Herdr binary to call: nothing Herdr-specific is done otherwise (plan 5.6).
 */
export function herdrContext(env = process.env) {
  const j = contextJson(env);
  const inHerdr = env.HERDR_ENV === '1' && !!s(env.HERDR_BIN_PATH);
  const root = s(env.HERDR_PLUGIN_ROOT);
  const cwd = s(j.workspace_cwd);
  // a pane the layout action opened is told the workspace's directory: it is opened right after the plan tab, whose process
  // is still in the plugin directory then, and Herdr would call that the workspace's directory (seen on Herdr 0.9.5)
  const given = s(env[OPEN_CWD_VAR]);
  return {
    inHerdr,
    bin: s(env.HERDR_BIN_PATH),
    pluginId: s(env.HERDR_PLUGIN_ID),
    root,
    stateDir: s(env.HERDR_PLUGIN_STATE_DIR),
    configDir: s(env.HERDR_PLUGIN_CONFIG_DIR),
    paneId: s(env.HERDR_PANE_ID),
    tabId: s(env.HERDR_TAB_ID) || s(j.tab_id),
    workspaceId: s(env.HERDR_WORKSPACE_ID) || s(j.workspace_id),
    workspaceCwd: given || (cwd && !same(cwd, root) ? cwd : null),
    workspaceLabel: s(j.workspace_label),
    focusedPaneId: s(j.focused_pane_id),
    entrypoint: s(env.HERDR_PLUGIN_ENTRYPOINT_ID),
    action: s(env.HERDR_PLUGIN_ACTION_ID),
    json: j,
  };
}

/**
 * Where Herdr keeps the plugin's state directory, for a command that is not one of the plugin's own and so has no
 * HERDR_PLUGIN_STATE_DIR (the doctor, run from a shell): $XDG_STATE_HOME/herdr/plugins/<id>, which is what Herdr 0.9.5
 * gave a plugin on Linux (plan Appendix C; the default of XDG_STATE_HOME is ~/.local/state). Not seen on macOS: there
 * this may name a directory that is not there, and what is kept in it (the plan picked for a workspace) is then not found.
 */
export function pluginStateDir(pluginId, env = process.env) {
  const own = s(env.HERDR_PLUGIN_STATE_DIR);
  if (own) return own;
  const home = s(env.HOME) || s(env.USERPROFILE) || homedir();
  const base = s(env.XDG_STATE_HOME) || join(home, '.local', 'state');
  return join(base, 'herdr', 'plugins', pluginId);
}

/**
 * The status file graphwatch writes for `graph` from the plan pane `ctx` is in, in the plugin's state directory, or null
 * outside Herdr. One file per viewer: two plan panes on one graph (open-plan twice, or pick and then open-plan) must not
 * share one, or the first to close would write `stopped` into the file the other still reports from, and the second's
 * start would delete the file the first is writing. A pane with no pane id of its own is named by its process.
 */
export function statusFilePath(ctx, graph) {
  if (!ctx.stateDir) return null;
  const safe = (x) => String(x).replace(/[^A-Za-z0-9._-]/g, '_');
  return join(ctx.stateDir, `${safe(graph)}.${safe(ctx.paneId || `pid${process.pid}`)}.json`);
}
