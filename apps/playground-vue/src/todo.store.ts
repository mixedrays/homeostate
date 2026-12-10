import { createAtom, createStore } from "@tanstack/vue-store";
import { shallowRef } from "vue";
import { createSyncEngine } from "@homeostate/core";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { createTanStackStoreAdapter } from "@homeostate/store-tanstack";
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
  type TodoState,
} from "@homeostate/playground/shared";
import type { DevtoolsSource } from "@homeostate/tool-devtools/mount";

export type { SyncStatus };

type TodoActions = {
  addTodo: (title: string) => void;
  toggleTodo: (id: string) => void;
  editTodo: (id: string, title: string) => void;
  deleteTodo: (id: string) => void;
  setSearchTerm: (term: string) => void;
  setFilterStatus: (status: FilterStatus) => void;
};

/**
 * A todo store synced into the shared room. The caller owns it and must call `destroy`
 * on teardown, which also closes the connection and the document.
 */
export function createTodoStore(syncServerUrl: string) {
  const store = createStore<TodoState, TodoActions>(
    createInitialTodoState(),
    ({ setState }) => ({
      addTodo: (title) => {
        const trimmed = title.trim();
        if (!trimmed) return;
        setState((state) => ({
          ...state,
          todos: [
            ...state.todos,
            { id: crypto.randomUUID(), title: trimmed, completed: false },
          ],
        }));
      },

      toggleTodo: (id) =>
        setState((state) => ({
          ...state,
          todos: state.todos.map((todo) =>
            todo.id === id ? { ...todo, completed: !todo.completed } : todo,
          ),
        })),

      editTodo: (id, title) => {
        const trimmed = title.trim();
        if (!trimmed) return;
        setState((state) => ({
          ...state,
          todos: state.todos.map((todo) =>
            todo.id === id ? { ...todo, title: trimmed } : todo,
          ),
        }));
      },

      deleteTodo: (id) =>
        setState((state) => ({
          ...state,
          todos: state.todos.filter((todo) => todo.id !== id),
        })),

      setSearchTerm: (searchTerm) =>
        setState((state) => ({ ...state, searchTerm })),
      setFilterStatus: (filterStatus) =>
        setState((state) => ({ ...state, filterStatus })),
    }),
  );

  const visibleTodos = createAtom(() => {
    const { todos, searchTerm, filterStatus } = store.state;
    return filterTodos(todos, searchTerm, filterStatus);
  });
  const counts = createAtom(() => countTodos(store.state.todos));

  const { ydoc, wsProvider, persistence, network } =
    connectSharedDoc(syncServerUrl);
  const adapter = createTanStackStoreAdapter(store);
  const backend = createYjsBackend(ydoc, SYNC_MAP_NAME, { text: isTodoTitle });
  const engine = createSyncEngine({ backend, adapter });

  /** The store as the devtools panel sees it. */
  const devtoolsSource: DevtoolsSource = {
    name: "TanStack Store todos",
    adapter,
    backend,
    engine,
    persistence,
    network,
  };

  const status = shallowRef(readSyncStatus(wsProvider));
  const stopWatching = watchSyncStatus(wsProvider, (next) => {
    status.value = next;
  });
  engine.connect();

  return {
    store,
    visibleTodos,
    counts,
    status,
    devtoolsSource,
    toggleConnection() {
      if (wsProvider.shouldConnect) wsProvider.disconnect();
      else wsProvider.connect();
      status.value = readSyncStatus(wsProvider);
    },
    destroy() {
      engine.disconnect();
      stopWatching();
      wsProvider.destroy();
      ydoc.destroy();
    },
  };
}
