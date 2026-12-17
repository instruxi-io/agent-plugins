// A dispatched worker's run, as its own graph hooks last saw it, for the dispatcher that launched it.
//
// An agent worker claims and heartbeats its own run through the plugin hooks (hooks/heartbeat.mjs, hooks/ticker.mjs),
// so only the hooks see the server's answer: over_cap, cancel_requested, reclaimed, finished. The dispatcher sets
// ENFORCER_DISPATCH_RUN_STATE to a file in its own state dir; the hooks write the run id and the last heartbeat state
// there, and the dispatcher reads it every pass and stops the worker's process. No second heartbeat (that would extend
// the lease on the worker's behalf) and no extra request. Outside a dispatched worker the variable is unset and nothing
// is written.
//
// Two files: `<path>` holds the last state; `<path>.reported` marks that the worker reported its run itself. They are
// separate so a ticker's heartbeat racing the report can never drop the mark.
import { openSync, writeSync, closeSync, renameSync, readFileSync, rmSync } from 'node:fs';

export const RUN_STATE_VAR = 'ENFORCER_DISPATCH_RUN_STATE';

/**
 * What a run heartbeat's answer asks of the worker. The state is read wherever the server puts it: `data.state` (the
 * hosted service and Graph Watch Lite), a top-level `state`, and the older top-level `over_cap` (a reason string or
 * true). cancel_requested wins over over_cap, as both servers already answer.
 *   over_cap         -> 'over_cap'  stop; no attempt spent; no report (the run is held for a person)
 *   cancel_requested -> 'cancel'    stop; report the run cancelled with the error `stopped`
 *   reclaimed        -> 'drop'      stop; no report (another run owns the node)
 *   finished         -> 'drop'      stop; no report (the run has already ended)
 *   ok or unknown    -> 'continue'
 */
export function heartbeatAction(hb) {
  const raw = hb?.state ?? hb?.data?.state;
  const state = typeof raw === 'string' && raw ? raw : 'ok';
  const cap = hb?.over_cap ?? hb?.data?.over_cap;
  const why = typeof cap === 'string' && cap ? cap : null;
  if (state === 'cancel_requested') return { act: 'cancel', state, why: null };
  if (state === 'reclaimed' || state === 'finished') return { act: 'drop', state, why: null };
  if (state === 'over_cap' || cap) return { act: 'over_cap', state: 'over_cap', why };
  return { act: 'continue', state, why: null };
}

/**
 * A run's state as plain reads show it, for a worker whose harness runs none of the hooks (gemini; codex on an endpoint
 * route), in the shape heartbeatAction reads. `run` is the run's row from GET /graphs/{g}/nodes/{n}/runs and
 * `overCap` the open node_over_cap review items on its node (GET /graphs/{g}/review?kind=node_over_cap&node_id=). The
 * mapping is the heartbeat's own (enforcer-graph internal/runs/heartbeat.go, Graph Watch Lite dag/frontier.go):
 *   status abandoned                       -> reclaimed
 *   status succeeded | failed | cancelled  -> finished (any status but running)
 *   running and cancel_requested true      -> cancel_requested (neither server puts it on the run row today)
 *   running and an open over_cap item      -> over_cap, with the item's reason
 *   running                                -> ok
 * No row is ok: nothing is known, so nothing is done.
 */
export function runReadState(run, overCap = []) {
  if (!run || typeof run !== 'object') return { state: 'ok' };
  const status = String(run.status || '');
  if (status === 'abandoned') return { state: 'reclaimed' };
  if (status && status !== 'running') return { state: 'finished' };
  if (run.cancel_requested === true) return { state: 'cancel_requested' };
  const id = run.id ?? run.run_id;
  const item = (Array.isArray(overCap) ? overCap : []).find((i) => i?.over_cap?.run_id && i.over_cap.run_id === id);
  if (item) return { state: 'over_cap', over_cap: typeof item.over_cap.reason === 'string' && item.over_cap.reason ? item.over_cap.reason : true };
  return { state: 'ok' };
}

/**
 * Which of a node's runs a hookless worker holds. The worker claims its own run, so: the run id its own stream shows
 * (the claim card's run.run_id, summarize's run_id) when there is one; else the node's only running run that opened at
 * or after the worker's launch (`since`, epoch seconds; `skew` seconds of clock difference allowed). None, or more than
 * one, is null: the dispatcher acts on nothing rather than on someone else's run.
 */
export function workerRun(runs, { runId = null, since = 0, skew = 5 } = {}) {
  const rows = Array.isArray(runs) ? runs.filter((r) => r && typeof r === 'object') : [];
  if (runId) return rows.find((r) => (r.id ?? r.run_id) === runId) || null;
  const mine = rows.filter((r) => {
    if (r.status !== 'running') return false;
    const t = Date.parse(String(r.started_at || r.created_at || ''));
    return Number.isFinite(t) && t / 1000 >= since - skew;
  });
  return mine.length === 1 ? mine[0] : null;
}

const target = (env) => {
  const p = env?.[RUN_STATE_VAR];
  return typeof p === 'string' && p ? p : null;
};

function writeAtomic(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** Record the run's last state ({graph_id, node_id, run_id, state, why}) for the dispatcher. Never throws. */
export function noteRunState(fields, env = process.env, at = new Date()) {
  const p = target(env);
  if (!p) return;
  try {
    const rec = { at: at.toISOString() };
    for (const k of ['graph_id', 'node_id', 'run_id', 'state', 'why']) if (fields?.[k] != null) rec[k] = fields[k];
    writeAtomic(p, JSON.stringify(rec));
  } catch {}
}

/** Mark that the worker reported its run itself. Never throws. */
export function noteReported(fields, env = process.env, at = new Date()) {
  const p = target(env);
  if (!p) return;
  try {
    writeAtomic(`${p}.reported`, JSON.stringify({ at: at.toISOString(), ...(fields?.run_id ? { run_id: fields.run_id } : {}) }));
  } catch {}
}

const readJson = (p) => {
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
};

/** The dispatcher's read: {run_id, state, why, reported} or null when the worker's hooks wrote nothing yet. */
export function readRunState(path) {
  if (!path) return null;
  const rec = readJson(path);
  const rep = readJson(`${path}.reported`);
  if (!rec && !rep) return null;
  const runId = rec?.run_id || rep?.run_id || null;
  // a report mark for another run (never expected: one worker, one run) does not count
  const reported = Boolean(rep && (!rep.run_id || !rec?.run_id || rep.run_id === rec.run_id));
  return { run_id: runId, state: typeof rec?.state === 'string' ? rec.state : null, why: typeof rec?.why === 'string' ? rec.why : null, reported };
}

/** Remove both files (before a launch, so a stale record never stops the next worker). */
export function clearRunState(path) {
  if (!path) return;
  for (const p of [path, `${path}.reported`]) rmSync(p, { force: true });
}
