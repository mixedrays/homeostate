import { LoroList, LoroMap, LoroText } from "loro-crdt";
import type { ApplyOps, TextPolicy } from "@homeostate/core";
import {
  childPath,
  insertListItem,
  type Path,
  planValue,
  setMapEntry,
} from "./mapping.js";

/** A planned splice of a list: `Array.prototype.splice` with `inserted` planned. */
interface Splice {
  index: number;
  deleteCount: number;
  inserted: unknown[];
}

/** A write's edits to Loro containers, planned before any of them is made. */
export interface LoroEdits {
  /**
   * How `applyChanges` plans the edits, planning each value as `planValue` does. A string held
   * as the other kind, text or plain, takes the configured one when it next changes.
   */
  ops: ApplyOps;
  /** Makes the planned edits, in order. */
  apply: () => void;
}

/**
 * Plans a write so that every value is planned, and every error thrown, before the first edit:
 * loro-crdt cannot abort a transaction, so a throw midway would leave the edits before it
 * pending, for the next commit to send to peers.
 */
export const planLoroEdits = (text?: TextPolicy): LoroEdits => {
  const edits: (() => void)[] = [];
  /**
   * The planned splices of each list, in order. A later step's index counts the items they
   * insert and delete, so `get` maps it back through them.
   */
  const splices = new Map<LoroList, Splice[]>();

  const plan = (value: unknown, path: Path, key: string | number) =>
    planValue(value, childPath(path, key, text), text, path.length + 1);

  const splice = (
    list: LoroList,
    index: number,
    deleteCount: number,
    inserted: unknown[],
  ): void => {
    const planned = splices.get(list);
    if (planned === undefined)
      splices.set(list, [{ index, deleteCount, inserted }]);
    else planned.push({ index, deleteCount, inserted });
    edits.push(() => {
      if (deleteCount > 0) list.delete(index, deleteCount);
      inserted.forEach((value, i) => insertListItem(list, index + i, value));
    });
  };

  return {
    ops: {
      kind: (value) =>
        value instanceof LoroMap
          ? "record"
          : value instanceof LoroList
            ? "list"
            : value instanceof LoroText
              ? "text"
              : undefined,

      get: (container, key) => {
        if (container instanceof LoroMap) return container.get(key as string);
        const list = container as LoroList;
        let index = key as number;
        const planned = splices.get(list) ?? [];
        for (let i = planned.length - 1; i >= 0; i--) {
          const { index: at, deleteCount, inserted } = planned[i];
          if (index < at) continue;
          if (index < at + inserted.length) return inserted[index - at];
          index += deleteCount - inserted.length;
        }
        return list.get(index);
      },

      set: (container, key, value, path) => {
        const planned = plan(value, path, key);
        if (container instanceof LoroMap)
          edits.push(() => setMapEntry(container, key as string, planned));
        else splice(container as LoroList, key as number, 1, [planned]);
      },

      remove: (container, key) => {
        edits.push(() => (container as LoroMap).delete(key));
      },

      splice: (list, index, deleteCount, inserted, path) => {
        splice(
          list as LoroList,
          index,
          deleteCount,
          inserted.map((value, i) => plan(value, path, index + i)),
        );
      },

      editText: (shared, index, deleteCount, inserted) => {
        const loroText = shared as LoroText;
        edits.push(() => {
          if (deleteCount > 0) loroText.delete(index, deleteCount);
          if (inserted.length > 0) loroText.insert(index, inserted);
        });
      },
    },

    apply: () => {
      for (const edit of edits) edit();
    },
  };
};
