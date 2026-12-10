# Branching

| Branch                   | Role                                                                          |
| ------------------------ | ----------------------------------------------------------------------------- |
| `main`                   | Released code. It changes only through PRs from `develop` and the release PR. |
| `develop`                | Integration branch. Every topic branch merges into it.                        |
| `changeset-release/main` | Version Packages PR, opened by CI ([releasing.md](releasing.md)).             |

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
