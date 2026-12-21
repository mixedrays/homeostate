import { hasOwn, jsonEqual } from "./json.js";
import type { CrdtBackend, JsonObject } from "./types.js";

/** What the backend holds now and the base for merging a waiting local change, if any. */
export interface RemoteChange {
  held: JsonObject;
  base?: JsonObject;
}

/** Whether the backend holds every entry of the store's synced state by identity. */
const holdsAll = (held: JsonObject | undefined, state: JsonObject): boolean => {
  if (held === undefined) return false;
  for (const key of Object.keys(state))
    if (!hasOwn(held, key) || held[key] !== state[key]) return false;
  return true;
};

/**
 * What the engine knows about the backend and the keys the store held. A failed read or write
 * leaves the backend unknown. The store's keys still distinguish removals from keys it never held.
 */
export const createSyncState = ({
  read,
  write,
  revision,
}: Pick<CrdtBackend, "read" | "write" | "revision">) => {
  /** The backend's whole state, including local keys, with equal objects shared with the store. */
  let lastSynced: JsonObject | undefined;
  let lastRevision: unknown;
  let heldKeys: ReadonlySet<string> = new Set();
  /** Counts reads for remote changes, including ones nested inside a write. */
  let remoteReads = 0;

  const unchanged = (current: unknown): boolean =>
    current !== undefined && current === lastRevision;

  const recordSynced = (state: JsonObject, current: unknown): void => {
    lastSynced = state;
    lastRevision = current;
  };

  const recordHeldKeys = (state: JsonObject): void => {
    heldKeys = new Set(Object.keys(state));
  };

  const readRemote = (mergeLocal: boolean): RemoteChange => {
    const base = mergeLocal ? lastSynced : undefined;
    remoteReads++;
    lastSynced = undefined;
    lastRevision = revision();
    lastSynced = read();
    return { held: lastSynced, base };
  };

  /** A write replaces the whole synced subtree, so include every key this peer leaves alone. */
  const writeSynced = (
    synced: JsonObject,
    removed: string[],
    previous: JsonObject | undefined,
  ): void => {
    const held = { ...(previous ?? read()) };
    for (const key of removed) delete held[key];
    const next = { ...held, ...synced };
    const reads = remoteReads;
    lastSynced = undefined;
    write(next, previous);
    // A remote change applied during the write has already recorded what it read.
    if (remoteReads !== reads) return;
    recordSynced(next, revision());
    recordHeldKeys(synced);
  };

  return {
    get lastSynced() {
      return lastSynced;
    },
    get heldKeys() {
      return heldKeys;
    },

    /** Reconciliation runs before subscribing, so the seed write can use what we just read. */
    reconcile: (seed: (held: JsonObject) => JsonObject): JsonObject => {
      const held = read();
      const next = seed(held);
      if (next !== held) write(next, held);
      recordSynced(next, revision());
      return next;
    },

    readRemote,

    /**
     * Before a local write, check for remote changes even if the engine's listener has yet to
     * hear them. Without a base, a pending apply replaces the local change.
     */
    readBeforeWrite: (pending: boolean): RemoteChange | undefined => {
      const base = lastSynced;
      if (base === undefined) return pending ? readRemote(false) : undefined;
      const current = revision();
      if (unchanged(current)) return undefined;
      lastSynced = undefined;
      const held = read();
      if (jsonEqual(held, base)) {
        // Keep the objects the store already shares with the backend.
        recordSynced(base, current);
        return undefined;
      }
      remoteReads++;
      recordSynced(held, current);
      return { held, base };
    },

    recordHeldKeys,

    /** Reuse the store's equal objects unless a nested apply has recorded a newer read. */
    recordStoreObjects: (held: JsonObject, state: JsonObject): void => {
      if (lastSynced !== held) return;
      const shared = { ...held };
      for (const key of Object.keys(state))
        if (hasOwn(held, key)) shared[key] = state[key];
      lastSynced = shared;
    },

    writeLocal: (synced: JsonObject): void => {
      const removed = [...heldKeys].filter((key) => !hasOwn(synced, key));
      // Skip a change to local keys only, but remember any keys the store now holds.
      if (removed.length === 0 && holdsAll(lastSynced, synced))
        recordHeldKeys(synced);
      else writeSynced(synced, removed, lastSynced);
    },

    writeBack: (synced: JsonObject, removed: string[]): void => {
      // A store listener may have edited the document during the apply. When in doubt, read
      // again and let the backend diff against its document.
      writeSynced(
        synced,
        removed,
        unchanged(revision()) ? lastSynced : undefined,
      );
    },

    invalidate: (): void => {
      lastSynced = undefined;
    },

    disconnect: (): void => {
      lastSynced = undefined;
      heldKeys = new Set();
    },
  };
};
