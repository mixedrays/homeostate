import { hasOwn, jsonEqual } from "./json.js";
import type { CrdtBackend, JsonObject } from "./types.js";

/** What the backend holds now, for the store to take. */
export interface RemoteChange {
  held: JsonObject;
  /** What the backend held when the store last agreed with it, or `undefined` when unknown. */
  agreed: JsonObject | undefined;
  /** Whether to merge what the store changed from `agreed` instead of replacing it. */
  mergeLocal: boolean;
}

/** Whether the backend holds every entry of the store's synced state by identity. */
const holdsAll = (held: JsonObject | undefined, state: JsonObject): boolean => {
  if (held === undefined) return false;
  for (const key of Object.keys(state))
    if (!hasOwn(held, key) || held[key] !== state[key]) return false;
  return true;
};

/**
 * What the engine knows about the backend and the keys the store held. A failed write leaves the
 * backend unknown, and a remote change that failed to reach the store waits for a retry. The store's
 * keys still distinguish removals from keys it never held.
 */
export const createSyncState = ({
  read,
  write,
  revision,
}: Pick<CrdtBackend, "read" | "write" | "revision">) => {
  /** The backend's whole state, including local keys, with equal objects shared with the store. */
  let lastSynced: JsonObject | undefined;
  let lastRevision: unknown;
  /**
   * What local changes are told from: what the backend held when the store last agreed with it, but
   * with what the store keeps although the backend differs, such as after it ignored a change.
   * Unlike `lastSynced`, it outlives a remote change that failed to reach the store.
   */
  let agreed: JsonObject | undefined;
  /** Whether the store lacks a remote change, since reading or applying it threw. */
  let missedRemote = false;
  /** Whether the store ignored a merge with a local change, for the next remote change to merge. */
  let ignoredLocal = false;
  let heldKeys: ReadonlySet<string> = new Set();
  /** Counts reads for remote changes, including ones nested inside a write. */
  let remoteReads = 0;

  const unchanged = (current: unknown): boolean =>
    current !== undefined && current === lastRevision;

  const recordHeldKeys = (state: JsonObject): void => {
    heldKeys = new Set(Object.keys(state));
  };

  const readRemote = (mergeLocal: boolean): RemoteChange => {
    const change = {
      agreed,
      mergeLocal: mergeLocal || missedRemote || ignoredLocal,
    };
    missedRemote = ignoredLocal = false;
    remoteReads++;
    lastSynced = undefined;
    try {
      lastRevision = revision();
      lastSynced = agreed = read();
    } catch (error) {
      missedRemote = true;
      throw error;
    }
    return { held: lastSynced, ...change };
  };

  /** A write replaces the whole synced subtree, so include every key this peer leaves alone. */
  const writeSynced = (
    synced: JsonObject,
    removed: string[],
    previous: JsonObject | undefined,
    store = synced,
  ): void => {
    const held = { ...(previous ?? read()) };
    for (const key of removed) delete held[key];
    const next = { ...held, ...synced };
    const reads = remoteReads;
    const keysBefore = heldKeys;
    lastSynced = undefined;
    // Recorded first, since a remote change that arrives during the write builds on it.
    agreed = store === synced ? next : { ...next, ...store };
    recordHeldKeys(synced);
    try {
      write(next, previous);
    } catch (error) {
      if (remoteReads === reads) {
        agreed = undefined;
        heldKeys = keysBefore;
      }
      throw error;
    }
    // A remote change applied during the write has already recorded what it read.
    if (remoteReads !== reads) return;
    lastSynced = next;
    lastRevision = revision();
  };

  const invalidate = (): void => {
    lastSynced = agreed = undefined;
  };

  return {
    get lastSynced() {
      return lastSynced;
    },
    get heldKeys() {
      return heldKeys;
    },
    get missedRemote() {
      return missedRemote;
    },

    /** Reconciliation runs before subscribing, so the seed write can use what we just read. */
    reconcile: (seed: (held: JsonObject) => JsonObject): JsonObject => {
      // An apply during which a subscriber disconnected may have failed after `disconnect`.
      missedRemote = ignoredLocal = false;
      const held = read();
      const next = seed(held);
      if (next !== held) write(next, held);
      lastSynced = agreed = next;
      lastRevision = revision();
      return next;
    },

    readRemote,

    /**
     * Before a local write, check for remote changes the store lacks: one it missed, or one the
     * engine's listener has yet to hear.
     */
    readBeforeWrite: (pending: boolean): RemoteChange | undefined => {
      if (!missedRemote) {
        if (lastSynced === undefined)
          return pending ? readRemote(true) : undefined;
        // The revision recorded after an own write covers a change that arrived during it.
        if (!pending && unchanged(revision())) return undefined;
      }
      const known = missedRemote ? agreed : lastSynced;
      const change = readRemote(true);
      if (known === undefined || !jsonEqual(change.held, known)) return change;
      // Keep the objects the store already shares with the backend.
      lastSynced = agreed = known;
      return undefined;
    },

    /**
     * The store ignored the remote change just read, and with it a merged local change if `local`.
     * Local changes are told from `base` from now on.
     */
    recordIgnored: (base: JsonObject, local: boolean): void => {
      agreed = base;
      ignoredLocal = local;
    },

    /** Tell local changes from `base` from now on. */
    recordAgreed: (base: JsonObject): void => {
      agreed = base;
    },

    /**
     * Leave the remote change just read for the next change to retry. `base` is what the retry
     * tells local changes from, and `taken` the synced state a `setState` that threw left.
     */
    recordMissed: (base: JsonObject | undefined, taken: JsonObject): void => {
      agreed = base;
      missedRemote = true;
      heldKeys = new Set([...heldKeys, ...Object.keys(taken)]);
    },

    recordHeldKeys,

    /** Reuse the store's equal objects unless a nested apply has recorded a newer read. */
    recordStoreObjects: (held: JsonObject, state: JsonObject): void => {
      if (lastSynced !== held) return;
      const shared = { ...held };
      for (const key of Object.keys(state))
        if (hasOwn(held, key)) shared[key] = state[key];
      lastSynced = agreed = shared;
    },

    writeLocal: (synced: JsonObject): void => {
      const removed = [...heldKeys].filter((key) => !hasOwn(synced, key));
      // Skip a change to local keys only, but remember any keys the store now holds.
      if (removed.length === 0 && holdsAll(lastSynced, synced))
        recordHeldKeys(synced);
      else writeSynced(synced, removed, lastSynced);
    },

    /** `store` is the store's synced state, which may differ from `synced`, what to write of it. */
    writeBack: (
      synced: JsonObject,
      removed: string[],
      store: JsonObject,
    ): void => {
      // A store listener may have edited the document during the apply. When in doubt, read
      // again and let the backend diff against its document.
      writeSynced(
        synced,
        removed,
        unchanged(revision()) ? lastSynced : undefined,
        store,
      );
    },

    invalidate,

    disconnect: (): void => {
      invalidate();
      heldKeys = new Set();
    },
  };
};
