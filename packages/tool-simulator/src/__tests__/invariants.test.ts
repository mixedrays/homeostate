import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "zustand/vanilla";
import { createZustandAdapter } from "@homeostate/store-zustand";
import {
  createNetwork,
  randomEdit,
  randomMove,
  runRandomized,
  uniqueBy,
  type Invariant,
  type Network,
  type PeerSetup,
  type RandomAction,
  type RandomizedOptions,
} from "../index";
import { backends, todoPeer } from "./helpers";

const [, yjs] = backends[0];

type ListState = { todos?: { id: number }[] };

/** A Yjs peer; peer 0 brings the list, unsorted, and the others receive it. */
const listPeer = (index: number): PeerSetup<ListState> => {
  const store = createStore<ListState>(() =>
    index === 0 ? { todos: [3, 1, 2, 5, 4].map((id) => ({ id })) } : {},
  );
  return { adapter: createZustandAdapter(store), ...yjs(index) };
};

const sortById: RandomAction<ListState> = ({ adapter }) => {
  const { todos } = adapter.getState();
  if (todos)
    adapter.setState({ todos: [...todos].sort((a, b) => a.id - b.id) });
};

const failure = async (run: Promise<void>): Promise<Error> => {
  const error: unknown = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
};

describe("runRandomized with invariants", () => {
  it("finds the items that concurrent sorts duplicate, which converge", async () => {
    const options: RandomizedOptions<ListState> = {
      seed: 1,
      steps: 30,
      actions: [sortById],
      network: { latency: [0, 20] },
      createPeer: listPeer,
    };

    await runRandomized(options);
    await expect(
      runRandomized({ ...options, invariants: [uniqueBy("todos", "id")] }),
    ).rejects.toThrow(
      /^Randomized run failed at step \d+ of 30; pass `seed: 1` to replay it\.\npeer-\d: todos has two items with id \d, at \d and \d\.$/,
    );
  });

  it("finds the items randomMove duplicates, again with the same seed", async () => {
    const run = (seed: number) =>
      runRandomized({
        seed,
        steps: 30,
        actions: [randomMove],
        invariants: [uniqueBy("todos", "id")],
        network: { latency: [0, 20] },
        createPeer: listPeer,
      });

    const failed: [seed: number, message: string][] = [];
    for (let seed = 1; seed <= 20; seed++)
      await run(seed).catch((error: Error) =>
        failed.push([seed, error.message]),
      );

    expect(failed).not.toEqual([]);
    const [seed, message] = failed[0];
    expect(message).toContain("todos has two items with id ");
    expect((await failure(run(seed))).message).toBe(message);
  });

  it("calls each one after every step, then once the peers have converged", async () => {
    const calls: { settled: boolean; steps: number; peers: number }[] = [];
    let steps = 0;

    await runRandomized({
      createPeer: (index) => todoPeer(yjs, index).setup,
      seed: 2,
      steps: 5,
      linkChangeRate: 0,
      actions: [() => steps++],
      invariants: [
        (peers, { settled }) =>
          calls.push({ settled, steps, peers: peers.length }),
      ],
    });

    expect(calls).toEqual([
      { settled: false, steps: 1, peers: 3 },
      { settled: false, steps: 2, peers: 3 },
      { settled: false, steps: 3, peers: 3 },
      { settled: false, steps: 4, peers: 3 },
      { settled: false, steps: 5, peers: 3 },
      { settled: true, steps: 5, peers: 3 },
    ]);
  });

  it("reports peers that did not converge before the final call", async () => {
    const settled: boolean[] = [];

    const error = await failure(
      runRandomized({
        createPeer: (index) =>
          todoPeer(yjs, index, { connect: index !== 1 }).setup,
        seed: 12,
        steps: 40,
        invariants: [(_peers, when) => settled.push(when.settled)],
      }),
    );

    expect(error.message).toContain("3 peers did not converge");
    expect(settled).toEqual(Array(40).fill(false));
  });

  it.each([
    { fails: "a step", settled: false, when: "at step 1 of 5" },
    { fails: "the end", settled: true, when: "after 5 steps" },
  ])(
    "keeps the error thrown after $fails as the cause",
    async ({ settled, when }) => {
      const broken = new Error("broken rule");

      const error = await failure(
        runRandomized({
          createPeer: (index) => todoPeer(yjs, index).setup,
          seed: 3,
          steps: 5,
          invariants: [
            (_peers, now) => {
              if (now.settled === settled) throw broken;
            },
          ],
        }),
      );

      expect(error.message).toBe(
        `Randomized run failed ${when}; pass \`seed: 3\` to replay it.\nbroken rule`,
      );
      expect(error).toMatchObject({ cause: broken });
    },
  );

  it("does the same run with an invariant that holds as without", async () => {
    const run = async (invariants?: Invariant[]) => {
      const states: unknown[] = [];
      const recordEdit: RandomAction = (peer, random) => {
        randomEdit(peer, random);
        states.push([peer.name, peer.syncedState()]);
      };
      await runRandomized({
        seed: 4,
        steps: 40,
        actions: [recordEdit],
        invariants,
        network: { latency: [0, 20], reorder: true, dropRate: 0.1 },
        createPeer: (index) => todoPeer(yjs, index).setup,
      });
      return states;
    };

    expect(await run([uniqueBy("todos", "id")])).toEqual(await run());
  });
});

describe("uniqueBy", () => {
  let network: Network | undefined;

  afterEach(() => {
    network?.destroy();
    network = undefined;
  });

  /** Checks `invariant` on two peers, the second of which holds `state`. */
  const check = (invariant: Invariant, state: Record<string, unknown>) => {
    const run = createNetwork({ seed: 5 });
    network = run;
    [{}, state].forEach((initial, index) => {
      const store = createStore<Record<string, unknown>>(() => initial);
      run.addPeer({ adapter: createZustandAdapter(store), ...yjs(index) });
    });
    return () => invariant(run.peers, { settled: false });
  };

  it("names the peer, the list and the value of a duplicate", () => {
    const todos = [{ id: "a" }, { id: "b" }, { id: "a" }];
    expect(check(uniqueBy("todos", "id"), { todos })).toThrow(
      /^peer-1: todos has two items with id "a", at 0 and 2\.$/,
    );
  });

  it("takes a path", () => {
    const boards = [{}, { cards: [{ id: 1 }, { id: 1 }] }];
    expect(check(uniqueBy(["boards", 1, "cards"], "id"), { boards })).toThrow(
      /^peer-1: boards\[1\]\.cards has two items with id 1, at 0 and 1\.$/,
    );
  });

  it("reads a string as one key, not as a path", () => {
    const state = { "a.b": [{ id: 1 }, { id: 1 }] };
    expect(check(uniqueBy("a.b", "id"), state)).toThrow(
      /^peer-1: \["a\.b"\] has two items with id 1, at 0 and 1\.$/,
    );
  });

  it.each([
    ["different values", [{ id: 1 }, { id: "1" }, { id: null }]],
    ["items without the key", [{}, {}, null, null, 1, 1, "x", "x", [], []]],
    ["a value that is no list", { id: 1 }],
    ["null", null],
  ])("accepts %s", (_name, todos) => {
    expect(check(uniqueBy("todos", "id"), { todos })).not.toThrow();
  });

  it.each([
    [["missing"]],
    [["missing", 0, "cards"]],
    [["boards", 0, "cards"]],
    [["title", "length", 0]],
    [["constructor", "prototype"]],
    [["list", "__proto__"]],
  ])("accepts a path that leads nowhere: %j", (path) => {
    const state = { title: "x", boards: null, list: [1, 1] };
    expect(check(uniqueBy(path, "id"), state)).not.toThrow();
  });
});
