---
"@homeostate/persist-local-storage": patch
---

A compaction that loaded the log before another tab called `clear()` no longer deletes the updates
stored after it. Each new log now counts its versions from a random number instead of 1, and
`compact` removes updates only when the version it is given is still in the log. `clear()` still
removes the whole entry, and existing entries keep working.
