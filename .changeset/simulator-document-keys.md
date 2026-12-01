---
"@homeostate/tool-simulator": patch
---

`PeerSetup` takes `documentKeys`, a function that returns the document's own top-level keys,
for the lost key check. A key deleted on a Yjs document directly, such as by
`Y.UndoManager.undo()`, while an update waited for an earlier one was reported as lost when the
delete reached another peer, since the backend still showed the key. With
`documentKeys: () => doc.getMap("shared").keys()`, the check sees the delete and leaves the key
out.
