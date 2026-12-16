---
"@homeostate/persist-local-storage": patch
---

An entry that is not a stored log, such as invalid JSON or a value another library wrote under the
key, now makes `load`, `append` and `compact` reject with an error naming the full storage key,
instead of a generic `SyntaxError` or `TypeError`; the `SyntaxError` becomes the error's `cause`. A
damaged base64 update rejects `load` the same way. The entry is left unchanged; call `clear()` to
discard it.
