---
"@homeostate/crdt-loro": patch
---

A write that throws now leaves the document as it was. The backend converted each value while
writing, and loro-crdt cannot abort a transaction, so a value that failed to convert, such as one
under a key whose `text` policy throws, left the edits before it pending in the document. The
next write committed them as a change of their own and sent it to peers, although the engine had
reported the write as failed. It now converts every value before the first edit. A map or list
nested more than 256 levels below the synced map now throws a `RangeError` naming that limit,
instead of overflowing the stack partway through the write, and a `bigint`, which loro-crdt
rejects, a `TypeError`.
