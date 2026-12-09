import { gh, integer, sha } from './lib.mjs';

export const factoryIssueBranch = number => `factory-issue-${integer(number)}`;

export function factoryIssueNumber(ref) {
  const match = /^factory-issue-([1-9]\d{0,14})$/.exec(ref);
  return match ? integer(match[1]) : null;
}

export function factoryPublisherLogin(slug) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug || '')) {
    throw new Error('The factory publication App identity is missing or invalid');
  }
  return `${slug}[bot]`;
}

export function pendingIssuePublication(history) {
  const latest = history.filter(record => record.kind === 'issue').at(-1);
  return latest?.publication && latest.status !== 'complete' ? latest : null;
}

export function factoryPullMatches(pr, task, record) {
  return pr.user?.type === 'Bot' && pr.user.login === record.publication?.author &&
    pr.head?.repo?.full_name === task.repo && pr.head.ref === task.branch &&
    pr.base?.repo?.full_name === task.repo && pr.base.ref === record.publication.base;
}

export function factoryBranchHead(task, api = gh) {
  try {
    return sha(api(`repos/${task.repo}/git/ref/heads/${encodeURIComponent(task.branch)}`).object?.sha);
  } catch (error) {
    if (error.httpStatus === 404) return null;
    throw error;
  }
}

export function issueBranchPulls(task, api = gh) {
  const head = encodeURIComponent(`${task.repo.split('/')[0]}:${task.branch}`);
  return api(`repos/${task.repo}/pulls?state=all&head=${head}&per_page=100`);
}

export function publishFactoryPull(task, { token, appSlug, canOpen }, api = gh) {
  if (!token || factoryPublisherLogin(appSlug) !== task.record.publication.author) {
    throw new Error('The configured factory publication App no longer matches this task');
  }

  const existing = issueBranchPulls(task, api);
  const matches = pr => factoryPullMatches(pr, task, task.record) && pr.head.sha === task.record.output_sha;
  if (existing.length) {
    if (existing.length === 1 && matches(existing[0])) return existing[0];
    throw new Error('The factory branch already has a pull request that does not match the recorded publication');
  }

  if (factoryBranchHead(task, api) !== task.record.output_sha) {
    throw new Error('The factory branch no longer matches the recorded publication');
  }

  const { base, title, body } = task.record.publication;
  const currentBase = api(`repos/${task.repo}/commits/${encodeURIComponent(base)}`);
  if (sha(currentBase.sha) !== sha(task.record.input_sha)) {
    throw new Error('The default branch changed before the PR opened. Inspect the existing factory branch before retrying.');
  }
  if (!canOpen()) return null;
  const pr = api(`repos/${task.repo}/pulls`, {
    method: 'POST',
    token,
    body: { head: task.branch, base, title, body, draft: false },
  });
  if (!matches(pr)) throw new Error('The created pull request does not match the recorded publication');
  return pr;
}
