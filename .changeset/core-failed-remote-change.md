---
"@homeostate/core": patch
---

A remote change that fails to reach the store is no longer reverted for every peer. After
`backend.read` or the adapter's `setState` threw, the next store notification wrote the store's old
state over the peer's change and cleared the failure, even when only a local key had changed. The
engine now reads and applies the remote change again before the next local or remote change, merged
with what the store changed since. While the retry fails too, it writes nothing and
`getStatus().failure` stands, so a store that keeps rejecting the room's state sends no changes
until it takes the merged state. A slice that returns to a `scopeAdapter` is merged with what peers
wrote meanwhile instead of overwriting the room.

A local change merged with a remote one is now also written when the merge adds only keys the store
cannot hold. Before, a store that kept its state object then, such as a MobX-State-Tree node, was
taken to have ignored the remote change, and the local change was not written.
