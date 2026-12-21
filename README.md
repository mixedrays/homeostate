# Homeostate

[![npm](https://img.shields.io/npm/v/@homeostate/core?color=2563eb)](https://www.npmjs.com/package/@homeostate/core)
[![minzipped size](https://img.shields.io/bundlejs/size/%40homeostate%2Fcore?color=2563eb&label=minzipped%20size)](https://bundlejs.com/?q=%40homeostate%2Fcore)
[![downloads](https://img.shields.io/npm/dm/@homeostate/core?color=2563eb)](https://www.npmjs.com/package/@homeostate/core)
[![license](https://img.shields.io/npm/l/@homeostate/core?color=2563eb)](LICENSE)

Make an existing store collaborative. Keep your actions and selectors. Homeostate
syncs the fields you choose with a CRDT document, and your provider exchanges
updates between devices.

[Build a two-tab app](https://homeostate.pages.dev/docs/getting-started) ·
[Try an offline merge](apps/playground-react/README.md) ·
[Choose a store and backend](#packages)

## See two offline edits merge

One person renames a task while another finishes it. Run both peers in one Node.js
process with Zustand and Yjs. No server is needed.

```bash
npm install @homeostate/core @homeostate/store-zustand zustand @homeostate/crdt-yjs yjs
```

Save as `demo.mjs` and run `node demo.mjs`.

```js
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import { createSyncEngine } from "@homeostate/core";
import { createZustandAdapter } from "@homeostate/store-zustand";
import { createYjsBackend } from "@homeostate/crdt-yjs";

function peer(doc) {
  const store = createStore(() => ({ title: "Buy milk", done: false }));
  const engine = createSyncEngine({
    adapter: createZustandAdapter(store),
    backend: createYjsBackend(doc, "tasks"),
  });
  engine.connect();
  return store;
}

const a = new Y.Doc();
const b = new Y.Doc();
const alice = peer(a);
Y.applyUpdate(b, Y.encodeStateAsUpdate(a)); // Join with the same history.
const bob = peer(b);

alice.setState({ title: "Buy oat milk" });
bob.setState({ done: true });

// Reconnect. In a networked app a provider exchanges these updates.
Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
console.log(alice.getState(), bob.getState());
```

Both stores now hold `{ title: "Buy oat milk", done: true }`. Edits to different
fields merge. For concurrent changes to the same field, see
[values and collaborative text](https://homeostate.pages.dev/docs/concepts#strings-and-text).

## Packages

| Package                             | Purpose                                           |
| ----------------------------------- | ------------------------------------------------- |
| `@homeostate/core`                  | Sync engine, persistence, and the contracts below |
| `@homeostate/crdt-yjs`              | Yjs backend                                       |
| `@homeostate/crdt-loro`             | Loro backend                                      |
| `@homeostate/crdt-automerge`        | Automerge backend                                 |
| `@homeostate/store-zustand`         | Zustand adapter and middleware                    |
| `@homeostate/store-redux`           | Redux adapter                                     |
| `@homeostate/store-mobx`            | MobX adapter                                      |
| `@homeostate/store-mobx-state-tree` | MobX-State-Tree adapter                           |
| `@homeostate/store-jotai`           | Jotai adapter                                     |
| `@homeostate/store-valtio`          | Valtio adapter                                    |
| `@homeostate/store-tanstack`        | TanStack Store adapter                            |
| `@homeostate/store-ngrx-signals`    | NgRx Signals adapter                              |
| `@homeostate/persist-indexeddb`     | IndexedDB storage for `createPersistence`         |
| `@homeostate/persist-local-storage` | localStorage storage for `createPersistence`      |
| `@homeostate/react`                 | React hook for a sync engine's status             |
| `@homeostate/tool-devtools`         | Panel to inspect and edit synced state            |
| `@homeostate/tool-simulator`        | Test peers converge on a simulated network        |

`crdt-*` packages implement `CrdtBackend`, `store-*` packages implement `StoreAdapter`, and
`persist-*` packages implement `PersistenceAdapter`. Each lives in `packages/<name>`.

## Apps

Private, under `apps/`:

- [`playground`](apps/playground/README.md) and `playground-{react,angular,vue,svelte}`: demos that share Yjs rooms
- [`playground-whiteboard`](apps/playground-whiteboard/README.md): a collaborative whiteboard with names and live cursors
- [`websocket-server-yjs`](apps/websocket-server-yjs/README.md): y-websocket server for the playgrounds
- [`benchmark-crdt`](apps/benchmark-crdt/README.md), [`benchmark-store`](apps/benchmark-store/README.md), [`benchmark-ui`](apps/benchmark-ui/README.md): backend and render benchmarks, and their viewer
- [`docs`](apps/docs/README.md): docs site, built from `packages/*/docs` and `apps/docs/content`

## Scripts

```bash
pnpm install
pnpm playground   # every playground + WebSocket server; pnpm playground:<react|angular|vue|svelte|whiteboard> for one
pnpm dev          # every app's dev server
pnpm build
pnpm typecheck
pnpm lint
pnpm format
pnpm test
pnpm bench:crdt   # pnpm bench:crdt -- --help for options
pnpm bench:store
pnpm bench:ui     # viewer for saved benchmark reports
pnpm docs         # docs site on http://localhost:5190
```

Run one package's script with `pnpm --filter <name> <script>`.

Contributing (branching, validation, commits, releasing): see [CONTRIBUTING.md](CONTRIBUTING.md).

## Third-party notices

`core` and the `crdt-*` packages include code derived from
[zustand-middleware-yjs](https://github.com/joebobmiles/zustand-middleware-yjs) (MIT, © 2021
Joseph R Miles); see each package's `THIRD_PARTY_NOTICES.md`.
