/**
 * Whether `JSON.stringify` leaves `value` out of an object and stores it as `null` in an array,
 * once `resolveJson` has called its `toJSON`.
 */
export const isAbsent = (value: unknown): boolean =>
  value === undefined ||
  typeof value === "function" ||
  typeof value === "symbol";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether `value`'s prototype is `Object.prototype` or `null`, as an object literal's is. */
export const isPlainObject = (value: object): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * `value` as `JSON.stringify` takes it at `key` of its container, before storing it: an object
 * with a `toJSON` method, such as a `Date`, gives its `toJSON(key)` result. Every other value is
 * returned as is. The result, a resolved value, is never resolved again, as `JSON.stringify`
 * does not call its `toJSON`; its entries are resolved as they are read.
 */
export const resolveJson = (value: unknown, key: string | number): unknown =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { toJSON?: unknown }).toJSON === "function"
    ? (value as { toJSON: (key: string) => unknown }).toJSON(String(key))
    : value;

/**
 * Whether `key` is an own property of `object`. `in` would also find inherited members such
 * as `constructor`, so a record keyed by user input could never lose a key by that name.
 */
export const hasOwn = (object: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, key);

/**
 * Assigning this key replaces an object's prototype instead of adding a property, so a peer
 * could make properties such as `isAdmin` appear on other users' state. It is never diffed or synced.
 */
export const PROTO_KEY = "__proto__";

/** The kind of `value`, as an error message about a broken contract names it. */
export const kindOf = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

/** A primitive as `JSON.stringify` stores it: `NaN` and infinite numbers become `null`. */
export const toJsonPrimitive = (value: unknown): unknown =>
  typeof value === "number" && !Number.isFinite(value) ? null : value;

/** The item `value` at `index` of an array, resolved as `JSON.stringify` stores it. */
export const jsonItem = (value: unknown, index: number): unknown => {
  const resolved = resolveJson(value, index);
  return isAbsent(resolved) ? null : resolved;
};

/**
 * The entry of `record` at `key`, resolved as JSON would store it; `undefined` when it would be
 * left out.
 */
export const jsonEntry = (
  record: Record<string, unknown>,
  key: string,
): unknown => {
  if (!hasOwn(record, key)) return undefined;
  const resolved = resolveJson(record[key], key);
  return isAbsent(resolved) ? undefined : resolved;
};

/** With `json`, `a` and `b` must be resolved; see `resolveJson`. */
const equal = (a: unknown, b: unknown, json: boolean): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    // Loops, since `every` skips holes.
    if (json) {
      for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i] && !equal(jsonItem(a[i], i), jsonItem(b[i], i), true))
          return false;
    } else {
      for (let i = 0; i < a.length; i++)
        if (!equal(a[i], b[i], false)) return false;
    }
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    // Entries both hold by identity are equal, and skipped before any `toJSON` call.
    let shared = 0;
    let count = 0;
    for (const key of Object.keys(a)) {
      if (key === PROTO_KEY) continue;
      const held = hasOwn(b, key);
      if (held && a[key] === b[key]) {
        shared++;
        continue;
      }
      const value = json ? jsonEntry(a, key) : a[key];
      if (json && value === undefined) continue;
      if (
        !held ||
        !equal(value, json ? resolveJson(b[key], key) : b[key], json)
      )
        return false;
      count++;
    }
    // `b` rarely holds `__proto__` or absent entries, so its own key count usually settles it.
    return (
      shared + count === Object.keys(b).length ||
      count === unsharedCount(a, b, json)
    );
  }
  return json
    ? toJsonPrimitive(a) === toJsonPrimitive(b)
    : Number.isNaN(a) && Number.isNaN(b);
};

/** The number of entries of `b` that `equal` compares and `a` does not hold by identity. */
const unsharedCount = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  json: boolean,
): number => {
  let count = 0;
  for (const key of Object.keys(b))
    if (
      key !== PROTO_KEY &&
      !(hasOwn(a, key) && a[key] === b[key]) &&
      !(json && jsonEntry(b, key) === undefined)
    )
      count++;
  return count;
};

/**
 * Whether `a` and `b` are equal as values, as `getChanges` matches array items without `json`:
 * an entry holding `undefined` differs from a missing one, and `NaN` equals itself, so a store
 * that keeps holding it has not changed. Keys compare as in `jsonEqual`.
 */
export const deepEqual = (a: unknown, b: unknown): boolean =>
  equal(a, b, false);

/**
 * Whether `a` and `b` are equal as `JSON.stringify` would store them; see `toJsonValue` for what
 * it calls `toJSON` on, leaves out or turns into `null`. A `Date` compares as its ISO string, and
 * a `Map` or `Set` as `{}`. Records compare their own keys only, so a key such as `constructor`
 * is never found on an object that lacks it, and `__proto__` keys are ignored on both sides.
 * Identical values are equal without a `toJSON` call.
 */
export const jsonEqual = (a: unknown, b: unknown): boolean =>
  a === b || equal(resolveJson(a, ""), resolveJson(b, ""), true);

/** `jsonEqual` for values already resolved, such as `jsonEntry` and `jsonItem` return. */
export const resolvedJsonEqual = (a: unknown, b: unknown): boolean =>
  equal(a, b, true);

/**
 * Returns `value` as `JSON.stringify` would store it. An object with a `toJSON` method, such as
 * a `Date`, is replaced by its result, so a `Date` becomes its ISO string, or `null` if invalid.
 * Object entries holding `undefined`, a function or a symbol are left out; array items holding
 * them, and holes, become `null`, and so do `NaN` and infinite numbers. Any other object, such as
 * a `Map`, a `Set` or a class instance, becomes a plain object of its own enumerable entries, so a
 * `Map` or `Set` becomes `{}`. Own `__proto__` keys are left out too, since the sync engine never
 * syncs them. Only the containers on a path to such a value are copied, so a value that is
 * already JSON is returned as is.
 *
 * `getChanges` with `json: true` applies the same rule as it diffs, and calls it only on the
 * values its changes carry, so a backend need not copy the whole state on every write.
 */
export const toJsonValue = (value: unknown): unknown =>
  resolvedToJsonValue(resolveJson(value, ""));

/** `toJsonValue` for a value already resolved, such as `jsonEntry` and `jsonItem` return. */
export const resolvedToJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = resolvedToJsonValue(jsonItem(value[i], i));
      if (item !== value[i]) (copy ??= Array.from(value))[i] = item;
    }
    return copy ?? value;
  }

  if (value === null || typeof value !== "object")
    return toJsonPrimitive(value);

  const source = value as Record<string, unknown>;
  let copy = isPlainObject(value) ? undefined : { ...source };
  for (const key of Object.keys(source)) {
    const entry = jsonEntry(source, key);
    // Assigning `__proto__` would replace the copy's prototype instead of adding a key.
    if (key === PROTO_KEY || entry === undefined)
      delete (copy ??= { ...source })[key];
    else {
      const item = resolvedToJsonValue(entry);
      if (item !== source[key]) (copy ??= { ...source })[key] = item;
    }
  }
  return copy ?? value;
};
