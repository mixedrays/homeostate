import type { StateCreator, StoreMutatorIdentifier } from "zustand";
import {
  createSyncEngine,
  type JsonObject,
  type JsonObjectInput,
  type SetupOptions,
  type SyncEngine,
} from "@homeostate/core";
import { createZustandAdapter } from "./adapter.js";

type Write<T, U> = Omit<T, keyof U> & U;
type WithHomeostate<S, A> = Write<S, { homeostate: A }>;

declare module "zustand/vanilla" {
  interface StoreMutators<S, A> {
    homeostate: WithHomeostate<S, A>;
  }
}

/**
 * The `homeostate` middleware's options for a store whose state is `T`: the backend, the connect
 * mode and the engine's config, whose `filter`, `keys` and `omit` are typed by `T`.
 */
export type HomeostateOptions<T extends JsonObjectInput = JsonObject> =
  SetupOptions<T>;

export type HomeostateMiddleware = <
  T extends JsonObjectInput,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
>(
  creator: StateCreator<T, [...Mps, ["homeostate", SyncEngine]], Mcs>,
  options: NoInfer<HomeostateOptions<T>>,
) => StateCreator<T, Mps, [["homeostate", SyncEngine], ...Mcs]>;

/** The part of the `persist` middleware's `store.persist` API the middleware uses. */
interface PersistApi {
  rehydrate: () => Promise<void> | void;
  hasHydrated: () => boolean;
  onHydrate: (listener: () => void) => () => void;
  onFinishHydration: (listener: () => void) => () => void;
}

const OUTER_PERSIST_MESSAGE =
  "[homeostate] The persist middleware wraps the homeostate middleware, which writes the " +
  "store before persist hydrates it. Put persist inside instead: " +
  "homeostate(persist(creator, options), { backend }).";

/**
 * Throws when a `persist` middleware wrapping this one installs `store.persist`. It does so
 * right after the inner creator returns, in the same tick, so the trap is removed in a microtask.
 */
const rejectOuterPersist = (api: object, engine: SyncEngine): void => {
  const reject = (): never => {
    engine.disconnect();
    throw new Error(OUTER_PERSIST_MESSAGE);
  };
  Object.defineProperty(api, "persist", {
    configurable: true,
    enumerable: false,
    get: () => undefined,
    set: reject,
  });
  void Promise.resolve().then(() => {
    if (Object.getOwnPropertyDescriptor(api, "persist")?.set === reject) {
      delete (api as { persist?: unknown }).persist;
    }
  });
};

const homeostateImpl = <T extends JsonObjectInput>(
  creator: StateCreator<T, [], []>,
  options: HomeostateOptions<T>,
): StateCreator<T, [], []> => {
  if (typeof creator !== "function") {
    throw new TypeError(
      "[homeostate] The middleware takes the state creator first and the backend in its " +
        "options: homeostate(creator, { backend }).",
    );
  }
  const { backend, connect = "auto", ...config } = options;
  return (set, get, api) => {
    const engine = createSyncEngine({
      ...config,
      backend,
      adapter: createZustandAdapter(api),
    });
    /** Whether `creator` is running: the store has no state to connect yet. */
    let creating = true;
    /** Whether to connect once created; `connect()` and `disconnect()` in `creator` set it. */
    let connectOnCreate = connect === "auto";
    /** Cancels a connect waiting for hydration; a no-op once it ran or was cancelled. */
    let stopWaiting: (() => void) | undefined;
    /** Whether the waiting connect resumes a store that a rehydrate disconnected. */
    let resumingRehydrated = false;
    const cancelWaiting = (): void => {
      stopWaiting?.();
      stopWaiting = undefined;
      resumingRehydrated = false;
    };
    /**
     * Connects, or waits until `persist` has hydrated the store, so the room wins over it.
     * Called in `creator`, connects once the store is created.
     */
    const connectWhenHydrated = (): void => {
      if (creating) {
        connectOnCreate = true;
      } else if (persistApi === undefined || persistApi.hasHydrated()) {
        cancelWaiting();
        engine.connect();
      } else if (stopWaiting === undefined) {
        stopWaiting = persistApi.onFinishHydration(() => {
          cancelWaiting();
          engine.connect();
        });
      }
    };
    (api as unknown as { homeostate: SyncEngine }).homeostate = {
      ...engine,
      connect: connectWhenHydrated,
      disconnect: () => {
        if (creating) connectOnCreate = false;
        cancelWaiting();
        engine.disconnect();
      },
    };

    const defaultGetInitialState = api.getInitialState;
    const initialState = creator(set, get, api);
    creating = false;
    // Set by an inner `persist` as `creator` ran; an outer one is rejected below.
    const persistApi = (api as { persist?: PersistApi }).persist;
    // Zustand reports the state the middleware returns, which is the room's once connected.
    // Report the creator's instead, as `persist` does when it overrides this.
    if (api.getInitialState === defaultGetInitialState) {
      api.getInitialState = () => initialState;
    }

    if (persistApi === undefined) {
      rejectOuterPersist(api, engine);
    } else {
      // A later `persist.rehydrate()` writes stored state through `setState`, which the engine
      // would send to the room. Disconnect while it runs and reconnect once it has finished, so
      // the room wins over it as on the first hydration. A store the app disconnected stays so.
      let hydrations = 0;
      persistApi.onHydrate(() => {
        hydrations++;
        if (!engine.getStatus().connected) return;
        engine.disconnect();
        connectWhenHydrated();
        resumingRehydrated = true;
      });
      // A failed rehydrate never finishes hydration and still resolves, so reconnect after the
      // latest one when it failed: a store that was syncing keeps syncing, and the room wins.
      // The first hydration does not go through here, so a store whose first one failed waits.
      const rehydrate = persistApi.rehydrate;
      persistApi.rehydrate = () => {
        const started = hydrations;
        const result = rehydrate();
        const hydration = hydrations;
        if (result === undefined || hydration === started) return result;
        return result.then(() => {
          if (hydration !== hydrations || !resumingRehydrated) return;
          if (persistApi.hasHydrated()) return;
          cancelWaiting();
          engine.connect();
        });
      };
    }
    if (!connectOnCreate) return initialState;
    if (persistApi !== undefined && !persistApi.hasHydrated()) {
      connectWhenHydrated();
      return initialState;
    }

    api.setState(initialState, true);
    engine.connect();
    return api.getState();
  };
};

/**
 * Zustand middleware that syncs the store with a CRDT backend and exposes the sync engine as
 * `store.homeostate`. Put `persist` inside it, and pass the state type with the curried
 * `create<T>()(...)`. See
 * {@link https://homeostate.pages.dev/docs/store-zustand/introduction#usage | Usage} and
 * {@link https://homeostate.pages.dev/docs/store-zustand/introduction#combining-with-other-middlewares | Combining with other middlewares}.
 *
 * @example
 * ```typescript
 * import * as Y from "yjs";
 * import { create } from "zustand";
 * import { createYjsBackend } from "@homeostate/crdt-yjs";
 * import { homeostate } from "@homeostate/store-zustand";
 *
 * type CounterState = { count: number; increment: () => void };
 *
 * const useStore = create<CounterState>()(
 *   homeostate(
 *     (set) => ({
 *       count: 0,
 *       increment: () => set((s) => ({ count: s.count + 1 })),
 *     }),
 *     { backend: createYjsBackend(new Y.Doc(), "shared") },
 *   ),
 * );
 * ```
 */
export const homeostate = homeostateImpl as unknown as HomeostateMiddleware;
