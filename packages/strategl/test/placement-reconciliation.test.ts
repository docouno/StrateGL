import { expect, it } from 'vitest';
import {
  layoutGraph,
  packScene,
  PlacementError,
  reconcilePlacement,
  type LayoutTransaction,
  type NodePosition,
  type NodeSlot,
  type PlacementState,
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
    validateSceneSnapshot(snapshot, { collectTargets: true, buildRouting: true }),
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

function propose(
  snapshot: SceneSnapshot,
  state: PlacementState,
  transaction: LayoutTransaction | null = null,
  fixedNodeIds: string[] = [],
) {
  const result = reconcilePlacement(snapshot, { baseKey: 'v2', state, transaction, fixedNodeIds });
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
  expect(fixed.conflicts.map((c) => c.reason)).toEqual(Array(3).fill('fixed'));
  const losing = propose(snapshot, saved([pin], [row('C', 3)]));
  expect(losing.conflicts).toMatchObject([{ nodeId: 'C', reason: 'occupied' }]);
  expect(losing.state).toEqual(single.state);

  const chain = [pin, row('B', 5)];
  const blocked = propose(snapshot, saved([], chain));
  expect(blocked.conflicts.map((c) => c.reason)).toEqual(['occupied', 'occupied']);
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
  expect(result.conflicts).toMatchObject([{ nodeId: '__proto__', reason: 'fixed' }]);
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
  const options = { baseKey: 'v2', state, transaction: null };
  for (const input of [
    null,
    { state, baseKey: 'v2' },
    { ...options, baseKey: '' },
    { ...options, baseKey: 'v1' },
    ...[null, {}, ['A', 'A'], ['root'], ['missing'], new Array<unknown>(1)].map((fixedNodeIds) => ({
      ...options,
      fixedNodeIds,
    })),
  ]) {
    expect(() => reconcilePlacement(snapshot, input as typeof options)).toThrow(RangeError);
  }
  expect(() => reconcilePlacement({ ...snapshot, leaves: [] }, options)).toThrow(RangeError);
  const invalid = structuredClone(snapshot);
  Object.assign(invalid.nodes[0]!.attributes, { metric: NaN });
  expect(() => reconcilePlacement(invalid, options)).toThrow(RangeError);
  const detached = structuredClone(snapshot);
  const buffer = detached.chunks[0]!.origin.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expect(() => reconcilePlacement(detached, options)).toThrow(RangeError);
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
    expect(() =>
      reconcilePlacement(snapshot, { ...options, state: raw as PlacementState }),
    ).toThrow(PlacementError);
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
  }
  expect(() => open(reversed, state)).toThrow(PlacementError);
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
