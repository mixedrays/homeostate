import { useCallback, useEffect, useState } from "react";
import type { WebsocketProvider } from "y-websocket";
import {
  readSyncStatus,
  watchSyncStatus,
  type SyncStatus,
} from "@homeostate/playground/shared";

export type { SyncStatus };

export interface SyncConnection {
  status: SyncStatus;
  online: boolean;
  setOnline: (online: boolean) => void;
  toggle: () => void;
}

export function useSyncConnection(provider: WebsocketProvider): SyncConnection {
  const [status, setStatus] = useState(() => readSyncStatus(provider));

  useEffect(() => watchSyncStatus(provider, setStatus), [provider]);

  const setOnline = useCallback(
    (online: boolean) => {
      if (online === provider.shouldConnect) return;
      if (online) {
        provider.connect();
      } else {
        provider.disconnect();
      }
      setStatus(readSyncStatus(provider));
    },
    [provider],
  );

  const toggle = useCallback(() => {
    setOnline(!provider.shouldConnect);
  }, [provider, setOnline]);

  return { status, online: status !== "offline", setOnline, toggle };
}
