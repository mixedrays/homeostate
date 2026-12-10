---
"@homeostate/core": patch
---

`createPersistence` now copies each update when the document emits it, instead of holding the
emitted array until its asynchronous append runs. A custom `PersistableDoc` that reuses or
mutates its buffer, or emits a subarray of a reused buffer, no longer changes the bytes stored.
`PersistableDoc.subscribe` documents that the document may reuse the array after the listener
returns.
