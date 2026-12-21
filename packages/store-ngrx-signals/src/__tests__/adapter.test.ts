import "@angular/compiler";
import { Injector } from "@angular/core";
import { patchState, signalState } from "@ngrx/signals";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSyncEngine } from "@homeostate/core";
import {
  describeStoreAdapter,
  immutableActions,
} from "@homeostate/core/conformance";
import { createMemoryBackend } from "@homeostate/core/testing";
import { createNgrxSignalsAdapter } from "../index.js";

const cleanups: (() => void)[] = [];
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup()),
);

function createSharedStore<S extends object>(shared: S) {
  const injector = Injector.create({ providers: [] });
  cleanups.push(() => injector.destroy());
  const store = signalState({
    shared,
    panelOpen: false,
  });
  const adapter = createNgrxSignalsAdapter(store, {
    select: (state) => state.shared,
    replace: (shared) => patchState(store, { shared }),
    injector,
  });
  return { store, adapter, injector };
}

describeStoreAdapter("NgRx Signals", (initial) => {
  const { store, adapter } = createSharedStore(initial);
  return {
    adapter,
    view: () => store.shared(),
    ...immutableActions((update) =>
      patchState(store, { shared: update(store.shared()) }),
    ),
  };
});

function setup(initialBackend?: object, seed = true) {
  const { store, adapter, injector } = createSharedStore<{
    count: number;
    label?: string;
  }>({ count: 0, label: "initial" });
  const backend = createMemoryBackend(initialBackend);
  const write = vi.spyOn(backend, "write");
  const engine = createSyncEngine({ backend, adapter, seed });
  engine.connect();
  cleanups.push(() => engine.disconnect());
  return { store, adapter, backend, engine, write, injector };
}

describe("NgRx Signals adapter", () => {
  it("adopts an existing room and preserves local-only state", () => {
    const { store, backend, write } = setup({ count: 9, label: "existing" });
    expect(store.shared.count()).toBe(9);
    patchState(store, { panelOpen: true });
    expect(write).not.toHaveBeenCalled();
    backend.receive({ count: 10 });
    expect(store.shared()).toEqual({ count: 10 });
    expect(store.panelOpen()).toBe(true);
  });

  it("removes deleted keys instead of shallow merging them back", () => {
    const { store, backend } = setup();
    backend.receive({ count: 2 });
    expect(Object.prototype.hasOwnProperty.call(store.shared(), "label")).toBe(
      false,
    );
    patchState(store, { shared: { count: 3 } });
    expect(backend.read()).toEqual({ count: 3 });
    backend.receive({});
    expect(store.shared()).toEqual({});
  });

  it("does not seed through the watcher's initial callback with seed: false", () => {
    const { store, backend, write } = setup(undefined, false);
    expect(backend.read()).toEqual({});
    expect(write).not.toHaveBeenCalled();
    patchState(store, { shared: { count: 4 } });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("removes its watcher when the owning injector is destroyed", () => {
    const { store, injector, write, engine } = setup();
    write.mockClear();
    injector.destroy();
    // Destroyed already; the queued cleanups would destroy it twice.
    cleanups.splice(0);
    patchState(store, { shared: { count: 5 } });
    expect(write).not.toHaveBeenCalled();
    engine.disconnect();
  });
});

describe("array state", () => {
  it("is a type error, since only an object's keys can sync", () => {
    const misuse = () => {
      const store = signalState({ todos: [{ id: "1" }] });
      createNgrxSignalsAdapter(store, {
        // @ts-expect-error An array is not an object state; wrap it in one.
        select: (state) => state.todos,
        replace: () => {},
        injector: Injector.create({ providers: [] }),
      });
    };
    expect(misuse).toBeTypeOf("function");
  });
});
