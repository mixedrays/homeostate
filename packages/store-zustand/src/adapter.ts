import type { StoreApi as ZustandStoreApi } from "zustand";
import type {
  JsonObjectInput,
  StoreAdapter,
  Unsubscribe,
} from "@homeostate/core";

class ZustandAdapter<S extends JsonObjectInput> implements StoreAdapter<S> {
  private store: ZustandStoreApi<S>;

  constructor(store: ZustandStoreApi<S>) {
    this.store = store;
  }

  getState(): S {
    return this.store.getState();
  }

  setState(state: S): void {
    this.store.setState(state, true);
  }

  subscribe(onStoreChange: () => void): Unsubscribe {
    return this.store.subscribe(onStoreChange);
  }
}

/**
 * Creates a Zustand-specific store adapter that bridges Zustand stores with the sync engine.
 *
 * @example
 * ```typescript
 * import * as Y from "yjs";
 * import { create } from "zustand";
 * import { createSyncEngine } from "@homeostate/core";
 * import { createYjsBackend } from "@homeostate/crdt-yjs";
 * import { createZustandAdapter } from "@homeostate/store-zustand";
 *
 * const zustandStore = create(() => ({ count: 0 }));
 * const adapter = createZustandAdapter(zustandStore);
 * const backend = createYjsBackend(new Y.Doc(), "shared");
 * const engine = createSyncEngine({ backend, adapter });
 * engine.connect();
 * ```
 */
export function createZustandAdapter<S extends JsonObjectInput>(
  store: ZustandStoreApi<S>,
): StoreAdapter<S> {
  return new ZustandAdapter(store);
}
