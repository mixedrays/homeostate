---
"@homeostate/persist-indexeddb": patch
---

The IndexedDB adapter now stores only the viewed bytes of a partial Node `Buffer` view. It used
`slice()`, which on a `Buffer` returns a view, so the whole backing buffer was stored, unrelated
bytes included.
