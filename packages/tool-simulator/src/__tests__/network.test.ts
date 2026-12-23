import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import type {
  PersistableDoc,
  StoreAdapter,
  TextPolicy,
} from "@homeostate/core";
import { createMemoryBackend } from "@homeostate/core/testing";
import { createYjsBackend, createYjsPersistable } from "@homeostate/crdt-yjs";
import { createZustandAdapter } from "@homeostate/store-zustand";
import {
  ConvergenceError,
  createNetwork,
  LostKeyError,
  runRandomized,
  type Network,
  type NetworkOptions,
  type PeerSetup,
} from "../index";
import {
  backends,
  createStandIn,
  standInPeer,
  todoPeer,
  type TodoState,
} from "./helpers";

let network: Network | undefined;

afterEach(() => {
  network?.destroy();
  network = undefined;
});

const createTodoNetwork = (
  docs: (typeof backends)[number][1],
  count: number,
  options: NetworkOptions,
) => {
  network = createNetwork(options);
  const peers = Array.from({ length: count }, (_, index) =>
    todoPeer(docs, index),
  );
  for (const { setup } of peers) network.addPeer(setup);
  return { network, stores: peers.map(({ store }) => store) };
};

describe.each(backends)("%s peers", (_name, docs) => {
  it("converge after concurrent edits", async () => {
    const { network, stores } = createTodoNetwork(docs, 3, {
      seed: 1,
      latency: [1, 20],
    });
    await network.settle();

    stores[0].setState({ title: "groceries" });
    stores[1].setState({ todos: [{ title: "milk", done: false }] });
    stores[2].setState({ meta: { color: "red" } });
    await network.settle();

    network.expectConverged();
    expect(stores[2].getState()).toMatchObject({
      title: "groceries",
      todos: [{ title: "milk", done: false }],
      meta: { color: "red" },
    });
  });

  it("stay apart while partitioned and converge once healed", async () => {
    const { network, stores } = createTodoNetwork(docs, 3, {
      seed: 2,
      latency: 5,
    });
    await network.settle();
    const [a, b, c] = network.peers;

    network.partition([a], [b, c]);
    stores[0].setState({ meta: { side: "a" } });
    stores[1].setState({ todos: [{ title: "bread", done: true }] });
    await network.settle();

    expect(stores[2].getState().todos).toEqual([
      { title: "bread", done: true },
    ]);
    expect(stores[0].getState().todos).toEqual([]);
    expect(() => network.expectConverged()).toThrow(ConvergenceError);

    network.heal();
    await network.settle();
    network.expectConverged();
    expect(stores[0].getState()).toMatchObject({
      todos: [{ title: "bread", done: true }],
      meta: { side: "a" },
    });
  });

  it("hand a peer that joins late the state of the room", async () => {
    const { network, stores } = createTodoNetwork(docs, 2, {
      seed: 3,
      latency: [1, 10],
    });
    await network.settle();
    stores[0].setState({ todos: [{ title: "milk", done: false }] });
    await network.settle();

    // Connect once the room's state has arrived, as an app waiting for its provider would.
    const late = todoPeer(docs, 2, { connect: false });
    const peer = network.addPeer(late.setup);
    await network.settle();
    peer.engine.connect();
    await network.settle();

    network.expectConverged();
    expect(late.store.getState().todos).toEqual([
      { title: "milk", done: false },
    ]);
  });

  it.each([
    [0, 1],
    [1, 0],
  ])(
    "keep the room for a joiner that connects once it has arrived (room %i, joiner %i)",
    async (roomIndex, joinerIndex) => {
      network = createNetwork({ seed: 5, latency: [1, 10] });
      const room = todoPeer(docs, roomIndex);
      network.addPeer(room.setup);
      await network.settle();
      room.store.setState({ title: "groceries" });
      await network.settle();

      const joiner = todoPeer(docs, joinerIndex, { connect: false });
      joiner.store.setState({ extra: "mine" } as Partial<TodoState>);
      const peer = network.addPeer(joiner.setup);
      await network.settle();

      // Its key only the store holds is not written yet, so the room has not converged.
      expect(() => network?.expectConverged()).toThrow(ConvergenceError);

      peer.engine.connect();
      await network.settle();

      network.expectConverged();
      for (const peer of [room, joiner])
        expect(peer.store.getState()).toMatchObject({
          title: "groceries",
          extra: "mine",
        });
    },
  );

  it("catch up on dropped updates when they reconnect", async () => {
    const dropping = createNetwork({ seed: 4, dropRate: 1 });
    network = dropping;
    const first = todoPeer(docs, 0);
    const second = todoPeer(docs, 1, { connect: false });
    dropping.addPeer(first.setup);
    dropping.addPeer(second.setup);
    // Connected before the first peer's state arrives, the second would seed a title of its
    // own: the merge keeps one of the two, and edits to the other are lost. Only updates are
    // dropped, never the documents exchanged on linking, so that state does arrive.
    await dropping.settle();
    dropping.peers[1].engine.connect();

    first.store.setState({ title: "lost" });
    await dropping.settle();
    expect(dropping.stats().dropped).toBeGreaterThan(0);
    expect(() => dropping.expectConverged()).toThrow(ConvergenceError);

    dropping.heal();
    await dropping.settle();
    dropping.expectConverged();
    expect(second.store.getState().title).toBe("lost");
  });

  it("lose what is on its way when their link is cut", async () => {
    const { network, stores } = createTodoNetwork(docs, 2, {
      seed: 5,
      latency: 10,
    });
    await network.settle();
    const [a, b] = network.peers;

    stores[0].setState({ title: "cut" });
    network.disconnect(a, b);
    await network.settle();
    expect(network.stats().cut).toBeGreaterThan(0);
    expect(stores[1].getState().title).toBe("");

    network.connect(a, b);
    await network.settle();
    network.expectConverged();
  });

  it("converge with messages overtaking each other", async () => {
    const { network, stores } = createTodoNetwork(docs, 3, {
      seed: 6,
      latency: [1, 40],
      reorder: true,
    });
    await network.settle();

    for (let step = 0; step < 30; step++) {
      const store = stores[step % 3];
      const { todos } = store.getState();
      if (step % 4 === 3 && todos.length > 0)
        store.setState({
          todos: todos.map((todo, i) =>
            i === 0 ? { ...todo, done: !todo.done } : todo,
          ),
        });
      else
        store.setState({
          todos: [...todos, { title: `todo ${step}`, done: false }],
        });
      await network.advance(3);
    }
    await network.settle();

    network.expectConverged();
  });

  describe("values JSON cannot hold", () => {
    /** Two peers on plain records, with the errors their engines report and peer 0's writes. */
    const createPeers = async () => {
      network = createNetwork({ seed: 3, checkLostKeys: false });
      const errors: unknown[] = [];
      let writes = 0;
      const stores = [0, 1].map((index) => {
        const store = createStore<Record<string, unknown>>(() => ({}));
        const { backend, doc } = docs(index);
        network!.addPeer({
          adapter: createZustandAdapter(store),
          backend: {
            ...backend,
            write: (next, previous) => {
              if (index === 0) writes++;
              backend.write(next, previous);
            },
          },
          doc,
          config: { onError: (error) => errors.push(error) },
        });
        return store;
      });
      await network.settle();
      return { network, stores, errors, writes: () => writes };
    };

    const values: [string, unknown, unknown][] = [
      ["a Date", new Date(0), "1970-01-01T00:00:00.000Z"],
      ["an invalid Date", new Date(NaN), null],
      ["a Map", new Map([["a", 1]]), {}],
      ["a Set", new Set([1]), {}],
      ["an object with toJSON", { toJSON: () => "X", a: 1 }, "X"],
      ["an object holding a symbol", { s: Symbol("x"), a: 1 }, { a: 1 }],
    ];

    it.each(values)(
      "sync %s as JSON.stringify stores it",
      async (_, value, expected) => {
        const { network, stores, errors } = await createPeers();

        stores[0].setState({ v: value });
        await network.settle();

        expect(stores[1].getState().v).toStrictEqual(expected);
        expect(errors).toEqual([]);
        expect(network.differences()).toEqual([]);
      },
    );

    it("sync them inside an array, with null for a symbol", async () => {
      const { network, stores, errors } = await createPeers();

      stores[0].setState({
        v: [...values.map(([, value]) => value), Symbol("x")],
      });
      await network.settle();

      expect(stores[1].getState().v).toStrictEqual([
        ...values.map(([, , expected]) => expected),
        null,
      ]);
      expect(errors).toEqual([]);
      expect(network.differences()).toEqual([]);
    });

    it("sync a Date that replaces another", async () => {
      const { network, stores, errors } = await createPeers();
      stores[0].setState({ v: new Date(0) });
      await network.settle();

      stores[0].setState({ v: new Date(5) });
      await network.settle();

      expect(stores[1].getState().v).toBe("1970-01-01T00:00:00.005Z");
      expect(errors).toEqual([]);
      expect(network.differences()).toEqual([]);
    });

    it("write a Date once, and take its ISO string on the next remote change", async () => {
      const { network, stores, errors, writes } = await createPeers();

      stores[0].setState({ v: new Date(0) });
      await network.settle();
      stores[1].setState({ other: 1 });
      await network.settle();

      expect(writes()).toBe(1);
      expect(stores[0].getState()).toEqual({
        v: "1970-01-01T00:00:00.000Z",
        other: 1,
      });
      expect(errors).toEqual([]);
      expect(network.differences()).toEqual([]);
    });
  });

  describe("strings with a lone surrogate", () => {
    // An emoji cut in half, as `slice` by UTF-16 length leaves it.
    const cut = "hi 🙂🙂".slice(0, 4);
    const replaced = "hi �";

    const isWellFormed = (value: string): boolean =>
      (value as unknown as { isWellFormed: () => boolean }).isWellFormed();

    /** Every string and record key in `value`, at any depth. */
    const stringsIn = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : value !== null && typeof value === "object"
          ? Object.entries(value).flatMap(([key, item]) => [
              ...(Array.isArray(value) ? [] : [key]),
              ...stringsIn(item),
            ])
          : [];

    const createPeers = async (text?: TextPolicy) => {
      network = createNetwork({ seed: 4 });
      const errors: unknown[] = [];
      const stores = [0, 1].map((index) => {
        const store = createStore<Record<string, unknown>>(() => ({}));
        network!.addPeer({
          adapter: createZustandAdapter(store),
          ...docs(index, text),
          config: { onError: (error) => errors.push(error) },
        });
        return store;
      });
      await network.settle();
      return { network, stores, errors };
    };

    it.each([
      ["no text", undefined],
      ["text everywhere", () => true],
    ] as [string, TextPolicy | undefined][])(
      "sync it as U+FFFD to every store and document, with %s",
      async (_, text) => {
        const { network, stores, errors } = await createPeers(text);

        stores[0].setState({ name: cut, m: { [cut]: 1 }, list: [cut] });
        await network.settle();

        network.expectConverged();
        const expected = {
          name: replaced,
          m: { [replaced]: 1 },
          list: [replaced],
        };
        for (const peer of network.peers) {
          expect(peer.syncedState()).toEqual(expected);
          expect(peer.backend.read()).toEqual(expected);
          for (const string of [
            ...stringsIn(peer.syncedState()),
            ...stringsIn(peer.backend.read()),
          ])
            expect(isWellFormed(string)).toBe(true);
          expect(peer.engine.getStatus().failure).toBeNull();
        }
        expect(stores[0].getState().name).toBe(replaced);
        expect(errors).toEqual([]);
      },
    );

    it("sync a supplementary character unchanged", async () => {
      const { network, stores } = await createPeers();

      stores[0].setState({ name: "hi 🙂", m: { "🙂": 1 } });
      await network.settle();

      network.expectConverged();
      expect(stores[1].getState()).toEqual({ name: "hi 🙂", m: { "🙂": 1 } });
    });

    it("keep both peers' edits to a text that held it", async () => {
      const { network, stores } = await createPeers(() => true);
      stores[0].setState({ name: cut });
      await network.settle();

      stores[0].setState((state) => ({ name: `${state.name as string}!` }));
      stores[1].setState((state) => ({ name: `oh ${state.name as string}` }));
      await network.settle();

      network.expectConverged();
      expect(stores[0].getState().name).toBe(`oh ${replaced}!`);
    });
  });
});

/** A document that records what reaches it, for testing the network on its own. */
const createRecordingDoc = () => {
  const listeners = new Set<(update: Uint8Array) => void>();
  const received: number[] = [];
  const doc: PersistableDoc & { send: (value: number) => void } = {
    encode: () => new Uint8Array(),
    apply: (update) => {
      if (update.length > 0) received.push(update[0]);
    },
    subscribe: (onUpdate) => {
      listeners.add(onUpdate);
      return () => {
        listeners.delete(onUpdate);
      };
    },
    send: (value) =>
      listeners.forEach((listener) => listener(new Uint8Array([value]))),
  };
  return { doc, received };
};

const emptyAdapter = (): StoreAdapter<object> => ({
  getState: () => ({}),
  setState: () => {},
  subscribe: () => () => {},
});

const addRecordingPeer = (network: Network) => {
  const recording = createRecordingDoc();
  network.addPeer({
    adapter: emptyAdapter(),
    backend: createMemoryBackend(),
    doc: recording.doc,
  });
  return recording;
};

describe.each(backends)("%s peers that sync different keys", (_name, docs) => {
  type Config = PeerSetup<TodoState>["config"];
  const localTitle: [string, Config][] = [
    ["omit", { omit: ["title"] }],
    ["keys", { keys: ["todos", "meta"] }],
    ["filter", { filter: (key) => key !== "title" }],
  ];

  /** A newer peer that syncs every key and an older one that keeps `title` local. */
  const addNewerAndOlder = async (config: Config, olderFirst = false) => {
    network = createNetwork({ seed: 1 });
    const newer = todoPeer(docs, olderFirst ? 1 : 0);
    const older = todoPeer(docs, olderFirst ? 0 : 1, { config });
    for (const { setup } of olderFirst ? [older, newer] : [newer, older])
      network.addPeer(setup);
    await network.settle();
    return { network, newer, older };
  };

  it.each(localTitle)(
    "converge when the older peer keeps a key local with %s",
    async (_option, config) => {
      for (const olderFirst of [false, true]) {
        const { network, newer, older } = await addNewerAndOlder(
          config,
          olderFirst,
        );

        newer.store.setState({ title: "shared title" });
        newer.store.setState({ todos: [{ title: "milk", done: false }] });
        older.store.setState((s) => ({
          todos: [...s.todos, { title: "bread", done: false }],
        }));
        await network.settle();

        expect(network.differences()).toEqual([]);
        network.expectConverged();
        expect(older.store.getState().title).toBe("");
        for (const peer of network.peers)
          expect(peer.backend.read()).toHaveProperty("title", "shared title");
        network.destroy();
      }
    },
  );

  it("converge in a randomized run with one peer keeping a key local", async () => {
    await runRandomized({
      seed: 3,
      peers: 3,
      steps: 50,
      createPeer: (index) =>
        todoPeer(
          docs,
          index,
          index === 2 ? { config: { omit: ["title"] } } : {},
        ).setup,
    });
  });

  it("report a peer whose store lacks a key it syncs and its document holds", async () => {
    network = createNetwork({ seed: 2 });
    network.addPeer(todoPeer(docs, 0).setup);
    // Like a MobX class that does not declare `meta`, standing in for an older app version.
    const { setup } = todoPeer(docs, 1);
    const withoutMeta = (state: TodoState): TodoState => {
      const rest: Partial<TodoState> = { ...state };
      delete rest.meta;
      return rest as TodoState;
    };
    network.addPeer({
      ...setup,
      adapter: {
        getState: () => withoutMeta(setup.adapter.getState()),
        setState: (state) => setup.adapter.setState(withoutMeta(state)),
        subscribe: (listener) => setup.adapter.subscribe(listener),
      },
    });
    await network.settle();

    expect(network.differences()).toEqual([
      "peer-1's store differs from its document at meta: missing vs {}",
      "peer-1's store differs from peer-0's at meta: missing vs {}",
    ]);
  });

  it("report two peers that sync a key and hold different values", async () => {
    const { network, newer, older } = await addNewerAndOlder({
      omit: ["meta"],
    });
    network.isolate(network.peers[0]);
    newer.store.setState({ title: "newer" });
    older.store.setState({ title: "older" });
    await network.settle();

    expect(network.differences()).toEqual([
      `peer-1's document differs from peer-0's at title: "older" vs "newer"`,
      `peer-1's store differs from peer-0's at title: "older" vs "newer"`,
    ]);
  });

  it("report documents that differ on a key no peer syncs", async () => {
    network = createNetwork({ seed: 4 });
    for (const index of [0, 1])
      network.addPeer(
        todoPeer(docs, index, { config: { omit: ["title"] } }).setup,
      );
    await network.settle();
    const [first] = network.peers;
    network.isolate(first);
    first.backend.write({ ...first.backend.read(), title: "only here" });
    await network.settle();

    expect(network.differences()).toEqual([
      `peer-1's document differs from peer-0's at title: missing vs "only here"`,
    ]);
  });

  it("leave out a room key a peer's store holds as an action", async () => {
    const { network, newer } = await addNewerAndOlder({});
    // The older peer's store holds `title` as an action, so its engine keeps the room's value.
    const older = network.peers[1];
    older.adapter.setState({ ...older.adapter.getState(), title: () => {} });
    await network.settle();
    newer.store.setState({ title: "shared title" });
    await network.settle();

    network.expectConverged();
    expect(older.backend.read()).toHaveProperty("title", "shared title");
  });
});

/** A peer whose document records what it is handed, and emits and encodes what a test gives it. */
const bytePeer = (encoded: Uint8Array = new Uint8Array()) => {
  const received: number[][] = [];
  let emit: (update: Uint8Array) => void = () => {};
  const setup: PeerSetup = {
    adapter: createZustandAdapter(createStore(() => ({}))),
    backend: createMemoryBackend(),
    doc: {
      encode: () => encoded,
      apply: (update) => {
        received.push([...update]);
      },
      subscribe: (onUpdate) => {
        emit = onUpdate;
        return () => {};
      },
    },
  };
  return {
    setup,
    received,
    emit: (update: Uint8Array) => emit(update),
  };
};

describe("createNetwork", () => {
  // `Buffer.slice()` returns a view, so the network copies with `new Uint8Array()`.
  it.each([
    ["a whole Buffer", () => Buffer.from([7])],
    ["a Buffer subarray", () => Buffer.from([1, 7, 2]).subarray(1, 2)],
  ])("delivers %s as it was emitted", async (_name, view) => {
    network = createNetwork({ latency: 10, seed: 1 });
    const [from, to] = [bytePeer(), bytePeer()];
    network.addPeer(from.setup);
    network.addPeer(to.setup);
    await network.settle();
    to.received.length = 0;

    const update = view();
    from.emit(update);
    update.fill(9);
    await network.settle();

    expect(to.received).toEqual([[7]]);
  });

  it("delivers an encode() array as it was returned on linking", async () => {
    network = createNetwork({ latency: 10, seed: 1 });
    const scratch = new Uint8Array([7]);
    const to = bytePeer();
    network.addPeer(bytePeer(scratch).setup);
    network.addPeer(to.setup);
    scratch.fill(9);
    await network.settle();

    expect(to.received).toEqual([[7]]);
  });

  it("holds each message for its latency", async () => {
    network = createNetwork({ latency: 10 });
    const a = addRecordingPeer(network);
    const b = addRecordingPeer(network);
    await network.settle();

    a.doc.send(1);
    await network.advance(9);
    expect(b.received).toEqual([]);
    await network.advance(1);
    expect(b.received).toEqual([1]);
  });

  it("keeps each link in order unless reorder is set", async () => {
    const arrivals = async (reorder: boolean) => {
      const network = createNetwork({ seed: 7, latency: [1, 100], reorder });
      const a = addRecordingPeer(network);
      const b = addRecordingPeer(network);
      for (let value = 0; value < 20; value++) a.doc.send(value);
      await network.settle();
      network.destroy();
      return b.received;
    };
    const sent = Array.from({ length: 20 }, (_, value) => value);

    expect(await arrivals(false)).toEqual(sent);
    const reordered = await arrivals(true);
    expect(reordered).not.toEqual(sent);
    expect([...reordered].sort((x, y) => x - y)).toEqual(sent);
  });

  it("replays the same run for the same seed", async () => {
    const arrivals = async () => {
      const network = createNetwork({
        seed: 8,
        latency: [1, 100],
        reorder: true,
        dropRate: 0.3,
      });
      const a = addRecordingPeer(network);
      const b = addRecordingPeer(network);
      for (let value = 0; value < 20; value++) a.doc.send(value);
      await network.settle();
      network.destroy();
      return b.received;
    };

    expect(await arrivals()).toEqual(await arrivals());
  });

  it("gives up on a network that never quiets", async () => {
    network = createNetwork({ maxDeliveries: 50 });
    // Each peer answers every message with one of its own.
    for (let i = 0; i < 2; i++) {
      const recording = createRecordingDoc();
      network.addPeer({
        adapter: emptyAdapter(),
        backend: createMemoryBackend(),
        doc: {
          ...recording.doc,
          apply: (update) => recording.doc.send(update[0] ?? 0),
        },
      });
    }

    await expect(network.settle()).rejects.toThrow(
      "The network did not settle after 50 deliveries",
    );
  });

  it("says where peers differ", async () => {
    const [, yjs] = backends[0];
    const { network, stores } = createTodoNetwork(yjs, 2, { seed: 9 });
    await network.settle();
    network.isolate(network.peers[0]);
    stores[0].setState({ title: "hello" });
    await network.settle();

    let error: unknown;
    try {
      network.expectConverged();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ConvergenceError);
    expect((error as ConvergenceError).message).toBe(
      [
        "2 peers did not converge (seed 9):",
        `- peer-1's document differs from peer-0's at title: "" vs "hello"`,
        `- peer-1's store differs from peer-0's at title: "" vs "hello"`,
      ].join("\n"),
    );
    expect((error as ConvergenceError).seed).toBe(9);
  });

  it("says how many updates were dropped since the last heal", async () => {
    const [, yjs] = backends[0];
    network = createNetwork({ seed: 10, dropRate: 1 });
    const first = todoPeer(yjs, 0);
    const second = todoPeer(yjs, 1, { connect: false });
    network.addPeer(first.setup);
    network.addPeer(second.setup);
    await network.settle();
    network.peers[1].engine.connect();
    const differences = (left: string, right: string) => [
      "2 peers did not converge (seed 10):",
      `- peer-1's document differs from peer-0's at title: "${left}" vs "${right}"`,
      `- peer-1's store differs from peer-0's at title: "${left}" vs "${right}"`,
    ];

    first.store.setState({ title: "dropped" });
    await network.settle();
    expect(() => network?.expectConverged()).toThrow(
      [
        ...differences("", "dropped"),
        "1 update was dropped: heal() and settle() until stats().dropped stops growing.",
      ].join("\n"),
    );

    network.heal();
    await network.settle();
    network.expectConverged();
    first.store.setState({ title: "again" });
    first.store.setState({ title: "and again" });
    await network.settle();
    expect(() => network?.expectConverged()).toThrow(
      [
        ...differences("dropped", "and again"),
        "2 updates were dropped since the last heal(): heal() and settle() until stats().dropped stops growing.",
      ].join("\n"),
    );
  });

  it("says how many messages are still on their way", async () => {
    const [, yjs] = backends[0];
    const { network, stores } = createTodoNetwork(yjs, 2, {
      seed: 12,
      latency: 10,
    });
    await network.settle();

    stores[0].setState({ title: "on its way" });
    expect(() => network.expectConverged()).toThrow(
      [
        "2 peers did not converge (seed 12):",
        `- peer-1's document differs from peer-0's at title: "" vs "on its way"`,
        `- peer-1's store differs from peer-0's at title: "" vs "on its way"`,
        "1 message is still on its way: settle() delivers it.",
      ].join("\n"),
    );
  });

  it("leaves the keys a peer's config omits out of what converges", async () => {
    const [, yjs] = backends[0];
    network = createNetwork({ seed: 11 });
    const peers = [0, 1].map((index) =>
      todoPeer(yjs, index, { config: { omit: ["title"] } }),
    );
    for (const { setup } of peers) network.addPeer(setup);
    await network.settle();

    peers[0].store.setState({ title: "mine" });
    peers[1].store.setState({ todos: [{ title: "milk", done: false }] });
    await network.settle();

    network.expectConverged();
    expect(peers[0].store.getState()).toMatchObject({
      title: "mine",
      todos: [{ title: "milk", done: false }],
    });
    expect(peers[1].store.getState().title).toBe("");
  });

  it("waits for stores that notify asynchronously", async () => {
    const [, yjs] = backends[0];
    network = createNetwork({ seed: 10 });
    const stores = [0, 1].map((index) => {
      const { store, setup } = todoPeer(yjs, index);
      const adapter: StoreAdapter<TodoState> = {
        getState: () => setup.adapter.getState(),
        setState: (state) => setup.adapter.setState(state),
        subscribe: (listener) =>
          store.subscribe(() => {
            setTimeout(listener, 0);
          }),
      };
      network?.addPeer({ ...setup, adapter });
      return store;
    });
    await network.settle();

    stores[0].setState({ title: "later" });
    await network.settle();

    network.expectConverged();
    expect(stores[1].getState().title).toBe("later");
  });
});

describe("the lost key check", () => {
  /** Two stand-in peers, settled, whose first sends its next update early. */
  const createEarlyUpdate = async (options: NetworkOptions = {}) => {
    network = createNetwork({ seed: 15, latency: 10, ...options });
    const [first, second] = [0, 1].map((index) => standInPeer(index));
    network.addPeer(first.setup);
    network.addPeer(second.setup);
    await network.settle();

    // The second update reaches peer-1 first, so its document drops the title until the
    // first one arrives.
    first.doc.holdBack();
    first.store.setState({ title: "draft" });
    first.store.setState({ title: "final" });
    return { network, first, second };
  };

  it("rejects when a peer's store and document lose a synced key", async () => {
    const { network } = await createEarlyUpdate();

    const error: unknown = await network.settle().catch((caught) => caught);

    expect(error).toBeInstanceOf(LostKeyError);
    expect(error).toMatchObject({
      seed: 15,
      peer: "peer-1",
      key: "title",
      at: 20,
      message:
        "peer-1 lost the synced key title at 20 ms (seed 15), on an update from peer-0: its store and document both lack it, and no peer deleted it.",
    });
  });

  it("lets the peer lose the key until the update arrives with checkLostKeys: false", async () => {
    const { network, first, second } = await createEarlyUpdate({
      checkLostKeys: false,
    });

    await network.settle();
    expect(second.store.getState()).not.toHaveProperty("title");

    first.doc.release();
    await network.settle();
    network.expectConverged();
    expect(second.store.getState().title).toBe("final");
  });

  it("leaves out a peer whose engine is disconnected, as its store keeps the key", async () => {
    const { network, second } = await createEarlyUpdate();
    const peer = network.peers[1];
    peer.engine.disconnect();

    await network.settle();

    expect(peer.backend.read()).not.toHaveProperty("title");
    expect(second.store.getState().title).toBe("");
  });

  it("leaves out a key an undo deletes on a Yjs document that has a gap", async () => {
    network = createNetwork({ seed: 19, latency: 10 });
    const peers = [0, 1, 2].map((index) => {
      const doc = new Y.Doc();
      doc.clientID = index + 1;
      const backend = createYjsBackend(doc, "shared");
      const persistable = holdable(createYjsPersistable(doc));
      const peer = todoPeer(() => ({ backend, doc: persistable }), index, {
        documentKeys: () => doc.getMap("shared").keys(),
      });
      network?.addPeer(peer.setup);
      return { ...peer, backend, persistable };
    });
    await network.settle();
    const [writer, undoer] = peers;
    const undoManager = new Y.UndoManager(undoer.backend.map, {
      trackedOrigins: new Set([undoer.backend.origin]),
    });
    undoer.store.setState({ extra: "mine" } as Partial<TodoState>);
    await network.settle();

    // The second update reaches the undoer first, so its backend shows the state before the gap.
    writer.persistable.holdBack();
    writer.store.setState({ title: "draft" });
    writer.store.setState({ title: "final" });
    await network.advance(10);
    undoManager.undo();
    await network.settle();

    writer.persistable.release();
    await network.settle();
    network.expectConverged();
    for (const { store } of peers)
      expect(store.getState()).not.toHaveProperty("extra");
  });
});

/** `doc`, able to keep its next update from the network until `release()`. */
const holdable = (doc: PersistableDoc) => {
  const listeners = new Set<(update: Uint8Array) => void>();
  let holding = false;
  let held: Uint8Array | undefined;
  doc.subscribe((update) => {
    if (holding) {
      holding = false;
      held = update;
    } else listeners.forEach((listener) => listener(update));
  });
  return {
    ...doc,
    subscribe: (onUpdate: (update: Uint8Array) => void) => {
      listeners.add(onUpdate);
      return () => {
        listeners.delete(onUpdate);
      };
    },
    holdBack: () => {
      holding = true;
    },
    release: () => {
      const update = held;
      held = undefined;
      if (update) listeners.forEach((listener) => listener(update));
    },
  };
};

describe.each([["a stand-in", createStandIn] as const, ...backends])(
  "the lost key check on %s",
  (_name, docs) => {
    it("leaves out a top-level key a peer deleted, on its way to the others", async () => {
      const { network, stores } = createTodoNetwork(docs, 3, {
        seed: 16,
        latency: [1, 20],
      });
      await network.settle();

      const state: Partial<TodoState> = { ...stores[0].getState() };
      delete state.meta;
      stores[0].setState(state as TodoState, true);
      await network.settle();

      network.expectConverged();
      expect(stores[2].getState()).not.toHaveProperty("meta");
    });

    it("leaves out a key a peer's filter rejects, as its store keeps its own", async () => {
      network = createNetwork({ seed: 17, latency: 5 });
      const writer = todoPeer(docs, 0);
      network.addPeer(writer.setup);
      await network.settle();
      // Without a seed, as the reader's own root would compete with the room's on Automerge.
      const reader = todoPeer(docs, 1, {
        config: { filter: (key) => key !== "title", seed: false },
      });
      const peer = network.addPeer(reader.setup);
      await network.settle();

      writer.store.setState({ title: "secret" });
      await network.settle();

      expect(reader.store.getState()).toHaveProperty("title", "");
      expect(peer.backend.read()).toHaveProperty("title", "secret");
    });

    it("leaves out a key the store had before joining but its document never held", async () => {
      network = createNetwork({ seed: 18, latency: 5 });
      const room = todoPeer(docs, 0);
      network.addPeer(room.setup);
      await network.settle();

      const joiner = todoPeer(docs, 1, { config: { seed: false } });
      joiner.store.setState({ extra: "mine" } as Partial<TodoState>);
      network.addPeer(joiner.setup);
      await network.settle();

      expect(joiner.store.getState()).not.toHaveProperty("extra");
    });
  },
);
