---
description: Checks to run before pushing
---

# Validation

Run these before pushing; CI runs the same checks on every PR.

```bash
pnpm format      # CI runs pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm check:packages  # build, pack, typecheck and import each published entry point
```

If you change a peer range, also check both its ends: [peer-ranges.md](peer-ranges.md).

If you change the docs site, also run `pnpm --filter @homeostate/docs build`. The docs workflow builds the site on every PR.

For running one package's script and the other scripts, see the [README](../README.md#scripts).
