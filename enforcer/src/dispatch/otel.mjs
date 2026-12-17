// The OTel resource attributes that tie a worker's telemetry to the graph, node and run it was launched for.
//
// A person running three graphs (or three nodes of one) at once sees every worker's OTel in one stream; Graph Watch Lite
// and the hosted service read these resource attributes as a declared link from each record to its node:
//
//   enforcer.run_id    the run, when the dispatcher holds it at launch (a merge lander); an agent worker claims its own
//                      run after it starts, so its resource cannot name it: link it through the session (session.id)
//   enforcer.graph_id  the graph
//   enforcer.node_key  the node's key
//   enforcer.node_id   the node's id
//
// They ride in OTEL_RESOURCE_ATTRIBUTES (the OTel SDK environment variable: comma-separated key=value, values
// percent-encoded), MERGED with whatever the operator's environment or harness settings already put there (Graph Watch
// Lite writes gwlite.workspace=<id> into a folder's Claude settings): those entries stay, these four are always the
// launch's own (a stale copy inherited from a parent worker is dropped). A launch for no node adds none.

export const RUN_ATTRIBUTE_KEYS = ['enforcer.run_id', 'enforcer.graph_id', 'enforcer.node_key', 'enforcer.node_id'];

/** A value encoded for OTEL_RESOURCE_ATTRIBUTES: `,` `=` `%` `;` spaces, quotes and non-ASCII percent-encoded (the spec's baggage-octet rule, stricter). */
export const encodeAttrValue = (v) => encodeURIComponent(String(v));

/** The launch's own attributes as [key, raw value] pairs, in RUN_ATTRIBUTE_KEYS order: none without a node; run_id only when known. */
export function runAttributes({ graphId = null, node = null, runId = null } = {}) {
  if (!node || (node.id == null && node.key == null)) return [];
  const vals = { 'enforcer.run_id': runId, 'enforcer.graph_id': graphId, 'enforcer.node_key': node.key, 'enforcer.node_id': node.id };
  return RUN_ATTRIBUTE_KEYS.filter((k) => vals[k] != null && String(vals[k]) !== '').map((k) => [k, String(vals[k])]);
}

/** The entries of one OTEL_RESOURCE_ATTRIBUTES value as [key, encoded value] pairs (values kept as written); an entry without `=` or a key is dropped. */
export function parseResourceAttributes(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [];
  for (const part of text.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out.push([k, part.slice(i + 1).trim()]);
  }
  return out;
}

/**
 * One OTEL_RESOURCE_ATTRIBUTES value: every entry of `sources` (lowest precedence first: a later source's value for a
 * key wins, in the first one's place), less any enforcer.* run key, then `attrs` (from runAttributes) encoded. Null when
 * nothing is left.
 */
export function mergeResourceAttributes(sources = [], attrs = []) {
  const m = new Map();
  for (const s of sources) for (const [k, v] of parseResourceAttributes(s)) m.set(k, v);
  for (const k of RUN_ATTRIBUTE_KEYS) m.delete(k);
  for (const [k, v] of attrs) m.set(k, encodeAttrValue(v));
  return m.size ? [...m].map(([k, v]) => `${k}=${v}`).join(',') : null;
}
