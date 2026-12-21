// What the Herdr tests share (glue.test.mjs, setup.test.mjs): a fake `herdr` and a fake `graphwatch` that record their
// arguments and environment, a fake Graph Watch Lite app, and small helpers. Nothing here touches the network beyond
// loopback, and nothing imports the code under test, so a test can set its environment before loading that.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/**
 * A fake herdr. Every call is appended to $FAKE_HERDR_LOG as {argv, env}. It answers:
 *   --version             "herdr $FAKE_HERDR_VERSION" (0.9.5); nothing at all when FAKE_HERDR_NOVERSION is set
 *   plugin list           the plugins in $FAKE_HERDR_PLUGINS (a JSON array), as Herdr's own JSON; exit 1 with
 *                         $FAKE_HERDR_LIST_ERROR when that is set
 *   plugin link <dir>     the plugin it read from <dir>/herdr-plugin.toml, as Herdr answers a link; or, when
 *                         $FAKE_HERDR_LINK_ERROR is set, that message the way Herdr prints it, and exit 1
 *   notification show     {"shown": false, "reason": "disabled"}
 *   anything else         {"ok": true}; exit $FAKE_HERDR_EXIT (0)
 */
export const fakeHerdr = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (process.env.FAKE_HERDR_LOG) fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify({ argv, env: process.env }) + '\\n');
const out = (v) => process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v));
if (argv[0] === '--version') {
  if (!process.env.FAKE_HERDR_NOVERSION) out('herdr ' + (process.env.FAKE_HERDR_VERSION || '0.9.5') + '\\n');
  process.exit(0);
}
if (argv[0] === 'plugin' && argv[1] === 'list') {
  if (process.env.FAKE_HERDR_LIST_ERROR) { process.stderr.write(process.env.FAKE_HERDR_LIST_ERROR + '\\n'); process.exit(1); }
  if (process.env.FAKE_HERDR_LIST_RAW) { out(process.env.FAKE_HERDR_LIST_RAW); process.exit(0); }
  out({ id: 'cli:plugin', result: { plugins: JSON.parse(process.env.FAKE_HERDR_PLUGINS || '[]'), type: 'plugin_list' } });
  process.exit(0);
}
if (argv[0] === 'plugin' && argv[1] === 'link') {
  if (process.env.FAKE_HERDR_LINK_ERROR) { process.stderr.write('Error: Custom { kind: Other, error: "' + process.env.FAKE_HERDR_LINK_ERROR + '" }\\n'); process.exit(1); }
  const dir = argv[2];
  let version = 'unknown';
  try { version = /^version = "([^"]*)"/m.exec(fs.readFileSync(dir + '/herdr-plugin.toml', 'utf8'))[1]; } catch {}
  out({ id: 'cli:plugin', result: { plugin: { plugin_id: 'instruxi.graphwatch', version, plugin_root: dir, manifest_path: dir + '/herdr-plugin.toml', enabled: true, source: { kind: 'local' } }, type: 'plugin_linked' } });
  process.exit(0);
}
if (argv[0] === 'notification') out({ shown: false, reason: 'disabled' });
else out('{"ok":true}');
process.exit(Number(process.env.FAKE_HERDR_EXIT || 0));
`;

/**
 * A fake graphwatch: `--version` says $FAKE_GW_VERSION (v0.13.0), `--help` says $FAKE_GW_HELP; run for real it records
 * {argv, env, pid} to $FAKE_GW_LOG, writes a status file when it is given --status-file, and stays up until it is
 * signalled (SIGHUP writes the stopped state and ends).
 */
export const fakeGraphwatch = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write('graphwatch ' + (process.env.FAKE_GW_VERSION || 'v0.13.0') + '\\n'); process.exit(0); }
if (argv[0] === '--help') { process.stdout.write(process.env.FAKE_GW_HELP || ''); process.exit(0); }
const rec = (o) => fs.appendFileSync(process.env.FAKE_GW_LOG, JSON.stringify(o) + '\\n');
rec({ argv, env: process.env, pid: process.pid });
if (process.env.FAKE_GW_EXIT) process.exit(Number(process.env.FAKE_GW_EXIT));
const i = argv.indexOf('--status-file');
if (i >= 0) fs.writeFileSync(argv[i + 1], JSON.stringify({ graph: 'g-1', needs_you: 2, running: 1, done: 1, total: 8, state: 'needs_you', updated_at: 'now' }));
process.on('SIGHUP', () => { rec({ signal: 'SIGHUP' }); if (i >= 0) fs.writeFileSync(argv[i + 1], JSON.stringify({ graph: 'g-1', needs_you: 2, running: 1, done: 1, total: 8, state: 'stopped' })); process.exit(0); });
process.on('SIGINT', () => { rec({ signal: 'SIGINT' }); process.exit(0); });
setInterval(() => {}, 1000);
`;

/** Write the two fakes into `dir` as executables named herdr and graphwatch. */
export function writeFakes(dir, { herdr = true, graphwatch = true } = {}) {
  mkdirSync(dir, { recursive: true });
  if (herdr) {
    writeFileSync(join(dir, 'herdr'), fakeHerdr);
    chmodSync(join(dir, 'herdr'), 0o755);
  }
  if (graphwatch) {
    writeFileSync(join(dir, 'graphwatch'), fakeGraphwatch);
    chmodSync(join(dir, 'graphwatch'), 0o755);
  }
}

/**
 * A fake Graph Watch Lite app: an HTTP server on loopback that answers the open Health call as the instance run.json
 * names, and a data directory with run.json (naming this process, which is alive) and a token file holding `token`.
 * Returns {home, port, tokenFile, instance, close}.
 */
export async function startFakeLite(home, { token, instance = 'inst-herdr-test', version = 'test', writeRun = true } = {}) {
  mkdirSync(home, { recursive: true });
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/gwlite.v1.SystemService/Health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', instance }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  if (writeRun) writeFileSync(join(home, 'run.json'), JSON.stringify({ pid: process.pid, port, started_at: 'now', version, instance }));
  writeFileSync(join(home, 'token'), `${token}\n`);
  return { home, port, tokenFile: join(home, 'token'), instance, close: () => new Promise((r) => server.close(r)) };
}

/** The JSON lines of a recording file, parsed; [] when there is none. */
export const lines = (f) =>
  existsSync(f)
    ? readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until it answers something true, for up to `ms`. */
export async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(50);
  }
  return fn();
}
