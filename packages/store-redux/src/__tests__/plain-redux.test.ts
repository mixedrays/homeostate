import {
  applyMiddleware,
  combineReducers,
  compose,
  // `legacy_createStore` needs Redux 4.2.
  createStore,
  type Middleware,
  type Reducer,
  type StoreEnhancer,
} from "redux";
import { describe, expect, it, vi } from "vitest";
import { createSyncEngine, type SyncEngine } from "@homeostate/core";
import {
  describeStoreAdapter,
  setSearchTerm,
  toggleTodo,
  type TodoState,
} from "@homeostate/core/conformance";
import { createMemoryBackend } from "@homeostate/core/testing";
import {
  createReduxAdapter,
  homeostate,
  REPLACE_STATE,
  withHomeostate,
} from "../index.js";

// These tests use no Redux Toolkit, so they run on every Redux the peer range accepts.

type TodoAction = { type: "toggleFirst" } | { type: "search"; term: string };

describeStoreAdapter("Redux", (initial) => {
  const reducer = (
    state: TodoState = initial,
    action: TodoAction,
  ): TodoState => {
    if (action.type === "toggleFirst")
      return toggleTodo(state, state.todos[0].id);
    if (action.type === "search") return setSearchTerm(state, action.term);
    return state;
  };
  const store = createStore(withHomeostate(reducer));
  return {
    adapter: createReduxAdapter(store),
    view: store.getState,
    toggleFirst: () => store.dispatch({ type: "toggleFirst" }),
    search: (term) => store.dispatch({ type: "search", term }),
  };
});

describe("createReduxAdapter", () => {
  it("works with a plain Redux store and a hand-written reducer", () => {
    interface Counter {
      count: number;
      label: string;
    }
    const replace = (payload: Counter) => ({
      type: "counter/replace",
      payload,
    });
    const reducer: Reducer<Counter> = (
      state = { count: 0, label: "a" },
      action,
    ) => {
      if (action.type === "counter/increment") {
        return { ...state, count: state.count + 1 };
      }
      if (action.type === "counter/replace") {
        return (action as ReturnType<typeof replace>).payload;
      }
      return state;
    };
    const store = createStore(reducer);
    const backend = createMemoryBackend();

    createSyncEngine({
      backend,
      adapter: createReduxAdapter(store, replace),
    }).connect();
    store.dispatch({ type: "counter/increment" });
    expect(backend.read()).toEqual({ count: 1, label: "a" });

    backend.receive({ count: 5, label: "b" });
    expect(store.getState()).toEqual({ count: 5, label: "b" });
  });

  describe("when the replace action leaves the state unchanged", () => {
    const counter = (state = { count: 0 }): { count: number } => state;
    const replace = (payload: { count: number }) => ({
      type: "counter/replaceState",
      payload,
    });
    const unhandled =
      /dispatching "counter\/replaceState" left the store's state unchanged.*withHomeostate/;

    it("throws a remote change no reducer handles, naming the action", () => {
      const store = createStore(counter);
      const backend = createMemoryBackend();
      createSyncEngine({
        backend,
        adapter: createReduxAdapter(store, replace),
      }).connect();

      expect(() => backend.receive({ count: 5 })).toThrow(unhandled);
      expect(store.getState()).toEqual({ count: 0 });
      expect(backend.read()).toEqual({ count: 5 });
    });

    it("reports it to onError as a store error and leaves the backend alone", () => {
      const store = createStore(counter);
      const backend = createMemoryBackend();
      const write = vi.spyOn(backend, "write");
      const errors: [unknown, string][] = [];
      const engine = createSyncEngine({
        backend,
        adapter: createReduxAdapter(store, replace),
        onError: (error, source) => errors.push([error, source]),
      });
      engine.connect();
      write.mockClear();

      backend.receive({ count: 5 });

      expect(errors).toHaveLength(1);
      expect(errors[0][1]).toBe("store");
      expect(String(errors[0][0])).toMatch(unhandled);
      expect(engine.getStatus().failure?.source).toBe("store");
      expect(store.getState()).toEqual({ count: 0 });
      expect(backend.read()).toEqual({ count: 5 });
      expect(write).not.toHaveBeenCalled();
    });

    it("fails connect() to a room that holds state", () => {
      const store = createStore(counter);
      const backend = createMemoryBackend({ count: 5 });
      const engine = createSyncEngine({
        backend,
        adapter: createReduxAdapter(store, replace),
      });

      expect(() => engine.connect()).toThrow(unhandled);
      expect(engine.getStatus().connected).toBe(false);
      expect(engine.getStatus().failure?.source).toBe("store");
      expect(backend.read()).toEqual({ count: 5 });
    });
  });
});

interface Todo {
  id: string;
  title: string;
}

const milk: Todo = { id: "1", title: "Milk" };

interface RootAction {
  type: string;
  todo?: Todo;
}

const todos = (state: Todo[] = [], { todo }: RootAction): Todo[] =>
  todo ? [...state, todo] : state;

const ui = (state = { dark: false }, action: RootAction) =>
  action.type === "toggledDark" ? { dark: !state.dark } : state;

const rootReducer = combineReducers({ todos, ui });

type RootState = ReturnType<typeof rootReducer>;

describe("homeostate enhancer", () => {
  it("adopts a backend that holds state when the store is created", () => {
    const room: RootState = { todos: [milk], ui: { dark: true } };

    const store = createStore(
      rootReducer,
      homeostate({ backend: createMemoryBackend(room) }),
    );

    expect(store.getState()).toEqual(room);
  });

  it("adopts the backend's state over the preloaded state", () => {
    const backend = createMemoryBackend({ todos: [milk] });

    const store = createStore(
      rootReducer,
      { todos: [], ui: { dark: true } },
      homeostate({ backend }),
    );

    expect(store.getState()).toEqual({ todos: [milk], ui: { dark: true } });
    expect(backend.read()).toEqual({ todos: [milk], ui: { dark: true } });
  });

  it("leaves the backend untouched until connect() with the manual connect mode", () => {
    const backend = createMemoryBackend({ todos: [milk] });
    const calls = ["read", "write", "subscribe"] as const;
    const spies = calls.map((method) => vi.spyOn(backend, method));

    const store = createStore(
      rootReducer,
      homeostate({ backend, connect: "manual" }),
    );
    store.dispatch({ type: "toggledDark" });

    expect(store.getState()).toEqual({ todos: [], ui: { dark: true } });
    expect(store.homeostate.getStatus().connected).toBe(false);
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);

    store.homeostate.connect();
    expect(store.getState()).toEqual({ todos: [milk], ui: { dark: true } });
    store.dispatch({ type: "toggledDark" });
    expect(backend.read()).toEqual({ todos: [milk], ui: { dark: false } });
  });

  it("stops syncing on disconnect() and syncs again on connect()", () => {
    const backend = createMemoryBackend();
    const store = createStore(rootReducer, homeostate({ backend }));
    expect(store.homeostate.getStatus().connected).toBe(true);

    store.homeostate.disconnect();
    store.dispatch({ type: "added", todo: milk });
    backend.receive({ todos: [], ui: { dark: true } });

    expect(store.homeostate.getStatus().connected).toBe(false);
    expect(store.getState()).toEqual({ todos: [milk], ui: { dark: false } });
    expect(backend.read()).toEqual({ todos: [], ui: { dark: true } });

    store.homeostate.connect();
    expect(store.getState()).toEqual({ todos: [], ui: { dark: true } });
    store.dispatch({ type: "added", todo: milk });
    expect(backend.read()).toEqual({ todos: [milk], ui: { dark: true } });
  });

  it("passes the sync engine's config on, with key names checked against the state", () => {
    const backend = createMemoryBackend();
    const errors: string[] = [];
    const store = createStore(
      rootReducer,
      homeostate<RootState>({
        backend,
        keys: ["todos"],
        seed: false,
        onError: (_error, source) => errors.push(source),
      }),
    );
    expect(backend.read()).toEqual({});

    store.dispatch({ type: "added", todo: milk });
    store.dispatch({ type: "toggledDark" });
    expect(backend.read()).toEqual({ todos: [milk] });

    backend.receive({ todos: [], ui: { dark: false } });
    expect(store.getState()).toEqual({ todos: [], ui: { dark: true } });

    backend.write = () => {
      throw new Error("offline");
    };
    store.dispatch({ type: "added", todo: milk });
    expect(errors).toEqual(["backend"]);

    // @ts-expect-error: the state has no `todo` key
    homeostate<RootState>({ backend, keys: ["todo"] });
  });

  it("syncs a store the enhancer is composed into, through its middleware", () => {
    const backend = createMemoryBackend();
    const types: unknown[] = [];
    const recordTypes: Middleware = () => (next) => (action) => {
      types.push((action as { type: unknown }).type);
      return next(action);
    };
    const store = createStore(
      rootReducer,
      compose(
        homeostate({ backend }),
        applyMiddleware(recordTypes),
      ) as StoreEnhancer<{ homeostate: SyncEngine }>,
    );
    expect(backend.read()).toEqual({ todos: [], ui: { dark: false } });

    store.dispatch({ type: "toggledDark" });
    expect(backend.read()).toEqual({ todos: [], ui: { dark: true } });

    backend.receive({ todos: [milk], ui: { dark: false } });
    expect(store.getState()).toEqual({ todos: [milk], ui: { dark: false } });
    expect(types).toEqual(["toggledDark", REPLACE_STATE]);
  });

  it("keeps applying remote changes after replaceReducer", () => {
    const backend = createMemoryBackend();
    const store = createStore(rootReducer, homeostate({ backend }));

    store.replaceReducer(rootReducer);
    backend.receive({ todos: [milk], ui: { dark: false } });

    expect(store.getState()).toEqual({ todos: [milk], ui: { dark: false } });
  });
});
