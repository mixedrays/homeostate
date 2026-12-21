import * as Y from "yjs";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { createSyncEngine, type SyncEngineOptions } from "@homeostate/core";
import {
  addTodo,
  createTestStore,
  describeCrdtBackend,
  threeTodos,
  todo,
  toggleTodo,
  type TodoState,
} from "@homeostate/core/conformance";
import {
  createYjsBackend,
  type YjsBackend,
  type YjsBackendOptions,
} from "../index.js";

const NAME = "shared";

/** What the suite needs of Yjs, whichever map the backend syncs. */
const replication = {
  exchange: (a: Y.Doc, b: Y.Doc) => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  },
  onLocalUpdate: (doc: Y.Doc, listener: (update: Uint8Array) => void) => {
    const handler = (
      update: Uint8Array,
      _origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction,
    ): void => {
      if (transaction.local) listener(update);
    };
    doc.on("update", handler);
    return () => doc.off("update", handler);
  },
};

/** Builds shared types for `value`'s objects and arrays, keeping every key, `__proto__` too. */
const toShared = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const array = new Y.Array<unknown>();
    array.push(value.map(toShared));
    return array;
  }
  if (value !== null && typeof value === "object")
    return new Y.Map(
      Object.entries(value).map(([key, item]) => [key, toShared(item)]),
    );
  return value;
};

/** The shared type at `path` in `doc`'s synced map. */
const at = (doc: Y.Doc, path: (string | number)[]): unknown =>
  path.reduce<unknown>(
    (container, key) =>
      container instanceof Y.Map
        ? container.get(key as string)
        : (container as Y.Array<unknown>).get(key as number),
    doc.getMap(NAME),
  );

describeCrdtBackend("createYjsBackend", {
  createDoc: (id) => {
    const doc = new Y.Doc();
    if (id !== undefined) doc.clientID = id;
    return doc;
  },
  backend: (doc, options) => createYjsBackend(doc, NAME, options),
  ...replication,
  storeForeign: (doc, key, value) => {
    doc.getMap(NAME).set(key, value);
  },
  storeForeignContainers: (doc, key, value) => {
    doc.getMap(NAME).set(key, toShared(value));
  },
  containerId: at,
  isText: (doc, path) => at(doc, path) instanceof Y.Text,
});

/**
 * An app's layout, with the synced map nested under `app.todos`. Every replica starts from this
 * one update, so they share the nested map instead of each creating its own.
 */
const layout = (() => {
  const doc = new Y.Doc();
  doc.clientID = 0;
  doc.getMap("app").set("todos", new Y.Map());
  return Y.encodeStateAsUpdate(doc);
})();

const nestedMap = (doc: Y.Doc): Y.Map<unknown> =>
  doc.getMap("app").get("todos") as Y.Map<unknown>;

describe("createYjsBackend", () => {
  it("has no revision inside a transaction, and a new one once its observers are called", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    backend.write({ count: 1 });
    const before = backend.revision();
    let observed: unknown;
    doc.getMap(NAME).observe(() => {
      observed = backend.revision();
    });

    doc.transact(() => {
      doc.getMap(NAME).set("count", 2);
      expect(backend.revision()).toBeUndefined();
    });

    expect(observed).toBeDefined();
    expect(observed).not.toBe(before);
    expect(backend.revision()).toBe(observed);
  });

  it("has no revision while a transaction an observer started waits for its observers", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    const map = doc.getMap(NAME);
    const observed: unknown[] = [];
    // Called first, so its transaction has changed the map when the next observer is called.
    map.observe(() => {
      if (!map.has("derived")) map.set("derived", 1);
    });
    map.observe(() => observed.push(backend.revision()));

    map.set("count", 1);

    expect(observed).toHaveLength(2);
    expect(observed[0]).toBeUndefined();
    expect(observed[1]).toBeDefined();
  });

  it("keeps its revision for an update the document already holds", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    backend.write({ count: 1 });
    const before = backend.revision();

    Y.applyUpdate(doc, Y.encodeStateAsUpdate(doc));

    expect(backend.revision()).toBe(before);
  });

  it("keeps its revision for a change elsewhere in the document", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    backend.write({ count: 1 });
    const before = backend.revision();

    doc.getText("editor").insert(0, "typed");
    createYjsBackend(doc, "other").write({ count: 2 });

    expect(backend.revision()).toBe(before);
  });

  it("has a new revision for an edit deep inside the map once its observers are called", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME, {
      text: (path) => path.at(-1) === "title",
    });
    backend.write({ todos: [{ id: "1", title: "Todo" }] });
    const before = backend.revision();
    const title = at(doc, ["todos", 0, "title"]) as Y.Text;
    let observed: unknown;
    title.observe(() => {
      observed = backend.revision();
    });

    title.insert(4, "!");

    expect(observed).toBeDefined();
    expect(observed).not.toBe(before);
    expect(backend.revision()).toBe(observed);
  });
});

describe("a write that throws", () => {
  /** A text policy that throws for a string under a key named `bad`. */
  const text: YjsBackendOptions["text"] = (path) => {
    if (path.includes("bad")) throw new Error("no strings under bad");
    return false;
  };

  /** A backend holding `initial`, and what its document does from then on. */
  const written = (initial: Record<string, unknown>) => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME, { text });
    backend.write(initial);
    const onUpdate = vi.fn();
    doc.on("update", onUpdate);
    return { doc, backend, onUpdate, revision: backend.revision() };
  };

  /** `{ leaf: 1 }` inside `depth` maps. */
  const nested = (depth: number): Record<string, unknown> => {
    let value: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < depth; i++) value = { c: value };
    return value;
  };

  it("leaves the document, its updates and its revision as they were", () => {
    const { doc, backend, onUpdate, revision } = written({ a: 1, b: 1, c: 1 });

    expect(() => backend.write({ a: 2, b: { bad: "x" }, c: 2 })).toThrow(
      "no strings under bad",
    );

    expect(doc.getMap(NAME).toJSON()).toEqual({ a: 1, b: 1, c: 1 });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(backend.revision()).toBe(revision);
  });

  it("leaves a list alone when the value that throws follows a splice", () => {
    const { doc, backend, onUpdate } = written({ list: [1, 2, 3] });

    expect(() => backend.write({ list: [0, 1, 2, 3, { bad: "x" }] })).toThrow();

    expect(doc.getMap(NAME).toJSON()).toEqual({ list: [1, 2, 3] });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an insert",
      [{ id: "x" }, "kept", { id: "a" }],
      [{ id: "y" }, { id: "z" }, "kept", { id: "a", done: true }],
    ],
    [
      "a delete",
      [{ id: "x" }, { id: "w" }, "kept", { id: "a" }],
      [{ id: "y" }, "kept", { id: "a", done: true }],
    ],
    [
      "an insert and a replace",
      [{ id: "x" }, { id: "w" }, { id: "a" }],
      [{ id: "y" }, { id: "x" }, "w", { id: "a", done: true }],
    ],
  ])("edits an item in place after %s before it", (_, list, next) => {
    const { doc, backend } = written({ list });
    const item = at(doc, ["list", list.length - 1]);

    backend.write({ list: next });

    expect(doc.getMap(NAME).toJSON()).toEqual({ list: next });
    expect(at(doc, ["list", next.length - 1])).toBe(item);
  });

  it("reports the failure through the engine and sends peers nothing", () => {
    const doc = new Y.Doc();
    const peer = new Y.Doc();
    replication.onLocalUpdate(doc, (update) => Y.applyUpdate(peer, update));
    const store = createTestStore<Record<string, unknown>>({
      a: 1,
      b: 1,
      c: 1,
    });
    const onError = vi.fn();
    const engine = createSyncEngine({
      backend: createYjsBackend(doc, NAME, { text }),
      adapter: store.adapter,
      onError,
    });
    engine.connect();
    const onPeerUpdate = vi.fn();
    peer.on("update", onPeerUpdate);

    store.setState({ a: 2, b: { bad: "x" }, c: 2 });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "no strings under bad" }),
      "backend",
    );
    expect(engine.getStatus().failure).toEqual({
      error: onError.mock.calls[0]?.[0],
      source: "backend",
    });
    expect(onPeerUpdate).not.toHaveBeenCalled();
    expect(peer.getMap(NAME).toJSON()).toEqual({ a: 1, b: 1, c: 1 });
  });

  it("stores maps and arrays nested 256 levels deep", () => {
    const { doc, backend } = written({ a: 1 });

    backend.write({ a: 1, c: nested(254), d: [nested(254)] });

    expect(doc.getMap(NAME).toJSON()).toEqual({
      a: 1,
      c: nested(254),
      d: [nested(254)],
    });
  });

  it.each([
    ["a map", { c: nested(256) }],
    ["an array", { d: [nested(255)] }],
  ])(
    "throws a RangeError naming the limit for %s nested deeper, leaving the document alone",
    (_, deep) => {
      const { doc, backend, onUpdate } = written({ a: 1, c: 1 });

      expect(() => backend.write({ a: 2, ...deep })).toThrow(
        expect.objectContaining({
          name: "RangeError",
          message: expect.stringMatching(/256/),
        }),
      );

      expect(doc.getMap(NAME).toJSON()).toEqual({ a: 1, c: 1 });
      expect(onUpdate).not.toHaveBeenCalled();
    },
  );

  it("counts the levels from the synced map, not from the value written", () => {
    const { backend } = written({ c: nested(200) });
    const deeper = nested(200);
    let bottom = deeper;
    for (let i = 0; i < 200; i++) bottom = bottom.c as Record<string, unknown>;
    bottom.more = nested(60);

    expect(() => backend.write({ c: deeper })).toThrow(RangeError);
  });
});

describe("a removed map", () => {
  /** A replica of `update`, the layout every peer starts from. */
  const replica = (update = layout): Y.Doc => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    return doc;
  };

  /** Like `layout`, with the synced map one level deeper, under `app.section.todos`. */
  const deepLayout = (() => {
    const doc = new Y.Doc();
    doc.clientID = 0;
    const section = new Y.Map<unknown>();
    doc.getMap("app").set("section", section);
    section.set("todos", new Y.Map());
    return Y.encodeStateAsUpdate(doc);
  })();

  /**
   * A connected backend over the nested map, whose engine takes `onError`, and a peer that
   * replaces the map under `key`.
   */
  const replacedBy = (
    key: "todos" | "section",
    onError?: SyncEngineOptions["onError"],
  ) => {
    const deep = key === "section";
    const update = deep ? deepLayout : layout;
    const doc = replica(update);
    const peer = replica(update);
    const synced = deep
      ? ((doc.getMap("app").get("section") as Y.Map<unknown>).get(
          "todos",
        ) as Y.Map<unknown>)
      : nestedMap(doc);
    const backend = createYjsBackend(synced);
    const store = createTestStore(threeTodos());
    const engine = createSyncEngine({
      backend,
      adapter: store.adapter,
      onError,
    });
    engine.connect();
    replication.exchange(doc, peer);

    const replace = (): void => {
      peer.getMap("app").set(key, new Y.Map());
      replication.exchange(doc, peer);
    };
    return { doc, peer, backend, engine, store, replace };
  };

  it("reports the removal at once, and once, as a backend failure", () => {
    const onError = vi.fn();
    const { doc, engine, store, replace } = replacedBy("todos", onError);

    replace();
    doc.getMap("app").set("title", "Mine");

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/removed/) }),
      "backend",
    );
    expect(engine.getStatus().failure).toEqual({
      error: onError.mock.calls[0]?.[0],
      source: "backend",
    });
    expect(store.getState()).toEqual(threeTodos());
  });

  it("reports the removal of a map holding the synced map", () => {
    const onError = vi.fn();
    const { replace } = replacedBy("section", onError);

    replace();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "backend");
  });

  it("keeps the store's state after the removal, and reports each store change as a backend failure", () => {
    const onError = vi.fn();
    const { engine, store, replace } = replacedBy("todos", onError);

    replace();
    store.update((s) => toggleTodo(s, "1"));
    store.update((s) => toggleTodo(s, "2"));

    expect(store.getState()).toEqual(
      toggleTodo(toggleTodo(threeTodos(), "1"), "2"),
    );
    expect(onError).toHaveBeenCalledTimes(3);
    for (const [error, source] of onError.mock.calls) {
      expect(error).toEqual(
        expect.objectContaining({ message: expect.stringMatching(/removed/) }),
      );
      expect(source).toBe("backend");
    }
    expect(engine.getStatus().failure).toEqual({
      error: onError.mock.calls[2]?.[0],
      source: "backend",
    });
  });

  it("throws from read and write once the map is removed", () => {
    const { backend, replace } = replacedBy("todos", () => {});

    replace();

    expect(() => backend.read()).toThrow(/removed/);
    expect(() => backend.write(threeTodos(), {})).toThrow(/removed/);
  });

  it("throws the removal from the update that brought it, without onError", () => {
    const { engine, store, replace } = replacedBy("todos");

    expect(replace).toThrow(/removed/);
    expect(engine.getStatus().failure).toEqual({
      error: expect.any(Error),
      source: "backend",
    });
    expect(store.getState()).toEqual(threeTodos());
  });

  it("stops watching for the removal once unsubscribed", () => {
    const doc = replica();
    const peer = replica();
    const onChange = vi.fn();
    const unsubscribe = createYjsBackend(nestedMap(doc)).subscribe(onChange);

    unsubscribe();
    peer.getMap("app").set("todos", new Y.Map());
    replication.exchange(doc, peer);

    expect(onChange).not.toHaveBeenCalled();
  });

  it("fails the next connect() after a removal while disconnected", () => {
    const onError = vi.fn();
    const { engine, store, replace } = replacedBy("todos", onError);

    engine.disconnect();
    replace();

    expect(onError).not.toHaveBeenCalled();
    expect(() => engine.connect()).toThrow(/removed/);
    expect(engine.getStatus()).toMatchObject({
      connected: false,
      failure: { error: expect.any(Error), source: "backend" },
    });
    expect(store.getState()).toEqual(threeTodos());
  });

  describe("with an update waiting for an earlier one", () => {
    /** Two updates from a third replica to another shared type, the second needing the first. */
    const twoUpdates = (doc: Y.Doc): [Uint8Array, Uint8Array] => {
      const other = replica();
      other.clientID = 3;
      replication.exchange(doc, other);
      const updates: Uint8Array[] = [];
      other.on("update", (update: Uint8Array) => updates.push(update));
      other.getText("notes").insert(0, "a");
      other.getText("notes").insert(1, "b");
      return [updates[0] as Uint8Array, updates[1] as Uint8Array];
    };

    it("reports a removal while the gap is open at once, and not again when it closes", () => {
      const onError = vi.fn();
      const { doc, store, replace } = replacedBy("todos", onError);
      const [u0, u1] = twoUpdates(doc);

      Y.applyUpdate(doc, u1);
      replace();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.any(Error), "backend");
      Y.applyUpdate(doc, u0);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(store.getState()).toEqual(threeTodos());
    });

    it("reports once a removal in the transaction that closes a gap the watch began with", () => {
      const onError = vi.fn();
      const { doc, peer, engine, store } = replacedBy("todos", onError);
      const updates: Uint8Array[] = [];
      peer.on("update", (update: Uint8Array) => updates.push(update));
      peer.transact(() => {
        peer.getText("notes").insert(0, "a");
        peer.getMap("app").set("todos", new Y.Map());
      });
      peer.getText("notes").insert(1, "b");
      engine.disconnect();
      Y.applyUpdate(doc, updates[1] as Uint8Array);
      engine.connect();

      Y.applyUpdate(doc, updates[0] as Uint8Array);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.any(Error), "backend");
      expect(store.getState()).toEqual(threeTodos());
    });
  });

  it("throws a TypeError for a map already removed from its document", () => {
    const doc = replica();
    const removed = nestedMap(doc);
    doc.getMap("app").delete("todos");

    expect(() => createYjsBackend(removed)).toThrow(TypeError);
  });
});

/** The origins of the transactions `doc` runs while `run` does. */
const originsDuring = (doc: Y.Doc, run: () => void): unknown[] => {
  const origins: unknown[] = [];
  const record = (transaction: Y.Transaction): void => {
    origins.push(transaction.origin);
  };
  doc.on("afterTransaction", record);
  try {
    run();
  } finally {
    doc.off("afterTransaction", record);
  }
  return origins;
};

describe("map and origin", () => {
  it("syncs a store into a nested map, leaving the rest of the document alone", () => {
    const doc = new Y.Doc();
    const app = doc.getMap("app");
    app.set("title", "Mine");
    const todos = new Y.Map<unknown>();
    app.set("todos", todos);
    const store = createTestStore(threeTodos());

    const backend = createYjsBackend(todos);
    createSyncEngine({ backend, adapter: store.adapter }).connect();

    expect(backend.map).toBe(todos);
    expect(app.toJSON()).toEqual({ title: "Mine", todos: threeTodos() });
  });

  it("runs no transaction for a store change to an omitted key, also after a remote change", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    const store = createTestStore(threeTodos());
    createSyncEngine({
      backend,
      adapter: store.adapter,
      omit: ["searchTerm"],
    }).connect();
    const revision = backend.revision();

    const origins = originsDuring(doc, () =>
      store.update((s) => ({ ...s, searchTerm: "x" })),
    );
    expect(origins).toEqual([]);
    expect(backend.revision()).toBe(revision);

    doc.transact(() => backend.map.set("filterStatus", "done"), "editor");
    const afterRemote = originsDuring(doc, () =>
      store.update((s) => ({ ...s, searchTerm: "y" })),
    );

    expect(afterRemote).toEqual([]);
    const synced: Partial<TodoState> = threeTodos();
    delete synced.searchTerm;
    expect(backend.read()).toEqual({ ...synced, filterStatus: "done" });
  });

  it("syncs a map in a subdocument, tagging its writes there", () => {
    const subdoc = new Y.Doc();
    new Y.Doc().getMap("rooms").set("one", subdoc);
    const synced = new Y.Map<unknown>();
    subdoc.getMap("app").set("store", synced);
    const backend = createYjsBackend(synced);
    const onRemoteChange = vi.fn();
    backend.subscribe(onRemoteChange);

    const origins = originsDuring(subdoc, () => backend.write({ count: 1 }));
    subdoc.transact(() => synced.set("count", 2));

    expect(origins).toEqual([backend.origin]);
    expect(onRemoteChange).toHaveBeenCalledTimes(1);
    expect(backend.read()).toEqual({ count: 2 });
  });

  it("throws a TypeError for a map outside any document", () => {
    expect(() => createYjsBackend(new Y.Map())).toThrow(TypeError);
  });

  it("keeps the document form as the one inferred from its type", () => {
    expectTypeOf<Parameters<typeof createYjsBackend>>().toEqualTypeOf<
      [doc: Y.Doc, name: string, options?: YjsBackendOptions]
    >();
  });
});

describe("a read of values other code stored by reference", () => {
  const forms = [
    {
      form: "document",
      create: () => {
        const doc = new Y.Doc();
        return { map: doc.getMap(NAME), backend: createYjsBackend(doc, NAME) };
      },
    },
    {
      form: "map",
      create: () => {
        const doc = new Y.Doc();
        doc.getMap("app").set("todos", new Y.Map());
        const map = nestedMap(doc);
        return { map, backend: createYjsBackend(map) };
      },
    },
  ];

  describe.each(forms)("through the $form form", ({ create }) => {
    it("returns a new object and array on every read, leaving the document alone when one is mutated", () => {
      const { map, backend } = create();
      map.set("obj", { a: [1], nested: { b: { c: 1 } } });
      map.set("list", [{ id: 1 }, [2]]);

      const first = backend.read() as {
        obj: { a: number[]; nested: { b: { c: number } } };
        list: [{ id: number }, number[]];
      };
      const second = backend.read() as typeof first;
      expect(second.obj).not.toBe(first.obj);
      expect(second.list).not.toBe(first.list);
      first.obj.a.push(2);
      first.obj.nested.b.c = 2;
      first.list[0].id = 2;
      first.list[1].push(3);
      first.list.push([]);

      const unchanged = {
        obj: { a: [1], nested: { b: { c: 1 } } },
        list: [{ id: 1 }, [2]],
      };
      expect(map.toJSON()).toEqual(unchanged);
      expect(second).toEqual(unchanged);
      expect(backend.read()).toEqual(unchanged);
    });

    it("copies a class instance nested in a foreign value as a plain object", () => {
      class Foo {
        x = [1];
      }
      const { map, backend } = create();
      map.set("w", { foo: new Foo(), at: new Date(0) });
      const store = createTestStore({});
      createSyncEngine({ backend, adapter: store.adapter }).connect();

      const read = backend.read() as { w: { foo: Foo; at: object } };
      expect(Object.getPrototypeOf(read.w.foo)).toBe(Object.prototype);
      expect(read.w.at).toEqual({});
      (store.getState() as unknown as { w: { foo: Foo } }).w.foo.x.push(2);
      read.w.foo.x.push(3);

      expect((map.get("w") as { foo: Foo }).foo.x).toEqual([1]);
      expect(backend.read()).toEqual({ w: { foo: { x: [1] }, at: {} } });
    });

    it("returns a copy of a foreign value that holds a __proto__ key, without the key", () => {
      const { map, backend } = create();
      map.set("obj", JSON.parse('{"a":1,"__proto__":{"isAdmin":true}}'));

      const read = backend.read() as { obj: Record<string, unknown> };

      expect(read.obj).toEqual({ a: 1 });
      expect(Object.getPrototypeOf(read.obj)).toBe(Object.prototype);
      expect(map.get("obj")).not.toBe(read.obj);
    });

    it("does not let the engine's store alias the document", () => {
      const { map, backend } = create();
      map.set("obj", { a: [1] });
      const store = createTestStore({});
      createSyncEngine({ backend, adapter: store.adapter }).connect();

      (store.getState() as unknown as { obj: { a: number[] } }).obj.a.push(2);

      expect(map.toJSON()).toEqual({ obj: { a: [1] } });
      expect(backend.read()).toEqual({ obj: { a: [1] } });
    });
  });
});

describe("undo", () => {
  it("undoes and redoes the store's own edits with a Y.UndoManager tracking its origin", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    const store = createTestStore(threeTodos());
    createSyncEngine({ backend, adapter: store.adapter }).connect();
    const undo = new Y.UndoManager(backend.map, {
      trackedOrigins: new Set([backend.origin]),
    });
    const toggled = toggleTodo(threeTodos(), "1");

    store.update((s) => toggleTodo(s, "1"));
    undo.stopCapturing();
    store.update((s) => addTodo(s, todo("4")));

    undo.undo();
    expect(store.getState()).toEqual(toggled);
    expect(backend.read()).toEqual(toggled);
    undo.undo();
    expect(store.getState()).toEqual(threeTodos());
    expect(backend.read()).toEqual(threeTodos());
    undo.redo();
    expect(store.getState()).toEqual(toggled);
    expect(backend.read()).toEqual(toggled);

    store.update((s) => toggleTodo(s, "2"));
    expect(backend.read()).toEqual(toggleTodo(toggled, "2"));
  });

  it("leaves a peer's changes alone when it undoes the store's own edit", () => {
    const doc = new Y.Doc();
    const backend = createYjsBackend(doc, NAME);
    const store = createTestStore(threeTodos());
    createSyncEngine({ backend, adapter: store.adapter }).connect();
    const peerDoc = new Y.Doc();
    replication.exchange(doc, peerDoc);
    const undo = new Y.UndoManager(backend.map, {
      trackedOrigins: new Set([backend.origin]),
    });

    store.update((s) => toggleTodo(s, "1"));
    const peer = createYjsBackend(peerDoc, NAME);
    peer.write(addTodo(peer.read() as unknown as TodoState, todo("4")));
    replication.exchange(doc, peerDoc);
    undo.undo();

    expect(store.getState()).toEqual(addTodo(threeTodos(), todo("4")));
  });
});

describe("an update that waits for an earlier one", () => {
  type State = Record<string, unknown>;

  /** Writes `next` with `backend`, and returns its update as a provider would send it. */
  const sendWrite = (backend: YjsBackend, next: State): Uint8Array => {
    const doc = backend.map.doc as Y.Doc;
    let sent: Uint8Array | undefined;
    const send = (update: Uint8Array): void => {
      sent = update;
    };
    doc.on("update", send);
    backend.write(next);
    doc.off("update", send);
    if (sent === undefined) throw new Error("The write changed nothing");
    return sent;
  };

  /**
   * A writer on client 1 and a reader on `readerId`, both holding `initial`, the reader's store
   * connected. `write` returns an update for `deliver`, in any order; `peer` adds client 3.
   * Backends take `options`, the engine `schedule`.
   */
  const gap = (
    initial: State,
    readerId = 2,
    options?: YjsBackendOptions,
    schedule?: SyncEngineOptions["schedule"],
  ) => {
    const writerDoc = new Y.Doc();
    writerDoc.clientID = 1;
    const readerDoc = new Y.Doc();
    readerDoc.clientID = readerId;
    const writer = createYjsBackend(writerDoc, NAME, options);
    writer.write(initial);
    const start = Y.encodeStateAsUpdate(writerDoc);
    Y.applyUpdate(readerDoc, start);
    const backend = createYjsBackend(readerDoc, NAME, options);
    const store = createTestStore<State>({});
    const engine = createSyncEngine({
      backend,
      adapter: store.adapter,
      schedule,
    });
    engine.connect();
    return {
      writerDoc,
      readerDoc,
      backend,
      store,
      engine,
      write: (next: State): Uint8Array => sendWrite(writer, next),
      deliver: (update: Uint8Array) => Y.applyUpdate(readerDoc, update),
      peer: () => {
        const doc = new Y.Doc();
        doc.clientID = 3;
        Y.applyUpdate(doc, start);
        const peer = createYjsBackend(doc, NAME, options);
        return { doc, write: (next: State) => sendWrite(peer, next) };
      },
    };
  };

  /** Exchanges every update between `docs`, once the test is done reordering them. */
  const syncAll = (...docs: Y.Doc[]): void => {
    for (const a of docs) for (const b of docs) replication.exchange(a, b);
  };

  type Gap = ReturnType<typeof gap>;

  it.each([
    [
      "the synced map",
      ({ write }: Gap): Uint8Array[] => [
        write({ text: "seed", log: "changed" }),
        write({ text: "changed", log: "changed" }),
      ],
      { text: "changed", log: "changed" },
    ],
    [
      "another shared type",
      ({ writerDoc }: Gap): Uint8Array[] => {
        const updates: Uint8Array[] = [];
        writerDoc.on("update", (update: Uint8Array) => updates.push(update));
        writerDoc.getText("notes").insert(0, "a");
        writerDoc.getText("notes").insert(1, "b");
        return updates;
      },
      { text: "seed", log: "seed" },
    ],
  ])(
    "delays a peer's change to another key until a gap in %s closes",
    (_where, open, closed) => {
      const initial = { text: "seed", log: "seed" };
      const context = gap(initial);
      const { readerDoc, backend, store, deliver, peer } = context;
      const onChange = vi.fn();
      backend.subscribe(onChange);
      const [u0, u1] = open(context) as [Uint8Array, Uint8Array];

      deliver(u1);
      deliver(peer().write({ ...initial, other: 1 }));
      expect(readerDoc.getMap(NAME).get("other")).toBe(1);
      expect(onChange).not.toHaveBeenCalled();
      expect(store.getState()).toEqual(initial);
      expect(backend.read()).toEqual(initial);
      deliver(u0);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(store.getState()).toEqual({ ...closed, other: 1 });
    },
  );

  it("keeps a peer's insert into a list the gap touched when the store changes that list", () => {
    const initial = { list: [1, 2, 3], log: 0 };
    const { writerDoc, readerDoc, store, write, deliver, peer } = gap(initial);
    const other = peer();
    const u0 = write({ ...initial, log: 1 });
    const u1 = write({ list: [1, 9, 3], log: 1 });

    deliver(u1);
    deliver(other.write({ ...initial, list: [1, 2, 3, 7] }));
    expect(readerDoc.getMap(NAME).toJSON()).toEqual({
      list: [1, 3, 7],
      log: 0,
    });
    store.update((state) => ({ ...state, list: [1, 2, 3, 4] }));
    deliver(u0);
    syncAll(writerDoc, readerDoc, other.doc);

    const synced = { list: [1, 9, 3, 7, 4], log: 1 };
    expect(store.getState()).toEqual(synced);
    expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
    expect(other.doc.getMap(NAME).toJSON()).toEqual(synced);
  });

  describe("the store's edit to a row a peer moved and changed during the gap", () => {
    type Row = { id: string; cells: Record<string, number> };
    const row = (id: string, cells: Record<string, number> = {}): Row => ({
      id,
      cells,
    });

    /**
     * Opens a gap on a reader holding `base` rows, delivers a peer's write of `rows`, has the
     * store set cell `a` of r1 to 2, closes the gap, and syncs every replica.
     */
    const editDuringGap = (base: Row[], rows: Row[]) => {
      const initial = { rows: base, log: 0 };
      const { writerDoc, readerDoc, store, write, deliver, peer } =
        gap(initial);
      const other = peer();
      const u0 = write({ ...initial, log: 1 });
      const u1 = write({ ...initial, log: 2 });

      deliver(u1);
      deliver(other.write({ rows, log: 0 }));
      store.update((state) => ({
        ...state,
        rows: (state.rows as Row[]).map((r) =>
          r.id === "r1" ? { ...r, cells: { ...r.cells, a: 2 } } : r,
        ),
      }));
      deliver(u0);
      syncAll(writerDoc, readerDoc, other.doc);

      return {
        store: store.getState(),
        docs: [writerDoc, readerDoc, other.doc].map((doc) =>
          doc.getMap(NAME).toJSON(),
        ),
      };
    };

    it("lands on that row after the peer inserted a row in front of it", () => {
      const { store, docs } = editDuringGap(
        [row("r1")],
        [row("r0"), row("r1", { b: 1 })],
      );

      const synced = { rows: [row("r0"), row("r1", { b: 1, a: 2 })], log: 2 };
      expect(store).toEqual(synced);
      expect(docs).toEqual([synced, synced, synced]);
    });

    it("lands on that row after the peer deleted the row in front of it", () => {
      const { store, docs } = editDuringGap(
        [row("r0"), row("r1")],
        [row("r1", { b: 1 })],
      );

      const synced = { rows: [row("r1", { b: 1, a: 2 })], log: 2 };
      expect(store).toEqual(synced);
      expect(docs).toEqual([synced, synced, synced]);
    });
  });

  it("keeps the store's replacement of a list item the gap replaced, beside the gap's", () => {
    const initial = { list: [1, 2, 3], log: 0 };
    const { writerDoc, readerDoc, store, write, deliver } = gap(initial);
    const u0 = write({ ...initial, log: 1 });
    const u1 = write({ list: [1, 9, 3], log: 1 });

    deliver(u1);
    store.update((state) => ({ ...state, list: [1, 5, 3] }));
    deliver(u0);
    syncAll(writerDoc, readerDoc);

    // As when two peers replace one item at once: an array keeps both new items.
    const synced = { list: [1, 9, 5, 3], log: 1 };
    expect(store.getState()).toEqual(synced);
    expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
  });

  it("merges a function or undefined entry an earlier write left as JSON would store it", () => {
    const initial = { todo: { done: false }, list: [{ x: 1 }], log: 0 };
    const { backend, write, deliver } = gap(initial);
    const u0 = write({ ...initial, log: 1 });
    const u1 = write({ ...initial, log: 2 });

    deliver(u1);
    // Two writes from one state, as from two stores on one backend: the first replaces the
    // object with a function and the list item with `undefined`, which JSON leaves out and
    // stores as `null`; the second changes both in place.
    backend.write({ todo: () => true, list: [undefined], log: 0 }, initial);
    backend.write({ todo: { done: true }, list: [{ x: 2 }], log: 0 }, initial);

    // The removed object loses the change made inside it; the replaced item takes the new one.
    expect(backend.read()).toEqual({ list: [{ x: 2 }], log: 0 });
    deliver(u0);
    expect(backend.read()).toEqual({ list: [{ x: 2 }], log: 2 });
  });

  describe("with text", () => {
    const options: YjsBackendOptions = { text: () => true };

    it("keeps a peer's insert into the text the gap touched when the store edits it", () => {
      const initial = { note: "hello world", log: "seed" };
      const { writerDoc, readerDoc, store, write, deliver, peer } = gap(
        initial,
        2,
        options,
      );
      const other = peer();
      const u0 = write({ ...initial, log: "changed" });
      const u1 = write({ note: "hello there", log: "changed" });

      deliver(u1);
      deliver(other.write({ ...initial, note: "hello world!" }));
      // The gap deleted what the update replaced, and keeps the rest waiting.
      expect(readerDoc.getMap(NAME).toJSON().note).not.toContain("world");
      expect(readerDoc.getMap(NAME).toJSON().note).toContain("!");
      store.update((state) => ({ ...state, note: "Hello world" }));
      deliver(u0);
      syncAll(writerDoc, readerDoc, other.doc);

      const synced = { note: "Hello there!", log: "changed" };
      expect(store.getState()).toEqual(synced);
      expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
      expect(other.doc.getMap(NAME).toJSON()).toEqual(synced);
    });
  });

  it("reports no change and keeps its read and revision while the gap is open, then reports one", () => {
    const { backend, write, deliver } = gap({ text: "seed", log: "seed" });
    const onChange = vi.fn();
    backend.subscribe(onChange);
    const revision = backend.revision();
    const u0 = write({ text: "seed", log: "changed" });
    const u1 = write({ text: "changed", log: "changed" });

    deliver(u1);
    expect(onChange).not.toHaveBeenCalled();
    expect(backend.revision()).toBe(revision);
    expect(backend.read()).toEqual({ text: "seed", log: "seed" });
    deliver(u0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(backend.revision()).not.toBe(revision);
    expect(backend.read()).toEqual({ text: "changed", log: "changed" });
  });

  it.each([
    ["a peer's change", { a: 1 }],
    ["the store's change", { b: 1 }],
  ])(
    "keeps %s from just before the gap when the store changes during it",
    (_change, change) => {
      const initial = { text: "seed", log: "seed" };
      const { store, write, deliver } = gap(initial);
      if ("a" in change) deliver(write({ ...initial, ...change }));
      else store.update((state) => ({ ...state, ...change }));
      const u0 = write({ ...initial, log: "changed", ...change });
      const u1 = write({ text: "changed", log: "changed", ...change });

      deliver(u1);
      store.update((state) => ({ ...state, other: 1 }));
      expect(store.getState()).toEqual({ ...initial, ...change, other: 1 });
      deliver(u0);
      expect(store.getState()).toEqual({
        text: "changed",
        log: "changed",
        ...change,
        other: 1,
      });
    },
  );

  it("applies a change it reported before a gap in another shared type once the gap closes", () => {
    const flushes: (() => void)[] = [];
    const flush = (): void => flushes.splice(0).forEach((run) => run());
    const { writerDoc, readerDoc, store, write, deliver } = gap(
      { text: "seed", log: "seed" },
      2,
      undefined,
      (run) => flushes.push(run),
    );
    deliver(write({ text: "changed", log: "seed" }));
    const updates: Uint8Array[] = [];
    writerDoc.on("update", (update: Uint8Array) => updates.push(update));
    writerDoc.getText("notes").insert(0, "a");
    writerDoc.getText("notes").insert(1, "b");

    // The change waits for the flush, which runs while the gap is open, after a store change.
    deliver(updates[1]);
    store.update((state) => ({ ...state, log: "local" }));
    flush();
    expect(readerDoc.getMap(NAME).toJSON()).toEqual({
      text: "changed",
      log: "local",
    });
    deliver(updates[0]);
    flush();
    expect(store.getState()).toEqual({ text: "changed", log: "local" });
  });

  it.each([
    ["above", 2],
    ["below", 0],
  ])(
    "leaves a hidden key alone when the store changes another key, with the reader's client ID %s the writer's",
    (_order, readerId) => {
      const { writerDoc, readerDoc, backend, store, write, deliver } = gap(
        { text: "seed", log: "seed" },
        readerId,
      );
      const sent: Uint8Array[] = [];
      replication.onLocalUpdate(readerDoc, (update) => sent.push(update));
      const u0 = write({ text: "seed", log: "changed" });
      const u1 = write({ text: "changed", log: "changed" });

      deliver(u1);
      store.update((state) => ({ ...state, other: 1 }));
      expect(store.getState()).toEqual({ text: "seed", log: "seed", other: 1 });
      expect(readerDoc.getMap(NAME).has("text")).toBe(false);
      deliver(u0);
      sent.forEach((update) => Y.applyUpdate(writerDoc, update));

      const synced = { text: "changed", log: "changed", other: 1 };
      expect(store.getState()).toEqual(synced);
      expect(backend.read()).toEqual(synced);
      expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
    },
  );

  it("writes the store's change to a key the gap touched over what the document holds", () => {
    const initial = {
      todo: { title: "seed", done: false },
      list: [1, 2, 3],
      log: 0,
    };
    const { writerDoc, readerDoc, store, write, deliver } = gap(initial);
    const sent: Uint8Array[] = [];
    replication.onLocalUpdate(readerDoc, (update) => sent.push(update));
    const u0 = write({ ...initial, log: 1 });
    const u1 = write({
      todo: { title: "changed", done: false },
      list: [1, 9, 3],
      log: 1,
    });

    deliver(u1);
    store.update((state) => ({
      ...state,
      todo: { title: "seed", done: true },
      list: [1, 2, 3, 4],
    }));
    deliver(u0);
    sent.forEach((update) => Y.applyUpdate(writerDoc, update));

    // The store's append survives, and the item the gap replaced stays gone.
    const synced = {
      todo: { title: "changed", done: true },
      list: [1, 9, 3, 4],
      log: 1,
    };
    expect(store.getState()).toEqual(synced);
    expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
  });

  describe("an engine that connects while the gap is open", () => {
    const initial = { text: "seed", log: "seed" };

    it.each([
      ["above", 2],
      ["below", 0],
    ])(
      "keeps the waiting update's value, with the reader's client ID %s the writer's",
      (_order, readerId) => {
        const { writerDoc, readerDoc, store, engine, write, deliver } = gap(
          initial,
          readerId,
        );
        engine.disconnect();
        const u0 = write({ text: "seed", log: "changed" });
        const u1 = write({ text: "changed", log: "changed" });

        deliver(u1);
        engine.connect();
        expect(store.getState()).toEqual(initial);
        expect(readerDoc.getMap(NAME).has("text")).toBe(false);
        deliver(u0);
        syncAll(readerDoc, writerDoc);

        const synced = { text: "changed", log: "changed" };
        expect(store.getState()).toEqual(synced);
        expect(readerDoc.getMap(NAME).toJSON()).toEqual(synced);
        expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
      },
    );

    it.each([
      ["nothing else", {}],
      ["a key only it holds", { only: 1 }],
    ])(
      "keeps the value the gap hides in the store through a store change, when the store holds %s",
      (_holds, only) => {
        const { writerDoc, readerDoc, backend, store, engine, write, deliver } =
          gap(initial);
        engine.disconnect();
        store.update((state) => ({ ...state, ...only }));
        const u0 = write({ text: "seed", log: "changed" });
        const u1 = write({ text: "changed", log: "changed" });

        deliver(u1);
        engine.connect();
        expect(readerDoc.getMap(NAME).toJSON()).toEqual({
          log: "seed",
          ...only,
        });
        expect(backend.read()).toEqual({ ...initial, ...only });
        store.update((state) => ({ ...state, other: 1 }));
        expect(store.getState()).toEqual({ ...initial, ...only, other: 1 });
        deliver(u0);
        syncAll(readerDoc, writerDoc);

        const synced = { text: "changed", log: "changed", ...only, other: 1 };
        expect(store.getState()).toEqual(synced);
        expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
      },
    );

    it("applies a peer's change made during a gap in another shared type once the gap closes", () => {
      const { writerDoc, store, engine, deliver, peer } = gap(initial);
      engine.disconnect();
      const updates: Uint8Array[] = [];
      writerDoc.on("update", (update: Uint8Array) => updates.push(update));
      writerDoc.getText("notes").insert(0, "a");
      writerDoc.getText("notes").insert(1, "b");

      deliver(updates[1]);
      deliver(peer().write({ ...initial, other: 1 }));
      engine.connect();
      expect(store.getState()).toEqual(initial);
      deliver(updates[0]);
      expect(store.getState()).toEqual({ ...initial, other: 1 });
    });

    // The backend has nothing from before the gap to show, since a peer changed the map after
    // its last read. It shows the map with the hole the gap made, so the engine seeds the
    // store's `text`, and Yjs's client order picks between that and the waiting update's.
    it.each([
      ["with", 2, true, "seed"],
      ["with", 0, true, "changed"],
      ["without", 2, false, "changed"],
      ["without", 0, false, "changed"],
    ])(
      "keeps a peer's value over the store's for a key both added while disconnected, %s a gap, with reader client %i",
      (_with, readerId, withGap, text) => {
        const { writerDoc, readerDoc, store, engine, write, deliver } = gap(
          initial,
          readerId,
        );
        engine.disconnect();
        deliver(write({ ...initial, x: "peer" }));
        store.update((state) => ({ ...state, x: "local" }));
        const u0 = write({ text: "seed", log: "changed", x: "peer" });
        const u1 = write({ text: "changed", log: "changed", x: "peer" });

        if (!withGap) deliver(u0);
        deliver(u1);
        engine.connect();
        deliver(u0);
        syncAll(readerDoc, writerDoc);

        const synced = { text, log: "changed", x: "peer" };
        expect(store.getState()).toEqual(synced);
        expect(readerDoc.getMap(NAME).toJSON()).toEqual(synced);
        expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
      },
    );

    // A backend that never read the map shows it with the hole the gap made, as above. Without
    // `seed`, the engine writes nothing for the key only the store holds.
    it.each([
      [true, 2, "seed"],
      [true, 0, "changed"],
      [false, 2, "changed"],
      [false, 0, "changed"],
    ])(
      "with seed %s and reader client %i, ends with the text %s through a backend created during the gap",
      (seed, readerId, text) => {
        const { writerDoc, readerDoc, write, deliver } = gap(initial, readerId);
        const u0 = write({ text: "seed", log: "changed" });
        deliver(write({ text: "changed", log: "changed" }));
        // The store holds what it held before, as when restored from storage.
        const backend = createYjsBackend(readerDoc, NAME);
        const store = createTestStore<State>(initial);

        createSyncEngine({ backend, adapter: store.adapter, seed }).connect();
        deliver(u0);
        syncAll(readerDoc, writerDoc);

        const synced = { text, log: "changed" };
        expect(store.getState()).toEqual(synced);
        expect(writerDoc.getMap(NAME).toJSON()).toEqual(synced);
      },
    );
  });

  describe("a backend no engine is subscribed to", () => {
    const initial = { text: "seed", log: "seed" };
    const subscriptions: [string, (backend: YjsBackend) => void][] = [
      ["that never subscribed", () => {}],
      ["that unsubscribed", (backend) => backend.subscribe(() => {})()],
    ];

    it.each(subscriptions)(
      "shows the map as it last read it, %s, while the gap is open",
      (_how, use) => {
        const { readerDoc, write, deliver } = gap(initial);
        const backend = createYjsBackend(readerDoc, NAME);
        backend.read();
        use(backend);
        const revision = backend.revision();
        const u0 = write({ text: "seed", log: "changed" });

        deliver(write({ text: "changed", log: "changed" }));
        expect(backend.read()).toEqual(initial);
        expect(backend.revision()).toBe(revision);
        deliver(u0);
        expect(backend.read()).toEqual({ text: "changed", log: "changed" });
        expect(backend.revision()).not.toBe(revision);
      },
    );

    it.each(subscriptions)(
      "reads the map as it is, %s, while the gap is open after a peer changed the map since its last read",
      (_how, use) => {
        const { readerDoc, write, deliver, peer } = gap(initial);
        const backend = createYjsBackend(readerDoc, NAME);
        backend.read();
        use(backend);
        deliver(peer().write({ ...initial, a: 1 }));
        const revision = backend.revision();
        write({ text: "seed", log: "changed" });

        deliver(write({ text: "changed", log: "changed" }));
        expect(backend.read()).toEqual({ log: "seed", a: 1 });
        expect(backend.revision()).not.toBe(revision);
      },
    );

    it("reads the map as it is while the gap is open, when it was created during the gap", () => {
      const { write, peer } = gap(initial);
      const other = peer();
      // A document no backend counted before the gap.
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(other.doc));
      write({ text: "seed", log: "changed" });
      Y.applyUpdate(doc, write({ text: "changed", log: "changed" }));
      const backend = createYjsBackend(doc, NAME);
      backend.read();

      Y.applyUpdate(doc, other.write({ ...initial, a: 1 }));

      expect(backend.read()).toEqual({ log: "seed", a: 1 });
    });
  });
});
