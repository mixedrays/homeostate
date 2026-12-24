---
"@homeostate/store-mobx-state-tree": minor
---

Require `mobx-state-tree` 7.1 or later: the peer range is now `^7.1.0 || ^8.0.0`, up from
`^7.0.0 || ^8.0.0`. On 7.0, with type checking disabled, as in production, one invalid item in a
remote state emptied its whole list or map, and an invalid field of a `types.optional` model reset
the model. The sync engine wrote the result to the room, so the data was lost for every peer, with
no error. An install that pins 7.0 now gets a peer warning, or an install error under strict peer
resolution, and should upgrade to 7.1, which has the same `mobx` peer. An app that has to stay on
7.0 for now can pass `onInvalidSnapshot`, new in this release, which keeps an invalid state from
being applied.
