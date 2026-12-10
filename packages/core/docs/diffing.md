---
description: getChanges, its edit script and text policies, the JSON helpers toJsonValue, jsonEqual, keepIdentity and mergeConcurrent, and applying changes with ApplyOps.
label: Diff and apply API
order: 3
---

# Diff and apply API

Import these APIs and types from `@homeostate/core`. Backends and store adapters use them to
turn a JSON snapshot into small edits that keep unchanged containers in place.

## getChanges

```ts
// Also rules out promises: `then` may hold anything but a function.
type JsonObjectInput = { [key: string]: any; [Symbol.iterator]?: never };
type TextPolicy = (path: readonly (string | number)[]) => boolean;

interface DiffOptions {
  text?: TextPolicy;
  json?: boolean;
}

declare function getChanges(
  a: string,
  b: string,
  options?: DiffOptions,
): TextChange[];
declare function getChanges(
  a: unknown[],
  b: unknown[],
  options?: DiffOptions,
): ListChange[];
declare function getChanges(
  a: JsonObjectInput,
  b: JsonObjectInput,
  options?: DiffOptions,
): RecordChange[];
```

Returns an ordered edit script that transforms `a` into `b`, without mutating either input. Two
values of one kind return the script of that kind. Records are taken as `JsonObjectInput`, so
two states typed with an `interface` diff as records. Both values must be of one kind: passing
values of different kinds, or values typed as a union of kinds, such as `string | unknown[]`,
fails to compile, so narrow them first.

| Parameter      | Description                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| `a`            | The current plain record, array or string.                                                                   |
| `b`            | The desired value, with the same root kind as `a`.                                                           |
| `options.text` | Which nested strings are diffed character by character; see [Text policy](#text-policy). Defaults to none.   |
| `options.json` | Diff `a` and `b` as `JSON.stringify` would store them; see [toJsonValue](#tojsonvalue). Defaults to `false`. |

Equal values produce `[]`. An edit script cannot replace its root, so values of different root
kinds throw a `TypeError` naming both kinds, such as
`getChanges needs two strings, two arrays or two records, got array and string`; so does
anything else, such as a number. Nested values that change kind produce an `"update"` step.

Steps are applied in order: each array index or string offset addresses the value as revised by
the steps before it, and string offsets and counts are UTF-16 code units. See
[Array positions](#array-positions) and [String offsets](#string-offsets).

Records and arrays shared by identity are skipped without visiting their contents, including
their text-policy paths. Update containers immutably to retain this shortcut: copy each
container along a changed path and reuse the rest. A changed record still compares its own
keys, and a changed array still matches items by value.

Use plain JSON data; cyclic data is unsupported. Without `json`, a `Date`, `Map` or `Set`
compares as a record of its own enumerable entries, which it lacks, so a change to it is not
found. With `json: true`, values compare as `JSON.stringify` would store them, so a `Date`
compares as its ISO string. Record keys are compared as own properties, and a `__proto__` key is
ignored on both sides.

```ts title="get-changes-example.ts"
import { getChanges } from "@homeostate/core";

console.log(getChanges({ count: 1 }, { count: 2 }));
// [{ type: "update", key: "count", value: 2 }]

console.log(getChanges([1, 2, 3], [1, 3]));
// [{ type: "delete", key: 1, count: 1 }]

console.log(getChanges({ value: [1] }, { value: "one" }));
// [{ type: "update", key: "value", value: "one" }]

// @ts-expect-error An array and a string have no edit script: a root cannot be replaced.
getChanges([1], "one"); // throws a TypeError
```

## Change

```ts
type ContainerKind = "record" | "list" | "text";

type RecordChange =
  | { type: "insert" | "update"; key: string; value: unknown }
  | { type: "delete"; key: string; count?: never }
  | EditChange<string>;

type ListChange =
  | { type: "insert" | "update"; key: number; value: unknown }
  | { type: "delete"; key: number; count: number }
  | EditChange<number>;

type TextChange =
  | { type: "insert"; key: number; value: string }
  | { type: "delete"; key: number; count: number };

// Not exported: an edit step names the kind of its nested script.
type EditChange<K> =
  | { type: "edit"; key: K; kind: "record"; changes: RecordChange[] }
  | { type: "edit"; key: K; kind: "list"; changes: ListChange[] }
  | { type: "edit"; key: K; kind: "text"; changes: TextChange[] };

type Change = RecordChange | ListChange | TextChange;
```

A script holds the steps of one kind of container: `RecordChange`s for a record, keyed by
property name, and `ListChange`s or `TextChange`s for an array or a string, keyed by position.
Narrow a step by `type`, and an edit step's nested script by `kind`; the payload then needs no
cast. `Change["type"]` is the union of the four types.

| Type       | Meaning                                                                   | Payload                                                                                      |
| ---------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `"insert"` | Adds a record key, array item or run of text.                             | `value`: the inserted value, or a string of one or more characters.                          |
| `"update"` | Replaces an existing record property or array item.                       | `value`: the replacement value.                                                              |
| `"delete"` | Removes a record key, a run of array items or part of a string.           | `count`: how many items or UTF-16 units, on every array and string delete; none for records. |
| `"edit"`   | Applies a nested script to the existing object, array or string at `key`. | `kind`: the container the script edits; `changes`: its script.                               |

`count` is required, so a script written by hand sets it on every array and string delete, `1`
included.

Inserted and replacement values may be objects from `b`; clone or convert them when your
store needs to own them.

### Array positions

Apply steps in order: each index refers to the array after all preceding steps. Adjacent items
deleted together are one step with their `count`, so clearing a list is one splice. Items are
matched by value, not by an `id` field.

A moved item is not matched to itself: a move, `sort()` or `reverse()` becomes a delete of the
item and an insert of a copy. Moving `a` to the end of `[a, b, c, d]` gives
`[{ type: "delete", key: 0, count: 1 }, { type: "insert", key: 3, value: a }]`. On a CRDT,
peers that reorder a list at once duplicate items, and an edit to a moved item is lost; see
[Lists under concurrency](/docs/concepts#lists-under-concurrency).

### String offsets

Offsets and counts use UTF-16 code units, as JavaScript indexes strings. Adjacent characters
deleted together are one step, and generated edits preserve code point boundaries, so a
supplementary character is always deleted whole, as part of one step. Combining marks and
joined emoji can still span several edits: these are not grapheme-based operations.

```ts title="string-changes-example.ts"
import { getChanges } from "@homeostate/core";

console.log(getChanges("😀a😃b", "😀ab"));
// [{ type: "delete", key: 3, count: 2 }]: remove the whole 😃 surrogate pair

console.log(getChanges("hello world", "hello"));
// [{ type: "delete", key: 5, count: 6 }]: delete a run of text in one step

console.log(getChanges("a", "abc"));
// [{ type: "insert", key: 1, value: "bc" }]: insert a run of text in one step
```

As with arrays, each offset addresses the string as edited so far. String scripts hold only
inserts and deletes. Backends whose text indexes are not UTF-16 must translate offsets and
counts.

### Text policy

A `TextPolicy` receives the path of a nested string from the root of `a`: record keys and
array indices, such as `["todos", 0, "title"]`. An index is the item's position in `b`. A
string at a path where it returns `true` is diffed character by character. Any other changed
string is replaced whole by one `"update"` step, and so is every changed nested string when
`options.text` is left out. Two strings passed directly to `getChanges` are always diffed
character by character, with or without a policy.

The supplied backends pass their `text` option here, so a string outside it reaches the CRDT
as one value, and concurrent writes keep one of them instead of merging their characters.

```ts title="text-policy-example.ts"
import { getChanges, type TextPolicy } from "@homeostate/core";

const isTitle: TextPolicy = (path) => path[path.length - 1] === "title";
const before = { status: "all", title: "Plan" };
const after = { status: "done", title: "Plan it" };

console.log(getChanges(before, after, { text: isTitle }));
// [
//   { type: "update", key: "status", value: "done" },
//   {
//     type: "edit",
//     key: "title",
//     kind: "text",
//     changes: [{ type: "insert", key: 4, value: " it" }],
//   },
// ]

console.log(getChanges(before, after));
// Without a policy, "title" is replaced whole too:
// [
//   { type: "update", key: "status", value: "done" },
//   { type: "update", key: "title", value: "Plan it" },
// ]
```

## toJsonValue

```ts
declare const toJsonValue: (value: unknown) => unknown;
```

Returns `value` as `JSON.stringify` would store it. An object with a `toJSON` method is replaced
by its result, called with the object's key as `JSON.stringify` calls it, so a `Date` becomes its
ISO string, or `null` if it is invalid. Any other object, such as a `Map`, a `Set` or a class
instance, becomes a plain object of its own enumerable entries, so a `Map` or `Set` becomes `{}`.
Object entries holding `undefined`, a function or a symbol are left out; array items holding
them, and holes, become `null`, and so do `NaN` and infinite numbers; own `__proto__` keys are
dropped. Unlike `JSON.stringify`, it replaces each lone surrogate in a string or key, half of a
character such as an emoji, with U+FFFD, as every CRDT library stores or sends it; a renamed key
that equals another one keeps the later value. Only the containers on a path to a changed value
are copied, and a value that is already JSON is returned as is.

`getChanges` with `json: true` applies the same rule to both sides as it diffs, and passes only
the values its changes carry through `toJsonValue`. CRDT libraries reject `undefined`, functions
and symbols, and would store a `Date` as an empty map, so a backend sets it on
`write(next, previous)`. Without it, an `undefined` array
item the document holds as `null` would be rewritten on every write, and diffing against
`previous` could delete entries the document never held.

```ts title="to-json-value-example.ts"
import { toJsonValue } from "@homeostate/core";

console.log(
  toJsonValue({
    a: undefined,
    list: [1, undefined, Symbol("x")],
    fn: () => 1,
    when: new Date(0),
    tags: new Set(["a"]),
  }),
);
// { list: [1, null, null], when: "1970-01-01T00:00:00.000Z", tags: {} }
```

## jsonEqual

```ts
declare const jsonEqual: (a: unknown, b: unknown) => boolean;
```

Returns whether `a` and `b` are equal as `JSON.stringify` would store them; see
[toJsonValue](#tojsonvalue). An object with a `toJSON` method compares as its result, so a `Date`
equals its ISO string; any other object compares as a record of its own enumerable entries, so
a `Map` or `Set` equals `{}`. Object entries holding `undefined`, a function or a symbol are
absent; array items holding them, and holes, equal `null`, and so do `NaN` and infinite numbers.
A string holding a lone surrogate equals the one with U+FFFD in its place; keys compare as they are.
Values that are the same object are equal without a `toJSON` call. Records compare their own
keys only, so a key named after an `Object.prototype` member, such as `constructor` or
`toString`, is never found on an object that lacks it, and `__proto__` keys are ignored on both
sides. It is the equality the sync engine uses to tell whether a key changed.

```ts title="json-equal-example.ts"
import { jsonEqual } from "@homeostate/core";

console.log(
  jsonEqual({ a: 1, b: undefined, list: [NaN] }, { a: 1, list: [null] }),
);
// true
console.log(jsonEqual({}, { constructor: "x" }));
// false
console.log(
  jsonEqual({ when: new Date(0) }, { when: "1970-01-01T00:00:00.000Z" }),
);
// true
```

## keepIdentity

```ts
declare const keepIdentity: <T>(previous: T, next: T) => T;
```

Returns `next`, reusing every subtree of `previous` it leaves unchanged. It applies the edit
script `getChanges` finds between them to copies of `previous`'s containers, so only the
containers along a changed path are new, and an item that shifts in a list, such as after an
insert at the top, keeps its identity. Neither input is mutated. When nothing changed, it
returns `previous` itself; when the two are of different kinds, `next`. A string that changed
is taken from `next` whole, since a string has no identity to keep.

Every value it takes from `next` is plain: own `__proto__` keys are left out at any depth, and
an object whose prototype is neither `Object.prototype` nor `null` is replaced by a plain object
of its own entries. Arrays and binary values (`ArrayBuffer` views) are kept as they are.

The sync engine builds the store's next state with it, so components showing what a remote
change left alone do not re-render. Use it when writing a whole state into a store, such as a
restored one, for the same effect.

```ts title="keep-identity-example.ts"
import { keepIdentity } from "@homeostate/core";

const previous = { todos: [{ id: "1" }, { id: "2" }], filter: "all" };
const next = keepIdentity(previous, {
  todos: [{ id: "0" }, { id: "1" }, { id: "2" }],
  filter: "all",
});

console.log(next.todos[1] === previous.todos[0]); // true
```

## mergeConcurrent

```ts
interface MergeOptions {
  text?: TextPolicy;
}

declare const mergeConcurrent: (
  base: unknown,
  local: unknown,
  remote: unknown,
  options?: MergeOptions,
) => unknown;
```

Merges `local` and `remote`, two JSON values that both descend from `base`, so that each keeps
its own changes from `base`. `undefined` stands for an absent value, and is returned for a value
the merge leaves absent. Values merge as `JSON.stringify` would store them; see
[toJsonValue](#tojsonvalue). An object with a `toJSON` method, such as a `Date`, merges as its
result, object entries holding `undefined`, a function or a symbol are absent, and such array
items are `null`. Neither input is mutated.

| What changed                                                                | Result                                                                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Different keys of a record                                                  | Both. Records merge key by key, at any depth, and `__proto__` keys are ignored.                                                            |
| Different items of an array                                                 | Both. Items are paired as [set out below](#matching-array-items), so an edit lands on its item after the other side's inserts and deletes. |
| Items inserted at the same place on both sides                              | Both, the remote ones first.                                                                                                               |
| A string `options.text` marks as text, changed on both sides                | Merged by UTF-16 unit, as an array merges item by item.                                                                                    |
| The same value, changed differently on both sides                           | The local value. Without `options.text`, a string is one value, replaced whole.                                                            |
| A record, array or text the local side changed inside, which remote deleted | Deleted, as a CRDT loses an edit inside a deleted container. A value the local side replaced whole, such as a plain string, is kept.       |
| A value the local side deleted                                              | Deleted, also where the remote side changed it.                                                                                            |

What only one side changed is that side's value, by identity. Where both sides hold equal
values, at any level, the merge returns the local one, so a local value that already holds the
remote changes merges to itself. An item both sides inserted at one place is then kept once
when the two arrays are equal, but twice when they differ otherwise, as a CRDT would keep it.

The sync engine merges a local change into a pending remote apply with it, without a text
policy, and `@homeostate/crdt-yjs` merges a store's write into what its document holds while an
update waits for an earlier one, with its `text` option. Use it to merge two edits of one
state, such as an offline copy and the room's, as a backend would write them.

```ts title="merge-concurrent-example.ts"
import { mergeConcurrent } from "@homeostate/core";

const base = { title: "Plan", todos: ["a", "b"] };
const local = { title: "Plan it", todos: ["a", "b", "c"] };
const remote = { title: "The plan", todos: ["x", "a", "b"] };

console.log(mergeConcurrent(base, local, remote));
// { title: "Plan it", todos: ["x", "a", "b", "c"] }

const isTitle = (path: readonly (string | number)[]) => path[0] === "title";
console.log(mergeConcurrent(base, local, remote, { text: isTitle }));
// { title: "The plan it", todos: ["x", "a", "b", "c"] }
```

### Matching array items

The merge matches each side's items with `base`'s as `getChanges` does first: items equal as
JSON match. Between two matched items, `getChanges` pairs the rest by position, so a record one
side changed, no longer equal to its old self, would pair with its neighbour beside an insert or
a delete, and an edit to it would land on that neighbour or be lost.

So inside each run of items left unmatched, before pairing by position, the merge pairs a `base`
record with a side's record when they share an entry, such as `id: "r1"`, whose string, number
or boolean value no other record of either array holds. A value several records hold, such as
`done: false`, pairs none, even where only one record of the run holds it. So a record still
matches itself where the other side also changed another of its entries, such as `done`. A
changed record paired this way merges key by key.

```ts title="merge-matching-example.ts"
import { mergeConcurrent } from "@homeostate/core";

const base = [{ id: "r1", cells: {} }];
const local = [{ id: "r1", cells: { a: 2 } }];
const remote = [
  { id: "r0", cells: {} },
  { id: "r1", cells: { b: 1 } },
];

console.log(mergeConcurrent(base, local, remote));
// [{ id: "r0", cells: {} }, { id: "r1", cells: { b: 1, a: 2 } }]
```

Between the records paired this way, items still pair by position, as `getChanges` pairs them:

- items that are not records, such as numbers and strings, and the units of a text;
- records with no such value: where the value is held twice, such as a duplicated `id`, or one
  side changed it, such as an `id` replaced with another;
- a record whose unique values point to different records, such as an `id` pointing to one and
  a `status: "draft"` that only another record of the other array holds;
- a record whose pair would cross others, such as one moved past them. Of pairs that cross, the
  merge keeps the most that stay in order. A moved record then pairs by position, if anything is
  left beside it, or counts as deleted and inserted, which loses a change made inside it.

A paired item that changed is merged inside when both values are records or arrays, and
replaced whole otherwise. `getChanges` itself, and so a backend's write, still pairs by
position. Matching costs time linear in the primitive entries of the arrays' records, plus
O(k log k) for each run's k pairs. A run of one item on each side, such as an item changed in
place, is left as `getChanges` paired it, so a merge whose runs are all like that does no
matching.

## applyChanges

```ts
declare const applyChanges: (
  target: object,
  current: object,
  next: object,
  ops: ApplyOps,
  options?: DiffOptions,
) => void;
```

Makes `target` equal to `next` in place. It diffs `current` against `next` with `getChanges`
and walks the edit script through `ops`, so only the paths that differ are written and
untouched containers keep their identity.

| Parameter | Description                                                                             |
| --------- | --------------------------------------------------------------------------------------- |
| `target`  | The record or list to mutate: a store's container or a document's root map.             |
| `current` | What `target` holds now, as JSON, such as a store's snapshot or a backend's `previous`. |
| `next`    | What `target` should hold.                                                              |
| `ops`     | How to read and write your containers; see [ApplyOps](#applyops).                       |
| `options` | Passed to `getChanges`. A CRDT backend passes its `text` policy and `json: true`.       |

An `"edit"` step edits the child in place when `ops.kind` reports the step's `kind`: a record
for a record, a list for an array, and text for a string. Any other
child, such as a string held as a plain value or text written under another text policy, is
replaced whole with its next value through `ops.set`, passed through
[toJsonValue](#tojsonvalue) with `options.json`.

It throws a `TypeError` naming the three kinds, and writes nothing, when `ops.kind(target)` is
not a record or a list, or when `current` and `next` are not both of that kind: two records for
a record, two arrays for a list. Operations run synchronously after the whole diff is
computed; if one throws, earlier mutations remain, so wrap the call in a transaction when it
must be atomic.

### Example

These operations use ordinary JavaScript mutations. Strings are plain values here, so `kind`
never returns `"text"` and `editText` is omitted:

```ts title="apply-changes-example.ts"
import { applyChanges, type ApplyOps } from "@homeostate/core";

type Container = Record<string | number, unknown>;

const ops: ApplyOps = {
  kind: (value) =>
    Array.isArray(value)
      ? "list"
      : value !== null && typeof value === "object"
        ? "record"
        : undefined,
  get: (container, key) => (container as Container)[key],
  set: (container, key, value) => {
    (container as Container)[key] = value;
  },
  remove: (container, key) => {
    delete (container as Container)[key];
  },
  splice: (list, index, deleteCount, inserted) => {
    (list as unknown[]).splice(index, deleteCount, ...inserted);
  },
};

const target = { todos: [{ title: "Read docs", done: false }], count: 0 };
const next = { todos: [{ title: "Read docs", done: true }], count: 1 };
const originalTodo = target.todos[0];

applyChanges(target, structuredClone(target), next, ops);

console.log(target.todos[0].done, target.count); // true, 1
console.log(target.todos[0] === originalTodo); // true: updated in place
```

## ApplyOps

```ts
type ContainerKind = "record" | "list" | "text";
type Path = readonly (string | number)[];

interface ApplyOps {
  kind(value: unknown): ContainerKind | undefined;
  get(container: object, key: string | number): unknown;
  set(
    container: object,
    key: string | number,
    value: unknown,
    path: Path,
  ): void;
  remove(container: object, key: string, path: Path): void;
  splice(
    list: object,
    index: number,
    deleteCount: number,
    inserted: unknown[],
    path: Path,
  ): void;
  editText?(
    text: unknown,
    index: number,
    deleteCount: number,
    inserted: string,
    path: Path,
  ): void;
}
```

| Method     | Contract                                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `kind`     | Classifies the target or a child read with `get`: a container to edit in place, or `undefined` for a plain value to replace whole. |
| `get`      | Returns the child at `key` of a record or list.                                                                                    |
| `set`      | Assigns a record property or list item, creating a new record property. Also receives every replaced child.                        |
| `remove`   | Deletes a record property. List deletions go through `splice`.                                                                     |
| `splice`   | Removes `deleteCount` items at `index`, then inserts the values in `inserted`, like `Array.prototype.splice`.                      |
| `editText` | Deletes `deleteCount` UTF-16 units at `index` of a text, then inserts `inserted`. Omit it for a store without text.                |

A run of deleted items reaches `splice`, and a run of deleted characters `editText`, as one
call with its count, so a backend deletes it in one library operation.

`path` is the path of the container an operation acts on, from `target`; for `editText` it is
the text's own path. A backend uses it to convert each value it writes, for example to store
the strings its text policy marks as text: the value `set` writes sits at `[...path, key]`, and
the `i`th value `splice` inserts at `[...path, index + i]`. Automerge, which edits text by path
rather than through a text object, uses it in `editText`.

Every container passed to an operation is already in the target, and values are never
cloned: convert or copy them in `set` and `splice` when your store needs to own them. If your
store batches notifications, run the whole call in one batch.

Source: [diff.ts](../src/diff.ts), [change.ts](../src/change.ts), [json.ts](../src/json.ts) and
[apply.ts](../src/apply.ts).
