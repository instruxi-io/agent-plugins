// The Herdr plugin manifest, described once here (plan WP1.2). `npm run gen:herdr` writes it to herdr-plugin.toml at the
// package root, which is the directory `herdr plugin link <package directory>` takes; test/herdr/manifest.test.mjs fails
// when the committed file differs from what this writes, and the bump script (scripts/release.mjs) sets its version.
//
// What the spike on Herdr 0.9.5 showed (plan section 5.4a) and this follows:
//   - commands run with the plugin directory as their working directory, so they are relative to it, and nothing that
//     opens a pane passes --cwd (a relative command then fails and the pane closes);
//   - the plan pane is a tab: a split is about half the width, too narrow for the full layouts; needs-you and the picker
//     are popups, the log a split;
//   - min_herdr_version is required and enforced at link time; 0.9.5 is what the spike ran (lower is untested);
//   - linux and macos only: the viewer's live view needs stty;
//   - the lite pane runs Graph Watch Lite's core (`gwlite serve`) for a person who has not started the app, in a tab.
// One action per pane but the workers' (keys bind to actions, not to panes), plus `open-layout` (all of the plan, dispatcher and log panes in
// one tab: src/herdr/layout.mjs), `status`, `stop` and `stop-now`.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../is-main.mjs';

export const PLUGIN_ID = 'instruxi.graphwatch';
export const MIN_HERDR_VERSION = '0.9.5';
export const MANIFEST_FILE = 'herdr-plugin.toml';
/** The package root: the plugin directory Herdr runs the commands from. */
export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const cli = (...words) => ['node', 'bin/enforcer', 'herdr', ...words];

/**
 * The panes: id, title, placement, and for a popup its size. `action` is the id of the action that opens it (none for a pane
 * only `open-layout` opens).
 * @type {{id: string, title: string, placement: 'tab'|'popup'|'split'|'zoomed'|'overlay', width?: string, height?: string, action?: string, actionTitle?: string}[]}
 */
export const PANES = [
  { id: 'plan', title: 'Plan', placement: 'tab', action: 'open-plan', actionTitle: 'Graph Watch: open the plan' },
  {
    id: 'needs-you',
    title: 'Needs you',
    placement: 'popup',
    width: '80%',
    height: '70%',
    action: 'open-needs-you',
    actionTitle: 'Graph Watch: what needs you',
  },
  { id: 'log', title: 'Dispatcher and workers', placement: 'split', action: 'open-log', actionTitle: 'Graph Watch: dispatcher and worker log' },
  { id: 'pick', title: 'Pick a plan', placement: 'popup', width: '80%', height: '70%', action: 'pick', actionTitle: 'Graph Watch: pick a plan' },
  // the dispatcher runs in this pane, in the foreground (plan decision 9); a split of the pane the action ran from
  { id: 'dispatch', title: 'Dispatcher', placement: 'split', action: 'dispatch', actionTitle: 'Graph Watch: run the dispatcher here' },
  // the workers' lines without the dispatcher's own, for beside the dispatcher pane: opened by `open-layout` (layout.mjs), which
  // is its action, and not by a key of its own. Its own title, as the log's would say "Dispatcher and workers" over lines of the workers
  { id: 'workers', title: 'Workers', placement: 'split' },
  // Graph Watch Lite's core, started here or followed when it runs already (lite-pane.mjs): a service, not something to watch
  // all day, so a tab of its own. Its action opens it once: pressed again it shows the one that is open
  { id: 'lite', title: 'Graph Watch Lite', placement: 'tab', action: 'start-lite', actionTitle: 'Graph Watch: start Lite' },
];

/**
 * The actions: one per pane, `open-layout` (a tab with the plan on the left, the dispatcher top right and the worker log
 * bottom right), `status` (one notification with the plan's counts), and `stop` and `stop-now` for the plan's dispatcher on
 * this machine (drain, as `enforcer dispatch stop`; or stop now and give the steps back).
 */
export const ACTIONS = [
  ...PANES.filter((p) => p.action).map((p) => ({
    id: /** @type {string} */ (p.action),
    title: /** @type {string} */ (p.actionTitle),
    command: cli('action', /** @type {string} */ (p.action)),
  })),
  { id: 'open-layout', title: 'Graph Watch: open the plan, dispatcher and log together', command: cli('action', 'open-layout') },
  { id: 'status', title: 'Graph Watch: status of the plan', command: cli('action', 'status') },
  { id: 'stop', title: 'Graph Watch: stop the dispatcher (running workers finish)', command: cli('action', 'stop') },
  { id: 'stop-now', title: 'Graph Watch: stop the dispatcher now (steps given back)', command: cli('action', 'stop-now') },
];

/** The pane whose action this is, or null. */
export const paneForAction = (action) => PANES.find((p) => p.action && p.action === action) || null;
/** A pane by id, or null. */
export const paneById = (id) => PANES.find((p) => p.id === id) || null;

/** The package version, from package.json next to this file's package root. */
export function packageVersion(root = PACKAGE_ROOT) {
  return String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
}

/** The manifest as an object, in the order it is written. */
export function manifest(version = packageVersion()) {
  return {
    id: PLUGIN_ID,
    name: 'Graph Watch',
    version,
    min_herdr_version: MIN_HERDR_VERSION,
    description: 'See and steer an Enforcer plan, hosted or Graph Watch Lite',
    platforms: ['linux', 'macos'],
    panes: PANES.map((p) => ({
      id: p.id,
      title: p.title,
      placement: p.placement,
      ...(p.width ? { width: p.width } : {}),
      ...(p.height ? { height: p.height } : {}),
      command: cli('pane', p.id),
    })),
    actions: ACTIONS.map((a) => ({ id: a.id, title: a.title, contexts: ['workspace'], command: a.command })),
  };
}

// TOML basic strings: a backslash, a quote and control characters escaped
const str = (s) =>
  `"${String(s).replace(/[\\"\u0000-\u001f\u007f]/g, (c) => (c === '\\' ? '\\\\' : c === '"' ? '\\"' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))}"`;
const val = (v) => (Array.isArray(v) ? `[${v.map(val).join(', ')}]` : str(v));
const table = (o) =>
  Object.entries(o)
    .map(([k, v]) => `${k} = ${val(v)}`)
    .join('\n');

/** The manifest as TOML, as herdr-plugin.toml holds it. */
export function toToml(m = manifest()) {
  const { panes, actions, ...top } = m;
  const head = `# Generated by src/herdr/manifest.mjs (npm run gen:herdr). Do not edit: a test fails when this differs.\n`;
  const blocks = [table(top), ...panes.map((p) => `[[panes]]\n${table(p)}`), ...actions.map((a) => `[[actions]]\n${table(a)}`)];
  return `${head}${blocks.join('\n\n')}\n`;
}

/** The manifest file's path in a package root. */
export const manifestPath = (root = PACKAGE_ROOT) => join(root, MANIFEST_FILE);

/** Write herdr-plugin.toml for the package's version. Returns its path. */
export function writeManifest(root = PACKAGE_ROOT) {
  const f = manifestPath(root);
  writeFileSync(f, toToml(manifest(packageVersion(root))));
  return f;
}

if (isMain(import.meta.url)) {
  process.stdout.write(`wrote ${writeManifest()}\n`);
}
