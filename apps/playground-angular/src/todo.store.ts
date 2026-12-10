import { computed, DestroyRef, inject, Injector, signal } from "@angular/core";
import {
  patchState,
  signalStore,
  withComputed,
  withHooks,
  withMethods,
  withProps,
  withState,
} from "@ngrx/signals";
import { createSyncEngine } from "@homeostate/core";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { createNgrxSignalsAdapter } from "@homeostate/store-ngrx-signals";
import {
  connectSharedDoc,
  countTodos,
  createInitialTodoState,
  filterTodos,
  isTodoTitle,
  readSyncStatus,
  SYNC_MAP_NAME,
  watchSyncStatus,
  type SyncStatus,
  type FilterStatus,
} from "@homeostate/playground/shared";
import type { DevtoolsSource } from "@homeostate/tool-devtools/mount";
import { PLAYGROUND_CONFIG } from "./config";

export type { SyncStatus };

export const TodoStore = signalStore(
  withState(() => ({ shared: createInitialTodoState() })),
  withProps((store) => {
    const connection = connectSharedDoc(
      inject(PLAYGROUND_CONFIG).syncServerUrl,
    );
    const adapter = createNgrxSignalsAdapter(store, {
      select: (state) => state.shared,
      replace: (shared) => patchState(store, { shared }),
      injector: inject(Injector),
    });
    const backend = createYjsBackend(connection.ydoc, SYNC_MAP_NAME, {
      text: isTodoTitle,
    });
    const engine = createSyncEngine({ backend, adapter });
    /** The store as the devtools panel sees it. */
    const devtoolsSource: DevtoolsSource = {
      name: "NgRx Signals todos",
      adapter,
      backend,
      engine,
      persistence: connection.persistence,
      network: connection.network,
    };
    return {
      _connection: connection,
      _engine: engine,
      devtoolsSource,
      status: signal(readSyncStatus(connection.wsProvider)),
    };
  }),
  withComputed(({ shared }) => ({
    visibleTodos: computed(() =>
      filterTodos(shared.todos(), shared.searchTerm(), shared.filterStatus()),
    ),
    counts: computed(() => countTodos(shared.todos())),
  })),
  withMethods((store) => ({
    addTodo(title: string) {
      const trimmed = title.trim();
      if (!trimmed) return;
      patchState(store, ({ shared }) => ({
        shared: {
          ...shared,
          todos: [
            ...shared.todos,
            { id: crypto.randomUUID(), title: trimmed, completed: false },
          ],
        },
      }));
    },
    toggleTodo(id: string) {
      patchState(store, ({ shared }) => ({
        shared: {
          ...shared,
          todos: shared.todos.map((todo) =>
            todo.id === id ? { ...todo, completed: !todo.completed } : todo,
          ),
        },
      }));
    },
    editTodo(id: string, title: string) {
      const trimmed = title.trim();
      if (!trimmed) return;
      patchState(store, ({ shared }) => ({
        shared: {
          ...shared,
          todos: shared.todos.map((todo) =>
            todo.id === id ? { ...todo, title: trimmed } : todo,
          ),
        },
      }));
    },
    deleteTodo(id: string) {
      patchState(store, ({ shared }) => ({
        shared: {
          ...shared,
          todos: shared.todos.filter((todo) => todo.id !== id),
        },
      }));
    },
    setSearchTerm(searchTerm: string) {
      patchState(store, ({ shared }) => ({
        shared: { ...shared, searchTerm },
      }));
    },
    setFilterStatus(filterStatus: FilterStatus) {
      patchState(store, ({ shared }) => ({
        shared: { ...shared, filterStatus },
      }));
    },
    toggleConnection() {
      const provider = store._connection.wsProvider;
      if (provider.shouldConnect) provider.disconnect();
      else provider.connect();
      store.status.set(readSyncStatus(provider));
    },
  })),
  withHooks((store) => {
    const destroyRef = inject(DestroyRef);
    return {
      onInit() {
        const { ydoc, wsProvider } = store._connection;
        const engine = store._engine;
        const stopWatching = watchSyncStatus(wsProvider, (status) =>
          store.status.set(status),
        );
        engine.connect();
        destroyRef.onDestroy(() => {
          engine.disconnect();
          stopWatching();
          wsProvider.destroy();
          ydoc.destroy();
        });
      },
    };
  }),
);
