// "Stop now" gives the steps back (plan WP2.1, enforcer-dag rule 3, "stop gives the step back"). When the dispatcher stops
// its workers at once (SIGTERM, SIGHUP, a second Ctrl-C in the foreground, a lost lease), each worker's open run is first
// asked to stop on the server (POST .../runs/{r}/cancel-request, the same route on the hosted service and on Graph Watch
// Lite), then reported `cancelled` with the error `stopped`, as the dispatcher already reports a run a person stopped
// (finishStoppedAgent). Both servers give such a node back as ready: unfinished, so it still holds what requires it, and
// no failure counted. A server without the route (404 route_not_supported, 405) gets today's report instead: the run is
// failed as orphaned, because there a `cancelled` report would cancel the node and release what it holds.
import { APIError, usageRouteMissing } from './api.mjs';

/**
 * Ask the server to stop one run. One of:
 *   {asked: true, delivered}       the server took the request (delivered false: the run had already ended)
 *   {asked: false, missing: true}  the server has no such route
 *   {asked: false, why}            any other refusal or error; the caller keeps today's report
 */
export async function askStop(api, graph, nodeId, runId) {
  if (typeof api?.cancelRequest !== 'function') return { asked: false, missing: true };
  try {
    const d = await api.cancelRequest(graph, nodeId, runId);
    return { asked: true, delivered: d?.delivered !== false };
  } catch (e) {
    if (usageRouteMissing(e)) return { asked: false, missing: true };
    return { asked: false, missing: false, why: e instanceof APIError ? `HTTP ${e.status}: ${String(e.message).slice(0, 160)}` : String(e?.message || e) };
  }
}

/** The report text and log line of a run given back on a stop-now signal (`why` is the signal or the exit). */
export const givenBackReport = (why) => `graph-dispatch stopped the worker at once (the dispatcher received ${why}); the step is given back, not failed.`;
