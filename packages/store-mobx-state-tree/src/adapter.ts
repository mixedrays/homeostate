import { transaction } from "mobx";
import {
  applyPatch,
  applySnapshot,
  escapeJsonPath,
  getChildType,
  getEnv,
  getIdentifier,
  getSnapshot,
  getType,
  hasEnv,
  hasParent,
  isMapType,
  isStateTreeNode,
  onPatch,
  onSnapshot,
  typecheck,
  type IAnyStateTreeNode,
  type IAnyType,
  type IStateTreeNode,
  type IType,
} from "mobx-state-tree";
import {
  jsonEqual,
  type JsonObjectInput,
  type StoreAdapter,
  type Unsubscribe,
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
   * to. A state that fails the check is never applied, not even its valid parts:
   * - `'throw'`: throws MST's type check error, as MST's `typecheck` does. The engine hands it to
   *   `onError` with the source `'store'`; without `onError` it reaches the provider that
   *   delivered the change, and `connect()` throws it
   * - `'skip'`: leaves the node as it is and reports nothing. `applySnapshot` can still throw for a
   *   state that passes the check, such as one with a map entry under another key than its identifier
   * - a function: called with MST's validation errors and the state, and the node is left as it
   *   is. What it throws goes where `'throw'`'s error goes
   *
   * Without it, `applySnapshot` decides. In development it throws a type check error. With type
   * checking disabled, as in production (details in the package's docs):
   * - most values, such as a wrong type in a list item, are applied unchecked
   * - a property with a default or an optional `snapshotProcessor` can reset, for every peer
   * - a value outside a union, `null` for a model or an item without its identifier can throw
   *
   * A rejected state stays in the backend, and the node keeps its own state. While the backend
   * holds an invalid value, every later remote state is rejected too. If the rejection did not
   * throw, the next local change writes the node's state over it, for every peer: all of those
   * changes are lost, the valid ones included. If it threw, local changes stay unsent until the
   * merged state fits the type. Peers on different versions of the model need a migration strategy,
   * such as `types.snapshotProcessor` or a version key, to avoid this.
   */
  onInvalidSnapshot?:
    | "throw"
    | "skip"
    | ((errors: SnapshotValidationError[], snapshot: unknown) => void);
}

const isObject = (value: unknown): value is object =>
  value !== null && typeof value === "object";

/** `item`'s identifier at `attribute` as MST keeps it, a string; `undefined` without one */
const identifierIn = (
  item: unknown,
  attribute: string | undefined,
): string | undefined => {
  const id: unknown =
    attribute !== undefined && isObject(item)
      ? (item as Record<string, unknown>)[attribute]
      : undefined;
  return typeof id === "string" || typeof id === "number"
    ? String(id)
    : undefined;
};

/**
 * The state tree node of `node` at `key`, if it holds one. Call it only where the snapshot holds an
 * object: reading a `types.reference`, a string there, throws if its target is gone.
 */
const childNode = (
  node: IAnyStateTreeNode,
  key: string | number,
): IAnyStateTreeNode | undefined => {
  const child: unknown = isMapType(getType(node))
    ? (node as unknown as Map<string, unknown>).get(String(key))
    : (node as Record<string | number, unknown>)[key];
  return isStateTreeNode(child) ? child : undefined;
};

/**
 * Adds to `found` the lists under `node` whose items `next` reorders, `current` being `node`'s
 * snapshot. Walks only what changed, as `next` keeps every unchanged object of `current`.
 */
const findReorderedLists = (
  node: IAnyStateTreeNode,
  current: unknown,
  next: unknown,
  found: IAnyStateTreeNode[],
): void => {
  if (current === next || !isObject(current) || !isObject(next)) return;
  const visit = (key: string | number, from: unknown, to: unknown): void => {
    if (from === to || !isObject(from)) return;
    const child = childNode(node, key);
    if (child) findReorderedLists(child, from, to, found);
  };
  if (!Array.isArray(current) || !Array.isArray(next)) {
    if (Array.isArray(current) || Array.isArray(next)) return;
    const before = current as Record<string, unknown>;
    for (const [key, value] of Object.entries(next))
      visit(key, before[key], value);
    return;
  }
  const items = node as unknown as readonly unknown[];
  if (current.length === next.length) {
    const changed: number[] = [];
    for (let i = 0; i < current.length; i++) {
      if (current[i] === next[i] || !isObject(current[i])) continue;
      const item = items[i];
      const id = isStateTreeNode(item) ? getIdentifier(item) : null;
      // Without an identifier, MST recreates a changed item in any case.
      if (id === null) continue;
      if (identifierIn(next[i], getType(item).identifierAttribute) !== id) {
        // The listener covers the lists under this one too.
        found.push(node);
        return;
      }
      changed.push(i);
    }
    for (const i of changed) visit(i, current[i], next[i]);
    return;
  }
  // MST matches the items of a list whose length changes by identifier: pair each changed item.
  const kept = new Set<unknown>(next);
  const indexOf = new Map<string, number>();
  const attributes = new Set<string | undefined>();
  for (let i = 0; i < current.length; i++) {
    if (kept.has(current[i]) || !isObject(current[i])) continue;
    const item = items[i];
    const id = isStateTreeNode(item) ? getIdentifier(item) : null;
    if (id === null) continue;
    indexOf.set(id, i);
    attributes.add(getType(item).identifierAttribute);
  }
  if (indexOf.size === 0) return;
  for (const item of next)
    for (const attribute of attributes) {
      const id = identifierIn(item, attribute);
      const i = id === undefined ? undefined : indexOf.get(id);
      if (i !== undefined) visit(i, current[i], item);
    }
};

/**
 * MST 7.4 and 8.0 apply a snapshot to an array of unchanged length index by index, so after a
 * reorder each index gets another identifier and every node there is destroyed and recreated.
 * While the array or a parent has a patch listener, they match children by identifier instead, as
 * MST 9 does for a reorder. So a no-op listener goes on each list `next` reorders, for the time of
 * the apply.
 */
const listenToReorderedLists = <S extends JsonObjectInput>(
  node: SnapshotNode<S>,
  next: S,
): (() => void) => {
  const lists: IAnyStateTreeNode[] = [];
  findReorderedLists(node, getSnapshot(node), next, lists);
  const stops = lists.map((list) => onPatch(list, () => {}));
  return () => {
    for (const stop of stops) stop();
  };
};

/**
 * Repairs what a failed apply of `next` broke under `node` and applying `before`, its old snapshot,
 * does not, since no snapshot shows it: destroyed nodes and wrong list paths. Creates the instance
 * of every node it looks at, which runs the hooks of new ones.
 */
const repairNodes = (
  node: IAnyStateTreeNode,
  before: object,
  next: unknown,
): void => {
  const applied = (isObject(next) ? next : {}) as Record<string, unknown>;
  const current = getSnapshot(node) as Record<string, unknown>;
  let holdsNodes = false;
  for (const [key, value] of Object.entries(before)) {
    // A child that `next` kept has another snapshot if it was created again with this node.
    if (!isObject(value) || (applied[key] === value && current[key] === value))
      continue;
    const child = childNode(node, key);
    if (child === undefined) continue;
    holdsNodes = true;
    if (hasParent(child)) {
      repairNodes(child, value, applied[key]);
      continue;
    }
    // With type checking disabled, MST destroys a model whose identifier or type changes before it
    // creates the new one. If that throws, the destroyed one stays in the tree, ignores local
    // changes, and makes the next apply to it throw.
    const env: unknown = hasEnv(node) ? getEnv(node) : undefined;
    applyPatch(node, {
      op: "replace",
      path: `/${escapeJsonPath(key)}`,
      value: getChildType(node, key).create(value, env),
    });
  }
  if (!holdsNodes || !Array.isArray(before)) return;
  // MST gives items their new index before a later one throws, and `destroy(item)` removes what is
  // at that index. Without a patch listener, MST 7.4 and 8.0 skip an item that is the same, wrong
  // path or not.
  const stop = onPatch(node, () => {});
  try {
    applySnapshot(node, (node as unknown[]).slice());
  } finally {
    stop();
  }
};

/**
 * The snapshots that undoing a failed apply left. MST reports them as new, though they equal the
 * ones before. Taken for a local change, each would make the engine retry the apply, which leaves
 * another one, until MobX gives up after 100.
 */
const leftByFailedApply = new WeakSet<object>();

/**
 * MST's errors for a value of a wrong type. Others, such as the one for a map entry under another
 * key, depend on more than the value.
 */
const TYPE_ERROR =
  /^\[mobx-state-tree\] (Error while converting|No matching type for union)/;

/** An apply that threw a type error */
interface Rejection<S> {
  /** The node's snapshot before the apply */
  before: S;
  state: S;
  mismatchPaths: string;
  error: Error;
}

class MobxStateTreeAdapter<
  S extends JsonObjectInput,
> implements StoreAdapter<S> {
  private node: SnapshotNode<S>;
  private onInvalidSnapshot: MobxStateTreeAdapterOptions["onInvalidSnapshot"];
  /** The last snapshot the listeners heard of; a node with another one has a change to report. */
  private reported: S | undefined;
  /** The last apply, if it threw a type error */
  private rejection: Rejection<S> | undefined;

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
    if (this.rejection && this.isSameRejection(state, this.rejection))
      throw this.rejection.error;
    this.rejection = undefined;
    // In one batch, so that no reaction sees the partly applied state.
    transaction(() => {
      const before = getSnapshot(this.node);
      try {
        this.apply(state);
      } catch (error) {
        if (error instanceof Error && TYPE_ERROR.test(error.message))
          this.rejection = {
            before,
            state,
            mismatchPaths: this.mismatchPaths(state),
            error,
          };
        this.restore(before, state);
        if (before === this.reported || leftByFailedApply.has(before))
          leftByFailedApply.add(getSnapshot(this.node));
        throw error;
      }
    });
  }

  /**
   * Whether MST would reject `state` for the same value again. The engine retries a failed apply
   * with each local change. Each retry would create the removed nodes again, and a hook of theirs
   * that makes a local change later, as when it has loaded data, would cause the next, without end.
   */
  private isSameRejection(state: S, rejection: Rejection<S>): boolean {
    const { before, state: rejected } = rejection;
    for (const key of Object.keys({ ...before, ...rejected }) as (keyof S)[])
      if (
        before[key] !== rejected[key] &&
        !jsonEqual(state[key], rejected[key])
      )
        return false;
    // Whether `state` fits the type does not tell: in production, MST also applies values that do
    // not, and a rejected value can fit later, with another key or with a type that loads.
    return (
      rejection.mismatchPaths !== "" &&
      this.mismatchPaths(state) === rejection.mismatchPaths
    );
  }

  /** The paths of the values in `state` that do not fit the type; `""` if none are known */
  private mismatchPaths(state: S): string {
    const type = getType(this.node);
    try {
      return type
        .validate(state, [{ path: "", type }])
        .map(({ context }) => context.map(({ path }) => path).join("/"))
        .join();
    } catch {
      // Thrown for a value that the dispatcher of a union knows no type for.
      return "";
    }
  }

  /** Undoes a failed apply of `state`, which kept every property MST assigned before the throw. */
  private restore(before: S, state: S): void {
    const repair = () => repairNodes(this.node, before, state);
    const undo = () => {
      try {
        this.apply(before);
      } catch {
        // `apply` reads items, which runs the hooks of new ones, and those may throw.
        applySnapshot(this.node, before);
      }
    };
    // The repair runs the hooks of the nodes that `undo` created again, so that what they change
    // is no local change later. The second `undo` reverts it, except in items without an
    // identifier, which each apply creates again.
    for (const step of [repair, undo, repair, undo, repair])
      try {
        step();
      } catch {
        // A hook may throw; the error to report is still the apply's.
      }
  }

  private apply(state: S): void {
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
    this.reported ??= getSnapshot(this.node);
    return onSnapshot(this.node, (snapshot) => {
      if (leftByFailedApply.has(snapshot)) return;
      this.reported = snapshot;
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
 * with `applySnapshot`, so instances with identifiers are reconciled in place. A remote state it
 * throws for leaves the node as it was.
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
