---
"@homeostate/store-mobx": minor
---

Require `mobx` 6.1 or later: the peer range is now `^6.1.0 || ^7.0.0`, up from `^6.0.0 || ^7.0.0`.
On MobX 6.0, a class store stopped syncing a key once a peer had removed it: MobX let the adapter
delete the field, and nothing observed it when the app assigned it again. And `keys` accepted a
method of an observable object instead of throwing. An install that pins
MobX 6.0 now gets a peer warning, or an install error under strict peer resolution, and should
upgrade MobX.
