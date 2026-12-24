import { describe, expect, it, vi } from "vitest";
import {
  createPersistence,
  type PersistableDoc,
  type PersistenceAdapter,
} from "../index.js";
import { createMemoryPersistenceAdapter } from "../testing.js";
import { describePersistenceAdapter } from "./persistence-adapter-suite.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface ToyDoc extends PersistableDoc {
  /** A local edit */
  add: (op: string) => void;
  /** An update from a peer, as a provider would apply it */
  receive: (update: Uint8Array) => void;
  ops: () => string[];
}

/** A grow-only set of strings: the smallest CRDT that behaves like a document. */
const createToyDoc = (initial: string[] = []): ToyDoc => {
  const ops = new Set(initial);
  const listeners = new Set<(update: Uint8Array) => void>();

  const encodeOps = (list: string[]) => encoder.encode(JSON.stringify(list));
  const merge = (update: Uint8Array): string[] => {
    const incoming = JSON.parse(decoder.decode(update)) as string[];
    const fresh = incoming.filter((op) => !ops.has(op));
    fresh.forEach((op) => ops.add(op));
    return fresh;
  };
  const emit = (list: string[]) => {
    if (list.length > 0) listeners.forEach((l) => l(encodeOps(list)));
  };

  return {
    encode: () => encodeOps([...ops]),
    apply: (update) => {
      merge(update);
    },
    subscribe: (onUpdate) => {
      listeners.add(onUpdate);
      return () => {
        listeners.delete(onUpdate);
      };
    },
    add: (op) => {
      if (ops.has(op)) return;
      ops.add(op);
      emit([op]);
    },
    receive: (update) => emit(merge(update)),
    ops: () => [...ops].sort(),
  };
};

const restore = async (adapter: PersistenceAdapter, key = "doc") => {
  const doc = createToyDoc();
  const persistence = createPersistence(doc, adapter, { key });
  await persistence.whenLoaded;
  return { doc, persistence };
};

/** The oldest `count` updates stored under `key`. */
const storedPrefix = async (
  adapter: PersistenceAdapter,
  count: number,
  key = "doc",
) => (await adapter.load(key)).updates.slice(0, count);

describe("createPersistence", () => {
  it("restores local edits into a new document", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    doc.add("b");
    await persistence.destroy();

    const { doc: restored } = await restore(adapter);

    expect(restored.ops()).toEqual(["a", "b"]);
  });

  it("stores updates received from peers", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    const peer = createToyDoc(["remote"]);
    doc.receive(peer.encode());
    await persistence.flush();

    expect((await restore(adapter)).doc.ops()).toEqual(["remote"]);
  });

  it("stores what the document held before it was persisted", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const doc = createToyDoc(["seed"]);
    await createPersistence(doc, adapter, { key: "doc" }).flush();

    expect((await restore(adapter)).doc.ops()).toEqual(["seed"]);
  });

  it("does not store the updates it loaded again", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    doc.add("b");
    await persistence.destroy();
    expect(adapter.size("doc")).toBe(3);

    const reloaded = await restore(adapter);
    await reloaded.persistence.flush();

    expect(adapter.size("doc")).toBe(1);
  });

  it("stores updates made while loading", async () => {
    const adapter = createMemoryPersistenceAdapter();
    await adapter.append("doc", createToyDoc(["stored"]).encode());
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, { key: "doc" });
    doc.add("early");
    await persistence.flush();

    expect(doc.ops()).toEqual(["early", "stored"]);
    expect((await restore(adapter)).doc.ops()).toEqual(["early", "stored"]);
  });

  it("compacts the log every compactAfter updates", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      compactAfter: 3,
    });
    for (const op of ["a", "b", "c", "d"]) doc.add(op);
    await persistence.flush();

    expect(adapter.size("doc")).toBe(2);
    expect((await restore(adapter)).doc.ops()).toEqual(["a", "b", "c", "d"]);
  });

  it("compacts the log on demand", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    doc.add("b");
    await persistence.flush();
    expect(adapter.size("doc")).toBe(3);

    await persistence.compact();

    expect(adapter.size("doc")).toBe(1);
    expect((await restore(adapter)).doc.ops()).toEqual(["a", "b"]);
  });

  it("does not compact once storing has stopped", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    await persistence.clear();
    await persistence.compact();

    expect(adapter.size("doc")).toBe(0);
  });

  it("reports what is stored once pending writes finish", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    doc.add("b");

    const stats = await persistence.stats();

    const { updates } = await adapter.load("doc");
    expect(stats).toEqual({
      updates: 3,
      bytes: updates.reduce((total, update) => total + update.byteLength, 0),
    });
  });

  it("rejects stats when storage cannot be read", async () => {
    const error = new Error("storage unavailable");
    const memory = createMemoryPersistenceAdapter();
    let failing = false;
    const adapter: PersistenceAdapter = {
      ...memory,
      load: (key) => (failing ? Promise.reject(error) : memory.load(key)),
    };
    const { persistence } = await restore(adapter);
    failing = true;

    await expect(persistence.stats()).rejects.toBe(error);
  });

  it("compacts only on load with compactAfter Infinity", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      compactAfter: Infinity,
    });
    for (let i = 0; i < 150; i++) doc.add(`op-${i}`);
    await persistence.flush();

    expect(adapter.size("doc")).toBe(151);
  });

  it("never runs two storage calls at once", async () => {
    const memory = createMemoryPersistenceAdapter();
    let running = 0;
    let overlapped = false;
    const tracked =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        overlapped ||= running > 0;
        running++;
        await new Promise((resolve) => setTimeout(resolve, 0));
        try {
          return await call(...args);
        } finally {
          running--;
        }
      };
    const adapter: PersistenceAdapter = {
      load: tracked(memory.load),
      append: tracked(memory.append),
      compact: tracked(memory.compact),
      clear: tracked(memory.clear),
    };
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      compactAfter: 2,
    });
    for (const op of ["a", "b", "c"]) doc.add(op);
    await persistence.flush();

    expect(overlapped).toBe(false);
    expect((await restore(memory)).doc.ops()).toEqual(["a", "b", "c"]);
  });

  it("keeps every document's updates when several share a key", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const config = { key: "doc", compactAfter: 2 };
    const first = createToyDoc();
    const second = createToyDoc();
    const firstPersistence = createPersistence(first, adapter, config);
    const secondPersistence = createPersistence(second, adapter, config);

    for (const n of [1, 2, 3, 4, 5]) {
      first.add(`first-${n}`);
      second.add(`second-${n}`);
    }
    await Promise.all([
      firstPersistence.destroy(),
      secondPersistence.destroy(),
    ]);

    expect((await restore(adapter)).doc.ops()).toEqual([
      "first-1",
      "first-2",
      "first-3",
      "first-4",
      "first-5",
      "second-1",
      "second-2",
      "second-3",
      "second-4",
      "second-5",
    ]);
  });

  it("stops storing after destroy and keeps what was stored", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("kept");
    await persistence.destroy();
    doc.add("dropped");

    expect((await restore(adapter)).doc.ops()).toEqual(["kept"]);
  });

  it("removes the stored document on clear", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    await persistence.clear();
    doc.add("b");
    await persistence.flush();

    expect(adapter.size("doc")).toBe(0);
  });

  it("still removes the stored document on clear after destroy", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { doc, persistence } = await restore(adapter);
    doc.add("a");
    await persistence.destroy();
    await persistence.destroy();

    await persistence.clear();

    expect(adapter.size("doc")).toBe(0);
  });

  it("rejects clear when the stored document cannot be removed", async () => {
    const error = new Error("storage locked");
    const onError = vi.fn();
    const memory = createMemoryPersistenceAdapter();
    const adapter: PersistenceAdapter = {
      ...memory,
      clear: () => Promise.reject(error),
    };
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      onError,
    });
    doc.add("a");

    await expect(persistence.clear()).rejects.toBe(error);

    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(error);
    expect((await restore(memory)).doc.ops()).toEqual(["a"]);
  });

  it("removes the stored document on clear after earlier writes failed", async () => {
    const memory = createMemoryPersistenceAdapter();
    const append = vi.fn(memory.append);
    const adapter: PersistenceAdapter = { ...memory, append };
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      onError: vi.fn(),
    });
    doc.add("stored");
    await persistence.flush();
    append.mockRejectedValue(new Error("quota exceeded"));
    doc.add("lost");

    await expect(persistence.clear()).resolves.toBeUndefined();

    expect(memory.size("doc")).toBe(0);
    await expect(persistence.flush()).resolves.toBeUndefined();
  });

  it("loads empty when nothing is stored, even if the document holds state", async () => {
    const persistence = createPersistence(
      createToyDoc(["seed"]),
      createMemoryPersistenceAdapter(),
      { key: "doc" },
    );

    await expect(persistence.whenLoaded).resolves.toEqual({ status: "empty" });
  });

  it("loads once every stored update is applied, before the initial snapshot is written", async () => {
    const memory = createMemoryPersistenceAdapter();
    await memory.append("doc", createToyDoc(["stored"]).encode());
    let writeSnapshot!: () => void;
    const compact = vi.fn(
      async (...args: Parameters<typeof memory.compact>) => {
        await new Promise<void>((resolve) => {
          writeSnapshot = resolve;
        });
        await memory.compact(...args);
      },
    );
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, compact },
      { key: "doc" },
    );

    await expect(persistence.whenLoaded).resolves.toEqual({
      status: "loaded",
    });
    expect(doc.ops()).toEqual(["stored"]);
    expect(compact).toHaveBeenCalledOnce();
    expect(memory.size("doc")).toBe(1);
    writeSnapshot();
    await persistence.flush();
  });

  it("fails to load when storage cannot be read, after reporting the error", async () => {
    const error = new Error("storage unavailable");
    const onError = vi.fn();
    const adapter: PersistenceAdapter = {
      ...createMemoryPersistenceAdapter(),
      load: () => Promise.reject(error),
    };
    const doc = createToyDoc(["seed"]);
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      onError,
    });

    const loaded = await persistence.whenLoaded.then((result) => {
      expect(onError).toHaveBeenCalledWith(error);
      return result;
    });

    expect(loaded).toEqual({ status: "failed", error });
    expect(loaded.status === "failed" && loaded.error).toBe(error);
    expect(doc.ops()).toEqual(["seed"]);
  });

  it("applies the stored updates it can and keeps the one it cannot apply", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const onError = vi.fn();
    const stored = [
      encoder.encode("not json"),
      createToyDoc(["valid"]).encode(),
    ];
    for (const update of stored) await adapter.append("doc", update);
    const doc = createToyDoc();

    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      onError,
    });
    await persistence.whenLoaded;
    await persistence.flush();

    expect(doc.ops()).toEqual(["valid"]);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toBeInstanceOf(SyntaxError);
    expect(await storedPrefix(adapter, stored.length)).toEqual(stored);
  });

  it("loads partially with the error of each stored update it cannot apply, not later ones", async () => {
    const adapter = createMemoryPersistenceAdapter();
    for (const update of [
      encoder.encode("not json"),
      createToyDoc(["valid"]).encode(),
      encoder.encode("[1"),
    ])
      await adapter.append("doc", update);
    const reported: unknown[] = [];
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      compactAfter: 1,
      onError: (error) => reported.push(error),
    });
    doc.add("a");
    await persistence.flush();

    const loaded = await persistence.whenLoaded;

    // The compaction after the append reported both errors again.
    expect(reported).toHaveLength(4);
    expect(loaded).toEqual({ status: "partial", errors: reported.slice(0, 2) });
    expect(loaded.status === "partial" && loaded.errors[0]).toBe(reported[0]);
    expect(loaded.status === "partial" && loaded.errors[1]).toBe(reported[1]);
  });

  it("loads partially when no stored update can be applied", async () => {
    const adapter = createMemoryPersistenceAdapter();
    await adapter.append("doc", encoder.encode("not json"));

    const loaded = await createPersistence(createToyDoc(), adapter, {
      key: "doc",
      onError: vi.fn(),
    }).whenLoaded;

    expect(loaded).toEqual({
      status: "partial",
      errors: [expect.any(SyntaxError)],
    });
  });

  it("stores what the document held before it was persisted when it keeps the log", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const corrupt = encoder.encode("not json");
    await adapter.append("doc", corrupt);
    const doc = createToyDoc(["seed"]);

    await createPersistence(doc, adapter, {
      key: "doc",
      onError: vi.fn(),
    }).flush();

    const restored = createToyDoc();
    await createPersistence(restored, adapter, {
      key: "doc",
      onError: vi.fn(),
    }).flush();
    expect(restored.ops()).toEqual(["seed"]);
    expect(await storedPrefix(adapter, 1)).toEqual([corrupt]);
  });

  it("keeps a log it cannot apply, with other writers' entries, through every compaction", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const corrupt = encoder.encode("not json");
    // Another writer's snapshot, the update it cannot read, and another writer's append.
    await adapter.append("doc", createToyDoc(["other"]).encode());
    await adapter.compact("doc", createToyDoc(["snapshot"]).encode(), 1);
    await adapter.append("doc", corrupt);
    await adapter.append("doc", createToyDoc(["later"]).encode());
    const stored = (await adapter.load("doc")).updates;
    const onError = vi.fn();
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      compactAfter: 2,
      onError,
    });

    for (const op of ["a", "b", "c"]) doc.add(op);
    await persistence.flush();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(await storedPrefix(adapter, stored.length)).toEqual(stored);

    await persistence.compact();

    expect(onError).toHaveBeenCalledTimes(3);
    expect(await storedPrefix(adapter, stored.length)).toEqual(stored);
    const restored = createToyDoc();
    await createPersistence(restored, adapter, {
      key: "doc",
      onError: vi.fn(),
    }).flush();
    expect(restored.ops()).toEqual(["a", "b", "c", "later", "snapshot"]);
  });

  it("removes a log it cannot apply on clear, and compacts again after", async () => {
    const adapter = createMemoryPersistenceAdapter();
    await adapter.append("doc", encoder.encode("not json"));
    const doc = createToyDoc(["kept"]);
    await createPersistence(doc, adapter, {
      key: "doc",
      onError: vi.fn(),
    }).clear();
    expect(adapter.size("doc")).toBe(0);

    const { doc: next, persistence } = await restore(adapter);
    next.add("a");
    await persistence.compact();

    expect(adapter.size("doc")).toBe(1);
    expect((await restore(adapter)).doc.ops()).toEqual(["a"]);
  });

  it("appends a snapshot to store a failed append when it keeps a log it cannot apply", async () => {
    const memory = createMemoryPersistenceAdapter();
    const corrupt = encoder.encode("not json");
    await memory.append("doc", corrupt);
    const append = vi.fn(memory.append);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    append.mockRejectedValueOnce(new Error("quota exceeded"));
    doc.add("lost");

    await expect(persistence.flush()).resolves.toBeUndefined();

    expect(await storedPrefix(memory, 1)).toEqual([corrupt]);
    const restored = createToyDoc();
    await createPersistence(restored, memory, {
      key: "doc",
      onError: vi.fn(),
    }).whenLoaded;
    expect(restored.ops()).toEqual(["lost"]);
  });

  describe.each<[string, (error: Error) => PersistenceAdapter["append"]]>([
    [
      "throws",
      (error) => () => {
        throw error;
      },
    ],
    ["returns a rejected promise", (error) => () => Promise.reject(error)],
  ])("when append %s", (_, failing) => {
    it("reports a failed append and stores it again with a compaction after the next append", async () => {
      const error = new Error("quota exceeded");
      const onError = vi.fn();
      const memory = createMemoryPersistenceAdapter();
      const adapter: PersistenceAdapter = {
        ...memory,
        append: vi.fn(memory.append).mockImplementationOnce(failing(error)),
      };
      const doc = createToyDoc();
      const persistence = createPersistence(doc, adapter, {
        key: "doc",
        onError,
      });
      await persistence.whenLoaded;

      doc.add("lost");
      doc.add("kept");
      // stats() waits for the writes but, unlike flush(), repairs nothing.
      await persistence.stats();
      expect(memory.size("doc")).toBe(1);

      await expect(persistence.flush()).resolves.toBeUndefined();

      expect(onError).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledWith(error);
      expect((await restore(memory)).doc.ops()).toEqual(["kept", "lost"]);
    });

    it.each(["flush", "destroy"] as const)(
      "stores a failed append no later append repaired with a compaction on %s",
      async (barrier) => {
        const onError = vi.fn();
        const memory = createMemoryPersistenceAdapter();
        const error = new Error("quota exceeded");
        const append = vi
          .fn(memory.append)
          .mockImplementationOnce(failing(error));
        const doc = createToyDoc();
        const persistence = createPersistence(
          doc,
          { ...memory, append },
          { key: "doc", onError },
        );
        // Otherwise the initial snapshot would already hold the update.
        await persistence.flush();
        doc.add("lost");

        await expect(persistence[barrier]()).resolves.toBeUndefined();

        expect(onError).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledWith(error);
        expect(memory.size("doc")).toBe(1);
        expect((await restore(memory)).doc.ops()).toEqual(["lost"]);
      },
    );

    it("keeps rejecting barriers with a failed append's error while compacting fails, trying once each", async () => {
      const error = new Error("quota exceeded");
      const compactError = new Error("still full");
      const onError = vi.fn();
      const memory = createMemoryPersistenceAdapter();
      const append = vi
        .fn(memory.append)
        .mockImplementationOnce(failing(error));
      const compact = vi.fn(memory.compact);
      const doc = createToyDoc();
      const persistence = createPersistence(
        doc,
        { ...memory, append, compact },
        { key: "doc", onError },
      );
      await persistence.flush();
      compact.mockRejectedValue(compactError);
      doc.add("lost");
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());

      const barriers = [persistence.flush(), persistence.flush()];
      await expect(barriers[0]).rejects.toBe(error);
      await expect(barriers[1]).rejects.toBe(error);
      await expect(persistence.destroy()).rejects.toBe(error);

      expect(onError.mock.calls).toEqual([
        [error],
        [compactError],
        [compactError],
        [compactError],
      ]);
    });
  });

  it("compacts once after a failed append, not after every later one, when the compaction fails too", async () => {
    const memory = createMemoryPersistenceAdapter();
    const append = vi
      .fn(memory.append)
      .mockRejectedValueOnce(new Error("quota exceeded"));
    const compact = vi.fn(memory.compact);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append, compact },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    compact.mockRejectedValue(new Error("quota exceeded"));

    for (const op of ["lost", "a", "b", "c"]) doc.add(op);
    await persistence.flush().catch(() => {});

    // The initial snapshot, the one after "a", and the one of the flush.
    expect(compact).toHaveBeenCalledTimes(3);
    expect(append).toHaveBeenCalledTimes(4);
  });

  it("keeps edits and other writers' updates that arrive while a failed append is repaired", async () => {
    const memory = createMemoryPersistenceAdapter();
    const append = vi
      .fn(memory.append)
      .mockRejectedValueOnce(new Error("quota exceeded"));
    let whileCompacting: (() => Promise<void>) | undefined;
    const compact: PersistenceAdapter["compact"] = async (...args) => {
      await whileCompacting?.();
      return memory.compact(...args);
    };
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append, compact },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    whileCompacting = async () => {
      whileCompacting = undefined;
      doc.add("local");
      doc.receive(createToyDoc(["peer"]).encode());
      await memory.append("doc", createToyDoc(["other"]).encode());
    };

    doc.add("lost");
    doc.add("kept");
    await expect(persistence.flush()).resolves.toBeUndefined();
    await persistence.destroy();

    expect((await restore(memory)).doc.ops()).toEqual([
      "kept",
      "local",
      "lost",
      "other",
      "peer",
    ]);
  });

  it("resolves later barriers once a compaction stores the update that failed", async () => {
    const error = new Error("quota exceeded");
    const memory = createMemoryPersistenceAdapter();
    const append = vi.fn(memory.append).mockRejectedValueOnce(error);
    const compact = vi.fn(memory.compact);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append, compact },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    compact.mockRejectedValueOnce(new Error("still full"));
    doc.add("lost");
    await expect(persistence.flush()).rejects.toBe(error);

    await persistence.compact();

    await expect(persistence.flush()).resolves.toBeUndefined();
    expect((await restore(memory)).doc.ops()).toEqual(["lost"]);
  });

  it("resolves a barrier whose work repairs the failure with an automatic compaction", async () => {
    const memory = createMemoryPersistenceAdapter();
    const append = vi
      .fn(memory.append)
      .mockRejectedValueOnce(new Error("quota exceeded"));
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append },
      { key: "doc", compactAfter: 2, onError: vi.fn() },
    );
    for (const op of ["a", "b", "c"]) doc.add(op);

    await expect(persistence.destroy()).resolves.toBeUndefined();
    expect((await restore(memory)).doc.ops()).toEqual(["a", "b", "c"]);
  });

  it("rejects barriers when the initial load fails and storage still cannot be read", async () => {
    const error = new Error("storage unavailable");
    const onError = vi.fn();
    const adapter: PersistenceAdapter = {
      ...createMemoryPersistenceAdapter(),
      load: () => Promise.reject(error),
    };
    const persistence = createPersistence(createToyDoc(["seed"]), adapter, {
      key: "doc",
      onError,
    });

    await expect(persistence.whenLoaded).resolves.toEqual({
      status: "failed",
      error,
    });
    await expect(persistence.flush()).rejects.toBe(error);
    // The initial load, then the compaction of the flush.
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("rejects barriers when the initial snapshot cannot be written, which the load result leaves out", async () => {
    const error = new Error("quota exceeded");
    const memory = createMemoryPersistenceAdapter();
    await memory.append("doc", createToyDoc(["stored"]).encode());
    const compact = vi.fn(memory.compact).mockRejectedValue(error);
    const persistence = createPersistence(
      createToyDoc(["seed"]),
      { ...memory, compact },
      { key: "doc", onError: vi.fn() },
    );

    await expect(persistence.flush()).rejects.toBe(error);
    await expect(persistence.whenLoaded).resolves.toEqual({
      status: "loaded",
    });
  });

  it("resolves barriers after a failed automatic compaction, which keeps the log", async () => {
    const error = new Error("quota exceeded");
    const onError = vi.fn();
    const memory = createMemoryPersistenceAdapter();
    const compact = vi.fn(memory.compact);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, compact },
      { key: "doc", compactAfter: 1, onError },
    );
    await persistence.flush();
    compact.mockRejectedValueOnce(error);
    doc.add("a");

    await expect(persistence.flush()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(error);
    expect((await restore(memory)).doc.ops()).toEqual(["a"]);
  });

  it("leaves a failure arriving after a flush to a later barrier", async () => {
    const error = new Error("quota exceeded");
    const memory = createMemoryPersistenceAdapter();
    const append = vi.fn(memory.append);
    const compact = vi.fn(memory.compact);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append, compact },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    append.mockRejectedValueOnce(error);
    compact.mockRejectedValue(new Error("still full"));

    const earlier = persistence.flush();
    doc.add("lost");

    await expect(earlier).resolves.toBeUndefined();
    await expect(persistence.flush()).rejects.toBe(error);
  });

  it("stops storing on destroy even when pending writes failed, also through later barriers", async () => {
    const error = new Error("quota exceeded");
    const memory = createMemoryPersistenceAdapter();
    const append = vi.fn(memory.append).mockRejectedValueOnce(error);
    const compact = vi.fn(memory.compact);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append, compact },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    compact.mockRejectedValueOnce(new Error("still full"));
    doc.add("lost");

    await expect(persistence.destroy()).rejects.toBe(error);
    const calls = [append.mock.calls.length, compact.mock.calls.length];
    doc.add("dropped");
    await expect(persistence.flush()).rejects.toBe(error);
    await expect(persistence.destroy()).rejects.toBe(error);

    expect([append.mock.calls.length, compact.mock.calls.length]).toEqual(
      calls,
    );
  });

  it("rejects barriers with the earliest unresolved failure", async () => {
    const first = new Error("first");
    const second = new Error("second");
    const memory = createMemoryPersistenceAdapter();
    const append = vi
      .fn(memory.append)
      .mockRejectedValueOnce(first)
      .mockRejectedValueOnce(second);
    const compact = vi.fn(memory.compact);
    const doc = createToyDoc();
    const persistence = createPersistence(
      doc,
      { ...memory, append, compact },
      { key: "doc", onError: vi.fn() },
    );
    await persistence.flush();
    compact.mockRejectedValue(new Error("still full"));
    doc.add("a");
    doc.add("b");

    await expect(persistence.flush()).rejects.toBe(first);
  });

  it("rejects a failed compaction, reports it once and keeps the log it could not replace", async () => {
    const error = new Error("quota exceeded");
    const onError = vi.fn();
    const memory = createMemoryPersistenceAdapter();
    const compact = vi.fn(memory.compact);
    const adapter: PersistenceAdapter = { ...memory, compact };
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      onError,
    });
    doc.add("a");
    await persistence.flush();
    compact.mockRejectedValueOnce(error);

    await expect(persistence.compact()).rejects.toBe(error);

    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(error);
    expect(memory.size("doc")).toBe(2);
    expect((await restore(memory)).doc.ops()).toEqual(["a"]);
  });

  it("keeps storing and logs it when onError throws", async () => {
    const error = new Error("quota exceeded");
    const thrown = new Error("reporter failed");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const memory = createMemoryPersistenceAdapter();
    await memory.append("doc", encoder.encode("not json"));
    await memory.append("doc", createToyDoc(["stored"]).encode());
    const append = vi.fn(memory.append);
    const doc = createToyDoc();

    try {
      const persistence = createPersistence(
        doc,
        { ...memory, append },
        {
          key: "doc",
          onError: () => {
            throw thrown;
          },
        },
      );
      await persistence.flush();
      expect(doc.ops()).toEqual(["stored"]);
      append.mockRejectedValueOnce(error);
      doc.add("lost");
      doc.add("kept");

      await expect(persistence.flush()).resolves.toBeUndefined();
      expect(consoleError).toHaveBeenCalledWith(
        "[homeostate] persistence onError threw:",
        thrown,
      );
      // The unreadable update, the failed append, and the unreadable update again when the
      // next append compacts.
      expect(consoleError).toHaveBeenCalledTimes(3);
      const restored = createToyDoc();
      await createPersistence(restored, memory, {
        key: "doc",
        onError: vi.fn(),
      }).whenLoaded;
      expect(restored.ops()).toEqual(["kept", "lost", "stored"]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("does not leave a failed operation's promise unhandled when it is ignored", async () => {
    const error = new Error("storage unavailable");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const adapter: PersistenceAdapter = {
      load: () => Promise.reject(error),
      append: () => Promise.reject(error),
      compact: () => Promise.reject(error),
      clear: () => Promise.reject(error),
    };
    const doc = createToyDoc();
    const persistence = createPersistence(doc, adapter, {
      key: "doc",
      onError: vi.fn(),
    });

    try {
      doc.add("a");
      void persistence.flush();
      void persistence.compact();
      void persistence.stats();
      void persistence.destroy();
      void persistence.clear();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("logs storage failures to the console by default", async () => {
    const error = new Error("storage unavailable");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const adapter: PersistenceAdapter = {
      ...createMemoryPersistenceAdapter(),
      load: () => Promise.reject(error),
    };

    try {
      await createPersistence(createToyDoc(), adapter, { key: "doc" })
        .whenLoaded;

      expect(consoleError).toHaveBeenCalledWith(expect.any(String), error);
    } finally {
      consoleError.mockRestore();
    }
  });

  describe("update buffer ownership", () => {
    const emitting = () => {
      let emit!: (update: Uint8Array) => void;
      const doc: PersistableDoc = {
        encode: () => new Uint8Array(),
        apply: () => {},
        subscribe: (listener) => {
          emit = listener;
          return () => {};
        },
      };
      return { doc, emit: (update: Uint8Array) => emit(update) };
    };
    const lastStored = async (
      adapter: PersistenceAdapter,
      count: number,
    ): Promise<number[][]> =>
      (await adapter.load("room")).updates.slice(-count).map((u) => [...u]);

    it("stores the bytes emitted despite an immediate producer mutation", async () => {
      const { doc, emit } = emitting();
      const storage = createMemoryPersistenceAdapter();
      const persistence = createPersistence(doc, storage, { key: "room" });
      await persistence.flush();
      const update = new Uint8Array([1]);
      emit(update);
      update[0] = 9;
      await persistence.destroy();

      expect(await lastStored(storage, 1)).toEqual([[1]]);
    });

    it("stores only the viewed bytes of a subarray, whatever the backing buffer does next", async () => {
      const { doc, emit } = emitting();
      const storage = createMemoryPersistenceAdapter();
      const persistence = createPersistence(doc, storage, { key: "room" });
      await persistence.flush();
      const backing = new Uint8Array([0, 1, 2, 3, 0]);
      emit(backing.subarray(1, 4));
      backing.fill(9);
      await persistence.destroy();

      expect(await lastStored(storage, 1)).toEqual([[1, 2, 3]]);
    });

    it("keeps the distinct contents of rapid updates sharing one buffer", async () => {
      const { doc, emit } = emitting();
      const storage = createMemoryPersistenceAdapter();
      const persistence = createPersistence(doc, storage, {
        key: "room",
        compactAfter: 100,
      });
      await persistence.flush();
      const shared = new Uint8Array(1);
      for (const value of [1, 2, 3]) {
        shared[0] = value;
        emit(shared);
      }
      shared[0] = 9;
      await persistence.destroy();

      expect(await lastStored(storage, 3)).toEqual([[1], [2], [3]]);
    });

    it("hands a delayed append the owned copy", async () => {
      const { doc, emit } = emitting();
      const memory = createMemoryPersistenceAdapter();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const received: number[][] = [];
      const storage: PersistenceAdapter = {
        ...memory,
        append: async (key, update) => {
          await gate;
          received.push([...update]);
          await memory.append(key, update);
        },
      };
      const persistence = createPersistence(doc, storage, {
        key: "room",
        compactAfter: 100,
      });
      await persistence.whenLoaded;
      const update = new Uint8Array([1]);
      emit(update);
      update[0] = 9;
      release();
      await persistence.destroy();

      expect(received).toContainEqual([1]);
      expect(received).not.toContainEqual([9]);
    });

    it("hands a delayed append the owned copy of a Buffer view", async () => {
      const { doc, emit } = emitting();
      const memory = createMemoryPersistenceAdapter();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const received: number[][] = [];
      const storage: PersistenceAdapter = {
        ...memory,
        append: async (key, update) => {
          await gate;
          received.push([...update]);
          await memory.append(key, update);
        },
      };
      const persistence = createPersistence(doc, storage, {
        key: "room",
        compactAfter: 100,
      });
      await persistence.whenLoaded;
      const receive = Buffer.from([1, 7, 2]);
      emit(receive.subarray(1, 2));
      receive.fill(9);
      release();
      await persistence.destroy();

      expect(received).toEqual([[7]]);
    });

    it("hands a retried append the owned copy", async () => {
      const { doc, emit } = emitting();
      const memory = createMemoryPersistenceAdapter();
      const received: number[][] = [];
      let failures = 1;
      const storage: PersistenceAdapter = {
        ...memory,
        append: async (key, update) => {
          received.push([...update]);
          if (failures-- > 0) throw new Error("append failed");
          await memory.append(key, update);
        },
      };
      const persistence = createPersistence(doc, storage, {
        key: "room",
        onError: () => {},
      });
      await persistence.flush();
      const update = new Uint8Array([1]);
      emit(update);
      update[0] = 9;
      await persistence.destroy().catch(() => {});

      expect(received).not.toContainEqual([9]);
    });
  });
});

const shared = { adapter: createMemoryPersistenceAdapter() };
describePersistenceAdapter(
  "createMemoryPersistenceAdapter",
  () => shared.adapter,
  () => {
    shared.adapter = createMemoryPersistenceAdapter();
  },
);

// `Buffer.slice()` returns a view, so persistence copies with `new Uint8Array()`.
describe("createMemoryPersistenceAdapter with Node Buffer views", () => {
  const view = () => {
    const backing = Buffer.from([9, 1, 2, 9]);
    return { backing, update: backing.subarray(1, 3) };
  };
  const stored = async (adapter: PersistenceAdapter) =>
    (await adapter.load("doc")).updates.map((update) => [...update]);

  it("isolates an appended view", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { backing, update } = view();
    await adapter.append("doc", update);
    backing.fill(7);

    expect(await stored(adapter)).toEqual([[1, 2]]);
  });

  it("isolates a compacted view", async () => {
    const adapter = createMemoryPersistenceAdapter();
    const { backing, update } = view();
    await adapter.compact("doc", update, 0);
    backing.fill(7);

    expect(await stored(adapter)).toEqual([[1, 2]]);
  });

  it.each(["append", "compact"] as const)(
    "returns independent bytes from every load after %s of a Buffer",
    async (method) => {
      const adapter = createMemoryPersistenceAdapter();
      await adapter[method]("doc", view().update, 0);
      const [first] = (await adapter.load("doc")).updates;
      first.fill(7);

      expect(await stored(adapter)).toEqual([[1, 2]]);
    },
  );
});
