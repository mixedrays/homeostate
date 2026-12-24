---
"@homeostate/core": patch
---

A remote change that fails to reach the store is no longer reverted for every peer. After
`backend.read` or the adapter's `setState` threw, the next store notification wrote the store's old
state over the peer's change and cleared the failure, even when only a local key had changed. The
engine now reads and applies the remote change again before the next local or remote change and in
`disconnect()`, merged with what the store changed since. A slice that returns to a `scopeAdapter`
is merged with what peers wrote meanwhile instead of overwriting the room.

While the retry fails too, the engine writes nothing and `getStatus().failure` stands, so a store
that keeps rejecting the room's state sends no changes until it takes the merged state. The same
error is reported again only once a synced key changes. With an adapter that sets `batchWrites` and
without `onError`, it is then thrown from the microtask, as an uncaught error, where the write
succeeded before. Pass `onError` with such an adapter.

A local change merged with a remote one is now also written when the merge adds only keys the store
cannot hold. Before, a store that kept its state object then, such as a MobX-State-Tree node, was
taken to have ignored the remote change, and the local change was not written.

A local change merged with a remote one that the store ignores, such as one a MobX-State-Tree node
skips, is no longer replaced by the next remote change, but merged with it and sent.

With `schedule`, a remote change that arrives during the engine's own write is now merged with the
next local change. Before, that change was compared with a state the backend no longer held, and
could revert it.
