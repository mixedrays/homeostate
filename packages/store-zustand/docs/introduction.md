---
description: Keep a Zustand store in sync with a Yjs, Loro or Automerge document, with the homeostate middleware or an adapter for an existing store.
label: Introduction
---

# @homeostate/store-zustand

[Zustand](https://github.com/pmndrs/zustand) store adapter and middleware for
[`@homeostate/core`](../../core/docs/introduction.md).
It keeps a Zustand store in sync with a CRDT backend such as
[Yjs](../../crdt-yjs/docs/introduction.md), [Loro](../../crdt-loro/docs/introduction.md) or
[Automerge](../../crdt-automerge/docs/introduction.md).

## Install

```bash install
npm install @homeostate/core @homeostate/store-zustand zustand @homeostate/crdt-yjs yjs
```

`zustand` 4.5 or 5 is a peer dependency.

## Usage

Wrap the state creator with the `homeostate` middleware. The store connects as soon as it
is created, or once [`persist`](#combining-with-other-middlewares) has hydrated it, and the
engine is exposed as `store.homeostate`:

```ts
import * as Y from "yjs";
import { create } from "zustand";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { homeostate } from "@homeostate/store-zustand";

type CounterState = { count: number; increment: () => void };

const doc = new Y.Doc();
const useCounter = create<CounterState>()(
  homeostate(
    (set) => ({
      count: 0,
      increment: () => set((state) => ({ count: state.count + 1 })),
    }),
    { backend: createYjsBackend(doc, "shared") },
  ),
);

useCounter.homeostate.disconnect(); // stop syncing
```

The creator gets the engine as `api.homeostate` too. The store has no state until the creator
returns, so `connect()` or `disconnect()` called there takes effect once the store is created.

`store.getInitialState()` returns the creator's state, as with `persist`, not the room's state the
store connected to. `store.setState(store.getInitialState(), true)` resets the store to its
defaults, and the reset syncs to the room.

The second argument holds the options, as in Zustand's own middlewares:

| Option                                                  | Default  | Description                                                                                                    |
| ------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| `backend`                                               |          | The `CrdtBackend` the store syncs with                                                                         |
| `connect`                                               | `"auto"` | `"manual"` leaves `store.homeostate.connect()` to the app; see below                                           |
| `omit`, `keys`, `filter`, `seed`, `schedule`, `onError` |          | The engine's [`SyncEngineConfig`](../../core/docs/sync-engine.md#syncengineconfig), typed by the store's state |

`omit` and `keys` take the state's key names, so `{ backend, omit: ["draft"] }` keeps a draft
on each device, and a misspelled key fails to compile.

Pass the state type as the example does, with the curried `create<CounterState>()(...)`.
TypeScript cannot infer it through the middleware from a creator that calls `set` or `get`, so
`create(homeostate(...))` types the state as `JsonObjectInput`, whose every key is `any`, and
`omit` and `keys` take any name.

### Connecting later

With `connect: "manual"`, the store is created without touching the backend, and the app
connects it when it is ready, for example once its provider has received the room's state:

```ts
const useCounter = create<CounterState>()(
  homeostate(creator, {
    backend: createYjsBackend(doc, "shared"),
    connect: "manual",
  }),
);

await synced(provider);
useCounter.homeostate.connect();
```

Use the [`synced` helper](../../core/docs/sync-engine.md#what-a-providers-sync-tells) for
y-websocket. Until then the store works locally; [Connecting](/docs/concepts#connecting) says what becomes of
the edits made meanwhile.

[Waiting for the room](../../core/docs/sync-engine.md#waiting-for-the-room) says what to wait for,
such as `persistence.whenLoaded`, and why.

To sync a store you already have, create the engine yourself with `createZustandAdapter`:

```ts
import { createSyncEngine } from "@homeostate/core";
import { createZustandAdapter } from "@homeostate/store-zustand";

const engine = createSyncEngine({
  backend: createYjsBackend(doc, "shared"),
  adapter: createZustandAdapter(useCounter),
});
engine.connect();
```

Only data is synced: actions and other functions in the state stay local, as
[Choosing what to sync](/docs/concepts#choosing-what-to-sync) says.

`homeostate` syncs the store's root and cannot take a scoped adapter. To sync a nested slice, or
several slices to several rooms, wrap `createZustandAdapter` in
[`scopeAdapter`](../../core/docs/sync-engine.md#scopeadapter) and create the engine yourself. With
`persist` on async storage, [wait for hydration](../../core/docs/sync-engine.md#setup-helpers)
before `connect()`.

## Combining with other middlewares

Put `persist` inside `homeostate`:

```ts
import { createJSONStorage, persist } from "zustand/middleware";

const useCounter = create<CounterState>()(
  homeostate(
    persist(
      (set) => ({
        count: 0,
        increment: () => set((state) => ({ count: state.count + 1 })),
      }),
      { name: "counter", storage: createJSONStorage(() => localStorage) },
    ),
    { backend: createYjsBackend(doc, "shared") },
  ),
);
```

| Middleware              | Order                                       | Notes                                         |
| ----------------------- | ------------------------------------------- | --------------------------------------------- |
| `persist`               | Inside: `homeostate(persist(...), options)` | Outside, creating the store throws            |
| `devtools`              | Either; outermost, as Zustand recommends    | Remote changes show up as `anonymous` actions |
| `immer`                 | Either                                      |                                               |
| `subscribeWithSelector` | Either                                      |                                               |

All four together:

```ts
devtools(
  subscribeWithSelector(
    homeostate(persist(immer(creator), persistOptions), { backend }),
  ),
);
```

`persist` outside `homeostate` hydrates the store only after the middleware has connected it,
so the creator's state would overwrite storage, or the persisted state the room. The middleware
detects that order and throws when the store is created, naming the right one.

With `persist` inside, the store connects once it is hydrated: at once with synchronous
storage such as `localStorage`, and after the read with asynchronous storage such as React
Native's `AsyncStorage` or an IndexedDB wrapper. Until then `store.homeostate.getStatus().connected`
is `false`. Calling `store.homeostate.disconnect()` cancels the pending connect, and calling
`store.homeostate.connect()`, as with `connect: "manual"`, connects once hydration has
finished. If hydration fails, the store stays disconnected, and Zustand passes the error to
the callback returned by `onRehydrateStorage`; `store.persist.rehydrate()` retries, and the
store connects once it succeeds.

Calling `store.persist.rehydrate()` on a connected store, for example on the window `storage`
event or after switching the storage key, disconnects it while `persist` reads storage and
reconnects it once the store is hydrated, so the room wins over the rehydrated state as on the
first hydration. If the rehydrate fails, the store reconnects once `rehydrate()` settles, so a
store that was syncing keeps syncing; with several rehydrates in flight, it waits for the
latest. A store the app disconnected, before or during the rehydrate, stays disconnected.

Connecting then works as on any [`connect()`](/docs/concepts#connecting), so edits persisted while
offline are lost when the room already has state; keeping them across a reconnect is not supported
yet. For offline apps, persist the CRDT document with
[`createPersistence`](../../core/docs/persistence.md#createpersistence) instead of the store: the
document records offline edits and merges them with the room's.
