import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { appChangeRequiresRegression, currentRevision, failedBehaviorStep, normalizeFailureLog, repairRequiresRegression, reviewEvidence, reviewReusable } from './evidence.mjs';
import { sha256 } from './lib.mjs';
import { canonicalFindings, repairBudget } from './state.mjs';
import { automationChanged, documentationOnly } from './validation.mjs';
import { issuePublicationHistory, needsUpdatedReview, publicationState, pushArguments,
  recoverablePublication, reviewRequirements } from './tasks.mjs';
import { captureCandidate, readCandidate, regressionChecks, regressionExecuted, repairMergeTree, requiredChecks, restoreCandidate, verificationValid } from './verification.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const repo = 'owner/app';
const prForTest = revision => ({ number: 70, state: 'open', node_id: 'PULL', draft: false, title: 'Change workflow',
  body: '', user: { login: 'owner' }, head: { sha: revision, ref: 'change', repo: { full_name: repo } },
  base: { sha: base, ref: 'master', repo: { full_name: repo } }, changed_files: 1 });
const runForTest = pr => ({ id: 200, event: 'pull_request', head_sha: pr.head.sha,
  run_attempt: 1, status: 'in_progress', repository: { full_name: repo }, workflow_id: 42,
  path: '.github/workflows/pr-checks.yml', pull_requests: [pr] });
const expectedSteps = ['Select documentation-only validation', 'Build production application',
  'Run unit tests', 'Check production rendering and interactions', 'Run automation tests', 'Check workflow syntax'];
const jobForTest = names => ({ name: 'Validate app', conclusion: 'success',
  steps: names.map(name => ({ name, conclusion: 'success' })) });

test('review requires passing named checks for the exact PR, base and revision', () => {
  const pr = prForTest(head);
  const args = { pr, run: runForTest(pr), job: jobForTest(expectedSteps), policy: 'current',
    files: [{ filename: '.github/scripts/tasks/tasks.mjs' }],
    platform: { branch_rules: [], merge_settings: { allow_squash_merge: true } } };
  assert.deepEqual(reviewEvidence(args).absent, []);
  const retry = reviewEvidence({ ...args, run: { ...args.run, id: 201, run_attempt: 2 } });
  assert.notEqual(retry.key, reviewEvidence(args).key);
  assert.equal(retry.retryKey, reviewEvidence(args).retryKey);
  assert.notEqual(retry.retryKey, reviewEvidence({ ...args,
    job: jobForTest(expectedSteps.slice(0, -1)) }).retryKey);
  assert.ok(reviewEvidence({ ...args, job: jobForTest(expectedSteps.slice(0, -1)) }).absent.length);
  assert.ok(reviewEvidence({ ...args, run: { ...args.run, pull_requests: [{ ...pr, number: 71 }] } }).absent.length);
  assert.ok(reviewEvidence({ ...args, pr: { ...pr, base: { ...pr.base, sha: head } } }).absent.length);
  assert.ok(reviewEvidence({ ...args, files: [] }).absent.length);
  assert.ok(reviewEvidence({ ...args, platform: null }).absent.length);
  const fork = { ...pr, merge_commit_sha: 'd'.repeat(40),
    head: { ...pr.head, repo: { id: 123, full_name: 'contributor/app' } } };
  const forkRun = { ...runForTest(fork), pull_requests: [], head_repository: { id: 123 }, head_branch: fork.head.ref };
  const proof = { repo, number: fork.number, head, base, merge: fork.merge_commit_sha };
  assert.deepEqual(reviewEvidence({ ...args, pr: fork, run: forkRun, proof }).absent, []);
  assert.ok(reviewEvidence({ ...args, pr: fork, run: forkRun, proof: { ...proof, number: 71 } }).absent.length);
  assert.ok(!failedBehaviorStep({ steps: [{ name: 'Install Chromium', conclusion: 'failure' }] }));
  assert.ok(failedBehaviorStep({ steps: [{ name: 'Run unit tests', conclusion: 'failure' }] }));
});

function githubFixture() {
  const fs = require('node:fs');
  const f = JSON.parse(fs.readFileSync(process.env.FIXTURE));
  const args = process.argv.slice(2);
  const endpoint = args[5], method = args[2];
  fs.appendFileSync(process.env.CALLS, JSON.stringify({ endpoint, method }) + '\n');
  let result;
  if (endpoint === 'repos/' + f.repo) result = { default_branch: 'master', allow_squash_merge: true };
  else if (endpoint.endsWith('/runs/100')) result = { id: 100, actor: { type: 'Bot' }, created_at: '2026-01-01T00:00:00Z' };
  else if (endpoint.endsWith('/runs/200')) result = f.run;
  else if (endpoint.endsWith('/workflows/pr-checks.yml')) result = { id: 42 };
  else if (endpoint.endsWith('/jobs?per_page=100')) result = { jobs: [f.job] };
  else if (endpoint.endsWith('/pulls/70')) result = f.pr;
  else if (endpoint.endsWith('/pulls/70/files?per_page=100')) result = [{ filename: '.github/scripts/tasks/tasks.mjs' }];
  else if (endpoint.endsWith('/pulls/70/reviews?per_page=100')) result = [];
  else if (endpoint.endsWith('/rules/branches/master')) result = [];
  else if (endpoint.includes('/compare/')) result = { merge_base_commit: { sha: f.pr.base.sha } };
  else if (endpoint === 'graphql') result = { data: { node: { id: f.pr.node_id,
    closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } };
  else if (endpoint.includes('/statuses/')) result = {};
  else if (endpoint.includes('/comments')) {
    if (method === 'GET') result = fs.existsSync(process.env.PERSISTED) ? [JSON.parse(fs.readFileSync(process.env.PERSISTED))] : [];
    else {
      result = { id: 7, user: { login: 'github-actions[bot]', type: 'Bot' }, ...JSON.parse(fs.readFileSync(0, 'utf8')) };
      fs.writeFileSync(process.env.PERSISTED, JSON.stringify(result));
    }
  } else throw new Error('Unexpected endpoint ' + endpoint);
  process.stdout.write(JSON.stringify(args.includes('--slurp') ? [result] : result));
}

test('missing evidence on consecutive heads updates one summary and never starts a model job', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, 'gh');
  const fixture = join(dir, 'github.json');
  const calls = join(dir, 'calls.jsonl');
  const summary = join(dir, 'summary.json');
  const outputs = join(dir, 'outputs');
  writeFileSync(stub, '#!' + process.execPath + '\n(' + githubFixture.toString() + ')();\n');
  chmodSync(stub, 0o755);
  for (const revision of [head, 'c'.repeat(40)]) {
    const pr = prForTest(revision);
    writeFileSync(fixture, JSON.stringify({ repo, pr, run: runForTest(pr), job: jobForTest(expectedSteps.slice(0, 4)) }));
    writeFileSync(outputs, '');
    const run = spawnSync(process.execPath, [new URL('./tasks.mjs', import.meta.url).pathname, 'prepare-review'], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, CODEX_WORK: dir, FIXTURE: fixture,
        CALLS: calls, PERSISTED: summary, GITHUB_OUTPUT: outputs, GITHUB_RUN_ID: '100', GH_REPO: repo,
        TASK_PR_NUMBER: '70', TASK_CHECKS_RUN_ID: '200', TASK_EXPECTED_HEAD_SHA: revision },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(readFileSync(outputs, 'utf8'), /proceed=true/);
  }
  const mutations = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(({ endpoint, method }) => endpoint.includes('/comments') && method !== 'GET');
  assert.deepEqual(mutations.map(item => item.method), ['POST', 'PATCH']);
  assert.match(JSON.parse(readFileSync(summary)).body, /Blocked.*[\s\S]*Missing passing results/);
});

test('repairs keep one automatic attempt across heads and require fresh manual evidence', () => {
  const history = [{ kind: 'summary', automatic_repair_used: true,
    repair_attempt: { cycle: 'automatic', input_sha: head, evidence: 'same' } }];
  assert.equal(repairBudget(history, { head: base }).allowed, false);
  assert.equal(repairBudget(history, { head, resetId: 'manual-123', evidence: 'same' }).allowed, false);
  assert.equal(repairBudget(history, { head, resetId: 'manual-123', evidence: 'new' }).automatic, false);
  const prior = [{ kind: 'summary', automatic_repair_used: true, repair_attempts: [
    { cycle: 'manual-123', input_sha: head, evidence: 'first' },
    { cycle: 'manual-124', input_sha: head, evidence: 'second' },
  ] }];
  assert.equal(repairBudget(prior, { head, resetId: 'manual-123', evidence: 'first' }).allowed, false);
  assert.equal(repairBudget(prior, { head, resetId: 'manual-125', evidence: 'first' }).allowed, false);
});

test('stale and already published candidates do not produce another push', () => {
  const pr = prForTest(head);
  const task = { repo, number: 70, head_sha: head, base_sha: base, default_branch: 'master', branch: 'change', mode: 'repair' };
  assert.ok(currentRevision(task, pr));
  assert.ok(!currentRevision(task, { ...pr, draft: true }));
  assert.ok(!currentRevision(task, prForTest(base)));
  assert.equal(publicationState(head, head, base), 'ready');
  assert.equal(publicationState(base, head, base), 'published');
  assert.equal(publicationState('c'.repeat(40), head, base), 'superseded');
  assert.ok(pushArguments(task, base).includes('--force-with-lease=refs/heads/change:' + head));
});

test('publisher requires exact successful checks even if model text declares a passing regression', () => {
  const candidate = { tree: head, run: 1, attempt: 1, files: ['src/component.ts'],
    result: { tests: [{ status: 'passed', command: 'regression' }] } };
  const digest = sha256('candidate');
  const receipt = { digest, tree: head, run: 1, attempt: 1,
    checks: requiredChecks(candidate.files).map(name => ({ name, exit: 0 })) };
  assert.equal(verificationValid(candidate, digest, receipt), true);
  assert.ok(!verificationValid(candidate, digest, null));
  assert.ok(!verificationValid(candidate, digest, { ...receipt, tree: base }));
  assert.ok(!verificationValid(candidate, digest, { ...receipt, attempt: 2 }));
  assert.ok(!verificationValid(candidate, digest, { ...receipt, checks: receipt.checks.slice(0, -1) }));
  assert.ok(!verificationValid(candidate, digest, { ...receipt,
    checks: receipt.checks.map(check => ({ ...check, exit: check.name === 'unit tests' ? 1 : 0 })) }));
});

test('materialization reconstructs the tested tree from staged bytes and rejects changed content', t => {
  const root = mkdtempSync(join(tmpdir(), 'verified-tree-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'temporary');
  const workspace = join(work, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  writeFileSync(join(root, 'README.md'), 'Before\n');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(workspace, 'src'));
  writeFileSync(join(root, 'src/feature.spec.ts'), 'test();\n');
  git(['add', 'README.md', 'src/feature.spec.ts']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Base']);
  const head = git(['rev-parse', 'HEAD']);
  writeFileSync(join(workspace, 'README.md'), 'After\n');
  const data = { ...captureCandidate(head, { root, work }), run: 1, attempt: 1, task: { head_sha: head } };
  const file = join(work, 'candidate.json');
  const serialized = JSON.stringify(data);
  const digest = sha256(serialized);
  writeFileSync(file, serialized);
  const candidate = readCandidate(file, digest, { run: 1, attempt: 1 });
  const options = { root, workspace, index: join(work, 'verify.index') };
  assert.equal(restoreCandidate(candidate, options)(['write-tree']).trim(), candidate.tree);
  assert.deepEqual(candidate.regressionFiles, [], 'a deleted test is not regression coverage');
  writeFileSync(join(workspace, 'src/feature.spec.ts'), 'testUpdatedBehavior();\n');
  assert.deepEqual(captureCandidate(head, { root, work }).regressionFiles, ['src/feature.spec.ts']);
  assert.throws(() => restoreCandidate({ ...candidate, tree: base }, options), /differs/);
  assert.throws(() => readCandidate(file, digest, { run: 3, attempt: 1 }), /another workflow/);
  writeFileSync(file, serialized + '\n');
  assert.throws(() => readCandidate(file, digest, { run: 1, attempt: 1 }), /digest/);
});

test('runner confirms a changed regression test actually executed', () => {
  const [, unitArgs, unitResult] = regressionChecks(['src/app/app.component.spec.ts'])[0];
  const [, browserArgs, browserResult] = regressionChecks(['e2e/app.spec.ts'])[0];
  assert.ok(unitArgs.includes('--include=src/app/app.component.spec.ts'));
  assert.equal(browserArgs.at(-1), '(?:^|/)e2e/app\\.spec\\.ts$');
  const focused = regressionChecks(['src/a.spec.ts', 'src/b.spec.ts', 'e2e/app.spec.ts']);
  assert.deepEqual(focused.map(([name]) => name),
    ['unit regression src/a.spec.ts', 'unit regression src/b.spec.ts', 'browser regression e2e/app.spec.ts']);
  assert.equal(focused[0][1].includes('--include=src/b.spec.ts'), false);
  assert.ok(unitResult.test('TOTAL: 3 SUCCESS'));
  assert.ok(browserResult.test('  4 passed (10.3s)'));
  assert.ok(!unitResult.test('TOTAL: 0 SUCCESS'));
  assert.ok(!browserResult.test('  0 passed'));
  assert.ok(!regressionExecuted('TOTAL: 2 SUCCESS (skipped 1)', unitResult));
  assert.ok(!regressionExecuted('1 skipped\n4 passed', browserResult));
});

test('timestamps and run URLs do not renew the same repair evidence', () => {
  const first = 'Validate app\tRun unit tests\t2026-11-29T01:00:00.142Z Expected LinkedIn (31 ms) https://github.com/owner/app/actions/runs/123';
  const rerun = 'Validate app\tRun unit tests\t2026-11-29T01:20:30.391Z Expected LinkedIn (44 ms) https://github.com/owner/app/actions/runs/124';
  assert.deepEqual(normalizeFailureLog(first), normalizeFailureLog(rerun));
  assert.notDeepEqual(normalizeFailureLog(first), normalizeFailureLog(rerun.replace('LinkedIn', 'GitHub')));
});

function healthFixture() {
  const args = process.argv.slice(2);
  if (args.includes('--version')) {
    console.log('codex-cli 0.169.0');
    return;
  }
  const options = args.join(' ');
  const login = process.env.CODEX_HOME;
  if (!args.includes('--ignore-user-config') || !args.includes('--skip-git-repo-check') || !options.includes('forced_login_method="chatgpt"') ||
      !options.includes(JSON.stringify(login) + '="deny"') || process.env.GH_TOKEN) process.exit(2);
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'item.completed',
    item: { type: 'agent_message', text: 'OK' } })));
}

test('subscription health checks use the isolated read-only profile', t => {
  const dir = mkdtempSync(join(tmpdir(), 'login-health-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, 'codex');
  writeFileSync(stub, '#!' + process.execPath + '\n(' + healthFixture.toString() + ')();\n', { mode: 0o755 });
  const run = spawnSync(process.execPath, [new URL('./execution.mjs', import.meta.url).pathname, 'check-login'], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, CODEX_WORK: join(dir, 'work'),
      CODEX_HOME: join(dir, 'login'), GH_TOKEN: 'fixture-token' }, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Subscription check passed/);
});

test('an expired setup blocker permits a manual replacement only', () => {
  const state = [{ kind: 'summary', automatic_repair_used: true,
    repair_attempts: [{ run_id: 123, cycle: 'automatic', input_sha: head, evidence: 'same' }],
    repair_verification: { run_id: 123, blocked_at: '2000-01-01T00:00:00Z' } }];
  assert.equal(repairBudget(state, { head, evidence: 'same' }).allowed, false);
  assert.equal(repairBudget(state, { head, evidence: 'same', resetId: 'manual-124' }).allowed, true);
  assert.equal(repairBudget([{ ...state[0], repair_verification: { run_id: 122, blocked_at: '2000-01-01T00:00:00Z' } }],
    { head, evidence: 'same', resetId: 'manual-124' }).allowed, false);
});

test('incomplete reviews pause until evidence changes for the same revision', () => {
  const prior = { inputs: 'same revision', status: 'incomplete', retry_key: 'first evidence' };
  assert.equal(reviewReusable(prior, 'same revision', 'first evidence'), true);
  assert.equal(reviewReusable(prior, 'same revision', 'new evidence'), false);
  assert.equal(reviewReusable(prior, 'different revision', 'first evidence'), false);
  assert.equal(reviewReusable({ ...prior, status: 'complete' }, 'same revision', 'rerun'), true);
});

test('interrupted publication recovers only its recorded commit and verified tree', () => {
  const published = { status: 'publishing', output_sha: head,
    publication: { title: 'Verified update', description: 'Evidence', tree: base } };
  const branch = { commit: { sha: head, commit: { tree: { sha: base } } } };
  assert.equal(recoverablePublication(published, branch), true);
  assert.equal(recoverablePublication({ ...published, status: 'complete' }, branch), false);
  assert.equal(recoverablePublication({ ...published, output_sha: base }, branch), false);
  assert.equal(recoverablePublication({ ...published, publication: { ...published.publication, tree: head } }, branch), false);
  assert.equal(recoverablePublication({ ...published, publication: null }, branch), false);
  assert.equal(recoverablePublication(published, undefined), false);
});

test('repair publication requires passing integration on its recorded base', () => {
  const candidate = { tree: head, run: 1, attempt: 1, files: ['README.md'],
    task: { mode: 'repair', base_sha: base } };
  const digest = sha256('repair fixture');
  const checks = [{ name: 'whitespace', exit: 0 }];
  const receipt = { digest, tree: head, run: 1, attempt: 1, checks };
  assert.equal(verificationValid(candidate, digest, receipt), false);
  const integration = { base, tree: 'c'.repeat(40), files: ['README.md'], checks };
  assert.equal(verificationValid(candidate, digest, { ...receipt, integration }), true);
  assert.equal(verificationValid(candidate, digest, { ...receipt, integration: { ...integration, files: ['src/app.ts'] } }), false);
  assert.equal(verificationValid(candidate, digest, { ...receipt, integration: { ...integration, base: head } }), false);
  assert.equal(verificationValid(candidate, digest, { ...receipt, integration: { ...integration,
    checks: [{ name: 'whitespace', exit: 1 }] } }), false);
});

test('repair merge verification includes changes already on the base branch', t => {
  const work = mkdtempSync(join(tmpdir(), 'repair-merge-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (args, options = {}) => execFileSync('git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { ...options, cwd: work, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  git(['init', '-q']);
  writeFileSync(join(work, 'README.md'), 'before\n');
  git(['add', 'README.md']);
  git(['commit', '-qm', 'Common source']);
  const parent = git(['rev-parse', 'HEAD']).trim();
  writeFileSync(join(work, 'base.md'), 'already on base\n');
  git(['add', 'base.md']);
  git(['commit', '-qm', 'Advance base']);
  const advanced = git(['rev-parse', 'HEAD']).trim();
  git(['checkout', '-q', '--detach', parent]);
  writeFileSync(join(work, 'README.md'), 'with repair\n');
  git(['add', 'README.md']);
  const tree = git(['write-tree']).trim();
  const integration = repairMergeTree({ tree, task: { base_sha: advanced, head_sha: parent } }, git);
  assert.notEqual(integration, tree);
  assert.equal(git(['show', integration + ':README.md']), 'with repair\n');
  assert.equal(git(['show', integration + ':base.md']), 'already on base\n');
});

test('instruction overrides receive automation validation wherever they are defined', () => {
  for (const filename of ['AGENTS.md', 'AGENTS.override.md', 'docs/AGENTS.override.md']) {
    assert.ok(automationChanged([{ filename }]));
    assert.equal(documentationOnly([{ filename }], 1), false);
  }
});

test('app dependencies and build inputs require regression coverage', () => {
  assert.ok(appChangeRequiresRegression(['package-lock.json']));
  assert.ok(appChangeRequiresRegression(['src/app/app.component.ts']));
  assert.ok(!appChangeRequiresRegression(['README.md', 'src/app/app.component.spec.ts']));
});

test('deployment retries preserve the publication for other attempts', () => {
  const first = { kind: 'deployment', source_run: 50, source_attempt: 1, status: 'complete' };
  const second = { kind: 'deployment', source_run: 50, source_attempt: 2, status: 'publishing' };
  const history = [first, second, { kind: 'issue', source_run: 50, source_attempt: 2 }];
  assert.deepEqual(issuePublicationHistory({ mode: 'deployment', target: 50, source_attempt: 1 }, history), [first]);
  assert.deepEqual(issuePublicationHistory({ mode: 'deployment', target: 50, source_attempt: 2 }, history), [second]);
});

test('edited linked requirements invalidate a review on an unchanged commit', () => {
  const pr = prForTest(head);
  const issue = { number: 5, title: 'Behavior', body: 'First requirement' };
  const snapshot = reviewRequirements(pr, [issue]);
  assert.notEqual(snapshot, reviewRequirements(pr, [{ ...issue, body: 'Additional requirement' }]));
  assert.notEqual(snapshot, reviewRequirements(pr, []));
  assert.notEqual(snapshot, reviewRequirements({ ...pr, body: 'Additional scope' }, [issue]));
});

test('an outdated finding key cannot discard a new finding on another path', () => {
  const previous = { key: 'a'.repeat(20), path: '.github/tasks.mjs' };
  const result = canonicalFindings([{ title: 'Current defect', path: '.github/evidence.mjs',
    priority: 'P2', previous_key: previous.key }], [previous]);
  assert.equal(result.length, 1);
  assert.notEqual(result[0].key, previous.key);
  assert.equal(result[0].previous_key, null);
  assert.equal(result[0].priority, 'P2');
  assert.equal(canonicalFindings([{ title: 'Same defect', path: previous.path, previous_key: previous.key }],
    [previous])[0].key, previous.key);
});

test('a requirements edit renews review once for the current commit', () => {
  const pr = prForTest(head);
  const review = { status: 'complete', head_sha: head, base_sha: base, requirements_snapshot: 'before' };
  assert.equal(needsUpdatedReview(pr, { review }, 'after'), true);
  assert.equal(needsUpdatedReview(pr, { review }, 'before'), false);
  assert.equal(needsUpdatedReview(pr, { review, pending_requirements: 'after' }, 'after'), false);
  assert.equal(needsUpdatedReview(prForTest(base), { review }, 'after'), false);
});

test('a claimed fixed application finding requires regression coverage on a prose-only patch', () => {
  assert.ok(repairRequiresRegression(['README.md'], [{ path: 'src/app/app.component.ts' }], 'review'));
  assert.ok(!repairRequiresRegression(['README.md'], [{ path: 'README.md' }], 'review'));
});
