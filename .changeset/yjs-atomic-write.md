---
"@homeostate/crdt-yjs": patch
---

A write that throws now leaves the document as it was. The backend converted each value while
writing, and Yjs never rolls a transaction back, so a value that failed to convert, such as one
under a key whose `text` policy throws, left the edits before it in the document and sent them to
peers, although the engine reported the write as failed. It now converts every value before the
first edit. A map or array nested more than 256 levels below the synced map now throws a
`RangeError` naming that limit, instead of overflowing the stack partway through the write.
