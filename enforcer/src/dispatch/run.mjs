// @ts-nocheck TODO(typecheck): many inferred-shape errors from untyped option objects, not bugs; annotate with JSDoc when tightening
// The dispatcher runtime: one pass (tick), reaping, the lease, pids.json, usage-limit and CI holds,
// signals (SIGTERM, SIGHUP: stop now and give the steps back; in the foreground a first SIGINT drains), and `main` (the `enforcer dispatch` entry).
// Warm sessions and salvage live in the sibling modules. A stop is classified in stop.mjs (no model).
import { spawnSync } from 'node:child_process';
import { existsSync, chmodSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, appendFileSync } from 'node:fs';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { API, APIError, nodeReserved, usageRouteMissing } from './api.mjs';
import { Lease, LEASE_KEY, LEASE_TTL } from './lease.mjs';
import { worktreeFor, worktreeSetup, BaseMissing, StaleWorktree, resolveBase, defaultBranch, inputBindings, resolveInputBindings } from './worktree.mjs';
import {
  launchCmd,
  workerEnv,
  routeToken,
  mintWorkerCredential,
  revokeWorkerCredential,
  spawnWorker,
  killGroup,
  alive,
  pidAliveGroup,
  pidAlive,
  procStartTime,
  verifyWorker,
  killNonce,
  harnessRefusal,
  harnessCanResume,
  HARNESSES,
  LAND_PR,
  DEFAULT_WORKER_RULES,
  WORKER_RULES_MODES,
  sweepWorkerFiles,
  adapterFor,
  governorLane,
  drainGovernorLane,
} from './launch.mjs';
import { routeFor, nodeMaxTurns, escalate, isPrivate, reservedForAssignee } from './model.mjs';
import { loadRoutes, routeLines, routeNote, resolveRoute, ProbeCache, RouteError, DEFAULT_PROBE_TTL, HOLD_NOTE_SECONDS } from './routes.mjs';
import { mergeTarget, mergeRefusal, repoOf, resourcesOf, lapsed, select, affinityOrder } from './select.mjs';
import { WarmPool, laneOf, collectHandoffs, handoffAskFor, DEFAULT_WARM_MAX_NODES, DEFAULT_WARM_MAX_AGE } from './warm.mjs';
import { summarize, failedOutcome, workerPrompt, remediationPrompt, harnessLimitText, limitResetAt, judgeLines, denialClass } from './summarize.mjs';
import { classifyStop, planStopWrites, questionStopPlan, stopStep } from './stop.mjs';
import { countTurns, countCompactions } from './stream.mjs';
import { StreamMeter, DEFAULT_USAGE_EVERY } from './live-usage.mjs';
import { unsafeIdent } from './ident.mjs';
import { needsRunnerRecords, attachRunnerRecords, latestRun, runDone } from './check-records.mjs';
import { checkDestructiveMerge } from './git-guard.mjs';
import { landForCodex } from './codex-land.mjs';
import HEADLESS_PROFILE from '../../lib/governor/profiles/headless-worker.mjs';
import { loadRepoBases } from './prune.mjs';
import { answerInApp, dispatchDir, graphElsewhere, graphwatch, isHosted, mcpDownFix, noSuchRoute, operatorKey, takesDecisions } from './server.mjs';
import { DEFAULT_BASE_URL } from '../config.mjs';
import { clip, parseTs } from './util.mjs';
import {
  ATTEND_POLL_SECONDS,
  ATTEND_NOTE_SECONDS,
  HELD_BY_DECISION,
  attentionItems,
  newItems,
  attentionLine,
  loadSeen,
  saveSeen,
  notify,
} from './attention.mjs';
import { writeLog, redactFile, redactLogsDir, pruneLogs, addSecret, addEnvSecrets, DEFAULT_LOG_DAYS, DEFAULT_LOG_MAX_BYTES } from './logs.mjs';
import { workerLogName } from './stranded.mjs';
import { runAttributes } from './otel.mjs';
import { heartbeatAction, readRunState, clearRunState, RUN_STATE_VAR, runReadState, workerRun } from '../graph/run-state.mjs';
import { askStop, givenBackReport } from './give-back.mjs';
import { DOUBLE_INTERRUPT_MS, foregroundOut, guardOutput, signalExit, signalsFor } from './foreground.mjs';

/** Per-worker spend cap passed as --max-budget-usd unless the operator overrides it. */
export const DEFAULT_MAX_BUDGET_USD = HEADLESS_PROFILE.spend.defaultMaxBudgetUsd;
export const DEFAULT_TYPES = 'task,bug,chore,merge,scout,milestone,ops'; // gate stays human
/** --for: the server's frontier assignment filter (me: assigned to me, my groups or nobody; mine: to me or my groups). */
export const FOR_VALUES = ['me', 'mine'];
export const CI_UNAVAILABLE = 7;
export const CI_STATUS_URL = 'https://www.githubstatus.com/api/v2/components.json';
export const LAND_CODES = { 0: 'merged', 2: 'CI failed', 3: 'conflict with the base', 4: 'timed out', 5: 'usage or gh error', 7: 'CI unavailable' };
export const NOT_FOUND_HINT = ' Check the workspace (enforcer workspace) and graph id: a graph in another workspace is a 404';
const GRAPH_TOOL_RE = /__graph_(next_work|heartbeat|report|remember|plan_status)$/;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
const now = () => Date.now() / 1000;
const ENDPOINT_LOST = /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|fetch failed|connection (refused|error|reset)/i;

// What a run heartbeat's answer asks of the worker (src/graph/run-state.mjs): shared with the hooks that heartbeat an agent
// worker's run, so both read the state the same way.
export { heartbeatAction };

/** The file a dispatched agent worker's hooks keep its run state in, in the dispatcher's state dir. */
export const runStatePath = (state, key) => join(state, `run-state-${String(key).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

/** The lease a run is read against when the node names none (the servers' default, and the hooks'). */
const DEFAULT_LEASE_SECONDS = 300;
/** A hookless worker's run is read every third of its lease, never more often than this. */
export const HOOKLESS_POLL_MIN = 15;
/** The longest one retry-wait sleep: the dispatcher wakes at least this often while it waits on a node's not_before. */
export const RETRY_WAIT_MAX = 600;

/** Seconds between two reads of a hookless worker's run: a third of the node's lease, at least HOOKLESS_POLL_MIN. */
export const hooklessPollSeconds = (node, override = null) =>
  override != null ? override : Math.max(HOOKLESS_POLL_MIN, (Number(node?.lease_seconds) > 0 ? Number(node.lease_seconds) : DEFAULT_LEASE_SECONDS) / 3);

/**
 * The nodes this dispatcher would work that wait only on the clock: a future not_before (a retry wait set after a
 * failed report, or a scheduled start), or the hosted work state's opens_at, or a wait_until. Each {key, at} (epoch
 * seconds), earliest first. A node that is finished, running, verifying or held for a person is not waiting; nor is
 * one outside --types, reserved for someone else, or one this dispatcher already gave up on (stopped, denied, out of
 * attempts).
 */
export function retryWaits(
  nodes,
  { types = null, stopped = new Set(), denied = new Map(), attempts = new Map(), maxAttempts = Infinity, at = Date.now() / 1000 } = {},
) {
  const out = [];
  for (const n of nodes || []) {
    if (!n || n.key === LEASE_KEY || n.data?.dispatcher_lease || n.data?.triage_of) continue;
    if (['done', 'cancelled', 'running', 'verifying', 'needs_review', 'skipped'].includes(n.status) || n.archived_at) continue;
    if (types && !types.has(n.type)) continue;
    if (n.viewer_can_claim === false || n.claim_block) continue;
    if (stopped.has(n.key) || denied.has(n.key) || (attempts.get(n.key) || 0) >= maxAttempts) continue;
    const when = [n.not_before, n.opens_at, n.wait_until].map((v) => parseTs(v)).filter((v) => v != null && v / 1000 > at);
    if (when.length) out.push({ key: n.key, at: Math.min(...when) / 1000 });
  }
  return out.sort((a, b) => a.at - b.at || String(a.key).localeCompare(String(b.key)));
}

/** The harness a worker was launched on; a worker without one (an older record) is claude. */
export const workerHarness = (w) => w?.harness || 'claude';

/**
 * A worker's pids.json meta beyond start and nonce: the harness, model and route it was launched on. `token_env` is the NAME of
 * the variable its route reads the endpoint's token from (never the token): `enforcer dispatch tail`, a process of its own,
 * redacts that token from the live stream when the same variable is set in its environment.
 */
export const routeMeta = (w) => ({
  harness: workerHarness(w),
  ...(w.model ? { model: w.model } : {}),
  ...(w.tier ? { tier: w.tier } : {}),
  ...(w.route ? { route: w.route } : {}),
  ...(w.endpoint ? { endpoint: w.endpoint.url, api: w.endpoint.api } : {}),
  ...(w.endpoint?.token_env ? { token_env: w.endpoint.token_env } : {}),
  ...(w.fallbackFrom ? { fallback_from: w.fallbackFrom.route, fallback_reason: w.fallbackFrom.reason } : {}),
});

/** The workers a pids.json records, each with the harness it was launched on. A file from an older dispatcher has no
 *  harness field: every worker in it reads as claude, the only harness that dispatcher ran. */
export function pidsEntries(rec) {
  const meta = (rec && rec.meta) || {};
  return Object.entries((rec && rec.workers) || {}).map(([key, pid]) => ({ key, pid, meta: meta[key], harness: workerHarness(meta[key]) }));
}

/** The GitHub Actions component status from the githubstatus.com feed, or null when unreadable (unknown is not a hold). */
export async function actionsStatus(fetchText = null, url = CI_STATUS_URL) {
  try {
    const text = fetchText ? await fetchText() : await (await fetch(url, { signal: AbortSignal.timeout(10000) })).text();
    return (JSON.parse(text).components || []).find((c) => c.name === 'Actions')?.status ?? null;
  } catch {
    return null;
  }
}

/** Where gh keeps its configuration: not secrets, passed to the lander so gh finds the operator's sign-in. */
const GH_CONFIG_ENV = ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'GH_HOST'];

/** What gh says about a pull request (headRefName, url, isCrossRepository), or null when it cannot be read. */
export function ghPrView(pr, slug, cwd) {
  const r = spawnSync('gh', ['pr', 'view', String(pr), ...(slug ? ['-R', slug] : []), '--json', 'headRefName,url,isCrossRepository'], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
  });
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

/** --merge-allow owner/repo (repeatable) and --merge-allow-file (one owner/repo per line, # comments): repos a merge node may land in. */
export function mergeAllowList(flags = [], file = null) {
  const out = [...(flags || [])];
  if (file)
    for (const l of readFileSync(file, 'utf8').split('\n')) {
      const s = l.replace(/#.*/, '').trim();
      if (s) out.push(s);
    }
  for (const s of out) if (!/^[\w.-]+\/[\w.-]+$/.test(s)) throw new Error(`--merge-allow ${JSON.stringify(s)} is not owner/repo`);
  return out;
}

export function defaultArgs(o = {}) {
  return {
    workers: 3,
    repoRoot: join(homedir(), 'apps'),
    repoBases: null,
    dryRun: false,
    model: null,
    maxTurns: 150,
    maxBudgetUsd: DEFAULT_MAX_BUDGET_USD,
    maxAttempts: 2,
    types: DEFAULT_TYPES,
    interval: 30,
    attend: false,
    attendPoll: ATTEND_POLL_SECONDS,
    exitWhenIdle: false,
    for: null, // --for me|mine: take only nodes assigned to the caller (me: or to nobody); null takes any node
    heartbeat: 120,
    usageEvery: DEFAULT_USAGE_EVERY, // seconds between live usage posts of one worker, at the least (live-usage.mjs)
    landTimeout: 3000,
    stateDir: null,
    stopFile: null,
    onLimit: 'wait',
    limitBackoff: 1800,
    apiGrace: 600, // seconds a graph that answers 404 is retried before the dispatcher exits (a roll, a blip)
    ciBackoff: 300,
    ciProbeInterval: 300,
    ciStatusUrl: CI_STATUS_URL,
    pluginDir: [],
    takeover: false,
    noLease: false,
    workerRules: DEFAULT_WORKER_RULES,
    context: 'on',
    harness: 'claude',
    experimental: false,
    agentBin: null,
    warm: false,
    warmMaxNodes: DEFAULT_WARM_MAX_NODES,
    warmMaxAge: DEFAULT_WARM_MAX_AGE,
    handoff: 'on',
    grok: null,
    codex: null,
    leaseRenew: LEASE_TTL / 3,
    hooklessPoll: null, // seconds between reads of a hookless worker's run; null is a third of the lease, at least 15
    killGrace: 30,
    mergeAllow: [],
    prView: null,
    routesFile: null, // --routes FILE; else ENFORCER_ROUTES, the graph's node_defaults.routes, <config home>/dispatch/routes.json
    noRoutes: false,
    routeProbeTtl: DEFAULT_PROBE_TTL,
    routesEnv: null, // the environment the table's sources and token_env are read from (process.env when null)
    foreground: false, // --foreground: a first SIGINT drains, a second stops now (foreground.mjs)
    ...o,
  };
}

/** The graph client for the plan, and the v3 client for worker credentials (POST/DELETE /agents/{id}/credentials live only in v3). */
export async function dispatchClients(env, headers) {
  const { resolveConfig } = await import('../config.mjs');
  const cfg = resolveConfig({ env });
  const on = (to) => new API(to, { headers: () => headers(env, { to }) });
  return { api: on(cfg.graphUrl), credApi: on(cfg.enforcerUrl) };
}

/**
 * The branch a codex worker's pull request targets: the node's data.base, else the repo's default branch as the
 * worktree resolved it (origin/HEAD, gh, origin/main|master), else main. Before 1.11.0 this was data.base or a literal
 * 'main', so a repo whose default branch is master got "Base ref must be a branch" and nothing landed.
 */
export function codexLandBase(node, repoRoot, repo, branchOf = defaultBranch) {
  const own = String(node?.data?.base || '').trim();
  if (own) return own.replace(/^origin\//, '');
  let ref = null;
  try {
    ref = repoRoot && repo ? branchOf(join(repoRoot, repo)) : null;
  } catch {
    ref = null;
  }
  return ref ? String(ref).replace(/^origin\//, '') : 'main';
}

const IGNORE = () => {};

export class Dispatcher {
  // credApi is v3: worker credentials are minted and revoked there, the graph service has no /agents routes.
  // hooks: what a host running the dispatcher in its own process (the Herdr dispatcher pane, src/herdr/dispatch-pane.mjs)
  // is told and may replace: started(dispatcher) once the signal handlers are in place, pass(dispatcher) after each pass
  // has read the plan, and notify(title, body) in place of the desktop notification (attention.mjs notify). A hook that
  // throws is ignored: it must never stop the dispatcher.
  constructor(api, args, out = (s) => process.stdout.write(s), credApi = api, hooks = {}) {
    this.hooks = hooks || {};
    this.api = api;
    this.credApi = credApi;
    this.args = args;
    this.out = out;
    this.g = args.graph;
    this.state = args.stateDir;
    this.logs = join(this.state, 'logs');
    this.types = args.types === 'all' ? null : new Set(String(args.types).split(','));
    this.lease = new Lease(api, this.g, { say: (m) => this.say(m), takeover: args.takeover, noLease: args.noLease, dryRun: args.dryRun });
    this.workers = new Map();
    this.routes = null; // the route table in force (docs/graph/ROUTES.md); null is today's --harness and TIER_MODEL
    this.probes = new ProbeCache({ ttl: args.routeProbeTtl ?? DEFAULT_PROBE_TTL, env: args.routesEnv || process.env });
    this.saidOnce = new Set(); // notes said once per dispatcher (adapter prepare notes)
    this.usageRouteSaid = false; // a graph server without the run usage route (404/405) is said once per dispatcher
    this.holds = new Map(); // endpoint url -> {tier, reason, keys}: nodes held this pass by a down endpoint (fallback wait)
    this.holdNoted = new Map();
    this.refused = new Set(); // keys refused this pass (unknown route, or a private node with no endpoint route)
    this.attempts = new Map();
    this.epoch = null; // the graph's epoch, read at each launch; it names the worker logs
    this.failures = new Map();
    this.stopped = new Set(); // keys whose stop is recorded: not relaunched (attempts spent, or a denial that does not remediate)
    this.questionsNoted = new Set(); // open question ids already copied to a dispatcher note
    this.questionsRouteMissing = false;
    this.denied = new Map();
    this.lastSkip = new Map();
    this.peak = 0;
    this.blocked = false;
    this.mcpDown = 0;
    this.drainSaid = false;
    this.limitedUntil = 0;
    this.limitNoted = 0;
    this.ciHold = 0;
    this.ciChecked = now();
    this.ciFetch = null; // ciFetch: test hook returning the feed's JSON text
    this.leaseAt = 0;
    this.notFoundSince = 0; // epoch seconds of the first 404 in the current run of them; 0 = none
    this.verdictNoted = 0;
    this.sessions = new Map(); // node key -> claude session that ended with a clean report, for a --resume remediation
    // sessions that ended in a clean report, for the next node in their repo and lane (--warm; warm.mjs)
    this.warm = new WarmPool({ maxNodes: args.warmMaxNodes ?? DEFAULT_WARM_MAX_NODES, maxAge: args.warmMaxAge ?? DEFAULT_WARM_MAX_AGE });
    this.handoffCache = new Map(); // finished node -> its handoff note (or null), read once
    this.lastNodes = [];
    this.coldNext = new Set(); // node keys whose warm resume did not start: their next launch is cold
    this.attendNoted = 0;
    this.attentionOpen = 0; // --attend: how many items need a person, from the last pass that read them
    this.notices = Promise.resolve(); // the host's notifications (hooks.notify), one after another, never awaited by a pass
    this.terminating = null; // the signal name once a stop-now signal arrived: an explicit state flag, not an exception
    this.draining = false; // --foreground: a first Ctrl-C drains as the stop file does
    this.interruptAt = 0;
    this.stopRouteMissing = false; // the server has no cancel-request route: stopped runs are reported without asking (giveBack)
    this.wake = null;
  }

  say(msg, fields = {}) {
    const line = `${new Date().toISOString().slice(11, 19)} ${msg}\n`;
    this.out(line);
    if (!this.args.dryRun) writeLog(this.state, line, msg, { key: fields.key ?? msg.match(/^\S+ (\S+?)[:\s]/)?.[1] ?? null, run: fields.run ?? null, fields });
  }

  stopping() {
    return this.draining || existsSync(this.args.stopFile);
  }

  /** Why this dispatcher is draining, for its log lines. */
  drainWhy() {
    return this.draining ? 'interrupted' : 'stop file present';
  }

  /** A worker exited: end the current sleep now (or the next one, when none is running) so the next pass reaps it and
   *  launches what its report unblocked, instead of waiting out --interval. Workers on a chain finish in seconds. */
  wakeUp() {
    this.woken = true;
    this.wake?.();
  }

  async sleep(ms) {
    if (this.terminating) return;
    if (this.woken) {
      this.woken = false;
      return;
    }
    await new Promise((res) => {
      const t = setTimeout(res, ms);
      this.wake = () => {
        clearTimeout(t);
        res();
      };
    });
    this.wake = null;
    this.woken = false;
  }

  requestTerminate(signame) {
    if (this.terminating) return; // a second stop-now signal (a closed pane sends SIGHUP twice) changes nothing
    this.terminating = signame;
    this.wake?.();
  }

  /**
   * A signal. SIGTERM and SIGHUP (and SIGINT in the background) stop now: every worker is stopped and its step given back
   * (shutdown). In the foreground the first SIGINT drains, as `enforcer dispatch stop` does: no new launches, running
   * workers finish, then exit 0; a second within DOUBLE_INTERRUPT_MS stops now.
   */
  onSignal(sg) {
    if (this.terminating) return;
    if (sg === 'SIGINT' && this.args.foreground) {
      const t = Date.now();
      if (this.interruptAt && t - this.interruptAt <= DOUBLE_INTERRUPT_MS) {
        this.requestTerminate(sg);
        return;
      }
      this.interruptAt = t;
      this.draining = true;
      this.say(
        `SIGINT: no new workers; ${this.workers.size} running worker(s) finish, then the dispatcher exits. Ctrl-C again within ${DOUBLE_INTERRUPT_MS / 1000} s stops them now and gives their steps back`,
      );
      this.wake?.();
      return;
    }
    this.requestTerminate(sg);
  }

  // ---- reading the plan
  async candidates(nodes) {
    const front = await this.api.frontier(this.g, this.args.for || null);
    this.lastFrontier = front; // attention() reuses this pass's frontier instead of fetching it again
    const ours = new Set(this.workers.keys());
    const out = [];
    const seen = new Set();
    for (let n of front) {
      if (n.work_state != null && n.work_state !== 'looking_for_work') continue;
      if (lapsed(n)) n = { ...n, _lapsed: true };
      out.push(n);
      seen.add(n.id);
    }
    // A lapsed node the frontier did not list is re-claimed too; with --for the frontier's own answer (which already lists
    // reclaimable nodes) is the whole set, so a lapsed node assigned to someone else is never taken from the node list.
    if (!this.args.for)
      for (let n of nodes) {
        if (!seen.has(n.id) && !ours.has(n.key) && lapsed(n)) out.push({ ...n, _lapsed: true });
      }
    return out.filter((n) => {
      if (this.types && !this.types.has(n.type)) return false;
      if (n.key === LEASE_KEY || n.data?.dispatcher_lease) return false;
      if (n.data?.triage_of) return false; // launched by the dispatcher that made it, never from the frontier
      if (this.stopped.has(n.key) || this.denied.has(n.key)) return false;
      return (this.attempts.get(n.key) || 0) < this.args.maxAttempts;
    });
  }

  heldElsewhere(nodes) {
    const held = new Set();
    for (const n of nodes) {
      if (n.status === 'running' && !this.workers.has(n.key) && !lapsed(n)) for (const r of resourcesOf(n)) held.add(r);
    }
    for (const w of this.workers.values()) for (const r of w.resources) held.add(r);
    return held;
  }

  async tick() {
    const nodes = await this.api.nodes(this.g);
    this.lastNodes = nodes;
    this.graphKeys = new Set(nodes.map((n) => n.key).filter(Boolean));
    const cands = await this.candidates(nodes);
    const slots = this.args.workers - [...this.workers.values()].filter((w) => w.kind === 'agent').length;
    const held = this.heldElsewhere(nodes);
    if (this.args.warm) for (const [e, why] of this.warm.prune()) this.say(`warm: retired session ${e.session} (after ${e.lastKey}): ${why}`);
    const agents = affinityOrder(
      cands.filter((n) => !mergeTarget(n)),
      this.args.warm ? this.warm.counts() : {},
      (n) => this.laneFor(n),
    );
    const merges = cands.filter((n) => mergeTarget(n));
    const a = select(agents, held, Math.max(slots, 0), this.workers);
    for (const n of a.chosen) for (const r of resourcesOf(n)) held.add(r);
    const m = select(merges, held, merges.length, this.workers);
    const chosen = [...a.chosen, ...m.chosen];
    for (const [n, why] of [...a.skipped, ...m.skipped]) {
      if ((why !== 'no free worker slot' || this.args.dryRun) && this.lastSkip.get(n.key) !== why) this.say(`skip ${n.key}: ${why}`);
      this.lastSkip.set(n.key, why);
    }
    if (this.stopping() && !this.drainSaid) {
      this.drainSaid = true;
      this.say(`${this.drainWhy()}: draining; ${this.workers.size} worker(s) running (${[...this.workers.keys()].join(', ') || '-'}), no new launches`);
    }
    if (this.stopping() || this.blocked) {
      if (chosen.length) this.say(`${this.blocked ? 'blocked' : 'stop file present'}: not launching ${chosen.map((n) => n.key).join(', ')}`);
      return { nodes, launched: [], frontier: this.lastFrontier };
    }
    const launched = [];
    this.holds = new Map();
    this.refused = new Set();
    for (const n of chosen) {
      try {
        // held (endpoint down), refused (private, or an unknown route) and skipped (node_reserved) launch nothing
        // and spend no attempt. A skip is not kept in `refused`: that set holds the dispatcher up, and a node
        // reserved for someone else is not this dispatcher's work.
        const outcome = await this.launch(n);
        if (outcome !== 'held' && outcome !== 'refused' && outcome !== 'skipped') launched.push(n);
      } catch (e) {
        if (e instanceof APIError) throw e;
        this.say(`launch ${n.key} failed (${e.name}: ${e.message}); continuing`);
      }
    }
    this.noteHolds();
    return { nodes, launched, frontier: this.lastFrontier };
  }

  // ---- routes
  /** Load and validate the route table before anything is claimed: a bad table (or a route on a harness that cannot
   *  run workers) is exit 5 at startup, never a failed node later. Prints the table it will use. */
  async setupRoutes() {
    const a = this.args;
    const env = a.routesEnv || process.env;
    let graphRoutes;
    if (!a.noRoutes && !a.routesFile && !env.ENFORCER_ROUTES) {
      try {
        graphRoutes = ((await this.api.graph?.(this.g)) || {}).node_defaults?.routes;
      } catch (e) {
        this.say(`could not read graph node_defaults.routes (${e.message}); using the next source`);
      }
    }
    let loaded;
    try {
      loaded = loadRoutes({ file: a.routesFile, noRoutes: a.noRoutes, graphRoutes, env, experimental: a.experimental, harness: a.harness });
    } catch (e) {
      if (!(e instanceof RouteError)) throw e;
      this.say(e.message);
      return e.exitCode;
    }
    this.routes = loaded.table;
    if (loaded.table) for (const l of await routeLines(loaded, a, { probes: this.probes })) this.say(l);
    return 0;
  }

  /** The route a node launches on this pass (probe and fallback included); see resolveRoute. A private node with no table is a refusal. */
  async pickRoute(n) {
    return resolveRoute(n, this.routes, this.args, this.routes ? this.probes : null);
  }

  /** 409 node_reserved, or a read that already says so: skip once, spend no attempt, do not treat it as a claim error. */
  noteReserved(n) {
    const why = 'skip: node reserved for its assignee';
    if (this.lastSkip.get(n.key) !== why) this.say(`skip ${n.key}: node reserved for its assignee`);
    this.lastSkip.set(n.key, why);
    return 'skipped';
  }

  noteHold(n, pick) {
    const url = pick.route.endpoint.url;
    const h = this.holds.get(url) || { tier: pick.fallbackFrom?.route || pick.route.route, reason: pick.reason, keys: new Set() };
    h.keys.add(n.key);
    this.holds.set(url, h);
  }

  /** `route <tier>: endpoint <url> down (<reason>); holding <keys>`, once per endpoint per 10 minutes. */
  noteHolds() {
    for (const [url, h] of this.holds) {
      if (now() - (this.holdNoted.get(url) || 0) < HOLD_NOTE_SECONDS) continue;
      this.say(`route ${h.tier}: endpoint ${url} down (${h.reason}); holding ${[...h.keys].sort().join(', ')}`);
      this.holdNoted.set(url, now());
    }
    for (const url of [...this.holdNoted.keys()]) if (!this.holds.has(url)) this.holdNoted.delete(url);
  }

  // ---- base resolution
  async graphBases() {
    if (this._gbases === undefined) {
      try {
        const b = ((await this.api.graph?.(this.g)) || {}).node_defaults?.bases;
        this._gbases = b && typeof b === 'object' ? Object.fromEntries(Object.entries(b).map(([k, v]) => [k, String(v)])) : {};
      } catch (e) {
        if (now() - (this._gbasesNoted || 0) > 60) {
          this.say(`could not read graph node_defaults.bases (${e.message}); using none this pass, will retry`);
          this._gbasesNoted = now();
        }
        return {};
      }
    }
    return this._gbases;
  }
  registry() {
    return (this._registry ??= loadRepoBases(this.args.repoBases));
  }

  // ---- launching
  /** The harness a node's worker runs on: node data.harness, else its tier's route, else --harness (default claude). */
  harnessFor(n) {
    return routeFor(n, this.routes, this.args).harness;
  }

  /** The warm pool's lane for a node: the harness and model its route picks (warm.mjs laneOf). */
  laneFor(n) {
    const r = routeFor(n, this.routes, this.args);
    return laneOf(r.harness, r.model);
  }

  /** Notes earlier workers in this node's repo left (warm.mjs); none with --handoff off or when the read fails. */
  async handoffsFor(n) {
    if (this.args.handoff === 'off' || !repoOf(n)) return [];
    try {
      return await collectHandoffs(this.api, this.g, this.lastNodes || [], n, { cache: this.handoffCache });
    } catch (e) {
      this.say(`${n.key}: handoffs: could not read them (${e.message}); launching without`);
      return [];
    }
  }

  /** The resolved inputs the worktree is built from. A frontier row has no claim card yet: its data.inputs holds bindings
   *  (`test-author.tests_branch`), so resolve the branch-like ones from the upstream runs' outputs here. */
  async launchInputs(n) {
    const plain = n.inputs && typeof n.inputs === 'object' && !Array.isArray(n.inputs) && n.inputs !== n.data?.inputs ? n.inputs : null;
    const given = n.input_values ?? plain;
    if (given) return given;
    if (!inputBindings(n).length || !this.api.nodes || !this.api.runs) return null;
    try {
      const { values, missing } = await resolveInputBindings(n, { nodes: () => this.api.nodes(this.g), runs: (id) => this.api.runs(this.g, id) });
      if (missing.length) this.say(`${n.key}: worktree-base: input binding unresolved (${missing.join(', ')})`);
      return values && Object.keys(values).length ? values : null;
    } catch (e) {
      this.say(`${n.key}: worktree-base: could not resolve input bindings (${e.message})`);
      return null;
    }
  }

  async launch(n) {
    const a = this.args;
    const bad = unsafeIdent(n);
    if (bad) {
      this.say(`REFUSE ${n.key}: ${bad}; fix the node (letters, digits, . _ - only)`);
      return;
    }
    const tag = n._lapsed ? ' (lease lapsed; re-claim)' : '';
    if (reservedForAssignee(n)) return this.noteReserved(n);
    const mt = mergeTarget(n);
    if (mt) return this.launchMerge(n, mt, tag);
    // chosen once, here, and carried on the worker (and in pids.json): reap, shutdown and resume read it, never this.args
    const pick = await this.pickRoute(n);
    if (pick.refuse) {
      const why = `refused: ${pick.reason}`;
      if (this.lastSkip.get(n.key) !== why) this.say(`REFUSE ${n.key}: ${pick.reason}`);
      this.lastSkip.set(n.key, why);
      this.refused.add(n.key);
      return 'refused';
    }
    if (pick.hold) {
      this.noteHold(n, pick);
      return 'held';
    }
    const r = pick.route;
    // a private node that reached here without an endpoint, or on a claude-* model, must not launch
    if (isPrivate(n) && (pick.fallbackFrom || !r.endpoint || /^claude-/i.test(String(r.model || '')))) {
      const why = `refused: ${pick.reason || 'private node has no endpoint route'}`;
      if (this.lastSkip.get(n.key) !== why) this.say(`REFUSE ${n.key}: ${pick.reason || 'private node has no endpoint route'}`);
      this.lastSkip.set(n.key, why);
      this.refused.add(n.key);
      return 'refused';
    }
    const { harness } = r;
    const unreachable = a.baseUrl ? adapterFor(harness).serverProblem?.(a.baseUrl) : null;
    if (unreachable) {
      if (this.lastSkip.get(n.key) !== unreachable) this.say(`REFUSE ${n.key}: ${unreachable}`);
      this.lastSkip.set(n.key, unreachable);
      this.refused.add(n.key);
      return 'refused';
    }
    // a retry after a failure moves up a rung (escalate): unless a person pinned data.model, or the route has an endpoint
    const priorFails = (this.failures.get(n.key) || []).length;
    const model = r.source.model === 'node' || r.endpoint ? r.model : escalate(r.model, priorFails, a.model);
    const escalated = model !== r.model ? ` (escalated from ${r.model} after ${priorFails} failed attempt(s))` : '';
    if (r.source.harness === 'node') {
      const why = HARNESSES.includes(harness) ? harnessRefusal(harness, a.experimental) : `data.harness must be one of ${HARNESSES.join(', ')}`;
      if (why) {
        this.say(`REFUSE ${n.key}: ${why}; fix the node's data.harness`);
        return;
      }
    }
    const rnote = (this.routes ? ` ${routeNote(r, pick.fallbackFrom)}` : '') + escalated;
    let path;
    let branch;
    let note;
    try {
      const g0 = (await this.api.graph?.(this.g).catch(() => null)) || {};
      if (Number.isInteger(g0.epoch)) this.epoch = g0.epoch;
      const inputs = await this.launchInputs(n);
      [path, branch, note] = worktreeFor(n, a.repoRoot, this.state, {
        dry: a.dryRun,
        graphBases: await this.graphBases(),
        registry: this.registry(),
        graphId: this.g,
        graphCode: g0.code ?? null,
        graphEpoch: g0.epoch ?? null,
        inputs,
        say: (m) => this.say(`${n.key}: ${m}`),
      });
    } catch (e) {
      if (e instanceof BaseMissing) {
        this.say(`refuse ${n.key}: ${e.message}; fix the repo's remote, or set data.base / the registry`);
        return;
      }
      if (e instanceof StaleWorktree) {
        // said once per node: it is refused every pass until a person lands or cleans the checkout
        if (this.lastSkip.get(n.key) !== 'stale-worktree') this.say(`REFUSE ${n.key}: ${e.message}`);
        this.lastSkip.set(n.key, 'stale-worktree');
        return;
      }
      throw e;
    }
    const repo = repoOf(n);
    if (branch && repo && existsSync(join(a.repoRoot, repo))) {
      try {
        const r = worktreeSetup(join(a.repoRoot, repo), path, { dry: a.dryRun });
        this.say(`worktree-setup ${n.key}: copied ${r.copied}, linked ${r.linked}${r.notes.map((x) => '; ' + x).join('')}`);
      } catch (e) {
        this.say(`worktree-setup ${n.key}: failed: ${e.message}`);
      }
    }
    const failures = this.failures.get(n.key) || [];
    const turnsCap = nodeMaxTurns(n);
    let prompt;
    let t2 = tag;
    const canResume = harnessCanResume(harness) && !a.dryRun;
    // a remediation launch whose previous session reported cleanly continues that session instead of starting cold
    const prior = failures.length && canResume ? this.sessions.get(n.key) : null;
    if (prior) this.sessions.delete(n.key);
    // --warm: a first launch continues the newest clean session in this repo and lane, if one is idle
    const lane = laneOf(harness, model);
    const warmed = !failures.length && a.warm && canResume && repo && !this.coldNext.has(n.key) ? this.warm.take(repo, lane) : null;
    this.coldNext.delete(n.key);
    const handoffs = await this.handoffsFor(n);
    const extra = { handoffs, ask: a.handoff === 'off' ? '' : handoffAskFor(n, handoffs) };
    if (failures.length) {
      prompt = remediationPrompt(this.g, n, path, branch, failures, extra);
      t2 += ` (remediation after ${failures.length} failed attempt(s))`;
    } else prompt = workerPrompt(this.g, n, path, branch, warmed ? warmed.lastKey : null, extra);
    if (extra.handoffs.length) t2 += ` handoffs=${extra.handoffs.map((h) => h.key).join(',')}`;
    if (warmed) t2 += ` (warm: node ${warmed.nodes + 1} of session ${warmed.session}, after ${warmed.lastKey})`;
    const session = prior || warmed?.session || randomUUID();
    const mode = prior ? 'warm --resume' : warmed ? 'warm' : 'cold';
    // The harness's per-worker files (claude: an agent run's own MCP connection, see writeAgentMcpConfig), as paths only:
    // they are written after the credential is minted, just before the spawn.
    const adapter = adapterFor(harness);
    // the OTel resource attributes naming this graph and node (./otel.mjs); the run is claimed by the worker, after it starts
    const otel = runAttributes({ graphId: this.g, node: n });
    const plan = adapter.plan({ state: this.state, key: n.key, args: a, route: r, otel, cwd: path });
    // non-claude harnesses get git rules (codex cannot write git metadata in its sandbox: the dispatcher lands, landCodex)
    const rules = adapter.promptRules();
    if (rules) prompt += '\n' + rules;
    const cmd = launchCmd(prompt, model, a, n.key, {
      session,
      resume: Boolean(prior || warmed),
      maxTurns: turnsCap,
      ...plan,
      harness,
      endpoint: Boolean(r?.endpoint),
    });
    const res = [...resourcesOf(n)].sort().join(',') || '-';
    if (a.dryRun) {
      this.say(
        `would launch ${n.key} [${n.type}, tier ${n.data?.tier ?? '-'}] harness=${harness} model=${model}${rnote} worktree=${path} branch=${branch || '-'} (${note}) resources=${res}${turnsCap ? ` max_turns=${turnsCap}` : ''}${t2}`,
      );
      return;
    }
    const attempt = (this.attempts.get(n.key) || 0) + 1;
    this.attempts.set(n.key, attempt);
    const logPath = join(this.logs, workerLogName(n.key, attempt, this.epoch));
    // The worker gets a minted one-day token when ENFORCER_WORKER_AGENT_ID is set; the agent key stays in the dispatcher.
    // Without it the agent key is the only credential there is, so it is passed on (see docs/graph/DISPATCHER.md).
    let token = null;
    let minted = null;
    try {
      minted =
        typeof this.credApi.call === 'function'
          ? await mintWorkerCredential(this.credApi, process.env, `worker-${n.key}`.slice(0, 60), { warn: (m) => this.say(`${n.key}: ${m}`) })
          : null;
    } catch (e) {
      if (noSuchRoute(e, a.baseUrl || DEFAULT_BASE_URL)) {
        // Not a refusal: this server has no agents to mint for, so the worker runs on the key the dispatcher was given.
        const m = `this server issues no worker credentials (ENFORCER_WORKER_AGENT_ID is for one that does); workers run on the dispatcher's own key`;
        if (!this.saidOnce.has(m)) this.say(m);
        this.saidOnce.add(m);
      } else {
        // Fail closed: never fall through to the full-power agent key. The node stays on the frontier and the next pass tries again.
        this.say(`worker token mint failed: ${e.status ?? e.code ?? e.message} (${n.key} not launched; retrying next pass)`);
        this.attempts.set(n.key, attempt - 1);
        return;
      }
    }
    if (minted) token = minted.secret;
    if (token) addSecret(token);
    else token = this.args.agentKey || this.args.operatorKey || null;
    // With a credential of its own the worker gets an empty ENFORCER_HOME, so the operator's shared sign-in is not on disk for it.
    let enforcerHome = null;
    // ...and its governor receipts a lane of their own, so they ship under its credential only (see governorLane).
    let governorHome = null;
    if (token) {
      enforcerHome = join(this.state, `home-${n.key}`);
      mkdirSync(enforcerHome, { recursive: true, mode: 0o700 });
      chmodSync(enforcerHome, 0o700);
      try {
        governorHome = governorLane(minted ? { agent: minted.agent } : { agentKey: token }, process.env, a.baseUrl);
      } catch (e) {
        this.say(`refuse ${n.key}: could not prepare its governor record: ${e.message}`);
        rmSync(enforcerHome, { recursive: true, force: true });
        if (minted) await revokeWorkerCredential(this.credApi, minted);
        return;
      }
    }
    let prepared = { env: {}, cleanup: [] };
    if (adapter.prepare) {
      try {
        prepared = await adapter.prepare(plan, {
          state: this.state,
          key: n.key,
          args: a,
          token,
          route: r,
          env: a.routesEnv || process.env,
          deps: this.harnessDeps || {},
        });
      } catch (e) {
        this.say(`refuse ${n.key}: could not ${adapter.prepareWhat || 'prepare its harness files'}: ${e.message}`);
        return;
      }
      // said once per dispatcher (e.g. codex workers without telemetry): the same reason every launch is noise
      for (const m of prepared.notes || []) {
        if (this.saidOnce.has(m)) continue;
        this.saidOnce.add(m);
        this.say(m);
      }
    }
    const env = workerEnv(this.g, process.env, {
      token,
      release: n.type === 'release',
      workerRules: this.args.workerRules,
      context: this.args.context,
      enforcerHome,
      governorHome,
      node: n,
      baseUrl: a.baseUrl || null,
      route: r,
      routeEnv: a.routesEnv || process.env,
      harness,
    });
    Object.assign(env, prepared.env);
    // where the worker's own hooks leave its run id and last heartbeat state (src/graph/run-state.mjs); a stale one never stops it
    const runState = runStatePath(this.state, n.key);
    clearRunState(runState);
    env[RUN_STATE_VAR] = runState;
    const proc = spawnWorker(cmd, {
      cwd: path,
      logPath,
      env,
      cleanup: prepared.cleanup,
      secrets: [a.agentKey, a.operatorKey, token, routeToken(r, a.routesEnv || process.env)].filter(Boolean),
    });
    proc.done.then(() => this.wakeUp());
    proc.done.then(async () => {
      // The run's usage, for a harness that cannot report it itself (codex), posted as the run's claimant: the
      // worker's own credential, so it goes before the revoke below. Never throws.
      if (adapter.usageAfterExit) await this.recordUsage(w, this.claimantApi(token));
      // Ship the lane's tail while the worker's credential still works: after the revoke nothing can ship it as this run.
      if (governorHome) await (this.drainLane || drainGovernorLane)(env);
      if (enforcerHome) rmSync(enforcerHome, { recursive: true, force: true });
      if (minted && !(await revokeWorkerCredential(this.credApi, minted)))
        this.say(`${n.key}: could not revoke its worker credential${minted.id ? ` ${minted.id}` : ''}; it expires on its own in a day`);
    });
    const w = {
      kind: 'agent',
      node: n,
      key: n.key,
      logPath,
      proc,
      started: now(),
      resources: resourcesOf(n),
      path,
      branch,
      model,
      harness,
      tier: r.tier,
      route: r.route,
      endpoint: r.endpoint,
      fallbackFrom: pick.fallbackFrom,
      turns: 0,
      maxTurns: Math.max(a.maxTurns, turnsCap || 0),
      session,
      mode,
      repo,
      lane,
      // the session's place in the warm pool: how many nodes it has worked, and when it was first launched
      warmNodes: warmed ? warmed.nodes + 1 : 1,
      warmBorn: warmed ? warmed.born : now(),
      runState,
      runId: null,
      // no hook writes the run-state file for this worker: the dispatcher reads its run itself (pollRunState)
      hookless: Boolean(adapter.hookless?.(r)),
      // the run's usage read live from a claude worker's stream and posted as its claimant (liveUsage)
      meter: harness === 'claude' ? new StreamMeter(logPath) : null,
      claimant: this.claimantApi(token),
    };
    this.workers.set(n.key, w);
    this.peak = Math.max(this.peak, this.workers.size);
    // listed now, not at the next pass an interval away: `dispatch tail` finds a running worker only here
    this.writePids();
    const acNote = a.autocompact && (a.autocompact !== 'auto' || !this.acSaid) ? ` autocompact=${a.autocompact}` : '';
    this.acSaid = true;
    this.say(
      `launch ${n.key} pid=${proc.pid} harness=${harness} model=${model}${rnote} mode=${mode} session=${session} cwd=${path} (${note}) log=${logPath}${acNote}${t2}`,
    );
  }

  async launchMerge(n, [pr, slug], tag) {
    const a = this.args;
    const repoDir = a.repoRoot && n.data?.repo ? join(a.repoRoot, n.data.repo) : null;
    const cwd = repoDir && existsSync(repoDir) ? repoDir : process.cwd();
    const cmd = [LAND_PR, pr, ...(slug ? ['-R', slug] : []), '--timeout', String(a.landTimeout)];
    if (a.dryRun) {
      this.say(`would land ${n.key} [merge, no agent]${tag}: ${cmd.join(' ')} (cwd ${cwd})`);
      return;
    }
    const why = mergeRefusal(n, (a.prView || ghPrView)(pr, slug, cwd), { allow: a.mergeAllow, graphKeys: this.graphKeys || null });
    if (why) {
      if (this.lastSkip.get(n.key) !== 'refused: ' + why) this.say(`REFUSE ${n.key}: will not land ${slug ? slug + '#' : ''}${pr}: ${why}`);
      this.lastSkip.set(n.key, 'refused: ' + why);
      return;
    }
    this.attempts.set(n.key, (this.attempts.get(n.key) || 0) + 1);
    let card;
    try {
      card = await this.api.claim(this.g, n.id, 'graph-dispatch');
    } catch (e) {
      // required assignment: this caller is not the assignee. Not an error and not an attempt.
      if (nodeReserved(e)) {
        this.attempts.set(n.key, Math.max(0, (this.attempts.get(n.key) || 0) - 1));
        return this.noteReserved(n);
      }
      this.say(`claim ${n.key} refused: ${e.message}`);
      return;
    }
    if (card?.over_cap) {
      this.say(`over cap: ${n.key} (${typeof card.over_cap === 'string' ? clip(card.over_cap, 120) : 'claim carried over_cap'}); not launching it`);
      this.attempts.set(n.key, Math.max(0, (this.attempts.get(n.key) || 0) - 1));
      return;
    }
    const logPath = join(this.logs, workerLogName(n.key, this.attempts.get(n.key), this.epoch, 'log'));
    // the lander gets the worker allowlist like every other worker (gh reads its sign-in from HOME), never the full environment
    const env = workerEnv(this.g, process.env, { runId: card.run_id, node: n, workerRules: a.workerRules, context: a.context });
    for (const k of GH_CONFIG_ENV) if (process.env[k]) env[k] = process.env[k];
    const proc = spawnWorker(cmd, { cwd, logPath, env });
    proc.done.then(() => this.wakeUp());
    this.workers.set(n.key, {
      kind: 'merge',
      node: n,
      key: n.key,
      logPath,
      proc,
      started: now(),
      resources: resourcesOf(n),
      runId: card.run_id,
      cmd,
      lastHb: now(),
    });
    this.peak = Math.max(this.peak, this.workers.size);
    this.writePids();
    this.say(`land ${n.key} pid=${proc.pid} run=${card.run_id}: ${cmd.join(' ')} log=${logPath}`);
  }

  // ---- holds
  ciUnavailable(key, why) {
    const until = now() + (this.args.ciBackoff ?? 300);
    if (this.limitedUntil < until) this.limitedUntil = this.ciHold = until;
    this.say(`CI-UNAVAILABLE ${key}: ${why}; holding launches and landings until ${stamp(until)}`);
  }

  async ciProbe(force = false) {
    const t = now();
    if (!force && t - this.ciChecked < this.args.ciProbeInterval) return;
    this.ciChecked = t;
    const st = await actionsStatus(this.ciFetch, this.args.ciStatusUrl);
    if (st === null) return;
    if (st !== 'operational') this.ciUnavailable('github-actions', `status feed says Actions is ${st}`);
    else if (this.ciHold && this.limitedUntil === this.ciHold) {
      this.limitedUntil = this.ciHold = 0;
      this.say('CI-UNAVAILABLE cleared: GitHub Actions is operational');
    }
  }

  // ---- supervision
  async heartbeatWorker(w) {
    if (w.hbStop) return; // already being stopped on an earlier answer: never stop it twice
    let hb;
    try {
      hb = await this.api.heartbeat(this.g, w.node.id, w.runId);
    } catch (e) {
      this.say(`heartbeat ${w.key} failed: ${e.message}`);
      return;
    }
    w.lastHb = now();
    const { act, state, why } = heartbeatAction(hb);
    if (state !== 'ok') this.say(`heartbeat ${w.key}: ${state}`);
    if (act === 'over_cap') await this.stopOverCap(w, why ?? true);
    else if (act === 'cancel' || act === 'drop') await this.stopForServer(w, state);
  }

  // ---- live usage (./live-usage.mjs)
  /** Post the live usage of every worker every `usageEvery` seconds, beside the main loop (which sleeps --interval). */
  startUsageTicker() {
    const every = this.args.usageEvery ?? DEFAULT_USAGE_EVERY;
    if (!(every > 0) || this.usageTimer) return;
    this.usageTimer = setInterval(() => {
      this.usageTick().catch((e) => this.say(`live usage: ${e.message}`));
    }, every * 1000);
    this.usageTimer.unref?.();
  }

  stopUsageTicker() {
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.usageTimer = null;
  }

  /** One pass of liveUsage over the workers; a pass still running is not started again. */
  async usageTick() {
    if (this.usageBusy) return;
    this.usageBusy = true;
    try {
      for (const w of [...this.workers.values()]) await this.liveUsage(w);
    } finally {
      this.usageBusy = false;
    }
  }

  /**
   * A claude worker's run usage so far (turns, tokens, cost_usd), read from its stream, posted on the run's heartbeat as
   * the run's claimant when the stream shows a new turn since the last post and at least `usageEvery` seconds have
   * passed. The heartbeat is the one call that stores a running total AND answers `over_cap` in the same reply on both
   * the hosted service and Graph Watch Lite; the worker's hooks heartbeat only every third of the lease. Sent only after
   * a new turn, so it never extends the lease of a worker that has stopped working. over_cap stops the worker as the
   * hooks' answer does (stopOverCap); cancel_requested as well; reclaimed and finished are left to the hooks (the
   * worker's own report closes its run). A failed post is said once per worker and never stops it. Returns the body sent.
   */
  async liveUsage(w, at = now()) {
    if (!w.meter || w.hbStop || !alive(w.proc)) return null;
    const m = w.meter.poll();
    if (!m.runId || m.reported || m.turns <= (w.usageTurns || 0)) return null;
    if (at - (w.usageAt || 0) < (this.args.usageEvery ?? DEFAULT_USAGE_EVERY)) return null;
    const body = m.usage({ model: w.model || null, endpoint: Boolean(w.endpoint) });
    if (!body) return null;
    w.usageAt = at;
    w.usageTurns = m.turns;
    let hb;
    try {
      hb = await (w.claimant || this.api).heartbeatUsage(this.g, w.node.id, m.runId, body);
    } catch (e) {
      if (!w.usageSaid) {
        w.usageSaid = true;
        this.say(`usage ${w.key}: live post on run ${m.runId} failed (${typeof e.detail === 'function' ? e.detail() : e.message}); said once`);
      }
      return null;
    }
    const { act, state, why } = heartbeatAction(hb);
    if (act === 'over_cap' || act === 'cancel') {
      this.say(`heartbeat ${w.key}: ${state} (live usage run=${m.runId} turns=${body.turns ?? '-'} cost_usd=${body.cost_usd ?? '-'})`);
      if (act === 'over_cap') await this.stopOverCap(w, why ?? true);
      else await this.stopForServer(w, state);
      this.wakeUp();
    }
    return body;
  }

  /** The server says this worker is over its cap: stop it cleanly, spend no attempt on it, do not report the run. */
  async stopOverCap(w, why) {
    w.overCap = true;
    w.hbStop = { state: 'over_cap', why: typeof why === 'string' ? why : null };
    this.say(`over cap: ${w.key}${typeof why === 'string' ? ` (${clip(why, 120)})` : ''}; stopping it`);
    if (alive(w.proc)) await killGroup(w.proc, this.args.killGrace * 1000);
  }

  /** cancel_requested (stop, then report it cancelled), reclaimed or finished (stop; the run is not ours to report). */
  async stopForServer(w, state) {
    w.hbStop = { state };
    this.say(
      state === 'cancel_requested'
        ? `cancel requested: ${w.key}; stopping it and reporting run ${w.runId} cancelled`
        : `${state}: ${w.key}; stopping it, run ${w.runId} is not ours to report`,
    );
    if (alive(w.proc)) await killGroup(w.proc, this.args.killGrace * 1000);
  }

  /**
   * An agent worker heartbeats its own run (the plugin hooks), so the dispatcher reads the state those hooks last saw
   * (src/graph/run-state.mjs) and acts on it as on its own heartbeat's answer: over_cap, cancel_requested, reclaimed and
   * finished stop the worker. Nothing is sent: a second heartbeat would extend the lease on the worker's behalf. A worker
   * that reported its run itself is not stopped for reclaimed or finished (its report closed the run). A worker that
   * already exited is not signalled, but its run is still settled by that state (finishStoppedAgent), never failed as an
   * orphan.
   */
  async watchRunState(w) {
    if (w.hbStop || !w.runState) return;
    const rs = readRunState(w.runState);
    if (!rs) return;
    if (rs.run_id) w.runId = rs.run_id;
    const { act, state, why } = heartbeatAction({ state: rs.state, over_cap: rs.why || undefined });
    // reclaimed or finished after the worker's own report is that report closing the run: let the worker finish
    if (act === 'continue' || (act === 'drop' && rs.reported)) return;
    this.say(`heartbeat ${w.key}: ${state} (seen by the worker's hooks${w.runId ? `, run ${w.runId}` : ''})`);
    if (act === 'over_cap') await this.stopOverCap(w, why ?? true);
    else await this.stopForServer(w, state);
  }

  /**
   * A worker whose harness runs none of the plugin's hooks (gemini; codex on an endpoint route) writes no run-state
   * file, so the dispatcher reads its run instead: GET /graphs/{g}/nodes/{n}/runs and the node's open node_over_cap
   * review items, both plain reads on the hosted service and on Graph Watch Lite. Never a heartbeat: the lease lives on
   * the node and only the claim and the run's own heartbeats extend it, so a worker that stopped heartbeating still
   * loses it. At most one read every third of the lease (at least HOOKLESS_POLL_MIN s) per worker, and only for these
   * workers. The run is the one the worker's stream claimed, else the node's only running run opened since the launch
   * (workerRun). The state is acted on as watchRunState acts on the hooks' (heartbeatAction); reclaimed or finished is
   * acted on only when two reads in a row say so and the worker has not called graph_report, so a worker's own report
   * is never taken for a run ended under it.
   */
  async pollRunState(w) {
    if (w.hbStop || !w.hookless || !alive(w.proc)) return;
    if (w.runState && readRunState(w.runState)) return; // its hooks are writing after all: watchRunState has it
    const t = now();
    if (w.polledAt && t - w.polledAt < hooklessPollSeconds(w.node, this.args.hooklessPoll)) return;
    w.polledAt = t;
    const s = summarize(w.logPath, workerHarness(w));
    let run;
    let caps = [];
    try {
      run = workerRun(await this.api.runs(this.g, w.node.id), { runId: w.runId || s.run_id || null, since: w.started });
      if (!run) return;
      if (run.status === 'running') caps = await this.api.overCapItems(this.g, w.node.id);
    } catch (e) {
      this.say(`run read ${w.key} failed: ${e.message}`);
      return;
    }
    w.runId = run.id ?? run.run_id;
    const { act, state, why } = heartbeatAction(runReadState(run, caps));
    if (act === 'drop') {
      if (s.reported) return; // the worker's own report ended the run
      if (w.pollSeen !== state) {
        w.pollSeen = state; // once more before acting: the report may not be in its stream yet
        return;
      }
    } else w.pollSeen = null;
    if (act === 'continue') return;
    this.say(`heartbeat ${w.key}: ${state} (read from run ${w.runId}; ${workerHarness(w)} runs no hooks)`);
    if (act === 'over_cap') await this.stopOverCap(w, why ?? true);
    else await this.stopForServer(w, state);
  }

  /**
   * An agent worker stopped on its run's state has exited. over_cap: no attempt spent, nothing reported, not relaunched
   * this session, and the data.stop note posted. cancel_requested: the run is reported `cancelled` with the error
   * `stopped`, once, unless the worker reported it itself; not relaunched this session. reclaimed and finished: never
   * reported, no attempt spent.
   */
  async finishStoppedAgent(w, s) {
    const { state } = w.hbStop;
    const key = w.key;
    const harness = workerHarness(w);
    const rs = readRunState(w.runState);
    const runId = w.runId || rs?.run_id || s.run_id || null;
    if (state === 'over_cap') {
      this.attempts.set(key, Math.max(0, (this.attempts.get(key) || 0) - 1));
      this.say(`over cap: ${key} stopped; not relaunched this session`);
      this.denied.set(key, w.path || '-');
      const why = w.hbStop.why;
      const error = s.error_text || s.result_text || (why ? `over_cap: ${why}` : 'over_cap');
      await this.recordStop(
        w,
        s,
        { error, overCap: true },
        {
          email: false,
          complete: false,
          tried: this.triedRows(key, { run: runId, harness, model: w.model || null, route: w.route || null, error }),
        },
      );
      return;
    }
    if (state === 'cancel_requested') {
      this.stopped.add(key);
      if (rs?.reported || s.reported) {
        this.say(`cancel requested: ${key} stopped; the worker reported run ${runId || '-'} itself; not relaunched this session`);
        return;
      }
      if (!runId) {
        this.say(`cancel requested: ${key} stopped; no run id to report; not relaunched this session`);
        return;
      }
      if (w.cancelReported) return;
      w.cancelReported = true;
      const by = w.hbStop.by; // a stop-now signal (giveBack), not a person's cancel
      try {
        await this.api.complete(this.g, w.node.id, runId, {
          status: 'cancelled',
          error: 'stopped',
          data: { report: by ? givenBackReport(by) : 'graph-dispatch stopped the worker: a person requested cancel.', runner: 'graph-dispatch' },
        });
        this.say(
          by
            ? `${by}: ${key} stopped -> run ${runId} cancelled (stopped); the step is given back`
            : `cancel requested: ${key} stopped -> run ${runId} cancelled; not relaunched this session`,
        );
      } catch (e) {
        this.say(`complete ${key} (cancelled) failed: ${e.message}`);
      }
      return;
    }
    this.attempts.set(key, Math.max(0, (this.attempts.get(key) || 0) - 1));
    this.say(`${state}: ${key} stopped; run ${runId || '-'} not reported`);
  }

  /**
   * A merge worker stopped on a heartbeat answer has exited. One that still ran to the end (exit 0, no signal) while
   * being stopped for over_cap or cancel_requested is reported as it finished: the work is done. reclaimed and finished
   * are never reported. No attempt is spent, and the node is not relaunched this session.
   */
  async finishStopped(w) {
    const { state, why } = w.hbStop;
    const ex = w.proc.exited || {};
    if (state !== 'reclaimed' && state !== 'finished' && w.proc.returncode === 0 && !ex.signal) return this.finishMerge(w);
    if (state !== 'cancel_requested') this.attempts.set(w.key, Math.max(0, (this.attempts.get(w.key) || 0) - 1));
    if (state === 'over_cap') {
      this.denied.set(w.key, '-');
      this.say(`over cap: ${w.key} stopped; not relaunched this session`);
      const error = why ? `over_cap: ${why}` : 'over_cap';
      await this.recordStop(
        w,
        {},
        { error, overCap: true },
        { email: false, complete: false, tried: [{ run: w.runId, harness: null, model: null, route: null, error }] },
      );
      return;
    }
    if (state === 'cancel_requested') {
      this.stopped.add(w.key);
      const by = w.hbStop.by; // a stop-now signal (giveBack), not a person's cancel
      try {
        await this.api.complete(this.g, w.node.id, w.runId, {
          status: 'cancelled',
          error: 'stopped',
          data: { report: by ? givenBackReport(by) : 'graph-dispatch stopped the lander: a person requested cancel.', runner: 'graph-dispatch' },
        });
        this.say(
          by
            ? `${by}: ${w.key} stopped -> run ${w.runId} cancelled (stopped); the step is given back`
            : `cancel requested: ${w.key} stopped -> run ${w.runId} cancelled; not relaunched this session`,
        );
      } catch (e) {
        this.say(`complete ${w.key} (cancelled) failed: ${e.message}`);
      }
      return;
    }
    this.say(`${state}: ${w.key} stopped; run ${w.runId} not reported`);
  }

  async finishMerge(w) {
    const rc = w.proc.returncode;
    if (rc === CI_UNAVAILABLE) {
      this.ciUnavailable(w.key, 'land-pr.sh found CI unavailable');
      return;
    }
    let out = '';
    try {
      out = readFileSync(w.logPath, 'utf8');
    } catch {
      /* none */
    }
    const ok = rc === 0;
    const body = {
      status: ok ? 'succeeded' : 'failed',
      evidence: [{ kind: 'command', cmd: w.cmd.join(' '), exit: rc, output: clip(out) }],
      data: {
        report: `1. ${ok ? 'MET' : 'NOT MET'}: land-pr.sh exited ${rc} (${LAND_CODES[rc] || 'unknown'}). Run by graph-dispatch with no agent.`,
        runner: 'graph-dispatch',
      },
    };
    if (!ok) body.error = `land-pr.sh exit ${rc} (${LAND_CODES[rc] || 'unknown'}): ${out.trim().slice(-500)}`;
    let stop = null;
    if (!ok) {
      stop = classifyStop({
        node: w.node,
        error: body.error,
        attempts: this.attempts.get(w.key) || 0,
        maxAttempts: this.args.maxAttempts,
        tried: [{ run: w.runId, harness: null, model: null, route: null, error: body.error }],
      });
      body.data.stop = stop;
    }
    try {
      await this.api.complete(this.g, w.node.id, w.runId, body);
      this.say(`land ${w.key} exit=${rc} -> run ${w.runId} ${body.status}`);
    } catch (e) {
      this.say(`complete ${w.key} failed: ${e.message}`);
    }
    if (stop) await this.publishStop(w.node, planStopWrites({ node: w.node, stop, email: false }));
  }

  /** Write data.stop on the run (when we are already completing it) and the dispatcher_note observation. */
  async publishStop(node, plan, { runId = null } = {}) {
    if (plan.complete && runId) {
      try {
        await this.api.complete(this.g, node.id, runId, plan.complete);
        const why = plan.complete.data?.stop?.why;
        if (plan.complete.data?.needs_person) this.say(`needs_person ${node.key}: run ${runId} flagged${why ? ` (${why})` : ''}`);
        else this.say(`stop ${node.key}: run ${runId} recorded${why ? ` (${why})` : ''}`);
      } catch (e) {
        this.say(`stop ${node.key}: could not flag run ${runId}: ${e.message}`);
      }
    }
    if (plan.withheld === 'private') {
      this.say(`stop ${node.key}: private; dispatcher_note withheld`);
      return;
    }
    if (plan.observation && typeof this.api.addObservation === 'function') {
      try {
        await this.api.addObservation(this.g, node.id, plan.observation);
        this.say(`dispatcher_note ${node.key}: ${plan.observation.data?.stop?.why || 'stop'}`);
      } catch (e) {
        this.say(`dispatcher_note ${node.key}: ${e.message}`);
      }
    }
  }

  /**
   * A run stopped without success. Classify from lines already in hand (and, for a node that is
   * not private, its observations). `email` keeps the needs_person complete the give-up path already sends.
   * A private node is not given an observation: that route may judge the body.
   */
  async recordStop(w, s, outcome, { email = false, complete = false, tried = [] } = {}) {
    let observations = [];
    if (!isPrivate(w.node) && typeof this.api.observations === 'function') {
      try {
        observations = await this.api.observations(this.g, w.node.id);
      } catch {
        observations = [];
      }
    }
    const stop = classifyStop({
      node: w.node,
      error: outcome?.error || s?.error_text || s?.report_error || null,
      report: s?.result_text || null,
      reportError: s?.report_error || null,
      reportData: s?.report_data || null,
      observations,
      denialKind: outcome?.denialKind || null,
      denialCode: outcome?.denialCode || null,
      harnessLimit: outcome?.harnessLimit || null,
      overCap: !!(w.overCap || outcome?.overCap),
      mcp: s?.mcp || null,
      attempts: this.attempts.get(w.key) || 0,
      maxAttempts: this.args.maxAttempts,
      tried,
    });
    const runId = complete && s?.run_id ? s.run_id : null;
    const reason = email
      ? `graph-dispatch: ${this.args.maxAttempts} attempt(s) spent; left for a person: ${clip(outcome?.error || 'no error recorded', 300)}`
      : outcome?.error || null;
    const plan = planStopWrites({ node: w.node, stop, runId, reason, email: !!(email && runId) });
    await this.publishStop(w.node, plan, { runId });
    return stop;
  }

  triedRows(key, current = null) {
    const prior = (this.failures.get(key) || []).map((f) => ({
      run: f.run || null,
      harness: f.harness || null,
      model: f.model || null,
      route: f.route || null,
      error: f.error || null,
    }));
    if (current) prior.push(current);
    return prior;
  }

  /** Open questions: copy the question text onto a dispatcher note. The ask email is already sent. */
  async noteOpenQuestions(nodes) {
    if (this.args.dryRun || this.questionsRouteMissing || typeof this.api.questions !== 'function') return;
    let qs;
    try {
      qs = await this.api.questions(this.g);
    } catch (e) {
      if (e instanceof APIError && (e.status === 404 || e.status === 405 || e.status === 400)) {
        this.questionsRouteMissing = true;
        this.say(`questions: open questions are not copied to a dispatcher note (${e.message})`);
        return;
      }
      this.say(`questions: ${e.message}`);
      return;
    }
    let list = nodes;
    if (!list && typeof this.api.nodes === 'function') {
      try {
        list = await this.api.nodes(this.g);
      } catch {
        list = [];
      }
    }
    const byId = new Map((list || []).map((n) => [n.id, n]));
    for (const q of qs || []) {
      if (!q?.id || q.answer || this.questionsNoted.has(q.id)) continue;
      this.questionsNoted.add(q.id);
      const node = byId.get(q.node_id) || { id: q.node_id, key: q.node_id };
      if (!node.id) continue;
      const plan = questionStopPlan(node, { id: q.id, text: q.text, to: q.to }, { tried: this.triedRows(node.key) });
      if (plan.withheld === 'private') {
        this.say(`stop ${node.key}: private; question ${q.id} withheld`);
        continue;
      }
      await this.publishStop(node, plan);
    }
  }

  /**
   * The client that speaks as a worker's run claimant. The worker claims its run through the enforcer MCP server on
   * its own credential (`token`: the minted worker token when ENFORCER_WORKER_AGENT_ID is set, which is the worker
   * agent's account and not necessarily the dispatcher's --agent account; else the agent key, which IS the
   * dispatcher's; null: the operator's sign-in, which the dispatcher also speaks as). The graph's usage route admits
   * only the claimant, so the post goes out on that credential. `workerApi` is a test seam.
   */
  claimantApi(token) {
    if (!token) return this.api;
    if (this.workerApi) return this.workerApi(token);
    return typeof this.api.withHeaders === 'function' ? this.api.withHeaders(async () => ({ 'X-API-Key': token })) : this.api;
  }

  /**
   * After a worker exits, on a harness whose adapter has usageAfterExit (codex, claude): post its run's token usage,
   * once, from the finished stream. A codex worker completes its run through MCP before it exits, without usage; the
   * totals are only known from its --json stream afterwards. A claude worker's final total includes the turns after its
   * report (and the turns of a worker stopped over its cap). Skipped (one line) with no run id or no usage in the stream; a
   * server without the route (404/405) is said once per dispatcher. Never throws and never fails the node.
   */
  async recordUsage(w, api = this.api) {
    let adapter;
    try {
      adapter = adapterFor(workerHarness(w));
    } catch {
      return null;
    }
    if (!adapter.usageAfterExit) return null;
    let s;
    let body;
    try {
      s = summarize(w.logPath, workerHarness(w));
      body = adapter.usageAfterExit(s, { model: w.model || null, endpoint: w.endpoint || null, path: w.logPath });
    } catch (e) {
      this.say(`usage ${w.key}: skipped: could not read the stream: ${e.message}`);
      return null;
    }
    if (!s.run_id) {
      this.say(`usage ${w.key}: skipped: no run id in the stream`);
      return null;
    }
    if (!body) {
      this.say(`usage ${w.key}: skipped: the stream reported no usage (run ${s.run_id})`);
      return null;
    }
    try {
      await api.recordUsage(this.g, w.node.id, s.run_id, body);
    } catch (e) {
      if (usageRouteMissing(e)) {
        if (!this.usageRouteSaid) {
          this.usageRouteSaid = true;
          this.say(`usage ${w.key}: skipped: this graph server has no run usage route (HTTP ${e.status}); said once`);
        }
        return null;
      }
      this.say(`usage ${w.key}: could not record on run ${s.run_id}: ${typeof e.detail === 'function' ? e.detail() : e.message}`);
      return null;
    }
    this.say(
      `usage ${w.key}: recorded run=${s.run_id} input=${body.input_tokens} cache_read=${body.cache_read_input_tokens} cache_creation=${body.cache_creation_input_tokens} output=${body.output_tokens} turns=${body.turns ?? '-'} cost_usd=${body.cost_usd ?? '-'}`,
    );
    return body;
  }

  /** A codex worker reported succeeded: commit its worktree on the card branch, push, open the PR, land it with
   *  land-pr.sh and post the github runner records. Any failure (empty or destructive diff, red CI, a git error) fails
   *  the run with the reason and the land-pr output as evidence. Returns the failure, or null (landed, or nothing to land). */
  async landCodex(w) {
    if (!w.branch || !w.path) return null;
    let run = null;
    try {
      run = await latestRun(this.api, this.g, w.node);
    } catch (e) {
      this.say(`codex land ${w.key}: ${e.message}`);
    }
    if (!run || !(runDone(run) || run.status === 'verifying')) return null;
    let res;
    try {
      res = await (this.codexLander || landForCodex)({
        api: this.api,
        graph: this.g,
        node: w.node,
        runId: run.runId,
        cwd: w.path,
        branch: w.branch,
        base: codexLandBase(w.node, this.args.repoRoot, w.repo),
        landPr: LAND_PR,
        landTimeout: this.args.landTimeout,
        logDir: this.logs,
        say: (m) => this.say(m),
      });
    } catch (e) {
      res = { ok: false, code: 'land_failed', error: `codex land threw: ${e.message}` };
    }
    if (res.ok) {
      this.say(`codex land ${w.key}: merged ${res.url}`);
      return null;
    }
    this.say(`codex land ${w.key}: ${res.code}: ${clip(res.error, 300)}`);
    const stop = classifyStop({
      node: w.node,
      error: res.error,
      denialCode: res.code || null,
      attempts: this.attempts.get(w.key) || 0,
      maxAttempts: this.args.maxAttempts,
      tried: this.triedRows(w.key, { run: run.runId, harness: w.harness || 'codex', model: w.model || null, route: w.route || null, error: res.error }),
    });
    try {
      await this.api.complete(this.g, w.node.id, run.runId, {
        status: 'failed',
        error: res.error,
        ...(res.evidence ? { evidence: res.evidence } : {}),
        data: { runner: 'graph-dispatch', codex_land: { code: res.code, url: res.url || null, files: res.files || [] }, stop },
      });
      this.say(`codex land ${w.key}: run ${run.runId} reported failed`);
    } catch (e) {
      this.say(`codex land ${w.key}: could not fail run ${run.runId}: ${e.message}`);
    }
    await this.publishStop(w.node, planStopWrites({ node: w.node, stop, email: false }));
    return res;
  }

  /** A non-Claude worker whose merged PR only deleted files outside the node's paths: log destructive_merge and fail its
   *  run (incident 2026-10-31, PR 57). Returns the finding or null. Never throws. */
  async destructiveGuard(w, s) {
    if (!w.branch || !w.path) return null;
    let found = null;
    try {
      found = (this.gitGuard || checkDestructiveMerge)({ node: w.node, branch: w.branch, cwd: w.path });
    } catch (e) {
      this.say(`destructive_merge check ${w.key}: ${e.message}`);
      return null;
    }
    if (!found) return null;
    this.say(`destructive_merge ${w.key}: ${found.reason}`);
    let runId = s.run_id;
    if (!runId) runId = (await latestRun(this.api, this.g, w.node).catch(() => null))?.runId;
    if (!runId) return found;
    const stop = classifyStop({
      node: w.node,
      error: found.reason,
      denialCode: 'destructive_merge',
      attempts: this.attempts.get(w.key) || 0,
      maxAttempts: this.args.maxAttempts,
      tried: this.triedRows(w.key, { run: runId, harness: w.harness || null, model: w.model || null, route: w.route || null, error: found.reason }),
    });
    try {
      await this.api.complete(this.g, w.node.id, runId, {
        status: 'failed',
        error: found.reason,
        data: { runner: 'graph-dispatch', destructive_merge: { url: found.url, files: found.files }, stop },
      });
      this.say(`destructive_merge ${w.key}: run ${runId} reported failed`);
    } catch (e) {
      this.say(`destructive_merge ${w.key}: could not fail run ${runId}: ${e.message}`);
    }
    await this.publishStop(w.node, planStopWrites({ node: w.node, stop, email: false }));
    return found;
  }

  async failOrphan(w, s) {
    const error = `graph-dispatch: worker exited (code ${w.proc.returncode}, ${s.turns} turns) without reporting; log ${w.logPath}`;
    const stop = classifyStop({
      node: w.node,
      error: s.report_error || s.error_text || error,
      report: s.result_text || null,
      reportError: s.report_error || null,
      reportData: s.report_data || null,
      mcp: s.mcp || null,
      attempts: this.attempts.get(w.key) || 0,
      maxAttempts: this.args.maxAttempts,
      tried: this.triedRows(w.key, {
        run: s.run_id,
        harness: w.harness || null,
        model: w.model || null,
        route: w.route || null,
        error: s.report_error || s.error_text || error,
      }),
    });
    const body = { status: 'failed', data: { runner: 'graph-dispatch', stop }, error };
    try {
      await this.api.complete(this.g, w.node.id, s.run_id, body);
      this.say(`failed orphan run ${s.run_id} of ${w.key}`);
    } catch (e) {
      this.say(`could not fail orphan run of ${w.key}: ${e.message}`);
    }
    await this.publishStop(w.node, planStopWrites({ node: w.node, stop, email: false }));
  }

  /**
   * A worker's transcript only holds the verdict the report call returned, which can be an earlier or a still-pending
   * one. Re-read the node's CURRENT status and the LATEST run's verdict (polling while it is pending, bounded) and
   * return the outcome to count: null when the node is done or the latest verdict is verified.
   */
  async settleOutcome(w, s, outcome) {
    if (!outcome || !s.reported || s.report_status !== 'succeeded' || !s.rejection) return outcome;
    const tries = this.args.verdictPolls ?? 10;
    for (let i = 0; i <= tries; i++) {
      try {
        const n = typeof this.api.node === 'function' ? await this.api.node(this.g, w.node.id) : null;
        if (n?.status === 'done') return null;
        const runs = typeof this.api.runs === 'function' ? await this.api.runs(this.g, w.node.id) : [];
        const mine = runs.find((r) => (r.run_id ?? r.id) === s.run_id) || runs[runs.length - 1];
        const v = mine?.verification ?? mine?.data?.verification ?? mine?.verdict;
        const state = typeof v === 'string' ? v : v?.state;
        if (state === 'verified') return null;
        // a server rejudge flipped the verdict to verified: the work is accepted, never relaunch it
        if (state === 'rejudged' && (v?.verdict === 'verified' || v?.to === 'verified' || v?.verified === true)) return null;
        if (state && state !== 'pending') return outcome;
        if (!mine) return outcome;
      } catch {
        return outcome;
      }
      if (i < tries) await sleepMs(this.args.verdictPollMs ?? 1000);
    }
    return outcome;
  }

  async reap() {
    const before = this.workers.size;
    try {
      await this.reapEnded();
    } finally {
      // a worker that ended is off the list now, also when the pass fails after it (an API error) and the next is an interval away
      if (this.workers.size !== before) this.writePids();
    }
  }

  async reapEnded() {
    for (const [key, w] of [...this.workers]) {
      if (w.kind === 'merge') {
        if (alive(w.proc) && now() - w.lastHb > this.args.heartbeat) await this.heartbeatWorker(w);
        if (!alive(w.proc)) {
          await (w.hbStop ? this.finishStopped(w) : this.finishMerge(w));
          this.workers.delete(key);
        }
        continue;
      }
      const harness = workerHarness(w);
      await this.usageTick();
      await this.watchRunState(w);
      await this.pollRunState(w);
      w.turns = countTurns(w.logPath, harness);
      if (alive(w.proc) && w.turns > w.maxTurns) {
        this.say(`turn cap: ${key} at ${w.turns} turns > ${w.maxTurns}, stopping it`);
        await killGroup(w.proc, this.args.killGrace * 1000);
      }
      if (alive(w.proc)) continue;
      // a worker that exited on its own after its hooks saw a stop state (watchRunState above) is settled by that state
      const s = summarize(w.logPath, harness);
      if (w.hbStop) {
        this.workers.delete(key);
        await this.finishStoppedAgent(w, s);
        continue;
      }
      // a worker that lost its endpoint: probe it again before the next launch instead of trusting the cached answer
      if (w.endpoint && ENDPOINT_LOST.test(String(s?.error || ''))) this.probes.clear(w.endpoint.url);
      const limitText = harnessLimitText(s);
      if (w.mode === 'warm' && !s.started) {
        // the resume never started (no init event: the session is gone, e.g. "No conversation found"): not the node's
        // fault, so no attempt is spent; the session is not pooled again and the node's next launch is cold
        this.workers.delete(key);
        this.attempts.set(key, Math.max(0, (this.attempts.get(key) || 0) - 1));
        this.coldNext.add(key);
        this.say(
          `warm: resume of session ${w.session} for ${key} did not start (${clip(String(s.error_text || 'no init event'), 120)}); starting it cold, no attempt spent`,
        );
        continue;
      }
      if (limitText) {
        // the harness, not the node: refund the attempt, leave the run to lapse, hold every launch until the reset
        this.workers.delete(key);
        this.attempts.set(key, Math.max(0, (this.attempts.get(key) || 0) - 1));
        const until = limitResetAt(limitText) || now() + this.args.limitBackoff;
        this.limitedUntil = Math.max(this.limitedUntil, until);
        this.say(
          `HARNESS-LIMITED ${key}: ${clip(limitText, 160)}; no attempt spent; ${this.args.onLimit === 'wait' ? 'waiting' : 'exiting'} until ${stamp(until)}`,
        );
        // the run is left to lapse (not the node's fault). The stop is the observation; there is no write that sets data without closing the run.
        await this.recordStop(
          w,
          s,
          { error: limitText, harnessLimit: true },
          {
            email: false,
            complete: false,
            tried: this.triedRows(key, { run: s.run_id || null, harness, model: w.model || null, route: w.route || null, error: limitText }),
          },
        );
        continue;
      }
      const u = s.usage || {};
      const compactions = harness === 'claude' ? countCompactions(w.logPath) : 0;
      this.say(
        `done ${key} exit=${w.proc.returncode} turns=${s.turns} result=${s.result} denials=${s.denials} run=${s.run_id || '-'} reported=${s.reported} cost=${s.cost} session=${w.session} ${w.mode || 'cold'} cache_read=${u.cache_read_input_tokens ?? '-'} cache_creation=${u.cache_creation_input_tokens ?? '-'} output=${u.output_tokens ?? '-'}${harness === 'codex' ? ` input=${u.input_tokens ?? '-'} reasoning=${u.reasoning_output_tokens ?? '-'}` : ''}${this.args.autocompact && this.args.autocompact !== 'auto' ? ` autocompact=${this.args.autocompact}` : ''}${compactions > 0 ? ` compactions=${compactions}` : ''}`,
      );
      // codex cannot commit in its sandbox: the dispatcher commits, pushes and lands its worktree, then posts the records
      const codexFail = harness === 'codex' ? await this.landCodex(w) : null;
      // gemini/codex/grok run no report hook, so their reports carry no runner records: attach them here
      // the run state comes from the API: the stream parser sees no graph_report for gemini and grok
      let apiDone = false;
      if (harness !== 'claude') {
        try {
          apiDone = runDone(await latestRun(this.api, this.g, w.node));
        } catch {
          apiDone = false;
        }
      }
      if (needsRunnerRecords(harness, w.node) && w.path) {
        try {
          const run = await latestRun(this.api, this.g, w.node);
          if (run && run.status === 'succeeded' && !run.verified) {
            await attachRunnerRecords({ api: this.api, graph: this.g, node: w.node, runId: run.runId, cwd: w.path, say: (m) => this.say(m) });
          }
        } catch (e) {
          this.say(`runner records ${key}: ${e.message}`);
        }
      }
      const destructive = harness !== 'claude' ? await this.destructiveGuard(w, s) : null;
      for (const ln of judgeLines(key, s.verification)) this.say(ln);
      // a codex landing refusal (empty or destructive diff, red CI) failed the run: it wins over the API's earlier succeeded
      const refused = codexFail || destructive;
      if (refused) apiDone = false;
      let outcome = refused
        ? { error: refused.error || refused.reason, rejection: null }
        : apiDone
          ? null
          : await this.settleOutcome(w, s, failedOutcome(s, w.proc.returncode));
      if (apiDone) this.say(`${key}: API shows a succeeded run; not relaunching`);
      const down = Object.entries(s.mcp).filter(([k, v]) => k.startsWith('plugin:enforcer') && v !== 'connected');
      if (down.length && !s.run_id) {
        // never reached the graph (a needs-auth flake): not the node's fault; three in a row is an outage
        this.attempts.set(key, this.attempts.get(key) - 1);
        this.mcpDown++;
        this.say(`mcp ${down.map(([k, v]) => `${k}=${v}`).join(',')} for ${key}; retrying later (${this.mcpDown} in a row)`);
        if (this.mcpDown >= 3 && !this.blocked) {
          this.blocked = true;
          this.say(
            `BLOCKED: the enforcer MCP server was not connected for 3 workers in a row; ${mcpDownFix(this.args.baseUrl)}, then restart. Launching no more workers (drain).`,
          );
        }
        outcome = null;
      } else if (Object.keys(s.mcp).length) this.mcpDown = 0;
      const graphDenied = s.denied_tools.filter((t) => GRAPH_TOOL_RE.test(t) && !(s.decisions || []).some((d) => d.tool === t));
      if (graphDenied.length && !this.blocked) {
        this.blocked = true;
        this.say(`BLOCKED: ${graphDenied.join(', ')} denied in a headless worker; launching no more workers (drain).`);
      }
      const [kind, rec] = denialClass(s);
      const row = {
        run: s.run_id || null,
        harness,
        model: w.model || null,
        route: w.route || null,
        error: outcome?.error || null,
        rejection: outcome?.rejection || null,
      };
      const terminal =
        outcome &&
        !graphDenied.length &&
        stopStep({
          attempts: this.attempts.get(key) || 0,
          maxAttempts: this.args.maxAttempts,
          noTriage: !!this.args.noTriage,
          triaged: this.stopped.has(key),
          denialKind: kind,
        }) === 'stop';
      if (s.run_id && !s.reported && !apiDone && !terminal) await this.failOrphan(w, s);
      if (terminal) {
        const email = kind !== 'salvage' && kind !== 'denied' && kind !== 'triage';
        const list = this.failures.get(key) || [];
        if (email) {
          list.push(row);
          this.failures.set(key, list);
        }
        const stop = await this.recordStop(
          w,
          s,
          { ...outcome, denialKind: kind, denialCode: rec?.code || null },
          { email, complete: true, tried: email ? this.triedRows(key) : this.triedRows(key, row) },
        );
        this.stopped.add(key);
        if (email) {
          this.say(
            `FAILED ${key} (attempt ${list.length} of ${this.args.maxAttempts} this session): ${clip(outcome.error, 200)}; next: left for a person (${stop.why})`,
          );
        } else {
          this.denied.set(key, w.path || '-');
          this.say(`DENIED ${key}: ${rec?.code || '-'}; classified ${stop.why}; not relaunching it this session. Worktree: ${w.path || '-'}`);
        }
        outcome = null;
      }
      if (!outcome && s.reported && w.session && harnessCanResume(harness)) {
        this.sessions.set(key, w.session);
        // a clean report: the session goes back in the pool for the next node in its repo and lane
        if (this.args.warm && w.repo && s.report_status === 'succeeded') {
          const session = s.session_id || w.session;
          const entry = { session, repo: w.repo, lane: w.lane, nodes: w.warmNodes || 1, born: w.warmBorn || w.started, lastKey: key };
          if (this.warm.add(entry)) this.say(`warm: session ${session} idle after ${key} (${entry.nodes} node(s)) for ${w.repo} ${w.lane}`);
        }
      }
      if (outcome && !graphDenied.length) {
        const list = this.failures.get(key) || [];
        list.push(row);
        this.failures.set(key, list);
        if (s.reported && w.session && harnessCanResume(harness)) this.sessions.set(key, w.session);
        this.say(`FAILED ${key} (attempt ${list.length} of ${this.args.maxAttempts} this session): ${clip(outcome.error, 200)}; next: remediation launch`);
      }
      this.workers.delete(key);
    }
  }

  // ---- pids and orphans
  writePids() {
    try {
      const live = [...this.workers].filter(([, w]) => w.proc);
      const workers = Object.fromEntries(live.map(([k, w]) => [k, w.proc.pid]));
      // what proves a pid is still the worker we launched: its start time and the launch nonce in its environment
      const meta = Object.fromEntries(
        live.map(([k, w]) => [k, { start: w.proc.start ?? null, nonce: w.proc.nonce ?? null, ...(w.kind === 'merge' ? {} : routeMeta(w)) }]),
      );
      // what `dispatch status` shows per endpoint: up or down since when, and the nodes held on it
      const endpoints = Object.fromEntries(
        Object.entries(this.probes.snapshot()).map(([url, st]) => [url, { ...st, holding: [...(this.holds.get(url)?.keys || [])].sort() }]),
      );
      const p = join(this.state, 'pids.json');
      writeFileSync(
        p + '.tmp',
        JSON.stringify({
          dispatcher: process.pid,
          dispatcherStart: procStartTime(process.pid),
          host: hostname(),
          ...(this.args.baseUrl ? { server: this.args.baseUrl } : {}),
          workers,
          meta,
          ...(Object.keys(endpoints).length ? { endpoints } : {}),
        }),
        {
          mode: 0o600,
        },
      );
      chmodSync(p + '.tmp', 0o600);
      renameSync(p + '.tmp', p);
    } catch {
      /* state dir gone */
    }
  }

  /** Startup: kill workers a dead earlier dispatcher left in pids.json (they run in their own session). A pid is killed only
   *  when its start time and the launch nonce in its environment both match what was recorded at launch: a stale file naming
   *  a reused pid (any login shell or tmux session leads its own group) is left alone, and so is one that cannot be verified. */
  async reapOrphans() {
    const path = join(this.state, 'pids.json');
    let rec;
    try {
      rec = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return [];
    }
    if (rec.host != null && rec.host !== hostname()) return [];
    if (rec.dispatcher && rec.dispatcher !== process.pid && pidAlive(rec.dispatcher)) {
      // the same process, not a reused pid: its start time still matches when one was recorded
      const st = rec.dispatcherStart == null ? null : procStartTime(rec.dispatcher);
      if (st === null || st === rec.dispatcherStart) return [];
    }
    const reaped = [];
    for (const { key, pid, meta, harness } of pidsEntries(rec)) {
      if (!Number.isInteger(pid) || pid === process.pid || !pidAliveGroup(pid)) continue;
      const notOurs = verifyWorker(pid, meta);
      if (notOurs) {
        this.say(`not reaping ${key} pid ${pid} from pids.json: ${notOurs}; left running (kill it by hand if it is a stale worker)`);
        continue;
      }
      for (const sg of ['SIGTERM', 'SIGKILL']) {
        try {
          process.kill(-pid, sg);
        } catch {
          break;
        }
        for (let i = 0; i < 20 && pidAliveGroup(pid); i++) await sleepMs(100);
        if (!pidAliveGroup(pid)) break;
      }
      killNonce(meta.nonce);
      this.say(`reaped orphan worker ${key} pid ${pid} (${harness}) from a previous dispatcher`);
      reaped.push(key);
    }
    rmSync(path, { force: true });
    return reaped;
  }

  /**
   * Stop every worker now (SIGTERM to its group, then SIGKILL) and give its step back: the open run is asked to stop on the
   * server and reported `cancelled` with the error `stopped` (giveBack), so the node is ready again with no failure
   * counted. That holds on a server that cannot take the request too (giveBack). pids.json is written and the lease
   * released whatever happens.
   */
  async shutdown(why = 'SIGTERM') {
    this.say(`${why}: stopping ${this.workers.size} worker(s) now and giving their steps back`);
    try {
      for (const [key, w] of [...this.workers]) {
        try {
          if (alive(w.proc)) await killGroup(w.proc, Math.min(this.args.killGrace, 10) * 1000);
          let runId = null;
          if (w.kind !== 'merge' && !w.hbStop) await this.watchRunState(w);
          if (w.hbStop) {
            // stopped on a heartbeat answer: that answer decides the report, not the shutdown
            if (!alive(w.proc)) await (w.kind === 'merge' ? this.finishStopped(w) : this.finishStoppedAgent(w, summarize(w.logPath, workerHarness(w))));
            continue;
          }
          runId = this.openRunOf(w);
          if (runId) await this.giveBack(w, runId, why);
        } catch (e) {
          this.say(`shutdown of ${key}: ${e.name}: ${e.message}`);
        }
      }
    } finally {
      this.workers.clear();
      if (this.state) sweepWorkerFiles(this.state);
      this.writePids();
      await this.lease.release();
    }
  }

  /**
   * A stopped worker's open run, given back: ask the server to stop it, then report it `cancelled` with the error
   * `stopped` (finishStoppedAgent and finishStopped, as for a person's stop). The report is what gives the node back: the
   * hosted service and Graph Watch Lite give a node back as ready on a `cancelled` report whose error is `stopped`,
   * whether or not a cancel was requested (enforcer-dag ReportGivesBack; Lite v0.1.18 has no cancel-request route and does
   * so). So a server that has no route, or refuses the request, still gets the report, and the step is not failed as
   * orphaned (which spends one of its attempts). Only a run the server says had already ended is left alone.
   */
  async giveBack(w, runId, why) {
    if (!this.stopRouteMissing) {
      const r = await askStop(this.api, this.g, w.node.id, runId);
      if (r.missing) {
        this.stopRouteMissing = true;
        this.say(
          'this server has no cancel-request route: reporting each stopped run cancelled (stopped) without asking, which gives its step back all the same',
        );
      } else if (!r.asked) {
        this.say(`could not ask the server to stop run ${runId} of ${w.key} (${r.why}); reporting it cancelled (stopped) all the same`);
      } else if (!r.delivered) {
        this.say(`${why}: ${w.key} stopped; run ${runId} had already ended, nothing to report`);
        return;
      }
    }
    w.runId = runId;
    w.hbStop = { state: 'cancel_requested', by: why };
    await (w.kind === 'merge' ? this.finishStopped(w) : this.finishStoppedAgent(w, summarize(w.logPath, workerHarness(w))));
  }

  // ---- run
  async run() {
    const a = this.args;
    const handlers = {};
    if (!a.dryRun) {
      for (const sg of signalsFor()) {
        handlers[sg] = () => this.onSignal(sg);
        try {
          process.on(sg, handlers[sg]);
        } catch {
          delete handlers[sg]; // a signal this platform cannot listen for
        }
      }
      this.hook('started');
    }
    try {
      const rrc = await this.setupRoutes();
      if (rrc) return rrc;
      if (!a.dryRun) {
        mkdirSync(this.state, { recursive: true, mode: 0o700 });
        chmodSync(this.state, 0o700);
        await this.reapOrphans();
        sweepWorkerFiles(this.state); // a SIGKILLed dispatcher leaves the per-run configs (mcp-*.json, codex-*/) and their keys behind
        try {
          mkdirSync(this.logs, { recursive: true, mode: 0o700 });
          redactLogsDir(this.logs, [a.agentKey].filter(Boolean));
        } catch {
          /* best effort */
        }
        if (existsSync(a.stopFile)) {
          rmSync(a.stopFile, { force: true });
          this.say(`removed a stale stop file at startup: ${a.stopFile}`);
        }
      }
      let rc;
      try {
        rc = await this._run();
      } catch (e) {
        if (this.terminating) await this.shutdown(this.terminating); // a stop-now still stops the workers and frees the lease
        throw e;
      }
      if (this.terminating) {
        await this.shutdown(this.terminating);
        return signalExit(this.terminating);
      }
      if ((rc === 1 || rc === 3) && this.workers.size) await this.shutdown(`exit ${rc}`);
      if (!a.dryRun && !this.workers.size) rmSync(join(this.state, 'pids.json'), { force: true });
      return rc;
    } finally {
      this.stopUsageTicker();
      for (const [sg, h] of Object.entries(handlers)) {
        process.off(sg, h);
        // in the foreground a signal can still come after the stop (a closed pane sends SIGHUP twice, a person presses
        // Ctrl-C again): it must not kill the process on its way out with the signal's default action
        if (a.foreground) process.on(sg, IGNORE);
      }
    }
  }

  async _run() {
    const a = this.args;
    if (!a.dryRun && !a.noLease) {
      try {
        if (!(await this.lease.acquire())) return 3;
      } catch (e) {
        if (!(e instanceof APIError)) throw e;
        this.say(`could not take the dispatcher lease: ${e.message}${e.status === 404 ? NOT_FOUND_HINT : ''}`);
        return 1;
      }
      try {
        return await this.loop();
      } finally {
        if (this.terminating) {
          /* shutdown() releases after stopping workers */
        } else await this.lease.release();
      }
    }
    return this.loop();
  }

  verifyingGate(nodes) {
    const ver = nodes.filter((n) => n.status === 'verifying' && n.key !== LEASE_KEY).map((n) => n.key);
    if (!ver.length) return [];
    const rest = nodes.filter(
      (n) => !['done', 'failed', 'cancelled', 'verifying', 'running'].includes(n.status) && n.key !== LEASE_KEY && !n.data?.dispatcher_lease,
    );
    return rest.length ? ver : [];
  }

  /** The nodes this dispatcher would work that wait only on the clock (retryWaits). */
  retryWaits(nodes) {
    const a = this.args;
    return retryWaits(nodes, { types: this.types, stopped: this.stopped, denied: this.denied, attempts: this.attempts, maxAttempts: a.maxAttempts, at: now() });
  }

  async renewIfDue() {
    if (now() - this.leaseAt <= this.args.leaseRenew) return true;
    if (!(await this.lease.renew())) return false;
    this.leaseAt = now();
    return true;
  }

  /** --attend: ring once per new item (seen set persisted in the state dir); returns the open count. */
  async attention(nodes, frontier = null) {
    let review = [];
    let front = [];
    let read = true; // false when the plan's items could not be read this pass: the count stays what the last pass found
    try {
      if (typeof this.api.reviewOpen === 'function') review = await this.api.reviewOpen(this.g);
      front = frontier || (await this.api.frontier(this.g));
    } catch (e) {
      if (!(e instanceof APIError)) throw e;
      read = false;
      this.say(`attention: API error (${e.message}); retrying`);
    }
    // the list `enforcer dispatch status` prints, from the same function (attentionItems). A gate held by its decision is
    // re-decided by a person: from the server's `held` list, else from its decided run
    const runsOf = typeof this.api.runs === 'function' ? (n) => this.api.runs(this.g, n.id) : null;
    const { items, held } = await attentionItems(nodes, { review, frontier: front, runsOf });
    this.heldNow =
      held && held.length
        ? held.map((h) => `${h?.key ?? h?.node_id} (${h?.why ?? '?'})`)
        : items.filter((i) => i.held).map((i) => `${i.ref} (${HELD_BY_DECISION})`);
    const seen = loadSeen(this.state);
    const fresh = newItems(seen, items);
    // forget ids that no longer need a person, so a gate re-activated later rings again
    const current = new Set(items.map((i) => i.id));
    let changed = false;
    for (const id of [...seen])
      if (!current.has(id)) {
        seen.delete(id);
        changed = true;
      }
    for (const i of fresh) seen.add(i.id);
    if (read) this.attentionOpen = items.length;
    if (fresh.length || changed) {
      try {
        saveSeen(this.state, seen); // save first: a failed save must not re-ring on every pass
      } catch (e) {
        this.say(`attention: could not save the seen set (${e.message}); not ringing this pass`);
        return items.length;
      }
    }
    const how = fresh.length ? await this.answering() : {};
    for (const i of fresh) {
      this.say(attentionLine(i, this.g, how));
      this.notify(`Enforcer: ${i.kind} needs you`, `${i.ref}: ${i.why}`);
    }
    return items.length;
  }

  /**
   * One notification: the host's (hooks.notify), else the desktop's. Never throws. The host's goes out in the background,
   * one at a time and in order: its call to Herdr may take its whole timeout, and a pass must not wait for that (nothing
   * would be reaped, launched or renewed meanwhile). The log line is written before it, so nothing is lost if it fails.
   */
  notify(title, body) {
    if (typeof this.hooks.notify !== 'function') {
      try {
        notify(title, body);
      } catch {
        /* a notification is best effort: the log line is already written */
      }
      return;
    }
    this.notices = this.notices.then(async () => {
      try {
        await this.hooks.notify(title, body);
      } catch {
        /* best effort */
      }
    });
  }

  /** Tell the host (hooks) something; a hook that throws changes nothing. */
  hook(name) {
    try {
      this.hooks[name]?.(this);
    } catch {
      /* best effort */
    }
  }

  /**
   * The run a worker still holds open, by the rule shutdown() uses: none when the worker (or its run state) says it
   * reported; else the run it was launched with, or the one its run state or its stream names.
   */
  openRunOf(w) {
    if (w.kind === 'merge') return w.runId || null;
    const s = summarize(w.logPath, workerHarness(w));
    const rs = readRunState(w.runState);
    return s.reported || rs?.reported ? null : w.runId || rs?.run_id || s.run_id || null;
  }

  /**
   * What a process of its own needs to stop this dispatcher's workers and give their steps back when this one is about to
   * be killed (a closed Herdr pane: src/herdr/rescue.mjs): the graph, the state dir, this process, its lease, and per
   * worker its process (pid, start time, launch nonce) and the run it holds open. A worker already stopped on a heartbeat
   * answer is marked: its report is that answer's, not a give-back. No key.
   */
  rescueState() {
    const workers = [];
    for (const [key, w] of this.workers) {
      let runId = null;
      try {
        runId = this.openRunOf(w);
      } catch {
        runId = w.runId || null;
      }
      workers.push({
        key,
        kind: w.kind || 'agent',
        nodeId: w.node?.id ?? null,
        runId,
        pid: w.proc?.pid ?? null,
        start: w.proc?.start ?? null,
        nonce: w.proc?.nonce ?? null,
        heartbeatStop: !!w.hbStop,
      });
    }
    return {
      graph: this.g,
      stateDir: this.state,
      dispatcher: process.pid,
      lease: this.args.noLease || this.args.dryRun ? null : { host: this.lease.host, pid: this.lease.pid, nonce: this.lease.nonce },
      workers,
    };
  }

  /** How a person answers an item on the server in use: graphwatch pointed at it, or the app when the server takes no decisions over its API. */
  async answering() {
    const base = this.args.baseUrl;
    if (!base) return {};
    if (!isHosted(base)) this.decides ??= await takesDecisions((m, p) => this.api.call(m, p), this.g);
    return this.decides === false ? { instead: answerInApp(base) } : { gw: graphwatch(base) };
  }

  async loop() {
    const a = this.args;
    if (a.dryRun) {
      this.say(`dry run on graph ${this.g}, ${a.workers} worker slot(s); nothing is launched`);
      await this.tick();
      return 0;
    }
    mkdirSync(this.logs, { recursive: true, mode: 0o700 });
    if (!this.args.dryRun) {
      const gone = pruneLogs(this.logs, { days: this.args.logDays ?? DEFAULT_LOG_DAYS, maxBytes: this.args.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES });
      if (gone.length) this.say(`pruned ${gone.length} old worker log(s)`, { removed: gone.length });
    }
    this.say(`dispatching graph ${this.g} with ${a.workers} workers${a.for ? `, nodes for ${a.for}` : ''}; stop file ${a.stopFile}`);
    this.startUsageTicker();
    let idle = 0;
    while (!this.terminating) {
      await this.ciProbe();
      if (this.limitedUntil > now()) {
        // a hold: no launches, but keep reaping, the lease and pids fresh
        await this.reap();
        if (a.onLimit === 'exit' && !this.workers.size) {
          this.say(`harness usage limit: exiting 4; resume after ${stamp(this.limitedUntil)}`);
          return 4;
        }
        if (now() - this.limitNoted > 600) {
          this.say(`harness usage limit: holding every launch until ${stamp(this.limitedUntil)} (${this.workers.size} running)`);
          this.limitNoted = now();
        }
        if (this.stopping() && !this.workers.size) {
          this.say(`drained while limited; exiting (peak ${this.peak})`);
          return 0;
        }
        try {
          if (!(await this.renewIfDue())) return 3;
        } catch (e) {
          if (!(e instanceof APIError)) throw e;
          this.say(`API error renewing the lease during a hold: ${e.message}`);
          if ([401, 403, 'auth'].includes(e.status)) return 1; // a 404 here is retried: the main loop applies the grace window
        }
        this.writePids();
        try {
          const heldNodes = await this.api.nodes(this.g);
          if (a.attend) await this.attention(heldNodes);
          await this.noteOpenQuestions(heldNodes);
        } catch (e) {
          this.say(`attention failed during a hold (${e.name}: ${e.message}); continuing`);
        }
        await this.sleep(Math.min(Math.max(a.interval, 1) * 1000, (Math.max(this.limitedUntil - now(), 0) + 0.01) * 1000, 300000));
        continue;
      }
      let nodes;
      let launched;
      let frontier;
      try {
        await this.reap();
        if (this.limitedUntil > now()) continue; // a worker just reported a usage limit: hold, do not tick
        if (!(await this.renewIfDue())) return 3;
        this.writePids();
        ({ nodes, launched, frontier } = await this.tick());
        if (this.notFoundSince) {
          this.say(`graph ${this.g} is answering again after ${Math.round(now() - this.notFoundSince)}s of 404`);
          this.notFoundSince = 0;
        }
      } catch (e) {
        if (e instanceof APIError) {
          this.say(`API error (pass skipped, retrying): ${e.message}`);
          if ([401, 403, 'auth'].includes(e.status)) return 1;
          if (e.status === 404) {
            // A 404 is not always a wrong graph id: a graph service being rolled, or an ingress without its routes for a
            // moment, answers 404 too. Exiting on the first one stranded every running node with no one to re-claim it
            // (the lease lapses, the node stays "running" and sits on the frontier, no dispatcher alive). So retry for
            // apiGrace seconds, saying so, and only then give up loudly.
            if (!this.notFoundSince) this.notFoundSince = now();
            const waited = now() - this.notFoundSince;
            if (waited >= a.apiGrace) {
              const why = `graph ${this.g} answered 404 for ${Math.round(waited / 60)} min.${NOT_FOUND_HINT}`;
              this.say(`HTTP 404: ${why}; exiting 1`);
              notify('Enforcer dispatcher stopped', `${why} Running nodes will go stale until it is restarted.`);
              return 1;
            }
            this.say(`HTTP 404 from graph ${this.g} for ${Math.round(waited)}s; retrying for up to ${a.apiGrace}s (a roll or a blip, or a wrong graph id)`);
          }
        } else this.say(`pass failed (${e.name}: ${e.message}); retrying`); // a bug in one pass must not orphan the workers
        await this.sleep(a.interval * 1000);
        continue;
      }
      if ((this.stopping() || this.blocked) && !this.workers.size) {
        if (this.blocked && !this.stopping()) {
          this.say(`drained after BLOCKED; exiting 2 (peak ${this.peak})`);
          return 2;
        }
        this.say(`drained: ${this.drainWhy()} and no worker running; exiting (peak ${this.peak})`);
        return 0;
      }
      const busy = nodes.some((n) => n.status === 'running' && !lapsed(n));
      let attendOpen = 0;
      try {
        if (a.attend) attendOpen = await this.attention(nodes, frontier);
        await this.noteOpenQuestions(nodes);
      } catch (e) {
        this.say(`attention failed (${e.name}: ${e.message}); continuing`);
      }
      this.hook('pass'); // the plan as this pass read it, and what needs a person in it
      const waiting = a.exitWhenIdle ? [] : this.verifyingGate(nodes);
      const waits = !a.exitWhenIdle && !this.workers.size && !launched.length && !busy ? this.retryWaits(nodes) : [];
      if (waiting.length && !this.workers.size && !launched.length && !busy) {
        idle = 0;
        if (now() - this.verdictNoted > 600) {
          this.say(`waiting on verdict for ${waiting.join(', ')}`);
          this.verdictNoted = now();
        }
      } else if (a.attend && attendOpen > 0 && !this.workers.size && !launched.length && !busy) {
        idle = 0;
        if (now() - this.attendNoted > ATTEND_NOTE_SECONDS) {
          this.say(`waiting on you: ${attendOpen} item(s)${this.heldNow?.length ? `; held: ${this.heldNow.join(', ')}` : ''}`);
          this.attendNoted = now();
        }
        await this.sleep(a.attendPoll * 1000);
        continue;
      } else if (!a.exitWhenIdle && (this.holds.size || this.refused.size) && !this.workers.size && !launched.length && !busy) {
        idle = 0; // a down endpoint, or a refused private/unknown route, is waiting, not done
      } else if (waits.length) {
        // a node waiting on its not_before (a retry after a failed report) is pending work, not done: sleep until the
        // earliest one comes (at most RETRY_WAIT_MAX, and never past the dispatcher lease's renewal), then look again
        idle = 0;
        const said = waits.map((w) => `${w.key}@${w.at}`).join(',');
        if (said !== this.retryNoted) {
          this.retryNoted = said;
          this.say(`retrying ${waits.map((w) => `${w.key} at ${stamp(w.at)}`).join(', ')}; nothing else runnable or running, waiting`);
        }
        await this.sleep(Math.max(1, Math.min(waits[0].at - now(), RETRY_WAIT_MAX, a.leaseRenew || RETRY_WAIT_MAX)) * 1000);
        continue;
      } else if (!this.workers.size && !launched.length && !busy) {
        if (++idle >= 2) {
          const left = nodes
            .filter((n) => n.status === 'failed' && n.key !== LEASE_KEY)
            .map((n) => n.key)
            .sort();
          for (const k of this.denied.keys()) if (!left.includes(k)) left.push(k);
          if (left.length) {
            this.say(`nothing runnable or running; exiting 6: failed or denied nodes remain: ${left.join(', ')} (peak ${this.peak})`);
            return 6;
          }
          this.say(`nothing runnable or running; exiting (peak ${this.peak} concurrent)`);
          return 0;
        }
      } else idle = 0;
      await this.sleep(a.interval * 1000);
    }
    return 0;
  }
}

// ---- command line
const OPTS = {
  graph: { type: 'string' },
  workers: { type: 'string' },
  'repo-root': { type: 'string' },
  'repo-bases': { type: 'string' },
  'dry-run': { type: 'boolean' },
  model: { type: 'string' },
  'max-turns': { type: 'string' },
  'max-budget-usd': { type: 'string' },
  'max-attempts': { type: 'string' },
  types: { type: 'string' },
  interval: { type: 'string' },
  'exit-when-idle': { type: 'boolean' },
  for: { type: 'string' },
  attend: { type: 'boolean' },
  heartbeat: { type: 'string' },
  'land-timeout': { type: 'string' },
  'state-dir': { type: 'string' },
  'stop-file': { type: 'string' },
  'on-limit': { type: 'string' },
  'limit-backoff': { type: 'string' },
  'api-grace': { type: 'string' },
  'ci-backoff': { type: 'string' },
  'ci-probe-interval': { type: 'string' },
  'ci-status-url': { type: 'string' },
  'plugin-dir': { type: 'string', multiple: true },
  'merge-allow': { type: 'string', multiple: true },
  'merge-allow-file': { type: 'string' },
  takeover: { type: 'boolean' },
  'no-lease': { type: 'boolean' },
  'worker-rules': { type: 'string' },
  context: { type: 'string' },
  agent: { type: 'string' },
  'allow-browser-signin': { type: 'boolean' },
  'allow-missing-ci-secrets': { type: 'boolean' },
  harness: { type: 'string' },
  routes: { type: 'string' },
  'no-routes': { type: 'boolean' },
  'route-probe-ttl': { type: 'string' },
  autocompact: { type: 'string' },
  experimental: { type: 'boolean' },
  grok: { type: 'string' },
  codex: { type: 'string' },
  claude: { type: 'string' },
  // --no-salvage is accepted and still does not run salvage. --no-triage skips nothing visible:
  // a stop is classified from lines already on record, and no triage model is launched.
  'no-salvage': { type: 'boolean' },
  'no-triage': { type: 'boolean' },
  warm: { type: 'boolean' },
  'no-warm': { type: 'boolean' },
  handoff: { type: 'string' },
  'triage-grace': { type: 'string' },
  'triage-model': { type: 'string' },
  'check-acceptance': { type: 'boolean' },
  'warm-max-nodes': { type: 'string' },
  'warm-max-age': { type: 'string' },
  foreground: { type: 'boolean' },
};

/** argv -> args object (throws Error with a usage message on bad input). */
export function parseDispatchArgs(argv, env = process.env) {
  const { values: v, positionals } = parseArgs({ args: argv, options: OPTS, allowPositionals: true });
  const d0 = defaultArgs();
  const num = (x, d) => (x === undefined ? d : Number(x));
  const graph = v.graph || positionals[0];
  if (!graph) throw new Error('a graph id is required');
  const harness = v.harness || 'claude';
  if (!HARNESSES.includes(harness)) throw new Error(`--harness must be one of ${HARNESSES.join(', ')}`);
  const why = harnessRefusal(harness, v.experimental);
  if (why) throw new Error(why);
  const workerRules = v['worker-rules'] ?? DEFAULT_WORKER_RULES;
  if (!WORKER_RULES_MODES.includes(workerRules)) throw new Error('--worker-rules must be on or off');
  const context = v.context ?? 'on';
  if (!['on', 'off'].includes(context)) throw new Error('--context must be on or off');
  const autocompact = String(v.autocompact ?? env.ENFORCER_DISPATCH_AUTOCOMPACT ?? 'auto');
  if (autocompact !== 'auto' && !(/^\d+$/.test(autocompact) && Number(autocompact) >= 100000 && Number(autocompact) <= 1000000))
    throw new Error('--autocompact must be auto or 100000..1000000');
  const routeProbeTtl = num(v['route-probe-ttl'], DEFAULT_PROBE_TTL);
  if (!(routeProbeTtl >= 0)) throw new Error('--route-probe-ttl must be a number of seconds >= 0');
  if (v.routes && v['no-routes']) throw new Error('--routes and --no-routes cannot be used together');
  if (v.warm && v['no-warm']) throw new Error('--warm and --no-warm cannot be used together');
  const handoff = v.handoff ?? 'on';
  if (!['on', 'off'].includes(handoff)) throw new Error('--handoff must be on or off');
  const warmMaxNodes = num(v['warm-max-nodes'], d0.warmMaxNodes);
  if (!(Number.isInteger(warmMaxNodes) && warmMaxNodes >= 2)) throw new Error('--warm-max-nodes must be a whole number >= 2');
  const warmMaxAge = num(v['warm-max-age'], d0.warmMaxAge);
  if (!(warmMaxAge > 0)) throw new Error('--warm-max-age must be a number of seconds > 0');
  const workers = num(v.workers, 3);
  if (!(workers >= 1)) throw new Error('--workers must be >= 1');
  if (v.for !== undefined && !FOR_VALUES.includes(v.for)) throw new Error(`--for must be one of ${FOR_VALUES.join(', ')}`);
  const stateDir = v['state-dir'] || dispatchDir(graph, env);
  const triageGrace = num(v['triage-grace'], 10);
  if (!(triageGrace >= 0)) throw new Error('--triage-grace must be a number of minutes >= 0');
  const d = defaultArgs();
  return {
    ...d,
    graph,
    workers,
    repoRoot: v['repo-root'] || d.repoRoot,
    repoBases: v['repo-bases'] || null,
    dryRun: !!v['dry-run'],
    model: v.model || null,
    maxTurns: num(v['max-turns'], d.maxTurns),
    maxBudgetUsd: v['max-budget-usd'] ? Number(v['max-budget-usd']) : d.maxBudgetUsd,
    maxAttempts: num(v['max-attempts'], d.maxAttempts),
    types: v.types || d.types,
    interval: num(v.interval, d.interval),
    exitWhenIdle: !!v['exit-when-idle'],
    for: v.for || null,
    attend: !!v.attend || env.ENFORCER_DISPATCH_ATTEND === '1',
    heartbeat: num(v.heartbeat, d.heartbeat),
    landTimeout: num(v['land-timeout'], d.landTimeout),
    stateDir,
    stopFile: v['stop-file'] || join(stateDir, 'STOP'),
    onLimit: v['on-limit'] === 'exit' ? 'exit' : 'wait',
    limitBackoff: num(v['limit-backoff'], d.limitBackoff),
    apiGrace: num(v['api-grace'], d.apiGrace),
    ciBackoff: num(v['ci-backoff'], d.ciBackoff),
    ciProbeInterval: num(v['ci-probe-interval'], d.ciProbeInterval),
    ciStatusUrl: v['ci-status-url'] || d.ciStatusUrl,
    pluginDir: v['plugin-dir'] || [],
    mergeAllow: mergeAllowList(v['merge-allow'], v['merge-allow-file']),
    workerRules,
    context,
    takeover: !!v.takeover,
    noLease: !!v['no-lease'],
    harness,
    routesFile: v.routes || null,
    noRoutes: !!v['no-routes'],
    routeProbeTtl,
    autocompact,
    experimental: !!v.experimental,
    agent: v.agent || null,
    allowBrowserSignin: !!v['allow-browser-signin'],
    allowMissingCiSecrets: !!v['allow-missing-ci-secrets'],
    grok: v.grok || null,
    codex: v.codex || null,
    agentBin: v['claude'] || null,
    warm: !!v.warm,
    warmMaxNodes,
    warmMaxAge,
    handoff,
    noSalvage: !!v['no-salvage'],
    noTriage: !!v['no-triage'],
    // accepted from the Python front door. Classification does not wait out a grace period and does not call a model.
    triageGrace,
    triageModel: v['triage-model'] || null,
    foreground: !!v.foreground,
  };
}

/** `enforcer dispatch run <flags>`: the foreground dispatcher. Returns the exit code. */
export async function main(argv, env = process.env, { hooks = {} } = {}) {
  let args;
  try {
    args = parseDispatchArgs(argv, env);
  } catch (e) {
    process.stderr.write(`graph-dispatch: ${e.message}\n`);
    return 2;
  }
  const { resolveConfig } = await import('../config.mjs');
  // one server for the dispatcher and everything it starts (server.mjs)
  const server = resolveConfig({ env });
  args.baseUrl = server.baseUrl;
  args.mcpUrl = server.mcpUrl;
  if (graphElsewhere(env))
    process.stderr.write(
      `graph-dispatch: GRAPH_BASE_URL names ${server.graphUrl}, but workers claim and report on ${server.baseUrl}: set the base URL instead\n`,
    );
  // a key the environment holds (the server's, or the local app's token that `--lite` put there) is scrubbed from every log line
  addEnvSecrets(env);
  if (args.agent) {
    const { readAgentKey, agentKeyHint } = await import('./agent.mjs');
    args.agentKey = readAgentKey(args.agent, env);
    if (!args.agentKey) {
      process.stderr.write(`graph-dispatch: agent "${args.agent}" has no key: ${agentKeyHint(args.agent, env)}\n`);
      return 2;
    }
    env = { ...env, GRAPH_API_KEY: args.agentKey, ENFORCER_API_KEY: args.agentKey };
    addSecret(args.agentKey);
  } else {
    args.operatorKey = operatorKey(env);
    if (args.operatorKey) addSecret(args.operatorKey);
  }
  const { headers } = await import('../preflight.mjs');
  const { api, credApi } = await dispatchClients(env, headers);
  if (!args.dryRun) mkdirSync(args.stateDir, { recursive: true, mode: 0o700 });
  // --foreground: the readable log to the terminal and to dispatcher.out, and a terminal that goes away (EIO, EPIPE) is
  // not a crash; the files carry on (foreground.mjs)
  const out = args.foreground && !args.dryRun ? foregroundOut(args.stateDir, { guard: guardOutput() }) : undefined;
  try {
    return await new Dispatcher(api, args, out, credApi, hooks).run();
  } catch (e) {
    process.stderr.write(`graph-dispatch: ${e.message}\n`);
    return e instanceof APIError ? 1 : 2;
  }
}
