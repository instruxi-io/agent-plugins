# Configuration

One resolver, `src/config.mjs`, decides which server every component talks to. The graph hooks and the dispatcher read it through the same resolver. `login`, `doctor`, the hooks, `dispatch` and `plan check` agree. The dispatcher's front door, the graph hooks and `enforcer where` add the project's `.enforcer/graph.json` and the Graph Watch Lite app on this machine on top of it (`src/where.mjs`, below).

## Base URL precedence

1. an explicit flag (`--base-url`, accepted by `login`; `--lite` on `dispatch`, `dispatch status`, `dispatch stop`, `dispatch preflight` and `where`: the Graph Watch Lite app on this machine)
2. `ENFORCER_BASE_URL`
3. `base_url` in the project's `.enforcer/graph.json` (the dispatcher's front door and `enforcer where`, through `src/where.mjs`; the graph hooks have always read it)
4. `base_url` saved in `~/.enforcer/credentials.json` by the last sign-in
5. `centralUrl` in the governor's `config.json`, when it names a server other than production
6. `https://api.instruxi.dev`

`enforcer where [<graph>] [--lite] [--json]` prints the answer: the graph, the server and where it came from, where the credential is found (a label such as `ENFORCER_API_KEY`, `Lite token file` or `saved sign-in`, never the value), the dispatcher's state directory and whether the Lite app is running.

## One server per process, and each credential only to its own server

Everything a process does goes to the one server above: graph, MCP, files, governor, telemetry and the dispatcher's workers.

- `ENFORCER_API_KEY` belongs to the server in use. It is sent to no other address, including the one in `.mcp.json`.
- The saved sign-in (or saved key) belongs to the server it was saved for. With `ENFORCER_BASE_URL` naming another server and no key, calls are unauthenticated rather than made with the saved sign-in.
- When `ENFORCER_BASE_URL` names a server other than the saved sign-in's and `ENFORCER_API_KEY` is set, that pair wins over `GRAPH_API_KEY` and `GRAPH_AUTH_HELPER`, which are most likely the usual server's.
- `GRAPH_BASE_URL` on another origin needs its own `GRAPH_API_KEY` (or helper).
- `centralUrl` and `ingestUrl` in the governor's config apply to this machine's own server, and receipts recorded for that server are not shipped to another one the environment names.
- A harness's telemetry settings on disk are not rewritten because one shell names another server.

### A local app and back

With the Graph Watch Lite app running, nothing needs exporting:

```sh
enforcer dispatch <graph> --lite        # the app's port from its run.json, its key from its token file
enforcer dispatch status <graph> --lite
```

The app's data directory is `GWLITE_HOME`, else the user config directory plus `graphwatch-lite` (`$XDG_CONFIG_HOME` or `~/.config` on Linux, `~/Library/Application Support` on macOS, `%AppData%` on Windows), as the app itself decides it. The same key is used, with no flag, when the server resolved is the loopback address on the app's port and `ENFORCER_API_KEY` is not set: a project whose `.enforcer/graph.json` says `"base_url": "http://127.0.0.1:7717"` works with nothing exported, for the dispatcher and the graph hooks alike.

The token file is read only when the port is the one `run.json` names, the process `run.json` names is alive, and the server on that port answers the app's open Health call as Graph Watch Lite. When `run.json` carries an `instance` id, the Health answer must carry the same one. An app older than that id (the releases up to v0.1.18; the id is in the app's source from graphwatch-lite #176 and ships with its next release) has none to compare, so the process `run.json` names must also hold the listening socket on that port, which is checked on Linux (from `/proc`); on macOS and Windows such an app is accepted on the live process, the port and the Lite answer alone. `enforcer where` says `instance not verified (older Lite)` for it. This fallback is there for the apps already out and goes once an app without the id is no longer supported. Anything else on the port is refused and is never sent the token. The key then reaches the dispatcher's workers as an exported `ENFORCER_API_KEY` would, and is scrubbed from its logs.

Exported variables still work, and the pair wins when both are set:

```sh
export ENFORCER_BASE_URL=http://127.0.0.1:7717
export ENFORCER_API_KEY="$(cat ~/.config/graphwatch-lite/token)"   # the app's token
enforcer dispatch <graph>

unset ENFORCER_BASE_URL ENFORCER_API_KEY                            # the saved sign-in's server again
```

A key exported without `ENFORCER_BASE_URL` belongs to the saved sign-in's server: a project's `graph.json` naming another server does not get it. A `graph.json` naming a loopback server that is not the app's (a dev server on its own port) is used as named, with the key its `api_key_env` names (an `ENFORCER_` or `GRAPH_` variable, other than `ENFORCER_API_KEY` and `GRAPH_API_KEY`, which belong to the usual server). It is refused only when `run.json` says that very port is the app's and the app does not pass the check above.

From one base the resolver derives: MCP `<base>/mcp`, graph `<base>/api/v1/graph` (or `GRAPH_BASE_URL`), files `<base>/api/v1/files`, governance `<base>/api/v1/governance`. The state dir is `ENFORCER_STATE_DIR`, else `CLAUDE_PLUGIN_DATA`, else `<config home>/sessions/<harness>`.

Every variable below is checked. A malformed value is a named error (`GRAPH_HOOK_TIMEOUT: must be a number ...`), shown by `enforcer doctor`, never a silent fallback.

## Environment variables (23)

| Variable | Default | Meaning |
|---|---|---|
| `ENFORCER_BASE_URL` | `https://api.instruxi.dev` | Server origin. Beats the saved sign-in; set it for a self-hosted server. |
| `ENFORCER_API_KEY` | none | API key for the server in use; beats a browser sign-in. Sent to no other server. |
| `ENFORCER_HOME` | `~/.enforcer` | Directory holding the shared `credentials.json`. |
| `ENFORCER_CONFIG_HOME` | `~/.config/enforcer` | Root of per-user plugin state. |
| `ENFORCER_STATE_DIR` | `<config home>/sessions/<harness>` | Session state (graph runs, captured evidence). |
| `ENFORCER_HARNESS` | `claude` | `claude`, `codex`, `grok` or `cursor`. |
| `ENFORCER_ROUTES` | unset | Path to a dispatcher route table, as `--routes` (docs/graph/ROUTES.md); beaten by `--routes`, beats the graph's `node_defaults.routes` and `<config home>/dispatch/routes.json`. |
| `ENFORCER_HEADLESS` | unset | Marks a headless worker (0/1/true/false/yes/no). |
| `ENFORCER_GOVERNOR` | unset | Governor selector read by the governor hooks. |
| `ENFORCER_SCOPE` | unset | Scope requested by `login`. |
| `ENFORCER_TENANT_CODE` | unset | Workspace code `login` signs in to. |
| `ENFORCER_RESOURCES` | unset | Resources requested by `login`. |
| `ENFORCER_GRAPH_RUN_ID` | set by the dispatcher | Run id handed to a worker. |
| `GRAPH_BASE_URL` | `<base>/api/v1/graph` | Graph API URL only; overrides the derived one. |
| `GRAPH_ID` | from `.enforcer/graph.json` | Graph id for the hooks. |
| `GRAPH_API_KEY` | none | Graph API key (legacy; prefer sign-in). |
| `GRAPH_AUTH_HELPER` | the signed-in credential | Command printing auth headers for the dispatcher. |
| `GRAPH_HOOK_TIMEOUT` | `1.5` | Seconds a hook waits for the server, 0.05 to 600. Malformed: named error on stderr, default kept. |
| `GRAPH_EVIDENCE_MODE` | unset | How the hooks capture evidence. |
| `GRAPH_INVITE_URL_BASE` | unset | Base URL for invite links. |
| `GRAPH_JEV_PRICE_PER_MTOK_USD` | unset | Price per million tokens used to cost judge calls (number >= 0). |
| `GOVERNOR_HOME` | `~/.enforcer-governor` | Legacy governor credential directory, still read. |
| `GWLITE_HOME` | `<user config dir>/graphwatch-lite` | Graph Watch Lite's data directory (its `run.json` and `token`), as the app reads it; for `--lite` and a loopback server. |
| `CLAUDE_PLUGIN_DATA` | set by Claude Code | Plugin data directory, used as the state dir. |

Set by the harness, not configuration: `CLAUDE_PLUGIN_ROOT`, `CLAUDE_CONFIG_DIR`, `CLAUDE_ENV_FILE`.

## MCP server

`.mcp.json` registers production's `/mcp`, because a static file cannot read the resolver. Dispatched workers do not depend on it: on another server each gets an MCP config of its own. For another server follow `docs/SELF_HOSTED.md`.
