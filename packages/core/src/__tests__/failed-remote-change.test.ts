import { describe, expect, it, vi } from "vitest";
import {
  createSyncEngine,
  type SyncEngineConfig,
  type SyncEvent,
  WriteLoopError,
} from "../index.js";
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

/**
 * Connects a store that keeps `draft` local to a memory backend holding the rest. `onError` is a
 * spy unless `config` holds one, `undefined` included.
 */
const setup = (
  config: Pick<SyncEngineConfig<Doc>, "schedule" | "onError"> = {},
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

  it("is retried by disconnect() to send a local change whose retry failed", () => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("first"));
    failNext(backend, store, new Error("second"));
    backend.receive({ title: "new", tags: ["a"] });
    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    engine.disconnect();
    engine.connect();

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
    expect(engine.getStatus().failure).toBeNull();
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

  it.each([
    ["a connect()", 0],
    ["a connect() that threw and one that did not", 1],
  ])("is not retried by the first local change after %s", (_name, failures) => {
    const { backend, store, engine } = setup();
    failNext(backend, store, new Error("change"));
    failNext(backend, store, new Error("disconnect"));
    for (let i = 0; i < failures; i++)
      failNext(backend, store, new Error("connect"));
    backend.receive({ title: "new", tags: ["a"] });
    engine.disconnect();
    expect(engine.getStatus().failure).not.toBeNull();

    for (let i = 0; i < failures; i++)
      expect(() => engine.connect()).toThrow("connect");
    engine.connect();
    expect(store.getState().title).toBe("new");
    const events: SyncEvent[] = [];
    engine.subscribe((event) => events.push(event));
    const read = vi.spyOn(backend, "read").mockClear();
    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    expect(read).not.toHaveBeenCalled();
    expect(events).toEqual(["local"]);
    expect(engine.getStatus()).toEqual({ connected: true, failure: null });
    expect(backend.read()).toEqual({ title: "new", tags: ["a", "local"] });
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

  it("is merged with the next local change when its error made the local write throw", () => {
    const { backend, store } = setup({ onError: undefined });
    const { write } = backend;
    backend.write = (next) => {
      backend.write = write;
      write(next);
      failNext(backend, store, new Error("once"));
      backend.receive({ ...next, title: "new" });
    };
    expect(() => store.update((s) => ({ ...s, tags: ["a", "local"] }))).toThrow(
      "once",
    );

    store.update((s) => ({ ...s, tags: ["a", "local", "later"] }));

    const both = { title: "new", tags: ["a", "local", "later"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
  });

  it("lets the store remove a key it added by a local write the change arrived during", () => {
    const { backend, store } = setup();
    const { write } = backend;
    backend.write = (next) => {
      backend.write = write;
      write(next);
      failNext(backend, store, new Error("once"));
      backend.receive({ ...next, title: "new" });
    };
    store.update((s) => ({ ...s, own: 1 }));

    store.update(({ title, tags, draft }) => ({ title, tags, draft }));

    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });
    expect(store.getState()).not.toHaveProperty("own");
  });

  it("does not count what the store changed in the apply it arrived during as a local change", () => {
    const { backend, store } = setup();
    const { setState } = store.adapter;
    store.adapter.setState = (next) =>
      setState({ ...next, title: next.title.trim() });
    const unsubscribe = store.adapter.subscribe(() => {
      unsubscribe();
      failNext(backend, store, new Error("once"));
      backend.receive({ title: " new ", tags: ["b"] });
    });
    backend.receive({ title: " new ", tags: ["a"] });

    backend.receive({ title: "newer", tags: ["b"] });

    expect(backend.read()).toEqual({ title: "newer", tags: ["b"] });
    expect(store.getState().title).toBe("newer");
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

  it("lets the store remove a list item it took", async () => {
    const { backend, store } = setup({}, true);
    store.update((s) => ({ ...s, tags: ["local", "a"] }));
    await Promise.resolve();
    store.update((s) => ({ ...s, tags: ["a"] }));
    throwInSubscriber(store, "new");
    backend.receive({ title: "new", tags: ["remote", "local", "a"] });
    expect(store.getState().tags).toEqual(["remote", "a"]);

    store.update((s) => ({ ...s, tags: ["a"] }));
    await Promise.resolve();

    expect(backend.read()).toEqual({ title: "new", tags: ["a"] });
    expect(store.getState().tags).toEqual(["a"]);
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

describe("after a failed write", () => {
  const failWrite = (backend: MemoryBackend) => {
    vi.spyOn(backend, "write").mockImplementationOnce(() => {
      throw new Error("write");
    });
  };

  it("merges a local change made after a setState that threw", () => {
    const { backend, store } = setup();
    failWrite(backend);
    store.update((s) => ({ ...s, title: "unsent" }));
    failSetState(backend, store, new Error("once"));
    backend.receive({ title: "new", tags: ["a"] });

    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    const both = { title: "new", tags: ["a", "local"] };
    expect(backend.read()).toEqual(both);
    expect(store.getState()).toEqual({ ...both, draft: "" });
  });

  it("removes the key whose removal it lost with the next local change", () => {
    const { backend, store } = setup();
    store.update((s) => ({ ...s, own: 1 }));
    failWrite(backend);
    store.update(({ title, tags, draft }) => ({ title, tags, draft }));
    expect(backend.read()).toHaveProperty("own");

    store.update((s) => ({ ...s, title: "local" }));

    expect(backend.read()).toEqual({ title: "local", tags: ["a"] });
  });
});

describe("a store that keeps rejecting a remote change", () => {
  /**
   * Connects a store that throws while given a `title` that is not a string, or `tags` that are
   * not a list. `message` builds the error's message.
   */
  const rejecting = ({
    batchWrites = false,
    schedule,
    onError = () => {},
    message = (key) => `invalid ${key}`,
  }: {
    batchWrites?: boolean;
    schedule?: SyncEngineConfig<Doc>["schedule"];
    onError?: (error: unknown, store: TestStore<Doc>) => void;
    message?: (key: string, next: Doc) => string;
  } = {}) => {
    const backend = createMemoryBackend();
    const store = createTestStore(initial());
    const { setState } = store.adapter;
    store.adapter.setState = (next) => {
      if (typeof next.title !== "string")
        throw new Error(message("title", next));
      if (!Array.isArray(next.tags)) throw new Error(message("tags", next));
      setState(next);
    };
    store.adapter.batchWrites = batchWrites;
    const reported = vi.fn((error: unknown) => {
      // A regression fails here rather than looping forever.
      if (reported.mock.calls.length < 10) onError(error, store);
    });
    const engine = createSyncEngine({
      backend,
      adapter: store.adapter,
      omit: ["draft"],
      schedule,
      onError: reported,
    });
    engine.connect();
    return { backend, store, engine, reported };
  };

  /** What an app may do with a failure: record it in the store, at once or later. */
  const recorders: [
    name: string,
    record: (error: unknown, store: TestStore<Doc>) => void,
  ][] = [
    [
      "a local key",
      (error, store) => store.update((s) => ({ ...s, draft: String(error) })),
    ],
    [
      "a local key later",
      (error, store) =>
        void Promise.resolve().then(() =>
          store.update((s) => ({ ...s, draft: String(error) })),
        ),
    ],
    [
      "a synced key",
      (error, store) =>
        store.update((s) => ({ ...s, tags: [...s.tags, String(error)] })),
    ],
  ];

  describe.each([
    ["written at once", false],
    ["batched", true],
  ])("with writes %s", (_name, batchWrites) => {
    it.each(recorders)(
      "is reported once when onError records it in %s",
      async (_key, onError) => {
        const { backend, engine, reported } = rejecting({
          batchWrites,
          onError,
        });

        backend.receive({ title: 5, tags: ["a"] });
        await new Promise((resolve) => setTimeout(resolve));

        expect(reported).toHaveBeenCalledTimes(1);
        expect(engine.getStatus().failure?.source).toBe("store");
        expect(backend.read()).toEqual({ title: 5, tags: ["a"] });
      },
    );

    it.each(recorders)(
      "is sent as one error when a listener records it in %s",
      async (_key, recordIn) => {
        const { backend, store, engine } = rejecting({ batchWrites });
        let errors = 0;
        engine.subscribe((event) => {
          if (event === "error" && ++errors < 10)
            recordIn(engine.getStatus().failure?.error, store);
        });

        backend.receive({ title: 5, tags: ["a"] });
        await new Promise((resolve) => setTimeout(resolve));

        expect(errors).toBe(1);
      },
    );

    it.each(recorders)(
      "is reported at most twice when its message changes with what onError records in %s",
      async (_key, onError) => {
        const { backend, reported } = rejecting({
          batchWrites,
          onError,
          message: (key, next) => `invalid ${key} in ${JSON.stringify(next)}`,
        });

        backend.receive({ title: 5, tags: ["a"] });
        await new Promise((resolve) => setTimeout(resolve));

        expect(reported).toHaveBeenCalledTimes(2);
      },
    );

    it("is reported with what else the store rejects once onError repaired it", async () => {
      const { backend, reported } = rejecting({
        batchWrites,
        onError: (_error, store) =>
          store.update((s) => ({ ...s, title: "repaired" })),
      });

      backend.receive({ title: 5, tags: 5 });
      await new Promise((resolve) => setTimeout(resolve));

      expect(reported.mock.calls.map(([error]) => String(error))).toEqual([
        "Error: invalid title",
        "Error: invalid tags",
      ]);
    });
  });

  it("is reported again for a change to a synced key only", () => {
    const { backend, store, reported } = rejecting();
    backend.receive({ title: 5, tags: ["a"] });

    store.update((s) => ({ ...s, draft: "x" }));
    expect(reported).toHaveBeenCalledTimes(1);

    store.update((s) => ({ ...s, tags: ["a", "local"] }));
    expect(reported).toHaveBeenCalledTimes(2);

    store.update((s) => ({ ...s, draft: "xy" }));
    expect(reported).toHaveBeenCalledTimes(2);
    expect(backend.read()).toEqual({ title: 5, tags: ["a"] });
  });

  it("is reported again when a local key changes after another arrived", () => {
    const flushes: (() => void)[] = [];
    const { backend, store, reported } = rejecting({
      schedule: (flush) => flushes.push(flush),
    });
    backend.receive({ title: 5, tags: ["a"] });
    flushes[0]();
    expect(reported).toHaveBeenCalledTimes(1);

    backend.receive({ title: 6, tags: ["a"] });
    store.update((s) => ({ ...s, draft: "x" }));

    expect(reported).toHaveBeenCalledTimes(2);
  });

  it("is reported when it fails in another way, once until a synced key changes", () => {
    const { backend, store, engine, onError } = setup();
    const errors = Array.from({ length: 7 }, (_, i) => new Error(`${i}`));
    for (const error of errors) failRead(backend, store, error);
    const changeLocal = () =>
      store.update((s) => ({ ...s, draft: `${s.draft}x` }));
    const changeSynced = () =>
      store.update((s) => ({ ...s, tags: [...s.tags, "local"] }));

    backend.receive({ title: "new", tags: ["a"] });
    changeLocal();
    expect(onError.mock.calls.map(([error]) => error)).toEqual(
      errors.slice(0, 2),
    );
    expect(engine.getStatus().failure?.error).toBe(errors[1]);
    onError.mockClear();

    changeSynced();
    changeLocal();
    expect(onError.mock.calls.map(([error]) => error)).toEqual(
      errors.slice(2, 4),
    );
    onError.mockClear();

    changeLocal();
    expect(onError).not.toHaveBeenCalled();

    changeSynced();
    changeLocal();
    expect(onError.mock.calls.map(([error]) => error)).toEqual(errors.slice(5));
  });

  it("is reported once more when the retry of a failed read fails", () => {
    const { backend, store, reported } = rejecting({
      onError: (_error, store) => {
        store.update((s) => ({ ...s, tags: [...s.tags, "one"] }));
        store.update((s) => ({ ...s, tags: [...s.tags, "two"] }));
      },
    });
    failRead(backend, store, new Error("invalid title"));

    backend.receive({ title: 5, tags: ["a"] });

    expect(reported.mock.calls.map((args: unknown[]) => args[1])).toEqual([
      "backend",
      "store",
    ]);
  });

  it("does not hide a later error behind a failure that outlived the recovery", () => {
    const backend = createMemoryBackend();
    const store = createTestStore(initial(), (next) => ({
      ...next,
      title: "own",
    }));
    const onError = vi.fn();
    const engine = createSyncEngine({
      backend,
      adapter: store.adapter,
      omit: ["draft"],
      onError,
    });
    engine.connect();
    const peer = { title: "peer", tags: ["a"] };
    for (let i = 0; i < 10; i++) backend.receive(peer);
    for (const message of ["a", "b"])
      failRead(backend, store, new Error(message));
    backend.receive(peer);
    store.update((s) => ({ ...s, draft: "x" }));
    backend.receive(peer);
    expect(engine.getStatus().failure?.error).toBeInstanceOf(WriteLoopError);
    onError.mockClear();
    // Not heard of before the local change finds it.
    backend.write({ title: "peer", tags: ["b"] });
    const later = [new Error("c"), new Error("d")];
    for (const error of later) failRead(backend, store, error);

    for (const draft of ["xy", "xyz"]) store.update((s) => ({ ...s, draft }));

    expect(onError.mock.calls.map(([error]) => error)).toEqual(later);
    expect(engine.getStatus().failure?.error).toBe(later[1]);
  });

  it("takes a value onError sets to repair it, at once", () => {
    const { backend, engine, reported } = rejecting({
      onError: (_error, store) =>
        store.update((s) => ({ ...s, title: "repaired" })),
    });

    backend.receive({ title: 5, tags: ["remote"] });

    expect(reported).toHaveBeenCalledTimes(1);
    expect(backend.read()).toEqual({ title: "repaired", tags: ["remote"] });
    expect(engine.getStatus().failure).toBeNull();
  });

  it("can be disconnected from onError", () => {
    const disconnect = vi.fn(() => engine.disconnect());
    const { backend, store, engine, reported } = rejecting({
      batchWrites: true,
      onError: disconnect,
    });
    const events: SyncEvent[] = [];
    engine.subscribe((event) => events.push(event));
    store.update((s) => ({ ...s, tags: ["a", "local"] }));

    backend.receive({ title: 5, tags: ["a"] });

    expect(reported).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["error", "disconnect"]);
    expect(engine.getStatus().connected).toBe(false);
  });

  it("disconnects without reporting it again", () => {
    const { backend, store, engine, reported } = rejecting();
    backend.receive({ title: 5, tags: ["a"] });
    store.update((s) => ({ ...s, tags: ["a", "local"] }));
    reported.mockClear();

    engine.disconnect();

    expect(reported).not.toHaveBeenCalled();
    expect(backend.read()).toEqual({ title: 5, tags: ["a"] });
  });
});

/** A store that ignores a state whose `title` is not a string. */
const ignoringStore = () => {
  const store = createTestStore(initial());
  const { setState } = store.adapter;
  store.adapter.setState = (next) => {
    if (typeof next.title === "string") setState(next);
  };
  return store;
};

describe("a store that differs from the backend without a local change", () => {
  describe.each([
    ["while connected", { title: "old", tags: ["a"] }],
    ["on connect", { title: 4, tags: ["a"] }],
  ])("after it ignored a remote change %s", (_when, held) => {
    const ignoring = (revision?: () => undefined) => {
      const backend = createMemoryBackend(held);
      const store = ignoringStore();
      const engine = createSyncEngine({
        backend: revision ? { ...backend, revision } : backend,
        adapter: store.adapter,
        omit: ["draft"],
        onError: () => {},
      });
      engine.connect();
      if (held.title === "old") backend.receive({ title: 5, tags: ["a"] });
      return { backend, store, engine };
    };

    it("does not send what it kept when a later one fails", () => {
      const { backend, store, engine } = ignoring();
      failRead(backend, store, new Error("once"));
      backend.receive({ title: 6, tags: ["a"] });

      backend.receive({ title: "peer", tags: ["b"] });

      const peer = { title: "peer", tags: ["b"] };
      expect(backend.read()).toEqual(peer);
      expect(store.getState()).toEqual({ ...peer, draft: "" });
      expect(engine.getStatus().failure).toBeNull();
    });

    it("sends a local change made after a later one failed", () => {
      const { backend, store } = ignoring();
      failRead(backend, store, new Error("once"));
      backend.receive({ title: "peer", tags: ["a"] });

      store.update((s) => ({ ...s, tags: ["a", "local"] }));

      const both = { title: "peer", tags: ["a", "local"] };
      expect(backend.read()).toEqual(both);
      expect(store.getState()).toEqual({ ...both, draft: "" });
    });

    it("writes the next local change as it is when the revision cannot tell", () => {
      const { backend, store } = ignoring(() => undefined);

      store.update((s) => ({ ...s, tags: ["a", "local"] }));

      expect(backend.read()).toEqual({ title: "old", tags: ["a", "local"] });
    });
  });

  describe("after it ignored the state found on connect, without seeding", () => {
    const unseeded = (schedule?: () => void) => {
      const backend = createMemoryBackend({ title: 4 });
      const store = ignoringStore();
      createSyncEngine({
        backend,
        adapter: store.adapter,
        omit: ["draft"],
        seed: false,
        schedule,
      }).connect();
      return { backend, store };
    };

    it("keeps the keys only it holds in a merge", () => {
      const { backend, store } = unseeded(() => {});
      backend.receive({ title: "peer" });

      store.update((s) => ({ ...s, draft: "x" }));

      expect(store.getState()).toEqual({
        title: "peer",
        tags: ["a"],
        draft: "x",
      });
    });

    it("does not send the keys only it holds with a remote change", () => {
      const { backend } = unseeded();

      backend.receive({ title: "peer" });

      expect(backend.read()).toEqual({ title: "peer" });
    });
  });

  it.each([
    ["changes", (next: Doc): Doc => ({ ...next, title: "own" })],
    ["adds", (next: Doc) => ({ ...next, own: 1 })],
    [
      "changes, beside one it still writes back",
      (next: Doc): Doc => ({
        ...next,
        title: "own",
        tags: next.tags.map((tag) => tag.trim()),
      }),
    ],
  ])(
    "does not send a value of a stopped write loop that it %s",
    (_what, prepare) => {
      const backend = createMemoryBackend();
      const store = createTestStore(initial(), prepare);
      const engine = createSyncEngine({
        backend,
        adapter: store.adapter,
        omit: ["draft"],
        onError: () => {},
      });
      engine.connect();
      for (let i = 0; i < 10; i++)
        backend.receive({ title: "peer", tags: ["a"] });
      backend.receive({ title: "peer", tags: [" b "] });
      expect(engine.getStatus().failure?.error).toBeInstanceOf(WriteLoopError);
      failRead(backend, store, new Error("once"));
      backend.receive({ title: "peer", tags: ["c"] });

      backend.receive({ title: "peer", tags: ["d"] });

      expect(backend.read()).toEqual({ title: "peer", tags: ["d"] });
      expect(engine.getStatus().failure?.error).toBeInstanceOf(WriteLoopError);
    },
  );
});

describe("a local change merged with a remote one the store ignored", () => {
  describe.each<[string, { schedule?: boolean; batchWrites?: boolean }]>([
    ["the retry of one that failed", {}],
    ["a scheduled one", { schedule: true }],
    ["one that arrived before the batched write", { batchWrites: true }],
  ])("%s", (_name, { schedule = false, batchWrites = false }) => {
    const ignoredWithLocal = ({ seed = true } = {}) => {
      const backend = createMemoryBackend({ title: "old", tags: ["a"] });
      const store = ignoringStore();
      store.adapter.batchWrites = batchWrites;
      const flushes: (() => void)[] = [];
      const engine = createSyncEngine({
        backend,
        adapter: store.adapter,
        omit: ["draft"],
        seed,
        schedule: schedule ? (flush) => flushes.push(flush) : undefined,
        onError: () => {},
      });
      engine.connect();
      const ignored = { title: 5, tags: ["a"] };
      const editLocally = () =>
        store.update((s) => ({ ...s, tags: ["a", "local"] }));
      if (batchWrites) editLocally();
      if (!schedule && !batchWrites)
        failRead(backend, store, new Error("once"));
      backend.receive(ignored);
      if (!batchWrites) editLocally();
      expect(backend.read()).toEqual(ignored);
      return {
        backend,
        store,
        engine,
        receive: (state: object) => {
          backend.receive({ ...state });
          for (const flush of flushes.splice(0)) flush();
        },
      };
    };

    it("is sent with the next remote change", () => {
      const { backend, store, receive } = ignoredWithLocal();

      receive({ title: 6, tags: ["a"] });
      receive({ title: "peer", tags: ["remote", "a"] });

      const both = { title: "peer", tags: ["remote", "a", "local"] };
      expect(backend.read()).toEqual(both);
      expect(store.getState()).toEqual({ ...both, draft: "" });
    });

    it("makes no difference after a reconnect", () => {
      const { backend, engine, receive } = ignoredWithLocal({ seed: false });
      engine.disconnect();
      backend.receive({ title: "peer" });
      engine.connect();

      receive({ title: "newer" });

      expect(backend.read()).toEqual({ title: "newer" });
    });
  });
});
