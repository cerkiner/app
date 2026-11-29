import { existsSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BOT, ROOT, WORK, ARTIFACTS, CI_WORKFLOW, TASK_WORKFLOW, gh, pages, command, json, save,
  output, integer, sha, repository, branch, bounded, records, recordFrom, marker, comment, sha256,
  publicText, authoredTitle, redactor, validateChanges, validateResult, cleanEnvironment } from './lib.mjs';
import { repairBudget, canonicalFindings, actionableFindings, validateRepairVerification,
  previousFindings } from './state.mjs';
import { automationChanged } from './validation.mjs';
import { appChangeRequiresRegression, currentRevision, failedBehaviorStep, normalizeFailureLog, repairRequiresRegression, reviewEvidence, reviewReusable } from './evidence.mjs';
import { captureCandidate, readCandidate, restoreCandidate, verificationValid } from './verification.mjs';

const taskFile = path.join(WORK, 'task.json');
const resultFile = path.join(ARTIFACTS, 'result.json');
const failureFile = path.join(ARTIFACTS, 'error.json');
const repairFile = path.join(WORK, 'review-findings.json');
const candidateFile = path.join(WORK, 'candidate.json');
const commentsFor = (repo, number) => pages('repos/' + repo + '/issues/' + integer(number) + '/comments?per_page=100');
const prFor = (repo, number) => gh('repos/' + repo + '/pulls/' + integer(number));
const runUrl = (task, run = task.run_id) => 'https://github.com/' + task.repo + '/actions/runs/' + integer(run);
const isPR = task => task.mode === 'review' || task.mode === 'repair';
const changeOutcome = result => result.outcome === 'changes';
const current = task => currentRevision(task, prFor(task.repo, task.number));
const safeLine = (value, limit = 360) => publicText(bounded(value, limit))
  .replace(/[\n\r]+/g, ' ').replace(/([*_\[\]<>])/g, '\\$1');

function canWrite(repo, actor) {
  if (!actor) return false;
  try {
    const permission = gh('repos/' + repo + '/collaborators/' + encodeURIComponent(actor) + '/permission').permission;
    return ['write', 'maintain', 'admin'].includes(permission);
  } catch (error) {
    if (error.httpStatus === 404) return false;
    throw error;
  }
}
export function sameRepository(pr, repo) {
  return pr.head?.repo?.full_name === repo && pr.base?.repo?.full_name === repo;
}

function reviewStatus(task, state, description) {
  if (!current(task)) return;
  gh('repos/' + task.repo + '/statuses/' + sha(task.head_sha), { method: 'POST', body: {
    context: 'Independent review', state, description, target_url: runUrl(task),
  } });
}

function summary(task, status, { detail = '', action = '', checks = [], ...fields } = {}) {
  if (!current(task)) return;
  const previous = records(commentsFor(task.repo, task.number)).findLast(record => record.kind === 'summary');
  const record = { ...previous, ...fields, kind: 'summary', head_sha: task.head_sha,
    base_sha: task.base_sha, status, run_id: task.run_id };
  delete record.comment_id;
  // Only previously verified review evidence can supply a green verdict. Its
  // identity is retained when a repair or a report updates the displayed status.
  const body = [
    '**Repository work · ' + status + '**',
    'Revision: `' + task.head_sha.slice(0, 12) + '`' + (task.base_sha ? ' · Base: `' + task.base_sha.slice(0, 12) + '`' : ''),
    ...[detail && safeLine(redactor()(detail)), checks.length && 'Verified checks: ' + checks.map(name => safeLine(name)).join(', '),
      record.review?.run_id && '[Review run ' + record.review.run_id + '](' + runUrl(task, record.review.run_id) + ')',
      action && '**Action needed** · ' + safeLine(redactor()(action)), '[Run details](' + runUrl(task) + ')'].filter(Boolean),
  ].join('\n\n');
  if (!current(task)) return;
  const posted = comment(task.repo, task.number, record, body, previous?.comment_id);
  return { ...record, comment_id: posted.id };
}

function ownsCurrentRepair(task) {
  if (!current(task)) return false;
  const record = records(commentsFor(task.repo, task.number)).findLast(item => item.kind === 'summary');
  const reservation = record?.repair_reservation;
  return reservation?.run_id === task.run_id && reservation.head_sha === task.head_sha && reservation.base_sha === task.base_sha;
}

function ownedIssueRecord(task) {
  if (!task.comment_id) return false;
  const current = records(commentsFor(task.repo, task.number)).find(record => record.comment_id === task.comment_id);
  return current?.kind === task.mode && current.run_id === task.run_id && current.status !== 'complete' ? current : null;
}

function blocked(task, reason, { action = '', blocker = null, evidenceKey = null, checks = [], verificationBlocker = null } = {}) {
  task.skip_reason = reason;
  task.reported = true;
  save(taskFile, task);
  if (isPR(task)) {
    const record = summary(task, 'Blocked', { detail: reason, action, checks, blocker, blocked_evidence: evidenceKey,
      ...(verificationBlocker ? { repair_verification: { run_id: task.run_id, blocked_at: new Date().toISOString() } } : {}),
    });
    if (record) reviewStatus(task, 'failure', 'Blocked — see the current PR summary.');
  } else if (task.mode !== 'manual') {
    const live = ownedIssueRecord(task);
    if (!live) return;
    comment(task.repo, task.number, { ...task.record, ...live,
      status: live.status === 'publishing' && live.output_sha ? 'publishing' : 'failed',
      verification_blocker: verificationBlocker,
      ...(verificationBlocker ? { verification_blocked_at: new Date().toISOString() } : {}) },
      '**Blocked** · ' + safeLine(reason) + '\n\n[Run details](' + runUrl(task) + ')', task.comment_id);
  }
}

function validationRun(repo, id) {
  if (!id) return {};
  const run = gh('repos/' + repo + '/actions/runs/' + integer(id));
  const definition = gh('repos/' + repo + '/actions/workflows/' + CI_WORKFLOW);
  if (run.repository?.full_name !== repo || run.workflow_id !== definition.id ||
      run.path !== '.github/workflows/' + CI_WORKFLOW || !['in_progress', 'completed'].includes(run.status)) {
    throw new Error('The supplied run is not a PR checks run for this repository');
  }
  const jobs = pages('repos/' + repo + '/actions/runs/' + run.id + '/attempts/' +
    integer(run.run_attempt) + '/jobs?per_page=100').flatMap(page => page.jobs || []);
  const matches = jobs.filter(job => job.name === 'Validate app');
  return { run, job: matches.length === 1 ? matches[0] : null };
}

function validationProof(task, run, pr) {
  if (run?.event !== 'pull_request' || run.pull_requests?.length || run.head_repository?.id !== pr.head.repo?.id ||
      !Number.isSafeInteger(pr.head.repo?.id)) return undefined;
  const directory = path.join(WORK, 'native-validation-' + run.id + '-' + integer(run.run_attempt));
  try {
    command('gh', ['run', 'download', String(run.id), '--repo', task.repo,
      '--name', 'native-validation-' + run.run_attempt, '--dir', directory]);
    return json(path.join(directory, 'validated-revision.json'));
  } catch { return undefined; }
}

function platformEvidence(repo, base, metadata) {
  return {
    branch_rules: gh('repos/' + repo + '/rules/branches/' + encodeURIComponent(base)),
    merge_settings: {
      allow_merge_commit: metadata.allow_merge_commit, allow_squash_merge: metadata.allow_squash_merge,
      allow_rebase_merge: metadata.allow_rebase_merge, squash_merge_commit_title: metadata.squash_merge_commit_title,
      squash_merge_commit_message: metadata.squash_merge_commit_message,
    },
  };
}

function recordReviewFindings(task, review) {
  const request = { target: task.number, head: task.head_sha, review_id: review.run_id };
  save(repairFile, request);
  output('actionable_findings', 'true');
}

export function issuePublicationHistory(task, history) {
  return history.filter(record => record.kind === task.mode && (task.mode !== 'deployment' ||
    (record.source_run === task.target && record.source_attempt === task.source_attempt)));
}

function prepareIssue(task, issue, history) {
  const publications = issuePublicationHistory(task, history);
  task.input_key = sha256(JSON.stringify([task.head_sha, process.env.GITHUB_SHA, issue.title, issue.body,
    task.source_attempt, task.deployment?.source_build]));
  const verificationBlocker = publications.findLast(record => record.verification_blocker === task.input_key);
  const expired = Date.now() - Date.parse(verificationBlocker?.verification_blocked_at) >= 7 * 86400000;
  if (verificationBlocker && !expired) {
    task.skip_reason = 'Candidate verification still needs repair. Rerun the failed verification job before starting another model session.';
    save(taskFile, task);
    return false;
  }
  if (publications.some(record => record.status === 'complete' && record.outcome !== 'external_failure')) return false;
  task.branch = task.mode === 'deployment' ? 'deployment-' + task.target + '-' + task.source_attempt : 'issue-' + issue.number;
  const outstanding = publications.findLast(record =>
    ['started', 'publishing'].includes(record.status) && record.run_id !== task.run_id);
  if (outstanding) {
    const previousRun = gh('repos/' + task.repo + '/actions/runs/' + integer(outstanding.run_id));
    if (previousRun.status !== 'completed') {
      task.skip_reason = 'An earlier request is still preparing or verifying a candidate.';
      save(taskFile, task);
      return false;
    }
  }
  const pending = publications.findLast(record => record.status === 'publishing' && record.output_sha);
  const existing = pullRequestsForBranch(task);
  if (!existing.length && task.mode === 'issue') {
    existing.push(...pullRequestsForBranch({ ...task, branch: 'codex/issue-' + issue.number }));
  }
  if (existing.length) {
    const pr = existing.length === 1 ? existing[0] : null;
    const origin = pr && recordFrom(pr);
    if (pending && pr?.user?.login === BOT && sameRepository(pr, task.repo) &&
        origin?.kind === 'origin' && origin.issue === task.number && origin.run_id === pending.run_id &&
        origin.initial_sha === pending.output_sha && origin.branch === pr.head.ref) {
      const reachable = pr.head.sha === pending.output_sha ||
        pages('repos/' + task.repo + '/pulls/' + pr.number + '/commits?per_page=100').some(item => item.sha === pending.output_sha);
      if (reachable) {
        comment(task.repo, task.number, { ...pending, status: 'complete', pr: pr.number, pr_node_id: pr.node_id },
          '**Verified publication recovered** · [Pull request #' + pr.number + '](' + pr.html_url + ')', pending.comment_id);
        task.skip_reason = 'Recovered publication for the existing pull request.';
        save(taskFile, task);
        return false;
      }
    }
    task.skip_reason = 'An existing pull request already uses this task branch.';
    save(taskFile, task);
    return false;
  }
  const branchTip = remoteBranchFor(task);
  if (branchTip) {
    if (recoverablePublication(pending, branchTip)) {
      const publication = { ...task, run_id: pending.run_id };
      const pr = openProposal(publication, pending);
      comment(task.repo, task.number, { ...pending, status: 'complete', pr: pr.number, pr_node_id: pr.node_id },
        '**Verified publication recovered** · [Pull request #' + pr.number + '](' + pr.html_url + ')', pending.comment_id);
      task.skip_reason = 'Recovered the verified branch without another model session.';
    } else {
      task.skip_reason = 'The existing task branch does not match a recoverable verified publication. Check the branch and original run.';
    }
    save(taskFile, task);
    return false;
  }
  if (task.deployment) task.context.deployment = task.deployment;
  task.context.issue = { number: issue.number, title: bounded(issue.title, 500),
    body: bounded(issue.body, 16000), author: issue.user.login };
  return true;
}

function remoteBranchFor(task) {
  try { return gh('repos/' + task.repo + '/branches/' + encodeURIComponent(task.branch)); }
  catch (error) { if (error.httpStatus !== 404) throw error; }
}

export function recoverablePublication(record, branchTip) {
  return record?.status === 'publishing' && Boolean(record.output_sha) && record.output_sha === branchTip?.commit?.sha &&
    Boolean(record.publication?.tree) && record.publication.tree === branchTip.commit.commit?.tree?.sha &&
    typeof record.publication?.title === 'string' && typeof record.publication?.description === 'string';
}

function pullRequestsForBranch(task) {
  return gh('repos/' + task.repo + '/pulls?state=all&head=' +
    encodeURIComponent(task.repo.split('/')[0] + ':' + task.branch) + '&per_page=100');
}

function requestFromReview(task, requestId, pr) {
  const saved = task.history.findLast(record => record.kind === 'summary')?.review;
  if (saved?.run_id !== requestId || saved.head_sha !== task.head_sha || saved.base_sha !== task.base_sha ||
      saved.status !== 'complete' || saved.requirements_snapshot !== reviewRequirements(pr, linkedIssueRequirements(pr, task.repo, true))) {
    return [];
  }
  task.requirements_snapshot = saved.requirements_snapshot;
  return unresolvedFindings(saved);
}

function issueEvidence(issue, repo) {
  const identity = { number: issue.number, repository: repo };
  if ((issue.body || '').length > 16000) {
    return { ...identity, reference: repo + '#' + issue.number + ' requirements beyond the supported input size', unavailable: true };
  }
  return { ...identity, title: issue.title, body: issue.body || '' };
}

function nativeIssueEvidence(pr, repo) {
  const response = gh('graphql', { method: 'POST', body: {
    query: 'query($id:ID!) { node(id:$id) { ... on PullRequest { id closingIssuesReferences(first:20) { ' +
      'nodes { number title body repository { nameWithOwner } } pageInfo { hasNextPage } } } } }',
    variables: { id: pr.node_id },
  } });
  const node = response.data?.node;
  if (response.errors?.length || node?.id !== pr.node_id || !node?.closingIssuesReferences ||
      node.closingIssuesReferences.pageInfo.hasNextPage) throw new Error('The native issue link list is unavailable or incomplete');
  return node.closingIssuesReferences.nodes.map(issue => issueEvidence(issue, issue.repository?.nameWithOwner || repo));
}

function linkedIssueRequirements(pr, repo, includeNative) {
  const origin = recordFrom(pr);
  const originatingIssue = origin?.kind === 'origin' && origin.issue ? ['#' + integer(origin.issue)] : [];
  const linked = [...new Set([...originatingIssue, ...((pr.body || '').match(/(?<![\w/])#[1-9]\d*/g) || [])])];
  let linkedIssues = linked.slice(0, 20).flatMap(ref => {
    try {
      const item = gh('repos/' + repo + '/issues/' + integer(ref.slice(1)));
      if (item.pull_request) return [];
      return [issueEvidence(item, repo)];
    } catch (error) {
      return error.httpStatus === 404 ? [] : [{ reference: ref, unavailable: true }];
    }
  });
  if (linked.length > 20) linkedIssues.push({ reference: 'references beyond the supported input size', unavailable: true });
  if (includeNative) {
    try {
      const nativeIssues = nativeIssueEvidence(pr, repo);
      linkedIssues = [...nativeIssues, ...linkedIssues.filter(issue => !nativeIssues.some(native =>
        native.repository === repo && native.number === issue.number))];
    } catch { linkedIssues.push({ reference: 'metadata from Development', unavailable: true }); }
  }
  return linkedIssues;
}

export function reviewRequirements(pr, issues) {
  return sha256(JSON.stringify([pr.title, pr.body || '', issues]));
}

function prepareReview(task, pr, metadata, files, validation, linkedIssues) {
  task.requirements_snapshot = reviewRequirements(pr, linkedIssues);
  let platform;
  if (automationChanged(files)) {
    try { platform = platformEvidence(task.repo, pr.base.ref, metadata); }
    catch { /* an unavailable API result is a required input, not a model task */ }
  }
  const evidence = reviewEvidence({ pr, ...validation, files, platform,
    policy: process.env.GITHUB_SHA || pr.base.sha,
    semanticInputs: {
      purpose: task.requirements_snapshot,
      unavailable: [...((pr.body || '').length > 20000 ? ['the complete pull request description'] : []),
        ...linkedIssues.filter(item => item.unavailable).map(item => 'linked issue ' + item.reference)],
    },
  });
  const prior = task.history.findLast(record => record.kind === 'summary');
  if (evidence.absent.length) {
    blocked(task, 'Missing ' + evidence.absent.join(', ') + '.', {
      action: 'Restore the listed evidence and rerun the native PR checks on this revision.',
      blocker: evidence.blocker, evidenceKey: evidence.key,
    });
    return false;
  }
  // An incomplete model review cannot bootstrap another run for the same
  // evidence, even when the request is triggered by a CI rerun.
  task.review_key = evidence.key;
  task.review_retry_key = evidence.retryKey;
  task.review_inputs = sha256(JSON.stringify([pr.number, pr.head.sha, pr.base.sha, pr.title, pr.body, linkedIssues,
    task.context.discussion, platform, process.env.GITHUB_SHA || pr.base.sha]));
  task.trusted_check = automationChanged(files);
  task.machine_checks = task.trusted_check ? [] : evidence.steps;
  const replacementRequested = prior?.review?.status === 'incomplete' && task.selected_validation &&
    prior.review.key !== task.review_key;
  if (!replacementRequested && reviewReusable(prior?.review, task.review_inputs, task.review_retry_key)) {
    const last = prior.review;
    const clean = last.status === 'complete' && !unresolvedFindings(last).length;
    const repairable = canRepairFindings(task, last, task.history);
    const status = clean ? 'Verified' : last.status === 'incomplete' ? 'Blocked' : 'Changes needed';
    if (prior.head_sha !== task.head_sha || prior.status !== status) {
      summary(task, status, { checks: last.checks || [],
        detail: clean ? 'The verified review still applies to this revision.' :
          'The previous review recorded unresolved findings or missing evidence.',
        action: clean || repairable ? '' : 'Resolve the problem recorded in the review run.',
      });
    }
    reviewStatus(task, clean ? 'success' : repairable ? 'pending' : 'failure', clean ?
      'Verified review applies to this revision.' : 'See the existing review of this revision.');
    task.skip_reason = 'Review already recorded for these inputs.';
    save(taskFile, task);
    if (repairable) recordReviewFindings(task, last);
    return false;
  }
  task.context.platform = platform;
  task.context.ci = { run_id: validation.run.id, attempt: validation.run.run_attempt, url: runUrl(task, validation.run.id),
    head_sha: pr.head.sha, base_sha: pr.base.sha,
    ...(task.trusted_check ? { native_steps_observed: evidence.steps } : { verified_steps: evidence.steps }) };
  return true;
}

function prepareRepair(task, pr, currentRun, validation, request) {
  if (!sameRepository(pr, task.repo) || pr.head.ref === task.default_branch ||
      gh('repos/' + task.repo + '/branches/' + encodeURIComponent(pr.head.ref)).protected) {
    blocked(task, 'Repository automation cannot publish to this branch.', { action: 'Apply a verified candidate on a writable PR branch.' });
    return false;
  }
  if (task.repair_source === 'review') {
    const requestId = integer(request?.review_id || process.env.TASK_REVIEW_ID);
    task.review_id = requestId;
    task.review_findings = actionableFindings(requestFromReview(task, requestId, pr));
    if (!task.review_findings.length) {
      task.skip_reason = 'Request review for the current revision before dispatching a repair.';
      save(taskFile, task);
      return false;
    }
    try { validateChanges(task.review_findings.map(({ path: file }) => ({ file, mode: '100644' }))); }
    catch {
      blocked(task, 'A review finding affects files this workflow cannot publish.', {
        action: 'Prepare and verify the workflow or configuration fix in a maintainer worktree.',
        checks: task.history.findLast(record => record.kind === 'summary')?.review?.checks || [],
      });
      return false;
    }
  } else {
    const tuple = validation.run?.pull_requests?.find(item => item.number === pr.number);
    if (validation.run?.event !== 'pull_request' || tuple?.head?.sha !== task.head_sha ||
        tuple?.base?.sha !== task.base_sha || !failedBehaviorStep(validation.job) || automationChanged(task.files)) {
      blocked(task, 'The current checks do not show a repairable application failure.', {
        action: 'Inspect the failed run and rerun the native checks after resolving its blocker.',
      });
      return false;
    }
    task.ci_run_id = validation.run.id;
    let excerpt = 'Failed check logs could not be collected.';
    try {
      excerpt = command('gh', ['run', 'view', String(task.ci_run_id), '--attempt',
        String(validation.run.run_attempt), '--repo', task.repo, '--log-failed'], { maxBuffer: 4 * 1024 * 1024 }).slice(-14000);
    } catch { /* the named failed steps remain available */ }
    task.context.ci = { run_id: validation.run.id, attempt: validation.run.run_attempt,
      url: runUrl(task, validation.run.id), log_excerpt: redactor()(excerpt).replace(/\x1b\[[0-9;]*m/g, ''),
      failed_checks: validation.job.steps.filter(step => step.conclusion === 'failure').map(step => step.name) };
  }
  let resetId = '';
  if (task.new_cycle || process.env.TASK_BUDGET_RESET_RUN_ID) {
    const cycleRun = process.env.TASK_BUDGET_RESET_RUN_ID ?
      gh('repos/' + task.repo + '/actions/runs/' + integer(process.env.TASK_BUDGET_RESET_RUN_ID)) : currentRun;
    const actor = cycleRun.triggering_actor || cycleRun.actor;
    if (cycleRun.path !== '.github/workflows/' + TASK_WORKFLOW || cycleRun.event !== 'workflow_dispatch' ||
        actor?.type !== 'User' || !canWrite(task.repo, actor.login)) {
      throw new Error('Only a maintainer can request an additional repair');
    }
    task.cycle_request = cycleRun.id;
    resetId = 'manual-' + cycleRun.id;
  }
  const evidence = sha256(JSON.stringify([task.base_sha, task.repair_source,
    task.context.ci?.failed_checks, normalizeFailureLog(task.context.ci?.log_excerpt || ''),
    task.review_findings?.map(({ key, body }) => [key, body])]));
  task.budget = repairBudget(task.history, { head: task.head_sha, resetId, evidence });
  if (!task.budget.allowed) {
    blocked(task, task.budget.reason, { action: 'Supply a verified change or a maintainer repair request with new evidence.' });
    return false;
  }
  task.repair_evidence = evidence;
  task.context.review_findings = task.review_findings || [];
  task.context.repair_source = task.repair_source;
  return true;
}

async function prepare(kind) {
  output('proceed', 'false');
  output('actionable_findings', 'false');
  const modes = { issue: 'issue', review: 'review', 'ci-repair': 'repair', 'review-repair': 'repair',
    deployment: 'deployment', manual: 'manual' };
  if (!Object.hasOwn(modes, kind)) throw new Error('Unknown task');
  const repo = repository(process.env.GH_REPO), metadata = gh('repos/' + repo);
  const currentRun = gh('repos/' + repo + '/actions/runs/' + integer(process.env.GITHUB_RUN_ID));
  const request = kind === 'review-repair' && existsSync(repairFile) ? json(repairFile) : null;
  const task = { repo, run_id: currentRun.id, created_at: currentRun.created_at, default_branch: branch(metadata.default_branch),
    kind, mode: modes[kind], repair_source: kind === 'review-repair' ? 'review' : 'ci',
    new_cycle: process.env.TASK_RESET_REPAIR_BUDGET === 'true' };
  let issue, pr;
  let validation = {};
  if (isPR(task)) {
    task.number = task.target = integer(request?.target || process.env.TASK_PR_NUMBER);
    pr = prFor(repo, task.number);
    task.head_sha = sha(request?.head || process.env.TASK_EXPECTED_HEAD_SHA || pr.head.sha);
    task.base_sha = sha(pr.base.sha);
    if (!currentRevision(task, pr)) return;
    save(taskFile, task);
    task.source_run_id = process.env.TASK_CHECKS_RUN_ID ? integer(process.env.TASK_CHECKS_RUN_ID) : null;
    task.selected_validation = kind === 'review' && task.source_run_id && currentRun.event === 'workflow_dispatch' &&
      currentRun.actor?.type === 'User' && canWrite(repo, currentRun.actor.login);
    if (!task.source_run_id && kind === 'review') {
      const runs = gh('repos/' + repo + '/actions/workflows/' + CI_WORKFLOW + '/runs?head_sha=' + task.head_sha +
        '&event=pull_request&per_page=30').workflow_runs || [];
      task.source_run_id = runs.find(run => run.pull_requests?.some(entry => entry.number === pr.number &&
        entry.base.sha === task.base_sha) || (!run.pull_requests?.length && Number.isSafeInteger(pr.head.repo?.id) &&
        run.head_repository?.id === pr.head.repo.id && run.head_branch === pr.head.ref))?.id;
    }
    validation = validationRun(repo, task.source_run_id);
    if (kind === 'review') validation.proof = validationProof(task, validation.run, pr);
  } else if (kind === 'manual') {
    if (currentRun.event !== 'workflow_dispatch') return;
    task.target = task.number = currentRun.id;
    task.branch = 'task-' + currentRun.id;
    task.prompt = bounded(process.env.TASK_MANUAL_PROMPT, 16000);
    if (!task.prompt.trim()) throw new Error('A manual coding task requires a request');
  } else {
    if (kind === 'deployment') {
      task.target = integer(process.env.TASK_RELEASE_RUN_ID);
      const context = json(path.join(WORK, 'deployment-context.json'));
      if (context.run_id !== task.target || context.repo !== repo) throw new Error('Deployment context does not match the requested source');
      task.source_attempt = context.attempt;
      task.deployment = context;
      issue = gh('repos/' + repo + '/issues/' + integer(context.issue_number));
    } else {
      task.target = integer(process.env.TASK_ISSUE_NUMBER);
      issue = gh('repos/' + repo + '/issues/' + task.target);
    }
    if (issue.pull_request || issue.state !== 'open') return;
    task.number = issue.number;
  }
  task.head_sha ??= sha(task.deployment?.source_sha || gh('repos/' + repo + '/commits/' + encodeURIComponent(task.default_branch)).sha);
  if (process.env.CODEX_AUTOMATION_ENABLED === 'false') {
    task.skip_reason = 'Repository work is paused by the maintainer.';
    save(taskFile, task);
    return;
  }

  const comments = task.mode === 'manual' ? [] : commentsFor(repo, task.number);
  task.history = records(comments);
  task.context = { repository: repo, mode: task.mode, head_sha: task.head_sha,
    discussion: comments.filter(item => item.user?.login !== BOT).slice(-6).map(item =>
      ({ author: item.user?.login, body: bounded(publicText(item.body), 800) })) };
  if (issue && !prepareIssue(task, issue, task.history)) return;
  if (task.mode === 'manual') task.context.request = task.prompt;

  if (pr) {
    task.branch = branch(pr.head.ref);
    const origin = recordFrom(pr);
    if (task.mode === 'review' && origin?.kind === 'origin' && !records(commentsFor(repo, integer(origin.issue))).some(record =>
      ['issue', 'deployment'].includes(record.kind) && record.status === 'complete' &&
      record.run_id === origin.run_id && record.pr === pr.number)) {
      blocked(task, 'The originating task has not finished publication.', { action: 'Resume publication from the originating task before requesting review.' });
      return;
    }
    const files = pages('repos/' + repo + '/pulls/' + pr.number + '/files?per_page=100');
    task.files = files.map(file => ({ filename: file.filename, previous_filename: file.previous_filename }));
    const prior = task.history.findLast(record => record.kind === 'summary')?.review;
    const reviews = pages('repos/' + repo + '/pulls/' + pr.number + '/reviews?per_page=100');
    const linkedIssues = linkedIssueRequirements(pr, repo, task.mode === 'review');
    task.context.pr = { number: pr.number, title: bounded(pr.title, 500), body: bounded(pr.body, 20000), author: pr.user.login,
      base_sha: task.base_sha, linked_issues: linkedIssues,
      comparison_sha: sha(gh('repos/' + repo + '/compare/' + task.base_sha + '...' + task.head_sha).merge_base_commit?.sha),
      files: task.files, previous_structured_findings: prior?.findings || previousFindings(reviews) };
    if (task.mode === 'review' && !prepareReview(task, pr, metadata, task.files, validation, linkedIssues)) return;
    if (task.mode === 'repair' && !prepareRepair(task, pr, currentRun, validation, request)) return;
  }

  const fetchRef = pr && !sameRepository(pr, repo) ? 'refs/pull/' + integer(pr.number) + '/head' : task.head_sha;
  const remote = 'https://github.com/' + repo + '.git';
  const fetch = args => command('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    'fetch', '--no-tags', ...args], { cwd: ROOT });
  const shallow = command('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT }).trim() === 'true';
  const depth = task.mode === 'review' ? (shallow ? ['--unshallow'] : []) : ['--depth=1'];
  fetch([...depth, remote, fetchRef]);
  if (fetchRef !== task.head_sha && command('git', ['rev-parse', 'FETCH_HEAD'], { cwd: ROOT }).trim() !== task.head_sha) return;
  if (pr && task.mode === 'review') fetch([remote, task.base_sha]);
  if (pr && task.mode !== 'review') fetch(['--depth=1', remote, task.context.pr.comparison_sha]);
  if (pr && !current(task)) return;
  rmSync(resultFile, { force: true });
  rmSync(failureFile, { force: true });
  save(taskFile, task);
  save(path.join(ARTIFACTS, 'task.json'), { mode: task.mode, number: task.number, head_sha: task.head_sha,
    base_sha: task.base_sha, run_id: task.run_id, ci_run_id: task.source_run_id || task.ci_run_id });
  output('trusted_check', String(task.trusted_check === true));
  output('proceed', 'true');
}

function recheck() {
  const task = json(taskFile);
  const valid = isPR(task) ? current(task) : task.mode === 'manual' ||
    gh('repos/' + task.repo + '/issues/' + task.number).state === 'open';
  if (!valid) {
    task.skip_reason = 'The work was superseded before execution.';
    save(taskFile, task);
  }
  output('current', String(valid));
}

function reserve() {
  const task = json(taskFile);
  if (isPR(task)) {
    if (!current(task)) return;
    const previous = records(commentsFor(task.repo, task.number)).findLast(record => record.kind === 'summary');
    const attempt = task.mode === 'repair' ? {
      cycle: task.budget.cycle, evidence: task.repair_evidence, input_sha: task.head_sha, run_id: task.run_id,
    } : null;
    summary(task, task.mode === 'review' ? 'Reviewing' : 'Investigating repair', {
      checks: task.machine_checks || [],
      ...(attempt ? { repair_attempts: [...(previous?.repair_attempts || []), attempt],
        repair_reservation: { run_id: task.run_id, head_sha: task.head_sha, base_sha: task.base_sha },
        ...(task.budget.automatic ? { automatic_repair_used: true } : {}) } : {}),
    });
    reviewStatus(task, 'pending', 'Current revision is under review or repair.');
  } else if (task.mode !== 'manual') {
    task.record = { kind: task.mode, status: 'started', input_sha: task.head_sha,
      run_id: task.run_id, source_run: task.target, source_attempt: task.source_attempt, input_key: task.input_key };
    const previous = issuePublicationHistory(task, task.history).at(-1);
    const posted = comment(task.repo, task.number, task.record,
      '**Investigation in progress**\n\n[Run details](' + runUrl(task) + ')', previous?.comment_id);
    task.comment_id = posted.id;
    save(taskFile, task);
  }
}

function unresolvedFindings(review) {
  const cleared = new Set(review.resolutions?.map(entry => entry.finding_key) || []);
  return review.findings.filter(finding => finding.priority !== 'P3' && !cleared.has(finding.key));
}

function canRepairFindings(task, review, history) {
  const findings = actionableFindings(unresolvedFindings(review));
  if (review.status !== 'complete' || !findings.length || !repairBudget(history, { head: task.head_sha }).allowed) return false;
  try { validateChanges(findings.map(({ path: file }) => ({ file, mode: '100644' }))); }
  catch { return false; }
  return true;
}

function publishReview() {
  const task = json(taskFile);
  const pr = prFor(task.repo, task.number);
  if (!currentRevision(task, pr)) return;
  if (reviewRequirements(pr, linkedIssueRequirements(pr, task.repo, true)) !== task.requirements_snapshot) {
    return blocked(task, 'The pull request or linked issue requirements changed during review.', {
      action: 'Request an independent review with the updated requirements on this revision.',
    });
  }
  const result = validateResult(json(resultFile), 'review');
  const findings = canonicalFindings(result.findings, task.context.pr.previous_structured_findings || []);
  const review = { head_sha: task.head_sha, base_sha: task.base_sha, run_id: task.run_id,
    key: task.review_key, retry_key: task.review_retry_key, inputs: task.review_inputs,
    requirements_snapshot: task.requirements_snapshot,
    linked_issues: task.context.pr.linked_issues.filter(item => item.number).map(({ repository, number }) => ({ repository, number })),
    status: result.review_status, findings, checks: task.machine_checks };
  save(path.join(ARTIFACTS, 'review-findings.json'), review);
  const significant = findings.filter(finding => finding.priority !== 'P3');
  const complete = result.review_status === 'complete';
  const clean = complete && !significant.length;
  const repairAllowed = canRepairFindings(task, review, records(commentsFor(task.repo, task.number)));
  const detail = !complete ? result.unresolved[0] : clean ? 'Independent review completed with no unresolved material findings.' :
    significant.length + ' material finding(s). ' + significant.slice(0, 2).map(finding => finding.title).join('. ');
  const posted = summary(task, clean ? 'Verified' : complete ? 'Changes needed' : 'Blocked', {
    detail, checks: task.machine_checks, review, blocker: null, blocked_evidence: !complete ? task.review_key : null,
    pending_requirements: null, ...(clean ? { repair_reservation: null } : {}),
    action: repairAllowed || clean ? '' : complete ? 'Resolve the findings in the linked run before merging.' :
      'Supply the missing evidence described in the linked run before requesting another review.',
  });
  if (!posted) return;
  reviewStatus(task, clean ? 'success' : repairAllowed ? 'pending' : 'failure', clean ?
    'Independent review verified this revision.' : 'See the current PR summary for findings or missing evidence.');
  if (repairAllowed) recordReviewFindings(task, review);
  if (!complete) {
    task.reported = true;
    save(taskFile, task);
    process.exitCode = 1;
  }
}

function reportNoChange(task, result) {
  if (isPR(task)) {
    const saved = records(commentsFor(task.repo, task.number)).findLast(record => record.kind === 'summary')?.review;
    const scopedReview = saved?.run_id === task.review_id && saved.head_sha === task.head_sha &&
      saved.base_sha === task.base_sha && !result.unresolved.length ? saved : null;
    const pr = scopedReview ? prFor(task.repo, task.number) : null;
    const review = scopedReview && scopedReview.requirements_snapshot ===
      reviewRequirements(pr, linkedIssueRequirements(pr, task.repo, true)) ? scopedReview : null;
    if (review) {
      // A separate repair review may disprove a finding. This is review
      // judgment, and cannot become machine-verified test evidence.
      const resolutions = result.finding_verifications.filter(item => ['incorrect', 'already_resolved'].includes(item.status));
      review.resolutions = [...(review.resolutions || []), ...resolutions.map(item =>
        ({ finding_key: item.finding_key, status: item.status, attempt_run_id: task.run_id }))];
    }
    const clean = review?.status === 'complete' && !unresolvedFindings(review).length;
    const posted = summary(task, clean ? 'Verified' : 'Changes needed', { detail: result.summary,
      ...(review ? { review, checks: review.checks || [] } : {}),
      action: clean ? '' : 'See the repair report and verify the unresolved findings before merging.' });
    if (posted) reviewStatus(task, clean ? 'success' : 'failure', clean ?
      'All material findings were independently resolved.' : 'Repair did not publish a verified candidate.');
  } else if (task.mode !== 'manual') {
    comment(task.repo, task.number, { ...task.record, status: result.outcome === 'external_failure' ? 'failed' : 'complete',
      outcome: result.outcome, summary: bounded(result.summary, 1500) },
    safeLine(result.summary, 1200) + '\n\n[Run details](' + runUrl(task) + ')', task.comment_id);
  }
}

function stagePublication() {
  output('prepared', 'false');
  const task = json(taskFile);
  if (isPR(task) && !current(task)) return;
  const result = validateResult(json(resultFile), task.mode);
  if (task.mode === 'repair') validateRepairVerification(result, task.review_findings || []);
  if (!changeOutcome(result)) return reportNoChange(task, result);
  if (result.unresolved.length || result.tests.some(test => test.status === 'failed')) {
    return blocked(task, 'The proposed change has unresolved work or a reported failing check.', {
      action: 'See the run details and resolve the failed check before publishing.',
    });
  }
  const candidate = captureCandidate(task.head_sha);
  const fixed = new Set(result.finding_verifications.filter(item => item.status === 'verified_fixed').map(item => item.finding_key));
  const fixedFindings = (task.review_findings || []).filter(finding => fixed.has(finding.key));
  const regressionRequired = task.mode === 'repair' ?
    repairRequiresRegression(candidate.files, fixedFindings, task.repair_source) :
    appChangeRequiresRegression(candidate.files);
  if (regressionRequired && !candidate.regressionFiles.length) {
    return blocked(task, 'Application change requires regression coverage in the candidate.', {
      action: 'Include a test that exercises the affected behavior.',
    });
  }
  // Only publication fields and the redacted result are needed outside the model job.
  const publication = {
    repo: task.repo, run_id: task.run_id, created_at: task.created_at, default_branch: task.default_branch,
    mode: task.mode, number: task.number, target: task.target, head_sha: task.head_sha, base_sha: task.base_sha,
    branch: task.branch, record: task.record, comment_id: task.comment_id, input_key: task.input_key,
    requirements_snapshot: task.requirements_snapshot,
    request: task.mode === 'manual' ? publicText(redactor()(task.prompt)) : undefined,
  };
  const run = integer(process.env.GITHUB_RUN_ID);
  const attempt = integer(process.env.GITHUB_RUN_ATTEMPT);
  save(candidateFile, { ...candidate, run, attempt, task: publication, result });
  output('digest', sha256(readFileSync(candidateFile)));
  output('attempt', String(attempt));
  output('prepared', 'true');
}

export function pushArguments(task, commit, remote = 'https://github.com/' + task.repo + '.git') {
  return ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    'push', '--porcelain', '--force-with-lease=refs/heads/' + task.branch + ':' + (task.mode === 'repair' ? task.head_sha : ''),
    remote, sha(commit) + ':refs/heads/' + branch(task.branch)];
}

export function publicationState(remoteHead, expected, verified) {
  if (remoteHead === verified) return 'published';
  return remoteHead === expected ? 'ready' : 'superseded';
}

function issueBody(task, result, checks) {
  const reference = task.mode === 'manual' ? '' : '\n\nRefs #' + task.number;
  const request = task.request ? '## Original request\n\n' +
    task.request.split('\n').map(line => '> ' + line).join('\n') + '\n\n' : '';
  return request + '## Proposed change\n\n' + safeLine(result.summary, 1800) + '\n\nVerified checks: ' + checks.join(', ') +
    '\n\n[Verification run](' + runUrl(task) + ')' + reference;
}

function openProposal(task, record) {
  const { title, description } = record.publication;
  const body = task.mode === 'manual' ? description : marker({ kind: 'origin', issue: task.number,
    branch: task.branch, initial_sha: record.output_sha, run_id: task.run_id }) + '\n' + description;
  const pr = gh('repos/' + task.repo + '/pulls', { method: 'POST', body: {
    head: task.branch, base: task.default_branch, title, body, draft: task.mode === 'manual',
  } });
  if (pr.head.sha !== record.output_sha || !sameRepository(pr, task.repo)) {
    throw new Error('The pull request head changed during verified publication');
  }
  return pr;
}

async function publishCandidate() {
  const digest = process.env.CANDIDATE_DIGEST;
  const candidate = readCandidate(candidateFile, digest);
  const { task } = candidate;
  if (task.repo !== repository(process.env.GITHUB_REPOSITORY)) throw new Error('Candidate belongs to another repository');
  task.run_id = candidate.run;
  const receipt = JSON.parse(process.env.CANDIDATE_RECEIPT || 'null');
  if (!verificationValid(candidate, digest, receipt)) throw new Error('Exact candidate verification is missing or failed');
  const result = validateResult(candidate.result, task.mode);
  if (!changeOutcome(result)) throw new Error('Publication requires a verified change');
  const remote = 'https://github.com/' + task.repo + '.git';
  command('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'fetch', '--no-tags',
    '--depth=1', remote, sha(task.head_sha)], { cwd: ROOT });
  const git = restoreCandidate(candidate);
  const subject = authoredTitle(result.title) || 'Repository update';
  const reference = task.mode === 'manual' ? '' : '\n\nRefs #' + task.number;
  const message = subject + '\n\n' + bounded(result.summary, 1800) + reference + '\nRepository-Task: ' + task.mode + '\n';
  const date = new Date(task.created_at).toISOString();
  const commit = sha(git(['-c', 'commit.gpgsign=false', '-c', 'user.name=github-actions[bot]',
    '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit-tree', candidate.tree, '-p', task.head_sha],
  { input: message, env: gitDates(date) }).trim());
  const checks = receipt.checks.map(check => check.name);
  if (receipt.integration) checks.push('integration against ' + receipt.integration.base.slice(0, 12));
  const remoteBranch = remoteBranchFor(task);
  const state = publicationState(remoteBranch?.commit?.sha || '', task.mode === 'repair' ? task.head_sha : '', commit);
  if (task.mode === 'repair') {
    if (state === 'published') return finishRepair(task, commit, checks);
    if (state !== 'ready' || !ownsCurrentRepair(task)) return;
    const pr = prFor(task.repo, task.number);
    if (task.requirements_snapshot &&
        reviewRequirements(pr, linkedIssueRequirements(pr, task.repo, true)) !== task.requirements_snapshot) return;
    if (!sameRepository(pr, task.repo) || remoteBranch?.protected || task.branch === task.default_branch) {
      throw new Error('Branch no longer permits automated publication');
    }
    try { command('git', pushArguments(task, commit, remote), { cwd: ROOT }); }
    catch (error) {
      if (!current(task)) return;
      throw error;
    }
    return finishRepair(task, commit, checks);
  }
  if (gh('repos/' + task.repo).default_branch !== task.default_branch) {
    throw new Error('The default branch changed during verification');
  }
  if (state === 'superseded') throw new Error('The task branch advanced; a maintainer must inspect it before publication');
  if (task.mode !== 'manual' && (!ownedIssueRecord(task) || gh('repos/' + task.repo + '/issues/' + task.number).state !== 'open')) return;
  const publication = { ...task.record, output_sha: commit, status: 'publishing',
    publication: { tree: candidate.tree, title: subject, description: issueBody(task, result, checks) } };
  if (task.mode !== 'manual') {
    task.record = publication;
    comment(task.repo, task.number, publication, 'Publishing verified changes.\n\n[Run details](' + runUrl(task) + ')', task.comment_id);
  }
  if (state === 'ready') command('git', pushArguments(task, commit, remote), { cwd: ROOT });
  const existing = pullRequestsForBranch(task);
  if (existing.length > 1 || existing.some(pr => pr.head.sha !== commit || pr.user?.login !== BOT || pr.base.ref !== task.default_branch)) {
    throw new Error('Existing pull request does not match the verified publication');
  }
  const pr = existing[0] || openProposal(task, publication);
  if (task.mode !== 'manual') {
    comment(task.repo, task.number, { ...task.record, status: 'complete', output_sha: commit, pr: pr.number },
      '**Verified candidate published** · [Pull request #' + pr.number + '](' + pr.html_url + ')\n\n[Verification run](' + runUrl(task) + ')',
      task.comment_id);
  }
  console.log('Published verified candidate at ' + pr.html_url);
}

async function finishRepair(task, commit, checks) {
  const updated = { ...task, head_sha: commit };
  for (let attempt = 0; attempt < 8; attempt++) {
    if (current(updated)) {
      const latest = records(commentsFor(task.repo, task.number)).findLast(record => record.kind === 'summary');
      if (latest?.head_sha !== commit) summary(updated, 'Verified repair pushed', {
        detail: 'Waiting for native PR validation and independent review. GitHub may require approval to start checks.',
        checks,
      });
      break;
    }
    if (!current(task)) return;
    await delay(750);
  }
  console.log('Published verified revision ' + commit);
}

function gitDates(date) {
  return cleanEnvironment({
    GIT_INDEX_FILE: path.join(WORK, 'verify.index'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    GIT_AUTHOR_NAME: BOT, GIT_COMMITTER_NAME: BOT,
    GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
  });
}

function rejectCandidate() {
  const candidate = readCandidate(candidateFile, process.env.CANDIDATE_DIGEST);
  if (candidate.task.repo !== repository(process.env.GITHUB_REPOSITORY)) throw new Error('Candidate belongs to another repository');
  if (isPR(candidate.task) && !ownsCurrentRepair(candidate.task)) return;
  const receipt = JSON.parse(process.env.CANDIDATE_RECEIPT || 'null');
  const failed = [...(receipt?.checks || []), ...(receipt?.integration?.checks || [])].filter(check => check.exit !== 0);
  const setupBlocked = !receipt || failed.some(check => ['dependencies', 'browser setup'].includes(check.name));
  blocked(candidate.task, failed.length ? 'Candidate checks failed: ' + [...new Set(failed.map(check => check.name))].join(', ') + '.' :
    'Required candidate verification did not complete.', {
    action: 'Inspect the verification job in the linked run before retrying.',
    verificationBlocker: setupBlocked ? candidate.task.input_key || candidate.digest || 'candidate-setup' : null,
  });
}

function reportPublicationFailure() {
  const candidate = readCandidate(candidateFile, process.env.CANDIDATE_DIGEST);
  if (candidate.task.repo !== repository(process.env.GITHUB_REPOSITORY)) throw new Error('Candidate belongs to another repository');
  if (isPR(candidate.task) && !ownsCurrentRepair(candidate.task)) return;
  const reason = existsSync(failureFile) ? json(failureFile).message : 'The verified candidate could not be published.';
  blocked(candidate.task, reason, { action: 'Check the publication job and retry it for the same candidate.' });
}

function reportFailure() {
  if (!existsSync(taskFile)) return;
  const task = json(taskFile);
  if (task.reported || (isPR(task) && !current(task))) return;
  blocked(task, existsSync(failureFile) ? json(failureFile).message : 'A required workflow step did not finish.', {
    action: 'Inspect the failed step in the linked run before rerunning.',
  });
}

export function needsUpdatedReview(pr, summaryRecord, requirements) {
  const review = summaryRecord?.review;
  return review?.status === 'complete' && review.head_sha === pr.head.sha && review.base_sha === pr.base.sha &&
    typeof review.requirements_snapshot === 'string' && review.requirements_snapshot !== requirements &&
    summaryRecord.pending_requirements !== requirements;
}

function invalidateReviewEvidence() {
  const repo = repository(process.env.GITHUB_REPOSITORY);
  const event = json(process.env.GITHUB_EVENT_PATH);
  const defaultBranch = branch(gh('repos/' + repo).default_branch);
  const issue = event.action === 'edited' ? event.issue?.number : null;
  const targets = event.pull_request ? [prFor(repo, event.pull_request.number)] :
    pages('repos/' + repo + '/pulls?state=open&base=' + encodeURIComponent(defaultBranch) + '&per_page=100');
  for (const pr of targets) {
    const task = { repo, mode: 'review', number: pr.number, run_id: integer(process.env.GITHUB_RUN_ID),
      head_sha: pr.head.sha, base_sha: pr.base.sha, default_branch: defaultBranch };
    if (!currentRevision(task, pr)) continue;
    const latest = records(commentsFor(repo, pr.number)).findLast(record => record.kind === 'summary');
    if (!latest?.review || (issue && !latest.review.linked_issues?.some(ref => ref.repository === repo && ref.number === issue))) continue;
    const requirements = reviewRequirements(pr, linkedIssueRequirements(pr, repo, true));
    if (!needsUpdatedReview(pr, latest, requirements)) continue;
    reviewStatus(task, 'pending', 'The pull request requirements changed. Waiting for fresh review.');
    gh('repos/' + repo + '/actions/workflows/' + TASK_WORKFLOW + '/dispatches', {
      method: 'POST', body: { ref: defaultBranch, inputs: {
        task: 'review', pr_number: String(pr.number), expected_head_sha: pr.head.sha,
      } },
    });
    const afterDispatch = records(commentsFor(repo, pr.number)).findLast(record => record.kind === 'summary');
    if (needsUpdatedReview(pr, afterDispatch, requirements)) {
      summary(task, 'Waiting for review', {
        detail: 'The pull request or linked issue requirements changed.',
        pending_requirements: requirements, repair_reservation: null,
      });
    }
  }
}

function summarize() {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const task = existsSync(taskFile) ? json(taskFile) : {};
  const results = ['issue', 'review', 'repair', 'deployment', 'manual'].flatMap(mode => {
    const file = path.join(ARTIFACTS, mode + '-result.json');
    if (!existsSync(file)) return [];
    const result = json(file);
    return [mode + ': ' + result.outcome + (mode === 'review' ? ' (' + result.review_status + ')' : ''),
      ...result.tests.map(test => 'Reported by model · ' + test.status + ': ' + test.command),
      ...result.findings.map(finding => finding.priority + ' · ' + finding.path + ':' + finding.line + ' · ' + finding.title),
      ...result.unresolved.map(reason => 'Unresolved · ' + reason)];
  });
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, '# Repository work\n\n' + [
    'Trigger: ' + process.env.GITHUB_EVENT_NAME, 'Task: ' + (task.kind || 'not selected'),
    'Target: ' + (task.number || 'not selected'), 'Revision: ' + (task.head_sha || 'not selected'),
    'Model results recorded: ' + ['issue', 'review', 'repair', 'deployment', 'manual'].filter(mode =>
      existsSync(path.join(ARTIFACTS, mode + '-result.json'))).length,
    ...(task.machine_checks || []).map(check => 'Verified by native CI · ' + check),
    ...results, ...(task.skip_reason ? [task.skip_reason] : []),
    ...(existsSync(failureFile) ? [json(failureFile).message] : []),
  ].map(line => '- ' + safeLine(redactor()(line), 2000)).join('\n') + '\n');
}

async function main() {
  if (process.env.GITHUB_SERVER_URL && process.env.GITHUB_SERVER_URL !== 'https://github.com') throw new Error('Only github.com is configured');
  const action = process.argv[2];
  if (action?.startsWith('prepare-')) return prepare(action.slice('prepare-'.length));
  if (action === 'summary') return summarize();
  if (action === 'invalidate-review-evidence') return invalidateReviewEvidence();
  if (action === 'reserve') return reserve();
  if (action === 'recheck') return recheck();
  if (action === 'publish-review') return publishReview();
  if (action === 'stage-candidate') return stagePublication();
  if (action === 'publish-candidate') return publishCandidate();
  if (action === 'report-publication-failure') return reportPublicationFailure();
  if (action === 'reject-candidate') return rejectCandidate();
  if (action === 'report-failure') return reportFailure();
  throw new Error('Unknown task command');
}

if (process.argv[1] === import.meta.filename) main().catch(error => {
  const reason = redactor()(error.message);
  save(failureFile, { message: reason });
  console.error(reason);
  process.exitCode = 1;
});
