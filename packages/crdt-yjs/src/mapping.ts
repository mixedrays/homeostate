import * as Y from "yjs";
import type { JsonObject, TextPolicy } from "@homeostate/core";

export type Path = Parameters<TextPolicy>[0];

/**
 * How many maps and arrays deep, counted from the synced map, a write may nest. Integrating a
 * nested Y.Map or Y.Array recurses about ten calls per level, which overflows the stack from
 * roughly 700 levels.
 */
const MAX_DEPTH = 256;

/**
 * Converts a plain JSON value at `path`, `depth` maps and arrays below the synced map, into its
 * shared counterpart: arrays become Y.Arrays, objects Y.Maps, text Y.Texts, and anything else
 * stays. Without `text`, `path` may be any path.
 *
 * @throws {RangeError} For a map or array more than `MAX_DEPTH` levels deep.
 */
export const toSharedType = (
  value: unknown,
  path: Path,
  text: TextPolicy | undefined,
  depth: number,
): unknown => {
  if (typeof value === "string")
    return text?.(path) === true ? new Y.Text(value) : value;
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH)
    throw new RangeError(
      `Cannot store a value nested more than ${MAX_DEPTH} maps and arrays deep in a Yjs document`,
    );
  return Array.isArray(value)
    ? arrayToYArray(value, path, text, depth)
    : objectToYMap(value as Record<string, unknown>, path, text, depth);
};

/**
 * The path of the child at `key` of the value at `path`. Only a text policy reads paths, so
 * without one this returns `path` itself instead of building a path for every value written.
 */
export const childPath = (
  path: Path,
  key: string | number,
  text: TextPolicy | undefined,
): Path => (text === undefined ? path : [...path, key]);

const arrayToYArray = (
  array: unknown[],
  path: Path,
  text: TextPolicy | undefined,
  depth: number,
): Y.Array<unknown> => {
  const yarray = new Y.Array<unknown>();
  yarray.push(
    array.map((item, i) =>
      toSharedType(item, childPath(path, i, text), text, depth + 1),
    ),
  );
  return yarray;
};

const objectToYMap = (
  object: Record<string, unknown>,
  path: Path,
  text: TextPolicy | undefined,
  depth: number,
): Y.Map<unknown> => {
  const ymap = new Y.Map<unknown>();
  for (const [property, value] of Object.entries(object))
    ymap.set(
      property,
      toSharedType(value, childPath(path, property, text), text, depth + 1),
    );
  return ymap;
};

/**
 * `toJSON` of `value` without map entries named `__proto__`, which `toJSON` would assign as
 * prototypes. A value stored whole is returned as Yjs decoded it; the engine makes it plain.
 */
const toPlainValue = (value: unknown): unknown => {
  if (value instanceof Y.Map) return toPlainMap(value);
  if (value instanceof Y.Array) return value.map(toPlainValue);
  if (value instanceof Y.AbstractType) return value.toJSON();
  return value;
};

/** `toPlainValue` of a Y.Map, which is a plain object. */
export const toPlainMap = (map: Y.Map<unknown>): JsonObject => {
  const object: JsonObject = {};
  map.forEach((item, key) => {
    // Assigning this key would replace the object's prototype; the engine leaves it out anyway.
    if (key !== "__proto__") object[key] = toPlainValue(item);
  });
  return object;
};
