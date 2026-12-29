// The Graph Watch Lite app on this machine: where its data directory is, what its run.json says, whether the process it
// names is alive and is the one answering on its port, and where its token file is. Nothing here reads the token unless
// that check passed (plan section 5.3): the token is the app's key, and it goes to the app's port only.
//
// The data directory matches graphwatch-lite core/internal/server/datadir.go: GWLITE_HOME (made absolute), else Go's
// os.UserConfigDir() plus "graphwatch-lite" ($XDG_CONFIG_HOME or ~/.config on Linux, ~/Library/Application Support on
// macOS, %AppData% on Windows). run.json is {pid, port, started_at, version}, plus `instance` on a Lite that has it; the
// app's open Health call (POST /gwlite.v1.SystemService/Health, Connect JSON) answers {status} and, on that Lite, the
// same `instance`.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export const LITE_HOME_VAR = 'GWLITE_HOME';
export const LITE_DIR_NAME = 'graphwatch-lite';
export const LITE_RUN_FILE = 'run.json';
export const LITE_TOKEN_FILE = 'token';
/** The app's one call that needs no token (its contract, section 4). */
export const LITE_HEALTH_PATH = '/gwlite.v1.SystemService/Health';
const HEALTH_TIMEOUT_MS = 1500;

const pathsFor = (platform) => (platform === 'win32' ? win32 : posix);

/** Go's os.UserConfigDir() for `platform`, or null when it has none (Go answers an error then). */
export function userConfigDir({ env = process.env, platform = process.platform, home = null } = {}) {
  const P = pathsFor(platform);
  if (platform === 'win32') {
    const d = env.AppData || env.APPDATA || '';
    return d || null;
  }
  const h = home ?? env.HOME ?? (platform === process.platform ? homedir() : '');
  if (platform === 'darwin') return h ? P.join(h, 'Library', 'Application Support') : null;
  const x = env.XDG_CONFIG_HOME || '';
  if (x) return P.isAbsolute(x) ? x : null; // Go refuses a relative XDG_CONFIG_HOME
  return h ? P.join(h, '.config') : null;
}

/** The Lite data directory: GWLITE_HOME (made absolute), else the user config directory plus graphwatch-lite. Null when neither exists. */
export function liteHome({ env = process.env, platform = process.platform, home = null, cwd = null } = {}) {
  const P = pathsFor(platform);
  const own = env[LITE_HOME_VAR];
  if (own) return P.isAbsolute(own) ? P.normalize(own) : P.resolve(cwd ?? process.cwd(), own);
  const base = userConfigDir({ env, platform, home });
  return base ? P.join(base, LITE_DIR_NAME) : null;
}

/** The run.json and token paths in a Lite data directory. */
export function liteFiles(home, platform = process.platform) {
  const P = pathsFor(platform);
  return { runFile: P.join(home, LITE_RUN_FILE), tokenFile: P.join(home, LITE_TOKEN_FILE) };
}

/**
 * run.json as {pid, port, started_at, version, instance}, or {error} when it is missing or does not say a pid and a
 * port. `instance` is '' on a Lite that writes none.
 */
export function parseRunInfo(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return { error: 'run.json is not JSON' };
  }
  const pid = Number(j?.pid);
  const port = Number(j?.port);
  if (!Number.isInteger(pid) || pid <= 0) return { error: 'run.json names no process' };
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { error: 'run.json names no port' };
  return {
    pid,
    port,
    started_at: typeof j.started_at === 'string' ? j.started_at : '',
    version: typeof j.version === 'string' ? j.version : '',
    instance: typeof j.instance === 'string' ? j.instance : '',
  };
}

/** Whether a process with this pid exists (one we may not signal counts: it is there). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e)?.code === 'EPERM';
  }
}

/**
 * Whether the process `pid` holds a listening TCP socket on `port`: true or false where the system can say (Linux, from
 * /proc: the socket inodes among the process's open files, against the process's own listening table), null where it
 * cannot (another platform, or a process whose files we may not read). run.json's pid is then tied to the port.
 */
export function pidHoldsPort(pid, port, { platform = process.platform, procDir = '/proc' } = {}) {
  if (platform !== 'linux') return null;
  try {
    const inodes = new Set();
    for (const fd of readdirSync(`${procDir}/${pid}/fd`)) {
      let link = '';
      try {
        link = readlinkSync(`${procDir}/${pid}/fd/${fd}`);
      } catch {
        continue; // closed since the listing
      }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m) inodes.add(m[1]);
    }
    const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
    for (const table of ['tcp', 'tcp6']) {
      let text = '';
      try {
        text = readFileSync(`${procDir}/${pid}/net/${table}`, 'utf8');
      } catch {
        continue; // no IPv6 on this machine
      }
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode ...; st 0A is LISTEN
      for (const line of text.split('\n').slice(1)) {
        const c = line.trim().split(/\s+/);
        if (c[3] === '0A' && c[1]?.endsWith(`:${hex}`) && inodes.has(c[9])) return true;
      }
    }
    return false;
  } catch {
    return null;
  }
}

/** The loopback address the app listens on, for a port. */
export const liteBaseUrl = (port) => `http://127.0.0.1:${port}`;

/** The port of a loopback http URL (127.0.0.1, localhost, [::1]), else null. */
export function loopbackPort(u) {
  try {
    const url = new URL(String(u));
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    const port = Number(url.port || 80);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/**
 * Ask whatever listens on the loopback `port` the app's open Health call. No credential is sent. Returns
 * {lite, instance, why}: `lite` when it answers as Graph Watch Lite does (200, JSON whose status is ok or degraded).
 */
export async function liteHealth(port, { fetchImpl = globalThis.fetch, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await fetchImpl(`${liteBaseUrl(port)}${LITE_HEALTH_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return {
      lite: false,
      instance: '',
      why: `nothing answers on port ${port} (${/** @type {any} */ (e)?.cause?.code || /** @type {any} */ (e)?.name || 'error'})`,
    };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const status = body && typeof body === 'object' ? body.status : undefined;
  if (res.status !== 200 || !['ok', 'degraded'].includes(status))
    return { lite: false, instance: '', why: `port ${port} is held by something that does not answer as Graph Watch Lite (HTTP ${res.status})` };
  return { lite: true, instance: typeof body.instance === 'string' ? body.instance : '', why: null };
}

/**
 * The check from plan section 5.3, before the token is read: run.json names a process that is alive, the port asked
 * about (when one is) is run.json's, and the server on that port answers as Graph Watch Lite. When run.json carries an
 * instance id the answer must carry the same one. When it carries none (a Lite older than the id, graphwatch-lite WP0.8;
 * the releases up to v0.1.18), nothing ties that answer to this run.json, so the process it names must also hold the
 * port where the system can say so (pidHoldsPort: Linux), and `verified` says 'older' rather than 'instance'. Elsewhere
 * an older Lite is accepted on the live process, the port and the Lite answer alone. That is a decision made for the
 * Lites already out: drop the fallback when a Lite without the id is no longer supported.
 *
 * Returns {home, runFile, tokenFile, running, verified: 'instance'|'older'|null, port, pid, version, startedAt, instance, baseUrl,
 * reason} (startedAt and instance as run.json says them, '' when it says none).
 * `running` true means the token may be read and sent to `baseUrl`, and nowhere else.
 */
export async function checkLite({
  env = process.env,
  port = null,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  home = null,
  alive = pidAlive,
  holds = pidHoldsPort,
} = {}) {
  const dir = liteHome({ env, platform, home });
  const out = {
    home: dir,
    runFile: null,
    tokenFile: null,
    running: false,
    verified: /** @type {'instance'|'older'|null} */ (null),
    port: null,
    pid: null,
    version: '',
    startedAt: '',
    instance: '',
    baseUrl: null,
    reason: /** @type {string|null} */ (null),
  };
  if (!dir) return { ...out, reason: 'no user config directory to look for Graph Watch Lite in' };
  Object.assign(out, liteFiles(dir, platform));
  let text;
  try {
    text = readFileSync(/** @type {string} */ (out.runFile), 'utf8');
  } catch {
    return { ...out, reason: `Graph Watch Lite is not running (no ${LITE_RUN_FILE} in ${dir})` };
  }
  const run = parseRunInfo(text);
  if ('error' in run) return { ...out, reason: `${run.error} (${out.runFile})` };
  Object.assign(out, { port: run.port, pid: run.pid, version: run.version, startedAt: run.started_at, instance: run.instance });
  if (!alive(run.pid)) return { ...out, reason: `Graph Watch Lite is not running (${LITE_RUN_FILE} names process ${run.pid}, which has ended)` };
  if (port !== null && Number(port) !== run.port) return { ...out, reason: `port ${port} is not Graph Watch Lite's (${LITE_RUN_FILE} says ${run.port})` };
  const h = await liteHealth(run.port, { fetchImpl });
  if (!h.lite) return { ...out, reason: /** @type {string} */ (h.why) };
  if (run.instance && h.instance !== run.instance)
    return { ...out, reason: `the server on port ${run.port} is another instance than the one ${LITE_RUN_FILE} names` };
  if (!run.instance && h.instance) return { ...out, reason: `the server on port ${run.port} names an instance and ${LITE_RUN_FILE} names none` };
  if (!run.instance && holds(run.pid, run.port, { platform }) === false)
    return {
      ...out,
      reason: `the server on port ${run.port} is not held by process ${run.pid}, which ${LITE_RUN_FILE} names, so it is not the app ${LITE_RUN_FILE} describes`,
    };
  return { ...out, running: true, verified: run.instance ? 'instance' : 'older', baseUrl: liteBaseUrl(run.port) };
}

/** What `verified` means, for a person. */
export const verifiedText = (v) => (v === 'instance' ? 'instance verified' : v === 'older' ? 'instance not verified (older Lite)' : 'not verified');

/** The token, read only for a check that passed. Throws otherwise, or when the file is empty or unreadable. */
export function readLiteToken(check) {
  if (!check?.running || !check.verified || !check.tokenFile) throw new Error('Graph Watch Lite was not verified; its token is not read');
  const t = readFileSync(check.tokenFile, 'utf8').trim();
  if (!t) throw new Error(`Graph Watch Lite's token file is empty (${check.tokenFile})`);
  return t;
}

/**
 * The token file of the app when `base` is its address (loopback, run.json's port, its process alive), else null. Reads
 * run.json only, never the token, and asks the network nothing: for the commands printed for a person, whose own shell
 * reads the file (src/dispatch/server.mjs graphwatch).
 */
export function liteTokenFileFor(base, { env = process.env, platform = process.platform, home = null, alive = pidAlive } = {}) {
  const port = loopbackPort(base);
  const dir = port === null ? null : liteHome({ env, platform, home });
  if (!dir) return null;
  const { runFile, tokenFile } = liteFiles(dir, platform);
  let run;
  try {
    run = parseRunInfo(readFileSync(runFile, 'utf8'));
  } catch {
    return null;
  }
  return !('error' in run) && run.port === port && alive(run.pid) ? tokenFile : null;
}
