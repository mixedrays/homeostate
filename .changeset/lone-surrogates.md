---
"@homeostate/core": patch
---

A string or record key holding a lone surrogate, such as an emoji cut in half by `slice`, is now
synced with U+FFFD in its place, as every CRDT library stores it, and the store that wrote it
takes the replaced string too, with a development warning the first time. Before, Yjs peers
received U+FFFD while the writer's document kept the lone surrogate, and on Loro and Automerge
the writer's store kept it while its document and every peer held U+FFFD. `toJsonValue`,
`getChanges` with `json: true` and the memory backend replace lone surrogates the same way,
`jsonEqual` compares a string holding one as U+FFFD, and a text that held one keeps its other
characters when edited.
