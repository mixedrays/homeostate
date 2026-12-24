import {
  applyMiddleware,
  combineReducers,
  compose,
  // `legacy_createStore` needs Redux 4.2.
  createStore,
  type Middleware,
  type StoreEnhancer,
} from "redux";
import { expect, it } from "vitest";
import type { SyncEngine } from "@homeostate/core";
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

const count = (state = 0, action: { type: string }): number =>
  action.type === "increment" ? state + 1 : state;

const label = (state = "a"): string => state;

it("syncs a store the enhancer is composed into, through its middleware", () => {
  const backend = createMemoryBackend();
  const types: unknown[] = [];
  const recordTypes: Middleware = () => (next) => (action) => {
    types.push((action as { type: unknown }).type);
    return next(action);
  };
  const store = createStore(
    combineReducers({ count, label }),
    compose(
      homeostate({ backend }),
      applyMiddleware(recordTypes),
    ) as StoreEnhancer<{ homeostate: SyncEngine }>,
  );
  expect(backend.read()).toEqual({ count: 0, label: "a" });

  store.dispatch({ type: "increment" });
  expect(backend.read()).toEqual({ count: 1, label: "a" });

  backend.receive({ count: 5, label: "b" });
  expect(store.getState()).toEqual({ count: 5, label: "b" });
  expect(types).toEqual(["increment", REPLACE_STATE]);

  store.homeostate.disconnect();
  store.dispatch({ type: "increment" });
  expect(backend.read()).toEqual({ count: 5, label: "b" });
});

it("keeps applying remote changes after replaceReducer", () => {
  const backend = createMemoryBackend();
  const store = createStore(
    combineReducers({ count, label }),
    homeostate({ backend }),
  );

  store.replaceReducer(combineReducers({ count, label }));
  backend.receive({ count: 5, label: "b" });

  expect(store.getState()).toEqual({ count: 5, label: "b" });
});
