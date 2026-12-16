---
"@homeostate/store-zustand": patch
---

The `homeostate` middleware exposes `api.homeostate` to the state creator, where it was
`undefined`. `connect()` or `disconnect()` called there takes effect once the store is created.
`store.getInitialState()` returns the creator's state instead of the room's.
