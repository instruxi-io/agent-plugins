// A stand-in Enforcer server for the dispatcher's end-to-end test: the graph REST routes and the MCP tools a plan needs,
// and 200 for everything else a hosted service has (settings, attributions, telemetry). It answers any credential and
// records every request with the credential it came with, so a test can say what reached it.
// A run can be asked to stop (POST .../runs/{r}/cancel-request), and a `cancelled` report with the error `stopped`, or
// on a run asked to stop, gives its node back as ready (enforcer-dag rule 3); `stopRoute: false` is a server without
// that route (404 route_not_supported) that still gives a `stopped` report's node back, as Graph Watch Lite v0.1.18 does.
import http from 'node:http';

export async function startStandIn({ key = null, stopRoute = true } = {}) {
  const requests = [];
  const graphs = new Map();
  const leaseUntil = () => new Date(Date.now() + 300_000).toISOString();
  const status = (code, error, detail = '') => ({ code, body: { error, detail } });
  const ok = (data, code = 200) => ({ code, body: { success: true, data } });
  const nodeOf = (g, id) => g?.nodes.find((n) => n.id === id || n.key === id);
  const prerequisites = (g, n) => g.edges.filter((e) => e.from === n.key).map((e) => nodeOf(g, e.to));
  const runnable = (g) => g.nodes.filter((n) => ['active', 'ready', 'failed'].includes(n.status) && prerequisites(g, n).every((p) => p.status === 'done'));
  const claim = (g, n) => {
    const run = { id: `${n.key}-run-${n.runs.length + 1}`, attempt: n.runs.length + 1, status: 'running', node_id: n.id };
    n.runs.push(run);
    Object.assign(n, { status: 'running', lease_expires_at: leaseUntil() });
    return { state: 'claimed', graph_id: g.id, node: { node_id: n.id, ...view(n) }, run_id: run.id, run: { run_id: run.id, ...run, lease_expires_at: n.lease_expires_at }, acceptance: [] };
  };
  const complete = (n, runId, outcome, error = '') => {
    const run = n.runs.find((r) => r.id === runId);
    if (!run) return null;
    // a run that has ended stays as it ended: a second report changes nothing (Graph Watch Lite answers it with the run)
    if (run.status !== 'running') return { run, node_status: n.status };
    Object.assign(run, { status: outcome, error });
    const givesBack = outcome === 'cancelled' && (run.cancel_requested || String(error).split(':')[0].trim() === 'stopped');
    const status = outcome === 'succeeded' ? 'done' : outcome === 'cancelled' ? (givesBack ? 'ready' : 'cancelled') : 'failed';
    Object.assign(n, { status, lease_expires_at: null });
    return { run, node_status: n.status };
  };
  const view = ({ runs: _runs, ...n }) => n;

  const rest = (method, path, body) => {
    const p = path.split('/').filter(Boolean);
    if (p[0] === 'work') return ok([]);
    if (p[0] !== 'graphs') return status(404, 'route_not_supported');
    if (p.length === 1 && method === 'POST') {
      const g = { id: `00000000-0000-4000-8000-${String(graphs.size + 1).padStart(12, '0')}`, code: 'STANDX', epoch: 1, dependency_edge_type: 'requires', ...body, nodes: [], edges: [] };
      graphs.set(g.id, g);
      return ok({ ...g, nodes: undefined, edges: undefined }, 201);
    }
    const g = graphs.get(p[1]) || [...graphs.values()].find((x) => x.slug === p[1]);
    if (!g) return status(404, 'graph_not_found');
    if (p.length === 2) return ok({ ...g, nodes: undefined, edges: undefined });
    if (p[2] === 'frontier') return ok(runnable(g).map(view));
    if (p[2] === 'edges') {
      g.edges.push({ from: body.from_key, to: body.to_key });
      return ok({}, 201);
    }
    if (p[2] !== 'nodes') return p[2] === 'acceptance' ? ok({ findings: [] }) : ok([]);
    if (p.length === 3 && method === 'POST') {
      const n = { status: 'active', data: {}, ...body, id: `${g.id.slice(0, -4)}${String(g.nodes.length + 1001)}`, graph_id: g.id, runs: [] };
      g.nodes.push(n);
      return ok(view(n), 201);
    }
    if (p.length === 3) return ok(g.nodes.map(view));
    const n = nodeOf(g, p[3]);
    if (!n) return status(404, 'node_not_found');
    if (p.length === 4) return ok(view(method === 'PATCH' ? Object.assign(n, body) : n));
    if (p[4] === 'status') return ok(view(Object.assign(n, { status: body.status })));
    if (p[4] === 'claim') return runnable(g).includes(n) ? ok(claim(g, n)) : status(409, 'not_runnable');
    if (p[4] === 'runs' && p.length === 5) return ok(n.runs);
    if (p[6] === 'complete') return ok(complete(n, p[5], body.status, body.error));
    if (p[6] === 'cancel-request' && method === 'POST') {
      if (!stopRoute) return status(404, 'route_not_supported');
      const run = n.runs.find((r) => r.id === p[5]);
      if (!run) return status(404, 'run_not_found');
      if (run.status === 'running') run.cancel_requested = true;
      return ok({ run_id: run.id, cancel_requested: true, delivered: run.status === 'running' });
    }
    if (p[6] === 'heartbeat') {
      const run = n.runs.find((r) => r.id === p[5]);
      return ok({ state: run?.cancel_requested ? 'cancel_requested' : 'ok', run_id: p[5], run_status: 'running', lease_expires_at: leaseUntil() });
    }
    return ok([]);
  };

  const tool = (name, a) => {
    const g = graphs.get(a.graph) || [...graphs.values()].find((x) => x.slug === a.graph);
    const n = nodeOf(g, a.node || a.node_id);
    if (name === 'graph_next_work') return n ? claim(g, n) : { state: 'idle' };
    if (name === 'graph_report') return complete(n, a.run_id, a.status, a.error);
    return {};
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = req.url.split('?')[0];
      const credential = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '') || null;
      requests.push({ method: req.method, path, credential });
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {}
      let out = ok({});
      if (key && credential !== key) out = status(401, 'missing_identity');
      else if (path === '/mcp') {
        const result =
          body.method === 'tools/call'
            ? { content: [{ type: 'text', text: JSON.stringify(tool(body.params.name, body.params.arguments)) }] }
            : { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '1' } };
        out = { code: 200, body: { jsonrpc: '2.0', id: body.id ?? null, result } };
      } else if (path.startsWith('/api/v1/graph/')) out = rest(req.method, path.slice('/api/v1/graph'.length), body);
      res.writeHead(out.code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}
