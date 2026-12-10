# @homeostate/store-zustand

[![npm](https://img.shields.io/npm/v/@homeostate/store-zustand?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-zustand)
[![minzipped size](https://img.shields.io/bundlejs/size/%40homeostate%2Fstore-zustand?externals=@homeostate/core,zustand&color=2563eb&label=minzipped%20size)](https://bundlejs.com/?q=%40homeostate%2Fstore-zustand&config=%7B%22esbuild%22%3A%7B%22external%22%3A%5B%22%40homeostate%2Fcore%22%2C%22zustand%22%5D%7D%7D)
[![downloads](https://img.shields.io/npm/dm/@homeostate/store-zustand?color=2563eb)](https://www.npmjs.com/package/@homeostate/store-zustand)
[![license](https://img.shields.io/npm/l/@homeostate/store-zustand?color=2563eb)](https://github.com/mixedrays/homeostate/blob/main/packages/store-zustand/LICENSE)

[Zustand](https://github.com/pmndrs/zustand) store adapter and middleware for
[`@homeostate/core`](https://github.com/mixedrays/homeostate/tree/main/packages/core).
It keeps a Zustand store in sync with a CRDT backend such as Yjs, Loro or Automerge.

## Install

```bash
npm install @homeostate/core @homeostate/store-zustand zustand @homeostate/crdt-yjs yjs
```

`zustand` 4.5 or 5 is a peer dependency.

## Usage

Wrap the state creator with the `homeostate` middleware. The store connects as soon as it
is created, or once `persist` has hydrated it, and the engine is exposed as `store.homeostate`:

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

The second argument holds the options: the `backend`, `connect: "manual"` to leave
`store.homeostate.connect()` to the app, and the sync engine's options. `omit` and `keys` take the
state's key names, so `{ backend, omit: ["draft"] }` keeps a draft on each device. Actions and
other functions in the state are never synced.

Put `persist` inside the middleware, as `homeostate(persist(creator, options), { backend })`;
outside it, creating the store throws. The room wins over the persisted state when the store
connects, so for offline edits persist the CRDT document with
[`createPersistence`](https://homeostate.pages.dev/docs/persistence) instead.

To sync a store you already have, or a nested slice, create the engine yourself with
`createZustandAdapter`. See the
[documentation](https://homeostate.pages.dev/docs/store-zustand/introduction) for connecting later,
the adapter, and combining the middleware with `devtools`, `immer` and `subscribeWithSelector`.

## License

MIT — see [LICENSE](https://github.com/mixedrays/homeostate/blob/main/LICENSE).
