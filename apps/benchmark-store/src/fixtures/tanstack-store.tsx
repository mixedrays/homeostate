import { memo, type ReactElement } from "react";
import { Store } from "@tanstack/store";
import { useStore } from "@tanstack/react-store";
import { createTanStackStoreAdapter } from "@homeostate/store-tanstack";
import type { Todo, TodoState } from "@homeostate/benchmark-crdt";
import { createCounters } from "../counters.js";
import type { Fixture } from "../types.js";

/**
 * The idiomatic TanStack Store list: a selector per component through `useStore` and
 * `React.memo` on the row. Like Zustand, it hands out the engine's objects.
 */
export const tanstackStore: Fixture = {
  name: "tanstack-store",
  description:
    "TanStack Store, useStore selector per component, React.memo rows keyed by id",

  create: (initial) => {
    const counters = createCounters();
    const store = new Store<TodoState>(initial);

    const Row = memo(function Row({ todo }: { todo: Todo }) {
      counters.row++;
      return <li data-completed={todo.completed}>{todo.title}</li>;
    });

    const List = (): ReactElement => {
      counters.list++;
      const todos = useStore(store, (state) => state.todos);
      return (
        <ul>
          {todos.map((todo) => (
            <Row key={todo.id} todo={todo} />
          ))}
        </ul>
      );
    };

    const SearchBox = (): ReactElement => {
      counters.searchBox++;
      const searchTerm = useStore(store, (state) => state.searchTerm);
      return <input readOnly value={searchTerm} />;
    };

    const Footer = (): ReactElement => {
      counters.footer++;
      const total = useStore(store, (state) => state.todos.length);
      const filterStatus = useStore(store, (state) => state.filterStatus);
      return (
        <footer>
          {total} · {filterStatus}
        </footer>
      );
    };

    const App = (): ReactElement => {
      counters.app++;
      return (
        <main>
          <SearchBox />
          <List />
          <Footer />
        </main>
      );
    };

    return {
      adapter: createTanStackStoreAdapter(store),
      tree: <App />,
      counters,
    };
  },
};
