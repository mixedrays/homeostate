import { LoroDoc, LoroList, LoroMap, LoroText } from "loro-crdt";
import { describe, expect, it, vi } from "vitest";
import { createSyncEngine } from "@homeostate/core";
import {
  createTestStore,
  describeCrdtBackend,
} from "@homeostate/core/conformance";
import {
  createLoroBackend,
  createLoroPersistable,
  type LoroBackendOptions,
} from "../index.js";
import { textDeletePanicSnapshot } from "./fixtures/text-delete-panic.js";

const NAME = "shared";

/** The value at `path` from the synced map, a container or a plain value. */
const at = (doc: LoroDoc, path: (string | number)[]): unknown =>
  path.reduce<unknown>(
    (container, key) =>
      container instanceof LoroMap
        ? container.get(key as string)
        : (container as LoroList).get(key as number),
    doc.getMap(NAME),
  );

/** A container for `value` if it is an object or an array, every key kept, else `undefined`. */
const containerFor = (value: unknown): LoroMap | LoroList | undefined =>
  Array.isArray(value)
    ? new LoroList()
    : value !== null && typeof value === "object"
      ? new LoroMap()
      : undefined;

/** Fills the attached `container` with `value`'s entries, building containers at any depth. */
const fill = (container: LoroMap | LoroList, value: object): void => {
  Object.entries(value).forEach(([key, item]) => {
    const child = containerFor(item);
    if (container instanceof LoroList) {
      if (child) fill(container.insertContainer(Number(key), child), item);
      else container.insert(Number(key), item);
    } else if (child) fill(container.setContainer(key, child), item);
    else container.set(key, item);
  });
};

/**
 * Runs `act`, returns what the process reports as unhandled rejections in the 10 ms after it.
 * loro-crdt does not throw a subscriber's error: it rejects a promise.
 */
const rejectionsDuring = async (act: () => void): Promise<unknown[]> => {
  const rejections: unknown[] = [];
  const collect = (reason: unknown) => rejections.push(reason);
  const listeners = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", collect);
  try {
    act();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", collect);
    listeners.forEach((l) => process.on("unhandledRejection", l));
  }
  return rejections;
};

describeCrdtBackend("createLoroBackend", {
  createDoc: (id) => {
    const doc = new LoroDoc();
    if (id !== undefined) doc.setPeerId(id);
    return doc;
  },
  backend: (doc, options) => createLoroBackend(doc, NAME, options),
  exchange: (a, b) => {
    b.import(a.export({ mode: "update", from: b.version() }));
    a.import(b.export({ mode: "update", from: a.version() }));
  },
  onLocalUpdate: (doc, listener) => doc.subscribeLocalUpdates(listener),
  storeForeign: (doc, key, value) => {
    doc.getMap(NAME).set(key, value);
    doc.commit();
  },
  listenerErrors: rejectionsDuring,
  storeForeignContainers: (doc, key, value) => {
    fill(doc.getMap(NAME), { [key]: value });
    doc.commit();
  },
  containerId: (doc, path) => (at(doc, path) as LoroMap | LoroList).id,
  isText: (doc, path) => at(doc, path) instanceof LoroText,
});

describe("createLoroBackend", () => {
  it("moves its revision with an edit other code has not committed", () => {
    const doc = new LoroDoc();
    const backend = createLoroBackend(doc, NAME);
    backend.write({ count: 1 });
    const before = backend.revision();

    // Reported only once committed.
    doc.getMap(NAME).set("count", 2);

    expect(backend.revision()).not.toBe(before);
  });

  it("reports an edit other code has not committed before its next write", () => {
    const doc = new LoroDoc();
    const backend = createLoroBackend(doc, NAME);
    backend.write({ count: 1, other: 0 });
    const onRemoteChange = vi.fn();
    backend.subscribe(onRemoteChange);

    doc.getMap(NAME).set("count", 5);
    backend.write({ count: 1, other: 1 }, { count: 1, other: 0 });

    expect(onRemoteChange).toHaveBeenCalledTimes(1);
    expect(backend.read()).toEqual({ count: 5, other: 1 });
  });

  describe("a subscriber that throws while an uncommitted edit is reported", () => {
    it("does not stop later subscribers or fail the write", async () => {
      const doc = new LoroDoc();
      const backend = createLoroBackend(doc, NAME);
      backend.write({ count: 1, other: 0 });
      const error = new Error("first");
      const second = vi.fn();
      backend.subscribe(() => {
        throw error;
      });
      backend.subscribe(second);

      doc.getMap(NAME).set("count", 5);
      const rejections = await rejectionsDuring(() =>
        backend.write({ count: 1, other: 1 }, { count: 1, other: 0 }),
      );

      expect(second).toHaveBeenCalledTimes(1);
      expect(backend.read()).toEqual({ count: 5, other: 1 });
      expect(rejections).toEqual([error]);
    });

    it("reports every error and calls every subscriber", async () => {
      const doc = new LoroDoc();
      const backend = createLoroBackend(doc, NAME);
      backend.write({ count: 1 });
      const one = new Error("one");
      const two = new Error("two");
      const third = vi.fn();
      backend.subscribe(() => {
        throw one;
      });
      backend.subscribe(() => {
        throw two;
      });
      backend.subscribe(third);

      doc.getMap(NAME).set("count", 5);
      const rejections = await rejectionsDuring(() =>
        backend.write({ count: 6 }, { count: 1 }),
      );

      expect(third).toHaveBeenCalledTimes(1);
      expect(rejections).toEqual([one, two]);
    });
  });

  it("commits once and reports nothing when no edit is pending", () => {
    const doc = new LoroDoc();
    const backend = createLoroBackend(doc, NAME);
    backend.write({ count: 1 });
    const onRemoteChange = vi.fn();
    backend.subscribe(onRemoteChange);
    const commits = vi.fn();
    doc.subscribeLocalUpdates(commits);

    backend.write({ count: 2 });

    expect(commits).toHaveBeenCalledTimes(1);
    expect(onRemoteChange).not.toHaveBeenCalled();
  });

  it("keeps a store change made after an edit other code has not committed", () => {
    const doc = new LoroDoc();
    const store = createTestStore<Record<string, unknown>>({});
    const errors: unknown[] = [];
    createSyncEngine({
      backend: createLoroBackend(doc, NAME),
      adapter: store.adapter,
      onError: (error, source) => errors.push([source, error]),
    }).connect();
    store.update(() => ({ count: 1, other: 0 }));

    doc.getMap(NAME).set("count", 5);
    store.update((state) => ({ ...state, other: 1 }));

    expect(errors).toEqual([]);
    expect(store.getState()).toEqual({ count: 5, other: 1 });
    expect(doc.getMap(NAME).toJSON()).toEqual({ count: 5, other: 1 });
  });

  it("has no revision while checked out, and its latest one again after", () => {
    const doc = new LoroDoc();
    const backend = createLoroBackend(doc, NAME);
    backend.write({ count: 1 });
    const earlier = doc.frontiers();
    backend.write({ count: 2 });
    const latest = backend.revision();

    doc.checkout(earlier);
    expect(backend.revision()).toBeUndefined();
    doc.checkoutToLatest();

    expect(backend.revision()).toBe(latest);
  });

  // loro-crdt before 1.16.4 panics at commit on this delete when the document has a subscriber,
  // which the engine always adds, and every later call on the document throws.
  it("deletes a text in a restored document while the engine is connected", () => {
    const doc = new LoroDoc();
    createLoroPersistable(doc).apply(textDeletePanicSnapshot());
    const errors: unknown[] = [];
    const store = createTestStore<Record<string, unknown>>({});
    createSyncEngine({
      backend: createLoroBackend(doc, NAME, { text: () => true }),
      adapter: store.adapter,
      onError: (error, source) => errors.push([source, error]),
    }).connect();
    expect(store.getState().chaos).toBe("🙂y");

    store.update((state) => ({ ...state, chaos: "" }));
    store.update((state) => ({ ...state, log: "after" }));

    expect(errors).toEqual([]);
    expect(doc.getMap(NAME).toJSON()).toMatchObject({
      chaos: "",
      log: "after",
    });
  });

  describe("a store edit merged into a pending apply that moved and changed its row", () => {
    type Row = { id: string; cells: Record<string, number> };
    const row = (id: string, cells: Record<string, number> = {}): Row => ({
      id,
      cells,
    });
    const exchange = (a: LoroDoc, b: LoroDoc): void => {
      b.import(a.export({ mode: "update", from: b.version() }));
      a.import(b.export({ mode: "update", from: a.version() }));
    };

    it.each([
      {
        change: "an insert and an edit",
        base: [row("r1")],
        remote: [row("r0"), row("r1", { b: 1 })],
        expected: [row("r0"), row("r1", { b: 1, a: 2 })],
      },
      {
        change: "a delete and an edit",
        base: [row("r0"), row("r1")],
        remote: [row("r1", { b: 1 })],
        expected: [row("r1", { b: 1, a: 2 })],
      },
      {
        change: "an insert only",
        base: [row("r1")],
        remote: [row("r0"), row("r1")],
        expected: [row("r0"), row("r1", { a: 2 })],
      },
    ])(
      "lands on its row after $change from the other peer",
      async ({ base, remote, expected }) => {
        const a = new LoroDoc();
        a.setPeerId(1);
        const b = new LoroDoc();
        b.setPeerId(2);
        const backendB = createLoroBackend(b, NAME);
        backendB.write({ rows: base });
        exchange(b, a);
        const store = createTestStore<{ rows: Row[] }>({ rows: [] });
        createSyncEngine({
          backend: createLoroBackend(a, NAME),
          adapter: store.adapter,
          schedule: queueMicrotask,
        }).connect();

        backendB.write({ rows: remote }, { rows: base });
        exchange(b, a);
        // The apply waits for its microtask, so the store edits r1 before it runs.
        expect(store.getState().rows).toEqual(base);
        store.update((s) => ({
          rows: s.rows.map((r) =>
            r.id === "r1" ? { ...r, cells: { ...r.cells, a: 2 } } : r,
          ),
        }));
        await Promise.resolve();
        exchange(a, b);

        expect(store.getState().rows).toEqual(expected);
        expect(a.getMap(NAME).toJSON()).toEqual({ rows: expected });
        expect(b.getMap(NAME).toJSON()).toEqual({ rows: expected });
      },
    );
  });
});

describe("a write that throws", () => {
  /** A text policy that throws for a string under a key named `bad`. */
  const text: LoroBackendOptions["text"] = (path) => {
    if (path.includes("bad")) throw new Error("no strings under bad");
    return false;
  };

  /** A backend holding `initial`, and what its document does from then on. */
  const written = (initial: Record<string, unknown>) => {
    const doc = new LoroDoc();
    const backend = createLoroBackend(doc, NAME, { text });
    backend.write(initial);
    const onUpdate = vi.fn();
    doc.subscribeLocalUpdates(onUpdate);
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

    expect(backend.read()).toEqual({ a: 1, b: 1, c: 1 });
    expect(doc.getPendingTxnLength()).toBe(0);
    expect(backend.revision()).toBe(revision);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("sends the next write as one change of its own", () => {
    const { doc, backend, onUpdate } = written({ a: 1, b: 1, c: 1 });
    expect(() => backend.write({ a: 2, b: { bad: "x" }, c: 2 })).toThrow();
    const origins: string[] = [];
    doc.subscribe((event) => origins.push(event.origin ?? ""));
    const onRemoteChange = vi.fn();
    backend.subscribe(onRemoteChange);

    backend.write({ a: 2, b: 1, c: 1, d: 1 });

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(origins).toEqual([expect.stringMatching(/^homeostate:/)]);
    expect(onRemoteChange).not.toHaveBeenCalled();
    expect(backend.read()).toEqual({ a: 2, b: 1, c: 1, d: 1 });
  });

  it("leaves a list alone when the value that throws follows a splice", () => {
    const { backend, onUpdate } = written({ l: [1, 2, 3] });

    expect(() => backend.write({ l: [0, 1, { bad: "x" }, 2, 3] })).toThrow();

    expect(backend.read()).toEqual({ l: [1, 2, 3] });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("leaves the document alone for a bigint, which loro-crdt rejects", () => {
    const { doc, backend, onUpdate, revision } = written({ a: 1, b: 1 });

    expect(() => backend.write({ a: 2, b: { x: 1, y: 1n } })).toThrow(
      TypeError,
    );

    expect(backend.read()).toEqual({ a: 1, b: 1 });
    expect(doc.getPendingTxnLength()).toBe(0);
    expect(backend.revision()).toBe(revision);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("reports the failure through the engine and sends peers nothing", () => {
    const doc = new LoroDoc();
    const peer = new LoroDoc();
    doc.subscribeLocalUpdates((update) => peer.import(update));
    const store = createTestStore<Record<string, unknown>>({
      a: 1,
      b: 1,
      c: 1,
    });
    const onError = vi.fn();
    const engine = createSyncEngine({
      backend: createLoroBackend(doc, NAME, { text }),
      adapter: store.adapter,
      onError,
    });
    engine.connect();
    const onPeerUpdate = vi.fn();
    peer.subscribe(onPeerUpdate);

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

    store.update((state) => ({ ...state, d: 1 }));

    expect(store.getState()).toEqual({ a: 2, b: { bad: "x" }, c: 2, d: 1 });
    expect(doc.getMap(NAME).toJSON()).toEqual({ a: 1, b: 1, c: 1 });
    expect(onPeerUpdate).not.toHaveBeenCalled();
  });

  it("stores maps and lists nested 256 levels deep", () => {
    const { backend } = written({ a: 1 });

    backend.write({ a: 1, c: nested(254), d: [nested(254)] });

    expect(backend.read()).toEqual({
      a: 1,
      c: nested(254),
      d: [nested(254)],
    });
  });

  it.each([
    ["a map nested deeper", { c: nested(256) }],
    ["a list nested deeper", { d: [nested(255)] }],
    ["a map nested far deeper", { c: nested(3000) }],
  ])(
    "throws a RangeError naming the limit for %s, leaving the document alone",
    (_, deep) => {
      const { doc, backend, onUpdate, revision } = written({ a: 1, c: 1 });

      expect(() => backend.write({ a: 2, ...deep })).toThrow(
        expect.objectContaining({
          name: "RangeError",
          message: expect.stringMatching(/256/),
        }),
      );

      expect(backend.read()).toEqual({ a: 1, c: 1 });
      expect(doc.getPendingTxnLength()).toBe(0);
      expect(backend.revision()).toBe(revision);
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

describe("a list write that shifts items", () => {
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
    const doc = new LoroDoc();
    const backend = createLoroBackend(doc, NAME);
    backend.write({ list });
    const item = (at(doc, ["list", list.length - 1]) as LoroMap).id;

    backend.write({ list: next });

    expect(backend.read()).toEqual({ list: next });
    expect((at(doc, ["list", next.length - 1]) as LoroMap).id).toBe(item);
  });
});
