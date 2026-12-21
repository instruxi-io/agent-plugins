// One dispatcher, one Enforcer server: what follows from which server that is. Workers get its MCP address and a
// credential that belongs to it, their telemetry goes to it or nowhere, its state has a directory of its own, and the
// commands printed for a person reach it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BASE_URL_VAR, DEFAULT_BASE_URL, resolveConfig, serverSlug } from '../config.mjs';
import { boundCredentials, exporterServer, graphEnvKey, readCredentials } from '../credentials.mjs';
import { isHosted, sameServer } from '../other-server.mjs';
import { liteHome, liteTokenFileFor } from '../lite-local.mjs';
import { errorCode } from './api.mjs';

/** The path every Enforcer telemetry export ends with (governance OTLP). */
const OTLP_PATH = '/api/v1/governance/otlp';

export { isHosted, sameServer };

/**
 * The key workers run on when the dispatcher was given neither --agent nor a worker agent and this machine has no
 * sign-in for the server in use: the key in the environment, which is what the dispatcher itself runs on. Null when a
 * saved sign-in covers the server (workers use that, as always) or there is no key. A graph API on a server of its own
 * (GRAPH_BASE_URL) has a key of its own, which is not given to workers: they talk to the base URL's server only.
 */
export function operatorKey(env = process.env) {
  const own = boundCredentials(null, env)?.enforcer;
  if (own?.api_key || own?.oauth?.access_token) return null;
  return (!graphElsewhere(env) && graphEnvKey(env)) || (env.ENFORCER_API_KEY || '').trim() || null;
}

/** The graph API's address when the environment puts it on another server than the base URL's, where workers work; else null. */
export function graphElsewhere(env = process.env) {
  const { baseUrl, graphUrl } = resolveConfig({ env });
  return sameServer(baseUrl, graphUrl) ? null : graphUrl;
}

/**
 * Whether an exporter that sends to `endpoint` would send a worker's telemetry to another Enforcer server than `base`.
 * Somebody's own collector is none of our business and stays. With no endpoint known, only the hosted service is
 * assumed to be where it goes.
 */
export function exportsElsewhere(base, endpoint) {
  if (!endpoint) return !isHosted(base);
  if (sameServer(endpoint, base) || sameServer(exporterServer(endpoint), base)) return false;
  return isHosted(endpoint) || String(endpoint).includes(OTLP_PATH);
}

/** `<graph>` on the hosted service, `<graph>@<host>-<port>` on any other: the same graph id on two servers is two graphs. */
export const dispatchName = (graph, base) => (serverSlug(base) ? `${graph}@${serverSlug(base)}` : String(graph));

const baseOf = (env) => resolveConfig({ env }).baseUrl;
export const configHome = (env = process.env) => env.ENFORCER_CONFIG_HOME || join(homedir(), '.config', 'enforcer');
export const dispatchRoot = (env = process.env) => join(configHome(env), 'dispatch');
/** The state directory of a graph's dispatcher on the server in use. */
export const dispatchDir = (graph, env = process.env) => join(dispatchRoot(env), dispatchName(graph, baseOf(env)));

/** Every dispatcher state directory, as {name, graph, server, dispatcher}; server is the hosted service when none was recorded. */
export function dispatchStates(env = process.env) {
  let names = [];
  try {
    names = readdirSync(dispatchRoot(env));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const p = JSON.parse(readFileSync(join(dispatchRoot(env), name, 'pids.json'), 'utf8'));
      return [{ name, graph: name.split('@')[0], server: p.server || (name.includes('@') ? null : DEFAULT_BASE_URL), dispatcher: p.dispatcher || 0 }];
    } catch {
      return [];
    }
  });
}

/** `VAR=<server> ` in front of an enforcer command about a dispatcher on another server than the one in use, else ''. */
export const onServer = (server, env = process.env) => (!server || sameServer(server, baseOf(env)) ? '' : `${BASE_URL_VAR}=${server} `);

const shellQuote = (v) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(v) ? v : `'${String(v).replace(/'/g, "'\\''")}'`);

/**
 * An `enforcer dispatch <args>` command for a person to paste, written so that it reaches `server` from a shell with nothing
 * exported. The Graph Watch Lite app on this machine (its address, the port run.json gives, its process alive: the check
 * liteTokenFileFor makes, whichever way the dispatcher came to it: --lite, the app's token file, or an exported pair) is
 * reached with `--lite`, which finds its port and its key itself, so the line holds no address and no key; with GWLITE_HOME
 * set, the data directory goes in front, or the pasted line would find the user's own app instead. Another server than the
 * one in use gets its address in front (onServer); the one in use needs nothing.
 */
export function dispatchCommand(args, server, env = process.env) {
  if (server && liteTokenFileFor(server, { env })) {
    const home = env.GWLITE_HOME ? `GWLITE_HOME=${shellQuote(liteHome({ env }))} ` : '';
    return `${home}enforcer dispatch ${args} --lite`;
  }
  return `${onServer(server, env)}enforcer dispatch ${args}`;
}

/**
 * How to start a `graphwatch` command so that it reaches `base`. graphwatch takes its server from GRAPH_BASE_URL, then the
 * saved sign-in, then the hosted service, and never from the variable the plugin uses; without this a decision about a
 * local graph would be asked of the hosted service. The plugin's variable is set too, for the credential helper it may call.
 * For the Graph Watch Lite app on this machine, whose key graphwatch does not look for, the key is given by the path of the
 * app's token file, read by the person's own shell: the file's content is never printed.
 */
export function graphwatch(base, env = process.env) {
  const own = readCredentials()?.enforcer?.base_url || DEFAULT_BASE_URL;
  if (sameServer(base, own)) return 'graphwatch';
  const tokenFile = liteTokenFileFor(base, { env });
  const key = tokenFile ? `ENFORCER_API_KEY="$(cat '${tokenFile.replace(/'/g, "'\\''")}')" ` : '';
  return `${BASE_URL_VAR}=${base} GRAPH_BASE_URL=${base} ${key}graphwatch`;
}

/**
 * Whether the server takes decisions over its API (POST .../decide, which graphwatch calls). Asked with a GET, which
 * changes nothing: only an explicit "this route is not supported" counts as no.
 */
export async function takesDecisions(call, graph, nodeId = 'x') {
  try {
    await call('GET', `/graphs/${graph}/nodes/${nodeId}/decide`);
  } catch (e) {
    return !routeNotSupported(e);
  }
  return true;
}

/** What to do when workers keep finding their MCP server not connected: sign in on the hosted service, else the key of `base`. */
export const mcpDownFix = (base) =>
  base && !isHosted(base)
    ? `check that ENFORCER_API_KEY is a key of ${base} (workers' MCP server is ${String(base).replace(/\/+$/, '')}/mcp)`
    : 'run /enforcer:login';

/** Where a person answers when the server has no route for graphwatch to call. */
export const answerInApp = (base) => `answer it in the app that serves ${base}`;

/** The server said it does not have this route at all (404 route_not_supported): treat it like an older server. */
export const routeNotSupported = (e) => e?.status === 404 && errorCode(e.body) === 'route_not_supported';

/** Another server than the hosted one has no such route: it says so, or answers a 404 without an error code, as a server does for a path it does not serve. */
export const noSuchRoute = (e, base) => !isHosted(base) && (routeNotSupported(e) || (e?.status === 404 && !errorCode(e.body)));

/**
 * Why a harness that takes its Enforcer MCP server from its own files cannot work for `base`, else null. The plugin
 * installs the hosted address there, and these harnesses have no per-run setting for it.
 */
export function harnessServerProblem(harness, base, files) {
  if (isHosted(base)) return null;
  const url = `${String(base).replace(/\/+$/, '')}/mcp`;
  const named = files.some((f) => {
    try {
      return existsSync(f) && readFileSync(f, 'utf8').includes(url);
    } catch {
      return false;
    }
  });
  return named
    ? null
    : `${harness} takes its Enforcer server from its own settings (${files[0]}), which do not name ${url}: put it there, or use claude or codex`;
}
