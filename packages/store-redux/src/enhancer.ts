import type { StoreEnhancer } from "redux";
import {
  createSyncEngine,
  type JsonObject,
  type JsonObjectInput,
  type SetupOptions,
  type SyncEngine,
} from "@homeostate/core";
import {
  createReduxAdapter,
  withHomeostate,
  type ReduxLikeStore,
} from "./adapter.js";

/**
 * The `homeostate` enhancer's options for a store whose root state is `S`: the backend, the
 * connect mode and the engine's config, whose `filter`, `keys` and `omit` are typed by `S`.
 */
export type HomeostateOptions<S extends JsonObjectInput = JsonObject> =
  SetupOptions<S>;

/**
 * Redux store enhancer that syncs the store with a CRDT backend and exposes the sync engine as
 * `store.homeostate`. It wraps the root reducer in {@link withHomeostate} and applies remote
 * changes by dispatching {@link replaceState}; prepend it to the middleware so that the
 * middleware sees them. See {@link https://homeostate.pages.dev/docs/store-redux/introduction#usage | Usage} and
 * {@link https://homeostate.pages.dev/docs/store-redux/introduction#placing-the-enhancer | Placing the enhancer}.
 *
 * @example
 * ```typescript
 * import * as Y from "yjs";
 * import { configureStore } from "@reduxjs/toolkit";
 * import { createYjsBackend } from "@homeostate/crdt-yjs";
 * import { homeostate } from "@homeostate/store-redux";
 *
 * const store = configureStore({
 *   reducer: { todos: todos.reducer, ui: ui.reducer },
 *   enhancers: (getDefaultEnhancers) =>
 *     getDefaultEnhancers().prepend(
 *       homeostate({ backend: createYjsBackend(new Y.Doc(), "shared") }),
 *     ),
 * });
 * ```
 */
export function homeostate<S extends JsonObjectInput = JsonObject>(
  options: HomeostateOptions<S>,
): StoreEnhancer<{ homeostate: SyncEngine }> {
  const { backend, connect = "auto", ...config } = options;
  return (createStore) => (reducer, preloadedState) => {
    const store = createStore(withHomeostate(reducer), preloadedState);
    const engine = createSyncEngine({
      ...config,
      backend,
      adapter: createReduxAdapter(store as unknown as ReduxLikeStore<S>),
    });
    if (connect === "auto") engine.connect();
    return {
      ...store,
      replaceReducer: (
        nextReducer: Parameters<typeof store.replaceReducer>[0],
      ) => store.replaceReducer(withHomeostate(nextReducer)),
      homeostate: engine,
    };
  };
}
