---
"@homeostate/crdt-loro": patch
---

A subscriber of `createLoroBackend` that throws no longer stops the subscribers after it from
hearing an edit other code left uncommitted, and the error no longer escapes `write`. Every
subscriber is called and each error is reported as an unhandled promise rejection, as loro-crdt
reports it for any other change.
