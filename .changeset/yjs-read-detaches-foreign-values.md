---
"@homeostate/crdt-yjs": patch
---

`read()` now returns a copy of an object or array that other code stored in the shared map by reference. It used to return the stored value itself, so mutating a read result in place, or store state the engine took from it, changed the local document without an update and made replicas diverge. Inside such a value, a class instance or a `Date` now reads as a plain object of its own keys, as peers decode it.
