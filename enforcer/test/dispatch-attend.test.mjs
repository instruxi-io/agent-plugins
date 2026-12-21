// `node --test test/dispatch-attend.test.mjs`: attended dispatch (--attend) against a fake API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { needsYou, newItems, attentionLine, answerCommand, loadSeen, saveSeen, notify } from '../src/dispatch/attention.mjs';
import { Dispatcher, defaultArgs, parseDispatchArgs } from '../src/dispatch/run.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'attend-'));
const gate = { id: 'g1', key: 'sign-off', type: 'gate', status: 'active', title: 'Ship it?', data: {} };

const mkArgs = (state, o = {}) =>
  defaultArgs({
    graph: 'g',
    stateDir: state,
    stopFile: join(state, 'STOP'),
    repoRoot: join(state, 'none'),
    interval: 0.02,
    attendPoll: 0.02,
    noLease: true,
    ...o,
  });

class Fake {
  constructor(nodes, ready = []) {
    this.list = nodes;
    this.ready = ready;
    this.reviews = 0;
    this.nodeCalls = 0;
  }
  async graph() {
    return {};
  }
  async nodes() {
    this.nodeCalls++;
    return this.list.map((n) => ({ ...n }));
  }
  async frontier() {
    return this.ready;
  }
  async reviewOpen() {
    this.reviews++;
    return [];
  }
  async runs() {
    return [];
  }
}

test('attention rings once per item across restarts', () => {
  const state = tmp();
  const items = needsYou([gate], [{ id: 'r1', node_key: 'a', reason: 'verdict pending' }], new Set(['g1']));
  assert.deepEqual(
    items.map((i) => i.id),
    ['review:r1', 'gate:sign-off'],
  );
  let seen = loadSeen(state);
  const first = newItems(seen, items);
  assert.equal(first.length, 2);
  for (const i of first) seen.add(i.id);
  saveSeen(state, seen);
  seen = loadSeen(state); // a restart
  assert.equal(newItems(seen, items).length, 0);
  const more = newItems(seen, [...items, ...needsYou([{ ...gate, id: 'g2', key: 'other' }], [], new Set(['g2']))]);
  assert.deepEqual(
    more.map((i) => i.id),
    ['gate:other'],
  );
});

test('attention line format', () => {
  const [i] = needsYou([gate], [], new Set(['g1']));
  assert.equal(
    attentionLine(i, 'G'),
    'ATTENTION gate sign-off: Ship it? (answer: ! graphwatch decide G sign-off approve|reject --note "<why>"; or all at once: ! graphwatch attend G)',
  );
  const [opt] = needsYou([{ ...gate, data: { ...gate.data, options: ['ship', 'hold'] } }], [], new Set(['g1']));
  assert.equal(answerCommand(opt, 'G'), 'graphwatch decide G sign-off ship|hold --note "<why>"', 'a gate with options offers exactly those');
  const [rev] = needsYou([], [{ id: 'obs:9eca', node_key: 'n1', kind: 'observation_review' }]);
  assert.equal(answerCommand(rev, 'G'), 'graphwatch resolve G obs:9eca keep|merge|discard --note "<why>"', 'a review item is answered by its own id');
  // rejections_exhausted takes retry|approve: the old fixed list offered reject, which the server refuses (400 invalid_action)
  const [lite] = needsYou([], [{ id: 'held:n1:1', node_key: 'n1', kind: 'rejections_exhausted', actions: ['retry', 'approve'] }]);
  assert.equal(answerCommand(lite, 'G'), 'graphwatch resolve G held:n1:1 retry|approve --note "<why>"', "the row's own actions");
  const [hosted] = needsYou([], [{ id: 'held:n1:1', node_key: 'n1', kind: 'rejections_exhausted' }]);
  assert.equal(answerCommand(hosted, 'G'), 'graphwatch resolve G held:n1:1 retry|approve --note "<why>"', "no actions on the row: the kind's");
  const [own] = needsYou([], [{ id: 'v:1', node_key: 'n1', kind: 'verdict_pending', actions: ['approve'] }]);
  assert.equal(answerCommand(own, 'G'), 'graphwatch resolve G v:1 approve --note "<why>"', 'the row wins over its kind');
  const [unknown] = needsYou([], [{ id: 'x:1', node_key: 'n1', kind: 'something_new' }]);
  assert.equal(answerCommand(unknown, 'G'), 'graphwatch resolve G x:1 approve|reject|override --note "<why>"', 'neither: the old list');
  // a list that is there and empty is the server saying nothing resolves the item now (shared spec: `actions` is always sent)
  const [none] = needsYou([], [{ id: 'x:2', node_key: 'n1', kind: 'something_new', actions: [] }]);
  assert.equal(answerCommand(none, 'G'), 'graphwatch inbox G', 'an empty list is not the old list: no command the server would refuse');
  assert.match(
    attentionLine(lite, 'G'),
    /^ATTENTION review n1: rejections_exhausted \(answer: ! graphwatch resolve G held:n1:1 retry\|approve --note "<why>"; or all at once/,
  );
  assert.deepEqual(needsYou([gate], [], new Set()), [], 'a gate whose prerequisites are not done is not yet needed');
  assert.deepEqual(needsYou([{ ...gate, status: 'done' }], [], new Set(['g1'])), []);
});

test('attend keeps the dispatcher up while a gate is ready', async () => {
  const state = tmp();
  const api = new Fake([gate], [gate]);
  const lines = [];
  const d = new Dispatcher(api, mkArgs(state, { attend: true }), (s) => lines.push(s));
  const done = d.run();
  const t0 = Date.now();
  while (api.nodeCalls < 4 && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
  assert.ok(api.nodeCalls >= 4, 'more than two passes and still running');
  d.requestTerminate('SIGTERM');
  assert.equal(await done, 143);
  const rings = lines.filter((l) => /ATTENTION gate sign-off/.test(l));
  assert.equal(rings.length, 1);
  assert.ok(lines.some((l) => /waiting on you: 1 item\(s\)/.test(l)));
});

test('without attend the exit path is unchanged', async () => {
  const state = tmp();
  const api = new Fake([gate], [gate]);
  const lines = [];
  const rc = await new Dispatcher(api, mkArgs(state), (s) => lines.push(s)).run();
  assert.equal(rc, 0);
  assert.equal(api.reviews, 0);
  assert.ok(lines.some((l) => /nothing runnable or running; exiting/.test(l)));
  assert.ok(!lines.some((l) => /ATTENTION|waiting on you/.test(l)));
  assert.equal(parseDispatchArgs(['g'], {}).attend, false);
  assert.equal(parseDispatchArgs(['g', '--attend'], {}).attend, true);
  assert.equal(parseDispatchArgs(['g'], { ENFORCER_DISPATCH_ATTEND: '1' }).attend, true);
});

test('dispatch status prints needs you', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/dispatch-command.mjs', import.meta.url), 'utf8');
  assert.match(src, /needs you: \$\{needsYou\.length\}/);
});

test('notify: ENFORCER_DISPATCH_NOTIFY=0 keeps notify-send from running; unset, it runs', { skip: process.platform === 'win32' }, () => {
  // a fake notify-send first on PATH records that it ran
  const bin = tmp();
  const ran = join(bin, 'ran');
  writeFileSync(join(bin, 'notify-send'), `#!/bin/sh\ntouch '${ran}'\n`);
  chmodSync(join(bin, 'notify-send'), 0o755);
  const saved = { PATH: process.env.PATH, flag: process.env.ENFORCER_DISPATCH_NOTIFY };
  try {
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.ENFORCER_DISPATCH_NOTIFY = '0';
    notify('Enforcer: test', 'off');
    assert.equal(existsSync(ran), false, 'notify-send ran with ENFORCER_DISPATCH_NOTIFY=0');
    delete process.env.ENFORCER_DISPATCH_NOTIFY; // the control: without the flag the same call does ring
    notify('Enforcer: test', 'on');
    assert.equal(existsSync(ran), true, 'notify-send did not run without the flag');
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.flag === undefined) delete process.env.ENFORCER_DISPATCH_NOTIFY;
    else process.env.ENFORCER_DISPATCH_NOTIFY = saved.flag;
  }
});
