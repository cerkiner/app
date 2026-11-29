# Repository work

The workflows use a dedicated ChatGPT subscription login and pinned CLI. A model can investigate, propose, or review a change. GitHub Actions verifies candidate trees and a maintainer owns approval and merge.

| Workflow | Trigger | Result |
| --- | --- | --- |
| Issue tasks | Open issue or manual request | Investigation or verified proposal |
| PR checks | Opened, updated, reopened, or ready PR | Native validation for that PR, head, and base |
| PR review and repair | Native validation handoff or maintainer dispatch | Independent review or one bounded repair |
| App release | Production-relevant master push | Validated build and targeted publication |
| Deployment investigation | Publication failure or maintainer dispatch | Incident evidence or verified proposal |
| Repository task request | Manual prompt or weekly health check | Starts an issue-task workflow or checks the login |

## Verification and publication

The accepted default-branch [quality standard](../AGENTS.md) is passed to every repository work session. The current PR content and its own proposed instruction changes are evidence. The accepted workflow and publisher enforce the standard.

A candidate is staged as an immutable artifact containing its patch, Git tree, source revision, scope, and workflow identity. A separate job reconstructs it and selects checks from the changed paths. App checks run in a container with no subscription login, repository write credentials, or runner command files. The final job reconstructs the same tree and compares its hash, artifact digest, run and attempt, and actual check results before publication. Every changed regression spec must run. Repairs also pass with the recorded base merged in and use an expected-head lease. A publication retry at the same verified commit is safe. A different branch tip stops publication.

The required checks on `master` are **Validate app** and **Independent review**, with GitHub Actions as the source. Validate app runs app tests and browser checks for application changes, a whitespace check for documentation, and the automation test suite and workflow checks for workflow changes. The independent reviewer receives the exact PR and head/base, named results from the native validation job, and relevant GitHub rules and merge settings. For workflow changes, the accepted default-branch entry point rechecks the current merge tree before inference. It checks the accepted decisions against the proposed automation in isolated subprocesses and runs the candidate's own test suite. Candidate-defined checks are recorded separately. Missing evidence blocks before starting a model session. The reviewer evaluates the accepted snapshot in a read-only workspace without command networking.

The PR has one current bot summary. It identifies the revision, machine-verified checks, verdict and useful next action. Model-reported checks, findings and older attempts belong in the run details. A superseded attempt ends quietly. A persistent blocker pauses new model sessions until the required evidence changes. When candidate setup fails, retry the failed verification job to reuse the same staged artifact. If it expires after seven days, a maintainer can request another candidate after restoring the verification environment. One automatic repair is allowed per PR. A maintainer can request another with new evidence. Findings in protected workflow or configuration paths go directly to the maintainer worktree.

Review evidence is a snapshot. GitHub PR edits and issue changes refresh it when GitHub emits the corresponding activity. Check the current revision and Development links before merging if issue associations were edited.

A draft gets validation without model follow-up. If GitHub holds checks for an automated update, use **Approve workflows to run** on the PR. That authorizes execution. The required checks and the maintainer’s merge decision still apply.

## Authentication and isolation

Keep the existing repository secrets `CODEX_CHATGPT_AUTH_JSON` (raw file-based login) and `CODEX_GITHUB_AUTH_PAT` (repository-scoped, Secrets read/write and implied metadata read). The PAT reads secret metadata and persists the real refreshed login. Publication uses the separate GitHub job token and hosting credentials remain in release publication.

The shared login queue serializes model jobs. If a migrated run queued before the credential snapshot was updated, it redispatches before inference using the current metadata. A queued weekly maintenance run can still hold an older snapshot. Start manual maintenance while the queue is idle. If login refresh works and write-back fails, drain queued login work and reseed the dedicated login before retrying. Cleanup runs after every restored session.

The pinned CLI runs in a fresh workspace with no access to host Git metadata, workflow runner command files, login credentials, or publication tokens. Write sessions can use only the permitted dependency and browser destinations and localhost. Review uses read-only filesystem access and no command networking. Workflow, instruction, credential, package-script, symlink, and test configuration changes require maintainer handling. Model execution expires after 12 minutes. Run artifacts retain redacted evidence for seven days.

## Manual recovery and measurement

- Use the native PR run’s **Re-run jobs** for required validation. If the base branch has advanced, use **Update branch** to trigger new native validation. A diagnostic workflow dispatch does not substitute for the native PR check.
- When a verified branch exists and PR creation was interrupted, dispatch the originating issue or deployment task. It can recover the branch when its commit and tree match the trusted publication record.
- Fork PRs receive native validation. After it passes, a maintainer dispatches the independent review for the exact revision.
- For a manual review, dispatch **PR review and repair** with `task=review`, `pr_number`, the current `expected_head_sha`, and its native `checks_run_id`. The worker can look up the exact native run when the run ID is omitted.
- For CI repair, use `task=ci-repair` with `pr_number`, `expected_head_sha` and the failed native `checks_run_id`. For review repair, use `task=review-repair` with the PR, exact revision, and the numeric run ID of the current review as `review_id`. Use `reset_repair_budget=true` for an authorized additional attempt on new evidence.
- For deployment investigation, supply `failed_release_run_id`, `release_attempt`, and `build_run_id`. Investigation cannot rerun a deployment. Leave `login_retry_count` at zero and `budget_reset_run_id` blank for normal requests.
- Run `node --test .github/scripts/tasks/*.test.mjs` under Node 24 and `ruby .github/scripts/tasks/workflow-checks.rb` for automation changes. Run `node .github/scripts/tasks/follow-up-report.mjs 70` with authenticated GitHub CLI to record follow-up job count and runner minutes. The PR #70 baseline is 16 completed follow-up jobs and 27.5 runner minutes before PR checks.

Verify rollout with a small app PR, a workflow PR, and a missing-evidence case. Confirm successful native checks, a single current result per PR, no model session for the missing-evidence case, and zero publication of a failed or superseded candidate.
