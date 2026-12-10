---
"@homeostate/core": patch
---

A store's state must now be an object in the types too: `StoreAdapter`, `createSyncEngine`,
`SyncEngineConfig`, `SyncEngineOptions`, `SetupOptions` and `scopeAdapter` take `S extends
JsonObjectInput`, so array state, which `connect()` already rejected, fails to compile.
`JsonObjectInput` now also rules out promises and other objects with a `then` method; a `then` key
that holds data still compiles. `connect()` now throws a `TypeError` for a promise state as well,
before writing anything, where it synced the promise as `{}`, and its error for an array state
says to wrap the array in an object.
