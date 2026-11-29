import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { ROOT, WORK, cleanEnvironment, command, json, output, redactor, repository, save, sha, sha256, validateChanges } from './lib.mjs';
import { documentationPath } from './validation.mjs';

const image = 'docker.io/library/node:24-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623';
const applicationChecks = [
  ['dependencies', ['npm', 'ci']],
  ['browser setup', ['npx', 'playwright', 'install', '--with-deps', '--no-shell', 'chromium']],
  ['production build', ['npm', 'run', 'build', '--', '--configuration=production']],
  ['unit tests', ['npm', 'run', 'test:ci']],
  ['browser tests', ['npm', 'run', 'e2e']],
];

export function regressionChecks(files = []) {
  return files.map(file => file.startsWith('src/') ?
    ['unit regression ' + file, ['npm', 'run', 'test:ci', '--', '--include=' + file], /TOTAL:\s*[1-9]\d* SUCCESS/i] :
    ['browser regression ' + file, ['npm', 'run', 'e2e', '--', file], /\b[1-9]\d* passed\b/i]);
}

export function regressionExecuted(output, expected) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  const skipped = /\b(?:(?:skipped|pending)\s+[1-9]\d*|[1-9]\d*\s+(?:skipped|pending))\b/i;
  return expected.test(text) && !skipped.test(text);
}

export function requiredChecks(files, regressions) {
  return files.every(documentationPath) ? ['whitespace'] :
    ['whitespace', ...[...applicationChecks, ...regressionChecks(regressions)].map(([name]) => name)];
}

export function indexGit(root, workspace, index) {
  const env = cleanEnvironment({
    GIT_INDEX_FILE: index, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'github-actions[bot]',
    GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'github-actions[bot]',
    GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
  });
  return (args, options = {}) => command('git', [
    '--git-dir', path.join(root, '.git'), '--work-tree', workspace,
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
    ...args,
  ], { cwd: workspace, env, ...options });
}

function checkedPatch(git, head) {
  const raw = git(['diff', '--cached', '--raw', '--no-renames', '-z', head]).split('\0');
  const entries = [];
  for (let i = 0; i < raw.length && raw[i]; i += 2) {
    const [, mode, , , change] = raw[i].split(' ');
    entries.push({ mode, change, file: raw[i + 1] });
  }
  validateChanges(entries);
  if (!entries.length) throw new Error('The proposed change is empty');
  if (entries.some(({ file }) => file === 'package.json')) {
    const before = JSON.parse(git(['show', head + ':package.json']));
    const after = JSON.parse(git(['show', ':package.json']));
    if (JSON.stringify(before.scripts) !== JSON.stringify(after.scripts)) throw new Error('Package script changes require maintainer handling');
  }
  const patch = git(['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', head]);
  if (Buffer.byteLength(patch) > 1024 * 1024) throw new Error('Patch exceeds 1 MiB limit');
  if (redactor()(patch) !== patch) throw new Error('Potential credential material found in patch');
  const regressionFiles = entries.filter(({ file, change }) => ['A', 'M'].includes(change) &&
    /^(?:src\/.+\.spec\.ts|e2e\/.+\.(?:spec|test)\.[cm]?[jt]sx?)$/.test(file)).map(({ file }) => file);
  return { tree: sha(git(['write-tree']).trim()), patch, files: entries.map(({ file }) => file), regressionFiles };
}

export function captureCandidate(head, { root = ROOT, work = WORK } = {}) {
  const git = indexGit(root, path.join(work, 'workspace'), path.join(work, 'capture.index'));
  git(['read-tree', sha(head)]);
  git(['add', '--all', '--', '.', ':!.git']);
  return checkedPatch(git, head);
}

export function restoreCandidate(candidate, {
  root = ROOT, workspace = path.join(WORK, 'verify-workspace'), index = path.join(WORK, 'verify.index'),
} = {}) {
  mkdirSync(workspace, { recursive: true });
  const git = indexGit(root, workspace, index);
  git(['read-tree', sha(candidate.task.head_sha)]);
  git(['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], { input: candidate.patch });
  const { tree, files, regressionFiles } = checkedPatch(git, candidate.task.head_sha);
  if (tree !== candidate.tree || JSON.stringify(files) !== JSON.stringify(candidate.files) ||
      JSON.stringify(regressionFiles) !== JSON.stringify(candidate.regressionFiles)) {
    throw new Error('The materialized candidate differs from the recorded tree or scope');
  }
  return git;
}

export function readCandidate(file, digest, { run = process.env.GITHUB_RUN_ID, attempt = process.env.CANDIDATE_ATTEMPT || process.env.GITHUB_RUN_ATTEMPT } = {}) {
  if (!/^[a-f0-9]{64}$/.test(digest || '')) throw new Error('Candidate digest is missing or invalid');
  const data = readFileSync(file);
  if (sha256(data) !== digest) throw new Error('Candidate contents do not match the staged digest');
  const candidate = JSON.parse(data);
  if (String(candidate.run) !== String(run) || String(candidate.attempt) !== String(attempt)) {
    throw new Error('Candidate belongs to another workflow run or attempt');
  }
  sha(candidate.tree);
  sha(candidate.task.head_sha);
  if (!candidate.files?.length || typeof candidate.patch !== 'string' || Buffer.byteLength(candidate.patch) > 1024 * 1024) {
    throw new Error('Candidate has an invalid patch or scope');
  }
  return candidate;
}

function checksPass(checks, required) {
  return Array.isArray(checks) && JSON.stringify(checks.map(check => check.name)) === JSON.stringify(required) &&
    checks.every(check => check.exit === 0);
}

export function verificationValid(candidate, digest, receipt) {
  const required = requiredChecks(candidate.files, candidate.regressionFiles);
  return receipt?.digest === digest && receipt.tree === candidate.tree &&
    receipt.run === candidate.run && receipt.attempt === candidate.attempt &&
    checksPass(receipt.checks, required) && (candidate.task?.mode !== 'repair' ||
      (receipt.integration?.base === candidate.task.base_sha && /^[a-f0-9]{40}$/.test(receipt.integration?.tree) &&
        Array.isArray(receipt.integration.files) &&
        checksPass(receipt.integration.checks, requiredChecks(receipt.integration.files, candidate.regressionFiles))));
}

function runChecks(candidate, workspace, git, { trustedReview = false } = {}) {
  const checks = [];
  const check = (name, run) => {
    let exit = 0;
    try { run(); } catch (error) {
      console.error('Check failed: ' + name + ' (' + error.message + ')');
      exit = Number.isSafeInteger(error.exit) ? error.exit : 1;
    }
    checks.push({ name, exit });
    return exit === 0;
  };
  if (!check('whitespace', () => git(['diff', '--cached', '--check', candidate.task.head_sha]))) return checks;
  if (!trustedReview && requiredChecks(candidate.files, candidate.regressionFiles).length === 1) return checks;
  git(['checkout-index', '--all', '--force', '--prefix=' + workspace + '/']);
  const docker = (args, timeout) => {
    const invocation = spawnSync('docker', args, {
      env: cleanEnvironment(), encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024,
    });
    // Candidate output is data. Prefix lines so they cannot become workflow commands.
    for (const line of ((invocation.stdout || '') + '\n' + (invocation.stderr || '')).trim().split(/\r?\n/).slice(-80)) {
      if (line) console.log('  | ' + line.replace(/[\x00-\x1f\x7f]/g, ''));
    }
    if (invocation.status !== 0 || invocation.error) {
      throw Object.assign(new Error('container exited ' + (invocation.status ?? 'without a result')), { exit: invocation.status ?? 1 });
    }
    return invocation.stdout.trim();
  };
  if (trustedReview && !check('accepted workflow checks', () => command('ruby',
    [path.join(ROOT, '.github/scripts/tasks/workflow-checks.rb')], { cwd: workspace, env: cleanEnvironment() }))) return checks;
  // Only the materialized tracked inputs are mounted from the host. Generated
  // files (node_modules, build, cache and test output) live in the container.
  const mounts = readdirSync(workspace, { withFileTypes: true }).flatMap(entry => {
    if (entry.isSymbolicLink() || entry.name.includes(',')) throw new Error('Unsupported verification input path');
    return ['--mount', 'type=bind,source=' + path.join(workspace, entry.name) +
      ',target=/candidate/' + entry.name + ',readonly'];
  });
  const testDirectory = '.github/scripts/tasks';
  const acceptedTests = path.join(ROOT, testDirectory);
  if (trustedReview) {
    mounts.push('--mount', 'type=bind,source=' + acceptedTests + ',target=/accepted-tests,readonly');
  }
  const container = docker(['create', '--security-opt=no-new-privileges', '--pids-limit=2048',
    ...mounts, '--workdir', '/candidate', '--env', 'CI=true', '--env', 'PUPPETEER_SKIP_DOWNLOAD=true',
    image, 'sleep', 'infinity'], 180000);
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Could not identify the test container');
  try {
    docker(['start', container], 30000);
    if (trustedReview) {
      const copied = '/verification/.github/scripts/tasks';
      const accepted = readdirSync(acceptedTests).filter(file => file.endsWith('.test.mjs'));
      if (!check('accepted automation tests', () => {
        if (!accepted.length) throw new Error('The accepted checkout has no automation tests');
        docker(['exec', container, 'mkdir', '-p', copied], 30000);
        docker(['exec', container, 'cp', '-R', '/candidate/' + testDirectory + '/.', copied], 30000);
        for (const file of accepted) {
          docker(['exec', container, 'cp', '--remove-destination', '/accepted-tests/' + file, copied + '/' + file], 30000);
        }
        docker(['exec', container, 'node', '/accepted-tests/verify-test-results.mjs', '/accepted-tests', copied], 300000);
      })) return checks;
      if (!check('candidate automation tests', () =>
        docker(['exec', container, 'bash', '-ec', 'node --test .github/scripts/tasks/*.test.mjs'], 300000))) return checks;
    }
    const appChecks = requiredChecks(candidate.files, candidate.regressionFiles).length > 1 ?
      [...applicationChecks, ...regressionChecks(candidate.regressionFiles)] : [];
    for (const [name, args, expected] of appChecks) {
      if (!check(name, () => {
        // The browser suite uses Python to serve the built app.
        if (name === 'browser setup') {
          docker(['exec', container, 'bash', '-ec', 'command -v python3 >/dev/null || (apt-get update && apt-get install -y python3)'], 180000);
        }
        const output = docker(['exec', container, ...args], 300000);
        if (expected && !regressionExecuted(output, expected)) {
          throw new Error('The selected regression suite did not execute a passing test');
        }
      })) break;
    }
  } finally {
    docker(['rm', '-f', container], 30000);
  }
  return checks;
}

function verifyReviewInputs() {
  const taskFile = path.join(WORK, 'task.json');
  const task = json(taskFile);
  if (task.mode !== 'review' || task.trusted_check !== true || task.repo !== repository(process.env.GITHUB_REPOSITORY)) {
    throw new Error('There is no prepared workflow review requiring accepted checks');
  }
  const repo = repository(task.repo);
  command('git', ['fetch', '--no-tags', 'https://github.com/' + repo + '.git',
    'refs/pull/' + task.number + '/merge'], { cwd: ROOT, env: cleanEnvironment(), timeout: 120000 });
  const [merge, base, head] = command('git', ['rev-list', '--parents', '-n', '1', 'FETCH_HEAD'],
    { cwd: ROOT, env: cleanEnvironment() }).trim().split(' ');
  if (head !== task.head_sha || base !== task.base_sha) throw new Error('The PR changed before accepted validation');
  const workspace = path.join(WORK, 'review-verification');
  mkdirSync(workspace, { recursive: true });
  const git = indexGit(ROOT, workspace, path.join(WORK, 'review-verification.index'));
  git(['read-tree', sha(merge)]);
  const files = task.files.map(file => file.filename);
  const checks = runChecks({ task: { head_sha: base }, files }, workspace, git, { trustedReview: true });
  const required = ['whitespace', 'accepted workflow checks', 'accepted automation tests',
    'candidate automation tests', ...requiredChecks(files).slice(1)];
  const result = { pr: task.number, head, base, merge, checks };
  save(path.join(WORK, 'trusted-review.json'), result);
  if (!checksPass(checks, required)) {
    throw new Error('Accepted workflow validation did not pass on the current PR merge tree');
  }
  task.machine_checks = checks.map(check => check.name);
  task.context.ci.accepted_validation = result;
  save(taskFile, task);
}

export function repairMergeTree(candidate, git) {
  const base = sha(candidate.task.base_sha);
  const head = sha(git(['-c', 'commit.gpgsign=false', 'commit-tree', candidate.tree,
    '-p', candidate.task.head_sha], { input: 'Verify repair integration\n' }).trim());
  return sha(git(['merge-tree', '--write-tree', base, head]).trim());
}

function verifyRepairIntegration(candidate, git, branchChecks) {
  const tree = repairMergeTree(candidate, git);
  const base = candidate.task.base_sha;
  const files = git(['diff', '--name-only', '-z', base, tree]).split('\0').filter(Boolean);
  if (tree === candidate.tree && checksPass(branchChecks, requiredChecks(files, candidate.regressionFiles))) {
    return { base, tree, files, checks: branchChecks };
  }
  const workspace = path.join(WORK, 'verify-integration');
  mkdirSync(workspace, { recursive: true });
  const merged = indexGit(ROOT, workspace, path.join(WORK, 'verify-integration.index'));
  merged(['read-tree', tree]);
  const checks = runChecks({ ...candidate, files, task: { ...candidate.task, head_sha: base } }, workspace, merged);
  return { base, tree, files, checks };
}

async function main() {
  if (process.argv[2] === 'review') return verifyReviewInputs();
  const digest = process.env.CANDIDATE_DIGEST;
  const candidate = readCandidate(path.join(WORK, 'candidate.json'), digest);
  const repo = repository(process.env.GITHUB_REPOSITORY);
  if (candidate.task.repo !== repo) throw new Error('Candidate belongs to another repository');
  const source = candidate.task.mode === 'repair' ? [candidate.task.head_sha, sha(candidate.task.base_sha)] :
    candidate.task.head_sha !== process.env.GITHUB_SHA ? [candidate.task.head_sha] : [];
  if (source.length) {
    command('git', ['fetch', '--no-tags', 'https://github.com/' + repo + '.git', ...source], {
      cwd: ROOT, env: cleanEnvironment(), timeout: 120000,
    });
  }
  const workspace = path.join(WORK, 'verify-workspace');
  const git = restoreCandidate(candidate, { workspace });
  const checks = runChecks(candidate, workspace, git);
  const required = requiredChecks(candidate.files, candidate.regressionFiles);
  const receipt = { digest, tree: candidate.tree, run: candidate.run, attempt: candidate.attempt, checks };
  if (candidate.task.mode === 'repair' && checksPass(checks, required)) {
    receipt.integration = verifyRepairIntegration(candidate, git, checks);
  }
  output('receipt', JSON.stringify(receipt));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const report = (title, names, checkResults) => title + '\n\n' + names.map(name => {
      const result = checkResults.find(check => check.name === name);
      return '- ' + name + ' — ' + (result ? 'exit ' + result.exit : 'not run');
    }).join('\n') + '\n';
    const branch = report('Tree: `' + receipt.tree + '`', required, checks);
    const integration = receipt.integration ?
      '\n' + report('Merged with base `' + receipt.integration.base + '` as tree `' + receipt.integration.tree + '`',
        requiredChecks(receipt.integration.files, candidate.regressionFiles), receipt.integration.checks) : '';
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Candidate verification\n\n' + branch + integration);
  }
  if (!verificationValid(candidate, digest, receipt)) throw new Error('Required candidate checks did not pass');
}

if (process.argv[1] === import.meta.filename) main().catch(error => {
  if (process.argv[2] === 'review') save(path.join(WORK, 'artifacts/error.json'), { message: error.message });
  console.error(error.message);
  process.exitCode = 1;
});
