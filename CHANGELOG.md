# Changelog

## Unreleased

## 1.17.0

- The terminal Herdr integration is removed: the `enforcer herdr` commands, the Herdr plugin manifest, its panes and docs/herdr.md; `dispatch tail`, `--foreground` and `dispatch stop --now` stay, and the 1.16.x releases keep the integration.

## 1.16.1

- `enforcer dispatch tail --workers` (and the Herdr Workers pane) now shows a worker from the moment it is launched: the dispatcher lists a worker in `pids.json` right after launching it and drops it as soon as it is reaped, not one pass (default 30 s) later, so a short worker is no longer missed, and `tail` still shows the lines of a worker that ended before it looked while the dispatcher lists it.

## 1.16.0

- `enforcer dispatch <graph> --foreground` runs the dispatcher in this process (for a terminal multiplexer pane): the same preflight, workers, lease and files, with the readable log on the terminal too and in `dispatcher.out`. The first Ctrl-C drains (as `dispatch stop`, exit 0); a second within 5 s, SIGTERM or SIGHUP stops now; a second SIGHUP (a closed pane sends two) and a write to a terminal that is gone (EIO, EPIPE) no longer end the stop part-way. It refuses to start (exit 2) while another dispatcher holds the graph, naming its host and pid, before preflight (a running plan has its steps claimed), and pointing at `enforcer dispatch status <graph>`. Started through the Grok or Codex shim, it stays in front of the dispatcher and passes SIGTERM and SIGHUP on. **Behaviour change:** a stop-now of any dispatcher, the background one's SIGTERM included, now gives each running step back: the open run is asked to stop (`POST .../runs/{r}/cancel-request`) and reported `cancelled` with the error `stopped`, so the step is `ready` again with no failure counted (enforcer-dag rule 3), where it used to be failed as orphaned and spend an attempt. A server without the stop route, or one that refuses the request, is still sent the `cancelled` report, which gives the step back there too (Graph Watch Lite v0.1.18 has no route and does); nothing is failed as an orphan now. The dispatcher now handles SIGHUP (exit 129).
- The dispatcher finds the Graph Watch Lite app on this machine without exported variables: `enforcer dispatch <graph> --lite` (and `dispatch status|stop|list|preflight ... --lite`) takes the app's port from its `run.json` and its key from its `token` file (data directory `GWLITE_HOME`, else the platform's user config directory plus `graphwatch-lite`, as the app decides it), and a server that is the loopback address on the app's port with no `ENFORCER_API_KEY` set (a project whose `.enforcer/graph.json` names `http://127.0.0.1:7717`) takes the same key, for the dispatcher and the graph hooks. The token is read only when the `run.json` process is alive, the port is its own and the server there answers the app's Health call (with the same `instance` id when `run.json` has one; an older app without it is accepted when, on Linux, its process holds the port, and `enforcer where` says `instance not verified (older Lite)`); anything else on the port is refused and never sent it. A project's graph.json naming a loopback server that is not the app's is used as named, with the key its `api_key_env` names, for every `dispatch` subcommand. The key reaches workers as an exported key does and is scrubbed from the dispatcher's logs; an exported `ENFORCER_BASE_URL` and `ENFORCER_API_KEY` pair still wins. One resolver (`src/where.mjs`: `--lite`, then `ENFORCER_BASE_URL`, then the project's graph.json, then the saved sign-in, then the hosted service) serves the dispatcher's front door, the hooks and the new `enforcer where [<graph>] [--lite] [--json]`, which prints the graph, the server, where the credential is found (a label, never the value), the state directory and whether Lite is running. The commands `status` prints to answer an item for the app carry its key by the path of its token file, never by value. `enforcer dispatch list` and the picker now say "needs you" from the same list `status` counts, for a server whose list has no work counts (the hosted list is still one request).
- The embedded specs are re-pinned: the hosted API to enforcer-graph e3ffde1, whose review rows now list `actions`, a `title` and a `reason`, and the shared rules to enforcer-dag v0.2.0 (30f9f7b; its review kinds are unchanged, so `REVIEW_ACTIONS` still agrees with them, and the new REST profile is not carried). `enforcer dispatch status` and `--attend` answer a review row with the row's own `actions` and show its `title` (the question) and `reason` (why it is open), where before they took the kind's table whenever the hosted row said nothing; the table is used only for a row that sends no `actions` at all, and a row whose list is there and empty (nothing resolves it as it stands) is counted but offers no command the server would refuse. `status --json` carries each item's `title` and `reason`. The `enforcer dispatch ...` commands `status`, `stop` and the start message print for a person (`restart it`, `See what it is doing`, `check`, `start one with`) end in `--lite` when the server is the Graph Watch Lite app on this machine, with `GWLITE_HOME=<dir>` in front when that variable is set, so they work pasted into a shell with nothing exported; no secret value is on any of those lines, only the path of the token file. The detached dispatcher also scrubs the key its environment holds (the local app's token that `--lite` read, which a machine signed in to the hosted service never registered there) from its logs and its workers' streams, where a bare token matched no redaction pattern.
- `enforcer dispatch status` now counts what needs you from one list, built by the function `--attend` uses (open review rows, gates on the frontier, gates held by their decision, any other step the server holds for a person), so a plan where four things need a person says `needs you: 4` and lists four, and a gate the frontier holds counts whatever its status (pending, failed and needs_review as well as ready and active); before, a step over its cap was left out and `review items` counted steps while the commands below it counted queue rows. `enforcer dispatch status <graph> --json` prints the same list for a program (`dispatcher`, `workers`, `nodes`, `needs_you` with each item's kind, step, review item id, why, actions and exact answer command, `gates_waiting`, `stranded`, `last_line`; documented in docs/graph/DISPATCHER.md). The command printed for an over-cap step is now `graphwatch resolve <graph> <item> continue --max-turns <n>|split`, and for an epoch over the graph's token budget (`graph_over_budget`, Lite's) `continue --token-budget <n>|dismiss` (`continue` is refused without a raised limit; the flags come to `graphwatch resolve` in a coming graphwatch release). The table of what each review kind accepts is tested against the shared review kinds (enforcer-dag `spec/statuses.json`, now pinned in the spec lock as `dag`) and gains `graph_over_budget`. A failed step nothing will retry is named but no longer counted, and a `release` step is no longer listed as a gate. `test/dispatch-preflight.test.mjs` no longer reads the developer's own sign-in, which made it fail when run directly on a machine signed in to the hosted service.
- `enforcer dispatch tail <graph>` follows what the dispatcher and its workers write, as plain lines. By itself it follows the dispatcher's readable log (`dispatcher.log`); `--node <key>` follows that step's current attempt (`logs/<key>.<attempt>.jsonl`, the file written to most recently, moving on when the next attempt starts) as what the worker said, one line for each tool call (`> Bash: npm test`) and each error (`! Bash failed: ...`), for Claude Code, Codex, Gemini and Grok streams alike; `--workers` follows the dispatcher's log and every running worker in one stream, each worker's lines starting with `[<step>]`. Every line goes through the redaction a worker's stream gets when the worker exits (`redactText` in `src/dispatch/logs.mjs`: the literal keys the process knows, including the key `--lite` read from the app's token file and the token of a running worker's route when its variable is set in the tail's environment too, then the patterns) before it is printed, since a live stream is redacted on disk only at its end; a line is shown only once its newline is there, so a key that arrives in two reads is whole when it is redacted, a private key in plain text is hidden from BEGIN to END (a BEGIN line that is only quoted, with no END and no key after it, hides nothing that follows), and escape sequences and control characters are removed. The dispatcher records the name of a route's token variable (never the token) in `pids.json` for it. It works against the state directory the one resolver names, so a Graph Watch Lite graph needs nothing exported (`--lite`, or a `graph.json` naming the app's port), and the graph may be the project's when none is named. It waits for a log that does not exist yet (said once), says when no dispatcher is running and keeps following, says when one starts or stops, shows a half-written last line only when its newline arrives, does not show a stream twice when its worker's exit redacts it in place, and ends with exit 0 and no stack trace on Ctrl-C, a terminate, a hang-up or the reader of its output going away (at the next line it would write). `--no-follow` prints the last `--lines N` (default 20) and exits (1 when there is no log), for a script or a test; there is no colour unless `--color` is given, and the output is the same on a terminal and in a pipe. From a Grok or Codex runtime copy (also as `dispatch --lite tail`) it is run there, not handed off to the installed Claude Code plugin like the commands that start workers (it only reads files, and that copy may be older). Documented in docs/graph/DISPATCHER.md.
- Herdr: a dispatcher pane (`enforcer herdr pane dispatch`, action `dispatch`, key prefix+Alt+d) runs the workspace's plan with `--foreground --attend` in the pane's own process (one Ctrl-C drains, two stop now; a person's Ctrl-C reaches it once), reports the plan as one sidebar row from that pane (blocked when something needs you, working while a worker runs, idle otherwise, "1 needs you, 2 running, 5 of 12 done") with the `needs` token, and records itself in `<state dir>/herdr-pane.json` so the plan pane stands back (row and token) until it ends; a second dispatcher pane for a plan that is held follows that dispatcher's log instead of starting, and says when it ends; inside Herdr new items that need you go out as Herdr notifications, falling back to the desktop's when Herdr does not show them (toasts are off by default), said once in the pane; closing the pane or stopping Herdr (which kills the pane about half a second after its first SIGHUP) still gives every running step back, through a rescue process started in its own session at the first SIGHUP; actions `stop` (drain) and `stop-now` (keys prefix+Alt+x and prefix+Alt+k), and `enforcer dispatch stop <graph> --now`; dispatcher flags given on the pane's command (`--workers`, `--allow-lint-warnings`, ...) are passed on, a drain leaves no stop file behind, and a notification to Herdr never holds up a pass of the dispatcher; Herdr calls get no variable that holds a key.
- `enforcer herdr install` links the Herdr plugin (`herdr plugin link`) and prints the key and sidebar snippets without editing your Herdr config (`--dry-run`, `--json`), and `enforcer herdr doctor [--json]` checks Herdr (0.9.5 or later), the linked plugin's version, graphwatch (0.13.0 or later), the server and where its credential is found (never the key) the way the panes find them (the plan in `.enforcer/graph.json`, else the plan picked for the workspace, else the servers the picker lists, so a machine that only uses the Lite app passes with no sign-in to the hosted service), the Lite app, the workspace's plan, and that `node` is on this shell's `PATH` (a pane gets the `PATH` Herdr was started with, which the doctor cannot see, and it says so), with one fix for each failure and exit 1 on any (it works inside and outside Herdr, and calls no hosted service); the plan pane now also reports a `needs` sidebar token ("4 need you") on its pane and its workspace, refreshed each minute (and set again every ten seconds on the workspace, so a second plan pane in it puts it back when the first closes) and cleared when the pane closes (a workspace's is cleared from a process of its own the moment the hang-up arrives, since Herdr kills a closing pane's processes within about twenty milliseconds); guide: `docs/herdr.md`, shipped in the package.
- Herdr: one action, `open-layout` (key prefix+Alt+o), opens a tab with the plan on the left, the dispatcher top right and the workers' log bottom right (`herdr plugin action invoke instruxi.graphwatch.open-layout`). The plan and server are found first (the picker opens when none is known, and opens the layout for the plan chosen) and handed to all three panes; pressing it again shows the layout when the plan's tab holds all three panes and otherwise opens what is missing beside the plan pane (a plan tab opened with the plan key, a dispatcher pane that was closed) instead of opening a second tab or saying it is open when it is not; a step Herdr refuses closes what was opened (a plan pane that was open already stays) and says which step failed; the panes' children no longer inherit the `ENFORCER_HERDR_*` values the pane was opened with; the new tab is brought into view for an attached client, and the panes are told the workspace directory so the dispatcher pane does not start in the plugin's. The log below the dispatcher is a new `workers` pane (`enforcer dispatch tail <graph> --workers-only`: the running workers' lines without the dispatcher's own, which the pane above it already prints).
- A Herdr plugin (Herdr 0.9.5 or later, Linux and macOS): `enforcer/herdr-plugin.toml` (id `instruxi.graphwatch`) is the plugin root for `herdr plugin link <package directory>`, generated from `src/herdr/manifest.mjs` by `npm run gen:herdr` (a test fails when the committed file differs; the bump script sets its version with the other manifests, and the version-identity test covers it; it ships in the npm package). Panes: `plan` (a tab) runs `graphwatch --graph <id> --base <server> --stay --layout auto --status-file <plugin state dir>/<graph>.<pane id>.json` (one file for each plan pane, taken away when the pane ends, so two panes on a graph never share one), with `--api-key-file <the Lite app's token file>` for the local Lite app, after checking graphwatch is v0.13.0 or later, and while it runs reports the plan to Herdr's sidebar from that pane (`blocked` when something needs you, `working` when something runs, `idle` otherwise, "2 need you, 1 running, 1 of 8 done"), released when it ends; `needs-you` (a popup) runs `graphwatch attend`; `log` (a split) runs `enforcer dispatch tail <graph> --workers`; `pick` (a popup) lists the plans on the workspace's server, the signed-in or hosted one (not asked, and said so, when there is no sign-in) and the Lite app, each with its server and how many need you, and opens the chosen plan, remembered for the workspace. A pane finds its plan from what it was opened with, then the workspace's `.enforcer/graph.json`, then the last pick, else the picker; the server and key come from the one resolver (`enforcer where`), and a key never goes into a pane's command line or environment (only the token file's path). One action per pane, plus `status` (one Herdr notification with the counts of `dispatch status --json`). A pane waits for a key after an error instead of closing with its message, stops at once on SIGHUP (what closing a pane sends) and passes SIGINT on, calls Herdr only through `HERDR_BIN_PATH` with a timeout, never passes `--cwd`, and moves to the workspace's directory (Herdr takes a workspace's directory from its focused pane). `enforcer dispatch list --json` rows carry `needs_you` (null when not counted; on a server without work counts, such as Graph Watch Lite, the length of the one list `dispatch status` counts, also while steps run). Commands: `enforcer herdr pane <plan|needs-you|log|pick>`, `enforcer herdr action <open-plan|open-needs-you|open-log|pick|status>`.

## 1.15.6

- The embedded API specs are re-pinned to each service's default branch (graph cb1b8642, v3 cf122607, files a2d20bb7, governance 85480c61, MCP manifest 3e29441e) and the generated types regenerated: the hosted frontier `held` and the held-work fields are now in the pinned spec, and the two `held` drift entries are removed.
- enforcer: a claude worker's reported tokens and `cost_usd` (live heartbeat usage, the heartbeat and report hooks, and the usage posted after exit) now cover everything it spent on the step: the whole session from launch for a cold launch, including the first model request before the claim (the cold cache write of the system prompt, which was missing and made a $0.11 step read $0.02), and from this step's prompt in a resumed warm session, so an earlier step's work is not counted again. `turns` stays counted from the claim, so the claiming response does not eat a step's turn cap.

## 1.15.5

- A gate held by its decision (enforcer-dag rule 2: a decision outside the gate's `data.proceed` leaves it `blocked`) now needs you. `enforcer dispatch status` lists it under "gates held by a decision" with the `graphwatch decide` command that decides it again and counts it in "needs you"; the graph picker shows such a graph as "needs you", not waiting; and `--attend` rings once for it and stays up, its "waiting on you" line naming what the server holds. The dispatcher reads the frontier's `held` list (`{node_id, key, why}`) when the server sends one, and otherwise derives a held gate from its decided run against `data.proceed`, so it works on Graph Watch Lite and on the hosted service before and after G2. Anything else in `held` (a node in review, over its cap) also keeps `--attend` up and points at the inbox. `reject` is offered on a `verdict_rejected` item that lists no actions of its own.

## 1.15.4

- enforcer: the dispatcher now also stops gemini workers, and codex workers on an endpoint route, when their run is over its cap, reclaimed or finished. These workers run none of the plugin's hooks, so the dispatcher reads their run itself. It reads `GET .../nodes/{n}/runs`, plus the node's open `node_over_cap` review items while the run is running, at most once every third of the lease and never more often than every 15 s per worker. It never sends a heartbeat for them, so it never extends their lease. It acts as `heartbeatAction` does. The run is the one the worker's own stream claimed, else the node's only running run opened since the launch. `reclaimed` and `finished` are acted on only after two reads in a row and never after the worker's own `graph_report`. When a node waits on a retry (a future `not_before`, `opens_at` or `wait_until`), the dispatcher no longer exits 6. It keeps running, logs `retrying <key> at <time>` and sleeps until that time, at most 10 minutes per sleep. `enforcer dispatch status` shows the same line. With nothing pending, the idle exits are unchanged.
- enforcer: per-step turn and dollar caps (`node_caps {max_turns, max_usd}`) now fire for claude workers while they run. The dispatcher reads each claude worker's stream-json output as it grows and posts the run's usage so far (`model`, the four token counts, `turns`, `cost_usd`, `source`) as a heartbeat on the run, as the run's claimant, after every new turn and at most every 5 seconds; the heartbeat that passes a cap answers `over_cap` and the worker is stopped at once. The worker's heartbeat hook and its `graph_report` send the same `turns` and `cost_usd` (counted from the claim, each model response once; `cost_usd` at list prices per responding model, none on a self-hosted endpoint route), and after the worker exits the dispatcher posts the stream's final total to the run's usage route. Before, the server got tokens only, so neither cap could fire. Codex, Gemini and Grok streams give no live turn or cost figure; their gaps are in DISPATCHER.md.
- enforcer: a claude worker dispatched against another Enforcer server than the one the operator's Claude Code exports to (Graph Watch Lite, say, while the operator exports to the hosted service) now exports its native telemetry to the dispatch server's `/api/v1/governance/otlp`, with the `enforcer.*` resource attributes, instead of being switched off. The redirect is in that worker's `--settings` only (the operator's settings file is not touched); the credential is the worker's own key, printed by the plugin's headers helper (`enforcer-headers.mjs --otel`) from the worker's environment, never written to settings or argv. An operator who turned telemetry off keeps it off. The governor's receipts now carry the node (`node_key`, `node_id`) beside `graph_id`, and each shipped record is labelled `enforcer.run_id`, `enforcer.graph_id`, `enforcer.node_key`, `enforcer.node_id` (the resource too when the whole batch shares them), so a server links receipts to their step.

## 1.15.3

- enforcer: the dispatcher stops an agent worker (claude, codex, gemini, grok) whose run is over its cap, cancel-requested, reclaimed or finished, as it already did for the landers it heartbeats itself. The worker's own hooks write the run id and each heartbeat's state to a file the dispatcher gives it (`ENFORCER_DISPATCH_RUN_STATE`), and the dispatcher reads it every pass, sending no heartbeat of its own: `over_cap` stops the process group without spending an attempt or reporting and holds the node with the `data.stop` note; `cancel_requested` stops it and reports the run `cancelled` with the error `stopped` once, unless the worker reported it itself; `reclaimed` and `finished` stop it without reporting. The hooks now name `over_cap` to the model (over its cap, stop without reporting) instead of treating it as an unknown state. Before, per-node caps and a person's cancel were only advice to an agent worker.
- enforcer: the dispatcher acts on a run heartbeat's state wherever the server puts it (`data.state` on the hosted service and Graph Watch Lite, a top-level `state`, the older top-level `over_cap`): `over_cap` stops the lander without spending an attempt or reporting, `cancel_requested` stops it and reports the run `cancelled` with the error `stopped`, `reclaimed` and `finished` stop it without reporting. Before, only a top-level `over_cap` stopped a worker, so against the hosted service caps never stopped one and a cancel was only logged.
- enforcer: `enforcer dispatch status` offers a gate (lists it under `gates open`, counts it in `needs you`, prints its `decide` command) only when the server's frontier holds it, i.e. it can be decided now; a gate behind a node not yet done is listed under `gates waiting on earlier nodes` without a command. Before, every open gate was offered, and a person decided a doneness check before its bake had run.

## 1.15.2

- enforcer: dispatched workers' telemetry names its graph, node and run: `OTEL_RESOURCE_ATTRIBUTES` carries `enforcer.graph_id`, `enforcer.node_key`, `enforcer.node_id` (and `enforcer.run_id` when the dispatcher holds the run), merged with the operator's own value and, for claude, put in `--settings` so a folder's settings cannot replace it.

## 1.15.1

- `enforcer dispatch` with no graph picks one instead of printing the usage: `enforcer dispatch list [--json]` (also `--list`) lists the graphs on the server in use (name, id, lifecycle/state, steps left; running and ready first, finished last, a finished one marked as needing a reset to a new epoch), from the hosted list's progress and work counts or, on a server without them such as Graph Watch Lite, from each graph's nodes; on a terminal a bare `enforcer dispatch` shows that list as an arrow-key picker (up/down, Enter, q or Esc cancels) and starts the chosen graph with the flags given, and off a terminal it prints the usage and exits 2 as before; `/enforcer:dispatch` with no graph lists the graphs and asks which to start with `AskUserQuestion`, then starts it with `--attend`.

## 1.15.0

- One server per process: the dispatcher, its workers, the hooks, the governor, files and telemetry all use the server `ENFORCER_BASE_URL` names (else the saved sign-in's), and a key or sign-in is sent only to the server it belongs to, so `ENFORCER_BASE_URL` + `ENFORCER_API_KEY` is all it takes to dispatch against a local or self-hosted server; state for a server other than the hosted one moves to `dispatch/<graph>@<host>-<port>`.
- The dispatcher takes a worker's run from its claim card's own `run.run_id`, not the first `run_id` in the card: a card that quotes earlier runs first (Graph Watch Lite sorts keys, so `observations` precede `run`) made a relaunched node's done line name the previous session's run, and would have pointed orphan-failing, needs_person flags, verdict settling, codex usage and shutdown at that old run too.
- ingest-key: `ingestHeaders` takes an optional `now`, and its test runs on the suite's clock (the fixture key expired on the real clock on 2026-11-27, failing CI for every PR).
- Dispatch preflight gains a `ci-secrets` line (fails when a repo's pull_request workflows read a secret that is neither a repo nor an organization secret; `--allow-missing-ci-secrets` downgrades it to a warning) and a `setup-nodes` line (warns about open `human` nodes with no acceptance line).
- The dispatcher's attention line and `enforcer dispatch status` answer each review item with the actions it takes (the row's `actions`, as Graph Watch Lite sends them, else its kind's, as the hosted service validates them), so a `rejections_exhausted` item offers `retry|approve` instead of a `reject` the server refuses (400 invalid_action); `approve|reject|override` is printed only for an item with neither, and `status` counts a `needs_review` node as a review item.
- graph skill: plan-writing rules for setup steps (secrets from CI, acceptance on setup nodes, a canary for new repos, dry run before ready); `/enforcer:dispatch` starts the dispatcher with `--attend`.
- On a server other than the hosted one that has no accounts, workspaces or file storage (a local Graph Watch Lite), `/enforcer:workspace` says the server has no workspaces (list and current succeed, switch fails) and, when the shell points away from the saved sign-in's server, which server a listing is for; files says the server has no file storage; and doctor, preflight, login status, governor login status and the dispatcher's MCP-down line name that server's key instead of sending the person to `/enforcer:login`. The hosted service's messages are unchanged.

## 1.14.1

- graph skill: human-run work (deploys, rolls, publishes) is planned as prep/gate/apply/verify nodes, and a gate decides but does no work; `!` commands are only for recording decisions.
- The embedded API specs are re-pinned to each service's default branch on 2026-11-20: v3 351 -> 376 operations (enforcer-v3 1dafaebb), graph 323 -> 325 (enforcer-graph 8be031af), files 68 -> 70 (enforcer-files cd8313bf), governance unchanged at 77, MCP manifest at enforcer-v3-mcp fe276371; generated types regenerated. The npm CLI (1.9.7 on the registry) carried 342 v3 and 310 graph operations.

## 1.14.0

- When a dispatch run stops without success, the dispatcher writes `data.stop` on the run (`why`, `summary` of at most 300 characters, `tried`, `needs`, `options`, `suggested_who`) and posts the same record as a `dispatcher_note` observation (`POST /graphs/{graphId}/nodes/{nodeId}/observations`, `kind: summary`, `source: dispatcher_note`). `why` is `needs_decision`, `needs_credential`, `needs_human_action`, `prereq`, `harness_limit`, `policy_denied`, or `failed_after_n`. The text is taken from the error, a gate's options, or a report or observation line. The needs_person email is unchanged. Attempts still remaining are a remediation launch. A denial of salvage, denied, or destructive stops on this attempt and is classified the same way. No triage model is launched (`--triage-model` and `--triage-grace` are accepted and unused).
- An open question (`GET /graphs/{graphId}/questions?open=true`) is copied onto that same note so the question text is on the node. The question email stays the server's.
- A private node (`private` or `data.private`) still gets `data.stop` on the run complete and does not get the observation. Posting an observation may send the body to the judgment model, and this path does not call one.
- Graph API dependencies, not new routes: the observation `kind` enum has no `dispatcher_note`; Needs-you (an open gate or arbitration) does not read `data.stop` or the note; a closed run is `409 run_already_ended` and there is no write that sets `data` without closing the run (a harness-limit hold leaves the run to lapse and carries the stop on the observation only); `question.asked` metadata never includes the question text.

## 1.13.1

- The graph spec is re-pinned to enforcer-graph 43f32e7c (enforceable node assignment): `assignment_mode` is `advisory` or `required`, and node reads carry `assignment_mode`, `private`, `viewer_can_claim` and `claim_block` (`null` or `node_reserved`). A required node the caller cannot claim answers 409 `node_reserved` on the named claim and on StartRun. The dispatcher treats that 409 as a skip: logged once, no attempt, not a claim error. A row that already says `claim_block: node_reserved` (or `required` with `viewer_can_claim: false`) is skipped the same way. A node is private when the server field `private` is true or `data.private` is true; either one fails closed.

## 1.13.0

- The dispatcher selects a named route from the node's `data.route` (for example `local`) and fails closed on `data.private: true`: only a route with an endpoint may run it, a down endpoint waits and is retried, and it never falls back to a hosted model (`claude-*` or the harness provider). A private node with no endpoint route is refused, and so is a `data.route` the table does not have. The tier map matches enforcer-graph `tiers.Model`: mechanical is `script-or-haiku`, standard sonnet, deep opus. `docs/graph/routes.local.example.json` is a local Qwen (`qwen3.8-flash-next`) route for the DGX host spark-dd15 (OpenAI-compatible base `http://spark-dd15:8000/v1`; the table stores the root, no token).

- A browser sign-in no longer ends in "signed out: HTTP 400 invalid_grant" minutes after `/enforcer:login` on a machine running several sessions. The OAuth refresh (POST and write-back of the single-use rotated pair) now runs in a detached child (`src/refresh-child.mjs`), so a hook killed at its timeout, a hook process exiting after its deadline race, or a killed headers helper can no longer lose the rotated pair after the server committed it; the next presentation of the rotated-out token is what made enforcer-v3 revoke the whole family. A refused refresh no longer replays the same token, a failed refresh never stamps or restores a pair that a sign-in, switch or logout saved meanwhile, and `login`, `logout`, `api-key` and `workspace switch` save under the refresh lock (the switch also records the new family's `refresh_expires_at`). `ENFORCER_REFRESH_INPROCESS=1` keeps the refresh in the calling process.
- The API spec lock is re-pinned to what is deployed on 2026-11-11 (graph 0f67e76, v3 9edf34c, governance 93c8b5e; files and the MCP manifest unchanged), the generated types are regenerated (graph folders, skill sources, run usage), and seven drift entries the new graph spec resolves (skill-source routes, run usage) are removed.

## 1.12.0

- `enforcer evidence run` and `enforcer plan check` run more read-only acceptance shapes, each argv-exact with every path inside the checkout: `go build <./pkg/...>` (never `-o`, `-toolexec`, `-ldflags`), `bun run <test|lint|format:check|typecheck>`, `bun test [paths]`, `bunx|npx vitest run [--reporter=<name>] [--config <path>] [paths]` (only when the checkout has `node_modules/.bin/vitest`, so nothing is downloaded), `npm view <[@scope/]pkg[@range]> version [--registry https://<host>]` (no npm token reaches it), `terraform fmt -check [...]` and `terraform validate` (never init, plan, apply, import or state), `make check-charts` (no other target), `test ! -e|-f|-d|-s <relative path>`, and `timeout <N>[s|m|h] <another allowed line>` (N at most 1800 s, not around gh or another timeout). Graph 987957b0 had most of its lines skipped as "not an allowed command shape", so good work was judged on no evidence. Absolute paths (`test ! -e /etc/...`), `scripts/*.sh` and every other make target stay refused.

## 1.11.1

- A codex worker's token usage is recorded on its graph run. Codex completes its run through MCP before it exits, without usage, so every codex run showed "tokens not reported"; after the worker exits the dispatcher now posts the totals from its `--json` stream to `POST /graphs/{g}/nodes/{n}/runs/{r}/usage` as the run's claimant (the worker's own credential, before it is revoked), in graph's convention: `input_tokens` excludes cache reads and writes (Codex's includes them; floored at 0), `cache_read_input_tokens` is Codex's cached input, `cache_creation_input_tokens` its cache writes (else 0), `output_tokens` already holds reasoning, plus `turns`, the route's `model` and `source: "reported"`; no `cost_usd`. A stream without usage posts nothing. A graph server without the route (405, or a 404 that is not graph/node/run_not_found) is skipped and said once; any other error is logged and never fails the node. The dispatch log says `usage <key>: recorded …` or why it skipped. Behind an optional adapter capability (`usageAfterExit`) only codex has; Claude workers are unchanged.

## 1.11.0

- The dispatcher's per-harness code is one adapter per harness (`src/dispatch/harness/<claude|codex|grok|gemini>.mjs`); Claude Code workers launch exactly as before. A codex worker on a route with an `api: openai` endpoint (a self-hosted vLLM serving the Responses API) now runs: it gets its own CODEX_HOME under the state dir (0700, removed on exit and at start) with a 0600 config.toml naming the route's model and provider (`<url>/v1`, key from `ENFORCER_ROUTE_TOKEN`), the enforcer MCP server with the worker's credential sent from `ENFORCER_API_KEY` (named, never written), the governance `[otel]` export with the codex ingest key (launched without telemetry, said once, when there is no key), and the graph-worker instructions as AGENTS.md. Codex MCP calls now count in the stream (run id, reported), and the done line adds `input=` and `reasoning=` tokens. Every worker's stdin is /dev/null (`codex exec` blocks on an open one). `enforcer dispatch` preflight checks a run with codex workers: `codex --version`, and a bwrap user+network namespace probe that fails naming the AppArmor fix Ubuntu 24.04 needs (`bwrap: loopback: Failed RTM_NEWADDR`). Codex stays experimental.

## 1.10.0

- `enforcer dispatch` preflight has a `skills` line (enforcer-graph SKILL_SOURCE_CONTRACT §7): it syncs the graph's skill source when it has one (a refused sync fails with the server's code), fails `no delivery skill: <keys>` while a frontier node with `data.repo` carries no skill that provides `delivery` (or the legacy `deliver-via-github-pr`), and fails `skill <slug> requires <cmd>` when a skill's `requires` command is not on this host's PATH (`enforcer` always counts as present). It reads at most 20 nodes and says so. A server without the skill-source routes is a graph with no source. New `enforcer skills source show|set|sync|rm <graph>` wraps the four skill-source routes. `enforcer dispatch watch` no longer restarts a graph whose dispatcher exited 6 (failed or denied nodes left for a person) until the graph's fingerprint changes (node status or `updated_at`, attached skills, skill source commit, epoch); parked graphs are kept in watch.json across restarts. On 2026-11-10 a graph with `skills: []` passed preflight and watch relaunched it four times (8 failed runs).

## 1.9.9

- A worker on a self-hosted endpoint route starts with `ENABLE_TOOL_SEARCH=false`, so Claude Code loads the graph MCP tools up front instead of behind ToolSearch, and the graph-worker agent calls them directly when they are already listed. On vLLM the ToolSearch result was rejected by the model's chat template (three 400s per worker) and the retry reprocessed the whole prompt uncached.

## 1.9.8

- Portable confirmation tests: a deny or cancel dispatches no mutation and an approval dispatches the approved call once. The five work-loop writes stay the only unconfirmed mutations, and workspace_switch is not treated as a pure read. Native Cursor and Grok Bot dialogs remain unverified. The contract is asserted by test/confirmation/.
- Cursor marketplace guide for the Enforcer plugin: onboarding, the CR-1 workflow inventory (50 tools, workspace_switch a write), four confirmation layers, and OAuth and hosted OpenAPI gaps left unverified. No license change and no marketplace submission.
- The nightly deployed swagger check no longer treats an edge 404 of the four public swagger documents as a contract failure or as a pass. When those routes are unpublished and each service health is up, the check is "deployed swagger intentionally unexposed" and the contract is not evaluated; the scheduled authenticated source-main job remains the evidence against private docs/swagger.json. A directory that carries that signal cannot satisfy the contract test.
- The dispatcher no longer passes `--max-budget-usd` to a worker whose route points at a self-hosted endpoint. Those tokens are not a provider bill, and with a cap Claude Code adds a "USD budget" system message every turn whose numbers change, which defeated vLLM's prefix cache: on the DGX Spark a Qwen worker got 0 cache hits and took about 4 minutes per small step. Hosted routes keep the $5 default.
- The locked MCP manifest is enforcer-v3-mcp tool-names.json at a164d134 (80 tools, including tell_team). The lock hash is that file.

## 1.9.7

- The dispatcher sets its `dispatcher-lease` bookkeeping node back to `done` whenever it takes or renews the lease. A graph reset (each epoch of a loop) returns every live node to `active`, the lease node too, and nothing set it back: the epoch never counted as complete, so an on-completion loop stopped after its second epoch, and the lobby advertised the lease node as open work.

## 1.9.6

- Claude Code telemetry setup no longer rewrites the operator's ~/.claude/settings.json from a dispatched worker: a worker launched with its own credential has ENFORCER_HOME set to a per-run directory but the operator's HOME, so the session-start ensure() wrote that run's temporary otel-headers.mjs path into the real settings, and OTel export lost its auth header once the run's directory was deleted. ensure() now skips when ENFORCER_HOME is not the shared ~/.enforcer; the shim in the operator's settings already reads ENFORCER_HOME, so a worker's exports still carry its own credential.
- The API spec lock is re-pinned to what is deployed on 2026-11-03 (graph c0b13c8, v3 ed13ea6, files a3af836, governance ba7871f, MCP manifest 09c0729), the generated types are regenerated, and two drift entries the new specs resolve (graph-scoped observations, run evidence) are removed.
- The graph-worker agent (Claude and Grok) now checks a join before its first edit: with two or more prerequisites in `upstream`, it confirms each one's work is in its base and names what it relies on from each, and reports `failed` with `needs.kind: "prerequisite"` when one is missing or two conflict. Before a `succeeded` report it leaves one `kind: "decision"` note `{for_dependents: true}` with the names, paths, flags or decisions dependent nodes build on, since the upstream report excerpt is only 400 bytes. Reports mark anything inferred but not run as `UNVERIFIED:`. Bug and incident nodes get the actual error before a theory and test it against a control. A check that can pass without exercising what it guards is not evidence.

## 1.9.5

- `enforcer dispatch watch` keeps one dispatcher running per graph that the work lobby (`GET /work`) advertises to the caller and restarts it when demand returns after it went idle, woken by `GET /work/stream` and a 30 s poll, with a doubling backoff for dispatchers that die young (one that finished its graph cleanly is not backed off) and a `watch:` line in `enforcer dispatch status`; a systemd user unit example is in `docs/graph/dispatch-watch.service.example`. `enforcer dispatch <graph> --for me|mine` launches only nodes assigned to the caller (the frontier's `for` filter).
- Dispatcher worker logs now carry the graph's epoch: `logs/<key>.e<epoch>.<attempt>.jsonl` (and `.log` for the lander). A looping graph starts each epoch with a new dispatcher whose attempts count from 1 again, so epoch 2's first worker overwrote epoch 1's transcript for the same node. The stranded/quiet check reads both the new and the old names.
- A node's worktree is no longer reused across epochs: the path is per node (`<repo>-<code>-<key>`), so after a graph reset the dispatcher started the next epoch's worker in the last epoch's checkout (old branch, old work committed) while reporting the new branch. A clean worktree on another branch is now removed and added afresh off the base (the old branch and its commits are kept; the launch note says `replaced the worktree left on <branch>`); one with uncommitted changes is refused (`REFUSE <key>: ... uncommitted changes`, once per node) until a person lands or cleans it. A retry in the same epoch still reuses its worktree.
- A browser sign-in now probes the new token before saving it: when Enforcer answers HTTP 431 (the token too large for its request headers, as `--for admin` hit on servers before the 16 KiB header fix) the sign-in fails, saves nothing and says to use `--for plan` or `--for work`; an unreachable server is only a warning. The "agent management" fix hint now says `enforcer login --for work`, which carries the agent scopes without dropping the graph ones.

## 1.9.4

- Claude Code's own OpenTelemetry export (metrics and events, no prompt text or tool parameters) is now on by default, like Codex's and Gemini's: it is written into Claude Code's user settings at sign-in and at each Claude Code session start while signed in, never replaces another exporter, and `enforcer governor telemetry off` turns it off and keeps it off (`telemetryOn`); `enforcer logout` removes it.
- The dispatcher wakes when a worker exits instead of waiting out `--interval` (30 s), so the next pass reaps it and launches what its report unblocked at once; on the cassoulet calibration graph each step's worker finished in about 14 s but was noticed about 16 s later, so a 10-step chain spent more time polling than working.
Dispatcher workers no longer get the operator's claude.ai connectors (`ENABLE_CLAUDEAI_MCP_SERVERS=false` in the worker environment): with the allowlisted environment Claude Code attached every connector to every worker (Gmail, Slack, Drive, Calendar and more), uncallable under `--allowedTools` but not something a headless worker should hold.
A step's retry after a failure runs one model rung up (haiku → sonnet → opus, never above `--model`, never for a pinned `data.model` or a route endpoint), so a step tiered too low is retried on a model that can do it; the launch line says `(escalated from <model> after <n> failed attempt(s))`. A handoff note is asked for only while the repo has fewer than three.
- The Node dispatcher carries context between workers in one repo again: every harness gets handoff notes (a worker leaves a short `graph_remember` note with `source: handoff` on its node, and the next launch in that repo gets the newest ones as fenced data; `--handoff off`), and `--warm` continues a clean claude session for the next node in the same repo and lane (`--warm-max-nodes` 3, `--warm-max-age` 1800 s; a resume that does not start relaunches cold, spending no attempt). Only claude resumes until the other harnesses' resume argv is checked. The dispatch help no longer claims salvage and triage are on.
- Sign-in asks for plan sharing: `--for work`, `plan` and `agents` now request `enforcer:graph-sharing.write`, `enforcer:graph-work.write` (recruiting) and `enforcer:graph-skills.write` when the server offers them, and `status` reports the family. A sign-in that gets less than it asked for prints `Not granted:` instead of succeeding quietly; the saved app now records the permissions it registered with and is replaced when it can never hold a requested scope, and `--new-app` forces a fresh registration for apps saved before that was recorded.

## 1.9.3

- Codex workers now launch with the worktree's git common dir as an extra writable root (`codex exec --add-dir`), so `git add`, commit and push work inside the sandbox. Every non-Claude worker's prompt now says to land only with land-pr.sh, never `gh pr merge`, never to override GIT_INDEX_FILE or GIT_OBJECT_DIRECTORY, and to report failed on a git error. After a non-Claude worker exits, the dispatcher checks its branch's PR: a merge with zero additions that deletes files outside the node's stated paths is logged as `destructive_merge` and the run is reported failed.
- Codex dispatched workers can call the enforcer MCP server's tools without an approval prompt (per-server default_tools_approval_mode override).
- The dispatcher now reads a gemini, codex or grok worker's latest run from the API and posts its check records to the run's evidence route, and codex workers launch with a workspace-write sandbox (network on) so they can commit and land.
- The dispatcher now decides a gemini, codex or grok worker's success from the node's latest run in the API (succeeded or verified), not from its stream, so a passing run is no longer relaunched as "exited without reporting"; runner records are skipped when the run is already verified.
- The dispatcher now commits, pushes and lands for Codex workers: codex's `workspace-write` sandbox keeps a linked worktree's git metadata read-only by design, so the `--add-dir <git common dir>` workaround is dropped and a codex worker is told to edit files and run checks only, then report succeeded. After it exits, graph-dispatch commits its worktree on the card branch (message naming the node and run), pushes, opens the PR (ending `Enforcer-Run:`), lands it with land-pr.sh and posts the `github.pr_merged`, `github.checks_green` and `github.pr_untouched` runner records to the run. An empty diff, or one deleting files with zero additions outside the node's paths, is not committed and fails the run with `destructive_or_empty_diff`; red CI fails the run with the land-pr output as evidence, never merged.
- The pinned enforcer-governance spec moves to ca0c37f (past #95), so the contract test now checks the server-side approvals poll (`GET /approvals`) and `GET /chain-heads/public-keys` against the real spec. Their two known-drift entries are gone, and the generated governance types are regenerated.
- Governor: parallel sessions no longer leave false chain breaks on the control plane. A session still running a plugin from before hash v2 ships from the same receipt record; it sent v2 receipts unlabelled, the server refused them, and the next receipt it stored was flagged as a chain break. The governor now notices such a shipper (it rewrites outbox.json without `hashVersions`) and writes hash v1 for a week after the last sighting, and its own shipper stops at a receipt hashed under a version it does not know instead of sending it and moving past it.
- Governor receipts carry the compliance fields enforcer-governance accepts since migration 049: `policy_id` and `policy_version` name the local ruleset whose rule decided (built-in, config.rules or graph-worker rules, versioned by a sha256 of the rules), and four new settings (`dataClassification`, `purpose`, `legalBasis`, `retentionClass`) stamp the operator's values on every receipt when set. Unknown or over-bound values are left off, so a receipt is never refused for them.
- Governor: a new `serverApprovals` setting (default off) lets a person answer an `ask` in Enforcer instead of a dialog on the machine. The PreToolUse hook ships the ask receipt, polls `GET /approvals?install=&receipt_hash=` with the ingest key for up to `serverApprovalWaitSec` (at most 20 s), verifies the signed decision (sha256, Ed25519 under the server's or a pinned key, message type, install and receipt hash) and runs the tool only on a verified approval; denied, unverifiable and unanswered asks block (`ask_approved`, `ask_denied`, `ask_unverified`, `ask_unanswered`). A retry of the same action re-checks the earlier ask, so a late approval still counts once.
- A dispatched grok worker no longer gets CLAUDE_PLUGIN_ROOT, which made another plugin's (jev-hooks) prompt gate fail and cancel every grok worker at 0 turns.
- Preflight acceptance lint fails only on the server's errors, prints its warnings, and falls back to the local allowlist (warnings) when the server is unreachable.
- Preflight: the server's acceptance-lint warnings print as warnings and never fail a dispatch, even when the reply has no `errors` key.
- The dispatcher now runs every runnable acceptance line (command lines as well as check rows) after a non-Claude worker reports succeeded, and posts the output as runner records, so the judge sees real command output for gemini, codex and grok.
- The dispatcher runs a node's check rows and posts the `source:runner` records itself after a gemini, codex or grok worker reports succeeded, so those runs no longer come back `no_runner_record`.
- The dispatcher now builds a worker's worktree from the branch or commit named by the claim card's inputs (test-first's `tests_branch`, also `input_branch`, `base_branch`, `base_commit`) instead of the node's base, and logs `worktree-base: from input tests_branch <branch>`. Without such an input the base applies as before.
- Dispatcher: the worktree is built off the input branch in a real dispatch: a frontier row carries `data.inputs` bindings (`test-author.tests_branch`), not the claim card's resolved values, so the dispatcher now resolves branch-like bindings from the upstream node's latest succeeded run outputs before `git worktree add` (and warns when one is unresolved).

## 1.9.2

- `enforcer conformance` writes one file per run (`smoke/conformance-<harness>-<stamp>.md`): a fixed path was already on master after the first run, so every later run had nothing to land.
- The report hook attaches runner records for `{"check": ...}` rows on dispatched workers: it read the claim card's top-level `acceptance`, which omits check rows, so it ran none and every check came back `no_runner_record`. It now reads `node.data.acceptance`, numbered as `enforcer evidence run` numbers it.
- The report hook always runs `{"check": ...}` rows, even when the worker already ran `enforcer evidence run`: those records reached the server only as text, so every check row came back `no_runner_record`.
- Repo check runner records carry the contract's bare name (`"name": "tests"`, OUTPUTS_AND_LINKS_CONTRACT §8), not `repo.tests`: the server matched the bare name, so a passing `repo.tests` was judged `no_runner_record`.
- Dispatcher creates the worktree on the server's own card branch name (graph/<code>/<key>/e<epoch>), and a stale branch is reused while one with commits gets the next -a<attempt> name.

## 1.9.1

- `enforcer conformance` files one node per harness (`conf-<harness>`, repo `enforcer-smoke`, runnable acceptance) and `--status` reads the six columns from the node's latest run and verdict.
- Conformance on claude: `.enforcer/checks.json` also loads in the nested form `{"checks": {name: {"argv": [...]}}}` (enforcer-smoke's, which was refused, so `repo.tests` had no runner record); `github.*` checks fall back to the operator's `gh auth token` when the environment carries no GH_TOKEN; on a claim the worktree's fallback `graph/<key>` branch is renamed to the card's branch (`graph/<code>/<key>/e<epoch>`); the first tool call after a claim heartbeats, the report carries `data.heartbeats`, and `enforcer conformance --status` reads it.
- `enforcer conformance` files its graph with the `slug` the server requires (it failed with `HTTP 400 slug is required` against prod).
- `enforcer conformance --status` reads the verdict from the run (`run.verification`), where the server puts it.
- the dispatch preflight acceptance lint skips `{"check": ...}` rows instead of stringifying them to `[object Object]` and refusing the graph.

## 1.9.0

- New `enforcer conformance` command and docs/CONFORMANCE.md: files a per-harness conformance graph in the smoke repo and prints a pass/fail table against the PROTOCOL version.
- Tests: `test/credentials` clears `GOVERNOR_HOME`, `ENFORCER_HOME` and `ENFORCER_PROFILE`, so `npm test` passes in a shell that exports them.
- Dispatcher: the CLI header documents `data.needs_person` on exhausted nodes (#361).
- Dispatcher: workers use the claim card's branch; worktrees are `<repo>-<plan code>-<key>` and created under a repo lock; exhausted nodes are completed `failed` with `data.needs_person`; `over_cap` stops a worker; a rejudge-verified verdict is not relaunched; remediation resumes the prior clean claude session (#360).
- Named GitHub checks: an acceptance row `{"check": "github.pr_merged" | "github.checks_green" | "github.pr_untouched"}` runs `gh pr view` / `gh pr checks` as argv (read-only GH_TOKEN) and posts a runner record with the fields the server decides from; a gh failure posts no record.
- Named repository checks: an acceptance row `{"check": "repo.<name>"}` runs the argv `.enforcer/checks.json` declares (no shell, minimal environment, optional `env.PATH` prefix inside the checkout or `$HOME/.cache`) and posts a runner record `{kind: "check", source: "runner", name, exit, output}`; the report hook strips `source: "runner"` from worker-supplied evidence, and `enforcer evidence run` prints which rows were manifest checks.

## 1.8.2

- Receipt hash v2: once the control plane's receipt ingest answers with `Enforcer-Receipt-Hash-Versions: 1,2` (enforcer-governance#77), new receipts carry `"hv": 2` and are hashed as `sha256("enforcer-receipt/v2\n" + prev + "\n" + JCS(receipt))` over RFC 8785 canonical JSON (`core/jcs.mjs`, `core/chain.mjs`), so any language can recompute them; until then, and again if an answer drops the header, the governor writes v1 exactly as before, and v1 and v2 lines verify as one chain. The shipper labels v2 records `enforcer.receipt.hashv = "2"`. `enforcer governor verify` now also reports lines missing from the end against the newest receipt the control plane acknowledged (`outbox.json` `ackedHash`, which survives the governor carrying on after a cut), and treats an unhashed last line as a break, even one marked `chained: false`. The receipt schema gains `hv`.

## 1.8.1

- Dispatch mints and revokes worker credentials on v3 (`/api/v1/enforcer`) instead of the graph service, which has no `/agents` routes: with `ENFORCER_WORKER_AGENT_ID` set, every worker mint had failed closed and the node never launched.

## 1.8.0

- Gemini CLI is a fourth, experimental dispatch harness: `--harness gemini` launches `gemini -p -o stream-json --approval-mode yolo`, `geminiEvents` parses its stream (from a recorded fixture), and `enforcer harness install gemini` prints the `gemini mcp add` command that wires the graph MCP server; DISPATCHER.md lists what Gemini cannot run (hooks, per-launch MCP config, turn and budget flags).

## 1.7.2

- Codex: hooks no longer report `Failed` on a codex-cli 0.164 run once approved. Under `--harness codex` every answer is cut to what Codex's parser accepts per event (SessionStart sent Claude Code's `hookSpecificOutput.env`, which Codex rejects), a governor `ask` is a deny (Codex fails an ask and runs the call unasked), and the SessionEnd timeout is Codex's 3s cap. `enforcer doctor` names a missing or stale Codex hook approval (Codex refuses to start a plugin hook whose approval no longer matches the installed plugin, and reports it Failed). Hook fixtures are recorded from a real Codex, and `scripts/codex-hooks-e2e.mjs` checks the hooks end to end against one.
- `enforcer logout` now clears the harness telemetry keys: it revokes each cached ingest key with Enforcer where the sign-in may (the default sign-in lacks `enforcer:agents-credentials.destructive`, so those are named and left to expire), deletes `~/.enforcer/ingest-keys.json`, and removes the key from the Codex `[otel]` block, the Gemini CLI `.env` block and OpenClaw's `diagnostics.otel`, without recording an opt-out (the next sign-in turns telemetry back on). The dispatcher now reads a minted worker credential's id from v3's `data.credential.id`, so it is revoked when the worker exits instead of living its full day, and warns when the id is missing.
- Codex and Grok sessions started within about a minute of each other no longer share one governor agent id: their session ids are UUIDv7, whose first 8 characters are a timestamp, so the agent id (receipts, budgets, the brief, the status line) now takes a UUIDv7's last 8 hex characters for those two harnesses, exactly as enforcer-governance's `session_id_key()` keys their telemetry (migrations 040 and 042). Claude Code, Cursor and every UUIDv4 id are unchanged.

## 1.7.1

- Ingest keys mint against the real enforcer-v3: the agent card sent only `description` (v3 rejects any other card key with 422 invalid_card, which broke every harness key in 1.7.0). The test fake now enforces v3's card rules.
- The locked MCP tool list now matches enforcer-v3-mcp 732bd74 (0.10.29): adds `add_task`, `remove_task`, `rename_task`, `rename_plan` and `restore_task` (write) and `gvnr_panel` (read), editing a plan inside the chat and the ChatGPT side panel, all in the gvnr profile.

## 1.7.0

- Codex: the enforcer plugin now turns on Codex's own OpenTelemetry export to Enforcer governance by default (events and metrics with full `/v1/logs` and `/v1/metrics` paths, metrics no longer to OpenAI's statsig, traces off, no prompt text or tool output), authenticated with the machine's Codex ingest key in a 0600 `config.toml`; written at Codex session start and sign-in, shown by `enforcer governor telemetry status`, turned off with `enforcer governor telemetry codex off`. Depends on the ingest-key module (#338).
- Gemini CLI: the repo root is a Gemini extension (enforcer MCP server, SessionStart hook), and its telemetry goes to Enforcer governance by default after sign-in, authenticated with a gemini-cli ingest key in ~/.gemini/.env (0600), with prompt/response text, argv and traces kept out; `enforcer gemini telemetry on|off|status`. Depends on the ingest-key module (#338).
- Hermes Agent plugin (`enforcer/harness/hermes`): sends Hermes session, model-call (tokens and cost), tool and sub-agent telemetry to governance as `hermes.*` OTLP logs and metrics with the machine's ingest key, on by default; `hermes enforcer status | telemetry off | mcp`.
- Telemetry-only ingest keys for harnesses that take a fixed OTLP header (Codex, Gemini CLI, Hermes, OpenClaw): `src/ingest-key.mjs` (`ensureIngestKey({harness})`, `ingestHeaders(harness)`, `INGEST_SCOPE` = `governance:ingest`, `OTLP_BASE(baseUrl)`) and `enforcer ingest-key --harness <h> [--json]` find or create a v3 agent `<harness>@<hostname>` under the signed-in account and issue it a credential carrying `governance:ingest` alone with the harness on the credential, cached per harness in `~/.enforcer/ingest-keys.json` (0600, atomic). The key is checked with v3 at most hourly, replaced by a freshly issued one with under 7 days left (the old one expires on its own; no rotate/revoke, so no `.destructive` scope), minted again when revoked, and never replaced when the agent is disabled in the console (the off switch); at most two live keys per harness. The default browser sign-in (`work`, and `plan`) now asks for `enforcer:agents.write` and `enforcer:agents-credentials.write` so the plugin can provision these keys without a second consent; an older sign-in gets `insufficient_scope` (CLI exit 5) telling it to log in again. CLI exit codes: 0 ok, 1 failed, 2 usage, 3 signed out, 4 agent disabled, 5 log in again.
- OpenClaw: the enforcer package is now a native OpenClaw plugin (`openclaw plugins install enforcer --marketplace instruxi-io/agent-plugins`): the Enforcer MCP server (OAuth, `openclaw mcp login enforcer`), the skills, and telemetry on by default — the Gateway points OpenClaw's diagnostics-otel exporter at Enforcer governance (metrics only; no traces, logs or content) with this machine's telemetry-only ingest key, rewrites it on rotation, leaves another collector alone, and turns off with `plugins.entries.enforcer.config.telemetry=false`; `enforcer harness <install|status> openclaw`.

## 1.6.0

- Codex workers are now experimental: `codex exec --json` streams are parsed (recorded fixture test/fixtures/codex-exec.jsonl), so `--harness codex --experimental` launches and is reaped.
- Telemetry headers no longer go stale inside Claude Code's 10-minute header cache: the OTel helper now refreshes any OAuth token that would expire before Claude Code next calls it (debounce + 2 min, derived from the debounce the adapter writes), instead of only within 60s of expiry, which let the last minutes of each window export with an expired token and be dropped as 401s. The shim's actual entry point, lib/governor/bin/enforcer-headers.mjs, now delegates to bin/enforcer-headers.mjs; MCP and hooks keep the 60s skew.

## 1.5.0

- `enforcer dispatch <graph> --allow-lint-warnings` no longer kills the dispatcher at birth: the flag is preflight-only and was forwarded to `dispatch run`, which refused it (`Unknown option`). 1.4.0 regression from the acceptance preflight.
- The locked MCP tool list now matches the connector on production (enforcer-v3-mcp ca3b432, 0.10.23): adds `graph_messages` (read) and `graph_post` (write), the plan discussion, in the graph and workflow profiles.
- Cursor (experimental): a Cursor hook target, `hooks/cursor/shim.mjs` with `hooks/cursor/hooks.json` for all ten Cursor agent events, a `.cursor-plugin` manifest and marketplace, `enforcer harness install|uninstall cursor [--repo <dir>]`, harness `cursor` in config and receipts (agent `cursor:<8>`), and a tolerant Cursor usage reader. Hooks only: Cursor's OpenTelemetry export is deferred. Under Cursor, a preToolUse or subagentStart ask is a deny that says approval is required (Cursor does not enforce ask); one decision per Cursor event when several hooks fire for it (an O_EXCL marker per event and call id, so the plugin, an installed hooks.json and Cursor's imported Claude Code hooks never count a call twice); `harness install cursor` refuses beside another enforcer install unless `--force`, and backs up an existing hooks.json before its first write; subagentStart fails closed; spend with no token figures is `unmetered` and unknown Cursor models `unpriced:<id>`, not $0 or Opus.
- dispatch: a claude worker on a route with an endpoint gets that endpoint's environment (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` from the route's `token_env`, every model alias set to the route model, nonessential traffic off) and loses the operator's `CLAUDE_CODE_OAUTH_TOKEN`, Bedrock/Vertex switches and `ANTHROPIC_API_KEY`. The token is never in argv and is redacted from logs. Routes without an endpoint are unchanged.
- The dispatcher chooses each worker's harness at launch and keeps it on the worker and in pids.json; reaping, the turn count, shutdown and orphan reaping read that harness instead of --harness (still the default for every node), and a pids.json from an older dispatcher reads as claude.
- The dispatcher reads a per-tier route table (--routes, ENFORCER_ROUTES, the graph's node_defaults.routes, or <config home>/dispatch/routes.json; --no-routes ignores them): each tier gets a harness, model and optional endpoint by the precedence in docs/graph/ROUTES.md, an endpoint is probed at /v1/models (cached --route-probe-ttl, default 60 s) with a per-route fallback (wait holds the node without spending an attempt, route:<tier|harness> reroutes), a bad table or a route on an unsupported harness exits 5 at startup, and preflight and dispatch status show the routes; `enforcer dispatch` no longer passes --model sonnet when none was given, and status shows each tier's model (mechanical is sonnet, not haiku).
- Dispatched workers with their own credential keep their governor receipts in a lane of their own (`~/.config/enforcer/governor/agents/<id>`, one per agent account per machine) and ship them under that credential only; the dispatcher ships the lane's tail before revoking a minted token. Before, the machine's single receipt outbox was shipped by whichever process ran next, under its credential, so one dispatched run showed up as two sessions under two accounts (decisions under the operator, telemetry under the agent).

## 1.4.0

- The `enforcer` CLI now ships as `@instruxi-io/enforcer` on GitHub Packages, published from the same `enforcer/` tree on a `v*` tag. Install docs show the `.npmrc` registry and token lines.
- Codex: a native `.codex-plugin/plugin.json` manifest (hooks → `hooks/codex/hooks.json`, MCP → `mcp.json`, skills), which `codex plugin add enforcer@instruxi` reads instead of the `extensions.com.openai` overlay; `npm run bump` edits it as the seventh manifest. Verified on 2026-10-27: Codex discovers the hooks (trust is granted in the `/hooks` UI); the enforcer MCP server does NOT attach yet (`initialize` is refused with `invalid_token` after `codex mcp login enforcer`) — tracked as a follow-up on the MCP server.
- `enforcer dispatch` started through the Grok/Codex `enforcer` shim now hands off to the installed Claude Code plugin's dispatcher. The shim runs a runtime copy (`~/.config/enforcer/<harness>/<VERSION>`) that Claude Code cannot load as `enforcer`, so every worker died at once with `--agent 'enforcer:graph-worker' not found`, on that copy's older code. Preflight's `worker-plugin` line now fails instead of printing ok when workers would get such a copy.
- Install docs now list only the native commands for Claude, Grok and Codex plus the CLI from GitHub Packages (`npm i -g @instruxi-io/enforcer`); `enforcer harness install` is no longer documented as an install path. The manifest test now checks the Codex marketplace entry, hook file paths, both MCP files and hook command paths.
- `enforcer dispatch` preflight now has an `acceptance` check: every open node of a dispatchable type has its acceptance lines linted by the graph's lint endpoint, and any warning (or a task/bug/chore with no acceptance lines, `acceptance_missing`) fails preflight with one `<key>: line <i> <code> — <text>` line per finding, before anything is spent. `--allow-lint-warnings` turns the failure into a warning; `enforcer plan check` takes the same flag and reports the same findings.
- `enforcer harness install|uninstall <grok|codex>` is now one manifest-driven migration off the old runtime copy and the `~/.local/bin/enforcer` shim: it removes what the old manifest lists, restores recorded `.enforcer-bak-*` files and prints the native install command (nothing is written when there is no manifest). The copier and `src/shim.mjs` are gone; `enforcer doctor` reports a leftover copy as `old runtime copy at <dir>: run enforcer harness uninstall grok`.
- enforcer: design doc `docs/graph/ROUTES.md` for per-tier routes (harness, model and optional endpoint per tier, precedence, endpoint fallback, worker env, pids.json, preflight/status); no code yet.

## 1.3.29

- The locked MCP tool list now matches the connector on production (enforcer-v3-mcp a9fa0c5, 0.10.15): adds `keep_document_version`, `send_by_email` and `used_document` (write, gvnr profile), the GVNR documents and act-by-email tools.
- The test suites no longer put real desktop notifications on the developer's screen: the dispatcher's `notify-send` now honours `ENFORCER_DISPATCH_NOTIFY=0`, which the test preload and runner set. Users can set it too, to keep the `ATTENTION` log lines without desktop pop-ups.

## 1.3.28

- The locked MCP tool list now matches the connector on production (enforcer-v3-mcp 0da9572): adds `change_budget` (write, gvnr profile), the GVNR spend-limit tool.

## 1.3.27

- The enforcer plugin's locked MCP tool list now matches the connector on production (enforcer-v3-mcp 2d60cef). It adds the GVNR tools `table_state`, `check_work`, `hand_over`, `log_decision`, `end_shift`, `fill_scorecard`, `suggest_recipe_change` and `decide_recipe_suggestion`, and six live tools the old list was missing (`graph_decide`, `graph_overview`, `graph_recall`, `plan_link`, `start_plan`, `update_task`). The version check no longer reports them as unknown.

## 1.3.26

- The governor's `deploy.publish` and `git.rewrite_history` rules now match only when the deploy or reset is the command itself. Unanchored, they fired on any mention of the words: on one machine every one of the 35 shadow hits in a fortnight was a `grep "terraform apply"` over docs or a log, with no deploy among them. `terraform -chdir=<dir> apply` and `git -C <dir> reset --hard` still match.

## 1.3.25

- The governor speaks plain English to people: allow, ask and block reasons describe the effect in everyday words (technical term in brackets), give money as amount, limit and period, and say what to do next. With a person present the Allow dialog shows only that sentence; headless sessions keep the machine line first, and stderr and receipts carry it as before. Messages name commands that exist in this plugin (`/enforcer:governor resume`, `/enforcer:governor limit 40`), and `resume` is now an `enforcer governor` subcommand.
- The governor README now covers Codex and Grok Build: install pointers (Grok marked experimental, Codex not yet run live), harness-specific spend readers, `codex`/`grok-cli` in receipts, summary-receipt token counts, and session registration (provenance levels 2–3). Docs only.
- Docs: `docs/HOSTED_DISPATCHER_TEMPORAL.md` proposes running the hosted dispatcher's loop and lease as Temporal workflows (one per graph, one per launch, durable attempts and holds, sandbox reattach after a worker restart), building on HOSTED_DISPATCHER.md. A design for review; nothing is implemented.

## 1.3.24

- Claude Fable 5.1, Mythos 5.1, Opus 5.5, Sonnet 5.5 and Haiku 5.5 are priced at Anthropic's published rates, each with its own cache-read rate (0.05x input on the 5.5 family, 0.025x on 5.1), and Haiku 5.5 at its higher rates for any request whose prompt is over 100,000 tokens. Unlisted, Haiku 5.5 had been metered as Opus 5 (50x high) and Fable 5.1 as Opus 5 (2x low). The Claude Code transcript reader now prices each message at its model's own rates instead of one weighting for every Claude model; a cursor kept by an older reader is read again once. Verified against Claude Code's own figure for a Haiku 5.5 session ($0.0042030).

## 1.3.23

- Summary receipts now carry the session's token counts as measured (`usage`: input, output, cache_read, cache_write, and Grok's reasoning), beside the dollar figure. Dollars are counts times a price table that can be wrong (an unlisted model such as Haiku 5.5 is priced as Opus); the counts let governance read the session without trusting it. The Claude Code, Grok and Codex readers all keep them; a cursor saved by 1.3.22 is read again from the top once so its counts are complete.

## 1.3.22

- Spend limits now work under Grok Build and Codex: the governor reads each harness's own session log (Grok's per-turn costUsdTicks, Codex's cumulative token_count priced at the turn's model) instead of the Claude Code reader, which found $0 there.

## 1.3.21

- Acceptance lines now run in two shapes graph workers write all the time, so the judge sees their output instead of a "not run" note: `grep -m N` (also `-mN`, `--max-count=N`), and a count threshold `test $(grep -c <literal> <one path>) -ge N` / `test $(wc -l|-c <one path>) -le N` (`wc -c < <path>` too). Still no shell: the inner command must be a single `grep -c` or `wc` on one path in the checkout, runs as argv, and the plugin does the comparison, printing `count 14 -ge 10: true` as evidence.

## 1.3.20

- **`enforcer dispatch` honours `--allow-browser-signin` and `--agent` at preflight**: the preflight identity check never received either flag (or `--workers`), so every plan estimated over 2 h failed it whatever was passed, and `--agent <name>` placed before the graph id was taken for the graph. Both flags now reach preflight as they reach the dispatcher.

## 1.3.19

- **Agent ids name the harness**: a session's agent id is `grok:<8>` under Grok Build and `codex:<8>` under Codex, not `claude:<8>` for every harness. Receipts, the SessionStart attribution and registration, local state and the status line all use the same id, and `/resume <8>` finds an agent under any of the prefixes. Release only after enforcer-governance migration 016 is deployed (instruxi-io/enforcer-governance#27).

## 1.3.18

- Receipts and session registration now name the harness actually running: Grok Build sessions record `grok-cli` and Codex sessions `codex` (Codex loads its own `hooks/codex/hooks.json`, the Claude Code hooks plus `--harness codex`), where every receipt used to say `claude-code`. Codex sessions now register with the control plane. Codex will ask to re-trust the plugin's hooks once after this update.

## 1.3.17

- The governor's session start now also announces the session under the harness actually running it (Claude Code by `CLAUDECODE=1`, Grok by its shim's `ENFORCER_HARNESS`) with its full session id, so the control plane can hold that session's telemetry to that harness (enforcer-governance session registry, provenance level 2). Codex sets no marker yet and announces nothing; the project attribution is unchanged.
- The repo is now `instruxi-io/agent-plugins` (was `claude-plugins`); install commands, plugin `repository` fields and the receipt schema `$id` use the new name. GitHub redirects the old one, so existing marketplaces keep updating, and the marketplace name stays `instruxi`.

## 1.3.16

- When a plan waits on a person (a ready gate, an open review item, a node failed on a human decision), the `enforcer:graph` skill and `/enforcer:dispatch` now ask in the same turn with `AskUserQuestion`, or give the filled-in `! graphwatch decide|resolve` command, instead of ending on a passive list; the dispatcher's `ATTENTION` line and `enforcer dispatch status` print the exact answering command per item.

## 1.3.15

- Browser sign-in (`/enforcer:login`) no longer ends with `Sign-in failed: how is not defined`: a duplicated block of command branches from #268 is removed, so the real sign-in output (granted scopes, workspace, wrong-workspace hint, reconnect step) prints again.
- `/enforcer:login` registers this machine with Enforcer once and reuses that registration on every later sign-in (kept in `credentials.json` as `oauth_client`, which `logout` leaves in place). Consent on the server is per account and per client, so a client registered afresh on every sign-in left every other workspace's account without consent for it, and `/enforcer:workspace switch` answered `consent_required` for all of them. Now one sign-in per workspace is enough, after which switching between them works in both directions (with enforcer-v3 #523, which clips the switch to the target workspace's consent instead of refusing). A saved client the server no longer knows, or one from another server, is registered again; the sign-in says which happened.

## 1.3.14

- Dispatched workers get this plugin's `bin` first on PATH, so `enforcer` inside a worker is the dispatcher's own version rather than a stale harness shim; acceptance lines may run `pnpm [-C dir] [--filter pkg] test|lint|format:check|typecheck` (and the same after `run`), as npm already could.\n

## 1.3.13

- Acceptance lines run for the report are final records: `enforcer evidence run` output is captured one record per line (`line`), listed last and never cut by the cap; the report hook skips a line that already has one instead of noting it as unfinished, and tells the worker to run the lines itself before reporting.

## 1.3.12

This release keeps the dispatcher alive through a graph 404 and makes stranded nodes visible in `enforcer dispatch status`.

- The dispatcher now retries a 404 for ten minutes (--api-grace) instead of exiting on the first one, and `enforcer dispatch status` names stranded nodes (lease lapsed, with how long), running nodes with no dispatcher, gates that hold a run and quiet workers apart from live workers (#273).

## 1.3.11

This release makes `governor verify` report every broken receipt and how many still chain.

- Governor verify now names every broken line, counts how many lines still chain and says whether the last line is the recorded head; a broken record still fails with exit code 1.

## 1.3.10

This release makes switching sign-ins reach the tool server: login revokes the replaced token and tells you how to reconnect.

- Login now revokes the previous access token when a sign-in replaces one, and prints the reconnect step (docs/KNOWN_ISSUES.md Switching sign-ins).

## 1.3.9

This release is the audit fixes: acceptance lines stay inside the checkout, credentials cannot be redirected by a repo file, compaction is redacted, human latches survive, and attend rings reliably.

- Dispatcher: attend rings for every new item (gates keyed by epoch, seen set pruned) and during holds, reuses the tick's frontier, reaps only verified orphans; acceptance timeouts kill the process group; session hook shares one deadline.
- Eviction keeps human-set latches, the organisation floor is served stale instead of expiring, shipOn and adviseModel read as booleans, and PostToolUse peeks one key.
- Acceptance allow-list: grep -R is no longer allowed (it followed symlinks out of the checkout), plan check refuses an unsafe data.repo, and the gh pr view shape runs with the operator's GH_TOKEN or skips.
- Compaction summaries are redacted before they are written to graph memory, a cached context pack is re-hashed on every 304, and the node-scoped fallback runs only on a 404 or 405.
- Hooks refuse a repo graph.json that names a foreign host or a non-ENFORCER_/GRAPH_ key variable; a failed worker token mint no longer falls back to the agent key, minted tokens are revoked on exit, workers get an empty ENFORCER_HOME, and *.log streams are redacted.

## 1.3.8

This release stops the governor storing raw tool-call history, so its state file stays small.

- The governor no longer records or keeps the per-agent raw tool-call history (recent).

## 1.3.7

This release stops the governor's state from growing with every session and lets the dispatcher cap a worker's context.

- enforcer dispatch run --autocompact auto|100000..1000000 (or ENFORCER_DISPATCH_AUTOCOMPACT) caps a claude worker's context; off by default, and the done line counts compactions.
- The governor state file stays small: idle agents are evicted after sweepDays, `recent` and `unmapped` are capped, and the scratch sweep also runs from PreToolUse once a day.

## 1.3.6

This release makes dispatched workers actually receive the context pack, and say why when they cannot.

- Dispatched workers get ENFORCER_BASE_URL and fetch the context pack from the graph's own route, and print one stderr line saying why when no pack is injected.

## 1.3.5

This release makes workers start with the graph's context pack and turns compactions into graph memory.

- Scout: documents the claude --autocompact flag and its measured cost (CONTEXT_BUDGET.md).
- enforcer dispatch run --attend rings (ATTENTION line, notify-send) when a review item or ready gate needs a person, stays up while waiting, and dispatch status shows needs you.
- Workers start with the graph's context pack (SessionStart), PreCompact writes graph-scoped summary observations, and dispatch gains --context on|off.

## 1.3.4

This release makes a gate a human decision: a person decides it with graph_decide, and a worker never claims or reports one.

- A gate is decided by a person with graph_decide, never claimed or reported by a worker: the governor classifies graph_decide as a write, and the report hook runs no acceptance line for a gate node.

## 1.3.3

This release makes the hooks cost far less per tool call: the pre-tool-use hook loads only what it needs, so the governor adds a few milliseconds instead of tens with decisioning off.

- The pre-tool-use hook is cheaper with decisioning off: the tenant lookup, shipper, HTTP client and attribution load lazily, and capability patterns compile straight to native code (`--no-regexp-tier-up`), so the shadow evaluation costs about 5 ms instead of about 23 ms; median overhead above bare node (`node enforcer/scripts/bench-hook.mjs`, before and after interleaved) went from 29-34 ms to 26-32 ms on a quiet machine and from 73-79 ms to 61-68 ms under load, with decisions and receipts unchanged (golden in enforcer/test/hook-latency.test.mjs).

## 1.3.2

This release makes acceptance evidence visible to the judge: pull request lines resolve and escaped literals match, and plan check flags lines that will not be run.

- Evidence runs resolve <n> to the node's pull request and match escaped literals (\t, \n, \\) in quoted output.
- enforcer plan check now prints a WARN with a specific hint for every acceptance line that will not be run, ends with a summary line, and exits 1 on skipped lines with --strict.

## 1.3.1

This release is security hardening from an independent audit: the governor fails closed when its config is unreadable, the organisation floor cannot be redirected away, and an environment variable can no longer silently turn rules off. Telemetry never exports prompts, and the dispatcher only runs allow-listed acceptance commands.

- Acceptance lines from a graph run only when they fully match a short shared allow list of read-only command shapes (src/acceptance-allowlist.mjs), without a shell, with a minimal environment and a temporary HOME, in evidence run, plan check, the report hook and the landing completion.
- A merge node lands only a pull request in its own data.repo (or --merge-allow) whose head is graph/<key of this graph>, the lander gets the worker env allowlist, orphan reaping verifies start time and launch nonce before killing, and node keys and repos are validated in worktreeFor, mcpConfigPath and preflight.
- Workers receive a minted worker token (not the agent key) when ENFORCER_WORKER_AGENT_ID is set; startup removes stale mcp configs and redacts old logs; the state dir is 0700; the env passes named CLAUDE and LC variables only.
- The whole repository is now licensed under FSL-1.1-ALv2 (root LICENSE, package licence fields, README section); the governor already was.
- Data minimization: `telemetry on` removes OTEL_LOG_USER_PROMPTS and OTEL_LOG_TOOL_DETAILS (status warns) and keeps the settings file mode; governor dirs are 0700 and files 0600; verify fails when receipts.jsonl is missing but state has a head; no health fetch without a credential; the report labels built-in rules by their code.
- Governor docs, collector config and receipt schema now match the code: localhost receivers, correct receipts path, no debug exporter, strict receipt schema.
- Governor: an environment `on` (ENFORCER_GOVERNOR_RULES, _BUDGET, _POLICY) always turns a check on, but an environment `off` is honored only when config.json sets the new `allowEnvOff` setting; an ignored `off` or an unrecognised value prints one stderr notice per process and shows in `governor status` and `governor config`.
- Governor fails closed on an unreadable or garbage config.json (capability rules stay on, one stderr notice), keeps the organisation floor cache at a fixed per-user path that GOVERNOR_HOME and ENFORCER_CONFIG_HOME cannot redirect, keeps the last floor on an ENFORCER_API_KEY change until a refresh succeeds, and asks before chmod, mv, rm or ln against the governor directory (rule governor.home).
- A boolean setting reads one way everywhere (true/on/yes/1 and false/off/no/0, any case), so governor status cannot disagree with the gate; an organisation floor sent as a string is honored; an unrecognised value is ignored with a notice.

## 1.3.0

The governor now reports first: decisioning (capability rules, spend and rate checks, tenant policy) is off by default and only on when configured. This release also adds a linter, formatter and type check to the test run, and improves doctor and the Grok install.

- dispatch --agent now gives workers the agent key as ENFORCER_API_KEY too, so claims made through the MCP tools are attributed to the agent and not to the operator's saved sign-in.
- dispatch --agent now gives each claude worker its own MCP connection (a 0600 per-run config with the agent key, launched with --strict-mcp-config), so a stored /mcp sign-in can no longer make claims as the operator; the key is redacted from worker logs and the file is removed when the worker exits.
- enforcer dispatch run takes --worker-rules on|off (default off) and tells you which mode workers run in.
- enforcer doctor reports hook commands whose script path is missing and a Grok runtime older than the plugin.
- doctor: the dead-hook path test compares native paths so the Windows CI job passes.
- enforcer doctor lists project-scope plugin installs whose directory no longer exists (report only).
- doctor builds hook script paths with the native separator, so the dead-hook check passes on Windows (it merged red in #204).
- The governor reports first: a fresh install has decisioning off (budgetOn, rulesOn and policyOn default to false), still writes a receipt for every call (allow, code checks_off), and an organisation's on still wins.
- ENFORCER_GOVERNOR_RULES, ENFORCER_GOVERNOR_BUDGET and ENFORCER_GOVERNOR_POLICY (`on` or `off`) turn a governor check on or off for one process tree over config.json, under any organisation floor; `governor config` marks them with `~` and `governor status` names them.
- The governor README now leads with reporting (status, report, receipts, OpenTelemetry) and documents decisioning as opt-in.
- The governor receipt line format is now a written, tested contract (otel/receipt.schema.json) for the OpenTelemetry collector.
- The governor no longer does loop detection (jev-hooks owns it): loopOn, loopLimit and loopWindow are retired settings and identical repeated tool calls are allowed.
- Add `enforcer governor report [--since 24h|7d|30d] [--json]`: offline summary of spend, tools, errors and decisions from local cost files and receipts.
- The governor's settings can be changed with enforcer governor set, enable, disable and telemetry, and /enforcer:governor.
- The governor records what its capability rules would have decided (`would` on each receipt) while decisioning is off, under the new `shadow` setting (on by default); it never blocks, asks the tenant policy or reads spend.
- `enforcer governor status` now opens with a Decisioning: ON or OFF line, repeated once in the session-start notice.
- `enforcer harness install grok` takes --graph-only, --no-hooks, --no-agent and --skills, records them in its manifest, and a plain reinstall reuses them.
- Add Biome as the linter and formatter (npm run lint, npm run format:check), run as suites of npm test, and format the tree once.
- Login presets now ask only for scopes the server offers (plan uses graph-graph-templates.write) and `--for agents` covers agent and key creation.
- `login status` lists the granted scopes, which capability families they cover, and the exact `enforcer login --for ...` command for each missing one.
- `enforcer event <name> [--graph-only]` is now the one hook command for Claude Code and Grok; `enforcer hook` stays as an alias of `--graph-only`.
- Add a real claude -p worker end to end test (skipped without ENFORCER_REAL_CLAUDE=1 and ANTHROPIC_API_KEY) with a shared stub graph server.
- `npm run bump <version>` now folds changes/*.md into a new CHANGELOG.md section and deletes them, and `node scripts/release.mjs notes <version>` prints that section (release-fold-fragments).
- Every read of the API base URL now goes through src/config.mjs, and a test keeps it so.
- The hand-written plugin source (src, lib/governor, lib/graph, hooks) is now type-checked in the test run (tsc checkJs baseline).

## 1.2.0

Dispatched workers can run on their own agent credential instead of your browser sign-in, run the code under test rather than the installed release, and report evidence that survives the hook's time limit. The report hook no longer loses evidence to NUL bytes or timeouts, long commands keep their lease, and the nightly smoke now actually runs.

- `enforcer dispatch --agent <name>` runs workers on a Tier 2 agent credential (key from the OS keychain or ENFORCER_AGENT_KEY); preflight prints the identity and refuses a browser sign-in for a plan over 2 hours without --allow-browser-signin (dispatch-agent-credential).
- `enforcer dispatch` launches each worker with `--plugin-dir` for its own checkout and a per-launch `--settings` that disables `enforcer@instruxi` for that child; preflight reports the plugin root and version workers will run; DISPATCHER.md documents the channel (worker-plugin-dir-override).
- Decision (2026-10-07): option B. Workers run the code under test, the dispatcher's checkout, not the installed release. Rejected: A (a prerelease marketplace channel: a second release train to maintain) and C (a patch release per governor change: tried this week, still lagged by the install step).
- `enforcer dispatch prune [--yes]` returns: removes worktrees whose PR merged and no live worker holds (dry run without --yes), also when the remote branch is already deleted (dispatch-prune-command).
- The dispatcher re-reads the node's current status and the latest run's verdict (polling while pending) after a worker exits, so a verified attempt is never logged FAILED and a done node is never left for a person (dispatcher-verdict-misreport).
- A succeeded graph_report now runs the node's acceptance commands (read-only allow-list, 120 s each, isolated env) and prepends their output to the evidence, failing first, so a true criterion is not rejected for a missing `ls` (report-attaches-acceptance-evidence).
- The report hook runs a node's acceptance lines within a 15 s budget (8 s per line, cheap read-only lines first) so it never overruns the PreToolUse timeout and drops the evidence it was attaching.
- An acceptance line the report hook's budget cuts short is attached as a note, not as a failed command record, so the judge reads the worker's own run of it instead.
- The report hook strips NUL bytes from the report and evidence, which the server cannot store and which made it refuse whole reports with 500.
- Long tool calls no longer lose the lease: PreToolUse on Bash starts a detached ticker that heartbeats every lease/3 until the call ends, the session ends, or a heartbeat answers anything but ok.
- A refused OAuth refresh is retried once, a refresh lock held by a dead pid is reclaimed, `login status` names the sign-in age and when it stops refreshing, and SessionStart and dispatch preflight say "sign in again" instead of blocking silently.
- A fresh install now creates the state dir 0700 regardless of umask, so `enforcer doctor` passes its own state-dir check.
- The last two hand-written API calls (MCP health in the version check, acceptance lint in plan check) go through the shared API client; the spec lock is refreshed so the lint endpoint is in graph.d.ts.
- The nightly smoke runs on a GitHub-hosted runner against the latest Claude Code CLI, with no credentials, instead of a self-hosted runner that never existed.
- Windows suites pass: tar gets --force-local for drive paths, Grok hook JSON is serialised not templated, tests use fileURLToPath and path-agnostic comparisons, and the win32 quarantine entries are gone (windows-suite-portability).
- test: heartbeat ticker tests no longer race the spawned ticker over the run file (macOS flake)

## 1.1.0

One runtime (the Python graph code is gone), generated API clients, a contract test against the server spec, and operations tooling.

- Supply chain: jev-hooks marketplace entry pinned by sha, workflow actions sha-pinned, Dependabot for actions and npm, `npm run sbom` (CycloneDX), ruleset check in the release checklist.

- enforcer-governor catalog entry is now an inert alias stub (aliases/enforcer-governor), so it no longer double-fires beside enforcer.

- - One shared Node API client (lib/api/client.mjs): timeouts, retry with jitter and Retry-After, X-Graph-Client/X-Request-Id on every call, typed ApiError; all Node callers routed through it.
- - Generated TypeScript types and openapi-fetch clients under lib/api from the pinned specs (npm run gen:api), with a staleness test and tsc in npm test.
- - The MCP tool manifest lives in the spec lock: check-allowlist reads it (with a per-profile view), the vendored fixture and the soft MCP_MANIFEST_TOKEN step are gone, and tool-result shape tests cover graph_next_work and graph_heartbeat.
- - Spec lock: pinned OpenAPI specs and the MCP manifest for every server the plugin calls, with a sync script and a test that fails on drift (#135).
- A checked-in manifest of every API call the plugin makes (test/contract/used.json, from scripts/extract-api-usage.mjs) and a contract test of it against the pinned specs on every run and against the deployed and main specs nightly (contract-nightly); the two audit drifts are recorded as known drift.
- CI runs on Ubuntu, macOS and Windows with a per-suite runner (skips with reasons, quarantine list, JUnit), p95 timing helper, and a nightly real-harness smoke job.
- - One config resolver (src/config.mjs, docs/CONFIG.md): base URL precedence flag > ENFORCER_BASE_URL > saved sign-in > default across hooks, login, doctor and the dispatcher; named errors for malformed env vars; docs/SELF_HOSTED.md recipe.
- - One run id joins the worker run, its PR, the judge's evidence and the governor receipts: X-Enforcer-Run on API calls, GRAPH_RUN_ID in worker env, graph_id on receipts, run_id on evidence items and hook log lines, and an Enforcer-Run footer on PR bodies.
- - Exit code 6's failed/denied list is recomputed from current graph status (failed or needs_review), not the session's denial memory; exit 0 when none remain.
- - `graph-dispatch prune` now removes a merged node's worktree even after the lander deleted its remote branch (PR found by head sha) and lists every directory with a classification instead of skipping silently.
- - The dispatcher logs JSONL (ts, level, event, key, run, fields) to dispatcher.jsonl beside the human dispatcher.log; worker streams are 0600, redacted on exit, and pruned on start past 14 days or 2 GB.
- Docs truth pass 2: graph README, WORKER_BRIEF, CANONICAL_RELEASE and README alias table match the current layout (lib/graph, src/graph, `enforcer event`, no plugin dependency); test/docs-truth.test.mjs guards removed paths and versions.
- - One error mapping (src/errors.mjs) from server machine codes to user and model messages: each code is announced once per session and logged locally, and the server's warnings[] (hooks_inactive, client_outdated) are surfaced once.
- Added `enforcer evidence run <graph>:<node>`: runs a node's acceptance lines (Go test flags, placeholders, cd prefix, one retry on collision, PR lines skipped) and prints evidence items; the dispatcher's landing completion, plan check and the graph skill use it.
- - test: the governor-denial dispatcher test no longer shadows the module it tests.
- - Governor: the headless-worker rules are one named profile (`lib/governor/profiles/headless-worker.mjs`: allow, deny, loop, spend, untrusted framing) that `core/worker.mjs` evaluates; the dispatcher sets `ENFORCER_PROFILE=headless-worker`; one adversarial test replays the 2026-10-06 incidents and the injection fixtures.
- - Governor: a headless worker may delete a tree inside its own worktree (`rm -rf dist`); deletes outside it, of the worktree itself or of .git keep the ask.
- - Governor: graph_heartbeat and graph_plan_status no longer count toward the loop detector; the dispatcher no longer treats a governor-issued denial of a graph tool as the harness refusing headless work (#148).
- ENFORCER_DEBUG=1 appends one JSON line per hook run to hooks.log.jsonl (rotated at 10 MB, two generations, 0600); the third failure of a hook in a session adds a one-line systemMessage naming the hook and the log (hook-debug-log).
- Design for a tenant-scoped hosted dispatcher (credential, sandbox, repo access, logs and metrics, container-safe lease, server API) in enforcer/docs/HOSTED_DISPATCHER.md; proposal only, for gate review.
- - Node text is untrusted: the worker prompt fences it as data, the headless governor profile denies edits to .github/, release/deploy scripts and secret files (release nodes excepted), headless tree deletes inside the worker's own worktree are allowed, and workers default to --max-budget-usd 5.
- - land-pr waits for every workflow run on the head sha to complete, not only the check runs already registered; #148 had merged with its test job still queued.
- - governor: loop-exempt.test.mjs runs under the isolating preload (fixes main CI after #148).
- Test temp dirs are realpath'd so the files, graph, dispatch/runtime and python capture suites pass on macOS, and their darwin quarantine entries are gone (macos-suite-portability).
- Added: enforcer plan check streams each result as it is known (running count on stderr), survives read-only temp trees (Go module cache), and takes --only <key> and --timeout <s>; the exit code reflects MISMATCH only.
- `enforcer plan check` posts each node's acceptance lines to the server lint and prints its warnings beside the local results (plan-check-uses-server-lint).
- - Plugin manifest conformance: validate-plugin test (six manifests agree, hooks.json loads in a real session, login passes arguments via stdin), `claude plugin validate` in CI, and /enforcer:login reads its arguments from stdin.
- - `enforcer dispatch status` prints each failed criterion of a review item with its probability and the threshold.
- - Dispatcher pure logic ported to Node (src/dispatch: select, model, summarize, triage, prune, stream) with the matching tests on node:test.
- - Dispatcher runtime ported to Node (src/dispatch: api, lease, worktree, launch, run): process-group kill, signal drain, pids.json orphan reaping, usage-limit and CI holds; `enforcer dispatch` runs it (not on Windows).
- - Salvage, remediation, triage gate and landing completion ported to Node (src/dispatch: salvage, remediate, land-complete): PR reuse, auto-link neutralising, lander heartbeats, acceptance output as landing evidence, no launch mid-landing.
- - Port the evidence store (locked O_APPEND append, 50 MB cap, sweep, failing-first select, merge) to src/graph/evidence.mjs, byte-identical to the Python jsonl, with a differential test.
- - Run attach_evidence (evidence gate, gh PR resolution, enforcer-files upload, client attestation, usage) in-process in Node (src/graph/hooks/attach.mjs); the PreToolUse graph hook no longer needs python3.
- - Run track_run, heartbeat and capture_evidence in-process in Node (src/graph/hooks/*), so a graph-live PostToolUse spawns no python3; differential test against the Python handlers.
- Port of four hooks: session.mjs/version-check.mjs; python3 probe and hooks=off:python3 removed from bin/enforcer and src/event.mjs; doctor and preflight drop the python3 and fcntl checks (port-hooks-session).
- - land-pr is now Node (`enforcer land <pr>`, src/land.mjs); bin/land-pr.sh is a two-line shim to it, same exit codes.
- test/run.sh's 116 checks became node:test against a Node stub graph server (test/graph/run.test.mjs); npm test runs every suite and writes test-results/junit.xml; privateDir no longer spins on an unwritable /proc path.
- - Port lib.py state, run file, HTTP and redaction to src/graph (state, run, http, redact, clip) with node:test ports and a Python/Node redaction corpus test.
- - OAuth refresh retries once on timeout/5xx and keeps the current token until its real expiry; only invalid_grant/400/401 signs out, and the reason is recorded in oauth.last_refresh_error.
- - CI release gate accepts a `changes/<slug>.md` fragment instead of a version bump on PRs that touch enforcer/, so parallel fix PRs do not conflict on CHANGELOG.md.
- Removed the Python runtime (lib/graph, bin/graph-dispatch, python tests and checks); skill checks and credential-format test now run in Node, docs updated.
- - `enforcer doctor --bundle` writes a redacted tar.gz under the state dir (versions, config sources, credential metadata, doctor, log tails, receipts verify, outbox error, worker streams) and prints its path and size.
- The test script is now `node scripts/test.mjs`, which discovers every `*.test.mjs` under enforcer/test and lib/governor/test and runs each in its own process under the isolating preload with a per-suite timeout, so a new suite no longer edits a shared package.json line.
- - `enforcer uninstall [--purge]` removes the OTEL entries, headers shim, plugin-root and the Grok and Codex installs by manifest; state files carry schema_version and an older plugin refuses newer state; Codex install writes a manifest like Grok's.
- Doctor prints the Windows support position on win32 and README and graph docs state it: MCP, files and governor supported, graph hooks after the port, dispatcher POSIX only (windows-support-statement).
- - Dispatched workers now get an allowlisted environment (no operator keys) and a worker-scoped graph token minted per run via the agent credential route; gh gets only ENFORCER_WORKER_GH_TOKEN as GH_TOKEN.

## 1.0.5

Governor gate:
- Governor hooks fail closed (#76); default rules tokenise, strip wrappers, strictest wins (#81); settings guard denies anything but a plain read (#86).
- Headless worker denies unrecognised delivery shapes (#71); CLAUDE_PLUGIN_ROOT exported to workers (#91).
- Aliases become empty stubs, kit defaults off, README fixes (#74).

Evidence:
- Secrets redacted at capture time (#72); state, evidence and run files 0600 in 0700 dirs (#77).
- Evidence gate keyed by actor so subagents are captured (#70); failing commands captured (#80).

Other:
- CLI main guard works from any install path (#69); login logout revokes refresh token (#92); heartbeat by elapsed time (#89); `enforcer doctor` (#88); Codex marketplace shape and harness (#93).

## 1.0.4

- The governor announces itself: SessionStart (Claude, Codex, Grok shims and `bin/enforcer hook session-start`) sets `ENFORCER_GOVERNOR=1`.

## 1.0.3

- Governor: the secrets rule asks about credential-file access, not mentions (#64).

## 1.0.2

- graph-dispatch passes each plugin name once to a worker (#63); per-repo start-from base, missing base refused (#62).

## 1.0.1

- graph-dispatch: the worker agent is `enforcer:graph-worker` since the fold-in (#61); presets request `enforcer:workspace.write`, a 403 on switch names the scope and the re-login line (#60).

## 1.0.0 — enforcer

One plugin, `enforcer`, as an Agent Plugins 1.0 package that installs in Claude Code, Codex CLI and Grok Build. Claude Code stays the reference harness.

### Folded in
- **enforcer-governor**: the policy gate and tamper-evident decision records, history kept, wired into `enforcer`.
- **enforcer-graph**: the graph worker hooks (self-gating behind `bin/enforcer hook <event>`), skill, agent and dispatcher.
- **enforcer-files**: the files skill, `files.mjs`, upload and download commands.
- **State** moved to `~/.config/enforcer/` with first-run migration; no `~/.claude` path outside `hooks/claude/`.

### Adapters
- **Claude Code**: `.claude-plugin/plugin.json` fallback and hook shims in `hooks/claude/`.
- **Codex CLI**: `extensions.com.openai` overlay, `.agents/plugins/marketplace.json`, shims tested on Codex-shaped stdin.
- **Grok Build**: `harness/grok` hooks, `config.toml.snippet` MCP section, agent, `enforcer harness install grok` (experimental), hook fixtures captured from a grok 1.0.41 run.
- **MCP**: remote OAuth path proven without a shim; Codex and Grok MCP snippets.
- **Dispatcher**: `graph-dispatch --harness claude|codex|grok`. Claude and Grok parsers are tested on fixtures from real runs; Grok is experimental (`--experimental`); the Codex parser is a stub until a real `codex exec --json` sample exists.

### Deprecated aliases
`enforcer-graph`, `enforcer-files` and `enforcer-governor` are marketplace aliases for one release. Install `enforcer` instead: `claude plugin install enforcer@instruxi`.

### Related
`jev-hooks` 1.0.0 now depends on `enforcer` and contains no allow/deny policy.
