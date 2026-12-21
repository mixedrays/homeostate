import { describe, expect, it, vi } from "vitest";
import { Store, batch, createStore } from "@tanstack/store";
import { createSyncEngine } from "@homeostate/core";
import {
  describeStoreAdapter,
  immutableActions,
} from "@homeostate/core/conformance";
import { createMemoryBackend } from "@homeostate/core/testing";
import { createTanStackStoreAdapter } from "../index.js";

describeStoreAdapter("TanStack Store", (initial) => {
  const store = new Store(initial);
  return {
    adapter: createTanStackStoreAdapter(store),
    view: () => store.state,
    ...immutableActions((update) => store.setState(update)),
  };
});

interface Counter {
  count: number;
  label: string;
}

describe("TanStackStoreAdapter", () => {
  it("accepts a store created with actions", () => {
    const store = createStore({ count: 0, label: "a" }, ({ setState }) => ({
      increment: () => setState((s) => ({ ...s, count: s.count + 1 })),
    }));
    const backend = createMemoryBackend();

    createSyncEngine({
      backend,
      adapter: createTanStackStoreAdapter(store),
    }).connect();
    store.actions.increment();

    expect(backend.read()).toEqual({ count: 1, label: "a" });
  });

  it("writes once for a batch of updates", () => {
    const store = new Store<Counter>({ count: 0, label: "a" });
    const backend = createMemoryBackend();
    const write = vi.spyOn(backend, "write");
    createSyncEngine({
      backend,
      adapter: createTanStackStoreAdapter(store),
    }).connect();
    expect(write).toHaveBeenCalledTimes(1);

    batch(() => {
      store.setState((s) => ({ ...s, count: 1 }));
      store.setState((s) => ({ ...s, label: "b" }));
    });

    expect(write).toHaveBeenCalledTimes(2);
    expect(backend.read()).toEqual({ count: 1, label: "b" });
  });
});

describe("array state", () => {
  it("is a type error, since only an object's keys can sync", () => {
    const misuse = () => {
      // @ts-expect-error An array is not an object state; wrap it in one.
      createTanStackStoreAdapter(new Store([{ id: "1" }]));
    };
    expect(misuse).toBeTypeOf("function");
  });
});
