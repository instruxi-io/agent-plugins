# Graph Watch in Herdr

[Herdr](https://herdr.dev) is a terminal workspace manager: one window with tabs, panes, a sidebar that lists your agents, and a plugin system. This guide shows how to see an Enforcer plan in it, hosted or Graph Watch Lite on your own machine, without leaving the terminal. It assumes you have never seen the plugin before. You do not need Enforcer's other plugins for this.

## What you get

A plan opens in Herdr in four ways, each a pane you open with one key, and its dispatcher can run in a fifth. One more key opens the plan, the dispatcher and the workers' log together, in a tab of their own ("One key for all of it" below).

- **The plan** opens as a tab of its own. It is the live Graph Watch view: the plan drawn as a graph of steps, each with its name and its state beside it (a gate ready for your decision says `decide`, a gate held by its decision says `held`, a step over its cap says `over cap`), with a header line above it that says which plan it is, whether a dispatcher is running for it, how many steps need you, and whether the live feed is connected. Press `tab` inside it to change how the plan is drawn, and `q` to close it.
- **Needs you** opens as a popup over whatever you were doing, 80% of the window wide and 70% tall. It lists the steps that wait for a person (a gate to decide, a gate held by its decision, a step over its cap, a review) and takes your answer as a line of text, such as `1 approve`. Type `help` for the words. Type `quit` and press Enter, or press Ctrl-C, to close it (the Esc key does not close this one: the popup reads whole lines).
- **The log** opens as a split beside the pane you were in. It follows the dispatcher and its workers as they run. When no dispatcher is running for the plan it says so and shows what was logged before.
- **The dispatcher** opens as a split beside the pane you were in, and runs the plan there: it starts workers on the steps that are ready, as `enforcer dispatch <plan> --foreground --attend` would in a terminal, and you see what it does as it does it. Ctrl-C once lets the running workers finish and starts no new one; twice stops them now. More in "The dispatcher pane" below.
- **The picker** opens as a popup too. It lists the plans on your servers, each with its server and how many need you, and opens the one you choose in a tab. It is for a workspace that has no plan set yet, or for changing plans. It remembers your choice for that workspace.

There is also a **status** key that does not open a pane: it shows one Herdr notification, such as `Graph Watch: <plan id>: 4 need you, 2 running, 1 of 8 done`, and two keys that stop the plan's dispatcher on this machine: **stop** (running workers finish, no new one starts) and **stop now** (workers are stopped at once and their steps given back).

One more key, **start Lite**, runs Graph Watch Lite itself in a tab of its own when it is not running yet, so you do not have to start the app first ("Run Graph Watch Lite from Herdr" below).

While a plan tab or a dispatcher pane is open, it also writes to Herdr's sidebar. The agent list shows a row called `graphwatch` that is marked blocked when something needs you, working while steps run and idle otherwise. A line of text on that row, and on the row of the workspace itself in the space list, says `4 need you` while anything does, and shows nothing while nothing does. Only one pane does this for a plan at a time: while a dispatcher pane runs the plan, that pane has the row and the plan tab stands back; when the dispatcher ends, the plan tab takes the row back within a second or two. With neither open the sidebar shows nothing about the plan.

## Install in three commands

You need Herdr 0.9.5 or later, graphwatch v0.13.0 or later on your `PATH`, and Linux or macOS. For a plan on your own machine you also need the Graph Watch Lite app running. For a hosted plan you need to be signed in (`enforcer login`).

```sh
npm i -g @instruxi-io/enforcer     # the enforcer command (the README says how to reach the package registry)
enforcer herdr install             # links the plugin into Herdr, and prints two snippets for you to paste
enforcer herdr doctor              # checks the whole setup; every failure says how to fix it
```

If you have no Herdr, `curl -fsSL https://herdr.dev/install.sh | sh` installs it. graphwatch is a separate download from <https://github.com/instruxi-io/graphwatch/releases>: put it somewhere on your `PATH` (the doctor tells you if it is too old or cannot be found).

`enforcer herdr install` does one thing to your machine: it asks Herdr to link this copy of the plugin (`herdr plugin link <directory>`). Running it again changes nothing. It never edits your Herdr config. It prints the keys and the sidebar rows below, and you paste what you want into Herdr's config file yourself (it prints the path: `~/.config/herdr/config.toml` unless `XDG_CONFIG_HOME` or `HERDR_CONFIG_PATH` says otherwise, and `herdr --help` shows the one your Herdr reads). After that, run `herdr server reload-config` (or press Herdr's prefix key, then Shift+R) and Herdr takes them up.

`enforcer herdr install --dry-run` shows what it would do without linking anything. Both commands take `--json`.

When you update enforcer, run `enforcer herdr install` again: Herdr keeps the path of the copy it was linked to, and an update puts the plugin in a new directory. The doctor tells you when the two differ.

To take it out: `herdr plugin unlink instruxi.graphwatch` (Herdr must be running), then delete the rows you pasted.

## The layout

| Pane | Where it opens | What runs in it |
|---|---|---|
| Plan | a new tab in the current workspace | `graphwatch --graph <plan> --stay` with the sidebar report alongside |
| Needs you | a popup, 80% by 70% | `graphwatch attend <plan>` |
| Dispatcher and workers | a split beside the focused pane | `enforcer dispatch tail <plan> --workers` |
| Dispatcher | a split beside the focused pane | the dispatcher itself (`enforcer dispatch <plan> --foreground --attend`), with the sidebar report alongside |
| Workers | the bottom right of the layout (below); no key of its own | `enforcer dispatch tail <plan> --workers-only`: the running workers' lines, each starting with its step, and not the dispatcher's own |
| Pick a plan | a popup, 80% by 70% | a list of the plans on your servers |
| Graph Watch Lite | a new tab in the current workspace | `gwlite serve`, Graph Watch Lite's core, when it is not running yet; else its log ("Run Graph Watch Lite from Herdr" below) |

Nothing opens by itself: a pane opens when you press its key (or run it from a shell, below).

## The keys

Herdr has one prefix key (Ctrl-B unless you changed it). Press it, let go, then press the key. The snippet `enforcer herdr install` prints binds these, each as `Alt` plus a letter, and none of them is one of Herdr's own:

| Keys | Does |
|---|---|
| prefix, Alt+p | open the plan (a tab) |
| prefix, Alt+n | open what needs you (a popup) |
| prefix, Alt+l | open the dispatcher and worker log (a split) |
| prefix, Alt+o | open the plan, the dispatcher and the worker log together (a tab) |
| prefix, Alt+g | pick a plan (a popup) |
| prefix, Alt+s | show the plan's status as a notification |
| prefix, Alt+d | run the dispatcher in a split |
| prefix, Alt+x | stop the dispatcher: running workers finish |
| prefix, Alt+k | stop the dispatcher now: steps given back |
| prefix, Alt+r | start Graph Watch Lite in a tab of its own, or show the tab it runs in |

```toml
[[keys.command]]
key = "prefix+alt+p"
type = "plugin_action"
command = "instruxi.graphwatch.open-plan"
description = "Graph Watch: plan"

[[keys.command]]
key = "prefix+alt+n"
type = "plugin_action"
command = "instruxi.graphwatch.open-needs-you"
description = "Graph Watch: needs you"

[[keys.command]]
key = "prefix+alt+l"
type = "plugin_action"
command = "instruxi.graphwatch.open-log"
description = "Graph Watch: log"

[[keys.command]]
key = "prefix+alt+o"
type = "plugin_action"
command = "instruxi.graphwatch.open-layout"
description = "Graph Watch: plan, dispatcher and log"

[[keys.command]]
key = "prefix+alt+g"
type = "plugin_action"
command = "instruxi.graphwatch.pick"
description = "Graph Watch: pick a plan"

[[keys.command]]
key = "prefix+alt+s"
type = "plugin_action"
command = "instruxi.graphwatch.status"
description = "Graph Watch: status"

[[keys.command]]
key = "prefix+alt+d"
type = "plugin_action"
command = "instruxi.graphwatch.dispatch"
description = "Graph Watch: run the dispatcher"

[[keys.command]]
key = "prefix+alt+x"
type = "plugin_action"
command = "instruxi.graphwatch.stop"
description = "Graph Watch: stop the dispatcher (drain)"

[[keys.command]]
key = "prefix+alt+k"
type = "plugin_action"
command = "instruxi.graphwatch.stop-now"
description = "Graph Watch: stop the dispatcher now"

[[keys.command]]
key = "prefix+alt+r"
type = "plugin_action"
command = "instruxi.graphwatch.start-lite"
description = "Graph Watch: start Lite"
```

Change any key you like: the part that matters is the `command`. Alt reaches Herdr only when your terminal sends it as Escape followed by the letter; if Alt+p does nothing, set that option in your terminal (iTerm2 calls it "Left Option key: Esc+"), or pick another key.

Without a key, from any shell: `herdr plugin action invoke instruxi.graphwatch.open-plan`, and the same with `open-needs-you`, `open-log`, `open-layout`, `pick`, `status`, `dispatch`, `stop`, `stop-now` and `start-lite`.

## The sidebar snippet

Herdr's sidebar shows a plugin's text only when a row in your config asks for it with a `$name`. The plugin reports one, `$needs`. The snippet is Herdr's own default rows with `$needs` added:

```toml
[ui.sidebar.agents]
rows = [
  ["state_icon", "machine", "workspace", "tab"],
  ["agent"],
  ["$needs"],
]

[ui.sidebar.spaces]
rows = [
  ["state_icon", "workspace", "$needs"],
  ["branch", "git_status"],
]
```

If your config already has a `[ui.sidebar.agents]` or `[ui.sidebar.spaces]` table, do not paste a second one (TOML does not allow a table to appear twice): add the `"$needs"` entry to the rows you already have. The agent row for the plan is narrow, which is why `$needs` has a row of its own there.

The text is `4 need you`, `1 needs you`, and nothing when nothing needs you. It comes from the plan tab, which refreshes it every minute while it is open; Herdr drops it after three minutes if the tab stops refreshing it. The workspace's line is one line for the whole workspace: with two plan tabs open in it, the one that set it last decides what it says, and when one of them closes the other puts it back within ten seconds.

## If something is wrong

`enforcer herdr doctor` runs eight checks and prints one line for each, with the fix under every one that fails. It exits 0 when none failed and 1 when any did, and `--json` prints the same answer as JSON (`ok`, and a `checks` list whose entries have `id`, `title`, `status`, `detail`, `fix` and `data`). It makes no request to any hosted service: the only network it touches is the Lite app on this machine. It runs the same inside Herdr and outside it. It sees the environment of the shell it runs in, and that is not always what a pane gets: Herdr starts the plugin's panes with the environment its server was started with, while your shell's startup files (nvm, asdf and the like) change `PATH` on top of that. So `node` and `graphwatch` can pass here and still not be found by a pane, which happens when Herdr is started from a desktop launcher. The `Pane commands` line says what it looked at and what to do if a pane says `node` is missing or too old: put Node 22 where Herdr's own `PATH` finds it (for example `/usr/local/bin`), or start Herdr from a terminal.

A line is marked `ok`, `FAIL`, `info` (nothing is wrong, but it is worth knowing) or `skip` (it could not be checked because an earlier check failed).

| Check | What it says when it fails | Why, and what to do |
|---|---|---|
| Herdr | `not found` | Herdr is not on your `PATH`. Install it (`curl -fsSL https://herdr.dev/install.sh | sh`), or set `HERDR_BIN_PATH` to its binary. |
| Herdr | `older than the 0.9.5 the plugin needs` | Run `herdr update` (a Homebrew, mise or Nix install is updated through that tool), then `enforcer herdr install` again. |
| Herdr | `did not say its version` | Run `herdr --version` yourself. If it fails, reinstall Herdr. |
| Plugin | `instruxi.graphwatch is not linked into Herdr` | Run `enforcer herdr install`. |
| Plugin | `linked at version X, but this copy of enforcer is Y` | You updated enforcer and Herdr still points at the old copy. Run `enforcer herdr install`, then open a new pane. |
| Plugin | `Herdr reports a problem with the linked plugin` | The linked directory is gone or broken. Run `enforcer herdr install` again from the copy you use. |
| Plugin | `is linked but disabled` | Run `herdr plugin enable instruxi.graphwatch`. |
| Plugin | `could not ask Herdr for its plugins` | Run `herdr plugin list` yourself to see why. |
| graphwatch | `graphwatch is not on PATH` | Download graphwatch v0.13.0 or later from <https://github.com/instruxi-io/graphwatch/releases> and put it on the `PATH` Herdr's panes get. |
| graphwatch | `graphwatch 0.12.1 is too old for this pane` | Install v0.13.0 or later. Panes need the `--status-file` option it added. A build you made from source says `dev` and is accepted when it has that option. |
| Server | the resolver's own sentence | Run `enforcer where` in the workspace's directory: it shows where the server is read from. For a plan on this machine, start Graph Watch Lite: prefix, Alt+r in Herdr, the app, or `gwlite serve`. |
| Server | `the picker has no server to list plans from` | The workspace has no plan, and neither the hosted service (you are not signed in) nor the Lite app (it is not running) is there to list plans from. Run `enforcer login`, or start Graph Watch Lite (prefix, Alt+r in Herdr, or the app). |
| Credential | `none found for <server>` | For Lite, start the app: it writes its token file when it starts. For a hosted plan, run `enforcer login`. Either way you can export `ENFORCER_API_KEY` instead. The doctor shows only where the key was found (`Lite token file`, `saved sign-in`, `ENFORCER_API_KEY`), never the key. |
| Lite | `Graph Watch Lite is not running` | The workspace's server is on this machine and nothing answers there. Start it from Herdr with prefix, Alt+r (or `herdr plugin action invoke instruxi.graphwatch.start-lite`), or start the Graph Watch Lite app, or run `gwlite serve`; then run the doctor again. A pane that stopped for this says the same and, inside Herdr, starts it when you press `s`, then opens the plan once Lite answers. |
| Lite core | `not found` (an `info` line, never a failure) | The Lite pane could not find Graph Watch Lite's core (`gwlite`). You need it only to start Lite from Herdr. See "Run Graph Watch Lite from Herdr" for where it is looked for, and `GWLITE_BIN`. |
| Lite | `its token file is missing or empty` | Quit the app and start it again. |
| Plan | `names no graph_id` | `.enforcer/graph.json` is there but does not say which plan. Put `{"graph_id": "<id>"}` in it. |
| Pane commands | `node is not on PATH`, or older than 22 | Every pane command starts with `node`. Install Node 22 or later and put it on the `PATH` Herdr's panes get; start Herdr from a terminal if it was started from a launcher. |
| Pane commands | `HERDR_ENV=1 but HERDR_BIN_PATH is not set` | Start Herdr again: a pane's environment is set when Herdr starts it. |
| Pane commands | `Windows is not supported` | The live view needs a Unix terminal. Use Herdr on Linux or macOS (or WSL). |

Two `info` lines are normal. A workspace with no `.enforcer/graph.json` and no plan picked for it says so: the plan key then opens the picker, which is the way to choose a plan, and the Server line says which servers the picker lists. The hosted service is left out of that list, with a tip, when you are not signed in to it: on a machine that only uses the Lite app that is not a failure. And when the workspace's server is not on this machine, the Lite line says that the Lite app is not needed.

If a pane opens and shows an error, it stays on screen until you press a key, so you can read it. The usual errors are the ones above.

## How it finds the plan and the server

A pane takes its plan from the first of these that has one:

1. what it was opened with (the picker opens a plan tab this way);
2. the workspace's `.enforcer/graph.json`, found by looking from the workspace's directory upward: `{"graph_id": "<id>"}`, and optionally `"base_url"` to name the server;
3. the plan you last picked for this workspace;
4. otherwise it opens the picker.

The doctor follows the same order, so its Server, Credential, Lite and Plan lines are about the server a pane for this workspace will use. For a workspace with a plan picked and no `.enforcer/graph.json` it reads the pick from Herdr's state directory for the plugin (`$XDG_STATE_HOME/herdr/plugins/instruxi.graphwatch`, or under `~/.local/state`), where it is kept; where Herdr keeps that elsewhere (it was seen on Linux only) the doctor does not see the pick and treats the workspace as having none.

The server and the key come from the same place everything else in enforcer gets them, so `enforcer where` in the workspace's directory shows what a pane will use: the server, where its key is found, and whether the Lite app is running. A plan on this machine uses the Lite app's token file; a hosted one uses your sign-in. The panes are given the path of the token file, never the key, so a key never appears in a command line or in the environment of a pane.

## One key for all of it

Press prefix, Alt+o (or run `herdr plugin action invoke instruxi.graphwatch.open-layout`) and Herdr opens one new tab in the workspace you are in:

```
+---------------------+---------------------+
|                     |  Dispatcher         |
|  Plan               |  (runs the plan)    |
|  (graphwatch)       +---------------------+
|                     |  Workers            |
|                     |  (what they print)  |
+---------------------+---------------------+
```

- **What is in it.** The plan on the left, as the plan tab above. The dispatcher at the top right: it runs the plan there as the dispatcher pane above does (or, when a dispatcher already runs for the plan, it says so and follows that one's log instead of starting a second). The workers at the bottom right: the lines of every worker that is running, each starting with its step (`[build] > Bash: make`), and none of the dispatcher's own lines, which the pane above it already shows. With no dispatcher running it says so and waits for one.
- **How big.** Herdr's split takes no size, so the plan has half the width of the tab, and the two panes on the right half the height each. Measured on Herdr 0.9.5 in a window 160 columns wide and 45 rows tall, with Herdr's sidebar at its usual 25 columns: the plan is 67 columns by 44 rows and each pane on the right 67 columns by 22 rows (the borders included). graphwatch v0.13.0 draws in panes that narrow (it no longer refuses one under 80 columns). Drag a border with the mouse to give one pane more.
- **Which plan.** It is found before anything opens, the way every pane finds it (the section "How it finds the plan and the server" below), and handed to all three panes, so they cannot differ. When none is known for the workspace, the picker opens as a popup instead, and the layout opens for the plan you choose (and the choice is remembered, as always). When the server cannot be reached nothing opens, and Herdr's plugin log says why (`herdr plugin log list`; it also sends a notification, when you have turned Herdr's notifications on).
- **Pressing it again** brings back whatever is missing and opens nothing twice. When the plan's tab holds the plan pane, the dispatcher and the worker log, its tab comes to the front, the plan pane has the keys, and nothing opens. When a plan pane for the same plan is open in this workspace but the rest is not (a plan tab opened with the plan key on its own, or a dispatcher pane you closed, for example after a preflight stopped it), the dispatcher is opened to the right of that plan pane and the worker log below it, in the tab that is there, and the message says what was opened. A worker log whose dispatcher was closed is closed and opened again below the new dispatcher, so the tab ends as the picture above. The layout is never reported as open when it is not. If you closed the plan pane, there is no layout to fill in, and the key opens a new tab.
- **If Herdr refuses a step** (for example the split for the dispatcher), whatever had been opened is closed again, last first (a plan pane that was open already stays), and the plugin log (and a notification) says which step failed and why, so there is never half a layout. If a pane cannot be closed again, the message names it so you can close it yourself. When the picker opened the layout, the message is in the popup, which waits for a key.
- **Closing it.** Close the tab (Herdr's close-tab command), or the panes one by one. Closing the plan pane stops the viewer, the workers pane only stops reading, and closing the dispatcher pane does what it does anywhere (the section "What closing a pane does"): its workers are stopped now and their steps given back. To stop the dispatcher and keep the tab, press Ctrl-C in its pane (once: running workers finish; twice: stopped now), or use the stop keys.
- **Outside Herdr** it does nothing: the action is for a Herdr pane or a Herdr key.

## The dispatcher pane

Press prefix, Alt+d (or run `herdr plugin action invoke instruxi.graphwatch.dispatch`). The pane finds the plan and the server the same way the plan tab does, checks the plan as `enforcer dispatch` does before it starts (what it found is printed at the top), and then runs the dispatcher in the pane itself, so it lives exactly as long as the pane. It starts as many workers as `enforcer dispatch` would and writes each step's progress in the pane, the same lines `enforcer dispatch tail` shows.

- **Ctrl-C once** stops launching: the workers already running finish their steps, no new step starts, and when the last one is done the dispatcher ends and the pane says so. Press any key to close it.
- **Ctrl-C twice** within five seconds stops the running workers now. Each step they were on goes back to `ready` with no failure counted (its run is reported cancelled, stopped), so the next dispatcher picks it up again.
- **Stop keys.** prefix, Alt+x does what one Ctrl-C does, and prefix, Alt+k what two do, from any pane. They also work for a dispatcher started in the background with `enforcer dispatch` (the same as `enforcer dispatch stop <plan>` and `enforcer dispatch stop <plan> --now`).
- **A plan that already has a dispatcher.** A second dispatcher pane for the same plan does not start another one: it says which machine and process holds the plan, and follows that dispatcher's log instead. When that dispatcher ends, it says so and waits for a key.
- **The sidebar.** The pane has the plan's row in the agent list: blocked when something needs you, working while a worker runs, idle otherwise, with the counts as its message (`1 needs you, 2 running, 5 of 12 done`), and the `4 need you` text on its row and on its workspace's row. It takes them off when it ends.
- **Notifications.** When something new needs you (a gate to decide, a review, a step over its cap), the pane says so in its log and sends a notification. Inside Herdr that is Herdr's own notification, which Herdr shows only when you turned its notifications on (`[ui.toast]` with `delivery = "herdr"`, or `"terminal"` or `"system"`, in Herdr's config, and a Herdr window open). When Herdr does not show it, the desktop notification goes out instead, so none is lost, and the pane says once which of the two it uses.
- **An error** (no server, a check that fails before it starts) is printed in the pane, which then waits for a key, so you can read it.
- **Flags.** The pane runs `enforcer dispatch <plan> --foreground --attend` and nothing more. To give the dispatcher more, put its flags on the pane's command (`--workers`, `--model`, `--repo-root`, `--worker-rules`, `--context`, `--agent`, `--allow-lint-warnings`, `--allow-browser-signin`, `--allow-missing-ci-secrets`). The command takes them (`enforcer herdr pane dispatch --workers 2 --allow-lint-warnings`); the plugin's own key opens the pane with none, so a plan that needs one is dispatched from a terminal with `enforcer dispatch <plan> --foreground --attend` and the flags.
- **A plan that waits only on a person.** The dispatcher does not start on a plan where nothing is ready for a worker, as `enforcer dispatch` does not: the pane says so and waits for a key. The plan tab shows the sidebar row for it (blocked), and the needs-you popup answers what is waiting; open the dispatcher pane again afterwards.

The key it uses to talk to the server is never in the pane's command line or in the environment Herdr keeps for the pane: like `enforcer dispatch`, it finds the key itself, the same way the plan tab finds its server.

## What closing a pane does

Closing a pane sends it a hang-up. The plan tab stops graphwatch, takes its sidebar report off, and clears `4 need you` from the workspace's row in the space list within a moment; the plan itself is not touched. Closing the needs-you popup stops it listening; answers you already sent stay sent. Closing the log pane (or the layout's workers pane) stops the tail; it only ever reads, so no dispatcher or worker is affected. Closing the layout's tab closes all three of its panes, each as it is closed by itself. Closing the dispatcher pane, or stopping Herdr, stops its workers now and gives their steps back, as Ctrl-C twice does: Herdr ends a closing pane's processes within about half a second, which is not always enough to stop a worker and tell the server, so at the first hang-up the pane starts a small process of its own that ends the workers, reports each open step back to `ready` with no failure counted, and releases the plan for the next dispatcher. It takes a few seconds and needs the server to be reachable then; if it is not, the steps stay claimed until their lease runs out (a few minutes), and the next dispatcher takes them up after that. If a pane's process is killed instead of the pane being closed, nothing gets the chance to clean up, and the workspace's sidebar text goes away after three minutes by itself.

## Run Graph Watch Lite from Herdr

You do not have to start the Graph Watch Lite app before you use a plan on it. Press prefix, Alt+r (or run `herdr plugin action invoke instruxi.graphwatch.start-lite`) and a tab called **Graph Watch Lite** opens in the workspace you are in:

- **When Lite is not running**, the tab starts Graph Watch Lite's core, `gwlite serve`, with no window. Once the core has written its `run.json` and answers as the instance that file names, the tab prints a short banner (`Graph Watch Lite v0.1.20 on 127.0.0.1:7717 (pid 12345)`, its data directory and `Closing this pane stops it.`) and the core's own lines below it. The plan tab, the picker, the dispatcher, `graphwatch`, `gwlite` commands, `gwlite mcp` and the app itself all find it through its `run.json`, as they find the app's: an app you open afterwards attaches to it instead of starting another one (Graph Watch Lite's own contract; not something this plugin does).
- **When Lite runs already** (the app, a `gwlite serve` in a terminal, or a core another tab started), the tab starts nothing. It says which instance it found (version, port, process, data directory, when it started), that this tab did not start it, and follows its log (`<data directory>/logs/gwlite.log`). Closing this tab leaves that instance running. If it stops while you watch, the tab says so and starts a new one when you press `s`.
- **Pressing the key again** shows the tab that is open; it never opens a second one.

**What stopping it does.** Ctrl-C in the tab, closing the tab, or stopping Herdr stops a core that this tab started, cleanly: the core finishes what it is doing (it takes up to 5 seconds), removes its `run.json` and ends. The core runs in a process session of its own, so it is not cut off when Herdr ends the tab's processes about half a second after a close, and it is tied to the tab's process (`gwlite serve --parent-pid`), so it also ends by itself if that process is killed outright. After Ctrl-C the tab closes once the core is gone (or tells you if it is not gone within about 6 seconds).

**If the core ends by itself**, the tab stays open with its exit code and the last lines of its log, until you press a key. Exit code 3 means another Graph Watch Lite took the same data directory first (the app was opened at the same moment, for example): the tab shows that instance, and opening the tab again follows it.

**Where the core is looked for**, in this order: `GWLITE_BIN` (the path to a `gwlite` binary; when it is set, only that path is used), then `gwlite` on the `PATH` Herdr's panes get, then where the app bundle keeps it: `~/.local/lib/graphwatch-lite/gwlite` on Linux (the bundle's `install.sh` puts it there), and on macOS `gwlite_app.app/Contents/MacOS/gwlite` in `/Applications` or `~/Applications`. When none is there the tab says where it looked and waits for a key. Get the core from <https://github.com/instruxi-io/graphwatch-lite/releases>: the app bundle, or the core on its own (`gwlite_<version>_<os>_<arch>.tar.gz`) put on your `PATH`. `enforcer herdr doctor` shows the one it would use on its `Lite core` line.

**Settings**, read from the environment Herdr's server was started with (a pane gets that environment, not your shell's):

| Variable | What it does |
|---|---|
| `GWLITE_BIN` | the core binary to start |
| `GWLITE_HOME` | the data directory (default: your config directory plus `graphwatch-lite`, for example `~/.config/graphwatch-lite`); passed on as `--home` |
| `GWLITE_PORT` | the port (default 7717, or a free one when another program holds 7717); passed on as `--port` |

The tab never reads, prints or passes Lite's token: the core reads its own token file.

### Headless

Graph Watch Lite does not need its app window. `gwlite serve` is its core on its own: the same graphs, the same API and the same `run.json`, with no window. It listens on 127.0.0.1 only (port 7717, `--port` or `GWLITE_PORT` to change it), keeps its data in its data directory (`GWLITE_HOME` or `--home`), and holds a lock there, so a second `serve` on the same directory exits with code 3 and prints the port of the one that runs. SIGINT, SIGTERM or SIGHUP stop it cleanly. `gwlite serve --parent-pid <pid>` also stops when that process is gone, which is how the Lite tab ties the core to itself. The release has the core on its own for a machine with no desktop (`gwlite_<version>_<os>_<arch>.tar.gz`). To look at a headless Lite, use `graphwatch` in a terminal or this plugin's panes. A dispatcher on another device reaches it only once you turn that on with `gwlite devices on <address>` (off until you do).

## A dispatcher started outside Herdr

A dispatcher started outside Herdr (`enforcer dispatch <plan>` in the background) keeps working as before, and the plan, needs-you, log and workers panes show it the same way; it just has no pane and no sidebar row of its own. The layout's dispatcher pane follows it instead of starting a second one, and shows its lines and its workers' lines; the workers pane below it then shows the workers' lines again.
