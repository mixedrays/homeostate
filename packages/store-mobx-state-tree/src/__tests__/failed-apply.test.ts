import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autorun, runInAction } from "mobx";
import {
  destroy,
  getEnv,
  getPath,
  getSnapshot,
  isAlive,
  onSnapshot,
  types,
  type IAnyModelType,
  type Instance,
} from "mobx-state-tree";
import { createSyncEngine } from "@homeostate/core";
import { createMemoryBackend } from "@homeostate/core/testing";
import {
  createMobxStateTreeAdapter,
  syncStateTree,
  type MobxStateTreeAdapterOptions,
} from "../index.js";

const Item = types.model("Item", {
  id: types.identifier,
  v: types.union(types.string, types.boolean),
});

/** MST assigns the properties in this order, so `tag` throws once `a` is assigned. */
const Root = types
  .model("Root", {
    a: types.string,
    tag: types.maybe(types.string),
    b: types.string,
    items: types.array(Item),
  })
  .actions((self) => ({
    setB(b: string) {
      self.b = b;
    },
    setTag(tag: string) {
      self.tag = tag;
    },
  }));

const initial = { a: "old", b: "old", items: [{ id: "1", v: "old" }] };
const invalidTag = { a: "new", tag: 5, b: "new", items: [] };
const invalidItem = {
  a: "new",
  b: "new",
  items: [
    { id: "1", v: "x" },
    { id: "2", v: 5 },
  ],
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(["development", "production"])(
  "a remote state that throws while applied in %s mode",
  (mode) => {
    beforeEach(() => {
      vi.stubEnv("NODE_ENV", mode);
    });

    const setup = (options?: MobxStateTreeAdapterOptions) => {
      const store = Root.create(initial);
      const backend = createMemoryBackend(initial);
      const adapter = createMobxStateTreeAdapter(store, options);
      const setState = vi.spyOn(adapter, "setState");
      const engine = createSyncEngine({ backend, adapter });
      engine.connect();
      setState.mockClear();
      return { store, backend, engine, setState };
    };

    it.each([
      ["a model property", invalidTag],
      ["an item of a list", invalidItem],
    ])("leaves the node as it was when %s throws", (_, invalid) => {
      const { store, backend, engine } = setup();

      expect(() => backend.receive(invalid)).toThrow(/mobx-state-tree/);

      expect(getSnapshot(store)).toEqual(initial);
      expect(engine.getStatus().failure?.source).toBe("store");
    });

    it.each([
      ["a model property", invalidTag, { ...invalidTag, tag: "ok" }],
      [
        "an item of a list",
        invalidItem,
        { ...invalidItem, items: [{ id: "2", v: "y" }] },
      ],
    ])(
      "keeps the peer's change and the next local one when %s throws",
      (_, invalid, fixed) => {
        const consoleError = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        const { store, backend, setState } = setup();
        expect(() => backend.receive(invalid)).toThrow();
        setState.mockClear();

        store.setB("local");

        expect(setState).toHaveBeenCalledTimes(1);
        expect(getSnapshot(store)).toEqual({ ...initial, b: "local" });
        expect(backend.read()).toEqual(invalid);
        // Not MobX's "Reaction doesn't converge"
        expect(consoleError.mock.calls.map(([message]) => message)).toEqual([
          expect.stringContaining("[homeostate]"),
        ]);

        backend.receive(fixed);

        expect(getSnapshot(store)).toEqual({ ...fixed, b: "local" });
        expect(backend.read()).toEqual({ ...fixed, b: "local" });
      },
    );

    it("leaves the node as it was when connect() throws", () => {
      const store = Root.create(initial);
      const backend = createMemoryBackend(invalidTag);
      const engine = createSyncEngine({
        backend,
        adapter: createMobxStateTreeAdapter(store),
      });

      expect(() => engine.connect()).toThrow(/mobx-state-tree/);

      expect(getSnapshot(store)).toEqual(initial);
      expect(backend.read()).toEqual(invalidTag);
      expect(engine.getStatus().connected).toBe(false);
    });

    it.each([undefined, "skip", "throw"] as const)(
      "throws for a map entry under another key than its identifier with onInvalidSnapshot: %s",
      (onInvalidSnapshot) => {
        const initial = { a: "old", byId: { 1: { id: "1" } } };
        const store = types
          .model({
            a: types.string,
            byId: types.map(types.model({ id: types.identifier })),
          })
          .create(initial);
        const kept = store.byId.get("1");
        const backend = createMemoryBackend(initial);
        syncStateTree(store, { backend, onInvalidSnapshot });

        expect(() =>
          backend.receive({
            a: "new",
            byId: { 1: { id: "1" }, k: { id: "other" } },
          }),
        ).toThrow(/should always store the object under their own identifier/);

        expect(getSnapshot(store)).toEqual(initial);
        expect(store.byId.get("1")).toBe(kept);
      },
    );

    it("lets destroy() remove the right item of a list after a failed reorder", () => {
      const items = ["A", "B", "C"].map((id) => ({ id, v: "x" }));
      // Reading a reference that points at nothing throws.
      const initial = { selected: "gone", recent: ["gone"], items };
      const store = types
        .model({
          selected: types.reference(Item),
          recent: types.array(types.reference(Item)),
          items: types.array(Item),
        })
        .actions(() => ({
          remove(item: Instance<typeof Item>) {
            destroy(item);
          },
        }))
        .create(initial);
      const backend = createMemoryBackend(initial);
      const onError = vi.fn();
      syncStateTree(store, { backend, onError });
      const [a, b, c] = items;

      backend.receive({
        selected: "other",
        recent: [],
        items: [b, c, { id: "D", v: 5 }],
      });

      expect(String(onError.mock.lastCall?.[0])).toMatch(/string \| boolean/);
      expect(store.items.map((item) => getPath(item))).toEqual([
        "/items/0",
        "/items/1",
        "/items/2",
      ]);
      store.remove(store.items[2]);
      expect(getSnapshot(store)).toEqual({ ...initial, items: [a, b] });
    });

    it("shows no partly applied state to reactions, and keeps the nodes of unchanged items", () => {
      const { store, backend } = setup();
      const seen = vi.fn();
      const stops = [
        autorun(() => seen(store.a, store.items.length)),
        onSnapshot(store, ({ a, items }) => seen(a, items.length)),
      ];
      const [item] = store.items;

      expect(() =>
        backend.receive({ ...invalidItem, items: [...initial.items, 5] }),
      ).toThrow();

      expect(new Set(seen.mock.calls.map(String))).toEqual(new Set(["old,1"]));
      expect(store.items[0]).toBe(item);
      stops.forEach((stop) => stop());
    });

    it("still sends a local change made earlier in the same batch", () => {
      const { store, backend } = setup();

      runInAction(() => {
        store.setTag("local");
        expect(() => backend.receive(invalidTag)).toThrow();
      });

      expect(getSnapshot(store)).toEqual({ ...invalidTag, tag: "local" });
      expect(backend.read()).toEqual({ ...invalidTag, tag: "local" });
    });

    it("reports it to every listener, also when one subscribes in that batch", () => {
      const store = Root.create(initial);
      const adapter = createMobxStateTreeAdapter(store);
      const first = vi.fn();
      const second = vi.fn();
      adapter.subscribe(first);

      runInAction(() => {
        store.setB("local");
        adapter.subscribe(second);
        expect(() => adapter.setState(invalidTag as never)).toThrow();
      });

      expect(first).toHaveBeenCalledOnce();
    });

    it("reports nothing for another one after it", () => {
      const store = Root.create(initial);
      const adapter = createMobxStateTreeAdapter(store);
      const notified = vi.fn();
      adapter.subscribe(notified);

      expect(() => adapter.setState(invalidTag as never)).toThrow();
      expect(() => adapter.setState(invalidItem as never)).toThrow();

      expect(notified).not.toHaveBeenCalled();
    });

    /** `tabs` comes before `tag`, so MST has assigned it when `tag` throws. */
    const setupTabs = (Tab: IAnyModelType) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const store = types
        .model({
          tabs: types.array(Tab),
          tag: types.maybe(types.string),
          name: "",
        })
        .actions((self) => ({
          rename(name: string) {
            self.name = name;
          },
        }))
        .create({ tabs: [{ id: "1" }] });
      // Creates the instances, as a view does.
      const stop = autorun(() =>
        store.tabs.map((tab: { id: string }) => tab.id),
      );
      const backend = createMemoryBackend();
      const adapter = createMobxStateTreeAdapter(store);
      const setState = vi.spyOn(adapter, "setState");
      createSyncEngine({ backend, adapter }).connect();
      setState.mockClear();
      return { store, backend, setState, stop };
    };

    describe("with hooks that change the nodes created again", () => {
      it("undoes the change of an item with an identifier", () => {
        let opened = 0;
        const { store, backend, setState, stop } = setupTabs(
          types.model({ id: types.identifier, opened: 0 }).actions((self) => ({
            afterCreate() {
              self.opened = ++opened;
            },
          })),
        );
        const tabs = [{ id: "1", opened: 1 }];

        expect(() => backend.receive({ tabs: [], tag: 5, name: "" })).toThrow();

        expect(getSnapshot(store)).toEqual({ tabs, name: "" });
        setState.mockClear();
        store.rename("local");
        expect(getSnapshot(store)).toEqual({ tabs, name: "local" });
        expect(setState).toHaveBeenCalledTimes(1);
        stop();
      });

      it("takes no change of an item without an identifier for a local one", () => {
        let opened = 0;
        const { store, backend, setState, stop } = setupTabs(
          types.model({ id: types.string, opened: 0 }).actions((self) => ({
            afterCreate() {
              self.opened = ++opened;
            },
          })),
        );
        expect(() => backend.receive({ tabs: [], tag: 5, name: "" })).toThrow();
        setState.mockClear();

        store.rename("local");

        expect(setState).toHaveBeenCalledTimes(1);
        backend.receive({ tabs: [], tag: "ok", name: "" });
        expect(backend.read()).toEqual({ tabs: [], tag: "ok", name: "local" });
        stop();
      });
    });

    it.each([
      ["replaces", { id: "b" }],
      ["removes", undefined],
    ])(
      "reports no change a hook makes in a node created again after the state %s its parent",
      (_, change) => {
        let opened = 0;
        const Cell = types
          .model({ id: types.identifier, opened: 0 })
          .actions((self) => ({
            afterCreate() {
              self.opened = ++opened;
            },
          }));
        const Block = types.model({
          id: types.identifier,
          rows: types.array(types.model({ cell: Cell })),
        });
        const store = types
          .model({ block: types.maybe(Block), tag: types.maybe(types.string) })
          .create({ block: { id: "a", rows: [{ cell: { id: "1" } }] } });
        // Creates the instances, as a view does.
        const stop = autorun(() =>
          store.block?.rows.map((row) => row.cell.opened),
        );
        const adapter = createMobxStateTreeAdapter(store);
        const notified = vi.fn();
        adapter.subscribe(notified);
        const { block } = getSnapshot(store);

        expect(() =>
          adapter.setState({
            block: change && { ...block, ...change },
            tag: 5,
          } as never),
        ).toThrow(/mobx-state-tree/);

        expect(notified).not.toHaveBeenCalled();
        stop();
      },
    );

    describe("when the next state holds the value MST rejected", () => {
      /** A string property's value that production applies, though it does not fit the type */
      const unchecked = mode === "production" ? 5 : "";

      it("keeps the nodes when a local change elsewhere retries it", () => {
        const { store, backend, stop } = setupTabs(
          types.model({ id: types.identifier }),
        );
        expect(() => backend.receive({ tabs: [], tag: 5, name: "" })).toThrow();
        const tab = store.tabs[0];

        store.rename("local");

        expect(store.tabs[0]).toBe(tab);
        const fixed = { tabs: [], tag: "ok", name: "" };
        backend.receive(fixed);
        expect(getSnapshot(store)).toEqual({ ...fixed, name: "local" });
        stop();
      });

      it("does not loop with a hook that loads data into the item", async () => {
        let loads = 0;
        const { backend, stop } = setupTabs(
          types
            .model({ id: types.identifier, load: 0 })
            .actions((self) => ({
              setLoad(load: number) {
                self.load = load;
              },
            }))
            .actions((self) => ({
              afterCreate() {
                const load = ++loads;
                if (load > 20) return;
                void Promise.resolve().then(() => {
                  if (isAlive(self)) self.setLoad(load);
                });
              },
            })),
        );
        await new Promise((resolve) => setTimeout(resolve));
        expect(loads).toBe(1);

        expect(() => backend.receive({ tabs: [], tag: 5, name: "" })).toThrow();
        await new Promise((resolve) => setTimeout(resolve));

        expect(loads).toBe(2);
        stop();
      });

      it("applies the state once the hook that made it throw no longer does", () => {
        let width: unknown = "unknown";
        const Box = types
          .model({ id: types.identifier, width: 0 })
          .actions((self) => ({
            beforeDestroy() {
              // MST throws for the type only in development.
              self.width = width as number;
              if (width === "unknown") throw new Error("from the hook");
            },
          }));
        const store = types
          .model({ box: types.maybe(Box), name: types.string })
          .create({ box: { id: "1" }, name: "" });
        const adapter = createMobxStateTreeAdapter(store);
        expect(store.box?.width).toBe(0);
        const state = { box: undefined, name: unchecked } as never;
        expect(() => adapter.setState(state)).toThrow();

        width = 5;
        adapter.setState(state);

        expect(getSnapshot(store)).toEqual(state);
      });

      it("applies `undefined` in place of the `null` it rejected", () => {
        const store = types
          .model({
            rows: types.array(types.maybe(types.string)),
            name: types.string,
          })
          .create({ name: "" });
        const adapter = createMobxStateTreeAdapter(store);
        expect(() =>
          adapter.setState({ rows: [null], name: unchecked } as never),
        ).toThrow();

        const state = { rows: [undefined], name: unchecked } as never;
        adapter.setState(state);

        expect(getSnapshot(store)).toEqual(state);
      });

      it("applies a map entry under another key once its map is a new one", () => {
        const store = types
          .model({
            box: types.maybe(
              types.model({
                byId: types.map(types.model({ id: types.identifier })),
              }),
            ),
          })
          .create({ box: {} });
        const adapter = createMobxStateTreeAdapter(store);
        const state = { box: { byId: { k: { id: "other" } } } };
        expect(() => adapter.setState(state)).toThrow(/their own identifier/);

        // MST checks the key only of an entry it adds to a map.
        adapter.setState({ box: undefined });
        adapter.setState(state);

        expect(getSnapshot(store)).toEqual(state);
      });

      /** A union, whose missing match throws in production too, as a wrong literal does not */
      const Kind = (kind: string) =>
        types.model({ kind: types.union(types.literal(kind)) });

      describe.each([
        ["no type", undefined],
        ["a type it does not fit", Kind("a")],
      ])("which a union dispatcher knows %s for", (_, fallback) => {
        const setup = () => {
          const kinds = new Map([["a", Kind("a")]]);
          const dispatcher = ({ kind }: { kind: string }) =>
            (kinds.get(kind) ?? fallback)!;
          const store = types
            .model({
              block: types.union({ dispatcher }, Kind("a")),
              name: types.string,
              tags: types.array(types.string),
            })
            .create({ block: { kind: "a" }, name: "" });
          const adapter = createMobxStateTreeAdapter(store);
          const state = {
            ...getSnapshot(store),
            block: { kind: "b" },
            name: unchecked,
          };
          return { kinds, store, adapter, state };
        };

        it("throws the same error for it again", () => {
          const { adapter, state } = setup();
          const errors: unknown[] = [];

          for (let i = 0; i < 2; i++)
            try {
              adapter.setState(state as never);
            } catch (error) {
              errors.push(String(error));
            }

          expect(errors).toHaveLength(2);
          expect(errors[1]).toBe(errors[0]);
        });

        it.each([{}, { tags: [unchecked, unchecked] }])(
          "applies it once the dispatcher knows one, with %j",
          (others) => {
            const { kinds, store, adapter, state } = setup();
            expect(() => adapter.setState(state as never)).toThrow();

            kinds.set("b", Kind("b"));
            adapter.setState({ ...state, ...others } as never);

            expect(getSnapshot(store)).toEqual({ ...state, ...others });
          },
        );
      });

      it("applies it once another key changes what it is converted to", () => {
        const store = types
          .model({
            unit: types.string,
            size: types.union(types.number, types.literal("auto")),
            name: types.string,
          })
          .preProcessSnapshot((snapshot) =>
            snapshot.unit === "text"
              ? { ...snapshot, size: Number(snapshot.size) }
              : snapshot,
          )
          .create({ unit: "px", size: 1, name: "" });
        const adapter = createMobxStateTreeAdapter(store);
        const state = { unit: "px", size: "20", name: unchecked };
        expect(() => adapter.setState(state as never)).toThrow();

        adapter.setState({ ...state, unit: "text" } as never);

        expect(getSnapshot(store)).toEqual({
          ...state,
          unit: "text",
          size: 20,
        });
      });

      it("applies it again after another state was applied", () => {
        const store = Root.create(initial);
        const adapter = createMobxStateTreeAdapter(store);
        const errors: unknown[] = [];
        const rejected = () => {
          try {
            adapter.setState(invalidTag as never);
          } catch (error) {
            errors.push(error);
          }
        };

        rejected();
        rejected();
        adapter.setState({ ...initial, tag: "ok" });
        rejected();

        expect(errors).toHaveLength(3);
        expect(errors[1]).toBe(errors[0]);
        expect(errors[2]).not.toBe(errors[0]);
      });
    });

    it("throws the apply's error when a hook makes the undoing throw", () => {
      const Fragile = Item.actions(() => ({
        beforeDestroy() {
          throw new Error("from the hook");
        },
      }));
      const store = types
        .model({ items: types.array(Fragile), tag: types.maybe(types.string) })
        .create({ items: [] });
      const adapter = createMobxStateTreeAdapter(store);
      const notified = vi.fn();
      adapter.subscribe(notified);

      expect(() =>
        adapter.setState({ items: [{ id: "1", v: "x" }], tag: 5 } as never),
      ).toThrow(/mobx-state-tree/);

      expect(notified).not.toHaveBeenCalled();
    });

    it("restores the node when the hooks of the state's items throw", () => {
      const Fragile = types.model({ id: types.identifier }).actions((self) => ({
        afterCreate() {
          if (self.id.startsWith("new")) throw new Error("from the hook");
        },
      }));
      const items = ["1", "2", "3", "4", "5"].map((id) => ({ id }));
      const store = types
        .model({ items: types.array(Fragile), tag: types.maybe(types.string) })
        .create({ items });
      const adapter = createMobxStateTreeAdapter(store);

      expect(() =>
        adapter.setState({
          items: items.map(({ id }) => ({ id: `new ${id}` })),
          tag: 5,
        } as never),
      ).toThrow(/mobx-state-tree/);

      expect(getSnapshot(store)).toEqual({ items });
    });

    it("restores a list of values that a snapshot processor converts", () => {
      const Percent = types.snapshotProcessor(types.number, {
        preProcessor: (ratio: number) => ratio * 100,
        postProcessor: (percent) => percent / 100,
      });
      const store = types
        .model({
          sizes: types.array(Percent),
          tag: types.maybe(types.string),
        })
        .create({ sizes: [1, 2] });
      const adapter = createMobxStateTreeAdapter(store);

      expect(() =>
        adapter.setState({ sizes: [2, 1], tag: 5 } as never),
      ).toThrow(/mobx-state-tree/);

      expect(getSnapshot(store)).toEqual({ sizes: [1, 2] });
      expect([...store.sizes]).toEqual([100, 200]);
    });

    it("creates no instance of an item the state leaves alone", () => {
      const created = vi.fn();
      const Hooked = types
        .model({ id: types.identifier })
        .actions(() => ({ afterCreate: created }));
      const store = types
        .model({
          a: types.string,
          items: types.array(Hooked),
          tag: types.maybe(types.string),
        })
        .create({ a: "old", items: [{ id: "1" }] });
      const adapter = createMobxStateTreeAdapter(store);

      expect(() =>
        adapter.setState({ ...getSnapshot(store), a: "new", tag: 5 } as never),
      ).toThrow(/mobx-state-tree/);

      expect(created).not.toHaveBeenCalled();
    });

    it("restores a reference that the state leaves pointing at nothing", () => {
      const initial = {
        items: [{ id: "1", v: "x" }],
        selected: "1",
        recent: ["1"],
        tag: "t",
      };
      const store = types
        .model({
          items: types.array(Item),
          selected: types.reference(Item),
          recent: types.array(types.reference(Item)),
          tag: types.maybe(types.string),
        })
        .create(initial);
      const adapter = createMobxStateTreeAdapter(store);

      expect(() =>
        adapter.setState({
          items: [],
          selected: "gone",
          recent: ["gone"],
          tag: 5,
        } as never),
      ).toThrow(/mobx-state-tree/);

      expect(getSnapshot(store)).toEqual(initial);
      expect(store.selected).toBe(store.items[0]);
    });
  },
);

describe("a node destroyed for one that MST fails to create", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
  });

  const Shape = types
    .model({ id: types.identifier, size: types.maybe(types.number) })
    .actions((self) => ({
      resize(size: number) {
        self.size = size;
      },
    }));
  const Circle = Shape.props({ kind: types.literal("circle") });
  const Square = Shape.props({ kind: types.literal("square") });
  const Shapes = types.map(
    types.union(
      {
        dispatcher: ({ kind }: { kind: string }) =>
          kind === "circle" ? Circle : Square,
      },
      Circle,
      Square,
    ),
  );
  const Board = types.model({ shapes: Shapes, current: Shape });
  const circle = { id: "1", kind: "circle" as const, size: 1 };
  const initial = { shapes: { 1: circle }, current: { id: "a", size: 1 } };

  it.each([
    [
      "an entry of a map",
      { ...initial, shapes: { 1: { ...circle, kind: "square", size: "big" } } },
    ],
    ["a model property", { ...initial, current: { id: "b", size: "big" } }],
  ])("is replaced by a live one when it was %s", (_, invalid) => {
    const store = Board.create(initial);
    const adapter = createMobxStateTreeAdapter(store);

    expect(() => adapter.setState(invalid as never)).toThrow(/mobx-state-tree/);

    expect(getSnapshot(store)).toEqual(initial);
    expect(isAlive(store.shapes.get("1")!)).toBe(true);
    expect(isAlive(store.current)).toBe(true);

    store.shapes.get("1")!.resize(2);
    store.current.resize(2);

    expect(getSnapshot(store)).toEqual({
      shapes: { 1: { ...circle, size: 2 } },
      current: { id: "a", size: 2 },
    });

    adapter.setState(initial);

    expect(getSnapshot(store)).toEqual(initial);
  });

  it("is replaced in a row whose snapshot the state moves to another row", () => {
    const rows = ["1", "2", "3"].map((id) => ({ shape: { id, size: 1 } }));
    const store = types
      .model({ rows: types.array(types.model({ shape: Shape })) })
      .create({ rows });
    store.rows.forEach((row) => row.shape.size);
    const adapter = createMobxStateTreeAdapter(store);
    const [first, second] = getSnapshot(store).rows;
    const moved = (size: unknown) =>
      ({ rows: [first, { shape: { id: "9", size } }, second] }) as never;

    expect(() => adapter.setState(moved("big"))).toThrow(/mobx-state-tree/);

    expect(getSnapshot(store)).toEqual({ rows });
    expect(store.rows.map((row) => isAlive(row.shape))).toEqual([
      true,
      true,
      true,
    ]);
    adapter.setState(moved(9));
    expect(getSnapshot(store)).toEqual(moved(9));
  });

  it("is replaced by one with the environment of the tree", () => {
    const seen: unknown[] = [];
    const store = types
      .model({
        current: Shape.actions((self) => ({
          afterCreate() {
            seen.push(getEnv(self).name);
          },
        })),
      })
      .create({ current: { id: "a", size: 1 } }, { name: "env" });
    const adapter = createMobxStateTreeAdapter(store);

    expect(() =>
      adapter.setState({ current: { id: "b", size: "big" } } as never),
    ).toThrow(/mobx-state-tree/);

    expect(isAlive(store.current)).toBe(true);
    expect(new Set(seen)).toEqual(new Set(["env"]));
  });
});
