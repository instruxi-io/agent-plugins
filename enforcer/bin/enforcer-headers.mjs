#!/usr/bin/env node
// headersHelper for the Enforcer MCP server, and (through ~/.enforcer/otel-headers.mjs)
// Claude Code's otelHeadersHelper.
//
// Claude Code runs this before connecting to the server the plugin registers
// (.mcp.json), and again after a 401. It prints the headers that authenticate
// the request, read from ~/.enforcer/credentials.json, the file /enforcer:login writes and
// enforcer-governor's hooks read too: sign in once and the MCP server and
// the governor are both signed in.
//
// As the OTel helper, its headers are cached for CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS
// and an OTLP export that gets a 401 is dropped, not retried. So on that path a token that
// would expire before the next call is refreshed now (TELEMETRY_REFRESH_SKEW_MS), not
// within 60s of expiry. The path is recognised by the entry script: the shim telemetry.mjs
// writes is named otel-headers.mjs, in every version that has written one; or by --otel.
//
// Signed out, it prints {} and exits 0. The server then answers 401 with its
// OAuth discovery challenge, so a client that can sign in on its own still
// can; nothing here makes that path worse.
import { basename } from 'node:path';
import { authHeaders, exporterServer } from '../src/credentials.mjs';
import { TELEMETRY_REFRESH_SKEW_MS, status } from '../lib/governor/adapters/claude-code/telemetry.mjs';

// The OTel helper either way: run through the shim (otel-headers.mjs), or with --otel, as the dispatcher's --settings
// names it for a worker whose export it points at the server it dispatches against (src/dispatch/harness/claude.mjs).
const forTelemetry = basename(process.argv[1] || '') === 'otel-headers.mjs' || process.argv.slice(2).includes('--otel');
// Where the headers go. Claude Code names the MCP server it asks for, and runs the OTel helper with the exporter's
// endpoint in the environment (or leaves it in the settings it was read from). A credential is printed only when it
// belongs to that server, so the key of a local app never reaches the hosted MCP server or the hosted exporter. Run by
// anything else (GRAPH_AUTH_HELPER, graphwatch) it answers for the server in use.
const destination = () => (forTelemetry ? process.env.OTEL_EXPORTER_OTLP_ENDPOINT || status().endpoint : process.env.CLAUDE_CODE_MCP_SERVER_URL) || null;

let headers = {};
try {
  headers = await authHeaders({
    to: forTelemetry ? exporterServer(destination()) : destination(),
    ...(forTelemetry ? { skewMs: TELEMETRY_REFRESH_SKEW_MS } : {}),
  });
} catch {
  headers = {};
}
process.stdout.write(JSON.stringify(headers));
