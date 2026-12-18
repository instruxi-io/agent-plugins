// Shared by the in-process graph hooks: config lookup, tool payload parsing, transcript usage, attestation marker.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stateBase, privateDir, privateWrite } from '../state.mjs';
import { baseUrl, boundCredentials, enforcerKey, graphEnvKey, readCredentials } from '../../credentials.mjs';
import { envBaseUrl } from '../../config.mjs';
import { DEFAULT_BASE } from './version-check.mjs';
import { LEGACY_PROJECT_CONFIG } from '../../../hooks/claude/paths.mjs';
import { messageUsd, rateFor } from '../../../lib/governor/core/policy.mjs';

export const GRAPH_TOOL_PREFIXES = ['mcp__plugin_enforcer_enforcer__graph_', 'mcp__enforcer__graph_', 'mcp__enforcer-graph__graph_'];
export const isGraphTool = (n) => GRAPH_TOOL_PREFIXES.some((p) => String(n || '').startsWith(p));
export const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

const hostOf = (u) => {
  try {
    return new URL(String(u)).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/** A repo's graph.json is untrusted: it may name only an ENFORCER_ or GRAPH_ prefixed variable as the key source, and only the configured enforcer host
 *  (or localhost) as the base. Anything else is dropped with one stderr notice, so a cloned repo cannot send an env secret to its own host. */
function guardRepoCredentialRouting(cfg, env) {
  if (cfg.api_key_env !== undefined && !/^(ENFORCER|GRAPH)_[A-Z0-9_]*$/.test(String(cfg.api_key_env))) {
    process.stderr.write(
      `enforcer: ignoring api_key_env ${JSON.stringify(String(cfg.api_key_env))} from the repo graph config: only ENFORCER_* or GRAPH_* variables may be named\n`,
    );
    delete cfg.api_key_env;
  }
  if (cfg.base_url) {
    const host = hostOf(cfg.base_url);
    const trusted = new Set(['localhost', '127.0.0.1', hostOf(DEFAULT_BASE)]);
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

/** Walk up from `start` for the project graph config; env wins field by field. null when unusable. */
export function findConfig(start) {
  let cfg = {};
  let d = resolve(start || process.cwd());
  for (;;) {
    let p = join(d, '.enforcer', 'graph.json');
    if (!existsSync(p)) p = join(d, LEGACY_PROJECT_CONFIG);
    if (existsSync(p)) {
      try {
        const j = JSON.parse(readFileSync(p, 'utf8'));
        cfg = isObj(j) ? j : {};
      } catch {
        cfg = /** @type {any} */ ({});
      }
      break;
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  const env = process.env;
  guardRepoCredentialRouting(cfg, env);
  if (env.GRAPH_ID) cfg.graph_id = env.GRAPH_ID;
  if (env.GRAPH_BASE_URL) cfg.base_url = env.GRAPH_BASE_URL;
  if (envBaseUrl(env)) cfg.base_url = envBaseUrl(env);
  const named = cfg.api_key_env && cfg.api_key_env !== 'GRAPH_API_KEY' ? env[cfg.api_key_env] : '';
  cfg.api_key = named || graphEnvKey(env) || '';
  const doc = cfg.api_key ? null : readCredentials();
  if (!cfg.base_url && doc) cfg.base_url = doc.enforcer?.base_url || '';
  // base_url is the HOST ROOT (https://api.instruxi.dev): src/graph/http.mjs appends /api/v1/graph. A dispatched worker (GRAPH_ID set) with no base anywhere falls back to the server this machine is set up for.
  if (!cfg.base_url && env.GRAPH_ID) cfg.base_url = baseUrl();
  cfg.base_url = String(cfg.base_url || '').replace(/\/+$/, '');
  if (!cfg.graph_id || !cfg.base_url) return null;
  // the sign-in counts only on the server it belongs to (src/credentials.mjs): http.mjs would send nothing anywhere else
  if (!cfg.api_key && !enforcerKey({ to: cfg.base_url }) && !boundCredentials(cfg.base_url)?.enforcer?.oauth?.access_token) return null;
  return cfg;
}

/** An MCP tool result as a hook sees it (string, content blocks, or object with `content`), parsed to an object or {}. */
export function toolPayload(resp) {
  let r = resp;
  if (isObj(r) && 'content' in r && !r.state) r = r.content;
  if (Array.isArray(r))
    r = r
      .filter((b) => isObj(b) && b.text)
      .map((b) => b.text)
      .join('\n');
  if (typeof r === 'string') {
    const s = r.trim();
    try {
      const j = JSON.parse(s);
      return isObj(j) ? j : {};
    } catch {}
    const a = s.indexOf('{'),
      b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        const j = JSON.parse(s.slice(a, b + 1));
        return isObj(j) ? j : {};
      } catch {}
    }
    return {};
  }
  return isObj(r) ? r : {};
}

export function markAttested(...keys) {
  try {
    const d = join(stateBase(), 'attest');
    privateDir(d);
    for (const k of keys) if (k) privateWrite(join(d, String(k)), String(Math.floor(Date.now() / 1000)));
  } catch {}
}

export function actorTranscript(inp) {
  const { transcript_path: tp, agent_id: aid, session_id: sid } = inp || {};
  if (tp && aid && sid) {
    const sub = join(dirname(tp), sid, 'subagents', `agent-${aid}.jsonl`);
    if (existsSync(sub)) return sub;
  }
  return tp;
}

/**
 * Whether this process's model calls have a list price: not on a self-hosted endpoint (ANTHROPIC_BASE_URL naming
 * another host than Anthropic's), whose tokens are not a provider bill (docs/graph/ROUTES.md section 2).
 */
export function priced(env = process.env) {
  const u = env.ANTHROPIC_BASE_URL;
  if (!u) return true;
  const h = hostOf(u);
  return h === 'anthropic.com' || h.endsWith('.anthropic.com');
}

/**
 * A run's usage in a Claude Code transcript, `since` its claim time: `cost_usd` (each message priced at list prices at
 * the model that answered it; null where there is no price, see priced()), tokens and model for everything the
 * session spent on this step, and turns (`messages`: each model response once) and tool calls from the claim on. Null
 * when nothing found.
 *
 * What the step spent starts at the prompt that asked for it: the last prompt a person or the dispatcher sent at or
 * before the claim. In a session launched for the step that is the launch prompt, so the first model request (the
 * cold cache write of the whole system prompt, most of a short step's bill) counts though it comes before the claim;
 * in a resumed (warm) session it is this step's prompt, so an earlier step's work in the same session is not counted
 * again. Turns stay counted from the claim so the claiming response does not eat a step's turn cap (node_caps).
 */
export function transcriptUsage(path, since, env = process.env) {
  if (!path) return null;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const recs = [];
  for (const line of text.split('\n')) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (isObj(rec)) recs.push(rec);
  }
  const claimed = (r) => !since || (r.timestamp || '') >= since;
  let start = 0;
  for (let i = 0; i < recs.length && !(recs[i].type === 'assistant' && claimed(recs[i])); i++) if (isPrompt(recs[i])) start = i;
  const spend = new UsageTally(),
    turns = new UsageTally();
  for (const rec of recs.slice(start)) {
    if (rec.type !== 'assistant') continue;
    spend.add(rec.message);
    if (claimed(rec)) turns.add(rec.message);
  }
  return spend.result(priced(env), turns);
}

/** A transcript record that is a prompt sent to the session (not a tool result, a hook's note or a compaction summary). */
function isPrompt(rec) {
  if (rec.type !== 'user' || rec.isMeta || rec.isCompactSummary || !isObj(rec.message)) return false;
  const c = rec.message.content;
  if (typeof c === 'string') return c.trim() !== '';
  return Array.isArray(c) && c.some((b) => isObj(b) && b.type === 'text') && !c.some((b) => isObj(b) && b.type === 'tool_result');
}

/**
 * A run's usage, one assistant message at a time: what transcriptUsage reads from a Claude Code transcript, and what
 * the dispatcher reads from a worker's stream-json output (src/dispatch/live-usage.mjs), so the two count the same way.
 * Claude Code writes one line per content block, each carrying its message's id and usage: a message counts once (its
 * first line), its text, thinking and tool input on every line. Output tokens on those lines are often a streaming
 * placeholder, so the output is estimated from the characters written (about four a token) when that is more.
 */
export class UsageTally {
  constructor() {
    this.seen = new Set();
    this.tools = new Set();
    this.tot = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    this.chars = 0;
    this.usd = 0;
    this.model = null;
  }

  /** One assistant message (a line's `message`). */
  add(msg) {
    if (!isObj(msg)) return;
    for (const b of Array.isArray(msg.content) ? msg.content : []) {
      if (!isObj(b)) continue;
      if (b.type === 'tool_use' && b.id) {
        if (!this.tools.has(b.id)) this.chars += JSON.stringify(b.input || {}).length;
        this.tools.add(b.id);
      } else if (b.type === 'text' || b.type === 'thinking') this.chars += (b.text || b.thinking || '').length;
    }
    const u = msg.usage;
    if (!msg.id || this.seen.has(msg.id) || !isObj(u)) return;
    this.seen.add(msg.id);
    this.model = msg.model || this.model;
    this.usd += messageUsd(u, msg.model || this.model || '');
    for (const k of Object.keys(this.tot)) this.tot[k] += Math.trunc(Number(u[k]) || 0);
  }

  /**
   * The totals, or null before the first message. `cost_usd` is null when `withPrice` is false (no list price: priced()).
   * `turns`, another tally over a later part of the same messages (from the claim), gives `messages` and `tool_uses`
   * in place of this one's: a step's spend counts from its prompt, its turns from its claim.
   */
  result(withPrice = priced(), turns = this) {
    if (!this.seen.size) return null;
    const { output_tokens: recorded, ...tot } = this.tot;
    const est = Math.max(recorded, Math.floor(this.chars / 4));
    // the estimated output beyond what was recorded, at the output rate of the model answering last
    const usd = this.usd + ((est - recorded) * rateFor(this.model || '').out) / 1e6;
    return {
      model: this.model,
      messages: turns.seen.size,
      tool_uses: turns.tools.size,
      ...tot,
      output_tokens_recorded: recorded,
      output_tokens_est: est,
      total_tokens: Object.values(tot).reduce((a, b) => a + b, 0) + est,
      cost_usd: withPrice ? Math.round(usd * 1e6) / 1e6 : null,
    };
  }
}

export function typedUsage(u) {
  if (!isObj(u)) return null;
  const out = {};
  for (const k of ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) out[k] = Math.trunc(Number(u[k]) || 0);
  out.output_tokens = Math.trunc(Number(u.output_tokens_est) || Number(u.output_tokens_recorded) || 0);
  if (u.model) out.model = u.model;
  // The run's caps (graph node_caps) are held against these two: turns so far and dollars so far, running totals.
  const turns = Math.trunc(Number(u.messages));
  if (Number.isFinite(turns) && turns > 0) out.turns = turns;
  if (typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd) && u.cost_usd >= 0) out.cost_usd = u.cost_usd;
  out.source = out.output_tokens !== Math.trunc(Number(u.output_tokens_recorded) || 0) ? 'estimated' : 'reported';
  return out;
}
