---
"@homeostate/core": patch
---

`createPersistence` now treats an `adapter.append` that throws before returning its promise like
one that rejects: the failure is repaired with a snapshot, and `flush()` and `destroy()` reject
while it cannot be. Before, they resolved although storage lacked the update.
