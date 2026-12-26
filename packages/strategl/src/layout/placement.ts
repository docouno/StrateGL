import { check, forEachDense, isPlainObject, own } from '../guards.js';
import type { LayoutLeaf, Point } from './model.js';
import { routingSlot } from './route-index.js';
import type { ValidatedSnapshotStructure } from './validate-snapshot.js';

/** Lower corner in world units relative to the explicit owner's primary fragment. */
export interface NodeSlot {
  readonly explicitContainerId: string;
  readonly localU: number;
  readonly localV: number;
}

export interface NodePosition extends NodeSlot {
  readonly nodeId: string;
}

export interface LayoutPatch {
  readonly nodePins: readonly NodePosition[];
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

/** The initiator comes first, including on undo. */
export type PlacementSteps = readonly [PlacementStep] | readonly [PlacementStep, PlacementStep];

export interface PriorPlace {
  readonly nodeId: string;
  readonly from: NodePlace;
}

/** One accepted operation. Revision identifies the resulting arrangement. */
export interface LayoutTransaction {
  readonly baseKey: string;
  readonly revision: number;
  readonly forward: PlacementSteps;
  readonly inverse: PlacementSteps;
}

/** Save with the latest move or swap transaction to allow undo on the same base. */
export interface PlacementState {
  readonly baseKey: string;
  readonly revision: number;
  readonly patch: LayoutPatch;
  /** Only unpinned nodes away from their original slots. */
  readonly automaticSlots: readonly NodePosition[];
  readonly undoOf: readonly [PriorPlace] | readonly [PriorPlace, PriorPlace] | null;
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

export function samePlace(a: NodePlace, b: NodePlace): boolean {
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

function readPrior(raw: unknown): PriorPlace {
  check(isPlainObject(raw), 'Invalid placement step');
  const nodeId = own(raw, 'nodeId');
  check(id(nodeId), 'Invalid placement step ID');
  return Object.freeze({ nodeId, from: readPlace(own(raw, 'from')) });
}

function readStep(raw: unknown): PlacementStep {
  const prior = readPrior(raw);
  return Object.freeze({ ...prior, to: readPlace(own(raw as object, 'to')) });
}

function readParticipants<T>(
  raw: unknown,
  read: (item: unknown) => T,
): readonly [T] | readonly [T, T] {
  const rows: T[] = [];
  forEachDense(raw, 'placement participants', (item, i) => {
    check(i < 2, 'Too many placement participants');
    rows.push(read(item));
  });
  check(rows.length > 0, 'Missing placement participants');
  return Object.freeze(rows as [T] | [T, T]);
}

function mapSteps<T>(
  steps: PlacementSteps,
  visit: (step: PlacementStep) => T,
): readonly [T] | readonly [T, T] {
  const first = visit(steps[0]);
  return steps.length === 1
    ? Object.freeze([first] as const)
    : Object.freeze([first, visit(steps[1])] as const);
}

function readTransaction(raw: unknown): LayoutTransaction {
  check(isPlainObject(raw), 'Invalid placement transaction');
  const baseKey = own(raw, 'baseKey');
  const revision = own(raw, 'revision');
  const forward = readParticipants(own(raw, 'forward'), readStep);
  const inverse = readParticipants(own(raw, 'inverse'), readStep);
  check(
    id(baseKey) &&
      integer(revision) &&
      revision > 0 &&
      forward.length === inverse.length &&
      forward.every(({ nodeId, from, to }, i) => {
        const reverse = inverse[i]!;
        return (
          nodeId === reverse.nodeId &&
          samePlace(from, reverse.to) &&
          samePlace(to, reverse.from) &&
          !sameSlot(from.slot, to.slot) &&
          from.slot.explicitContainerId === to.slot.explicitContainerId
        );
      }) &&
      (forward.length === 1 || isExchange(forward[0], forward[1])),
    'Invalid placement transaction',
  );
  return { baseKey, revision, forward, inverse };
}

function isExchange(a: PlacementStep, b: PlacementStep): boolean {
  return (
    a.nodeId !== b.nodeId &&
    sameSlot(a.from.slot, b.to.slot) &&
    sameSlot(b.from.slot, a.to.slot) &&
    b.from.pinned === b.to.pinned
  );
}

function sortedPositions(rows: NodePosition[]): readonly NodePosition[] {
  return Object.freeze(
    rows.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)),
  );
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
  const changes = new Map<string, NodePlace>();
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
    return changes.get(nodeId)?.slot ?? base[index - containerCount] ?? null;
  }

  function get(nodeId: string): NodePlace | null {
    if (source(nodeId)) {
      return null;
    }
    return changes.get(nodeId) ?? Object.freeze({ slot: original(nodeId), pinned: false });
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
    const cu = Math.floor(u);
    const cv = Math.floor(v);
    return routingSlot(grid, cu, cv) >= 0 ? localSlot(explicitContainerId, origin, cu, cv) : null;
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

  // The binding and the current places must describe a reversible action.
  // An automatic prior place can itself be the result of an earlier swap.
  function readBinding(raw: unknown): NonNullable<PlacementState['undoOf']> {
    const binding = readParticipants(raw, readPrior);
    const [a, b] = binding;
    const first = get(a.nodeId);
    check(!!first?.pinned, 'Invalid undo initiator');
    if (b) {
      const other = get(b.nodeId);
      check(
        !!other &&
          first.slot.explicitContainerId === other.slot.explicitContainerId &&
          isExchange({ ...a, to: first }, { ...b, to: other }),
        'Inconsistent exchange binding',
      );
    } else {
      check(!destination(a.nodeId, a.from.slot), 'Inconsistent move binding');
    }
    return binding;
  }

  function restore(raw: unknown): void {
    check(isPlainObject(raw) && own(raw, 'baseKey') === baseKey, 'Placement base mismatch');
    const saved = own(raw, 'revision');
    const patch = own(raw, 'patch');
    const previous = own(raw, 'undoOf');
    check(integer(saved) && saved >= 0 && isPlainObject(patch), 'Invalid placement state');

    // Release the entire union first. Either section can claim slots from the other.
    function collect(row: unknown, pinned: boolean) {
      const slot = readSlot(row);
      const nodeId = own(row as object, 'nodeId');
      check(id(nodeId) && !source(nodeId) && !changes.has(nodeId), 'Invalid node position');
      const from = original(nodeId);
      check(from.explicitContainerId === slot.explicitContainerId, 'Invalid position owner');
      check(pinned || !sameSlot(from, slot), 'Redundant automatic position');
      const field = fields.get(from.explicitContainerId)!;
      field.occupied.delete(slotIndex(field, from));
      changes.set(nodeId, Object.freeze({ slot, pinned }));
    }
    forEachDense(own(patch, 'nodePins'), 'node pins', (row) => collect(row, true));
    forEachDense(own(raw, 'automaticSlots'), 'automatic slots', (row) => collect(row, false));
    check(saved > 0 || !changes.size, 'Unexpected initial changes');
    for (const [nodeId, { slot }] of changes) {
      const field = fields.get(slot.explicitContainerId)!;
      const address = slotIndex(field, slot);
      check(address >= 0 && !field.occupied.has(address), 'Invalid or occupied slot');
      field.occupied.set(address, nodeId);
    }

    if (previous !== null) {
      check(saved > 0 && saved < Number.MAX_SAFE_INTEGER, 'Invalid undo revision');
      undoOf = readBinding(previous);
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
          if (to.pinned || !sameSlot(to.slot, original(nodeId))) {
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
      let tx: LayoutTransaction;
      try {
        tx = readTransaction(raw);
      } catch {
        return 'invalid';
      }
      const binding = undoOf;
      if (revision !== before || tx.baseKey !== baseKey || tx.revision !== revision || !binding) {
        return 'stale';
      }
      if (!tx.forward[0].to.pinned) {
        return 'invalid';
      }
      if (
        binding.length !== tx.forward.length ||
        !tx.forward.every(({ nodeId, from, to }, i) => {
          const prior = binding[i]!;
          return (
            nodeId === prior.nodeId &&
            samePlace(from, prior.from) &&
            samePlace(to, get(nodeId)!) &&
            destination(nodeId, to.slot) === 'same'
          );
        })
      ) {
        return 'stale';
      }
      return draft(tx.inverse, true);
    },
    save() {
      const pins: NodePosition[] = [];
      const automatic: NodePosition[] = [];
      for (const [nodeId, { slot, pinned }] of changes) {
        (pinned ? pins : automatic).push(Object.freeze({ nodeId, ...slot }));
      }
      const patch = Object.freeze({ nodePins: sortedPositions(pins) });
      return Object.freeze({
        baseKey,
        revision,
        patch,
        automaticSlots: sortedPositions(automatic),
        undoOf,
      });
    },
    forEachPosition(visit) {
      for (const [nodeId, { slot }] of changes) {
        visit(nodeId, world(slot));
      }
    },
  };
}
