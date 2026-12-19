---
"@homeostate/core": patch
---

A `connect()` called while `connect()` runs, such as from a store subscriber, now does nothing, and
the outer call finishes connecting. Before, it connected a second time: the engine sent `"connect"`
twice, and one backend and one store subscription stayed after `disconnect()`.
