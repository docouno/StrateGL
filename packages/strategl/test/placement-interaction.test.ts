import { expect, test, vi } from 'vitest';
import {
  compileWorldPack,
  createViewportCamera,
  pick,
  Prisms,
  queryFrustumChunks,
} from '../src/index.js';
import * as guards from '../src/guards.js';
import {
  acceptsKeyboardInput,
  createInteractionControllerWithLifetime,
  dispatchInput,
  getHighlightTargets,
  getNativeInput,
  subscribeHighlightChanges,
  type GraphInstallation,
  type HighlightTarget,
  type HoverChangeEvent,
  type InteractionControllerOptions,
} from '../src/interaction/controller.js';
import {
  buildTargetIndex,
  getControllerTargetIndex,
  PlacementHighlights,
} from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type SceneSnapshot } from '../src/layout.js';
import {
  createPlacement,
  type PlacementDraft,
  type PlacementReason,
} from '../src/layout/placement.js';
import type { PlacementState } from '../src/layout/placement-state.js';
import { createPlacementGeometry } from '../src/layout/placement-geometry.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import { createHighlights } from '../src/runtime/highlights.js';

function field(count = 100, marker = false) {
  return packScene(
    layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: Array.from({ length: count }, (_, rank) => ({
          id: String(rank),
          containerId: 'root',
        })),
        landmarks: marker ? [{ id: 'mark', kind: 'landmark', containerId: 'root' }] : [],
        edges: [],
      },
      { minFreeSlots: 1 },
    ),
  );
}

const world = compileWorldPack(Prisms);
const destination = { explicitContainerId: 'root', localU: 1, localV: 19 };

function offscreen(base: SceneSnapshot) {
  const chunk = base.chunks.find((item) => item.cellU > 0 && item.nodes.entityIndex.length)!;
  return base.nodes[chunk.nodes.entityIndex[0]!]!.id;
}

function placed(
  snapshot: SceneSnapshot,
  interaction: Omit<InteractionControllerOptions, 'snapshot'>,
  options: { isHitCurrent?: () => boolean; initial?: PlacementState } = {},
) {
  const validated = validateSceneSnapshot(snapshot, { collectTargets: true, buildRouting: true });
  const placement = createPlacement(validated, 'base', options.initial);
  const geometry = createPlacementGeometry(validated, placement);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction,
      validatedTargets: geometry.targets,
    },
    () => true,
    options.isHitCurrent,
  );

  function publish(draft: PlacementDraft | PlacementReason) {
    if (typeof draft === 'string') {
      throw new Error(draft);
    }
    const edit = geometry.prepare(draft.positions);
    const commit = presentation.prepareMove(edit);
    edit.commit();
    draft.commit();
    return { changes: commit(), transaction: draft.transaction };
  }

  function at(u: number, v: number) {
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: u + 0.5,
      centerV: v + 0.5,
      widthCss: 100,
      heightCss: 100,
      zoom: 32,
    });
    return pick({
      world,
      camera,
      snapshot: geometry.snapshot,
      index: geometry.index,
      xCss: 50,
      yCss: 50,
    });
  }
  return { controller, presentation, placement, geometry, publish, at };
}

test('rebinds shifted and moved highlights, but publishes the original rows with current bounds and hit points', () => {
  const source = field();
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const onFocusChange = vi.fn();
  const onSelectionChange = vi.fn();
  const { controller, presentation, placement, publish, at } = placed(source, {
    selection: ['0', '1'],
    defaultHover: '0',
    onHoverChange,
    onFocusChange,
    onSelectionChange,
  });
  controller.setFocus('0');
  const selection = controller.selection;
  const old = controller.getHighlights();
  const before = controller.getTarget('0');
  const neighbor = controller.getTarget('1');
  if (before?.kind !== 'node' || neighbor?.kind !== 'node') {
    throw new Error('Missing fixture nodes');
  }
  const index = getControllerTargetIndex(controller)!;
  const listener = vi.fn();
  controller.subscribe(listener);
  const { changes, transaction } = publish(placement.move('0', destination));
  expect(acceptsKeyboardInput(controller)).toBe(false);
  expect(listener).not.toHaveBeenCalled();
  expect(index).toMatchObject({
    placementRevision: 0,
    previousPlacement: new Map([[0, before.bounds]]),
  });
  expect(changes).toHaveLength(2);
  expect(changes).toContainEqual(
    expect.objectContaining({ id: '1', address: { kind: 'nodes', chunk: 0, row: 0 } }),
  );
  expect(changes).toContainEqual(
    expect.objectContaining({
      id: '0',
      roles: ['selected', 'hovered', 'focused'],
      address: { kind: 'nodes', chunk: 1, row: 0 },
    }),
  );
  expect(controller.getTarget('0')).toMatchObject({
    address: before.address,
    bounds: { minU: 1, minV: 19 },
  });
  expect(controller.getTarget('1')).toEqual(neighbor);
  const hit = at(1, 19);
  expect(hit).toMatchObject({ id: '0', address: { chunk: 1, row: 0 } });
  const ground = at(1, 1);
  expect(ground).toMatchObject({ kind: 'container', id: 'root' });
  const preview = presentation.prepare(undefined, ground);
  if (!preview) {
    throw new Error('Missing staged hover');
  }
  expect(preview).toHaveLength(2);
  presentation.discard();
  expect(presentation.restoreHighlights(preview)).toMatchObject([
    { id: '0', roles: ['selected', 'hovered', 'focused'] },
    'root',
  ]);
  expect(index).toMatchObject({
    placementRevision: 0,
    previousPlacement: new Map([[0, before.bounds]]),
  });
  expect(onHoverChange).not.toHaveBeenCalled();
  presentation.prepare(undefined, ground);
  presentation.commit();
  presentation.flush();
  expect(index).toMatchObject({ placementRevision: 1, movedRanks: [0] });
  expect(index.storage === 'snapshot' && index.previousPlacement).toBeUndefined();
  expect(acceptsKeyboardInput(controller)).toBe(true);
  expect(listener).toHaveBeenCalledOnce();
  expect(onHoverChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      previous: controller.getTarget('0'),
      next: controller.getTarget('root'),
      hit: ground,
    }),
  );
  expect(onSelectionChange).not.toHaveBeenCalled();
  const events = [
    ['0', hit],
    ['1', at(3, 1)],
  ] as const;
  for (const [id, picked] of events) {
    const target = controller.getTarget(id);
    if (target?.kind !== 'node') {
      throw new Error('Expected resident node');
    }
    dispatchInput(controller, (input) => input.applyClickHit(picked));
    dispatchInput(controller, (input) => input.applyHoverHit(picked));
    const expectedHit = { ...picked, address: target.address };
    expect(onSelectionChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ target, hit: expectedHit }),
    );
    expect(onHoverChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ next: target, hit: expectedHit }),
    );
    expect(Object.isFrozen(target.address)).toBe(true);
    expect(Object.isFrozen(onHoverChange.mock.lastCall![0].hit)).toBe(true);
  }
  controller.setFocus('1');
  expect(onFocusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ previous: controller.getTarget('0'), next: neighbor }),
  );
  controller.setFocus('0');
  controller.setHover('0');
  const undo = publish(placement.undo(transaction));
  expect(index.storage === 'snapshot' && index.previousPlacement?.get(0)?.minV).toBe(19);
  expect(undo.changes).toHaveLength(2);
  presentation.prepare(undefined);
  presentation.commit();
  presentation.flush();
  expect(index).toMatchObject({ placementRevision: 2, movedRanks: [0] });
  expect(controller.getHighlights()).toEqual(old);
  expect(controller.selection).toBe(selection);
});

test('resolves restored highlights before first paint while keeping public addresses stable', () => {
  const base = field();
  const original = placed(base, { selection: ['0', '1'], defaultHover: '0' });
  const before = original.controller.getHighlights();
  const { transaction } = original.publish(original.placement.move('0', destination));
  const restored = placed(
    base,
    { selection: ['0', '1'], defaultHover: '0' },
    { initial: original.placement.save() },
  );
  expect(restored.controller.getHighlights()).toEqual(original.controller.getHighlights());
  for (const id of ['0', '1']) {
    expect(restored.controller.getTarget(id)).toEqual(original.controller.getTarget(id));
  }
  restored.publish(restored.placement.undo(transaction));
  expect(restored.controller.getHighlights()).toEqual(before);
});

test('rejects a detached borrowed selection without a partial move, even outside the changing chunks', () => {
  const base = field(100, true);
  const { controller, presentation, geometry, placement } = placed(base, {
    selection: ['0', 'mark'],
  });
  const before = controller.getHighlights();
  const update = geometry.prepare(new Map([['0', { u: 1, v: 19 }]]));
  const buffer = base.chunks[0]!.landmarks.entityIndex.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expect(() => presentation.prepareMove(update)).toThrow(/detached/);
  expect(() => controller.setHover('root')).toThrow(/detached/);
  expect(controller.selection).toEqual(['0', 'mark']);
  expect(controller.getHighlights()).toBe(before);
  expect(controller.hoveredId).toBeNull();
  expect(placement.revision).toBe(0);
  expect(controller.getTarget('0')).toMatchObject({ bounds: { minU: 1, minV: 1 } });
  controller.sync({ selection: ['0'] });
  controller.setHover('root');
  expect(controller.hoveredId).toBe('root');
  expect(() => controller.sync({ selection: ['0', 'mark'] })).toThrow(/detached/);
});

test('coalesces reentrant role changes by ID without resyncing the selection', () => {
  const { controller } = placed(field(), { selection: ['0', '1'], defaultHover: '0' });
  const notify = vi.fn();
  subscribeHighlightChanges(controller, notify);
  const unsubscribe = controller.subscribe(() => {
    unsubscribe();
    controller.setHover('1');
    controller.setFocus('0');
  });
  controller.setFocus('1');
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenLastCalledWith(controller.getHighlights());
});

test.each([false, true])(
  'publishes a pending selection delta with the repacked last row (controlled = %s)',
  (controlled) => {
    const snapshot = field();
    const last = snapshot.nodes[snapshot.chunks[0]!.nodes.entityIndex.at(-1)!]!.id;
    const { controller, presentation, placement, publish } = placed(
      snapshot,
      controlled ? { selection: ['1'] } : { defaultSelection: ['1'] },
    );
    const notify = vi.fn();
    subscribeHighlightChanges(controller, notify);
    let move: ReturnType<typeof publish> | undefined;
    const unsubscribe = controller.subscribe(() => {
      unsubscribe();
      if (controlled) {
        controller.sync({ selection: ['1', last] });
      } else {
        controller.select(last, 'add');
      }
      move = publish(placement.move(last, destination));
    });
    controller.setHover('root');
    expect(move!.changes).toEqual([
      expect.objectContaining({ id: last, address: { kind: 'nodes', chunk: 1, row: 0 } }),
    ]);
    // The engine has already applied the move batch. No queued delta can replay its old row.
    expect(notify).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: 'root' })]);
    presentation.prepare(undefined);
    presentation.commit();
    presentation.flush();
    notify.mockClear();
    const unsubscribeUndo = controller.subscribe(() => {
      unsubscribeUndo();
      if (controlled) {
        controller.sync({ selection: ['1'] });
      } else {
        controller.select(last, 'remove');
      }
      expect(publish(placement.undo(move!.transaction)).changes).toEqual([last]);
    });
    controller.setHover(null);
    expect(notify).toHaveBeenCalledExactlyOnceWith(['root']);
  },
);

test('a queued selection replacement cannot erase the contour taking a vacated row', () => {
  const { controller, geometry, placement, publish } = placed(field(), {
    defaultSelection: ['0', '1', '2'],
  });
  const overlay = createHighlights(
    { setChunk() {}, setOverlay() {} },
    geometry.snapshot,
    world,
    'test:',
    { editable: true },
  );
  function apply(changes: readonly (HighlightTarget | string)[] | null) {
    if (changes) {
      overlay.apply(changes);
    } else {
      overlay.sync(controller.getHighlights());
    }
  }
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 3.5,
    centerV: 1.5,
    widthCss: 64,
    heightCss: 64,
    zoom: 32,
  });
  function pages() {
    overlay.prepareDirect([0], camera, 0, () => 0);
    return overlay.appendChunks([0], 'plan', 'full', [], 0);
  }
  apply(null);
  expect(pages()).toBe(1);
  subscribeHighlightChanges(controller, apply);
  const unsubscribe = controller.subscribe(() => {
    unsubscribe();
    controller.select('1');
    apply(publish(placement.move('0', destination)).changes);
  });
  controller.setHover('root');
  expect(controller.selection).toEqual(['1']);
  expect(pages()).toBe(1);
  overlay.dispose();
});

test.each(['selection', 'focus', 'hover'] as const)(
  'delivers the current %s target when a subscriber moves it or undoes the move',
  (role) => {
    const changed = vi.fn();
    const { controller, placement, presentation, publish } = placed(field(), {
      onSelectionChange: changed,
      onFocusChange: changed,
      onHoverChange: changed,
    });
    function activate(id: string) {
      if (role === 'hover') {
        controller.setHover(id);
      } else if (role === 'focus') {
        controller.setFocus(id, 'keyboard');
      } else {
        controller.select(id, 'replace', 'keyboard');
      }
    }
    function verify(step: PlacementDraft | PlacementReason) {
      activate('1');
      changed.mockClear();
      const previous = role === 'selection' ? ['1'] : controller.getTarget('1');
      let move: ReturnType<typeof publish> | undefined;
      const unsubscribe = controller.subscribe(() => {
        unsubscribe();
        move = publish(step);
      });
      activate('0');
      expect(changed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          previous,
          [role === 'selection' ? 'target' : 'next']: controller.getTarget('0'),
          source: role === 'hover' ? 'programmatic' : 'keyboard',
        }),
      );
      return move!.transaction;
    }
    const transaction = verify(placement.move('0', destination));
    presentation.prepare(undefined);
    presentation.commit();
    presentation.flush();
    verify(placement.undo(transaction));
  },
);

test('refreshes pending controlled proposals without confirming or replacing them', () => {
  const onHoverChange = vi.fn();
  const onSelectionChange = vi.fn();
  const { controller, placement, presentation, publish } = placed(field(), {
    hover: null,
    selection: [],
    onHoverChange,
    onSelectionChange,
  });
  const unsubscribe = controller.subscribe(() => {
    unsubscribe();
    controller.select('0');
    controller.setHover('0', 'pointer');
    publish(placement.move('0', destination));
    presentation.prepare(undefined);
    presentation.commit();
  });
  controller.setFocus('root');
  const current = controller.getTarget('0');
  expect(onHoverChange).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ next: current, source: 'pointer' }),
  );
  expect(onSelectionChange).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ target: current, source: 'programmatic' }),
  );
  expect(controller.hoveredId).toBeNull();
  expect(controller.selection).toEqual([]);
});

test.each(['selection', 'hover'] as const)(
  'recovers committed %s without a stale hit when a subscriber moves its node',
  (kind) => {
    let ready = true;
    const changed = vi.fn();
    const { controller, placement, publish, at } = placed(
      field(),
      kind === 'selection' ? { onSelectionChange: changed } : { onHoverChange: changed },
      { isHitCurrent: () => ready },
    );
    const unsubscribe = controller.subscribe(() => {
      unsubscribe();
      publish(placement.move('0', destination));
      ready = false;
    });
    const hit = at(1, 1);
    dispatchInput(controller, (input) =>
      kind === 'selection' ? input.applyClickHit(hit) : input.applyHoverHit(hit),
    );
    const target = controller.getTarget('0');
    expect(target).toMatchObject({ bounds: { minU: 1, minV: 19 } });
    expect(changed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        [kind === 'selection' ? 'target' : 'next']: target,
        hit: null,
        source: 'scene',
      }),
    );
  },
);

test.each(['nodes', 'origin', 'column'] as const)(
  'checks the last borrowed %s reference across multiple selections',
  (kind) => {
    const base = field();
    const nodes = base.chunks[0]!.nodes;
    const independent = nodes.spanV.slice();
    const snapshot =
      kind === 'column'
        ? {
            ...base,
            chunks: base.chunks.map((chunk, i) =>
              i ? chunk : { ...chunk, nodes: { ...nodes, spanV: independent } },
            ),
          }
        : base;
    const { controller } = placed(snapshot, { selection: ['0'] });
    const second = kind === 'column' ? '1' : offscreen(base);
    controller.sync({ selection: ['0', second] });
    const buffer =
      kind === 'column'
        ? independent.buffer
        : kind === 'nodes'
          ? nodes.entityIndex.buffer
          : base.chunks[0]!.origin.buffer;
    structuredClone(buffer, { transfer: [buffer] });
    expect(() => controller.sync({ selection: [second] })).toThrow(/detached/);
    expect(() => controller.setHover('root')).toThrow(/detached/);
    expect(controller.selection).toEqual(['0', second]);
    controller.sync({ selection: [] });
    controller.setHover('root');
    expect(controller.hoveredId).toBe('root');
  },
);

test.each([
  { next: ['0', '1', '2'], mode: null },
  { next: ['0', '2'], mode: 'remove' },
  { next: ['2', '1'], mode: 'replace' },
  { next: ['0', '3'], mode: 'replace' },
  { next: ['0', '1', '2', '3'], mode: 'replace' },
])('reports only the confirmed selection transition to $next', ({ next, mode }) => {
  const previous = ['0', '1', '2'];
  const onSelectionChange = vi.fn();
  const { controller, presentation } = placed(field(4), {
    defaultSelection: previous,
    onSelectionChange,
  });
  function replace() {
    const { geometry } = placed(field(4), {});
    presentation.bindScene(buildTargetIndex(geometry.snapshot, geometry.targets));
  }
  replace();
  controller.clearSelection();
  for (const id of next) {
    controller.select(id, 'add');
  }
  replace();
  expect(onSelectionChange).not.toHaveBeenCalled();
  presentation.publishScene();
  expect(controller.selection).toEqual(next);
  expect(onSelectionChange.mock.calls).toEqual(
    mode ? [[{ previous, next, mode, source: 'scene', target: null, hit: null }]] : [],
  );
});

test('after moving, unshifted neighbors stop depending on the replaced object table', () => {
  const base = field();
  const other = offscreen(base);
  const { controller, publish, placement } = placed(base, { selection: ['0', '1', other] });
  const tx = publish(placement.move('1', destination));
  publish(placement.undo(tx.transaction));
  controller.sync({ selection: ['0', '1'] });
  const buffer = base.chunks[0]!.nodes.entityIndex.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  controller.setHover('root');
  expect(controller.getTarget('1')).toMatchObject({ bounds: { minU: 3, minV: 1 } });
  expect(() => controller.getTarget(other)).toThrow(/detached/);
});

test('separates many transferable columns and resets attachment tracking on an equal reinstall', () => {
  const input = field(1024);
  const split = { ...input, chunks: input.chunks.map((chunk) => structuredClone(chunk)) };
  const { controller, presentation, geometry } = placed(split, { selection: ['0'] });
  const first = split.chunks[0]!;
  expect(geometry.targets.chunkNodeBuffers[0]).not.toBe(first.nodes.entityIndex.buffer);
  expect(geometry.targets.chunkOriginBuffers[0]).not.toBe(first.origin.buffer);
  const borrowed = [first.nodes.entityIndex.buffer, first.origin.buffer];
  structuredClone(borrowed, { transfer: borrowed });
  controller.setHover('root');
  expect(controller.getTarget('0')).toMatchObject({ id: '0' });
  const other = placed(input, { selection: ['0'] });
  presentation.bindScene(buildTargetIndex(other.geometry.snapshot, other.geometry.targets));
  presentation.publishScene();
  const next = input.chunks[0]!.nodes.entityIndex.buffer;
  structuredClone(next, { transfer: [next] });
  expect(() => controller.setHover(null)).toThrow(/detached/);
});

test('clears or replaces a large selection without sorting the outgoing highlights', () => {
  const snapshot = field(10_000);
  const defaultSelection = snapshot.nodes.map((node) => node.id);
  const snapshots = vi.spyOn(PlacementHighlights.prototype, 'targets', 'get');
  try {
    for (const clear of [true, false]) {
      const { controller } = placed(snapshot, { defaultSelection });
      expect(controller.selection).toHaveLength(defaultSelection.length);
      snapshots.mockClear();
      const targets = getHighlightTargets(controller);
      expect(targets instanceof Map && targets.size).toBe(defaultSelection.length);
      expect(snapshots).not.toHaveBeenCalled();
      if (clear) {
        controller.clearSelection();
      } else {
        controller.select('0', 'replace');
      }
      expect(snapshots).not.toHaveBeenCalled();
      expect(controller.selection).toEqual(clear ? [] : ['0']);
      expect(controller.getHighlights()).toHaveLength(clear ? 0 : 1);
      expect(snapshots).toHaveBeenCalledOnce();
    }
  } finally {
    snapshots.mockRestore();
  }
});

test(
  'keeps frame role updates and rollback local across a large offscreen selection',
  { timeout: 30_000 },
  () => {
    const snapshot = field(100_000);
    const grid = snapshot.leaves[0]!.grid!;
    const end = {
      explicitContainerId: 'root',
      localU: grid.rows % 2 ? 2 * grid.columns - 1 : 1,
      localV: 2 * grid.rows - 1,
    };
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: 1.5,
      centerV: 1.5,
      zoom: 32,
      widthCss: 100,
      heightCss: 100,
    });
    const onSelectionChange = vi.fn();
    const { controller, presentation, geometry, placement, publish, at } = placed(snapshot, {
      // Force each measured selection to build its own observable index.
      selection: ['1', '2', '3'],
      defaultHover: '0',
      onSelectionChange,
    });
    const visible = queryFrustumChunks(geometry.index, camera);
    expect(visible).toEqual([0]);
    // Keep the number of selected rows on the two edited chunks fixed.
    // The remaining selected nodes only exercise the offscreen index.
    const exchangeChunk = snapshot.chunks.find(
      (item) => item.cellU > 0 && item.nodes.entityIndex.length,
    )!;
    const counterpart = snapshot.nodes[exchangeChunk.nodes.entityIndex[0]!]!.id;
    const remote = snapshot.chunks.flatMap((chunk) =>
      chunk !== exchangeChunk &&
      (chunk.cellU > 0 || chunk.cellV > 0) &&
      (chunk.cellU !== Math.floor(end.localU / 16) || chunk.cellV !== Math.floor(end.localV / 16))
        ? Array.from(chunk.nodes.entityIndex, (rank) => snapshot.nodes[rank]!.id)
        : [],
    );
    const index = getControllerTargetIndex(controller)!;
    if (index.storage !== 'snapshot') {
      throw new Error('Expected resident grid');
    }
    let reads = 0;
    let writes = 0;
    for (const key of [
      'chunkOriginBuffers',
      'chunkNodeBuffers',
      'chunkLandmarkBuffers',
      'chunkOrigins',
      'chunkNodes',
      'entityRows',
      'entityChunks',
    ] as const) {
      Object.defineProperty(index, key, {
        value: new Proxy(index[key], {
          get(target, key) {
            if (typeof key === 'string' && key !== 'length') {
              reads++;
            }
            return Reflect.get(target, key, target) as unknown;
          },
        }),
      });
    }
    const snapshots = vi.spyOn(PlacementHighlights.prototype, 'targets', 'get');
    let walked = 0;
    // Observe the controller and overlay indices. Charge each traversal the
    // entire index, including any reintroduced per-chunk attachment walk.
    class SelectionIndex<K, V> extends Map<K, V> {
      override keys() {
        walked += this.size;
        return super.keys();
      }
      override values() {
        walked += this.size;
        return super.values();
      }
      override entries() {
        walked += this.size;
        return super.entries();
      }
      override [Symbol.iterator]() {
        walked += this.size;
        return super[Symbol.iterator]();
      }
      override forEach(...args: Parameters<Map<K, V>['forEach']>) {
        walked += this.size;
        super.forEach(...args);
      }
    }
    for (const size of [1, 100, 10_000, 99_000]) {
      const chosen = size === 1 ? ['0'] : ['0', counterpart, ...remote.slice(0, size - 2)];
      expect(chosen).toHaveLength(size);
      let overlay: ReturnType<typeof createHighlights>;
      vi.stubGlobal('Map', SelectionIndex);
      try {
        controller.sync({ selection: chosen });
        overlay = createHighlights(
          {
            setChunk() {},
            setOverlay() {
              writes++;
            },
          },
          geometry.snapshot,
          world,
          'test:',
          { editable: true },
        );
      } finally {
        vi.unstubAllGlobals();
      }
      const ids = controller.selection;
      overlay.sync(controller.getHighlights());
      overlay.prepareDirect(visible, camera, 0, () => 0);
      expect(snapshots).toHaveBeenCalled();
      expect(reads).toBeGreaterThanOrEqual(size);
      snapshots.mockClear();
      reads = writes = walked = 0;
      const attached = vi.spyOn(guards, 'isBufferAttached');
      function sample() {
        const work = {
          reads,
          writes,
          walked,
          checks: attached.mock.calls.length,
          pools: new Set(attached.mock.calls.map(([buffer]) => buffer)).size,
          snapshots: snapshots.mock.calls.length,
        };
        reads = writes = walked = 0;
        snapshots.mockClear();
        attached.mockClear();
        return work;
      }
      function hover(hit: ReturnType<typeof at>, commit = true) {
        const changes = presentation.prepare(undefined, hit);
        if (!changes || changes.length !== 2) {
          throw new Error('Expected two changed roles');
        }
        overlay.apply(changes);
        overlay.prepareDirect(visible, camera, 0, () => 0);
        overlay.appendChunks([0], 'plan', 'full', [], 0);
        if (commit) {
          presentation.commit();
          presentation.flush();
        } else {
          presentation.discard();
          const restore = presentation.restoreHighlights(changes);
          if (restore?.length !== 2) {
            throw new Error('Expected a local rollback');
          }
          overlay.apply(restore);
        }
      }
      const node = at(1, 1);
      const ground = at(2, 1);
      hover(ground, false);
      const rollback = sample();
      hover(ground);
      hover(node);
      const roles = sample();
      const move = publish(placement.move('0', end));
      overlay.apply(move.changes!);
      hover(at(1, 1));
      const undo = publish(placement.undo(move.transaction));
      overlay.apply(undo.changes!);
      hover(at(1, 1));
      const edits = sample();
      // Both selected endpoints cross chunk boundaries. Refresh their roles
      // and pick the new occupant without walking the unrelated selection.
      const exchange = publish(placement.swap('0', counterpart, placement.revision));
      overlay.apply(exchange.changes!);
      hover(at(1, 1));
      const restore = publish(placement.undo(exchange.transaction));
      overlay.apply(restore.changes!);
      hover(at(1, 1));
      const swaps = sample();
      attached.mockRestore();
      expect(exchange.changes).toHaveLength(size === 1 ? 1 : 2);
      expect(restore.changes).toHaveLength(2);
      expect(move.changes).toHaveLength(1);
      expect(undo.changes).toHaveLength(1);
      expect(controller.selection).toBe(ids);
      expect(controller.hoveredId).toBe('0');
      expect(onSelectionChange).not.toHaveBeenCalled();
      for (const step of [rollback, roles, edits, swaps]) {
        expect(step.snapshots).toBe(0);
        expect(step.walked).toBeLessThan(12);
        expect(step.reads).toBeLessThan(64);
        expect(step.checks).toBeLessThan(40);
        expect(step.writes).toBeLessThan(20);
      }
      // Verify the instrumentation catches a full walk when explicitly requested.
      const all = controller.getHighlights();
      expect(walked).toBeGreaterThanOrEqual(size);
      walked = 0;
      overlay.sync(all);
      expect(walked).toBeGreaterThanOrEqual(size);
      snapshots.mockClear();
      console.info('Placement selection', JSON.stringify({ size, rollback, roles, edits, swaps }));
      overlay.dispose();
    }
    snapshots.mockRestore();
  },
);

test('resets recorded hover when a queued non-pointer controlled hover recovers or fails during drain', () => {
  const source = field(12);
  const validated = validateSceneSnapshot(source, { collectTargets: true, buildRouting: true });
  const placement = createPlacement(validated, 'base');
  const geometry = createPlacementGeometry(validated, placement);
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 1.5,
    centerV: 1.5,
    widthCss: 100,
    heightCss: 100,
    zoom: 32,
  });
  const hit0 = pick({
    world,
    camera,
    snapshot: geometry.snapshot,
    index: geometry.index,
    xCss: 50,
    yCss: 50,
  });
  if (hit0.kind !== 'node') {
    throw new Error('Expected node hit');
  }

  const bgHit = pick({
    world,
    camera,
    snapshot: geometry.snapshot,
    index: geometry.index,
    xCss: 1,
    yCss: 1,
  });
  if (bgHit.kind !== 'background') {
    throw new Error('Expected background hit');
  }

  function recordWithSettle(
    getController: () => ReturnType<typeof createInteractionControllerWithLifetime>['controller'],
    log: (readonly [string | null | undefined, string | undefined])[],
  ) {
    return (id: string | null | undefined, settle?: string): void => {
      log.push([id, settle]);
      if (settle === 'always' || settle === 'sync') {
        getNativeInput(getController()).hover.pending = false;
      }
    };
  }

  // Case A: stale non-pointer controlled applyHoverHit hits recoverHover,
  // clearing hoverProposal and resetting hover once.
  // Assert recordedA inside selectionCallsA === 2 BEFORE throwing so deleting the
  // recoverHover branch fails instead of being masked by drainFailed, and assert again
  // after throwing so missing hoverProposal cleanup fails via duplicate reset.
  let hitCurrent = true;
  let selectionCallsA = 0;
  const recordedA: (readonly [string | null | undefined, string | undefined])[] = [];
  const hoverCallsA: (string | null)[] = [];
  let queuedA = false;
  const a = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          selectionCallsA++;
          if (selectionCallsA === 1) {
            a.controller.select('1');
          } else if (selectionCallsA === 2) {
            expect(recordedA).toEqual([
              ['0', 'always'],
              [undefined, undefined],
            ]);
            throw new Error('later boom');
          }
        },
        onHoverChange(event) {
          hoverCallsA.push(event.next?.id ?? null);
        },
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => hitCurrent,
    recordWithSettle(() => a.controller, recordedA),
  );
  getNativeInput(a.controller).hover.pending = true;
  a.controller.subscribe(() => {
    if (!queuedA) {
      queuedA = true;
      a.controller.applyHoverHit(hit0, 'programmatic');
      hitCurrent = false;
    }
  });
  expect(() => a.controller.select('0')).toThrow('later boom');
  expect(queuedA).toBe(true);
  expect(selectionCallsA).toBe(2);
  expect(hoverCallsA).toEqual([]);
  expect(recordedA).toEqual([
    ['0', 'always'],
    [undefined, undefined],
  ]);

  // Case B: a throwing earlier event in drain drops a queued non-pointer controlled hover
  // and resets recorded hover via hoverProposal ownership.
  const recordedB: (readonly [string | null | undefined, string | undefined])[] = [];
  const hoverCallsB: (string | null)[] = [];
  let queuedB = false;
  const b = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          throw new Error('selection boom');
        },
        onHoverChange(event) {
          hoverCallsB.push(event.next?.id ?? null);
        },
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => b.controller, recordedB),
  );
  getNativeInput(b.controller).hover.pending = true;
  b.controller.subscribe(() => {
    if (!queuedB) {
      queuedB = true;
      b.controller.setHover('1', 'programmatic');
    }
  });
  expect(() => b.controller.select('0')).toThrow('selection boom');
  expect(queuedB).toBe(true);
  expect(hoverCallsB).toEqual([]);
  expect(recordedB).toEqual([
    ['1', 'always'],
    [undefined, undefined],
  ]);

  // Case C: an unrecorded programmatic hover (hoverInput.pending === false) dropped by a throwing
  // drain must NOT reset recordHover(undefined) and wipe an unrelated stationary proposed target.
  const recordedC: (readonly [string | null | undefined, string | undefined])[] = [];
  let queuedC = false;
  const c = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          throw new Error('selection boom C');
        },
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => c.controller, recordedC),
  );
  c.controller.subscribe(() => {
    if (!queuedC) {
      queuedC = true;
      c.controller.setHover('1', 'programmatic');
    }
  });
  expect(() => c.controller.select('0')).toThrow('selection boom C');
  expect(queuedC).toBe(true);
  expect(recordedC).toEqual([]);

  // Case D: a recorded programmatic hover superseded by sync({ hover: '1' }) before a throwing
  // drain must NOT reset recordHover(undefined) and wipe the newly synced '1'.
  const recordedD: (readonly [string | null | undefined, string | undefined])[] = [];
  let queuedD = false;
  const d = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          throw new Error('selection boom D');
        },
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => d.controller, recordedD),
  );
  getNativeInput(d.controller).hover.pending = true;
  d.controller.subscribe(() => {
    if (!queuedD) {
      queuedD = true;
      d.controller.setHover('0', 'programmatic');
      d.controller.sync({ hover: '1' });
    }
  });
  expect(() => d.controller.select('0')).toThrow('selection boom D');
  expect(queuedD).toBe(true);
  expect(recordedD).toEqual([
    ['0', 'always'],
    ['1', 'sync'],
  ]);

  // Case E: a stale programmatic applyHoverHit superseded by a pointer setHover('1', 'pointer')
  // must NOT call recordHover(undefined) from recoverHover and clobber the newer pointer proposal.
  const recordedE: (readonly [string | null | undefined, string | undefined])[] = [];
  const hoverCallsE: (string | null)[] = [];
  let hitCurrentE = true;
  let queuedE = false;
  const e = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {},
        onHoverChange(event) {
          hoverCallsE.push(event.next?.id ?? null);
        },
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => hitCurrentE,
    recordWithSettle(() => e.controller, recordedE),
  );
  getNativeInput(e.controller).hover.pending = true;
  e.controller.subscribe(() => {
    if (!queuedE) {
      queuedE = true;
      e.controller.applyHoverHit(hit0, 'programmatic');
      hitCurrentE = false;
      e.controller.setHover('1', 'pointer');
    }
  });
  e.controller.select('0');
  expect(queuedE).toBe(true);
  expect(recordedE).toEqual([
    ['0', 'always'],
    ['1', 'always'],
  ]);
  expect(hoverCallsE).toEqual(['1']);

  // Case F: unchanged sync({ hover: null }) after a recorded programmatic hover (which already
  // cleared hoverInput.pending = false via 'always') must still take ownership of
  // hoverProposal, call recordHover(null, 'ack'), and prevent drainFailed from resetting.
  const recordedF: (readonly [string | null | undefined, string | undefined])[] = [];
  let queuedF = false;
  const f = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          throw new Error('selection boom F');
        },
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => f.controller, recordedF),
  );
  getNativeInput(f.controller).hover.pending = true;
  f.controller.subscribe(() => {
    if (!queuedF) {
      queuedF = true;
      f.controller.setHover('0', 'programmatic');
      expect(getNativeInput(f.controller).hover.pending).toBe(false);
      f.controller.sync({ hover: null });
    }
  });
  expect(() => f.controller.select('0')).toThrow('selection boom F');
  expect(queuedF).toBe(true);
  expect(recordedF).toEqual([
    ['0', 'always'],
    [null, 'ack'],
  ]);

  // Case G1: stale programmatic applyHoverHit superseded by a second programmatic setHover('1')
  // after hover.pending became false must transfer hoverProposal so recoverHover(event0)
  // does not emit recordHover(undefined).
  const recordedG1: (readonly [string | null | undefined, string | undefined])[] = [];
  const hoverCallsG1: (string | null)[] = [];
  let hitCurrentG1 = true;
  let queuedG1 = false;
  const g1 = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {},
        onHoverChange(event) {
          hoverCallsG1.push(event.next?.id ?? null);
        },
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => hitCurrentG1,
    recordWithSettle(() => g1.controller, recordedG1),
  );
  getNativeInput(g1.controller).hover.pending = true;
  g1.controller.subscribe(() => {
    if (!queuedG1) {
      queuedG1 = true;
      g1.controller.applyHoverHit(hit0, 'programmatic');
      expect(getNativeInput(g1.controller).hover.pending).toBe(false);
      hitCurrentG1 = false;
      g1.controller.setHover('1', 'programmatic');
    }
  });
  g1.controller.select('0');
  expect(queuedG1).toBe(true);
  expect(recordedG1).toEqual([
    ['0', 'always'],
    ['1', 'always'],
  ]);
  expect(hoverCallsG1).toEqual(['1']);

  // Case G2: recorded programmatic hover followed by no-op programmatic setHover(null) before
  // a throwing drain must clear hoverProposal and record [null, 'always'] without a
  // trailing drainFailed reset.
  const recordedG2: (readonly [string | null | undefined, string | undefined])[] = [];
  let queuedG2 = false;
  const g2 = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          throw new Error('selection boom G2');
        },
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => g2.controller, recordedG2),
  );
  getNativeInput(g2.controller).hover.pending = true;
  g2.controller.subscribe(() => {
    if (!queuedG2) {
      queuedG2 = true;
      g2.controller.setHover('0', 'programmatic');
      expect(getNativeInput(g2.controller).hover.pending).toBe(false);
      g2.controller.setHover(null, 'programmatic');
    }
  });
  expect(() => g2.controller.select('0')).toThrow('selection boom G2');
  expect(queuedG2).toBe(true);
  expect(recordedG2).toEqual([
    ['0', 'always'],
    [null, 'always'],
  ]);

  // Case H: presentation.commit() with a confirming frame.hit matching current hoveredId (null)
  // must clear hoverProposal so a superseded queued pointer proposal is neither delivered
  // nor reset by a subsequent throwing drain.
  const recordedH1: (readonly [string | null | undefined, string | undefined])[] = [];
  const hoverCallsH1: (string | null)[] = [];
  let queuedH1 = false;
  const h1 = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {},
        onHoverChange(event) {
          hoverCallsH1.push(event.next?.id ?? null);
        },
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => h1.controller, recordedH1),
  );
  h1.controller.subscribe(() => {
    if (!queuedH1) {
      queuedH1 = true;
      h1.controller.setHover('1', 'pointer');
      expect(h1.presentation.prepare(undefined, bgHit)).not.toBe(false);
      h1.presentation.commit();
    }
  });
  h1.controller.select('0');
  expect(queuedH1).toBe(true);
  expect(hoverCallsH1).toEqual([]);
  expect(recordedH1).toEqual([
    ['1', 'always'],
    [null, 'frame'],
  ]);

  const recordedH2: (readonly [string | null | undefined, string | undefined])[] = [];
  let queuedH2 = false;
  const h2 = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {
          throw new Error('selection boom H2');
        },
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => h2.controller, recordedH2),
  );
  h2.controller.subscribe(() => {
    if (!queuedH2) {
      queuedH2 = true;
      h2.controller.setHover('1', 'pointer');
      expect(h2.presentation.prepare(undefined, bgHit)).not.toBe(false);
      h2.presentation.commit();
    }
  });
  expect(() => h2.controller.select('0')).toThrow('selection boom H2');
  expect(queuedH2).toBe(true);
  expect(recordedH2).toEqual([
    ['1', 'always'],
    [null, 'frame'],
  ]);

  // Case H3: presentation.stage(nextIndex) + presentation.commit() with frame.hit === undefined
  // and unchanged hover must clear hoverProposal and emit recordHover(undefined) once, because
  // enqueue() skips events bound to the replaced TargetIndex.
  for (const shouldThrow of [false, true]) {
    const recordedH3: (readonly [string | null | undefined, string | undefined])[] = [];
    const hoverCallsH3: (string | null)[] = [];
    let queuedH3 = false;
    const h3 = createInteractionControllerWithLifetime(
      {
        snapshot: null,
        interaction: {
          hover: null,
          onSelectionChange() {
            if (shouldThrow) {
              throw new Error('selection boom H3');
            }
          },
          onHoverChange(event) {
            hoverCallsH3.push(event.next?.id ?? null);
          },
        },
      },
      () => true,
      () => true,
      recordWithSettle(() => h3.controller, recordedH3),
    );
    const installation = Object.freeze({}) as GraphInstallation;
    const firstTargets = buildTargetIndex(source);
    const secondTargets = buildTargetIndex(field(12));
    h3.presentation.clear(installation);
    h3.presentation.stage(firstTargets);
    expect(h3.presentation.prepare(undefined)).not.toBe(false);
    h3.presentation.commit();
    expect(recordedH3).toEqual([]);

    h3.controller.subscribe(() => {
      if (!queuedH3) {
        queuedH3 = true;
        h3.controller.setHover('1', 'pointer');
        h3.presentation.stage(secondTargets);
        expect(h3.presentation.prepare(undefined)).not.toBe(false);
        h3.presentation.commit();
        if (shouldThrow) {
          h3.controller.select('1');
        }
      }
    });
    if (shouldThrow) {
      expect(() => h3.controller.select('0')).toThrow('selection boom H3');
    } else {
      h3.controller.select('0');
    }
    expect(queuedH3).toBe(true);
    expect(hoverCallsH3).toEqual([]);
    expect(recordedH3).toEqual([
      ['1', 'always'],
      [undefined, undefined],
    ]);
  }

  // Case I: resetEvents via clearListeners() leaves an unrecorded programmatic hover untouched
  // while resetting a recorded programmatic hover once.
  const recordedI1: (readonly [string | null | undefined, string | undefined])[] = [];
  const i1 = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {},
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => i1.controller, recordedI1),
  );
  i1.controller.subscribe(() => {
    i1.controller.setHover('1', 'programmatic');
    i1.clearListeners();
  });
  i1.controller.select('0');
  expect(recordedI1).toEqual([]);

  const recordedI2: (readonly [string | null | undefined, string | undefined])[] = [];
  const i2 = createInteractionControllerWithLifetime(
    {
      snapshot: geometry.snapshot,
      interaction: {
        hover: null,
        onSelectionChange() {},
        onHoverChange() {},
      },
      validatedTargets: geometry.targets,
    },
    () => true,
    () => true,
    recordWithSettle(() => i2.controller, recordedI2),
  );
  getNativeInput(i2.controller).hover.pending = true;
  i2.controller.subscribe(() => {
    i2.controller.setHover('1', 'programmatic');
    i2.clearListeners();
  });
  i2.controller.select('0');
  expect(recordedI2).toEqual([
    ['1', 'always'],
    [undefined, undefined],
  ]);
});

test('moves both selected bounds even at unchanged rows and re-picks stationary hover', () => {
  const { controller, presentation, placement, publish, at } = placed(field(), {
    defaultSelection: ['0', '1', '2'],
    defaultHover: '0',
  });
  controller.setFocus('1');
  const before = controller.getHighlights();
  const a = controller.getTarget('0')!;
  const b = controller.getTarget('1')!;
  const { changes, transaction } = publish(placement.swap('0', '1', 0));
  expect(changes).toHaveLength(2);
  expect(controller.getTarget('0')).toEqual({ ...a, bounds: b.bounds });
  expect(controller.getTarget('1')).toEqual({ ...b, bounds: a.bounds });
  expect(controller.getHighlights().find((t) => t.id === '2')).toEqual(
    before.find((t) => t.id === '2'),
  );
  expect(at(1, 1)).toMatchObject({ kind: 'node', id: '1' });
  expect(at(3, 1)).toMatchObject({ kind: 'node', id: '0' });
  presentation.prepare(undefined, at(1, 1));
  presentation.discard();
  expect(controller.hoveredId).toBe('0');
  presentation.prepare(undefined, at(1, 1));
  presentation.commit();
  presentation.flush();
  expect(controller.hoveredId).toBe('1');
  expect(controller.focusedId).toBe('1');
  expect(controller.selection).toEqual(['0', '1', '2']);
  publish(placement.undo(transaction));
  expect(controller.getTarget('0')).toEqual(a);
  expect(controller.getTarget('1')).toEqual(b);
});
