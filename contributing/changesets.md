---
description: When a PR needs a changeset, and how to add one
---

# Changesets

A PR that changes a published package, one under `packages/`, needs a changeset. Packages under
`apps/` are private and are never versioned or published.

In the PR with the change, run `pnpm changeset`, pick the changed packages and bump types, and
write the summary that goes into the changelog. Commit the generated `.changeset/*.md` file.

To see what happens to it after the merge, read [Releasing](releasing.md#flow).
