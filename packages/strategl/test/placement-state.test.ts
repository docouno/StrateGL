import { expect, it, vi } from 'vitest';
import { compileWorldPack, Prisms } from '../src/index.js';
import {
  createEdgeRouter,
  layoutGraph,
  packScene,
  PlacementError,
  type GraphLayout,
  type LayoutTransaction,
  type NodePlace,
  type NodeSlot,
  type PlacementState,
} from '../src/layout.js';
import {
  createPlacement,
  type PlacementDraft,
  type PlacementReason,
} from '../src/layout/placement.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import {
  createPlacementRuntime,
  readPlacementOptions,
  type PlacementOptions,
} from '../src/runtime/placement.js';
import { prepareScene } from '../src/runtime/scene.js';

const root = { id: 'root', parentId: null };
const baseKey = 'grid';
const slot = (localU: number, localV: number): NodeSlot => ({
  explicitContainerId: 'root',
  localU,
  localV,
});
const first = slot(1, 1);
const x = slot(1, 3);
const y = slot(3, 3);

function grid(count = 4) {
  return layoutGraph({
    containers: [root],
    nodes: Array.from({ length: count }, (_, i) => ({ id: String(i), containerId: 'root' })),
    landmarks: [],
    edges: [],
  });
}

function validate(layout: GraphLayout) {
  return validateSceneSnapshot(packScene(layout), { collectTargets: true, buildRouting: true });
}

function open(initial?: PlacementState) {
  return createPlacement(validate(grid()), baseKey, initial);
}

function accepted(result: PlacementDraft | PlacementReason) {
  if (typeof result === 'string') {
    throw new Error('Rejected step ' + result);
  }
  result.commit();
  return result.transaction;
}

function reload<T>(data: T): T {
  return JSON.parse(JSON.stringify(data)) as T;
}

it('preserves earlier automatic displacements across reopen, swap undo and move undo', () => {
  const model = open();
  const a = model.get('0')!;
  const b = model.get('1')!;
  const c = model.get('2')!;
  const firstSwap = accepted(model.swap('0', '1', 0));
  const second = accepted(model.swap('0', '2', 1));
  const saved = model.save();
  expect(saved).toEqual({
    baseKey,
    revision: 2,
    patch: { nodePins: [{ nodeId: '0', ...c.slot }] },
    automaticSlots: [
      { nodeId: '1', ...a.slot },
      { nodeId: '2', ...b.slot },
    ],
    undoOf: [
      { nodeId: '0', from: { slot: b.slot, pinned: true } },
      { nodeId: '2', from: c },
    ],
  });
  const restored = open(reload({ ...saved, automaticSlots: saved.automaticSlots.toReversed() }));
  expect(restored.undo(firstSwap)).toBe('stale');
  expect(restored.save()).toStrictEqual(saved);
  const inverse = accepted(restored.undo(reload(second)));
  expect(inverse.forward).toEqual(second.inverse);
  expect(inverse.inverse).toEqual(second.forward);
  expect(restored.undo(inverse)).toBe('stale');
  expect(restored.get('0')).toEqual({ slot: b.slot, pinned: true });
  expect(restored.get('1')).toEqual(a);
  expect(restored.get('2')).toEqual(c);
  expect(restored.save().automaticSlots).toEqual([{ nodeId: '1', ...a.slot }]);
  const move = accepted(restored.move('1', x));
  const next = open(reload(restored.save()));
  accepted(next.undo(reload(move)));
  expect(next.get('1')).toEqual(a);
  expect(next.save().automaticSlots).toEqual([{ nodeId: '1', ...a.slot }]);
  accepted(next.swap('0', '1', next.revision));
  expect(next.save().patch.nodePins).toEqual([{ nodeId: '0', ...a.slot }]);
  expect(next.save().automaticSlots).toEqual([]);
  expect(next.get('1')).toEqual(b);
});

it('swaps on a full grid in either direction and restores all four combinations of modes', () => {
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        { id: 'a', containerId: 'root' },
        { id: 'b', containerId: 'root' },
      ],
      edges: [],
      landmarks: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const field = layout.leaves[0]!.grid!;
  expect(field.rows * field.columns).toBe(2);
  const validated = validate(layout);
  const base = createPlacement(validated, baseKey);
  for (const [id, other] of [
    ['a', 'b'],
    ['b', 'a'],
  ] as const) {
    for (const pinned of [[], [id], [other], [id, other]]) {
      const model = createPlacement(validated, baseKey, {
        ...base.save(),
        revision: 5,
        patch: { nodePins: pinned.map((nodeId) => ({ nodeId, ...base.get(nodeId)!.slot })) },
      });
      const from = model.get(id)!;
      const displaced = model.get(other)!;
      const before = model.save();
      const pending = model.swap(other, id, 5);
      const step = model.swap(id, other, 5);
      expect(model.save()).toEqual(before);
      const tx = accepted(step);
      expect(tx.forward).toEqual([
        { nodeId: id, from, to: { slot: displaced.slot, pinned: true } },
        { nodeId: other, from: displaced, to: { slot: from.slot, pinned: displaced.pinned } },
      ]);
      expect(() => accepted(pending)).toThrow(/Stale/);
      expect(model.swap(id, other, 5)).toBe('stale');
      const restored = createPlacement(validated, baseKey, reload(model.save()));
      expect(restored.get(other)).toEqual(tx.forward[1]!.to);
      expect(restored.get(id)).toEqual(tx.forward[0].to);
      accepted(restored.undo(reload(tx)));
      expect(restored.save()).toEqual({ ...before, revision: 7 });
    }
  }
});

it('stages exactly one change and restores a chain of pins in either order', () => {
  const model = open();
  const initial = model.save();
  const a = model.move('0', x);
  const pending = model.move('1', x);
  expect(a).toMatchObject({ positions: new Map([['0', { u: 1, v: 3 }]]) });
  expect(model.save()).toStrictEqual(initial);
  expect(model.check('1', x)).toBeNull();
  const tx = accepted(a);
  expect(() => accepted(pending)).toThrow(/Stale/);
  expect(model.check('1', x)).toBe('occupied');
  const b = model.get('1')!;
  const last = accepted(model.move('1', first));
  expect(model.undo(tx)).toBe('stale');
  const saved = model.save();
  expect(saved).toEqual({
    baseKey,
    revision: 2,
    patch: {
      nodePins: [
        { nodeId: '0', ...x },
        { nodeId: '1', ...first },
      ],
    },
    automaticSlots: [],
    undoOf: [{ nodeId: '1', from: b }],
  });
  for (const nodePins of [saved.patch.nodePins, saved.patch.nodePins.toReversed()]) {
    const restored = open(reload({ ...saved, patch: { nodePins } }));
    expect(JSON.stringify(restored.save())).toBe(JSON.stringify(saved));
    const positions = new Map<string, { u: number; v: number }>();
    restored.forEachPosition((id, point) => positions.set(id, point));
    expect(positions).toEqual(
      new Map([
        ['0', { u: 1, v: 3 }],
        ['1', { u: 1, v: 1 }],
      ]),
    );
    const inverse = accepted(restored.undo(reload(last)));
    expect(inverse).toEqual({ baseKey, revision: 3, forward: last.inverse, inverse: last.forward });
    expect(restored.undo(last)).toBe('stale');
    expect(restored.undo(inverse)).toBe('stale');
    expect(restored.get('1')).toEqual(b);
    expect(restored.get('0')).toEqual({ slot: x, pinned: true });
    expect(restored.save()).toEqual({
      baseKey,
      revision: 3,
      patch: { nodePins: [{ nodeId: '0', ...x }] },
      automaticSlots: [],
      undoOf: null,
    });
  }
});

it('distinguishes histories with the same revision and pin at the original position', () => {
  const branch = (via: NodeSlot) => {
    const model = open();
    accepted(model.move('0', via));
    const tx = accepted(model.move('0', first));
    return reload({ state: model.save(), tx });
  };
  const a = branch(x);
  const b = branch(y);
  expect(a.state.patch).toEqual(b.state.patch);
  const restored = open(a.state);
  expect(restored.get('0')).toEqual({ slot: first, pinned: true });
  expect(restored.undo(b.tx)).toBe('stale');
  expect(restored.save()).toStrictEqual(a.state);
  accepted(restored.undo(a.tx));
  expect(open(reload(restored.save())).get('0')).toEqual({ slot: x, pinned: true });
});

it('validates both sections, both prior places and the exact operation without losing undo', () => {
  const model = open();
  const c = model.get('2')!;
  const b = model.get('1')!;
  const tx = accepted(model.swap('0', '1', 0));
  const saved = model.save();
  const [a, other] = saved.undoOf!;
  const displaced = saved.automaticSlots[0]!;
  const validated = validate(grid());
  for (const raw of [
    ...[
      undefined,
      null,
      {},
      new Array<unknown>(1),
      [displaced, displaced],
      [{ ...displaced, nodeId: '0' }],
      [{ ...displaced, localU: 1.5 }],
      [{ ...displaced, ...c.slot }],
      [{ ...displaced, ...b.slot }],
      [{ ...displaced, explicitContainerId: 'child' }],
    ].map((automaticSlots) => ({ ...saved, automaticSlots })),
    { ...saved, revision: 0 },
    { ...saved, patch: { nodePins: [] } },
    { ...saved, patch: { nodePins: [displaced] }, automaticSlots: [] },
    {
      ...saved,
      patch: { nodePins: [{ nodeId: '0', ...x }] },
      automaticSlots: [{ nodeId: '1', ...b.slot }],
      undoOf: null,
    },
    ...[
      [],
      [a],
      [a, a],
      [other, a],
      [a, other, other],
      [a, { ...other, nodeId: '2' }],
      [a, { ...other, from: { ...b, pinned: true } }],
      [{ ...a, from: c }, other],
    ].map((undoOf) => ({ ...saved, undoOf })),
  ]) {
    expect(() => createPlacement(validated, baseKey, raw as PlacementState)).toThrow(
      PlacementError,
    );
  }
  const [f, g] = tx.forward;
  const [i, j] = tx.inverse;
  for (const raw of [
    { ...tx, forward: [f] },
    { ...tx, inverse: [j, i] },
    { ...tx, forward: [f, f], inverse: [i, i] },
    { ...tx, forward: [f, g, f] },
    { ...tx, inverse: [i, { ...j, to: c }] },
    { ...tx, forward: [f, { ...g, from: c }], inverse: [i, { ...j, to: c }] },
  ]) {
    expect(model.undo(raw as unknown as LayoutTransaction)).toBe('invalid');
  }
  const manual = (place: NodePlace) => ({ ...place, pinned: true });
  const forged = { nodeId: '1', from: manual(g!.from), to: manual(g!.to) };
  expect(
    model.undo({
      ...tx,
      forward: [f, forged],
      inverse: [i, { nodeId: '1', from: forged.to, to: forged.from }],
    }),
  ).toBe('stale');
  for (const revision of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(model.swap('0', '1', revision)).toBe('invalid');
  }
  expect(model.swap('0', '0', 1)).toBe('same');
  expect(model.swap('0', '', 1)).toBe('invalid');
  expect(model.swap('0', 'unknown', 1)).toBe('unknown');
  expect(model.save()).toStrictEqual(saved);
  accepted(model.undo(reload(tx)));
  expect(model.revision).toBe(2);
});

it('keeps the last safe revision for undo', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const model = open({ ...open().save(), revision: max - 2 });
  const last = accepted(model.move('0', x));
  const restored = open(reload(model.save()));
  expect(restored.revision).toBe(max - 1);
  expect(restored.check('0', y)).toBe('invalid');
  expect(restored.move('0', y)).toBe('invalid');
  expect(restored.swap('0', '1', max - 1)).toBe('invalid');
  accepted(restored.undo(last));
  expect(restored.revision).toBe(max);
  expect(open(restored.save()).move('0', y)).toBe('invalid');
});

it('uses half-open unit faces and leaves lanes and rounded-off grid edges empty', () => {
  const model = open();
  expect(model.slotAt('0', 1, 3)).toEqual(x);
  expect(model.slotAt('0', 1.999, 3.999)).toEqual(x);
  for (const [u, v] of [
    [0, 3],
    [2, 3],
    [1, 4],
    [6.99, 3],
    [7, 3],
    [1, 5],
    [NaN, 3],
    [1, Infinity],
  ] as const) {
    expect(model.slotAt('0', u, v)).toBeNull();
  }
  expect(model.slotAt('unknown', 1, 3)).toBeNull();
  expect(model.slotAt('0', 3.75, 1.5)).toEqual(slot(3, 1));
  expect(model.check('0', slot(3, 1))).toBe('occupied');
});

it('addresses a mixed block from its primary, including wrapped and distant owners', () => {
  const layout = layoutGraph(
    {
      containers: [
        { id: 'wrapper', parentId: null },
        { id: 'root', parentId: 'wrapper' },
        { id: 'child', parentId: 'root' },
      ],
      nodes: [
        { id: 'b:root', containerId: 'root' },
        { id: 'large', containerId: 'root', footprint: [3, 2] },
        { id: 'other', containerId: 'child' },
      ],
      landmarks: [{ id: '__proto__', containerId: 'root', kind: 'anchor' }],
      edges: [],
    },
    { origin: { u: -(2 ** 46), v: 2 ** 47 } },
  );
  const primary = layout.scene.fragments.find((piece) => piece.logicalContainerId === 'root')!;
  const block = layout.leaves.find((leaf) => leaf.id === 'b:root')!;
  const field = block.grid!;
  const free = { u: field.u, v: field.v + 2 };
  const target = slot(free.u - primary.u, free.v - primary.v);
  const model = createPlacement(validate(layout), baseKey);
  const node = 'b:root';
  expect(model.slotAt(node, free.u + 0.5, free.v + 0.5)).toEqual(target);
  expect(model.check(node, slot(free.u - block.u, free.v - block.v))).toBe('outside');
  expect(model.check(node, slot(block.u - primary.u + 1, block.v - primary.v + 1))).toBe('outside');
  expect(model.check('other', target)).toBe('outside');
  expect(model.check(node, model.slotFor('__proto__')!)).toBe('occupied');
  for (const id of ['root', 'wrapper', 'large', '__proto__']) {
    expect(model.get(id)).toBeNull();
    expect(model.move(id, target)).toBe('unsupported');
    expect(model.swap(node, id, 0)).toBe('unsupported');
  }
  expect(model.source('missing')).toBe('unknown');
  expect(model.swap(node, 'other', 0)).toBe('outside');
  const step = model.move(node, target);
  expect(step).toMatchObject({ positions: new Map([[node, free]]) });
  accepted(step);
  const state = model.save();
  expect(state.patch.nodePins).toEqual([{ nodeId: node, ...target }]);
  expect(createPlacement(validate(layout), baseKey, state).get(node)).toEqual({
    slot: target,
    pinned: true,
  });
  for (const pin of [
    { nodeId: node, ...model.slotFor('__proto__')! },
    { nodeId: '__proto__', ...target },
    { nodeId: 'large', ...target },
    { nodeId: 'other', ...target },
  ]) {
    expect(() =>
      createPlacement(validate(layout), baseKey, {
        ...state,
        patch: { nodePins: [pin] },
        automaticSlots: [],
        undoOf: null,
      }),
    ).toThrow(RangeError);
  }
});

it('rejects malformed, stale or inconsistent host records without consuming the last move', () => {
  const model = open();
  const tx = accepted(model.move('0', x));
  const saved = model.save();
  const pin = saved.patch.nodePins[0]!;
  const previous = saved.undoOf![0];
  const invalidPins = [
    null,
    {},
    new Array<unknown>(1),
    [pin, pin],
    [pin, { ...pin, nodeId: '1' }],
    [{ ...pin, nodeId: 'missing' }],
    [{ ...pin, nodeId: 'root' }],
    [{ ...pin, ...slot(3, 1) }],
    [{ ...pin, explicitContainerId: 'elsewhere' }],
    [{ ...pin, localU: 7 }],
  ];
  const invalidUndo = [
    undefined,
    {},
    { ...previous, nodeId: '1' },
    { ...previous, from: null },
    ...[x, slot(3, 1), slot(2, 1), { ...first, explicitContainerId: 'elsewhere' }].map((slot) => ({
      ...previous,
      from: { slot, pinned: false },
    })),
    { ...previous, from: { slot: slot(3, 1), pinned: true } },
  ];
  const validated = validate(grid());
  for (const raw of [
    null,
    {},
    { ...saved, baseKey: 'other' },
    ...[0, -1, 0.1, NaN, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1].map((revision) => ({
      ...saved,
      revision,
    })),
    ...invalidPins.map((nodePins) => ({ ...saved, patch: { nodePins } })),
    ...invalidUndo.map((row) => ({ ...saved, undoOf: [row] })),
  ]) {
    expect(() => createPlacement(validated, baseKey, raw as PlacementState)).toThrow(
      PlacementError,
    );
  }
  const invalid = () => createPlacement(validated, baseKey, { ...saved, baseKey: 'other' });
  expect(invalid).toThrow(RangeError);
  expect(invalid).toThrow(expect.objectContaining({ code: 'invalid-initial' }));
  const empty = () => createPlacement(validated, '');
  expect(empty).toThrow(RangeError);
  expect(empty).not.toThrow(PlacementError);
  for (const raw of [
    null,
    {},
    { ...tx, inverse: tx.forward },
    { ...tx, inverse: [{ ...tx.inverse[0], nodeId: '1' }] },
    { ...tx, inverse: [{ ...tx.inverse[0], to: { ...tx.inverse[0].to, pinned: true } }] },
    { ...tx, revision: 1.5 },
    {
      get baseKey() {
        throw new Error('unreadable');
      },
    },
  ]) {
    expect(model.undo(raw as unknown as LayoutTransaction)).toBe('invalid');
  }
  expect(model.undo({ ...tx, revision: 2 })).toBe('stale');
  expect(model.undo({ ...tx, baseKey: 'other' })).toBe('stale');
  const changedTarget = (to: NodePlace): LayoutTransaction => ({
    ...tx,
    forward: [{ ...tx.forward[0], to }],
    inverse: [{ ...tx.inverse[0], from: to }],
  });
  expect(model.undo(changedTarget({ slot: x, pinned: false }))).toBe('invalid');
  expect(model.undo(changedTarget({ slot: y, pinned: true }))).toBe('stale');
  expect(model.save()).toStrictEqual(saved);
  accepted(model.undo(tx));
  expect(model.get('0')).toEqual({ slot: first, pinned: false });
});

it('freezes command results and retains the last revision on the editor that accepted the move', () => {
  const onChange = vi.fn<NonNullable<PlacementOptions['onChange']>>();
  const scene = prepareScene(packScene(grid()), compileWorldPack(Prisms), 'test', {
    placement: { baseKey, canMove: () => true, onChange },
  });
  const runtime = createPlacementRuntime({
    scene: () => scene,
    ready: () => true,
    active: () => false,
    begin: () => null,
    cancel: () => false,
    publish(_binding, draft, accepted) {
      draft.commit();
      accepted();
    },
  });
  const editor = runtime.install()!;
  const started = editor.begin('0');
  expect(started).toEqual({ ok: true });
  const move = editor.move('0', x);
  if (!move.ok) {
    throw new Error(move.reason);
  }
  expect(onChange.mock.calls[0]![0]).toEqual({ kind: 'move', transaction: move.transaction });
  expect(onChange.mock.calls[0]![1]).toBe(editor);
  const next = runtime.install()!;
  const undo = next.undo(move.transaction);
  expect(undo).toMatchObject({ ok: true, kind: 'undo' });
  expect(onChange.mock.calls[1]![1]).toBe(next);
  expect(next.revision).toBe(2);
  expect(editor.revision).toBe(1);
  expect(editor.save).toThrow(RangeError);
  const stale = editor.begin('0');
  const refused = editor.move('0', y);
  expect(stale).toEqual({ ok: false, reason: 'stale' });
  expect(refused).toEqual(stale);
  for (const result of [started, move, undo, stale, refused]) {
    expect(Object.isFrozen(result)).toBe(true);
  }
});

it('validates onInstall, orders stale ahead of unavailable in begin, and preserves primary onChange errors', () => {
  const onInstall = vi.fn();
  expect(readPlacementOptions({ baseKey, canMove: () => true, onInstall })?.onInstall).toBe(
    onInstall,
  );
  expect(() =>
    readPlacementOptions({ baseKey, canMove: () => true, onInstall: 1 as never }),
  ).toThrow(RangeError);

  const changeError = new Error('save failed');
  const cleanupError = new Error('cleanup failed');
  const scene = prepareScene(packScene(grid()), compileWorldPack(Prisms), 'test', {
    placement: {
      baseKey,
      canMove: () => true,
      onChange() {
        throw changeError;
      },
    },
  });
  let retireOnReady = false;
  let retireOnBegin = false;
  let cleaned = false;
  const runtime = createPlacementRuntime({
    scene: () => scene,
    ready() {
      if (retireOnReady) {
        runtime.install();
        return false;
      }
      return true;
    },
    active: () => false,
    begin() {
      if (retireOnBegin) {
        runtime.install();
        return 'unavailable';
      }
      return null;
    },
    cancel: () => false,
    publish(_binding, draft, accepted) {
      draft.commit();
      accepted();
    },
  });
  const editor = runtime.install()!;
  retireOnReady = true;
  expect(editor.begin('0')).toEqual({ ok: false, reason: 'stale' });
  retireOnReady = false;
  const replaced = runtime.editor!;
  retireOnBegin = true;
  expect(replaced.begin('0')).toEqual({ ok: false, reason: 'stale' });
  retireOnBegin = false;
  const next = runtime.editor!;
  expect(() =>
    runtime.move('0', x, {
      current: () => true,
      accepted: () => () => {
        cleaned = true;
        throw cleanupError;
      },
    }),
  ).toThrow(changeError);
  expect(cleaned).toBe(true);
  expect(next.revision).toBe(1);
});

it('captures host data once and keeps exposed places, pins and transactions immutable', () => {
  function oneRead<T>(value: T): T {
    if (!value || typeof value !== 'object') {
      return value;
    }
    const result = Array.isArray(value) ? [] : {};
    for (const [key, item] of Object.entries(value)) {
      let reads = 0;
      const captured: unknown = oneRead(item as unknown);
      Object.defineProperty(result, key, {
        enumerable: true,
        get() {
          if (++reads > 1) {
            throw new Error('Second read of ' + key);
          }
          return captured;
        },
      });
    }
    return result as T;
  }
  const model = open();
  const tx = accepted(model.swap('0', '1', 0));
  const state = model.save();
  expect(Reflect.set(state.patch.nodePins[0]!, 'localU', 99)).toBe(false);
  expect(Reflect.set(state.automaticSlots[0]!, 'localU', 99)).toBe(false);
  expect(Reflect.set(tx.forward, '1', tx.forward[0])).toBe(false);
  expect(Reflect.set(tx.inverse[1]!.from, 'pinned', true)).toBe(false);
  expect(Reflect.set(state.undoOf![0].from, 'pinned', true)).toBe(false);
  expect(Reflect.set(tx.forward[0].to.slot, 'localV', 99)).toBe(false);
  expect(Reflect.set(model.get('0')!, 'pinned', false)).toBe(false);
  const restored = open(oneRead(reload(state)));
  expect(restored.save()).toStrictEqual(state);
  accepted(restored.undo(oneRead(reload(tx))));
  expect(restored.get('0')).toEqual({ slot: first, pinned: false });
  accepted(restored.move('0', oneRead(x)));
});

it('rejects invalid addresses consistently in preview and on commit', () => {
  const model = open();
  const before = model.save();
  for (const raw of [
    null,
    {},
    { ...x, explicitContainerId: '' },
    { ...x, localV: NaN },
    { ...x, localV: '1' },
    slot(1.5, 3),
    slot(Infinity, 3),
    slot(Number.MAX_SAFE_INTEGER + 1, 3),
    {
      get localU() {
        throw new Error('unreadable');
      },
    },
  ]) {
    expect(model.check('0', raw as NodeSlot)).toBe('invalid');
    expect(model.move('0', raw as NodeSlot)).toBe('invalid');
  }
  for (const candidate of [
    slot(2, 1),
    slot(-1, 1),
    slot(1, 5),
    slot(7, 3),
    slot(Number.MAX_SAFE_INTEGER, 3),
  ]) {
    expect(model.check('0', candidate)).toBe('outside');
    expect(model.move('0', candidate)).toBe('outside');
  }
  expect(model.move('0', first)).toBe('same');
  expect(model.move('0', slot(3, 1))).toBe('occupied');
  expect(model.move('', x)).toBe('invalid');
  expect(model.move('missing', x)).toBe('unknown');
  expect(model.save()).toStrictEqual(before);
});

it('matches a seeded placement oracle and freshly packed named ports after every step', () => {
  const count = 12;
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: 'n' + i,
    containerId: 'root',
    ports: [{ id: 'north', side: 'vMin' as const, u: 0.25, v: 0, z: 0 }],
  }));
  const edges = nodes.map(({ id }, i) => ({
    id,
    directed: true,
    source: { entityId: id, portId: 'north' },
    target: { entityId: nodes[(i + 1) % count]!.id, portId: 'north' },
  }));
  const origin = { u: 2 ** 32, v: -(2 ** 34) };
  const layout = layoutGraph(
    { containers: [root], nodes, landmarks: [], edges },
    { origin, minFreeSlots: 8 },
  );
  const { columns, rows } = layout.leaves[0]!.grid!;
  const slots = Array.from({ length: columns * rows }, (_, i) =>
    slot(1 + 2 * (i % columns), 1 + 2 * Math.floor(i / columns)),
  );
  // A sparse base identifies the automatic place even when its slot is beyond the dense prefix.
  const placements = layout.scene.placements.map((p, i) =>
    i
      ? p
      : {
          ...p,
          u: origin.u + slots.at(-1)!.localU,
          v: origin.v + slots.at(-1)!.localV,
        },
  );
  const base = { ...layout, scene: { ...layout.scene, placements } };
  const expected = new Map<string, NodePlace>(
    placements.map(({ entityId, u, v }) => [
      entityId,
      { slot: slot(u - origin.u, v - origin.v), pinned: false },
    ]),
  );
  const address = (s: NodeSlot) => s.localV * (2 * columns) + s.localU;
  let model = createPlacement(validate(base), baseKey);
  let seed = 0x810fa202;
  function pick<T>(items: readonly T[]): T {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[Math.floor((seed / 2 ** 32) * items.length)]!;
  }
  let last: LayoutTransaction | null = null;
  let revision = 0;
  const original = new Map(expected);
  let swaps = 0;
  let undos = 0;
  let rejected = 0;
  for (let i = 0; i < 120; i++) {
    if (last && i % 5 === 0) {
      const undo = accepted(model.undo(reload(last)));
      expect(undo.forward).toEqual(last.inverse);
      for (const step of last.forward) {
        expected.set(step.nodeId, step.from);
      }
      last = null;
      revision++;
      undos++;
    } else {
      const { id } = pick(nodes);
      const target = pick(slots);
      const from = expected.get(id)!;
      const conflict = [...expected].find(([, place]) => address(place.slot) === address(target));
      const reason = conflict ? (conflict[0] === id ? 'same' : 'occupied') : null;
      expect(model.check(id, target)).toBe(reason);
      const result = model.move(id, target);
      if (conflict && reason === 'occupied' && i % 2 === 0) {
        expect(result).toBe('occupied');
        const [other, displaced] = conflict;
        last = accepted(model.swap(id, other, revision));
        const first = { slot: target, pinned: true };
        const second = { slot: from.slot, pinned: displaced.pinned };
        expect(last.forward).toEqual([
          { nodeId: id, from, to: first },
          { nodeId: other, from: displaced, to: second },
        ]);
        expected.set(id, first);
        expected.set(other, second);
        revision++;
        swaps++;
      } else if (reason) {
        expect(result).toBe(reason);
        rejected++;
      } else {
        const to = { slot: target, pinned: true };
        last = accepted(result);
        expect(last.forward).toEqual([{ nodeId: id, from, to }]);
        expect(last.inverse).toEqual([{ nodeId: id, from: to, to: from }]);
        expected.set(id, to);
        revision++;
      }
    }

    const nodePins = [...expected.keys()].sort().flatMap((nodeId) => {
      const place = expected.get(nodeId)!;
      return place.pinned ? [{ nodeId, ...place.slot }] : [];
    });
    const saved = model.save();
    expect(saved).toEqual({
      baseKey,
      revision,
      patch: { nodePins },
      automaticSlots: [...expected.keys()].sort().flatMap((nodeId) => {
        const place = expected.get(nodeId)!;
        return !place.pinned && address(original.get(nodeId)!.slot) !== address(place.slot)
          ? [{ nodeId, ...place.slot }]
          : [];
      }),
      undoOf: last && last.forward.map(({ nodeId, from }) => ({ nodeId, from })),
    });
    model = createPlacement(validate(base), baseKey, reload(saved));
    expect(JSON.stringify(model.save())).toBe(JSON.stringify(saved));
    const current = placements.map((p) => {
      const place = model.get(p.entityId)!;
      expect(place).toEqual(expected.get(p.entityId));
      return { ...p, ...model.world(place.slot) };
    });
    const rebuilt = { ...base, scene: { ...base.scene, placements: current } };
    const ends = validate(rebuilt).routing!.ends;
    const router = createEdgeRouter(rebuilt);
    const port = (id: string) => {
      const { localU, localV } = expected.get(id)!.slot;
      return { u: origin.u + localU + 0.25, v: origin.v + localV };
    };
    for (const { id, source, target } of edges) {
      const result = router.route(id);
      if (result.status !== 'routed') {
        throw new Error('Expected a named route for ' + id);
      }
      const end = ends.get(id)!;
      expect({ u: end.u + end.ports!.get('north')!.u, v: end.v }).toEqual(port(id));
      expect(result.route.points[0]).toEqual(port(source.entityId));
      expect(result.route.points.at(-1)).toEqual(port(target.entityId));
    }
  }
  expect(swaps).toBeGreaterThan(10);
  expect(undos).toBeGreaterThan(10);
  expect(rejected).toBeGreaterThan(20);
});

it('bounds index work for move, swap and undo with up to 9000 unrelated changes', () => {
  const layout = grid(10_000);
  const validated = validate(layout);
  const field = layout.leaves[0]!.grid!;
  const free = slot(1, field.rows * 2 - 1);
  const pins = layout.scene.placements
    .slice(1000)
    .map(({ entityId, u, v }) => ({ nodeId: entityId, ...slot(u, v) }));

  function trial(count: number) {
    // Capture only indices created for placement, with no hooks in the production implementation.
    const indexes: Map<unknown, unknown>[] = [];
    class ObservedMap<K, V> extends Map<K, V> {
      constructor(entries?: Iterable<readonly [K, V]> | null) {
        super(entries);
        indexes.push(this);
      }
    }
    vi.stubGlobal('Map', ObservedMap);
    let model;
    try {
      model = createPlacement(validated, baseKey, {
        baseKey,
        revision: 2 * count,
        patch: { nodePins: pins.slice(0, count / 2) },
        automaticSlots: pins.slice(count / 2, count).map(({ nodeId }, i, rows) => ({
          ...rows[i ^ 1]!,
          nodeId,
        })),
        undoOf: null,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    const counters = indexes.map((map) => {
      const reads = [vi.spyOn(map, 'get'), vi.spyOn(map, 'has')];
      const writes = [vi.spyOn(map, 'set'), vi.spyOn(map, 'delete')];
      const walks = [
        vi.spyOn(map, 'entries'),
        vi.spyOn(map, 'keys'),
        vi.spyOn(map, 'values'),
        vi.spyOn(map, Symbol.iterator),
        vi.spyOn(map, 'forEach'),
      ];
      return () => {
        const get = reads.reduce((n, fn) => n + fn.mock.calls.length, 0);
        const set = writes.reduce((n, fn) => n + fn.mock.calls.length, 0);
        const visited = walks.reduce((n, fn) => n + fn.mock.calls.length * map.size, 0);
        for (const fn of [...reads, ...writes, ...walks]) {
          fn.mockClear();
        }
        return { get, set, visited };
      };
    });
    function work() {
      return counters.reduce(
        (total, sample) => {
          const { get, set, visited } = sample();
          return {
            reads: total.reads + get,
            writes: total.writes + set,
            scan: total.scan + visited,
          };
        },
        { reads: 0, writes: 0, scan: 0 },
      );
    }
    const transaction = accepted(model.move('0', free));
    const move = work();
    accepted(model.undo(transaction));
    const undo = work();
    const pair = accepted(model.swap('0', '1', model.revision));
    const swap = work();
    accepted(model.undo(pair));
    const undoSwap = work();
    expect(swap).toMatchObject({ writes: 6, scan: 0 });
    expect(undoSwap).toMatchObject({ writes: 6, scan: 0 });
    // A copy in the command path would make the locality check fail.
    const copied = accepted(model.move('0', free));
    model.save();
    const fullCopy = work();
    accepted(model.undo(copied));
    expect(fullCopy.scan).toBe(count + 1);
    expect(move.scan).toBe(0);
    expect(undo.scan).toBe(0);
    expect(move.writes).toBe(3);
    expect(undo.writes).toBe(3);
    return { move, undo, swap, undoSwap };
  }
  const baseline = trial(0);
  expect(trial(100)).toEqual(baseline);
  expect(trial(9000)).toEqual(baseline);
});

it('normalizes negative-zero initial revision to positive zero', () => {
  const model = open({
    baseKey,
    revision: -0,
    patch: { nodePins: [] },
    automaticSlots: [],
    undoOf: null,
  });
  expect(Object.is(model.revision, 0)).toBe(true);
  expect(Object.is(model.save().revision, 0)).toBe(true);
});

it('floors slotAt coordinates before subtracting grid origin on grids straddling zero', () => {
  // Build a wide grid starting at origin.u = -102 (grid.u = -101, columns >= 55) so u = -1
  // is a valid slot cell ([-1, 0)) while [-2, -1) is a routing gap straddling zero.
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: Array.from({ length: 4000 }, (_, i) => ({ id: String(i), containerId: 'root' })),
      landmarks: [],
      edges: [],
    },
    { origin: { u: -102, v: -102 } },
  );
  const model = createPlacement(validate(layout), baseKey);
  const sampleV = -100.5;
  // Strictly inside gap [-2, -1) yet (-1 - 1e-15) - (-101) rounds to 100 in Float64:
  expect(model.slotAt('0', -1 - 1e-15, sampleV)).toBeNull();
  // Strictly inside slot [-1, 0) yet (-1e-15) - (-101) rounds to 101 in Float64:
  expect(model.slotAt('0', -1e-15, sampleV)).toEqual({
    explicitContainerId: 'root',
    localU: 101,
    localV: 1,
  });
});

it('checks current ordered permissions for a swap and its inverse, even after reopening', () => {
  let veto: string | null = null;
  let nested: (() => void) | undefined;
  const calls: string[] = [];
  const onChange = vi.fn<NonNullable<PlacementOptions['onChange']>>();
  const options: PlacementOptions = {
    baseKey,
    canMove(id) {
      calls.push(id);
      nested?.();
      return id !== veto;
    },
    canSwap(steps, action) {
      calls.push(action);
      expect(Object.isFrozen(steps)).toBe(true);
      expect(steps[0].to.pinned).toBe(action === 'swap');
      expect(steps[1].to.pinned).toBe(false);
      if (veto === 'throw') {
        throw new Error('Rejected');
      }
      return action !== veto;
    },
    onChange,
  };
  expect(() => readPlacementOptions({ ...options, canSwap: null as never })).toThrow(/canSwap/);
  const scene = prepareScene(packScene(grid()), compileWorldPack(Prisms), 'grid', {
    placement: options,
  });
  const runtime = createPlacementRuntime({
    scene: () => scene,
    ready: () => true,
    active: () => false,
    begin: () => null,
    cancel: () => false,
    publish(_binding, draft, accepted) {
      draft.commit();
      accepted();
    },
  });
  const first = runtime.install()!;
  const before = first.save();
  expect(first.swap('0', '1', 2)).toEqual({ ok: false, reason: 'stale' });
  expect(first.move('0', first.get('1')!.slot)).toEqual({ ok: false, reason: 'occupied' });
  expect(calls).toEqual([]);
  const denied = { ok: false, reason: 'denied' };
  for (veto of ['0', '1', 'swap', 'throw']) {
    expect(first.swap('0', '1', 0)).toEqual(denied);
    expect(calls.splice(0)).toEqual(
      veto === '0' ? ['0'] : veto === '1' ? ['0', '1'] : ['0', '1', 'swap'],
    );
    expect(first.save()).toEqual(before);
  }
  expect(onChange).not.toHaveBeenCalled();
  veto = null;
  nested = () => {
    runtime.install();
  };
  expect(first.swap('0', '1', 0)).toEqual({ ok: false, reason: 'stale' });
  expect(calls.splice(0)).toEqual(['0']);
  const active = runtime.editor!;
  const attempts: unknown[] = [];
  nested = () => attempts.push(active.swap('1', '0', 0));
  const result = active.swap('0', '1', 0);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  expect(attempts).toEqual(Array(2).fill({ ok: false, reason: 'unavailable' }));
  expect(calls.splice(0)).toEqual(['0', '1', 'swap']);
  expect(onChange).toHaveBeenCalledExactlyOnceWith(
    { kind: 'swap', transaction: result.transaction },
    active,
  );
  const saved = active.save();
  nested = undefined;
  const reopened = runtime.install()!;
  expect(active.swap('0', '1', 1)).toEqual({ ok: false, reason: 'stale' });
  for (veto of ['1', 'undo']) {
    expect(reopened.undo(result.transaction)).toEqual(denied);
    expect(calls.splice(0)).toEqual(veto === '1' ? ['0', '1'] : ['0', '1', 'undo']);
    expect(reopened.save()).toEqual(saved);
  }
  veto = null;
  expect(reopened.undo(result.transaction)).toMatchObject({ ok: true, kind: 'undo' });
  expect(calls).toEqual(['0', '1', 'undo']);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(reopened.save()).toEqual({ ...before, revision: 2 });
});
