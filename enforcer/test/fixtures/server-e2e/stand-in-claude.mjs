#!/usr/bin/env node
// A stand-in Claude Code worker: no model, but everything around it that talks to a server, done the way Claude Code does
// it. It runs the plugin's hooks, connects to the MCP server its command line (or else the plugin) names, claims its node
// and reports it there, and exports telemetry when the settings in force say so. One line per worker goes to $HOME/workers.jsonl.
// A number of milliseconds in $HOME/stand-in-hold-ms keeps it working that long between the claim and the report (a
// worker a stop catches mid-run; a file, because the dispatcher passes workers only the environment they need); it writes
// $HOME/claimed-<node> once it holds its run.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DOT } from '../../../hooks/claude/paths.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('2.1.347 (Claude Code)');
  process.exit(0);
}
const flag = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
const root = process.env.CLAUDE_PLUGIN_ROOT;
const expand = (s) => String(s).replaceAll('${CLAUDE_PLUGIN_ROOT}', root);
const sh = (command, { env = {}, input = '' } = {}) => spawnSync('sh', ['-c', expand(command)], { encoding: 'utf8', input, env: { ...process.env, ...env } });
const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {});
const emit = (e) => console.log(JSON.stringify({ session_id: session, ...e }));

const session = flag('--session-id') || flag('--resume') || 'stand-in';
const graph = process.env.GRAPH_ID;
const node = (/\b(step-[a-z]+)\b/.exec(flag('-p')) || [])[1]; // the test names its nodes step-...

const hooks = readJson(join(root, 'hooks', 'hooks.json')).hooks;
const hook = (event, extra = {}) => {
  const input = JSON.stringify({ session_id: session, cwd: process.cwd(), hook_event_name: event, transcript_path: '', permission_mode: 'default', ...extra });
  for (const m of hooks[event] || []) for (const h of m.hooks) sh(h.command, { input });
};

const { enforcer: server } = readJson(flag('--mcp-config') || join(root, '.mcp.json')).mcpServers;
const helped = server.headersHelper
  ? JSON.parse(sh(server.headersHelper, { env: { CLAUDE_CODE_MCP_SERVER_NAME: 'enforcer', CLAUDE_CODE_MCP_SERVER_URL: server.url } }).stdout || '{}')
  : {};
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...server.headers, ...helped };
let id = 0;
async function rpc(method, params) {
  const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) headers['mcp-session-id'] = sid;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  return JSON.parse(text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data:')).slice(5)).result;
}
async function tool(name, args) {
  const call = { tool_name: `mcp__enforcer__${name}`, tool_input: args, tool_use_id: `${name}-${id}` };
  hook('PreToolUse', call);
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: call.tool_use_id, name: call.tool_name, input: args }] } });
  const out = await rpc('tools/call', { name, arguments: args });
  hook('PostToolUse', { ...call, tool_response: out });
  return out.structuredContent || JSON.parse(out.content[0].text);
}
async function telemetry() {
  // --settings over the user's settings, key by key, as Claude Code applies them
  const user = readJson(join(homedir(), DOT, 'settings.json'));
  const given = JSON.parse(flag('--settings') || '{}');
  const env = { ...user.env, ...given.env };
  if (env.CLAUDE_CODE_ENABLE_TELEMETRY !== '1' || env.OTEL_LOGS_EXPORTER === 'none') return null;
  const helper = given.otelHeadersHelper || user.otelHeadersHelper;
  const extra = helper ? JSON.parse(sh(helper, { env }).stdout || '{}') : {};
  const to = `${env.OTEL_EXPORTER_OTLP_ENDPOINT}/v1/logs`;
  await fetch(to, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: '{}' }).catch(() => {});
  return to;
}

let error = null;
const at = {}; // when it claimed and reported, so a test can say that steps ran in order
try {
  emit({ type: 'system', subtype: 'init', message: {} });
  hook('SessionStart', { source: 'startup' });
  hook('UserPromptSubmit', { prompt: flag('-p') });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stand-in-claude', version: '1' } });
  const card = await tool('graph_next_work', { graph, node, runner: 'stand-in' });
  at.claimed = Date.now();
  const run = card.run?.run_id || card.run?.id || card.run_id;
  const holdFile = join(homedir(), 'stand-in-hold-ms');
  const hold = existsSync(holdFile) ? Number(readFileSync(holdFile, 'utf8')) : 0;
  if (hold > 0) {
    writeFileSync(join(homedir(), `claimed-${node}`), String(run));
    await new Promise((r) => setTimeout(r, hold));
  }
  await tool('graph_report', { graph, node_id: card.node.node_id || card.node.id, run_id: run, status: 'succeeded', report: 'done by the stand-in', evidence: [] });
  at.reported = Date.now();
} catch (e) {
  error = e.message;
}
const exported = await telemetry();
hook('Stop');
hook('SessionEnd', { reason: 'other' });
appendFileSync(join(homedir(), 'workers.jsonl'), `${JSON.stringify({ node, mcp: server.url, base: process.env.ENFORCER_BASE_URL, exported, error, ...at })}\n`);
emit({ type: 'result', subtype: error ? 'error_during_execution' : 'success', is_error: Boolean(error), num_turns: 2, result: error || 'done', usage: { input_tokens: 1, output_tokens: 1 }, message: {} });
process.exit(error ? 1 : 0);
