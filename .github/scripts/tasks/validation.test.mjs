import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesNativeMerge, matchesNativeRun } from './validation.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const previous = 'd'.repeat(40);
const pr = { number: 14, head: { sha: head }, base: { sha: base } };

test('native validation checks the event merge and both actual parents', () => {
  assert.equal(matchesNativeMerge(`${merge} ${base} ${head}\n`, merge, pr), true);
  assert.equal(matchesNativeMerge(`${previous} ${base} ${head}`, merge, pr), false);
  assert.equal(matchesNativeMerge(`${merge} ${base} ${previous}`, merge, pr), false);
  assert.equal(matchesNativeMerge(`${merge} ${previous} ${head}`, merge, pr), false);
});

test('follow-up only accepts native validation for the current PR and revisions', () => {
  const run = { head_sha: head, pull_requests: [pr] };
  assert.equal(matchesNativeRun(run, pr), true);
  assert.equal(matchesNativeRun(run, { ...pr, number: 15 }), false);
  assert.equal(matchesNativeRun(run, { ...pr, head: { sha: previous } }), false);
  assert.equal(matchesNativeRun(run, { ...pr, base: { sha: previous } }), false);
  assert.equal(matchesNativeRun({ ...run, pull_requests: [] }, pr), false);
});
