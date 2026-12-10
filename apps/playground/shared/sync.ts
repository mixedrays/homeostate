import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import {
  createPersistence,
  type Persistence,
  type TextPolicy,
} from "@homeostate/core";
import { createYjsBackend, createYjsPersistable } from "@homeostate/crdt-yjs";
import { createLocalStorageAdapter } from "@homeostate/persist-local-storage";
import { createNetworkLink } from "@homeostate/tool-devtools/network";
import type { TodoState } from "./todo.js";

/** Bump when changing the initial state or how its CRDT seed is encoded. */
const TODO_SEED_VERSION = 2;
/** All todo adapters share one versioned room, separate from older seed histories. */
export const TODO_ROOM = `homeostate-todos-v${TODO_SEED_VERSION}`;
/** The room of the collaborative editor, kept apart so its presence stays out of the todos. */
export const EDITOR_ROOM = "homeostate-editor";
export const SYNC_MAP_NAME = "shared-ydoc";

/**
 * Todo titles are text, so two tabs renaming one todo keep both edits; other strings are plain
 * values. Every backend on the todo room must pass it; changing it requires a TODO_SEED_VERSION
 * bump.
 */
export const isTodoTitle: TextPolicy = (path) =>
  path.length === 3 && path[0] === "todos" && path[2] === "title";

/** Changes to these defaults require a TODO_SEED_VERSION bump. */
export const createInitialTodoState = (): TodoState => ({
  todos: [
    {
      id: "1",
      title: "Open a second tab, then click my text to edit me",
      completed: false,
    },
  ],
  searchTerm: "",
  filterStatus: "all",
});

/**
 * Identical CRDT history in every tab, authored by client 0, so a joining tab cannot reset the
 * room with competing root values. Waiting for the provider instead would leave a tab without
 * todos until then, and the network link can deliver later still.
 */
function seedTodos(doc: Y.Doc): void {
  const seed = new Y.Doc();
  try {
    seed.clientID = 0;
    createYjsBackend(seed, SYNC_MAP_NAME, { text: isTodoTitle }).write(
      createInitialTodoState(),
    );
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
  } finally {
    seed.destroy();
  }
}

/**
 * Keeps the room in localStorage, so it survives every tab closing and the server restarting.
 * Engines may connect before it loads: rooms are seeded identically first, so `connect()` seeds
 * nothing that could compete.
 */
function persistRoom(ydoc: Y.Doc, room: string): Persistence | undefined {
  // Not `typeof localStorage`: Node 25 defines one that warns when read.
  if (typeof window === "undefined" || !window.localStorage) return undefined;
  const persistence = createPersistence(
    createYjsPersistable(ydoc),
    createLocalStorageAdapter(),
    { key: room },
  );
  ydoc.on("destroy", () => void persistence.destroy());
  return persistence;
}

/**
 * Creates the room's document, restored from localStorage, and its WebSocket provider, which
 * syncs its own document through a network link the devtools can slow or cut. Destroying the
 * document stops persistence and the link.
 */
export function connectSharedDoc(serverUrl: string, room = TODO_ROOM) {
  const ydoc = new Y.Doc();
  // Seed before the provider can receive updates (including same-browser broadcasts).
  if (room === TODO_ROOM) seedTodos(ydoc);
  const persistence = persistRoom(ydoc, room);
  const wire = new Y.Doc();
  const network = createNetworkLink(
    createYjsPersistable(ydoc),
    createYjsPersistable(wire),
  );
  ydoc.on("destroy", () => {
    network.destroy();
    wire.destroy();
  });
  const wsProvider = new WebsocketProvider(serverUrl, room, wire);
  return { ydoc, wsProvider, persistence, network };
}

export type SyncStatus =
  "connecting" | "connected" | "synced" | "unreachable" | "offline";

type StatusProvider = Pick<
  WebsocketProvider,
  | "shouldConnect"
  | "wsconnected"
  | "wsconnecting"
  | "synced"
  | "wsUnsuccessfulReconnects"
>;

/**
 * y-websocket resets `wsconnecting` only after emitting `connection-close`, and counts the
 * failed attempt after it too. Once an attempt has failed, the status stays "unreachable" until
 * a connection opens, instead of flipping to "connecting" on every retry.
 */
export function readSyncStatus(provider: StatusProvider): SyncStatus {
  if (!provider.shouldConnect) return "offline";
  if (provider.wsconnected) return provider.synced ? "synced" : "connected";
  if (provider.wsUnsuccessfulReconnects > 0) return "unreachable";
  return provider.wsconnecting ? "connecting" : "unreachable";
}

/**
 * Reports the provider's status now and on every change, returning an unsubscribe function.
 * Close and error events are read again in a microtask, after y-websocket has updated its flags.
 */
export function watchSyncStatus(
  provider: WebsocketProvider,
  onChange: (status: SyncStatus) => void,
): () => void {
  let active = true;
  const update = () => onChange(readSyncStatus(provider));
  const updateSettled = () => {
    update();
    queueMicrotask(() => {
      if (active) update();
    });
  };
  const events = [
    ["status", update],
    ["sync", update],
    ["connection-close", updateSettled],
    ["connection-error", updateSettled],
  ] as const;
  for (const [event, listener] of events) provider.on(event, listener);
  update();
  return () => {
    active = false;
    for (const [event, listener] of events) provider.off(event, listener);
  };
}
