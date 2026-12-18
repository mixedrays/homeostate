import { describe, expect, it, vi } from "vitest";
import {
  createSyncEngine,
  type CrdtBackend,
  type TextPolicy,
  type Unsubscribe,
} from "../index.js";
import {
  addTodo,
  concurrentReplacements,
  createTestStore,
  cutEmoji,
  deleteTodo,
  expectOneWrittenValue,
  illFormedStrings,
  loneSurrogates,
  manyTodos,
  nonJsonWrites,
  prototypeHijacks,
  prototypeMemberKeys,
  renameTodo,
  setSearchTerm,
  snapshot,
  threeTodos,
  todo,
  todoTitles,
  toggleTodo,
  unicodeEdits,
  type TodoState,
} from "./helpers.js";

export interface CrdtBackendHarness<D> {
  /**
   * A new, empty document. `id`, where given, is its replica id, which orders concurrent writes;
   * the scenarios that depend on that order run with both orders.
   */
  createDoc: (id?: number) => D;
  /** A new backend over the synced subtree of `doc`. */
  backend: (doc: D, options?: { text?: TextPolicy }) => CrdtBackend;
  /**
   * Bring both documents up to date with each other, as a provider would. Omit it for a backend
   * without replication, such as the memory backend: the scenarios with more than one backend
   * are skipped.
   */
  exchange?: (a: D, b: D) => void;
  /** Report every update a change made on this replica produces, as a provider would send it */
  onLocalUpdate?: (
    doc: D,
    listener: (update: Uint8Array) => void,
  ) => Unsubscribe;
  /** Store `value` under `key` of the synced subtree as other code on this replica would */
  storeForeign?: (doc: D, key: string, value: unknown) => void;
  /**
   * Runs `act`, in which a subscriber throws, and resolves with the errors that reached the app,
   * however this backend reports them. Defaults to what `act` throws.
   */
  listenerErrors?: (act: () => void) => Promise<unknown[]>;
  /**
   * Like `storeForeign`, but building the library's own containers for `value`'s objects and
   * arrays, at any depth, as other code using the library's container API would. Every key is
   * stored, `__proto__` included.
   */
  storeForeignContainers?: (doc: D, key: string, value: unknown) => void;
  /**
   * What identifies the container at `path` from the synced subtree, such as the container
   * object or its id: equal for the same container, and different for another one.
   */
  containerId?: (doc: D, path: (string | number)[]) => unknown;
  /** Whether the string at `path` from the synced subtree is held as the library's text type */
  isText?: (doc: D, path: (string | number)[]) => boolean;
  /**
   * Set for a backend that ignores `previous`, as the contract allows: the scenario that checks
   * a write diffs against it is skipped.
   */
  ignoresPrevious?: boolean;
  /**
   * Scenarios this backend is known to fail, by name, each with the reason. They run with
   * `it.fails`, so a fix flips them.
   */
  knownFailures?: Record<string, string>;
}

/** Writes that must leave `read()` equal to what was written: `[before, after]`. */
const roundTrips: [object, object][] = [
  [{ list: [1, 2, 3] }, { list: [0, 1] }],
  [{ list: [2, 3] }, { list: [1, 2, 3, 4] }],
  [{ list: [1, 2] }, { list: [] }],
  // List item replaced in place (the list's `set`): by a primitive, an object, an array.
  [{ list: [1, 2, 3] }, { list: [1, 9, 3] }],
  [{ list: [1, 2, 3] }, { list: [1, { b: 2 }, 3] }],
  [
    { list: [{ a: 1 }, { a: 2 }, { a: 3 }] },
    { list: [{ a: 1 }, [2], { a: 3 }] },
  ],
  [
    {
      list: [
        { id: "1", done: false },
        { id: "2", done: false },
      ],
    },
    {
      list: [
        { id: "0", done: false },
        { id: "1", done: false },
        { id: "2", done: true },
      ],
    },
  ],
  [
    { list: [{ id: "1" }, { id: "2" }, { id: "3" }] },
    { list: [{ id: "1" }, { id: "3" }] },
  ],
  [
    { v: { a: 1 }, s: "a" },
    { v: [1], s: 1 },
  ],
  [{ v: "a" }, { v: { b: "c" } }],
  [
    { n: 1, b: true, z: null },
    { n: 2, b: false, z: null },
  ],
];

/**
 * Numbers every backend reads back as written: integers from `Number.MAX_SAFE_INTEGER` up and
 * beyond the 64-bit range. `-0` reads back as `0` on some backends, as JSON stores it.
 */
const numbers = {
  maxSafe: 2 ** 53 - 1,
  minSafe: -(2 ** 53 - 1),
  above: 2 ** 53 + 2,
  below: -(2 ** 53 + 2),
  e21: 1e21,
  minusE21: -1e21,
  max: Number.MAX_VALUE,
  fraction: 0.1,
  int32: 2 ** 31,
  zero: -0,
  list: [2 ** 53 - 1, 2 ** 53 + 2, 1e21, -1e21],
  nested: { id: 2 ** 63, ids: [2 ** 53 + 2] },
};

/** Plain values other code stores, and the next value written over each: `[kind, stored, next]`. */
const foreignValues: [string, unknown, unknown][] = [
  ["string", "abc", "abd"],
  ["array", [1, 2], [1, 2, 3]],
  ["object", { a: 1 }, { a: 2 }],
];

/** Both orders of two replica ids. */
const replicaOrders: [number, number][] = [
  [1, 2],
  [2, 1],
];

/** Seeded pseudo-random choices (mulberry32), so a failing run replays from its seed. */
interface Random {
  /** An integer in `[0, n)`. */
  int: (n: number) => number;
  pick: <T>(items: readonly T[]) => T;
}

const seededRandom = (seed: number): Random => {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return { int, pick: (items) => items[int(items.length)] };
};

interface EditedTodo {
  id: string;
  title: string;
  completed: boolean;
  note?: unknown;
}

/** What the random edits change: nested containers, text, `undefined`, functions, a local key. */
interface EditedState {
  todos: EditedTodo[];
  tags: unknown[];
  meta: { count: number; owner?: string; nested?: object };
  later?: number;
  action?: () => void;
  /** A local key, which a peer that does not filter it may still write. */
  draft?: string;
}

const onSelect = (): void => {};

const initialEdited = (): EditedState => ({
  todos: [
    { id: "1", title: "Todo 1", completed: false },
    { id: "2", title: "Todo 2", completed: true, note: undefined },
  ],
  tags: ["a", "b"],
  meta: { count: 0 },
  action: onSelect,
});

const withoutDraft = (key: string): boolean => key !== "draft";

/** A store that does not always hold what it is given: it resets `meta.count` past 3. */
const resetCount = (state: EditedState): EditedState =>
  state.meta.count > 3
    ? { ...state, meta: { ...state.meta, count: 0 } }
    : state;

const replaceAt = <T>(items: T[], index: number, item: T): T[] =>
  items.map((existing, i) => (i === index ? item : existing));

/** Immutable edits, as a store makes them, which hold `undefined` and functions at every depth. */
const edits: ((state: EditedState, random: Random) => EditedState)[] = [
  (s, r) => {
    if (s.todos.length === 0) return s;
    const i = r.int(s.todos.length);
    const toggled = { ...s.todos[i], completed: !s.todos[i].completed };
    return { ...s, todos: replaceAt(s.todos, i, toggled) };
  },
  (s, r) => {
    const i = r.int(s.todos.length + 1);
    const added: EditedTodo = {
      id: `t${r.int(100)}`,
      title: "New",
      completed: false,
      ...r.pick([{}, { note: undefined }, { note: onSelect }, { note: "n" }]),
    };
    return {
      ...s,
      todos: [...s.todos.slice(0, i), added, ...s.todos.slice(i)],
    };
  },
  (s, r) => {
    const i = r.int(s.todos.length + 1);
    return { ...s, todos: s.todos.filter((_, j) => j !== i) };
  },
  (s, r) => {
    if (s.todos.length === 0) return s;
    const i = r.int(s.todos.length);
    const { title } = s.todos[i];
    const at = r.int(title.length + 1);
    const renamed = r.pick([
      `${title.slice(0, at)}x${title.slice(at)}`,
      title.slice(0, at) + title.slice(at + 1),
    ]);
    return {
      ...s,
      todos: replaceAt(s.todos, i, { ...s.todos[i], title: renamed }),
    };
  },
  (s, r) => {
    if (s.todos.length === 0) return s;
    const i = r.int(s.todos.length);
    const edited = {
      ...s.todos[i],
      note: r.pick([undefined, onSelect, "note", null]),
    };
    if (r.int(4) === 0) delete edited.note;
    return { ...s, todos: replaceAt(s.todos, i, edited) };
  },
  (s, r) => {
    const i = r.int(s.tags.length);
    const tags = r.pick([
      [...s.tags, `t${r.int(10)}`],
      s.tags.slice(1),
      replaceAt(s.tags, i, undefined),
      replaceAt(s.tags, i, onSelect),
    ]);
    return { ...s, tags };
  },
  (s, r) => ({
    ...s,
    meta: {
      ...s.meta,
      count: s.meta.count + 1,
      owner: r.pick([undefined, "a", "b"]),
    },
  }),
  (s, r) => ({
    ...s,
    meta: {
      ...s.meta,
      nested: r.pick([undefined, { x: r.int(3), list: [1, r.int(3)] }]),
    },
  }),
  (s, r) => {
    const withoutLater = { ...s };
    delete withoutLater.later;
    return r.pick<EditedState>([
      { ...s, later: undefined },
      { ...s, later: r.int(5) },
      withoutLater,
      { ...s, action: r.pick([onSelect, undefined]) },
    ]);
  },
  (s, r) => ({ ...s, draft: `d${r.int(5)}` }),
];

const thrownBy = async (act: () => void): Promise<unknown[]> => {
  try {
    act();
  } catch (error) {
    return [error];
  }
  return [];
};

/**
 * Scenarios every `CrdtBackend` must pass, alone and through the sync engine: `read()` matches
 * what was written, as JSON would store it, and replicas that exchange their documents converge.
 */
export const describeCrdtBackend = <D>(
  name: string,
  harness: CrdtBackendHarness<D>,
): void => {
  const {
    createDoc,
    backend,
    exchange,
    onLocalUpdate,
    storeForeign,
    listenerErrors = thrownBy,
    storeForeignContainers,
    containerId,
    isText,
    ignoresPrevious = false,
    knownFailures = {},
  } = harness;
  const unused = new Set(Object.keys(knownFailures));

  /** Registers the scenario `title`, with `it.fails` when this backend is known to fail it. */
  const scenario = (title: string) => {
    unused.delete(title);
    const reason = knownFailures[title];
    const test = reason === undefined ? it : it.fails;
    const label =
      reason === undefined ? title : `${title} (known failure: ${reason})`;
    return {
      run: (fn: () => void | Promise<void>) => test(label, fn),
      each: <T extends unknown[]>(
        cases: T[],
        fn: (...args: NoInfer<T>) => void,
      ) => test.each(cases)(label, (...args) => fn(...(args as T))),
    };
  };

  const peer = <S extends object>(
    doc: D,
    initial: S,
    options?: { text?: TextPolicy },
  ) => {
    const store = createTestStore(initial);
    const peerBackend = backend(doc, options);
    const engine = createSyncEngine({
      backend: peerBackend,
      adapter: store.adapter,
    });
    engine.connect();
    return { doc, store, backend: peerBackend, engine };
  };

  describe(`${name} conforms to CrdtBackend`, () => {
    scenario("reads an empty document as an empty object").run(() => {
      expect(backend(createDoc()).read()).toEqual({});
    });

    scenario("writes %j -> %j so that read() matches").each(
      roundTrips,
      (before, after) => {
        const written = backend(createDoc());

        written.write(before);
        expect(written.read()).toEqual(before);
        written.write(after);
        expect(written.read()).toEqual(after);
      },
    );

    scenario("reads numbers back as written, beyond the safe integers too").run(
      () => {
        const doc = createDoc();
        const written = backend(doc);
        // Inserted into a list and set into a map that exist, as well as created with the key.
        written.write({ list: [0], nested: {} });
        written.write(numbers);

        // `snapshot` compares `-0` as `0`, and throws for a `bigint`.
        expect(snapshot(written.read())).toEqual(snapshot(numbers));

        if (onLocalUpdate) {
          const onUpdate = vi.fn();
          onLocalUpdate(doc, onUpdate);
          written.write(written.read());
          expect(onUpdate).not.toHaveBeenCalled();
        }
        if (exchange) {
          const other = createDoc();
          exchange(doc, other);
          expect(snapshot(backend(other).read())).toEqual(snapshot(numbers));
        }
      },
    );

    scenario("does not notify about its own writes").run(() => {
      const written = backend(createDoc());
      const onRemoteChange = vi.fn();
      written.subscribe(onRemoteChange);

      written.write({ count: 1, label: "one" });
      written.write({ count: 2 });

      expect(onRemoteChange).not.toHaveBeenCalled();
    });

    scenario("writes %s as JSON would, and rewrites it without an update").each(
      nonJsonWrites,
      (_, before, next, expected) => {
        const doc = createDoc();
        const written = backend(doc);
        written.write(before);

        expect(() => written.write(next)).not.toThrow();
        expect(written.read()).toStrictEqual(expected);

        const onUpdate = vi.fn();
        onLocalUpdate?.(doc, onUpdate);
        written.write(next);
        expect(onUpdate).not.toHaveBeenCalled();
      },
    );

    if (onLocalUpdate)
      scenario("rewrites %s given it as previous, without an update").each(
        nonJsonWrites,
        (_, before, next, expected) => {
          const doc = createDoc();
          const written = backend(doc);
          written.write(before);
          written.write(next);
          const onUpdate = vi.fn();
          onLocalUpdate(doc, onUpdate);

          written.write(next, next);

          expect(onUpdate).not.toHaveBeenCalled();
          expect(written.read()).toStrictEqual(expected);
        },
      );

    scenario(
      "writes strings and keys with a lone surrogate as U+FFFD, and rewrites them without an update",
    ).run(() => {
      const { next, expected, text } = loneSurrogates;
      const doc = createDoc();
      const written = backend(doc, { text });

      written.write(next);

      expect(written.read()).toEqual(expected);
      expect(illFormedStrings(written.read())).toEqual([]);
      const onUpdate = vi.fn();
      onLocalUpdate?.(doc, onUpdate);
      written.write(next);
      written.write(next, next);
      expect(onUpdate).not.toHaveBeenCalled();
      if (exchange) {
        const other = createDoc();
        exchange(doc, other);
        expect(backend(other, { text }).read()).toEqual(expected);
      }
    });

    scenario(
      "edits a text that held a lone surrogate into %j, keeping its other characters",
    ).each<[string, string]>(
      [
        [`${cutEmoji}!`, "hi \uFFFD!"],
        [`${cutEmoji}\uDE42`, "hi 🙂"],
        ["oh hi \uFFFD", "oh hi \uFFFD"],
      ],
      (after, expected) => {
        const doc = createDoc();
        const written = backend(doc, { text: () => true });
        written.write({ s: cutEmoji });

        written.write({ s: after }, { s: cutEmoji });

        expect(written.read()).toEqual({ s: expected });
        if (exchange) {
          const other = createDoc();
          exchange(doc, other);
          expect(backend(other).read()).toEqual({ s: expected });
        }
      },
    );

    scenario(
      "gives the store U+FFFD for a lone surrogate it writes, as the backend holds",
    ).run(() => {
      const { next, expected, text } = loneSurrogates;
      const a = peer(createDoc(), {}, { text });

      a.store.setState(next);

      expect(a.store.getState()).toEqual(expected);
      expect(a.backend.read()).toEqual(expected);
      a.engine.disconnect();
    });

    /**
     * A peer whose engine passes `previous` to `write`, or drops it so that the backend diffs
     * against its own document, with a second replica for remote edits when `exchange` is given.
     */
    const editingPeer = (passPrevious: boolean) => {
      const doc = createDoc(1);
      const own = backend(doc, { text: todoTitles });
      const store = createTestStore(initialEdited(), resetCount);
      const engine = createSyncEngine({
        backend: passPrevious
          ? own
          : { ...own, write: (next) => own.write(next) },
        adapter: store.adapter,
        filter: withoutDraft,
      });
      engine.connect();
      const peerDoc = createDoc(2);
      const peer = backend(peerDoc, { text: todoTitles });
      exchange?.(doc, peerDoc);

      const steps = [
        "local",
        "local",
        "reconnect",
        ...(exchange ? ["remote", "remote"] : []),
        ...(storeForeign ? ["foreign"] : []),
      ];
      const remoteEdit = (r: Random): void => {
        if (!exchange) return;
        peer.write(r.pick(edits)(peer.read() as unknown as EditedState, r));
        exchange(doc, peerDoc);
      };

      const step = (r: Random): string => {
        const kind = r.pick(steps);
        if (kind === "local") {
          const edited = r.pick(edits)(store.getState(), r);
          store.setState(edited);
          // The engine heard every other change as it happened, so the store keeps its own.
          expect(snapshot(store.getState())).toEqual(
            snapshot(resetCount(edited)),
          );
        } else if (kind === "remote") remoteEdit(r);
        else if (kind === "foreign")
          storeForeign?.(
            doc,
            ...r.pick<[string, unknown]>([
              ["later", r.int(5)],
              ["draft", "foreign"],
              ["meta", { count: r.int(5) }],
            ]),
          );
        else {
          engine.disconnect();
          store.update((s) => r.pick(edits)(s, r));
          if (r.int(2) === 0) remoteEdit(r);
          engine.connect();
        }
        return kind;
      };

      return { read: () => own.read(), store, step };
    };

    scenario(
      "leaves the same document as diffing against its own, over random edits (seed %i)",
    ).each(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seed): [number] => [seed]),
      (seed) => {
        const peers = [editingPeer(true), editingPeer(false)];
        const randoms = [seededRandom(seed), seededRandom(seed)];

        for (let i = 0; i < 40; i++) {
          const [kind] = peers.map((peer, p) => peer.step(randoms[p]));
          const label = `seed ${seed}, step ${i}: ${kind}`;
          expect(peers[0].read(), label).toEqual(peers[1].read());
          expect(snapshot(peers[0].store.getState()), label).toEqual(
            snapshot(peers[1].store.getState()),
          );
        }
      },
    );

    // One backend throughout, so that a backend which keeps what it read between reads shows
    // whether a caller's mutation reaches its later reads.
    scenario("keeps its later reads when a read result is mutated").run(() => {
      const doc = createDoc();
      const written = backend(doc);
      written.write({ obj: { a: [1], b: "x" } });

      const first = written.read() as {
        obj: { a: number[]; b?: string; c?: number };
        top?: number;
      };
      first.obj.a.push(2);
      first.obj.c = 3;
      delete first.obj.b;
      first.top = 4;

      expect(written.read()).toEqual({ obj: { a: [1], b: "x" } });
      (written.read() as { obj: { a: number[] } }).obj.a.length = 0;
      expect(written.read()).toEqual({ obj: { a: [1], b: "x" } });
      expect(backend(doc).read()).toEqual({ obj: { a: [1], b: "x" } });
    });

    scenario(
      "writes %s after a read result is mutated, so that the document holds it",
    ).each(
      [
        [
          "the mutated result",
          (read: { obj: { a: number[] } }) => read,
          { obj: { a: [1, 2] } },
        ],
        ["the state before", () => ({ obj: { a: [1] } }), { obj: { a: [1] } }],
        [
          "a new state",
          () => ({ obj: { a: [1, 2, 3] } }),
          { obj: { a: [1, 2, 3] } },
        ],
      ] as [string, (read: { obj: { a: number[] } }) => object, object][],
      (_, next, expected) => {
        const doc = createDoc();
        const written = backend(doc);
        written.write({ obj: { a: [1] } });
        const read = written.read() as { obj: { a: number[] } };
        read.obj.a.push(2);

        written.write(next(read));

        // A new backend reads the document itself.
        expect(backend(doc).read()).toEqual(expected);
        expect(written.read()).toEqual(expected);
      },
    );

    scenario("keeps the document when a written value is mutated").run(() => {
      const doc = createDoc();
      const value = { obj: { a: [1] } };
      backend(doc).write(value);

      value.obj.a.push(2);

      expect(backend(doc).read()).toEqual({ obj: { a: [1] } });
    });

    if (containerId)
      scenario(
        "deletes a middle todo without rewriting the items after it",
      ).run(() => {
        const doc = createDoc();
        const written = backend(doc);
        written.write(threeTodos());
        const third = containerId(doc, ["todos", 2]);

        written.write(deleteTodo(threeTodos(), "2"));

        expect(written.read()).toEqual(deleteTodo(threeTodos(), "2"));
        expect(containerId(doc, ["todos", 1])).toBe(third);
      });

    if (storeForeign && !ignoresPrevious)
      scenario("diffs against previous instead of reading its document").run(
        () => {
          const doc = createDoc();
          const written = backend(doc);
          written.write({ count: 1, label: "a" });
          // Unreported, so a `previous` that misses it shows which side the write diffed against.
          storeForeign(doc, "count", 2);

          written.write({ count: 1, label: "b" }, { count: 1, label: "a" });

          expect(written.read()).toEqual({ count: 2, label: "b" });
        },
      );

    if (isText) {
      scenario(
        "stores the strings the policy marks as text and every other string as a value",
      ).run(() => {
        const doc = createDoc();
        const written = backend(doc, { text: todoTitles });
        written.write(threeTodos());
        written.write(addTodo(threeTodos(), todo("4")));

        expect(written.read()).toEqual(addTodo(threeTodos(), todo("4")));
        expect(isText(doc, ["todos", 3, "title"])).toBe(true);
        expect(isText(doc, ["todos", 3, "id"])).toBe(false);
        expect(isText(doc, ["filterStatus"])).toBe(false);
      });

      scenario(
        "reads strings held as text by an earlier version, and stores each as a value once it changes",
      ).run(() => {
        const doc = createDoc();
        backend(doc, { text: () => true }).write(threeTodos());
        const written = backend(doc);
        expect(written.read()).toEqual(threeTodos());

        const next = {
          ...renameTodo(threeTodos(), "2", "Two"),
          filterStatus: "active",
        };
        written.write(next);

        expect(written.read()).toEqual(next);
        expect(isText(doc, ["filterStatus"])).toBe(false);
        expect(isText(doc, ["todos", 1, "title"])).toBe(false);
        expect(isText(doc, ["searchTerm"])).toBe(true);
        expect(isText(doc, ["todos", 0, "title"])).toBe(true);
      });

      scenario(
        "turns a plain string at a text path into text when it next changes",
      ).run(() => {
        const doc = createDoc();
        backend(doc).write({ ...threeTodos(), tags: ["a"] });
        const written = backend(doc, {
          text: (path) => todoTitles(path) || path[0] === "tags",
        });

        const next = {
          ...renameTodo(threeTodos(), "2", "Todo 2!"),
          tags: ["ab"],
        };
        written.write(next);

        expect(written.read()).toEqual(next);
        expect(isText(doc, ["todos", 1, "title"])).toBe(true);
        expect(isText(doc, ["tags", 0])).toBe(true);
        expect(isText(doc, ["todos", 0, "title"])).toBe(false);
      });

      scenario(
        "edits text under an empty key, a key with a slash, and the nested path the slash spells",
      ).run(() => {
        const doc = createDoc();
        const written = backend(doc, { text: () => true });
        let state: object = {
          notes: { "": "hello" },
          files: { "src/app.ts": "let a" },
          "a/b": "slash",
          a: { b: "nested" },
        };
        written.write(state);

        const edits: [string, object][] = [
          ["empty key", { notes: { "": "hello!" } }],
          ["file path key", { files: { "src/app.ts": "let ab" } }],
          ["slash key", { "a/b": "slash!" }],
          ["nested path", { a: { b: "nested?" } }],
        ];
        for (const [edit, change] of edits) {
          state = { ...state, ...change };
          written.write(state);
          expect(written.read(), edit).toEqual(state);
        }

        expect(isText(doc, ["notes", ""])).toBe(true);
        expect(isText(doc, ["files", "src/app.ts"])).toBe(true);
        expect(isText(doc, ["a/b"])).toBe(true);
        expect(isText(doc, ["a", "b"])).toBe(true);
      });
    }

    if (storeForeignContainers)
      scenario(
        "never lets a __proto__ entry in containers other code built reach the store",
      ).run(() => {
        const doc = createDoc();
        const { store } = peer(doc, { todos: [{ id: "1" }] });

        // An entry on an item already synced, and on an item added with it.
        storeForeignContainers(
          doc,
          "todos",
          JSON.parse(
            '[{"id":"1","__proto__":{"isAdmin":true}},' +
              '{"id":"2","__proto__":{"isAdmin":true},"meta":{"__proto__":{"isAdmin":true}}}]',
          ),
        );

        const expected = { todos: [{ id: "1" }, { id: "2", meta: {} }] };
        expect(store.getState()).toEqual(expected);
        expect(prototypeHijacks(store.getState())).toEqual([]);
        if (exchange) {
          // A peer decodes the containers from an update.
          const other = createDoc();
          exchange(doc, other);
          const late = peer(other, {});
          expect(late.store.getState()).toEqual(expected);
          expect(prototypeHijacks(late.store.getState())).toEqual([]);
        }
      });

    // `revision` may return `undefined` while a backend cannot tell; each backend here can tell
    // in this scenario.
    scenario(
      "changes its revision with every change, and keeps it across reads",
    ).run(() => {
      const doc = createDoc();
      const watched = backend(doc);
      const revision = () => watched.revision();
      const seen = [revision()];
      const expectChanged = (change: string): void => {
        const next = revision();
        expect(next, change).toBeDefined();
        expect(seen, change).not.toContain(next);
        seen.push(next);
      };

      watched.read();
      expect(revision()).toBe(seen[0]);
      watched.write({ count: 1 });
      expectChanged("its own write");
      backend(doc).write({ count: 2 });
      expectChanged("another backend's write");
      if (storeForeign) {
        storeForeign(doc, "count", 3);
        expectChanged("other code's edit");
      }
      if (exchange) {
        const other = createDoc();
        backend(other).write({ label: "b" });
        exchange(doc, other);
        expectChanged("a peer's change");
      }
      watched.read();
      expect(revision()).toBe(seen.at(-1));
    });

    if (onLocalUpdate) {
      scenario("sends no update for a write that changes nothing").run(() => {
        const doc = createDoc();
        const written = backend(doc, { text: todoTitles });
        written.write(threeTodos());
        const onUpdate = vi.fn();
        onLocalUpdate(doc, onUpdate);

        written.write(threeTodos());

        expect(onUpdate).not.toHaveBeenCalled();
      });

      scenario("leaves the document as it was when a write throws midway").run(
        () => {
          const doc = createDoc();
          const written = backend(doc, {
            text: (path) => {
              if (path.includes("bad")) throw new Error("no strings under bad");
              return false;
            },
          });
          written.write({ a: 1, b: 1, c: 1 });
          const revision = written.revision();
          const onUpdate = vi.fn();
          onLocalUpdate(doc, onUpdate);

          expect(() => written.write({ a: 2, b: { bad: "x" }, c: 2 })).toThrow(
            "no strings under bad",
          );

          expect(written.read()).toEqual({ a: 1, b: 1, c: 1 });
          expect(written.revision()).toBe(revision);
          expect(onUpdate).not.toHaveBeenCalled();

          written.write({ a: 2, b: 1, c: 1, d: 1 });

          expect(onUpdate).toHaveBeenCalledTimes(1);
        },
      );
    }

    if (storeForeign) {
      scenario("reports changes that did not come through write").run(() => {
        const doc = createDoc();
        const watched = backend(doc);
        const onRemoteChange = vi.fn();
        watched.subscribe(onRemoteChange);

        storeForeign(doc, "count", 1);

        expect(onRemoteChange).toHaveBeenCalledTimes(1);
        expect(watched.read()).toEqual({ count: 1 });
      });

      scenario("stops notifying after unsubscribe").run(() => {
        const doc = createDoc();
        const onRemoteChange = vi.fn();
        const unsubscribe = backend(doc).subscribe(onRemoteChange);

        unsubscribe();
        storeForeign(doc, "count", 1);

        expect(onRemoteChange).not.toHaveBeenCalled();
      });

      scenario("notifies every subscriber when one throws").run(async () => {
        const doc = createDoc();
        const watched = backend(doc);
        const error = new Error("rejected");
        watched.subscribe(() => {
          throw error;
        });
        const onRemoteChange = vi.fn();
        watched.subscribe(onRemoteChange);

        const errors = await listenerErrors(() =>
          storeForeign(doc, "count", 1),
        );

        expect(onRemoteChange).toHaveBeenCalledTimes(1);
        expect(watched.read()).toEqual({ count: 1 });
        expect(errors).toEqual([error]);
      });

      // One scenario per kind, since a backend may fail some kinds and not others.
      for (const [kind, stored, next] of foreignValues)
        scenario(`adopts a foreign plain ${kind} on the next write`).run(() => {
          const doc = createDoc();
          const written = backend(doc);
          written.write({ count: 1 });
          storeForeign(doc, "k", snapshot(stored));

          written.write({ count: 2, k: next });

          expect(written.read()).toEqual({ count: 2, k: next });
        });

      scenario(
        "keeps the document when a read of a foreign value is mutated",
      ).run(() => {
        const doc = createDoc();
        storeForeign(doc, "obj", { a: [1] });

        (backend(doc).read() as { obj: { a: number[] } }).obj.a.push(2);

        expect(backend(doc).read()).toEqual({ obj: { a: [1] } });
      });

      scenario(
        "never lets a __proto__ key in a value other code stored reach the store",
      ).run(() => {
        const doc = createDoc();
        // At the top, and deeper in an object and in an array item.
        storeForeign(
          doc,
          "settings",
          JSON.parse(
            '{"theme":"dark","__proto__":{"isAdmin":true},' +
              '"layout":{"main":{"__proto__":{"isAdmin":true}}},' +
              '"panels":[{"id":"p","__proto__":{"isAdmin":true}}]}',
          ),
        );
        // A peer decodes the value from an update, which may build it by assignment.
        const docs = [doc];
        if (exchange) {
          const other = createDoc();
          exchange(doc, other);
          docs.push(other);
        }

        for (const reader of docs) {
          const { store } = peer(reader, {});
          expect(store.getState()).toEqual({
            settings: {
              theme: "dark",
              layout: { main: {} },
              panels: [{ id: "p" }],
            },
          });
          expect(prototypeHijacks(store.getState())).toEqual([]);
        }
      });
    }

    if (exchange) {
      const twoSyncedPeers = (
        initial: () => TodoState = threeTodos,
        idA = 1,
        idB = 2,
        options?: { text?: TextPolicy },
      ) => {
        const docA = createDoc(idA);
        const docB = createDoc(idB);
        const a = peer(docA, initial(), options);
        exchange(docA, docB);
        const b = peer(docB, initial(), options);
        return { a, b };
      };

      scenario("reports a remote change once").run(() => {
        const doc = createDoc();
        const local = backend(doc);
        local.write({ count: 1, label: "one" });
        const other = createDoc();
        exchange(doc, other);
        const onRemoteChange = vi.fn();
        local.subscribe(onRemoteChange);

        backend(other).write({ count: 2, label: "one" });
        exchange(doc, other);

        expect(onRemoteChange).toHaveBeenCalledTimes(1);
        expect(local.read()).toEqual({ count: 2, label: "one" });
      });

      scenario(
        "reports writes from another backend over the same document",
      ).run(() => {
        const doc = createDoc();
        const watched = backend(doc);
        const onRemoteChange = vi.fn();
        watched.subscribe(onRemoteChange);

        backend(doc).write({ count: 1 });

        expect(onRemoteChange).toHaveBeenCalledTimes(1);
        expect(watched.read()).toEqual({ count: 1 });
      });

      scenario("keeps a toggle on A and an add on B").run(() => {
        const { a, b } = twoSyncedPeers();

        a.store.update((s) => toggleTodo(s, "1"));
        b.store.update((s) => addTodo(s, todo("4")));
        exchange(a.doc, b.doc);

        const expected = addTodo(toggleTodo(threeTodos(), "1"), todo("4"));
        expect(a.store.getState()).toEqual(expected);
        expect(b.store.getState()).toEqual(expected);
      });

      scenario(
        "keeps a delete of t2 on A and a toggle of t3 on B (replica ids %i and %i)",
      ).each(replicaOrders, (idA, idB) => {
        const { a, b } = twoSyncedPeers(threeTodos, idA, idB);

        a.store.update((s) => deleteTodo(s, "2"));
        b.store.update((s) => toggleTodo(s, "3"));
        exchange(a.doc, b.doc);

        const expected = toggleTodo(deleteTodo(threeTodos(), "2"), "3");
        expect(a.store.getState()).toEqual(expected);
        expect(b.store.getState()).toEqual(expected);
      });

      scenario("keeps typed search text on A and a toggle on B").run(() => {
        const { a, b } = twoSyncedPeers();

        for (const term of ["a", "ab", "abc"])
          a.store.update((s) => setSearchTerm(s, term));
        b.store.update((s) => toggleTodo(s, "2"));
        exchange(a.doc, b.doc);

        const expected = toggleTodo(setSearchTerm(threeTodos(), "abc"), "2");
        expect(a.store.getState()).toEqual(expected);
        expect(b.store.getState()).toEqual(expected);
      });

      scenario(
        "lets a remote delete win over a store change made before the engine hears of it",
      ).run(() => {
        const docA = createDoc(1);
        const docB = createDoc(2);
        const store = createTestStore(threeTodos());
        // App code that reacts to a peer's change, subscribed before the engine connects, so it
        // runs before the engine's own listener.
        let armed = false;
        backend(docA).subscribe(() => {
          if (!armed) return;
          armed = false;
          store.update((s) => toggleTodo(s, "3"));
        });
        const onError = vi.fn();
        createSyncEngine({
          backend: backend(docA),
          adapter: store.adapter,
          onError,
        }).connect();
        exchange(docA, docB);
        const b = peer(docB, threeTodos());

        b.store.update((s) => deleteTodo(s, "3"));
        armed = true;
        exchange(docA, docB);

        const expected = deleteTodo(threeTodos(), "3");
        expect(onError).not.toHaveBeenCalled();
        expect(store.getState()).toEqual(expected);
        expect(backend(docA).read()).toEqual(expected);
        expect(b.store.getState()).toEqual(expected);
      });

      scenario(
        "reads its document once per remote change, and not before local changes",
      ).run(() => {
        const { a, b } = twoSyncedPeers();
        const read = vi.spyOn(a.backend, "read");

        a.store.update((s) => toggleTodo(s, "1"));
        expect(read).not.toHaveBeenCalled();
        b.store.update((s) => toggleTodo(s, "2"));
        exchange(a.doc, b.doc);
        expect(read).toHaveBeenCalledTimes(1);
        a.store.update((s) => toggleTodo(s, "3"));

        expect(read).toHaveBeenCalledTimes(1);
        exchange(a.doc, b.doc);
        const expected = toggleTodo(
          toggleTodo(toggleTodo(threeTodos(), "1"), "2"),
          "3",
        );
        expect(a.store.getState()).toEqual(expected);
        expect(b.store.getState()).toEqual(expected);
      });

      scenario("merges concurrent renames of the same todo character-wise").run(
        () => {
          const { a, b } = twoSyncedPeers(threeTodos, 1, 2, {
            text: todoTitles,
          });

          a.store.update((s) => renameTodo(s, "1", "Todo 1 A"));
          b.store.update((s) => renameTodo(s, "1", "B Todo 1"));
          exchange(a.doc, b.doc);

          expect(a.store.getState().todos[0].title).toBe("B Todo 1 A");
          expect(b.store.getState().todos[0].title).toBe("B Todo 1 A");
        },
      );

      scenario(
        "exposes the text policy it was given, and none without one",
      ).run(() => {
        expect(backend(createDoc(), { text: todoTitles }).text).toBe(
          todoTitles,
        );
        expect(backend(createDoc()).text).toBeUndefined();
      });

      describe("a peer's insert into a text the store appends to before the engine applies it", () => {
        const text: TextPolicy = (path) => path[0] === "title";
        // Lets what a library reports in a microtask run.
        const settled = (): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve));

        /**
         * Peer B, and A's document holding B's `{ title: "hello" }`, for A's engine to connect
         * to with `text` as its backend's policy.
         */
        const syncedTitle = () => {
          const docA = createDoc(1);
          const docB = createDoc(2);
          const b = peer(docB, { title: "hello" }, { text });
          exchange(docA, docB);
          return { docA, b };
        };

        /** Expects A's store, A's document and B's store to hold both edits. */
        const expectBothEdits = (
          store: { getState: () => object },
          docA: D,
          b: ReturnType<typeof syncedTitle>["b"],
        ): void => {
          const expected = { title: "Xhello!" };
          expect(store.getState()).toEqual(expected);
          expect(backend(docA).read()).toEqual(expected);
          expect(b.store.getState()).toEqual(expected);
        };

        scenario("keeps both edits when the apply waits for schedule").run(
          async () => {
            const { docA, b } = syncedTitle();
            const store = createTestStore({ title: "hello" });
            const engine = createSyncEngine({
              backend: backend(docA, { text }),
              adapter: store.adapter,
              schedule: queueMicrotask,
            });
            engine.connect();
            try {
              b.store.update((s) => ({ title: `X${s.title}` }));
              exchange(docA, b.doc);
              store.update((s) => ({ title: `${s.title}!` }));
              await settled();
              exchange(docA, b.doc);
              await settled();

              expectBothEdits(store, docA, b);
            } finally {
              engine.disconnect();
            }
          },
        );

        scenario(
          "keeps both edits when another listener appends before the engine hears of the insert",
        ).run(async () => {
          const { docA, b } = syncedTitle();
          const store = createTestStore({ title: "hello" });
          // App code that reacts to a peer's change, subscribed before the engine connects, so
          // it runs before the engine's own listener.
          let armed = false;
          backend(docA).subscribe(() => {
            if (!armed) return;
            armed = false;
            store.update((s) => ({ title: `${s.title}!` }));
          });
          const onError = vi.fn();
          const engine = createSyncEngine({
            backend: backend(docA, { text }),
            adapter: store.adapter,
            onError,
          });
          engine.connect();
          try {
            b.store.update((s) => ({ title: `X${s.title}` }));
            armed = true;
            exchange(docA, b.doc);
            await settled();
            exchange(docA, b.doc);
            await settled();

            expect(armed).toBe(false);
            expect(onError).not.toHaveBeenCalled();
            expectBothEdits(store, docA, b);
          } finally {
            engine.disconnect();
          }
        });
      });

      scenario(
        "gives the receiver new containers along the changed path only",
      ).run(() => {
        const { a, b } = twoSyncedPeers();
        const before = b.store.getState();
        const beforeSnapshot = snapshot(before);

        a.store.update((s) => toggleTodo(s, "1"));
        exchange(a.doc, b.doc);

        const after = b.store.getState();
        expect(after).toEqual(toggleTodo(threeTodos(), "1"));
        expect(after).not.toBe(before);
        expect(after.todos).not.toBe(before.todos);
        expect(after.todos[0]).not.toBe(before.todos[0]);
        expect(after.todos[1]).toBe(before.todos[1]);
        expect(after.todos[2]).toBe(before.todos[2]);
        expect(before).toEqual(beforeSnapshot);
      });

      scenario(
        "two peers seeding an empty room at once end with one state that keeps each peer's own keys (replica ids %i and %i)",
      ).each(replicaOrders, async (idA, idB) => {
        const a = peer(createDoc(idA), { count: 1, title: "a", onlyA: true });
        const b = peer(createDoc(idB), { count: 2, title: "b", onlyB: true });
        // Lets what a library reports in a microtask run.
        const settled = (): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve));
        try {
          exchange(a.doc, b.doc);
          await settled();
          exchange(a.doc, b.doc);
          await settled();

          expect(b.backend.read()).toEqual(a.backend.read());
          expect(a.store.getState()).toEqual(a.backend.read());
          expect(b.store.getState()).toEqual(a.backend.read());
          const state = a.backend.read();
          expect([1, 2]).toContain(state.count);
          expect(["a", "b"]).toContain(state.title);
          expect(state).toMatchObject({ onlyA: true, onlyB: true });
        } finally {
          a.engine.disconnect();
          b.engine.disconnect();
        }
      });

      scenario(
        "a peer seeding before a populated room arrives keeps the room's other keys (replica ids %i and %i)",
      ).each(replicaOrders, (idA, idB) => {
        const room = createDoc(idA);
        const roomBackend = backend(room);
        roomBackend.write({ count: 7, roomOnly: true });
        const late = peer(createDoc(idB), { count: 0, lateOnly: true });
        try {
          exchange(room, late.doc);

          const state = roomBackend.read();
          expect(state).toMatchObject({ roomOnly: true, lateOnly: true });
          expect([0, 7]).toContain(state.count);
          expect(late.backend.read()).toEqual(state);
          expect(late.store.getState()).toEqual(state);
        } finally {
          late.engine.disconnect();
        }
      });

      scenario(
        "late joiner adopts existing todos without wiping them (replica ids %i and %i)",
      ).each(replicaOrders, (idA, idB) => {
        const docA = createDoc(idA);
        const docB = createDoc(idB);
        const a = peer(docA, threeTodos());
        exchange(docA, docB);

        const b = peer(docB, {
          ...threeTodos(),
          todos: [todo("local", "Local sample")],
        });
        expect(b.store.getState()).toEqual(threeTodos());

        exchange(docA, docB);
        expect(a.store.getState()).toEqual(threeTodos());
        expect(b.store.getState()).toEqual(threeTodos());
        expect(a.backend.read()).toEqual(threeTodos());
      });

      if (onLocalUpdate)
        scenario(
          "sends one small update per toggle, add, keystroke, and middle delete with 50 todos",
        ).run(() => {
          const { a, b } = twoSyncedPeers(() => manyTodos(50));
          const sizes: number[] = [];
          onLocalUpdate(a.doc, (update) => sizes.push(update.byteLength));

          a.store.update((s) => toggleTodo(s, "25"));
          expect(sizes).toHaveLength(1);
          a.store.update((s) => addTodo(s, todo("51")));
          expect(sizes).toHaveLength(2);
          a.store.update((s) => setSearchTerm(s, "x"));
          expect(sizes).toHaveLength(3);
          a.store.update((s) => deleteTodo(s, "10"));
          expect(sizes).toHaveLength(4);

          expect(sizes.every((size) => size < 200)).toBe(true);
          exchange(a.doc, b.doc);
          expect(b.store.getState()).toEqual(a.store.getState());
        });

      scenario(
        "leaves object entries holding undefined out on the writer and on peers",
      ).run(() => {
        const doc = createDoc();
        const written = backend(doc);
        written.write({ a: 1, b: 1, nested: { c: 1, d: 1 } });

        written.write({ a: undefined, b: 1, nested: { c: undefined, d: 1 } });

        const other = createDoc();
        exchange(doc, other);
        for (const read of [written.read(), backend(other).read()]) {
          const state = read as { nested: object };
          expect(Object.keys(state).sort()).toEqual(["b", "nested"]);
          expect(Object.keys(state.nested)).toEqual(["d"]);
        }
      });

      scenario("keeps a peer's document when a read result is mutated").run(
        () => {
          const doc = createDoc();
          const written = backend(doc);
          written.write({ obj: { a: [1] } });

          (written.read() as { obj: { a: number[] } }).obj.a.push(2);

          const other = createDoc();
          exchange(doc, other);
          expect(backend(other).read()).toEqual({ obj: { a: [1] } });
        },
      );

      scenario("replicates adding and deleting a %s key").each(
        prototypeMemberKeys.map((key): [string] => [key]),
        (key) => {
          const initial = () => ({
            byName: { bob: 1 } as Record<string, number>,
          });
          const docA = createDoc();
          const docB = createDoc();
          const a = peer(docA, initial());
          exchange(docA, docB);
          const b = peer(docB, initial());

          a.store.setState({ byName: { bob: 1, [key]: 2 } });
          exchange(docA, docB);
          expect(b.store.getState().byName[key]).toBe(2);

          a.store.setState({ byName: { bob: 1 } });
          exchange(docA, docB);
          const written = a.backend.read() as { byName: object };
          expect(Object.keys(written.byName)).toEqual(["bob"]);
          expect(Object.keys(b.store.getState().byName)).toEqual(["bob"]);
        },
      );

      scenario("replicates %j to %j through both stores").each(
        unicodeEdits,
        (before, after) => {
          const initial = () => {
            const state = threeTodos();
            state.todos[0].title = before;
            state.searchTerm = before;
            return state;
          };
          // Titles are text and the search term a plain value, so both kinds round-trip.
          const { a, b } = twoSyncedPeers(initial, 1, 2, { text: todoTitles });
          try {
            a.store.update((state) => ({
              ...renameTodo(state, "1", after),
              searchTerm: after,
            }));
            const expected = {
              ...renameTodo(initial(), "1", after),
              searchTerm: after,
            };
            expect(a.backend.read()).toEqual(expected);
            exchange(a.doc, b.doc);
            expect(b.backend.read()).toEqual(expected);
            expect(a.store.getState()).toEqual(expected);
            expect(b.store.getState()).toEqual(expected);
          } finally {
            a.engine.disconnect();
            b.engine.disconnect();
          }
        },
      );

      scenario(
        "merges an emoji replacement with a peer's surrounding text edits",
      ).run(() => {
        const { a, b } = twoSyncedPeers(
          () => ({ ...threeTodos(), searchTerm: "a😀b" }),
          1,
          2,
          { text: (path) => path[0] === "searchTerm" },
        );
        try {
          a.store.update((state) => setSearchTerm(state, "a😃b"));
          b.store.update((state) => setSearchTerm(state, "prefix a😀b suffix"));
          exchange(a.doc, b.doc);
          expect(a.store.getState().searchTerm).toBe("prefix a😃b suffix");
          expect(b.store.getState()).toEqual(a.store.getState());
          expect(a.backend.read()).toEqual(b.backend.read());
        } finally {
          a.engine.disconnect();
          b.engine.disconnect();
        }
      });

      scenario(
        "keeps one written value of short strings replaced at once (replica ids %i and %i)",
      ).each(replicaOrders, (idA, idB) => {
        const { before, a, b } = concurrentReplacements;
        const docA = createDoc(idA);
        const docB = createDoc(idB);
        const backendA = backend(docA);
        backendA.write(before);
        exchange(docA, docB);
        const backendB = backend(docB);

        backendA.write(a);
        backendB.write(b);
        exchange(docA, docB);

        expectOneWrittenValue(backendA.read());
        expect(backendB.read()).toEqual(backendA.read());
      });
    }

    // Scenarios register as this callback runs, so only now is every name known.
    if (unused.size > 0)
      throw new Error(
        `${name} lists known failures that match no scenario: ${[...unused].join(", ")}`,
      );
  });
};
