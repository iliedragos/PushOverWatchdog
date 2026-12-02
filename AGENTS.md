# Repository conventions for coding agents and code reviewers

## Merging and branch protection

This repository is public and main has an active ruleset. Configure
`branch-up-to-date` as a required status check and require branches to be up
to date before merging. Verify the effective settings rather than assuming
that the workflow or this document enables protection. The ruleset inspected
on 2026-12-02 had an empty required-check list; classic branch protection
could not be read with the available integration.

1. `.github/workflows/branch-up-to-date.yml`: the `branch-up-to-date` check
   runs only on pull requests and fails when the head does not contain main.
2. `.github/workflows/main-freshness.yml`: posts informational `main-freshness`
   commit statuses on pushes to main and PR opening/head changes. This status
   is not a required check. All runs share a single writer concurrency group
   and sweep every open PR against main at execution time, so a replaced
   pending run does not lose a per-PR refresh. The privileged workflow uses
   trusted base code only, never PR checkout or execution.
3. Merge procedure: update the branch from main, complete review and CI on
   that exact head, then independently compare it against current main
   immediately before merging with the head SHA pinned
   (`PUT /repos/{owner}/{repo}/pulls/{n}/merge` with `sha`). If main advanced,
   update the branch and repeat review and CI before merging.

The freshness status is advisory and describes the last known comparison,
not a proof of current main. Unchanged results do not create new status
records. API quota exhaustion, repeated genuine state changes reaching the
per-context write limit, cancellation, skipped runs and main advancing during
a write can still leave an outdated status. Large sweeps are not resumable;
this is a small repository, and failed API calls remain visible. A PR can
edit its own check workflow. The pinned merge SHA does not make the main
recheck atomic; strict branch protection, when configured, adds a server-side
control. Never use informational or skipped checks as proof of freshness.

## CI usage

Commits on pull request branches use `[skip ci]` until code review raises
nothing new. GitHub Actions run only after that. Resolved review threads are
marked resolved as soon as they are fixed. The trusted `pull_request_target`
workflow may publish informational statuses independently of `[skip ci]`.

## Boundaries

Unless the repository owner explicitly decides otherwise for a specific change:

- Do not merge a pull request outside the merge procedure above.
- Do not remove, skip or weaken `branch-up-to-date.yml` to get a merge through.
- Do not push directly to `main` where repository rules require a pull request.
- Do not change runtime or release files as part of guard maintenance.

Record any owner-approved exception in the pull request description before
merging, including the scope, reason and approval reference. An exception
never grants permission to bypass GitHub's enforced rules.
