// A project's graph config, `.enforcer/graph.json` (or the legacy location), found by walking up from a directory. The
// graph hooks and the server resolver (src/where.mjs) read it here, through the same guard.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_BASE_URL, envBaseUrl } from './config.mjs';
import { readCredentials } from './credentials.mjs';
import { LEGACY_PROJECT_CONFIG } from '../hooks/claude/paths.mjs';

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
export const hostOf = (u) => {
  try {
    return new URL(String(u)).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/** A repo's graph.json is untrusted: it may name only an ENFORCER_ or GRAPH_ prefixed variable as the key source, and only the configured enforcer host
 *  (or localhost) as the base. Anything else is dropped with one stderr notice, so a cloned repo cannot send an env secret to its own host. */
export function guardRepoCredentialRouting(cfg, env = process.env) {
  if (cfg.api_key_env !== undefined && !/^(ENFORCER|GRAPH)_[A-Z0-9_]*$/.test(String(cfg.api_key_env))) {
    process.stderr.write(
      `enforcer: ignoring api_key_env ${JSON.stringify(String(cfg.api_key_env))} from the repo graph config: only ENFORCER_* or GRAPH_* variables may be named\n`,
    );
    delete cfg.api_key_env;
  }
  if (cfg.base_url) {
    const host = hostOf(cfg.base_url);
    const trusted = new Set(['localhost', '127.0.0.1', hostOf(DEFAULT_BASE_URL)]);
    for (const u of [envBaseUrl(env), env.GRAPH_BASE_URL]) if (u) trusted.add(hostOf(u));
    try {
      const sh = readCredentials()?.enforcer?.base_url;
      if (sh) trusted.add(hostOf(sh));
    } catch {
      /* no shared sign-in */
    }
    trusted.delete('');
    if (!host || !trusted.has(host)) {
      process.stderr.write(
        `enforcer: ignoring base_url host ${host || JSON.stringify(String(cfg.base_url))} from the repo graph config: not the configured enforcer host\n`,
      );
      delete cfg.base_url;
    }
  }
}

/** The nearest graph config at or above `start`: {file, cfg} (cfg {} when unreadable), or {file: null, cfg: {}} when there is none. Unguarded. */
export function findProjectConfigFile(start) {
  let d = resolve(start || process.cwd());
  for (;;) {
    let p = join(d, '.enforcer', 'graph.json');
    if (!existsSync(p)) p = join(d, LEGACY_PROJECT_CONFIG);
    if (existsSync(p)) {
      try {
        const j = JSON.parse(readFileSync(p, 'utf8'));
        return { file: p, cfg: isObj(j) ? j : {} };
      } catch {
        return { file: p, cfg: {} };
      }
    }
    const up = dirname(d);
    if (up === d) return { file: null, cfg: {} };
    d = up;
  }
}

/** The project's graph config, guarded: {file, graphId, baseUrl, apiKeyEnv} ('' for what it does not say or may not say). */
export function projectConfig(start, env = process.env) {
  const { file, cfg } = findProjectConfigFile(start);
  const c = { ...cfg };
  guardRepoCredentialRouting(c, env);
  return {
    file,
    graphId: c.graph_id ? String(c.graph_id) : '',
    baseUrl: c.base_url ? String(c.base_url).replace(/\/+$/, '') : '',
    apiKeyEnv: c.api_key_env ? String(c.api_key_env) : '',
  };
}
