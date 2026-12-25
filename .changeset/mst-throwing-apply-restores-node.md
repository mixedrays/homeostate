---
"@homeostate/store-mobx-state-tree": patch
---

A remote state that `applySnapshot` throws for no longer leaves the node partly updated.
MobX-State-Tree assigns a model property by property, so the node kept what came before the throw,
and the next local change wrote that mix to the room, undoing parts of the peer's change for every
peer. The adapter now puts the node back to the state it had, before any reaction or snapshot
listener runs, and throws the error as before, whatever `onInvalidSnapshot` says. Nodes the state had
already removed or replaced are created again, without their volatile state.
