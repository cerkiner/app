import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FACTORY_READY_LABEL, issueAdmitted } from './issue-intake.mjs';

const repository = 'example/app';
const label = { name: FACTORY_READY_LABEL };
const owner = { login: 'owner', id: 1, type: 'User' };
const maintainer = { login: 'maintainer', id: 2, type: 'User' };
const writer = { login: 'writer', id: 3, type: 'User' };
const contributor = { login: 'contributor', id: 4, type: 'User' };
const bot = { login: 'automation[bot]', id: 5, type: 'Bot' };

function event(id, actor, action = 'labeled', createdAt = '2026-12-09T00:00:00Z') {
  return { id, event: action, actor, label, created_at: createdAt };
}

function check(issue, { events = [], overrides = {} } = {}) {
  const users = {
    owner: { user: owner, permission: 'admin', role_name: 'admin' },
    maintainer: { user: maintainer, permission: 'write', role_name: 'maintain' },
    writer: { user: writer, permission: 'write', role_name: 'write' },
    contributor: { user: contributor, permission: 'none', role_name: 'none' },
    ...overrides,
  };
  return issueAdmitted(repository, { number: 42, user: contributor, labels: [], state: 'open', ...issue }, {
    api(endpoint) {
      const prefix = `repos/${repository}/collaborators/`;
      assert.ok(endpoint.startsWith(prefix) && endpoint.endsWith('/permission'));
      const user = users[endpoint.slice(prefix.length, -'/permission'.length)];
      if (user instanceof Error) throw user;
      assert.ok(user, 'unexpected permission lookup');
      return user;
    },
    paginate(endpoint) {
      assert.equal(endpoint, `repos/${repository}/issues/42/events?per_page=100`);
      return events;
    },
  });
}

test('only human current maintainers can start an issue without an admission label', () => {
  assert.equal(check({ user: owner }), true);
  assert.equal(check({ user: maintainer }), true);
  assert.equal(check({ user: writer }), false);
  assert.equal(check({ user: contributor }), false);
  assert.equal(check({ user: bot }), false);
  assert.equal(check({ user: owner, state: 'closed' }), false);
  assert.equal(check({ user: owner, pull_request: {} }), false);
});

test('an outside issue requires both a current label and a maintainer label event', () => {
  assert.equal(check({ labels: [label] }, { events: [event(1, maintainer)] }), true);
  assert.equal(check({}, { events: [event(1, maintainer)] }), false);
  assert.equal(check({ labels: [label] }), false);
  assert.equal(check({ labels: [label] }, { events: [event(1, writer)] }), false);
  assert.equal(check({ labels: [label] }, { events: [event(1, bot)] }), false);
});

test('removed and reapplied labels use the latest event, even across pages and timestamp ties', () => {
  const admitted = event(1, owner);
  const removed = event(2, owner, 'unlabeled');
  const reapplied = event(3, writer);
  assert.equal(check({ labels: [label] }, { events: [removed, admitted] }), false);
  assert.equal(check({ labels: [label] }, { events: [reapplied, admitted, removed] }), false);
  assert.equal(check({ labels: [label] }, { events: [reapplied, event(4, maintainer), removed] }), true);
});

test('stale identity and lost authority cannot admit an issue', () => {
  assert.equal(check({ user: owner }, {
    overrides: { owner: { user: writer, permission: 'admin' } },
  }), false);
  assert.equal(check({ labels: [label] }, {
    events: [event(1, maintainer)],
    overrides: { maintainer: { user: maintainer, permission: 'write', role_name: 'write' } },
  }), false);
});

test('missing authority denies admission and API errors cannot grant it', () => {
  const missing = Object.assign(new Error('not found'), { httpStatus: 404 });
  assert.equal(check({ user: contributor }, { overrides: { contributor: missing } }), false);
  assert.equal(check({ labels: [label] }, { events: [event(1, owner, 'labeled', 'unknown')] }), false);
  const unavailable = Object.assign(new Error('unavailable'), { httpStatus: 503 });
  assert.throws(() => check({ user: contributor }, { overrides: { contributor: unavailable } }), unavailable);
});
