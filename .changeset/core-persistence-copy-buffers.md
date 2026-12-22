---
"@homeostate/core": patch
---

`createPersistence` and `createMemoryPersistenceAdapter` now copy a Node `Buffer`'s bytes.
They used `slice()`, which on a `Buffer` returns a view, so a provider that reused its buffer
could change an update before it was stored, and the memory adapter's stored bytes changed with
the arrays passed to or returned by it.
