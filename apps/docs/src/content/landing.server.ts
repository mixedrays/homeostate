import { readFileSync } from "node:fs";
import path from "node:path";
import { repoRoot } from "./paths.server.ts";

export const INSTALL = `\`\`\`bash install
npm install @homeostate/core @homeostate/store-zustand zustand@^5 @homeostate/crdt-yjs yjs@^13.6.0 y-websocket@^2.1.0
\`\`\``;

// Show the tested example up to the Vite-specific teardown.
const counter = readFileSync(
  path.join(
    repoRoot,
    "apps/playground-react/src/__tests__/fixtures/quickstart/counter.ts",
  ),
  "utf8",
)
  .split("if (import.meta.hot)")[0]
  .trimEnd();

export const QUICKSTART = `\`\`\`ts title="src/counter.ts"
${counter}
\`\`\``;

/** The "why" section; each `to` is a site path whose heading backs the claim. */
export const BENEFITS = [
  {
    title: "Switch CRDTs without touching your store",
    body:
      "Moving between Yjs, Loro and Automerge changes the document setup and the backend " +
      "option. Your state, actions and components stay as they are.",
    link: { label: "How backends plug in", to: "/docs/concepts#crdt-backends" },
  },
  {
    title: "Offline edits merge on reconnect",
    body:
      "When the network drops, your store keeps writing to its local CRDT document, and the " +
      "provider merges those edits with the room's when it reconnects. The CRDT resolves " +
      "conflicts, so there is no merge code to write.",
    link: { label: "Editing offline", to: "/docs/concepts#connecting" },
  },
] as const;
