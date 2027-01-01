import { expect, it } from 'vitest';
import {
  layoutGraph,
  packScene,
  PlacementError,
  reconcilePlacement,
  type LayoutTransaction,
  type NodePosition,
  type NodeSlot,
  type PlacementClaim,
  type PlacementConflict,
  type PlacementPruned,
  type PlacementReconciliation,
  type PlacementState,
  type PlacementUndoFailure,
  type ReconcilePlacementOptions,
  type SceneSnapshot,
} from '../src/layout.js';
import {
  createPlacement,
  type PlacementDraft,
  type PlacementReason,
} from '../src/layout/placement.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';

const root = { id: 'root', parentId: null };
const unit = (id: string) => ({ id, containerId: root.id });
const slot = (localU: number, localV = 1): NodeSlot => ({
  explicitContainerId: root.id,
  localU,
  localV,
});
const row = (nodeId: string, localU: number, localV = 1) => ({ nodeId, ...slot(localU, localV) });

function board(ids = ['A', 'B', 'C'], size = 9) {
  return packScene(
    layoutGraph(
      { containers: [root], nodes: ids.map(unit), edges: [], landmarks: [] },
      { minFreeSlots: size - ids.length, reserveRatio: 0 },
    ),
  );
}

function open(snapshot: SceneSnapshot, state?: PlacementState) {
  return createPlacement(
    validateSceneSnapshot(snapshot, { collectTargets: true }),
    state?.baseKey ?? 'v1',
    state,
  );
}

function commit(draft: PlacementDraft | PlacementReason) {
  if (typeof draft === 'string') {
    throw new Error(draft);
  }
  draft.commit();
  return draft.transaction;
}

function saved(nodePins: NodePosition[], automaticSlots: NodePosition[] = []): PlacementState {
  return { baseKey: 'v1', revision: 1, patch: { nodePins }, automaticSlots, undoOf: null };
}

function json<T>(input: T) {
  return JSON.parse(JSON.stringify(input)) as T;
}

function catchError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected call to throw');
}

function expectRangeErrorOnly(run: () => unknown) {
  const error = catchError(run);
  expect(error).toBeInstanceOf(RangeError);
  expect(error).not.toBeInstanceOf(PlacementError);
}

function expectInvalidInitial(run: () => unknown) {
  const error = catchError(run);
  expect(error).toBeInstanceOf(PlacementError);
  expect((error as PlacementError).code).toBe('invalid-initial');
}

function expectDeepFrozen(value: unknown, seen = new Set<unknown>()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return;
  }
  seen.add(value);
  expect(Object.isFrozen(value)).toBe(true);
  for (const child of Object.values(value)) {
    expectDeepFrozen(child, seen);
  }
}

function propose(
  snapshot: SceneSnapshot,
  state: PlacementState,
  transaction: LayoutTransaction | null = null,
  fixedNodeIds: string[] = [],
) {
  const result = reconcilePlacement(snapshot, { baseKey: 'v2', state, transaction, fixedNodeIds });
  expectDeepFrozen(result);
  expect(open(snapshot, json(result.state)).save()).toStrictEqual(result.state);
  return result;
}

it('resolves priorities before occupancy and preserves automatic chains, cycles and returns', () => {
  const snapshot = board();
  const pin = row('A', 3);
  const displaced = row('B', 1);
  const single = propose(snapshot, saved([pin]));
  expect(single.state.automaticSlots).toEqual([displaced]);
  expect(propose(snapshot, saved([pin], [displaced])).state).toEqual(single.state);
  const competing = saved([pin, row('B', 3), row('C', 3)]);
  const contested = propose(snapshot, competing);
  expect(contested.conflicts.map((c) => c.reason)).toEqual(Array(3).fill('contested'));
  expect(contested.applied).toEqual([]);
  const fixed = propose(snapshot, competing, null, ['B']);
  expect(fixed.conflicts).toEqual([
    { nodeId: 'A', place: { slot: slot(3), pinned: true }, reason: 'fixed', occupantId: 'B' },
    { nodeId: 'B', place: { slot: slot(3), pinned: true }, reason: 'fixed', occupantId: null },
    { nodeId: 'C', place: { slot: slot(3), pinned: true }, reason: 'fixed', occupantId: 'B' },
  ]);
  const losing = propose(snapshot, saved([pin], [row('C', 3)]));
  expect(losing.conflicts).toEqual([
    { nodeId: 'C', place: { slot: slot(3), pinned: false }, reason: 'occupied', occupantId: 'A' },
  ]);
  expect(losing.state).toEqual(single.state);

  const chain = [pin, row('B', 5)];
  const blocked = propose(snapshot, saved([], chain));
  expect(blocked.conflicts).toEqual([
    { nodeId: 'A', place: { slot: slot(3), pinned: false }, reason: 'occupied', occupantId: 'B' },
    { nodeId: 'B', place: { slot: slot(5), pinned: false }, reason: 'occupied', occupantId: 'C' },
  ]);
  expect(blocked.displaced).toEqual([]);
  for (const end of [row('C', 1), row('C', 1, 3)]) {
    const result = propose(snapshot, saved([], [...chain, end]));
    expect(result.applied).toHaveLength(3);
    expect(result.state.automaticSlots).toEqual([...chain, end]);
  }
  const home = propose(snapshot, saved([row('A', 1)], [row('B', 3)]));
  expect(home.applied).toHaveLength(2);
  expect(home.state.patch.nodePins).toEqual([row('A', 1)]);
  expect(home.state.automaticSlots).toEqual([]);
});

it('treats a new owner, kind, lost cell or protected object separately from missing IDs', () => {
  const graph = layoutGraph(
    {
      containers: [root, { id: 'child', parentId: root.id }],
      nodes: [
        unit('__proto__'),
        unit('constructor'),
        { ...unit('wide'), footprint: [2, 1] },
        { id: 'B', containerId: 'child' },
      ],
      landmarks: [{ ...unit('C'), kind: 'fixture' }],
      edges: [],
    },
    { origin: { u: 2 ** 46, v: -(2 ** 47) } },
  );
  const snapshot = packScene(graph);
  const model = open(snapshot);
  const claims = saved([
    row('gone', 1),
    row('C', 1),
    row('B', 3),
    row('wide', 1),
    row('root', 1),
    { nodeId: '__proto__', ...model.slotFor('C')! },
    row('constructor', Number.MAX_SAFE_INTEGER),
  ]);
  const result = propose(snapshot, claims, null, ['wide', 'constructor']);
  expect(result.pruned.map(({ nodeId, reason }) => [nodeId, reason])).toEqual([
    ['B', 'reparented'],
    ['C', 'unsupported'],
    ['constructor', 'outside'],
    ['gone', 'missing'],
    ['root', 'unsupported'],
    ['wide', 'unsupported'],
  ]);
  expect(result.conflicts).toEqual([
    {
      nodeId: '__proto__',
      place: { slot: model.slotFor('C')!, pinned: true },
      reason: 'fixed',
      occupantId: 'C',
    },
  ]);
  expect(result.state.patch.nodePins).toEqual([]);
  const next = reconcilePlacement(board(['gone', 'B', 'C']), { ...result, baseKey: 'v3' });
  expect(next.applied).toEqual([]);
  const earlier = model.slotFor('constructor')!;
  const pin = { nodeId: '__proto__', ...earlier };
  expect(propose(snapshot, saved([pin])).state.patch.nodePins).toEqual([pin]);
});

it('rejects invalid calls and damaged records before producing a partial proposal', () => {
  const snapshot = board();
  const a = row('A', 3);
  const state = saved([a]);
  const options: ReconcilePlacementOptions = { baseKey: 'v2', state, transaction: null };
  const landmarkBoard = packScene(
    layoutGraph({
      containers: [root],
      nodes: [unit('A')],
      edges: [],
      landmarks: [{ ...unit('L'), kind: 'fixture' }],
    }),
  );
  for (const input of [
    null,
    { state, baseKey: 'v2' },
    { ...options, transaction: undefined },
    { ...options, baseKey: '' },
    { ...options, baseKey: 'v1' },
    ...[null, {}, ['A', 'A'], ['root'], ['missing'], new Array<unknown>(1)].map((fixedNodeIds) => ({
      ...options,
      fixedNodeIds,
    })),
  ]) {
    expectRangeErrorOnly(() => reconcilePlacement(snapshot, input as typeof options));
  }
  expectRangeErrorOnly(() =>
    reconcilePlacement(landmarkBoard, { ...options, fixedNodeIds: ['L'] }),
  );
  expectRangeErrorOnly(() => reconcilePlacement({ ...snapshot, leaves: [] }, options));
  const invalid = structuredClone(snapshot);
  Object.assign(invalid.nodes[0]!.attributes, { metric: NaN });
  expectRangeErrorOnly(() => reconcilePlacement(invalid, options));
  const detached = structuredClone(snapshot);
  const buffer = detached.chunks[0]!.origin.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expectRangeErrorOnly(() => reconcilePlacement(detached, options));

  // Reject prototype fallback if a getter removes state or transaction mid-read,
  // and isolate throwing transaction accessors to undo failure only.
  let stateGetterCalls = 0;
  const protoFallback = Object.create({ state, transaction: null }) as Record<string, unknown>;
  Object.defineProperty(protoFallback, 'baseKey', {
    enumerable: true,
    get() {
      stateGetterCalls++;
      delete protoFallback.state;
      return 'v2';
    },
  });
  protoFallback.state = null;
  protoFallback.transaction = null;
  expectRangeErrorOnly(() =>
    reconcilePlacement(snapshot, protoFallback as unknown as ReconcilePlacementOptions),
  );
  expect(stateGetterCalls).toBe(1);

  let txGetterCalls = 0;
  const txFallback = Object.create({ transaction: null }) as Record<string, unknown>;
  Object.defineProperty(txFallback, 'baseKey', {
    enumerable: true,
    get() {
      txGetterCalls++;
      delete txFallback.transaction;
      return 'v2';
    },
  });
  txFallback.state = state;
  txFallback.transaction = null;
  expectRangeErrorOnly(() =>
    reconcilePlacement(snapshot, txFallback as unknown as ReconcilePlacementOptions),
  );
  expect(txGetterCalls).toBe(1);

  const throwingTx: Record<string, unknown> = { baseKey: 'v2', state };
  Object.defineProperty(throwingTx, 'transaction', {
    enumerable: true,
    get() {
      throw new Error('tx boom');
    },
  });
  const isolated = reconcilePlacement(snapshot, throwingTx as unknown as ReconcilePlacementOptions);
  expect(isolated.undoFailure).toEqual({ reason: 'invalid' });
  expect(isolated.state.patch.nodePins).toEqual([a]);

  const from = { slot: slot(1), pinned: false };
  const undoOf = [{ nodeId: 'A', from }];
  for (const raw of [
    null,
    {},
    { ...state, revision: 0 },
    { ...state, baseKey: '' },
    { ...state, revision: 1.5 },
    { ...state, revision: Number.MAX_SAFE_INTEGER + 1 },
    saved([a, a]),
    saved([a], [a]),
    saved(new Array<NodePosition>(1)),
    saved([row('', 1)]),
    saved([row('A', Infinity)]),
    saved([row('A', 1.5)]),
    saved([Object.create(a) as NodePosition]),
    { ...state, undoOf, revision: Number.MAX_SAFE_INTEGER },
    { ...state, undoOf: [...undoOf, ...undoOf] },
    { ...state, undoOf: [{ nodeId: 'B', from }] },
    { ...state, undoOf: [{ nodeId: 'A', from: { ...from, slot: slot(3) } }] },
    { ...state, undoOf: [...undoOf, { nodeId: 'B', from: { slot: slot(3), pinned: true } }] },
    { ...state, undoOf: [...undoOf, { nodeId: 'B', from: { slot: slot(5), pinned: false } }] },
  ]) {
    expectInvalidInitial(() =>
      reconcilePlacement(snapshot, { ...options, state: raw as PlacementState }),
    );
  }
  const zero = propose(snapshot, { ...saved([]), revision: -0 });
  expect(zero.state.revision).toBe(0);
  expect(propose(snapshot, saved([row('A', -0)])).pruned[0]!.place.slot.localU).toBe(0);
});

it('rebinds one move through two updates, without using the previous snapshot on undo', () => {
  const original = open(board());
  const tx = commit(original.move('A', slot(5, 5)));
  const next = board(['A', 'E', 'B']);
  const one = propose(next, original.save(), tx);
  expect(one.transaction).toEqual({ ...tx, baseKey: 'v2' });
  expect(one.transaction!.inverse).not.toBe(tx.inverse);
  expect(Object.isFrozen(one.transaction!.forward[0].to.slot)).toBe(true);
  expect(Object.isFrozen(one.applied[0])).toBe(true);
  expect(one.state.revision).toBe(1);
  expect(one.undoFailure).toBeNull();
  const third = board(['A', 'B', 'E', 'F']);
  const result = reconcilePlacement(third, { ...json(one), baseKey: 'v3' });
  const reopened = open(third, json(result.state));
  expect(reopened.undo(tx)).toBe('stale');
  expect(reopened.undo(one.transaction!)).toBe('stale');
  expect(reopened.save()).toStrictEqual(result.state);
  const undo = commit(reopened.undo(json(result.transaction!)));
  expect(undo.forward).toEqual(tx.inverse);
  expect(reopened.undo(result.transaction!)).toBe('stale');
  expect(reopened.save()).toEqual({ ...open(third).save(), baseKey: 'v3', revision: 2 });
  expect(reopened.get('E')).toEqual(open(third).get('E'));
});

it('keeps the pin but discards a blocked or out-of-grid inverse permanently', () => {
  const model = open(board());
  const tx = commit(model.move('A', slot(5, 5)));
  const next = board(['E', 'B', 'A']);
  const occupied = propose(next, model.save(), tx);
  expect(occupied.undoFailure).toEqual({
    reason: 'occupied',
    nodeId: 'A',
    slot: slot(1),
    occupantId: 'E',
  });
  expect(occupied.transaction).toBeNull();
  expect(occupied.state).toEqual(propose(next, model.save()).state);
  const reopened = open(next, occupied.state);
  expect(reopened.undo(tx)).toBe('stale');
  expect(reopened.save()).toEqual(occupied.state);
  expect(reopened.get('E')).toEqual({ slot: slot(1), pinned: false });
  const restored = reconcilePlacement(board(), { ...occupied, baseKey: 'v3' });
  expect(restored.state.patch.nodePins).toEqual([row('A', 5, 5)]);
  expect(restored.state.undoOf).toBeNull();
  expect(restored.transaction).toBeNull();
  const back = commit(model.move('A', slot(1)));
  const smaller = propose(board(['A', 'B'], 2), model.save(), back);
  expect(smaller.undoFailure).toEqual({ reason: 'outside', nodeId: 'A' });
  expect(smaller.state.patch.nodePins).toEqual([row('A', 1)]);
});

it('preserves both modes on a full field, including an implicit automatic partner', () => {
  const full = board(['A', 'B'], 2);
  const reversed = board(['B', 'A'], 2);
  for (const pinned of [[], [row('A', 1)], [row('B', 3)], [row('A', 1), row('B', 3)]]) {
    const model = open(full, saved(pinned));
    const tx = commit(model.swap('A', 'B', 1));
    const result = propose(reversed, model.save(), tx);
    expect(result.undoFailure).toBeNull();
    expect(result.state.automaticSlots).toEqual([]);
    const current = open(reversed, json(result.state));
    commit(current.undo(result.transaction!));
    expect(current.save().revision).toBe(3);
    for (const { nodeId, from } of tx.forward) {
      expect(current.get(nodeId)).toEqual(from);
    }
    expect(current.save().automaticSlots).toHaveLength(2 - pinned.length);
  }

  const model = open(full);
  commit(model.swap('A', 'B', 0));
  const tx = commit(model.swap('A', 'B', 1));
  const state = model.save();
  expect(state.automaticSlots).toEqual([]);
  for (const transaction of [tx, null]) {
    const result = propose(reversed, state, transaction);
    expect(result.applied).toContainEqual({ nodeId: 'B', place: { slot: slot(3), pinned: false } });
    expect(result.state.automaticSlots).toEqual([row('B', 3)]);
    expect(result.undoFailure).toEqual(transaction ? null : { reason: 'missing-transaction' });
    if (transaction) {
      const reopened = open(reversed, json(result.state));
      commit(reopened.undo(json(result.transaction!)));
      expect(reopened.get('A')).toEqual(tx.forward[0].from);
      expect(reopened.get('B')).toEqual(tx.forward[1]!.from);
    }
  }
  const implicitBlocked = propose(board(['A', 'E', 'B'], 3), state, tx);
  expect(implicitBlocked.conflicts).toEqual([
    { nodeId: 'B', place: { slot: slot(3), pinned: false }, reason: 'occupied', occupantId: 'E' },
  ]);
  expect(implicitBlocked.undoFailure).toEqual({ reason: 'changed', nodeId: 'B' });
  const implicitMissing = propose(board(['A', 'E'], 2), state, tx);
  expect(implicitMissing.pruned).toEqual([
    { nodeId: 'B', place: { slot: slot(3), pinned: false }, reason: 'missing' },
  ]);
  expect(implicitMissing.undoFailure).toEqual({ reason: 'missing', nodeId: 'B' });
  expectInvalidInitial(() => open(reversed, state));
});

it('checks final occupancy, pin mode, pinned moves, numeric slot order and nested undo', () => {
  // Final occupancy after distribution governs undo: an evicted node blocks the
  // return slot, while a base occupant that moves away via its own pin frees it.
  const moved = open(board(['A', 'C'], 4));
  commit(moved.move('C', slot(3, 3)));
  commit(moved.move('C', slot(3, 1)));
  const moveA = commit(moved.move('A', slot(1, 3)));
  const state = moved.save();
  // On v2: A@(1,1), D@(3,1), B@(3,3), C@(1,3) -> pin C@(3,1) evicts D onto A's return slot (1,1).
  const v2 = board(['A', 'D', 'B', 'C'], 4);
  const blockedByEvicted = propose(v2, state, moveA);
  expect(blockedByEvicted.displaced).toEqual([
    {
      nodeId: 'D',
      from: { slot: slot(3, 1), pinned: false },
      to: { slot: slot(1, 1), pinned: false },
    },
  ]);
  expect(blockedByEvicted.undoFailure).toEqual({
    reason: 'occupied',
    nodeId: 'A',
    slot: slot(1, 1),
    occupantId: 'D',
  });

  // Base occupant B at A's return slot (1,1) moves via its own pin to free (1,3), freeing (1,1).
  const freedBase = open(board(['A', 'B'], 4));
  commit(freedBase.move('B', slot(1, 3)));
  const moveA2 = commit(freedBase.move('A', slot(3, 3)));
  const freedV2 = board(['B', 'C', 'A'], 4);
  const freed = propose(freedV2, freedBase.save(), moveA2);
  expect(freed.undoFailure).toBeNull();
  const freedOpen = open(freedV2, json(freed.state));
  commit(freedOpen.undo(json(freed.transaction!)));
  expect(freedOpen.get('A')).toEqual({ slot: slot(1, 1), pinned: false });

  // Unit landmark occupying the return slot blocks undo.
  const landmarkReturn = packScene(
    layoutGraph(
      {
        containers: [root],
        nodes: ['A'].map(unit),
        edges: [],
        landmarks: [{ ...unit('L'), kind: 'fixture' }],
      },
      { minFreeSlots: 2, reserveRatio: 0 },
    ),
  );
  const lmSlot = open(landmarkReturn).slotFor('L')!;
  expect(lmSlot).not.toEqual(slot(1, 1));
  const lmV1 = board(['B', 'A'], 4);
  const lmModel = open(lmV1);
  // In lmV1, A starts at (3, 1); align with landmarkReturn's L slot directly.
  const lmStart = lmModel.get('A')!.slot;
  expect(lmStart).toEqual(lmSlot);
  const lmMove = commit(lmModel.move('A', slot(1, 3)));
  const lmResult = propose(landmarkReturn, lmModel.save(), lmMove);
  expect(lmResult.undoFailure).toEqual({
    reason: 'occupied',
    nodeId: 'A',
    slot: lmSlot,
    occupantId: 'L',
  });

  // Contested pin on the initiator's own new base slot keeps the coordinates but
  // drops pinned: true -> undoFailure must be 'changed'.
  const contestedBase = open(board(['A'], 4));
  const moveTo31 = commit(contestedBase.move('A', slot(3, 1)));
  const contestedState: PlacementState = {
    ...contestedBase.save(),
    patch: { nodePins: [row('A', 3, 1), row('C', 3, 1)] },
  };
  const sameSlotUnpinned = propose(board(['B', 'A', 'C'], 4), contestedState, moveTo31);
  expect(sameSlotUnpinned.conflicts).toEqual([
    { nodeId: 'A', place: { slot: slot(3, 1), pinned: true }, reason: 'contested' },
    { nodeId: 'C', place: { slot: slot(3, 1), pinned: true }, reason: 'contested' },
  ]);
  expect(sameSlotUnpinned.undoFailure).toEqual({ reason: 'changed', nodeId: 'A' });

  // Move from an already pinned slot preserves pinned: true on undo after reconciliation.
  const pinnedMoveModel = open(board(['A', 'B'], 4));
  commit(pinnedMoveModel.move('A', slot(1, 3)));
  const secondMove = commit(pinnedMoveModel.move('A', slot(3, 3)));
  const pinnedMoved = propose(board(['A', 'B'], 4), pinnedMoveModel.save(), secondMove);
  expect(pinnedMoved.undoFailure).toBeNull();
  const pinnedReopened = open(board(['A', 'B'], 4), json(pinnedMoved.state));
  commit(pinnedReopened.undo(json(pinnedMoved.transaction!)));
  expect(pinnedReopened.get('A')).toEqual({ slot: slot(1, 3), pinned: true });
  expect(pinnedReopened.save().patch.nodePins).toEqual([row('A', 1, 3)]);

  // Released slots must sort numerically (2 before 10), not lexicographically ("10" < "2").
  const wide = board(
    Array.from({ length: 12 }, (_, i) => `N${String(i).padStart(2, '0')}`),
    12,
  );
  const wideModel = open(wide);
  // N02 is at slot index 2, N10 is at slot index 10; pin both onto N00 and N01 to evict N00 and N01.
  const s0 = wideModel.slotFor('N00')!;
  const s1 = wideModel.slotFor('N01')!;
  const s2 = wideModel.slotFor('N02')!;
  const s10 = wideModel.slotFor('N10')!;
  const numericOrder = propose(
    wide,
    saved([
      { nodeId: 'N02', ...s0 },
      { nodeId: 'N10', ...s1 },
    ]),
  );
  expect(numericOrder.displaced).toEqual([
    { nodeId: 'N00', from: { slot: s0, pinned: false }, to: { slot: s2, pinned: false } },
    { nodeId: 'N01', from: { slot: s1, pinned: false }, to: { slot: s10, pinned: false } },
  ]);

  // Reconcile and undo inside a nested child container across PlacementMode and origin changes.
  const nested = (mode: 'separated' | 'docked', origin: { u: number; v: number }) =>
    packScene(
      layoutGraph(
        {
          containers: [root, { id: 'child', parentId: root.id }],
          nodes: [
            unit('R0'),
            { id: 'C0', containerId: 'child' },
            { id: 'C1', containerId: 'child' },
          ],
          landmarks: [],
          edges: [],
        },
        { placementMode: () => mode, minFreeSlots: 2, reserveRatio: 0, origin },
      ),
    );
  const nestedV1 = nested('separated', { u: 0, v: 0 });
  const nestedModel = open(nestedV1);
  const nestedTx = commit(nestedModel.swap('C0', 'C1', 0));
  const nestedV2 = nested('docked', { u: 120, v: -80 });
  const nestedProposal: PlacementReconciliation = propose(nestedV2, nestedModel.save(), nestedTx);
  const typedClaim: PlacementClaim | undefined = nestedProposal.applied[0];
  const typedPruned: readonly PlacementPruned[] = nestedProposal.pruned;
  const typedConflicts: readonly PlacementConflict[] = nestedProposal.conflicts;
  const typedFailure: PlacementUndoFailure | null = nestedProposal.undoFailure;
  expect(typedClaim?.nodeId).toBe('C0');
  expect(typedPruned).toEqual([]);
  expect(typedConflicts).toEqual([]);
  expect(typedFailure).toBeNull();
  const nestedOpen = open(nestedV2, json(nestedProposal.state));
  commit(nestedOpen.undo(json(nestedProposal.transaction!)));
  expect(nestedOpen.get('C0')).toEqual(nestedTx.forward[0].from);
  expect(nestedOpen.get('C1')).toEqual(nestedTx.forward[1]!.from);
});

it('declines the whole exchange if the partner is lost, fixed or moved by another occupant', () => {
  const model = open(board());
  const tx = commit(model.swap('A', 'B', 0));
  const state = model.save();
  const child = { id: 'child', parentId: root.id };
  const reparented = packScene(
    layoutGraph({
      containers: [root, child],
      nodes: [unit('A'), { id: 'B', containerId: 'child' }],
      edges: [],
      landmarks: [],
    }),
  );
  const landmark = packScene(
    layoutGraph({
      containers: [root],
      nodes: [unit('A')],
      edges: [],
      landmarks: [{ ...unit('B'), kind: 'fixture' }],
    }),
  );
  for (const [snapshot, reason] of [
    [board(['A', 'E']), 'missing'],
    [landmark, 'unsupported'],
    [reparented, 'reparented'],
    [board(['E', 'C', 'A', 'B']), 'changed'],
    [board(), 'fixed'],
  ] as const) {
    const result = propose(snapshot, state, tx, reason === 'fixed' ? ['B'] : []);
    expect(result.undoFailure).toEqual({ reason, nodeId: 'B' });
    expect(result.transaction).toBeNull();
    expect(result.state.undoOf).toBeNull();
    if (reason === 'missing' || reason === 'changed') {
      expect(result.state.patch.nodePins).toEqual([row('A', 3)]);
    }
  }
  const single = open(board());
  const singleMove = commit(single.move('A', slot(5, 5)));
  expect(propose(board(['B', 'C']), single.save(), singleMove).undoFailure).toEqual({
    reason: 'missing',
    nodeId: 'A',
  });
  expect(propose(board(), single.save(), singleMove, ['A']).undoFailure).toEqual({
    reason: 'fixed',
    nodeId: 'A',
  });
});

it('uses the editor rejection order for a mismatched transaction and never consumes valid places', () => {
  const snapshot = board();
  const model = open(snapshot);
  const tx = commit(model.move('A', slot(5, 5)));
  const state = model.save();
  const [step] = tx.forward;
  const [reverse] = tx.inverse;
  const automatic = { ...step.to, pinned: false };
  const other = { ...step.from, pinned: true };
  for (const [transaction, reason] of [
    [{ ...tx, revision: 2 }, 'stale'],
    [{ ...tx, baseKey: 'wrong' }, 'stale'],
    [{ ...tx, inverse: tx.forward }, 'invalid'],
    [
      { ...tx, forward: [{ ...step, to: automatic }], inverse: [{ ...reverse, from: automatic }] },
      'invalid',
    ],
    [{ ...tx, forward: [{ ...step, from: other }], inverse: [{ ...reverse, to: other }] }, 'stale'],
  ] as const) {
    const result = propose(snapshot, state, transaction);
    expect(result.undoFailure).toEqual({ reason });
    expect(result.state).toEqual({ ...state, baseKey: 'v2', undoOf: null });
    expect(model.undo(transaction)).toBe(reason);
  }
  const inverse = commit(model.undo(tx));
  expect(model.undo(inverse)).toBe('stale');
  expect(propose(snapshot, model.save(), inverse).undoFailure).toEqual({ reason: 'stale' });
  const revision = Number.MAX_SAFE_INTEGER - 1;
  const last = propose(snapshot, { ...state, revision }, { ...tx, revision });
  const reopened = open(snapshot, last.state);
  commit(reopened.undo(last.transaction!));
  const end = reconcilePlacement(snapshot, {
    baseKey: 'v3',
    state: reopened.save(),
    transaction: null,
  });
  expect(end.state.revision).toBe(Number.MAX_SAFE_INTEGER);
  expect(open(snapshot, end.state).swap('A', 'B', end.state.revision)).toBe('invalid');
});
