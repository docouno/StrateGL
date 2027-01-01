import { check, forEachDense, isPlainObject, own } from '../guards.js';
import { indexPlacement, slotIndex, type Field, type PlacementGrid } from './placement-grid.js';
import {
  byNodeId,
  id,
  matchTransaction,
  PlacementError,
  readPlacementState,
  samePlace,
  sameSlot,
  savePlacement,
  type LayoutTransaction,
  type NodePlace,
  type NodeSlot,
  type PlacementState,
  type PlacementStep,
  type SavedPlacement,
} from './placement-state.js';
import type { SceneSnapshot } from './snapshot.js';
import { validateSceneSnapshot } from './validate-snapshot.js';

export interface ReconcilePlacementOptions {
  /** A fresh identity for the supplied snapshot, distinct from state.baseKey. */
  readonly baseKey: string;
  readonly state: PlacementState;
  /** Latest accepted move or swap transaction to rebind, or null when there is no undo. */
  readonly transaction: LayoutTransaction | null;
  /** Nodes that must stay at the new base positions, independent of editing permissions. */
  readonly fixedNodeIds?: readonly string[];
}

export interface PlacementClaim {
  readonly nodeId: string;
  readonly place: NodePlace;
}

type LostNode = 'missing' | 'unsupported' | 'reparented';

export type PlacementPruned = PlacementClaim & { readonly reason: LostNode | 'outside' };

export type PlacementConflict =
  | (PlacementClaim & { readonly reason: 'occupied'; readonly occupantId: string })
  | (PlacementClaim & {
      readonly reason: 'fixed';
      /** Null when nodeId itself is protected; otherwise the fixed node or unit landmark occupying the slot. */
      readonly occupantId: string | null;
    })
  | (PlacementClaim & { readonly reason: 'contested' });

export type PlacementUndoFailure =
  | { readonly reason: 'missing-transaction' | 'invalid' | 'stale' }
  | { readonly reason: LostNode | 'fixed' | 'changed' | 'outside'; readonly nodeId: string }
  | {
      readonly reason: 'occupied';
      readonly nodeId: string;
      readonly slot: NodeSlot;
      readonly occupantId: string;
    };

export interface PlacementReconciliation {
  readonly state: PlacementState;
  readonly transaction: LayoutTransaction | null;
  readonly applied: readonly PlacementClaim[];
  readonly pruned: readonly PlacementPruned[];
  readonly conflicts: readonly PlacementConflict[];
  /** Every automatic difference from the new base, including applied automatic claims. */
  readonly displaced: readonly PlacementStep[];
  readonly undoFailure: PlacementUndoFailure | null;
}

const INVALID_TRANSACTION = Object.freeze({});

function lostNode(grid: PlacementGrid, nodeId: string, slot: NodeSlot): LostNode | null {
  const reason = grid.source(nodeId);
  if (reason) {
    return reason === 'unknown' ? 'missing' : 'unsupported';
  }
  return grid.original(nodeId)!.explicitContainerId === slot.explicitContainerId
    ? null
    : 'reparented';
}

// A null entry rejects every contender, including any later one. A contested pin
// leaves its target open to automatic claims.
function uniqueTargets(
  field: Field,
  claims: readonly PlacementClaim[],
  pinned: boolean,
  conflicts: PlacementConflict[],
  pins?: ReadonlyMap<number, PlacementClaim | null>,
) {
  const targets = new Map<number, PlacementClaim | null>();
  for (const claim of claims) {
    if (claim.place.pinned !== pinned) {
      continue;
    }
    const address = slotIndex(field, claim.place.slot);
    const pin = pins?.get(address);
    if (pin) {
      conflicts.push(Object.freeze({ ...claim, reason: 'occupied', occupantId: pin.nodeId }));
      continue;
    }
    const previous = targets.get(address);
    if (previous === undefined) {
      targets.set(address, claim);
    } else {
      if (previous) {
        conflicts.push(Object.freeze({ ...previous, reason: 'contested' }));
      }
      conflicts.push(Object.freeze({ ...claim, reason: 'contested' }));
      targets.set(address, null);
    }
  }
  return targets;
}

function assignField(
  grid: PlacementGrid,
  field: Field,
  claims: readonly PlacementClaim[],
  applied: PlacementClaim[],
  conflicts: PlacementConflict[],
  changes: Map<string, NodePlace>,
) {
  const { occupied } = field;
  const pins = uniqueTargets(field, claims, true, conflicts);
  const automatic = uniqueTargets(field, claims, false, conflicts, pins);
  const accepted = new Map<string, PlacementClaim>();
  for (const targets of [pins, automatic]) {
    for (const claim of targets.values()) {
      if (claim) {
        accepted.set(claim.nodeId, claim);
      }
    }
  }

  // Assume all unique requests can leave their bases. A stationary occupant
  // blocks the automatic request for its slot, then the request for that
  // author's slot, and so on. Cycles and chains ending in a vacancy survive.
  const blocked: Array<{ readonly claim: PlacementClaim; readonly occupantId: string }> = [];
  for (const [address, claim] of automatic) {
    const occupant = occupied.get(address);
    if (claim && occupant !== undefined && !accepted.has(occupant)) {
      blocked.push({ claim, occupantId: occupant });
    }
  }
  for (const { claim, occupantId } of blocked) {
    accepted.delete(claim.nodeId);
    conflicts.push(Object.freeze({ ...claim, reason: 'occupied', occupantId }));
    const next = automatic.get(slotIndex(field, grid.original(claim.nodeId)!));
    if (next) {
      blocked.push({ claim: next, occupantId: claim.nodeId });
    }
  }

  const released = new Map<number, NodeSlot>();
  for (const { nodeId } of accepted.values()) {
    const base = grid.original(nodeId)!;
    const address = slotIndex(field, base);
    occupied.delete(address);
    released.set(address, base);
  }
  const evicted: string[] = [];
  for (const claim of accepted.values()) {
    const { nodeId, place } = claim;
    const address = slotIndex(field, place.slot);
    const occupant = occupied.get(address);
    if (occupant !== undefined) {
      check(place.pinned, 'Automatic placement cannot displace a node');
      evicted.push(occupant);
    }
    released.delete(address);
    occupied.set(address, nodeId);
    applied.push(claim);
    if (place.pinned || !sameSlot(place.slot, grid.original(nodeId)!)) {
      changes.set(nodeId, place);
    }
  }
  // Each replacement freed one base slot. Assign only from this set, even
  // when the field contains a large reserve with earlier addresses.
  if (evicted.length) {
    check(evicted.length <= released.size, 'Missing replacement slot');
    const slots = [...released.keys()].sort((a, b) => a - b);
    evicted.sort().forEach((nodeId, i) => {
      const address = slots[i]!;
      changes.set(nodeId, Object.freeze({ slot: released.get(address)!, pinned: false }));
      occupied.set(address, nodeId);
    });
  }
}

function distribute(grid: PlacementGrid, saved: SavedPlacement, fixed: ReadonlySet<string>) {
  const applied: PlacementClaim[] = [];
  const pruned: PlacementPruned[] = [];
  const conflicts: PlacementConflict[] = [];
  const displaced: PlacementStep[] = [];
  const changes = new Map<string, NodePlace>();
  const groups = new Map<Field, PlacementClaim[]>();
  for (const [nodeId, place] of saved.changes) {
    const { slot } = place;
    const reason = lostNode(grid, nodeId, slot);
    if (reason) {
      pruned.push(Object.freeze({ nodeId, place, reason }));
      continue;
    }
    const field = grid.fields.get(slot.explicitContainerId)!;
    const address = slotIndex(field, slot);
    if (address < 0) {
      pruned.push(Object.freeze({ nodeId, place, reason: 'outside' }));
      continue;
    }
    const occupant = field.occupied.get(address);
    const selfFixed = fixed.has(nodeId);
    if (selfFixed || (occupant !== undefined && (fixed.has(occupant) || !grid.isNode(occupant)))) {
      conflicts.push(
        Object.freeze({
          nodeId,
          place,
          reason: 'fixed',
          occupantId: selfFixed ? null : occupant!,
        }),
      );
      continue;
    }
    let group = groups.get(field);
    if (!group) {
      group = [];
      groups.set(field, group);
    }
    group.push(Object.freeze({ nodeId, place }));
  }
  for (const [field, claims] of groups) {
    assignField(grid, field, claims, applied, conflicts, changes);
  }
  for (const [nodeId, to] of changes) {
    if (!to.pinned) {
      const from = Object.freeze({ slot: grid.original(nodeId)!, pinned: false });
      displaced.push(Object.freeze({ nodeId, from, to }));
    }
  }
  return {
    changes,
    applied: Object.freeze(applied.sort(byNodeId)),
    pruned: Object.freeze(pruned.sort(byNodeId)),
    conflicts: Object.freeze(conflicts.sort(byNodeId)),
    displaced: Object.freeze(displaced.sort(byNodeId)),
  };
}

// Undo is a check on the completed arrangement. It never reserves a vacancy.
function checkUndo(
  raw: unknown,
  saved: SavedPlacement,
  grid: PlacementGrid,
  fixed: ReadonlySet<string>,
  changes: ReadonlyMap<string, NodePlace>,
): LayoutTransaction | PlacementUndoFailure | null {
  if (raw === null) {
    return saved.undoOf ? { reason: 'missing-transaction' } : null;
  }
  const tx = matchTransaction(raw, saved.baseKey, saved.revision, saved.undoOf, (id) =>
    saved.changes.get(id),
  );
  if (typeof tx === 'string') {
    return { reason: tx };
  }
  for (const { nodeId, to } of tx.forward) {
    const reason = lostNode(grid, nodeId, to.slot);
    if (reason) {
      return { reason, nodeId };
    }
    if (fixed.has(nodeId)) {
      return { reason: 'fixed', nodeId };
    }
  }
  for (const { nodeId, to } of tx.forward) {
    const current = changes.get(nodeId) ?? { slot: grid.original(nodeId)!, pinned: false };
    if (!samePlace(to, current)) {
      return { reason: 'changed', nodeId };
    }
  }
  const field = grid.fields.get(tx.forward[0].to.slot.explicitContainerId)!;
  for (const { nodeId, to } of tx.inverse) {
    if (slotIndex(field, to.slot) < 0) {
      return { reason: 'outside', nodeId };
    }
  }
  for (const {
    nodeId,
    to: { slot },
  } of tx.inverse) {
    const occupantId = field.occupied.get(slotIndex(field, slot));
    if (occupantId !== undefined && !tx.inverse.some((step) => step.nodeId === occupantId)) {
      return { reason: 'occupied', nodeId, slot, occupantId };
    }
  }
  return tx;
}

/** Propose placements on a new resident grid. Install state on this same
 * snapshot and persist it together with transaction only after acceptance. */
export function reconcilePlacement(
  snapshot: SceneSnapshot,
  options: ReconcilePlacementOptions,
): PlacementReconciliation {
  check(
    isPlainObject(options) &&
      Object.hasOwn(options, 'state') &&
      Object.hasOwn(options, 'transaction'),
    'Expected saved placement and transaction',
  );
  const baseKey = own(options, 'baseKey');
  check(id(baseKey), 'Expected a nonempty placement baseKey');
  check(Object.hasOwn(options, 'transaction'), 'Expected saved placement and transaction');
  let raw: unknown;
  try {
    raw = own(options, 'transaction');
  } catch {
    raw = INVALID_TRANSACTION;
  }
  check(raw !== undefined, 'Expected saved placement and transaction');
  const fixedIds = own(options, 'fixedNodeIds');
  check(Object.hasOwn(options, 'state'), 'Expected saved placement and transaction');
  let saved: SavedPlacement;
  try {
    saved = readPlacementState(own(options, 'state'));
  } catch (cause) {
    throw new PlacementError('invalid-initial', 'Invalid saved placement state', { cause });
  }
  check(baseKey !== saved.baseKey, 'Reconciliation requires a new placement baseKey');
  if (saved.implicit) {
    saved.changes.set(saved.implicit.nodeId, saved.implicit.place);
  }
  const grid = indexPlacement(validateSceneSnapshot(snapshot, { collectTargets: true }));
  const fixed = new Set<string>();
  if (fixedIds !== undefined) {
    forEachDense(fixedIds, 'fixed nodes', (nodeId) => {
      check(id(nodeId) && grid.isNode(nodeId) && !fixed.has(nodeId), 'Invalid fixed node');
      fixed.add(nodeId);
    });
  }

  const { changes, ...report } = distribute(grid, saved, fixed);
  const undo = checkUndo(raw, saved, grid, fixed, changes);
  const kept = undo !== null && Object.hasOwn(undo, 'forward');
  const transaction = kept ? Object.freeze({ ...(undo as LayoutTransaction), baseKey }) : null;
  return Object.freeze({
    state: savePlacement(baseKey, saved.revision, changes, transaction ? saved.undoOf : null),
    transaction,
    ...report,
    undoFailure: !kept && undo ? Object.freeze(undo as PlacementUndoFailure) : null,
  });
}
