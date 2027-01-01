---
description: Commit message format, types and scopes
---

# Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org).

```text
type(scope): subject

Optional body: what changed and why.
```

## Subject

- Use the imperative mood, start in lowercase and leave off the trailing period: `fix(core): store Date as JSON.stringify does`.
- Keep it to about 72 characters.

## Types

| Type       | Use for                                           |
| ---------- | ------------------------------------------------- |
| `feat`     | new behavior                                      |
| `fix`      | bug fix                                           |
| `perf`     | performance change, same behavior                 |
| `refactor` | code change, same behavior                        |
| `test`     | tests only                                        |
| `docs`     | documentation, docs site                          |
| `chore`    | tooling, dependencies, release (`chore(release)`) |
| `ci`       | GitHub workflows                                  |
| `build`    | build config                                      |

## Scope

- Name the package or app folder: `core`, `crdt-yjs`, `store-zustand`, `tool-simulator`, `playground-react`, `docs`.
- Leave the scope out when a change spans many packages: `test: cover …`.

## Breaking changes

- Add `!` after the scope: `refactor(core)!: make filter key-only`.
- Add a `BREAKING CHANGE: …` footer that says what changed and how to migrate.
- Add a changeset that describes the break ([Changesets](changesets.md)).

## Body

- Wrap lines at 72 characters.
- Explain the problem and why the change fixes it. Don't list what the diff already shows.

## Granularity

- Give each commit one logical change.
- Split refactors from behavior changes.
