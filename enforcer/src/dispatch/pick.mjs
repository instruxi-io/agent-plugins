// `enforcer dispatch list` and the picker `enforcer dispatch` shows on a terminal when no graph is named: the graphs on
// the server in use (config.mjs: the base-URL variable, else the saved sign-in's), with what each has left, running and ready first and
// finished last. Works against the hosted service (one list read with progress and work counts) and against a server
// that refuses those includes, such as Graph Watch Lite (the plain list, then each graph's nodes).
import { emitKeypressEvents } from 'node:readline';
import { APIError } from './api.mjs';
import { attentionItems, reviewRowsFromNodes } from './attention.mjs';

/** How many graphs are read node by node when the list carries no counts. */
export const NODE_READ_CAP = 50;

// sort order: work going on, work to start, work waiting on a person, then nothing to do, finished last
const RANK = { running: 0, ready: 1, 'needs you': 2, waiting: 3, idle: 4, empty: 5, finished: 6 };

/** Counts from a graph's nodes: {total, left, running, ready, needsYou, complete}. */
export function nodeCounts(nodes) {
  const live = nodes.filter((n) => n.status !== 'cancelled');
  const open = live.filter((n) => n.status !== 'done');
  const gate = (n) => ['gate', 'release'].includes(n.type);
  return {
    total: live.length,
    left: open.length,
    running: open.filter((n) => n.status === 'running').length,
    ready: open.filter((n) => n.status === 'ready' && !gate(n)).length,
    // a blocked gate is held by its decision (or by hand): only a person deciding it again moves the graph
    needsYou: open.filter(
      (n) => (gate(n) && n.status === 'ready') || (n.type === 'gate' && n.status === 'blocked') || ['verifying', 'needs_review', 'failed'].includes(n.status),
    ).length,
    complete: false,
  };
}

/** Counts from a hosted list row (include=progress,work_counts), or null when the row carries none. */
function rowCounts(g) {
  const p = g.progress;
  const w = g.work_counts;
  if (!p && !w) return null;
  const total = Number(p?.live ?? g.node_count ?? 0);
  const done = Number(p?.done ?? 0);
  return {
    total,
    left: p ? Math.max(0, total - done) : null,
    running: Number(w?.running ?? 0),
    ready: Number(w?.ready ?? 0),
    // `held` (gates held by a decision) is counted when the service sends it; it leaves them out of `gates`
    needsYou: Number(w?.gates ?? 0) + Number(w?.needs_me ?? 0) + Number(w?.held ?? 0),
    complete: g.complete === true,
  };
}

/** One row of the list: {id, name, slug, lifecycle, epoch, state, left, total, needs_you, updated}. needs_you is null when the counts are not known. */
export function graphRow(g, counts) {
  const c = counts || { total: Number(g.node_count ?? 0), left: null, running: 0, ready: 0, needsYou: 0 };
  const lifecycle = g.lifecycle || 'terminal';
  let state;
  if (c.total === 0 && c.left !== null) state = 'empty';
  else if (c.complete || (c.left === 0 && c.total > 0)) state = lifecycle === 'open' ? 'idle' : 'finished';
  else if (c.running > 0) state = 'running';
  else if (c.ready > 0) state = 'ready';
  else if (c.needsYou > 0) state = 'needs you';
  else state = 'waiting';
  return {
    id: String(g.id),
    name: String(g.name || g.slug || g.id),
    slug: g.slug || null,
    lifecycle,
    epoch: g.epoch ?? null,
    state,
    left: c.left,
    total: c.total,
    needs_you: counts ? c.needsYou : null,
    updated: g.updated_at || g.created_at || '',
  };
}

/** Running and ready first, finished last; within a state the most recently changed first, then by name. */
export function sortRows(rows) {
  return [...rows].sort(
    (a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || String(b.updated).localeCompare(String(a.updated)) || a.name.localeCompare(b.name),
  );
}

const leftText = (r) => (r.left === null ? '? steps left' : `${r.left} step${r.left === 1 ? '' : 's'} left`);

/** A row's status words: lifecycle/state and steps left, with the reset hint on a finished graph. */
export function rowStatus(r) {
  const s = `${r.lifecycle}/${r.state}, ${leftText(r)}`;
  return r.state === 'finished' ? `${s} (finished: reset to a new epoch to run it again)` : s;
}

/** Aligned lines: name, id, lifecycle/state, steps left. */
export function formatRows(rows) {
  if (!rows.length) return [];
  const w = Math.min(40, Math.max(...rows.map((r) => r.name.length)));
  const wi = Math.max(...rows.map((r) => r.id.length));
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}~` : s);
  return rows.map((r) => `${clip(r.name, w).padEnd(w)}  ${r.id.padEnd(wi)}  ${rowStatus(r)}`);
}

/**
 * The graphs on the server `api` talks to, as sorted rows. The hosted list answers progress and work counts in one read;
 * a server that refuses the includes (400) is read plainly, and then its first NODE_READ_CAP graphs node by node, one at
 * a time.
 */
export async function listGraphs(api) {
  let graphs;
  let counted = true;
  try {
    graphs = await api.graphs(true);
  } catch (e) {
    if (!(e instanceof APIError) || e.status !== 400) throw e;
    counted = false;
    graphs = await api.graphs(false);
  }
  const rows = [];
  for (const [i, g] of graphs.entries()) {
    let counts = counted ? rowCounts(g) : null;
    let nodes = null;
    if (!counts && i < NODE_READ_CAP) {
      try {
        nodes = await api.nodes(g.id);
        counts = nodeCounts(nodes);
      } catch {
        counts = null;
      }
    }
    // counts read from the nodes (a server without work counts) say "needs you" from the step statuses, which miss the
    // gates the frontier holds and count what nothing answers. The number a row shows is the length of the one list
    // `dispatch status` counts (plan 5.2), so it is read from that list for every row with steps left, whatever is
    // running (it moves the row's state only when nothing runs or is ready). A server's own work counts already include
    // the gates, the review rows and the held entries: no further reads for those rows.
    if (nodes && counts && counts.left !== 0 && !counts.complete) {
      const n = await needsYouCount(api, g.id, nodes);
      if (n !== null) counts = { ...counts, needsYou: n };
    }
    rows.push(graphRow(g, counts));
  }
  return sortRows(rows);
}

/**
 * How many things on graph `g` need a person: the length of the one list `enforcer dispatch status` counts
 * (attention.mjs attentionItems: open review rows, gates on the frontier, held entries). Null when it cannot be read, and
 * the row keeps the count it had.
 */
export async function needsYouCount(api, g, nodes = null) {
  try {
    const all = nodes ?? (await api.nodes(g));
    const open = all.filter((n) => !['done', 'cancelled'].includes(n?.status));
    const review = await api.reviewOpen(g).catch(() => null);
    const frontier = await api.frontier(g).catch(() => null);
    const { items } = await attentionItems(all, {
      review: review ?? reviewRowsFromNodes(open),
      frontier: Array.isArray(frontier) ? frontier : null,
      runsOf: (n) => api.runs(g, n.id ?? n.key),
    });
    return items.length;
  } catch {
    return null;
  }
}

/** The picker's reaction to one key: {index, done?, cancelled?}. `key` is a readline keypress key. */
export function pickerKey(state, key, count) {
  const k = key || {};
  if (k.ctrl && k.name === 'c') return { ...state, cancelled: true };
  if (k.name === 'escape' || k.name === 'q') return { ...state, cancelled: true };
  if (k.name === 'return' || k.name === 'enter') return count ? { ...state, done: true } : { ...state, cancelled: true };
  if (!count) return state;
  if (k.name === 'up' || k.name === 'k') return { ...state, index: (state.index - 1 + count) % count };
  if (k.name === 'down' || k.name === 'j') return { ...state, index: (state.index + 1) % count };
  if (k.name === 'home') return { ...state, index: 0 };
  if (k.name === 'end') return { ...state, index: count - 1 };
  return state;
}

/** The picker's screen: a header and one line per row, the chosen one marked. */
export function pickerLines(rows, index) {
  const lines = formatRows(rows);
  return ['Pick a graph to dispatch (up/down, Enter to start, q or Esc to cancel):', ...lines.map((l, i) => (i === index ? `> ${l}` : `  ${l}`))];
}

/**
 * An arrow-key picker on a terminal: resolves to the chosen row, or null when cancelled. `input` must be a TTY stream
 * (raw mode); `output` is where the list is drawn. No dependency: readline's keypress events and ANSI cursor moves.
 */
export function pick(rows, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    let state = { index: 0 };
    let drawn = 0;
    const draw = () => {
      if (drawn) output.write(`\x1b[${drawn}A`);
      const lines = pickerLines(rows, state.index);
      output.write(lines.map((l) => `\x1b[2K${l}\n`).join(''));
      drawn = lines.length;
    };
    const wasRaw = input.isRaw;
    emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.resume();
    const onKey = (_s, key) => {
      state = pickerKey(state, key, rows.length);
      if (state.cancelled || state.done) {
        input.off('keypress', onKey);
        input.setRawMode?.(Boolean(wasRaw));
        input.pause();
        resolve(state.done ? rows[state.index] : null);
        return;
      }
      draw();
    };
    input.on('keypress', onKey);
    draw();
  });
}
