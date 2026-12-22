import { afterAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import { createYjsBackend, createYjsPersistable } from "@homeostate/crdt-yjs";
import { createZustandAdapter } from "@homeostate/store-zustand";
import {
  createNetwork,
  createRandom,
  LostKeyError,
  randomEdit,
  randomKeyEdit,
  randomMove,
  runRandomized,
  type PeerSetup,
  type RandomAction,
} from "../index";
import { firstDifference, formatPath } from "../compare";
import {
  backends,
  createStandIn,
  textPolicies,
  todoPeer,
  withText,
  type TodoState,
} from "./helpers";

type CountedState = { items: number[] } & Record<string, unknown>;

/** A store whose subscriber keeps `seen_p<index>`, a key no other peer writes, at the item count. */
const countingPeer = (
  docs: (typeof backends)[number][1],
  index: number,
): PeerSetup<CountedState> => {
  const own = `seen_p${index}`;
  const store = createStore<CountedState>(() => ({
    items: [],
    seen_p0: 0,
    seen_p1: 0,
    seen_p2: 0,
  }));
  store.subscribe((state) => {
    if (state[own] !== state.items.length)
      store.setState({ [own]: state.items.length });
  });
  return { adapter: createZustandAdapter(store), ...docs(index) };
};

const addItem: RandomAction<CountedState> = (peer, random) => {
  const state = peer.adapter.getState();
  peer.adapter.setState({
    ...state,
    items: [...state.items, random.int(100)],
  });
};

describe.each(backends)("randomized runs on %s", (_name, docs) => {
  it.each(textPolicies)(
    "converge with latency, reordering and drops, with %s",
    async (_policy, text) => {
      await runRandomized({
        seed: 11,
        peers: 3,
        steps: 150,
        createPeer: (index) => todoPeer(withText(docs, text), index).setup,
        network: { latency: [0, 20], reorder: true, dropRate: 0.1 },
      });
    },
  );

  it("converge when a store writes in answer to the final heal and drops are frequent", async () => {
    // Applying the documents the heal exchanges makes each store update its count, and those
    // updates can be dropped too; one heal would leave the peers apart.
    await runRandomized<CountedState>({
      seed: 1,
      peers: 3,
      steps: 60,
      actions: [addItem],
      linkChangeRate: 0,
      network: { latency: [0, 20], dropRate: 0.3 },
      createPeer: (index) => countingPeer(docs, index),
    });
  });
});

describe("runRandomized", () => {
  const [, yjs] = backends[0];

  it("names the seed of a run whose peers do not converge", async () => {
    // Peer 1 never connects its engine, so its store never follows its document.
    const run = runRandomized({
      seed: 12,
      steps: 40,
      createPeer: (index) =>
        todoPeer(yjs, index, { connect: index !== 1 }).setup,
    });

    await expect(run).rejects.toThrow(
      /^Randomized run failed after 40 steps; pass `seed: 12` to replay it\.\n3 peers did not converge \(seed 12\):\n- peer-1's store differs from peer-0's/,
    );
  });

  it("says when updates were still being dropped after the last round of healing", async () => {
    // Each peer keeps its own count one above the other's: every count a peer receives makes it
    // write a new one, until an update is dropped, and every heal brings that update back.
    const leapfrog = (index: number): PeerSetup<Record<string, number>> => {
      const [own, other] = index === 0 ? ["n0", "n1"] : ["n1", "n0"];
      const store = createStore<Record<string, number>>(() => ({ [own]: 0 }));
      store.subscribe((state) => {
        if (state[other] !== undefined && state[other] >= state[own])
          store.setState({ [own]: state[other] + 1 });
      });
      return { adapter: createZustandAdapter(store), ...yjs(index) };
    };

    const error: unknown = await runRandomized({
      seed: 15,
      peers: 2,
      steps: 1,
      linkChangeRate: 0,
      actions: [() => {}],
      network: { dropRate: 0.5 },
      createPeer: leapfrog,
    }).catch((caught) => caught);

    expect((error as Error).message).toMatch(
      /^Randomized run failed after 1 steps; pass `seed: 15` to replay it\.\n2 peers did not converge \(seed 15\):\n- peer-1's document differs from peer-0's at n\d: /,
    );
    expect((error as Error).message).toMatch(
      /\nUpdates were still being dropped after 10 rounds of heal\(\) and settle\(\): does a store write in answer to every exchange\?$/,
    );
  });

  it("makes random edits unless given other actions", async () => {
    const run = async (actions?: RandomAction[]) => {
      const states: unknown[] = [];
      await runRandomized({
        createPeer: (index) => todoPeer(yjs, index).setup,
        seed: 16,
        steps: 30,
        actions,
        invariants: [
          (peers) => states.push(peers.map((peer) => peer.syncedState())),
        ],
      });
      return states;
    };

    expect(await run()).toEqual(await run([randomEdit]));
  });

  it("names the step that threw", async () => {
    let calls = 0;
    const failing: RandomAction<TodoState> = () => {
      if (++calls === 5) throw new Error("broken action");
    };

    await expect(
      runRandomized({
        seed: 13,
        steps: 20,
        linkChangeRate: 0,
        actions: [failing],
        createPeer: (index) => todoPeer(yjs, index).setup,
      }),
    ).rejects.toThrow(
      "Randomized run failed at step 5 of 20; pass `seed: 13` to replay it.\nbroken action",
    );
  });

  it("names the step and seed of a run in which a peer lost a synced key", async () => {
    const run = async () => {
      const steps: string[] = [];
      const recordEdit: RandomAction<TodoState> = (peer, random) => {
        steps.push(peer.name);
        randomEdit(peer, random);
      };
      const error: unknown = await runRandomized({
        seed: 19,
        steps: 150,
        actions: [recordEdit],
        createPeer: (index) => todoPeer(createStandIn, index).setup,
        network: { latency: [0, 20], dropRate: 0.05 },
      }).catch((caught) => caught);
      return { error, steps };
    };

    const first = await run();
    const replay = await run();

    expect((first.error as Error).message).toBe(
      [
        "Randomized run failed at step 14 of 150; pass `seed: 19` to replay it.",
        "peer-2 lost the synced key todos at 52.46 ms (seed 19), on an update from peer-1: its store and document both lack it, and no peer deleted it.",
      ].join("\n"),
    );
    expect(first.error).toMatchObject({ cause: expect.any(LostKeyError) });
    expect((replay.error as Error).message).toBe(
      (first.error as Error).message,
    );
    expect(replay.steps).toEqual(first.steps);
  });
});

describe("randomized runs on Yjs with a Y.UndoManager on each peer", () => {
  /**
   * Edits, undoes and redoes on 3 peers, each undo manager tracking its backend's origin as
   * the crdt-yjs introduction shows. Created with the peer, so seeding is a step to undo too.
   */
  const run = (seed: number, gc: boolean) => {
    const undoManagers: Y.UndoManager[] = [];
    const undoOrRedo: RandomAction<TodoState> = (peer, random) => {
      const undoManager = undoManagers[peer.index];
      if (random.chance(0.5)) undoManager.undo();
      else undoManager.redo();
      if (random.chance(0.5)) undoManager.stopCapturing();
    };
    const docs = (index: number) => {
      const doc = new Y.Doc({ gc });
      doc.clientID = index + 1;
      const backend = createYjsBackend(doc, "shared");
      undoManagers[index] = new Y.UndoManager(backend.map, {
        trackedOrigins: new Set([backend.origin]),
        captureTimeout: 0,
      });
      return {
        backend,
        doc: createYjsPersistable(doc),
        // An undo deletes keys on the document while the backend may still show them.
        documentKeys: () => doc.getMap("shared").keys(),
      };
    };
    return runRandomized<TodoState>({
      seed,
      peers: 3,
      steps: 150,
      actions: [randomEdit, randomEdit, undoOrRedo],
      network: {
        latency: [0, 20],
        reorder: seed % 2 === 0,
        dropRate: seed % 3 === 0 ? 0.1 : 0,
      },
      createPeer: (index) => todoPeer(docs, index).setup,
    });
  };

  it.each([3, 6, 11])("converge with gc on, seed %i", (seed) =>
    run(seed, true),
  );

  it.each([62, 100])("converge with gc off, seed %i", (seed) =>
    run(seed, false),
  );

  // A Yjs bug, 13.6.0 to 13.6.33: undo past content another peer removed, or an update that
  // integrates next to it, reads a neighbour of a GC struct. Once a Yjs release passes these,
  // drop this test and the warning in crdt-yjs's introduction.
  it.each([
    [62, "redone"],
    [100, "origin"],
  ])("throw inside Yjs with gc on, seed %i", async (seed, property) => {
    await expect(run(seed, true)).rejects.toThrow(
      `Cannot read properties of undefined (reading '${property}')`,
    );
  });
});

describe("randomEdit", () => {
  it("changes the store's synced keys, keeping its keys and actions", async () => {
    const [, yjs] = backends[0];
    const network = createNetwork({ seed: 14 });
    const { store, setup } = todoPeer(yjs, 0);
    const add = () => {};
    store.setState({ add } as Partial<TodoState>);
    const peer = network.addPeer(setup);
    const random = createRandom(14);
    const before = JSON.stringify(peer.syncedState());

    for (let i = 0; i < 50; i++) randomEdit(peer, random);

    const state = store.getState() as TodoState & { add: () => void };
    expect(Object.keys(state).sort()).toEqual([
      "add",
      "meta",
      "title",
      "todos",
    ]);
    expect(state.add).toBe(add);
    expect(JSON.stringify(peer.syncedState())).not.toBe(before);
    network.destroy();
  });
});

describe("randomMove", () => {
  const network = createNetwork({ seed: 21 });
  const add = () => {};

  /**
   * Runs `randomMove` 200 times on a store that holds `state`, checking that it changes no
   * state in place; returns the store's states.
   */
  const move = (state: Record<string, unknown>) => {
    const store = createStore<Record<string, unknown>>(() => state);
    const peer = network.addPeer({
      adapter: createZustandAdapter(store),
      ...createStandIn(network.peers.length),
    });
    const random = createRandom(21);
    return Array.from({ length: 200 }, () => {
      const before = store.getState();
      const copy = structuredClone(peer.syncedState());
      randomMove(peer, random);
      expect(before).toMatchObject(copy as object);
      return store.getState();
    });
  };

  afterAll(() => network.destroy());

  it("moves an item, reverses or sorts a list, keeping its items and the other keys", () => {
    const list = [3, 1, 4, 2];
    const states = move({ list, title: "x", meta: { a: 1 }, add });

    const orders = new Set<string>();
    for (const { list: moved, ...others } of states) {
      expect([...(moved as number[])].sort()).toEqual([1, 2, 3, 4]);
      expect(others).toEqual({ title: "x", meta: { a: 1 }, add });
      orders.add(String(moved));
    }
    expect(orders).toContain("1,2,3,4");
    expect(orders).toContain("4,3,2,1");
    expect(orders.size).toBeGreaterThan(10);
  });

  it("reaches a list nested under a synced key", () => {
    const boards = [{ cards: [1, 2, 3], name: "x" }];
    const states = move({ boards });

    const orders = new Set(
      states.map((state) => {
        const [{ cards, name }] = state.boards as typeof boards;
        expect(name).toBe("x");
        expect([...cards].sort()).toEqual([1, 2, 3]);
        return String(cards);
      }),
    );
    expect(orders.size).toBeGreaterThan(1);
  });

  it("leaves a store without a list of two items as it is", () => {
    const state = { empty: [], one: [1], title: "xy", meta: { a: 1, b: 2 } };
    for (const after of move(state)) expect(after).toBe(state);
    for (const after of move({ add })) expect(after).toEqual({ add });
  });
});

describe("randomKeyEdit", () => {
  it("adds and removes the store's synced keys, keeping its actions and local keys", () => {
    const network = createNetwork({ seed: 22 });
    const add = () => {};
    // Holds a name `randomKeyEdit` adds, so it must not overwrite the action either.
    const store = createStore<Record<string, unknown>>(() => ({
      a: add,
      b: "local",
      title: "x",
    }));
    const peer = network.addPeer({
      adapter: createZustandAdapter(store),
      ...createStandIn(0),
      config: { omit: ["b"] },
    });
    const random = createRandom(22);
    let added = 0;
    let removed = 0;

    for (let i = 0; i < 100; i++) {
      const before = store.getState();
      randomKeyEdit(peer, random);
      const after = store.getState();

      expect(after).toMatchObject({ a: add, b: "local" });
      const change = Object.keys(after).length - Object.keys(before).length;
      if (change > 0) {
        added++;
        expect(after).toMatchObject(before);
      } else {
        removed++;
        expect(before).toMatchObject(after);
      }
      expect(Math.abs(change)).toBe(1);
    }

    expect(added).toBeGreaterThan(0);
    expect(removed).toBeGreaterThan(0);
    expect(store.getState()).not.toHaveProperty("title");
    network.destroy();
  });

  it.each(backends)(
    "removes keys on %s that no peer reports as lost",
    async (_name, docs) => {
      let removed = 0;
      const countRemoved: RandomAction<TodoState> = (peer, random) => {
        const before = Object.keys(peer.adapter.getState()).length;
        randomKeyEdit(peer, random);
        if (Object.keys(peer.adapter.getState()).length < before) removed++;
      };

      await runRandomized({
        seed: 23,
        steps: 100,
        actions: [randomEdit, randomMove, countRemoved],
        network: { latency: [0, 20], reorder: true, dropRate: 0.1 },
        createPeer: (index) => todoPeer(docs, index).setup,
      });

      expect(removed).toBeGreaterThan(5);
    },
  );
});

describe("createRandom", () => {
  it("gives the same numbers for the same seed", () => {
    const draw = (seed: number) => {
      const random = createRandom(seed);
      return Array.from({ length: 5 }, () => random.next());
    };
    expect(draw(1)).toEqual(draw(1));
    expect(draw(1)).not.toEqual(draw(2));
  });

  it("keeps integers and picks in range", () => {
    const random = createRandom(3);
    for (let i = 0; i < 100; i++) {
      const value = random.int(4);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(4);
      expect(["a", "b"]).toContain(random.pick(["a", "b"]));
    }
    expect(() => random.pick([])).toThrow("Cannot pick from an empty list.");
  });
});

describe("firstDifference", () => {
  it("finds the first differing path", () => {
    expect(firstDifference({ a: [1, 2] }, { a: [1, 3] })).toEqual({
      path: ["a", 1],
      left: 2,
      right: 3,
    });
    expect(firstDifference({ a: [1] }, { a: [1, 2] })).toEqual({
      path: ["a", 1],
      left: undefined,
      right: 2,
    });
    expect(firstDifference({ a: 1 }, { b: 1 })).toEqual({
      path: ["a"],
      left: 1,
      right: undefined,
    });
    expect(firstDifference({ a: { b: "x" } }, { a: { b: "x" } })).toBeNull();
  });

  it("formats paths as they read in code", () => {
    expect(formatPath([])).toBe("the root");
    expect(formatPath(["todos", 0, "title"])).toBe("todos[0].title");
    expect(formatPath(["odd key"])).toBe('["odd key"]');
  });
});
