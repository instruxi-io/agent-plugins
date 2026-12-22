// `enforcer dispatch tail [<graph>] [--node <key>] [--workers|--workers-only] [--no-follow] [--lines N] [--color]`: follow what a
// dispatcher and its workers write, as plain lines, in a terminal or a Herdr pane (plan WP1.1, finding F17).
//
//   <graph>        the dispatcher's readable log, <state>/dispatcher.log
//   --node <key>   that step's current attempt, <state>/logs/<key>[.e<epoch>].<attempt>.jsonl, as plain lines: what the
//                  worker said, one line for each tool call, and its errors. When the next attempt starts, it moves on.
//   --workers      the dispatcher's log and every running worker in one stream; a worker's lines start with `[<key>] `
//   --workers-only the running workers' lines alone, not the dispatcher's own log: for a pane beside one that already shows
//                  the dispatcher (the Herdr layout, src/herdr/layout.mjs), where both would print it twice
//
// Every line goes through the redaction a worker's stream gets when the worker exits (logs.mjs redactText: the literal keys
// the process knows, then the patterns of src/graph/redact.mjs) BEFORE it is printed. A live stream is not redacted on
// disk yet: whatever a tool echoed is still in it. A line is shown only once its newline is there, so a key that arrives in
// two reads is whole when it is redacted. Control characters and escape sequences are stripped as well: a tool's output may
// hold anything, and none of it should reach the person's terminal as a command.
//
// Notes about the tail itself (no dispatcher running, waiting for a log, the next attempt) go to stderr as `-- ...` lines,
// each said once, so stdout is only what the dispatcher and its workers wrote.
import { closeSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pidAlive } from '../lite-local.mjs';
import { safeIdent } from './ident.mjs';
import { addEnvSecrets, addSecret, redactText } from './logs.mjs';
import { dispatchDir, operatorKey } from './server.mjs';
import { isObj } from './util.mjs';

export const DEFAULT_LINES = 20;
export const POLL_MS = 300;
/** A line this long with no newline yet is not kept: it is skipped up to its newline. */
const MAX_LINE = 8 * 1024 * 1024;
/** How much of what was read is remembered, to tell a file that grew from one that was rewritten under us. */
const MARK = 4096;
const HEAD = 256; // of a file's first line, kept to know it again
/** With --no-follow, an unfinished last line is shown only when its file has been quiet this long (its writer is gone). */
const QUIET_MS = 2000;
const MAX_TEXT_LINES = 40;
const EMPTY = Buffer.alloc(0);

// ---- what may be shown

const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Text without escape sequences or control characters (a newline and a tab stay). */
export const plain = (s) => String(s).replace(ESCAPES, '').replace(CONTROLS, '');

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
/** Whether a line can be inside a private key: base64, a header of an encrypted one (RFC 1421), or blank. */
const isKeyBody = (text) => {
  const t = text.trim();
  return /^[A-Za-z0-9+/=]*$/.test(t) || /^(?:Proc-Type|DEK-Info): /.test(t);
};
/** The most lines hidden after a BEGIN line (a 16384-bit RSA key is about 200). */
const MAX_KEY_LINES = 500;

/**
 * Redacts one line at a time. The patterns see a line, and a private key in plain text spans many: from its BEGIN line,
 * nothing is shown (that line says `[redacted:pem]`) while the lines look like a key's body, up to its END line. A BEGIN line
 * that is only quoted (a grep pattern, a message) has no body, no END line may ever come, and what follows it is not a key:
 * the first line that is not a key's body ends the hiding and is shown, as is every line after MAX_KEY_LINES.
 */
export class LineRedactor {
  constructor(extra = []) {
    this.extra = extra;
    this.inKey = false;
    this.hidden = 0; // lines hidden since the BEGIN line
  }

  /** The line as it may be shown, or null when it is inside a private key block. */
  line(text) {
    if (this.inKey) {
      const end = PEM_END.exec(text);
      if (end) {
        this.inKey = false;
        text = text.slice(end.index + end[0].length);
        if (!text.trim()) return null;
      } else if (this.hidden < MAX_KEY_LINES && isKeyBody(text)) {
        this.hidden++;
        return null;
      } else this.inKey = false; // not a key's body: the BEGIN line was only quoted
    }
    const [out] = redactText(text, this.extra);
    const begin = PEM_BEGIN.exec(text);
    if (begin && !PEM_END.test(text.slice(begin.index))) {
      this.inKey = true;
      this.hidden = 0;
    }
    return out;
  }
}

// ---- a worker's stream as plain lines

const ARG_OF = {
  Bash: 'command',
  Read: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
  Grep: 'pattern',
  Glob: 'pattern',
  WebFetch: 'url',
  WebSearch: 'query',
  ToolSearch: 'query',
  Task: 'description',
  Agent: 'description',
};
/** `mcp__plugin_enforcer_enforcer__graph_report` reads as `graph_report`. */
const toolName = (n) => (/^mcp__.+?__(.+)$/.exec(String(n)) || [null, String(n)])[1];
const oneLine = (s, n = 200) => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};
const firstLine = (s) =>
  String(s ?? '')
    .split('\n')
    .find((l) => l.trim()) || '';
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : (b?.text ?? ''))).join('\n') : '');
const words = (t, scrub) => {
  const l = scrub(String(t ?? ''))
    .split('\n')
    .map((x) => x.trimEnd())
    .filter(Boolean);
  return l.length > MAX_TEXT_LINES ? [...l.slice(0, MAX_TEXT_LINES), `... (${l.length - MAX_TEXT_LINES} more lines)`] : l;
};
const toolLine = (name, input, scrub) => {
  const n = toolName(name);
  let arg = '';
  if (typeof input === 'string') arg = input;
  else if (isObj(input)) arg = typeof input[ARG_OF[n]] === 'string' ? input[ARG_OF[n]] : Object.keys(input).length ? JSON.stringify(input) : '';
  return `> ${n}${arg ? `: ${oneLine(scrub(arg))}` : ''}`;
};
const failure = (name, text, scrub, how = 'failed') => `! ${name || 'tool'} ${how}: ${oneLine(firstLine(scrub(String(text ?? ''))), 300) || 'no message'}`;
const money = (usd) => (Number.isFinite(usd) ? (usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`) : null);
const counted = (n) => (Number.isFinite(n) ? `${n} turn${n === 1 ? '' : 's'}` : null);

/**
 * Text is scrubbed (`scrub`: the redaction) BEFORE it is cut down to a line: a key that straddles the cut would otherwise
 * show its first half, which no pattern matches.
 *
 * One worker's stream, a line at a time, as the plain lines a person reads: the session start, what the worker said, one
 * line for each tool call (`> Bash: git status`), each error (`! Bash failed: ...`) and how it ended. A line that is not
 * JSON (the harness's own stderr) is passed on as it is. It knows the Claude Code, Codex, Gemini and Grok shapes
 * (src/dispatch/harness/*.mjs); an event of any other shape says nothing.
 */
export class StreamFormatter {
  /** @param {(text: string) => string} [scrub] */
  constructor(scrub = (text) => text) {
    this.scrub = scrub;
    this.names = new Map(); // tool call id -> tool name, for the error that answers it
    this.said = ''; // Gemini sends its answer in pieces: the text between two other events is one message
  }

  /** The lines one raw line of the stream says. */
  line(raw) {
    const text = String(raw).trim();
    if (!text) return [];
    if (text[0] === '{') {
      let e = null;
      try {
        e = JSON.parse(text);
      } catch {
        /* not JSON: shown as it is */
      }
      if (isObj(e)) return this.event(e);
    }
    return [...this.end(), String(raw)];
  }

  /** What was held back (Gemini's message in pieces) when the stream ends or something else comes. */
  end() {
    const out = words(this.said, this.scrub);
    this.said = '';
    return out;
  }

  /** @param {any} e */
  event(e) {
    if (e.type === 'message' && e.role === 'assistant') {
      this.said += String(e.content ?? '');
      return [];
    }
    const out = this.end();
    const scrub = this.scrub;
    const content = Array.isArray(e.message?.content) ? e.message.content : [];
    const item = isObj(e.item) ? e.item : {};
    switch (e.type) {
      case 'system':
        if (e.subtype === 'init') out.push(`session started${e.model ? ` (${e.model})` : ''}`);
        else if (e.subtype === 'compact_boundary') out.push('context compacted');
        break;
      case 'assistant':
        if (typeof e.message?.content === 'string') out.push(...words(e.message.content, scrub));
        for (const b of content) {
          if (b?.type === 'text') out.push(...words(b.text, scrub));
          else if (b?.type === 'tool_use') {
            this.names.set(b.id, toolName(b.name));
            out.push(toolLine(b.name, b.input, scrub));
          }
        }
        break;
      case 'user':
        for (const b of content)
          if (b?.type === 'tool_result' && b.is_error === true) out.push(failure(this.names.get(b.tool_use_id), textOf(b.content), scrub));
        break;
      case 'result':
        out.push(this.result(e));
        break;
      // Codex
      case 'thread.started':
        out.push('session started');
        break;
      case 'item.completed':
        if (item.type === 'agent_message') out.push(...words(item.text, scrub));
        else if (item.type === 'command_execution') {
          out.push(toolLine('Bash', { command: item.command }, scrub));
          if (Number.isFinite(item.exit_code) && item.exit_code !== 0)
            out.push(failure('Bash', item.aggregated_output || `exit ${item.exit_code}`, scrub, `failed (exit ${item.exit_code})`));
        } else if (item.type === 'mcp_tool_call') {
          out.push(toolLine(`mcp__${item.server}__${item.tool}`, item.arguments, scrub));
          if (item.status === 'failed' || isObj(item.error)) out.push(failure(item.tool, item.error?.message || 'the call failed', scrub));
        }
        break;
      case 'turn.failed':
        out.push(`! turn failed: ${oneLine(scrub(String((isObj(e.error) ? e.error.message : e.error) ?? '')), 300) || 'no message'}`);
        break;
      case 'error':
        out.push(`! error: ${oneLine(scrub(String(e.message ?? (isObj(e.error) ? e.error.message : e.error) ?? '')), 300) || 'no message'}`);
        break;
      // Gemini
      case 'init':
        out.push(`session started${e.model ? ` (${e.model})` : ''}`);
        break;
      case 'tool_use': {
        const name = e.tool_name === 'run_shell_command' ? 'Bash' : String(e.tool_name ?? '');
        this.names.set(e.tool_id, name);
        out.push(toolLine(name, e.parameters, scrub));
        break;
      }
      case 'tool_result':
        if (e.status !== undefined && e.status !== 'success') out.push(failure(this.names.get(e.tool_id), String(e.output ?? ''), scrub));
        break;
      default:
        // Grok's one JSON object: {sessionId, text, stopReason, num_turns}
        if (typeof e.text === 'string' && 'sessionId' in e) {
          out.push(...words(e.text, scrub));
          out.push(
            this.result({
              subtype: e.stopReason === 'end_turn' ? 'success' : `error_${e.stopReason}`,
              num_turns: e.num_turns,
              total_cost_usd: e.total_cost_usd,
            }),
          );
        }
    }
    return out;
  }

  /** The line a `result` event ends with: Claude Code's and Codex's (subtype, num_turns, total_cost_usd) or Gemini's (status). */
  result(e) {
    const gemini = e.subtype === undefined && e.status !== undefined;
    const ok = gemini ? e.status === 'success' : e.is_error !== true && (e.subtype === undefined || e.subtype === 'success');
    const word = gemini ? e.status : ok ? e.subtype || 'success' : e.subtype && e.subtype !== 'success' ? e.subtype : 'error';
    if (!ok) return `! result: ${word}${e.result ? `: ${oneLine(this.scrub(String(e.result)), 300)}` : ''}`;
    return `result: ${[word, counted(e.num_turns), money(e.total_cost_usd)].filter(Boolean).join(', ')}`;
  }
}

// ---- following a file

/**
 * One file, read as it grows: the complete lines it has gained since the last poll. A line is returned only once its
 * newline is there. The bytes are kept until then, so a line (and a key in it) that arrives in two reads is whole when it
 * comes out. A file that goes away is waited for. A file that is replaced or truncated (a restarted dispatcher opens its
 * worker streams anew) is read again from its start. A file rewritten in place (a worker's stream is redacted that way when
 * the worker exits) is read again too, but its lines already returned are not returned a second time.
 */
export class Follower {
  /** @param {string} path */
  constructor(path) {
    this.path = path;
    this.reset();
  }

  reset() {
    this.offset = 0; // bytes consumed: the complete lines and the unfinished one in `pending`
    this.consumed = 0; // complete lines consumed since the start of the file
    this.pending = []; // the unfinished last line, as the pieces read so far
    this.waiting = 0; // its length
    this.dropping = false; // inside a line longer than MAX_LINE
    this.head = EMPTY; // the start of the file's first line: the same stream rewritten, or another one
    this.headDone = false;
    this.mark = EMPTY; // the last bytes consumed: appended to, or rewritten
    this.skip = 0; // complete lines to read again without returning them
  }

  /** Whether the bytes just before our place are still the ones we read there. */
  intact(fd) {
    if (!this.mark.length) return true;
    const b = Buffer.allocUnsafe(this.mark.length);
    return readSync(fd, b, 0, b.length, this.offset - this.mark.length) === b.length && b.equals(this.mark);
  }

  /**
   * Whether the file starts as it did when we began: the same stream, rewritten, and not a new one. Its first line says: a
   * stream opens with its session's start, which another attempt's does not repeat.
   */
  sameStart(fd, size) {
    const k = Math.min(this.head.length, size);
    if (!k) return false;
    const b = Buffer.allocUnsafe(k);
    return readSync(fd, b, 0, k, 0) === k && b.equals(this.head.subarray(0, k));
  }

  /**
   * The complete lines the file has gained: {exists, lines}. With `keep`, at most the last `keep` of them (the first look at
   * a file that is already there: its last lines, not all of it).
   */
  poll({ keep = Number.POSITIVE_INFINITY } = {}) {
    let fd;
    try {
      fd = openSync(this.path, 'r');
    } catch {
      this.reset();
      return { exists: false, lines: [] };
    }
    try {
      const size = fstatSync(fd).size;
      if (this.offset > 0 && !(size >= this.offset && this.intact(fd))) {
        const again = this.sameStart(fd, size) ? this.consumed : 0;
        this.reset();
        this.skip = again;
      }
      /** @type {string[]} */
      const lines = [];
      const chunk = Buffer.allocUnsafe(65536);
      let at = this.offset;
      while (at < size) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at);
        if (n <= 0) break;
        this.take(chunk.subarray(0, n), at, lines, keep);
        at += n;
      }
      this.offset = at;
      return { exists: true, lines };
    } finally {
      closeSync(fd);
    }
  }

  take(buf, at, lines, keep) {
    if (!this.headDone) {
      const nl = buf.indexOf(10);
      this.head = Buffer.concat([this.head, buf.subarray(0, Math.min(nl === -1 ? buf.length : nl, HEAD - this.head.length))]);
      this.headDone = nl !== -1 || this.head.length >= HEAD;
    }
    this.mark = Buffer.concat([this.mark, buf]).subarray(-MARK);
    let from = 0;
    for (let i = buf.indexOf(10, from); i !== -1; i = buf.indexOf(10, from)) {
      const piece = buf.subarray(from, i);
      from = i + 1;
      const raw = this.waiting ? Buffer.concat([...this.pending, piece]) : piece;
      const dropped = this.dropping;
      this.dropping = false;
      this.pending = [];
      this.waiting = 0;
      this.consumed++;
      if (this.skip > 0) {
        this.skip--;
        continue;
      }
      if (dropped) continue;
      lines.push(raw.toString('utf8').replace(/\r$/, ''));
      if (lines.length > keep) lines.shift();
    }
    const rest = buf.subarray(from);
    if (rest.length && !this.dropping) {
      this.pending.push(Buffer.from(rest)); // a copy: the chunk is read into again
      this.waiting += rest.length;
      if (this.waiting > MAX_LINE) {
        this.pending = [];
        this.waiting = 0;
        this.dropping = true;
      }
    }
  }

  /** The unfinished last line, taken (its writer is gone: the file will not complete it), or null. */
  flush() {
    if (!this.waiting) return null;
    const line = Buffer.concat(this.pending).toString('utf8').replace(/\r$/, '');
    this.pending = [];
    this.waiting = 0;
    return line;
  }

  /** Whether the file has not been written to for `ms`. */
  quiet(ms, now = Date.now()) {
    try {
      return now - statSync(this.path).mtimeMs >= ms;
    } catch {
      return true;
    }
  }
}

// ---- which files

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

/** The pid of a live dispatcher in this state directory (pids.json once it runs, dispatcher.pid right after a start), or null. */
export function liveDispatcher(state, isAlive = pidAlive) {
  const pid = readJson(join(state, 'pids.json'))?.dispatcher;
  if (Number.isInteger(pid) && isAlive(pid)) return pid;
  try {
    const p = Number(readFileSync(join(state, 'dispatcher.pid'), 'utf8').trim());
    return Number.isInteger(p) && p > 0 && isAlive(p) ? p : null;
  } catch {
    return null;
  }
}

/**
 * The variables the running workers' routes read their endpoint's token from (`token_env` in pids.json meta: names, never
 * values). The dispatcher redacts that token from a stream when its worker exits; tail is another process and knows it only
 * through its own environment, so it needs the names.
 */
export function routeTokenVars(state) {
  const meta = readJson(join(state, 'pids.json'))?.meta;
  if (!isObj(meta)) return [];
  const names = Object.values(meta).map((m) => (isObj(m) ? m.token_env : null));
  return [...new Set(names.filter((n) => typeof n === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(n)))];
}

/**
 * The steps pids.json lists as workers: those whose process is alive, and every one it lists while the dispatcher that wrote it
 * is alive. A worker that has just ended stays on that dispatcher's list until the dispatcher reaps it, and what it wrote is
 * still wanted (a short worker is gone before tail looks). A list left by a dispatcher that is gone proves only its live pids.
 */
export function runningWorkers(state, isAlive = pidAlive) {
  const rec = readJson(join(state, 'pids.json'));
  if (!isObj(rec?.workers)) return [];
  const own = Number.isInteger(rec.dispatcher) && isAlive(rec.dispatcher);
  return Object.entries(rec.workers)
    .filter(([key, pid]) => safeIdent(key) && (own || isAlive(Number(pid))))
    .map(([key]) => key)
    .sort();
}

/**
 * A step's current attempt: the file of `logs/<key>[.e<epoch>].<attempt>.(jsonl|log)` written to most recently (a restarted
 * dispatcher counts its attempts from 1 again, so the highest number is not always the newest), the higher epoch and attempt
 * on a tie. Null when the step has no log.
 */
export function currentLog(logsDir, key) {
  let names;
  try {
    names = readdirSync(logsDir);
  } catch {
    return null;
  }
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(?:e(\\d+)\\.)?(\\d+)\\.(?:jsonl|log)$`);
  let best = null;
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    let t;
    try {
      t = statSync(join(logsDir, name)).mtimeMs;
    } catch {
      continue; // gone since the listing
    }
    const epoch = Number(m[1] || 0);
    const attempt = Number(m[2]);
    if (!best || t > best.t || (t === best.t && (epoch > best.epoch || (epoch === best.epoch && attempt > best.attempt)))) best = { name, t, epoch, attempt };
  }
  return best ? join(logsDir, best.name) : null;
}

// ---- the tail

const HUES = ['36', '33', '35', '32', '34', '96'];
const hueOf = (key) => HUES[[...key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length];
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve(undefined);
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * Follow a state directory's logs. `out` gets the lines (each ending in a newline), `err` the notes about the tail itself.
 * It runs until `signal` aborts; with `follow: false` it shows what is there and returns. Returns 0, or 1 when nothing it
 * was asked for exists (only with `follow: false`: following waits for it).
 * @param {{ state: string, graph?: string, node?: string|null, workers?: boolean, workersOnly?: boolean, follow?: boolean, lines?: number, color?: boolean,
 *   pollMs?: number, secrets?: string[], env?: Record<string, string|undefined>, out: (s: string) => void, err?: (s: string) => void,
 *   signal?: AbortSignal, isAlive?: (pid: any) => boolean }} o
 */
export async function tail({
  state,
  graph = '',
  node = null,
  workers = false,
  workersOnly = false,
  follow = true,
  lines = DEFAULT_LINES,
  color = false,
  pollMs = POLL_MS,
  secrets: given = [],
  env = process.env,
  out,
  err = () => {},
  signal,
  isAlive = pidAlive,
}) {
  const logs = join(state, 'logs');
  if (workersOnly) workers = true;
  // the literal secrets this tail knows: the ones it was given, and the route tokens its environment holds (learned as workers start)
  const secrets = [...given];
  const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const said = new Set();
  const note = (s) => err(`-- ${s}\n`);
  const once = (id, s) => {
    if (!said.has(id)) {
      said.add(id);
      note(s);
    }
  };
  /** @type {Map<string, { id: string, label: string, hue: string, follower: Follower, fmt: StreamFormatter|null, red: LineRedactor, keep: number }>} */
  const sources = new Map();
  let found = false;
  let up = null; // whether a dispatcher was running at the last look

  const show = (src, raw, buf) => {
    for (const l of src.fmt ? src.fmt.line(raw) : [raw]) {
      const p = src.red.line(plain(l));
      if (p === null || p === '') continue;
      const body = p.startsWith('! ') ? paint('31', p) : p;
      buf.push(src.label ? `${paint(src.hue, `[${src.label}]`)} ${body}\n` : `${body}\n`);
    }
  };
  const finish = (src, buf) => {
    const rest = src.follower.flush();
    if (rest !== null) show(src, rest, buf);
    if (src.fmt) for (const l of src.fmt.end()) show(src, l, buf);
  };
  const scrub = (text) => redactText(plain(text), secrets)[0];
  const make = (id, label, path) => {
    const src = {
      id,
      label,
      hue: hueOf(label),
      follower: new Follower(path),
      fmt: id === 'dispatcher' ? null : new StreamFormatter(scrub),
      red: new LineRedactor(secrets),
      keep: Number.POSITIVE_INFINITY,
    };
    sources.set(id, src);
    return src;
  };

  let first = true;
  const pass = () => {
    const buf = [];
    const later = []; // notes that follow this pass's lines: what a dispatcher wrote last comes before `dispatcher stopped`
    // is a dispatcher running? said at the first look, and again when that changes
    const pid = liveDispatcher(state, isAlive);
    if ((pid !== null) !== up) {
      if (up === null) {
        if (pid === null)
          note(
            workersOnly
              ? `no dispatcher is running for ${graph}, so no workers; ${follow ? 'waiting in case one starts' : 'nothing to show'}`
              : `no dispatcher is running for ${graph}; ${follow ? 'showing what is logged, and following in case one starts' : 'showing what is logged'}`,
          );
      } else later.push(pid === null ? 'dispatcher stopped' : `dispatcher started (pid ${pid})`);
      up = pid !== null;
    }
    // a running worker's route may read its endpoint's token from a variable the dispatcher was started with: the same one here
    for (const name of routeTokenVars(state)) {
      const v = env[name];
      if (typeof v === 'string' && v.length >= 8 && !secrets.includes(v)) secrets.push(v);
    }
    // which sources, and the file each one reads now
    /** @type {{ id: string, label: string, path: string|null, key?: string }[]} */
    const want = [];
    if (!node && !workersOnly) want.push({ id: 'dispatcher', label: '', path: join(state, 'dispatcher.log') });
    if (node) want.push({ id: `w:${node}`, label: '', key: node, path: currentLog(logs, node) });
    if (workers && pid !== null) for (const key of runningWorkers(state, isAlive)) want.push({ id: `w:${key}`, label: key, key, path: currentLog(logs, key) });
    for (const [id, src] of sources)
      if (!want.some((w) => w.id === id)) {
        // a worker that is no longer running: what it wrote last, then it is done
        const r = src.follower.poll();
        for (const l of r.lines) show(src, l, buf);
        finish(src, buf);
        sources.delete(id);
      }
    for (const w of want) {
      let src = sources.get(w.id);
      if (w.path === null) {
        once(`wait:${w.id}`, follow ? `no log for step ${w.key} yet; waiting for it to start` : `no log for step ${w.key}`);
        continue;
      }
      if (!src) {
        src = make(w.id, w.label, w.path);
        if (first) src.keep = lines;
        if (follow && w.key) note(`following ${basename(w.path)}`);
      } else if (src.follower.path !== w.path) {
        // the next attempt (or epoch) of the step: what the last one wrote, then the new file from its start
        const r = src.follower.poll();
        for (const l of r.lines) show(src, l, buf);
        finish(src, buf);
        src.follower = new Follower(w.path);
        src.red = new LineRedactor(secrets);
        src.fmt = new StreamFormatter(scrub);
        src.keep = Number.POSITIVE_INFINITY;
        said.delete(`wait:${w.id}`);
        note(`following ${basename(w.path)}`);
      }
      const r = src.follower.poll({ keep: src.keep });
      src.keep = Number.POSITIVE_INFINITY;
      if (!r.exists) {
        if (w.id === 'dispatcher') once('wait:dispatcher', follow ? `no dispatcher log yet at ${w.path}; waiting for it` : `no dispatcher log at ${w.path}`);
        continue;
      }
      found = true;
      said.delete(`wait:${w.id}`);
      for (const l of r.lines) show(src, l, buf);
      // a file that is finished says its last line without a newline
      if (!follow && src.follower.quiet(QUIET_MS)) finish(src, buf);
    }
    first = false;
    if (buf.length) out(buf.join(''));
    for (const n of later) note(n);
  };

  if (!follow) {
    pass();
    return found ? 0 : 1;
  }
  while (!signal?.aborted) {
    pass();
    await sleep(pollMs, signal);
  }
  return 0;
}

// ---- the command

export const TAIL_HELP = `usage: enforcer dispatch tail [<graph>] [--node <key>] [--workers|--workers-only] [--lines N] [--no-follow] [--color] [--lite]
  follow what the dispatcher for a graph (named, or the one GRAPH_ID or .enforcer/graph.json names) and its workers write, as plain lines
  <graph>        the dispatcher's readable log (dispatcher.log in its state directory: see enforcer where)
  --node <key>   that step's current attempt, as what the worker said, one line for each tool call (> Bash: git status) and each
                 error (! Bash failed: ...); when the step's next attempt starts it moves on to it
  --workers      the dispatcher's log and every running worker, each worker's lines starting with [<step>]
  --workers-only the running workers alone, without the dispatcher's log (for a pane beside the one that shows the dispatcher)
  --lines N      first show the last N lines of each (default ${DEFAULT_LINES}; 0 shows only what comes next)
  --no-follow    show that and exit (exit 1 when there is no log), for a script
  --color        colour the step names and errors (never otherwise)
  --lite         the Graph Watch Lite app on this machine, as for the other dispatch commands
every line is redacted before it is shown (keys, tokens and private keys); Ctrl-C ends it, and so does the terminal going away
`;

/** @returns {{ graph: string|null, node: string|null, workers: boolean, workersOnly: boolean, follow: boolean, lines: number, color: boolean, help: boolean, pollMs?: number }|{ error: string }} */
export function parseTailArgs(argv) {
  const o = { graph: null, node: null, workers: false, workersOnly: false, follow: true, lines: DEFAULT_LINES, color: false, help: false, pollMs: undefined };
  const VALUE = ['--node', '--lines', '-n', '--poll-ms'];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let value = null;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq > 0) [a, value] = [a.slice(0, eq), a.slice(eq + 1)];
    if (VALUE.includes(a) && value === null) {
      value = argv[++i];
      if (value === undefined) return { error: `${a} needs a value` };
    }
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--workers') o.workers = true;
    else if (a === '--workers-only') o.workers = o.workersOnly = true;
    else if (a === '--no-follow') o.follow = false;
    else if (a === '--follow' || a === '-f') o.follow = true;
    else if (a === '--color') o.color = true;
    else if (a === '--node') o.node = value;
    else if (a === '--lines' || a === '-n') {
      if (!/^\d+$/.test(String(value))) return { error: `${a} takes a number of lines, not ${JSON.stringify(value)}` };
      o.lines = Number(value);
    } else if (a === '--poll-ms') o.pollMs = Number(value) > 0 ? Number(value) : POLL_MS;
    else if (a.startsWith('-')) return { error: `unknown option ${a}` };
    else if (o.graph === null) o.graph = a;
    else return { error: `one graph at a time (${JSON.stringify(o.graph)} and ${JSON.stringify(a)})` };
  }
  return o;
}

/**
 * `enforcer dispatch tail ...` (after the front door has resolved the server: dispatch-command.mjs main). `graph` is what
 * the front door resolved when none is named. Ctrl-C, a terminate and a hang-up end it with exit 0; so does the reader of
 * its output going away (`| head`, a closed pane). No stack trace for any of them.
 * @param {string[]} argv
 */
export async function main(argv, env = process.env, { graph: resolved = null, stdout = process.stdout, stderr = process.stderr, signals = process } = {}) {
  const o = parseTailArgs(argv);
  if ('error' in o) {
    stderr.write(`enforcer dispatch tail: ${o.error}\n${TAIL_HELP}`);
    return 2;
  }
  if (o.help) {
    stdout.write(TAIL_HELP);
    return 0;
  }
  const graph = o.graph ?? resolved;
  if (!graph) {
    stderr.write(`enforcer dispatch tail: name a graph (or set GRAPH_ID, or run it where .enforcer/graph.json is)\n${TAIL_HELP}`);
    return 2;
  }
  if (!safeIdent(graph) || (o.node !== null && !safeIdent(o.node))) {
    stderr.write(
      `enforcer dispatch tail: ${!safeIdent(graph) ? 'graph' : 'step'} ${JSON.stringify(!safeIdent(graph) ? graph : o.node)} does not match ^[A-Za-z0-9._-]+$\n`,
    );
    return 2;
  }
  if (o.node !== null && o.workers) {
    stderr.write('enforcer dispatch tail: --node follows one step, --workers and --workers-only every running one: pick one\n');
    return 2;
  }
  // the keys this process holds are the ones a stream may echo: the server's (or the Lite app's token --lite read), the agent's
  addEnvSecrets(env);
  addSecret(String(env.ENFORCER_AGENT_KEY ?? '').trim());
  try {
    addSecret(operatorKey(env));
  } catch {
    /* a sign-in file that cannot be read: the patterns still redact what they know */
  }

  const ac = new AbortController();
  const stop = () => ac.abort();
  const sigs = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of sigs) signals.on(s, stop);
  // The reader went away (EPIPE, EIO: `| head`, a closed pane): the end, quietly; what is written after it is dropped. The
  // handler stays on: the error is emitted a tick after the write that failed.
  stdout.on('error', (e) => {
    if (['EPIPE', 'EIO', 'ERR_STREAM_DESTROYED', 'ECONNRESET'].includes(e?.code)) ac.abort();
  });
  stderr.on('error', () => {});
  const write = (stream) => (s) => {
    if (ac.signal.aborted) return;
    try {
      stream.write(s);
    } catch {
      ac.abort();
    }
  };
  const state = dispatchDir(graph, env);
  try {
    const code = await tail({
      state,
      graph,
      node: o.node,
      workers: o.workers,
      workersOnly: o.workersOnly,
      follow: o.follow,
      lines: o.lines,
      color: o.color,
      pollMs: o.pollMs,
      env,
      out: write(stdout),
      err: write(stderr),
      signal: ac.signal,
    });
    // the lines are out before the process exits (a stream that is gone answers at once, or not at all)
    let giveUp;
    await Promise.race([
      new Promise((done) => stdout.write('', () => done(undefined))),
      new Promise((done) => {
        giveUp = setTimeout(done, 1000);
      }),
    ]);
    clearTimeout(giveUp);
    if (!o.follow && code === 1) write(stderr)(`enforcer dispatch tail: nothing to show for ${o.node ? `step ${o.node}` : graph} in ${state}\n`);
    return code;
  } finally {
    for (const s of sigs) signals.off(s, stop);
  }
}
