---
"@homeostate/store-jotai": patch
---

`createJotaiAdapter` and `atomWithSync` reject an array atom and an async atom at compile time.
An array atom made `connect()` throw, and an async atom's promise synced as `{}`, so a remote
change replaced it with an object. Wrap an array in an object, as `atom({ todos: [] })`, or sync
it as one key of a record of atoms.
