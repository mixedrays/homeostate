import { createStore } from "zustand/vanilla";
import {
  describeStoreAdapter,
  immutableActions,
} from "@homeostate/core/conformance";
import { createZustandAdapter } from "../index.js";

describeStoreAdapter("Zustand", (initial) => {
  const store = createStore(() => initial);
  return {
    adapter: createZustandAdapter(store),
    view: store.getState,
    ...immutableActions((update) => store.setState(update, true)),
  };
});
