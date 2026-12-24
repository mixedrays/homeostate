import type { SyncEngineConfig } from "./types.js";

// Declared here so core needs no DOM or Node types.
declare const queueMicrotask: (callback: () => void) => void;

interface SyncSchedulerOptions {
  schedule: SyncEngineConfig["schedule"];
  batchWrites: boolean;
  guarded: (work: () => void) => void;
  apply: (mergeLocal: boolean) => void;
  write: (pendingApply: boolean) => void;
}

/**
 * The first side to flush consumes both changes. A local change can consume a pending apply
 * while its scheduled flush is still outstanding, ready for another remote change.
 */
export const createSyncScheduler = ({
  schedule,
  batchWrites,
  guarded,
  apply,
  write,
}: SyncSchedulerOptions) => {
  let applyPending = false;
  let scheduledFlush: (() => void) | null = null;
  let queuedWrite: (() => void) | null = null;

  const runPendingApply = (): void => {
    if (!applyPending) return;
    applyPending = false;
    const waiting = queuedWrite;
    queuedWrite = null;
    try {
      apply(waiting !== null);
    } catch (error) {
      // The queued write still runs, as the retry.
      queuedWrite ??= waiting;
      throw error;
    }
  };

  const runWrite = (): void => {
    queuedWrite = null;
    const pending = applyPending;
    applyPending = false;
    write(pending);
  };

  const onRemoteChange = (): void => {
    applyPending = true;
    if (schedule === undefined) return runPendingApply();
    if (scheduledFlush !== null) return;
    const flush = (): void => {
      if (scheduledFlush !== flush) return;
      scheduledFlush = null;
      guarded(runPendingApply);
    };
    scheduledFlush = flush;
    try {
      schedule(flush);
    } catch (error) {
      // Keep the apply pending and let the next remote change schedule again.
      scheduledFlush = null;
      throw error;
    }
  };

  return {
    onRemoteChange: (): void => guarded(onRemoteChange),

    onStoreChange: (): void => {
      if (!batchWrites) {
        guarded(runWrite);
        return;
      }
      if (queuedWrite !== null) return;
      const flush = (): void => {
        if (queuedWrite === flush) guarded(runWrite);
      };
      queuedWrite = flush;
      queueMicrotask(flush);
    },

    /**
     * Finish both changes before disconnecting, and a missed remote change, which `missedRemote`
     * tells of, with what it keeps the store from sending. Old flushes must do nothing on reconnect.
     */
    finish: (missedRemote: boolean): void => {
      scheduledFlush = null;
      try {
        guarded(
          queuedWrite === null && !missedRemote ? runPendingApply : runWrite,
        );
      } finally {
        queuedWrite = null;
      }
    },
  };
};
