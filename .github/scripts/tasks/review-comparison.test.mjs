import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { retainReviewComparison } from './review-comparison.mjs';

test('all pages reconstruct a Git comparison larger than the command buffer', async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'review-comparison-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', workspace, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
  { maxBuffer: 16 * 1024 * 1024 });
  git('init', '-q');
  writeFileSync(path.join(workspace, 'text.txt'), 'before\n');
  writeFileSync(path.join(workspace, 'image.bin'), Buffer.from([0, 1, 2]));
  writeFileSync(path.join(workspace, 'encoded.txt'), Buffer.from([0xe9, 0x0a]));
  git('add', '.');
  git('commit', '-qm', 'Base');
  git('update-ref', 'refs/review/base', 'HEAD');
  writeFileSync(path.join(workspace, 'text.txt'), 'review 🧪'.repeat(800000) + '\n');
  writeFileSync(path.join(workspace, 'image.bin'), Buffer.from([0, 1, 3]));
  writeFileSync(path.join(workspace, 'encoded.txt'), Buffer.from([0xe0, 0x0a]));
  git('add', '.');
  git('commit', '-qm', 'Candidate');
  const { directory, count } = await retainReviewComparison(workspace, path.join(workspace, 'pages'), process.env);
  const files = readdirSync(directory).sort();
  assert.equal(files.length, count);
  const pages = files.map(file => readFileSync(path.join(directory, file)));
  assert.ok(pages.every(page => page.length <= 6000));
  const diff = Buffer.concat(pages);
  assert.ok(diff.length > 8 * 1024 * 1024);
  assert.match(diff.toString('utf8'), /Binary files .* differ/);
  assert.ok(diff.includes(Buffer.from([0x2b, 0xe0, 0x0a])));
  assert.deepEqual(diff, git('diff', '--no-ext-diff', '--no-textconv', '--full-index', 'refs/review/base', 'HEAD', '--'));
});
