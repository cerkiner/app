import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkoutFiles, documentationOnly, matchesNativeMerge, matchesNativeRun, needsBaseRefresh, repairHistoryForRevision, reviewDescription,
  reviewWriteOutdated } from './validation.mjs';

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

test('scope comes from the tested tree and retains rename sources', () => {
  assert.ok(documentationOnly(checkoutFiles('M\0README.md\0'), 1));
  const files = checkoutFiles('M\0README.md\0R100\0src/tool.ts\0docs/tool.ts\0');
  assert.deepEqual(files, [{ filename: 'README.md' }, { previous_filename: 'src/tool.ts', filename: 'docs/tool.ts' }]);
  assert.equal(documentationOnly(files, files.length), false);
});

test('a passing status is current only for the base it names', () => {
  const verified = { state: 'success', description: reviewDescription('Verified revision.', base) };
  assert.equal(needsBaseRefresh(verified, base), false);
  assert.equal(needsBaseRefresh(verified, previous), true);
  assert.equal(needsBaseRefresh({ ...verified, description: 'Earlier review' }, base), true);
  assert.equal(needsBaseRefresh({ state: 'pending' }, base), false);
});

test('a success posted during a base update is withdrawn without overwriting a newer status', () => {
  const old = { head_sha: head, base_sha: base };
  const live = { ...pr, state: 'open' };
  assert.equal(reviewWriteOutdated(live, previous, old, { id: 1 }, { id: 1 }), true);
  assert.equal(reviewWriteOutdated(live, previous, old, { id: 1 }, { id: 2 }), false);
  assert.equal(reviewWriteOutdated({ ...live, head: { sha: previous } }, previous, old, { id: 1 }, { id: 1 }), false);
});

test('repair dispositions only apply to the head and base that were verified', () => {
  const original = { input_sha: head, base_sha: previous };
  const current = { input_sha: head, base_sha: base };
  assert.deepEqual(repairHistoryForRevision([original, current], head, base), [current]);
  assert.deepEqual(repairHistoryForRevision([current], previous, base), []);
});
