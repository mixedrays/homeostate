import {
  applySnapshot,
  escapeJsonPath,
  getSnapshot,
  getType,
  isStateTreeNode,
  onPatch,
  onSnapshot,
  tryResolve,
  typecheck,
  type IAnyType,
  type IStateTreeNode,
  type IType,
} from "mobx-state-tree";
import { getChanges } from "@homeostate/core";
import type {
  JsonObjectInput,
  ListChange,
  RecordChange,
  StoreAdapter,
  Unsubscribe,
} from "@homeostate/core";

/** A state tree node whose output snapshot is `S` */
export type SnapshotNode<S> = IStateTreeNode<IType<unknown, S, unknown>> & {
  // `IStateTreeNode` takes any node, so an array node would pass as one of `JsonObjectInput`.
  toJSON?: () => S;
};

/**
 * One problem MST's type check found in a snapshot: the value, and the path to it as `context`,
 * MST's `IValidationError`, which `mobx-state-tree` does not export
 */
export type SnapshotValidationError = ReturnType<IAnyType["validate"]>[number];

/** The options of `createMobxStateTreeAdapter` and `syncStateTree` */
export interface MobxStateTreeAdapterOptions {
  /**
   * What to do with a remote state that does not fit the node's type, such as one a peer on
   * another version of the model sends. With it, the adapter checks every remote state against
   * the node's type before `applySnapshot`, in every build, whatever MST's type checking is set
   * to, and never applies an invalid state, not even its valid parts:
   * - `'throw'`: throws MST's type check error, as MST's `typecheck` does. The engine hands it to
   *   `onError` with the source `'store'`; without `onError` it reaches the provider that
   *   delivered the change, and `connect()` throws it
   * - `'skip'`: leaves the node as it is and reports nothing
   * - a function: called with MST's validation errors and the state, and the node is left as it
   *   is. What it throws goes where `'throw'`'s error goes
   *
   * Without it, `applySnapshot` decides: in development it throws a type check error, and with
   * type checking disabled, as in production, it applies the state unchecked.
   *
   * A rejected state stays in the backend, and the node keeps its own state, so the next local
   * change writes the node's state over it, for every peer: whatever the peer changed is lost,
   * its valid changes included. Peers on different versions of the model need a migration
   * strategy, such as `types.snapshotProcessor` or a version key, to avoid this.
   */
  onInvalidSnapshot?:
    | "throw"
    | "skip"
    | ((errors: SnapshotValidationError[], snapshot: unknown) => void);
}

type Path = (string | number)[];

type EditStep = Extract<RecordChange | ListChange, { type: "edit" }>;

/**
 * The paths of the lists that `next` reorders: their edit script removes items and inserts as
 * many, as for a moved item, so the length stays.
 */
const reorderedLists = (
  current: JsonObjectInput,
  next: JsonObjectInput,
): Path[] => {
  const found: Path[] = [];
  const visitRecord = (changes: RecordChange[], path: Path): void => {
    for (const change of changes)
      if (change.type === "edit") visit(change, [...path, change.key]);
  };
  const visitList = (changes: ListChange[], path: Path): void => {
    let deleted = 0;
    let inserted = 0;
    for (const change of changes)
      if (change.type === "delete") deleted += change.count;
      else if (change.type === "insert") inserted++;
    if (deleted > 0 && deleted === inserted) {
      found.push(path);
      return;
    }
    // An edit's key is its index after the steps before it; the node still sits at the old one.
    let shift = 0;
    for (const change of changes)
      if (change.type === "delete") shift += change.count;
      else if (change.type === "insert") shift--;
      else if (change.type === "edit")
        visit(change, [...path, change.key + shift]);
  };
  const visit = (change: EditStep, path: Path): void => {
    if (change.kind === "list") visitList(change.changes, path);
    else if (change.kind === "record") visitRecord(change.changes, path);
  };
  visitRecord(getChanges(current, next), []);
  return found;
};

/**
 * MST 7.4 and 8.0 apply a snapshot to an array of unchanged length index by index, so after a
 * reorder each index gets another identifier and every node there is destroyed and recreated.
 * While the array has a patch listener, they match children by identifier instead, as MST 9 does
 * for a reorder. So a no-op listener goes on each list `next` reorders, for the time of the apply.
 */
const listenToReorderedLists = <S extends JsonObjectInput>(
  node: SnapshotNode<S>,
  next: S,
): (() => void) => {
  const stops: (() => void)[] = [];
  for (const path of reorderedLists(getSnapshot(node), next)) {
    // `.` and `..` would resolve to another node.
    if (path.some((key) => key === "." || key === "..")) continue;
    const list: unknown = tryResolve(
      node,
      path.map((key) => "/" + escapeJsonPath(String(key))).join(""),
    );
    if (isStateTreeNode(list)) stops.push(onPatch(list, () => {}));
  }
  return () => {
    for (const stop of stops) stop();
  };
};

class MobxStateTreeAdapter<
  S extends JsonObjectInput,
> implements StoreAdapter<S> {
  private node: SnapshotNode<S>;
  private onInvalidSnapshot: MobxStateTreeAdapterOptions["onInvalidSnapshot"];

  constructor(node: SnapshotNode<S>, options: MobxStateTreeAdapterOptions) {
    this.node = node;
    this.onInvalidSnapshot = options.onInvalidSnapshot;
  }

  getState(): S {
    return getSnapshot(this.node);
  }

  setState(state: S): void {
    const policy = this.onInvalidSnapshot;
    if (policy !== undefined) {
      const type = getType(this.node);
      // `typecheck` and `validate` check in every build; `applySnapshot` only with type checking.
      if (policy === "throw") typecheck(type, state);
      else {
        const errors = type.validate(state, [{ path: "", type }]);
        if (errors.length > 0) {
          if (policy !== "skip") policy(errors, state);
          return;
        }
      }
    }
    const stop = listenToReorderedLists(this.node, state);
    try {
      applySnapshot(this.node, state);
    } finally {
      stop();
    }
  }

  /**
   * MST runs snapshot listeners in a MobX reaction whose error handler rethrows, which skips
   * MobX's own cleanup: the batch never ends and every reaction in the process stops. So what
   * `onStoreChange` throws is logged here instead, as MobX logs what its reactions throw.
   */
  subscribe(onStoreChange: () => void): Unsubscribe {
    return onSnapshot(this.node, () => {
      try {
        onStoreChange();
      } catch (error) {
        console.error(
          "[homeostate] syncing a local change of a MobX-State-Tree node failed:",
          error,
        );
      }
    });
  }
}

/**
 * Creates a MobX-State-Tree adapter that syncs a tree node through its snapshots.
 * Snapshots go to the backend once per action, and remote changes are applied
 * with `applySnapshot`, so instances with identifiers are reconciled in place.
 *
 * Pass `onInvalidSnapshot` to check each remote state against the node's type in every build,
 * and to decide what happens to one that does not fit; see `MobxStateTreeAdapterOptions`.
 *
 * @param node - The tree node to sync; usually the root instance
 * @param options - `onInvalidSnapshot`, for a remote state that does not fit the node's type
 *
 * @example
 * ```typescript
 * import { types } from 'mobx-state-tree';
 * import * as Y from 'yjs';
 * import { createYjsBackend } from '@homeostate/crdt-yjs';
 *
 * const Counter = types
 *   .model({ count: 0 })
 *   .actions((self) => ({ increment() { self.count++; } }));
 *
 * const counter = Counter.create();
 * const adapter = createMobxStateTreeAdapter(counter);
 * const backend = createYjsBackend(new Y.Doc(), 'shared');
 * const engine = createSyncEngine({ backend, adapter });
 * engine.connect();
 * counter.increment();
 * ```
 */
export function createMobxStateTreeAdapter<S extends JsonObjectInput>(
  node: SnapshotNode<S>,
  options: MobxStateTreeAdapterOptions = {},
): StoreAdapter<S> {
  return new MobxStateTreeAdapter(node, options);
}
