---
"@homeostate/store-mobx-state-tree": patch
---

`createMobxStateTreeAdapter` and `syncStateTree` reject an array node, such as `store.todos`, at
compile time; it made `connect()` throw. Sync the model that holds the array instead.
`SnapshotNode<S>` now also types the node's `toJSON`, which is what lets the snapshot type reject
an array node.
