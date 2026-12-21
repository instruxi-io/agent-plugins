// Which graph, which server, where the credential is, which state directory: the one answer `enforcer where`, the
// dispatcher's front door (dispatch, status, stop, preflight), the graph hooks and the Herdr glue share (plan section 5.3).
//
// Server, highest first: --lite (the Graph Watch Lite app on this machine), then the base URL variable (config.mjs
// BASE_URL_VAR), then the project's .enforcer/graph.json, then the saved sign-in (and the governor's centralUrl), then
// the hosted service (config.mjs).
// The credential is never returned, only where it is found. Two Lite rules:
//   - --lite: the app's address from its run.json, its key from its token file (unless the environment's base URL and
//     key are already the app's: that pair wins);
//   - a server that is the loopback address on the live app's port, with no key in the environment, takes the app's
//     token file too. A project whose graph.json names http://127.0.0.1:7717 then works with nothing exported.
// Any other loopback server (a dev server on its own port) is used as named, with its own credential: the key a
// project's graph.json names in api_key_env (never the usual server's ENFORCER_API_KEY or GRAPH_API_KEY), else what the
// environment and the saved sign-in give. It is refused only when run.json says that very port is the app's and the
// check failed (a stale file, another instance, something else on the port): the app's token is then not read, and
// the person is told why.
// The token file is read only after src/lite-local.mjs checkLite passed: the port is run.json's, its process is alive,
// and the server on the port answers as that instance of Graph Watch Lite. It is sent to that address only.
import { BASE_URL_VAR, envBaseUrl, originOf, resolveConfig } from './config.mjs';
import { boundCredentials, enforcerKey, graphEnvKey, redirected } from './credentials.mjs';
import { checkLite, loopbackPort, readLiteToken, verifiedText } from './lite-local.mjs';
import { projectConfig } from './project-config.mjs';

/** Where the credential is, when it is the app's token file. */
export const LITE_TOKEN_LABEL = 'Lite token file';
export const LITE_FLAG = '--lite';
const GRAPH_JSON = '.enforcer/graph.json';
// the keys of the usual server: a project's graph.json naming another server does not get them, and cannot ask for them
const USUAL_KEYS = ['ENFORCER_API_KEY', 'GRAPH_API_KEY'];

const sameServer = (a, b) => originOf(a) !== null && originOf(a) === originOf(b);
const trim = (u) => String(u).replace(/\/+$/, '');
const envKey = (env) => (env.ENFORCER_API_KEY || '').trim();

/**
 * Where the graph credential for `server` is found under `env`, as a label (never the value): the same order
 * src/preflight.mjs headers() sends one in. One of ENFORCER_API_KEY, GRAPH_API_KEY, GRAPH_AUTH_HELPER, a named
 * variable, "saved key", "saved sign-in", "none".
 */
export function credentialLabel(server, env = process.env) {
  const e = { ...env, [BASE_URL_VAR]: server };
  const graphUrl = resolveConfig({ env: e, saved: undefined }).graphUrl;
  const pair = redirected({}, e) && envKey(e);
  if (e.GRAPH_AUTH_HELPER && !pair) return 'GRAPH_AUTH_HELPER';
  const gk = graphEnvKey(e);
  if (gk) return gk === envKey(e) ? 'ENFORCER_API_KEY' : 'GRAPH_API_KEY';
  const k = enforcerKey({ env: e, to: graphUrl });
  if (k) return k === envKey(e) ? 'ENFORCER_API_KEY' : 'saved key';
  if (boundCredentials(graphUrl, e)?.enforcer?.oauth?.access_token) return 'saved sign-in';
  return 'none';
}

/**
 * The key of the Graph Watch Lite app for a config that names `base`, or null: only when `base` is a loopback address,
 * the environment holds no key, and the app on that port passed checkLite. {key, baseUrl, check}. For the graph hooks.
 */
export async function liteKeyFor(base, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const port = loopbackPort(base);
  if (port === null || envKey(env)) return null;
  const check = await checkLite({ env, port, fetchImpl });
  if (!check.running) return null;
  return { key: readLiteToken(check), baseUrl: /** @type {string} */ (check.baseUrl), check };
}

/**
 * The resolution, without the secret:
 *   {graph, graphSource, server, serverSource, credential: {source, file}, lite, liteToken, fromProject, dropEnvKey, keyVar, error}
 * `lite` is checkLite's answer when the app was asked about and the server named is its port or --lite (else null);
 * `liteToken` says the app's token file is the credential; `keyVar` names the variable a project's graph.json gives as
 * the key source, when that is the credential; `error` is set when the server named cannot be used (--lite with no app
 * running, a graph.json naming the port run.json gives the app when the app fails the check).
 */
export async function resolveServer({ lite = false, graph = null, env = process.env, cwd = process.cwd(), fetchImpl = globalThis.fetch } = {}) {
  const proj = projectConfig(cwd, env);
  const out = {
    graph: graph || env.GRAPH_ID || proj.graphId || null,
    graphSource: graph ? 'argument' : env.GRAPH_ID ? 'GRAPH_ID' : proj.graphId ? proj.file : null,
    server: /** @type {string|null} */ (null),
    serverSource: '',
    credential: { source: 'none', file: /** @type {string|null} */ (null) },
    lite: /** @type {any} */ (null),
    liteToken: false,
    fromProject: false,
    dropEnvKey: false,
    keyVar: /** @type {string|null} */ (null),
    error: /** @type {string|null} */ (null),
  };
  const envBase = envBaseUrl(env);
  if (lite) {
    out.lite = await checkLite({ env, fetchImpl });
    out.serverSource = LITE_FLAG;
    if (!out.lite.running) return { ...out, error: `${LITE_FLAG}: ${out.lite.reason}` };
    out.server = out.lite.baseUrl;
    // the environment's pair already names the app: it wins, as an exported pair always has
    out.liteToken = !(envBase && envKey(env) && sameServer(envBase, out.server));
  } else {
    if (envBase) [out.server, out.serverSource] = [trim(envBase), BASE_URL_VAR];
    else if (proj.baseUrl) [out.server, out.serverSource] = [proj.baseUrl, proj.file || GRAPH_JSON];
    else {
      const cfg = resolveConfig({ env });
      [out.server, out.serverSource] = [cfg.baseUrl, cfg.source];
    }
    const fromProject = (out.fromProject = !envBase && !!proj.baseUrl);
    const port = loopbackPort(out.server);
    // a key in the environment belongs to the environment's server (or, with no base URL there, the saved one): a
    // graph.json naming a loopback port does not make it the app's, so the app is asked about whatever it holds
    if (port !== null && (fromProject || !envKey(env))) {
      const check = await checkLite({ env, port, fetchImpl });
      if (check.running) {
        out.lite = check;
        out.server = check.baseUrl;
        out.liteToken = true;
      } else if (check.port === port) {
        // run.json says this port is the app's and the app failed the check: whatever is there is not sent its token
        out.lite = check;
        if (fromProject) return { ...out, error: `${out.serverSource} names ${out.server}, but ${check.reason}` };
      }
      // any other loopback server is not the app's: used as named, with its own credential
    }
    // a key exported for the usual server is not sent to the one a project's graph.json names instead
    if (fromProject && !out.liteToken && envKey(env) && !sameServer(out.server, resolveConfig({ env }).baseUrl)) out.dropEnvKey = true;
    // the key source the project names for its own server
    if (fromProject && !out.liteToken && proj.apiKeyEnv && !USUAL_KEYS.includes(proj.apiKeyEnv) && (env[proj.apiKeyEnv] || '').trim())
      out.keyVar = proj.apiKeyEnv;
  }
  if (out.liteToken) out.credential = { source: LITE_TOKEN_LABEL, file: out.lite.tokenFile };
  else if (out.keyVar) out.credential = { source: `${out.keyVar} (named by graph.json)`, file: null };
  else {
    const e = { ...env };
    if (out.dropEnvKey) delete e.ENFORCER_API_KEY;
    out.credential = { source: credentialLabel(/** @type {string} */ (out.server), e), file: null };
  }
  return out;
}

/**
 * Make `env` say what `res` resolved, so everything after it (preflight, the API clients, the detached dispatcher and
 * its workers, which inherit `env`) reaches that server with that credential, the same way an exported
 * base URL variable and ENFORCER_API_KEY do. The app's token is read here, only for a verified app, and registered for
 * log redaction. Leaves `env` alone when it already names the server.
 */
export async function applyServer(res, env = process.env) {
  if (res.error) throw new Error(res.error);
  if (res.server && (res.liteToken || res.serverSource === LITE_FLAG || res.fromProject)) env[BASE_URL_VAR] = res.server;
  if (res.dropEnvKey) delete env.ENFORCER_API_KEY;
  if (res.keyVar) {
    const key = (env[res.keyVar] || '').trim();
    env[BASE_URL_VAR] = res.server;
    env.ENFORCER_API_KEY = key;
    const { addSecret } = await import('./dispatch/logs.mjs');
    addSecret(key);
  }
  if (res.liteToken) {
    const key = readLiteToken(res.lite);
    env[BASE_URL_VAR] = res.server;
    env.ENFORCER_API_KEY = key;
    const { addSecret } = await import('./dispatch/logs.mjs');
    addSecret(key);
  }
  return env;
}

/** `--lite` taken out of an argv: {lite, argv}. */
export function takeLiteFlag(argv) {
  return { lite: argv.includes(LITE_FLAG), argv: argv.filter((a) => a !== LITE_FLAG) };
}

/**
 * The front door's one call: resolve for `argv` (its --lite, the graph it names) and apply the answer to `env`.
 * Returns {argv without --lite, res}, or {error} (a line for the person) when the server named cannot be used.
 */
export async function useServer(argv, { graph = null, env = process.env, cwd = process.cwd(), fetchImpl = globalThis.fetch } = {}) {
  const { lite, argv: rest } = takeLiteFlag(argv);
  const res = await resolveServer({ lite, graph, env, cwd, fetchImpl });
  if (res.error) return { error: res.error, argv: rest, res };
  try {
    await applyServer(res, env);
  } catch (e) {
    return { error: /** @type {Error} */ (e).message, argv: rest, res };
  }
  return { argv: rest, res };
}

/** What `enforcer where` prints, as an object (the --json form). */
export async function whereInfo({ lite = false, graph = null, env = process.env, cwd = process.cwd(), fetchImpl = globalThis.fetch } = {}) {
  const res = await resolveServer({ lite, graph, env, cwd, fetchImpl });
  // the app is reported whether or not it is the server in use
  const app = res.lite || (await checkLite({ env, fetchImpl }));
  const { dispatchDir, dispatchRoot } = await import('./dispatch/server.mjs');
  const e = { ...env };
  if (res.server) e[BASE_URL_VAR] = res.server;
  return {
    graph: res.graph,
    graph_source: res.graphSource,
    server: res.server,
    server_source: res.serverSource,
    credential: res.credential,
    state_dir: res.graph ? dispatchDir(res.graph, e) : dispatchRoot(e),
    lite: {
      home: app.home,
      running: app.running,
      port: app.port,
      pid: app.running ? app.pid : null,
      version: app.version || null,
      instance: app.running ? verifiedText(app.verified) : null,
      reason: app.running ? null : app.reason,
    },
    error: res.error,
  };
}

/** The text form of whereInfo. */
export function whereText(w) {
  const L = [];
  L.push(`graph:       ${w.graph ? `${w.graph} (from ${w.graph_source})` : 'none (name one, set GRAPH_ID, or add .enforcer/graph.json)'}`);
  L.push(`server:      ${w.server ? `${w.server} (from ${w.server_source})` : `none (${w.server_source})`}`);
  L.push(`credential:  ${w.credential.source}${w.credential.file ? ` (${w.credential.file})` : ''}`);
  L.push(`state:       ${w.state_dir}`);
  const a = w.lite;
  L.push(
    `lite:        ${a.running ? `running on port ${a.port} (pid ${a.pid}${a.version ? `, version ${a.version}` : ''}), ${a.instance}` : `not running: ${a.reason}`}`,
  );
  if (w.error) L.push(`problem:     ${w.error}`);
  return `${L.join('\n')}\n`;
}

export const WHERE_HELP = `usage: enforcer where [<graph>] [--lite] [--json]
  which graph, which server, where the credential is found (never its value), the dispatcher's state directory for the
  graph, and whether the Graph Watch Lite app on this machine is running. --lite: as dispatch --lite would resolve it.
`;

/** `enforcer where [<graph>] [--lite] [--json]`. Exit 0, or 1 when the server named cannot be used. */
export async function main(argv, { env = process.env, out = (s) => process.stdout.write(s) } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(WHERE_HELP);
    return 0;
  }
  const graph = argv.find((a) => !a.startsWith('-')) || null;
  const w = await whereInfo({ lite: argv.includes(LITE_FLAG), graph, env: { ...env } });
  out(argv.includes('--json') ? `${JSON.stringify(w, null, 2)}\n` : whereText(w));
  return w.error ? 1 : 0;
}
