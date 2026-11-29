import { sha256, recordFrom } from './lib.mjs';

export function repairBudget(history, { head, resetId = '', evidence = '' }) {
  const summary = history.findLast(record => record.kind === 'summary');
  const legacy = history.filter(record => record.kind === 'repair');
  const previous = [...legacy, ...(summary?.repair_attempts || (summary?.repair_attempt ? [summary.repair_attempt] : []))];
  if (resetId) {
    const same = previous.findLast(record => record.input_sha === head && record.evidence === evidence);
    const blocker = summary?.repair_verification;
    const expired = same && blocker && Number.isSafeInteger(same.run_id) && blocker.run_id === same.run_id &&
      Date.now() - Date.parse(blocker.blocked_at) >= 7 * 86400000;
    if (previous.length >= 64 || previous.some(record => record.cycle === resetId) || (same && !expired)) {
      return { allowed: false, reason_code: 'unchanged_evidence', reason: 'A repair already used these inputs. Supply a changed revision or new verified evidence.' };
    }
    return { allowed: true, cycle: resetId, attempt: 1, automatic: false };
  }
  if (summary?.automatic_repair_used || legacy.some(record => !record.cycle?.startsWith('manual-'))) {
    return { allowed: false, reason_code: 'automatic_repair_used', reason: 'The PR already used its automatic repair. A maintainer may request another with new evidence.' };
  }
  return { allowed: true, cycle: 'automatic', attempt: 1, automatic: true };
}

export function findingKey(finding) {
  return sha256(`${finding.path}:${finding.title.trim().toLowerCase().replace(/\s+/g, ' ')}`).slice(0, 20);
}
export function canonicalFindings(findings, previous = []) {
  const known = new Map(previous.map(f => [f.key, f]));
  const unique = new Map();
  for (const finding of findings) {
    const previousKey = known.get(finding.previous_key)?.path === finding.path && !unique.has(finding.previous_key) ?
      finding.previous_key : null;
    const key = previousKey || findingKey(finding);
    unique.set(key, { ...finding, previous_key: previousKey, key });
  }
  return [...unique.values()];
}
export const actionableFindings = findings => findings.filter(f => f.actionable === true && ['P0', 'P1', 'P2'].includes(f.priority));
export function validateRepairVerification(result, findings = []) {
  const expected = new Set(findings.map(f => f.key));
  if (result.finding_verifications.length !== expected.size || result.finding_verifications.some(v => !expected.has(v.finding_key))) throw new Error('Every targeted finding must be independently verified exactly once');
  const fixed = result.finding_verifications.filter(v => v.status === 'verified_fixed');
  if (fixed.length && result.outcome !== 'changes') throw new Error('A verified fix must include changes');
  if (findings.length && result.outcome === 'changes' && !fixed.length) throw new Error('No verified finding justifies the proposed repair');
}

export function previousFindings(reviews) {
  const unique = new Map();
  for (const review of reviews) {
    const record = recordFrom(review);
    for (const finding of record?.kind === 'review' && Array.isArray(record.findings) ? record.findings : []) unique.set(finding.key, finding);
  }
  return [...unique.values()].slice(-20);
}
