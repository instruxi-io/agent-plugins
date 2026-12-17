// Launching workers: the worker environment, detached spawn, and process-group kill (SIGTERM, a grace period, then
// SIGKILL) by process.kill(-pid). What differs per harness (argv, environment, files, stream) is its adapter's job
// (./harness/<name>.mjs); launchCmd and endpointEnv here only pick the adapter.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, closeSync, chmodSync, rmSync, readdirSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { openStream, redactFile } from './logs.mjs';
import { join, delimiter } from 'node:path';
import { resolveConfig, originOf, DEFAULT_BASE_URL, BASE_URL_VAR } from '../config.mjs';
import { homeUrl } from '../credentials.mjs';
import { PROFILE_NAME } from '../../lib/governor/profiles/headless-worker.mjs';
import { ADAPTERS, HARNESSES, adapterFor } from './harness/index.mjs';
import { PLUGIN_DIR, pluginDirs, knowsModel } from './harness/common.mjs';
import { mergeResourceAttributes, runAttributes } from './otel.mjs';

export { PLUGIN_DIR, LAND_PR, pluginNameOf, pluginDirs, routeToken } from './harness/common.mjs';
export {
  AGENT,
  GRAPH_TOOLS,
  PREFIXES,
  BASE_TOOLS,
  DISABLED_PLUGINS,
  workerSettings,
  allowedTools,
  ENDPOINT_DROP,
  ENDPOINT_MODEL_VARS,
  agentMcpConfig,
  mcpConfigPath,
  writeAgentMcpConfig,
  removeAgentMcpConfigs,
} from './harness/claude.mjs';
export { HARNESSES, adapterFor };
export { sweepWorkerFiles } from './harness/index.mjs';
// `resume`: the harness can continue a session by id (a --warm launch, a remediation). Only claude is verified; codex
// (`codex exec resume <id>`) and gemini (`--resume <id>`) document one, but neither argv is checked against the CLI
// versions these launches target, so they start cold until it is (docs/graph/DISPATCHER.md "Warm sessions and handoffs").
export const HARNESS_CAPS = Object.fromEntries(Object.entries(ADAPTERS).map(([k, a]) => [k, a.caps]));

export const harnessCanResume = (harness) => HARNESS_CAPS[harness || 'claude']?.resume === true;

export const harnessKnowsModel = (harness, model) => knowsModel(HARNESS_CAPS[harness], model);

/** The refusal message for a harness that cannot run workers, else null. */
export function harnessRefusal(harness, experimental) {
  const cap = /** @type {any} */ (HARNESS_CAPS[harness] || {});
  if (cap.supported === false) return `--harness ${harness} is not supported: ${cap.why || 'no capability'}`;
  if (cap.experimental && !experimental) return `--harness ${harness} is experimental: pass --experimental to use it`;
  return null;
}

/** The only inherited variables: the operator's keys (ENFORCER_API_KEY, GRAPH_API_KEY, cloud keys, gh tokens) never pass. */
export const ENV_ALLOW = [
  'ENABLE_CLAUDEAI_MCP_SERVERS', // always set to false for a worker (workerEnv); listed so the allowlist test holds
  'PATH',
  'HOME',
  'LANG',
  'TERM',
  'TMPDIR',
  'SHELL',
  'USER',
  'LOGNAME',
  'GRAPH_ID',
  BASE_URL_VAR,
  'ENFORCER_PROFILE',
  'ENFORCER_GOVERNOR_RULES',
  'ENFORCER_CONTEXT_PACK',
  'ENFORCER_HARNESS',
  'JEV_HOOKS_HEADLESS',
  'CLAUDE_PLUGIN_ROOT',
  'ENFORCER_PLUGIN_ROOT',
  // named locale and Claude variables (no CLAUDE_* or LC_* prefix passes: an unknown variable may carry a secret)
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  // OTel resource attributes (no secret: they are sent on every record); workerEnv rewrites it with the launch's own (./otel.mjs)
  'OTEL_RESOURCE_ATTRIBUTES',
];
export const ENV_ALLOW_PREFIX = [];
/** The owner's default for whether dispatched workers run with the worker rules on: decisioning is off unless configured. The one place to change it. */
export const DEFAULT_WORKER_RULES = 'off';
export const WORKER_RULES_MODES = ['on', 'off'];
/** The one preflight line that states the mode. */
export const workerRulesLine = (mode = DEFAULT_WORKER_RULES) =>
  mode === 'on'
    ? 'workers run with the worker rules ON (pass --worker-rules off to relax them)'
    : 'workers run with the worker rules OFF (pass --worker-rules on to enforce them)';
/** Scopes a worker token may carry: graph only. */
export const WORKER_SCOPES = ['graph:read', 'graph:write'];

const allowed = (k) => ENV_ALLOW.includes(k) || ENV_ALLOW_PREFIX.some((p) => k.startsWith(p));

/** ROUTES.md item 4: the endpoint variables for `route` set on `out` in place, by the route harness's adapter. A route with no endpoint changes nothing. */
export function endpointEnv(out, route, env = process.env) {
  const ep = route?.endpoint;
  if (!ep) return out;
  const harness = route.harness || 'claude';
  const a = ADAPTERS[harness];
  // Validation (routes.mjs) refuses an endpoint on a harness without one, so this is a second guard, not a path.
  if (!a?.apis.length || !a.endpointEnv) throw new Error(`${harness} cannot use a custom endpoint`);
  return a.endpointEnv(out, route, env);
}

/** The worker environment: the allowlist, the run's worker-scoped token (as GRAPH_API_KEY), if the operator
 *  provides one, a repo-scoped GH_TOKEN (ENFORCER_WORKER_GH_TOKEN), and, for a route with an endpoint, that
 *  endpoint's variables (endpointEnv; the token from the route's token_env, read in `routeEnv` or `env`). Nothing else.
 *  For a launch for `node` ({id, key}), OTEL_RESOURCE_ATTRIBUTES carries enforcer.graph_id, node_key, node_id and, when
 *  known, run_id, merged with the operator's own value (./otel.mjs). */
export function workerEnv(
  graphId,
  env = process.env,
  {
    token = null,
    release = false,
    runId = null,
    node = null,
    workerRules = DEFAULT_WORKER_RULES,
    context = 'on',
    baseUrl = null,
    enforcerHome = null,
    governorHome = null,
    route = null,
    routeEnv = null,
    harness = 'claude',
  } = {},
) {
  const root = pluginDirs()[0];
  const out = {};
  for (const [k, v] of Object.entries(env)) if (allowed(k) && v !== undefined) out[k] = v;
  // `enforcer` inside a worker is THIS plugin's bin, ahead of whatever the operator's PATH resolves: on 2026-10-13 the
  // shell shim `enforcer harness install` writes ran a Grok runtime copy two minor versions old, and every worker
  // launched through it died at once (`--agent enforcer:graph-worker not found`) or ran old evidence code.
  out.PATH = [join(root, 'bin'), ...(out.PATH ? [out.PATH] : [])].join(delimiter);
  Object.assign(out, {
    GRAPH_ID: graphId,
    ENFORCER_PROFILE: PROFILE_NAME, // = PROFILE_ENV
    JEV_HOOKS_HEADLESS: '1',
    CLAUDE_PLUGIN_ROOT: root,
    ENFORCER_PLUGIN_ROOT: root,
    // A headless worker never needs the operator's claude.ai connectors (Gmail, Slack, Drive, Calendar...). With the
    // allowlisted environment Claude Code attached all of them to every worker (12 servers on the Spark, 5 signed in);
    // --allowedTools kept them uncallable, but a worker should not hold the operator's mailbox at all.
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  });
  // the harness's own tweaks (grok drops CLAUDE_PLUGIN_ROOT: see harness/grok.mjs)
  ADAPTERS[harness || 'claude']?.env?.(out);
  // The host root the dispatcher itself talks to (the same resolver its API client uses): without it a worker holding only an API key has no base and its hooks go silent.
  try {
    out[BASE_URL_VAR] = baseUrl || resolveConfig({ env }).baseUrl;
  } catch {
    if (!out[BASE_URL_VAR]) out[BASE_URL_VAR] = DEFAULT_BASE_URL;
  }
  out.ENFORCER_GOVERNOR_RULES = workerRules === 'on' ? 'on' : 'off'; // always set from the flag: an inherited value never decides
  out.ENFORCER_CONTEXT_PACK = context === 'off' ? '0' : '1'; // always set from the flag
  if (release) out.ENFORCER_RELEASE_NODE = '1';
  if (runId) {
    out.GRAPH_RUN_ID = String(runId);
    out.ENFORCER_GRAPH_RUN_ID = String(runId);
  }
  // The worker's credential has two readers: the graph hooks read GRAPH_API_KEY, but the plugin's MCP header helper (bin/enforcer-headers.mjs,
  // src/credentials.mjs) reads ENFORCER_API_KEY and otherwise falls back to the OPERATOR's saved sign-in, so a claim made through the MCP tools
  // would be attributed to the operator, not the agent. Give both the same token. The operator's own ENFORCER_API_KEY is still never inherited.
  if (token) {
    out.GRAPH_API_KEY = token;
    out.ENFORCER_API_KEY = token;
    // HOME stays (git, gh and friends need it) but the shared sign-in lives under ENFORCER_HOME: point that at an empty per-run directory.
    if (enforcerHome) out.ENFORCER_HOME = enforcerHome;
    // The governor's receipts go to a lane of their own (governorLane): in the operator's record they would be shipped by
    // whichever process ships next, under ITS credential, and one run would land as two sessions under two accounts.
    if (governorHome) out.GOVERNOR_HOME = governorHome;
  }
  if (env.ENFORCER_WORKER_GH_TOKEN) out.GH_TOKEN = env.ENFORCER_WORKER_GH_TOKEN;
  // Telemetry names the graph, node and run (./otel.mjs): every harness gets the variable; claude also gets it in its
  // --settings (harness/claude.mjs plan), because a settings file's env wins over the process environment.
  const attrs = mergeResourceAttributes([env.OTEL_RESOURCE_ATTRIBUTES], runAttributes({ graphId, node, runId }));
  if (attrs) out.OTEL_RESOURCE_ATTRIBUTES = attrs;
  else delete out.OTEL_RESOURCE_ATTRIBUTES;
  // A route with an endpoint: that harness's base URL, token and model variables, and the operator's provider credentials dropped.
  if (route?.endpoint) endpointEnv(out, route, routeEnv || env);
  return out;
}

/** The governor's record directory as the governor itself resolves it (lib/governor/core/store.mjs DIR), for `env`. */
export const governorDir = (env = process.env) =>
  env.GOVERNOR_HOME || join(env.ENFORCER_CONFIG_HOME || join(env.HOME || env.USERPROFILE || '.', '.config', 'enforcer'), 'governor');

/** A stable, non-secret lane name for the account a worker credential speaks as: the worker agent id when the dispatcher mints, else a hash of the agent key. */
export const laneId = ({ agent = null, agentKey = null } = {}) => {
  const owner = agent ? `agent:${agent}` : agentKey ? `key:${agentKey}` : null;
  return owner ? createHash('sha256').update(owner).digest('hex').slice(0, 16) : null;
};

/**
 * The governor record a worker with its own credential writes to: `<governor dir>/agents/<laneId>`, one per account per machine.
 *
 * WHY. The governor keeps ONE receipt file and ONE outbox per machine, and its shipper sends whatever is pending under the
 * credential of the process that runs it. A worker carries the agent's key while the operator's own sessions carry the
 * operator's sign-in, so each shipped the other's receipts: a dispatched run's decisions landed under the operator's account
 * while its Claude telemetry landed under the agent's, and the console counted one run as two sessions. A lane per account
 * means only that account's processes ever ship it. It persists across runs (its chain continues, it is one install, not one
 * per run), and the operator's config.json is copied in on each launch so shipOn and the local rules still follow the operator.
 * The copy names the worker's server (`baseUrl`): the operator's centralUrl and ingestUrl belong to the operator's server.
 * Returns the lane path, or null when there is no credential of its own to keep apart.
 */
export function governorLane(owner, env = process.env, baseUrl = null) {
  const id = laneId(owner);
  if (!id) return null;
  const base = governorDir(env);
  const lane = join(base, 'agents', id);
  mkdirSync(lane, { recursive: true, mode: 0o700 });
  try {
    chmodSync(lane, 0o700);
  } catch {
    /* best effort */
  }
  let cfg = null;
  try {
    cfg = readFileSync(join(base, 'config.json'));
  } catch {
    /* no operator config: the defaults apply, as they do for the operator */
  }
  if (cfg && baseUrl) cfg = laneConfig(cfg, baseUrl, env);
  if (cfg) {
    const tmp = join(lane, `.config.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, cfg, { mode: 0o600 });
      renameSync(tmp, join(lane, 'config.json'));
    } catch {
      rmSync(tmp, { force: true });
    }
  }
  return lane;
}

/** The operator's governor config for a worker on `baseUrl`: on the operator's own server as it is, elsewhere without the operator's addresses. */
function laneConfig(text, baseUrl, env) {
  if (originOf(baseUrl) === originOf(homeUrl({}, env))) {
    if (originOf(baseUrl) === originOf(DEFAULT_BASE_URL)) return text;
    // a worker has no saved sign-in to learn its operator's server from, so the config names it
    return edited(text, (c) => ({ ...c, centralUrl: baseUrl }));
  }
  return edited(text, ({ centralUrl: _central, ingestUrl: _ingest, ...rest }) => rest);
}
const edited = (text, f) => {
  try {
    return JSON.stringify(f(JSON.parse(String(text))));
  } catch {
    return text; // not JSON: the governor refuses it as it refuses the operator's
  }
};

/** The governor's shipper (lib/governor/core/bin/ship.mjs). */
export const GOVERNOR_SHIPPER = join(PLUGIN_DIR, 'lib', 'governor', 'core', 'bin', 'ship.mjs');

/**
 * Ship what a worker's lane still holds, with the worker's own environment (its credential), before that credential is revoked.
 * The worker's hooks ship at most every 30s, so the last receipts of a run would otherwise wait for the next run of the same
 * account. Bounded; never throws. Resolves to the shipper's one line, or null.
 */
export function drainGovernorLane(env, { shipper = GOVERNOR_SHIPPER, timeoutMs = 20_000, tries = 3, waitMs = 2_000, spawnImpl = spawn } = {}) {
  if (!env?.GOVERNOR_HOME) return Promise.resolve(null);
  const once = () =>
    new Promise((resolve) => {
      let out = '';
      let p;
      try {
        p = spawnImpl(process.execPath, [shipper, '--print'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        return resolve(null);
      }
      const t = setTimeout(() => {
        try {
          p.kill('SIGKILL');
        } catch {
          /* gone */
        }
      }, timeoutMs);
      p.stdout?.on('data', (d) => (out += d));
      p.on('error', () => {
        clearTimeout(t);
        resolve(null);
      });
      p.on('close', () => {
        clearTimeout(t);
        resolve(out.trim() || null);
      });
    });
  return (async () => {
    let line = null;
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise((r) => setTimeout(r, waitMs));
      line = await once();
      // A shipper the worker's own hook kicked may still hold the lane's lock: wait it out rather than leave the tail.
      if (!line || !/another shipper is running/.test(line)) break;
    }
    return line;
  })();
}

/** Mint a worker-scoped credential for the run through the agent credential route; null when no worker agent is configured. */
export async function mintWorkerToken(api, env = process.env, name = 'graph-worker') {
  return (await mintWorkerCredential(api, env, name))?.secret || null;
}

/**
 * The new credential's id in an issue response. enforcer-v3 answers `{success, data: {credential: {id, ...}, secret}}`
 * (IssuedCredential in enforcer-v3 internal/usecase/agents/views.go); a flat `data.id` / `data.credential_id` is still read.
 */
export const issuedCredentialId = (r) => {
  const d = r?.data;
  const id = d?.credential?.id || d?.id || d?.credential_id;
  return typeof id === 'string' && id ? id : null;
};

/**
 * As mintWorkerToken, but returns {secret, id, agent} so the caller can revoke it; throws when the mint answered without a secret.
 * A response without the credential's id is warned about: without it the credential cannot be revoked and lives its full day.
 */
export async function mintWorkerCredential(
  api,
  env = process.env,
  name = 'graph-worker',
  { warn = (m) => process.stderr.write(`graph-dispatch: ${m}\n`) } = {},
) {
  const agent = env.ENFORCER_WORKER_AGENT_ID;
  if (!agent) return null;
  const r = await api.call('POST', `/agents/${agent}/credentials`, { name, scopes: WORKER_SCOPES, expires_in_days: 1 });
  const secret = r?.data?.secret || null;
  if (!secret) throw new Error(`no secret in the mint response (status ${r?.status ?? 'unknown'})`);
  const id = issuedCredentialId(r);
  if (!id) warn(`the worker credential "${name}" came back without an id, so it cannot be revoked when the worker exits; it expires on its own in a day`);
  return { secret, id, agent };
}

/** Delete a minted worker credential; best effort, returns true when the call did not throw. */
export async function revokeWorkerCredential(api, cred) {
  if (!cred?.id) return false;
  try {
    await api.call('DELETE', `/agents/${cred.agent}/credentials/${cred.id}`);
    return true;
  } catch {
    return false;
  }
}

/** The argv of a worker launch, from the harness's adapter. `session` names (or with `resume`, continues) a claude session. */
export function launchCmd(prompt, model, args, key, opts = {}) {
  const harness = opts.harness || args.harness || 'claude';
  return adapterFor(harness).command(prompt, model, args, key, opts);
}

/** The variable carrying a worker's launch nonce: recorded in pids.json, checked before a reap, and swept for after a kill. */
export const NONCE_ENV = 'ENFORCER_LAUNCH_NONCE';
const hasProc = () => {
  try {
    readFileSync('/proc/self/stat');
    return true;
  } catch {
    return false;
  }
};

/** A process's start time as an opaque string, or null when it cannot be read: field 22 of /proc/<pid>/stat
 *  (clock ticks since boot) where /proc exists, `ps -o lstart=` elsewhere (macOS). A reused pid has a different one. */
export function procStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (hasProc()) {
    try {
      const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' '); // f[0] is field 3 (state), so field 22 is f[19]
      return f[19] ? 'proc:' + f[19] : null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') return null;
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  const t = (r.stdout || '').trim();
  return r.status === 0 && t ? 'ps:' + t : null;
}

/** The launch nonce in a process's environment: the value, '' when it carries none, null when the environment cannot be read
 *  (/proc/<pid>/environ on Linux, `ps eww` on macOS; nothing elsewhere). */
export function procNonce(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (hasProc()) {
    try {
      const e = readFileSync(`/proc/${pid}/environ`, 'utf8')
        .split('\0')
        .find((x) => x.startsWith(NONCE_ENV + '='));
      return e ? e.slice(NONCE_ENV.length + 1) : '';
    } catch {
      return null;
    }
  }
  if (process.platform !== 'darwin') return null;
  const r = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const m = new RegExp(`(?:^|\\s)${NONCE_ENV}=([0-9a-f-]+)`).exec(r.stdout || '');
  return m ? m[1] : '';
}

/** '' when `pid` is provably the worker recorded as `rec` ({start, nonce} from pids.json), else why it is not (and must not be killed). */
export function verifyWorker(pid, rec) {
  if (!rec || typeof rec !== 'object' || !rec.start || !rec.nonce) return 'no recorded start time and launch nonce';
  const st = procStartTime(pid);
  if (st === null) return 'its start time cannot be read';
  if (st !== rec.start) return 'its start time differs from the recorded one (the pid was reused)';
  const n = procNonce(pid);
  if (n === null) return 'its environment cannot be read to check the launch nonce';
  if (n !== rec.nonce) return 'its environment does not carry the recorded launch nonce';
  return '';
}

/** Pids whose environment carries this launch nonce (a worker's descendant that left the group with setsid still does).
 *  Needs /proc: null where it is not available (macOS, Windows), which is the documented limit of the sweep. */
export function pidsWithNonce(nonce) {
  if (!nonce || !hasProc()) return nonce ? null : [];
  let names;
  try {
    names = readdirSync('/proc');
  } catch {
    return null;
  }
  const needle = `${NONCE_ENV}=${nonce}`;
  const out = [];
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${n}/environ`, 'utf8').split('\0').includes(needle)) out.push(Number(n));
    } catch {
      /* gone, or not ours */
    }
  }
  return out;
}

/** SIGKILL every process carrying the nonce; returns the pids signalled (null when /proc is not available). */
export function killNonce(nonce) {
  const pids = pidsWithNonce(nonce);
  for (const pid of pids || [])
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  return pids;
}

/** A worker's stdio: stdin ignored (/dev/null), stdout and stderr to its log. Exported so a test can hold it to that. */
export const WORKER_STDIO = (fd) => /** @type {['ignore', number, number]} */ (['ignore', fd, fd]);

/** A launched process: `detached` (its own session and group, group id = pid), output to a log file.
 *  .exited is null while it runs, then {code, signal}; .done resolves at exit. .nonce is the launch nonce put in its
 *  environment (NONCE_ENV) and .start its start time, both recorded in pids.json so a later reap can prove the pid is ours. */
export function spawnWorker(cmd, { cwd, logPath, env = process.env, cleanup = [], secrets = [] }) {
  const nonce = randomUUID();
  env = { ...env, [NONCE_ENV]: nonce };
  const tidy = () => {
    for (const f of cleanup)
      try {
        rmSync(f, { force: true, recursive: true }); // a file, or a per-worker dir (codex's CODEX_HOME)
      } catch {
        /* gone */
      }
  };
  const fd = openStream(logPath);
  let child;
  try {
    // stdin is /dev/null for every harness, and must stay so: `codex exec` with an open stdin blocks forever on
    // "Reading additional input from stdin..." (codex 0.164); claude -p and the others only ever get EOF there.
    child = spawn(cmd[0], cmd.slice(1), { cwd, env, detached: true, stdio: WORKER_STDIO(fd) });
  } finally {
    closeSync(fd);
  }
  const p = { child, pid: child.pid, exited: null, returncode: null, nonce, start: procStartTime(child.pid) };
  p.done = new Promise((res) => {
    child.on('error', (e) => {
      if (!p.exited) {
        tidy();
        p.exited = { code: 127, signal: null, error: e };
        p.returncode = 127;
        res(p.exited);
      }
    });
    child.on('exit', (code, signal) => {
      tidy();
      p.exited = { code, signal };
      redactFile(logPath, secrets);
      p.returncode = code ?? (signal === 'SIGKILL' ? 137 : 143);
      res(p.exited);
    });
  });
  child.unref?.();
  return p;
}
export const alive = (p) => p != null && p.exited === null;

const sig = (pid, n) => {
  try {
    process.kill(-pid, n);
    return true;
  } catch {
    return false;
  }
};

/** SIGTERM the worker's process group, wait `grace` ms, then SIGKILL it. Resolves once it has exited (or 10 s after KILL).
 *  Then, where /proc exists, SIGKILL any process still carrying the worker's launch nonce (one that left the group with setsid);
 *  on macOS and Windows such a process survives. */
export async function killGroup(p, grace = 30000, killWait = 10000) {
  if (!alive(p)) return;
  const wait = (ms) =>
    new Promise((r) => {
      const t = setTimeout(() => r('timeout'), ms);
      p.done.then(() => {
        clearTimeout(t);
        r('exit');
      });
    });
  sig(p.pid, 'SIGTERM');
  if ((await wait(grace)) === 'timeout') {
    sig(p.pid, 'SIGKILL');
    await wait(killWait);
  }
  killNonce(p.nonce);
}

/** True when the process exists (kill -0), whether or not it leads a group: a dispatcher started with `&` is not a leader. */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** True when pid is alive and a session leader (pgid == pid): how a worker we launched looks; a recycled pid usually is not. */
export function pidAliveGroup(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
