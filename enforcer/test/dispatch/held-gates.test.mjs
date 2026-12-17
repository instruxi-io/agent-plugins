// `node --test test/dispatch/held-gates.test.mjs`: a gate held by its decision (enforcer-dag rule 2) needs a person.
// Against fake servers shaped as Graph Watch Lite and the hosted service before and after G2: the server's `held` list
// when it sends one, else the gate's decided run against its data.proceed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REVIEW_ACTIONS,
  answerCommand,
  decidedRun,
  gateProceed,
  heldByRuns,
  heldGates,
  heldGateItem,
  needsYou,
  attentionLine,
} from '../../src/dispatch/attention.mjs';
import { nodeCounts, graphRow } from '../../src/dispatch/pick.mjs';
import { Dispatcher, defaultArgs } from '../../src/dispatch/run.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'held-'));
const first = { id: 'n1', key: 'first', type: 'task', status: 'done' };
const gate = { id: 'g1', key: 'approve', type: 'gate', status: 'blocked', title: 'Ship it?', data: { options: ['yes', 'no'], proceed: ['yes'] } };
const second = { id: 'n2', key: 'second', type: 'task', status: 'active' };
// Graph Watch Lite's run of a decision that holds: decided, proceed false, the decision on the evidence item
const liteRun = {
  id: 'r1',
  attempt: 1,
  epoch: 1,
  status: 'succeeded',
  data: { decided: true, runner: 'decide', proceed: false },
  evidence: [{ decision: 'no' }],
};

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
  /** `held`: the frontier's held list (undefined: the server sends none); `runs`: node id -> runs. */
  constructor(nodes, { held, runs = {} } = {}) {
    this.list = nodes;
    this.held = held;
    this.runMap = runs;
    this.nodeCalls = 0;
    this.runReads = 0;
  }
  async graph() {
    return {};
  }
  async nodes() {
    this.nodeCalls++;
    return this.list.map((n) => ({ ...n }));
  }
  async frontier() {
    const out = [];
    if (this.held !== undefined) out.held = this.held;
    return out;
  }
  async reviewOpen() {
    return [];
  }
  async runs(_g, n) {
    this.runReads++;
    return this.runMap[n] || [];
  }
}

test('reject answers a rejected verdict (a fallback for a row with no actions)', () => {
  assert.ok(REVIEW_ACTIONS.verdict_rejected.includes('reject'));
  const [i] = needsYou([], [{ id: 'v:1', node_key: 'n1', kind: 'verdict_rejected' }]);
  assert.equal(answerCommand(i, 'G'), 'graphwatch resolve G v:1 accept|rejudge|approve|reject --note "<why>"');
});

test('a gate is held when its decided run did not proceed', () => {
  assert.deepEqual(gateProceed({ proceed: [' yes '] }), ['yes']);
  assert.equal(gateProceed({ proceed: [] }), null, 'an empty list declares nothing');
  assert.equal(gateProceed({ proceed: 'yes' }), null);
  assert.equal(heldByRuns(gate, [liteRun]), true, 'Lite: proceed false on the run');
  // the hosted service writes no proceed key before G2: the decision against data.proceed decides
  const hostedRun = (decision, attempt = 1) => ({ attempt, epoch: 1, status: 'succeeded', data: { decided: true, decision } });
  assert.equal(heldByRuns(gate, [hostedRun('no')]), true);
  assert.equal(heldByRuns(gate, [hostedRun('yes')]), false);
  assert.equal(heldByRuns(gate, [hostedRun('no', 1), hostedRun('yes', 2)]), false, 'the highest attempt stands');
  assert.equal(decidedRun([hostedRun('yes', 3), { attempt: 9, data: {} }]).attempt, 3, 'a run no decision wrote is not one');
  assert.equal(heldByRuns({ ...gate, data: { options: ['yes', 'no'] } }, [hostedRun('no')]), false, 'no proceed: every decision proceeds');
  assert.equal(heldByRuns(gate, []), false, 'blocked by hand with no decision: not held by one');
  assert.equal(heldByRuns({ ...gate, status: 'done' }, [liteRun]), false);
  assert.equal(heldByRuns({ ...gate, type: 'task' }, [liteRun]), false);
});

test("the server's held list decides alone when it is sent", async () => {
  const runsOf = async () => [liteRun];
  assert.deepEqual(
    (await heldGates([gate], { held: [{ node_id: 'g1', key: 'approve', why: 'gate_held' }], runsOf })).map((h) => h.node.key),
    ['approve'],
  );
  assert.deepEqual(await heldGates([gate], { held: [], runsOf }), [], 'an empty list: nothing held, runs not read');
  assert.deepEqual(await heldGates([gate], { held: [{ node_id: 'g1', key: 'approve', why: 'needs_review' }], runsOf }), []);
  // without the list, a node that says so itself, then the runs
  assert.equal((await heldGates([{ ...gate, not_runnable: 'held' }])).length, 1);
  assert.equal((await heldGates([gate], { runsOf })).length, 1);
  assert.equal((await heldGates([gate], { runsOf: async () => Promise.reject(new Error('down')) })).length, 0, 'a failed read holds nothing');
  const [h] = await heldGates([gate], { runsOf });
  assert.equal(h.decision, 'no');
  const item = heldGateItem(h);
  assert.equal(answerCommand(item, 'G'), 'graphwatch decide G approve yes|no --note "<why>"', 'held: decided again with the same command');
  assert.match(attentionLine(item, 'G'), /^ATTENTION gate approve: held by its decision "no"; decide again/);
});

test('pick counts a held gate as needs you, not idle', () => {
  const c = nodeCounts([first, gate, second]);
  assert.equal(c.needsYou, 1);
  assert.equal(graphRow({ id: 'g', name: 'g' }, c).state, 'needs you');
});

test('--attend stays up on a held gate the server names (hosted after G2) and shows the held list', async () => {
  const state = tmp();
  const api = new Fake([first, gate, second], { held: [{ node_id: 'g1', key: 'approve', why: 'gate_held' }] });
  const lines = [];
  const d = new Dispatcher(api, mkArgs(state, { attend: true }), (s) => lines.push(s));
  const done = d.run();
  const t0 = Date.now();
  while (api.nodeCalls < 4 && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
  assert.ok(api.nodeCalls >= 4, 'more than two passes and still running');
  d.requestTerminate('SIGTERM');
  assert.equal(await done, 143);
  assert.equal(api.runReads, 0, 'the held list is enough');
  assert.equal(lines.filter((l) => /ATTENTION gate approve: held by its decision/.test(l)).length, 1, lines.join('\n'));
  assert.ok(lines.some((l) => /decide g approve yes\|no/.test(l)));
  assert.ok(
    lines.some((l) => /waiting on you: 1 item\(s\); held: approve \(gate_held\)/.test(l)),
    lines.join('\n'),
  );
});

test('--attend shows what else the server holds (a node in review) and stays up', async () => {
  const state = tmp();
  const api = new Fake([first, { ...gate, status: 'done' }, { ...second, status: 'needs_review' }], {
    held: [{ node_id: 'n2', key: 'second', why: 'needs_review' }],
  });
  const lines = [];
  const d = new Dispatcher(api, mkArgs(state, { attend: true }), (s) => lines.push(s));
  const done = d.run();
  const t0 = Date.now();
  while (api.nodeCalls < 4 && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
  d.requestTerminate('SIGTERM');
  assert.equal(await done, 143);
  assert.ok(
    lines.some((l) => /ATTENTION held second: held for a person \(needs_review\) \(answer: ! graphwatch inbox g/.test(l)),
    lines.join('\n'),
  );
  assert.ok(lines.some((l) => /held: second \(needs_review\)/.test(l)));
});

for (const [label, gateRuns] of [
  ['Graph Watch Lite (proceed false on the run)', [liteRun]],
  ['the hosted service with no held list (decision outside data.proceed)', [{ attempt: 1, epoch: 1, data: { decided: true, decision: 'no' } }]],
])
  test(`--attend stays up on a held gate derived from its run: ${label}`, async () => {
    const state = tmp();
    const api = new Fake([first, gate, second], { runs: { g1: gateRuns } });
    const lines = [];
    const d = new Dispatcher(api, mkArgs(state, { attend: true }), (s) => lines.push(s));
    const done = d.run();
    const t0 = Date.now();
    while (api.nodeCalls < 4 && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
    assert.ok(api.nodeCalls >= 4, 'still running');
    d.requestTerminate('SIGTERM');
    assert.equal(await done, 143);
    assert.ok(api.runReads >= 1);
    assert.ok(
      lines.some((l) => /ATTENTION gate approve: held by its decision "no"/.test(l)),
      lines.join('\n'),
    );
    assert.ok(lines.some((l) => /held: approve \(gate_held\)/.test(l)));
  });

test('a blocked gate whose decision proceeds is not held: the dispatcher exits as before', async () => {
  const state = tmp();
  const api = new Fake([first, gate, second], { runs: { g1: [{ attempt: 1, epoch: 1, data: { decided: true, decision: 'yes' } }] } });
  const lines = [];
  const rc = await new Dispatcher(api, mkArgs(state, { attend: true }), (s) => lines.push(s)).run();
  assert.equal(rc, 0);
  assert.ok(!lines.some((l) => /ATTENTION/.test(l)));
});

test('without --attend a held gate does not keep the dispatcher up', async () => {
  const state = tmp();
  const api = new Fake([first, gate, second], { held: [{ node_id: 'g1', key: 'approve', why: 'gate_held' }] });
  const lines = [];
  assert.equal(await new Dispatcher(api, mkArgs(state), (s) => lines.push(s)).run(), 0);
  assert.ok(lines.some((l) => /nothing runnable or running; exiting/.test(l)));
});
