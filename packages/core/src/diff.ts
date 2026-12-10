import {
  type ListChange,
  type Path,
  type RecordChange,
  type TextChange,
} from "./change.js";
import {
  deepEqual,
  hasOwn,
  isAbsent,
  isRecord,
  jsonItem,
  kindOf,
  PROTO_KEY,
  resolvedJsonEqual,
  resolvedToJsonValue,
  resolveJson,
  toJsonPrimitive,
  toWellFormed,
  wellFormedKeys,
} from "./json.js";
import type { JsonObject, JsonObjectInput } from "./types.js";

/**
 * Decides which strings are collaborative text, by their path from the root of the diffed or
 * synced value: record keys and array indices, such as `["todos", 0, "title"]`.
 *
 * Concurrent edits to text merge character by character, which suits prose such as a title.
 * Any other string is one value, so concurrent writes keep one of them whole, which suits ids,
 * enum-like flags and timestamps.
 */
export type TextPolicy = (path: readonly (string | number)[]) => boolean;

export interface DiffOptions {
  /**
   * Which nested strings are diffed character by character. Any other string that changes is
   * replaced whole by one `"update"` step. Without it, every nested string is replaced whole.
   * Two strings passed directly to `getChanges` are always diffed character by character.
   */
  text?: TextPolicy;
  /**
   * Diff `a` and `b` as `toJsonValue` would return them, without copying either first, and pass
   * the values the changes carry through `toJsonValue`. A CRDT backend sets it on
   * `write(next, previous)`, so no change it applies holds a value JSON cannot hold, and no change
   * removes an entry its document never held.
   */
  json?: boolean;
}

/** A nested edit script and the kind of container it edits. */
type Nested =
  | { kind: "record"; changes: RecordChange[] }
  | { kind: "list"; changes: ListChange[] }
  | { kind: "text"; changes: TextChange[] };

/**
 * The changes turning `a` into `b` under `key` of the container at `path`, or `null` when `b`
 * replaces `a` whole: a value of another kind, a primitive, or a string that is not text.
 */
const nestedChanges = (
  a: unknown,
  b: unknown,
  path: Path,
  key: string | number,
  options: DiffOptions,
): Nested | null => {
  const at = [...path, key];
  if (typeof a === "string" && typeof b === "string")
    return options.text?.(at) === true
      ? { kind: "text", changes: textChanges(a, b, options) }
      : null;
  if (Array.isArray(a) && Array.isArray(b))
    return { kind: "list", changes: getArrayChanges(a, b, at, options) };
  if (isRecord(a) && isRecord(b))
    return { kind: "record", changes: getRecordChanges(a, b, at, options) };
  return null;
};

/** `===`, except that `NaN` equals itself, so a store that keeps holding it has not changed. */
const isSame = (a: unknown, b: unknown): boolean =>
  a === b || (Number.isNaN(a) && Number.isNaN(b));

/** A value a change carries: with `options.json`, a resolved value as JSON would store it. */
const written = (value: unknown, options: DiffOptions): unknown =>
  options.json ? resolvedToJsonValue(value) : value;

/**
 * The edit script of text `a` to `b`; with `options.json`, of both with their lone surrogates
 * replaced, as the document holds them. A replaced unit is still one unit, so offsets hold.
 */
const textChanges = (
  a: string,
  b: string,
  options: DiffOptions,
): TextChange[] =>
  options.json
    ? getStringChanges(toWellFormed(a), toWellFormed(b))
    : getStringChanges(a, b);

/** Items `start` to `end` of `array`, each resolved with `jsonItem`. */
const jsonItems = (array: unknown[], start: number, end: number): unknown[] =>
  Array.from({ length: end - start }, (_, i) =>
    jsonItem(array[start + i], start + i),
  );

/**
 * Returns the ordered edit script that turns `a` into `b`, without mutating either. Equal values
 * have no steps, and so do containers shared by identity, whose contents are not visited.
 *
 * `a` and `b` must be of one kind: two records, such as states typed with an interface, two
 * arrays or two strings. A script cannot replace its root, so values of different kinds throw a
 * `TypeError` naming both kinds. Nested values that change kind are replaced by one `"update"` step.
 *
 * The steps are applied in order; see `ListChange` and `TextChange` for what their indices
 * address. See `DiffOptions.text` for which strings are diffed character by character.
 *
 * @throws {TypeError} When `a` and `b` are not two records, two arrays or two strings.
 */
export function getChanges(
  a: string,
  b: string,
  options?: DiffOptions,
): TextChange[];
export function getChanges(
  a: unknown[],
  b: unknown[],
  options?: DiffOptions,
): ListChange[];
export function getChanges(
  a: JsonObjectInput,
  b: JsonObjectInput,
  options?: DiffOptions,
): RecordChange[];
export function getChanges(
  a: JsonObject | unknown[] | string,
  b: JsonObject | unknown[] | string,
  options: DiffOptions = {},
): RecordChange[] | ListChange[] | TextChange[] {
  if (typeof a === "string" && typeof b === "string")
    return textChanges(a, b, options);
  if (Array.isArray(a) && Array.isArray(b))
    return getArrayChanges(a, b, [], options);
  if (isRecord(a) && isRecord(b)) return getRecordChanges(a, b, [], options);
  throw new TypeError(
    `getChanges needs two strings, two arrays or two records, got ${kindOf(a)} and ${kindOf(b)}`,
  );
}

/**
 * The length of the common prefix of two sequences, and of the common suffix of what remains,
 * comparing item `i` of one with item `j` of the other. Edits are usually local, so only the
 * part between them needs an edit script.
 */
const commonEnds = (
  aLength: number,
  bLength: number,
  equal: (i: number, j: number) => boolean,
): [number, number] => {
  const max = Math.min(aLength, bLength);
  let start = 0;
  while (start < max && equal(start, start)) start++;
  let end = 0;
  while (end < max - start && equal(aLength - 1 - end, bLength - 1 - end))
    end++;
  return [start, end];
};

const isHighSurrogate = (code: number): boolean =>
  code >= 0xd800 && code <= 0xdbff;

const isLowSurrogate = (code: number): boolean =>
  code >= 0xdc00 && code <= 0xdfff;

const sharesCharacter = (a: string[], b: string[]): boolean => {
  const characters = new Set(a);
  for (const character of b) if (characters.has(character)) return true;
  return false;
};

const getStringChanges = (a: string, b: string): TextChange[] => {
  if (a === b) return [];
  // Trim the common ends by UTF-16 unit, but never between the halves of a surrogate pair.
  let [start, end] = commonEnds(
    a.length,
    b.length,
    (i, j) => a.charCodeAt(i) === b.charCodeAt(j),
  );
  if (start > 0 && isHighSurrogate(a.charCodeAt(start - 1))) start--;
  if (end > 0 && isLowSurrogate(a.charCodeAt(a.length - end))) end--;
  // Compare whole code points, but keep Change offsets in JavaScript's UTF-16 units.
  // Comparing code units can retain half a surrogate pair and corrupt a CRDT text.
  const from = Array.from(a.slice(start, a.length - end));
  const to = Array.from(b.slice(start, b.length - end));
  if (!sharesCharacter(from, to)) {
    const changes: TextChange[] = [];
    const count = a.length - end - start;
    if (count > 0) changes.push({ type: "delete", key: start, count });
    const inserted = to.join("");
    if (inserted.length > 0)
      changes.push({ type: "insert", key: start, value: inserted });
    return changes;
  }

  const changes: TextChange[] = [];
  let index = start;

  for (const { step, a: source, b: position } of editScript(
    from,
    to,
    (x, y) => x === y,
  )) {
    const last = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (step === "eq") index += from[source].length;
    else if (step === "del") {
      // A run of deletions at one offset is one step, counting whole characters.
      if (last?.type === "delete" && last.key === index)
        last.count += from[source].length;
      else
        changes.push({
          type: "delete",
          key: index,
          count: from[source].length,
        });
    } else {
      if (last?.type === "insert" && last.key + last.value.length === index)
        last.value += to[position];
      else
        changes.push({
          type: "insert",
          key: index,
          value: to[position],
        });
      index += to[position].length;
    }
  }

  return changes;
};

const getArrayChanges = (
  a: Array<unknown>,
  b: Array<unknown>,
  path: Path,
  options: DiffOptions,
): ListChange[] => {
  if (a === b) return [];
  const json = options.json === true;
  const [start, end] = commonEnds(a.length, b.length, (i, j) =>
    json
      ? a[i] === b[j] || resolvedJsonEqual(jsonItem(a[i], i), jsonItem(b[j], j))
      : deepEqual(a[i], b[j]),
  );
  // With `json`, resolved once each, rather than on every comparison of the edit script.
  const from = json
    ? jsonItems(a, start, a.length - end)
    : a.slice(start, a.length - end);
  const to = json
    ? jsonItems(b, start, b.length - end)
    : b.slice(start, b.length - end);
  const equal = json ? resolvedJsonEqual : deepEqual;
  const changes: ListChange[] = [];
  let index = start;
  let deleted: number[] = [];
  let inserted: number[] = [];

  const flush = (): void => {
    const pairs = Math.min(deleted.length, inserted.length);
    for (let i = 0; i < pairs; i++) {
      const next = to[inserted[i]];
      const nested = nestedChanges(
        from[deleted[i]],
        next,
        path,
        index,
        options,
      );
      if (nested === null)
        changes.push({
          type: "update",
          key: index,
          value: written(next, options),
        });
      else if (nested.changes.length > 0)
        changes.push({ type: "edit", key: index, ...nested });
      index++;
    }
    // The unpaired deletions are adjacent, so they are one step.
    if (deleted.length > pairs)
      changes.push({
        type: "delete",
        key: index,
        count: deleted.length - pairs,
      });
    for (let i = pairs; i < inserted.length; i++) {
      changes.push({
        type: "insert",
        key: index,
        value: written(to[inserted[i]], options),
      });
      index++;
    }
    deleted = [];
    inserted = [];
  };

  for (const { step, a: source, b: position } of editScript(from, to, equal)) {
    if (step === "del") deleted.push(source);
    else if (step === "ins") inserted.push(position);
    else {
      flush();
      index++;
    }
  }
  flush();

  return changes;
};

/** The entry of `record` at `property` as the diff compares it: resolved with `json`. */
const entryOf = (
  record: Record<string, unknown>,
  property: string,
  json: boolean,
): unknown =>
  json ? resolveJson(record[property], property) : record[property];

const getRecordChanges = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  path: Path,
  options: DiffOptions,
): RecordChange[] => {
  if (a === b) return [];
  const changes: RecordChange[] = [];
  const json = options.json === true;
  if (json) {
    a = wellFormedKeys(a);
    b = wellFormedKeys(b);
  }

  // An entry both hold by identity is unchanged, so it is skipped before any `toJSON` call.
  for (const property of Object.keys(a)) {
    if (property === PROTO_KEY) continue;
    const kept = hasOwn(b, property);
    if (kept && a[property] === b[property]) continue;
    if (json && isAbsent(entryOf(a, property, json))) continue;
    if (!kept || (json && isAbsent(entryOf(b, property, json))))
      changes.push({ type: "delete", key: property });
  }

  for (const property of Object.keys(b)) {
    if (property === PROTO_KEY) continue;
    const held = hasOwn(a, property);
    if (held && a[property] === b[property]) continue;
    const value = entryOf(b, property, json);
    if (json && isAbsent(value)) continue;
    const previous = held ? entryOf(a, property, json) : undefined;
    if (!held || (json && isAbsent(previous)))
      changes.push({
        type: "insert",
        key: property,
        value: written(value, options),
      });
    else {
      const nested = nestedChanges(previous, value, path, property, options);
      if (nested === null) {
        // `NaN`, which is not `===` to itself, is compared here.
        if (
          json
            ? toJsonPrimitive(previous) !== toJsonPrimitive(value)
            : !isSame(previous, value)
        )
          changes.push({
            type: "update",
            key: property,
            value: written(value, options),
          });
      } else if (nested.changes.length > 0)
        changes.push({ type: "edit", key: property, ...nested });
    }
  }

  return changes;
};

interface EditOp {
  step: "eq" | "ins" | "del";
  a: number;
  b: number;
}

/**
 * Shortest edit script from `a` to `b` by Wu et al.'s O(NP) algorithm. Adapted from
 * https://github.com/cubicdaiya/onp/blob/master/javascript/onp.js.
 */
const editScript = <T>(
  a: ArrayLike<T>,
  b: ArrayLike<T>,
  equal: (x: T, y: T) => boolean,
): EditOp[] => {
  const swapped = a.length > b.length;
  const s = swapped ? b : a;
  const t = swapped ? a : b;
  const m = s.length;
  const n = t.length;
  const delta = n - m;
  const offset = m + 1;
  const furthest = new Array<number>(m + n + 3).fill(-1);
  const pointAt = new Array<number>(m + n + 3).fill(-1);
  const points: { x: number; y: number; prev: number }[] = [];

  const snake = (k: number): void => {
    const fromBelow = furthest[k + offset - 1] + 1;
    const fromAbove = furthest[k + offset + 1];
    let y = Math.max(fromBelow, fromAbove);
    let x = y - k;
    while (x < m && y < n && equal(s[x], t[y])) {
      x++;
      y++;
    }
    furthest[k + offset] = y;
    pointAt[k + offset] = points.length;
    points.push({
      x,
      y,
      prev:
        fromBelow > fromAbove
          ? pointAt[k + offset - 1]
          : pointAt[k + offset + 1],
    });
  };

  for (let p = 0; furthest[delta + offset] !== n; p++) {
    for (let k = -p; k < delta; k++) snake(k);
    for (let k = delta + p; k > delta; k--) snake(k);
    snake(delta);
  }

  const path: { x: number; y: number }[] = [];
  for (let i = pointAt[delta + offset]; i !== -1; i = points[i].prev)
    path.push(points[i]);

  const ops: EditOp[] = [];
  let x = 0;
  let y = 0;
  const op = (step: EditOp["step"]): EditOp =>
    swapped ? { step, a: y, b: x } : { step, a: x, b: y };

  for (let i = path.length - 1; i >= 0; i--) {
    const end = path[i];
    if (end.y - end.x > y - x) {
      ops.push(op(swapped ? "del" : "ins"));
      y++;
    } else if (end.y - end.x < y - x) {
      ops.push(op(swapped ? "ins" : "del"));
      x++;
    }
    while (x < end.x) {
      ops.push(op("eq"));
      x++;
      y++;
    }
  }

  return ops;
};
