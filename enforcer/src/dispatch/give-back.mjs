// "Stop now" gives the steps back (plan WP2.1, enforcer-dag rule 3, "stop gives the step back"). When the dispatcher stops
// its workers at once (SIGTERM, SIGHUP, a second Ctrl-C in the foreground, a lost lease), each worker's open run is first
// asked to stop on the server (POST .../runs/{r}/cancel-request, the same route on the hosted service and on Graph Watch
// Lite), then reported `cancelled` with the error `stopped`, as the dispatcher already reports a run a person stopped
// (finishStoppedAgent). Both servers give such a node back as ready: unfinished, so it still holds what requires it, and
// no failure counted. The report alone does it, on the hosted service (dag.ReportGivesBack) and on Graph Watch Lite, v0.1.18
// (which has no cancel-request route) included; the request only lets the server note the stop. So a server
// without the route (404 route_not_supported, 405), or one that refuses the request, still gets the `cancelled` report
// (run.mjs giveBack): failing the run as orphaned there would spend one of the step's attempts for nothing.
import { APIError, usageRouteMissing } from './api.mjs';

/**
 * Ask the server to stop one run. One of:
 *   {asked: true, delivered}       the server took the request (delivered false: the run had already ended)
 *   {asked: false, missing: true}  the server has no such route
 *   {asked: false, why}            any other refusal or error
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
