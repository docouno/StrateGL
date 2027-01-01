import { check, forEachDense, isPlainObject, own } from '../guards.js';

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

export function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function integer(value: unknown): value is number {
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

export function readSlot(raw: unknown): NodeSlot {
  check(isPlainObject(raw), 'Invalid node slot');
  const explicitContainerId = own(raw, 'explicitContainerId');
  const localU = own(raw, 'localU');
  const localV = own(raw, 'localV');
  check(id(explicitContainerId) && integer(localU) && integer(localV), 'Invalid node slot');
  return Object.freeze({ explicitContainerId, localU: localU || 0, localV: localV || 0 });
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

export function mapSteps<T>(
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

export interface SavedPlacement {
  readonly baseKey: string;
  readonly revision: number;
  readonly changes: Map<string, NodePlace>;
  readonly undoOf: PlacementState['undoOf'];
  readonly implicit: { nodeId: string; place: NodePlace } | undefined;
}

/** Check the saved operation without consulting either layout or the external transaction. */
export function readPlacementState(raw: unknown): SavedPlacement {
  check(isPlainObject(raw), 'Invalid placement state');
  const baseKey = own(raw, 'baseKey');
  const revision = own(raw, 'revision');
  const patch = own(raw, 'patch');
  const previous = own(raw, 'undoOf');
  check(
    id(baseKey) && integer(revision) && revision >= 0 && isPlainObject(patch),
    'Invalid placement state',
  );

  const changes = new Map<string, NodePlace>();
  function collect(row: unknown, pinned: boolean) {
    const slot = readSlot(row);
    const nodeId = own(row as object, 'nodeId');
    check(id(nodeId) && !changes.has(nodeId), 'Invalid node position');
    changes.set(nodeId, Object.freeze({ slot, pinned }));
  }
  forEachDense(own(patch, 'nodePins'), 'node pins', (row) => collect(row, true));
  forEachDense(own(raw, 'automaticSlots'), 'automatic slots', (row) => collect(row, false));
  check(revision > 0 || !changes.size, 'Unexpected initial changes');

  const undoOf = previous === null ? null : readParticipants(previous, readPrior);
  let implicit: { nodeId: string; place: NodePlace } | undefined;
  if (undoOf) {
    check(revision > 0 && revision < Number.MAX_SAFE_INTEGER, 'Invalid undo revision');
    const [a, b] = undoOf;
    const first = changes.get(a.nodeId);
    check(
      !!first?.pinned &&
        first.slot.explicitContainerId === a.from.slot.explicitContainerId &&
        !sameSlot(first.slot, a.from.slot),
      'Invalid undo initiator',
    );
    if (b) {
      // A swap can return its automatic partner to the base, leaving no saved row.
      let other = changes.get(b.nodeId);
      if (!other) {
        other = Object.freeze({ slot: a.from.slot, pinned: false });
        implicit = { nodeId: b.nodeId, place: other };
      }
      check(isExchange({ ...a, to: first }, { ...b, to: other }), 'Inconsistent exchange binding');
    }
  }
  return { baseKey, revision: revision || 0, changes, undoOf, implicit };
}

export function matchTransaction(
  raw: unknown,
  baseKey: string,
  revision: number,
  binding: PlacementState['undoOf'],
  get: (nodeId: string) => NodePlace | null | undefined,
): LayoutTransaction | 'invalid' | 'stale' {
  let tx: LayoutTransaction;
  try {
    tx = readTransaction(raw);
  } catch {
    return 'invalid';
  }
  if (tx.baseKey !== baseKey || tx.revision !== revision || !binding) {
    return 'stale';
  }
  if (!tx.forward[0].to.pinned) {
    return 'invalid';
  }
  if (
    binding.length !== tx.forward.length ||
    !tx.forward.every(({ nodeId, from, to }, i) => {
      const prior = binding[i]!;
      const current = get(nodeId);
      return (
        nodeId === prior.nodeId &&
        samePlace(from, prior.from) &&
        !!current &&
        samePlace(to, current)
      );
    })
  ) {
    return 'stale';
  }
  return tx;
}

export function byNodeId(a: { nodeId: string }, b: { nodeId: string }): number {
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

export function savePlacement(
  baseKey: string,
  revision: number,
  changes: ReadonlyMap<string, NodePlace>,
  undoOf: PlacementState['undoOf'],
): PlacementState {
  const pins: NodePosition[] = [];
  const automatic: NodePosition[] = [];
  for (const [nodeId, { slot, pinned }] of changes) {
    (pinned ? pins : automatic).push(Object.freeze({ nodeId, ...slot }));
  }
  const patch = Object.freeze({ nodePins: Object.freeze(pins.sort(byNodeId)) });
  return Object.freeze({
    baseKey,
    revision,
    patch,
    automaticSlots: Object.freeze(automatic.sort(byNodeId)),
    undoOf,
  });
}
