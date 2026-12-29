// The two pieces of Herdr config `enforcer herdr install` prints for the person to paste. Nothing here is ever written to
// their config (plan WP1.3): Herdr's config is theirs, and a snippet they paste is one they read.
//
// Keys. Herdr runs an installed plugin's action from a `[[keys.command]]` of type plugin_action, whose `command` is the
// qualified action id (<plugin id>.<action id>). The keys are `prefix+alt+<letter>`: none of Herdr's default keys uses
// alt (its docs' own example for a custom command is prefix+alt+g), and each letter is the action's initial
// (p plan, n needs you, l log, o the whole layout, g pick a graph, s status, d dispatcher, x stop, k stop now, and r for
// run Lite: its own initial, l, is the log's). Herdr's own alt keys are prefix+alt+1..9 (focus_agent), digits only. Alt reaches Herdr only when the terminal sends it as Escape plus
// the letter, which is why the print says to change them freely.
//
// Sidebar. A sidebar row shows a `$token` only when the person's config lists it ([ui.sidebar.agents].rows and
// [ui.sidebar.spaces].rows; plan 5.4a item 8). The glue reports one token, `needs` ("4 need you"), from the plan pane for
// that pane and for its workspace (herdr.mjs tokenArgs, panes.mjs startReporter), and nothing while no plan needs a person. The
// layouts printed are Herdr's own defaults (configuration docs, "Sidebar row layouts") with `$needs` added (on a row of
// its own under the agent's name in the Agents list, which is 26 columns wide by default: "graphwatch · 4 need you" would
// be cut), so pasting them changes nothing else about the sidebar. A row none of whose tokens has a value is not drawn.
import { NEEDS_TOKEN } from './herdr.mjs';
import { ACTIONS, PLUGIN_ID } from './manifest.mjs';

/** The key for each action, as Herdr spells it. */
export const ACTION_KEYS = {
  'open-plan': 'prefix+alt+p',
  'open-needs-you': 'prefix+alt+n',
  'open-log': 'prefix+alt+l',
  'open-layout': 'prefix+alt+o',
  pick: 'prefix+alt+g',
  status: 'prefix+alt+s',
  dispatch: 'prefix+alt+d',
  stop: 'prefix+alt+x',
  'stop-now': 'prefix+alt+k',
  'start-lite': 'prefix+alt+r',
};

const DESCRIPTIONS = {
  'open-plan': 'Graph Watch: plan',
  'open-needs-you': 'Graph Watch: needs you',
  'open-log': 'Graph Watch: log',
  'open-layout': 'Graph Watch: plan, dispatcher and log',
  pick: 'Graph Watch: pick a plan',
  status: 'Graph Watch: status',
  dispatch: 'Graph Watch: run the dispatcher',
  stop: 'Graph Watch: stop the dispatcher (drain)',
  'stop-now': 'Graph Watch: stop the dispatcher now',
  'start-lite': 'Graph Watch: start Lite',
};

/** The id Herdr's keys take for an action of this plugin. */
export const qualified = (actionId) => `${PLUGIN_ID}.${actionId}`;

/**
 * How to start Graph Watch Lite from Herdr, for the messages that say it is not running: the action (lite-pane.mjs), its
 * key from the snippet, and the command that runs it without the key.
 */
export const startLiteHint = () =>
  `"Graph Watch: start Lite" in Herdr (prefix, Alt+${ACTION_KEYS['start-lite'].slice(-1)}, or \`herdr plugin action invoke ${qualified('start-lite')}\`)`;

/** The [[keys.command]] blocks, one per manifest action. */
export function keysSnippet() {
  return ACTIONS.map((a) => {
    const key = ACTION_KEYS[a.id];
    return `[[keys.command]]\nkey = "${key}"\ntype = "plugin_action"\ncommand = "${qualified(a.id)}"\ndescription = "${DESCRIPTIONS[a.id] || a.title}"\n`;
  }).join('\n');
}

/** Herdr's default sidebar layouts with the `$needs` token added. */
export function sidebarSnippet() {
  return `[ui.sidebar.agents]
rows = [
  ["state_icon", "machine", "workspace", "tab"],
  ["agent"],
  ["$${NEEDS_TOKEN}"],
]

[ui.sidebar.spaces]
rows = [
  ["state_icon", "workspace", "$${NEEDS_TOKEN}"],
  ["branch", "git_status"],
]
`;
}
