import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createSyncEngine,
  type StoreAdapter,
  type SyncEvent,
} from "../index.js";
import { createMemoryBackend } from "../testing.js";
import {
  setSearchTerm,
  threeTodos,
  todo,
  toggleTodo,
  type Todo,
  type TodoState,
} from "./helpers.js";

interface StoreUnderTest {
  adapter: StoreAdapter<TodoState>;
  /** Read the store as a component would, so identity is checked on the actual rows. */
  view: () => Omit<TodoState, "todos"> & { todos: readonly Todo[] };
  toggleFirst: () => void;
  search: (term: string) => void;
}

export const immutableActions = (
  update: (recipe: (state: TodoState) => TodoState) => void,
) => ({
  toggleFirst: () => update((state) => toggleTodo(state, state.todos[0].id)),
  search: (term: string) => update((state) => setSearchTerm(state, term)),
});

const remoteState = (): TodoState => ({
  todos: [todo("4")],
  filterStatus: "active",
  searchTerm: "remote",
});

/** Exercise each adapter through its store's local actions and the sync engine's remote changes. */
export const describeStoreAdapter = (
  name: string,
  create: (initial: TodoState) => StoreUnderTest,
): void => {
  describe(`${name} conforms to StoreAdapter`, () => {
    const setup = (room?: TodoState, omit?: (keyof TodoState)[]) => {
      const store = create(threeTodos());
      const backend = createMemoryBackend(room);
      const write = vi.spyOn(backend, "write");
      const engine = createSyncEngine({
        adapter: store.adapter,
        backend,
        omit,
      });
      onTestFinished(() => engine.disconnect());
      engine.connect();
      return { ...store, backend, engine, write };
    };

    it("seeds an empty backend in one write", () => {
      const { backend, write } = setup();
      expect(backend.read()).toEqual(threeTodos());
      expect(write).toHaveBeenCalledTimes(1);
    });

    it("adopts the room's state without writing it back", () => {
      const { view, write } = setup(remoteState());
      expect(view()).toEqual(remoteState());
      expect(write).not.toHaveBeenCalled();
    });

    it("writes each local change once, including a nested change", async () => {
      const { adapter, backend, write, toggleFirst, search } = setup();
      write.mockClear();

      toggleFirst();
      if (adapter.batchWrites) await Promise.resolve();
      const toggled = threeTodos();
      toggled.todos[0].completed = true;
      expect(backend.read()).toEqual(toggled);
      expect(write).toHaveBeenCalledTimes(1);

      search("milk");
      if (adapter.batchWrites) await Promise.resolve();
      expect(backend.read()).toEqual({ ...toggled, searchTerm: "milk" });
      expect(write).toHaveBeenCalledTimes(2);
    });

    it("applies a remote change without writing it back or reporting a local change", async () => {
      const { backend, engine, write, view } = setup();
      write.mockClear();
      const events: SyncEvent[] = [];
      engine.subscribe((event) => events.push(event));

      const next = {
        ...remoteState(),
        todos: toggleTodo(threeTodos(), "2").todos.reverse(),
      };
      backend.receive(next);
      expect(view()).toEqual(next);
      await Promise.resolve();
      expect(write).not.toHaveBeenCalled();
      expect(events).toEqual(["remote"]);
    });

    it("writes a local edit to a remotely inserted todo", async () => {
      const { adapter, backend, toggleFirst } = setup();
      backend.receive(remoteState());
      toggleFirst();
      if (adapter.batchWrites) await Promise.resolve();
      expect(backend.read()).toEqual({
        ...remoteState(),
        todos: [{ ...todo("4"), completed: true }],
      });
    });

    it("keeps the identity of untouched todos on a remote change", () => {
      const { backend, view } = setup();
      const [, second, third] = view().todos;
      backend.receive(toggleTodo(threeTodos(), "1"));
      const { todos } = view();
      expect(todos[0].completed).toBe(true);
      expect(todos[1]).toBe(second);
      expect(todos[2]).toBe(third);
    });

    it("keeps an omitted key local in both directions", async () => {
      const { backend, write, toggleFirst, view } = setup(undefined, ["todos"]);
      expect(backend.read()).not.toHaveProperty("todos");
      write.mockClear();

      toggleFirst();
      await Promise.resolve();
      expect(write).not.toHaveBeenCalled();

      backend.receive(remoteState());
      expect(view()).toEqual({
        ...remoteState(),
        todos: toggleTodo(threeTodos(), "1").todos,
      });
    });

    it("stops both directions on disconnect and reconciles again on connect", async () => {
      const { adapter, backend, engine, write, search, view } = setup();
      engine.disconnect();
      search("offline");
      await Promise.resolve();
      expect(backend.read()).toEqual(threeTodos());
      backend.receive(remoteState());
      expect(view().searchTerm).toBe("offline");

      engine.connect();
      expect(view()).toEqual(remoteState());
      write.mockClear();
      search("online");
      if (adapter.batchWrites) await Promise.resolve();
      expect(backend.read()).toEqual({
        ...remoteState(),
        searchTerm: "online",
      });
      expect(write).toHaveBeenCalledTimes(1);
    });

    it("unsubscribes listeners independently and notifies synchronously", () => {
      const { adapter, search } = setup();
      const first = vi.fn();
      const second = vi.fn();
      const unsubscribe = adapter.subscribe(first);
      const unsubscribeSecond = adapter.subscribe(second);
      unsubscribe();
      search("local");
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
      unsubscribeSecond();
    });
  });
};
