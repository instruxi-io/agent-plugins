// `enforcer dispatch [<graph>]|list|status|stop|--help`: the plain front door to the Node dispatcher (src/dispatch/run.mjs).
// Outcome words: done, needs you, landing blocked, blocked on CI, over budget. Never "failed" for merged work.
import { spawn } from 'node:child_process';
import { existsSync, chmodSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { headers, allNodes, preflight } from './preflight.mjs';
import { BASE_URL_VAR, resolveConfig } from './config.mjs';
import { TIER_MODEL } from './dispatch/model.mjs';
import {
  answerInApp,
  configHome,
  dispatchCommand,
  dispatchDir,
  dispatchRoot,
  dispatchStates,
  graphwatch,
  isHosted,
  onServer,
  takesDecisions,
} from './dispatch/server.mjs';
import { strandedReport, strandedLines, workerLogMtime } from './dispatch/stranded.mjs';
import { answerCommand, attentionItems, itemJson, nothingResolves, reviewRowsFromNodes } from './dispatch/attention.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** An `enforcer dispatch <args>` command for the server in use, as a person pastes it (server.mjs dispatchCommand: `--lite` for the local Graph Watch Lite app). */
const inUse = (args, env) => dispatchCommand(args, resolveConfig({ env }).baseUrl, env);
// no model: without --model each node runs on its tier's model (TIER_MODEL) or its route's, never a forced sonnet
export const DEFAULTS = { workers: 3, warm: 'off', handoff: 'on' };
export const HELP = `usage: enforcer dispatch <graph> [--lite] [--workers N] [--model M] [--repo-root dir] [--worker-rules on|off] [--context on|off] [--allow-lint-warnings]   preflight, then start the dispatcher in the background
       enforcer dispatch <graph> --foreground [flags]                                  the same, run in this terminal: Ctrl-C once finishes running workers and exits; twice, SIGTERM or a hang-up stops them now and gives their steps back
       enforcer dispatch list [--json] [--lite]                                        the graphs on this server: name, id, lifecycle/state, steps left (running and ready first)
       enforcer dispatch                                                               on a terminal: pick a graph from that list (up/down, Enter; q or Esc cancels), then start it
       enforcer dispatch status [<graph>] [--json] [--lite]                            what it is doing and what it needs from you (--json: the same, for a program to read)
       enforcer dispatch prune [--yes] [--repo-root dir]                               list (or with --yes remove) worktrees whose PR merged and no live worker holds
       enforcer dispatch stop <graph> [--now] [--lite]                                 finish running workers, start no new ones, then exit (--now: stop them now and give their steps back)
       enforcer dispatch tail [<graph>] [--node <key>|--workers|--workers-only] [--no-follow] [--lines N] [--lite]   follow the dispatcher's log, one step's current attempt, or every running worker (--workers-only: not the dispatcher's log), as plain lines (tail --help)
       enforcer dispatch watch [--for me|mine] [--agent name] [--max-graphs N]         daemon: keep a dispatcher on every graph the work lobby offers you (watch --help)
       enforcer dispatch unpark <graph-id>                                              let the watcher start a graph it parked after nodes were left for a person
defaults: ${DEFAULTS.workers} workers, no model cap (each tier's model, or its route's), routes from --routes / ENFORCER_ROUTES / the graph / routes.json, handoff notes ${DEFAULTS.handoff} (--handoff off), warm sessions ${DEFAULTS.warm} (--warm; claude only)
server: --lite (the Graph Watch Lite app on this machine: its port and token file), else the one ${BASE_URL_VAR} names, else the project's .enforcer/graph.json's, else the saved sign-in's, else the hosted service; every command here is about that server (see: enforcer where)
state: ~/.config/enforcer/dispatch/<graph> (dispatcher.log, pids.json, STOP); <graph>@<host>-<port> for a server other than the hosted one
       enforcer dispatch --dry-run <graph>                                             print the planned launches; launch nothing
other dispatcher flags pass through; see docs/graph/DISPATCHER.md
`;

// Flags that take a value, so the value is never mistaken for the graph id.
// --agent is not handled here but passes through to the runner.
const VALUE_FLAGS = [
  '--workers',
  '--model',
  '--repo-root',
  '--worker-rules',
  '--context',
  '--agent',
  '--routes',
  '--route-probe-ttl',
  '--for',
  '--handoff',
  '--warm-max-nodes',
  '--warm-max-age',
];

const flagValue = (argv, n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** The graph id: the first bare argument that is not a flag's value. */
export const graphArg = (argv) => argv.find((a, i) => !a.startsWith('-') && !VALUE_FLAGS.includes(argv[i - 1]));

/**
 * What preflight must judge with the same flags the runner will get: the
 * identity check depends on --agent, --allow-browser-signin and --workers, and
 * judging without them refused every long plan whatever was passed.
 */
export function preflightOptions(argv) {
  const o = {};
  const workerRules = flagValue(argv, '--worker-rules');
  const repoRoot = flagValue(argv, '--repo-root');
  const agent = flagValue(argv, '--agent');
  const workers = Number(flagValue(argv, '--workers'));
  if (workerRules) o.workerRules = workerRules;
  if (repoRoot) o.repoRoot = repoRoot;
  if (agent) o.agent = agent;
  if (argv.includes('--allow-browser-signin')) o.allowBrowserSignin = true;
  if (argv.includes('--allow-missing-ci-secrets')) o.allowMissingCiSecrets = true;
  if (argv.includes('--allow-lint-warnings')) o.allowLintWarnings = true;
  o.workers = Number.isInteger(workers) && workers > 0 ? workers : DEFAULTS.workers;
  return o;
}

/** The graph's state directory on the server in use (server.mjs dispatchDir). */
export const stateDir = dispatchDir;
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
// only a real pid: process.kill(0, 0) signals our own process group and "succeeds", which listed every file in the
// dispatch dir that has no pids.json (watch.json, routes.json) as a running dispatcher
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The pid of a live dispatcher for `graph` (pids.json once it runs, dispatcher.pid right after a start), or null. */
export function dispatcherAlive(graph, env = process.env) {
  const dir = stateDir(graph, env);
  const fromPids = readJson(join(dir, 'pids.json'))?.dispatcher;
  if (Number.isInteger(fromPids) && fromPids > 0 && alive(fromPids)) return fromPids;
  let pid = null;
  try {
    pid = Number(readFileSync(join(dir, 'dispatcher.pid'), 'utf8').trim());
  } catch {
    return null;
  }
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null;
}

/** The status line for a running `dispatch watch`, or null when none is running. */
export async function watchLine(env = process.env) {
  const { readWatchState } = await import('./dispatch/watch.mjs');
  const w = readWatchState(configHome(env), resolveConfig({ env }).baseUrl);
  if (!w?.pid || !alive(w.pid)) return null;
  const parts = [`watch: running (pid ${w.pid})${w.for ? ` for ${w.for}` : ''}${w.agent ? ` as agent ${w.agent}` : ''}`];
  parts.push(`last lobby read ${w.last_pass || 'never'}${w.last_error ? ` (last error: ${w.last_error})` : ''}`);
  parts.push(`dispatching ${w.running?.length ? w.running.join(', ') : 'nothing'}`);
  const off = Object.keys(w.backoff || {});
  if (off.length) parts.push(`backing off ${off.join(', ')}`);
  const parked = Object.keys(w.parked || {});
  if (parked.length) parts.push(`waiting for a change on ${parked.join(', ')} (nodes left for a person)`);
  return parts.join('; ');
}

const tailLine = (p) => {
  try {
    return readFileSync(p, 'utf8').split('\n').filter(Boolean).at(-1) || '';
  } catch {
    return '';
  }
};

/**
 * `check` and `launch` are the preflight and the detached start; a test gives its own, so the lines this prints can be run
 * without a real plan. With --foreground, `hooks` go to the dispatcher (run.mjs Dispatcher) and `onHeld(text, holder)`, when
 * given, is what happens when another dispatcher holds the graph, in place of printing `text` and exiting 2 (the Herdr
 * dispatcher pane follows that dispatcher instead).
 */
export async function start(argv, env = process.env, { check = preflight, launch = spawn, hooks = undefined, onHeld = undefined } = {}) {
  const graph = graphArg(argv);
  const flag = (n) => flagValue(argv, n);
  const repoRoot = flag('--repo-root');
  const workerRules = flag('--worker-rules');
  if (workerRules !== undefined && !['on', 'off'].includes(workerRules)) {
    process.stderr.write('enforcer dispatch: --worker-rules must be on or off\n');
    return 2;
  }
  const context = flag('--context');
  if (context !== undefined && !['on', 'off'].includes(context)) {
    process.stderr.write('enforcer dispatch: --context must be on or off\n');
    return 2;
  }
  if (process.platform === 'win32') {
    process.stderr.write('enforcer dispatch: not supported on Windows (workers need process groups and POSIX signals); use WSL\n');
    return 2;
  }
  if (argv.includes('--dry-run')) {
    // plan only: nothing is claimed, created, launched or written
    const { main: runtime } = await import('./dispatch/run.mjs');
    return runtime(['--graph', graph, ...argv.filter((a) => a !== graph)], env);
  }
  const foreground = argv.includes('--foreground');
  // A second pane for a plan that is running finds the first dispatcher's steps claimed, so preflight's frontier check would
  // fail it with "nothing claimable": say who holds the plan before preflight, not after.
  if (foreground) {
    const held = await foregroundHeld(graph, argv, env);
    if (held) {
      if (onHeld) return onHeld(held);
      process.stderr.write(held);
      return 2;
    }
  }
  const res = await check({ graph, env, ...preflightOptions(argv) });
  for (const r of res) process.stdout.write(`${r.ok ? 'ok  ' : 'fail'}  ${r.name}: ${r.line}\n`);
  if (res.some((r) => !r.ok)) {
    process.stderr.write('enforcer dispatch: preflight failed, nothing started\n');
    return 2;
  }
  const rrc = await routesPreflight(argv, graph, env);
  if (rrc) return rrc;
  const dir = stateDir(graph, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  const old = readJson(join(dir, 'pids.json'));
  if (old?.dispatcher && alive(old.dispatcher)) {
    process.stderr.write(`enforcer dispatch: already running for ${graph} (pid ${old.dispatcher}); see: ${inUse(`status ${graph}`, env)}\n`);
    return 3;
  }
  // Preflight-only flags never reach `dispatch run`, whose parser refuses what it does not know:
  // on 2026-10-27 `--allow-lint-warnings` passed preflight and then killed the dispatcher at birth.
  const PREFLIGHT_ONLY = ['--allow-lint-warnings'];
  const extra = argv.filter(
    (a, i) =>
      a !== graph &&
      !PREFLIGHT_ONLY.includes(a) &&
      !['--workers', '--model', '--repo-root', '--worker-rules', '--context'].includes(a) &&
      !['--workers', '--model', '--repo-root', '--worker-rules', '--context'].includes(argv[i - 1]),
  );
  const args = [
    join(HERE, '../bin/enforcer'),
    'dispatch',
    'run',
    '--graph',
    graph,
    '--workers',
    String(flag('--workers') || DEFAULTS.workers),
    // --model only when it was given: a forced default would cap every tier and route model to it
    ...(flag('--model') ? ['--model', flag('--model')] : []),
    '--state-dir',
    dir,
    ...(workerRules ? ['--worker-rules', workerRules] : []),
    ...(context ? ['--context', context] : []),
    ...(repoRoot ? ['--repo-root', repoRoot] : []),
    ...extra,
  ];
  if (foreground) {
    // this process is the dispatcher: no detached child; the same runner, flags and state dir (src/dispatch/run.mjs)
    writeFileSync(join(dir, 'dispatcher.pid'), String(process.pid));
    process.stdout.write(`dispatching ${graph} in the foreground: pid ${process.pid}. Ctrl-C finishes running workers and exits; twice stops them now\n`);
    const { main: runtime } = await import('./dispatch/run.mjs');
    return runtime(args.slice(3), env, { hooks });
  }
  const out = openSync(join(dir, 'dispatcher.out'), 'a');
  const child = launch(process.execPath, args, { detached: true, stdio: ['ignore', out, out], env });
  child.unref();
  writeFileSync(join(dir, 'dispatcher.pid'), String(child.pid));
  process.stdout.write(`dispatching ${graph}: pid ${child.pid}. See what it is doing: ${inUse(`status ${graph}`, env)}\n`);
  return 0;
}

/**
 * What `--foreground` says when another dispatcher already holds `graph`, else null: the dispatcher of this machine's own
 * state dir (pids.json names a live process), or the one whose lease is on the server (unless --takeover).
 */
async function foregroundHeld(graph, argv, env) {
  const { heldMessage } = await import('./dispatch/foreground.mjs');
  const status = inUse(`status ${graph}`, env);
  const old = readJson(join(stateDir(graph, env), 'pids.json'));
  if (old?.dispatcher && alive(old.dispatcher))
    return heldMessage(graph, { host: old.host || 'this host', pid: old.dispatcher, until: 'it exits', stale: false }, status);
  if (argv.includes('--takeover')) return null;
  const held = await foregroundHolder(graph, env);
  return held ? heldMessage(graph, held, status) : null;
}

/**
 * The dispatcher that holds `graph` on the server, from its lease, when it is not this process; null when none does or
 * the lease cannot be read (the runner's own lease check then decides).
 */
async function foregroundHolder(graph, env) {
  const { leaseHolder } = await import('./dispatch/foreground.mjs');
  const { API } = await import('./dispatch/api.mjs');
  const { hostname } = await import('node:os');
  try {
    const api = new API(resolveConfig({ env }).graphUrl, { headers: () => headers(env), retries: 1 });
    return leaseHolder(await api.nodes(graph), { host: hostname(), alive });
  } catch {
    return null;
  }
}

/** The route table the runner will use, printed after preflight: a table that cannot be used stops here (exit 5). */
export async function routesPreflight(argv, graph, env = process.env, { api = null, out = (s) => process.stdout.write(s), harnessSys = null } = {}) {
  const { loadRoutes, routeLines, ProbeCache, RouteError } = await import('./dispatch/routes.mjs');
  const file = flagValue(argv, '--routes') || null;
  const noRoutes = argv.includes('--no-routes');
  const ttl = Number(flagValue(argv, '--route-probe-ttl') ?? 60);
  const args = { harness: flagValue(argv, '--harness') || 'claude', model: flagValue(argv, '--model') || null, experimental: argv.includes('--experimental') };
  let graphRoutes;
  let nodes = [];
  if (!noRoutes && !file && !env.ENFORCER_ROUTES) {
    try {
      if (!api) {
        const { API } = await import('./dispatch/api.mjs');
        api = new API(resolveConfig({ env }).graphUrl, { headers: () => headers(env) });
      }
      graphRoutes = ((await api.graph(graph)) || {}).node_defaults?.routes;
    } catch {
      /* unreadable graph defaults: the next source decides, as the runner does */
    }
  }
  try {
    const loaded = loadRoutes({ file, noRoutes, graphRoutes, env, ...args });
    if (loaded.table && api?.nodes) nodes = await api.nodes(graph).catch(() => []);
    const probes = loaded.table ? new ProbeCache({ ttl: Number.isFinite(ttl) ? ttl : 60, env }) : null;
    for (const l of await routeLines(loaded, args, { probes, nodes })) out(`${l}\n`);
    // host checks for the harnesses this run can launch (codex: the binary, and whether its sandbox can start here)
    const { runHarnesses, harnessPreflight } = await import('./dispatch/harness/index.mjs');
    const checks = harnessPreflight(runHarnesses(loaded.table, args.harness), { codex: flagValue(argv, '--codex') || null }, harnessSys || { env });
    for (const r of checks) out(`${r.ok ? 'ok  ' : 'fail'}  ${r.name}: ${r.line}\n`);
    if (checks.some((r) => !r.ok)) {
      process.stderr.write('enforcer dispatch: preflight failed, nothing started\n');
      return 2;
    }
    return 0;
  } catch (e) {
    if (!(e instanceof RouteError)) throw e;
    out(`fail  routes: ${e.message}\n`);
    process.stderr.write('enforcer dispatch: the route table cannot be used, nothing started\n');
    return e.exitCode;
  }
}

/** A running worker's model, and with a route its harness, endpoint and tier, from its pids.json meta. */
export function workerRouteText(meta, n) {
  const tier = String(n.data?.tier || '').toLowerCase();
  const model = meta?.model || (Object.hasOwn(TIER_MODEL, tier) ? TIER_MODEL[tier] : 'sonnet');
  if (!meta?.route && !meta?.fallback_from) return model;
  const at = meta.endpoint ? ` @${String(meta.endpoint).replace(/^https?:\/\//, '')}` : '';
  const via = meta.fallback_from ? `${meta.fallback_from}->fallback:${meta.route || meta.harness}, endpoint down` : meta.route;
  return `${meta.harness || 'claude'} ${model}${at} (${via})`;
}

const hhmm = (t) => new Date(t * 1000).toISOString().slice(11, 16) + 'Z';

/** One line per endpoint the dispatcher has probed: up, or down since when and why, with the nodes it holds. */
export function endpointLines(endpoints) {
  const L = [];
  for (const [url, e] of Object.entries(endpoints || {})) {
    const held = e.holding?.length ? `; holding ${e.holding.length} node${e.holding.length === 1 ? '' : 's'}: ${e.holding.join(', ')}` : '';
    L.push(e.up ? `endpoint ${url} up` : `endpoint ${url} DOWN since ${hhmm(e.since)} (${e.reason})${held}`);
  }
  return L;
}

/** Failed criteria of a review item, from verdict/verification {threshold, failed:[{criterion|line|text|index, probability}]}. */
export function failedLines(n) {
  const v = n.verdict || n.verification || {};
  const failed = Array.isArray(v.failed) ? v.failed : [];
  const out = [];
  if (failed.length && v.threshold != null) out.push(`    threshold ${v.threshold}`);
  for (const f of failed) {
    if (typeof f !== 'object' || f === null) {
      out.push(`    failed: ${f}`);
      continue;
    }
    const p = f.probability ?? f.p ?? f.confidence;
    const what = f.criterion ?? f.line ?? f.text ?? (f.index != null ? `criterion ${f.index}` : '?');
    out.push(`    failed: ${what}${p != null ? ` (probability ${p})` : ''}`);
  }
  return out;
}

const last = (arr) => (arr.length ? arr[arr.length - 1] : null);

/**
 * Open nodes that wait only on the clock: a future not_before (a retry wait after a failed report, or a scheduled
 * start), the hosted opens_at, or a wait_until. [{key, at}] (at: ISO minute), earliest first. The dispatcher keeps
 * running for these instead of exiting.
 */
export function retryingNodes(nodes, at = Date.now()) {
  const out = [];
  for (const n of nodes || []) {
    if (['done', 'cancelled', 'running', 'verifying', 'needs_review', 'skipped'].includes(n?.status) || n?.data?.dispatcher_lease) continue;
    const when = [n.not_before, n.opens_at, n.wait_until].map((v) => Date.parse(String(v ?? ''))).filter((t) => Number.isFinite(t) && t > at);
    if (when.length) out.push({ key: n.key, t: Math.min(...when) });
  }
  return out.sort((a, b) => a.t - b.t).map(({ key, t }) => ({ key, at: new Date(t).toISOString().slice(0, 16).replace('T', ' ') + 'Z' }));
}

/** The graph's open review items, or null when the queue cannot be read. */
async function openReviewItems(api, graph) {
  try {
    return await api.reviewOpen(graph);
  } catch {
    return null;
  }
}

/**
 * The graph's frontier (what can be worked or decided now) with the server's `held` list on it when it sends one;
 * null when the frontier cannot be read.
 */
async function frontierRows(api, graph) {
  try {
    const rows = await api.frontier(graph);
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/**
 * Everything `enforcer dispatch status` says, read once. What needs a person is ONE list (attentionItems, the function
 * `--attend` builds its list with, plan section 5.2); every count in the text and in --json is taken from it.
 */
export async function collectStatus(graph, env = process.env) {
  const dir = stateDir(graph, env);
  const { baseUrl: server, graphUrl: base } = resolveConfig({ env });
  const h = await headers(env);
  const nodes = await allNodes(base, graph, h);
  const log = existsSync(join(dir, 'dispatcher.log')) ? readFileSync(join(dir, 'dispatcher.log'), 'utf8').split('\n').filter(Boolean) : [];
  const pids = readJson(join(dir, 'pids.json'));
  const running = Boolean(pids?.dispatcher && alive(pids.dispatcher));
  const blockedKeys = new Set();
  const ci = [];
  for (const l of log) {
    const m = /LANDING-BLOCKED\s+(\S+?)[: ]/.exec(l);
    if (m) blockedKeys.add(m[1]);
    if (/CI-UNAVAILABLE/.test(l)) ci.push(l);
  }
  const done = nodes.filter((n) => n.status === 'done');
  const open = nodes.filter((n) => !['done', 'cancelled'].includes(n.status));
  const strandedRep = strandedReport(open, { dispatcherRunning: running, logMtime: (k) => workerLogMtime(join(dir, 'logs'), k) });
  const strandedKeys = new Set(strandedRep.stranded.map((s) => s.key));
  // a lapsed node is listed as stranded below, never as a worker: its timer counts from the claim, not from a heartbeat
  const workers = open.filter((n) => n.status === 'running' && !strandedKeys.has(n.key));
  const landing = open.filter((n) => blockedKeys.has(n.key));
  // The list. A gate is offered only when the server's frontier holds it (decidable now): a gate behind an undone node is
  // waiting, not open (a person decided Egg Bake's check-doneness before its bake had run). A gate held by its decision is
  // the server's `held` entry (Graph Watch Lite, the hosted service from G2), else its decided run shows a decision outside
  // data.proceed. A review queue that cannot be read is worked out from the steps' statuses, and said so.
  const { API } = await import('./dispatch/api.mjs');
  const api = new API(base, { headers: async () => h, retries: 0 });
  const queue = await openReviewItems(api, graph);
  const frontier = await frontierRows(api, graph);
  const { items: needsYou } = await attentionItems(nodes, {
    review: queue ?? reviewRowsFromNodes(open),
    frontier,
    runsOf: (n) => api.runs(graph, n.id ?? n.key),
  });
  const reviewLocal = queue === null;
  // a gate nothing above covers is waiting on earlier nodes
  const covered = new Set(needsYou.map((i) => i.ref));
  const waiting = open.filter((n) => n.type === 'gate' && !covered.has(String(n.key)));
  // a failed node the server will retry (its not_before is still ahead) is waiting on the clock, not on a person
  const retrying = retryingNodes(open);
  // ...and one that failed with nothing to retry it is not an item a person can answer (no row, no held entry): said, not counted
  const retryKeys = new Set(retrying.map((r) => r.key));
  const failed = open.filter((n) => n.status === 'failed' && !retryKeys.has(n.key));
  // how a person answers on this server: graphwatch pointed at it, or the app when it takes no decisions over its API
  const gw = graphwatch(server, env);
  let instead = null;
  if (needsYou.length && !isHosted(server) && !(await takesDecisions((m, p) => api.call(m, p), graph))) instead = answerInApp(server);
  return {
    graph,
    dir,
    server,
    nodes,
    open,
    done,
    log,
    pids,
    running,
    ci,
    strandedRep,
    workers,
    landing,
    needsYou,
    reviewLocal,
    waiting,
    retrying,
    failed,
    gw,
    instead,
  };
}

const minutesSince = (n) => {
  const t = Date.parse(n.updated_at || n.started_at || '');
  return Number.isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 60000)) : null;
};

/** Plain-language status. Returns the text. */
export async function statusText(graph, env = process.env) {
  const st = await collectStatus(graph, env);
  const { needsYou, instead, gw, pids, running } = st;
  const byKey = new Map(st.nodes.map((n) => [String(n.key), n]));
  const model = (n) => workerRouteText(pids?.meta?.[n.key], n);
  const answer = (i) => {
    if (instead) return `    ${instead}`;
    // a row that lists no action says nothing resolves it as it stands: a command would be refused, so none is offered
    if (nothingResolves(i)) return `    no action answers it as it stands; look in the app, or with: ! ${answerCommand(i, graph, gw)}`;
    return `    answer: ! ${answerCommand(i, graph, gw)}`;
  };
  const L = [];
  L.push(`dispatcher: ${running ? `running (pid ${pids.dispatcher})` : 'not running'}${st.ci.length && running ? '; blocked on CI' : ''}`);
  const sl = strandedLines(st.strandedRep, graph, { dispatcherRunning: running, restart: dispatchCommand(graph, st.server, env) });
  for (const l of sl.lines) L.push(l);
  L.push(`workers (${st.workers.length}):`);
  for (const n of st.workers) L.push(`  ${n.key}  ${minutesSince(n) ?? '?'} min  ${model(n)}`);
  if (!st.workers.length) L.push('  none running');
  if (running) for (const l of endpointLines(pids?.endpoints)) L.push(l);
  for (const r of st.retrying) L.push(`retrying ${r.key} at ${r.at}`);
  L.push(`nodes: ${st.done.length} done, ${st.open.length} open, ${st.landing.length} landing blocked, ${needsYou.length} needs you`);
  L.push(`needs you: ${needsYou.length}`);
  for (const n of st.landing) L.push(`  landing blocked: ${n.key}`);
  // each section lists the items of the one list that belong to it, so a count here is the length of what is under it
  const review = needsYou.filter((i) => i.kind === 'review');
  const gates = needsYou.filter((i) => i.kind === 'gate' && !i.held);
  const held = needsYou.filter((i) => i.kind === 'gate' && i.held);
  const other = needsYou.filter((i) => i.kind === 'held');
  L.push(`review items (${review.length}):`);
  for (const i of review) {
    // the row's own question, then the facts behind it, when it sends them; else the one line the dispatcher built
    L.push(`  ${i.ref}: ${i.title || i.why}`);
    if (i.title && i.reason) L.push(`    reason: ${i.reason}`);
    const n = byKey.get(i.ref);
    if (n) for (const l of failedLines(n)) L.push(l);
    if (!i.local) L.push(answer(i));
  }
  if (!review.length) L.push('  none');
  else if (st.reviewLocal) {
    // the queue could not be read: these are worked out from step statuses, and have no item id to answer with
    L.push("  (the review queue could not be read; these are worked out from the steps' statuses)");
    L.push(
      instead ? `  ${instead}` : `  answer: ! ${gw} inbox ${graph}  (item ids), then ! ${gw} resolve ${graph} <item> approve|reject|override --note "<why>"`,
    );
  }
  L.push(`gates open (${gates.length}):`);
  for (const i of gates) {
    L.push(`  ${i.ref}: ${byKey.get(i.ref)?.title || ''}`);
    L.push(answer(i));
  }
  if (!gates.length) L.push('  none');
  if (held.length) {
    L.push(`gates held by a decision (${held.length}): the work behind each waits until it is decided again`);
    for (const i of held) {
      L.push(`  ${i.ref}: ${byKey.get(i.ref)?.title || ''}${i.decision ? ` (decided "${i.decision}")` : ''}`);
      L.push(answer(i));
    }
  }
  if (other.length) {
    L.push(`held for a person (${other.length}): the server holds each until a person answers it, and no command here does`);
    for (const i of other) {
      L.push(`  ${i.ref}: ${i.why}`);
      L.push(instead ? `    ${instead}` : `    look in the app, or with: ! ${answerCommand(i, graph, gw)}`);
    }
  }
  if (st.failed.length)
    L.push(
      `failed, not waiting on a retry (${st.failed.length}; not in the count above, nothing here answers them): ${st.failed.map((n) => n.key).join(', ')}`,
    );
  if (st.waiting.length) L.push(`gates waiting on earlier nodes (${st.waiting.length}): ${st.waiting.map((n) => n.key).join(', ')}`);
  L.push(`last line: ${last(st.log) || '(dispatcher has not written anything yet)'}`);
  return L.join('\n') + '\n';
}

/**
 * `enforcer dispatch status <graph> --json`: the same figures as the text, from the same list. `needs_you` carries, per
 * item, its kind (review, gate or held), the step's `ref` (key), the review `item` id, a stable `id`, `why`, the
 * `actions` it takes and the exact `answer` command (null with `instead`, where to answer, when the server takes no
 * decisions over its API). See docs/graph/DISPATCHER.md.
 */
export async function statusJson(graph, env = process.env) {
  const st = await collectStatus(graph, env);
  const { strandedRep: sr, pids } = st;
  return {
    dispatcher: { running: st.running, pid: st.running ? pids.dispatcher : null, blocked_on_ci: Boolean(st.running && st.ci.length) },
    workers: st.workers.map((n) => ({ key: n.key, minutes: minutesSince(n), route: workerRouteText(pids?.meta?.[n.key], n) })),
    nodes: {
      total: st.nodes.length,
      done: st.done.length,
      open: st.open.length,
      landing_blocked: st.landing.length,
      needs_you: st.needsYou.length,
      retrying: st.retrying,
      failed: st.failed.map((n) => n.key),
    },
    needs_you: st.needsYou.map((i) => itemJson(i, graph, { gw: st.gw, instead: st.instead })),
    gates_waiting: st.waiting.map((n) => ({ key: n.key, title: n.title || '' })),
    stranded: {
      stranded: sr.stranded.map((x) => ({ key: x.key, lapsed_ms: x.lapsedMs })),
      orphaned: sr.orphaned.map((x) => ({ key: x.key, left_ms: x.leftMs })),
      quiet: sr.quiet.map((x) => ({ key: x.key, quiet_ms: x.quietMs })),
      gate_runs: sr.gateRuns.map((x) => ({ key: x.key })),
    },
    last_line: last(st.log) || null,
  };
}

/**
 * Ask the dispatcher of `graph` on this machine to stop, and do not wait: drain (the stop file: running workers finish, no
 * new ones start), or with `now` stop now (SIGTERM: every worker is stopped and its step given back, run.mjs shutdown).
 * Returns {pid, text}: pid null when none runs here (text then says where one runs, if anywhere).
 */
export function requestStop(graph, env = process.env, { now = false } = {}) {
  const dir = stateDir(graph, env);
  const pids = readJson(join(dir, 'pids.json'));
  if (!pids?.dispatcher || !alive(pids.dispatcher)) {
    let text = `no dispatcher is running for ${graph}\n`;
    for (const d of dispatchStates(env).filter((x) => x.graph === graph && alive(x.dispatcher) && onServer(x.server, env)))
      text += `one runs on ${d.server}: ${dispatchCommand(`stop ${graph}${now ? ' --now' : ''}`, d.server, env)}\n`;
    return { pid: null, text };
  }
  if (now) {
    try {
      process.kill(pids.dispatcher, 'SIGTERM');
    } catch (e) {
      return { pid: null, text: `could not signal the dispatcher of ${graph} (pid ${pids.dispatcher}): ${e.code || e.message}\n` };
    }
    return { pid: pids.dispatcher, text: `stop now requested for ${graph}: running workers are stopped and their steps given back\n` };
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'STOP'), '');
  return { pid: pids.dispatcher, text: `stop requested for ${graph}: running workers finish, no new ones start\n` };
}

export async function stop(graph, env = process.env, waitMs = 600000, { now = false } = {}) {
  const dir = stateDir(graph, env);
  const { pid, text } = requestStop(graph, env, { now });
  process.stdout.write(text);
  if (!pid) return 0;
  const end = Date.now() + waitMs;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 1000));
  if (alive(pid)) {
    process.stdout.write(`still ${now ? 'stopping' : 'draining'} (pid ${pid}); check: ${inUse(`status ${graph}`, env)}\n`);
    return 1;
  }
  process.stdout.write('dispatcher stopped\n');
  rmSync(join(dir, 'STOP'), { force: true });
  return 0;
}

/** The graphs on the server in use, sorted (src/dispatch/pick.mjs). */
export async function graphList(env = process.env, { api = null } = {}) {
  const { listGraphs } = await import('./dispatch/pick.mjs');
  if (!api) {
    const { API } = await import('./dispatch/api.mjs');
    api = new API(resolveConfig({ env }).graphUrl, { headers: () => headers(env), retries: 0 });
  }
  return listGraphs(api);
}

/** `enforcer dispatch list [--json]`: one line per graph (name, id, lifecycle/state, steps left), or the rows as JSON. */
export async function list(argv, env = process.env, { api = null, out = (s) => process.stdout.write(s) } = {}) {
  const rows = await graphList(env, { api });
  if (argv.includes('--json')) {
    out(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  const { formatRows } = await import('./dispatch/pick.mjs');
  if (!rows.length) out(`no graphs on ${resolveConfig({ env }).baseUrl}\n`);
  for (const l of formatRows(rows)) out(`${l}\n`);
  return 0;
}

/** True when a person is at a terminal: both stdin and stdout are TTYs. */
export const interactive = (io = process) => Boolean(io.stdin?.isTTY && io.stdout?.isTTY);

/**
 * `enforcer dispatch [flags]` with no graph on a terminal: pick one from the list, then start it with the same flags.
 * Off a terminal (or with nothing to pick) the usage, exit 2, as before.
 */
export async function pickAndStart(argv, env = process.env, { io = process, api = null, startFn = start } = {}) {
  if (!interactive(io)) {
    io.stdout.write(HELP);
    return 2;
  }
  const rows = await graphList(env, { api });
  if (!rows.length) {
    io.stdout.write(`no graphs on ${resolveConfig({ env }).baseUrl}\n`);
    return 2;
  }
  const { pick } = await import('./dispatch/pick.mjs');
  const chosen = await pick(rows, { input: io.stdin, output: io.stdout });
  if (!chosen) {
    io.stdout.write('cancelled; nothing started\n');
    return 1;
  }
  io.stdout.write(`dispatching ${chosen.name} (${chosen.id})\n`);
  return startFn([chosen.id, ...argv], env);
}

export async function main(argv, env = process.env) {
  if (argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  let resolved = null;
  if (argv[0] !== 'run') {
    // one resolver (src/where.mjs): --lite, the environment, the project's graph.json, the saved sign-in. It leaves `env`
    // saying the server and key it found, as exported variables would, so everything below and the detached
    // dispatcher's workers use them. `dispatch run` is started with that `env` already.
    const { useServer } = await import('./where.mjs');
    const u = await useServer(argv, { env });
    if (u.error) {
      process.stderr.write(`enforcer dispatch: ${u.error}\n`);
      return 2;
    }
    argv = u.argv;
    resolved = u.res;
  }
  const [sub, ...rest] = argv;
  try {
    if (sub === 'list' || sub === '--list') return await list(rest, env);
    // follow the dispatcher's log or a worker's stream (src/dispatch/tail.mjs); the graph may be the project's
    if (sub === 'tail') return await (await import('./dispatch/tail.mjs')).main(rest, env, { graph: resolved?.graph ?? null });
    // no graph named (nothing, or only flags such as --attend): a picker on a terminal, else the usage
    if (sub === undefined || graphArg(argv) === undefined) return await pickAndStart(argv, env);
    if (sub === 'status') {
      const graph = rest.find((a) => !a.startsWith('-'));
      const json = rest.includes('--json');
      if (!graph && json) {
        // no graph: which dispatchers run, for a reader that wants more than the sentence below
        const live = dispatchStates(env).filter((d) => alive(d.dispatcher));
        process.stdout.write(
          `${JSON.stringify(
            live.map((d) => ({ graph: d.graph, server: d.server, pid: d.dispatcher })),
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      if (!graph) {
        const live = dispatchStates(env).filter((d) => alive(d.dispatcher));
        const wl = await watchLine(env);
        if (wl) process.stdout.write(`${wl}\n`);
        process.stdout.write(
          live.length
            ? live
                .map(
                  (d) => `running: ${d.graph}${onServer(d.server, env) ? ` on ${d.server}` : ''}   (${dispatchCommand(`status ${d.graph}`, d.server, env)})\n`,
                )
                .join('')
            : `no dispatcher is running; start one with: ${inUse('<graph>', env)}\n`,
        );
        return 0;
      }
      process.stdout.write(json ? `${JSON.stringify(await statusJson(graph, env), null, 2)}\n` : await statusText(graph, env));
      return 0;
    }
    if (sub === 'stop') {
      const now = rest.includes('--now');
      const g = rest.find((x) => !x.startsWith('-'));
      if (!g) {
        process.stderr.write('usage: enforcer dispatch stop <graph> [--now]\n');
        return 2;
      }
      return await stop(g, env, undefined, { now });
    }
    if (sub === 'prune') {
      const i = rest.indexOf('--repo-root');
      if (rest.includes('--help') || rest.includes('-h')) {
        process.stdout.write(
          'usage: enforcer dispatch prune [--yes] [--repo-root dir]\n  without --yes: dry run, print what would be removed; --yes removes merged, clean, unheld worktrees and their local branches\n',
        );
        return 0;
      }
      const repoRoot = i >= 0 ? rest[i + 1] : join(homedir(), 'apps');
      const { pruneWorktrees, liveWorkerKeys } = await import('./dispatch/prune.mjs');
      const liveKeys = liveWorkerKeys(dispatchRoot(env));
      pruneWorktrees(repoRoot, { yes: rest.includes('--yes'), liveKeys });
      return 0;
    }
    if (sub === 'run') return await (await import('./dispatch/run.mjs')).main(rest, env); // the foreground dispatcher `start` detaches
    if (sub === 'unpark') {
      // a parked graph (its dispatcher exited 6) starts again on the watcher's next pass, whatever its fingerprint says
      const graph = rest[0];
      if (!graph || !/^[A-Za-z0-9._-]+$/.test(graph)) {
        process.stderr.write('usage: enforcer dispatch unpark <graph-id>\n');
        return 2;
      }
      const { unparkFile } = await import('./dispatch/watch.mjs');
      const f = unparkFile(configHome(env), graph, resolveConfig({ env }).baseUrl);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, `${new Date().toISOString()}\n`);
      process.stdout.write(`unpark requested for ${graph}; the watcher releases it on its next pass\n`);
      return 0;
    }
    if (sub === 'watch') {
      const { main: watchMain } = await import('./dispatch/watch.mjs');
      return await watchMain(rest, env, {
        cfgHome: configHome(env),
        // the same front door a person uses: preflight, route check, then a detached `dispatch run`
        start: (graph, pass, wenv) => start([graph, ...pass], wenv),
        alive: (graph) => dispatcherAlive(graph, env),
      });
    }
    return await start(argv, env);
  } catch (e) {
    process.stderr.write(`enforcer dispatch: ${e.message}\n`);
    return 2;
  }
}
