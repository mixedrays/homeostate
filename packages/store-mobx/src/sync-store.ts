import {
  createSyncEngine,
  type SetupOptions,
  type SyncEngine,
} from "@homeostate/core";
import {
  createMobxAdapter,
  type DataKey,
  type MobxAdapterOptions,
} from "./adapter.js";

/**
 * The `syncMobxStore` options for a store `S`: the backend, the connect mode and the engine's
 * config, whose `filter` is typed by the synced fields, with the store adapter's `keys` or `omit`,
 * which choose those fields.
 */
export type SyncMobxStoreOptions<
  S extends object,
  K extends DataKey<S> = DataKey<S>,
  O extends DataKey<S> = never,
> = Omit<SetupOptions<Pick<S, Exclude<K, O>>>, "keys" | "omit"> &
  MobxAdapterOptions<S, K, O>;

/**
 * Syncs a MobX store, already made observable, with a CRDT backend in one call: it creates the
 * store adapter and the sync engine, connects them unless `connect` is `"manual"`, and returns the
 * engine. `keys` and `omit` choose the synced fields as in {@link createMobxAdapter}. See
 * {@link https://homeostate.pages.dev/docs/store-mobx/introduction#usage | Usage}.
 *
 * @param store - The MobX store instance, already made observable
 * @param options - The backend, the connect mode, the adapter's options and the engine's config
 * @returns The sync engine, connected unless `connect` is `"manual"`
 * @throws When `keys` is not given and the store is not observable, whatever the connect mode
 * @throws TypeError when `keys` lists a computed, an action or function, a field MobX does not
 * observe or a key a class store does not have, whatever the connect mode; the message names
 * the key
 *
 * @example
 * ```typescript
 * import * as Y from "yjs";
 * import { makeAutoObservable } from "mobx";
 * import { createYjsBackend } from "@homeostate/crdt-yjs";
 * import { syncMobxStore } from "@homeostate/store-mobx";
 *
 * class TodoStore {
 *   todos: { id: string; title: string }[] = [];
 *   draft = "";
 *   constructor() { makeAutoObservable(this); }
 * }
 *
 * export const store = new TodoStore();
 * export const engine = syncMobxStore(store, {
 *   backend: createYjsBackend(new Y.Doc(), "shared"),
 *   omit: ["draft"],
 * });
 * ```
 */
export function syncMobxStore<
  S extends object,
  K extends DataKey<S> = DataKey<S>,
  O extends DataKey<S> = never,
>(store: S, options: SyncMobxStoreOptions<S, K, O>): SyncEngine {
  const { backend, connect = "auto", keys, omit, ...config } = options;
  const adapter = createMobxAdapter(store, {
    keys,
    omit,
  } as MobxAdapterOptions<S, K, O>);
  const engine = createSyncEngine({ ...config, backend, adapter });
  if (connect === "auto") engine.connect();
  return engine;
}
