import { logError } from "./env.js";
import type {
  SyncErrorSource,
  SyncEvent,
  SyncFailure,
  SyncStatus,
  Unsubscribe,
} from "./types.js";

/** Shared, so that statuses with equal fields are the same object. */
const DISCONNECTED: SyncStatus = Object.freeze({
  connected: false,
  failure: null,
});
const CONNECTED: SyncStatus = Object.freeze({
  connected: true,
  failure: null,
});

/**
 * A sync engine's sync status and its sync event listeners: whether it is connected, the failure
 * it has not recovered from, and who hears each sync event. See `SyncStatus` and `SyncEvent`.
 */
export const createStatusTracker = () => {
  let connected = false;
  let failure: SyncFailure | null = null;
  /** Whether `failure` stands through the next event. */
  let failureStands = false;
  /**
   * A failure that the work in progress recorded and then carried on, such as a stopped write
   * loop. `emit` sends `'error'` for it after the work's own event.
   */
  let untold: SyncFailure | null = null;
  /** What `get` returned last with a failure. */
  let failedStatus: SyncStatus | null = null;
  /** Kept across reconnects. */
  const listeners = new Set<(event: SyncEvent) => void>();

  /** See `SyncEngine.getStatus`. */
  const get = (): SyncStatus => {
    if (failure === null) return connected ? CONNECTED : DISCONNECTED;
    if (
      failedStatus?.failure !== failure ||
      failedStatus.connected !== connected
    ) {
      failedStatus = Object.freeze({ connected, failure });
    }
    return failedStatus;
  };

  /**
   * Sends `event`, then `'error'` for `untold`, if any. Listeners run inside a notification loop
   * that may stop at the first throw, as Zustand's does, so what they throw is logged instead.
   */
  const emit = (event: SyncEvent): void => {
    // What the event reports has completed, so the store and the backend agree again, unless the
    // engine still knows of a difference or the event is the failure itself. A disconnected engine
    // keeps its failure, to say why it stopped.
    if (event !== "error" && connected && !failureStands) failure = null;
    failureStands = false;
    const recorded = untold;
    untold = null;
    for (const listener of [...listeners]) {
      // A listener that an earlier listener unsubscribed hears nothing more.
      if (!listeners.has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        logError("a sync event listener threw:", error);
      }
    }
    // Only if no listener has cleared or replaced the failure since.
    if (recorded !== null && failure === recorded) emit("error");
  };

  return {
    get,

    isConnected: (): boolean => connected,

    /** Set before the `'connect'` or `'disconnect'` it comes with is emitted. */
    setConnected: (value: boolean): void => {
      connected = value;
    },

    emit,

    fail: (error: unknown, source: SyncErrorSource | undefined): void => {
      failure = { error, source };
      emit("error");
    },

    /**
     * Keeps `loop`, a stopped write loop, as the failure. Unless it was the failure already,
     * `'error'` follows the next event.
     */
    recordLoop: (loop: SyncFailure): void => {
      if (failure !== loop) untold = loop;
      failure = loop;
    },

    /**
     * Keeps the failure through the next event, sent by work that leaves the store and the backend
     * different: an apply that stopped a write loop, or work during which a remote change failed.
     */
    keepFailure: (): void => {
      failureStands = true;
    },

    subscribe: (listener: (event: SyncEvent) => void): Unsubscribe => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
