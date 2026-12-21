// `enforcer dispatch <graph> --foreground`: the dispatcher in this process (plan WP2.1, decision 9: inside Herdr the
// dispatcher runs in a pane). Everything else is the background dispatcher's (run.mjs); this file holds only what differs:
// the readable log goes to the terminal as well as to the files, the terminal may vanish under it (a closed pane), the
// signals mean what a person at a terminal means by them, and a second dispatcher for the same graph is refused up front.
import { appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { LEASE_KEY } from './lease.mjs';
import { parseTs } from './util.mjs';

/** A second Ctrl-C within this many milliseconds of the first stops the workers now. */
export const DOUBLE_INTERRUPT_MS = 5000;

/**
 * The signals the dispatcher answers. SIGINT, SIGTERM and SIGHUP everywhere Node delivers them; on Windows Node emits
 * SIGHUP when the console window closes and SIGBREAK on Ctrl-Break, and listening for either never throws there.
 */
export const signalsFor = (platform = process.platform) => ['SIGINT', 'SIGTERM', 'SIGHUP', ...(platform === 'win32' ? ['SIGBREAK'] : [])];

/** The exit code of a stop-now signal: 128 plus its number, as a shell reports it. */
export const signalExit = (sg) => ({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143, SIGBREAK: 149 })[sg] ?? 1;

/**
 * Keep going when the terminal is gone. A closed pane takes the terminal with it, and a write to it then fails (EIO on a
 * terminal, EPIPE on a pipe), as an 'error' event on the stream; with no listener that event ends the process in the middle
 * of the stop. One listener per stream marks the terminal gone; from then on only the files are written.
 */
export function guardOutput(streams = [process.stdout, process.stderr]) {
  const g = { gone: false, code: null };
  for (const s of streams) {
    if (!s || typeof s.on !== 'function') continue;
    s.on('error', (e) => {
      g.gone = true;
      g.code ??= e?.code || 'error';
    });
  }
  return g;
}

/**
 * The dispatcher's `out` in the foreground: each line to the terminal, while there is one, and to dispatcher.out in the
 * state dir, the file the background dispatcher's stdout goes to (dispatcher.log is written by say() in both).
 */
export function foregroundOut(stateDir, { stream = process.stdout, guard = guardOutput([stream, process.stderr]) } = {}) {
  const file = join(stateDir, 'dispatcher.out');
  return (s) => {
    try {
      appendFileSync(file, s, { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch {
      /* the state dir is gone: the terminal still has it */
    }
    if (guard.gone) return;
    try {
      stream.write(s);
    } catch (e) {
      guard.gone = true; // a write that throws at once (a destroyed stream) is the same as one that fails later
      guard.code ??= e?.code || 'error';
    }
  };
}

/**
 * The dispatcher holding `graph` now, from its lease node, when it is not this process: {host, pid, until, stale}, else
 * null. stale is true when the holder is on this host and its process is gone (a dispatcher that was killed outright
 * leaves its lease until it runs out).
 */
/** @param {any[]} nodes @param {{now?: number, host?: string|null, pid?: number, alive?: (pid: any) => boolean}} [o] */
export function leaseHolder(nodes, { now = Date.now(), host = null, pid = process.pid, alive = (_pid) => true } = {}) {
  const n = (nodes || []).find((x) => x?.key === LEASE_KEY || x?.data?.dispatcher_lease);
  const held = n?.data?.dispatcher;
  if (!held) return null;
  const until = parseTs(held.until);
  if (until === null || until <= now) return null;
  if (host != null && held.host === host && held.pid === pid) return null;
  return { host: held.host ?? '?', pid: held.pid ?? '?', until: held.until, stale: host != null && held.host === host && !alive(held.pid) };
}

/** What --foreground says when another dispatcher holds the graph: who, and how to follow it instead. */
export function heldMessage(graph, h) {
  const lines = [
    `enforcer dispatch: another dispatcher holds ${graph} (host ${h.host}, pid ${h.pid}, lease until ${h.until}); not starting a second one`,
    `  follow it: enforcer dispatch tail ${graph}`,
    `  or see what it is doing: enforcer dispatch status ${graph}`,
  ];
  if (h.stale) lines.push(`  pid ${h.pid} is not running on this host: its lease runs out at ${h.until}, or start with --takeover to replace it now`);
  return `${lines.join('\n')}\n`;
}
