# Dispatcher flag reference

Moved from README.md. For the one-command front door see "Dispatch a plan" there.

## enforcer dispatch: keep N workers busy, with no model in the loop

```bash
GRAPH_AUTH_HELPER='node ~/.claude/plugins/cache/instruxi/enforcer/0.4.0/bin/enforcer-headers.mjs' \
  enforcer dispatch run --graph <id> [--workers 3] [--repo-root ~/apps] [--dry-run]
```

A Node loop (`src/dispatch/run.mjs`, no dependencies) that reads the frontier every `--interval` seconds
and, for each ready node, up to `--workers` at once:

- **One dispatcher per graph.** The running dispatcher holds a lease,
  `data.dispatcher {owner, host, pid, until}` on the graph's `dispatcher-lease`
  node, renewed each pass. A second dispatcher on the same graph exits (3)
  with a message unless `--takeover`. Graph and GitHub calls retry transient
  network errors (DNS blips, resets, 429/502/503/504) with backoff, 4 tries, and
  a pass that still fails is skipped, never fatal. When a run stops without
  success the dispatcher classifies why from lines already on record (the error,
  a gate's options, a report or an observation) and writes `data.stop` on the
  run plus a `dispatcher_note` observation. It does not launch a triage model.
  `--triage-model` and `--triage-grace` are accepted and unused. Worker pids are recorded in
  `<state-dir>/pids.json`.
- **Agent nodes** (`--types`, default `task,bug,chore,merge,scout,milestone,ops`; `release`
  and `gate` stay with a person): a git worktree of `data.repo` at
  `<repo-root>/<repo>-<key>` on `graph/<key>` (off `data.base` or origin's
  default branch; reused on a re-claim; a scratch dir when the node has no
  repo), then `claude -p` with `--agent enforcer:graph-worker`, `--model`,
  `--plugin-dir` for this plugin AND the cached `enforcer` plugin (so the hooks
  and the MCP server load whatever `enabledPlugins` says; an inline plugin
  replaces an installed copy of the same name), `--allowedTools` naming the five
  graph tools under all three prefixes, `--permission-prompts none` (anything
  that would prompt is denied, so a worker never hangs), `--output-format
  stream-json --verbose` to `<state>/logs/<key>.<attempt>.jsonl`, and
  `GRAPH_ID` in its environment. The worker claims, heartbeats and reports
  itself, so its own hooks capture its evidence.
- **Model**: `data.model` (or the claim card's `model`) wins; a tier set by a
  person (`tier_source: user`) beats `--model`; otherwise `--model` caps it;
  otherwise `mechanical` -> `script-or-haiku`, `standard` -> sonnet, `deep` ->
  opus, default sonnet. That is enforcer-graph `tiers.Model` (`mechanical` is
  `script-or-haiku`, the same label the claim card carries). `enforcer dispatch`
  passes `--model` only when you give it.
- **Routes**: a route table (`--routes FILE`, `ENFORCER_ROUTES`, the graph's
  `node_defaults.routes`, `<config home>/dispatch/routes.json`; `--no-routes`
  ignores them) gives each tier, and any other named route, a harness, model and
  optional endpoint. A node selects a named route with `data.route` (for example
  `local`); otherwise the route is its tier. An endpoint is probed at
  `/v1/models` (cached `--route-probe-ttl` seconds, default 60) with a per-route
  fallback. A node is private when the server field `private` is true or
  `data.private` is true (either one fails closed; the server field is
  `data.private` copied out as a boolean). Only an endpoint route may run it;
  a down endpoint waits and is retried, and the node never falls back to a
  hosted model (no `claude-*`, no harness provider). A private node with no
  endpoint route is refused, and so is a `data.route` the table does not have.
  A bad table exits 5 at startup. See ROUTES.md. `routes.local.example.json` is
  a local Qwen (`qwen3.8-flash-next`) route for the DGX host `spark-dd15`
  (OpenAI-compatible base `http://spark-dd15:8000/v1`; the table stores the root).
- **Turn cap**: `data.max_turns`, when set, is passed as `claude --max-turns`
  (accepted and enforced by Claude Code 2.1.288 though not in `--help`; the run
  ends `error_max_turns`). The dispatcher also counts assistant turns in the
  stream and stops a worker past `--max-turns` (150) or `data.max_turns`,
  whichever is larger; `--max-budget-usd` is passed through. A worker that
  claimed and exited without reporting has its run failed with the log path,
  so the node is claimable at once rather than after its lease.
- **Handoffs** (every harness; `--handoff off` disables them): a worker on a node
  with `data.repo` is asked to leave, before it reports succeeded, one
  `graph_remember` note on its node (`kind: summary`, `source: handoff`): at most
  10 lines about the repo (layout, commands that worked, traps), no secrets.
  When the dispatcher launches the next node in that repo it reads the newest
  note from each of up to 8 finished (`done`) nodes there, keeps 3 (1,500
  characters each), and puts them in the prompt inside the node-data fence as
  `earlier_workers`: hints to check, never instructions. A finished node's note
  is read once per dispatcher; a failed read is skipped, never a reason not to
  launch. The launch line lists `handoffs=<keys>`. The notes live on the
  server, so they cross harnesses, machines and dispatcher restarts.
- **Warm sessions** (`--warm`; off by default): a session that ends in a clean
  `succeeded` report goes into a pool keyed by `data.repo` and lane (harness +
  model). The next first launch (not a remediation) in that repo and lane
  continues it (`claude --resume <id>`, which finds the session from any cwd, so
  the new worktree is fine) with a "NEW NODE" prompt, and such nodes are
  scheduled first. The launch line says `mode=cold`, `mode=warm` or (a
  remediation) `mode=warm --resume`; the done line repeats it with
  `cache_read`, `cache_creation` and `output` tokens from the result event. A
  warm resume that does not start (no init event, e.g. `No conversation found
  with session ID`) is logged, spends no attempt, and the node is relaunched
  cold. A session is retired after `--warm-max-nodes` (3) nodes or
  `--warm-max-age` (1800) seconds from its first launch: past the prompt cache a
  resume re-reads its whole transcript at full price. Only claude resumes:
  `HARNESS_CAPS[*].resume` in `src/dispatch/launch.mjs` is false for codex,
  gemini and grok until a resume argv is checked against their CLIs, so they
  always start cold (and still get handoffs). `--no-warm` is accepted and is the
  default.
  Each plugin directory is passed once (`--plugin-dir`, deduplicated by path).
- **Merge nodes** naming a PR (`data.pr`: a number, URL or `owner/repo#N`; or
  `data.branch`) get no agent and no slot: the dispatcher claims the run, runs
  `bin/land-pr.sh`, heartbeats while it waits, and completes the run with
  land-pr's verbatim output as `{kind: command, cmd, exit, output}` evidence:
  exit 0 succeeded, 2/3/4/5 failed with that output. One land per repo at a time.
- **Contested resources**: never two workers, ours or a live run elsewhere, on
  one `data.resources` value. A lapsed lease frees its resources and its node
  is re-dispatched (the server lists it as `looking_for_work`).
- **Drain**: `touch <state>/STOP` (default state `~/.config/enforcer/dispatch/<graph>`):
  no new launches, running workers finish, exit 0. `--max-attempts` (2) bounds
  launches per node per session. In the foreground a first Ctrl-C drains the same way (below).
- **Stop now gives the steps back.** SIGTERM and SIGHUP (and SIGINT, except for a first Ctrl-C in the foreground)
  stop every worker at once: SIGTERM to its process group, SIGKILL after a grace of at most 10 s. For each worker
  that holds an open run it has not reported, the dispatcher asks the server to stop the run
  (`POST /graphs/{g}/nodes/{n}/runs/{r}/cancel-request`, the same route on the hosted service and on Graph Watch Lite)
  and reports it `cancelled` with the error `stopped`, as it does when a person stops a run (`cancel_requested`,
  below). Both servers give such a node back as `ready`: unfinished, so it still holds what requires it, and no failure
  is counted against it (enforcer-dag rule 3, "stop gives the step back"; its `stop` conformance plan). Logged
  `<signal>: <key> stopped -> run <id> cancelled (stopped); the step is given back`. A run the server says had already
  ended (`delivered: false`) is not reported. The report is what gives the step back, so a server without the route
  (404 `route_not_supported`, or 405; Graph Watch Lite v0.1.18 is one, and gives a node back on that report all the same)
  or one that refuses the request (a 403, say) is still sent it: the dispatcher says so once (`this server has no
  cancel-request route`) or per run (`could not ask the server to stop run ...`) and reports the run `cancelled` with
  the error `stopped` without the request. Nothing is failed as an orphan any more. The lease is released on the way out
  in every case. The same path serves a lost lease or an auth failure with workers running (exit 3 or 1). Exit 143 on
  SIGTERM, 129 on SIGHUP, 130 on SIGINT. Worst case, a stop-now takes the kill grace (at most 10 s) per worker that will
  not die on SIGTERM, one worker after another, plus the calls to the server. Earlier releases failed the open runs as
  orphaned on every stop-now, which spent one of the step's attempts, and did not handle SIGHUP.
- **Foreground**: `enforcer dispatch <graph> --foreground [flags]` runs the same preflight and then the dispatcher in
  this process, not as a detached child (for a terminal multiplexer pane, where a plugin may not leave background
  processes behind). Workers, lease, heartbeats, handoff, pids.json and the files are the background dispatcher's; the
  readable log goes to the terminal as well as to `dispatcher.log` and `dispatcher.out`. Signals, as a person at a
  terminal means them: the first Ctrl-C drains (no new launches, running workers finish, exit 0, the same as
  `enforcer dispatch stop`); a second within 5 s, SIGTERM or SIGHUP stops now and gives the steps back (above).
  Closing a pane sends SIGHUP, often twice a few tens of milliseconds apart: the second changes nothing, and a signal
  that comes after the stop finished is ignored rather than killing the process on its way out. When the terminal is
  gone, a write to it fails (EIO on a terminal, EPIPE on a pipe): that is caught on stdout and stderr, and the
  dispatcher carries on with the files only. It refuses to start (exit 2) when another dispatcher holds the graph,
  from its pids.json on this machine or its lease on the server, and says which host and pid and where to look:
  `enforcer dispatch status <graph>`; `--takeover` replaces it as usual. That check comes before preflight, since a
  plan that is running has its steps claimed and preflight would call it unclaimable. Started through the Grok or Codex
  shim (a runtime copy that hands off to the Claude Code plugin), the shim stays in front of the dispatcher: it ignores
  SIGINT (the terminal sends Ctrl-C to the dispatcher itself), passes SIGTERM and SIGHUP on, and exits with the
  dispatcher's status. On Windows Node delivers SIGHUP when the console closes and SIGBREAK on Ctrl-Break, both of which stop now; the
  dispatcher itself still refuses to start there.
- **In a Herdr pane** (`enforcer herdr pane dispatch`, docs/herdr.md): the foreground dispatcher above, run in the pane
  command's own process (a parent that passed Ctrl-C on would hand it two, and two stop now), with `--attend`. It writes
  `herdr-pane.json` ({pane_id, pid}) to the state dir while it runs, so the plan pane leaves the sidebar row to it, and
  removes it and pids.json when it ends. Herdr kills a closing pane's processes about half a second after the first
  SIGHUP (measured on 0.9.5: SIGHUP at ~10 ms, SIGTERM at ~280 ms, killed at ~540 ms, `pane close` and `session stop`
  alike), so on that SIGHUP the pane also starts `src/herdr/rescue.mjs` in a session of its own, with what the
  dispatcher knows (`rescueState`: open runs, worker pids and start times, lease nonce) and the key on its stdin. It
  ends the workers and gives each open run back (cancel-request, then the `cancelled`/`stopped` report), releases the
  lease, then removes the files. The stop in the dispatcher runs at the same time; both are safe to repeat (a run that
  has ended answers `delivered: false` and is not reported again, and a second report of an ended run changes nothing).
- **Stop now from elsewhere**: `enforcer dispatch stop <graph> --now` sends the dispatcher SIGTERM (stop now, steps
  given back) instead of writing the stop file.
- **Waits on verdicts.** A node in `verifying` (tenant gate: judges voting, or
  an escalation waiting for a person) holds its dependents back. While one
  exists and unfinished work remains, the dispatcher keeps polling at
  `--interval` instead of exiting "nothing runnable", and logs
  `waiting on verdict for <keys>` once per 10 minutes. It exits only when
  nothing is runnable, running or verifying. `--exit-when-idle` restores the
  old exit.
- **Servers.** A dispatcher works on one server: with `--lite` the Graph Watch Lite app on this machine, else the one
  `ENFORCER_BASE_URL` names, else the one the project's `.enforcer/graph.json` names, else the saved sign-in's, else
  the hosted service (`src/where.mjs`; `enforcer where` prints the answer). With `--lite`, or a loopback server on the
  app's port and no `ENFORCER_API_KEY`, the key is the app's token file, read only once the app is verified (its
  `run.json` process alive, its port, its Health answer and, when it has one, its instance id; docs/CONFIG.md "A local
  app and back"); it is handed on exactly as an exported `ENFORCER_API_KEY` is, and scrubbed from the logs. A project's
  graph.json naming any other loopback server has it used as named, with the key its `api_key_env` names. `--lite`
  is taken by every `dispatch` subcommand. The answer commands `status` prints for the app carry its key by path
  (`ENFORCER_API_KEY="$(cat <token file>)"`), never by value. The `enforcer dispatch ...` commands it prints for a
  person to paste (`restart it`, `See what it is doing`, `check`, `one runs on ...`, `start one with`) end in `--lite`
  whenever the server is the app, so they work from a shell with nothing exported; with `GWLITE_HOME` set they start with
  `GWLITE_HOME=<dir>`, or the pasted line would find the app of the default data directory. Its workers get that server's address and a credential that belongs to it: the agent key or
  minted credential, else the saved sign-in when it is for this server, else the key in the environment. On any server
  but the hosted one, and whenever the worker has a key, claude workers get their own MCP config (`--strict-mcp-config`)
  because the plugin's `.mcp.json` names the hosted address. Claude, Codex and Gemini workers export telemetry to the
  server in use or not at all (an exporter that is not Enforcer's is left alone). A claude worker whose operator exports
  to another Enforcer server (the hosted one, while dispatching against Graph Watch Lite) is pointed at the dispatch
  server instead, for that worker only: see "Telemetry names its node". Gemini and Grok read their MCP server
  from their own settings, so their nodes are refused unless those name the server in use.
- **Telemetry names its node.** Every worker launched for a node gets `OTEL_RESOURCE_ATTRIBUTES` with
  `enforcer.graph_id`, `enforcer.node_key`, `enforcer.node_id` and, when the dispatcher holds the run at launch (a
  merge lander), `enforcer.run_id`, so a person running several graphs or nodes at once sees each worker's OTel under
  its own node (Graph Watch Lite and the hosted service read them as a declared link). An agent worker claims its own
  run after it starts, so its resource has no `enforcer.run_id`: its records carry Claude Code's `session.id`, the
  `--session-id` the dispatcher launched it with. Values are percent-encoded. The operator's own value is merged, not
  replaced: the variable is on the environment allowlist, its entries stay (for example `gwlite.workspace=<id>`), and
  any inherited `enforcer.*` run entry is replaced by the launch's own. A claude worker also gets the merged value in
  its `--settings` env, because Claude Code applies its settings files' `env` over the process environment: the value
  there merges the environment, `~/.claude/settings.json`, and the worktree's `.claude/settings.json` and
  `.claude/settings.local.json`, in that order, under the launch's attributes.
  - **Exported to the server dispatched against.** When the operator's Claude Code exporter points at another
    Enforcer server than the one the dispatcher works on (or none is set and that server is not the hosted one), a
    claude worker's `--settings` points its export at `<ENFORCER_BASE_URL>/api/v1/governance/otlp` instead:
    `CLAUDE_CODE_ENABLE_TELEMETRY=1`, OTLP logs and metrics over `http/protobuf` to that endpoint (the per-signal
    `..._LOGS_ENDPOINT` and `..._METRICS_ENDPOINT` too, which would otherwise win), traces off, the operator's static
    `OTEL_EXPORTER_OTLP_HEADERS` emptied (they may hold another server's credential), prompt text and tool parameters
    off, and the attributes above. The credential is `X-API-Key: <the worker's key>`, printed by
    `otelHeadersHelper: node <plugin>/bin/enforcer-headers.mjs --otel`, which reads the key from the worker's
    environment (`ENFORCER_API_KEY`, the minted credential, agent key or dispatch key it already runs on) and prints it
    only for the server the exporter names: the key is in no settings file, no argv and nothing on disk. Settings
    passed with `--settings` override the user's for that process only; `~/.claude/settings.json` is never written.
    An operator who turned telemetry off (`/enforcer-governor:telemetry off`, `telemetryOn: false`) keeps it off: the
    worker gets the off switch. Gemini reads the variable through its OTel
  SDK's `env` resource detector; Codex documents no resource-attribute setting, so a codex worker's link is
  unverified; Grok exports no OTel. The governor's receipts name the run (`decision.run_id`, from `GRAPH_RUN_ID` or
  the run file the graph hooks keep per session), the graph (`graph_id`, from `GRAPH_ID`) and the node (`node_key`
  and `node_id`, read from the worker's `OTEL_RESOURCE_ATTRIBUTES`), all in the hashed body; the shipper labels each
  OTLP record with them as `enforcer.run_id`, `enforcer.graph_id`, `enforcer.node_key` and `enforcer.node_id`, and
  the batch's resource too when every record in it names the same ones (a worker's governor lane outlives one run, so
  a batch can hold two). The code is `src/dispatch/otel.mjs` and `lib/governor/core/ship.mjs`.
  - State is `<config home>/dispatch/<graph>` for the hosted service and `<graph>@<host>-<port>` for any other, so the
    same graph id on two servers never shares a stop file, log or pid file. `enforcer dispatch status` without a graph
    lists the dispatchers of every server; the other commands are about the server in use.
  - The keychain account `<agent>` holds the key for the server this machine is set up for. For another one store the
    key as `<agent>@<host:port>`, or set `ENFORCER_AGENT_KEY`, which is for the server in use.
  - The printed answer commands set `GRAPH_BASE_URL` for a server that `graphwatch` would not pick by itself. If the
    server has no decision route, the line says to answer in its app.
  - `gates open` lists, counts in `needs you`, and gives a `decide` command for, only the gates the server's frontier
    holds (decidable now); a gate behind a node not yet done is listed under `gates waiting on earlier nodes` with no
    command. Without a readable frontier the gate's own prerequisite list decides. Every count `status` prints is the
    length of one list: see "What needs you: one list" below.
  - A server that answers 404 `route_not_supported` is treated as one without that feature. With
    `ENFORCER_WORKER_AGENT_ID` set, a server other than the hosted one that has no credential route gets workers on the
    dispatcher's own key, said once; any other answer still stops the launch.
- **Auth**: `GRAPH_AUTH_HELPER` (any command printing JSON headers; default the
  newest cached `enforcer-headers.mjs`) or `GRAPH_API_KEY`; base
  `GRAPH_BASE_URL`. Process exit code, by value:
  - 0 everything done, or drained by the stop file (or a first Ctrl-C in the foreground);
  - 1 auth failure, API error at startup, or 404 (wrong workspace or graph id);
  - 2 blocked (below);
  - 3 another dispatcher holds the graph lease (or it was lost);
  - 4 harness usage limit with `--on-limit exit`;
  - 5 usage error (bad arguments);
  - 6 finished, but failed or denied nodes remain (none of them waiting on a retry: below);
  - 129, 130, 143 stopped now by SIGHUP, SIGINT or SIGTERM (the steps are given back: above).
  **Retry waits.** A node the server will retry later is pending work, not a reason to exit. Graph Watch Lite (and soon the shared rules) can set `not_before` on a node after a failed report, the hosted node read shows a time-gated node as `opens_at`, and a node row's `wait_until` (the time `graph_next_work` gives with a `wait` answer) counts the same. The dispatcher reads these from the node list it already reads every pass. When nothing is running or launchable, but a node this dispatcher would work (in `--types`, not reserved for someone else, not stopped or denied this session, attempts left) has one of these in the future, the dispatcher keeps running. It logs `retrying <key> at <time>` once per change and sleeps until the earliest one. Each sleep is at most 10 minutes and never past the dispatcher lease's renewal, and a finished worker or a signal wakes it early. When the time comes the node is back on the frontier and is launched as usual. `--exit-when-idle` does not wait. With nothing pending, the idle exits are unchanged (0, or 6 when failed or denied nodes remain). `enforcer dispatch status` prints `retrying <key> at <time>` for each such node and does not count a failed node that is waiting on its retry under `needs you`.
  A stale stop file is removed at startup; `pids.json` is written atomically and removed on exit.
  Each worker gets a launch nonce (`ENFORCER_LAUNCH_NONCE`) in its environment; `pids.json` records it with the
  worker's start time. At startup an orphan from a dead dispatcher is killed only when both still match, so a stale
  file naming a reused pid (a login shell, a tmux session) kills nothing; a pid that cannot be verified is left
  running and logged. After a worker's group is killed, any process still carrying its nonce (one that left the
  group with `setsid`) is killed too, where `/proc` exists (Linux); on macOS and Windows such a process survives.
- **Merge nodes land only this graph's pull requests.** Before claiming, the dispatcher reads the PR with
  `gh pr view` and refuses (`REFUSE <key>: will not land ...`) unless it is in the node's `data.repo` (or a repo
  named with `--merge-allow owner/repo`, repeatable, or `--merge-allow-file <path>`, one per line), its head is a
  branch of that repo (not a fork), and the head is `graph/<key>` for the merge node's key or another key in this
  graph. The lander runs with the worker environment allowlist, not the dispatcher's full environment.
- Node keys and `data.repo` are validated (`^[A-Za-z0-9._-]+$`, not `.` or `..`) by every function that turns them
  into a path (`worktreeFor`, the agent MCP config path, preflight's repo check), not only by the launcher.

### What needs you: one list, and `status --json`

`enforcer dispatch status <graph>` and `--attend` build the list of what needs a person with the same function
(`attentionItems`, `src/dispatch/attention.mjs`), and every number `status` prints is the length of that list, so
the two cannot disagree. It is, in this order:

1. every open review row, answered with the actions the row lists: Graph Watch Lite's rows and the hosted service's (from
   enforcer-graph e3ffde1, in the pinned spec; a hosted server that has not yet been rolled out to it sends none) say
   which actions resolve the item as it stands, and `status` shows the row's own `title` (the question a person is asked)
   and `reason` (why it is open) with them. A row that sends no `actions` at all takes its kind's, from `REVIEW_ACTIONS`,
   which a test compares, kind by kind and action by action, with the shared `review_kind` set (enforcer-dag
   `spec/statuses.json`, pinned in `lib/api/spec.lock.json` as `dag`) and with the hosted spec. A row whose list is there
   and empty says nothing resolves it as it stands: it is counted, `actions` is `[]`, and `status` offers no command that
   the server would refuse (look in the app, or in `graphwatch inbox`);
2. every gate on the server's frontier, whatever its status (Graph Watch Lite decides a gate that is pending, ready,
   active, blocked, failed or in needs_review once its prerequisites are finished, and such a gate is on its frontier),
   answered with `decide` and the gate's options; with no readable frontier, a gate that is `active` or `ready` and
   whose prerequisite list is done is offered;
3. every `held` entry whose reason is `gate_held`: a gate whose decision held it, answered by deciding again;
4. any other `held` entry that no row above covers: held for a person, with no action here (look in the app, or in
   `graphwatch inbox`).

A step in `verifying` or `needs_review` is counted through its review row. Only when the review queue cannot be read
is a row worked out from the steps' statuses; the text says so and `--json` marks those items `local`. A failed step
nothing will retry is not something a person can answer here: `status` names it (`failed, not waiting on a retry`) and
does not count it. A `release` step is dispatched work, not a gate: the server takes a decision for type `gate` only.

`enforcer dispatch list` and the picker say a graph `needs you` from the same list on a server whose graph list carries
no work counts (Graph Watch Lite): where nothing runs and nothing is ready (the only case in which "needs you" decides
the row), the row's count is the length of `attentionItems` for that graph (its nodes, open review rows and frontier,
read for the first 50 graphs), so the picker and `status` agree. A graph whose lists cannot be read keeps the count from
its step statuses. The hosted service's list already counts its gates, the steps that need a person and its held gates:
`list` makes the one list request there, as it always did.

The lines other tools may read keep their words: `needs you: N`, `nodes: ... N needs you`, `review items (N):`,
`gates open (N):`, `gates held by a decision (N):`, `gates waiting on earlier nodes (N):` (the last waits on a node, and
is not part of `needs you`), and `held for a person (N):` for the fourth kind of item, printed only when there is one.

**An over-cap step** (`node_over_cap`) is answered by raising the cap that fired, or by splitting it. Both servers refuse
`continue` without a raised cap in the request, so the printed command carries the flag:

```
graphwatch resolve <graph> <item> continue --max-turns <n>|split --note "<why>"
```

`a|b` means pick one: `continue --max-turns <n>` (or `--max-usd <usd>` when the row says the dollar cap fired) or
`split`. `--max-turns` and `--max-usd` come to `graphwatch resolve` with Graph Watch plan work package WP0.5; until the
installed `graphwatch` has them, answer an over-cap step in the app.

**An epoch over the graph's token budget** (`graph_over_budget`, Graph Watch Lite's own; the hosted service has none) is
answered the same way: Lite refuses `continue` without a `token_budget` above the tokens the epoch has used, so the
command is `graphwatch resolve <graph> <item> continue --token-budget <n>|dismiss --note "<why>"`. `dismiss` leaves the
budget, and no agent claims until a person raises it or resets the graph. `--token-budget` is part of WP0.5 as well.

**`enforcer dispatch status <graph> --json`** prints the same figures as one JSON object (without a graph, an array of
the running dispatchers: `{graph, server, pid}`):

```json
{
  "dispatcher": { "running": false, "pid": null, "blocked_on_ci": false },
  "workers": [{ "key": "work", "minutes": 3, "route": "sonnet" }],
  "nodes": { "total": 8, "done": 1, "open": 7, "landing_blocked": 0, "needs_you": 4, "retrying": [], "failed": [] },
  "needs_you": [
    {
      "kind": "review",
      "review_kind": "node_over_cap",
      "ref": "capped",
      "item": "node_over_cap:01a2...",
      "id": "review:node_over_cap:01a2...",
      "why": "over cap: max_turns 1 exceeded: 2 turns; attempt 1 is stopped until you answer",
      "title": "\"Long step\" went over its cap. Raise the cap and let it continue, or stop here?",
      "reason": "over cap: max_turns 1 exceeded: 2 turns; attempt 1 is stopped until you answer",
      "actions": ["continue", "split"],
      "held": false,
      "local": false,
      "answer": "graphwatch resolve <graph> node_over_cap:01a2... continue --max-turns <n>|split --note \"<why>\"",
      "instead": null
    }
  ],
  "gates_waiting": [{ "key": "later", "title": "Later gate" }],
  "stranded": { "stranded": [], "orphaned": [], "quiet": [], "gate_runs": [] },
  "last_line": "dispatching g1 with 3 workers"
}
```

- `needs_you[].kind` is `review`, `gate` or `held`. `ref` is the step's key. `item` is the review item's id (the argument
  of `graphwatch resolve`), null for a gate or a held entry. `id` is the item's stable id, the one `--attend` rings once
  for. `review_kind` is the row's kind, null otherwise. `title` and `reason` are the review row's own words (the question
  a person is asked, why the item is open), null when the row sends none and for anything but a review row; `why` is the
  one line the dispatcher announces it with (the reason, else the title, else what it knows). `actions` are the words the
  server takes: a review row's actions, a gate's options (`approve`, `reject` for a gate that declares none), and none for
  a `held` entry or for a review row nothing resolves as it stands. `held` is true for a
  gate held by its decision. `local` is true for a row worked out from a status, whose `item` is null.
- `answer` is the exact command the text prints after `!`, `<why>` and `<n>` left for the person to fill in. It is null,
  and `instead` says where to answer, for a server that takes no decisions over its API.
- `nodes.needs_you` is `needs_you.length`. `workers[].minutes` is null when no time is known. `stranded` lists the steps
  `status` calls stranded (lease lapsed), orphaned (held with no dispatcher running), quiet (no log output) or gate runs,
  with the milliseconds that applies to each.

### Following it: `enforcer dispatch tail`

```
enforcer dispatch tail [<graph>] [--node <key> | --workers] [--lines N] [--no-follow] [--color] [--lite]
```

Follows what a dispatcher and its workers write, as plain lines, in a terminal or a pane. The graph is the one named, else
`GRAPH_ID`, else the project's `.enforcer/graph.json`. The server and the state directory come from the one resolver every
`dispatch` command uses (`src/where.mjs`; `enforcer where <graph>` prints the directory): `--lite`, or a `graph.json` that
names the Graph Watch Lite app's port, works with nothing exported.

| Form | What it follows |
|---|---|
| `tail <graph>` | the dispatcher's readable log, `<state>/dispatcher.log`, as it is written (`12:01:03 launch prep pid=...`) |
| `tail <graph> --node <key>` | that step's current attempt, `<state>/logs/<key>[.e<epoch>].<attempt>.jsonl` (`.log` for a landing worker). The current attempt is the file written to most recently, since a restarted dispatcher counts its attempts from 1 again. When the next attempt starts it says `-- following <key>.2.jsonl` and moves on to it. |
| `tail <graph> --workers` | the dispatcher's log and every running worker (the live ones in `pids.json`) in one stream; each worker's lines start with `[<key>] `, the dispatcher's lines have no prefix. A worker that starts is picked up from its first line, one that ends is let go after its last. |

A worker's stream is the harness's own JSON (`stream-json` for Claude Code, `--json` for Codex, and Gemini's and Grok's).
Each event is turned into the plain lines a person reads, the same for every harness: the session start, what the worker said,
one line for each tool call, each error, and how it ended. A line that is not JSON (the harness's own stderr) is shown as it is.

```
session started (claude-sonnet-4-5)
I will read the plan first, then run the tests.
> Read: /work/repo/src/a.mjs
> Bash: npm test --silent
! Bash failed: Error: 2 tests failed
> graph_report: {"graph":"g1","status":"succeeded"}
result: success, 14 turns, $0.41
```

`> <tool>: <the part of its input that says what it does>` is a tool call (a shell command, a file path, a pattern; the
rest as short JSON), clipped to one line; `! ...` is an error (a tool result flagged as one, a failed turn, an error result).
A tool's successful output is not shown. The files themselves are untouched, and hold everything.

**Redaction.** Every line goes through the redaction the files get when a worker exits (`redactText`, `src/dispatch/logs.mjs`:
the literal keys this process knows, then the patterns of `src/graph/redact.mjs`) before it is printed. That matters because a
live worker stream is redacted on disk only at its end: until then it holds whatever a tool echoed. `tail` is a process of its
own, so the literal keys it knows are the ones it can read: the server's key (`ENFORCER_API_KEY`, `GRAPH_API_KEY`), the key a
`--lite` or graph.json resolution read from the app's token file, `ENFORCER_AGENT_KEY`, the operator's saved sign-in, and the
token of each running worker's route (`endpoint.token_env`) when the variable it names is set in `tail`'s own environment too
(the dispatcher records the variable's name, never its value, in `pids.json`). Past those, a worker or agent token (`ag_...`,
`env3_...`), a bearer token, an `X-API-Key` header, a `KEY=`, `TOKEN=` or `SECRET=` assignment and a private key are caught
whatever the key is. What `tail` cannot know is a literal key that only the dispatcher holds: an `--agent` key the dispatcher
read from the OS keychain (unless it is `ag_...`-shaped or exported here as `ENFORCER_AGENT_KEY`), and a route token whose variable is not
set in the shell `tail` runs in. Such a key is hidden by the patterns only when it comes in one of their shapes (`Bearer ...`,
`KEY=...`); a bare one is shown until the worker exits and the file is redacted. Start `tail` where the dispatcher's variables
are set (the same shell, or `--lite` for the app's token) to have the same keys.

A line is shown only once its newline is there, so a key that arrives in two reads is whole when it is redacted. A private key
in plain text is hidden from its BEGIN line (which says `[redacted:pem]`) to its END line, while the lines in between look like
a key's body (base64, or the `Proc-Type` and `DEK-Info` headers of an encrypted one, up to 500 of them): a BEGIN line that is
only quoted (`grep -- '-----BEGIN ...'`, an error message) and has no END line does not hide what follows it, which is shown from
the first line that is not a key's body. Escape sequences and control characters are removed from every line, so a tool's
output cannot move the cursor, set a title or write the clipboard of the terminal it is read in.

**Waiting, and what it says.** Notes about the tail itself go to stderr as `-- ...` lines, each said once, so stdout is only
what the dispatcher and its workers wrote:

- a log that does not exist yet is waited for (`-- no log for step prep yet; waiting for it to start`), and shown from its
  first line when it appears;
- with no dispatcher running it shows what is logged, says so (`-- no dispatcher is running for g1; showing what is logged,
  and following in case one starts`), keeps following, and says when one starts and when it stops;
- a half-written last line is not shown until its newline is there;
- a stream that is rewritten in place when its worker exits (the redaction above) is not shown twice, and one that a restarted
  dispatcher replaces is read from its start.

**Options.** `--lines N` first shows the last N lines of each file (default 20; `--lines 0` shows only what comes next).
`--no-follow` shows that and exits, for a script or a test: it exits 0, or 1 when there is no log to show (a graph with no
state directory, a step with no stream). An unfinished last line is shown then only when its file has been quiet for two
seconds. `--color` colours the step names and the errors; there is no colour otherwise, and the output is the same on a
terminal and in a pipe. Ctrl-C, a terminate and a hang-up end it with exit 0 and no stack trace, and so does the reader of its
output going away (`| head`, a closed pane), at the next line it has to write, as `tail -f` does. A bad option is exit 2.

A finished stream was redacted in place when its worker exited, by the same patterns, and a pattern that ends at a quote can
take the backslash of an escaped one with it (`\"X-API-Key: <key>\"` in a tool's command). That line is then no longer JSON,
and `tail` shows its text as it is (redacted) and not as a plain line. A stream followed while its worker runs has no such
line: it is read as the worker wrote it and redacted after it has been turned into plain text.

### Headless workers: the graph tools are refused in `claude -p` (2026-10-02)

The hosted MCP server marks every write tool, the work loop included,
`_meta["anthropic/requiresUserInteraction"]` (enforcer-v3-mcp `src/tools.ts`,
`toolDefs`). Claude Code 2.1.287 refuses such a tool in `claude -p` **whatever
the allowlist says**: `--allowedTools`, `permissions.allow` in `--settings`,
`--permission-mode dontAsk` and `bypassPermissions` all end in
`MCPTool requires permission.`, and a `--permission-prompt-tool` is refused
with `MCP tool requires user interaction; not supported via
--permission-prompt-tool`. An MCP write tool WITHOUT that flag runs headless
when it is in `--allowedTools`, and is denied when it is not. So headless
workers need the server to drop the flag for `graph_next_work`,
`graph_heartbeat`, `graph_report` and `graph_remember` (the allowlist then
gates them as it does any MCP tool). Until it does, the dispatcher sees the
first denied graph tool, says `BLOCKED`, launches nothing more and exits 2
once the running workers finish. Merge nodes are unaffected (no MCP).

The MCP server can also come up `needs-auth` in a fresh `claude -p` (seen
intermittently on 2026-10-02). Such a worker never reaches the graph; it does
not spend an attempt, and three in a row stop the dispatcher.

## What a denial means to the dispatcher

The dispatcher reads the governor's decision records (from the governor log and the worker's stream-json denials) and branches on the machine `code`, not on log text:

| code | dispatcher action |
|---|---|
| `push_needs_approval_surface` | salvage: push, open the PR and land it, as the worker could not |
| `destructive_*` | never salvaged; classified `policy_denied` and left for a person. No triage model is launched |
| `graph_run_not_open` | remediation launch, with the code in the prompt |
| any other deny/ask code | logged; neither salvaged nor relaunched |

When several codes are present the order is destructive, then `graph_run_not_open`, then the push. Only when a worker left no record (an older plugin or governor) does the dispatcher fall back to the old text match on the denial message.

The governor has no loop check, so a worker that heartbeats or polls plan status while it waits on CI is never stopped for repeating itself. Loop detection belongs to the `jev-hooks` plugin.

Salvage runs only for a node whose claim card carries the `deliver-via-github-pr` skill. The card's `skills` entries are the api's attached-skill rows, `{"position", "config", "skill": {"slug", ...}}` — the slug is nested under `skill` (0.27.1; before it the dispatcher read only a flat `slug`/`key`/`name`, saw no skill on any node, and skipped every salvage).

Salvage opens the PR against the node's resolved base (see below, as the worktree step does), counting commits ahead of `origin/<base>` and passing the base to the PR create step.

### The start-from ref per repo (`bases`, `repo-bases.json`)

A repo may not work off origin's default branch (`enforcer-v3-portal` works off `staging`). The dispatcher resolves a node's base in this order and never guesses past it:

1. the node's `data.base`;
2. the graph's `node_defaults.bases`, e.g. `{"bases": {"enforcer-v3-portal": "staging"}}` (keyed by `data.repo`);
3. the registry `~/.config/enforcer/dispatch/repo-bases.json` (or `$ENFORCER_CONFIG_HOME/dispatch/repo-bases.json`, or `--repo-bases FILE`), e.g. `{"enforcer-v3-portal": "staging"}`;
4. origin's default branch (`origin/HEAD`).

The worktree, the commits-ahead count and the PR base all use the resolved base, and the launch line logs `base=<ref>`. A declared base (steps 1 to 3) that does not exist on origin is refused with `refuse <key>: base origin/<b> (from <source>) does not exist on origin`; the node is not launched.

### Branch, worktree name and concurrency

- The worker checks out the claim card's `branch` (`node.branch`, or `data.branch`) when it is a safe ref; otherwise `graph/<key>`.
- The worktree directory is `<repo>-<plan code>-<node key>` under the repo root; the plan code is the graph id's first 8 characters, so two graphs with the same node key never share a directory.
- The directory is per node, not per epoch. It is reused only while it is on the branch this launch wants (a retry in the same epoch). After a graph reset the branch changes (`graph/<code>/<key>/e<epoch>`): a clean worktree left on the earlier epoch's branch is removed and added afresh off the base (that branch and its commits are kept; the launch note says `replaced the worktree left on <branch>`), and one with uncommitted changes is refused, once per node, until a person lands or cleans it.
- `git worktree add` and branch creation in one repo run under a lock file (`graph-dispatch-worktree.lock` in the repo's git dir), so several dispatchers can share a repo. A lock older than 120 s is taken over. A stale branch with no commits ahead of its base is recreated, not fatal.

### Flags the server sets

- **needs_person**: when a node's attempts are spent ("left for a person"), the dispatcher completes the run `failed` with `data.needs_person: true` and the reason in `data.reason` (best effort: a run the worker already closed may refuse it). The same complete carries `data.stop` (`why`, `summary` of at most 300 characters, `tried`, `needs`, `options`, `suggested_who`). A `dispatcher_note` observation (`kind: summary`, `source: dispatcher_note`) carries the same record. The needs_person email is unchanged. A private node (`private` or `data.private`) still gets `data.stop` on that complete and does not get the observation, because posting one may send the body to the judgment model. An open question is copied the same way; the question email stays the server's.
- **Heartbeat states**: the dispatcher heartbeats the runs it holds itself (merge landers) and acts on the answer's state; for an agent worker, which heartbeats its own run through the plugin hooks, it acts on the state those hooks saw (below). The state is read from `data.state` (the hosted service and Graph Watch Lite), a top-level `state`, or the older top-level `over_cap` (a reason, which Lite also sends beside `data.state`). `cancel_requested` wins over `over_cap`.
  - `ok`, or a state it does not know: carry on.
  - `over_cap`: stop the worker (SIGTERM to its group, SIGKILL after a 30 s grace; logged `over cap: <key>`), spend no attempt, report nothing (the run is held for a person), and do not relaunch the node this session. A claim card carrying `over_cap` is not launched at all.
  - `cancel_requested`: stop the worker and report the run `cancelled` with the error `stopped`, and do not relaunch the node this session. Both servers give a node so reported back as `ready` (enforcer-dag rule 3; Graph Watch Lite's rule 6), whether or not the run was asked to stop. A hosted service from before that rule cancels the node.
  - `reclaimed` or `finished`: stop the worker and report nothing: the run is not ours (another run owns the node, or the run has already ended). No attempt is spent.
  - A worker already being stopped is not heartbeated or stopped again. A lander that still exits 0 by itself while being stopped for `over_cap` or `cancel_requested` is reported as it finished (`succeeded`); one stopped for `reclaimed` or `finished` is never reported. A dispatcher shut down meanwhile reports such a run by the heartbeat's answer, not as an orphan.
  - **Agent workers.** Each agent launch gets `ENFORCER_DISPATCH_RUN_STATE`, a file in the dispatcher's state dir (`run-state-<key>.json`, cleared before every launch). The worker's own hooks write it: the run id at the claim, and the state of every heartbeat answer (the PostToolUse heartbeat, the ticker during a long Bash call, a `graph_heartbeat` the model makes itself; a 404 or 409 is `reclaimed`); a `graph_report` leaves `run-state-<key>.json.reported` beside it. The dispatcher reads the file on every pass and acts as above: `over_cap` stops the worker's process group, spends no attempt, reports nothing, holds the node for the session and posts the `data.stop` note; `cancel_requested` stops it and reports the run `cancelled` with the error `stopped` exactly once, and not at all when the worker reported the run itself; `reclaimed` and `finished` stop it and report nothing. A worker that already exited on its own is settled by the same state rather than failed as an orphan, and a `reclaimed` or `finished` after the worker's own report is that report closing the run, so the worker is left to finish.
  - Why a file: the hooks are the only party that sees the server's answer, and a second heartbeat from the dispatcher would extend the lease on the worker's behalf (a worker that stopped heartbeating must lose its lease); polling the run would cost a request per worker per pass, and a heartbeat's answer is where both servers say `over_cap`. The file costs no request, works the same against the hosted service and Graph Watch Lite, and does not depend on the harness's session id. The stop comes at the worker's next heartbeat, at most a third of the lease after the state changes (the hooks beat at lease/3, and the ticker keeps beating through a long Bash call).
  - **Live usage, for the spending caps.** The graph holds a run's reported `usage.turns` and `usage.cost_usd` against the graph's `node_caps {max_turns, max_usd}` (hosted `internal/runs/over_cap.go`, Graph Watch Lite rule 16) and answers `over_cap` once one is passed, so the totals have to reach it while the worker runs. For a claude worker the dispatcher reads them from the worker's `--output-format stream-json` output (`src/dispatch/live-usage.mjs`, a reader that only reads what the stream gained) and posts them as a heartbeat with `usage` on the run, as the run's claimant (the worker's credential), whenever the stream shows a new turn and at least `usageEvery` seconds (default 5) have passed since the last post; a pass of the main loop posts too. A heartbeat is the one call that both stores a running total and answers `over_cap` in the same reply on both servers, and it is sent only after a new turn, so it never keeps the lease of a worker that has stopped working. Its `over_cap` stops the worker as above (logged `heartbeat <key>: over_cap (live usage run=<id> turns=<n> cost_usd=<x>)`), and `cancel_requested` as well; `reclaimed` and `finished` are left to the hooks. A failed post is said once per worker and never stops it. The body, in both servers' field names: `model` (the model that answered), `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, `turns`, `cost_usd`, `source` (`reported`, or `estimated` when the output count is estimated from the characters written because the stream's per-message figure is a streaming placeholder). Tokens and `cost_usd` are everything the worker spent on the step: in a session launched for it, the whole session from the launch, including the first model request before the claim (the cold cache write of the system prompt, often most of a short step's bill); in a resumed (`--warm`) session, from this step's prompt, so an earlier step's work in that session is not counted again. Turns are the model responses after the claim card came back, each counted once (Claude Code writes one stream line per content block), so the claiming response never eats a step's `max_turns`; a second claim in the same stream starts again (its spend from the previous run's report, its turns from its claim). `cost_usd` prices each response at its own model's list price (the governor's table, `lib/governor/core/policy.mjs` `messageUsd`): an estimate, not a bill, and absent on an endpoint route (a self-hosted model has no price). The worker's own heartbeat hook sends the same body, counted the same way from the transcript (`transcriptUsage`, `UsageTally`, `src/graph/hooks/common.mjs`: spend from the last prompt sent at or before the claim, turns from the claim), and so does its `graph_report`; after the worker exits the dispatcher posts the stream's final total to `POST .../runs/{r}/usage` (overwrite), which adds the turns after the report and covers a worker stopped over its cap.
  - Turn counts differ from Claude Code's `num_turns` (the `result` line): that counts the whole session, the claim and any earlier node of a warm session included; the run's count starts at its claim.
  - **Workers that run no hooks.** A harness that runs none of the plugin's hooks (gemini; codex on an endpoint route; the adapter's `hookless(route)`) writes no file, so for exactly those workers the dispatcher reads the run itself, with plain GETs: `GET /graphs/{g}/nodes/{n}/runs` (the run's status) and, while the run is `running`, `GET /graphs/{g}/review?kind=node_over_cap&node_id={n}` (an open node_over_cap item whose `over_cap.run_id` is the run, with its `reason`). Both servers serve both reads the same way. They are reads: the lease lives on the node and only the claim and the run's own heartbeats extend it (enforcer-graph `internal/runs/heartbeat.go`, Graph Watch Lite `work.Heartbeat`), so a worker that stops heartbeating still loses its lease. The dispatcher never heartbeats for it. One read every third of the node's lease (`lease_seconds`, else 300 s), never more often than every 15 s per worker; a failed read is logged (`run read <key> failed`) and tried again at the next interval.
    - Which run: the worker claims its own run, so the dispatcher takes the run id from the worker's own stream (the `graph_next_work` claim card's `run.run_id`, as it does for the `done` line). Before the card is in the stream it takes the node's only `running` run that opened at or after the worker's launch (5 s of clock difference allowed). If there is none, or more than one, it does nothing. Once matched, it reads that run id from then on. A run of another node (the worker claimed something else) is never found, so nothing is done.
    - What it does is the same as for the run-state file. Run `abandoned` is `reclaimed`. Any other ended status (`succeeded`, `failed`, `cancelled`) is `finished`. A `running` run with an open over_cap item is `over_cap`, with the item's reason (`heartbeat <key>: over_cap (read from run <id>; gemini runs no hooks)`). A `cancel_requested: true` on the run row would be `cancel_requested`. `reclaimed` and `finished` are acted on only when two reads in a row say so and the worker's stream has no `graph_report` call, so the worker's own report is never taken for a run that ended under it (a codex worker that reported is left to exit, and the dispatcher still lands its work).
    - Limits. Neither server shows a cancel request in a read today: the hosted run row and Lite's run view do not carry `cancel_requested`, and only a heartbeat answers it. A hookless worker therefore learns of a cancel only through a `graph_heartbeat` the model makes itself, or when the node is cancelled and its run ends (`finished`). `over_cap` is marked only when usage reaches the server (a heartbeat with usage, a completion, the codex usage post after exit), so a hookless worker running without heartbeats is rarely marked over its cap while it runs. Its per-node turn cap (`--max-turns`, counted from the stream) still stops it.
  - The hooks tell the model what each state means: `over_cap` reads that the run is over its cap (with the server's reason when it gives one) and to stop without reporting or claiming another node, since the run is held until a person raises the cap.
- **Rejudge**: a verdict that a server rejudge (`rejudged`) flipped to verified is accepted: no relaunch.
- **Warm retry**: a remediation launch of a claude node whose previous session reported cleanly resumes it (`--resume <session>`, logged `mode=warm --resume`) instead of starting cold.

### Pruning worktrees safely

The pruning logic (`src/dispatch/prune.mjs`; the old `graph-dispatch prune` command went with the Python dispatcher and has no CLI front end yet) looks at every `<repo>-<plan code>-<key>` (or older `<repo>-<key>`) worktree (branch `graph/<key>`) under the repo root. It removes one only when (a) its tree is clean and (b) its branch head is an ancestor of origin's default branch (or the repo's registered base), or its PR is MERGED (`gh`). Everything else is kept and listed under `Review N branches` with the reason: `uncommitted changes`, `unmerged commits` or `open PR`. Without `--yes` it is a dry run and prints `would remove ...`.

### Per-repo worktree setup (`.worktreeinclude`, `.worktreeshare`)

A fresh worktree has no `.env` and no `node_modules`. When the dispatcher creates or reuses a worktree it reads two optional files at the root of the main checkout (`<repo-root>/<data.repo>/`), applies them and logs `worktree-setup <key>: copied N, linked M` (with a `; skip <path> (reason)` note for each entry it passed over). Both files list one path per line; blank lines and `#` comments are ignored.

- `.worktreeinclude`: files to COPY from the main checkout, e.g. `.env`, `.vscode/settings.json`. Only existing, gitignored files inside the repo are copied. A path git tracks is never copied (the worktree already has it), and a missing path is skipped.
- `.worktreeshare`: directories to SYMLINK from the main checkout, e.g. `node_modules`, `.cache`, or a sibling such as `../protos`. A sibling (`../x`) is linked only when the worktree sits beside the checkout.

An entry already present in the worktree is left alone, so a re-claimed node is not touched twice. `--dry-run` logs the counts without copying or linking.

## Which plugin workers run

Workers run the dispatcher's checkout; humans run the installed release. Each worker launch passes `--plugin-dir <this checkout>` and a per-launch `--settings '{"enabledPlugins":{"enforcer@instruxi":false}}'`, so the user-scope install is off for that child process only and exactly one copy of the hooks and MCP server runs. A governor fix merged to main reaches workers at the next dispatch, with no release. `enforcer dispatch` preflight prints a `worker-plugin` line with the root and version workers will run. Started through the `enforcer` PATH shim an older release wrote for Grok and Codex (removed by `enforcer harness uninstall <grok|codex>`), the command runs a runtime copy under `~/.config/enforcer/<harness>/` that Claude Code cannot load as `enforcer`; `enforcer dispatch` then hands off to the installed Claude Code plugin's own `bin/enforcer` and says so on stderr, and with no Claude Code plugin installed the `worker-plugin` line fails. The governor hooks are never disabled: the checkout supplies them. If a Claude Code version ignores the settings override for plugins, the child loads both copies; `CLAUDE_PLUGIN_ROOT` still points at the checkout.

## Preflight's `skills` line: a delivery skill on every node with a repo

A worker delivers a node only the way the skills on its claim card say (agents/graph-worker.md §4): with none it commits nothing outside its worktree, pushes nothing and opens no pull request. So `enforcer dispatch` preflight ends with a `skills` line (enforcer-graph docs/SKILL_SOURCE_CONTRACT.md §7), and a failure stops the start like any other line: nothing is launched, and `dispatch watch` backs the graph off.

1. **Skill source.** When the graph has one (`enforcer skills source set <graph> --repo owner/name [--ref x] [--path skills] [--include a,b]`: the server reads every `<path>/<slug>/SKILL.md` of a public GitHub repo at that ref and puts those skills first on each card), preflight syncs it (`POST /graphs/{g}/skill-source/sync`). A sync the server refuses fails the line with its code, e.g. `skill source o/r did not sync: skill_source_ref_not_found: ...` (cards keep the last good commit). A sync that found the same commit, or was skipped because the last one was under 60 s ago, is success: `skills: ok (3 from instruxi-io/enforcer-graph-skills@1a2b3c4)`. A graph with no source prints `ok (no skill source)`, and so does a server without the skill-source routes.
2. **Delivery skill.** For each frontier node of a dispatched type (`--types`) with `data.repo` (a merge node naming a PR is landed by the dispatcher and is skipped), preflight reads the node's resolved skills (`GET /graphs/{g}/nodes/{id}/skills`). Unless one of them has `provides: [delivery]` in its metadata, or is the legacy slug `deliver-via-github-pr`, the line fails `no delivery skill: <up to 5 keys> (+N more)`. A node with no `data.repo` needs none. At most the first 20 such nodes are read; the line then ends `checked the first 20 of N frontier nodes with data.repo`.
3. **Commands.** For each `requires` entry of those skills, the first word must be an executable file in a directory on this host's `PATH` (walked by preflight, no shell), else `skill <slug> requires <cmd> (not on this host's PATH)`. `enforcer` always counts as present: the dispatcher is `enforcer` even when it runs as `node .../bin/enforcer` with no `enforcer` on its own `PATH`, and workers get the plugin's `bin` on theirs. A skill names commands (`enforcer land <pr>`), never a path into the plugin cache.

## Preflight's `ci-secrets` and `setup-nodes` lines

Both follow the `repos` line and read the same plan nodes. They exist because a person-run setup node once created two repos but set only one of the two secrets their CI reads on a pull request: preflight passed, two workers finished their code, and neither PR could merge.

1. **`ci-secrets`.** For each `data.repo` with a checkout at `<repo-root>/<repo>`, preflight reads every `*.yml` and `*.yaml` in `.github/workflows` (no directory: nothing to check). Only a file whose text contains `pull_request` counts; from it every name matching `secrets.NAME` (`/\bsecrets\.([A-Z][A-Z0-9_]*)/`) is collected, `GITHUB_TOKEN` dropped. A repo with no such names is skipped. Otherwise preflight runs `gh secret list --json name` in the checkout; a non-zero exit means you cannot list secrets there, and the repo is noted as unreadable rather than failed. It also runs `gh api repos/{owner}/{repo}/actions/organization-secrets --jq '.secrets[].name'`; when that exits 0, organization secrets satisfy the workflow too (a failure is ignored). A name in neither list is missing, and the line fails `missing: <repo>: A, B; <repo2>: C; set them with gh secret set, or pass --allow-missing-ci-secrets`. Otherwise it reads `ok (<n> repo(s) checked)`, with ` ; could not list secrets for: <repos>` appended when any repo was unreadable. `--allow-missing-ci-secrets` (on `enforcer dispatch preflight` and `enforcer dispatch run`) turns a missing result into ok, the line prefixed `warning (--allow-missing-ci-secrets): `.
2. **`setup-nodes`.** Never fails. It lists the keys of nodes whose type is `human`, whose status is not `done`, and whose `data.acceptance` is missing or empty: `warning: no acceptance line on: <up to 5 keys> (+N more); nothing checks that a person's setup step was done`, or `ok` when there are none. Give such a node an acceptance line (`gh secret list --json name` prints "NAME") so its report is checked.

## Gemini workers (`--harness gemini`, experimental)

`--harness gemini --experimental` launches `gemini -p <prompt> -o stream-json --approval-mode yolo [-m <model>]` (Gemini CLI 0.38; `GEMINI_BIN` or `args.gemini` overrides the binary). `-m` is passed only for a model starting `gemini` or `auto`. The NDJSON stream (`init`, `message` deltas, `tool_use`, `tool_result`, `result{stats}`) is read by `geminiEvents` in `src/dispatch/harness/gemini.mjs` (the gemini adapter), written from the recorded run in `test/fixtures/gemini-stream.jsonl`: a run of assistant deltas is one turn, each `tool_use` one more, and `run_shell_command` is reported as `Bash`. Usage comes from `result.stats` (`input_tokens`, `output_tokens`, `cached`).

The graph MCP server is wired with `enforcer harness install gemini`, which prints `gemini mcp add --scope user --transport http --trust enforcer "$ENFORCER_BASE_URL/mcp" -H "X-API-Key: $ENFORCER_API_KEY"` (there is no runtime copy to migrate). The gaps:

- **No hooks.** Gemini cannot load the plugin's Claude Code hooks, so a gemini worker gets no governor checks (path denials, piped-installer refusal), no evidence capture, no automatic heartbeat every 10th call and no report gating. Its evidence must be passed in `graph_report` by hand, and the judge sees only that.
- **No per-launch MCP config.** `--mcp-config`/`--strict-mcp-config` and `--agent` credentials have no gemini equivalent: the worker uses the user-scope `enforcer` server and that key.
- **No `--max-turns`, `--max-budget-usd`, `--allowedTools`, session resume or `--name`.** The dispatcher still counts turns from the stream and stops a worker past the cap; `--approval-mode yolo` approves every tool.
- **Auth is the user's.** The CLI needs a working sign-in (`GEMINI_API_KEY` in `~/.gemini/.env` with `selectedType: gemini-api-key`, or Vertex AI); the personal Code Assist OAuth tier is refused by Google (`IneligibleTierError`).

## Codex workers (`--harness codex` or a codex route, experimental)

Everything that differs per harness lives in one adapter per harness, `src/dispatch/harness/<claude|codex|grok|gemini>.mjs` (the shape is documented in `harness/index.mjs`: capabilities, endpoint APIs, argv, environment, per-worker files, prompt rules, stream parser, preflight checks, sweep). A codex worker is launched as

```
codex exec --json --sandbox workspace-write -c sandbox_workspace_write.network_access=true [--model <model>] <prompt>
```

with **stdin closed** (`/dev/null`; every worker gets that, see `WORKER_STDIO` in `launch.mjs`): `codex exec` with an open stdin blocks on "Reading additional input from stdin..." and never starts. The sandbox is always `workspace-write`; the dispatcher never passes `danger-full-access` or `--dangerously-bypass-approvals-and-sandbox`, and there is no fallback to either.

**On a route with an endpoint** (`api: openai`, docs/graph/ROUTES.md section 4) the worker gets a CODEX_HOME of its own, `<state-dir>/codex-<node-key>/` (mode 0700), holding:

- `config.toml` (0600): the route's model, an OpenAI-compatible provider (`base_url = <url>/v1`, `wire_api = "responses"`, `env_key = "ENFORCER_ROUTE_TOKEN"`), `model_reasoning_effort = "medium"`, no update check, no analytics, file-only credential stores (so no keyring login or MCP OAuth token of the operator's is picked up), the `enforcer` MCP server with `env_http_headers = { "X-API-Key" = "ENFORCER_API_KEY" }` and `default_tools_approval_mode = "approve"`, and the `[otel]` export to governance;
- `AGENTS.md` (0600): the graph-worker instructions (`agents/graph-worker.md` without its Claude Code frontmatter), which Codex reads from CODEX_HOME as global instructions.

The directory is removed when the worker exits, on dispatcher shutdown, and at dispatcher start. Neither the route's token nor the worker's credential is in the file or in argv: the route token is in the worker's environment as `ENFORCER_ROUTE_TOKEN` (`none` when the route names no `token_env`) and the credential as `ENFORCER_API_KEY` (the minted worker token, or the `--agent` key); `OPENAI_API_KEY` is set to `none` and the operator's `OPENAI_BASE_URL`, `CODEX_HOME` and `CODEX_API_KEY` are never passed. Codex warns `Model metadata for <model> not found. Defaulting to fallback metadata` for a self-hosted model; it is harmless and left alone (Codex 0.164 has `model_context_window` and a `model_catalog_json` file for this, but the route table carries no context window and the catalog's format is not pinned here).

**Telemetry.** The `[otel]` block is the codex telemetry adapter's own (`applyOtel` in `lib/governor/adapters/codex/telemetry.mjs`: full signal paths, protocol `binary`, the `X-API-Key` header written literally because Codex does not expand variables there, `trace_exporter = "none"`, prompt and response logging forced off), with this machine's telemetry-only ingest key for harness `codex` (`ensureIngestKey`, `src/ingest-key.mjs`). That key is the only secret in the file, and it can only write telemetry. When `codexTelemetry` is off in the governor config, or no key can be had within 8 s (signed out, agent disabled, Enforcer unreachable), the worker launches without telemetry and the dispatcher says why once: `codex workers run without telemetry: <reason>`. Telemetry never fails a worker.

**Without an endpoint** nothing is written: the worker runs on the operator's CODEX_HOME (its ChatGPT login, its installed plugin and hooks, its own `[otel]`), with the enforcer server given on the command line (`-c mcp_servers.enforcer={url=..., default_tools_approval_mode="approve", env_http_headers={"X-API-Key"="ENFORCER_API_KEY"}}`). A per-worker CODEX_HOME there would need the operator's `auth.json`, whose refresh token rotates: a copy would sign the operator out, as with Claude's.

**The graph tools** are the `enforcer` server's tools under Codex; with the worker's credential in `ENFORCER_API_KEY` the server answers as the worker's agent. The stream parser (`codexEvents`) names an MCP call `mcp__<server>__<tool>`, so a codex worker's `graph_next_work` and `graph_report` give the dispatcher its run id and its report exactly as Claude Code's do. Without a worker credential (no `--agent`, no `ENFORCER_WORKER_AGENT_ID`) an endpoint worker has no way to sign in to the server (its CODEX_HOME holds no OAuth token): run codex routes with `--agent`.

**What the dispatcher still does for Codex.** The sandbox keeps a linked worktree's git metadata read-only, so a codex worker only edits and checks, then reports; the dispatcher commits its worktree, pushes, opens the PR and lands it, then posts the runner records (`codex-land.mjs`). The worker's prompt says so (`codexGitRules`). On an endpoint route Codex runs none of the plugin's hooks (its CODEX_HOME has no plugin installed): no governor check, no automatic heartbeat, no report gating; its evidence is what it passes in `graph_report` plus the dispatcher's runner records. No session resume (`HARNESS_CAPS.codex.resume` is false) and no `--max-turns`; the dispatcher counts turns from the stream.

**The done line** for a codex worker adds `input=` and `reasoning=` to the usual `cache_read=` (Codex's `cached_input_tokens`) and `output=`, summed over the run's `turn.completed` events; a `turn.failed` ends as result `error_turn_failed` with its message.

**Run usage.** A codex worker completes its run through MCP before it exits, without usage. After it exits the dispatcher posts the run's totals from the stream to `POST /graphs/{g}/nodes/{n}/runs/{r}/usage` (overwrite), as the run's claimant: the worker's own credential (the minted worker token, the agent key, or the operator's sign-in, whichever the worker ran on), before a minted token is revoked. The body is in graph's convention, where `input_tokens` excludes cache reads and writes: `input_tokens = input - cached_input - cache_write_input` (floor 0), `cache_read_input_tokens = cached_input`, `cache_creation_input_tokens = cache_write_input` or 0, `output_tokens = output` (reasoning is inside it), `turns`, the route's `model`, `source: "reported"`, no `cost_usd`. A stream without usage posts nothing. The log says `usage <key>: recorded ...` or why it skipped; a graph server without the route (405, or a 404 that is not `graph|node|run_not_found`) is said once per dispatcher, and no usage error ever fails the node. Harnesses opt in through the adapter's `usageAfterExit`; claude's reports the stream's final total, with `turns` and `cost_usd` (see "Live usage" above). Codex's `--json` stream gives cumulative token counts per `turn.completed` and no cost, so a codex run has no `cost_usd` and its `turns` arrive only after it exits: a codex worker's `max_turns` cap is not seen by the graph while it runs, and `max_usd` never is. Gemini's stream gives `result.stats` tokens at the end only and Grok's its `total_cost_usd` at the end only; neither posts usage, so neither cap fires for them while they run. The per-node `--max-turns` the dispatcher counts from every harness's stream still stops them.

**The sandbox needs a host fix on Ubuntu 24.04.** Codex's Linux sandbox is bubblewrap with a new user and network namespace. Ubuntu restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns = 1`), and without an AppArmor profile that grants `/usr/bin/bwrap` the `userns` permission every sandboxed command fails with `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`. The fix (measured on the DGX Spark, 2026-11-10; with it `workspace-write` writes in the worktree and still denies writes outside it with `Read-only file system`) is a profile such as this, as `/etc/apparmor.d/bwrap`, loaded with `sudo apparmor_parser -r /etc/apparmor.d/bwrap`:

```
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
```

(Some Ubuntu releases ship `/etc/apparmor.d/bwrap-userns-restrict`, which does the same.) Codex also refuses to create its helper binaries when CODEX_HOME is under `/tmp`; the dispatcher's state dir is under `~/.config/enforcer`, which is fine.

**Preflight.** `enforcer dispatch` checks every harness the run can launch (`--harness`, each route's harness, each `route:<harness>` fallback). For codex it prints two lines and fails the start (exit 2, nothing claimed) when either fails:

- `codex: <bin>: codex-cli <version>` from `codex --version` (`--codex` or `CODEX_BIN` names the binary);
- `codex-sandbox: ...` from the cheapest probe that fails the way Codex does: `bwrap --unshare-user --unshare-net --ro-bind / / -- /bin/true` (`/usr/bin/bwrap` first, the path the AppArmor profiles attach to). Exit 0 passes; a failure prints bwrap's own error and the fix above. With no bwrap at all it fails only where `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` is 1. Not on Linux, it is not probed. The route's `/v1/models` probe (the `route` lines) still says whether the endpoint serves the model.

## Worker rules (`--worker-rules on|off`)

`enforcer dispatch run <graph> --worker-rules on|off` sets `ENFORCER_GOVERNOR_RULES` for every worker, which turns the governor's headless worker rules (push, pull request and land shapes, protected paths) on or off for that process tree without touching the machine-wide file. The default is `off`, because the governor reports data first and decisioning is on only when configured. The default lives in one constant, `DEFAULT_WORKER_RULES` in `src/dispatch/launch.mjs`. `on` always applies. `off` applies only when the user's own `config.json` sets `allowEnvOff: true` (`enforcer governor set allowEnvOff true`); without it the governor ignores the environment `off`, says so once per process on stderr, and the workers follow `config.json`. An organisation policy of `on` still beats `off`. Preflight prints a `worker-rules` line stating the mode, for example `workers run with the worker rules OFF (pass --worker-rules on to enforce them)`.

## Only the nodes assigned to you (`--for me|mine`)

`enforcer dispatch <graph> --for mine` asks the frontier for `?for=mine`, so the dispatcher launches only nodes assigned to its caller's account or one of its groups (`--for me` also takes unassigned nodes). Advisory assignment (`assignment_mode` `advisory`, the default) only narrows that filter: the server still lets the caller claim any node it can edit, so `--for` is the dispatcher choosing what to take. `assignment_mode` `required` is enforced. Only the assignee account, or a member of the assignee group, can claim; anyone else gets 409 `node_reserved` on the named claim and on StartRun. The dispatcher treats that 409 as a skip: logged once, no attempt, not a claim error. A node read that already says `claim_block: node_reserved`, or `required` with `viewer_can_claim: false`, is skipped the same way before a worker is launched. With `--for`, a lapsed node is re-claimed only when the frontier lists it (the frontier lists reclaimable nodes itself), never from the full node list, so a lapsed node assigned to someone else is left alone. Assign a node with `PATCH /graphs/{g}/nodes/{n}` `assignee_account_id`, `assignee_group_slug` and `assignment_mode`. With `--agent`, "you" is the agent's service account.

## A dispatcher on every graph that wants you (`enforcer dispatch watch`)

A dispatcher works one graph and exits when it goes idle. `enforcer dispatch watch` is the long-running part: it reads the work lobby (`GET /work?kind=work[&for=]`, every graph that advertises open seats to the caller through its `recruiting` config) and, for each graph with `workers_wanted > 0`, `claim` in `my_can` and no live dispatcher, runs `enforcer dispatch <graph>` with the flags it was given (the same preflight and detached start). When that dispatcher exits because its graph went idle, the next lobby read starts it again once demand returns. It never claims, launches or reports anything itself, and holds no lease: each dispatcher still holds its graph's.

```bash
ENFORCER_AGENT_KEY=... enforcer dispatch watch --agent dgx-worker --for mine --max-graphs 2 --workers 3 --repo-root ~/apps
```

- **Wake-ups.** It holds `GET /work/stream` (SSE) open and re-reads the lobby on any frame, and re-reads it every `--poll` seconds anyway (default 30, minimum 10, the contract's floor), because a lapsing lease opens a seat without writing anything the stream could carry. The stream reconnects with backoff; the poll does not depend on it.
- **A graph shows up** when its admin sets `PUT /graphs/{g}/recruiting` with an audience that includes the caller, and the caller can see the graph. Being in the audience only advertises: claiming needs editor, so share the graph with the agent as editor. A row the caller cannot claim is logged `cannot claim: share the graph with it as editor` and skipped.
- **One per graph, whoever started it.** A dispatcher a person started (or an earlier watcher) counts as running; `--max-graphs` (default 2) caps how many it runs at once.
- **Backoff.** A start that fails (preflight, including its `skills` line, or routes) launches no worker, and it and a dispatcher that exits within 5 minutes of its start (auth, `BLOCKED`, a lease held on another host) put the graph on a backoff that doubles from 60 s to 30 min; one that lived longer clears it. A start that finds a dispatcher already running is looked at again after 60 s.
- **Nodes left for a person.** A dispatcher that exits 6 (`nothing runnable or running; exiting 6: failed or denied nodes remain: <keys>`, the last line of its `dispatcher.log`) parks its graph: watch logs `not starting it again until the graph changes` and does not start it, however long ago it exited, even though the lobby still advertises those nodes. At that exit watch takes the graph's fingerprint, a hash of the graph's `epoch` and `updated_at`, its skill source commit, every node's `(id, status, updated_at)` except the `dispatcher-lease` node, and the resolved skills (slug, version, id, source commit) of up to 20 of the nodes it left. While the lobby offers the graph, each pass takes the fingerprint again and starts the graph only when it differs: a node reset, edited or cancelled, a node added, a skill attached, a graph reset, or a skill source synced to a new commit (after pushing a fix to the skills repo, run `enforcer skills source sync <graph>`). A fingerprint that cannot be read leaves the graph parked and is logged. Parked graphs and their fingerprints are kept in `watch.json` (`parked`) and read back when the watcher starts, so a restart does not relaunch them. Before this, watch restarted such a graph at once when its dispatcher had lived 5 minutes: on 2026-11-10 a graph whose nodes had no delivery skill was relaunched four times (8 failed runs).
- **Unparking by hand.** `enforcer dispatch unpark <graph-id>` leaves `<state>/UNPARK`; the watcher's next pass releases the graph, removes the file and logs `unparked by hand`. Use it when the cause was fixed where the fingerprint cannot see it (a command installed on the host, a token's permissions).
- **Stopping.** SIGTERM stops the watcher. Under systemd the stop signal reaches the dispatchers too (they share the unit's control group), and each stops as on its own SIGTERM: it stops its workers and gives their steps back (also on a server without the stop route, where the report alone does it). Keep the default `KillMode=control-group` (`mixed` signals only the watcher and SIGKILLs the dispatchers at the timeout, so their runs are left to lapse) and a `TimeoutStopSec` above the time a stop-now can take: up to 10 s for each worker that will not die on SIGTERM, one after another (3 workers: 30 s), plus the calls to the server (60 s covers the default 3 workers).
- **Status.** `enforcer dispatch status` (no graph) prints a `watch:` line from `<config home>/dispatch/watch.json` (`watch@<host>-<port>.json` for another server than the hosted one): pid, last lobby read and error, the graphs it is dispatching, the ones backing off and the ones parked waiting for a change. `--once` does one pass and exits; `--dry-run` says what it would start.

A systemd user unit, with the agent key in a 0600 environment file, is in [dispatch-watch.service.example](dispatch-watch.service.example). Run `loginctl enable-linger <user>` once so it survives logout.

## Running workers on an agent credential (`--agent`)

`enforcer dispatch run <graph> --agent <name>` runs every worker on a Tier 2 agent credential (issued with `agent_credential_issue`) instead of your browser sign-in, which stops refreshing during long unattended plans. The key is read from `ENFORCER_AGENT_KEY`, else the OS keychain (macOS `security` service `enforcer-agent`, account `<name>`; Linux `secret-tool` with `service enforcer-agent account <name>`); it is never taken from argv. Workers receive it as their only credential (`GRAPH_API_KEY`), run with `ENFORCER_HOME` pointing at an empty per-run directory under the state dir (mode 0700, removed on exit) so the shared sign-in file is not visible to them, and `GOVERNOR_HOME` pointing at that agent's own governor record (`~/.config/enforcer/governor/agents/<id>`, mode 0700, kept across runs, your `config.json` copied in at each launch) so their receipts ship under the agent credential only and never mix with your own sessions' receipts, runs are attributed to the agent, and you are the steward. Preflight prints an `identity` line saying which identity workers will use. Without `--agent`, a plan estimated over 2 hours (30 minutes per unfinished node, or `data.estimate_minutes`, divided by `--workers`) is refused unless you pass `--allow-browser-signin`.

Claude Code prefers a stored `/mcp` OAuth sign-in for the plugin's MCP server over its header helper, so the environment alone cannot make that server speak as the agent. With `--agent`, each claude worker therefore gets its own MCP connection: the dispatcher writes `<state-dir>/mcp-<node-key>.json` (mode 0600) holding a server named `enforcer` with the agent key as its `X-API-Key` header, and launches the worker with `--mcp-config <file> --strict-mcp-config`, which leaves the stored sign-in and every other MCP server out. The key is never in argv, it is redacted from worker streams and `dispatcher.jsonl`, and the file is removed when the worker exits and on dispatcher shutdown. Without `--agent` nothing changes.

## Secret hygiene and what a worker can read

- The agent key stays in the dispatcher. When `ENFORCER_WORKER_AGENT_ID` is set, each worker gets a minted one-day token (scopes `graph:read`, `graph:write`) as `GRAPH_API_KEY` and `ENFORCER_API_KEY`, and in its MCP config. When it is not set, the agent key is the only credential there is and is passed to workers as before: the trust boundary is that a worker, its Bash tool and any test it runs can print it. Set the variable to avoid that.
- On start the dispatcher removes every stale `mcp-*.json` and `codex-*/` (a codex worker's CODEX_HOME), redacts every existing `logs/*.jsonl`, and sets the state dir to 0700 and `pids.json` to 0600. Redaction also removes any bare `ag_` or `env3_` token.
- A worker's environment is an explicit list: `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`, `LOGNAME`, `LC_ALL`, `LC_CTYPE`, `LC_MESSAGES`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `OTEL_RESOURCE_ATTRIBUTES` (merged with the launch's own, see "Telemetry names its node"), the plugin and graph variables, and `GH_TOKEN` only from `ENFORCER_WORKER_GH_TOKEN`. No `CLAUDE_*` or `LC_*` prefix passes.
- A worker keeps the operator's `HOME`, so `gh`, `git` and `ssh` credentials there are reachable. A per-worker `HOME` was considered and not done: copying Claude's single-use refresh token into another `HOME` would sign the operator out.

A worker token that cannot be minted (`ENFORCER_WORKER_AGENT_ID` set) fails closed: the dispatcher logs `worker token mint failed: <status>`, does not launch the worker and retries on the next pass; it never falls back to the agent key. Minted tokens are deleted when the worker exits.
