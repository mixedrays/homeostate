---
"@homeostate/core": patch
---

A remote change that fails to reach the store is no longer reverted for every peer. After
`backend.read` or the adapter's `setState` threw, the next store notification, even for a local key
only, wrote the store's old state over the peer's change. The engine now retries the change on the
next local or remote change and in `disconnect()`, merged with what the store changed since. A slice
that returns to a `scopeAdapter` is also merged with what peers wrote meanwhile, instead of
overwriting the room.

While the retry fails too, `getStatus().failure` stands and the engine sends no local changes. It
reports the same error again only once a synced key changes. With an adapter that sets `batchWrites`
and no `onError`, that error is now thrown from the microtask, as an uncaught error, so pass
`onError` with such an adapter.

Related fixes:

- A local change merged with a remote one is also written when the merge adds only keys the store
  cannot hold, as with a MobX-State-Tree node.
- A local change merged with a remote one that the store ignores is merged with the next remote
  change and sent, not replaced by it.
- With `schedule`, a remote change that arrives during the engine's own write can no longer be
  reverted by the next local change.
