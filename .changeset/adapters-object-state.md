---
"@homeostate/store-redux": patch
"@homeostate/store-tanstack": patch
"@homeostate/store-valtio": patch
"@homeostate/store-zustand": patch
"@homeostate/store-ngrx-signals": patch
---

The store adapters and setup helpers type their state as core's `JsonObjectInput`, so a store
whose state is an array or a promise fails to compile. An array state made `connect()` throw, and
a promise state synced as `{}`. Wrap an array in an object.
