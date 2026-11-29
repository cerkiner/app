import { automationChanged, documentationOnly, documentationPath } from './validation.mjs';
import { sha256 } from './lib.mjs';

export function reviewEvidence({ pr, run, job, proof, files, platform, policy, semanticInputs = {} }) {
  const tuple = run?.pull_requests?.find(entry => entry.number === pr.number);
  const absent = [];
  const nativeTuple = tuple?.head?.sha === pr.head.sha && tuple?.base?.sha === pr.base.sha && tuple?.base?.ref === pr.base.ref;
  const forkProof = !run?.pull_requests?.length && Number.isSafeInteger(pr.head.repo?.id) &&
    run?.head_repository?.id === pr.head.repo.id && run.head_branch === pr.head.ref &&
    proof?.repo === pr.base.repo.full_name && proof?.number === pr.number &&
    proof.head === pr.head.sha && proof.base === pr.base.sha && proof.merge && proof.merge === pr.merge_commit_sha;
  if (!run || run.event !== 'pull_request' || run.head_sha !== pr.head.sha || !(nativeTuple || forkProof)) {
    absent.push('native validation for the current PR, head and base');
  }
  if (!files.length || files.length !== pr.changed_files) absent.push('the full changed-file list');
  const steps = ['Select documentation-only validation'];
  if (documentationOnly(files, pr.changed_files)) {
    steps.push('Check documentation patch whitespace');
  } else {
    steps.push('Build production application', 'Run unit tests', 'Check production rendering and interactions');
  }
  if (automationChanged(files)) {
    steps.push('Run automation tests', 'Check workflow syntax');
    if (!platform || !Array.isArray(platform.branch_rules) || !platform.merge_settings) {
      absent.push('live GitHub rules and merge settings');
    }
  }
  if (job?.conclusion !== 'success' || steps.some(name =>
    job.steps?.filter(step => step.name === name && step.conclusion === 'success').length !== 1)) {
    absent.push('passing results for the required validation steps');
  }
  if (semanticInputs.unavailable?.length) absent.push(...semanticInputs.unavailable);
  return {
    absent,
    // A changed SHA alone does not resolve an environment or evidence blocker.
    blocker: absent.length ? sha256(JSON.stringify([policy, absent])) : null,
    key: sha256(JSON.stringify([pr.number, pr.head.sha, pr.base.sha, run?.id, run?.run_attempt,
      policy, platform, semanticInputs])),
    retryKey: sha256(JSON.stringify([policy, platform, semanticInputs, steps.map(name =>
      [name, job?.steps?.find(step => step.name === name)?.conclusion])])),
    steps,
  };
}

export function reviewReusable(review, inputs, retryKey) {
  return Boolean(review && review.inputs === inputs && (review.status !== 'incomplete' || review.retry_key === retryKey));
}

export function currentRevision(task, pr) {
  return pr?.state === 'open' && !pr.draft && pr.head.sha === task.head_sha &&
    pr.base.repo.full_name === task.repo && pr.base.ref === task.default_branch &&
    (!task.base_sha || pr.base.sha === task.base_sha);
}

export function failedBehaviorStep(job) {
  return job?.steps?.some(step => step.conclusion === 'failure' && [
    'Build production application', 'Run unit tests', 'Check production rendering and interactions',
  ].includes(step.name));
}

export function appChangeRequiresRegression(files) {
  return files.some(file => (file.startsWith('src/') && !documentationPath(file) &&
    !/\.(?:spec|test)\.[^/]+$/.test(file) && !['src/test.ts', 'src/karma.conf.js'].includes(file)) ||
    /^(?:package(?:-lock)?\.json|\.npmrc|angular\.json|tsconfig(?:\.app)?\.json|ngsw-config\.json|\.browserslistrc|\.nvmrc)$/.test(file));
}

export function repairRequiresRegression(files, findings, source) {
  const appCode = files.some(file => !documentationPath(file) && !/\.(?:spec|test)\.[^/]+$/.test(file));
  return appCode && (source === 'ci' || findings.some(finding => !documentationPath(finding.path)));
}

export function normalizeFailureLog(log) {
  return log.split(/\r?\n/)
    .map(line => line.replace(/^[^\t]*\t[^\t]*\t/, '')
      .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, ''))
    .filter(line => /(?:error|fail|assertion|expected|timeout)/i.test(line))
    .map(line => line.replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '')
      .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '')
      .replace(/\b[\d.]+\s*(?:ms|secs?|seconds?)\b/g, '<duration>')
      .replace(/\/actions\/runs\/\d+(?:\/attempts\/\d+)?/g, '/actions/runs/<run>')
      .trim())
    .slice(-25);
}
