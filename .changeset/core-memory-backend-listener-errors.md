---
"@homeostate/core": patch
---

A subscriber of `createMemoryBackend` that throws no longer stops the subscribers after it from
hearing a remote change. `receive` calls every subscriber, as Yjs calls every observer, then
throws the first error. Before, a store whose `setState` threw kept a spy subscribed after the
engine from hearing the change, although the state held it.
