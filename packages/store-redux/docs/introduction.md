---
description: Keep a Redux or Redux Toolkit store in sync with a Yjs, Loro or Automerge document, with the homeostate store enhancer or an adapter for an existing store.
label: Introduction
---

# @homeostate/store-redux

[Redux](https://redux.js.org) store enhancer and adapter for
[`@homeostate/core`](../../core/docs/introduction.md).
It keeps a Redux store in sync with a CRDT backend such as
[Yjs](../../crdt-yjs/docs/introduction.md), [Loro](../../crdt-loro/docs/introduction.md) or
[Automerge](../../crdt-automerge/docs/introduction.md).

## Install

```bash install
npm install @homeostate/core @homeostate/store-redux @reduxjs/toolkit @homeostate/crdt-yjs yjs
```

The adapter does not depend on `redux`: it takes any store with Redux's `getState`,
`dispatch` and `subscribe`. Redux Toolkit, Redux 4 and Redux 5 stores work, and so does a
store made with Zustand's `redux` middleware. Only the types of the `homeostate` enhancer need
`redux`, an optional peer dependency that Redux Toolkit already installs. For a plain Redux
store, install `redux` instead of `@reduxjs/toolkit`.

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

The store connects when it is created; [Connecting](/docs/concepts#connecting) says how it
reconciles with the room. The enhancer applies remote changes
by dispatching `replaceState`, an action that replaces the whole root state, and wraps the
root reducer in `withHomeostate` to handle it, whatever its shape. It also wraps a reducer
later passed to `store.replaceReducer`.

| Option                                                  | Default  | Description                                                          |
| ------------------------------------------------------- | -------- | -------------------------------------------------------------------- |
| `backend`                                               |          | The `CrdtBackend` the store syncs with                               |
| `connect`                                               | `"auto"` | `"manual"` leaves `store.homeostate.connect()` to the app; see below |
| `omit`, `keys`, `filter`, `seed`, `schedule`, `onError` |          | The engine's `SyncEngineConfig`, typed by the root state             |

Pass the root state type to check the names in `omit` and `keys` against it, so
`homeostate<RootState>({ backend, omit: ["ui"] })` keeps the `ui` slice on each device, and a
misspelled key fails to compile.

Immer-frozen state is fine: the engine never mutates store state in place. Local changes
are sent only when a dispatch produces a new state object.

### Keys the reducer does not know

`replaceState` hands the store every key the room holds, including one a peer on a newer version
of the app adds. `combineReducers` drops a key it has no reducer for on the next action, and warns
about it in development. To the engine that is the store removing a key it held, so that action
deletes the key from the room. List the root reducer's slices in `keys` to keep such a key out of
the store and in the room for the peers that sync it:

```ts
homeostate<RootState>({ backend, keys: ["todos", "ui"] });
```

### Connecting later

With `connect: "manual"`, the store is created without touching the backend, and the app
connects it when it is ready, for example once its provider has received the room's state:

```ts
const store = configureStore({
  reducer: rootReducer,
  enhancers: (getDefaultEnhancers) =>
    getDefaultEnhancers().prepend(homeostate({ backend, connect: "manual" })),
});

provider.once("sync", () => store.homeostate.connect());
```

Until then the store works locally; [Connecting](/docs/concepts#connecting) says what becomes of
the edits made meanwhile.

[Waiting for the room](../../core/docs/sync-engine.md#waiting-for-the-room) says what to wait for,
such as `persistence.whenLoaded`, and why.

### Placing the enhancer

The enhancer dispatches `replaceState` on the store it wraps, so its place among the
enhancers decides whether the middleware sees remote changes:

- **Before the middleware**, with `getDefaultEnhancers().prepend(homeostate(...))`: remote
  changes go through every middleware, as a `store.dispatch` does, so listener middleware,
  sagas and Redux Toolkit's development checks see them. This is the recommended placement.
- **After the middleware**, with `getDefaultEnhancers().concat(homeostate(...))`: the store
  syncs the same way, but remote changes skip the middleware.

With plain Redux, compose the enhancer before `applyMiddleware`:

```ts
import {
  applyMiddleware,
  compose,
  legacy_createStore,
  type StoreEnhancer,
} from "redux";
import type { SyncEngine } from "@homeostate/core";
import { homeostate } from "@homeostate/store-redux";

const store = legacy_createStore(
  rootReducer,
  compose(homeostate({ backend }), applyMiddleware(logger)) as StoreEnhancer<{
    homeostate: SyncEngine;
  }>,
);
```

Redux 5's `compose` types return `unknown` for two or more enhancers, so state what the
composed enhancer adds. A store with no middleware takes the enhancer alone:
`legacy_createStore(rootReducer, homeostate({ backend }))`.

### Without the enhancer

The adapter can also be wired by hand, for example to share one store adapter with other
tools. Wrap the root reducer in `withHomeostate`, then create the adapter and the engine:

```ts
import { combineReducers, configureStore } from "@reduxjs/toolkit";
import { createSyncEngine } from "@homeostate/core";
import { createReduxAdapter, withHomeostate } from "@homeostate/store-redux";

const store = configureStore({
  reducer: withHomeostate(
    combineReducers({ counter: counter.reducer, ui: ui.reducer }),
  ),
});

const engine = createSyncEngine({
  backend,
  adapter: createReduxAdapter(store),
});
engine.connect();
```

A store of a single slice wraps that slice's reducer the same way:
`withHomeostate(counter.reducer)`. The adapter dispatches `replaceState` on `store.dispatch`,
so remote changes go through the middleware.

The enhancer syncs the root state and cannot take a scoped adapter. To sync a nested slice, or
several slices to several rooms, wire the store by hand as above and wrap `createReduxAdapter` in
[`scopeAdapter`](../../core/docs/sync-engine.md#scopeadapter). A dispatch that leaves the slice
unchanged then adds no write.

### Handling the replace action yourself

A reducer case that handles the replace action must return the payload as is: it is the
whole root state. A slice used as the root reducer can handle it in its extra reducers
instead of being wrapped:

```ts
import { replaceState } from "@homeostate/store-redux";

type CounterState = { count: number };

const counter = createSlice({
  name: "counter",
  initialState: { count: 0 } as CounterState,
  reducers: {
    increment: (state) => {
      state.count++;
    },
  },
  extraReducers: (builder) =>
    builder.addCase(
      replaceState<CounterState>,
      (_state, action) => action.payload,
    ),
});
```

A store that already has a replace action of its own passes its action creator instead:
`createReduxAdapter(store, todos.actions.replaced)`. Only the action's `type` is required.

### A remote change the store does not take

The engine hands the adapter only a state that differs from the store's, so a correctly wired
store always ends up with a new root state object. When the dispatch leaves `getState()` the same
object, the adapter throws:

```text
@homeostate/store-redux: dispatching "counter/replaceState" left the store's state unchanged, so the remote change was not applied. Wrap the root reducer in withHomeostate, or make the reducer case for "counter/replaceState" return the payload as the new root state.
```

`connect()` throws it when the room holds state the store must take. While connected, the engine
reports it to `onError` with the source `"store"` and keeps it as the status's failure; without
`onError`, it is thrown to whatever delivered the remote change. Either way the store keeps its
state, the room keeps the remote one, and nothing is written back.

Later local changes to any key stay unsent too, until the store takes the merged state; see
[A remote change that fails](../../core/docs/sync-engine.md#a-remote-change-that-fails). Once it can,
as after a hot reload of the fixed reducer, the next change sends them. Reloading the page loses
them, since `connect()` takes the room's value for every key it holds.

The usual causes:

- The root reducer is not wrapped in `withHomeostate` and has no case for the action, or the
  action's type is misspelled.
- The case changes the Immer draft instead of returning the payload, as
  `Object.assign(state, action.payload)` does. Immer keeps the old object when the change only
  removes a key, since the draft then has nothing new. A case that assigns only the keys it knows
  does the same when a peer adds another.

The enhancer always wraps the root reducer, but two things can still keep the state as it was:

- **Redux DevTools**: while the DevTools show an earlier state, after jumping back in time, or
  with "Lock changes" on, they keep the store's state from changing, so each remote change
  meanwhile throws.
- **Middleware that delays or drops actions**: placed before the middleware, the enhancer
  dispatches `replaceState` through it, and the adapter checks the state as soon as `dispatch`
  returns. Let `REPLACE_STATE` through at once, or place the enhancer after the middleware.

### DevTools and Redux Toolkit checks

Every remote change dispatches an action of type `REPLACE_STATE`,
`"@homeostate/replaceState"`, whose payload is the whole state. To hide it from the Redux
DevTools log, add it to `actionsDenylist`; to keep Redux Toolkit's serializable check from
walking that payload on every remote change, add it to `serializableCheck.ignoredActions`:

```ts
import { homeostate, REPLACE_STATE } from "@homeostate/store-redux";

const store = configureStore({
  reducer: rootReducer,
  devTools: { actionsDenylist: [REPLACE_STATE] },
  middleware: (getDefaultMiddleware) =>
    getDefaultMiddleware({
      serializableCheck: { ignoredActions: [REPLACE_STATE] },
    }),
  enhancers: (getDefaultEnhancers) =>
    getDefaultEnhancers().prepend(homeostate({ backend })),
});
```
