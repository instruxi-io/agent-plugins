// The Herdr plugin manifest: the committed herdr-plugin.toml is what src/herdr/manifest.mjs writes (npm run gen:herdr),
// and it says what the spike on Herdr 0.9.5 showed it must (plan 5.4a).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ACTIONS, MIN_HERDR_VERSION, PANES, PLUGIN_ID, manifest, manifestPath, packageVersion, paneForAction, toToml } from '../../src/herdr/manifest.mjs';

test('the committed herdr-plugin.toml is what npm run gen:herdr writes', () => {
  const committed = readFileSync(manifestPath(), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(committed, toToml(manifest(packageVersion())), 'herdr-plugin.toml is stale: run `npm run gen:herdr` in enforcer/ and commit it');
});

test('the manifest carries the package version, the id, the Herdr version the spike ran and linux and macos only', () => {
  const m = manifest();
  assert.equal(m.id, PLUGIN_ID);
  assert.equal(m.id, 'instruxi.graphwatch');
  assert.equal(m.version, JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
  assert.equal(m.min_herdr_version, '0.9.5');
  assert.equal(MIN_HERDR_VERSION, '0.9.5');
  assert.deepEqual(m.platforms, ['linux', 'macos']);
});

test('placements: the plan is a tab, needs-you and the picker popups, the log, the workers and the dispatcher splits', () => {
  const by = Object.fromEntries(manifest().panes.map((p) => [p.id, p]));
  assert.deepEqual(Object.keys(by).sort(), ['dispatch', 'lite', 'log', 'needs-you', 'pick', 'plan', 'workers']);
  assert.equal(by.lite.placement, 'tab', 'Graph Watch Lite is a service: a tab of its own, not a split to watch');
  assert.equal(by.lite.title, 'Graph Watch Lite');
  assert.equal(by.dispatch.placement, 'split');
  assert.equal(by.workers.placement, 'split');
  assert.equal(by.workers.title, 'Workers', 'its own title: the log pane would say Dispatcher and workers over the workers alone');
  assert.equal(by.plan.placement, 'tab');
  assert.equal(by['needs-you'].placement, 'popup');
  assert.equal(by.pick.placement, 'popup');
  assert.equal(by.log.placement, 'split');
  for (const p of Object.values(by)) assert.deepEqual(p.command, ['node', 'bin/enforcer', 'herdr', 'pane', p.id]);
});

test("one action per pane (but the layout's workers), plus open-layout, status, stop and stop-now; every command is relative to the plugin directory and none passes --cwd", () => {
  const m = manifest();
  assert.deepEqual(
    m.actions.map((a) => a.id),
    [...PANES.filter((p) => p.action).map((p) => p.action), 'open-layout', 'status', 'stop', 'stop-now'],
  );
  assert.equal(ACTIONS.length, PANES.length + 3, 'one per pane but the workers, which open-layout opens, and the four others');
  assert.equal(paneForAction('workers'), null);
  assert.equal(paneForAction('dispatch')?.id, 'dispatch', 'the dispatch action opens the dispatcher pane');
  assert.equal(paneForAction('start-lite')?.id, 'lite', 'start-lite opens the lite pane');
  assert.equal(paneForAction('open-layout'), null, 'the layout is no pane of its own: it opens the plan, dispatch and log panes');
  for (const a of m.actions) {
    assert.deepEqual(a.command, ['node', 'bin/enforcer', 'herdr', 'action', a.id]);
    assert.deepEqual(a.contexts, ['workspace']);
  }
  // action and pane ids are local ids: letters, digits, colon, underscore and hyphen, no dots
  for (const id of [...m.actions.map((a) => a.id), ...m.panes.map((p) => p.id)]) assert.match(id, /^[A-Za-z0-9:_-]+$/);
  const text = toToml(m);
  assert.doesNotMatch(text, /--cwd/);
  assert.doesNotMatch(text, /"\//, 'no absolute path in a command');
});

test('TOML strings are escaped', () => {
  const t = toToml({ ...manifest('1.0.0'), description: 'a "quoted" \\ back' });
  assert.match(t, /^description = "a \\"quoted\\" \\\\ back"$/m);
});
