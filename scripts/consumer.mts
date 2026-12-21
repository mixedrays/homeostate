import { createSyncEngine } from "@homeostate/core";
import { createMemoryBackend } from "@homeostate/core/testing";

const backend = createMemoryBackend();
const engine = createSyncEngine({
  backend,
  adapter: {
    getState: () => ({ count: 1 }),
    setState: () => {},
    subscribe: () => () => {},
  },
});
engine.connect();
if (backend.read().count !== 1)
  throw new Error("Failed to seed packed backend");
engine.disconnect();
