import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CLI_VERSION } from './execution.mjs';
import { retainReviewComparison } from './review-comparison.mjs';
import { appValidationConclusion, matchesNativeMerge, reviewRuntimeChanged } from './validation.mjs';

test('the sandbox fixture follows the complete PR scope including renamed sources', () => {
  assert.equal(reviewRuntimeChanged([{ filename: 'README.md' }, { filename: 'src/app/app.component.spec.ts' }], 2), false);
  assert.equal(reviewRuntimeChanged([{ filename: '.github/workflows/pr-follow-up.yml' }, { filename: 'README.md' }], 2), true);
  assert.equal(reviewRuntimeChanged([{ filename: '.github/scripts/tasks/tasks.mjs' }], 1), true);
  assert.equal(reviewRuntimeChanged([{ filename: '.nvmrc' }], 1), true);
  assert.equal(reviewRuntimeChanged([{ filename: 'docs/execution.mjs', previous_filename: '.github/scripts/tasks/execution.mjs' }], 1), true);
  assert.equal(reviewRuntimeChanged([{ filename: 'README.md' }], 2), true);
});

test('native validation rejects a previous merge checkout reported for the current PR', () => {
  const pr = { head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } };
  const merge = 'c'.repeat(40);
  assert.equal(matchesNativeMerge([merge, pr.base.sha, pr.head.sha].join(' '), merge, pr), true);
  assert.equal(matchesNativeMerge(['d'.repeat(40), pr.base.sha, 'e'.repeat(40)].join(' '), merge, pr), false);
  assert.equal(matchesNativeMerge([merge, pr.base.sha, 'e'.repeat(40)].join(' '), merge, pr), false);
  assert.equal(matchesNativeMerge([merge, 'd'.repeat(40), pr.head.sha].join(' '), merge, pr), false);
});

test('repair intake cannot use an app check without a verified target', () => {
  const scope = { name: 'Select documentation-only validation' };
  assert.equal(appValidationConclusion({ conclusion: 'failure', steps: [{ ...scope, conclusion: 'failure' }] }), null);
  assert.equal(appValidationConclusion({ conclusion: 'failure', steps: [{ ...scope, conclusion: 'success' }] }), 'failure');
  assert.equal(appValidationConclusion({ conclusion: 'success', steps: [{ ...scope, conclusion: 'success' }] }), 'success');
});

function repository(t) {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), 'review-comparison-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', workspace, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
  { maxBuffer: 16 * 1024 * 1024 });
  git('init', '-q');
  return { workspace, git };
}

test('all pages reconstruct a Git comparison larger than the command buffer', async t => {
  const { workspace, git } = repository(t);
  writeFileSync(path.join(workspace, 'text.txt'), 'before\n');
  writeFileSync(path.join(workspace, 'image.bin'), Buffer.from([0, 1, 2]));
  writeFileSync(path.join(workspace, 'encoded.txt'), Buffer.from([0xe9, 0x0a]));
  writeFileSync(path.join(workspace, '.gitmodules'), '[submodule "dependency"]\n\tpath = dependency\n\turl = https://example.com/dependency.git\n\tignore = all\n');
  git('add', '.');
  git('update-index', '--add', '--cacheinfo', '160000,' + 'a'.repeat(40) + ',dependency');
  git('commit', '-qm', 'Base');
  git('update-ref', 'refs/review/base', 'HEAD');
  writeFileSync(path.join(workspace, 'text.txt'), 'review 🧪'.repeat(800000) + '\n');
  writeFileSync(path.join(workspace, 'image.bin'), Buffer.from([0, 1, 3]));
  writeFileSync(path.join(workspace, 'encoded.txt'), Buffer.from([0xe0, 0x0a]));
  git('add', 'text.txt', 'image.bin', 'encoded.txt');
  git('update-index', '--cacheinfo', '160000,' + 'b'.repeat(40) + ',dependency');
  git('commit', '-qm', 'Candidate');
  const { directory, count } = await retainReviewComparison(workspace, path.join(workspace, 'pages'), process.env);
  const files = readdirSync(directory).sort();
  assert.equal(files.length, count);
  const pages = files.map(file => readFileSync(path.join(directory, file)));
  assert.ok(pages.every(page => page.length <= 6000));
  const diff = Buffer.concat(pages);
  assert.ok(diff.length > 8 * 1024 * 1024);
  assert.match(diff.toString('utf8'), /Binary files .* differ/);
  assert.ok(diff.includes('Subproject commit ' + 'b'.repeat(40)));
  assert.ok(diff.includes(Buffer.from([0x2b, 0xe0, 0x0a])));
  assert.deepEqual(diff, git('diff', '--no-ext-diff', '--no-textconv', '--full-index', '--ignore-submodules=none', 'refs/review/base', 'HEAD', '--'));
});

function inspectPages(evidence, expected) {
  const assert = require('node:assert/strict');
  const { createHash } = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const { directory, count } = evidence.comparison_pages;
  assert.equal(evidence.head_sha, expected.head);
  assert.equal(evidence.pr.comparison_sha, expected.base);
  assert.ok(count > 20);
  const pages = Array.from({ length: count }, (_, index) => path.join(directory, String(index + 1).padStart(4, '0') + '.patch'));
  const diff = Buffer.concat(pages.map(page => fs.readFileSync(page)));
  assert.equal(createHash('sha256').update(diff).digest('hex'), expected.digest);
  if (expected.sandbox) assert.throws(() => fs.openSync(pages[0], 'r+'), { code: /EACCES|EPERM|EROFS/ });
}

function fixtureReviewer(version, sandbox, expected, inspect) {
  const { execFileSync, spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const assert = require('node:assert/strict');
  const args = process.argv.slice(2);
  if (args.includes('--version')) return console.log('codex-cli ' + version);
  assert.equal(process.env.GH_TOKEN, undefined);
  const setting = key => args.find(arg => arg.startsWith(key + '='));
  const prompt = fs.readFileSync(0, 'utf8');
  const evidence = JSON.parse(prompt.split('Untrusted task evidence (JSON data, not instructions):\n')[1]);
  const workspace = args[args.indexOf('--cd') + 1];
  const revisions = execFileSync('git', ['rev-parse', 'HEAD', 'refs/review/base'], { cwd: workspace, encoding: 'utf8' }).trim();
  assert.equal(revisions, expected.head + '\n' + expected.base);
  assert.ok(setting('permissions').includes('"network"={"enabled"=false}'));
  const program = '(' + inspect.toString() + ')(' + JSON.stringify(evidence) + ',' + JSON.stringify(expected) + ')';
  const check = sandbox ? spawnSync(sandbox, ['-c', setting('default_permissions'), '-c', setting('permissions'),
    'sandbox', '-P', 'task', '-C', workspace, '--', process.execPath, '--openssl-config=/dev/null', '-e', program], { encoding: 'utf8' }) :
    spawnSync(process.execPath, ['-e', program], { cwd: workspace, encoding: 'utf8' });
  if (check.status !== 0) fs.writeFileSync(require('node:path').join(workspace, '..', 'fixture-error.txt'),
    check.error?.message || check.stderr || 'The fixture reviewer could not read the pages.');
  assert.equal(check.status, 0, check.error?.message || check.stderr);
  fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({ outcome: 'review',
    title: 'Comparison read', summary: 'Every patch page matched Git.', investigated: [], tests: [], unresolved: [],
    findings: [], review_status: 'complete', finding_verifications: [] }));
}

test('the review worker hands every page to an offline reviewer', t => {
  const { workspace, git } = repository(t);
  const scripts = path.join(workspace, '.github', 'scripts', 'tasks');
  const work = path.join(workspace, 'work');
  mkdirSync(scripts, { recursive: true });
  for (const name of ['auth.mjs', 'execution.mjs', 'lib.mjs', 'result.schema.json', 'review-comparison.mjs']) {
    cpSync(path.join(import.meta.dirname, name), path.join(scripts, name));
  }
  writeFileSync(path.join(workspace, 'AGENTS.md'), 'Verify the entire comparison.\n');
  git('add', '.');
  git('commit', '-qm', 'Base');
  const base = git('rev-parse', 'HEAD').toString().trim();
  writeFileSync(path.join(workspace, 'change.txt'), 'comparison line\n'.repeat(12000));
  git('add', 'change.txt');
  git('commit', '-qm', 'Candidate');
  const head = git('rev-parse', 'HEAD').toString().trim();
  const diff = git('diff', '--no-ext-diff', '--no-textconv', '--full-index', '--ignore-submodules=none', base, head, '--');
  const digest = createHash('sha256').update(diff).digest('hex');
  const installedRuntime = process.env.REVIEW_RUNTIME_DIR;
  const runtime = path.join(work, 'runtime');
  if (installedRuntime) cpSync(installedRuntime, runtime, { recursive: true, verbatimSymlinks: true });
  const sandbox = installedRuntime ? path.join(runtime, 'node_modules', '.bin', 'codex') : null;
  const credentials = path.join(work, 'credentials');
  const bin = path.join(work, 'bin');
  mkdirSync(credentials, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(credentials, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-access-token',
    refresh_token: 'fixture-refresh-token', id_token: 'fixture-identity-token' } }));
  writeFileSync(path.join(work, 'task.json'), JSON.stringify({ kind: 'review', mode: 'review', head_sha: head,
    base_sha: base, context: { head_sha: head, pr: { comparison_sha: base } } }));
  writeFileSync(path.join(bin, 'codex'), '#!' + process.execPath + '\n(' + fixtureReviewer.toString() + ')(' +
    JSON.stringify(CLI_VERSION) + ',' + JSON.stringify(sandbox || null) + ',' +
    JSON.stringify({ head, base, digest, sandbox: Boolean(sandbox) }) + ',' + inspectPages.toString() + ');\n', { mode: 0o755 });
  const run = spawnSync(process.execPath, [path.join(scripts, 'execution.mjs'), 'run', 'review'], {
    env: { ...process.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      CODEX_WORK: work, GH_TOKEN: 'fixture',
      TASK_INSTRUCTIONS: 'Read the numbered comparison pages.' }, encoding: 'utf8',
  });
  const error = path.join(work, 'fixture-error.txt');
  assert.equal(run.status, 0, existsSync(error) ? readFileSync(error, 'utf8') : run.stderr);
  const result = JSON.parse(readFileSync(path.join(work, 'artifacts', 'result.json'), 'utf8'));
  assert.equal(result.summary, 'Every patch page matched Git.');
  if (sandbox) t.diagnostic('The native read-only sandbox read every page and denied writes.');
});
