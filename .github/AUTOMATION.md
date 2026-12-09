# Repository tasks

The workflows use a ChatGPT subscription login and the pinned CLI. They do not
use API billing, approve PRs, merge code, or deploy from a model session.

## What appears in Actions

| Workflow | Trigger | Work |
| --- | --- | --- |
| Issue tasks | Maintainer opens an issue, a maintainer applies `factory-ready`, or manual recovery | Investigate and implement a focused change or report findings |
| PR checks | New PR revision, including drafts | Validate that exact revision |
| PR review and repair | Explicit handoff after Validate app finishes | Repair failures, or independently review passing changes and fix confirmed findings |
| App release | Production-relevant master push | Validate and publish the retained build |
| Deployment investigation | Failed publication job, or manual recovery | Update the incident and investigate without redeploying |

Issue work runs directly in its workflow. Instructions are literal YAML blocks beside each execution step. Review and CI
repair have different prompts and fresh sessions. A passing-CI review can start a fresh repair session
inside the same follow-up run. A fix returns through normal PR checks. No source
change means no new commit, CI request, or release. Documentation receives review
for coherence, links, examples and consistency with the application.

The existing PR checks workflow starts the existing follow-up workflow from a
separate job without an application checkout. The validation job keeps read-only
permissions. Only repository branches receive this automatic handoff; fork reviews
are started manually. There is no controller, Docker image, or automatic workflow
approval. The handoff verifies the completed Validate app job and exact revision,
even while the enclosing CI workflow is still finishing.

In this flow, Independent review is published by the default-branch worker.
The PR-defined handoff has Actions write permission, not status write permission.
If dispatch fails, that job is red and the required review result remains
unreported, so merging stays blocked. Preparation errors are reported against a
verified PR identity saved before fetching comparison evidence. This POC trusts
repository writers and the decision to approve their workflow changes.

## PR-page approval and results

Issue tasks publish through the repository's GitHub App so a factory-created PR
starts native **PR checks**. The task verifies the issue author's current
repository role or, for other authors, the current role of the latest
`factory-ready` label actor. It checks admission again before publishing a
result, pushing a branch, or opening a PR. A matching publication on a
`factory-issue-<number>` branch can resume
without another implementation session using the recorded revision.

This rollout enables issue publication and CI. Factory branches use the existing
review check and wait on failing CI or material findings until the factory repair
flow is ready. Other publication workflows still use the built-in GitHub token and
may require **Approve workflows to run**. That button starts checks. The PR merge
remains a maintainer decision.

Issue and recovery PRs open without draft status. After validation, **Independent review** appears on
the PR: pending during review or repair, success after a complete review with no
unresolved material findings, and failure/error when work is incomplete or blocked.
Its link opens the relevant run. An incomplete review also fails its workflow job.
Repair commits need fresh checks and review; an old green result never covers a
new revision. Confirmed incorrect or already resolved findings can be cleared;
blocked or unreproduced findings remain blocking.

The master ruleset requires **Independent review** beside **Validate app**.
Comment reviews and repair explanations remain on the PR.

## Authentication

Use the existing repository secrets:

- `CODEX_CHATGPT_AUTH_JSON`: the complete raw file-based ChatGPT auth JSON.
- `CODEX_GITHUB_AUTH_PAT`: a repository-scoped PAT with Secrets read/write and
  implicit Metadata read permission only. It reads auth-secret metadata and saves
  refreshed authentication, never pushes code or publishes reviews.

Authentication is restored outside the project with private directory/file
permissions. The CLI uses that actual file; refreshed contents are piped directly
to `gh secret set` through stdin. All fields are preserved. Digests avoid unchanged
writes. After every model session, persist the actual login file even if the task
failed, provided authentication was restored. Always clean up afterward. Use the
existing persistence and cleanup steps. This includes read-only reviews. A review
followed by repair saves after each session. Persistence reports saved, unchanged,
failed or not attempted. The CLI environment receives neither the PAT nor the
publication token. Hosting credentials exist only in the publication step.

### Issue publisher setup

Install a private GitHub App on this repository with **Contents** and **Pull
requests** read and write permissions. Add its client ID to the
`FACTORY_APP_CLIENT_ID` Actions variable and its private key to the
`FACTORY_APP_PRIVATE_KEY` Actions secret. Create the `factory-ready` issue label
for maintainer triage. The issue workflow checks configuration before starting
implementation and creates a repository-scoped installation token at publication.
The App needs no workflow write permission or branch ruleset bypass.

Every credential-using job shares `codex-login`, with no active cancellation and
`queue: max`. Before restoration, migrated workflows compare the run creation time
with the secret update time, including timestamp equality. A stale queued snapshot
redispatches the same purpose-specific workflow, at most 12 times, before reserving
an execution attempt. This is credential recovery, not a worker or CI dispatch.

**Untouched tutorial limitation:** `run-codex.yml` and the published blog are
unchanged. GitHub captures repository secrets when a run is queued. Another
workflow can refresh the shared login while the tutorial waits, leaving it with
an older copy. A shared concurrency lock prevents simultaneous execution but does
not update that queued copy. Sharing credentials therefore does not completely
solve authentication for the tutorial. Start tutorial experiments only when the
shared queue is idle. The tutorial also retains its existing queue behavior.
No additional framework works around the untouched workflow.

Do not share this login with another machine or repository. If refresh succeeds
but write-back fails, stop queued work, fix PAT access, obtain a new dedicated
login and reseed the raw secret. Hard cancellation or runner loss can prevent
write-back even with always-run persistence. Weekly tutorial maintenance is an
opportunity to refresh, not a guarantee of permanent validity.

## Native execution

The CLI version is `0.169.0`, defined once in `scripts/tasks/execution.mjs` and used
by installation and execution version checks. Only Issue tasks, PR review and
repair, and Deployment investigation install it. Accepted default-branch code
generates the TOML settings outside the proposed workspace. The native CLI receives those settings
explicitly and ignores ambient user configuration and execution rules.

Implementation, repair and deployment investigation can edit the project and
use the native network proxy for the listed package/browser download destinations
and localhost tests. Review uses native read-only filesystem access and command
networking disabled. Read-only restricts writes; it does not necessarily prevent
commands or repository code from executing. There is no custom read/search API.

The workspace is an independent Git repository containing the selected revision
and, for PR work, its comparison commit. The executor verifies HEAD and checks
that Git can read the comparison diff before invoking the model. The review
workspace also contains the ancestors of HEAD for `git log`, `git blame`, and
`git show`. Reviewers can inspect `refs/review/base` and `HEAD` when supplied
patch excerpts are truncated. The workspace has its own Git config and objects.

Authentication, the original checkout's Git metadata, execution configuration,
workflow command files, process credential paths and privileged sockets remain
unavailable to project commands. Publication happens later through accepted helpers with a separate Git
index, hooks disabled, checked paths and an atomic expected-head push. Workflow,
instruction, credential, symlink, package-script and test-configuration changes
require human handling. Native settings do not use managed enterprise policies,
requirements.toml deployment or unrestricted-access fallbacks.

Each invocation gets a clean environment, fresh conversation, separate temporary
session and task-specific permissions. Existing bounded summaries supply context;
implementation conversations are never resumed for review. CLI execution lasts
at most 12 minutes, single-task jobs 25 minutes, and combined review/repair jobs
40 minutes. Artifacts retain sanitized results and execution metadata for seven
days, without authentication, arbitrary stderr or full transcripts.

## State and repairs

Authenticated GitHub Actions bot comments and reviews retain task history. Legacy
state markers are read for compatibility. Copying a marker into a human comment
does not authorize execution or reset attempt counters.

Issue implementation is deduplicated by issue/existing branch PR, completed reviews
by head, CI repairs by run/attempt and cycle, and deployment investigation by source
run/attempt. Incomplete reviews remain incomplete and retryable. A repair reserves
one of three shared attempts before execution. Bot commits preserve the cycle;
a new verified human revision or explicit maintainer reset can start another.
CI and review findings share the budget. Every targeted finding is independently
verified. Application repairs require passing regression coverage; documentation
fixes verify the corrected claims or links without artificial code tests.

The current head is checked again immediately before execution and publication.
Forks receive read-only reviews. Protected/default branches are never repaired
directly. Hosting, credential and infrastructure blockers receive concrete human
actions instead of invented code fixes or repeated attempts.

## Runtime helpers

The task runtime folder contains the task modules, the structured response schema,
and focused tests for issue admission and publication.

| Helper | Purpose |
| --- | --- |
| auth.mjs | Restore the raw login, reject stale queued copies, save changes and clean up. |
| execution.mjs | Install the pinned CLI and run a fresh session with native permissions. |
| tasks.mjs | Collect GitHub context, check eligibility and publish results or changes. |
| state.mjs | Track duplicates, repair budgets, durable reservations and review records. |
| lib.mjs | Supply shared GitHub, validation, filesystem and redaction utilities. |
| validation.mjs | Classify complete changed-file metadata for documentation validation. |
| issue-intake.mjs | Verify issue author or label admission. |
| issue-publication.mjs | Verify the recorded branch and create or recover the App-authored PR. |

The YAML chooses which task runs. Explicit preparation commands check that task's
inputs and eligibility. Publication emits actionable review findings; a later YAML
step decides whether to prepare and run a separate repair. Helpers retain the
substantial credential, GitHub and publication operations. The existing Python
release, incident and FTP helpers remain unchanged.

## Manual recovery

Use the existing Run workflow forms for recovery. These are not approval commands.
Approve held PR checks with the PR-page button. Fork reviews use manual recovery.

- Issue tasks: supply `issue_number`.
- PR review and repair: choose `task=review` and supply `pr_number`. Optionally
  constrain it with `expected_head_sha` and a successful `checks_run_id`.
- CI repair: choose `task=ci-repair`, supply `pr_number` and `checks_run_id`.
  `reset_repair_budget=true` explicitly requests a new maintainer-authorized budget.
- Review repair: choose `task=review-repair`, supply `pr_number`, `review_id`, and
  the exact reviewed `expected_head_sha`.
- PR checks: choose the PR branch as ref, supply `pr_number` and its exact
  `expected_head_sha`. This reruns validation and does not approve a pending run.
  Use the native PR run's rerun controls for its required Validate app check;
  dispatched diagnostic jobs are not a substitute for that native check.
- Deployment investigation: supply `failed_release_run_id`, `release_attempt`,
  and `build_run_id`. The failed workflow and artifact revisions can differ.
  Investigation never redeploys.

Leave `login_retry_count` at zero and `budget_reset_run_id` blank. These fields
preserve bounded stale-login recovery and the original authorized reset request.
The same-workflow retry carries the task, revision and source identifiers forward.

For example, investigate the verified historical publication failure without
uploading anything:

```sh
gh workflow run deployment-investigation.yml --repo cerkiner/app --ref master \
  -f failed_release_run_id=43568290275 -f release_attempt=1 -f build_run_id=43568290275
```

## Verification and rollout

PR checks run the issue publication tests when the task code or relevant
workflows change. Run them locally with
`node --test .github/scripts/tasks/issue-*.test.mjs`. Runtime result validation, permission
checks, authenticated state, repair budgets and publication guards remain.
The normal application build, unit suite and browser suite remain in validation.
PR checks and App release no longer install the model CLI.

Use disposable checks for Git preparation, incomplete review failures, stale
revisions and status mapping, plus the existing application checks and workflow
syntax validation. No permanent automation test harness is added. Report concrete
CLI or runner limitations instead of loosening permissions. Local checks do not
establish that a live subscription session or the complete workflow succeeds.

After configuring the App and merging the workflow, wait for the shared login
queue to drain, then open a small maintainer issue. Verify one App-authored PR,
a native `pull_request` validation run started without workflow approval, and
an independent review on the tested revision. A requested application correction
can then exercise automatic publication after the maintainer merges it; a
documentation-only issue does not deploy. Live success does not eliminate the
untouched tutorial's queued-secret limitation.

Only `CODEX_AUTH_JSON_B64` and `GH_PAT` become obsolete after live verification.
Keep both replacement authentication secrets and every hosting secret.
