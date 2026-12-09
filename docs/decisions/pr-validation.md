# Pull request validation uses the event revision

## Decision

For a native `pull_request` run, check out the merge commit identified by
`GITHUB_SHA`. Before running tests, verify that the checked-out merge commit
has the event's base commit as its first parent and the current PR head as its
second parent. A manually dispatched diagnostic checks out and verifies the
explicitly requested PR head.

## Why

GitHub can deliver an older `pull_request.merge_commit_sha` in the event
payload. In [the run for PR #80](https://github.com/cerkiner/app/actions/runs/48234003280),
the workflow described the new PR head but checked out the previous merge
commit. The application tests could run while the new workflow tests were
skipped.

## Verification

A stale merge commit or mismatched parent must fail before the build. A matching
native merge commit runs validation, including the focused issue workflow tests
when task code changes. Manual diagnostics verify the requested head and stay
separate from the native required check.
