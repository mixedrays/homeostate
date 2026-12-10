---
"@homeostate/core": patch
---

The sync engine treats a top-level key holding `undefined` as absent, as JSON does. Before, a
store with an optional field holding `undefined` had the key deleted and `setState` called on the
first remote change that otherwise matched it. The key now stays in the store, an equal remote
change calls no `setState`, and setting a synced key to `undefined` still deletes it from the
backend.
