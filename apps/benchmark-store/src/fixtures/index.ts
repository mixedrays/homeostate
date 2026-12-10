import { jotai } from "./jotai.js";
import { mobx } from "./mobx.js";
import { mobxStateTree } from "./mobx-state-tree.js";
import { redux } from "./redux.js";
import { tanstackStore } from "./tanstack-store.js";
import { valtio } from "./valtio.js";
import { zustand } from "./zustand.js";
import type { Fixture } from "../types.js";

export { jotai, mobx, mobxStateTree, redux, tanstackStore, valtio, zustand };

/** Every adapter the render benchmark covers, in the order the report lists them. */
export const fixtures: Fixture[] = [
  redux,
  zustand,
  mobxStateTree,
  mobx,
  jotai,
  valtio,
  tanstackStore,
];
