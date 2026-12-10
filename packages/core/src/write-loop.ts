import { isRecord, jsonEntry, resolvedJsonEqual } from "./json.js";
import type { SyncFailure } from "./types.js";

type Plain = Record<string, unknown>;

/**
 * Applies in a row that contradict a path before its write-back stops; see `observe`. Peers
 * appending concurrently to a log whose length another key stores contradicted that key up to 5
 * times in a row; a loop contradicts it on every apply.
 */
const LOOP_THRESHOLD = 6;

const pathId = (path: string[]): string => JSON.stringify(path);

/** The value at `path` in `state` as JSON would store it; `undefined` when it would be left out. */
const valueAt = (state: Plain, path: string[]): unknown => {
  let value: unknown = state;
  for (const key of path) {
    if (!isRecord(value)) return undefined;
    value = jsonEntry(value, key);
  }
  return value;
};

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

/** The sync failure of a stopped write loop. */
interface LoopFailure extends SyncFailure {
  readonly error: WriteLoopError;
}

/**
 * Tells when the write-back of a path the store changes during applies must stop, as a write
 * loop; see {@link https://homeostate.pages.dev/docs/core/sync-engine#write-loops | Write loops}.
 */
export const createLoopDetector = () => {
  /**
   * The store's synced state after the last apply that it did not ignore, unless the counts have
   * restarted since; `null` when unknown.
   */
  let lastApplied: Plain | null = null;
  /**
   * Each counted path, by path id, with its count: on how many applies in a row the remote state
   * held a different value at the path than the store had held after the previous apply, and the
   * store changed it again.
   */
  const contradictions = new Map<string, { path: string[]; count: number }>();
  /** The loops already reported, by their key lists, so each is reported once. */
  const reportedLoops = new Map<string, LoopFailure>();

  /**
   * Counts, per path the store changed, applies in a row where `remote` held a different value
   * than the store held after the previous apply.
   */
  const count = (remote: Plain, paths: string[][]): void => {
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

  return {
    /** Starts the counts again, as for a local change. */
    restart: (): void => {
      lastApplied = null;
      contradictions.clear();
    },

    /**
     * Counts an apply of `remote` during which the store changed `paths`, leaving `applied` as
     * its synced state, and returns the paths whose write-back stops.
     */
    observe: (remote: Plain, paths: string[][], applied: Plain): string[][] => {
      count(remote, paths);
      lastApplied = applied;
      return paths.filter(
        (path) =>
          (contradictions.get(pathId(path))?.count ?? 0) >= LOOP_THRESHOLD,
      );
    },

    /**
     * The failure for the stopped `paths`, one per set of top-level keys, and whether it is new,
     * so not reported yet.
     */
    failureFor: (
      paths: string[][],
    ): { failure: LoopFailure; first: boolean } => {
      const keys = [...new Set(paths.map(([key]) => key))];
      const id = JSON.stringify([...keys].sort());
      const reported = reportedLoops.get(id);
      if (reported !== undefined) return { failure: reported, first: false };
      const failure: LoopFailure = {
        error: new WriteLoopError(keys, paths),
        source: "store",
      };
      reportedLoops.set(id, failure);
      return { failure, first: true };
    },
  };
};
