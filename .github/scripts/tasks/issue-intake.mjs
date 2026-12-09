import { gh, integer, pages } from './lib.mjs';

export const FACTORY_READY_LABEL = 'factory-ready';

function currentMaintainer(repo, actor, api) {
  if (actor?.type !== 'User' || !Number.isSafeInteger(actor.id) || !actor.login) return false;
  try {
    const access = api(`repos/${repo}/collaborators/${encodeURIComponent(actor.login)}/permission`);
    return access?.user?.id === actor.id &&
      (access.permission === 'admin' || access.role_name === 'maintain');
  } catch (error) {
    if (error.httpStatus === 404) return false;
    throw error;
  }
}

export function issueAdmitted(repo, issue, { api = gh, paginate = pages } = {}) {
  if (issue?.state !== 'open' || issue.pull_request) return false;
  if (currentMaintainer(repo, issue.user, api)) return true;
  if (!issue.labels?.some(label => (label?.name ?? label) === FACTORY_READY_LABEL)) return false;

  const changes = paginate(`repos/${repo}/issues/${integer(issue.number)}/events?per_page=100`)
    .filter(event => ['labeled', 'unlabeled'].includes(event.event) && event.label?.name === FACTORY_READY_LABEL)
    .map(event => ({ event, time: Date.parse(event.created_at) }));
  if (changes.some(({ event, time }) => !Number.isSafeInteger(event.id) || !Number.isFinite(time))) return false;
  changes.sort((a, b) => a.time - b.time || a.event.id - b.event.id);
  const latest = changes.at(-1)?.event;
  return latest?.event === 'labeled' && currentMaintainer(repo, latest.actor, api);
}
