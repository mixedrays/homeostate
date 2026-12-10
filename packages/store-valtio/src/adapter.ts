import { snapshot, subscribe } from "valtio/vanilla";
import type {
  JsonObjectInput,
  StoreAdapter,
  Unsubscribe,
} from "@homeostate/core";
import { reconcile } from "./reconcile.js";

class ValtioAdapter<S extends JsonObjectInput> implements StoreAdapter<S> {
  private state: S;

  /**
   * Valtio notifies on every property set, so one array method such as `splice` notifies once per
   * item it shifts; the engine writes them together after a microtask.
   */
  readonly batchWrites = true;

  constructor(state: S) {
    this.state = state;
  }

  getState(): S {
    return snapshot(this.state) as S;
  }

  setState(next: S): void {
    reconcile(this.state, this.getState(), next);
  }

  subscribe(onStoreChange: () => void): Unsubscribe {
    // Synchronous, so that the engine ignores the notifications `setState` raises.
    return subscribe(this.state, () => onStoreChange(), true);
  }
}

/**
 * Creates a store adapter for a Valtio proxy. Remote changes mutate only the paths that differ, so
 * unchanged subtrees keep their proxy identity, and a mutation reaches the backend a microtask
 * later, with the others made before it. See
 * {@link https://homeostate.pages.dev/docs/store-valtio/introduction#when-mutations-are-written | When mutations are written}.
 *
 * @param state - The Valtio proxy object
 *
 * @example
 * ```typescript
 * import { proxy } from 'valtio';
 * import * as Y from 'yjs';
 * import { createYjsBackend } from '@homeostate/crdt-yjs';
 *
 * const state = proxy({ count: 0 });
 * const adapter = createValtioAdapter(state);
 * const backend = createYjsBackend(new Y.Doc(), 'shared');
 * const engine = createSyncEngine({ backend, adapter });
 * engine.connect();
 * state.count++;
 * ```
 */
export function createValtioAdapter<S extends JsonObjectInput>(
  state: S,
): StoreAdapter<S> {
  return new ValtioAdapter(state);
}
