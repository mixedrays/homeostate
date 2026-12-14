---
"@homeostate/store-mobx-state-tree": patch
---

A remote reorder of a list, such as a moved item, keeps every node. With MobX-State-Tree 7.4 and
8.0, `applySnapshot` matched an array of unchanged length to its nodes by index, so every node
after the move was destroyed and recreated, and every `observer` row re-rendered: a move in a list
of 4000 took about 0.9 s on each peer. Nodes are now matched by identifier, as MobX-State-Tree 9
does.
