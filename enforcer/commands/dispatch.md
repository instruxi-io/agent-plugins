---
description: Dispatch a plan - start, check on, or stop the background workers for an Enforcer graph
argument-hint: "<graph-id> | status [<graph-id>] | stop <graph-id>"
allowed-tools: Bash(node:*)
---
Run one command with Bash and print its output verbatim. To start: `node "${CLAUDE_PLUGIN_ROOT}/bin/enforcer" dispatch <graph-id> --attend`, in the background with defaults (3 workers, each tier's model, handoff notes on, warm sessions off). Otherwise (`status` says what is running and what needs you; `stop` drains and exits): `node "${CLAUDE_PLUGIN_ROOT}/bin/enforcer" dispatch $ARGUMENTS`.
Start with `--attend` unless the person asks otherwise, because it raises one desktop notification per new item that needs a person and keeps the dispatcher alive while such items are open.

Then, if the output shows `needs you:` above 0 (a ready gate, an open review item, a node failed on a human decision), do not stop at the printout: ask the person about each item now, with `AskUserQuestion` (load it with ToolSearch `select:AskUserQuestion` if it is deferred), and record each answer. If no question tool is available, give them the exact `! graphwatch decide ...` / `! graphwatch resolve ...` command for each item, filled in, as the `enforcer:graph` skill's "When a person must answer" section says.
