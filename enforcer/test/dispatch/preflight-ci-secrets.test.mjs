// Preflight's ci-secrets and setup-nodes lines: a repo's pull_request workflows read secrets the repo must have.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowSecrets, ciSecretsCheck, setupNodesLine } from '../../src/preflight.mjs';

const PR_WF = `on:
  pull_request:
jobs:
  t:
    runs-on: ubuntu-latest
    env:
      A: \${{ secrets.NPM_TOKEN }}
      B: \${{ secrets.GITHUB_TOKEN }}
      C: \${{ secrets.DEPLOY_KEY }}
      D: \${{ secrets.NPM_TOKEN }}
`;
const DISPATCH_WF = `on:
  workflow_dispatch:
jobs:
  r:
    env:
      X: \${{ secrets.RELEASE_ONLY }}
`;

/** A repo root holding `repo` checkouts, each with the given workflow files. */
function root(repos) {
  const r = mkdtempSync(join(tmpdir(), 'ci-secrets-'));
  for (const [repo, files] of Object.entries(repos)) {
    const dir = join(r, repo);
    mkdirSync(join(dir, '.git'), { recursive: true });
    if (files) {
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
      for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, '.github', 'workflows', f), text);
    }
  }
  return r;
}

/** A fake `run`: repo secrets per cwd basename, org secrets, and whether `gh secret list` fails. */
function fakeRun({ repo = {}, org = null, listFails = false }) {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    const name = opts.cwd.split(/[\\/]/).pop();
    if (args[0] === 'secret') {
      if (listFails) return { status: 1, stdout: '' };
      return { status: 0, stdout: JSON.stringify((repo[name] || []).map((n) => ({ name: n }))) };
    }
    if (args[0] === 'api') return org ? { status: 0, stdout: org.join('\n') + '\n' } : { status: 1, stdout: '' };
    return { status: 1, stdout: '' };
  };
  return { run, calls };
}

test('workflowSecrets: a pull_request workflow yields its secrets, sorted and unique, GITHUB_TOKEN dropped', () => {
  const r = root({ a: { 'ci.yml': PR_WF } });
  assert.deepEqual(workflowSecrets(join(r, 'a')), ['DEPLOY_KEY', 'NPM_TOKEN']);
});

test('workflowSecrets: a workflow_dispatch-only workflow is ignored', () => {
  const r = root({ a: { 'release.yaml': DISPATCH_WF, 'ci.yaml': PR_WF } });
  assert.deepEqual(workflowSecrets(join(r, 'a')), ['DEPLOY_KEY', 'NPM_TOKEN']);
  const only = root({ b: { 'release.yml': DISPATCH_WF } });
  assert.deepEqual(workflowSecrets(join(only, 'b')), []);
});

test('workflowSecrets: no workflows directory is an empty set', () => {
  const r = root({ a: null });
  assert.deepEqual(workflowSecrets(join(r, 'a')), []);
  assert.deepEqual(workflowSecrets(join(r, 'nope')), []);
});

test('ciSecretsCheck: all present', () => {
  const r = root({ a: { 'ci.yml': PR_WF }, plain: null });
  const { run, calls } = fakeRun({ repo: { a: ['NPM_TOKEN', 'DEPLOY_KEY'] } });
  const res = ciSecretsCheck({ repos: ['a', 'plain', 'absent'], repoRoot: r, run });
  assert.deepEqual(res, { ok: true, line: 'ok (1 repo(s) checked)' });
  assert.deepEqual(calls[0].args, ['secret', 'list', '--json', 'name']);
  assert.equal(calls.filter((c) => c.cwd.endsWith('plain')).length, 0, 'a repo with no pull_request secrets is skipped');
});

test('ciSecretsCheck: one missing fails with the repo and names', () => {
  const r = root({ a: { 'ci.yml': PR_WF }, b: { 'ci.yml': PR_WF } });
  const { run } = fakeRun({ repo: { a: ['NPM_TOKEN'], b: ['NPM_TOKEN', 'DEPLOY_KEY'] } });
  const res = ciSecretsCheck({ repos: ['a', 'b'], repoRoot: r, run });
  assert.equal(res.ok, false);
  assert.equal(res.line, 'missing: a: DEPLOY_KEY; set them with gh secret set, or pass --allow-missing-ci-secrets');
});

test('ciSecretsCheck: an organization secret satisfies the workflow', () => {
  const r = root({ a: { 'ci.yml': PR_WF } });
  const { run, calls } = fakeRun({ repo: { a: ['NPM_TOKEN'] }, org: ['DEPLOY_KEY'] });
  const res = ciSecretsCheck({ repos: ['a'], repoRoot: r, run });
  assert.deepEqual(res, { ok: true, line: 'ok (1 repo(s) checked)' });
  assert.deepEqual(calls[1].args, ['api', 'repos/{owner}/{repo}/actions/organization-secrets', '--jq', '.secrets[].name']);
});

test('ciSecretsCheck: gh secret list failing records the repo as unreadable, not missing', () => {
  const r = root({ a: { 'ci.yml': PR_WF } });
  const { run } = fakeRun({ listFails: true });
  const res = ciSecretsCheck({ repos: ['a'], repoRoot: r, run });
  assert.deepEqual(res, { ok: true, line: 'ok (0 repo(s) checked) ; could not list secrets for: a' });
});

test('setupNodesLine: open human nodes without acceptance are listed, never failing', () => {
  assert.equal(setupNodesLine([]), 'ok');
  const nodes = [
    { key: 'h1', type: 'human', status: 'active', data: {} },
    { key: 'h2', type: 'human', status: 'active', data: { acceptance: [] } },
    { key: 'h3', type: 'human', status: 'active', data: { acceptance: ['`x` exits 0'] } },
    { key: 'h4', type: 'human', status: 'done', data: {} },
    { key: 't1', type: 'task', status: 'active', data: {} },
  ];
  assert.equal(setupNodesLine(nodes), "warning: no acceptance line on: h1, h2; nothing checks that a person's setup step was done");
  const many = Array.from({ length: 7 }, (_, i) => ({ key: `s${i}`, type: 'human', status: 'active' }));
  assert.match(setupNodesLine(many), /^warning: no acceptance line on: s0, s1, s2, s3, s4 \(\+2 more\);/);
});
