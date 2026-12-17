// A claude worker's usage while it runs, read from its stream-json output, for the run's spending caps.
//
// The graph holds a run's reported `usage.turns` and `usage.cost_usd` against the graph's node_caps (hosted
// enforcer-graph internal/runs/over_cap.go; Graph Watch Lite rule 16) and answers the run's next heartbeat `over_cap`
// once either is passed. Those totals have to reach it while the worker runs, or a cap never fires. The worker's own
// heartbeat hook sends usage too, but only when a third of the lease is spent (about every 100 s on a 300 s lease),
// so a short step runs well past its cap before the graph hears of it. The dispatcher reads the stream instead: it
// grows with every model response whatever the worker's hooks do.
//
// A StreamMeter reads the stream forward from where it last stopped (a long stream is never re-read), and counts from
// the worker's claim: the run's turns are the model responses after the claim card came back, each counted once (Claude
// Code writes one stream line per content block), and its tokens and dollars are those responses', tallied exactly as
// the graph hooks tally a transcript (UsageTally), so the dispatcher's figures and the hooks' agree. A second claim in
// the same stream starts the count again.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { UsageTally, typedUsage } from '../graph/hooks/common.mjs';
import { claimedRun, toolText } from './card.mjs';
import { isObj } from './util.mjs';

/** Seconds between two live usage posts for one worker, at the least: a post goes out only after a new turn. */
export const DEFAULT_USAGE_EVERY = 5;

export class StreamMeter {
  constructor(path) {
    this.path = path;
    this.offset = 0;
    this.claims = new Set();
    this.runId = null;
    this.reported = false;
    this.tally = null;
  }

  /** Read what the stream gained since the last call; returns this. Never throws. */
  poll() {
    let size;
    try {
      size = statSync(this.path).size;
    } catch {
      return this;
    }
    if (size < this.offset) this.offset = 0; // rewritten: read it again
    if (size === this.offset) return this;
    let chunk;
    try {
      const fd = openSync(this.path, 'r');
      try {
        const buf = Buffer.allocUnsafe(size - this.offset);
        const n = readSync(fd, buf, 0, buf.length, this.offset);
        chunk = buf.subarray(0, n).toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return this;
    }
    // only whole lines: a half-written one is read again next time
    const end = chunk.lastIndexOf('\n');
    if (end < 0) return this;
    this.offset += Buffer.byteLength(chunk.slice(0, end + 1), 'utf8');
    for (const line of chunk.slice(0, end).split('\n')) this.line(line);
    return this;
  }

  line(text) {
    if (!text.startsWith('{')) return;
    let e;
    try {
      e = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObj(e) || !isObj(e.message)) return;
    const content = Array.isArray(e.message.content) ? e.message.content : [];
    if (e.type === 'assistant') {
      for (const c of content) {
        const name = isObj(c) && c.type === 'tool_use' ? String(c.name ?? '') : '';
        if (name.endsWith('graph_next_work')) this.claims.add(c.id);
        else if (name.endsWith('graph_report') && this.tally) this.reported = true;
      }
      // a response that only claims is not a turn of the run it claims
      if (this.tally) this.tally.add(e.message);
    } else if (e.type === 'user') {
      for (const c of content) {
        if (!isObj(c) || c.type !== 'tool_result' || !this.claims.has(c.tool_use_id)) continue;
        const run = claimedRun(toolText(c.content));
        if (run && run !== this.runId) {
          this.runId = run;
          this.reported = false;
          this.tally = new UsageTally();
        }
      }
    }
  }

  /** The run's usage so far as the graph's runs.Usage body, or null before the claim or the first turn after it. */
  usage({ model = null, endpoint = false } = {}) {
    if (!this.tally) return null;
    // a self-hosted endpoint's tokens are not a provider bill: no cost_usd (docs/graph/ROUTES.md section 2)
    const body = typedUsage(this.tally.result(!endpoint));
    if (!body) return null;
    if (!body.model && model) body.model = String(model);
    return body.model ? body : null;
  }

  get turns() {
    return this.tally ? this.tally.seen.size : 0;
  }
}

/**
 * The final usage of a claude worker's run, from its finished stream: the harness adapter's usageAfterExit. Null with
 * no claim or no turn after it.
 */
export function claudeRunUsage(path, { model = null, endpoint = false } = {}) {
  if (!path) return null;
  return new StreamMeter(path).poll().usage({ model, endpoint });
}
