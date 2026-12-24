---
"@homeostate/tool-simulator": minor
---

`runRandomized` takes `invariants`, the app's own rules for the peers' states, checked after
every step and once the peers have converged. A broken rule fails the run with its seed and
step, so corruption that every peer agrees on no longer passes. `uniqueBy("todos", "id")` makes
one that finds duplicated list items.

Two new actions make changes `randomEdit` never does: `randomMove` reorders a list, and
`randomKeyEdit` adds or removes a top-level key. The default `actions` stay `[randomEdit]`, so
recorded seeds replay the same runs.
