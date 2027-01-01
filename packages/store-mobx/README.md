# @homeostate/store-mobx

[![npm](https://img.shields.io/npm/v/@homeostate/store-mobx?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-mobx)
[![minzipped size](https://img.shields.io/bundlejs/size/%40homeostate%2Fstore-mobx?externals=@homeostate/core,mobx&color=2563eb&label=minzipped%20size)](https://bundlejs.com/?q=%40homeostate%2Fstore-mobx&config=%7B%22esbuild%22%3A%7B%22external%22%3A%5B%22%40homeostate%2Fcore%22%2C%22mobx%22%5D%7D%7D)
[![downloads](https://img.shields.io/npm/dm/@homeostate/store-mobx?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-mobx)
[![license](https://img.shields.io/npm/l/@homeostate/store-mobx?color=2563eb)](https://github.com/mixedrays/homeostate/blob/main/packages/store-mobx/LICENSE)

[MobX](https://mobx.js.org) store adapter for
[`@homeostate/core`](https://github.com/mixedrays/homeostate/tree/main/packages/core).
It keeps the observable fields of a store in sync with a CRDT backend such as Yjs, Loro or Automerge.

## Install

```bash
npm install @homeostate/core @homeostate/store-mobx mobx @homeostate/crdt-yjs yjs
```

`mobx` 6.1 or later, or 7, is a peer dependency.

## Usage

Call `syncMobxStore` with the store and the backend. It creates the store adapter and the sync
engine, and returns the engine:

```ts
import * as Y from "yjs";
import { makeAutoObservable } from "mobx";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { syncMobxStore } from "@homeostate/store-mobx";

class TodoStore {
  todos: { id: string; title: string; done: boolean }[] = [];
  filter = "all";
  draft = "";

  constructor() {
    makeAutoObservable(this);
  }

  add() {
    this.todos.push({
      id: crypto.randomUUID(),
      title: this.draft,
      done: false,
    });
    this.draft = "";
  }
}

const store = new TodoStore();

const engine = syncMobxStore(store, {
  backend: createYjsBackend(new Y.Doc(), "shared"),
  omit: ["draft"],
});

engine.disconnect(); // stop syncing
engine.connect(); // sync again
```

The store connects before the helper returns: a room that already has state replaces the store's
synced fields, and an empty room is seeded from the store. With `connect: "manual"`, the app calls
`engine.connect()`.

The helper syncs the store's observable data fields; computeds, actions and fields MobX does not
observe stay local, and so do the fields `omit` names. `keys` syncs only the fields it lists
instead. Make the store observable before calling the helper. Remote changes write only what
differs, inside one action, so unchanged items keep their identity. A class field a peer removes is
set to `undefined`, so type such fields as optional.

The engine writes local changes from inside a MobX reaction, so without its `onError` option a
backend write that fails is logged, not thrown.

See the [documentation](https://homeostate.pages.dev/docs/store-mobx/introduction) for the fields
`keys` accepts, connecting later, `createMobxAdapter` without the helper, and errors.

## License

MIT — see [LICENSE](https://github.com/mixedrays/homeostate/blob/main/LICENSE).
