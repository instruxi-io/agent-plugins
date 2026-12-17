import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

test('a claude worker dispatched against another server exports there, with the attributes, for that worker only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'otel-redirect-'));
  const user = join(dir, 'user-settings.json');
  // the operator exports to the hosted service, with a static header that must not travel
  const operator = { env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://api.instruxi.dev/api/v1/governance/otlp' } };
  writeFileSync(user, JSON.stringify(operator));
  const keep = {
    CLAUDE_SETTINGS_PATH: process.env.CLAUDE_SETTINGS_PATH,
    ENFORCER_CONFIG_HOME: process.env.ENFORCER_CONFIG_HOME,
    GOVERNOR_HOME: process.env.GOVERNOR_HOME,
  };
  process.env.CLAUDE_SETTINGS_PATH = user;
  process.env.ENFORCER_CONFIG_HOME = join(dir, 'cfg');
  delete process.env.GOVERNOR_HOME;
  try {
    const LITE = 'http://127.0.0.1:8787';
    const args = { baseUrl: LITE, mcpUrl: `${LITE}/mcp` };
    const plan = adapterFor('claude').plan({ state: dir, key: 'k', args, otel: runAttributes({ graphId: 'g-1', node }), cwd: join(dir, 'wt') });
    assert.equal(plan.telemetryEndpoint, `${LITE}/api/v1/governance/otlp`);
    const argv = launchCmd('p', 'sonnet', args, 'k', plan);
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    assert.equal(settings.env.OTEL_EXPORTER_OTLP_ENDPOINT, `${LITE}/api/v1/governance/otlp`);
    assert.equal(settings.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
    assert.equal(settings.env.OTEL_TRACES_EXPORTER, 'none');
    assert.equal(settings.env.OTEL_LOG_USER_PROMPTS, '0');
    assert.deepEqual(
      ['enforcer.graph_id', 'enforcer.node_key', 'enforcer.node_id'].map((k) => attrsOf(settings.env.OTEL_RESOURCE_ATTRIBUTES)[k]),
      ['g-1', 'build.api', 'n-1'],
    );
    assert.match(settings.otelHeadersHelper, /^node ".*\/bin\/enforcer-headers\.mjs" --otel$/);
    // the operator's own file is as it was
    assert.deepEqual(JSON.parse(readFileSync(user, 'utf8')), operator);
    // the worker's environment carries the key the helper prints (never --settings, never a file)
    const env = workerEnv('g-1', { PATH: '/bin' }, { node, token: 'lite-key', baseUrl: LITE });
    assert.equal(env.ENFORCER_API_KEY, 'lite-key');
    assert.equal(env.ENFORCER_BASE_URL, LITE);
    assert.ok(!argv.join(' ').includes('lite-key'));
  } finally {
    for (const [k, v] of Object.entries(keep)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
