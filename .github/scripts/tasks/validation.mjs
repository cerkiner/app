import { readFileSync } from 'node:fs';
import { gh, pages, repository, integer, output, sha, command } from './lib.mjs';

const reviewRuntimePaths = new Set([
  '.nvmrc',
  '.github/scripts/tasks/auth.mjs', '.github/scripts/tasks/execution.mjs', '.github/scripts/tasks/lib.mjs',
  '.github/scripts/tasks/result.schema.json', '.github/scripts/tasks/review-comparison.mjs',
  '.github/scripts/tasks/review-comparison.test.mjs', '.github/scripts/tasks/tasks.mjs', '.github/scripts/tasks/validation.mjs',
  '.github/workflows/pr-checks.yml', '.github/workflows/pr-follow-up.yml',
]);

export function reviewRuntimeChanged(files, total) {
  return files.length !== total || files.some(({ filename, previous_filename }) =>
    reviewRuntimePaths.has(filename) || reviewRuntimePaths.has(previous_filename));
}

export function matchesNativeMerge(checkout, eventSha, pr) {
  const [merge, base, head] = checkout.trim().split(' ');
  return merge === eventSha && head === pr.head.sha && base === pr.base.sha;
}

export function appValidationConclusion(job) {
  return job.steps?.some(step => step.name === 'Select documentation-only validation' && step.conclusion === 'success') ?
    job.conclusion : null;
}

export function documentationPath(file) {
  return typeof file === 'string' && !/^src\//.test(file) &&
    !/(?:^|\/)AGENTS\.md$/i.test(file) && (/\.md$/i.test(file) || /^(?:docs\/|LICENSE$)/.test(file));
}
export function documentationOnly(files, total) {
  return files.length > 0 && files.length === total && files.every(file =>
    documentationPath(file.filename) && (!file.previous_filename || documentationPath(file.previous_filename)));
}
if (process.argv[1] === import.meta.filename) {
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = repository(process.env.GITHUB_REPOSITORY);
  const number = integer(payload.pull_request?.number || process.env.PR_NUMBER);
  const pr = gh(`repos/${repo}/pulls/${number}`);
  if (pr.head.sha !== sha(process.env.EXPECTED_SHA)) throw new Error('The PR revision changed before validation');
  if (payload.pull_request && !matchesNativeMerge(command('git', ['rev-list', '--parents', '-n', '1', 'HEAD']), process.env.GITHUB_SHA, pr)) {
    throw new Error('The native merge checkout does not match the current PR head and base.');
  }
  if (!payload.pull_request && process.env.GITHUB_SHA !== pr.head.sha) throw new Error('Manual validation must run on the exact PR branch revision');
  const files = pages(`repos/${repo}/pulls/${number}/files?per_page=100`);
  output('documentation_only', String(documentationOnly(files, pr.changed_files)));
  output('review_runtime', String(reviewRuntimeChanged(files, pr.changed_files)));
}
