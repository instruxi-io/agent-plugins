// A dispatched worker's receipts name its graph, node and run, in the body (hashed) and as the OTLP attributes Graph
// Watch Lite and the hosted service read as a declared link (enforcer.graph_id, enforcer.node_key, enforcer.node_id,
// enforcer.run_id). `node --test lib/governor/test/receipt-attribution.test.mjs`. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'gov-attr-'));
process.env.HOME = home;
process.env.GOVERNOR_HOME = join(home, 'governor');

const { toOtlp, receiptAttribution } = await import('../core/ship.mjs');
const { Verdict } = await import('../core/verdict.mjs');
const { launchNode, toolEvent } = await import('../adapters/claude-code/events.mjs');

const attrsOf = (list) => Object.fromEntries(list.map((a) => [a.key, a.value.stringValue ?? a.value.boolValue]));
const DISPATCHED = {
  GRAPH_ID: 'g-1',
  OTEL_RESOURCE_ATTRIBUTES: 'gwlite.workspace=ws,enforcer.graph_id=g-1,enforcer.node_key=build%2Capi,enforcer.node_id=n-1',
};

test('a dispatched worker: the node comes from OTEL_RESOURCE_ATTRIBUTES (decoded), the graph from GRAPH_ID', () => {
  assert.deepEqual(launchNode(DISPATCHED), { graphId: 'g-1', nodeKey: 'build,api', nodeId: 'n-1' });
  assert.deepEqual(launchNode({}), { graphId: null, nodeKey: null, nodeId: null });
  // an attribute alone does not make a session a graph worker
  assert.equal(launchNode({ OTEL_RESOURCE_ATTRIBUTES: 'enforcer.graph_id=g-1' }).graphId, null);
});

test('the PreToolUse event carries the node, and the receipt body names it after every older field', () => {
  const keep = { ...process.env };
  Object.assign(process.env, DISPATCHED);
  let ev;
  try {
    ev = toolEvent({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 's', cwd: home });
  } finally {
    for (const k of Object.keys(DISPATCHED)) if (!(k in keep)) delete process.env[k];
  }
  assert.equal(ev.worker.graphId, 'g-1');
  assert.equal(ev.worker.nodeKey, 'build,api');
  assert.equal(ev.worker.nodeId, 'n-1');
  const v = Verdict.allow('ok', { source: 'capability', checked: ['capability'] });
  const at = { ts: '2026-12-17T00:00:00.000Z', agent: 'claude:abcd1234', tool: 'Bash', model: 'm', tokens: 1 };
  const e = v.entry({ ...at, runId: 'r-1', graphId: 'g-1', nodeKey: 'build,api', nodeId: 'n-1' });
  assert.deepEqual(
    Object.keys(e)
      .filter((k) => e[k] !== undefined)
      .slice(-4),
    ['decision', 'graph_id', 'node_key', 'node_id'],
  );
  // without them, the body serialises exactly as before
  assert.equal(JSON.stringify(v.entry({ ...at, runId: 'r-1', graphId: 'g-1' })), JSON.stringify({ ...e, node_key: undefined, node_id: undefined }));
});

test('each shipped record is labelled with what its body names; the resource only with what the whole batch shares', () => {
  const v = Verdict.allow('ok', { source: 'capability', checked: ['capability'] });
  const at = { ts: '2026-12-17T00:00:00.000Z', agent: 'claude:abcd1234', tool: 'Bash', model: 'm', tokens: 1 };
  const a = v.entry({ ...at, runId: 'r-1', graphId: 'g-1', nodeKey: 'k1', nodeId: 'n-1' });
  const b = v.entry({ ...at, runId: 'r-2', graphId: 'g-1', nodeKey: 'k2', nodeId: 'n-2' });
  assert.deepEqual(receiptAttribution(a), [
    ['enforcer.run_id', 'r-1'],
    ['enforcer.graph_id', 'g-1'],
    ['enforcer.node_key', 'k1'],
    ['enforcer.node_id', 'n-1'],
  ]);

  const one = toOtlp([a, a], 'genesis', 'install-1').body.resourceLogs[0];
  const res = attrsOf(one.resource.attributes);
  assert.equal(res['enforcer.graph_id'], 'g-1');
  assert.equal(res['enforcer.node_key'], 'k1');
  assert.equal(res['enforcer.node_id'], 'n-1');
  assert.equal(res['enforcer.run_id'], 'r-1');
  const rec = attrsOf(one.scopeLogs[0].logRecords[0].attributes);
  assert.equal(rec['enforcer.node_key'], 'k1');

  // two runs in one batch (a worker lane persists across runs): per record only
  const two = toOtlp([a, b], 'genesis', 'install-1').body.resourceLogs[0];
  assert.equal(attrsOf(two.resource.attributes)['enforcer.node_key'], undefined);
  assert.deepEqual(
    two.scopeLogs[0].logRecords.map((r) => attrsOf(r.attributes)['enforcer.node_key']),
    ['k1', 'k2'],
  );

  // a receipt outside a graph: no label at all
  const plain = toOtlp([v.entry(at)], 'genesis', 'install-1').body.resourceLogs[0];
  assert.ok(!Object.keys(attrsOf(plain.resource.attributes)).some((k) => k.startsWith('enforcer.') && k !== 'enforcer.install_id'));
  assert.ok(!Object.keys(attrsOf(plain.scopeLogs[0].logRecords[0].attributes)).some((k) => /^enforcer\.(run|graph|node)_/.test(k)));
});
