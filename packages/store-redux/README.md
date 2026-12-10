# @homeostate/store-redux

[![npm](https://img.shields.io/npm/v/@homeostate/store-redux?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-redux)
[![minzipped size](https://img.shields.io/bundlejs/size/%40homeostate%2Fstore-redux?externals=@homeostate/core&color=2563eb&label=minzipped%20size)](https://bundlejs.com/?q=%40homeostate%2Fstore-redux&config=%7B%22esbuild%22%3A%7B%22external%22%3A%5B%22%40homeostate%2Fcore%22%5D%7D%7D)
[![downloads](https://img.shields.io/npm/dm/@homeostate/store-redux?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-redux)
[![license](https://img.shields.io/npm/l/@homeostate/store-redux?color=2563eb)](https://github.com/mixedrays/homeostate/blob/main/packages/store-redux/LICENSE)

[Redux](https://redux.js.org) store enhancer and adapter for
[`@homeostate/core`](https://github.com/mixedrays/homeostate/tree/main/packages/core).
It keeps a Redux store in sync with a CRDT backend such as Yjs, Loro or Automerge.

## Install

```bash
npm install @homeostate/core @homeostate/store-redux @reduxjs/toolkit @homeostate/crdt-yjs yjs
```

Redux Toolkit, Redux 4 and Redux 5 stores work. Only the enhancer's types need `redux`, an
optional peer dependency that Redux Toolkit already installs; for a plain Redux store, install
`redux` instead of `@reduxjs/toolkit`.

## Usage

Add the `homeostate` enhancer to the store. It takes the backend and any sync engine options,
and exposes the sync engine as `store.homeostate`:

```ts
import * as Y from "yjs";
import { configureStore, createSlice } from "@reduxjs/toolkit";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { homeostate } from "@homeostate/store-redux";

const counter = createSlice({
  name: "counter",
  initialState: { count: 0 },
  reducers: {
    increment: (state) => {
      state.count++;
    },
  },
});

const ui = createSlice({
  name: "ui",
  initialState: { dark: false },
  reducers: {
    toggleDark: (state) => {
      state.dark = !state.dark;
    },
  },
});

const store = configureStore({
  reducer: { counter: counter.reducer, ui: ui.reducer },
  enhancers: (getDefaultEnhancers) =>
    getDefaultEnhancers().prepend(
      homeostate({ backend: createYjsBackend(new Y.Doc(), "shared") }),
    ),
});

store.homeostate.disconnect(); // stop syncing
store.homeostate.connect(); // sync again
```

The store connects when it is created; with `connect: "manual"`, the app calls
`store.homeostate.connect()`. The enhancer applies remote changes by dispatching `replaceState`,
and wraps the root reducer in `withHomeostate` to handle it. Placed before the middleware, with
`prepend`, it sends remote changes through every middleware; with `concat` they skip it.

Pass the root state type, as in `homeostate<RootState>({ backend, omit: ["ui"] })`, to check the
names in `omit` and `keys`. List the root reducer's slices in `keys` when peers may run a newer
version of the app: `combineReducers` drops a key it has no reducer for, which deletes the key from
the room.

See the [documentation](https://homeostate.pages.dev/docs/store-redux/introduction) for connecting
later, wiring the adapter without the enhancer, handling the replace action yourself, the error a
store that does not take a remote change throws, and the Redux DevTools.

## License

MIT — see [LICENSE](https://github.com/mixedrays/homeostate/blob/main/LICENSE).
