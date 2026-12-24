import type {
  JsonObjectInput,
  SyncEngine,
  SyncEngineConfig,
  SyncEngineOptions,
  SyncErrorSource,
  Unsubscribe,
} from "./types.js";
import { keepIdentity } from "./patching.js";
import { mergeConcurrent } from "./merge.js";
import { warnInDevelopment } from "./env.js";
import { createSyncScheduler } from "./sync-scheduler.js";
import { createSyncState, type RemoteChange } from "./sync-state.js";
import { createStatusTracker } from "./status.js";
import { createLoopDetector } from "./write-loop.js";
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

/** What tells two errors apart, as the store and the backend may throw anything. */
const messageOf = (error: unknown): unknown =>
  error instanceof Error ? error.message : error;

/** Whether `state` holds a function at `key`, such as an action, which stays local. */
const holdsFunction = (state: object, key: string): boolean =>
  hasOwn(state, key) && typeof (state as Plain)[key] === "function";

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

const LONE_SURROGATE_MESSAGE =
  "replaced lone surrogates in synced strings or keys with U+FFFD, in the store as in the " +
  "backend, as every CRDT library stores them. A lone surrogate is half of a character such as " +
  "an emoji, as cutting a string by UTF-16 length with `slice` or `substring` leaves it; cut by " +
  "code point instead, such as with `Array.from(text).slice(0, n).join('')`.";

/**
 * Returns the test the sync engine applies to each top-level entry, in both directions, to tell
 * whether it is synced: never `__proto__`, a function or `undefined`, which JSON leaves out, then
 * `keys` and `omit` by name, then `filter`. Pass the engine's config to tell which keys of a store
 * or a backend that engine syncs, including keys only the backend holds, such as keys an older or
 * newer peer writes.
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

  const status = createStatusTracker();
  const loops = createLoopDetector();
  let storeUnsubscribe: Unsubscribe | null = null;
  let backendUnsubscribe: Unsubscribe | null = null;
  let applyingRemote = false;
  /** Set while `connect()` runs, so that a nested `connect()` does nothing. */
  let connecting = false;
  const batchWrites = adapter.batchWrites === true;
  /** The side whose call threw the error now on its way out of the engine; see `call`. */
  let thrownBy: SyncErrorSource | undefined;
  let warnedSurrogates = false;
  /** Set while an error is reported, during which `onError` may change the store. */
  let reporting = false;
  /**
   * The last error reported since the engine recovered: `state` is the store's synced state as the
   * report left it, or `undefined` if it could not be read, and `other` whether it was a second
   * error for that state; see `alreadyReported`.
   */
  let lastReport: { state: Plain | undefined; other: boolean } | null = null;
  /** Whether the error on its way out is such a second one. */
  let otherError = false;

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
      lastReport = { state: undefined, other: otherError };
      otherError = false;
      const nested = reporting;
      reporting = true;
      try {
        status.fail(error, source);
        if (onError === undefined || source === undefined) throw error;
        onError(error, source);
      } finally {
        reporting = nested;
        // `null` if `onError` made the engine recover.
        if (lastReport !== null) lastReport.state = storedState();
      }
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
  const filterRemote = (held: Plain, current: S): Plain => {
    const remote: Plain = {};
    for (const [key, value] of Object.entries(held))
      if (isSynced(key, value) && !holdsFunction(current, key))
        remote[key] = value;
    return remote;
  };

  const state = createSyncState({
    read: () =>
      call("backend", () =>
        expectRecord(backend.read(), "CrdtBackend.read()", "a plain object"),
      ),
    write: (next, previous) =>
      call("backend", () => backend.write(next, previous)),
    revision: () => call("backend", () => backend.revision()),
  });

  const readStore = (): S =>
    call("store", () => expectState(adapter.getState()));

  /** The store's synced state, for work that follows an error, which its own must not hide. */
  const storedState = (): Plain | undefined => {
    try {
      return filterState(expectState(adapter.getState()));
    } catch {
      return undefined;
    }
  };

  /**
   * Whether to keep quiet about the `error` a retry before a local write threw: no synced key
   * changed since the last report, which told of the same error or already of a second one.
   * Reporting each would never end when a report changes the store, as an `onError` does that records
   * errors there, not even each new message, since it may quote the store's state.
   */
  const alreadyReported = (error: unknown): boolean => {
    const { failure } = status.get();
    if (failure === null || lastReport === null) return false;
    if (!reporting && !jsonEqual(storedState(), lastReport.state)) return false;
    otherError =
      !lastReport.other &&
      (failure.source !== thrownBy ||
        messageOf(failure.error) !== messageOf(error));
    return !otherError;
  };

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
   * The synced part of `state`, the store's state, with lone surrogates replaced as every backend
   * stores them; `held` holds objects already replaced. The store takes any replacement too: the
   * engine never hears its own writes, so the store would keep what no peer holds.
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
    const seen = filterRemote(base, current);
    const local = { ...wellFormed(synced, base) };
    for (const key of Object.keys(seen))
      if (!hasOwn(synced, key) && !state.heldKeys.has(key))
        local[key] = seen[key];
    return mergeConcurrent(seen, local, remote, {
      text: backend.text,
    }) as Plain;
  };

  /**
   * Records that the store lacks a remote change, since applying it threw. A `setState` that threw,
   * `given` the synced state `to` in place of `from`, may have changed the store all the same, as
   * when a store subscriber throws, and what it changed is no local change.
   */
  const recordFailedApply = (
    { held, agreed }: RemoteChange,
    given: { from: Plain; to: Plain } | undefined,
  ): void => {
    const taken = given && storedState();
    state.recordMissed(agreed, taken ?? {});
    if (given === undefined || taken === undefined) return;
    const moved = mergeConcurrent(given.from, taken, agreed ?? given.from, {
      text: backend.text,
    }) as Plain;
    // A key the store took as given differs from the backend's only by local changes.
    const partial = changedPaths(given.to, taken).map(([key]) => [key]);
    state.recordAgreed(withValuesAt(held, moved, partial));
  };

  /**
   * Gives the store what it reads from `held`, then writes back what the store changed. With
   * `keepLocalOnly` (connect), synced keys the backend lacks stay; with `mergeLocal`, an unwritten
   * local change is merged in and written.
   */
  const applyRemote = (change: RemoteChange, keepLocalOnly = false): void => {
    const { held, agreed, mergeLocal } = change;
    let current: S;
    let synced: Plain;
    let target: Plain;
    let next: S;
    /** The synced part of `next`; see `mergeStates`. */
    let patched: Plain;
    /** Whether `target` holds a local change the backend lacks. */
    let local = false;
    const keysBefore = state.heldKeys;
    /** The synced state `setState` replaces and the one it gives the store, once called. */
    let given: { from: Plain; to: Plain } | undefined;
    applyingRemote = true;
    try {
      current = readStore();
      synced = filterState(current);
      const remote = filterRemote(held, current);
      if (keepLocalOnly) target = { ...synced, ...remote };
      else if (!mergeLocal || agreed === undefined) target = remote;
      else {
        const merged = mergeLocalChange(agreed, current, synced, remote);
        local = !jsonEqual(merged, remote);
        target = local ? merged : remote;
      }
      ({ next, patched } = mergeStates(current, synced, target));
      if (next !== current) {
        given = { from: synced, to: patched };
        call("store", () => adapter.setState(next));
      } else if (!local) {
        state.recordHeldKeys(synced);
        // Nothing changed, so `synced` equals `target`.
        state.recordStoreObjects(held, synced);
        return;
      }
    } catch (error) {
      recordFailedApply(change, given);
      throw error;
    } finally {
      applyingRemote = false;
    }
    const after = readStore();
    // A store that ignored the change, such as one whose `setState` drops remote state without
    // throwing, would otherwise write its old state back over every peer's. One that lacks only
    // keys it did not hold, such as keys it cannot hold, took what it could.
    if (
      after === current &&
      changedPaths(patched, synced).some(([key]) => hasOwn(synced, key))
    ) {
      state.recordHeldKeys(synced);
      // A key the backend lacks, as without `seed`, was never agreed on.
      const shared = Object.entries(synced).filter(([key]) =>
        hasOwn(held, key),
      );
      state.recordIgnored(agreed ?? Object.fromEntries(shared), local);
      return;
    }
    const applied = readWellFormed(after, patched);
    // A newer remote change arrived meanwhile and failed to reach the store. Its retry writes what
    // the store changed; writing it now would revert that change.
    if (state.missedRemote) {
      if (!local) state.recordAgreed({ ...held, ...applied });
      return;
    }
    if (local) {
      writeLocalChange(applied, [...keysBefore, ...Object.keys(synced)]);
      return;
    }
    // The store's notifications were ignored meanwhile, so a key it normalised or derived from
    // `next` reaches the backend only here. An echo of `next` alone equals `target`.
    state.recordHeldKeys(applied);
    // A key the store lacks after the apply is one it removed only if it held it before; see
    // `StoreAdapter.setState`. Compared with `patched` rather than `target`, which is equal as JSON
    // but shares no object with the store, so that what the apply left alone is skipped by identity.
    const paths = changedPaths(patched, applied).filter(
      ([key]) => hasOwn(applied, key) || hasOwn(synced, key),
    );
    const stopped = loops.observe(target, paths, applied);
    // The backend still holds `held`, which the write-back below, if any, is diffed against.
    state.recordStoreObjects(held, keptObjects(patched, applied, paths));
    if (paths.length === 0) return;
    // Writing these would only make the peer change them again, and so on forever. The store
    // keeps its values for them, which differ from the backend's.
    if (stopped.length > 0) reportLoop(stopped);
    if (stopped.length === paths.length)
      return state.recordAgreed({ ...held, ...applied });
    const written =
      stopped.length === 0 ? applied : withValuesAt(applied, target, stopped);
    state.writeBack(
      written,
      paths
        .filter((path) => path.length === 1 && !hasOwn(written, path[0]))
        .map(([key]) => key),
      applied,
    );
  };

  /**
   * Writes `applied`, the store's synced state after an apply that merged a local change into
   * it, and deletes each of the `held` keys it lacks, which the store removed.
   */
  const writeLocalChange = (applied: Plain, held: Iterable<string>): void => {
    loops.restart();
    const removed = [...new Set(held)].filter((key) => !hasOwn(applied, key));
    state.writeBack(applied, removed, applied);
  };

  /**
   * Keeps a stopped loop as the status's failure, and reports it once per set of top-level keys:
   * to `onError`, or else as a development warning. A new failure gets `'error'` after `'remote'`.
   */
  const reportLoop = (paths: string[][]): void => {
    const { failure, first } = loops.failureFor(paths);
    status.recordLoop(failure);
    if (first) {
      if (onError !== undefined) onError(failure.error, "store");
      else warnInDevelopment(failure.error.message);
    }
    // Only now, so that an event `onError` causes still clears the failure.
    status.keepFailure();
  };

  const emitSynced = (event: "local" | "remote"): void => {
    // A remote change that arrived during the work may have failed, and still waits for its retry.
    if (state.missedRemote) status.keepFailure();
    // The failure may still stand, as for a stopped write loop, but covers no later error.
    else lastReport = null;
    status.emit(event);
  };

  const applyChange = (change: RemoteChange): void => {
    applyRemote(change);
    emitSynced("remote");
  };

  const scheduler = createSyncScheduler({
    schedule,
    batchWrites,
    guarded,
    apply: (mergeLocal) => applyChange(state.readRemote(mergeLocal)),
    write: (pending) => {
      try {
        // An apply writes the merged local change and keeps an ignoring store's stale state out.
        const unseen = state.readBeforeWrite(pending);
        if (unseen !== undefined) return applyChange(unseen);
      } catch (error) {
        // A pending change is a new one, not the one the last report told of.
        if (!pending && alreadyReported(error)) return;
        throw error;
      }
      loops.restart();
      state.writeLocal(readWellFormed(readStore(), state.lastSynced));
      emitSynced("local");
    },
  });

  const unsubscribeAll = (): void => {
    backendUnsubscribe?.();
    backendUnsubscribe = null;
    storeUnsubscribe?.();
    storeUnsubscribe = null;
  };

  /** A key the backend holds wins. Seed only the synced keys the store alone holds. */
  const seedMissing = (held: Plain): Plain => {
    const remote = filterState(held);
    const local = filterState(readStore());
    if (!seed) return held;
    const missing = Object.keys(local).filter((key) => !hasOwn(remote, key));
    if (missing.length === 0) return held;
    const written: Plain = {};
    for (const key of missing) written[key] = local[key];
    // The store takes the seeded keys' replaced lone surrogates from the apply.
    return { ...held, ...wellFormed(written, undefined) };
  };

  return {
    connect: (): void => {
      if (status.isConnected() || connecting) return;

      thrownBy = undefined;
      connecting = true;
      try {
        const held = state.reconcile(seedMissing);
        applyRemote({ held, agreed: undefined, mergeLocal: false }, true);
        backendUnsubscribe = call("backend", () =>
          backend.subscribe(() => scheduler.onRemoteChange()),
        );
        storeUnsubscribe = call("store", () =>
          adapter.subscribe(() => {
            if (!applyingRemote) scheduler.onStoreChange();
          }),
        );
      } catch (error) {
        // Cleared first, so that an `'error'` listener may connect again.
        connecting = false;
        // `disconnect()` cannot reach a subscription made before the throw, so drop it here.
        unsubscribeAll();
        state.invalidate();
        status.fail(error, thrownBy);
        throw error;
      }
      connecting = false;
      status.setConnected(true);
      status.emit("connect");
    },

    disconnect: (): void => {
      if (!status.isConnected()) return;

      try {
        scheduler.finish(state.missedRemote);
      } finally {
        unsubscribeAll();
        // A disconnected engine hears no remote change, so it reads the backend again on connect.
        state.disconnect();
        loops.restart();
        status.setConnected(false);
        status.emit("disconnect");
      }
    },

    getStatus: status.get,

    getSyncedState: (): Plain => filterState(readStore()),

    subscribe: status.subscribe,
  };
}
