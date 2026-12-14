import { toJsonValue } from "./json.js";
import type {
  CrdtBackend,
  JsonObject,
  JsonObjectInput,
  Unsubscribe,
} from "./types.js";

export interface MemoryBackend extends CrdtBackend {
  /** Replace the held state as if a remote peer had written it, then notify subscribers */
  receive: (next: JsonObjectInput) => void;
  /** Counts the writes and receives so far */
  revision: () => number;
}

const clone = (value: JsonObjectInput): JsonObject =>
  JSON.parse(JSON.stringify(value));

/** `value` as a CRDT library stores it, with lone surrogates replaced; see `toJsonValue`. */
const toStored = (value: JsonObjectInput): JsonObject => {
  const json = JSON.stringify(value);
  const copy = JSON.parse(json) as JsonObject;
  // `JSON.stringify` escapes only lone surrogates as `\ud...`, in lowercase.
  return json.includes("\\ud") ? (toJsonValue(copy) as JsonObject) : copy;
};

/**
 * Plain-JSON backend with no replication. It proves the engine has no
 * CRDT-library assumptions and gives tests a fast in-process peer. Like every CRDT library, it
 * stores lone surrogates as U+FFFD.
 */
export const createMemoryBackend = (
  initial: JsonObjectInput = {},
): MemoryBackend => {
  let state = toStored(initial);
  let revision = 0;
  const listeners = new Set<() => void>();

  return {
    read: () => clone(state),

    write: (next) => {
      state = toStored(next);
      revision++;
    },

    revision: () => revision,

    subscribe: (onRemoteChange): Unsubscribe => {
      listeners.add(onRemoteChange);
      return () => {
        listeners.delete(onRemoteChange);
      };
    },

    receive: (next) => {
      state = toStored(next);
      revision++;
      let failed: { error: unknown } | undefined;
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          failed ??= { error };
        }
      }
      if (failed) throw failed.error;
    },
  };
};
