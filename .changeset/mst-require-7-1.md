---
"@homeostate/store-mobx-state-tree": minor
---

Require `mobx-state-tree` 7.1 or later: the peer range is now `^7.1.0 || ^8.0.0`, up from
`^7.0.0 || ^8.0.0`. On 7.0, with type checking disabled, as in production, one invalid item in a
remote state emptied its whole list or map, and an invalid field of a `types.optional` model reset
the model. The sync engine wrote the result to the room, so the data was lost for every peer, with
no error. An install that pins 7.0 now fails with npm (`ERESOLVE`), and gets a peer warning or an
error with other package managers. Upgrade to 7.1, which has the same `mobx` peer. Staying on 7.0
needs an override or `--legacy-peer-deps`; there, `onInvalidSnapshot`, new in this release, keeps
an invalid state from being applied. It has a cost: while the room holds an invalid value, every
later remote change is rejected too. With `"skip"`, the next local change then writes the node's
state over them, for every peer; with `"throw"`, local changes stay unsent until the merged state
fits the model.
