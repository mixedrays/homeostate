import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autorun, runInAction } from "mobx";
import { getSnapshot, isAlive, onSnapshot, types } from "mobx-state-tree";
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

    it("does not loop when two rooms one node syncs with both hold one", () => {
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const store = Root.create(initial);
      const { items, ...fields } = initial;
      const fieldsRoom = createMemoryBackend(fields);
      const itemsRoom = createMemoryBackend({ items });
      syncStateTree(store, { backend: fieldsRoom, omit: ["items"] });
      syncStateTree(store, { backend: itemsRoom, keys: ["items"] });
      expect(() =>
        fieldsRoom.receive({ a: "new", tag: 5, b: "new" }),
      ).toThrow();
      expect(() => itemsRoom.receive({ items: invalidItem.items })).toThrow();

      store.setB("local");

      expect(consoleError.mock.calls.map(([message]) => message)).toEqual([
        expect.stringContaining("[homeostate]"),
      ]);
    });

    it("undoes what the hooks of a node created again change", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let opened = 0;
      const Tab = types
        .model({ id: types.identifier, opened: 0 })
        .actions((self) => ({
          afterCreate() {
            self.opened = ++opened;
          },
        }));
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
      const stop = autorun(() => store.tabs.map((tab) => tab.opened));
      const backend = createMemoryBackend();
      const adapter = createMobxStateTreeAdapter(store);
      const setState = vi.spyOn(adapter, "setState");
      createSyncEngine({ backend, adapter }).connect();
      const tabs = [{ id: "1", opened: 1 }];

      expect(() => backend.receive({ tabs: [], tag: 5, name: "" })).toThrow();

      expect(getSnapshot(store)).toEqual({ tabs, name: "" });
      setState.mockClear();
      store.rename("local");
      expect(getSnapshot(store)).toEqual({ tabs, name: "local" });
      expect(setState).toHaveBeenCalledTimes(1);
      stop();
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
    vi.stubEnv("NODE_ENV", "production");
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
});
