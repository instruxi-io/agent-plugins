// `node --test test/dispatch/retry-wait.test.mjs`: a node the server will retry later (a future not_before after a failed
// report, as Graph Watch Lite sets it; the hosted work state's opens_at; a wait_until) is pending work: the dispatcher
// keeps running and sleeps until the earliest one instead of exiting 6, and `status` says "retrying <key> at <time>".
// With nothing pending the idle exits are today's. A fake in-memory API and a stub worker; no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher, defaultArgs, retryWaits, RETRY_WAIT_MAX } from '../../src/dispatch/run.mjs';
import { retryingNodes } from '../../src/dispatch-command.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'drw-'));
const script = (dir, name, body) => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};
const wait = async (cond, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const iso = (ms) => new Date(ms).toISOString();

// A failed node with a retry wait, as each server lists it (GET /graphs/{g}/nodes).
const SHAPE = {
  lite: (key, nb) => ({ id: `id-${key}`, key, type: 'task', status: 'failed', data: {}, not_before: iso(nb), state: 'waiting' }),
  hosted: (key, nb) => ({
    id: `id-${key}`,
    key,
    type: 'task',
    status: 'failed',
    data: {},
    not_before: iso(nb),
    work_state: 'not_yet_available',
    opens_at: iso(nb),
    assignment_mode: 'advisory',
    viewer_can_claim: true,
    claim_block: null,
  }),
};

/** An in-memory graph: the frontier lists ready and failed nodes whose not_before has come, as both servers do. */
class FakeAPI {
  constructor(nodes) {
    this.list = nodes;
    this.n = 100;
  }
  async graph() {
    return {};
  }
  async nodes() {
    return this.list.map((n) => ({ ...n }));
  }
  async frontier() {
    const t = Date.now();
    return this.list
      .filter((n) => ['ready', 'failed'].includes(n.status) && !(n.not_before && Date.parse(n.not_before) > t))
      .map((n) => ({ ...n, work_state: 'looking_for_work' }));
  }
  async createNode(g, b) {
    const n = { id: 'id-' + this.n++, ...b };
    this.list.push(n);
    return n;
  }
  async patchNode(g, id, b) {
    Object.assign(
      this.list.find((n) => n.id === id),
      b,
    );
    return {};
  }
  async claim(g, id) {
    return { run_id: 'run-' + id };
  }
  async heartbeat() {
    return { state: 'ok' };
  }
  async complete() {
    return {};
  }
  async runs() {
    return [];
  }
  async observations() {
    return [];
  }
  async addObservation() {
    return {};
  }
}
const mk = (api, state, o = {}) => {
  const lines = [];
  const d = new Dispatcher(
    api,
    defaultArgs({
      graph: 'g',
      stateDir: state,
      stopFile: join(state, 'STOP'),
      repoRoot: join(state, 'none'),
      interval: 0.05,
      killGrace: 0.2,
      leaseRenew: 0.05,
      ...o,
    }),
    (s) => lines.push(s),
  );
  return { d, lines };
};

for (const [shape, row] of Object.entries(SHAPE)) {
  test(`${shape}: retryWaits lists a future not_before; a past one, a finished node and a given-up one are not waiting`, () => {
    const t = Date.now();
    const nodes = [
      row('later', t + 120_000),
      row('sooner', t + 60_000),
      row('past', t - 1000),
      { ...row('done', t + 60_000), status: 'done' },
      { ...row('running', t + 60_000), status: 'running' },
      row('gaveup', t + 60_000),
      row('denied', t + 60_000),
      { ...row('person', t + 60_000), viewer_can_claim: false, claim_block: 'node_reserved' },
      { ...row('dispatcher-lease', t + 60_000) },
    ];
    const got = retryWaits(nodes, { attempts: new Map([['gaveup', 2]]), maxAttempts: 2, denied: new Map([['denied', '-']]), at: t / 1000 });
    assert.deepEqual(
      got.map((w) => w.key),
      ['sooner', 'later'],
    );
    assert.equal(Math.round(got[0].at), Math.round((t + 60_000) / 1000));
    assert.deepEqual(retryWaits(nodes, { types: new Set(['merge']), at: t / 1000 }), [], '--types filters it out');
  });

  test(`${shape}: the dispatcher waits for the retry instead of exiting 6, then launches the node`, async () => {
    const state = tmp();
    const nb = Date.now() + 1500;
    const api = new FakeAPI([row('a', nb)]);
    const { d, lines } = mk(api, state, { agentBin: script(state, 'claude', 'sleep 30') });
    const done = d.run();
    await wait(() => d.workers.size === 1);
    assert.ok(Date.now() >= nb - 50, 'not launched before its not_before');
    assert.ok(
      lines.some((l) => /retrying a at \d{4}-\d\d-\d\d \d\d:\d\dZ; nothing else runnable or running, waiting/.test(l)),
      lines.join(''),
    );
    assert.equal(lines.filter((l) => /retrying a at/.test(l)).length, 1, 'said once, not every pass');
    assert.ok(!lines.some((l) => /exiting 6/.test(l)), lines.join(''));
    d.requestTerminate('SIGTERM');
    assert.equal(await done, 143);
  });
}

test('a retry wait sleeps until the earliest not_before, at most RETRY_WAIT_MAX and never past the lease renewal', async () => {
  const state = tmp();
  const api = new FakeAPI([SHAPE.lite('far', Date.now() + 3 * 3600_000)]);
  const { d, lines } = mk(api, state, { leaseRenew: 60 });
  const slept = [];
  d.sleep = async (ms) => {
    slept.push(ms);
    if (slept.length >= 2) d.requestTerminate('SIGTERM');
  };
  assert.equal(await d.run(), 143);
  assert.equal(slept[0], 60_000, 'bounded by the lease renewal');
  assert.ok(RETRY_WAIT_MAX <= 600);
  assert.ok(lines.some((l) => /retrying far at/.test(l)));
});

test('nothing pending: a failed node without a retry wait still exits 6 after two idle passes', async () => {
  const state = tmp();
  const api = new FakeAPI([{ id: 'id-a', key: 'a', type: 'task', status: 'failed', data: {} }]);
  const { d, lines } = mk(api, state);
  d.attempts.set('a', 2); // already tried its attempts this session: not runnable here
  assert.equal(await d.run(), 6);
  assert.ok(lines.some((l) => /exiting 6: failed or denied nodes remain: a/.test(l)));
  assert.ok(!lines.some((l) => /retrying/.test(l)));
});

test('a not_before already past is not a wait: nothing runnable, exit 0', async () => {
  const state = tmp();
  const api = new FakeAPI([{ id: 'id-a', key: 'a', type: 'task', status: 'done', data: {}, not_before: iso(Date.now() - 60_000) }]);
  const { d } = mk(api, state);
  assert.equal(await d.run(), 0);
});

test('--exit-when-idle does not wait on a retry', async () => {
  const state = tmp();
  const api = new FakeAPI([SHAPE.hosted('a', Date.now() + 3600_000)]);
  const { d, lines } = mk(api, state, { exitWhenIdle: true });
  assert.equal(await d.run(), 6);
  assert.ok(!lines.some((l) => /retrying/.test(l)));
});

test('status: retryingNodes names each waiting node and its time, earliest first', () => {
  const t = Date.parse('2026-12-17T10:00:00Z');
  const nodes = [
    SHAPE.lite('b', t + 30 * 60_000),
    SHAPE.hosted('a', t + 5 * 60_000),
    { ...SHAPE.lite('c', t + 60_000), status: 'done' },
    SHAPE.lite('d', t - 60_000),
  ];
  assert.deepEqual(retryingNodes(nodes, t), [
    { key: 'a', at: '2026-12-17 10:05Z' },
    { key: 'b', at: '2026-12-17 10:30Z' },
  ]);
});
