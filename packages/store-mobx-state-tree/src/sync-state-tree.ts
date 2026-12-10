import { addDisposer, isAlive } from "mobx-state-tree";
import {
  createSyncEngine,
  type JsonObject,
  type JsonObjectInput,
  type SetupOptions,
  type SyncEngine,
} from "@homeostate/core";
import {
  createMobxStateTreeAdapter,
  type MobxStateTreeAdapterOptions,
  type SnapshotNode,
} from "./adapter.js";

const DESTROYED_MESSAGE =
  "[homeostate] syncStateTree cannot connect a destroyed node, since nothing could stop its " +
  "sync. Pass a live node to syncStateTree instead.";

/**
 * The `syncStateTree` options for a node whose snapshot is `S`: the backend, the connect mode,
 * the engine's config, whose `filter`, `keys` and `omit` are typed by `S`, and the adapter's
 * `onInvalidSnapshot`.
 */
export type SyncStateTreeOptions<S extends JsonObjectInput = JsonObject> =
  SetupOptions<S> & MobxStateTreeAdapterOptions;

/**
 * Syncs a MobX-State-Tree node, a root instance or a subtree, with a CRDT backend in one call: it
 * creates the store adapter and the sync engine, connects them unless `connect` is `"manual"`, and
 * returns the engine. Destroying the node disconnects the engine. See
 * {@link https://homeostate.pages.dev/docs/store-mobx-state-tree/introduction#usage | Usage} and
 * {@link https://homeostate.pages.dev/docs/store-mobx-state-tree/introduction#the-nodes-lifetime | The node's lifetime}.
 *
 * @param node - The tree node to sync; a root instance or a subtree
 * @param options - The backend, the connect mode, the engine's config and `onInvalidSnapshot`
 * @returns The sync engine, connected unless `connect` is `"manual"`
 * @throws Unless `connect` is `"manual"`, what `engine.connect()` throws, as for a destroyed node
 *
 * @example
 * ```typescript
 * import * as Y from "yjs";
 * import { types } from "mobx-state-tree";
 * import { createYjsBackend } from "@homeostate/crdt-yjs";
 * import { syncStateTree } from "@homeostate/store-mobx-state-tree";
 *
 * const Counter = types
 *   .model({ count: 0 })
 *   .actions((self) => ({ increment() { self.count++; } }));
 *
 * const counter = Counter.create();
 * const engine = syncStateTree(counter, {
 *   backend: createYjsBackend(new Y.Doc(), "shared"),
 * });
 * counter.increment();
 * ```
 */
export function syncStateTree<S extends JsonObjectInput>(
  // `null` and `undefined`: a node in a `types.maybe` prop is typed by the prop's snapshot.
  node: SnapshotNode<S | null | undefined>,
  options: SyncStateTreeOptions<S>,
): SyncEngine {
  const { backend, connect = "auto", onInvalidSnapshot, ...config } = options;
  let alive = isAlive(node);
  // The node itself is never null; only its prop's type is.
  const adapter = createMobxStateTreeAdapter(node as SnapshotNode<S>, {
    onInvalidSnapshot,
  });
  const engine = createSyncEngine({
    ...config,
    backend,
    adapter: {
      getState: () => adapter.getState(),
      // `disconnect()` runs a pending apply. On a dying node, it would run `beforeDestroy` hooks
      // again, and abort the destroy if the remote state does not fit the model.
      setState: (state) => {
        if (alive) adapter.setState(state);
      },
      subscribe: (onStoreChange) => adapter.subscribe(onStoreChange),
    },
  });
  addDisposer(node, () => {
    alive = false;
    engine.disconnect();
  });
  const synced: SyncEngine = {
    ...engine,
    connect: () => {
      if (!alive) throw new Error(DESTROYED_MESSAGE);
      engine.connect();
    },
  };
  if (connect === "auto") synced.connect();
  return synced;
}
