# @homeostate/store-mobx-state-tree

[![npm](https://img.shields.io/npm/v/@homeostate/store-mobx-state-tree?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-mobx-state-tree)
[![minzipped size](https://img.shields.io/bundlejs/size/%40homeostate%2Fstore-mobx-state-tree?externals=@homeostate/core,mobx,mobx-state-tree&color=2563eb&label=minzipped%20size)](https://bundlejs.com/?q=%40homeostate%2Fstore-mobx-state-tree&config=%7B%22esbuild%22%3A%7B%22external%22%3A%5B%22%40homeostate%2Fcore%22%2C%22mobx%22%2C%22mobx-state-tree%22%5D%7D%7D)
[![downloads](https://img.shields.io/npm/dm/@homeostate/store-mobx-state-tree?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-mobx-state-tree)
[![license](https://img.shields.io/npm/l/@homeostate/store-mobx-state-tree?color=2563eb)](https://github.com/mixedrays/homeostate/blob/main/packages/store-mobx-state-tree/LICENSE)

[MobX-State-Tree](https://mobx-state-tree.js.org) store adapter for
[`@homeostate/core`](https://github.com/mixedrays/homeostate/tree/main/packages/core).
It keeps a state tree node in sync with a CRDT backend such as Yjs, Loro or Automerge.

## Install

```bash
npm install @homeostate/core @homeostate/store-mobx-state-tree mobx mobx-state-tree @homeostate/crdt-yjs yjs
```

`mobx` 6 or 7 and `mobx-state-tree` 7.1+ or 8 are peer dependencies.

## Usage

Call `syncStateTree` with the node and the backend. It creates the store adapter and the sync
engine, and returns the engine:

```ts
import * as Y from "yjs";
import { types } from "mobx-state-tree";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { syncStateTree } from "@homeostate/store-mobx-state-tree";

const Todo = types.model({
  id: types.identifier,
  title: types.string,
  done: false,
});

const TodoStore = types.model({ todos: types.array(Todo) }).actions((self) => ({
  add(title: string) {
    self.todos.push({ id: crypto.randomUUID(), title });
  },
}));

const store = TodoStore.create();

const engine = syncStateTree(store, {
  backend: createYjsBackend(new Y.Doc(), "shared"),
});

engine.disconnect(); // stop syncing
engine.connect(); // sync again
```

The node connects before the helper returns: a key the room holds replaces the node's value, and
the keys the room lacks are seeded from the node unless `seed` is `false`. With `connect:
"manual"`, the app calls `engine.connect()`. Pass the root instance, or a subtree node whose
snapshot is an object, to sync only that part. Remote changes are applied with `applySnapshot`, so
instances with an identifier are reconciled in place.

Destroying the node, or an ancestor, stops sync. Without the engine's `onError`, a backend write
that fails is logged with `console.error`, not thrown. Pass `onInvalidSnapshot` to keep invalid
values from peers on another version of the model out of the node, or to be told about them. With
`"skip"`, the peer's changes
[can be lost](https://homeostate.pages.dev/docs/store-mobx-state-tree/introduction#remote-state-that-does-not-fit-the-model).

See the [documentation](https://homeostate.pages.dev/docs/store-mobx-state-tree/introduction) for
the node's lifetime, connecting later, wiring the adapter without the helper, errors, and remote
states that do not fit the model.

## License

MIT — see [LICENSE](https://github.com/mixedrays/homeostate/blob/main/LICENSE).
