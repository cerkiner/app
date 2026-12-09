import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingIssuePublication, publishFactoryPull } from './issue-publication.mjs';

const repo = 'example/app';
const branch = 'factory-issue-42';
const base = 'master';
const baseSha = 'c'.repeat(40);
const outputSha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const credentials = { token: 'publication-token', appSlug: 'repository-publisher', canOpen: () => true };
const record = {
  kind: 'issue', status: 'publishing', input_sha: baseSha, output_sha: outputSha,
  publication: { author: 'repository-publisher[bot]', base, title: 'Fix mobile menu', body: 'Refs #42' },
};
const task = { repo, branch, record };
const pull = {
  number: 101,
  user: { type: 'Bot', login: record.publication.author },
  head: { repo: { full_name: repo }, ref: branch, sha: outputSha },
  base: { repo: { full_name: repo }, ref: base },
};
const pullList = `repos/${repo}/pulls?state=all&head=example%3A${branch}&per_page=100`;
const branchRef = `repos/${repo}/git/ref/heads/${branch}`;
const baseRef = `repos/${repo}/commits/${base}`;
const createPull = `repos/${repo}/pulls`;

function mockPublication({ existing = [], branchSha = outputSha, currentBase = baseSha, created = pull } = {}) {
  const calls = [];
  function api(endpoint, options) {
    calls.push([endpoint, options]);
    if (endpoint === pullList) return existing;
    if (endpoint === branchRef) {
      if (branchSha === null) throw Object.assign(new Error('Missing branch'), { httpStatus: 404 });
      return { object: { sha: branchSha } };
    }
    if (endpoint === baseRef) return { sha: currentBase };
    if (endpoint === createPull && options?.method === 'POST') return created;
    assert.fail(`Unexpected API call: ${endpoint}`);
  }
  return { api, calls };
}

test('creates a pull only after reading the exact branch and uses the App token only to create it', () => {
  const { api, calls } = mockPublication();
  assert.equal(publishFactoryPull(task, credentials, api), pull);
  assert.deepEqual(calls, [
    [pullList, undefined],
    [branchRef, undefined],
    [baseRef, undefined],
    [createPull, {
      method: 'POST', token: credentials.token,
      body: { head: branch, base, title: record.publication.title, body: record.publication.body, draft: false },
    }],
  ]);
});

test('recovers an existing matched pull without another write', () => {
  const { api, calls } = mockPublication({ existing: [pull], currentBase: otherSha });
  assert.equal(publishFactoryPull(task, credentials, api), pull);
  assert.deepEqual(calls, [[pullList, undefined]]);
});

test('rejects a differently configured or missing App credential before any API call', () => {
  const { api, calls } = mockPublication();
  assert.throws(() => publishFactoryPull(task, { ...credentials, appSlug: 'other-publisher' }, api),
    /App no longer matches/);
  assert.throws(() => publishFactoryPull(task, { ...credentials, token: '' }, api),
    /App no longer matches/);
  assert.deepEqual(calls, []);
});

test('rejects an ambiguous or mismatched existing pull before any write', () => {
  for (const existing of [
    [pull, { ...pull, number: 102 }],
    [{ ...pull, user: { type: 'Bot', login: 'different-publisher[bot]' } }],
    [{ ...pull, user: { ...pull.user, type: 'User' } }],
    [{ ...pull, head: { ...pull.head, ref: 'different-branch' } }],
    [{ ...pull, head: { ...pull.head, repo: { full_name: 'outside/app' } } }],
    [{ ...pull, head: { ...pull.head, sha: otherSha } }],
    [{ ...pull, base: { ...pull.base, ref: 'different-base' } }],
  ]) {
    const { api, calls } = mockPublication({ existing });
    assert.throws(() => publishFactoryPull(task, credentials, api), /does not match the recorded publication/);
    assert.deepEqual(calls, [[pullList, undefined]]);
  }
});

test('rejects a missing or moved factory branch before any write', () => {
  for (const branchSha of [null, otherSha]) {
    const { api, calls } = mockPublication({ branchSha });
    assert.throws(() => publishFactoryPull(task, credentials, api), /branch no longer matches/);
    assert.deepEqual(calls, [[pullList, undefined], [branchRef, undefined]]);
  }
});

test('rejects a moved base before opening a new pull request', () => {
  const { api, calls } = mockPublication({ currentBase: otherSha });
  assert.throws(() => publishFactoryPull(task, credentials, api), /default branch changed/);
  assert.deepEqual(calls, [[pullList, undefined], [branchRef, undefined], [baseRef, undefined]]);
});

test('rechecks admission after reading both refs and stops before opening the pull request', () => {
  const { api, calls } = mockPublication();
  const canOpen = () => {
    assert.deepEqual(calls, [[pullList, undefined], [branchRef, undefined], [baseRef, undefined]]);
    return false;
  };
  assert.equal(publishFactoryPull(task, { ...credentials, canOpen }, api), null);
  assert.equal(calls.length, 3);
});

test('rejects a pull creation response that no longer matches the recorded branch', () => {
  const { api, calls } = mockPublication({ created: { ...pull, head: { ...pull.head, sha: otherSha } } });
  assert.throws(() => publishFactoryPull(task, credentials, api), /created pull request does not match/);
  assert.equal(calls.filter(([, options]) => options?.method === 'POST').length, 1);
});

test('retains a failed publication for recovery until a newer issue record supersedes it', () => {
  const failed = { ...record, status: 'failed' };
  assert.equal(pendingIssuePublication([failed, { kind: 'review', status: 'complete' }]), failed);
  assert.equal(pendingIssuePublication([failed, { ...record, status: 'complete' }]), null);
  assert.equal(pendingIssuePublication([failed, { kind: 'issue', status: 'started' }]), null);
  assert.equal(pendingIssuePublication([{ kind: 'issue', status: 'failed' }]), null);
});
