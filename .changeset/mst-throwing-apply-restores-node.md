---
"@homeostate/store-mobx-state-tree": patch
---

A remote state that `applySnapshot` throws for no longer leaves the node partly updated.
MobX-State-Tree assigns a model property by property, so the node kept what came before the throw,
and the next local change wrote that mix to the room, undoing parts of the peer's change for every
peer. The adapter now puts the node back to the state it had, in one MobX batch, so no reaction or
snapshot listener sees the partly applied state, and throws the error as before, whatever
`onInvalidSnapshot` says. Nodes the state had already removed or replaced are created again, so they
lose their volatile state. While the room holds the invalid value, a local change does not apply it
again.
