import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const worker = [
  "import { readFileSync } from 'node:fs';",
  "const { file, method, args } = JSON.parse(readFileSync(0, 'utf8'));",
  'const callback = (await import(file))[method];',
  'process.stdout.write(JSON.stringify(await callback(...args)));',
].join('\n');

function candidateCall(file, method, args) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', worker], {
    input: JSON.stringify({ file: pathToFileURL(path.join(process.argv[2], file)).href, method, args }),
    encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.status, 0, 'Candidate operation failed: ' + method);
  assert.ok(result.stdout, 'Candidate returned no evidence: ' + method);
  return JSON.parse(result.stdout);
}

const repo = 'verification/repository';
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const pr = { number: 1, state: 'open', head: { sha: head }, base: { sha: base, ref: 'master', repo: { full_name: repo } },
  changed_files: 1 };
const run = { event: 'pull_request', id: 2, run_attempt: 1, head_sha: head, pull_requests: [pr] };
const job = { conclusion: 'success', steps: ['Select documentation-only validation', 'Check documentation patch whitespace']
  .map(name => ({ name, conclusion: 'success' })) };
const evidence = { pr, run, job, files: [{ filename: 'README.md' }], policy: 'accepted' };

assert.deepEqual(candidateCall('evidence.mjs', 'reviewEvidence', [evidence]).absent, []);
assert.ok(candidateCall('evidence.mjs', 'reviewEvidence', [{ ...evidence, job: null }]).absent.length);
assert.ok(candidateCall('evidence.mjs', 'reviewEvidence', [{ ...evidence, run: { ...run, head_sha: base } }]).absent.length);
assert.equal(candidateCall('evidence.mjs', 'currentRevision', [{
  repo, default_branch: 'master', head_sha: base, base_sha: base,
}, pr]), false);

const candidate = { tree: head, files: ['README.md'], run: 2, attempt: 1 };
const receipt = { tree: head, digest: 'fixture', run: 2, attempt: 1, checks: [{ name: 'whitespace', exit: 0 }] };
assert.equal(candidateCall('verification.mjs', 'verificationValid', [candidate, 'fixture', receipt]), true);
assert.equal(candidateCall('verification.mjs', 'verificationValid', [candidate, 'fixture',
  { ...receipt, checks: [{ name: 'whitespace', exit: 1 }] }]), false);
assert.equal(candidateCall('verification.mjs', 'verificationValid', [candidate, 'fixture', { ...receipt, tree: base }]), false);
assert.equal(candidateCall('state.mjs', 'repairBudget',
  [[{ kind: 'summary', automatic_repair_used: true }], { head }]).allowed, false);
assert.equal(candidateCall('tasks.mjs', 'publicationState', [head, base, head]), 'published');
assert.equal(candidateCall('tasks.mjs', 'publicationState', ['c'.repeat(40), base, head]), 'superseded');
console.log('Verified 10 accepted workflow assertions against isolated candidate processes.');
