import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { create } from "zustand";
import { createYjsBackend } from "@homeostate/crdt-yjs";
import { homeostate } from "@homeostate/store-zustand";

type CounterState = { count: number; increment: () => void };

export const doc = new Y.Doc();

export const provider = new WebsocketProvider(
  "ws://localhost:1234",
  "homeostate-counter",
  doc,
);

export const useCounter = create<CounterState>()(
  homeostate(
    (set) => ({
      count: 0,
      increment: () => set((state) => ({ count: state.count + 1 })),
    }),
    { backend: createYjsBackend(doc, "shared"), connect: "manual" },
  ),
);

function connectWhenSynced(synced: boolean) {
  if (!synced) return;
  provider.off("sync", connectWhenSynced);
  useCounter.homeostate.connect();
}

provider.on("sync", connectWhenSynced);
connectWhenSynced(provider.synced);

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    provider.off("sync", connectWhenSynced);
    useCounter.homeostate.disconnect();
    provider.destroy();
    doc.destroy();
  });
}
