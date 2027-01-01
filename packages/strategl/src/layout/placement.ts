import { check } from '../guards.js';
import type { Point } from './model.js';
import { indexPlacement, localSlot, slotIndex, worldPoint } from './placement-grid.js';
import {
  id,
  integer,
  mapSteps,
  matchTransaction,
  PlacementError,
  readPlacementState,
  readSlot,
  sameSlot,
  savePlacement,
  type LayoutTransaction,
  type NodePlace,
  type NodeSlot,
  type PlacementState,
  type PlacementStep,
  type PlacementSteps,
} from './placement-state.js';
import { routingSlot } from './route-index.js';
import type { ValidatedSnapshotStructure } from './validate-snapshot.js';

export type PlacementReason =
  | 'unknown'
  | 'unsupported'
  | 'denied'
  | 'outside'
  | 'occupied'
  | 'same'
  | 'stale'
  | 'invalid'
  | 'unavailable'
  | 'cancelled';

/** A checked step leaves the index untouched until the scene is ready to publish. */
export interface PlacementDraft {
  readonly transaction: LayoutTransaction;
  readonly positions: ReadonlyMap<string, Point>;
  commit(): void;
}

export interface PlacementModel {
  readonly revision: number;
  get(nodeId: string): NodePlace | null;
  source(nodeId: string): PlacementReason | null;
  /** Includes fixed unit landmarks that can block an otherwise free target. */
  slotFor(id: string): NodeSlot | null;
  slotAt(nodeId: string, u: number, v: number): NodeSlot | null;
  world(slot: NodeSlot): Point;
  check(nodeId: string, destination: NodeSlot): PlacementReason | null;
  move(nodeId: string, destination: NodeSlot): PlacementDraft | PlacementReason;
  exchange(
    nodeId: string,
    otherId: string,
  ): readonly [PlacementStep, PlacementStep] | PlacementReason;
  swap(nodeId: string, otherId: string, expectedRevision: number): PlacementDraft | PlacementReason;
  undo(transaction: LayoutTransaction): PlacementDraft | PlacementReason;
  save(): PlacementState;
  forEachPosition(visit: (nodeId: string, point: Point) => void): void;
}

/** Requires captured targets and fully validated routing geometry, even without a visible route. */
export function createPlacement(
  validated: ValidatedSnapshotStructure,
  baseKey: string,
  initial?: PlacementState,
): PlacementModel {
  check(id(baseKey), 'Expected a nonempty placement baseKey');
  const { fields, original, source } = indexPlacement(validated);
  let changes = new Map<string, NodePlace>();
  let revision = 0;
  let undoOf: PlacementState['undoOf'] = null;

  function slotFor(nodeId: string): NodeSlot | null {
    return changes.get(nodeId)?.slot ?? original(nodeId);
  }

  function get(nodeId: string): NodePlace | null {
    if (source(nodeId)) {
      return null;
    }
    return changes.get(nodeId) ?? Object.freeze({ slot: original(nodeId)!, pinned: false });
  }

  function world(slot: NodeSlot): Point {
    return worldPoint(fields.get(slot.explicitContainerId)!.origin, slot);
  }

  function slotAt(nodeId: string, u: number, v: number): NodeSlot | null {
    if (source(nodeId)) {
      return null;
    }
    const { explicitContainerId } = original(nodeId)!;
    const { grid, origin } = fields.get(explicitContainerId)!;
    const cu = Math.floor(u);
    const cv = Math.floor(v);
    return routingSlot(grid, cu, cv) >= 0 ? localSlot(explicitContainerId, origin, cu, cv) : null;
  }

  function destination(nodeId: string, slot: NodeSlot): PlacementReason | null {
    const owner = original(nodeId)!.explicitContainerId;
    if (owner !== slot.explicitContainerId) {
      return 'outside';
    }
    const field = fields.get(owner)!;
    const address = slotIndex(field, slot);
    if (address < 0) {
      return 'outside';
    }
    const current = field.occupied.get(address);
    return current === undefined ? null : current === nodeId ? 'same' : 'occupied';
  }

  function exchange(
    nodeId: string,
    otherId: string,
  ): readonly [PlacementStep, PlacementStep] | PlacementReason {
    const reason = source(nodeId) ?? source(otherId);
    if (reason) {
      return reason;
    }
    if (nodeId === otherId) {
      return 'same';
    }
    if (revision >= Number.MAX_SAFE_INTEGER - 1) {
      return 'invalid';
    }
    const a = get(nodeId)!;
    const b = get(otherId)!;
    if (a.slot.explicitContainerId !== b.slot.explicitContainerId) {
      return 'outside';
    }
    if (destination(nodeId, a.slot) !== 'same' || destination(otherId, b.slot) !== 'same') {
      return 'stale';
    }
    return Object.freeze([
      Object.freeze({ nodeId, from: a, to: Object.freeze({ slot: b.slot, pinned: true }) }),
      Object.freeze({
        nodeId: otherId,
        from: b,
        to: Object.freeze({ slot: a.slot, pinned: b.pinned }),
      }),
    ] as const);
  }

  function restore(raw: unknown): void {
    const saved = readPlacementState(raw);
    check(saved.baseKey === baseKey, 'Placement base mismatch');
    changes = saved.changes;

    // Release the entire union first. Either section can claim slots from the other.
    for (const [nodeId, { slot, pinned }] of changes) {
      check(!source(nodeId), 'Invalid node position');
      const from = original(nodeId)!;
      check(from.explicitContainerId === slot.explicitContainerId, 'Invalid position owner');
      check(pinned || !sameSlot(from, slot), 'Redundant automatic position');
      const field = fields.get(from.explicitContainerId)!;
      field.occupied.delete(slotIndex(field, from));
    }
    for (const [nodeId, { slot }] of changes) {
      const field = fields.get(slot.explicitContainerId)!;
      const address = slotIndex(field, slot);
      check(address >= 0 && !field.occupied.has(address), 'Invalid or occupied slot');
      field.occupied.set(address, nodeId);
    }
    if (saved.implicit) {
      const { nodeId, place } = saved.implicit;
      check(
        !source(nodeId) && sameSlot(original(nodeId)!, place.slot),
        'Invalid automatic partner',
      );
    }
    if (saved.undoOf?.length === 1) {
      const [move] = saved.undoOf;
      check(!destination(move.nodeId, move.from.slot), 'Inconsistent move binding');
    }
    undoOf = saved.undoOf;
    revision = saved.revision;
  }

  if (initial !== undefined) {
    try {
      restore(initial);
    } catch (cause) {
      throw new PlacementError('invalid-initial', 'Invalid initial placement state for this base', {
        cause,
      });
    }
  }

  function draft(forward: PlacementSteps, undo: boolean): PlacementDraft {
    const before = revision;
    const transaction = Object.freeze({
      baseKey,
      revision: before + 1,
      forward,
      inverse: mapSteps(forward, ({ nodeId, from, to }) =>
        Object.freeze({ nodeId, from: to, to: from }),
      ),
    });
    const nextUndo = undo
      ? null
      : mapSteps(forward, ({ nodeId, from }) => Object.freeze({ nodeId, from }));
    const field = fields.get(forward[0].to.slot.explicitContainerId)!;
    const positions = new Map<string, Point>();
    for (const { nodeId, to } of forward) {
      positions.set(nodeId, worldPoint(field.origin, to.slot));
    }
    return {
      transaction,
      positions,
      commit() {
        check(revision === before, 'Stale placement draft');
        for (const { from } of forward) {
          field.occupied.delete(slotIndex(field, from.slot));
        }
        for (const { nodeId, to } of forward) {
          field.occupied.set(slotIndex(field, to.slot), nodeId);
          if (to.pinned || !sameSlot(to.slot, original(nodeId)!)) {
            changes.set(nodeId, to);
          } else {
            changes.delete(nodeId);
          }
        }
        undoOf = nextUndo;
        revision = transaction.revision;
      },
    };
  }

  function checkedSlot(nodeId: string, raw: NodeSlot): NodeSlot | PlacementReason {
    const reason = source(nodeId);
    if (reason) {
      return reason;
    }
    // Every move leaves a safe revision available to undo it.
    const before = revision;
    if (before >= Number.MAX_SAFE_INTEGER - 1) {
      return 'invalid';
    }
    let slot: NodeSlot;
    try {
      slot = readSlot(raw);
    } catch {
      return 'invalid';
    }
    if (before !== revision) {
      return 'stale';
    }
    return destination(nodeId, slot) ?? slot;
  }

  return {
    get revision() {
      return revision;
    },
    source,
    exchange,
    world,
    slotAt,
    slotFor,
    get,
    check(nodeId, raw) {
      const slot = checkedSlot(nodeId, raw);
      return typeof slot === 'string' ? slot : null;
    },
    move(nodeId, raw) {
      const slot = checkedSlot(nodeId, raw);
      if (typeof slot === 'string') {
        return slot;
      }
      const step = Object.freeze({
        nodeId,
        from: get(nodeId)!,
        to: Object.freeze({ slot, pinned: true }),
      });
      return draft(Object.freeze([step] as const), false);
    },
    swap(nodeId, otherId, expectedRevision) {
      if (!integer(expectedRevision) || expectedRevision < 0) {
        return 'invalid';
      }
      if (expectedRevision !== revision) {
        return 'stale';
      }
      const steps = exchange(nodeId, otherId);
      return typeof steps === 'string' ? steps : draft(steps, false);
    },
    undo(raw) {
      const before = revision;
      const tx = matchTransaction(raw, baseKey, revision, undoOf, get);
      if (typeof tx === 'string') {
        return tx;
      }
      if (
        revision !== before ||
        tx.forward.some(({ nodeId, to }) => destination(nodeId, to.slot) !== 'same')
      ) {
        return 'stale';
      }
      return draft(tx.inverse, true);
    },
    save() {
      return savePlacement(baseKey, revision, changes, undoOf);
    },
    forEachPosition(visit) {
      for (const [nodeId, { slot }] of changes) {
        visit(nodeId, world(slot));
      }
    },
  };
}
