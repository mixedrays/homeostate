---
"@homeostate/tool-devtools": patch
---

The network link now copies a Node `Buffer`'s bytes when it delays an update. It used
`slice()`, which on a `Buffer` returns a view, so a document that reused its buffer could change
an update before it was delivered.
