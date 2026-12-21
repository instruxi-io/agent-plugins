// `node test/dispatch-command.test.mjs`: `enforcer dispatch --help|status|stop` against a stub graph. No network.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'dispatch-cmd-'));
let pass = 0,
  fail = 0;
const t = async (label, fn) => {
  try {
    await fn();
    pass++;
    console.log('ok  ' + label);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + label + '\n  ' + e.message);
  }
};

const nodes = [
  { key: 'a', status: 'done', type: 'task' },
  { key: 'b', status: 'running', type: 'task', updated_at: new Date(Date.now() - 7 * 60000).toISOString(), data: { tier: 'standard' } },
  { key: 'c', status: 'ready', type: 'task' },
  { key: 'd', status: 'ready', type: 'task' },
  { key: 'g', status: 'ready', type: 'gate', title: 'Human smoke test' },
  { key: 'r', status: 'verifying', type: 'task' },
];
// the open review queue; null = the stub has no review route (404), as before
let reviewItems = null;
// the frontier (node keys); null = the stub has no frontier route (404), as before
let frontier = null;
// the frontier's held list ({node_id, key, why}); undefined = the server sends none (the hosted service before G2)
let held;
// node id -> its runs; a node not in it answers 404
const runs = {};
const srv = http.createServer((req, res) => {
  const send = (c, b) => {
    res.writeHead(c, { 'content-type': 'application/json' });
    res.end(JSON.stringify(b));
  };
  if (req.headers['x-api-key'] !== 'good') return send(401, {});
  const rm = /^\/graphs\/g1\/nodes\/([^/?]+)\/runs/.exec(req.url);
  if (rm) return runs[rm[1]] ? send(200, { data: runs[rm[1]] }) : send(404, {});
  if (req.url.startsWith('/graphs/g1/nodes')) return send(200, { data: nodes, meta: { total: nodes.length } });
  if (reviewItems && req.url.startsWith('/graphs/g1/review')) return send(200, { data: reviewItems });
  if (frontier && req.url.startsWith('/graphs/g1/frontier'))
    return send(200, { data: nodes.filter((n) => frontier.includes(n.key)), ...(held !== undefined ? { held } : {}) });
  send(404, {});
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const cfg = join(tmp, 'cfg');
const sd = join(cfg, 'dispatch', 'g1');
mkdirSync(sd, { recursive: true });
writeFileSync(join(sd, 'dispatcher.log'), 'x\nLANDING-BLOCKED c: conflict\nCI-UNAVAILABLE held\nsecond to last\ndispatching g1 with 3 workers\n');
const run = (args, extra = {}) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [join(ROOT, 'bin/enforcer'), 'dispatch', ...args], {
      env: { ...process.env, ENFORCER_CONFIG_HOME: cfg, GRAPH_BASE_URL: `http://127.0.0.1:${srv.address().port}`, GRAPH_API_KEY: 'good', ...extra },
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });

await t('--help prints the three subcommands and the defaults', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /enforcer dispatch <graph>/);
  assert.match(r.out, /dispatch status/);
  assert.match(r.out, /dispatch stop/);
  assert.match(
    r.out,
    /defaults: 3 workers, no model cap \(each tier's model, or its route's\), routes from --routes \/ ENFORCER_ROUTES \/ the graph \/ routes\.json, handoff notes on \(--handoff off\), warm sessions off \(--warm; claude only\)/,
  );
});
await t('status prints workers, nodes, review items, gates and the last line', async () => {
  const r = await run(['status', 'g1']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^workers \(1\):\n  b  7 min  sonnet/m);
  assert.match(r.out, /^nodes: 1 done, 5 open, 1 landing blocked, 2 needs you/m);
  assert.match(r.out, /^review items \(1\):\n  r:/m);
  assert.match(r.out, /^gates open \(1\):\n  g: Human smoke test\n    answer: ! graphwatch decide g1 g approve\|reject --note "<why>"/m);
  assert.match(r.out, /^  answer: ! graphwatch inbox g1 .*graphwatch resolve g1 <item> approve\|reject\|override/m);
  assert.match(r.out, /^last line: dispatching g1 with 3 workers/m);
  assert.doesNotMatch(r.out, /failed/);
  console.log(r.out.trimEnd().replace(/^/gm, '    '));
});
await t('status offers only a gate the server says can be decided now: not one behind an undone node', async () => {
  // Egg Bake: check-doneness waits on bake; the frontier holds bake, not the gate
  nodes.push({ id: 'n-bake', key: 'bake', status: 'ready', type: 'task' });
  nodes.push({ id: 'n-check', key: 'check-doneness', status: 'active', type: 'gate', title: 'Check if fully cooked', depends_on: ['n-bake'] });
  try {
    frontier = ['c', 'd', 'g', 'bake'];
    let r = await run(['status', 'g1']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^gates open \(1\):\n  g: Human smoke test\n/m);
    assert.doesNotMatch(r.out, /decide g1 check-doneness/);
    assert.match(r.out, /^gates waiting on earlier nodes \(1\): check-doneness$/m);
    assert.match(r.out, /^nodes: 1 done, 7 open, 1 landing blocked, 2 needs you/m);
    // bake done: the server puts the gate on the frontier, and it is offered
    nodes.find((n) => n.key === 'bake').status = 'done';
    frontier = ['c', 'd', 'g', 'check-doneness'];
    r = await run(['status', 'g1']);
    assert.match(r.out, /^gates open \(2\):/m);
    assert.match(r.out, /^    answer: ! graphwatch decide g1 check-doneness approve\|reject --note "<why>"$/m);
    assert.doesNotMatch(r.out, /gates waiting/);
    assert.match(r.out, /^nodes: 2 done, 6 open, 1 landing blocked, 3 needs you/m);
    // no frontier route: the gate's own prerequisite list decides
    frontier = null;
    nodes.find((n) => n.key === 'bake').status = 'ready';
    r = await run(['status', 'g1']);
    assert.doesNotMatch(r.out, /decide g1 check-doneness/);
    assert.match(r.out, /^gates waiting on earlier nodes \(1\): check-doneness$/m);
    nodes.find((n) => n.key === 'bake').status = 'done';
    r = await run(['status', 'g1']);
    assert.match(r.out, /decide g1 check-doneness/);
  } finally {
    nodes.splice(-2, 2);
    frontier = null;
  }
});
await t("status answers each review item with its own actions: the row's, else its kind's, else the old list", async () => {
  nodes.push({ id: 'h1', key: 'held', status: 'needs_review', type: 'task' });
  reviewItems = [
    // Graph Watch Lite: the row lists what resolves it
    { id: 'held:h1:1', node_key: 'held', kind: 'rejections_exhausted', actions: ['retry', 'approve'] },
    // the hosted queue: no actions on the row, the kind decides
    { id: 'verdict:r1', node_key: 'r', kind: 'rejections_exhausted' },
    // a kind this plugin does not know and no actions: the old list
    { id: 'x:1', node_key: 'r', kind: 'something_new' },
  ];
  try {
    const r = await run(['status', 'g1']);
    assert.equal(r.code, 0, r.out);
    // one line per queue row, and the number is the length of that list (the verifying node `r` is a row, not a second item)
    assert.match(r.out, /^review items \(3\):/m, 'every open row is an item');
    assert.match(r.out, /^  held: rejections_exhausted\n    answer: ! graphwatch resolve g1 held:h1:1 retry\|approve --note "<why>"$/m);
    assert.match(r.out, /^  r: rejections_exhausted\n    answer: ! graphwatch resolve g1 verdict:r1 retry\|approve --note "<why>"$/m);
    assert.match(r.out, /^  r: something_new\n    answer: ! graphwatch resolve g1 x:1 approve\|reject\|override --note "<why>"$/m);
    assert.doesNotMatch(r.out, /<item>/);
    assert.doesNotMatch(r.out, /could not be read/);
    assert.match(r.out, /^needs you: 4$/m, 'three rows and the gate');
    assert.match(r.out, /^nodes: .* 4 needs you$/m);
  } finally {
    nodes.pop();
    reviewItems = null;
  }
});
await t('status lists a gate held by its decision as needs you, with the command that decides it again', async () => {
  const gate = { id: 'n-ok', key: 'approve', status: 'blocked', type: 'gate', title: 'Ship it?', data: { options: ['yes', 'no'], proceed: ['yes'] } };
  nodes.push(gate);
  frontier = ['c', 'd'];
  const decide = /^gates held by a decision \(1\):[^\n]*\n {2}approve: Ship it\?[^\n]*\n {4}answer: ! graphwatch decide g1 approve yes\|no --note "<why>"$/m;
  try {
    // the hosted service after G2: the frontier names it
    held = [{ node_id: 'n-ok', key: 'approve', why: 'gate_held' }];
    let r = await run(['status', 'g1']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, decide, r.out);
    assert.match(r.out, /2 needs you$/m, 'the held gate and the verifying node');
    assert.doesNotMatch(r.out, /gates waiting on earlier nodes[^\n]*approve/);
    // Graph Watch Lite's runs and the hosted service before G2: no list, the decided run against data.proceed
    held = undefined;
    runs['n-ok'] = [{ id: 'r1', attempt: 1, epoch: 1, status: 'succeeded', data: { decided: true, proceed: false }, evidence: [{ decision: 'no' }] }];
    r = await run(['status', 'g1']);
    assert.match(r.out, decide, r.out);
    assert.match(r.out, /approve: Ship it\? \(decided "no"\)/);
    // a decision that proceeds does not hold it
    runs['n-ok'] = [{ id: 'r2', attempt: 1, epoch: 1, status: 'succeeded', data: { decided: true, decision: 'yes' } }];
    r = await run(['status', 'g1']);
    assert.doesNotMatch(r.out, /gates held by a decision/);
    assert.match(r.out, /1 needs you$/m);
  } finally {
    nodes.pop();
    frontier = null;
    held = undefined;
    delete runs['n-ok'];
  }
});
await t('stop with no dispatcher running says so', async () => {
  const r = await run(['stop', 'g1']);
  assert.equal(r.code, 0);
  assert.match(r.out, /no dispatcher is running for g1/);
});
await t('stop touches STOP and waits for the drain', async () => {
  const child = spawn('sleep', ['30']);
  writeFileSync(join(sd, 'pids.json'), JSON.stringify({ dispatcher: child.pid }));
  setTimeout(() => child.kill(), 1500);
  const r = await run(['stop', 'g1']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /dispatcher stopped/);
  assert.ok(!existsSync(join(sd, 'STOP')));
});
srv.close();
rmSync(tmp, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
