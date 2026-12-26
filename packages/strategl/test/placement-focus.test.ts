import { expect, it, vi } from 'vitest';
import {
  attachAccessibility,
  attachRuntimeAccessibility,
} from '../src/interaction/accessibility.js';
import {
  createInteractionControllerWithLifetime,
  type InteractionPresentation,
} from '../src/interaction/controller.js';
import * as order from '../src/interaction/focus-order.js';
import * as spatial from '../src/interaction/focus-spatial.js';
import {
  buildFocusTraversal,
  focusTargetInfo,
  type FocusTraversal,
} from '../src/interaction/focus-traversal.js';
import { buildTargetIndex, getControllerTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type GraphLayout, type PlacementState } from '../src/layout.js';
import { createPlacement, type PlacementDraft } from '../src/layout/placement.js';
import {
  createPlacementGeometry,
  type PlacementGeometry,
} from '../src/layout/placement-geometry.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import { Element } from './accessibility-fixture.js';

const root = { id: 'root', parentId: null };
const plan = { mode: 'plan' as const, centerU: 2.5, centerV: 2.5 };

function units(count: number, containerId = 'root') {
  return Array.from({ length: count }, (_, i) => ({ id: 'n' + i, containerId }));
}

function install(graph: GraphLayout, initial?: PlacementState) {
  const validated = validateSceneSnapshot(packScene(graph), {
    collectTargets: true,
    buildRouting: true,
  });
  const state = createPlacement(validated, 'focus', initial);
  const geometry = createPlacementGeometry(validated, state);
  const index = buildTargetIndex(geometry.snapshot, geometry.targets);
  function accept(
    value: PlacementDraft | string,
    presentation?: InteractionPresentation,
  ): number[] {
    if (typeof value === 'string') {
      throw new Error(value);
    }
    const edit = geometry.prepare(value.positions);
    const publish = presentation?.prepareMove(edit);
    edit.commit();
    value.commit();
    publish?.();
    return [...edit.moved.keys()];
  }
  return { index, geometry, state, accept };
}

function walk(table: FocusTraversal, count: number) {
  const ids: string[] = [];
  let previous: string | null = null;
  for (let i = 0; i < count; i++) {
    previous = table.byOrder(previous, ']')!;
    ids.push(previous);
  }
  return ids;
}

it('breaks directional search ties by the new order, including a flat four-item index', () => {
  const base = layoutGraph({ containers: [root], nodes: units(4), landmarks: [], edges: [] });
  const { index, state, accept } = install(base);
  const table = buildFocusTraversal(index);
  expect(table.byDirection(null, 'ArrowRight', plan)).toBe('n0');
  const moved = state.move('n0', state.slotAt('n0', 1, 3)!);
  table.move!(accept(moved));
  expect(walk(table, 5)).toEqual(['root', 'n1', 'n2', 'n0', 'n3']);
  // Both n0 and n1 are now exactly sqrt(2) from the camera center.
  expect(table.byDirection(null, 'ArrowRight', plan)).toBe('n1');
  expect(table.byOrder('n0', '[')).toBe('n2');
  expect(table.info('n0', true)).toMatchObject({ posInSet: 3, setSize: 4, selected: true });

  const restored = install(base, state.save());
  const reopened = buildFocusTraversal(restored.index);
  expect(walk(reopened, 5)).toEqual(walk(table, 5));
  const back = restored.state.move('n0', restored.state.slotAt('n0', 1, 1)!);
  reopened.move!(restored.accept(back));
  expect(walk(reopened, 5)).toEqual(['root', 'n0', 'n1', 'n2', 'n3']);
});

it('matches fresh traversal across holes, shelves, nested owners, both projections and undo', () => {
  const count = 96;
  const graph = layoutGraph(
    {
      containers: [root, { id: 'child', parentId: 'root' }],
      nodes: [
        ...units(count),
        { id: 'site', footprint: [3, 5], containerId: root.id },
        { id: 'single', containerId: 'child' },
      ],
      landmarks: [{ id: 'fixed', kind: 'test', containerId: root.id }],
      edges: [],
    },
    { minFreeSlots: 36, origin: { u: -(2 ** 48), v: 2 ** 48 } },
  );
  const { index, state, accept } = install(graph);
  const live = buildFocusTraversal(index);
  const grid = graph.leaves.find((leaf) => leaf.logicalContainerId === root.id)!.grid!;
  const free = [];
  for (let i = grid.occupied; i < grid.columns * grid.rows; i++) {
    const row = Math.floor(i / grid.columns);
    const column = i % grid.columns;
    const u = grid.u + 2 * (row % 2 ? grid.columns - 1 - column : column);
    free.push(state.slotAt('n0', u, grid.v + 2 * row)!);
  }
  let seed = 44;
  function choose(length: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * length);
  }
  const slots = index.slots.size;
  for (let step = 0; step < 240; step++) {
    const id = 'n' + choose(count);
    const i = choose(free.length);
    const prior = state.get(id)!.slot;
    const swap = step % 3 === 1;
    const move = swap
      ? state.swap(
          id,
          'n' + ((Number(id.slice(1)) + 1 + choose(count - 1)) % count),
          state.revision,
        )
      : state.move(id, free[i]!);
    if (typeof move === 'string') {
      throw new Error(move);
    }
    live.move!(accept(move));
    if (step % 5 === 0) {
      live.move!(accept(state.undo(move.transaction)));
    } else if (!swap) {
      free[i] = prior;
    }

    if (step % 11 === 0) {
      const row = state.get('single')!;
      const other = graph.leaves.find((leaf) => leaf.logicalContainerId === 'child')!.grid!;
      const u = other.u + (state.world(row.slot).u === other.u ? 2 : 0);
      live.move!(accept(state.move('single', state.slotAt('single', u, other.v)!)));
    }
    if (step % 7 !== 0 && step !== 239) {
      continue;
    }

    // Repack from the complete layout at the accepted places. The oracle
    // uses the ordinary immutable Hilbert index and its own sorted preorder.
    const placements = graph.scene.placements.map((row) => {
      const place = state.get(row.entityId);
      return place ? { ...row, ...state.world(place.slot) } : row;
    });
    const rebuilt = packScene({ ...graph, scene: { ...graph.scene, placements } });
    const expected = buildFocusTraversal(buildTargetIndex(rebuilt));
    const ids = walk(expected, slots);
    expect(walk(live, slots)).toEqual(ids);
    for (const id of [null, root.id, 'fixed', 'site', 'child', 'single', 'n' + choose(count)]) {
      if (id) {
        expect(live.info(id, false)).toEqual(expected.info(id, false));
      }
      for (const mode of ['plan', 'isometric'] as const) {
        const camera = { mode, centerU: grid.u + choose(24), centerV: grid.v + choose(24) };
        for (const key of ['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight'] as const) {
          expect(live.byDirection(id, key, camera)).toBe(expected.byDirection(id, key, camera));
        }
      }
    }
  }
});

function trackWork({ snapshot, targets }: PlacementGeometry, adaptive: boolean) {
  const counts = { rows: 0, order: 0, refit: 0, navigation: 0 };
  function tracked<T extends object>(array: T, phase: keyof typeof counts): T {
    return new Proxy(array, {
      get(target, key) {
        if (typeof key === 'string' && key !== 'length') {
          counts[phase]++;
        }
        return Reflect.get(target, key, target);
      },
    });
  }

  const create = order.createFocusOrder;
  vi.spyOn(order, 'createFocusOrder').mockImplementation((targets, entries, centers, parent) =>
    create(targets, entries, tracked(centers, 'order'), parent),
  );
  const build = spatial.buildFocusSpatialTree;
  vi.spyOn(spatial, 'buildFocusSpatialTree').mockImplementation((entries, centers, groups) =>
    build(entries, tracked(centers, 'refit'), groups),
  );
  const query = spatial.queryDirection;
  vi.spyOn(spatial, 'queryDirection').mockImplementation((tree, centers, ...args) =>
    query(tree, tracked(centers, 'navigation'), ...args),
  );
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      interaction: {},
      snapshot: { ...snapshot, chunks: tracked(snapshot.chunks, 'rows') },
      validatedTargets: {
        ...targets,
        entityChunks: tracked(targets.entityChunks, 'rows'),
        entityRows: tracked(targets.entityRows, 'rows'),
      },
    },
    () => true,
  );
  // Keep the same four displayed objects as unrelated resident rows grow.
  const view = adaptive
    ? {
        slots: [0, 1, 2, 3, 4],
        parent: (slot: number) => (slot ? 0 : -1),
        visible: (id: string) => targets.slots.get(id)! < 5,
        unsupported: false,
      }
    : undefined;
  function frame() {
    presentation.prepare(view);
    presentation.commit();
    presentation.flush();
  }
  frame();
  const element = new Element();
  const handle = attachRuntimeAccessibility(element as unknown as HTMLElement, {
    controller,
    camera: plan,
  });
  controller.setFocus('n1');
  return {
    presentation,
    view,
    frame,
    handle,
    controller,
    element,
    position(this: void) {
      const current = element.getAttribute('aria-activedescendant');
      const entry = element.children[0]!.children[0]!.children.find((item) => item.id === current);
      return Number(entry?.getAttribute('aria-posinset'));
    },
    sample(this: void) {
      const result = { ...counts };
      counts.rows = counts.order = counts.refit = counts.navigation = 0;
      return result;
    },
  };
}

it('keeps cold adaptive positions on the displayed frame during a move and its undo', () => {
  const graph = layoutGraph({ containers: [root], nodes: units(100), landmarks: [], edges: [] });
  const { state, geometry, accept } = install(graph);
  const { controller, presentation, view, frame, position, handle } = trackWork(geometry, true);
  const move = state.move('n0', state.slotAt('n0', 1, 19)!);
  if (typeof move === 'string') {
    throw new Error(move);
  }
  function positions() {
    controller.setFocus('n0');
    const node = position();
    controller.setFocus('n1');
    return [node, position()];
  }
  expect(positions()).toEqual([1, 2]);
  accept(move, presentation);
  expect(controller.getTarget('n0')!.bounds.minV).toBe(19);
  presentation.prepare(view);
  presentation.discard();
  expect(positions()).toEqual([1, 2]);
  frame();
  expect(positions()).toEqual([4, 1]);
  accept(state.undo(move.transaction), presentation);
  expect(controller.getTarget('n0')!.bounds.minV).toBe(1);
  expect(positions()).toEqual([4, 1]);
  frame();
  expect(positions()).toEqual([1, 2]);
  expect(spatial.buildFocusSpatialTree).not.toHaveBeenCalled();
  handle.dispose();
});

it.each(
  [100, 10_000, 100_000].flatMap((count) => [false, true].map((adaptive) => ({ count, adaptive }))),
)(
  'bounds the placement update through the next focus command with $count siblings, adaptive=$adaptive',
  ({ count, adaptive }) => {
    const base = layoutGraph(
      { containers: [root], nodes: units(count), landmarks: [], edges: [] },
      { minFreeSlots: count },
    );
    const { state, index, geometry, accept } = install(base);
    const grid = base.leaves[0]!.grid!;
    const slot = state.slotAt('n0', 2 * grid.columns - 1, 2 * grid.rows - 1)!;
    const { controller, presentation, frame, handle, element, position, sample } = trackWork(
      geometry,
      adaptive,
    );
    const full = sample();
    if (!adaptive) {
      expect(full.rows).toBeGreaterThan(count);
    }
    function navigate(moved: boolean) {
      expect(controller.focusedId).toBe('n1');
      expect(position()).toBe(moved ? 1 : 2);
      element.key('Home');
      expect(controller.focusedId).toBe(root.id);
      element.key(']');
      expect(controller.focusedId).toBe(moved ? 'n1' : 'n0');
      element.key('ArrowRight');
      expect(controller.focusedId).toBe(moved ? 'n2' : 'n1');
      element.key('End');
      expect(controller.focusedId === 'n0').toBe(moved);
      expect(position()).toBe(adaptive ? 4 : count);
      controller.setFocus('n1');
      return sample();
    }
    const original = navigate(false);
    const move = state.move('n0', slot);
    if (typeof move === 'string') {
      throw new Error(move);
    }
    const rank = accept(move, presentation)[0]!;
    expect(index.entityChunks[rank]!).toBeGreaterThan(index.base!.fragmentMaxChunk[0]!);
    expect(index.entityChunks[rank]!).toBeLessThanOrEqual(index.fragmentMaxChunk[0]!);
    // The active placement traversal must never use these stale extrema.
    index.fragmentMinChunk.fill(0xffffffff);
    index.fragmentMaxChunk.fill(0xffffffff);
    frame();
    const moved = navigate(true);
    accept(state.undo(move.transaction), presentation);
    frame();
    const restored = navigate(false);
    for (const result of [moved, restored]) {
      expect(result.rows).toBeLessThan(100);
      expect(result.order > 0).toBe(!adaptive);
      expect(result.order).toBeLessThan(64 * Math.ceil(Math.log2(count)));
      expect(result.refit).toBeLessThanOrEqual(64 * 2 * 3);
      expect(result.navigation).toBeLessThanOrEqual(64 * 4);
    }
    expect(spatial.buildFocusSpatialTree).toHaveBeenCalledTimes(adaptive ? 6 : 2);
    handle.dispose();
    console.info('Placement focus', { count, adaptive, original, moved, restored });
  },
  30_000,
);

it('computes cold non-LOD focusTargetInfo across cross-chunk moves, pre-commit placement, and initial pins', () => {
  const count = 100;
  const graph = layoutGraph(
    { containers: [root], nodes: units(count), landmarks: [], edges: [] },
    { minFreeSlots: count },
  );
  const { geometry, state, accept } = install(graph);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot: geometry.snapshot, validatedTargets: geometry.targets, interaction: {} },
    () => true,
  );
  const index = getControllerTargetIndex(controller)!;
  if (index.storage !== 'snapshot') {
    throw new Error('Expected snapshot target index');
  }

  // Pick the last node originally residing in chunk 0 (base row will exceed working chunk 0 length
  // after n0 moves out of chunk 0 into a reserve chunk beyond base.fragmentMaxChunk[0]).
  const chunk0Count = index.chunkNodeCounts[0]!;
  expect(chunk0Count).toBeGreaterThan(1);
  const lastChunk0Rank = geometry.snapshot.chunks[0]!.nodes.entityIndex[chunk0Count - 1]!;
  const lastChunk0Id = geometry.snapshot.nodes[lastChunk0Rank]!.id;
  const baseMaxChunk = index.base!.fragmentMaxChunk[0]!;

  // Find a free slot residing in a chunk strictly beyond base.fragmentMaxChunk[0].
  const bounds = controller.getTarget(root.id)!.bounds;
  let farSlot: { explicitContainerId: string; localU: number; localV: number } | undefined;
  for (let localV = Math.floor(bounds.maxV - bounds.minV) - 1; localV >= 1 && !farSlot; localV--) {
    for (
      let localU = Math.floor(bounds.maxU - bounds.minU) - 1;
      localU >= 1 && !farSlot;
      localU--
    ) {
      const candidate = { explicitContainerId: root.id, localU, localV };
      const probe = state.move('n0', candidate);
      if (typeof probe !== 'string') {
        const chunkCol = Math.floor(
          (probe.positions.get('n0')!.u - geometry.snapshot.origin.u) / 16,
        );
        const chunkRow = Math.floor(
          (probe.positions.get('n0')!.v - geometry.snapshot.origin.v) / 16,
        );
        const stride = geometry.snapshot.chunks.at(-1)!.cellV + 1;
        if (chunkCol * stride + chunkRow > baseMaxChunk) {
          farSlot = candidate;
        }
      }
    }
  }
  expect(farSlot).toBeDefined();

  // Stage and accept move without committing the frame yet (previousPlacement active).
  const draft = state.move('n0', farSlot!);
  if (typeof draft === 'string') {
    throw new Error(draft);
  }
  const rank = accept(draft, presentation)[0]!;
  expect(index.entityChunks[rank]!).toBeGreaterThan(baseMaxChunk);
  expect(index.fragmentMaxChunk[0]!).toBeGreaterThanOrEqual(index.entityChunks[rank]!);

  // Pre-commit: focusTargetInfo must honor previousPlacement for n0 and resolve lastChunk0Id
  // via working entityChunks/entityRows instead of crashing on base-remapped target.address.
  const preMovedN0 = focusTargetInfo(index, controller.getTarget('n0')!, false);
  const preMovedLast = focusTargetInfo(index, controller.getTarget(lastChunk0Id)!, false);
  expect(preMovedN0).toMatchObject({ kind: 'node', id: 'n0', posInSet: 1, setSize: count });
  expect(preMovedLast).toMatchObject({ kind: 'node', id: lastChunk0Id, setSize: count });
  expect(preMovedLast!.posInSet).toBeGreaterThan(1);

  // Commit frame: previousPlacement clears; n0 now sorts at the far reserve slot and lastChunk0Id
  // shifts forward by 1 without throwing Unexpected scene entity count or reading a wrong node.
  expect(presentation.prepare(undefined)).not.toBe(false);
  presentation.commit();
  const postMovedN0 = focusTargetInfo(index, controller.getTarget('n0')!, false);
  const postMovedLast = focusTargetInfo(index, controller.getTarget(lastChunk0Id)!, false);
  expect(postMovedN0).toMatchObject({ kind: 'node', id: 'n0', posInSet: count, setSize: count });
  expect(postMovedLast).toMatchObject({
    kind: 'node',
    id: lastChunk0Id,
    posInSet: preMovedLast!.posInSet - 1,
    setSize: count,
  });

  // Cold reopen with initial pins must also widen fragmentMaxChunk and resolve n0 cleanly.
  const reopened = install(graph, state.save());
  const reopenedCtrl = createInteractionControllerWithLifetime(
    {
      snapshot: reopened.geometry.snapshot,
      validatedTargets: reopened.geometry.targets,
      interaction: {},
    },
    () => true,
  );
  expect(reopened.index.fragmentMaxChunk[0]!).toBeGreaterThanOrEqual(
    reopened.index.entityChunks[rank]!,
  );
  const coldReopenedN0 = focusTargetInfo(
    reopened.index,
    reopenedCtrl.controller.getTarget('n0')!,
    false,
  );
  expect(coldReopenedN0).toMatchObject({ kind: 'node', id: 'n0', posInSet: count, setSize: count });

  // Undo cross-chunk move and verify pre-commit and post-commit cold focusTargetInfo on restore.
  const undoDraft = state.undo(draft.transaction);
  accept(undoDraft, presentation);
  const preRestoreN0 = focusTargetInfo(index, controller.getTarget('n0')!, false);
  expect(preRestoreN0).toMatchObject({ kind: 'node', id: 'n0', posInSet: count, setSize: count });
  expect(presentation.prepare(undefined)).not.toBe(false);
  presentation.commit();
  const postRestoreN0 = focusTargetInfo(index, controller.getTarget('n0')!, false);
  expect(postRestoreN0).toMatchObject({ kind: 'node', id: 'n0', posInSet: 1, setSize: count });
});

it('honors index.previousPlacement in buildFocusTraversal before commit and updates on move', () => {
  const count = 100;
  const graph = layoutGraph(
    { containers: [root], nodes: units(count), landmarks: [], edges: [] },
    { minFreeSlots: count },
  );
  const { geometry, state, accept } = install(graph);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot: geometry.snapshot, validatedTargets: geometry.targets, interaction: {} },
    () => true,
  );
  const index = getControllerTargetIndex(controller)!;
  if (index.storage !== 'snapshot') {
    throw new Error('Expected snapshot target index');
  }
  const camera = { mode: 'plan' as const, centerU: 0, centerV: 0 };
  const baseline = buildFocusTraversal(index);
  const initialLast = baseline.byOrder(null, 'End');
  const initialRightOfN0 = baseline.byDirection('n0', 'ArrowRight', camera);
  expect(initialLast).not.toBe('n0');
  expect(initialRightOfN0).not.toBeNull();
  expect(initialRightOfN0).not.toBe('n0');

  const bounds = controller.getTarget(root.id)!.bounds;
  let farSlot: { explicitContainerId: string; localU: number; localV: number } | undefined;
  for (let localV = Math.floor(bounds.maxV - bounds.minV) - 1; localV >= 1 && !farSlot; localV--) {
    for (
      let localU = Math.floor(bounds.maxU - bounds.minU) - 1;
      localU >= 1 && !farSlot;
      localU--
    ) {
      const candidate = { explicitContainerId: root.id, localU, localV };
      if (typeof state.move('n0', candidate) !== 'string') {
        farSlot = candidate;
      }
    }
  }
  expect(farSlot).toBeDefined();

  // Stage and accept move without committing the frame (previousPlacement active).
  const draft = state.move('n0', farSlot!);
  if (typeof draft === 'string') {
    throw new Error(draft);
  }
  const rank = accept(draft, presentation);
  const preTraversal = buildFocusTraversal(index);
  expect(preTraversal.info('n0', false)).toMatchObject({
    kind: 'node',
    id: 'n0',
    posInSet: 1,
    setSize: count,
  });
  expect(preTraversal.byOrder(root.id, ']')).toBe('n0');
  expect(preTraversal.byOrder(null, 'End')).toBe(initialLast);
  expect(preTraversal.byDirection('n0', 'ArrowRight', camera)).toBe(initialRightOfN0);

  // Commit frame and advance the traversal built during previousPlacement via move(rank).
  expect(presentation.prepare(undefined)).not.toBe(false);
  presentation.commit();
  preTraversal.move!(rank);
  const freshPost = buildFocusTraversal(index);
  expect(preTraversal.info('n0', false)).toMatchObject({
    kind: 'node',
    id: 'n0',
    posInSet: count,
    setSize: count,
  });
  expect(preTraversal.byOrder(null, 'End')).toBe('n0');
  expect(preTraversal.byOrder(root.id, ']')).toBe(freshPost.byOrder(root.id, ']'));
  expect(preTraversal.byDirection('n0', 'ArrowLeft', camera)).toBe(
    freshPost.byDirection('n0', 'ArrowLeft', camera),
  );
  expect(preTraversal.byDirection('n0', 'ArrowUp', camera)).toBe(
    freshPost.byDirection('n0', 'ArrowUp', camera),
  );

  // Undo and verify pre-commit buildFocusTraversal keeps farSlot until commit.
  const undoDraft = state.undo(draft.transaction);
  accept(undoDraft, presentation);
  const preUndoTraversal = buildFocusTraversal(index);
  expect(preUndoTraversal.info('n0', false)).toMatchObject({
    kind: 'node',
    id: 'n0',
    posInSet: count,
    setSize: count,
  });
  expect(preUndoTraversal.byOrder(null, 'End')).toBe('n0');
  expect(presentation.prepare(undefined)).not.toBe(false);
  presentation.commit();
  preUndoTraversal.move!(rank);
  expect(preUndoTraversal.info('n0', false)).toMatchObject({
    kind: 'node',
    id: 'n0',
    posInSet: 1,
    setSize: count,
  });
  expect(preUndoTraversal.byOrder(root.id, ']')).toBe('n0');
});

it.each([false, true])(
  'keeps both old sibling positions until presentation, adaptive=%s',
  (adaptive) => {
    const graph = layoutGraph({ containers: [root], nodes: units(100), landmarks: [], edges: [] });
    const { geometry, state, accept } = install(graph);
    const { presentation, controller, frame, view, position, handle } = trackWork(
      geometry,
      adaptive,
    );
    const index = getControllerTargetIndex(controller)!;
    const positions = () =>
      ['n0', 'n1', 'n2'].map((id) => {
        controller.setFocus(id);
        return position();
      });
    const initial = positions();
    const tx = state.swap('n0', 'n1', 0);
    if (typeof tx === 'string') {
      throw new Error(tx);
    }
    const ranks = accept(tx, presentation);
    presentation.prepare(view);
    presentation.discard();
    expect(positions()).toEqual(initial);
    const pending = buildFocusTraversal(index);
    expect(walk(pending, 4)).toEqual(['root', 'n0', 'n1', 'n2']);
    frame();
    expect(positions()).toEqual([2, 1, 3]);
    if (pending.move) {
      pending.move(ranks);
      expect(walk(pending, 4)).toEqual(['root', 'n1', 'n0', 'n2']);
      expect(pending.byDirection('n1', 'ArrowRight', plan)).toBe('n0');
    }
    accept(state.undo(tx.transaction), presentation);
    expect(positions()).toEqual([2, 1, 3]);
    frame();
    expect(positions()).toEqual(initial);
    handle.dispose();
  },
);

it('refits both chunks for directional navigation attached between a swap and its frame', () => {
  const graph = layoutGraph({ containers: [root], nodes: units(81), landmarks: [], edges: [] });
  const { geometry, state, accept } = install(graph);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot: geometry.snapshot, validatedTargets: geometry.targets, interaction: {} },
    () => true,
  );
  function frame() {
    presentation.prepare(undefined);
    presentation.commit();
    presentation.flush();
  }
  frame();
  controller.setFocus('n55');
  const attach = () => {
    const element = new Element();
    const handle = attachAccessibility(element as unknown as HTMLElement, {
      controller,
      camera: plan,
    });
    return { element, handle };
  };
  const draft = state.swap('n80', 'n0', 0);
  if (typeof draft === 'string') {
    throw new Error(draft);
  }
  accept(draft, presentation);
  const pending = attach();
  frame();
  pending.element.key('ArrowDown');
  expect(controller.focusedId).toBe('n0');
  pending.handle.dispose();
  controller.setFocus('n55');
  accept(state.undo(draft.transaction), presentation);
  const undo = attach();
  frame();
  undo.element.key('ArrowDown');
  expect(controller.focusedId).toBe('n80');
  undo.handle.dispose();
});
