---
description: Branch roles, naming, merging and following up on a PR
---

# Branching

| Branch                   | Role                                                                          |
| ------------------------ | ----------------------------------------------------------------------------- |
| `main`                   | Released code. It changes only through PRs from `develop` and the release PR. |
| `develop`                | Integration branch. Every topic branch merges into it.                        |
| `changeset-release/main` | Version Packages PR, opened by CI ([Releasing](releasing.md#flow)).           |

## Topic branches

- Branch from an up-to-date `origin/develop` and open the PR against `develop`.
- Name branches `<type>/[<number>-]<slug>`: `fix/158-date-syncs-as-empty-object`, `docs/llms-sidebar`.
- `<number>` is optional: a task or issue number.
- `<type>` uses the [commit types](commits.md#types).
- Keep each branch to one change.

## Updating and merging

- To pick up new work, merge `origin/develop` into your branch. Don't rebase a branch you have already pushed.
- PRs are merged with a merge commit.
- When a release is due, `develop` is merged into `main` through a PR.

## Following up on a PR

- PRs, drafts included, can merge at any time. Check the PR's state (`gh pr view <number>`) before pushing a follow-up commit, and afterwards check that the commit reached the PR's head or `develop`.
- If the PR has merged, branch from `origin/develop`, cherry-pick the commit, and open a new PR.
- To build on an unmerged PR, branch from its branch and open your PR as a draft into `develop`. Say in the body which PR merges first, and that until then the diff includes its commits. Set your branch's upstream to its own remote branch, not the base PR's.
