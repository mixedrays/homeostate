---
"@homeostate/tool-simulator": patch
---

Peers that sync different keys converge. When one peer synced a key another kept local through
`keys`, `omit` or `filter`, `differences()` reported the key and `expectConverged()` threw once
the room held it, though core keeps such a key in the room so peers on different app versions can
share it. A peer's store is now compared with its document only on the keys the peer syncs, and
with the first peer's store only on the keys both sync; documents are still compared whole. A
store that cannot hold a key it syncs, such as a MobX class standing in for an older app version,
is still reported at that key: give it `keys` that leave the key out.
