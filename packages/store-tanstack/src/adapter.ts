import type { Store, StoreActionMap } from "@tanstack/store";
import type {
  JsonObjectInput,
  StoreAdapter,
  Unsubscribe,
} from "@homeostate/core";

class TanStackStoreAdapter<
  S extends JsonObjectInput,
> implements StoreAdapter<S> {
  private store: Store<S, StoreActionMap>;

  constructor(store: Store<S, StoreActionMap>) {
    this.store = store;
  }

  getState(): S {
    return this.store.get();
  }

  setState(state: S): void {
    this.store.setState(() => state);
  }

  subscribe(onStoreChange: () => void): Unsubscribe {
    const subscription = this.store.subscribe(() => onStoreChange());
    return () => subscription.unsubscribe();
  }
}

/**
 * Creates a TanStack Store adapter that bridges a `Store` with the sync engine.
 * Stores created with or without an actions factory are both accepted.
 *
 * @param store - The TanStack `Store` instance
 * @returns StoreAdapter instance for the store
 *
 * @example
 * ```typescript
 * import { Store } from '@tanstack/store';
 * import * as Y from 'yjs';
 * import { createYjsBackend } from '@homeostate/crdt-yjs';
 *
 * const store = new Store({ count: 0 });
 * const adapter = createTanStackStoreAdapter(store);
 * const backend = createYjsBackend(new Y.Doc(), 'shared');
 * const engine = createSyncEngine({ backend, adapter });
 * engine.connect();
 * store.setState((s) => ({ ...s, count: s.count + 1 }));
 * ```
 */
export function createTanStackStoreAdapter<S extends JsonObjectInput>(
  store: Store<S, StoreActionMap>,
): StoreAdapter<S> {
  return new TanStackStoreAdapter(store);
}
