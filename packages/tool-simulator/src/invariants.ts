import {
  formatPath,
  formatValue,
  hasOwn,
  isRecord,
  type Path,
  type Plain,
} from "./compare.js";
import type { Peer } from "./network.js";

/**
 * An app-level rule for `runRandomized`: throws when the peers' states break it. `when.settled`
 * is `false` after a step, when peers may still lack each other's changes, and `true` once they
 * have converged. It runs synchronously: a returned promise is not awaited.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Invariant<S extends object = any> = (
  peers: readonly Peer<S>[],
  when: { settled: boolean },
) => void;

const valueAt = (state: unknown, path: Path): unknown =>
  path.reduce<unknown>(
    (node, key) =>
      node != null && hasOwn(node, String(key))
        ? (node as Plain)[key]
        : undefined,
    state,
  );

/**
 * An invariant: every peer's list at `path` has at most one item per value of `key`. `path` is
 * a synced top-level key, or an array of keys and indexes. Items without `key` are ignored, and
 * so is a peer with no list at `path`. `randomEdit` changes ids like any other value, so use
 * `randomMove` or the app's own actions with it.
 *
 * @example
 * ```typescript
 * await runRandomized({
 *   createPeer,
 *   actions: [randomMove],
 *   invariants: [uniqueBy("todos", "id")],
 * });
 * ```
 */
export function uniqueBy(
  path: string | readonly (string | number)[],
  key: string,
): Invariant {
  const listPath = typeof path === "string" ? [path] : [...path];
  return (peers) => {
    for (const peer of peers) {
      const list = valueAt(peer.syncedState(), listPath);
      if (!Array.isArray(list)) continue;
      const seen = new Map<string, number>();
      list.forEach((item: unknown, index) => {
        if (!isRecord(item) || !hasOwn(item, key)) return;
        const value = JSON.stringify(item[key]);
        const first = seen.get(value);
        if (first !== undefined)
          throw new Error(
            `${peer.name}: ${formatPath(listPath)} has two items with ${key} ${formatValue(item[key])}, at ${first} and ${index}.`,
          );
        seen.set(value, index);
      });
    }
  };
}
