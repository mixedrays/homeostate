---
"@homeostate/tool-simulator": patch
---

The simulated network now copies every update it queues. A document that reused a Node `Buffer`
it had emitted, or the array it returned from `encode()`, could change a message before it was
delivered.
