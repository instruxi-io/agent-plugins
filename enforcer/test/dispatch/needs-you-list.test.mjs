// `node --test test/dispatch/needs-you-list.test.mjs`: the one list of what needs a person (plan section 5.2) that
// `--attend` and `enforcer dispatch status` both build with attentionItems, and the commands that answer it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_REVIEW_ACTIONS,
  REVIEW_ACTIONS,
  answerCommand,
  answerable,
  attentionItems,
  attentionLine,
  capFlag,
  itemActions,
  itemJson,
  needsYou,
  nothingResolves,
  raiseFlag,
  reviewActions,
  reviewRowsFromNodes,
} from '../../src/dispatch/attention.mjs';

const spec = JSON.parse(readFileSync(new URL('../../lib/api/spec/graph.json', import.meta.url), 'utf8')).components.schemas;
const hostedKinds = spec['internal_review.Item'].properties.kind.enum;
const hostedActions = spec['internal_review.ResolveRequest'].properties.action.enum;
// The shared closed sets (enforcer-dag spec/statuses.json, pinned in lib/api/spec.lock.json as `dag`): each review kind with its
// profile, whether only Graph Watch Lite has it, and the actions that resolve it, in the order the enterprise server checks them.
const shared = JSON.parse(readFileSync(new URL('../../lib/api/spec/statuses.json', import.meta.url), 'utf8')).sets;
const sharedKinds = shared.review_kind;
const sharedActions = shared.review_action.map((a) => a.value);

// The table of what each review kind accepts is kept here by hand, for a queue row that lists no actions of its own (the
// hosted service's). It is checked against the shared review_kind set, kind by kind and action by action, and against the
// hosted service's own spec, which the plugin carries too (lib/api/spec).
test('REVIEW_ACTIONS has exactly the shared review kinds, each with the actions the shared set lists for it', () => {
  assert.deepEqual([...Object.keys(REVIEW_ACTIONS)].sort(), sharedKinds.map((k) => k.value).sort());
  for (const k of sharedKinds)
    assert.deepEqual(
      REVIEW_ACTIONS[k.value],
      k.actions.map((a) => a.action),
      `${k.value}: the actions the shared set lists`,
    );
  // every action it offers is a shared review action
  for (const a of new Set(Object.values(REVIEW_ACTIONS).flat())) assert.ok(sharedActions.includes(a), `${a} is not a shared review_action`);
});

test('a review kind only Graph Watch Lite has is in the table, and not in the hosted service', () => {
  const liteOnly = sharedKinds.filter((k) => k.only === 'lite').map((k) => k.value);
  assert.ok(liteOnly.includes('graph_over_budget'), 'the shared set has the over-budget kind');
  for (const k of liteOnly) {
    assert.ok(Object.hasOwn(REVIEW_ACTIONS, k), `${k} is answered with its own actions`);
    assert.ok(!hostedKinds.includes(k), `${k} is Lite's only, so the hosted spec does not list it`);
  }
  // the kinds the hosted spec lists are the shared kinds that are not Lite's only
  assert.deepEqual(
    [...hostedKinds].sort(),
    sharedKinds
      .filter((k) => k.only !== 'lite')
      .map((k) => k.value)
      .sort(),
  );
});

test('every action REVIEW_ACTIONS offers a hosted kind is one the resolve route accepts, and `override` is the only one it never offers', () => {
  const offered = new Set(hostedKinds.flatMap((k) => REVIEW_ACTIONS[k]));
  for (const a of offered) assert.ok(hostedActions.includes(a), `${a} is not a resolve action in the hosted spec`);
  // override answers a validation run's own row (run:<id>), never one of the kinds above
  assert.deepEqual(hostedActions.filter((a) => !offered.has(a)).sort(), ['override']);
  for (const a of DEFAULT_REVIEW_ACTIONS) assert.ok(hostedActions.includes(a), `the fallback ${a} is a resolve action`);
});

test('an over-budget epoch can be answered: continue needs the raised budget, dismiss does not', () => {
  assert.deepEqual(REVIEW_ACTIONS.graph_over_budget, ['continue', 'dismiss']);
  // a row of this kind that lists no actions is answered with the kind's own, not the fallback the server refuses
  const [i] = needsYou([], [{ id: 'graph_over_budget:g1:1', node_key: 'g1', kind: 'graph_over_budget', reason: 'epoch 1 used 90000 tokens of 50000' }]);
  assert.deepEqual(itemActions(i), ['continue', 'dismiss']);
  assert.equal(answerCommand(i, 'G'), 'graphwatch resolve G graph_over_budget:g1:1 continue --token-budget <n>|dismiss --note "<why>"');
  assert.equal(itemJson(i, 'G').answer, answerCommand(i, 'G'));
  assert.equal(itemJson(i, 'G').review_kind, 'graph_over_budget');
  // the row's own list wins, and a list without continue prints no flag
  const [only] = needsYou([], [{ id: 'graph_over_budget:g1:2', node_key: 'g1', kind: 'graph_over_budget', actions: ['dismiss'] }]);
  assert.equal(answerCommand(only, 'G'), 'graphwatch resolve G graph_over_budget:g1:2 dismiss --note "<why>"');
  assert.equal(raiseFlag({ kind: 'graph_over_budget' }), '--token-budget <n>');
  assert.equal(raiseFlag({ kind: 'node_over_cap', reason: 'max_usd 1 exceeded' }), '--max-usd <usd>');
  assert.equal(raiseFlag({ kind: 'rejections_exhausted' }), null);
});

test('an over-cap step can be answered: continue needs the raised cap, split does not', () => {
  assert.deepEqual(REVIEW_ACTIONS.node_over_cap, ['continue', 'split']);
  const [i] = needsYou([], [{ id: 'node_over_cap:r1', node_key: 'capped', kind: 'node_over_cap', reason: 'over cap: max_turns 1 exceeded: 2 turns' }]);
  assert.equal(answerCommand(i, 'G'), 'graphwatch resolve G node_over_cap:r1 continue --max-turns <n>|split --note "<why>"');
  assert.deepEqual(itemActions(i), ['continue', 'split'], 'the actions are the server words; the flag is only in the command');
  // the row's own list wins, and a list without continue prints no cap
  const [only] = needsYou([], [{ id: 'node_over_cap:r2', node_key: 'c', kind: 'node_over_cap', actions: ['split'] }]);
  assert.equal(answerCommand(only, 'G'), 'graphwatch resolve G node_over_cap:r2 split --note "<why>"');
  // the cap that fired names the flag; a dollar cap is raised in dollars
  assert.equal(capFlag({ over_cap: { reason: 'max_usd 0.5 exceeded: 0.61' } }), '--max-usd <usd>');
  assert.equal(capFlag({ reason: 'over cap: max_turns 1 exceeded: 2 turns' }), '--max-turns <n>');
  assert.equal(capFlag({ over_cap: { caps: { max_usd: 2 } } }), '--max-usd <usd>');
  assert.equal(capFlag({ over_cap: { caps: { max_usd: 2, max_turns: 9 } } }), '--max-turns <n>');
  assert.equal(capFlag({}), '--max-turns <n>');
  const [usd] = needsYou([], [{ id: 'node_over_cap:r3', node_key: 'c', kind: 'node_over_cap', reason: 'over cap: max_usd 1 exceeded' }]);
  assert.match(answerCommand(usd, 'G', 'gw'), /^gw resolve G node_over_cap:r3 continue --max-usd <usd>\|split /);
  // another kind that happens to list `continue` is not given a cap it did not ask for
  const [other] = needsYou([], [{ id: 'x:1', node_key: 'n', kind: 'something_new', actions: ['continue'] }]);
  assert.equal(answerCommand(other, 'G'), 'graphwatch resolve G x:1 continue --note "<why>"');
});

test('the answer command and its JSON form are the same words', () => {
  const rows = [
    { id: 'v:1', node_key: 'a', kind: 'verdict_pending' },
    { id: 'w:1', node_key: 'b', kind: 'rejections_exhausted', actions: ['retry'] },
    { id: 'u:1', node_key: 'c', kind: 'something_new' },
  ];
  const gate = { id: 'g1', key: 'sign-off', type: 'gate', status: 'active', data: { options: ['ship', 'hold'] } };
  const items = needsYou([gate], rows, new Set(['g1']));
  assert.equal(items.length, 4);
  for (const i of items) {
    const j = itemJson(i, 'G');
    assert.equal(j.answer, answerCommand(i, 'G'));
    assert.deepEqual(j.actions, itemActions(i));
    assert.equal(j.kind, i.kind);
    assert.equal(j.ref, i.ref);
    assert.equal(j.id, i.id);
  }
  assert.deepEqual(itemJson(items[0], 'G').actions, ['approve', 'reject'], "a kind's actions");
  assert.deepEqual(itemJson(items[2], 'G').actions, DEFAULT_REVIEW_ACTIONS, 'the old list for a kind nobody knows');
  assert.deepEqual(itemJson(items[3], 'G').actions, ['ship', 'hold'], "a gate's own options");
  assert.equal(itemJson(items[3], 'G').item, null);
  // a server that takes no decisions over its API: no command, and where to answer
  assert.deepEqual((({ answer, instead }) => ({ answer, instead }))(itemJson(items[0], 'G', { instead: 'answer it in the app' })), {
    answer: null,
    instead: 'answer it in the app',
  });
});

test('a row worked out from a status has no item id: its answer is the inbox', () => {
  const rows = reviewRowsFromNodes([
    { key: 'v', status: 'verifying' },
    { key: 'n', status: 'needs_review' },
    { key: 'j', status: 'running', verdict: { state: 'rejected' } },
    { key: 'ok', status: 'running' },
    { key: 'done', status: 'done', verdict: { state: 'rejected' } },
  ]);
  assert.deepEqual(
    rows.map((r) => r.node_key),
    ['v', 'n', 'j'],
  );
  const [i] = needsYou([], rows);
  assert.equal(i.item, null);
  assert.equal(answerCommand(i, 'G'), 'graphwatch inbox G');
  assert.equal(itemJson(i, 'G').item, null);
  assert.equal(itemJson(i, 'G').local, true);
});

test('the list is review rows, then gates on the frontier, then held gates, then any other held entry', async () => {
  const nodes = [
    { id: 'n1', key: 'ship', type: 'gate', status: 'active', data: { options: ['ship', 'hold'] } },
    { id: 'n2', key: 'budget', type: 'gate', status: 'blocked', data: { options: ['yes', 'no'], proceed: ['yes'] } },
    { id: 'n3', key: 'flaky', type: 'task', status: 'needs_review' },
    { id: 'n4', key: 'capped', type: 'task', status: 'running' },
    { id: 'n5', key: 'odd', type: 'task', status: 'blocked' },
    { id: 'n6', key: 'later', type: 'gate', status: 'active' },
  ];
  const frontier = Object.assign([nodes[0]], {
    held: [
      { node_id: 'n2', key: 'budget', why: 'gate_held' },
      { node_id: 'n3', key: 'flaky', why: 'needs_review' }, // covered by its row
      { node_id: 'n4', key: 'capped', why: 'over_cap' }, // covered by its row
      { node_id: 'n5', key: 'odd', why: 'something_else' }, // covered by nothing
    ],
  });
  const review = [
    { id: 'r:1', node_key: 'flaky', kind: 'rejections_exhausted', actions: ['retry'] },
    { id: 'o:1', node_key: 'capped', kind: 'node_over_cap' },
  ];
  const { items, held } = await attentionItems(nodes, { review, frontier });
  assert.deepEqual(
    items.map((i) => [i.kind, i.ref]),
    [
      ['review', 'flaky'],
      ['review', 'capped'],
      ['gate', 'ship'],
      ['gate', 'budget'],
      ['held', 'odd'],
    ],
  );
  assert.equal(held.length, 4);
  assert.equal(items[3].held, true);
  assert.equal(answerCommand(items[4], 'G'), 'graphwatch inbox G');
  assert.equal(items[4].why, 'held for a person (something_else)');
  // `later` is a gate behind an undone step: the frontier does not hold it, so it is not asked of anyone
  assert.ok(!items.some((i) => i.ref === 'later'));
});

test('a frontier that could not be read offers a gate with no prerequisite list; an empty one offers none', async () => {
  const gate = { id: 'g1', key: 'sign-off', type: 'gate', status: 'active' };
  assert.deepEqual(
    (await attentionItems([gate], { frontier: null })).items.map((i) => i.ref),
    ['sign-off'],
  );
  assert.deepEqual((await attentionItems([gate], { frontier: [] })).items, []);
  // the frontier names a row by id or by key
  assert.deepEqual(
    (await attentionItems([gate], { frontier: [{ key: 'sign-off' }] })).items.map((i) => i.ref),
    ['sign-off'],
  );
  // a gate that is `ready` is offered as one that is `active`
  assert.equal((await attentionItems([{ ...gate, status: 'ready' }], { frontier: [{ id: 'g1' }] })).items.length, 1);
  // a release step is dispatched work, not a gate: nobody decides it
  assert.deepEqual((await attentionItems([{ ...gate, type: 'release' }], { frontier: [{ id: 'g1' }] })).items, []);
});

test('a gate on the frontier is offered whatever its status; without a frontier only an active or ready one is', async () => {
  const gate = { id: 'g1', key: 'pg', type: 'gate', data: { options: ['go', 'stop'] } };
  const onFrontier = Object.assign([{ id: 'g1', key: 'pg' }], { held: [] });
  // Graph Watch Lite decides a gate in each of these once its prerequisites are finished, and puts it on its frontier
  for (const status of ['pending', 'ready', 'active', 'blocked', 'failed', 'needs_review']) {
    const { items } = await attentionItems([{ ...gate, status }], { frontier: onFrontier });
    assert.deepEqual(
      items.map((i) => [i.kind, i.ref, i.options]),
      [['gate', 'pg', ['go', 'stop']]],
      `a ${status} gate on the frontier needs a person`,
    );
    assert.equal(answerCommand(items[0], 'G'), 'graphwatch decide G pg go|stop --note "<why>"');
  }
  // the hosted frontier names a row by node_id and key
  const hosted = Object.assign([{ node_id: 'g1', key: 'pg' }], { held: [] });
  assert.equal((await attentionItems([{ ...gate, status: 'pending' }], { frontier: hosted })).items.length, 1);
  // a gate that is finished, or that the frontier does not hold, is not offered
  for (const status of ['done', 'cancelled']) assert.deepEqual((await attentionItems([{ ...gate, status }], { frontier: onFrontier })).items, []);
  assert.deepEqual((await attentionItems([{ ...gate, status: 'pending' }], { frontier: Object.assign([], { held: [] }) })).items, []);
  // the frontier could not be read: the gate's own status decides, and a pending one waits
  for (const [status, n] of [
    ['active', 1],
    ['ready', 1],
    ['pending', 0],
    ['failed', 0],
    ['blocked', 0],
  ])
    assert.equal((await attentionItems([{ ...gate, status }], { frontier: null })).items.length, n, `${status} with no frontier`);
  // ...and so does its prerequisite list
  const b = { id: 'b1', key: 'bake', type: 'task', status: 'ready' };
  const waits = { ...gate, status: 'active', depends_on: ['b1'] };
  assert.deepEqual((await attentionItems([b, waits], { frontier: null })).items, []);
  assert.equal((await attentionItems([{ ...b, status: 'done' }, waits], { frontier: null })).items.length, 1);
});

test('without a frontier a cancelled prerequisite is finished, so the gate behind it is offered', async () => {
  const closed = { id: 'b1', key: 'bake', type: 'task', status: 'cancelled' };
  const gate = { id: 'g1', key: 'sign-off', type: 'gate', status: 'active', depends_on: ['b1'] };
  assert.deepEqual(
    (await attentionItems([closed, gate], { frontier: null })).items.map((i) => i.ref),
    ['sign-off'],
  );
});

test('a gate held by its decision is listed once, even when the frontier also holds it', async () => {
  const g = { id: 'n2', key: 'budget', type: 'gate', status: 'blocked', data: { options: ['yes', 'no'], proceed: ['yes'] } };
  const frontier = Object.assign([{ id: 'n2', key: 'budget' }], { held: [{ node_id: 'n2', key: 'budget', why: 'gate_held' }] });
  const { items } = await attentionItems([g], { frontier });
  assert.deepEqual(
    items.map((i) => [i.kind, i.ref, Boolean(i.held)]),
    [['gate', 'budget', true]],
  );
});

test('a held entry that names its step by id only is the same step as its review row', async () => {
  const nodes = [{ id: 'n3', key: 'flaky', type: 'task', status: 'needs_review' }];
  const review = [{ id: 'r:1', node_key: 'flaky', kind: 'rejections_exhausted' }];
  const frontier = Object.assign([], { held: [{ node_id: 'n3', why: 'needs_review' }] });
  const { items } = await attentionItems(nodes, { review, frontier });
  assert.deepEqual(
    items.map((i) => [i.kind, i.ref]),
    [['review', 'flaky']],
  );
  // with no row to cover it, it is listed under the step's key
  const alone = await attentionItems(nodes, { frontier });
  assert.deepEqual(
    alone.items.map((i) => [i.kind, i.ref]),
    [['held', 'flaky']],
  );
});

test('reviewActions still prefers the row, then the kind', () => {
  assert.deepEqual(reviewActions({ kind: 'node_over_cap', actions: ['split'] }), ['split']);
  // a list that is there and empty is the server saying nothing resolves the item now: not the kind's words, which it would refuse
  assert.deepEqual(reviewActions({ kind: 'node_over_cap', actions: [] }), []);
  assert.deepEqual(reviewActions({ kind: 'node_over_cap', actions: null }), ['continue', 'split'], 'a null list is no list');
  assert.deepEqual(reviewActions({ kind: 'rejections_exhausted', actions: ['retry', '', 7, null] }), ['retry'], 'only words');
  assert.deepEqual(reviewActions({ kind: 'node_over_cap' }), ['continue', 'split']);
  assert.deepEqual(reviewActions({ kind: 'graph_over_budget' }), ['continue', 'dismiss']);
  assert.equal(reviewActions({ kind: 'nope' }), null);
});

// One review row of each shape a server sends. The hosted service from enforcer-graph e3ffde1 (pinned in lib/api/spec) lists
// `actions` (valid now), `title` (the question a person is asked) and `reason` (why the item is open) on every row, as Graph
// Watch Lite always has; before that change a hosted row had none of the three.
const HOSTED_NOW = {
  id: 'verdict_unverified:run-4',
  kind: 'verdict_unverified',
  graph_id: 'g1',
  node_id: 'n-judged',
  node_key: 'judged',
  created_at: '2026-12-21T17:08:58.697Z',
  // the run holds its node: accept is not offered, which the kind's table would offer
  actions: ['rejudge', 'approve', 'reject'],
  title: '"Judged" was judged unverified and is held for you. Approve the work, send it back, or judge it again?',
  reason: 'the judge could not decide; the node is verifying under a gate policy',
};
const LITE_ROW = {
  id: 'rejections_exhausted:n-flaky:1',
  kind: 'rejections_exhausted',
  node_id: 'n-flaky',
  node_key: 'flaky',
  actions: ['retry'],
  title: '"Flaky step" is stopped until a person answers. Try it again, or approve the work?',
  reason: 'the node is in needs_review; attempt 3 failed',
};
const HOSTED_BEFORE = { id: 'verdict_unverified:run-5', kind: 'verdict_unverified', graph_id: 'g1', node_id: 'n-old', node_key: 'old' };

test('a row that lists actions, a title and a reason is answered and shown with them, whichever server sent it', () => {
  const [hosted, lite] = needsYou([], [HOSTED_NOW, LITE_ROW]);
  // the row's actions, not the kind's table: this is the whole point of the row listing them
  assert.deepEqual(hosted.actions, ['rejudge', 'approve', 'reject']);
  assert.notDeepEqual(hosted.actions, REVIEW_ACTIONS.verdict_unverified);
  assert.equal(answerCommand(hosted, 'G'), 'graphwatch resolve G verdict_unverified:run-4 rejudge|approve|reject --note "<why>"');
  assert.deepEqual(lite.actions, ['retry']);
  assert.notDeepEqual(lite.actions, REVIEW_ACTIONS.rejections_exhausted);
  assert.equal(answerCommand(lite, 'G'), 'graphwatch resolve G rejections_exhausted:n-flaky:1 retry --note "<why>"');
  for (const [item, row] of [
    [hosted, HOSTED_NOW],
    [lite, LITE_ROW],
  ]) {
    assert.equal(item.title, row.title);
    assert.equal(item.reason, row.reason);
    assert.equal(item.why, row.reason, 'the one line it is announced with is the reason');
    const j = itemJson(item, 'G');
    assert.deepEqual([j.title, j.reason, j.actions], [row.title, row.reason, row.actions]);
    assert.equal(j.answer, answerCommand(item, 'G'));
    assert.equal(answerable(item), true);
    assert.equal(nothingResolves(item), false);
  }
});

test("a row that sends none of the three is answered from the kind's table, and has no title or reason", () => {
  const [old] = needsYou([], [HOSTED_BEFORE]);
  assert.deepEqual(old.actions, REVIEW_ACTIONS.verdict_unverified);
  assert.equal(old.title, null);
  assert.equal(old.reason, null);
  assert.equal(old.why, 'verdict_unverified', 'the kind names it');
  assert.equal(answerCommand(old, 'G'), 'graphwatch resolve G verdict_unverified:run-5 accept|rejudge|approve|reject --note "<why>"');
  const j = itemJson(old, 'G');
  assert.deepEqual([j.title, j.reason], [null, null]);
});

test('each of the three is taken when present and only then: a title alone, a reason alone', () => {
  const [titled, reasoned, neither] = needsYou(
    [],
    [
      { id: 'a:1', kind: 'verdict_pending', node_key: 'a', title: 'Is "A" right?' },
      { id: 'b:1', kind: 'verdict_pending', node_key: 'b', reason: 'the judge was unsure' },
      { id: 'c:1', kind: 'verdict_pending', node_key: 'c', title: '', reason: '   ', actions: ['approve'] },
    ],
  );
  assert.deepEqual([titled.title, titled.reason, titled.why], ['Is "A" right?', null, 'Is "A" right?']);
  assert.deepEqual([reasoned.title, reasoned.reason, reasoned.why], [null, 'the judge was unsure', 'the judge was unsure']);
  assert.deepEqual([neither.title, neither.reason, neither.why], [null, null, 'verdict_pending'], 'blank words are no words');
  // a row's list is used whether or not it sends words, and the table whether or not it does
  assert.deepEqual([titled.actions, reasoned.actions, neither.actions], [['approve', 'reject'], ['approve', 'reject'], ['approve']]);
  assert.equal(itemJson({ kind: 'gate', id: 'gate:g', ref: 'g', why: 'w' }, 'G').title, null, 'a gate has no row words');
});

test('a row whose list is there and empty is counted, and offers no command the server would refuse', async () => {
  const stuck = { ...HOSTED_NOW, id: 'rejections_exhausted:run-6', kind: 'rejections_exhausted', node_key: 'stuck', actions: [] };
  const { items } = await attentionItems([{ id: 'n-stuck', key: 'stuck', type: 'task', status: 'needs_review' }], { review: [stuck], frontier: [] });
  assert.equal(items.length, 1, 'it still needs a person');
  const [i] = items;
  assert.deepEqual(i.actions, []);
  assert.equal(nothingResolves(i), true);
  assert.equal(answerable(i), false);
  assert.deepEqual(itemActions(i), []);
  assert.equal(answerCommand(i, 'G'), 'graphwatch inbox G', 'the app or the inbox is where it is looked at');
  const j = itemJson(i, 'G');
  assert.deepEqual([j.kind, j.actions, j.answer], ['review', [], 'graphwatch inbox G']);
  assert.match(attentionLine(i, 'G'), /^ATTENTION review stuck: .* \(no action answers it as it stands; look in the app, or: ! graphwatch inbox G\)$/);
  // a row worked out from a status has no list because it has no row: it is looked up in the inbox, as before
  const [local] = needsYou([], reviewRowsFromNodes([{ id: 'n1', key: 'k', status: 'needs_review' }]));
  assert.equal(nothingResolves(local), false);
  assert.match(attentionLine(local, 'G'), /answer: ! graphwatch inbox G;/);
});
