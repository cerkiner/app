# Working on this repository

This Angular and Ionic app is built and checked in GitHub Actions before production publication. Trace changes through their normal entry point. Use the existing runtime, deployment, and test conventions.

## Verification

- App code: use Node 24, run `npm ci`, install Chromium with `npx playwright install --no-shell chromium`, then run `npm run build -- --configuration=production`, `npm run test:ci`, and `npm run e2e`. Add or update a regression check that exercises the affected behavior. Record the failing behavior before the fix when it is reproducible.
- Repository automation: run `node --test .github/scripts/tasks/*.test.mjs`, run `ruby .github/scripts/tasks/workflow-checks.rb`, and trace the trigger, inputs, permissions, evidence, and terminal states. A passing app build alone does not verify workflow behavior.
- Documentation: run `git diff --check` and verify changed claims and links against their source.
- For material changes, use a fresh read-only review before publication. On the desktop, use `codex review --base origin/master` for the full committed branch or `codex review --uncommitted` for an uncommitted diff based on the current base. Review the whole candidate again when it changes materially.
- State what was checked on the exact candidate, which checks passed or failed, and what still needs evidence. Separate review judgment from executed checks. A missing required check means the candidate is blocked. Pause repeat runs for a shared blocker until its evidence changes.

## Review focus

- Confirm the proposed change meets the entire issue or task. Check caller compatibility, retries, interrupted publication, stale revisions, and permissions when relevant.
- Keep candidate code and model text separate from trusted evidence and publication credentials. Review evidence and native issue links against the current pull request and revision.
- Production publication follows the existing protected merge and release path. Follow the operating details in [Repository tasks](.github/AUTOMATION.md).
