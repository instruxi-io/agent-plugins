// `enforcer dispatch preflight <graph>`: every way a dispatch fails before it spends, as one line each.
// Checks: credential, gh, repos, ci-secrets, setup-nodes, acceptance, governor-lander, frontier, skills. Exit 2 when any fails.
import { defaultFetch } from '../lib/api/client.mjs';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, delimiter, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { authHeaders, graphEnvKey, redirected, signInProblem } from './credentials.mjs';
import { DEFAULT_WORKER_RULES, workerRulesLine } from './dispatch/launch.mjs';
import { identityCheck, readAgentKey } from './dispatch/agent.mjs';
import { operatorKey } from './dispatch/server.mjs';
import { isHosted, noCredentialFor } from './other-server.mjs';
import { DOT } from '../hooks/claude/paths.mjs';
import { allowedCommand } from './acceptance-allowlist.mjs';
import { safeIdent, pyRepr, unsafeIdent } from './dispatch/ident.mjs';
import { DELIVER_SKILL } from './dispatch/summarize.mjs';
import { mergeTarget } from './dispatch/select.mjs';

const OWN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DISPATCH_TYPES = 'task,bug,chore,merge,scout,milestone,ops'.split(',');
export const DEFAULT_GRAPH_BASE = 'https://api.instruxi.dev/api/v1/graph';
import { originOf, resolveConfig } from './config.mjs';

const vkey = (v) =>
  v
    .split(/[.-]/)
    .map((x) => (/^\d+$/.test(x) ? x.padStart(8, '0') : x))
    .join('.');

/** The installed plugin: CLAUDE_PLUGIN_ROOT, else the newest cache entry, else this checkout. */
export function installedRoot(env = process.env) {
  if (env.CLAUDE_PLUGIN_ROOT && existsSync(join(env.CLAUDE_PLUGIN_ROOT, 'plugin.json'))) return env.CLAUDE_PLUGIN_ROOT;
  const cache = join(env.CLAUDE_CONFIG_DIR || join(homedir(), DOT), 'plugins', 'cache');
  const found = [];
  try {
    for (const mk of readdirSync(cache))
      for (const name of ['enforcer', 'enforcer-graph']) {
        const d = join(cache, mk, name);
        if (existsSync(d)) for (const v of readdirSync(d)) if (existsSync(join(d, v, 'plugin.json'))) found.push(join(d, v));
      }
  } catch {}
  found.sort((a, b) => (vkey(a) < vkey(b) ? -1 : 1));
  return found.at(-1) || OWN_ROOT;
}

/** Whether Claude Code loads `root` as a plugin: a Grok or Codex runtime copy has plugin.json but no Claude Code manifest dir. */
export const isClaudePlugin = (root) => existsSync(join(root, DOT + '-plugin', 'plugin.json'));

/**
 * The installed Claude Code plugin a dispatch started from a runtime copy hands off to, else null. The
 * `enforcer` shim on PATH (written by `enforcer harness install`) runs ~/.config/enforcer/<harness>/<VERSION>:
 * passed to workers as --plugin-dir, Claude Code names that copy after its directory and every worker dies at
 * once with `--agent 'enforcer:graph-worker' not found` (2026-10-13, again 2026-10-26).
 */
export function handoffRoot(own = OWN_ROOT, env = process.env) {
  if (isClaudePlugin(own)) return null;
  const { CLAUDE_PLUGIN_ROOT: _, ...rest } = env; // a Grok session may point this at the runtime copy itself
  const r = installedRoot(rest);
  return r !== own && r !== OWN_ROOT && isClaudePlugin(r) ? r : null; // OWN_ROOT is installedRoot's nothing-found fallback
}

const pluginVersion = (root) => {
  try {
    return JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
};

/**
 * The headers for a graph call to `to` (default: the graph API of the server in use). When the environment names another
 * server than this machine's own and brings that server's ENFORCER_API_KEY, that pair is used: a GRAPH_AUTH_HELPER or
 * GRAPH_API_KEY set up for the usual server would be sent to the wrong one (graphEnvKey).
 */
export async function headers(env, { to = null } = /** @type {any} */ ({})) {
  const pair = redirected({}, env) && env.ENFORCER_API_KEY?.trim();
  if (env.GRAPH_AUTH_HELPER && !pair) {
    const r = spawnSync(env.GRAPH_AUTH_HELPER.replace(/^~/, homedir()), { shell: true, encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } });
    if (r.status !== 0) return {};
    try {
      return JSON.parse(r.stdout || '{}');
    } catch {
      return {};
    }
  }
  const key = graphEnvKey(env);
  if (key) return { 'X-API-Key': key };
  try {
    return await authHeaders({ env, to: to || resolveConfig({ env }).graphUrl });
  } catch {
    return {};
  }
}

async function get(base, path, h) {
  const r = await defaultFetch(base.replace(/\/$/, '') + path, { headers: h });
  let body = {};
  try {
    body = await r.json();
  } catch {}
  return { status: r.status, body };
}

/** The server's verdict on lines: {errors, warnings}. Server warnings are never errors, even when the reply has no `errors` key. */
async function lintPost(base, graph, h, acceptance) {
  const r = await defaultFetch(`${base.replace(/\/$/, '')}/graphs/${graph}/acceptance/lint`, {
    method: 'POST',
    headers: { ...h, 'content-type': 'application/json' },
    body: JSON.stringify({ acceptance }),
  });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const b = await r.json();
  const d = b.errors !== undefined || b.warnings !== undefined ? b : (b.data ?? {});
  const warnings = d.warnings || [];
  return { errors: d.errors || [], warnings };
}

/** Offline fallback when the server cannot be reached: lines that name a backticked command outside the local allowlist, as warnings only. */
function localLint(lines) {
  const out = [];
  lines.forEach((line, index) => {
    const m = /`([^`]+)`/.exec(line);
    if (!m) return;
    const cmd = m[1].replace(/;\s*echo\s+\S+=\$\?\s*$/, '');
    if (allowedCommand(cmd, { root: process.cwd() })?.skip) out.push({ code: 'local_not_allowlisted', index, line });
  });
  return out;
}

/**
 * Findings for each open dispatchable node: `<key>: line <i> <code> — <first 60 chars>`, as {errors, warnings} (strings).
 * Only the server's errors stop a dispatch; a task/bug/chore with no acceptance is acceptance_missing (an error).
 * When the server cannot be reached the local list is used and its findings are warnings.
 */
export async function acceptanceLintReport(base, graph, h, nodes, types = DISPATCH_TYPES) {
  const errors = [];
  const warnings = [];
  for (const n of nodes) {
    if (['done', 'cancelled', 'succeeded'].includes(n.status)) continue;
    if (types !== null && !types.includes(n.type)) continue;
    const a = n.data?.acceptance;
    // A runner-check row ({"check": "repo.tests"}) is runnable by construction; the prose lint is for text lines.
    const lines = (Array.isArray(a) ? a : a ? [a] : []).filter((x) => !(x && typeof x === 'object' && typeof x.check === 'string')).map(String);
    const key = n.key || n.id;
    if (!lines.length) {
      if (Array.isArray(a) && a.length) continue;
      if (['task', 'bug', 'chore'].includes(n.type)) errors.push(`${key}: acceptance_missing — no acceptance lines`);
      continue;
    }
    const fmt = (w) => `${key}: line ${w.index} ${w.code} — ${(w.line ?? lines[w.index] ?? '').replace(/\s+/g, ' ').slice(0, 60)}`;
    let r;
    try {
      r = await lintPost(base, graph, h, lines);
    } catch {
      r = { errors: [], warnings: localLint(lines).map((w) => ({ ...w, code: `${w.code} (server unreachable)` })) };
    }
    errors.push(...r.errors.map(fmt));
    warnings.push(...r.warnings.map(fmt));
  }
  return { errors, warnings };
}

/** Errors only, as one line per finding (plan check prints these as LINT). */
export async function acceptanceLint(base, graph, h, nodes, types = DISPATCH_TYPES) {
  return (await acceptanceLintReport(base, graph, h, nodes, types)).errors;
}

const run = (cmd, args, o = {}) => {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, env: o.env, ...o });
  } catch (e) {
    return { status: 1, error: e };
  }
};

export async function allNodes(base, graph, h) {
  const out = [];
  for (let off = 0; ; off += 200) {
    const r = await get(base, `/graphs/${graph}/nodes?limit=200&offset=${off}`, h);
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const d = r.body.data || [];
    out.push(...d);
    if (!d.length || off + 200 >= (r.body.meta?.total ?? out.length)) return out;
  }
}

/** Returns [{name, ok, line}] */
export async function preflight(
  {
    graph,
    repoRoot = join(homedir(), 'apps'),
    types = DISPATCH_TYPES,
    env = process.env,
    pluginRoot,
    agent = null,
    workers = 3,
    allowBrowserSignin = false,
    workerRules = DEFAULT_WORKER_RULES,
    workerRoot = OWN_ROOT,
    allowLintWarnings = false,
    allowMissingCiSecrets = false,
  } = /** @type {any} */ ({}),
) {
  const res = [];
  const add = (name, ok, line) => res.push({ name, ok, line });
  const base = resolveConfig({ env }).graphUrl;
  // On another server than the hosted one a browser sign-in is not the way in: its key is (noCredentialFor).
  const FIX = noCredentialFor(base, 'sign in: /enforcer:login');

  // 1 credential
  let h = {},
    authed = false;
  try {
    h = await headers(env);
    if (!Object.keys(h).length) add('credential', false, signInProblem() || FIX);
    else {
      const r = await get(base, `/graphs/${graph}`, h);
      authed = r.status === 200;
      add(
        'credential',
        authed,
        authed
          ? 'ok'
          : r.status === 401 || r.status === 403
            ? isHosted(base)
              ? `${signInProblem() || FIX} (HTTP ${r.status})`
              : `${originOf(base)} did not accept the key (HTTP ${r.status}): set ENFORCER_API_KEY to a key of that server`
            : `GET /graphs/${graph} returned HTTP ${r.status}`,
      );
    }
  } catch (e) {
    add('credential', false, `cannot reach ${base}: ${e.message}`);
  }

  // 2 gh
  const gh = run('gh', ['auth', 'status'], { env });
  add('gh', gh.status === 0, gh.status === 0 ? 'ok' : 'gh is not signed in: run `gh auth login`');

  // 4 repos
  let nodes = null;
  if (authed) {
    try {
      nodes = await allNodes(base, graph, h);
    } catch (e) {
      add('repos', false, `cannot list nodes: ${e.message}`);
    }
  } else add('repos', false, 'skipped: no credential, cannot read the plan');
  if (nodes) {
    const repos = new Map();
    const unsafe = [];
    for (const n of nodes) {
      const d = n.data || {};
      const why = unsafeIdent(n);
      if (why) {
        unsafe.push(`node ${n.id || '?'}: ${why}`);
        continue;
      }
      if (d.repo) {
        const s = repos.get(d.repo) || new Set();
        if (d.base) s.add(String(d.base).replace(/^origin\//, ''));
        repos.set(d.repo, s);
      }
    }
    const bad = [...unsafe];
    for (const [repo, bases] of repos) {
      if (!safeIdent(repo)) {
        bad.push(`${pyRepr(repo)} (data.repo does not match ^[A-Za-z0-9._-]+$)`);
        continue;
      }
      const dir = join(repoRoot, repo);
      if (!existsSync(join(dir, '.git'))) {
        bad.push(`${repo} (no checkout at ${dir})`);
        continue;
      }
      for (const b of bases)
        if (run('git', ['ls-remote', '--exit-code', '--heads', 'origin', b], { cwd: dir, env }).status !== 0) bad.push(`${repo} (base ${b} not fetchable)`);
    }
    add(
      'repos',
      !bad.length,
      bad.length ? `missing: ${bad.join(', ')}; clone them under ${repoRoot} or pass --repo-root` : `ok (${repos.size} repo${repos.size === 1 ? '' : 's'})`,
    );

    // 4b ci-secrets: every secret a repo's pull_request workflows read must be set (repo or organization)
    try {
      const r = ciSecretsCheck({ repos: [...repos.keys()].filter((x) => safeIdent(x)), repoRoot, run: (c, a, o) => run(c, a, { env, ...o }) });
      if (r.ok) add('ci-secrets', true, r.line);
      else if (allowMissingCiSecrets) add('ci-secrets', true, `warning (--allow-missing-ci-secrets): ${r.line}`);
      else add('ci-secrets', false, r.line);
    } catch (e) {
      add('ci-secrets', false, `cannot check CI secrets: ${e.message}`);
    }

    // 4c setup-nodes: never fails
    add('setup-nodes', true, setupNodesLine(nodes));
  }

  // 4a acceptance lint: every dispatchable open node's lines through the server's advisory lint
  if (nodes) {
    try {
      const { errors: found, warnings } = await acceptanceLintReport(base, graph, h, nodes, types);
      const warn = warnings.length ? `; warnings: ${warnings.join('; ')}` : '';
      if (!found.length) add('acceptance', true, `ok${warn}`);
      else if (allowLintWarnings) add('acceptance', true, `warning (--allow-lint-warnings): ${found.join('; ')}${warn}`);
      else add('acceptance', false, `${found.join('; ')}; fix the lines or pass --allow-lint-warnings${warn}`);
    } catch (e) {
      add('acceptance', false, `cannot lint acceptance: ${e.message}`);
    }
  }

  // 5 governor: the INSTALLED plugin's gate, headless, must allow graph.land for both landers
  const root = pluginRoot || installedRoot(env);
  const ver = pluginVersion(root);
  try {
    let gm;
    for (const rel of ['lib/governor/core/gate.mjs', 'lib/governor/src/gate.mjs', 'core/gate.mjs'])
      if (!gm && existsSync(join(root, rel))) gm = join(root, rel);
    if (!gm) throw new Error('no gate.mjs');
    const { gate } = await import(pathToFileURL(gm).href);
    const cmds = ['enforcer ' + 'land 1', '"${CLAUDE_PLUGIN_ROOT}/bin/' + 'land-pr.sh" 1'];
    const denied = [];
    for (const command of cmds) {
      let v;
      try {
        v = gate(
          {
            tool: 'shell',
            name: 'Bash',
            action: 'Bash:' + command,
            input: { command },
            raw: { command },
            worker: { headless: true, branch: 'graph/preflight', pluginRoot: root },
          },
          {},
          {},
        );
      } catch {
        v = null;
      }
      if (!v || v.action !== 'allow' || (v.ruleId && v.ruleId !== 'graph.land')) denied.push(command);
    }
    add(
      'governor-lander',
      !denied.length,
      denied.length ? `the installed enforcer ${ver} denies the lander (${denied.join(', ')}); update the plugin` : `ok (enforcer ${ver})`,
    );
  } catch (e) {
    add('governor-lander', false, `the installed enforcer ${ver} cannot be evaluated (${e.message}); update the plugin`);
  }

  add('worker-rules', true, workerRulesLine(workerRules));

  // 5a identity workers will use
  {
    const agentKey = agent ? readAgentKey(agent, env) : null;
    const id = identityCheck({ agent, agentKey, operatorKey: agent ? null : operatorKey(env), nodes: nodes || [], workers, allowBrowserSignin, env });
    add('identity', id.ok, id.line);
  }

  // 5b the plugin root workers will run: the dispatcher's checkout (--plugin-dir), not the installed release
  if (isClaudePlugin(workerRoot))
    add('worker-plugin', true, `workers run ${workerRoot} (enforcer ${pluginVersion(workerRoot)}); the installed release is disabled for them`);
  else
    add(
      'worker-plugin',
      false,
      `workers would run ${workerRoot}, a runtime copy Claude Code cannot load as enforcer (every worker dies: --agent 'enforcer:graph-worker' not found); install the plugin (claude plugin install enforcer@instruxi) and dispatch again`,
    );

  // 6 frontier: claimable, not claimed
  let frontierNodes = null;
  if (authed) {
    try {
      const r = await get(base, `/graphs/${graph}/frontier`, h);
      if (r.status === 200) frontierNodes = r.body.data || [];
      const ok =
        r.status === 200 &&
        (r.body.data || []).some((n) => (types === null || types.includes(n.type)) && [undefined, null, 'looking_for_work'].includes(n.work_state));
      add(
        'frontier',
        ok,
        ok
          ? 'ok'
          : r.status !== 200
            ? `GET frontier returned HTTP ${r.status}`
            : `no claimable node of type ${types ? types.join('/') : 'any'} on the frontier`,
      );
    } catch (e) {
      add('frontier', false, e.message);
    }
  } else add('frontier', false, 'skipped: no credential');

  // 7 skills: the graph's skill source syncs, and every agent node with a repo carries a delivery skill whose commands exist here
  if (!authed) add('skills', false, 'skipped: no credential');
  else if (!frontierNodes) add('skills', false, 'skipped: cannot read the frontier');
  else {
    try {
      const r = await skillsCheck({ base, graph, h, frontier: frontierNodes, nodes: nodes || [], types, env });
      add('skills', r.ok, r.line);
    } catch (e) {
      add('skills', false, `cannot check skills: ${e.message}`);
    }
  }
  return res;
}

/**
 * The secrets a repo's pull_request workflows read: every `secrets.NAME` in a *.yml / *.yaml under
 * <dir>/.github/workflows whose text contains `pull_request`, GITHUB_TOKEN dropped. Sorted, unique.
 */
export function workflowSecrets(dir) {
  const wf = join(dir, '.github', 'workflows');
  let files = [];
  try {
    files = readdirSync(wf).filter((f) => /\.ya?ml$/.test(f));
  } catch {
    return [];
  }
  const names = new Set();
  for (const f of files) {
    let text = '';
    try {
      text = readFileSync(join(wf, f), 'utf8');
    } catch {
      continue;
    }
    if (!text.includes('pull_request')) continue;
    for (const m of text.matchAll(/\bsecrets\.([A-Z][A-Z0-9_]*)/g)) if (m[1] !== 'GITHUB_TOKEN') names.add(m[1]);
  }
  return [...names].sort();
}

const lines = (s) =>
  String(s || '')
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * The `ci-secrets` preflight line: for each repo with a checkout under repoRoot, the secrets its pull_request
 * workflows read must be set as repo or organization secrets. `run(cmd, args, opts)` returns {status, stdout}.
 * Returns {ok, line}.
 */
export function ciSecretsCheck({ repos, repoRoot, run: exec }) {
  const missing = [];
  const unreadable = [];
  let checked = 0;
  for (const repo of repos) {
    const dir = join(repoRoot, repo);
    if (!existsSync(join(dir, '.git'))) continue;
    const names = workflowSecrets(dir);
    if (!names.length) continue;
    const list = exec('gh', ['secret', 'list', '--json', 'name'], { cwd: dir });
    if (!list || list.status !== 0) {
      unreadable.push(repo);
      continue;
    }
    checked++;
    const have = new Set();
    try {
      for (const s of JSON.parse(list.stdout || '[]')) if (s?.name) have.add(s.name);
    } catch {}
    const org = exec('gh', ['api', 'repos/{owner}/{repo}/actions/organization-secrets', '--jq', '.secrets[].name'], { cwd: dir });
    if (org && org.status === 0) for (const n of lines(org.stdout)) have.add(n);
    const lack = names.filter((n) => !have.has(n));
    if (lack.length) missing.push(`${repo}: ${lack.join(', ')}`);
  }
  if (missing.length) return { ok: false, line: `missing: ${missing.join('; ')}; set them with gh secret set, or pass --allow-missing-ci-secrets` };
  return { ok: true, line: `ok (${checked} repo(s) checked)${unreadable.length ? ` ; could not list secrets for: ${unreadable.join(', ')}` : ''}` };
}

/** The `setup-nodes` preflight line: open `human` nodes with no acceptance line. Never fails. */
export function setupNodesLine(nodes = []) {
  const keys = nodes
    .filter((n) => n.type === 'human' && n.status !== 'done')
    .filter((n) => {
      const a = n.data?.acceptance;
      return !a || (Array.isArray(a) ? !a.length : !String(a).trim());
    })
    .map((n) => n.key || n.id);
  if (!keys.length) return 'ok';
  return `warning: no acceptance line on: ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ` (+${keys.length - 5} more)` : ''}; nothing checks that a person's setup step was done`;
}

/** At most this many frontier nodes have their resolved skills read per preflight. */
export const SKILLS_NODE_CAP = 20;
const SHA7 = (s) => String(s || '').slice(0, 7);

async function send(base, method, path, h) {
  const r = await defaultFetch(base.replace(/\/$/, '') + path, { method, headers: { ...h, 'content-type': 'application/json' }, body: '{}' });
  let body = {};
  try {
    body = await r.json();
  } catch {}
  return { status: r.status, body };
}

/** The server's machine code and detail from an error body (`{error, detail}`), as `code: detail`. */
export const errorCode = (status, body) => {
  const e = body?.error;
  const code = (e && typeof e === 'object' ? e.code : e) || body?.code || `HTTP ${status}`;
  const detail = (typeof body?.detail === 'string' && body.detail) || (e && typeof e === 'object' && e.message) || '';
  return detail ? `${code}: ${detail}` : String(code);
};

/** A 404/405 that is not the server's own `skill_source_not_found`: the route itself is missing (an older server). */
const noRoute = (r) => r.status === 405 || (r.status === 404 && errorCode(r.status, r.body) !== 'skill_source_not_found');

/** GET /graphs/{g}/skill-source as {source, skills} (source null when none is set, or the server has no such route). */
export async function readSkillSource(base, graph, h) {
  const r = await get(base, `/graphs/${graph}/skill-source`, h); // api-used: reads data.source,data.skills
  if (r.status === 404 || r.status === 405) return { source: null, skills: [], route: !noRoute(r) };
  if (r.status !== 200) throw new Error(`GET skill-source: ${errorCode(r.status, r.body)}`);
  const d = r.body?.data ?? r.body ?? {};
  const source = d.source !== undefined ? d.source : d.repo ? d : null;
  const skills = d.skills ?? source?.skills ?? [];
  return { source: source || null, skills: Array.isArray(skills) ? skills : [], route: true };
}

/** Whether `cmd` (a bare command name) is an executable file in a directory on env.PATH. No shell. */
export function onPath(cmd, env = process.env) {
  if (!cmd || cmd.includes('/') || cmd.includes('\\')) return false;
  // Windows: PATH may be spelled Path, a command is `git.exe` (PATHEXT), and there is no execute bit to test
  const win = process.platform === 'win32';
  const names = win
    ? [
        cmd,
        ...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter(Boolean)
          .map((x) => cmd + x.toLowerCase()),
      ]
    : [cmd];
  for (const dir of String(env.PATH || (win && env.Path) || '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const name of names) {
      const p = join(dir, name);
      try {
        if (!statSync(p).isFile()) continue;
        if (!win) accessSync(p, constants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

/** The skill rows of a node's resolved list (`GET …/nodes/{id}/skills`) as {slug, provides, requires}. */
export function skillFacts(row) {
  const s = row && typeof row === 'object' ? (row.skill && typeof row.skill === 'object' ? row.skill : row) : {};
  const m = s.metadata && typeof s.metadata === 'object' ? s.metadata : {};
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  return { slug: String(s.slug || ''), provides: list(m.provides ?? s.provides), requires: list(m.requires ?? s.requires) };
}

/**
 * The `skills` preflight line (SKILL_SOURCE_CONTRACT §7): sync the graph's skill source when it has one; every frontier
 * node of a dispatched type with `data.repo` (first SKILLS_NODE_CAP of them) must carry a skill that provides `delivery`
 * (or the legacy `deliver-via-github-pr`), and each `requires` command of its skills must be on this host's PATH. A server
 * without the skill-source routes is a graph with no source. Returns {ok, line}.
 */
export async function skillsCheck({ base, graph, h, frontier, nodes = [], types = DISPATCH_TYPES, env = process.env, cap = SKILLS_NODE_CAP }) {
  const problems = [];
  let summary = 'no skill source';
  const src = await readSkillSource(base, graph, h);
  if (src.source) {
    const repo = src.source.repo || '?';
    let commit = src.source.resolved_commit || src.source.commit || '';
    let count = src.skills.length;
    const r = await send(base, 'POST', `/graphs/${graph}/skill-source/sync`, h); // api-used: reads data.changed,data.to,data.commit,data.skills
    if (r.status === 200) {
      const d = r.body?.data ?? r.body ?? {};
      // the server answers the snapshot's commit and skill count (SKILL_SOURCE_CONTRACT §13); older answers re-read it
      if (typeof d.commit === 'string' && d.commit && typeof d.skills === 'number') {
        commit = d.commit;
        count = d.skills;
      } else if (d.changed === true) {
        const again = await readSkillSource(base, graph, h).catch(() => null);
        commit = again?.source?.resolved_commit || d.to || commit;
        count = again ? again.skills.length : count;
      }
      summary = `${count} from ${repo}@${SHA7(commit)}`;
    } else if (noRoute(r) || errorCode(r.status, r.body) === 'skill_source_not_found') {
      summary = 'no skill source';
    } else {
      problems.push(`skill source ${repo} did not sync: ${errorCode(r.status, r.body)}`);
      summary = `${count} from ${repo}@${SHA7(commit)} (last good)`;
    }
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const want = frontier
    .map((n) => ({ ...(byId.get(n.id) || {}), ...n, data: n.data ?? byId.get(n.id)?.data ?? {} }))
    .filter((n) => (types === null || types.includes(n.type)) && n.data?.repo && !mergeTarget(n));
  const probe = want.slice(0, cap);
  const noDelivery = [];
  const missing = new Map(); // "slug requires cmd" -> true
  for (const n of probe) {
    const r = await get(base, `/graphs/${graph}/nodes/${n.id}/skills`, h); // api-used: reads data
    if (r.status !== 200) {
      problems.push(`cannot read the skills of ${n.key || n.id}: ${errorCode(r.status, r.body)}`);
      continue;
    }
    const facts = (Array.isArray(r.body?.data) ? r.body.data : []).map(skillFacts);
    if (!facts.some((f) => f.provides.includes('delivery') || f.slug === DELIVER_SKILL)) noDelivery.push(n.key || n.id);
    for (const f of facts)
      for (const req of f.requires) {
        const cmd = req.trim().split(/\s+/)[0];
        // the dispatcher is `enforcer` itself, and workers get the plugin's bin on PATH even when this process does not
        if (cmd === 'enforcer' || onPath(cmd, env)) continue;
        missing.set(`skill ${f.slug} requires ${cmd}`, true);
      }
  }
  if (noDelivery.length)
    problems.push(
      `no delivery skill: ${noDelivery.slice(0, 5).join(', ')}${noDelivery.length > 5 ? ` (+${noDelivery.length - 5} more)` : ''}; set a skill source (enforcer skills source set ${graph} --repo owner/name) or attach ${DELIVER_SKILL}`,
    );
  if (missing.size) problems.push(`${[...missing.keys()].join(', ')} (not on this host's PATH)`);
  const capped = want.length > probe.length ? `; checked the first ${probe.length} of ${want.length} frontier nodes with data.repo` : '';
  return problems.length ? { ok: false, line: `${problems.join('; ')}${capped}` } : { ok: true, line: `ok (${summary}${capped})` };
}

export async function main(args, out = process.stdout) {
  const o = { repoRoot: join(homedir(), 'apps'), types: DISPATCH_TYPES, graph: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repo-root') o.repoRoot = args[++i].replace(/^~/, homedir());
    else if (args[i] === '--types') {
      const t = args[++i];
      o.types = t === 'all' ? null : t.split(',');
    } else if (args[i] === '--agent') o.agent = args[++i];
    else if (args[i] === '--allow-lint-warnings') o.allowLintWarnings = true;
    else if (args[i] === '--allow-browser-signin') o.allowBrowserSignin = true;
    else if (args[i] === '--allow-missing-ci-secrets') o.allowMissingCiSecrets = true;
    else if (args[i] === '--worker-rules') o.workerRules = args[++i];
    else if (args[i] === '--workers') o.workers = Number(args[++i]);
    else if (args[i] === '--graph') o.graph = args[++i];
    else if (args[i] && !args[i].startsWith('-') && !o.graph) o.graph = args[i];
  }
  if (!o.graph) {
    process.stderr.write('usage: enforcer dispatch preflight <graph> [--repo-root dir] [--types t1,t2|all] [--allow-lint-warnings]\n');
    return 2;
  }
  const res = await preflight(o);
  for (const r of res) out.write(`${r.ok ? 'ok  ' : 'fail'}  ${r.name}: ${r.line}\n`);
  return res.every((r) => r.ok) ? 0 : 2;
}
