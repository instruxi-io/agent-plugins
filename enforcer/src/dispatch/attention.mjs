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
 * The actions each review kind accepts (any other is 400 invalid_action), for a row that does not list its own. Graph
 * Watch Lite's queue rows carry `actions`; the hosted queue's rows do not, and this mirrors its validity table
 * (enforcer-graph internal/review/review.go actionsByKind). verdict_unverified takes approve/reject only while the run
 * holds its node and accept only while it does not; the server decides which.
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
};

/** A review row's own actions; else its kind's; else null (the answer line falls back to DEFAULT_REVIEW_ACTIONS). */
export function reviewActions(r) {
  const own = Array.isArray(r?.actions) ? r.actions.filter((a) => typeof a === 'string' && a) : [];
  if (own.length) return own;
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

/** The attention item for a held gate: a gate item (decided again with the same command), its own id so it rings once held. */
export function heldGateItem({ node: n, decision }) {
  const epoch = n.epoch ?? n.data?.epoch;
  return {
    kind: 'gate',
    id: `gate:${n.key ?? n.id}${epoch != null ? `:${epoch}` : ''}:held`,
    ref: String(n.key ?? n.id),
    why: one(`held by its decision${decision ? ` "${decision}"` : ''}; decide again to let the work behind it go on`),
    options: Array.isArray(n.data?.options) && n.data.options.length ? n.data.options.map(String) : null,
    held: true,
  };
}

/**
 * Everything that needs a person right now: open review items, plus gate nodes that are active with every
 * prerequisite done. `readyIds` (the frontier's ids) also marks a gate decidable when the node carries no
 * prerequisite list. Held gates (heldGates) are added by the caller, which can read runs.
 */
export function needsYou(nodes, reviewItems = [], readyIds = new Set()) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = [];
  for (const r of reviewItems || []) {
    const ref = r.node_key || r.key || byId.get(r.node_id)?.key || r.node_id || r.id;
    out.push({
      kind: 'review',
      id: `review:${r.id ?? ref}`,
      ref: String(ref),
      item: String(r.id ?? ref),
      why: one(r.reason || r.title || r.kind || r.state || 'a verdict needs a person'),
      actions: reviewActions(r),
    });
  }
  for (const n of nodes) {
    if (n.type !== 'gate' || n.status !== 'active') continue;
    const deps = n.depends_on || n.prerequisites || n.requires;
    const decidable = Array.isArray(deps) ? deps.every((d) => (byId.get(d?.id ?? d?.key ?? d) || {}).status === 'done') : readyIds.has(n.id);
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

/** The items in `current` whose id is not in `seen` (an array or Set of ids). */
export function newItems(seen, current) {
  const s = new Set(seen || []);
  return current.filter((i) => !s.has(i.id));
}

/**
 * The command a person runs to answer an item, ready to paste after `!` in Claude Code. A gate's decision must be
 * one of its `data.options` when it declares them (the server refuses anything else); otherwise it is free text and
 * approve|reject are offered (a held gate is decided again the same way). Something else a person holds is found in
 * the inbox. A review item takes the actions its row lists, else its kind's (reviewActions); only an
 * item with neither gets approve|reject|override.
 */
export function answerCommand(item, graph = '<graph>', gw = 'graphwatch') {
  if (item.kind === 'gate') return `${gw} decide ${graph} ${item.ref} ${(item.options || ['approve', 'reject']).join('|')} --note "<why>"`;
  if (item.kind === 'held') return `${gw} inbox ${graph}`;
  const actions = item.actions?.length ? item.actions : DEFAULT_REVIEW_ACTIONS;
  return `${gw} resolve ${graph} ${item.item ?? item.ref} ${actions.join('|')} --note "<why>"`;
}

/**
 * The one line for an item: what needs a person, and the exact command that answers it. `gw` is how graphwatch is started
 * for the server in use (server.mjs graphwatch); `instead` says where to answer when the server has no route for it.
 */
export function attentionLine(item, graph = '<graph>', { gw = 'graphwatch', instead = null } = {}) {
  const head = `ATTENTION ${item.kind} ${item.ref}: ${item.why}`;
  if (instead) return `${head} (${instead})`;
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
