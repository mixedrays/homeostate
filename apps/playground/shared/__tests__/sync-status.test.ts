import { describe, expect, it, vi } from "vitest";
import type { WebsocketProvider } from "y-websocket";
import { readSyncStatus, watchSyncStatus } from "../sync.js";

const base = {
  shouldConnect: true,
  wsconnected: false,
  wsconnecting: false,
  synced: false,
  wsUnsuccessfulReconnects: 0,
};

describe("readSyncStatus", () => {
  it("covers each state", () => {
    expect(readSyncStatus({ ...base, shouldConnect: false })).toBe("offline");
    expect(readSyncStatus({ ...base, wsconnecting: true })).toBe("connecting");
    expect(readSyncStatus({ ...base, wsconnected: true })).toBe("connected");
    expect(readSyncStatus({ ...base, wsconnected: true, synced: true })).toBe(
      "synced",
    );
    expect(readSyncStatus(base)).toBe("unreachable");
  });

  it("stays unreachable while retrying after a failure", () => {
    expect(
      readSyncStatus({
        ...base,
        wsconnecting: true,
        wsUnsuccessfulReconnects: 1,
      }),
    ).toBe("unreachable");
  });
});

describe("watchSyncStatus", () => {
  it("reads the settled flags after a connection-close", async () => {
    const listeners = new Map<string, () => void>();
    const provider = {
      ...base,
      wsconnecting: true,
      on: (event: string, fn: () => void) => listeners.set(event, fn),
      off: vi.fn(),
    };
    const seen: string[] = [];
    const stop = watchSyncStatus(
      provider as unknown as WebsocketProvider,
      (s) => seen.push(s),
    );
    expect(seen).toEqual(["connecting"]);

    // y-websocket emits first, then resets its flags.
    listeners.get("connection-close")!();
    provider.wsconnecting = false;
    await Promise.resolve();
    expect(seen.at(-1)).toBe("unreachable");

    stop();
    expect(provider.off).toHaveBeenCalledTimes(4);
  });
});
