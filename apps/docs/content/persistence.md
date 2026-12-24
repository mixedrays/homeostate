---
description: Keep a synced document in localStorage or IndexedDB, so its state survives reloads, offline starts and every peer leaving the room.
order: 3
---

# Persistence

A sync server such as `y-websocket` keeps each room in memory. When the last peer
disconnects, or the server restarts, the room and its state are gone. Persistence keeps a
copy of the document in each browser: on the next start the page restores it, works offline
from it, and hands it back to the server once it reconnects.

The [persistence API reference](../../../packages/core/docs/persistence.md) has the complete
API.

## What is stored

Persistence stores the CRDT document, not the store's JSON state. A document restored from
its own history merges with its peers like any other replica. Restoring JSON would instead
write the same values again as new operations, and every peer doing that would compete over
the same keys.

Three pieces work together:

| Piece                | Provided by                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createPersistence`  | [`@homeostate/core`](../../../packages/core/docs/persistence.md#createpersistence)                                                                                                                            |
| `PersistableDoc`     | Each CRDT backend: `createYjsPersistable`, `createLoroPersistable`, `createAutomergePersistable`                                                                                                              |
| `PersistenceAdapter` | [`@homeostate/persist-indexeddb`](../../../packages/persist-indexeddb/docs/introduction.md), [`@homeostate/persist-local-storage`](../../../packages/persist-local-storage/docs/introduction.md), or your own |

## Install

```bash install
npm install @homeostate/persist-indexeddb
```

## Usage

Connect once the local restore finishes. If nothing was stored, also wait for the first
successful provider sync, so the store's defaults don't compete with the room. This example uses the [`synced` helper](../../../packages/core/docs/sync-engine.md#what-a-providers-sync-tells),
your store adapter and your app's recovery UI.

```ts
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { createPersistence, createSyncEngine } from "@homeostate/core";
import { createYjsBackend, createYjsPersistable } from "@homeostate/crdt-yjs";
import { createIndexedDbAdapter } from "@homeostate/persist-indexeddb";

const doc = new Y.Doc();
const persistence = createPersistence(
  createYjsPersistable(doc),
  createIndexedDbAdapter(),
  { key: "todos" },
);
const provider = new WebsocketProvider("wss://sync.example.com", "todos", doc);
const engine = createSyncEngine({
  backend: createYjsBackend(doc, "shared"),
  adapter: storeAdapter, // your store's adapter
});

const loaded = await persistence.whenLoaded;
if (loaded.status === "loaded" || loaded.status === "empty") {
  if (loaded.status === "empty") await synced(provider);
  engine.connect();
} else {
  showRecovery(loaded);
}
```

The whole document is stored, including shared types outside the synced map.
A local-only app can skip the provider and its wait. For a first visit that must start
offline, see [Waiting for the provider too](#waiting-for-the-provider-too).

With Zustand middleware, create the store with `connect: "manual"` and use
`useTodos.homeostate.connect()` in place of `engine.connect()` above.

```ts
const useTodos = create<TodoState>()(
  homeostate(creator, {
    backend: createYjsBackend(doc, "shared"),
    connect: "manual",
  }),
);
```

For Jotai's `atomWithSync`, mount the atom at the point where you would call `engine.connect()`.

### Waiting for the provider too

`whenLoaded` tells that the stored document is back, not that the room's state has
arrived. On a first visit nothing is stored, so a peer that seeds then competes with a populated
room. The example above therefore waits for the provider on a first visit, indefinitely if the
server is unreachable; a restored document connects at once. An app whose first visit must work offline
can race the provider against a timeout, which trades safety for an offline start: if the room's
state arrives after the timeout, its values compete with what this peer seeded.

```ts
// Replaces the provider wait in the example above.
if (loaded.status === "empty") {
  await Promise.race([
    synced(provider),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}
```

## Checking what was restored

`whenLoaded` resolves with a `PersistenceLoadResult`, so the app can tell a first visit from a
restored document, and both from a stored log it could not restore:

| `status`    | When                                                                     | Typical start                                       |
| ----------- | ------------------------------------------------------------------------ | --------------------------------------------------- |
| `"empty"`   | Nothing is stored under the key, as on a first visit                     | Connect; the store's defaults seed the document     |
| `"loaded"`  | Every stored update was applied                                          | Connect                                             |
| `"partial"` | Some stored updates could not be applied; `errors` holds what each threw | Offer recovery, or connect with what was restored   |
| `"failed"`  | Storage could not be read; `error` holds why                             | Offer recovery, or continue without the saved state |

```ts
const loaded = await persistence.whenLoaded;
if (loaded.status === "empty" || loaded.status === "loaded") {
  engine.connect();
} else {
  showRecovery(loaded);
}
```

Connecting after `"partial"` or `"failed"` can seed the store's defaults for what was not
restored, as on a first visit; a log that could not be applied stays in storage either way, see
[Unreadable stored updates](#unreadable-stored-updates). To hold writes back instead, leave the
engine disconnected, as above.

The result only describes restoring the document, not storage writes or peers; see
[`PersistenceLoadResult`](../../../packages/core/docs/persistence.md#persistenceloadresult).

## Choosing storage

- **IndexedDB** stores each update as a row, so appending stays cheap as the document grows.
  Use it by default.
- **localStorage** keeps each document as one JSON entry, rewritten on every update and
  limited to about 5 MB per origin. It suits small documents and environments without
  IndexedDB. Pass `sessionStorage` to keep a document only for the tab's session. Tabs take
  turns writing through Web Locks, which need https or localhost; see [Several tabs](#several-tabs).

## The CRDT library's own storage

The backends sync a document however it is stored, so you can keep it with the CRDT library's
own tooling instead of `createPersistence`. As with `whenLoaded`, connect the engine once that
tooling has loaded the document.

| CRDT      | Own storage                                                                                   | How to use it                                             |
| --------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Yjs       | [`y-indexeddb`](https://github.com/yjs/y-indexeddb)                                           | Attach it to the same `Y.Doc`                             |
| Automerge | [automerge-repo](https://automerge.org/docs/reference/repositories/storage/) storage adapters | Pass the `Repo`'s `DocHandle` to `createAutomergeBackend` |
| Loro      | None                                                                                          | Use `createPersistence` with `createLoroPersistable`      |

### Yjs: y-indexeddb

```ts {9,12}
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { WebsocketProvider } from "y-websocket";
import { createSyncEngine } from "@homeostate/core";
import { createYjsBackend } from "@homeostate/crdt-yjs";

const doc = new Y.Doc();

const stored = new IndexeddbPersistence("todos", doc);
const provider = new WebsocketProvider("wss://sync.example.com", "todos", doc);

await stored.whenSynced;
// Give the room a moment, but still start offline.
await Promise.race([
  synced(provider),
  new Promise((resolve) => setTimeout(resolve, 3000)),
]);
createSyncEngine({
  backend: createYjsBackend(doc, "shared"),
  adapter: storeAdapter,
}).connect();
```

It stores the document much as `createPersistence` does: one row per update, merged into one
snapshot on load and once 500 updates pile up. Unlike `createPersistence`:

- `whenSynced` never settles if IndexedDB fails to open, so an app that waits for it never
  connects. Race it against a timeout to start without the stored state instead.
- It has no error callback, no `flush`, `compact` or `stats`, and no localStorage storage.
- `clearData()` resolves before the database is deleted.
- The [devtools](../../../packages/tool-devtools/docs/introduction.md) Storage tab works with
  `createPersistence` only.

### Automerge: automerge-repo

A `Repo` stores its documents through a storage adapter, such as `IndexedDBStorageAdapter` from
`@automerge/automerge-repo-storage-indexeddb`, and syncs them through network adapters, so it
replaces both `createPersistence` and the provider. Pass its `DocHandle` to the backend once
`repo.find` has loaded it:

```ts
const repo = new Repo({
  storage: new IndexedDBStorageAdapter(),
  network: [new BrowserWebSocketClientAdapter("wss://sync.example.com")],
});
const docHandle = await repo.find(url);
createSyncEngine({
  backend: createAutomergeBackend(docHandle, "shared"),
  adapter: storeAdapter,
}).connect();
```

See [With automerge-repo](../../../packages/crdt-automerge/docs/introduction.md#with-automerge-repo)
for the imports and details.

### Loro

Loro has no storage package. Its [persistence guide](https://loro.dev/docs/tutorial/persistence)
suggests storing a snapshot plus the updates since, which is what `createPersistence` does with
`createLoroPersistable`.

## Lifecycle

```ts
await persistence.flush(); // every update so far is written
await persistence.compact(); // merge the stored log into one snapshot now
await persistence.stats(); // { updates, bytes } stored under the key
await persistence.destroy(); // stop storing; the stored document stays
await persistence.clear(); // stop storing and delete the stored document, e.g. on sign-out
```

`whenLoaded` never rejects. If storage is unavailable or fails, the error goes to `onError`
(`console.error` by default) and `whenLoaded` resolves with `"failed"`; see
[Checking what was restored](#checking-what-was-restored).

The other methods reject when their storage work fails, with the error `onError` also
received, so a sign-out can tell whether local data was deleted:

```ts
try {
  await persistence.clear();
} catch (error) {
  showStorageFailure(error); // the stored document is still there
}
```

A promise left unawaited never becomes an unhandled rejection. The API reference says
[how a failed write is repaired](../../../packages/core/docs/persistence.md#repairing-a-failed-write)
and [which failures each method reports](../../../packages/core/docs/persistence.md#which-failures-a-barrier-reports).

## Unreadable stored updates

A stored update can fail to apply: its bytes were damaged, or the key was used before for a
document of another CRDT library. `whenLoaded` then resolves with `"partial"`, and the stored log
is kept as it is, so nothing that failed to restore is deleted. Use a distinct key for each CRDT
library. The
[API reference](../../../packages/core/docs/persistence.md#stored-updates-that-cannot-be-applied)
says what happens on load and on each compaction, and how to recover.

## Several tabs

Tabs of one origin may persist the same key at once. Each update is appended to a log, and
every `compactAfter` updates (100 by default) a tab merges the log into its document and
replaces the part it merged with one snapshot. Updates another tab appended meanwhile are
kept, so no tab loses another's edits:

- **IndexedDB** writes each append and compaction in one transaction.
- **localStorage** has no transactions, so the adapter holds a
  [Web Lock](https://developer.mozilla.org/docs/Web/API/Web_Locks_API) for the key while it
  rewrites the document's entry. Web Locks need https or `localhost`; the
  [adapter's documentation](../../../packages/persist-local-storage/docs/introduction.md#several-tabs)
  says what fails without them, and when `coordination: "single-writer"` is safe instead.

`clear()` deletes the stored document for every tab, but another tab that still persists the
key writes it again with its next update.

## Custom storage

A [`PersistenceAdapter`](../../../packages/core/docs/persistence.md#persistenceadapter-and-storedupdates)
is an append-only log of binary updates per key, with `load`, `append`, `compact` and `clear`.
`compact` must atomically replace the updates up to the version `load` returned with one
snapshot, keeping anything appended since, also by another tab writing the same key.
[`createMemoryPersistenceAdapter()`](../../../packages/core/docs/testing.md#creatememorypersistenceadapter)
from `@homeostate/core/testing` is an in-memory one for tests.
