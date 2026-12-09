import { readFileSync } from 'node:fs';
import { command, gh, pages, repository, integer, output, sha } from './lib.mjs';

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
  const checkedOut = sha(command('git', ['rev-parse', 'HEAD']).trim());
  if (payload.pull_request) {
    const parents = command('git', ['show', '-s', '--format=%P', 'HEAD']).trim().split(' ');
    if (checkedOut !== sha(process.env.GITHUB_SHA) || parents.length !== 2 ||
      parents[0] !== sha(payload.pull_request.base.sha) || parents[1] !== pr.head.sha) {
      throw new Error('Native validation must test the merge of the event base and exact PR head');
    }
  } else if (process.env.GITHUB_SHA !== pr.head.sha || checkedOut !== pr.head.sha) {
    throw new Error('Manual validation must run on the exact PR branch revision');
  }
  const files = pages(`repos/${repo}/pulls/${number}/files?per_page=100`);
  output('documentation_only', String(documentationOnly(files, pr.changed_files)));
  const workflowFiles = new Set(['.github/workflows/issue-tasks.yml', '.github/workflows/pr-checks.yml',
    '.github/workflows/pr-follow-up.yml']);
  const issueWorkflowChanged = files.length !== pr.changed_files ||
    files.some(file => [file.filename, file.previous_filename].some(path =>
      path?.startsWith('.github/scripts/tasks/') || workflowFiles.has(path)));
  output('issue_workflow_changed', String(issueWorkflowChanged));
}
