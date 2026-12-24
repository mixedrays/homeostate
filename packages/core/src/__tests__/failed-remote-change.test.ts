import { describe, expect, it, vi } from "vitest";
import { createSyncEngine, type SyncEngineConfig } from "../index.js";
import { createMemoryBackend, type MemoryBackend } from "../testing.js";
import { createTestStore, type TestStore } from "./helpers.js";

type Doc = { title: string; tags: string[]; draft: string };

const initial = (): Doc => ({ title: "old", tags: ["a"], draft: "" });

/** Makes the next remote change fail to reach the store, once. */
type FailNext = (
  backend: MemoryBackend,
  store: TestStore<Doc>,
  error: Error,
) => void;

const failRead: FailNext = (backend, _store, error) => {
  vi.spyOn(backend, "read").mockImplementationOnce(() => {
    throw error;
  });
};

const failSetState: FailNext = (_backend, store, error) => {
  vi.spyOn(store.adapter, "setState").mockImplementationOnce(() => {
    throw error;
  });
};

/** Connects a store that keeps `draft` local to a memory backend holding the rest. */
const setup = (
  config: Pick<SyncEngineConfig<Doc>, "schedule"> = {},
  batchWrites = false,
) => {
  const backend = createMemoryBackend();
  const store = createTestStore(initial());
  store.adapter.batchWrites = batchWrites;
  const onError = vi.fn();
  const engine = createSyncEngine({
    backend,
    adapter: store.adapter,
    omit: ["draft"],
    onError,
    ...config,
  });
  engine.connect();
  return { backend, store, engine, onError };
};

describe.each([
  ["backend.read", "backend", failRead],
  ["adapter.setState", "store", failSetState],
] as const)("a remote change that failed in %s", (_name, source, failNext) => {
  it("is applied by a later change to a local key instead of being reverted", () => {
    const { backend, store, engine, onError } = setup();
    const error = new Error("once");
    failNext(backend, store, error);
    backend.receive({ title: "new", tags: ["a"] });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, source);
    expect(engine.getStatus().failure).toEqual({ error, source });

    store.update((s) => ({ ...s, draft: "x" }));

    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });
    expect(store.getState()).toEqual({
      title: "new",
      tags: ["a"],
      draft: "x",
    });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("keeps its failure and publishes nothing while the retry fails too", () => {
    const { backend, store, engine, onError } = setup();
    const first = new Error("first");
    const second = new Error("second");
    failNext(backend, store, first);
    failNext(backend, store, second);
    const write = vi.spyOn(backend, "write");
    backend.receive({ title: "new", tags: ["a"] });

    store.update((s) => ({ ...s, tags: ["a", "local"], draft: "x" }));

    expect(onError.mock.calls).toEqual([
      [first, source],
      [second, source],
    ]);
    expect(engine.getStatus().failure).toEqual({ error: second, source });
    expect(write).not.toHaveBeenCalled();

    store.update((s) => ({ ...s, draft: "xy" }));

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "xy" });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("clears its failure only once the store holds the change", () => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("once"));
    backend.receive({ title: "new", tags: ["a"] });
    const seen: [string, string, boolean][] = [];
    const record = (what: string) =>
      seen.push([
        what,
        store.getState().title,
        engine.getStatus().failure !== null,
      ]);
    store.adapter.subscribe(() => record("store"));
    engine.subscribe(record);

    store.update((s) => ({ ...s, draft: "x" }));

    expect(seen).toEqual([
      ["store", "new", true],
      ["remote", "new", false],
      ["store", "new", false],
    ]);
  });

  it("merges with a local change to another key, and the local value wins on the same key", () => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("once"));
    backend.receive({ title: "new", tags: ["a", "remote"] });

    store.update((s) => ({ ...s, title: "local" }));

    const both = { title: "local", tags: ["a", "remote"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("is merged with a local change when the store lacks only a key it cannot hold", () => {
    const { backend, store, engine } = setup();
    const { setState } = store.adapter;
    // Drops unknown keys, and keeps its state object when nothing else changed, as MST does.
    store.adapter.setState = ({ title, tags }) => {
      const held = store.getState();
      if (title !== held.title || tags !== held.tags)
        setState({ ...held, title, tags });
    };
    failNext(backend, store, new Error("once"));
    backend.receive({ title: "new", tags: ["a"], extra: 1 });

    store.update((s) => ({ ...s, title: "local" }));

    expect(backend.read()).toEqual({
      title: "local",
      tags: ["a"],
      extra: 1,
    });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("keeps a local change whose retry failed when the next remote change arrives", () => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("first"));
    failNext(backend, store, new Error("second"));
    backend.receive({ title: "new", tags: ["a"] });
    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    backend.receive({ title: "newer", tags: ["a"] });

    const both = { title: "newer", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("is replaced by the next remote change without a local one", () => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("once"));
    backend.receive({ title: "new", tags: ["a", "b"] });
    const write = vi.spyOn(backend, "write");

    backend.receive({ title: "newer", tags: ["a"] });

    expect(store.getState()).toEqual({
      title: "newer",
      tags: ["a"],
      draft: "",
    });
    expect(write).not.toHaveBeenCalled();
    expect(engine.getStatus().failure).toBeNull();
  });

  it("is merged with the local change that found it, before the engine heard of it", () => {
    const { backend, store, onError } = setup();
    const error = new Error("once");
    failNext(backend, store, error);
    // Written by other code on the document, and not reported yet.
    backend.write({ title: "new", tags: ["a"] });

    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    expect(onError).toHaveBeenCalledExactlyOnceWith(error, source);
    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });

    store.update((s) => ({ ...s, draft: "x" }));

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "x" });
  });

  it("is retried by a local change after a scheduled flush failed", () => {
    const flushes: (() => void)[] = [];
    const { backend, store, engine } = setup({
      schedule: (flush) => flushes.push(flush),
    });
    backend.receive({ title: "new", tags: ["a"] });
    failNext(backend, store, new Error("once"));
    flushes[0]!();
    expect(engine.getStatus().failure).not.toBeNull();

    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("is retried by the write of a batched local change that was waiting", async () => {
    const { backend, store, engine } = setup({}, true);
    failNext(backend, store, new Error("once"));
    store.update((s) => ({ ...s, tags: ["a", "local"] }));
    backend.receive({ title: "new", tags: ["a"] });
    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });

    await Promise.resolve();

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("is retried by disconnect() with a batched local change that was waiting", () => {
    const { backend, store, engine } = setup({}, true);
    failNext(backend, store, new Error("once"));
    store.update((s) => ({ ...s, tags: ["a", "local"] }));
    backend.receive({ title: "new", tags: ["a"] });

    engine.disconnect();

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
  });

  it("leaves nothing to merge after a reconnect", () => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("once"));
    backend.receive({ title: "new", tags: ["a"] });

    engine.disconnect();
    store.update((s) => ({ ...s, title: "offline" }));
    engine.connect();

    expect(store.getState().title).toBe("new");
    expect(engine.getStatus().failure).toBeNull();

    const write = vi.spyOn(backend, "write");
    backend.receive({ title: "newer", tags: [] });

    expect(store.getState()).toEqual({ title: "newer", tags: [], draft: "" });
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps its failure when it arrived during a local write that completes", () => {
    const { backend, store, engine } = setup();
    const error = new Error("once");
    const { write } = backend;
    backend.write = (next) => {
      backend.write = write;
      write(next);
      failNext(backend, store, error);
      // Another peer's answer, relayed while the write's notifications run.
      backend.receive({ title: "new", tags: ["a", "local"] });
    };

    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    expect(engine.getStatus().failure).toEqual({ error, source });

    store.update((s) => ({ ...s, tags: ["a", "local", "later"] }));

    const both = { title: "new", tags: ["a", "local", "later"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("is not written over by the apply it arrived during", () => {
    const { backend, store, engine } = setup({}, true);
    const error = new Error("once");
    const unsubscribe = store.adapter.subscribe(() => {
      if (store.getState().title !== "new") return;
      unsubscribe();
      failNext(backend, store, error);
      backend.receive({ title: "newer", tags: ["a"] });
    });
    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    backend.receive({ title: "new", tags: ["a"] });

    expect(backend.read()).toEqual({ title: "newer", tags: ["a"] });
    expect(engine.getStatus().failure).toEqual({ error, source });

    backend.receive({ title: "newest", tags: ["a"] });

    const both = { title: "newest", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
  });
});

describe("a setState that threw after changing the store", () => {
  /** Makes a store subscriber throw once, when the store has taken `title`. */
  const throwInSubscriber = (store: TestStore<Doc>, title: string) => {
    const unsubscribe = store.adapter.subscribe(() => {
      if (store.getState().title !== title) return;
      unsubscribe();
      throw new Error("subscriber");
    });
  };

  it("does not make what the store took win over a later remote change", () => {
    const { backend, store } = setup();
    throwInSubscriber(store, "new");
    backend.receive({ title: "new", tags: ["a", "b"] });
    expect(store.getState().title).toBe("new");

    backend.receive({ title: "newer", tags: ["b"] });

    const newer = { title: "newer", tags: ["b"] };
    expect(backend.read()).toEqual(newer);
    expect(store.getState()).toEqual({ ...newer, draft: "" });
  });

  it("keeps a local change apart from what the store took", () => {
    const { backend, store } = setup();
    failRead(backend, store, new Error("read"));
    backend.receive({ title: "new", tags: ["a"] });
    throwInSubscriber(store, "new");
    store.update((s) => ({ ...s, tags: ["a", "local"] }));
    expect(store.getState().title).toBe("new");
    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });

    backend.receive({ title: "newer", tags: ["a"] });

    const both = { title: "newer", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
  });

  it("lets the store remove a key it took", () => {
    const { backend, store } = setup();
    throwInSubscriber(store, "new");
    backend.receive({ title: "new", tags: ["a"], extra: 1 });
    expect(store.getState()).toHaveProperty("extra");

    store.update(({ title, tags, draft }) => ({ title, tags, draft }));

    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });
    expect(store.getState()).not.toHaveProperty("extra");
  });

  it("does not stop the write-back of the next connect after a subscriber disconnected", () => {
    const { backend, store, engine } = setup();
    const unsubscribe = store.adapter.subscribe(() => {
      unsubscribe();
      engine.disconnect();
      throw new Error("subscriber");
    });
    backend.receive({ title: "new", tags: ["a"] });
    // The store trims titles from now on.
    const { setState } = store.adapter;
    store.adapter.setState = (next) =>
      setState({ ...next, title: next.title.trim() });
    backend.receive({ title: " newer ", tags: ["a"] });

    engine.connect();

    expect(store.getState().title).toBe("newer");
    expect(backend.read()).toEqual({ title: "newer", tags: ["a"] });
  });
});
