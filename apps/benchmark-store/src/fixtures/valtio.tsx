import { memo, type ReactElement } from "react";
import { proxy, useSnapshot } from "valtio";
import { createValtioAdapter } from "@homeostate/store-valtio";
import type { Todo, TodoState } from "@homeostate/benchmark-crdt";
import { createCounters } from "../counters.js";
import type { Fixture } from "../types.js";

/**
 * The idiomatic Valtio list: `useSnapshot` in every component, the row subscribing to its own
 * todo proxy. A row re-renders only when that proxy is mutated or replaced, so this gates the
 * adapter's reconcile keeping proxy identity.
 */
export const valtio: Fixture = {
  name: "valtio",
  description:
    "Valtio proxy, useSnapshot per component, React.memo rows each subscribed to its todo proxy",

  create: (initial) => {
    const counters = createCounters();
    const state = proxy<TodoState>(structuredClone(initial));

    const Row = memo(function Row({ todo }: { todo: Todo }) {
      counters.row++;
      const snap = useSnapshot(todo);
      return <li data-completed={snap.completed}>{snap.title}</li>;
    });

    const List = (): ReactElement => {
      counters.list++;
      useSnapshot(state.todos);
      return (
        <ul>
          {state.todos.map((todo) => (
            <Row key={todo.id} todo={todo} />
          ))}
        </ul>
      );
    };

    const SearchBox = (): ReactElement => {
      counters.searchBox++;
      const snap = useSnapshot(state);
      return <input readOnly value={snap.searchTerm} />;
    };

    const Footer = (): ReactElement => {
      counters.footer++;
      const snap = useSnapshot(state);
      return (
        <footer>
          {snap.todos.length} · {snap.filterStatus}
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

    return { adapter: createValtioAdapter(state), tree: <App />, counters };
  },
};
