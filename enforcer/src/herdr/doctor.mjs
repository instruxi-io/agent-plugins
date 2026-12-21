// `enforcer herdr doctor [--json]`: is everything the Graph Watch panes need in place on this machine, and for each thing
// that is not, one line saying how to fix it (plan WP1.3, section 8 check 1).
//
// The checks, in the order they are printed:
//   herdr         Herdr is found (HERDR_BIN_PATH, else PATH) and is the plugin's minimum version or later
//   plugin        instruxi.graphwatch is linked into it, enabled, with no warning, and at this package's version
//   graphwatch    graphwatch is on PATH and is v0.13.0 or later (what the panes need: --status-file, small panes, SIGHUP)
//   server        the server this workspace's plan is on, resolved the way the dispatcher and the panes resolve it
//   credential    where its credential is found: a label, never the value (the token file's path for the Lite app)
//   lite          whether the Graph Watch Lite app is running and verified; a failure only when this workspace needs it
//   plan          whether the workspace has .enforcer/graph.json (without one the Plan pane asks which plan: not a failure)
//   pane-command  node, which every pane command starts with, is on PATH; and whether this is run inside Herdr
//
// A check ends `ok`, `fail`, `info` (a note, not a failure) or `skip` (not checked because what it needs is missing).
// Exit 1 when any check failed. It makes no request outside this machine: the server is not asked, and the Lite app only
// its open Health call. It never reads a key: the Lite app's token file is looked at for its size, never its content.
import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { checkLite, liteBaseUrl, loopbackPort, verifiedText } from '../lite-local.mjs';
import { findProjectConfigFile } from '../project-config.mjs';
import { resolveServer } from '../where.mjs';
import { herdrContext } from './context.mjs';
import { runHerdr } from './herdr.mjs';
import { MIN_HERDR_VERSION, PACKAGE_ROOT, PLUGIN_ID, packageVersion } from './manifest.mjs';
import { MIN_GRAPHWATCH, checkGraphwatch } from './panes.mjs';
import { HERDR_INSTALL, findHerdr, herdrError, herdrVersion, versionAtLeast, which } from './tools.mjs';

export const DOCTOR_HELP = `usage: enforcer herdr doctor [--json]
  checks what the Graph Watch panes need (Herdr, the linked plugin, graphwatch, the server and its credential, the Graph
  Watch Lite app, the workspace's plan, node) and prints a fix for each thing that is missing. Exit 1 when any check fails.
  It works inside Herdr and outside it. Run it in a Herdr pane to see the PATH and environment the panes get.
`;

export const NODE_MIN_MAJOR = 22;

const check = (id, title, status, detail, { fix = null, data = {} } = {}) => ({ id, title, status, detail, fix, data });

// ---- the checks

/** Herdr found, and its version. Returns the check and what the later checks need ({bin}). */
async function herdrCheck(env, { run }) {
  const found = findHerdr(env);
  if (!found.path)
    return {
      c: check('herdr', 'Herdr', 'fail', `not found (${found.why})`, {
        fix: `Install Herdr (${HERDR_INSTALL}), or set HERDR_BIN_PATH to its binary, then run this again.`,
        data: { path: null, version: null, min: MIN_HERDR_VERSION },
      }),
      bin: null,
    };
  const v = await herdrVersion(found.path, { env, run });
  const data = { path: found.path, version: v.version, min: MIN_HERDR_VERSION };
  if (!v.version)
    return {
      c: check('herdr', 'Herdr', 'fail', `${found.path} did not say its version (${v.err || v.text || 'no answer'})`, {
        fix: `Run \`${found.path} --version\` yourself; if it fails, reinstall Herdr (${HERDR_INSTALL}).`,
        data,
      }),
      bin: found.path,
    };
  if (!versionAtLeast(v.version, MIN_HERDR_VERSION))
    return {
      c: check('herdr', 'Herdr', 'fail', `${v.version} at ${found.path}: older than the ${MIN_HERDR_VERSION} the plugin needs`, {
        fix: 'Update Herdr: `herdr update` (a Homebrew, mise or Nix install is updated through that tool), then run `enforcer herdr install` again.',
        data,
      }),
      bin: found.path,
    };
  return { c: check('herdr', 'Herdr', 'ok', `${v.version} at ${found.path}${found.why ? ` (${found.why})` : ''}`, { data }), bin: found.path };
}

const realOrSame = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The plugin linked into Herdr, at this package's version. */
async function pluginCheck(bin, env, { run }) {
  const want = packageVersion();
  const base = { id: PLUGIN_ID, version: want, linked_version: null, root: null, enabled: null, source: null, this_copy: PACKAGE_ROOT };
  if (!bin) return check('plugin', 'Plugin', 'skip', 'not checked: Herdr was not found', { data: base });
  const r = await run(bin, ['plugin', 'list', '--plugin', PLUGIN_ID, '--json'], { timeoutMs: 8000, env });
  if (!r.ok)
    return check('plugin', 'Plugin', 'fail', `could not ask Herdr for its plugins: ${herdrError(r)}`, {
      fix: `Run \`${bin} plugin list\` yourself to see why; then \`enforcer herdr install\`.`,
      data: base,
    });
  let plugin = null;
  try {
    const list = JSON.parse(r.out)?.result?.plugins;
    plugin = Array.isArray(list) ? list.find((p) => p?.plugin_id === PLUGIN_ID) || null : null;
  } catch {
    return check('plugin', 'Plugin', 'fail', "Herdr's plugin list was not JSON this version of enforcer understands", {
      fix: `Run \`${bin} plugin list\` yourself; if ${PLUGIN_ID} is there, update enforcer (\`npm i -g @instruxi-io/enforcer\`).`,
      data: base,
    });
  }
  if (!plugin)
    return check('plugin', 'Plugin', 'fail', `${PLUGIN_ID} is not linked into Herdr`, {
      fix: 'Run `enforcer herdr install`.',
      data: base,
    });
  const data = {
    ...base,
    linked_version: typeof plugin.version === 'string' ? plugin.version : null,
    root: typeof plugin.plugin_root === 'string' ? plugin.plugin_root : null,
    enabled: plugin.enabled !== false,
    source: plugin.source?.kind || null,
  };
  const where = data.root ? ` from ${data.root}` : '';
  const warnings = Array.isArray(plugin.warnings) ? plugin.warnings.map(String).filter(Boolean) : [];
  if (warnings.length)
    return check('plugin', 'Plugin', 'fail', `Herdr reports a problem with the linked plugin${where}: ${warnings.join('; ')}`, {
      fix: 'The linked copy is gone or broken (an update moves the plugin to a new directory): run `enforcer herdr install` again from the copy you use.',
      data,
    });
  if (data.linked_version !== want)
    return check('plugin', 'Plugin', 'fail', `linked at version ${data.linked_version || 'unknown'}${where}, but this copy of enforcer is ${want}`, {
      fix: 'Run `enforcer herdr install` (it links this copy), then restart Herdr or open a new pane.',
      data,
    });
  if (!data.enabled)
    return check('plugin', 'Plugin', 'fail', `${PLUGIN_ID} ${want} is linked${where} but disabled`, {
      fix: `Run \`${bin} plugin enable ${PLUGIN_ID}\`.`,
      data,
    });
  const other = data.root && realOrSame(data.root) !== realOrSame(PACKAGE_ROOT) ? `; this copy is ${PACKAGE_ROOT}` : '';
  return check('plugin', 'Plugin', 'ok', `${PLUGIN_ID} ${want} linked${where}, enabled${other}`, { data });
}

/** graphwatch on PATH, and its version. */
function graphwatchCheck(env, { runSync }) {
  const path = which('graphwatch', env);
  const min = MIN_GRAPHWATCH.join('.');
  const r = checkGraphwatch({ env, run: runSync });
  const data = { path, version: r.version, min };
  if (r.ok) {
    const release = /^\d+\.\d+\.\d+$/.test(String(r.version));
    const note = release ? `needs ${min} or later` : `a build with no release number: it has --status-file, which ${min} added`;
    return check('graphwatch', 'graphwatch', 'ok', `${r.version} at ${path} (${note})`, { data });
  }
  const [why, fix] = r.problem;
  return check('graphwatch', 'graphwatch', 'fail', why, { fix, data });
}

/** Whether anything answers HTTP on this machine's `port`. */
async function answers(port, fetchImpl) {
  try {
    await fetchImpl(liteBaseUrl(port), { method: 'GET', signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

/** The server, the credential and the Lite app, from one resolution. Returns the three checks. */
async function serverChecks(env, cwd, { fetchImpl }) {
  const e = { ...env };
  delete e.GRAPH_ID; // Herdr's own environment is not a choice the person made here (resolve.mjs)
  const res = await resolveServer({ lite: false, graph: null, env: e, cwd, fetchImpl });
  const app = res.lite || (await checkLite({ env: e, fetchImpl }));
  const port = res.server ? loopbackPort(res.server) : null;
  const serverData = { server: res.server, source: res.serverSource, error: res.error };
  const out = [];

  // server
  if (res.error) {
    out.push(
      check('server', 'Server', 'fail', res.error, {
        fix:
          port !== null && !app.running
            ? 'Start the Graph Watch Lite app on this machine, then run doctor again.'
            : 'Run `enforcer where` in this directory to see where the server comes from.',
        data: serverData,
      }),
    );
  } else {
    out.push(check('server', 'Server', 'ok', `${res.server} (from ${res.serverSource})`, { data: serverData }));
  }

  // credential
  const cred = res.credential || { source: 'none', file: null };
  const credData = { source: cred.source, file: cred.file };
  if (res.error || !res.server) out.push(check('credential', 'Credential', 'skip', 'not checked: no server was resolved', { data: credData }));
  else if (cred.source === 'none')
    out.push(
      check('credential', 'Credential', 'fail', `none found for ${res.server}`, {
        fix:
          port !== null
            ? 'Start the Graph Watch Lite app (its token file is read once it is running), or export ENFORCER_API_KEY for that server.'
            : 'Sign in with `enforcer login` (or /enforcer:login in Claude Code), or export ENFORCER_API_KEY for this server.',
        data: credData,
      }),
    );
  else out.push(check('credential', 'Credential', 'ok', `${cred.source}${cred.file ? ` (${cred.file})` : ''}`, { data: credData }));

  // lite
  const liteData = {
    running: !!app.running,
    port: app.port ?? null,
    pid: app.running ? app.pid : null,
    version: app.version || null,
    verified: app.running ? app.verified : null,
    home: app.home ?? null,
    token_file: app.tokenFile ?? null,
    reason: app.running ? null : app.reason,
  };
  if (app.running) {
    let tokenSize = 0;
    try {
      tokenSize = statSync(/** @type {string} */ (app.tokenFile)).size; // its size only: the key is never read here
    } catch {}
    if (!tokenSize)
      out.push(
        check('lite', 'Lite', 'fail', `running on port ${app.port}, but its token file is missing or empty (${app.tokenFile})`, {
          fix: 'Quit the Graph Watch Lite app and start it again; it writes the token file when it starts.',
          data: liteData,
        }),
      );
    else
      out.push(
        check(
          'lite',
          'Lite',
          'ok',
          `running on port ${app.port} (pid ${app.pid}${app.version ? `, version ${app.version}` : ''}), ${verifiedText(app.verified)}`,
          {
            data: liteData,
          },
        ),
      );
  } else if (port !== null && !(await answers(port, fetchImpl))) {
    out.push(
      check('lite', 'Lite', 'fail', `${app.reason}; this workspace's server is on this machine (${res.server}) and nothing answers there`, {
        fix: 'Start the Graph Watch Lite app (or `gwlite serve`), then run doctor again.',
        data: liteData,
      }),
    );
  } else if (port !== null) {
    out.push(
      check('lite', 'Lite', 'info', `the Lite app is not the one on port ${port} (${app.reason}); another server answers there and is used as named`, {
        data: liteData,
      }),
    );
  } else {
    out.push(
      check('lite', 'Lite', 'info', `${app.reason}; not needed here (this workspace uses ${res.server || 'no server'})`, {
        data: liteData,
      }),
    );
  }
  return out;
}

/** Whether the workspace has .enforcer/graph.json. */
function planCheck(cwd) {
  const { file, cfg } = findProjectConfigFile(cwd);
  const data = { dir: cwd, file, graph_id: cfg?.graph_id ? String(cfg.graph_id) : null };
  if (!file)
    return check('plan', 'Plan', 'info', `no .enforcer/graph.json from ${cwd} upward: the Plan pane will ask which plan to open (the picker)`, {
      fix: 'To pin a plan to this workspace, put its id in .enforcer/graph.json: {"graph_id": "<id>"} (`enforcer where` shows what is resolved).',
      data,
    });
  if (!data.graph_id)
    return check('plan', 'Plan', 'fail', `${file} names no graph_id (or is not JSON)`, {
      fix: 'Put the plan\'s id in it: {"graph_id": "<id>"}.',
      data,
    });
  return check('plan', 'Plan', 'ok', `graph ${data.graph_id} (from ${file})`, { data });
}

/** node on PATH (every pane command starts with it), and whether this is run inside Herdr. */
function paneCommandCheck(env, ctx, { runSync }) {
  const node = which('node', env);
  const data = { node, node_version: null, inside_herdr: ctx.inHerdr, herdr_env: env.HERDR_ENV || null, pane_id: ctx.paneId, platform: process.platform };
  if (process.platform === 'win32')
    return check('pane-command', 'Pane commands', 'fail', "Windows is not supported: the viewer's live view needs stty", {
      fix: 'Use Herdr on Linux or macOS (or WSL).',
      data,
    });
  if (!node)
    return check('pane-command', 'Pane commands', 'fail', 'node is not on PATH: every pane command of the plugin starts with `node bin/enforcer ...`', {
      fix: `Install Node ${NODE_MIN_MAJOR} or later and put it on the PATH Herdr's panes get (a Herdr started from a desktop launcher may not have your shell's PATH: restart it from a terminal).`,
      data,
    });
  const r = runSync(node, ['--version'], { encoding: 'utf8', timeout: 5000 });
  const major = Number(/v?(\d+)\./.exec(`${r.stdout || ''}`)?.[1]);
  data.node_version = `${r.stdout || ''}`.trim().replace(/^v/, '') || null;
  if (!Number.isFinite(major) || major < NODE_MIN_MAJOR)
    return check('pane-command', 'Pane commands', 'fail', `node ${data.node_version || '(no version)'} at ${node} is older than ${NODE_MIN_MAJOR}`, {
      fix: `Install Node ${NODE_MIN_MAJOR} or later and put it first on PATH.`,
      data,
    });
  const envState = env.HERDR_ENV === '1';
  if (envState && !ctx.bin)
    return check('pane-command', 'Pane commands', 'fail', 'HERDR_ENV=1 but HERDR_BIN_PATH is not set: the panes cannot call Herdr back', {
      fix: "Start Herdr again (`herdr`); a pane's environment is set when Herdr starts it.",
      data,
    });
  const where = envState
    ? `inside Herdr (HERDR_ENV=1${ctx.paneId ? `, pane ${ctx.paneId}` : ''}): this is the environment the panes get`
    : "not inside Herdr (HERDR_ENV is not set): checked with this shell's PATH; run doctor in a Herdr pane to check the PATH the panes get";
  return check('pane-command', 'Pane commands', 'ok', `node ${data.node_version} at ${node}; ${where}`, { data });
}

// ---- the run

/**
 * Run every check. Returns {ok, plugin, version, inside_herdr, workspace, checks}.
 * `run` runs a Herdr command (runHerdr); `runSync` is spawnSync; both can be replaced in a test.
 */
export async function runDoctor({ env = process.env, cwd = null, fetchImpl = globalThis.fetch, run = runHerdr, runSync = spawnSync } = {}) {
  const ctx = herdrContext(env);
  const workspace = ctx.workspaceCwd || cwd || process.cwd();
  const h = await herdrCheck(env, { run });
  const checks = [
    h.c,
    await pluginCheck(h.bin, env, { run }),
    graphwatchCheck(env, { runSync }),
    ...(await serverChecks(env, workspace, { fetchImpl })),
    planCheck(workspace),
    paneCommandCheck(env, ctx, { runSync }),
  ];
  return {
    ok: !checks.some((c) => c.status === 'fail'),
    plugin: PLUGIN_ID,
    version: packageVersion(),
    inside_herdr: ctx.inHerdr,
    workspace,
    checks,
  };
}

const LABEL = { ok: '  ok ', fail: ' FAIL', info: ' info', skip: ' skip' };

/** `first` then `text` in lines of at most `columns` columns, the later lines indented `hang`; no wrapping with no columns. */
export function fill(first, text, columns, hang) {
  if (!columns || columns < 40) return `${first}${text}`;
  const out = [];
  let cur = first;
  let empty = true;
  for (const w of String(text).split(' ')) {
    const add = empty ? w : ` ${w}`;
    // a word that does not fit goes to the next line, even the first (a long path after a short label)
    if (cur.length + add.length > columns && cur.trim()) {
      out.push(cur.trimEnd());
      cur = ' '.repeat(hang) + w;
    } else cur += add;
    empty = false;
  }
  out.push(cur);
  return out.join('\n');
}

/** The text form: one entry for each check, and under a failure its fix. `columns` wraps it for a terminal that wide. */
export function doctorText(d, { columns = 0 } = {}) {
  const L = [
    fill('', `Graph Watch for Herdr: doctor (${d.plugin} ${d.version}, ${d.inside_herdr ? 'inside Herdr' : 'outside Herdr'})`, columns, 2),
    fill('workspace: ', d.workspace, columns, 11),
    '',
  ];
  for (const c of d.checks) {
    L.push(fill(`[${LABEL[c.status]}] `, `${c.title}: ${c.detail}`, columns, 8));
    if (c.fix) L.push(fill(`        ${c.status === 'fail' ? 'fix' : 'tip'}: `, c.fix, columns, 13));
  }
  const failed = d.checks.filter((c) => c.status === 'fail');
  L.push('');
  L.push(failed.length ? `${failed.length} of ${d.checks.length} checks failed: ${failed.map((c) => c.title).join(', ')}.` : 'All checks passed.');
  return `${L.join('\n')}\n`;
}

/** `enforcer herdr doctor [--json]`. Exit 0 when nothing failed, 1 when something did, 2 for a bad argument. */
export async function doctorMain(
  argv,
  { env = process.env, out = (s) => process.stdout.write(s), columns = process.stdout.isTTY ? process.stdout.columns : 0, ...opts } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(DOCTOR_HELP);
    return 0;
  }
  const bad = argv.filter((a) => a !== '--json');
  if (bad.length) {
    out(`enforcer herdr doctor: unexpected ${bad.join(' ')}\n${DOCTOR_HELP}`);
    return 2;
  }
  const d = await runDoctor({ env, ...opts });
  out(argv.includes('--json') ? `${JSON.stringify(d, null, 2)}\n` : doctorText(d, { columns }));
  return d.ok ? 0 : 1;
}
