// The dispatcher pane's rescue (plan WP2.2, trap B): what gives the steps back when the pane is closed or Herdr stops.
//
// Measured on Herdr 0.9.5 (isolated, a probe pane, both `herdr pane close` and `herdr session stop`): the pane's process
// gets SIGHUP (and SIGCONT) at about 11 ms, its process group SIGHUP at about 19 ms, SIGTERM at about 280 ms, and it is
// killed outright at about 540 ms. A process in a session of its own is not touched. Stopping now in the dispatcher's
// own process (run.mjs shutdown: end each worker, ask the server to stop each open run, report it cancelled/stopped,
// release the lease) does not reliably fit in half a second. So on the first SIGHUP the pane starts this script, in a
// session of its own (the trick fireHerdr uses), with what the dispatcher knows (Dispatcher.rescueState) on its stdin:
// the graph, the server and its key (on stdin only: never an argument, never the environment), the state dir, the
// dispatcher's pid and lease, and per worker its process and its open run. It then:
//   1. ends each worker's process group (SIGTERM, then SIGKILL after a few seconds), only when the pid is still the
//      worker that was launched (its start time);
//   2. for each open run: asks the server to stop it (cancel-request) and reports it `cancelled` with the error
//      `stopped`, which gives the step back as ready with no failure counted (enforcer-dag rule 3, give-back.mjs);
//   3. releases the dispatcher's lease (only while it is still that dispatcher's: host, pid and nonce);
//   4. once the dispatcher's process is gone, removes herdr-pane.json and pids.json when they name it, and the per-run
//      worker files (which may hold keys).
// It runs at the same time as the dispatcher's own stop, which may get some of the way. Both are safe to repeat: a
// cancel-request on a run that has ended answers delivered: false (and then nothing is reported), a second `cancelled`
// report on an ended run is answered with the run as it ended (Graph Watch Lite; seen on a core), and the lease is
// released only by its holder. Nothing here counts a failure or reopens a step.
// Everything it runs is imported when it starts (no import later): Herdr may clean up an installed plugin's files once
// the server that used them has exited, and this process can outlive a stopped server by a few seconds.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_URL_VAR, resolveConfig } from '../config.mjs';
import { API } from '../dispatch/api.mjs';
import { askStop, givenBackReport } from '../dispatch/give-back.mjs';
import { killNonce as killNonceOf, pidAlive, procStartTime, sweepWorkerFiles } from '../dispatch/launch.mjs';
import { Lease } from '../dispatch/lease.mjs';
import { addSecret, writeLog } from '../dispatch/logs.mjs';
import { isMain } from '../is-main.mjs';
import { headers } from '../preflight.mjs';
import { DISPATCHER_PANE_FILE } from './context.mjs';

/** How long the workers get after SIGTERM before SIGKILL, and how long the dispatcher's process is waited for. */
export const WORKER_GRACE_MS = 3000;
export const DISPATCHER_WAIT_MS = 5000;
/** The rescue never outlives this. */
export const RESCUE_DEADLINE_MS = 60000;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

/** Remove `<dir>/herdr-pane.json` when it names `pid` (another dispatcher pane's file is left alone). */
export function removePaneFile(dir, pid = process.pid) {
  const f = join(dir, DISPATCHER_PANE_FILE);
  const j = readJson(f);
  if (j && j.pid !== pid) return false;
  try {
    rmSync(f, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop what `st` (Dispatcher.rescueState plus server and key) names and give its steps back. Every dependency can be
 * replaced by a test. Never throws.
 */
export async function rescue(
  st,
  {
    api,
    say = (_s) => {},
    alive,
    startOf,
    signalGroup = (pid, sg) => process.kill(-pid, sg),
    killNonce = (_n) => {},
    sweep = (_dir) => {},
    sleep = sleepMs,
    graceMs = WORKER_GRACE_MS,
    waitMs = DISPATCHER_WAIT_MS,
  },
) {
  const why = st.why || 'SIGHUP';
  const workers = Array.isArray(st.workers) ? st.workers : [];
  say(`${why}: the pane is closing; process ${process.pid} stops ${workers.length} worker(s) and gives their steps back`);
  // 1. the workers
  const ours = workers.filter((w) => Number.isInteger(w.pid) && w.pid > 0 && alive(w.pid) && (!w.start || startOf(w.pid) === w.start));
  for (const w of ours)
    try {
      signalGroup(w.pid, 'SIGTERM');
    } catch {}
  for (const end = Date.now() + graceMs; Date.now() < end && ours.some((w) => alive(w.pid)); ) await sleep(100);
  for (const w of ours)
    if (alive(w.pid))
      try {
        signalGroup(w.pid, 'SIGKILL');
      } catch {}
  for (const w of workers)
    if (w.nonce)
      try {
        killNonce(w.nonce);
      } catch {}
  // 2. the runs
  for (const w of workers) {
    if (!w.runId || !w.nodeId) continue;
    if (w.heartbeatStop) {
      say(`${why}: ${w.key} was already stopped on its heartbeat; its report is the dispatcher's`);
      continue;
    }
    const r = await askStop(api, st.graph, w.nodeId, w.runId);
    if (r.asked && !r.delivered) {
      say(`${why}: ${w.key}: run ${w.runId} had already ended; nothing to report`);
      continue;
    }
    try {
      await api.complete(st.graph, w.nodeId, w.runId, {
        status: 'cancelled',
        error: 'stopped',
        data: { report: givenBackReport(why), runner: 'graph-dispatch' },
      });
      say(`${why}: ${w.key} stopped -> run ${w.runId} cancelled (stopped); the step is given back`);
    } catch (e) {
      say(
        `${why}: ${w.key}: the cancelled report for run ${w.runId} was not taken (${/** @type {Error} */ (e).message}); the dispatcher's own stop may have sent it`,
      );
    }
  }
  // 3. the lease
  if (st.lease?.nonce) {
    try {
      await new Lease(api, st.graph, { host: st.lease.host, pid: st.lease.pid, nonce: st.lease.nonce }).release();
    } catch {}
  }
  // 4. the files, once the dispatcher is gone
  for (const end = Date.now() + waitMs; Date.now() < end && st.dispatcher && alive(st.dispatcher); ) await sleep(100);
  if (st.stateDir) {
    removePaneFile(st.stateDir, st.dispatcher);
    if (!st.dispatcher || !alive(st.dispatcher)) {
      try {
        sweep(st.stateDir);
      } catch {}
      const pids = readJson(join(st.stateDir, 'pids.json'));
      if (pids && pids.dispatcher === st.dispatcher)
        try {
          rmSync(join(st.stateDir, 'pids.json'), { force: true });
        } catch {}
    }
  }
  say(`${why}: rescue done; ${workers.filter((w) => w.runId).length} open run(s) handled, lease released`);
}

/** The script: the state on stdin, the API built for its server and key, the log lines to the dispatcher's own log. */
async function main() {
  const deadline = setTimeout(() => process.exit(0), RESCUE_DEADLINE_MS);
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const st = JSON.parse(text);
  if (st.key) addSecret(st.key);
  const env = { ...process.env, [BASE_URL_VAR]: st.server, ...(st.key ? { ENFORCER_API_KEY: st.key } : {}) };
  const api = new API(resolveConfig({ env }).graphUrl, { headers: () => headers(env), retries: 1 });
  const say = (msg) => {
    if (st.stateDir && existsSync(st.stateDir)) writeLog(st.stateDir, `${new Date().toISOString().slice(11, 19)} ${msg}\n`, msg, { event: 'rescue' });
  };
  await rescue(st, { api, say, alive: pidAlive, startOf: procStartTime, killNonce: killNonceOf, sweep: sweepWorkerFiles });
  clearTimeout(deadline);
}

if (isMain(import.meta.url)) {
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
