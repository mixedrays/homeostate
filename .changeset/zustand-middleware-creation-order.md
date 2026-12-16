---
"@homeostate/store-zustand": patch
---

The `homeostate` middleware exposes `api.homeostate` to the state creator, where it was
`undefined`. `connect()` or `disconnect()` called there takes effect once the store is created.
`store.getInitialState()` returns the creator's state instead of the room's. Zustand passes it to
React's `useSyncExternalStore` as the server snapshot, so a store without `persist` now renders the
creator's defaults on the server, as one with `persist` already did.
