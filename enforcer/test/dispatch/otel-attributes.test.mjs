import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { workerEnv, launchCmd, adapterFor } from '../../src/dispatch/launch.mjs';
import { runAttributes, mergeResourceAttributes, parseResourceAttributes, RUN_ATTRIBUTE_KEYS } from '../../src/dispatch/otel.mjs';
import { workerResourceAttributes } from '../../src/dispatch/harness/claude.mjs';
import { projectSettingsPaths } from '../../hooks/claude/paths.mjs';

const node = { id: 'n-1', key: 'build.api' };
const attrsOf = (v) => Object.fromEntries(parseResourceAttributes(v || ''));

test('a launch for a claimed run names its graph, node and run in OTEL_RESOURCE_ATTRIBUTES', () => {
  const e = workerEnv('g-1', { PATH: '/bin' }, { node, runId: 'r-9' });
  assert.deepEqual(attrsOf(e.OTEL_RESOURCE_ATTRIBUTES), {
    'enforcer.run_id': 'r-9',
    'enforcer.graph_id': 'g-1',
    'enforcer.node_key': 'build.api',
    'enforcer.node_id': 'n-1',
  });
});

test('an agent launch, whose worker claims its own run, names the graph and node only', () => {
  const e = workerEnv('g-1', { PATH: '/bin' }, { node });
  assert.deepEqual(Object.keys(attrsOf(e.OTEL_RESOURCE_ATTRIBUTES)), ['enforcer.graph_id', 'enforcer.node_key', 'enforcer.node_id']);
});

test('the attributes merge with the operator value, which keeps its entries; a stale enforcer.* entry is replaced', () => {
  const env = { PATH: '/bin', OTEL_RESOURCE_ATTRIBUTES: 'gwlite.workspace=ws-1,team=a%20b,enforcer.node_key=old,enforcer.run_id=old' };
  const v = workerEnv('g-1', env, { node, runId: 'r-9' }).OTEL_RESOURCE_ATTRIBUTES;
  assert.equal(v, 'gwlite.workspace=ws-1,team=a%20b,enforcer.run_id=r-9,enforcer.graph_id=g-1,enforcer.node_key=build.api,enforcer.node_id=n-1');
});

test('values are percent-encoded', () => {
  const v = mergeResourceAttributes([], runAttributes({ graphId: 'g 1', node: { id: 'a,b=c', key: 'k%é;"' }, runId: 'r' }));
  assert.match(v, /enforcer\.graph_id=g%201(,|$)/);
  assert.match(v, /enforcer\.node_id=a%2Cb%3Dc(,|$)/);
  assert.match(v, /enforcer\.node_key=k%25%C3%A9%3B%22(,|$)/);
  // every value decodes back, and no raw separator is left inside a value
  assert.deepEqual(
    parseResourceAttributes(v).map(([k, x]) => [k, decodeURIComponent(x)]),
    [
      ['enforcer.run_id', 'r'],
      ['enforcer.graph_id', 'g 1'],
      ['enforcer.node_key', 'k%é;"'],
      ['enforcer.node_id', 'a,b=c'],
    ],
  );
});

test('no attributes when no run is claimed: the operator value passes alone, less any enforcer.* entry', () => {
  assert.equal(workerEnv('g-1', { PATH: '/bin' }).OTEL_RESOURCE_ATTRIBUTES, undefined);
  assert.equal(workerEnv('g-1', { PATH: '/bin', OTEL_RESOURCE_ATTRIBUTES: 'gwlite.workspace=ws-1' }).OTEL_RESOURCE_ATTRIBUTES, 'gwlite.workspace=ws-1');
  assert.equal(workerEnv('g-1', { PATH: '/bin', OTEL_RESOURCE_ATTRIBUTES: 'enforcer.node_id=x' }).OTEL_RESOURCE_ATTRIBUTES, undefined);
  assert.deepEqual(runAttributes({ graphId: 'g-1' }), []);
  assert.deepEqual(RUN_ATTRIBUTE_KEYS, ['enforcer.run_id', 'enforcer.graph_id', 'enforcer.node_key', 'enforcer.node_id']);
});

test('a claude worker gets them in --settings, merged over user, project and local settings, which would otherwise win', () => {
  const dir = mkdtempSync(join(tmpdir(), 'otel-attrs-'));
  const user = join(dir, 'user-settings.json');
  writeFileSync(user, JSON.stringify({ env: { OTEL_RESOURCE_ATTRIBUTES: 'team=a,host.kind=dev' } }));
  const cwd = join(dir, 'wt');
  const [project, local] = projectSettingsPaths(cwd);
  mkdirSync(dirname(project), { recursive: true });
  writeFileSync(project, JSON.stringify({ env: { OTEL_RESOURCE_ATTRIBUTES: 'team=b' } }));
  writeFileSync(local, JSON.stringify({ env: { OTEL_RESOURCE_ATTRIBUTES: 'gwlite.workspace=ws-1' } }));
  const prev = process.env.CLAUDE_SETTINGS_PATH;
  process.env.CLAUDE_SETTINGS_PATH = user;
  try {
    const otel = runAttributes({ graphId: 'g-1', node });
    const v = workerResourceAttributes(otel, cwd, { OTEL_RESOURCE_ATTRIBUTES: 'from.env=1' });
    assert.equal(v, 'from.env=1,team=b,host.kind=dev,gwlite.workspace=ws-1,enforcer.graph_id=g-1,enforcer.node_key=build.api,enforcer.node_id=n-1');

    const plan = adapterFor('claude').plan({ state: dir, key: 'k', args: {}, otel, cwd });
    const argv = launchCmd('p', 'sonnet', {}, 'k', plan);
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    assert.equal(settings.enabledPlugins['enforcer@instruxi'], false);
    assert.deepEqual(attrsOf(settings.env.OTEL_RESOURCE_ATTRIBUTES), {
      ...attrsOf(process.env.OTEL_RESOURCE_ATTRIBUTES),
      team: 'b',
      'host.kind': 'dev',
      'gwlite.workspace': 'ws-1',
      'enforcer.graph_id': 'g-1',
      'enforcer.node_key': 'build.api',
      'enforcer.node_id': 'n-1',
    });

    // no node, no attributes in --settings
    const bare = launchCmd('p', 'sonnet', {}, 'k', adapterFor('claude').plan({ state: dir, key: 'k', args: {}, cwd }));
    assert.equal(JSON.parse(bare[bare.indexOf('--settings') + 1]).env, undefined);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_SETTINGS_PATH;
    else process.env.CLAUDE_SETTINGS_PATH = prev;
  }
});

test('a claude worker whose telemetry is switched off gets the off switch, not the attributes', () => {
  const argv = launchCmd('p', 'sonnet', {}, 'k', { telemetryOff: true, resourceAttributes: 'enforcer.graph_id=g' });
  const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
  assert.equal(settings.env.CLAUDE_CODE_ENABLE_TELEMETRY, '0');
  assert.equal(settings.env.OTEL_RESOURCE_ATTRIBUTES, undefined);
});
