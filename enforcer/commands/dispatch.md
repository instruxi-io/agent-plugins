---
description: Dispatch a plan - start, check on, or stop the background workers for an Enforcer graph
argument-hint: "[<graph-id>] | status [<graph-id>] | stop <graph-id>"
allowed-tools: Bash(node:*)
---
Run one command with Bash and print its output verbatim. To start: `node "${CLAUDE_PLUGIN_ROOT}/bin/enforcer" dispatch <graph-id> --attend`, in the background with defaults (3 workers, each tier's model, handoff notes on, warm sessions off). Otherwise (`status` says what is running and what needs you; `stop` drains and exits): `node "${CLAUDE_PLUGIN_ROOT}/bin/enforcer" dispatch $ARGUMENTS`.
Start with `--attend` unless the person asks otherwise, because it raises one desktop notification per new item that needs a person and keeps the dispatcher alive while such items are open.

No graph given (`$ARGUMENTS` is empty, or holds only flags): do not run `dispatch` bare, which only prints its usage. Let the person pick one:

1. List the graphs on the server in use (`ENFORCER_BASE_URL`, else the saved sign-in's server): `node "${CLAUDE_PLUGIN_ROOT}/bin/enforcer" dispatch list`. Each line is name, id, lifecycle/state and steps left, running and ready graphs first and finished ones last. If it lists none, say so and stop.
2. Ask with `AskUserQuestion` (load it with ToolSearch `select:AskUserQuestion` if it is deferred): one question, at most 4 options, the 4 most useful graphs from the top of the list (running, ready, needing a person; a finished graph only when there is nothing else). Label each option with the graph's name and put its id, state and steps left in the description. Say in the question that "Other" takes any other graph's name or id, and that a finished graph needs a reset to a new epoch before it can run again. If no question tool is available, print the list and ask in plain text.
3. Resolve the answer to an id from the list (an "Other" answer may be a name, slug or id; ask again if it matches none or several). If the chosen graph is finished, do not start it: tell the person it needs a reset to a new epoch first (`graph_reset`, which only previews unless they confirm). Otherwise start it: `node "${CLAUDE_PLUGIN_ROOT}/bin/enforcer" dispatch <graph-id> --attend`, with any flags from `$ARGUMENTS`.

Then, if the output shows `needs you:` above 0 (a ready gate, an open review item, a node failed on a human decision), do not stop at the printout: ask the person about each item now, with `AskUserQuestion` (load it with ToolSearch `select:AskUserQuestion` if it is deferred), and record each answer. If no question tool is available, give them the exact `! graphwatch decide ...` / `! graphwatch resolve ...` command for each item, filled in, as the `enforcer:graph` skill's "When a person must answer" section says.
