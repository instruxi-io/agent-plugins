// Attended dispatch: which moments need a person, which of them are new, and the one line that announces each.
// Pure functions (no I/O) except the two small seen-set helpers; the dispatcher wires them in (run.mjs, --attend).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

export const ATTEND_POLL_SECONDS = 15;
export const ATTEND_NOTE_SECONDS = 600;

const one = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

/** What a review item is answered with when nothing says otherwise: the list this hint always printed. */
export const DEFAULT_REVIEW_ACTIONS = ['approve', 'reject', 'override'];

/**
 * The actions each review kind accepts (any other is 400 invalid_action), for a row that does not list its own. Rows
 * carry `actions` (Graph Watch Lite's; the hosted service's from enforcer-graph e3ffde1, the actions that resolve the item
 * now) and then the row decides (reviewActions); this table answers a row that sends none, which is the hosted service until
 * that change is rolled out, and mirrors its validity table (enforcer-graph internal/review/review.go actionsByKind).
 * verdict_unverified takes approve/reject only while the run holds its node and accept only while it does not; the row
 * says which, this table cannot.
 */
export const REVIEW_ACTIONS = {
  observation_review: ['keep', 'merge', 'discard'],
  contradiction: ['keep_a', 'keep_b', 'keep_both'],
  verdict_rejected: ['accept', 'rejudge', 'approve', 'reject'],
  verdict_unverified: ['accept', 'rejudge', 'approve', 'reject'],
  output_uncertain: ['dismiss'],
  verdict_pending: ['approve', 'reject'],
  low_confidence_rejection: ['approve', 'reject', 'rejudge'],
  route_undecided: ['approve', 'reject'],
  rejections_exhausted: ['retry', 'approve'],
  landing_blocked: ['retry'],
  a2a_input_required: ['reply', 'fail'],
  node_over_cap: ['continue', 'split'],
  // Graph Watch Lite's own (the hosted service has no graph budget): an epoch that used more tokens than the graph's token_budget
  graph_over_budget: ['continue', 'dismiss'],
};

/**
 * What resolves a review row: the actions the row lists, whatever they are; its kind's from the table only when the row
 * lists no `actions` at all; else null (the answer falls back to DEFAULT_REVIEW_ACTIONS). A row whose list is there but
 * empty says that nothing resolves it as it stands (the hosted service: "empty only for an item nothing resolves"):
 * that is `[]`, not the table's words, which the server would refuse.
 */
export function reviewActions(r) {
  if (Array.isArray(r?.actions)) return r.actions.filter((a) => typeof a === 'string' && a);
  return Object.hasOwn(REVIEW_ACTIONS, r?.kind) ? [...REVIEW_ACTIONS[r.kind]] : null;
}

/** Why a server says a person holds a gate (its `held` list, enforcer-dag held_why). */
export const HELD_BY_DECISION = 'gate_held';

/** A gate's data.proceed as enforcer-dag GateProceed reads it: a non-empty list of strings, each trimmed; else null (every decision proceeds). */
export function gateProceed(data) {
  const p = data?.proceed;
  if (!Array.isArray(p) || !p.length || !p.every((s) => typeof s === 'string')) return null;
  return p.map((s) => s.trim());
}

/** The decision a run wrote: data.decision, else its first evidence item's (Graph Watch Lite and the hosted service keep it there). */
const runDecision = (r) => {
  const ev = Array.isArray(r?.evidence) ? r.evidence[0] : null;
  const d = r?.data?.decision ?? ev?.decision ?? ev?.data?.decision ?? ev?.content?.decision;
  return d == null ? null : String(d).trim();
};

/**
 * The run a gate stands on: its latest run that a decision wrote (data.decided true, or a decision recorded), latest
 * epoch then highest attempt. Null when no decision was written.
 */
export function decidedRun(runs) {
  const decided = (runs || []).filter((r) => r && (r.data?.decided === true || runDecision(r) != null));
  decided.sort((a, b) => Number(b.epoch ?? 0) - Number(a.epoch ?? 0) || Number(b.attempt ?? 0) - Number(a.attempt ?? 0));
  return decided[0] || null;
}

/**
 * Whether a blocked gate is held by its decision, from its runs, for a server that sends no `held` list (the hosted
 * service before G2): its decided run says proceed false, or decided something outside data.proceed.
 */
export function heldByRuns(n, runs) {
  if (n?.type !== 'gate' || n.status !== 'blocked') return false;
  const r = decidedRun(runs);
  if (!r) return false;
  if (r.data?.proceed === false) return true;
  const proceed = gateProceed(n.data);
  const d = runDecision(r);
  return Boolean(proceed && d != null && !proceed.includes(d));
}

/**
 * The gates a person holds by a decision that did not proceed: {node, decision}. `held` is the server's list
 * ({node_id, key, why}; Graph Watch Lite, the hosted service from G2) and decides alone when it is an array. Without
 * it a node that says so itself (why/held_why gate_held, not_runnable held) is held, and any other blocked gate is
 * held when `runsOf(node)` (async, its runs) shows a decision outside data.proceed. A read that fails holds nothing.
 */
export async function heldGates(nodes, { held = null, runsOf = null } = {}) {
  const out = [];
  const gates = (nodes || []).filter((n) => n?.type === 'gate' && !['done', 'cancelled'].includes(n.status));
  if (Array.isArray(held)) {
    const named = new Set(held.filter((h) => h?.why === HELD_BY_DECISION).flatMap((h) => [h.node_id, h.key].filter((x) => x != null)));
    for (const n of gates) if (named.has(n.id) || named.has(n.key)) out.push({ node: n, decision: null });
  } else {
    for (const n of gates) {
      if (n.status !== 'blocked') continue;
      if ([n.why, n.held_why].includes(HELD_BY_DECISION) || n.not_runnable === 'held') {
        out.push({ node: n, decision: null });
        continue;
      }
      if (typeof runsOf !== 'function') continue;
      let runs;
      try {
        runs = await runsOf(n);
      } catch {
        continue;
      }
      if (heldByRuns(n, runs)) out.push({ node: n, decision: runDecision(decidedRun(runs)) });
    }
  }
  return out;
}

/**
 * One thing that needs a person. `kind` review: an open review row (`item` its id, null for one worked out from a status;
 * `reviewKind` the row's kind; `title` and `reason` the row's own words, the question a person is asked and why the item is
 * open, null when it sends none; `actions` what the row lists, or its kind's, null for neither). gate: a gate to decide
 * (`options` its decisions; `held` true when its decision held it, with `decision` when known). held: a step the server holds
 * for a person that no row above covers.
 * @typedef {{ kind: string, id: string, ref: string, why: string, item?: string | null, reviewKind?: string | null, title?: string | null, reason?: string | null, actions?: string[] | null, options?: string[] | null, held?: boolean, local?: boolean, decision?: string | null, cap?: string }} AttentionItem
 */

/**
 * The attention item for a held gate: a gate item (decided again with the same command), its own id so it rings once held.
 * @returns {AttentionItem}
 */
export function heldGateItem({ node: n, decision }) {
  const epoch = n.epoch ?? n.data?.epoch;
  return {
    kind: 'gate',
    id: `gate:${n.key ?? n.id}${epoch != null ? `:${epoch}` : ''}:held`,
    ref: String(n.key ?? n.id),
    why: one(`held by its decision${decision ? ` "${decision}"` : ''}; decide again to let the work behind it go on`),
    options: Array.isArray(n.data?.options) && n.data.options.length ? n.data.options.map(String) : null,
    held: true,
    decision: decision || null,
  };
}

/**
 * Everything that needs a person right now: open review items, plus the gates that can be decided now. When the
 * frontier was read, `readyIds` (its ids and keys) says which: every open gate on it, whatever its status. Graph Watch
 * Lite decides a gate in pending, ready, active, blocked, failed or needs_review once its prerequisites are finished
 * (enforcer-dag CheckGate), and a gate with every prerequisite met is on its frontier in any of them. Without the
 * frontier (`readyIds` null) a gate is offered when its own status is active or ready and every prerequisite it lists
 * is done. Held gates (heldGates) are added by the caller, which can read runs: attentionItems puts the whole list
 * together.
 * @returns {AttentionItem[]}
 */
export function needsYou(nodes, reviewItems = [], readyIds = new Set()) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  /** @type {AttentionItem[]} */
  const out = [];
  for (const r of reviewItems || []) {
    const ref = r.node_key || r.key || byId.get(r.node_id)?.key || r.node_id || r.id;
    // the row's own words, when it sends them (Graph Watch Lite; the hosted service from enforcer-graph e3ffde1)
    const title = one(r.title);
    const reason = one(r.reason);
    out.push({
      kind: 'review',
      reviewKind: r.kind ?? null,
      id: `review:${r.id ?? ref}`,
      ref: String(ref),
      // a row worked out from a step's status has no item id: the queue was not readable (reviewRowsFromNodes)
      item: r.local ? null : String(r.id ?? ref),
      title: title || null,
      reason: reason || null,
      why: one(reason || title || r.kind || r.state || 'a verdict needs a person'),
      actions: reviewActions(r),
      ...(raiseFlag(r) ? { cap: raiseFlag(r) } : {}),
      ...(r.local ? { local: true } : {}),
    });
  }
  const onFrontier = (n) => [n.id, n.key].some((x) => x != null && readyIds.has(x));
  // `readyIds` null = the frontier could not be read: the gate's own status and prerequisite list decide
  const decidableAlone = (n) => {
    if (!['active', 'ready'].includes(n.status)) return false;
    const deps = n.depends_on || n.prerequisites || n.requires;
    return Array.isArray(deps) ? deps.every((d) => ['done', 'cancelled'].includes(byId.get(d?.id ?? d?.key ?? d)?.status)) : true;
  };
  for (const n of nodes) {
    if (n.type !== 'gate' || ['done', 'cancelled'].includes(n.status)) continue;
    const decidable = readyIds === null ? decidableAlone(n) : onFrontier(n);
    if (decidable)
      out.push({
        kind: 'gate',
        id: `gate:${n.key ?? n.id}${(n.epoch ?? n.data?.epoch) != null ? `:${n.epoch ?? n.data.epoch}` : ''}`,
        ref: String(n.key ?? n.id),
        why: one(n.data?.decision || n.title || 'a gate is ready to decide'),
        options: Array.isArray(n.data?.options) && n.data.options.length ? n.data.options.map(String) : null,
      });
  }
  return out;
}

/**
 * The flag that raises the cap an over-cap step went over: `continue` is refused by both servers without one. The row
 * says which cap fired in its reason ("max_turns 1 exceeded: 2 turns"); with no word of it the turn cap, the one
 * a step is given first. The flag arrives in graphwatch's `resolve` with Graph Watch plan WP0.5.
 */
export function capFlag(row) {
  const text = `${row?.over_cap?.reason ?? ''} ${row?.reason ?? ''}`;
  if (/max_usd/.test(text)) return '--max-usd <usd>';
  if (/max_turns/.test(text)) return '--max-turns <n>';
  const caps = row?.over_cap?.caps;
  return caps?.max_usd != null && caps?.max_turns == null ? '--max-usd <usd>' : '--max-turns <n>';
}

/**
 * The flag `continue` needs on a review row, or null when it needs none: the cap flag on an over-cap step (capFlag), and
 * on an epoch over the graph's token budget (graph_over_budget, Graph Watch Lite's) the raised budget, which Lite
 * refuses `continue` without ("needs a token_budget above the tokens this epoch has used"). The flag is the one
 * Graph Watch plan WP0.5 adds to graphwatch's `resolve`.
 */
export function raiseFlag(row) {
  if (row?.kind === 'node_over_cap') return capFlag(row);
  if (row?.kind === 'graph_over_budget') return '--token-budget <n>';
  return null;
}

/**
 * Review rows worked out from the steps' own statuses, for a server whose review queue cannot be read: a step that
 * is verifying, in needs_review, or whose verdict was rejected or escalated waits on a person. They carry no item id
 * (`local`), so the answer is found in the inbox. Only used when the queue is unreadable, and said so on screen.
 */
export function reviewRowsFromNodes(nodes) {
  return (nodes || [])
    .filter(
      (n) =>
        !['done', 'cancelled'].includes(n?.status) &&
        (n.status === 'verifying' || n.status === 'needs_review' || ['rejected', 'escalated'].includes(n.verdict?.state || n.verification?.state)),
    )
    .map((n) => ({ node_key: n.key ?? n.id, reason: 'a person must resolve the verdict', local: true }));
}

/**
 * The one list of what needs a person (plan section 5.2), the same for `--attend` and `enforcer dispatch status`:
 *   1. every open review row, answered with the actions the row lists (else its kind's);
 *   2. every gate on the frontier, answered with `decide` and the gate's options;
 *   3. every `held` entry whose reason is gate_held, answered by deciding again;
 *   4. any other `held` entry that no row above covers: held, with no action here.
 * `review` is the open review rows ([] when none); `frontier` the frontier's rows with the server's `.held` list, or
 * null when it could not be read; `runsOf(node)` reads a node's runs for a server that sends no `held` list.
 * Returns {items, held}, `held` being the server's list or null.
 * @param {any[]} nodes
 * @param {{ review?: any[], frontier?: (any[] & { held?: any[] }) | null, runsOf?: ((n: any) => Promise<any[]>) | null }} [opts]
 * @returns {Promise<{ items: AttentionItem[], held: any[] | null }>}
 */
export async function attentionItems(nodes, { review = [], frontier = null, runsOf = null } = {}) {
  const ready = frontier ? new Set(frontier.flatMap((n) => [n?.id, n?.node_id, n?.key].filter((x) => x != null))) : null;
  const held = Array.isArray(frontier?.held) ? frontier.held : null;
  const heldItems = (await heldGates(nodes, { held, runsOf })).map(heldGateItem);
  // a gate held by its decision is listed once, as held, even when the frontier also holds it
  const heldRefs = new Set(heldItems.map((i) => i.ref));
  const items = [...needsYou(nodes, review, ready).filter((i) => !(i.kind === 'gate' && heldRefs.has(i.ref))), ...heldItems];
  const refs = new Set(items.map((i) => i.ref));
  // a held entry may name its step by id alone: its key is the step's ref in the list
  const keyOf = new Map(nodes.filter((n) => n?.id != null && n.key != null).map((n) => [n.id, String(n.key)]));
  for (const h of held || []) {
    const ref = String(h?.key ?? keyOf.get(h?.node_id) ?? h?.node_id ?? '');
    if (!ref || h?.why === HELD_BY_DECISION || refs.has(ref)) continue;
    refs.add(ref);
    items.push({ kind: 'held', id: `held:${ref}:${h.why ?? ''}`, ref, why: `held for a person (${h.why || 'unknown'})` });
  }
  return { items, held };
}

/** The items in `current` whose id is not in `seen` (an array or Set of ids). */
export function newItems(seen, current) {
  const s = new Set(seen || []);
  return current.filter((i) => !s.has(i.id));
}

/**
 * The decisions or actions an item is answered with: a gate's `data.options` (the server refuses anything else; free
 * text approve|reject when it declares none, a held gate decided again the same way), a review item's row actions,
 * else its kind's (reviewActions), and only an item with neither gets approve|reject|override. A held entry has none,
 * and neither has a review row that lists none because nothing resolves it as it stands.
 */
export function itemActions(item) {
  if (item.kind === 'gate') return item.options?.length ? item.options : ['approve', 'reject'];
  if (item.kind === 'held') return [];
  return Array.isArray(item.actions) ? item.actions : DEFAULT_REVIEW_ACTIONS;
}

/** A review row that lists no action because nothing resolves it as it stands (see reviewActions): looked at in the app, not answered by a command. */
export const nothingResolves = (item) => item.kind === 'review' && !item.local && itemActions(item).length === 0;

/** Whether a command can answer the item: not a held entry, not a row nothing resolves now, and not a row worked out from a status. */
export const answerable = (item) => !(item.kind === 'held' || item.local || nothingResolves(item));

/**
 * The command a person runs to answer an item, ready to paste after `!` in Claude Code, with itemActions as `a|b`
 * (pick one). `continue` on an over-cap step or an over-budget graph is refused without a raised limit, so it prints
 * with the flag that raises it: `continue --max-turns <n>|split` is either `continue --max-turns <n>` or `split`.
 * Something else a person holds, and a review item worked out from a status (no item id), is found in the inbox.
 */
export function answerCommand(item, graph = '<graph>', gw = 'graphwatch') {
  if (item.kind === 'gate') return `${gw} decide ${graph} ${item.ref} ${itemActions(item).join('|')} --note "<why>"`;
  if (!answerable(item)) return `${gw} inbox ${graph}`;
  const actions = itemActions(item).map((a) => (a === 'continue' && item.cap ? `continue ${item.cap}` : a));
  return `${gw} resolve ${graph} ${item.item ?? item.ref} ${actions.join('|')} --note "<why>"`;
}

/**
 * An item as `enforcer dispatch status --json` prints it. `answer` is the exact command the text status prints;
 * null with `instead` (where to answer) for a server that takes no decisions over its API.
 */
export function itemJson(item, graph = '<graph>', { gw = 'graphwatch', instead = null } = {}) {
  return {
    kind: item.kind,
    review_kind: item.reviewKind ?? null,
    ref: item.ref,
    item: item.kind === 'review' && !item.local ? (item.item ?? null) : null,
    id: item.id,
    why: item.why,
    // the row's own question and its reason, when it sent them; null for anything else
    title: item.title ?? null,
    reason: item.reason ?? null,
    actions: itemActions(item),
    held: Boolean(item.held),
    local: Boolean(item.local),
    answer: instead ? null : answerCommand(item, graph, gw),
    instead: instead || null,
  };
}

/**
 * The one line for an item: what needs a person, and the exact command that answers it. `gw` is how graphwatch is started
 * for the server in use (server.mjs graphwatch); `instead` says where to answer when the server has no route for it.
 */
export function attentionLine(item, graph = '<graph>', { gw = 'graphwatch', instead = null } = {}) {
  const head = `ATTENTION ${item.kind} ${item.ref}: ${item.why}`;
  if (instead) return `${head} (${instead})`;
  // a row nothing resolves as it stands has no answer to paste: the app or the inbox is where it is looked at
  if (nothingResolves(item)) return `${head} (no action answers it as it stands; look in the app, or: ! ${answerCommand(item, graph, gw)})`;
  return `${head} (answer: ! ${answerCommand(item, graph, gw)}; or all at once: ! ${gw} attend ${graph})`;
}

const seenPath = (stateDir) => join(stateDir, 'attention-seen.json');

export function loadSeen(stateDir) {
  try {
    const v = JSON.parse(readFileSync(seenPath(stateDir), 'utf8'));
    return new Set(Array.isArray(v) ? v : []);
  } catch {
    return new Set();
  }
}

export function saveSeen(stateDir, seen) {
  mkdirSync(dirname(seenPath(stateDir)), { recursive: true, mode: 0o700 });
  writeFileSync(seenPath(stateDir), JSON.stringify([...seen]));
}

/**
 * notify-send with a short title when the binary exists; never throws, never fails the dispatcher.
 * ENFORCER_DISPATCH_NOTIFY=0 turns it off: the log line stays, the desktop stays quiet. The test preload sets it, so a
 * suite that drives --attend or the 404 exit never reaches the developer's desktop.
 */
export function notify(title, body = '') {
  if (process.env.ENFORCER_DISPATCH_NOTIFY === '0') return;
  try {
    spawnSync('notify-send', [title, body], { stdio: 'ignore', timeout: 5000 });
  } catch {
    /* no binary or no desktop: the log line is the notification */
  }
}

/** Needs-you count in the log: the last `ATTENTION` ids minus nothing; used by status when it has only nodes. */
export function seenCount(stateDir) {
  return existsSync(seenPath(stateDir)) ? loadSeen(stateDir).size : 0;
}
