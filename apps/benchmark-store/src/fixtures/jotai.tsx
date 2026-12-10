import { memo, type ReactElement } from "react";
import { atom, createStore, Provider, useAtomValue } from "jotai";
import { createJotaiAdapter } from "@homeostate/store-jotai";
import type { Todo } from "@homeostate/benchmark-crdt";
import { createCounters } from "../counters.js";
import type { Fixture } from "../types.js";

/**
 * The idiomatic Jotai list: one atom per top-level key, `useAtomValue` per component and
 * `React.memo` on the row. The adapter sets only the atoms a remote change touches.
 */
export const jotai: Fixture = {
  name: "jotai",
  description:
    "Jotai atom per key, useAtomValue per component, React.memo rows keyed by id",

  create: (initial) => {
    const counters = createCounters();
    const todosAtom = atom(initial.todos);
    const searchTermAtom = atom(initial.searchTerm);
    const filterStatusAtom = atom(initial.filterStatus);
    const totalAtom = atom((get) => get(todosAtom).length);
    const store = createStore();

    const Row = memo(function Row({ todo }: { todo: Todo }) {
      counters.row++;
      return <li data-completed={todo.completed}>{todo.title}</li>;
    });

    const List = (): ReactElement => {
      counters.list++;
      const todos = useAtomValue(todosAtom);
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
      return <input readOnly value={useAtomValue(searchTermAtom)} />;
    };

    const Footer = (): ReactElement => {
      counters.footer++;
      const total = useAtomValue(totalAtom);
      const filterStatus = useAtomValue(filterStatusAtom);
      return (
        <footer>
          {total} · {filterStatus}
        </footer>
      );
    };

    const App = (): ReactElement => {
      counters.app++;
      return (
        <Provider store={store}>
          <main>
            <SearchBox />
            <List />
            <Footer />
          </main>
        </Provider>
      );
    };

    const adapter = createJotaiAdapter(
      {
        todos: todosAtom,
        searchTerm: searchTermAtom,
        filterStatus: filterStatusAtom,
      },
      store,
    );
    return { adapter, tree: <App />, counters };
  },
};
