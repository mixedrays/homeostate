---
"@homeostate/core": patch
---

A `Date` or other object with `toJSON` in synced state is now stored as `JSON.stringify` stores
it, a `Date` as its ISO string, and a symbol is left out of an object and stored as `null` in an
array. Before, a `Date`, `Map` or `Set` synced to peers as an empty object, a later `Date` was
never synced, a `toJSON` object lost its `toJSON` result, and a nested symbol threw inside the
CRDT library. `toJsonValue`, `jsonEqual`, `getChanges` with `json: true` and `mergeConcurrent`
follow the same rule, so every backend built on `createCrdtBackend` stores such values this way.
