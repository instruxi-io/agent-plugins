// The dispatcher's graph API client. Every request goes through apiFetch, so it carries X-Graph-Client,
// retries 429/502/503/504 and network blips, and has a timeout. `headers` is an async () => object (auth).
import { apiFetch, ApiError, TIMEOUTS } from '../../lib/api/client.mjs';
import { clip } from './util.mjs';

export class APIError extends Error {
  constructor(status, body = '') {
    super(`HTTP ${status}: ${String(body).slice(0, 300)}`);
    this.name = 'APIError';
    this.status = status;
    this.body = String(body);
  }
  /** The server's error detail from a JSON body, else the message. */
  detail() {
    try {
      const j = JSON.parse(this.body);
      const e = j && typeof j === 'object' ? j.error : null;
      const d = j?.detail || (e && typeof e === 'object' ? e.detail : null);
      if (d) return `HTTP ${this.status}: ${clip(typeof d === 'string' ? d : JSON.stringify(d), 600)}`;
    } catch {
      /* not json */
    }
    return this.message;
  }
}

/** The machine code of an error body: error.code, a string `error`, or `code`. Null when the body is not that shape. */
export function errorCode(body) {
  let j = body;
  if (typeof body === 'string') {
    try {
      j = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (!j || typeof j !== 'object') return null;
  const err = j.error;
  const code = (err && typeof err === 'object' ? err.code : err) || j.code || null;
  return typeof code === 'string' && code ? code : null;
}

/** A 405, or a 404 that is not the graph's own graph/node/run_not_found: the server has no such route (an older build). */
export function usageRouteMissing(e) {
  if (!(e instanceof APIError)) return false;
  if (e.status === 405) return true;
  if (e.status !== 404) return false;
  return !/^(graph|node|run)_not_found$/.test(String(errorCode(e.body) || ''));
}

/** 409 node_reserved: assignment_mode is required and this caller is not the assignee. Not a failed attempt. */
export function nodeReserved(e) {
  return e instanceof APIError && e.status === 409 && errorCode(e.body) === 'node_reserved';
}

const one = (d) => (Array.isArray(d) ? d[0] : d);

export class API {
  constructor(
    base,
    { headers = async () => ({}), fetchImpl, retries = 3, baseDelayMs = 1000, sleep, timeoutMs = TIMEOUTS.dispatcher } = /** @type {any} */ ({}),
  ) {
    this.base = base.replace(/\/+$/, '');
    this.headers = headers;
    this.o = { fetchImpl, retries, baseDelayMs, timeoutMs, ...(sleep ? { sleep } : {}) };
    if (!fetchImpl) delete this.o.fetchImpl;
  }

  async call(method, path, body) {
    let h;
    try {
      h = await this.headers();
    } catch (e) {
      throw new APIError('auth', `auth failed: ${e.message}`);
    }
    let res;
    try {
      res = await apiFetch(
        this.base + path,
        {
          method,
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'graph-dispatch/2.0 (enforcer plugin)', ...h },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
        this.o,
      );
    } catch (e) {
      throw new APIError('network', `${e?.name || 'Error'}: ${e?.message || e}`);
    }
    const text = await res.text();
    if (!res.ok) throw new APIError(res.status, text);
    try {
      return JSON.parse(text || '{}');
    } catch {
      throw new APIError('network', 'truncated body');
    }
  }

  // The graphs the caller can see (first 200). `counts` asks the hosted list for progress and work counts on every row;
  // a server without those includes (Graph Watch Lite) answers 400, and the caller reads it again without.
  async graphs(counts = true) {
    // api-used: reads data
    if (counts) return (await this.call('GET', `/graphs?limit=200&include=progress,work_counts`)).data || [];
    // api-used: reads data
    return (await this.call('GET', `/graphs?limit=200`)).data || [];
  }
  // api-used: reads data
  async graph(g) {
    return (await this.call('GET', `/graphs/${g}`)).data || {};
  }
  // `forWho` ('me' or 'mine') narrows the frontier to nodes assigned to the caller (and, for 'me', unassigned ones).
  // Advisory assignment only narrows that filter. Required assignment is enforced by the server: a claim this caller
  // may not take is 409 node_reserved (nodeReserved), which the dispatcher skips. The path stays a literal
  // (query after `?`) so scripts/extract-api-usage.mjs sees one route.
  // The answer's `held` ({node_id, key, why}: what only a person can move; the hosted service from G2) rides on the
  // returned array as `.held`, and is absent when the server sends none.
  /** @returns {Promise<any[] & {held?: any[]}>} */
  async frontier(g, forWho = null) {
    const d = forWho
      ? await this.call('GET', `/graphs/${g}/frontier?for=${encodeURIComponent(forWho)}`) // api-used: reads data,held
      : await this.call('GET', `/graphs/${g}/frontier`); // api-used: reads data,held
    /** @type {any[] & {held?: any[]}} */
    const out = d?.data || [];
    if (Array.isArray(d?.held)) out.held = d.held;
    return out;
  }
  async nodes(g) {
    const out = [];
    for (let off = 0; ; off += 200) {
      const d = await this.call('GET', `/graphs/${g}/nodes?limit=200&offset=${off}`); // api-used: reads data,meta.total
      out.push(...(d.data || []));
      const total = d.meta?.total ?? out.length;
      if (off + 200 >= total || !(d.data || []).length) return out;
    }
  }
  // api-used: sends runner; reads data; headers X-Graph-Client
  async claim(g, n, runner) {
    return one((await this.call('POST', `/graphs/${g}/nodes/${n}/claim`, { runner })).data);
  }
  /** The run's control channel: the answer's `state` is the instruction (ok, cancel_requested, reclaimed, finished). */
  async heartbeat(g, n, r) {
    const d = await this.call('POST', `/graphs/${g}/nodes/${n}/runs/${r}/heartbeat`, {}); // api-used: reads state,data.state; headers X-Graph-Client
    return { ...d, state: d.state ?? d.data?.state };
  }
  /**
   * A heartbeat that carries the run's usage so far (a RUNNING total that overwrites the last one): the graph stores it,
   * holds it against the graph's node_caps and answers `over_cap` in the same reply once a cap is passed. Sent for an
   * agent worker only when its stream shows a new turn (live-usage.mjs), so it never keeps a stalled worker's lease.
   */
  async heartbeatUsage(g, n, r, usage) {
    const d = await this.call('POST', `/graphs/${g}/nodes/${n}/runs/${r}/heartbeat`, { usage }); // api-used: sends usage; reads data.state; headers X-Graph-Client
    return { ...d, state: d.state ?? d.data?.state };
  }
  /**
   * Ask a run to stop (the hosted service and Graph Watch Lite serve the same route): the server notes the request, and
   * a `cancelled` report with the error `stopped` then gives the node back as ready, with no failure counted (enforcer-dag
   * rule 3). The answer's `delivered` is false when the run had already ended. A server without the route answers 404
   * route_not_supported or 405 (usageRouteMissing).
   */
  async cancelRequest(g, n, r) {
    const d = await this.call('POST', `/graphs/${g}/nodes/${n}/runs/${r}/cancel-request`, {}); // api-used: reads data.delivered
    return d?.data || {};
  }
  // api-used: sends status,evidence,data,error,pr
  complete(g, n, r, body) {
    return this.call('POST', `/graphs/${g}/nodes/${n}/runs/${r}/complete`, body);
  }
  // api-used: sends key,type,status,title,description,data; reads data
  async createNode(g, body) {
    return one((await this.call('POST', `/graphs/${g}/nodes`, body)).data);
  }
  // api-used: reads data
  async createEdge(g, body) {
    return (await this.call('POST', `/graphs/${g}/edges`, body)).data;
  }
  // api-used: sends data; reads data
  async patchNode(g, n, body) {
    return (await this.call('PATCH', `/graphs/${g}/nodes/${n}`, body)).data;
  }
  // api-used: sends status; reads data
  async setNodeStatus(g, n, status) {
    return (await this.call('POST', `/graphs/${g}/nodes/${n}/status`, { status })).data;
  }
  // api-used: sends evidence
  addEvidence(g, n, r, body) {
    return this.call('POST', `/graphs/${g}/nodes/${n}/runs/${r}/evidence`, body);
  }
  /**
   * Record a run's token usage after its worker exited (OVERWRITE: the body is the run's totals, not a delta). The
   * graph allows it to the run's claimant while it runs or within a window after it ends. An older server has no
   * such route: 405, or a 404 that is not graph/node/run_not_found (usageRouteMissing).
   */
  // api-used: sends model,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens,turns,cost_usd,source
  recordUsage(g, n, r, body) {
    return this.call('POST', `/graphs/${g}/nodes/${n}/runs/${r}/usage`, body);
  }
  /** The same client (base, retries, timeout) speaking as another credential: `headers` is an async () => object. */
  withHeaders(headers) {
    return new API(this.base, { ...this.o, headers });
  }
  // api-used: reads data
  async runs(g, n) {
    return (await this.call('GET', `/graphs/${g}/nodes/${n}/runs`)).data || [];
  }
  /**
   * The open node_over_cap items on one node: each carries over_cap {run_id, reason, run_status}. A plain read on both
   * servers (the hosted review queue and Graph Watch Lite's), so it never touches a lease.
   */
  // api-used: reads data
  async overCapItems(g, n) {
    return (await this.call('GET', `/graphs/${g}/review?kind=node_over_cap&node_id=${encodeURIComponent(n)}`)).data || [];
  }
  // api-used: reads data
  async reviewOpen(g) {
    return (await this.call('GET', `/graphs/${g}/review?open`)).data || [];
  }
  // api-used: reads data
  async node(g, n) {
    return one((await this.call('GET', `/graphs/${g}/nodes/${n}`)).data);
  }
  // api-used: reads data
  async observations(g, n) {
    return (await this.call('GET', `/graphs/${g}/nodes/${n}/observations`)).data || [];
  }
  /**
   * Append a fact. Idempotent on the body: an identical re-post returns the existing row.
   * kind is finding | decision | summary | brief. A dispatcher note uses kind summary and source dispatcher_note.
   */
  // api-used: sends body,kind,source,data
  addObservation(g, n, body) {
    return this.call('POST', `/graphs/${g}/nodes/${n}/observations`, body);
  }
  /** Unanswered questions. The question email is the server's; this only reads. The query is stripped by the usage extractor. */
  // api-used: reads data
  async questions(g) {
    return (await this.call('GET', `/graphs/${g}/questions?open=true`)).data || [];
  }
}

export { ApiError };
