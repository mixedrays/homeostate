import * as Y from "yjs";
import type { ApplyOps, TextPolicy } from "@homeostate/core";
import { childPath, type Path, toSharedType } from "./mapping.js";

/** A planned splice of a list: `Array.prototype.splice` with `inserted` converted. */
interface Splice {
  index: number;
  deleteCount: number;
  inserted: unknown[];
}

/** A write's edits to Yjs shared types, planned before any of them is made. */
export interface YjsEdits {
  /**
   * How `applyChanges` plans the edits, converting each value as `toSharedType` does. A string
   * held as the other kind, text or plain, takes the configured one when it next changes.
   */
  ops: ApplyOps;
  /** Makes the planned edits, in order. Call it once, in a transaction. */
  apply: () => void;
}

/**
 * Plans a write so that every value is converted, and every conversion error thrown, before the
 * first edit: Yjs never rolls a transaction back, so a throw midway would leave the edits before
 * it in the document and send them to peers.
 */
export const planYjsEdits = (text?: TextPolicy): YjsEdits => {
  const edits: (() => void)[] = [];
  /**
   * The planned splices of each list, in order. A later step's index counts the items they
   * insert and delete, so `get` maps it back through them.
   */
  const splices = new Map<Y.Array<unknown>, Splice[]>();

  const convert = (value: unknown, path: Path, key: string | number) =>
    toSharedType(value, childPath(path, key, text), text, path.length + 1);

  const splice = (
    array: Y.Array<unknown>,
    index: number,
    deleteCount: number,
    inserted: unknown[],
  ): void => {
    const planned = splices.get(array);
    if (planned === undefined)
      splices.set(array, [{ index, deleteCount, inserted }]);
    else planned.push({ index, deleteCount, inserted });
    edits.push(() => {
      if (deleteCount > 0) array.delete(index, deleteCount);
      if (inserted.length > 0) array.insert(index, inserted);
    });
  };

  return {
    ops: {
      kind: (value) =>
        value instanceof Y.Map
          ? "record"
          : value instanceof Y.Array
            ? "list"
            : value instanceof Y.Text
              ? "text"
              : undefined,

      get: (container, key) => {
        if (container instanceof Y.Map) return container.get(key as string);
        const array = container as Y.Array<unknown>;
        let index = key as number;
        const planned = splices.get(array) ?? [];
        for (let i = planned.length - 1; i >= 0; i--) {
          const { index: at, deleteCount, inserted } = planned[i]!;
          if (index < at) continue;
          if (index < at + inserted.length) return inserted[index - at];
          index += deleteCount - inserted.length;
        }
        return array.get(index);
      },

      set: (container, key, value, path) => {
        const shared = convert(value, path, key);
        if (container instanceof Y.Map)
          edits.push(() => container.set(key as string, shared));
        else splice(container as Y.Array<unknown>, key as number, 1, [shared]);
      },

      remove: (container, key) => {
        edits.push(() => (container as Y.Map<unknown>).delete(key));
      },

      splice: (list, index, deleteCount, inserted, path) => {
        splice(
          list as Y.Array<unknown>,
          index,
          deleteCount,
          inserted.map((value, i) => convert(value, path, index + i)),
        );
      },

      editText: (shared, index, deleteCount, inserted) => {
        const ytext = shared as Y.Text;
        edits.push(() => {
          if (deleteCount > 0) ytext.delete(index, deleteCount);
          if (inserted.length > 0) ytext.insert(index, inserted);
        });
      },
    },

    apply: () => {
      for (const edit of edits) edit();
    },
  };
};
