import type { TextPolicy } from "./diff.js";

export type Unsubscribe = () => void;

/**
 * A plain object, which is what the sync engine and a `CrdtBackend` exchange. Its values are
 * typed `unknown`: they are meant to be JSON, but a store's state may also hold what
 * `JSON.stringify` leaves out or turns into `null`, such as `undefined` or `NaN`.
 */
export type JsonObject = Record<string, unknown>;

/**
 * Any object but an array, another iterable or a promise, which is what a store's state must be
 * and what a caller may pass where a backend takes state, such as `CrdtBackend.write`. Unlike
 * `JsonObject`, it accepts state typed with an `interface`, which has no index signature; arrays,
 * `Map`s, `Set`s, promises, other objects with a `then` method and primitives fail to compile. It
 * is assignable to `JsonObject`, so a backend uses it as one without a cast.
 */
export type JsonObjectInput = {
  // An interface is assignable to an index signature only when its values are `any`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
  [Symbol.iterator]?: never;
  // Anything but a function, so a `then` key may hold data.
  then?:
    | string
    | number
    | boolean
    | null
    | readonly unknown[]
    | (JsonObjectInput & { call?: never });
};

/**
 * Connects a state manager, such as Zustand, Redux or MobX, to the sync engine. The state is an
 * object whose top-level keys sync, as plain JSON; a top-level function, such as an action,
 * stays local. See
 * {@link https://homeostate.pages.dev/docs/concepts#store-adapters | Store adapters}.
 */
export interface StoreAdapter<S extends JsonObjectInput> {
  /**
   * The store's state, an object; the engine throws a `TypeError` for anything else. Change its
   * synced part immutably: a container changed in place looks unchanged and is not written. See
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#object-state | Object state}.
   */
  getState: () => S;

  /**
   * Replace the store's state, for a remote change or to give the store what the backend stores.
   * The engine ignores the store's notifications during the call, then writes back once what the
   * store changed, which must not change again when the same state is applied twice; see
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#write-loops | Write loops} and, for
   * keys the store drops or cannot hold,
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#keys-this-peer-does-not-sync | Keys this peer does not sync}.
   * An adapter whose store must take every change may throw instead, as the Redux adapter does.
   */
  setState: (state: S) => void;

  /** Subscribe to store changes that should be written to the backend. */
  subscribe: (onStoreChange: () => void) => Unsubscribe;

  /**
   * `true` for a store that notifies once per property set, such as a Valtio proxy, so that one
   * change notifies several times. The engine then writes local changes once per microtask;
   * `subscribe` must still notify synchronously, and an adapter that wraps this one must keep the
   * flag. See
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#batched-writes | Batched writes}.
   */
  batchWrites?: boolean;
}

/**
 * Backend that holds the synced subtree in a CRDT or any other replicated store, and exchanges
 * only plain JSON with the engine. See
 * {@link https://homeostate.pages.dev/docs/core/sync-engine#crdtbackend | CrdtBackend}.
 */
export interface CrdtBackend {
  /**
   * Plain JSON snapshot of the synced subtree, which must not alias backend internals. The engine
   * checks that it is an object and makes every object in it plain, so a backend needs no guard.
   */
  read: () => JsonObject;

  /**
   * Make the backend equal to `next`, the whole synced subtree, in one atomic transaction.
   * `previous`, when given, is what the subtree holds now, to diff against instead of reading the
   * document; a backend may ignore it.
   */
  write: (next: JsonObjectInput, previous?: JsonObjectInput) => void;

  /**
   * A value equal (`===`) to an earlier one only if the synced subtree has not changed since,
   * reported or not; `undefined` while the backend cannot tell. Must be cheap: the engine calls
   * it around every write.
   */
  revision: () => unknown;

  /** Notify about changes that did not come through this backend's own `write`. */
  subscribe: (onRemoteChange: () => void) => Unsubscribe;

  /**
   * Which strings the backend keeps as its text type, by their path from the synced subtree's
   * root; absent when it keeps none. The engine merges these by UTF-16 unit, and replaces every
   * other string whole.
   */
  readonly text?: TextPolicy;
}

/**
 * Configuration options for the sync engine, typed by the store's state `S`, which
 * `createSyncEngine` takes from the store adapter. A key is synced when `keys` lists it or `omit`
 * does not name it, and `filter` keeps it; give `keys` or `omit`, not both. See
 * {@link https://homeostate.pages.dev/docs/core/sync-engine#syncengineconfig | SyncEngineConfig}.
 */
export type SyncEngineConfig<S extends JsonObjectInput = JsonObject> = {
  /**
   * Decides by name whether a top-level key that `keys` and `omit` allow is synced, including
   * keys the backend holds that `S` does not declare. A key the store holds as a function is
   * never synced.
   */
  filter?: (key: keyof S & string) => boolean;
  /**
   * Whether `connect()` writes, in one write, each synced key the store holds and the backend
   * lacks. Defaults to `true`. Either way, a key the backend holds wins over the store's value.
   */
  seed?: boolean;
  /**
   * Coalesces remote changes: the first one hands `schedule` a `flush` to call later, such as
   * `(flush) => queueMicrotask(flush)`, and all of them until then are applied with one read and
   * one `setState`. See
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#coalescing-remote-changes | Coalescing remote changes}.
   */
  schedule?: (flush: () => void) => void;
  /**
   * Receives what the store adapter or the backend throws once connected, instead of the side
   * that notified. `connect()` still throws. See
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#reporting-errors | Reporting errors}.
   */
  onError?: (error: unknown, source: SyncErrorSource) => void;
} & (
  | {
      /** The only keys to sync, if `filter` keeps them. */
      keys: readonly (keyof S & string)[];
      omit?: never;
    }
  | {
      keys?: never;
      /**
       * Keys to keep local; every other key `filter` keeps is synced, including one the
       * backend holds that `S` does not declare.
       */
      omit?: readonly (keyof S & string)[];
    }
);

/**
 * The options `createSyncEngine` takes: the backend, the store adapter and the sync engine's
 * config. `S` is the store's state, which `createSyncEngine` takes from `adapter`.
 */
export type SyncEngineOptions<S extends JsonObjectInput = JsonObject> =
  SyncEngineConfig<S> & {
    backend: CrdtBackend;
    adapter: StoreAdapter<S>;
  };

/**
 * The options every setup helper, such as the Zustand `homeostate` middleware, takes: the
 * backend, the connect mode and the sync engine's config, typed by the store's state `S`. See
 * {@link https://homeostate.pages.dev/docs/core/sync-engine#setupoptions | SetupOptions}.
 */
export type SetupOptions<S extends JsonObjectInput = JsonObject> =
  SyncEngineConfig<S> & {
    backend: CrdtBackend;
    /**
     * `'auto'` (default): the helper connects once the store is ready. `'manual'`: the app calls
     * `connect()`, such as once the document holds the room, and until then neither side is
     * touched.
     */
    connect?: "auto" | "manual";
  };

/**
 * What an error reported to `onError` came from:
 * - `'store'`: the store adapter's `getState` or `setState`, or a store that keeps changing
 *   what it is given (see `WriteLoopError`)
 * - `'backend'`: the backend's `read` or `write`
 */
export type SyncErrorSource = "store" | "backend";

/**
 * What the sync engine has just handled, as `SyncEngine.subscribe` reports it: a local change, a
 * remote change, a `connect()`, a `disconnect()`, or a failure it recorded. See
 * {@link https://homeostate.pages.dev/docs/core/sync-engine#sync-events | Sync events}.
 */
export type SyncEvent = "local" | "remote" | "connect" | "disconnect" | "error";

/**
 * What went wrong in the sync engine, as `SyncStatus.failure` holds it, with or without
 * `onError`.
 */
export interface SyncFailure {
  /** What was thrown. It may be anything, `undefined` included. */
  readonly error: unknown;
  /**
   * What the error came from, as `onError` is told. Missing when the error came from neither the
   * store adapter nor the backend, such as an error thrown by `filter`, `schedule` or `onError`
   * itself.
   */
  readonly source?: SyncErrorSource;
}

/**
 * The sync engine's own state, as `SyncEngine.getStatus` returns it. It says nothing about the
 * network: a provider that is offline changes no field. See
 * {@link https://homeostate.pages.dev/docs/core/sync-engine#sync-status | Sync status}.
 */
export interface SyncStatus {
  /**
   * Whether the engine is done reconciling and subscribed to the store and the backend, so that a
   * local change is written.
   */
  readonly connected: boolean;
  /**
   * The failure the engine has not recovered from, or `null`; see
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#what-sets-and-clears-a-failure | What sets and clears a failure}.
   */
  readonly failure: SyncFailure | null;
}

/** Keeps a store and a backend in sync, both ways, while connected; see `createSyncEngine`. */
export interface SyncEngine {
  /**
   * Reconciles the store with the backend, then syncs both ways; does nothing while connected or
   * while it runs, such as when a store subscriber calls it.
   */
  connect: () => void;
  /** Stops syncing after a pending apply or queued write runs; does nothing while disconnected. */
  disconnect: () => void;
  /**
   * The engine's status, current whenever it is read. It is frozen, and the same object until a
   * field changes, so comparing by identity tells whether it changed. See
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#sync-status | Sync status}.
   */
  getStatus: () => SyncStatus;
  /**
   * A new object holding the store's synced keys with the store's own values, connected or not.
   * See {@link https://homeostate.pages.dev/docs/core/sync-engine#synced-state | Synced state}.
   */
  getSyncedState: () => Record<string, unknown>;
  /**
   * Calls `listener` after every sync event until unsubscribed, across reconnects. What a listener
   * throws goes to `console.error`. See
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#sync-events | Sync events}.
   */
  subscribe: (listener: (event: SyncEvent) => void) => Unsubscribe;
}

/**
 * A CRDT document seen as binary updates, which is what persistence stores. `crdt-*`
 * packages implement it next to their `CrdtBackend`. Persisting the document rather than the
 * JSON state keeps its history, so a restored document merges with its peers instead of
 * competing with them.
 */
export interface PersistableDoc {
  /** Encode the whole document as one update that `apply` accepts. */
  encode: () => Uint8Array;

  /**
   * Merge an update or an `encode()` result into the document. Applying the same update
   * twice, or updates out of order, must be safe. Throw for bytes it cannot apply, such as
   * another CRDT library's update, so `createPersistence` keeps them in storage.
   */
  apply: (update: Uint8Array) => void;

  /**
   * Report every change to the document, local or from a peer, as an update `apply`
   * accepts. Changes made by `apply` itself are not reported, but a change made in response
   * while `apply` runs, such as a sync engine's write, is reported.
   *
   * The listener copies the update before it returns, so the document may reuse or mutate the
   * array, or the buffer behind a subarray, afterwards.
   */
  subscribe: (onUpdate: (update: Uint8Array) => void) => Unsubscribe;
}

/** What a `PersistenceAdapter` holds under one key. */
export interface StoredUpdates {
  /** Every stored update, oldest first; empty when nothing is stored. */
  updates: Uint8Array[];
  /** Position of the newest update, handed back to `compact`; 0 when nothing is stored. */
  version: number;
}

/**
 * Storage for persisted documents: an append-only log of updates per key.
 * `persist-*` packages implement it for localStorage and IndexedDB.
 */
export interface PersistenceAdapter {
  /** Read every update stored under `key`. */
  load: (key: string) => Promise<StoredUpdates>;

  /** Store one more update under `key`. */
  append: (key: string, update: Uint8Array) => Promise<void>;

  /**
   * In one atomic step, remove the updates under `key` up to and including `version`, and
   * store `snapshot`. Updates appended after the `load` that returned `version` must be kept.
   */
  compact: (
    key: string,
    snapshot: Uint8Array,
    version: number,
  ) => Promise<void>;

  /** Remove everything stored under `key`. */
  clear: (key: string) => Promise<void>;
}

export interface PersistenceConfig {
  /** Name the document is stored under, such as its room name. */
  key: string;
  /**
   * Number of appended updates after which the stored log is merged into one snapshot;
   * defaults to 100. With `Infinity`, the log is compacted only on load and to repair a failed
   * write.
   */
  compactAfter?: number;
  /**
   * Called once for each storage failure and each stored update that cannot be applied, as it
   * happens; defaults to `console.error`. It only observes: what it throws is logged with
   * `console.error`, and storage work goes on.
   */
  onError?: (error: unknown) => void;
}

/** What `Persistence.stats()` reports about the stored document. */
export interface PersistenceStats {
  /** Stored updates, compacted snapshots included. */
  updates: number;
  /** Their total size in bytes, as handed to the adapter. */
  bytes: number;
}

/**
 * How the initial load of `createPersistence` restored the document, as `whenLoaded` resolves
 * with it: nothing stored, every update applied, some not applied (`errors`), or storage not read
 * (`error`). See
 * {@link https://homeostate.pages.dev/docs/core/persistence#persistenceloadresult | PersistenceLoadResult}.
 */
export type PersistenceLoadResult =
  | { status: "empty" }
  | { status: "loaded" }
  | { status: "partial"; errors: unknown[] }
  | { status: "failed"; error: unknown };

/**
 * A document kept in storage by `createPersistence`. Its methods reject with the error `onError`
 * already received, and a promise left unawaited never becomes an unhandled rejection. See
 * {@link https://homeostate.pages.dev/docs/core/persistence#persistence | Persistence}.
 */
export interface Persistence {
  /**
   * Resolves with how the stored updates were restored, before the initial snapshot is written;
   * never rejects. See
   * {@link https://homeostate.pages.dev/docs/core/persistence#whenloaded | whenLoaded}.
   */
  whenLoaded: Promise<PersistenceLoadResult>;
  /**
   * Resolves once the work queued so far is done and every update reported so far is stored,
   * after repairing a failed write; rejects while one stays unrepaired. See
   * {@link https://homeostate.pages.dev/docs/core/persistence#flush | flush}.
   */
  flush: () => Promise<void>;
  /**
   * Merge the stored log into one snapshot now, as every `compactAfter` appends do. See
   * {@link https://homeostate.pages.dev/docs/core/persistence#compact | compact}.
   */
  compact: () => Promise<void>;
  /**
   * What is stored, read once every update reported so far has been written. Rejects when
   * storage cannot be read.
   */
  stats: () => Promise<PersistenceStats>;
  /**
   * Stop storing updates, keeping stored data; settles as `flush()` does. See
   * {@link https://homeostate.pages.dev/docs/core/persistence#destroy | destroy}.
   */
  destroy: () => Promise<void>;
  /**
   * Stop storing updates and remove the stored document, even one holding updates that cannot be
   * applied. Rejects with the storage error when it cannot be removed.
   */
  clear: () => Promise<void>;
}
