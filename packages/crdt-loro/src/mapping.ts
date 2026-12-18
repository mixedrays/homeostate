import { LoroList, LoroMap, LoroText } from "loro-crdt";
import type { TextPolicy } from "@homeostate/core";

export type Path = Parameters<TextPolicy>[0];

/**
 * How many maps and lists deep, counted from the synced map, a write may nest: the Yjs
 * backend's limit, so that what one backend stores the other does too. Building a nested
 * LoroMap or LoroList recurses once per level.
 */
const MAX_DEPTH = 256;

/** A string the text policy stores as a LoroText. */
class PlannedText {
  constructor(readonly value: string) {}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The path of the child at `key` of the value at `path`. Only a text policy reads paths, so
 * without one this returns `path` itself instead of building a path for every value written.
 */
export const childPath = (
  path: Path,
  key: string | number,
  text: TextPolicy | undefined,
): Path => (text === undefined ? path : [...path, key]);

/**
 * Plans storing a plain JSON value at `path`, `depth` maps and lists below the synced map: asks
 * the policy about every string and checks every level, so that storing the result cannot
 * throw. Returns `value` with each string the policy marks as text wrapped for `setMapEntry`
 * and `insertListItem`, copying only the objects and arrays on the way to one. Without `text`,
 * `path` may be any path.
 *
 * @throws {RangeError} For a map or list more than `MAX_DEPTH` levels deep.
 * @throws {TypeError} For a `bigint`, which loro-crdt rejects.
 */
export const planValue = (
  value: unknown,
  path: Path,
  text: TextPolicy | undefined,
  depth: number,
): unknown => {
  if (typeof value === "string")
    return text?.(path) === true ? new PlannedText(value) : value;
  if (typeof value === "bigint")
    throw new TypeError("Cannot store a bigint: loro-crdt does not support it");
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH)
    throw new RangeError(
      `Cannot store a value nested more than ${MAX_DEPTH} maps and lists below the synced map`,
    );
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((item, i) => {
      const planned = planValue(
        item,
        childPath(path, i, text),
        text,
        depth + 1,
      );
      if (planned !== item) (copy ??= [...value])[i] = planned;
    });
    return copy ?? value;
  }
  let copy: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const planned = planValue(
      item,
      childPath(path, key, text),
      text,
      depth + 1,
    );
    if (planned !== item) (copy ??= { ...value })[key] = planned;
  }
  return copy ?? value;
};

/**
 * Sets `key` of `map` to `value`, as `planValue` returns it: arrays become LoroLists, objects
 * LoroMaps, strings marked as text LoroTexts, and everything else, other strings included, a
 * plain value.
 */
export const setMapEntry = (
  map: LoroMap,
  key: string,
  value: unknown,
): void => {
  if (Array.isArray(value))
    fillList(map.setContainer(key, new LoroList()), value);
  else if (value instanceof PlannedText)
    map.setContainer(key, new LoroText()).insert(0, value.value);
  else if (isRecord(value))
    fillMap(map.setContainer(key, new LoroMap()), value);
  else map.set(key, value);
};

/** Inserts `value` at `index` of `list`, converted as `setMapEntry` does. */
export const insertListItem = (
  list: LoroList,
  index: number,
  value: unknown,
): void => {
  if (Array.isArray(value))
    fillList(list.insertContainer(index, new LoroList()), value);
  else if (value instanceof PlannedText)
    list.insertContainer(index, new LoroText()).insert(0, value.value);
  else if (isRecord(value))
    fillMap(list.insertContainer(index, new LoroMap()), value);
  else list.insert(index, value);
};

const fillMap = (map: LoroMap, object: Record<string, unknown>): void => {
  for (const [key, value] of Object.entries(object))
    setMapEntry(map, key, value);
};

const fillList = (list: LoroList, array: unknown[]): void => {
  array.forEach((value, index) => insertListItem(list, index, value));
};
