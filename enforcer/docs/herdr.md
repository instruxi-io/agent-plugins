# Graph Watch in Herdr

[Herdr](https://herdr.dev) is a terminal workspace manager: one window with tabs, panes, a sidebar that lists your agents, and a plugin system. This guide shows how to see an Enforcer plan in it, hosted or Graph Watch Lite on your own machine, without leaving the terminal. It assumes you have never seen the plugin before. You do not need Enforcer's other plugins for this.

## What you get

A plan opens in Herdr in four ways, each a pane you open with one key.

- **The plan** opens as a tab of its own. It is the live Graph Watch view: the plan drawn as a graph of steps, each with its name and its state beside it (a gate ready for your decision says `decide`, a gate held by its decision says `held`, a step over its cap says `over cap`), with a header line above it that says which plan it is, whether a dispatcher is running for it, how many steps need you, and whether the live feed is connected. Press `tab` inside it to change how the plan is drawn, and `q` to close it.
- **Needs you** opens as a popup over whatever you were doing, 80% of the window wide and 70% tall. It lists the steps that wait for a person (a gate to decide, a gate held by its decision, a step over its cap, a review) and takes your answer as a line of text, such as `1 approve`. Type `help` for the words. Type `quit` and press Enter, or press Ctrl-C, to close it (the Esc key does not close this one: the popup reads whole lines).
- **The log** opens as a split beside the pane you were in. It follows the dispatcher and its workers as they run. When no dispatcher is running for the plan it says so and shows what was logged before.
- **The picker** opens as a popup too. It lists the plans on your servers, each with its server and how many need you, and opens the one you choose in a tab. It is for a workspace that has no plan set yet, or for changing plans. It remembers your choice for that workspace.

There is also a **status** key that does not open a pane: it shows one Herdr notification, such as `Graph Watch: <plan id>: 4 need you, 2 running, 1 of 8 done`.

While a plan tab is open, it also writes to Herdr's sidebar. The agent list shows a row called `graphwatch` that is marked blocked when something needs you, working while steps run and idle otherwise. A line of text on that row, and on the row of the workspace itself in the space list, says `4 need you` while anything does, and shows nothing while nothing does. The plan tab does this, so with no plan tab open the sidebar shows nothing about the plan.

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
| Pick a plan | a popup, 80% by 70% | a list of the plans on your servers |

Nothing opens by itself: a pane opens when you press its key (or run it from a shell, below).

## The keys

Herdr has one prefix key (Ctrl-B unless you changed it). Press it, let go, then press the key. The snippet `enforcer herdr install` prints binds these, each as `Alt` plus a letter, and none of them is one of Herdr's own:

| Keys | Does |
|---|---|
| prefix, Alt+p | open the plan (a tab) |
| prefix, Alt+n | open what needs you (a popup) |
| prefix, Alt+l | open the dispatcher and worker log (a split) |
| prefix, Alt+g | pick a plan (a popup) |
| prefix, Alt+s | show the plan's status as a notification |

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
key = "prefix+alt+g"
type = "plugin_action"
command = "instruxi.graphwatch.pick"
description = "Graph Watch: pick a plan"

[[keys.command]]
key = "prefix+alt+s"
type = "plugin_action"
command = "instruxi.graphwatch.status"
description = "Graph Watch: status"
```

Change any key you like: the part that matters is the `command`. Alt reaches Herdr only when your terminal sends it as Escape followed by the letter; if Alt+p does nothing, set that option in your terminal (iTerm2 calls it "Left Option key: Esc+"), or pick another key.

Without a key, from any shell: `herdr plugin action invoke instruxi.graphwatch.open-plan`, and the same with `open-needs-you`, `open-log`, `pick` and `status`.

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
| Server | the resolver's own sentence | Run `enforcer where` in the workspace's directory: it shows where the server is read from. For a plan on this machine, start the Graph Watch Lite app. |
| Server | `the picker has no server to list plans from` | The workspace has no plan, and neither the hosted service (you are not signed in) nor the Lite app (it is not running) is there to list plans from. Run `enforcer login`, or start the Graph Watch Lite app. |
| Credential | `none found for <server>` | For Lite, start the app: it writes its token file when it starts. For a hosted plan, run `enforcer login`. Either way you can export `ENFORCER_API_KEY` instead. The doctor shows only where the key was found (`Lite token file`, `saved sign-in`, `ENFORCER_API_KEY`), never the key. |
| Lite | `Graph Watch Lite is not running` | The workspace's server is on this machine and nothing answers there. Start the Graph Watch Lite app (or `gwlite serve`), then run the doctor again. |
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

## What closing a pane does

Closing a pane sends it a hang-up. The plan tab stops graphwatch, takes its sidebar report off, and clears `4 need you` from the workspace's row in the space list within a moment; the plan itself is not touched. Closing the needs-you popup stops it listening; answers you already sent stay sent. Closing the log pane stops the tail; it only ever reads, so no dispatcher or worker is affected. If a pane's process is killed instead of the pane being closed, nothing gets the chance to clean up, and the workspace's sidebar text goes away after three minutes by itself.

## What is not done yet

Starting the dispatcher from a pane, and reading its status in the sidebar, arrives with the next release. Until then run `enforcer dispatch <plan> --foreground` in an ordinary Herdr pane if you want to watch the dispatcher there (Ctrl-C drains it), or start it as you do today; the plan, needs-you and log panes work the same either way.
