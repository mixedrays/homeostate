---
"@homeostate/core": minor
---

Export `createSyncPredicate(config)`, which returns the test the sync engine applies to each
top-level entry to tell whether it is synced: never `__proto__` or a function, then `keys`, `omit`
and `filter`. Given an engine's config, it tells which keys of a store or a backend that engine
syncs, including keys only the backend holds, such as keys an older or newer peer writes.
