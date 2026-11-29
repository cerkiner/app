import { readFileSync } from 'node:fs';
import { command, gh, pages, repository, integer, output, sha } from './lib.mjs';

export function matchesNativeMerge(checkout, eventSha, pr) {
  const [merge, base, head] = checkout.trim().split(' ');
  return merge === eventSha && head === pr.head.sha && base === pr.base.sha;
}

export function matchesNativeRun(run, pr) {
  return run.head_sha === pr.head.sha && Boolean(run.pull_requests?.some(pull =>
    pull.number === pr.number && pull.head?.sha === pr.head.sha && pull.base?.sha === pr.base.sha));
}

export function branchRevision(repo, ref) {
  return sha(gh(`repos/${repo}/commits/${encodeURIComponent(ref)}`).sha);
}

export function checkoutFiles(diff) {
  const fields = diff.split('\0');
  const files = [];
  for (let index = 0; index < fields.length - 1; ) {
    const status = fields[index++];
    const source = fields[index++];
    files.push(/^[RC]/.test(status) ? { previous_filename: source, filename: fields[index++] } : { filename: source });
  }
  return files;
}

export function reviewDescription(description, base) {
  return description.slice(0, 92) + ' Base ' + sha(base);
}

export function needsBaseRefresh(status, base) {
  return status?.state === 'success' && !status.description?.endsWith(' Base ' + base);
}

export function reviewWriteOutdated(pr, liveBase, revision, written, current) {
  return pr.state === 'open' && pr.head.sha === revision.head_sha && liveBase !== revision.base_sha &&
    Boolean(written?.id && current?.id === written.id);
}

export function repairHistoryForRevision(history, head, base) {
  return history.filter(record => record.base_sha === base && (record.input_sha === head || record.output_sha === head));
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
  if (payload.pull_request) {
    if (!matchesNativeMerge(command('git', ['rev-list', '--parents', '-n', '1', 'HEAD']), process.env.GITHUB_SHA, pr) ||
        branchRevision(repository(pr.base.repo.full_name), pr.base.ref) !== pr.base.sha) {
      throw new Error('The native merge checkout does not match the current PR head and base.');
    }
  }
  if (!payload.pull_request && process.env.GITHUB_SHA !== pr.head.sha) throw new Error('Manual validation must run on the exact PR branch revision');
  const files = payload.pull_request ? checkoutFiles(command('git', ['diff', '--name-status', '-z', '-M', 'HEAD^1', 'HEAD', '--'])) :
    pages(`repos/${repo}/pulls/${number}/files?per_page=100`);
  output('documentation_only', String(documentationOnly(files, payload.pull_request ? files.length : pr.changed_files)));
  output('validated_base', sha(pr.base.sha));
}
