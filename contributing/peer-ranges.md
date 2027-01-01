---
description: What a peer range promises, and how to check and change it
---

# Peer ranges

The `peerDependencies` in each [`packages/*/package.json`](../packages) are the only list of the
versions a package supports. Every stable version in a range is supported. For each major
version in a range, the oldest and the newest release are tested; those between them are not.

## Checking a range

```bash
pnpm check:peers store-mobx minimum  # or newest
pnpm check:peers all minimum         # every package, about 2 minutes
pnpm check:peers all minimum --since origin/develop
```

With `--since`, it checks only the packages whose own `package.json`, or that of a workspace package
they need, changed since that ref. A change to a file the packages share, which the workflow below
lists under `paths`, still checks them all. Up to four checks run at once.

For each major in the range, the command:

1. Picks the oldest or newest stable release on npm. When one peer constrains another, as
   `mobx-state-tree` does `mobx`, it picks the oldest or newest pair that fits, and leaves out
   pairs of majors that don't. A major left without a pair fails the check. React's types are
   always the newest of its major.
2. Copies the package and the workspace packages it needs to a temporary folder, builds them
   there against the locked versions, as a release does, and then installs the picked ones. Your
   checkout and lockfile stay as they are.
3. Prints the versions the package imports, and fails if they differ from the picked ones or if a
   second copy of a peer is installed.
4. Runs the package's tests, typechecks its source and tests, and runs
   [`check-packages.mjs`](../scripts/check-packages.mjs) on the packed packages.

Tests that need a dev dependency which doesn't fit the picked versions are skipped, and the output
names them. The locked Redux Toolkit needs Redux 5.0.1, so on Redux 4 and on 5.0.0 only the tests of
`store-redux` that use plain Redux run.

The output ends with one command per run that repeats it with the same versions:

```bash
pnpm check:peers store-mobx-state-tree mobx-state-tree@7.1.0 mobx@6.3.0
```

Any other versions work too. If such a run fails, it leaves the temporary folder in place and
prints its path, so you can debug there.

## In CI

The [Peer ranges workflow](../.github/workflows/peers.yml) runs both ends every Monday on
`develop`, so a new upstream release is tested within a week, and on demand. A PR that changes a
package manifest or the check itself runs the minimum end only, with `--since`, since a new release
of a peer can break the newest end of any PR. A new release of a peer's types or of a transitive
dependency can still affect it. Other PRs test the locked versions only. GitHub starts the weekly
and on-demand runs only once the workflow is on `main`.

## Changing a range

- **A new major, or an older version**: widen the range, and run both ends.
- **The minimum fails**: find the cause. Fix the package or the test if you can. If the version
  can't work, raise the minimum to the oldest release that passes.
- **The newest fails**: fix the package. If that has to wait, open an issue; don't cap the range
  for a failure that affects only a test.
- **A feature needs a later version than the rest of the package**: keep the range, throw an
  error that names the version, and test that error, as `atomWithSync` in `store-jotai` does.

A changed range needs a changeset for its package ([Changesets](changesets.md)). Use `minor` when
it drops versions, and say what fails on them. Update the versions in the package's README and
docs introduction.
