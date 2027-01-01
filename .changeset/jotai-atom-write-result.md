---
"@homeostate/store-jotai": patch
---

On Jotai before 2.17.1, `createJotaiAdapter` and `atomWithSync` accept an atom whose write returns
a value. TypeScript rejected such an atom, though it synced.
