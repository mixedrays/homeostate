---
"@homeostate/core": patch
---

`connect()` called from a store subscriber while `connect()` runs now does nothing, and the outer
call finishes connecting. Before, it connected a second time: the engine sent `"connect"` twice,
and one backend and one store subscription stayed after `disconnect()`.
