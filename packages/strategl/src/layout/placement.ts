import { check, forEachDense, isPlainObject, own } from '../guards.js';
import type { LayoutLeaf, Point } from './model.js';
import { routingSlot } from './route-index.js';
import { SLOT_PITCH } from './shelves.js';
import type { ValidatedSnapshotStructure } from './validate-snapshot.js';

/** Lower corner in world units relative to the explicit owner's primary fragment. */
export interface NodeSlot {
  readonly explicitContainerId: string;
  readonly localU: number;
  readonly localV: number;
}

export interface NodePin extends NodeSlot {
  readonly nodeId: string;
}

export interface LayoutPatch {
  readonly nodePins: readonly NodePin[];
}

export interface NodePlace {
  readonly slot: NodeSlot;
  readonly pinned: boolean;
}

export interface PlacementStep {
  readonly nodeId: string;
  readonly from: NodePlace;
  readonly to: NodePlace;
}

/** One accepted operation. Revision identifies the resulting arrangement. */
export interface LayoutTransaction {
  readonly baseKey: string;
  readonly revision: number;
  readonly forward: PlacementStep;
  readonly inverse: PlacementStep;
}

/** Save with the latest move transaction to allow undo after reopening the same base. */
export interface PlacementState {
  readonly baseKey: string;
  readonly revision: number;
  readonly patch: LayoutPatch;
  readonly undoOf: { readonly nodeId: string; readonly from: NodePlace } | null;
}

export type PlacementErrorCode = 'invalid-initial';

export class PlacementError extends RangeError {
  constructor(
    readonly code: PlacementErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PlacementError';
  }
}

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
  readonly point: Point;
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
  undo(transaction: LayoutTransaction): PlacementDraft | PlacementReason;
  save(): PlacementState;
  forEachPin(visit: (nodeId: string, point: Point) => void): void;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function sameSlot(a: NodeSlot, b: NodeSlot): boolean {
  return (
    a.explicitContainerId === b.explicitContainerId &&
    a.localU === b.localU &&
    a.localV === b.localV
  );
}

function samePlace(a: NodePlace, b: NodePlace): boolean {
  return a.pinned === b.pinned && sameSlot(a.slot, b.slot);
}

function readSlot(raw: unknown): NodeSlot {
  check(isPlainObject(raw), 'Invalid node slot');
  const explicitContainerId = own(raw, 'explicitContainerId');
  const localU = own(raw, 'localU');
  const localV = own(raw, 'localV');
  check(id(explicitContainerId) && integer(localU) && integer(localV), 'Invalid node slot');
  return Object.freeze({ explicitContainerId, localU, localV });
}

function readPlace(raw: unknown): NodePlace {
  check(isPlainObject(raw), 'Invalid node place');
  const slot = readSlot(own(raw, 'slot'));
  const pinned = own(raw, 'pinned');
  check(typeof pinned === 'boolean', 'Invalid placement mode');
  return Object.freeze({ slot, pinned });
}

function readStep(raw: unknown): PlacementStep {
  check(isPlainObject(raw), 'Invalid placement step');
  const nodeId = own(raw, 'nodeId');
  check(id(nodeId), 'Invalid placement step ID');
  return { nodeId, from: readPlace(own(raw, 'from')), to: readPlace(own(raw, 'to')) };
}

function readTransaction(raw: unknown): LayoutTransaction {
  check(isPlainObject(raw), 'Invalid placement transaction');
  const baseKey = own(raw, 'baseKey');
  const revision = own(raw, 'revision');
  const forward = readStep(own(raw, 'forward'));
  const inverse = readStep(own(raw, 'inverse'));
  check(
    id(baseKey) &&
      integer(revision) &&
      revision > 0 &&
      forward.nodeId === inverse.nodeId &&
      samePlace(forward.from, inverse.to) &&
      samePlace(forward.to, inverse.from) &&
      !sameSlot(forward.from.slot, forward.to.slot),
    'Invalid placement transaction',
  );
  return { baseKey, revision, forward, inverse };
}

interface Field {
  readonly origin: Point;
  readonly grid: NonNullable<LayoutLeaf['grid']>;
  readonly occupied: Map<number, string>;
}

function localSlot(explicitContainerId: string, origin: Point, u: number, v: number): NodeSlot {
  return Object.freeze({ explicitContainerId, localU: u - origin.u, localV: v - origin.v });
}

function worldPoint(origin: Point, slot: NodeSlot): Point {
  return { u: origin.u + slot.localU, v: origin.v + slot.localV };
}

function slotIndex(field: Field, slot: NodeSlot): number {
  const point = worldPoint(field.origin, slot);
  return routingSlot(field.grid, point.u, point.v);
}

function insideUnit(offset: number, count: number): boolean {
  return offset >= 0 && offset < count * SLOT_PITCH && offset % SLOT_PITCH < 1;
}

/** Requires captured targets and fully validated routing geometry, even without a visible route. */
export function createPlacement(
  validated: ValidatedSnapshotStructure,
  baseKey: string,
  initial?: PlacementState,
): PlacementModel {
  check(id(baseKey), 'Expected a nonempty placement baseKey');
  const { captured, targets, routing } = validated;
  check(!!captured && !!targets && !!routing, 'Placement requires a resident grid');
  const { slots, nodeCount, containerCount } = targets;
  const fields = new Map<string, Field>();
  const base = new Array<NodeSlot | null>(nodeCount + captured.landmarks.length).fill(null);
  const pins = new Map<string, NodeSlot>();
  let revision = 0;
  let undoOf: PlacementState['undoOf'] = null;

  for (const { logicalContainerId, grid } of captured.leaves) {
    if (grid) {
      const { u, v } = routing.ends.get(logicalContainerId)!;
      fields.set(logicalContainerId, { origin: { u, v }, grid, occupied: new Map() });
    }
  }
  for (let rank = 0; rank < base.length; rank++) {
    const row = rank < nodeCount ? captured.nodes[rank]! : captured.landmarks[rank - nodeCount]!;
    const end = routing.ends.get(row.id)!;
    if (end.spanU === 1 && end.spanV === 1) {
      const field = fields.get(row.containerId)!;
      base[rank] = localSlot(row.containerId, field.origin, end.u, end.v);
      field.occupied.set(routingSlot(field.grid, end.u, end.v), row.id);
    }
  }

  function source(nodeId: string): PlacementReason | null {
    if (!id(nodeId)) {
      return 'invalid';
    }
    const index = slots.get(nodeId);
    if (index === undefined) {
      return 'unknown';
    }
    const rank = index - containerCount;
    return rank >= 0 && rank < nodeCount && base[rank] ? null : 'unsupported';
  }

  function original(nodeId: string): NodeSlot {
    return base[slots.get(nodeId)! - containerCount]!;
  }

  function slotFor(nodeId: string): NodeSlot | null {
    const index = slots.get(nodeId);
    if (index === undefined || index < containerCount) {
      return null;
    }
    return pins.get(nodeId) ?? base[index - containerCount] ?? null;
  }

  function get(nodeId: string): NodePlace | null {
    if (source(nodeId)) {
      return null;
    }
    const pin = pins.get(nodeId);
    return Object.freeze({ slot: pin ?? original(nodeId), pinned: pin !== undefined });
  }

  function world(slot: NodeSlot): Point {
    return worldPoint(fields.get(slot.explicitContainerId)!.origin, slot);
  }

  function slotAt(nodeId: string, u: number, v: number): NodeSlot | null {
    if (source(nodeId)) {
      return null;
    }
    const { explicitContainerId } = original(nodeId);
    const { grid, origin } = fields.get(explicitContainerId)!;
    const du = u - grid.u;
    const dv = v - grid.v;
    if (!insideUnit(du, grid.columns) || !insideUnit(dv, grid.rows)) {
      return null;
    }
    return localSlot(explicitContainerId, origin, grid.u + Math.floor(du), grid.v + Math.floor(dv));
  }

  function destination(nodeId: string, slot: NodeSlot): PlacementReason | null {
    const owner = original(nodeId).explicitContainerId;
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

  function restore(raw: unknown): void {
    check(isPlainObject(raw) && own(raw, 'baseKey') === baseKey, 'Placement base mismatch');
    const saved = own(raw, 'revision');
    const patch = own(raw, 'patch');
    const previous = own(raw, 'undoOf');
    check(integer(saved) && saved >= 0 && isPlainObject(patch), 'Invalid placement state');

    // A pin may claim the base slot of another pinned node in either input order.
    forEachDense(own(patch, 'nodePins'), 'node pins', (pin) => {
      const slot = readSlot(pin);
      const nodeId = own(pin as object, 'nodeId');
      check(saved > 0 && id(nodeId) && !source(nodeId) && !pins.has(nodeId), 'Invalid node pin');
      const from = original(nodeId);
      check(from.explicitContainerId === slot.explicitContainerId, 'Invalid pin owner');
      const field = fields.get(from.explicitContainerId)!;
      field.occupied.delete(slotIndex(field, from));
      pins.set(nodeId, slot);
    });
    for (const [nodeId, slot] of pins) {
      const field = fields.get(slot.explicitContainerId)!;
      const address = slotIndex(field, slot);
      check(address >= 0 && !field.occupied.has(address), 'Invalid or occupied pin slot');
      field.occupied.set(address, nodeId);
    }

    if (previous !== null) {
      check(isPlainObject(previous), 'Invalid undo binding');
      const nodeId = own(previous, 'nodeId');
      const from = readPlace(own(previous, 'from'));
      check(
        saved > 0 &&
          saved < Number.MAX_SAFE_INTEGER &&
          id(nodeId) &&
          pins.has(nodeId) &&
          !destination(nodeId, from.slot) &&
          (from.pinned || sameSlot(original(nodeId), from.slot)),
        'Inconsistent undo binding',
      );
      undoOf = Object.freeze({ nodeId, from });
    }
    revision = saved || 0;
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

  function draft(nodeId: string, from: NodePlace, to: NodePlace, undo: boolean): PlacementDraft {
    const before = revision;
    const transaction = Object.freeze({
      baseKey,
      revision: before + 1,
      forward: Object.freeze({ nodeId, from, to }),
      inverse: Object.freeze({ nodeId, from: to, to: from }),
    });
    const nextUndo = undo ? null : Object.freeze({ nodeId, from });
    const field = fields.get(to.slot.explicitContainerId)!;
    const point = worldPoint(field.origin, to.slot);
    const oldAddress = slotIndex(field, from.slot);
    const nextAddress = routingSlot(field.grid, point.u, point.v);
    return {
      transaction,
      point,
      commit() {
        check(revision === before, 'Stale placement draft');
        field.occupied.delete(oldAddress);
        field.occupied.set(nextAddress, nodeId);
        if (to.pinned) {
          pins.set(nodeId, to.slot);
        } else {
          pins.delete(nodeId);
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
      return draft(nodeId, get(nodeId)!, Object.freeze({ slot, pinned: true }), false);
    },
    undo(raw) {
      const before = revision;
      let tx: LayoutTransaction;
      try {
        tx = readTransaction(raw);
      } catch {
        return 'invalid';
      }
      const { nodeId, from, to } = tx.forward;
      if (
        revision !== before ||
        tx.baseKey !== baseKey ||
        tx.revision !== revision ||
        !undoOf ||
        nodeId !== undoOf.nodeId ||
        !samePlace(from, undoOf.from)
      ) {
        return 'stale';
      }
      if (!to.pinned || revision >= Number.MAX_SAFE_INTEGER) {
        return 'invalid';
      }
      const current = get(nodeId)!;
      if (!samePlace(to, current)) {
        return 'stale';
      }
      return destination(nodeId, from.slot) ?? draft(nodeId, current, from, true);
    },
    save() {
      const nodePins = Array.from(pins, ([nodeId, slot]) => Object.freeze({ nodeId, ...slot }));
      nodePins.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
      const patch = Object.freeze({ nodePins: Object.freeze(nodePins) });
      return Object.freeze({ baseKey, revision, patch, undoOf });
    },
    forEachPin(visit) {
      for (const [nodeId, slot] of pins) {
        visit(nodeId, world(slot));
      }
    },
  };
}
