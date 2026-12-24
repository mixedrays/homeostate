import { describe, expect, expectTypeOf, it } from "vitest";
import {
  combineReducers,
  configureStore,
  createSlice,
  type ThunkDispatch,
  type UnknownAction,
  type Middleware,
  type PayloadAction,
} from "@reduxjs/toolkit";
import { legacy_createStore } from "redux";
import type { SyncEngine } from "@homeostate/core";
import { createMemoryBackend } from "@homeostate/core/testing";
import { homeostate, REPLACE_STATE } from "../index.js";

interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const todos = createSlice({
  name: "todos",
  initialState: [] as Todo[],
  reducers: {
    added: (state, action: PayloadAction<Todo>) => {
      state.push(action.payload);
    },
  },
});

const ui = createSlice({
  name: "ui",
  initialState: { dark: false },
  reducers: {
    toggledDark: (state) => {
      state.dark = !state.dark;
    },
  },
});

const { added } = todos.actions;
const { toggledDark } = ui.actions;

const rootReducer = combineReducers({
  todos: todos.reducer,
  ui: ui.reducer,
});

type RootState = ReturnType<typeof rootReducer>;

const milk: Todo = { id: "1", title: "Milk", done: false };

/** A middleware that records the type of every action dispatched through it. */
const recordingTypes = () => {
  const types: string[] = [];
  const middleware: Middleware = () => (next) => (action) => {
    types.push((action as { type: string }).type);
    return next(action);
  };
  return { middleware, types };
};

describe("homeostate enhancer", () => {
  it("seeds the backend, writes dispatched changes, and applies remote changes to an unwrapped root reducer", () => {
    const backend = createMemoryBackend();
    const store = configureStore({
      reducer: rootReducer,
      enhancers: (getDefault) => getDefault().prepend(homeostate({ backend })),
    });
    expect(backend.read()).toEqual({ todos: [], ui: { dark: false } });

    store.dispatch(added(milk));
    expect(backend.read()).toEqual({ todos: [milk], ui: { dark: false } });

    const remote: RootState = { todos: [], ui: { dark: true } };
    backend.receive(remote);
    expect(store.getState()).toEqual(remote);

    store.dispatch(toggledDark());
    expect(backend.read()).toEqual({ todos: [], ui: { dark: false } });
  });

  it("keeps applying remote changes after replaceReducer swaps the root reducer", () => {
    const backend = createMemoryBackend();
    const store = configureStore({
      reducer: rootReducer,
      enhancers: (getDefault) => getDefault().prepend(homeostate({ backend })),
    });
    const counter = createSlice({
      name: "counter",
      initialState: 0,
      reducers: { incremented: (count) => count + 1 },
    });

    store.replaceReducer(
      combineReducers({
        todos: todos.reducer,
        ui: ui.reducer,
        counter: counter.reducer,
      }) as unknown as typeof rootReducer,
    );
    expect(backend.read()).toEqual({
      todos: [],
      ui: { dark: false },
      counter: 0,
    });

    backend.receive({ todos: [milk], ui: { dark: true }, counter: 4 });
    expect(store.getState()).toEqual({
      todos: [milk],
      ui: { dark: true },
      counter: 4,
    });
  });

  it("dispatches remote changes through the middleware when placed before the default enhancers", () => {
    const backend = createMemoryBackend();
    const { middleware, types } = recordingTypes();
    const store = configureStore({
      reducer: rootReducer,
      middleware: (getDefault) => getDefault().concat(middleware),
      enhancers: (getDefault) => getDefault().prepend(homeostate({ backend })),
    });

    backend.receive({ todos: [milk], ui: { dark: false } });

    expect(types).toEqual([REPLACE_STATE]);
    expect(store.getState().todos).toEqual([milk]);
  });

  it("syncs below the middleware when placed after the default enhancers", () => {
    const backend = createMemoryBackend();
    const { middleware, types } = recordingTypes();
    const store = configureStore({
      reducer: rootReducer,
      middleware: (getDefault) => getDefault().concat(middleware),
      enhancers: (getDefault) => getDefault().concat(homeostate({ backend })),
    });
    expect(store.homeostate.getStatus().connected).toBe(true);

    store.dispatch(added(milk));
    backend.receive({ todos: [milk], ui: { dark: true } });

    expect(types).toEqual([added.type]);
    expect(store.getState()).toEqual({ todos: [milk], ui: { dark: true } });
  });

  it("types store.homeostate as a SyncEngine, keeping the store's own types", () => {
    const backend = createMemoryBackend();
    const prepended = configureStore({
      reducer: rootReducer,
      enhancers: (getDefault) => getDefault().prepend(homeostate({ backend })),
    });
    const concatenated = configureStore({
      reducer: rootReducer,
      enhancers: (getDefault) => getDefault().concat(homeostate({ backend })),
    });
    const legacy = legacy_createStore(rootReducer, homeostate({ backend }));

    expectTypeOf(prepended.homeostate).toEqualTypeOf<SyncEngine>();
    expectTypeOf(concatenated.homeostate).toEqualTypeOf<SyncEngine>();
    expectTypeOf(legacy.homeostate).toEqualTypeOf<SyncEngine>();
    expectTypeOf(prepended.getState()).toEqualTypeOf<RootState>();
    expectTypeOf(legacy.getState()).toEqualTypeOf<RootState>();
    expectTypeOf(prepended.dispatch).toExtend<
      ThunkDispatch<RootState, undefined, UnknownAction>
    >();
  });
});
