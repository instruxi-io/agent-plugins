// Finding the programs `enforcer herdr install` and `enforcer herdr doctor` talk about: Herdr, graphwatch and node. Nothing
// here edits anything. Outside Herdr there is no HERDR_BIN_PATH to trust, so Herdr is found the way a person's shell finds
// it: HERDR_BIN_PATH when it is set (a person can point at a Herdr that is not on PATH), else `herdr` on PATH.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { parseVersion } from './panes.mjs';
import { runHerdr } from './herdr.mjs';

/** Herdr's installer, for the fixes. */
export const HERDR_INSTALL = 'curl -fsSL https://herdr.dev/install.sh | sh';

const isExecutable = (f) => {
  try {
    if (!statSync(f).isFile()) return false;
    accessSync(f, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The first executable called `name` on PATH (`env.PATH`), or null. A name with a slash is taken as a path. */
export function which(name, env = process.env) {
  if (name.includes('/')) return isExecutable(name) ? name : null;
  for (const dir of String(env.PATH || '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue; // a relative PATH entry depends on where the shell is, and says nothing here
    const f = join(dir, name);
    if (isExecutable(f)) return f;
  }
  return null;
}

/**
 * The Herdr binary: HERDR_BIN_PATH when it names an executable, else `herdr` on PATH. {path, from} or
 * {path: null, why}. `from` says which of the two it was, for a message.
 */
export function findHerdr(env = process.env) {
  const own = (env.HERDR_BIN_PATH || '').trim();
  if (own) {
    if (isExecutable(own)) return { path: own, from: 'HERDR_BIN_PATH', why: null };
    const onPath = which('herdr', env);
    if (onPath) return { path: onPath, from: 'PATH', why: `HERDR_BIN_PATH names ${own}, which is not an executable file; using herdr from PATH` };
    return { path: null, from: null, why: `HERDR_BIN_PATH names ${own}, which is not an executable file, and there is no herdr on PATH` };
  }
  const onPath = which('herdr', env);
  return onPath ? { path: onPath, from: 'PATH', why: null } : { path: null, from: null, why: 'herdr is not on PATH' };
}

/** What `herdr --version` says: {ok, text, version: 'x.y.z' | null, err}. Herdr prints "herdr 0.9.5". */
export async function herdrVersion(bin, { env = undefined, run = runHerdr } = {}) {
  const r = await run(bin, ['--version'], { timeoutMs: 5000, env });
  const text = `${r.out || ''}`.trim();
  const v = parseVersion(text);
  return { ok: r.ok && !!v, text, version: v ? v.join('.') : null, err: r.ok ? '' : (r.err || '').trim() || 'no answer' };
}

/** Whether version `a` is `b` or later; both 'x.y.z' text. False when either does not parse. */
export function versionAtLeast(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

/** The text a Herdr command's error says, from its answer: the JSON error message when it is one, else stderr. */
export function herdrError(r) {
  const text = `${r.err || ''}`.trim() || `${r.out || ''}`.trim();
  try {
    const j = JSON.parse(text);
    const m = j?.error?.message ?? j?.message;
    if (typeof m === 'string' && m) return m;
  } catch {}
  // Herdr's CLI prints Rust debug text: Error: Custom { kind: Other, error: "the message" }
  const m = /error:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  return (m ? m[1] : text).replace(/\\"/g, '"') || 'no answer';
}
