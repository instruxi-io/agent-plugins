// Which graph and which server a Herdr pane shows (plan 5.4), in this order:
//   1. the values the pane was opened with: --graph, --base, --lite on its command, or the ENFORCER_HERDR_* variables
//      `herdr plugin pane open --env` gives it (the picker opens the plan pane this way);
//   2. .enforcer/graph.json found from the workspace's directory (the context's workspace_cwd, not the command's own
//      working directory, which is the plugin directory);
//   3. what the person picked for this workspace last time, kept in the plugin's state directory;
//   4. otherwise nothing, and the caller shows the picker.
// The server and where its credential is are then the one resolver's (src/where.mjs) for that graph, run from the
// workspace's directory: the Lite app's token file only after its check passed, and only ever as a path. The key itself
// is never read here.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_URL_VAR } from '../config.mjs';
import { projectConfig } from '../project-config.mjs';
import { resolveServer } from '../where.mjs';
import { OPEN_BASE_VAR, OPEN_GRAPH_VAR, OPEN_LITE_VAR } from './context.mjs';

export const PICKS_FILE = 'picks.json';

const flag = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const trim = (u) => String(u).replace(/\/+$/, '');

/** The values the pane was opened with: {graph, base, lite}, each null/false when not given. */
export function openedValues(argv = [], env = process.env) {
  const graph = flag(argv, '--graph') || env[OPEN_GRAPH_VAR] || null;
  const base = flag(argv, '--base') || env[OPEN_BASE_VAR] || null;
  const lite = argv.includes('--lite') || env[OPEN_LITE_VAR] === '1';
  return { graph, base: base ? trim(base) : null, lite };
}

/**
 * The keys a pick is kept under: the workspace's directory, and its id (for a context that does not know the directory,
 * see context.mjs). Looked up in that order.
 */
export const pickKeys = (ctx) => [ctx.workspaceCwd, ctx.workspaceId ? `id:${ctx.workspaceId}` : null].filter(Boolean);

function readPicks(ctx) {
  if (!ctx.stateDir) return {};
  try {
    const j = JSON.parse(readFileSync(join(ctx.stateDir, PICKS_FILE), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

/** What the person picked for this workspace last time: {graph, base, lite}, or null. */
export function readPick(ctx) {
  const all = readPicks(ctx);
  const p = pickKeys(ctx)
    .map((k) => all[k])
    .find(Boolean);
  if (!p || typeof p.graph !== 'string' || !p.graph) return null;
  return { graph: p.graph, base: typeof p.base === 'string' && p.base ? trim(p.base) : null, lite: p.lite === true };
}

/** Remember a pick for this workspace (graph and server only). False when there is nowhere to keep it. */
export function savePick(ctx, { graph, base = null, lite = false }) {
  const keys = pickKeys(ctx);
  if (!keys.length || !ctx.stateDir) return false;
  try {
    mkdirSync(ctx.stateDir, { recursive: true });
    const all = readPicks(ctx);
    for (const k of keys) all[k] = { graph, base, lite: !!lite, at: new Date().toISOString() };
    const f = join(ctx.stateDir, PICKS_FILE);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, f);
    return true;
  } catch {
    return false;
  }
}

/**
 * Which graph, in the order above: {graph, base, lite, from} where `from` is 'opened', the graph.json path, or 'picked';
 * null when none says (the picker comes next).
 */
export function chooseGraph(ctx, { argv = [], env = process.env } = {}) {
  const o = openedValues(argv, env);
  if (o.graph) return { ...o, from: 'opened' };
  if (ctx.workspaceCwd) {
    const proj = projectConfig(ctx.workspaceCwd, env);
    if (proj.graphId) return { graph: proj.graphId, base: null, lite: false, from: /** @type {string} */ (proj.file) };
  }
  const p = readPick(ctx);
  if (p) return { ...p, from: 'picked' };
  return null;
}

/**
 * The server for a chosen graph, without the secret: {graph, server, lite, tokenFile, credential, from, error}.
 * `tokenFile` is set only for the Lite app on this machine after its check passed: the path graphwatch is given with
 * --api-key-file. GRAPH_ID from Herdr's own environment is not a choice the person made here and is left out.
 */
export async function resolveTarget(ctx, choice, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const e = { ...env };
  delete e.GRAPH_ID;
  if (choice.base && !choice.lite) e[BASE_URL_VAR] = choice.base;
  const cwd = ctx.workspaceCwd || process.cwd();
  const res = await resolveServer({ lite: !!choice.lite, graph: choice.graph, env: e, cwd, fetchImpl });
  return {
    graph: choice.graph,
    server: res.server,
    lite: !!res.liteToken,
    tokenFile: res.liteToken ? res.credential.file : null,
    credential: res.credential,
    from: choice.from,
    error: res.error,
    res,
  };
}
