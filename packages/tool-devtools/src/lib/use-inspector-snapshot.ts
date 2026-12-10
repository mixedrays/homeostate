import { useSyncExternalStore } from "react";
import type { Inspector, InspectorSnapshot } from "../inspector";

export function useInspectorSnapshot(inspector: Inspector): InspectorSnapshot {
  return useSyncExternalStore(inspector.subscribe, inspector.getSnapshot);
}
