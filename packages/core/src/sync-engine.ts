import type {
  JsonObjectInput,
  SyncEngine,
  SyncEngineConfig,
  SyncEngineOptions,
  SyncErrorSource,
  SyncEvent,
  SyncFailure,
  SyncStatus,
  Unsubscribe,
} from "./types.js";
import { keepIdentity } from "./patching.js";
import { mergeConcurrent } from "./merge.js";
import { logError, warnInDevelopment } from "./env.js";
import {
  hasOwn,
  isRecord,
  jsonEntry,
  jsonEqual,
  kindOf,
  PROTO_KEY,
  resolvedJsonEqual,
  toWellFormedState,
} from "./json.js";

/** A store's or backend's state, or a slice; not `JsonObject`, as a store may hold functions. */
type Plain = Record<string, unknown>;

/**
 * The paths of record keys, from the root, at which `a` and `b` differ as JSON would store them.
 * A difference inside an array or a string is at the path of that array or string, since their
 * items are keyed by position.
 */
const changedPaths = (
  a: Plain,
  b: Plain,
  at: string[] = [],
  paths: string[][] = [],
): string[][] => {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key === PROTO_KEY) continue;
    const x = jsonEntry(a, key);
    const y = jsonEntry(b, key);
    if (x === y) continue;
    if (isRecord(x) && isRecord(y)) changedPaths(x, y, [...at, key], paths);
    else if (!resolvedJsonEqual(x, y)) paths.push([...at, key]);
  }
  return paths;
};

/** The value at `path` in `state` as JSON would store it; `undefined` when it would be left out. */
const valueAt = (state: Plain, path: string[]): unknown => {
  let value: unknown = state;
  for (const key of path) {
    if (!isRecord(value)) return undefined;
    value = jsonEntry(value, key);
  }
  return value;
};

/**
 * A copy of `state` holding at each of `paths` what `source` holds there, or nothing where
 * `source` holds nothing. Every container above a path must be a record in both.
 */
const withValuesAt = (
  state: Plain,
  source: Plain,
  paths: string[][],
): Plain => {
  const copy = { ...state };
  for (const path of paths) {
    let to = copy;
    let from = source;
    for (const key of path.slice(0, -1)) {
      to = to[key] = { ...(to[key] as Plain) };
      from = from[key] as Plain;
    }
    const key = path[path.length - 1];
    if (jsonEntry(from, key) === undefined) delete to[key];
    else to[key] = from[key];
  }
  return copy;
};

/**
 * `patched`, the synced state given to the store, with `applied`'s objects at each key the store
 * held and left unchanged (no path in `paths` starts there), even for a store whose `getState`
 * returns copies. Equals `patched` as JSON.
 */
const keptObjects = (
  patched: Plain,
  applied: Plain,
  paths: string[][],
): Plain => {
  const changed = new Set(paths.map(([key]) => key));
  const kept: Plain = {};
  for (const key of Object.keys(patched))
    kept[key] =
      !changed.has(key) && hasOwn(applied, key) ? applied[key] : patched[key];
  return kept;
};

const pathId = (path: string[]): string => JSON.stringify(path);

/** Whether `state` holds a function at `key`, such as an action, which stays local. */
const holdsFunction = (state: object, key: string): boolean =>
  hasOwn(state, key) && typeof (state as Plain)[key] === "function";

/** Whether `held` holds every entry of `state`, each the same value or object. */
const holdsAll = (held: Plain | undefined, state: Plain): boolean => {
  if (held === undefined) return false;
  for (const key of Object.keys(state))
    if (!hasOwn(held, key) || held[key] !== state[key]) return false;
  return true;
};

const withoutKeys = (state: Plain, keys: string[]): Plain => {
  const rest = { ...state };
  for (const key of keys) delete rest[key];
  return rest;
};

/** Returns `value` if it is a non-array object, and throws a `TypeError` naming `contract` otherwise. */
const expectRecord = (
  value: unknown,
  contract: string,
  expected: string,
): Plain => {
  if (isRecord(value)) return value;
  throw new TypeError(
    `${contract} must return ${expected}, got ${kindOf(value)}`,
  );
};

/** Returns `value` if it can be a store's state, and throws a `TypeError` otherwise. */
const expectState = <S>(value: S): S => {
  if (value instanceof Promise)
    throw new TypeError(
      "StoreAdapter.getState() must return an object, got promise",
    );
  if (Array.isArray(value))
    throw new TypeError(
      "StoreAdapter.getState() must return an object, got array: wrap the array in an object, as { items: [...] }",
    );
  return expectRecord(value, "StoreAdapter.getState()", "an object") as S;
};

/** Warned once per engine, when it first replaces a lone surrogate in the store's state. */
const LONE_SURROGATE_MESSAGE =
  "replaced lone surrogates in synced strings or keys with U+FFFD, in the store as in the " +
  "backend, as every CRDT library stores them. A lone surrogate is half of a character such as " +
  "an emoji, as cutting a string by UTF-16 length with `slice` or `substring` leaves it; cut by " +
  "code point instead, such as with `Array.from(text).slice(0, n).join('')`.";

/** The statuses that hold no failure, shared so that equal fields mean the same object. */
const DISCONNECTED: SyncStatus = Object.freeze({
  connected: false,
  failure: null,
});
const CONNECTED: SyncStatus = Object.freeze({
  connected: true,
  failure: null,
});

/**
 * Applies in a row that contradict a path before its write-back stops; see `countContradictions`.
 * Peers appending concurrently to a log whose length another key stores contradicted that key up
 * to 5 times in a row; a loop contradicts it on every apply.
 */
const LOOP_THRESHOLD = 6;

/** Why the engine stopped writing back `paths`, and what the store must do instead. */
const loopMessage = (paths: string[][]): string =>
  `stopped writing back ${paths.map(pathId).join(", ")}: on ${LOOP_THRESHOLD} remote changes in a ` +
  "row, another peer changed what this store had changed there while a remote change was " +
  "applied, and this store changed it again, so the peers would keep re-writing each other's " +
  "changes. The store keeps its values there, which differ from the backend's. What a store " +
  "changes while a remote change is applied must not change again when the same state is " +
  "applied twice, and every peer must agree on it.";

/**
 * Reported to `SyncEngineConfig.onError`, with the source `'store'`, when the engine stops
 * writing back paths the store keeps changing while remote changes are applied, so that the
 * peers do not re-write each other's changes forever. What a store changes while a remote change
 * is applied must not change again when the same state is applied a second time, and every peer
 * must agree on it. Its message lists the paths, from the root of the synced state, each as an
 * array of keys. It is reported once for each set of top-level keys that hold those paths. The
 * engine stays connected. See
 * {@link https://homeostate.pages.dev/docs/core/sync-engine#write-loops | Write loops}.
 */
export class WriteLoopError extends Error {
  /**
   * The top-level synced keys holding the paths no longer written back; the store and the
   * backend hold different values there.
   */
  readonly keys: string[];

  /** `paths` defaults to the `keys` themselves. */
  constructor(keys: string[], paths: string[][] = keys.map((key) => [key])) {
    super(loopMessage(paths));
    this.name = "WriteLoopError";
    this.keys = keys;
  }
}

// Declared here so that core needs no DOM or Node types; every browser and Node has it.
declare const queueMicrotask: (callback: () => void) => void;

/**
 * Returns the test the sync engine applies to each top-level entry, in both directions, to tell
 * whether it is synced: never `__proto__`, a function or `undefined`, which JSON leaves out, then
 * `keys` and `omit` by name, then `filter`. Pass the engine's config to tell which keys of a store or a backend that engine
 * syncs, including keys only the backend holds, such as keys an older or newer peer writes.
 *
 * @example
 * ```typescript
 * const isSynced = createSyncPredicate({ omit: ['draft'] });
 * isSynced('todos', []); // true
 * isSynced('draft', ''); // false
 * ```
 */
export function createSyncPredicate<S extends object>(
  config: SyncEngineConfig<S>,
): (key: string, value: unknown) => boolean {
  // Untyped: the test also takes keys the backend holds that `S` does not declare.
  const { filter, keys, omit } = config as SyncEngineConfig;
  const listed = keys === undefined ? undefined : new Set<string>(keys);
  const omitted = new Set<string>(omit);
  return (key, value) =>
    key !== PROTO_KEY &&
    typeof value !== "function" &&
    value !== undefined &&
    (listed === undefined || listed.has(key)) &&
    !omitted.has(key) &&
    (filter === undefined || filter(key));
}

/**
 * Creates a disconnected sync engine, which keeps a store, through its adapter, and a CRDT
 * backend in sync in both directions once `connect()` is called.
 *
 * @example
 * ```typescript
 * const backend = createYjsBackend(new Y.Doc(), 'shared');
 * const adapter = createZustandAdapter(store);
 * const engine = createSyncEngine({ backend, adapter, omit: ['draft'] });
 * engine.connect();
 * ```
 *
 * @see SyncEngineConfig
 */
export function createSyncEngine<S extends JsonObjectInput>(
  options: SyncEngineOptions<S>,
): SyncEngine {
  const { backend, adapter, seed = true, schedule, onError } = options;
  const isSynced = createSyncPredicate<S>(options);

  let connected = false;
  let storeUnsubscribe: Unsubscribe | null = null;
  let backendUnsubscribe: Unsubscribe | null = null;
  let applyingRemote = false;
  /**
   * The backend's whole state as last written or read, unsynced keys included, with the store's
   * objects where an apply found them equal; see `recordStoreObjects`. `undefined` when unknown.
   */
  let lastSynced: Plain | undefined;
  /**
   * The synced keys the store held at the last local change or apply. A key that leaves it was
   * removed by the store, and the next write deletes it; other keys the store lacks stay.
   */
  let heldKeys: ReadonlySet<string> = new Set();
  /** The backend's revision when `lastSynced` was recorded. */
  let lastRevision: unknown;
  /** Counts backend reads after remote changes, so a write can tell that one ran during it. */
  let remoteReads = 0;
  /** Whether a remote change waits for the scheduled flush. */
  let applyPending = false;
  /** The flush handed to `schedule` and not run yet; any earlier flush does nothing when called. */
  let scheduledFlush: (() => void) | null = null;
  /**
   * Queues the write of a local change, when the adapter batches its writes; see
   * `StoreAdapter.batchWrites`. Without it, each notification is written at once.
   */
  const scheduleWrite: ((flush: () => void) => void) | undefined =
    adapter.batchWrites === true ? queueMicrotask : undefined;
  /**
   * The flush queued with `scheduleWrite` and not run yet, while the store holds a local change
   * the engine has not written. Any other flush does nothing when called.
   */
  let queuedWrite: (() => void) | null = null;
  /**
   * The store's synced state after the last apply that it did not ignore, unless the engine has
   * handled a local change or disconnected since; `null` when unknown.
   */
  let lastApplied: Plain | null = null;
  /**
   * Each counted path, by path id, with its count: on how many applies in a row the remote state
   * held a different value at the path than the store had held after the previous apply, and the
   * store changed it again. See `countContradictions`.
   */
  const contradictions = new Map<string, { path: string[]; count: number }>();
  /** The loops already reported, by their key lists, so each is reported once. */
  const reportedLoops = new Map<string, SyncFailure>();
  /** The side whose call threw the error now on its way out of the engine; see `call`. */
  let thrownBy: SyncErrorSource | undefined;
  /** Whether `LONE_SURROGATE_MESSAGE` was warned. */
  let warnedSurrogates = false;
  /** What `subscribe` was given; kept across reconnects. */
  const listeners = new Set<(event: SyncEvent) => void>();

  /** The last failure the engine has not recovered from. */
  let failure: SyncFailure | null = null;
  /** Whether the apply in progress stopped a write loop, which leaves `failure` standing. */
  let stoppedLoop = false;
  /**
   * A failure that the work in progress recorded and then carried on, such as a stopped write
   * loop. `emit` sends `'error'` for it after the work's own event.
   */
  let untold: SyncFailure | null = null;
  /** What `getStatus` returned last with a failure. */
  let failedStatus: SyncStatus | null = null;

  const getStatus = (): SyncStatus => {
    if (failure === null) return connected ? CONNECTED : DISCONNECTED;
    if (
      failedStatus?.failure !== failure ||
      failedStatus.connected !== connected
    ) {
      failedStatus = Object.freeze({ connected, failure });
    }
    return failedStatus;
  };

  /**
   * Sends `event`, then `'error'` for `untold`, if any. Listeners run inside a notification loop
   * that may stop at the first throw, as Zustand's does, so what they throw is logged instead.
   */
  const emit = (event: SyncEvent): void => {
    // What the event reports has completed, so the store and the backend agree again, unless the
    // engine has just stopped writing back keys that differ or the event is the failure itself. A
    // disconnected engine keeps its failure, to say why it stopped.
    if (event !== "error" && connected && !stoppedLoop) failure = null;
    stoppedLoop = false;
    const recorded = untold;
    untold = null;
    for (const listener of [...listeners]) {
      // A listener that an earlier listener unsubscribed hears nothing more.
      if (!listeners.has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        logError("a sync event listener threw:", error);
      }
    }
    // Only if no listener has cleared or replaced the failure since.
    if (recorded !== null && failure === recorded) emit("error");
  };

  /** Keeps `error` as the status's failure, and sends `'error'`. */
  const recordFailure = (
    error: unknown,
    source: SyncErrorSource | undefined,
  ): void => {
    failure = { error, source };
    emit("error");
  };

  /** Runs `run`, a call into the store adapter or the backend, recording `source` if it throws. */
  const call = <T>(source: SyncErrorSource, run: () => T): T => {
    try {
      return run();
    } catch (error) {
      thrownBy = source;
      throw error;
    }
  };

  /**
   * Runs `work`, which a notification, the scheduled flush or `disconnect()` started, and hands
   * what the store adapter or the backend threw to `onError`, so it does not reach the notifier
   * or the scheduler. Anything else, and everything without `onError`, propagates as it is.
   */
  const guarded = (work: () => void): void => {
    thrownBy = undefined;
    try {
      work();
    } catch (error) {
      const source = thrownBy;
      thrownBy = undefined;
      recordFailure(error, source);
      if (onError === undefined || source === undefined) throw error;
      onError(error, source);
    }
  };

  const filterState = (state: object): Plain => {
    const filtered: Plain = {};
    for (const [key, value] of Object.entries(state)) {
      if (isSynced(key, value)) filtered[key] = value;
    }
    return filtered;
  };

  /**
   * The synced state the store takes from `held`, the backend's whole state, given the store's
   * state `current`: every synced key but one `current` holds as a function, which stays local.
   */
  const readRemote = (held: Plain, current: S): Plain => {
    const remote: Plain = {};
    for (const [key, value] of Object.entries(held))
      if (isSynced(key, value) && !holdsFunction(current, key))
        remote[key] = value;
    return remote;
  };

  /** The backend's whole state, local keys included. */
  const readBackend = (): Plain =>
    call("backend", () =>
      expectRecord(backend.read(), "CrdtBackend.read()", "a plain object"),
    );

  /** The backend's revision; `undefined` while the backend cannot tell. */
  const readRevision = (): unknown => call("backend", () => backend.revision());

  /** Whether the backend's revision shows that it still holds `lastSynced`. */
  const isUnchanged = (revision: unknown): boolean =>
    revision !== undefined && revision === lastRevision;

  /** Records `state` as what the backend holds, at `revision`. */
  const recordSynced = (state: Plain, revision: unknown): void => {
    lastRevision = revision;
    lastSynced = state;
  };

  const recordHeldKeys = (state: Plain): void => {
    heldKeys = new Set(Object.keys(state));
  };

  const readStore = (): S =>
    call("store", () => expectState(adapter.getState()));

  /**
   * Builds the next store state from `current`, whose synced part `synced` becomes `target`.
   * Returns it with its synced part, `patched`, which equals `target` as JSON and keeps every
   * object of `synced` that `target` leaves unchanged.
   */
  const mergeStates = (
    current: S,
    synced: Plain,
    target: Plain,
  ): { next: S; patched: Plain } => {
    const patched = keepIdentity(synced, target);
    if (patched === synced) return { next: current, patched };

    const merged: Plain = { ...current, ...patched };
    for (const key of Object.keys(synced)) {
      if (!hasOwn(patched, key)) delete merged[key];
    }
    return { next: merged as S, patched };
  };

  /**
   * `toWellFormedState` of `synced`, given the objects of `held` that it skips, warning in
   * development the first time it replaces anything.
   */
  const wellFormed = (synced: Plain, held: Plain | undefined): Plain => {
    const repaired = toWellFormedState(synced, held) as Plain;
    if (repaired !== synced && !warnedSurrogates) {
      warnedSurrogates = true;
      warnInDevelopment(LONE_SURROGATE_MESSAGE);
    }
    return repaired;
  };

  /**
   * The synced part of `state`, the store's state, with its lone surrogates replaced by U+FFFD as
   * every backend stores them; `held` holds objects already replaced. If any is replaced, the
   * store takes the replaced state too, as the engine never hears of its own writes and would
   * leave the store holding what no peer holds.
   */
  const readWellFormed = (state: S, held: Plain | undefined): Plain => {
    const synced = filterState(state);
    const repaired = wellFormed(synced, held);
    if (repaired === synced) return synced;
    applyingRemote = true;
    try {
      const { next } = mergeStates(state, synced, repaired);
      call("store", () => adapter.setState(next));
    } finally {
      applyingRemote = false;
    }
    return repaired;
  };

  /**
   * Writes `synced`, the store's synced state, over what the backend holds and deletes the
   * `removed` keys, which the store removed. Every other key the backend holds stays as it is;
   * see `SyncEngineConfig`. Passes what the backend holds as `previous`, or nothing when `stale`,
   * so that the backend diffs against its document.
   */
  const writeSynced = (
    synced: Plain,
    removed: string[],
    stale = false,
  ): void => {
    const previous = stale ? undefined : lastSynced;
    // `write` makes the backend equal to what it is given, so the keys this peer leaves alone
    // must be given as the backend holds them.
    const held = previous ?? readBackend();
    const next = { ...withoutKeys(held, removed), ...synced };
    const reads = remoteReads;
    // Cleared first, so that `lastSynced` stays unknown if the write throws.
    lastSynced = undefined;
    call("backend", () => backend.write(next, previous));
    // A remote change applied during the write has already recorded what it read.
    if (remoteReads !== reads) return;
    recordSynced(next, readRevision());
    recordHeldKeys(synced);
  };

  /**
   * Merges `synced`, holding an unwritten local change, with `remote` against `base`, the backend's
   * state when they last agreed. A key the store lacks and did not hold, such as one it cannot
   * hold, counts as unchanged on the store's side rather than removed.
   */
  const mergeLocalChange = (
    base: Plain,
    current: S,
    synced: Plain,
    remote: Plain,
  ): Plain => {
    const seen = readRemote(base, current);
    const local = { ...wellFormed(synced, base) };
    for (const key of Object.keys(seen))
      if (!hasOwn(synced, key) && !heldKeys.has(key)) local[key] = seen[key];
    return mergeConcurrent(seen, local, remote, {
      text: backend.text,
    }) as Plain;
  };

  /**
   * Swaps `state`'s objects into `held` as `lastSynced`, so the next write skips them by identity.
   * `state` must equal the apply's target as JSON. Does nothing if a remote change applied while
   * the store took this one has recorded a newer read.
   */
  const recordStoreObjects = (held: Plain, state: Plain): void => {
    if (lastSynced !== held) return;
    const shared = { ...held };
    for (const key of Object.keys(state))
      if (hasOwn(held, key)) shared[key] = state[key];
    lastSynced = shared;
  };

  /**
   * Gives the store what it reads from `held`, then writes back what the store changed. With
   * `keepLocalOnly` (connect), synced keys the backend lacks stay; with `base`, an unwritten local
   * change is merged in and written. `lastSynced` must already be what the backend holds.
   */
  const applyRemote = (
    held: Plain,
    keepLocalOnly: boolean,
    base?: Plain,
  ): void => {
    let current: S;
    let synced: Plain;
    let target: Plain;
    let next: S;
    /** The synced part of `next`; see `mergeStates`. */
    let patched: Plain;
    /** Whether `target` holds a local change the backend lacks. */
    let local = false;
    const keysBefore = heldKeys;
    applyingRemote = true;
    try {
      current = readStore();
      synced = filterState(current);
      const remote = readRemote(held, current);
      if (keepLocalOnly) target = { ...synced, ...remote };
      else if (base === undefined) target = remote;
      else {
        const merged = mergeLocalChange(base, current, synced, remote);
        local = !jsonEqual(merged, remote);
        target = local ? merged : remote;
      }
      ({ next, patched } = mergeStates(current, synced, target));
      if (next !== current) call("store", () => adapter.setState(next));
      else if (!local) {
        recordHeldKeys(synced);
        // Nothing changed, so `synced` equals `target`.
        recordStoreObjects(held, synced);
        return;
      }
    } finally {
      applyingRemote = false;
    }
    const after = readStore();
    // A store that ignored the change entirely, such as one whose `setState` drops remote
    // state without throwing, would otherwise write its old state back over every peer's.
    if (after === current && next !== current) {
      recordHeldKeys(synced);
      return;
    }
    const applied = readWellFormed(after, patched);
    if (local) {
      writeLocalChange(applied, [...keysBefore, ...Object.keys(synced)]);
      return;
    }
    // The store's notifications were ignored meanwhile, so a key it normalised or derived from
    // `next` reaches the backend only here. An echo of `next` alone equals `target`.
    recordHeldKeys(applied);
    // A key the store lacks after the apply is one it removed only if it held it before; see
    // `StoreAdapter.setState`. Compared with `patched` rather than `target`, which is equal as JSON
    // but shares no object with the store, so that what the apply left alone is skipped by identity.
    const paths = changedPaths(patched, applied).filter(
      ([key]) => hasOwn(applied, key) || hasOwn(synced, key),
    );
    countContradictions(target, paths);
    lastApplied = applied;
    // The backend still holds `held`, which the write-back below, if any, is diffed against.
    recordStoreObjects(held, keptObjects(patched, applied, paths));
    if (paths.length === 0) return;
    const stopped = paths.filter(
      (path) =>
        (contradictions.get(pathId(path))?.count ?? 0) >= LOOP_THRESHOLD,
    );
    // Writing these would only make the peer change them again, and so on forever. The store
    // keeps its values for them, which differ from the backend's.
    if (stopped.length > 0) reportLoop(stopped);
    if (stopped.length === paths.length) return;
    const written =
      stopped.length === 0 ? applied : withValuesAt(applied, target, stopped);
    writeSynced(
      written,
      paths
        .filter((path) => path.length === 1 && !hasOwn(written, path[0]))
        .map(([key]) => key),
      isStale(),
    );
  };

  /**
   * Whether the backend may have changed since an apply read it: code the store notified may
   * have changed it before the engine hears of it, as with an uncommitted Loro edit, or a Yjs
   * transaction whose observers run after the engine's.
   */
  const isStale = (): boolean => !isUnchanged(readRevision());

  /** Starts the loop counts again, as for a local change; see `countContradictions`. */
  const restartLoopCounts = (): void => {
    lastApplied = null;
    contradictions.clear();
  };

  /**
   * Writes `applied`, the store's synced state after an apply that merged a local change into
   * it, and deletes each of the `held` keys it lacks, which the store removed. It is a local
   * change, so the loop counts start again, as for any local change.
   */
  const writeLocalChange = (applied: Plain, held: Iterable<string>): void => {
    restartLoopCounts();
    const removed = [...new Set(held)].filter((key) => !hasOwn(applied, key));
    writeSynced(applied, removed, isStale());
  };

  /**
   * Counts, per path the store changed, applies in a row where `remote` held a different value
   * than the store held after the previous apply. The rules are in
   * {@link https://homeostate.pages.dev/docs/core/sync-engine#write-loops | Write loops}.
   */
  const countContradictions = (remote: Plain, paths: string[][]): void => {
    const previous = lastApplied;
    if (previous === null) {
      contradictions.clear();
      return;
    }
    const changed = new Set(paths.map(pathId));
    for (const [id, { path }] of contradictions)
      if (
        !changed.has(id) &&
        !resolvedJsonEqual(valueAt(previous, path), valueAt(remote, path))
      )
        contradictions.delete(id);
    const contradicted = paths.every(
      (path) =>
        !resolvedJsonEqual(valueAt(previous, path), valueAt(remote, path)),
    );
    for (const path of paths) {
      const id = pathId(path);
      const counted = contradictions.get(id);
      if (!contradicted) contradictions.delete(id);
      else if (counted !== undefined) counted.count++;
      else contradictions.set(id, { path, count: 1 });
    }
  };

  /**
   * Keeps a stopped loop as the status's failure, and reports it once per set of top-level keys:
   * to `onError`, or else as a development warning. A new failure gets `'error'` after `'remote'`.
   */
  const reportLoop = (paths: string[][]): void => {
    const keys = [...new Set(paths.map(([key]) => key))];
    const id = JSON.stringify([...keys].sort());
    const reported = reportedLoops.get(id);
    const loop = reported ?? {
      error: new WriteLoopError(keys, paths),
      source: "store",
    };
    reportedLoops.set(id, loop);
    if (failure !== loop) untold = loop;
    failure = loop;
    if (reported === undefined) {
      if (onError !== undefined) onError(loop.error, "store");
      else warnInDevelopment(loopMessage(paths));
    }
    stoppedLoop = true;
  };

  const syncToStore = (): void => {
    remoteReads++;
    const base = lastSynced;
    // The apply writes the waiting local change, merged with the remote changes, so the queued
    // write is left with nothing to do. Without a base, the remote changes replace it, as in
    // `applyUnseenRemote`.
    const merging = queuedWrite !== null && base !== undefined;
    queuedWrite = null;
    // Cleared first, so that `lastSynced` stays unknown if the read throws.
    lastSynced = undefined;
    lastRevision = readRevision();
    // What was read, not the store's state after the apply: `setState` may reject or transform it.
    const held = readBackend();
    lastSynced = held;
    applyRemote(held, false, merging ? base : undefined);
    emit("remote");
  };

  /** Runs the apply deferred by `schedule`, if one is pending, and returns whether it ran. */
  const runPendingApply = (): boolean => {
    if (!applyPending) return false;
    applyPending = false;
    syncToStore();
    return true;
  };

  const onRemoteChange = (): void => {
    if (schedule === undefined) {
      syncToStore();
      return;
    }
    applyPending = true;
    if (scheduledFlush !== null) return;
    const flush = (): void => {
      // A flush handed out before `disconnect()` does nothing.
      if (scheduledFlush !== flush) return;
      scheduledFlush = null;
      guarded(runPendingApply);
    };
    scheduledFlush = flush;
    try {
      schedule(flush);
    } catch (error) {
      // Let the next remote change schedule again.
      scheduledFlush = null;
      throw error;
    }
  };

  /**
   * Before a local change is written, applies remote changes the store lacks, pending or not yet
   * heard by the engine's listener, merging the local change in; returns whether it applied any.
   * Reads the backend only if its revision moved.
   */
  const applyUnseenRemote = (): boolean => {
    const pending = applyPending;
    applyPending = false;
    const synced = lastSynced;
    // After a read or write threw, nothing tells which side changed what, so a pending apply
    // replaces the local change; writing the store's state would revert remote changes for all.
    if (synced === undefined) {
      if (pending) syncToStore();
      return pending;
    }
    const revision = readRevision();
    if (isUnchanged(revision)) return false;
    // Cleared first, so that `lastSynced` stays unknown if the read throws.
    lastSynced = undefined;
    const held = readBackend();
    if (jsonEqual(held, synced)) {
      // Kept rather than `held`, since the store's unchanged subtrees share its objects.
      recordSynced(synced, revision);
      return false;
    }
    remoteReads++;
    recordSynced(held, revision);
    applyRemote(held, false, synced);
    emit("remote");
    return true;
  };

  const syncToBackend = (): void => {
    // Unseen remote changes go first, or the write would revert them; the apply writes the
    // merged local change, and keeps an ignoring store's stale state out of the backend.
    if (applyUnseenRemote()) return;
    restartLoopCounts();
    const synced = readWellFormed(readStore(), lastSynced);
    const removed = [...heldKeys].filter((key) => !hasOwn(synced, key));
    // A change to local keys only leaves every synced value the object the backend holds, and
    // writing it would only make the backend diff the two. A container changed in place looks
    // unchanged either way; see `StoreAdapter.getState`.
    if (removed.length === 0 && holdsAll(lastSynced, synced))
      recordHeldKeys(synced);
    else writeSynced(synced, removed);
    emit("local");
  };

  /**
   * Writes the local change at once or, with `scheduleWrite`, queues one write covering every
   * notification until it runs. An echo of `setState` is ignored.
   */
  const onStoreChange = (): void => {
    if (applyingRemote) return;
    if (scheduleWrite === undefined) {
      guarded(syncToBackend);
      return;
    }
    if (queuedWrite !== null) return;
    const flush = (): void => {
      // A flush handed out before `disconnect()`, or before a remote change wrote the local
      // change, does nothing.
      if (queuedWrite !== flush) return;
      queuedWrite = null;
      guarded(syncToBackend);
    };
    queuedWrite = flush;
    scheduleWrite(flush);
  };

  const unsubscribeAll = (): void => {
    backendUnsubscribe?.();
    backendUnsubscribe = null;
    storeUnsubscribe?.();
    storeUnsubscribe = null;
  };

  /** Leaves the connected state: nothing heard, and `'disconnect'` sent. */
  const stopSyncing = (): void => {
    queuedWrite = null;
    unsubscribeAll();
    // A disconnected engine hears no remote change, so it reads the backend again on connect.
    lastSynced = undefined;
    heldKeys = new Set();
    restartLoopCounts();
    connected = false;
    emit("disconnect");
  };

  /**
   * The per-key merge of `connect()`: a key the backend holds wins, and a key only the store holds
   * stays in the store and, with `seed`, is written in one write. The engine subscribes to the
   * backend only afterwards, so no remote change is applied meanwhile.
   */
  const reconcile = (): void => {
    let held = readBackend();
    const remote = filterState(held);
    const local = filterState(readStore());
    const remoteKeys = new Set(Object.keys(remote));
    const missing = Object.keys(local).filter((key) => !remoteKeys.has(key));

    if (seed && missing.length > 0) {
      const written: Plain = {};
      for (const key of missing) written[key] = local[key];
      // Keys this peer does not sync stay as the backend holds them. The store takes the seeded
      // keys' replaced lone surrogates from the apply below.
      const seeded: Plain = { ...held, ...wellFormed(written, undefined) };
      // Only the store has been read since, so the backend still holds `held`.
      call("backend", () => backend.write(seeded, held));
      held = seeded;
    }

    recordSynced(held, readRevision());
    applyRemote(held, true);
  };

  return {
    connect: (): void => {
      if (connected) return;

      thrownBy = undefined;
      try {
        reconcile();
        backendUnsubscribe = call("backend", () =>
          backend.subscribe(() => guarded(onRemoteChange)),
        );
        storeUnsubscribe = call("store", () =>
          adapter.subscribe(() => onStoreChange()),
        );
      } catch (error) {
        // `disconnect()` cannot reach a subscription made before the throw, so drop it here.
        unsubscribeAll();
        lastSynced = undefined;
        recordFailure(error, thrownBy);
        throw error;
      }
      connected = true;
      emit("connect");
    },

    disconnect: (): void => {
      if (!connected) return;

      // The store keeps what the backend held while connected; the scheduled flush is dropped.
      scheduledFlush = null;
      // A waiting local change is written, merged with a pending apply, or it would be lost: on
      // the next connect the backend wins for every key it holds.
      const write = queuedWrite !== null;
      queuedWrite = null;
      try {
        guarded(write ? syncToBackend : runPendingApply);
      } finally {
        // Also when the pending apply or write threw: the engine is disconnected all the same.
        stopSyncing();
      }
    },

    getStatus,

    getSyncedState: (): Plain => filterState(readStore()),

    subscribe: (listener): Unsubscribe => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
