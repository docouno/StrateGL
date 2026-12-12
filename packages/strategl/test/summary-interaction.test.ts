import { expect, it, vi } from 'vitest';
import {
  createInteractionControllerWithLifetime,
  type FocusChangeEvent,
  type HoverChangeEvent,
  type InteractionController,
} from '../src/interaction/controller.js';
import {
  buildFocusTraversal,
  focusTargetInfo,
  type FocusTraversal,
} from '../src/interaction/focus-traversal.js';
import {
  buildTargetIndex,
  targetFor,
  getControllerTargetIndex,
  type TargetView,
} from '../src/interaction/target-index.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { buildOverviewIndex } from '../src/layout/overview-index.js';
import { buildSummaries } from '../src/layout/summary.js';
import { chooseRegions, type RegionView } from '../src/runtime/region-view.js';
import { summaryGraph } from './summary-fixture.js';

function snapshot(landmark = false) {
  const landmarks = landmark ? [{ id: 'l', containerId: 'A1', kind: 'marker' }] : [];
  return packScene(layoutGraph({ ...summaryGraph(), landmarks }).scene);
}

function view(peakA?: string): TargetView {
  function collapsedAncestor(id: string) {
    if (id === 'R' || id === 'A' || id === 'B') {
      return undefined;
    }
    if (id.startsWith('n') && Number(id.slice(1)) >= 12) {
      return 'B';
    }
    return peakA === undefined ? undefined : 'A';
  }
  return {
    regionByFragment: Int32Array.of(-1, 0, 0, 0, 1),
    collapsedAncestor,
    peak: (id) => (id === 'A' ? peakA : id === 'B' ? 'n12' : undefined),
    visible: (id) => collapsedAncestor(id) === undefined || id === peakA || id === 'n12',
  };
}
const closed = view('n0');
const open = view();

it('prunes hidden subtrees of the resident spatial index after a peak change', () => {
  const index = buildTargetIndex(
    packScene(
      layoutGraph({
        containers: [{ id: 'R', parentId: null }],
        nodes: Array.from({ length: 4096 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
        edges: [],
        landmarks: [],
      }).scene,
    ),
  );
  const regionByFragment = Int32Array.of(0);
  index.view = {
    regionByFragment,
    visible: () => true,
    peak: () => undefined,
    collapsedAncestor: () => undefined,
  };
  const table = buildFocusTraversal(index);
  const camera = { mode: 'plan' as const, centerU: 120, centerV: 120 };
  expect(table.byDirection('n0', 'ArrowRight', camera)).not.toBe('n0');
  for (const promoted of ['n0', 'n4095', 'n0']) {
    let queries = 0;
    index.view = {
      regionByFragment,
      visible: (id) => id === 'R' || id === promoted,
      peak: (id) => (id === 'R' ? promoted : undefined),
      collapsedAncestor(id) {
        queries++;
        return id === 'R' ? undefined : 'R';
      },
    };
    const info = focusTargetInfo(index, targetFor(index, promoted)!, false);
    expect(info).toMatchObject({ containerId: 'R', level: 2, posInSet: 1, setSize: 1 });
    expect(info).toEqual(table.info(promoted, false));
    expect(table.byOrder(null, 'End')).toBe(promoted);
    expect(table.byDirection(null, 'ArrowRight', camera)).toBe(promoted);
    expect(table.byDirection(promoted, 'ArrowRight', camera)).toBe(promoted);
    expect(queries).toBeLessThan(200);
  }
});

it('prunes interleaved strips within one region and across two adjacent regions', () => {
  // C quantizes both rows to the same Hilbert ordinate. Ungrouped buckets
  // straddle the peak of R or mix hidden descendants of both A and B.
  const width = 2048;
  const containers = [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
    ...Array.from({ length: 2 * width }, (_, i) => ({
      id: 'c' + i,
      parentId: i < width ? 'A' : 'B',
    })),
    { id: 'C', parentId: null },
  ];
  const fragments = containers.map(({ id, parentId }, i) => ({
    fragmentId: 'p:' + id,
    logicalContainerId: id,
    spatialHostId: parentId ?? id,
    role: 'primary' as const,
    u: i < 3 ? 0 : (i - 3) % width,
    v: id === 'C' ? 65536 : id === 'B' || parentId === 'B' ? 1 : 0,
    spanU: i < 3 ? width : 1,
    spanV: id === 'R' ? 2 : 1,
  }));
  const leaves = fragments.slice(3);
  const scene = packScene({
    origin: { u: 0, v: 0 },
    containers,
    fragments,
    nodes: leaves.map(({ logicalContainerId }, i) => ({
      id: 'n' + i,
      containerId: logicalContainerId,
    })),
    placements: leaves.map(({ fragmentId, u, v }, i) => ({
      entityId: 'n' + i,
      fragmentId,
      u,
      v,
      baseZ: 0,
      heightEnvelope: 1,
    })),
    landmarks: [],
    corridors: [],
    routes: [],
    edges: [],
  });
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot: scene },
    () => true,
    () => true,
    true,
  );
  const index = getControllerTargetIndex(controller)!;
  const camera = { mode: 'plan' as const, centerU: 900, centerV: 1.5 };
  for (const split of [false, true]) {
    presentation.reset(true);
    controller.setScene(scene);
    const model = buildSummaries(scene, split ? ['A', 'B'] : ['R'], () => 0.25);
    model.preparePatch('n2048', 0.5)!.commit();
    const overview = {
      model,
      index: buildOverviewIndex(model.regions, scene.geometryRevision),
      silhouettes: [],
    };
    let regions: RegionView | undefined;
    function show(pitch: number) {
      regions = chooseRegions(overview, controller, { cellPitchCss: () => pitch }, regions)!;
      presentation.prepare(regions.targets, undefined);
      presentation.commit();
      presentation.flush();
    }

    show(100);
    const table = buildFocusTraversal(index);
    const right = (id: string | null) => table.byDirection(id, 'ArrowRight', camera);
    expect(right('n0')).toBe('n1');
    expect(right('n2048')).toBe('n2049');
    for (const height of [0.25, 1, 0.25]) {
      model.preparePatch('n4095', height)?.commit();
      show(1);
      const peak = height === 1 ? 'n4095' : 'n2048';
      const owner = split ? 'B' : 'R';
      expect(index.view!.peak(owner)).toBe(peak);
      const ancestors = vi.spyOn(index.view!, 'collapsedAncestor');
      const visibility = vi.spyOn(index.view!, 'visible');
      function expectRight(from: string | null, to: string) {
        ancestors.mockClear();
        visibility.mockClear();
        expect(right(from)).toBe(to);
        expect(ancestors.mock.calls.length + visibility.mock.calls.length).toBeLessThan(256);
      }
      if (split) {
        expectRight('n0', height === 1 ? 'n4095' : 'n0');
      }
      expectRight(peak, peak);
      expectRight(null, split && height === 1 ? 'n0' : peak);
      expectRight(owner, peak);
      ancestors.mockRestore();
      visibility.mockRestore();
    }
    show(100);
    expect(right('n0')).toBe('n1');
    expect(right('n2048')).toBe('n2049');
  }
});

function hit(controller: InteractionController, id: string) {
  const target = controller.getTarget(id);
  if (target?.kind !== 'node') {
    throw new Error('Expected a node');
  }
  return {
    ...target,
    geometryRevision: controller.snapshot.geometryRevision,
    worldPoint: { u: target.bounds.minU, v: target.bounds.minV, z: 0 },
  };
}

function fixture(controlled = false, landmark = false) {
  const focus = vi.fn<(event: FocusChangeEvent) => void>();
  const hover = vi.fn<(event: HoverChangeEvent) => void>();
  const selection = vi.fn();
  const invalidate = vi.fn();
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: snapshot(landmark),
      ...(controlled && { selection: ['n2'], hover: 'n3' }),
      onFocusChange: focus,
      onHoverChange: hover,
      onSelectionChange: selection,
      invalidate,
    },
    () => true,
    () => true,
    true,
  );
  const index = getControllerTargetIndex(controller)!;
  function show(next: TargetView | undefined, target?: string) {
    presentation.prepare(next, target ? hit(controller, target) : undefined);
    presentation.commit();
    presentation.flush();
  }
  return { controller, presentation, focus, selection, hover, invalidate, show, index };
}

function step(table: FocusTraversal, backwards = false) {
  const result = [];
  let current = table.byOrder(null, backwards ? 'End' : 'Home');
  while (current !== null && result.length < 50) {
    result.push(current);
    const next = table.byOrder(current, backwards ? '[' : ']');
    if (next === current) {
      break;
    }
    current = next;
  }
  return result;
}

it('skips resident hidden branches and updates accessible owners on both cold and warm paths', () => {
  const { index, controller, show } = fixture();
  expect(() => controller.setFocus('A')).toThrow(RangeError);
  expect(() => controller.setHover('A')).toThrow(RangeError);
  const table = buildFocusTraversal(index);
  expect(table.byOrder(null, 'Home')).toBeNull();
  show(open);
  expect(table.byOrder(null, 'End')).toBe('n11');
  expect(table.info('n0', false)).toMatchObject({
    containerId: 'A1',
    fragmentId: 'p:A1',
    level: 4,
    posInSet: 1,
    setSize: 9,
  });
  show(closed);
  const expected = ['R', 'B', 'n12', 'A', 'n0'];
  for (const active of [table, buildFocusTraversal(index)]) {
    expect(step(active)).toEqual(expected);
    expect(step(active, true)).toEqual([...expected].reverse());
    expect(active.info('A', false)?.childCount).toBe(1);
    expect(active.info('B', false)?.childCount).toBe(1);
    expect(active.info('n12', false)).toMatchObject({ posInSet: 1, setSize: 1 });
    expect(active.info('A1', false)).toBeNull();
    expect(active.info('n3', false)).toBeNull();
    for (const { id } of [...index.snapshot.containers, ...index.snapshot.nodes]) {
      expect(active.info(id, true)).toEqual(
        focusTargetInfo(index, controller.getTarget(id)!, true),
      );
    }
    for (const mode of ['plan', 'isometric'] as const) {
      for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'] as const) {
        for (const id of [null, ...expected]) {
          expect(expected).toContain(
            active.byDirection(id, key, { mode, centerU: 5, centerV: 24 }),
          );
        }
      }
    }
  }
  controller.setFocus('n0');
  controller.select('n0');
  expect(table.info('n0', true)).toMatchObject({
    containerId: 'A',
    fragmentId: 'p:A',
    level: 3,
    posInSet: 1,
    setSize: 1,
    selected: true,
  });
  expect(controller.getTarget('n0')).toMatchObject({ containerId: 'A1', fragmentId: 'p:A1' });
  show(open);
  expect(table.info('n0', true)).toMatchObject({ containerId: 'A1', level: 4, setSize: 9 });
});

it('promotes a landmark and changes focus only when its ID becomes hidden', () => {
  const { index, controller, show, focus } = fixture(false, true);
  const table = buildFocusTraversal(index);
  show(open);
  controller.setFocus('l');
  const promoted = view('l');
  show(promoted);
  const actual = controller.getTarget('l')!;
  expect(actual).toMatchObject({ kind: 'landmark', containerId: 'A1', fragmentId: 'p:A1' });
  expect(table.info('l', false)).toEqual(focusTargetInfo(index, actual, false));
  expect(table.info('l', false)).toMatchObject({
    kind: 'landmark',
    landmarkKind: 'marker',
    containerId: 'A',
    fragmentId: 'p:A',
    level: 3,
    setSize: 1,
  });
  expect(focus).toHaveBeenCalledTimes(1);
  show(closed);
  expect(controller.focusedId).toBe('A');
  show(promoted);
  expect(controller.focusedId).toBe('l');
  expect(focus.mock.lastCall?.[0]).toMatchObject({ source: 'scene', next: actual });
});

it('stages focus and hover together, drops failed candidates and delivers after publication', () => {
  const { controller, presentation, focus, selection, hover, invalidate, show } = fixture();
  show(open);
  controller.select('n2');
  controller.setFocus('n3');
  controller.setHover('n3');
  selection.mockClear();
  focus.mockClear();
  hover.mockClear();
  invalidate.mockClear();
  const snapshot = controller.snapshot;
  const oldHit = hit(controller, 'n3');
  const before = controller.getHighlights();
  const staged = presentation.prepare(closed);
  expect(staged).toEqual(
    expect.arrayContaining(['n3', expect.objectContaining({ id: 'A', roles: ['focused'] })]),
  );
  expect(controller.getHighlights()).toBe(before);
  expect(controller.focusedId).toBe('n3');
  expect(controller.hoveredId).toBe('n3');
  show(open);
  expect(focus).not.toHaveBeenCalled();
  expect(hover).not.toHaveBeenCalled();
  presentation.prepare(closed, hit(controller, 'n0'));
  presentation.commit();
  expect(controller.snapshot).toBe(snapshot);
  expect(controller.selection).toEqual(['n2']);
  expect(controller.focusedId).toBe('A');
  expect(controller.hoveredId).toBe('n0');
  expect(focus).not.toHaveBeenCalled();
  expect(hover).not.toHaveBeenCalled();
  presentation.flush();
  expect(focus).toHaveBeenCalledTimes(1);
  expect(hover).toHaveBeenCalledTimes(1);
  expect(hover.mock.lastCall?.[0]).toMatchObject({
    previousId: 'n3',
    next: { id: 'n0', containerId: 'A1' },
    source: 'pointer',
  });
  expect(() => controller.applyHoverHit(oldHit)).toThrow(RangeError);
  expect(() => controller.applyClickHit(oldHit)).toThrow(RangeError);
  expect(() => controller.setHover('n2')).toThrow(RangeError);
  expect(() => controller.setFocus('n3')).toThrow(RangeError);
  show(closed);
  show(open);
  expect(controller.focusedId).toBe('n3');
  expect(focus.mock.calls.map(([event]) => [event.source, event.next?.id])).toEqual([
    ['scene', 'A'],
    ['scene', 'n3'],
  ]);
  expect(selection).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it.each([true, false])(
  'cancels restoration on interventions even when selection is unchanged or rejected, controlled=%s',
  (controlled) => {
    for (const action of ['move', 'clear', 'enter', 'select', 'background', 'scene', 'regions']) {
      const { controller, presentation, show } = fixture(controlled);
      show(open);
      if (controlled) {
        controller.sync({ selection: ['A'] });
      } else {
        controller.select('A');
      }
      controller.setFocus('n3');
      show(closed);
      expect(controller.focusedId).toBe('A');
      switch (action) {
        case 'move':
          controller.setFocus('B');
          break;
        case 'clear':
          controller.setFocus(null);
          break;
        case 'enter':
          controller.select('A', 'replace', 'keyboard');
          break;
        case 'select':
          controller.select('B');
          break;
        case 'background':
          controller.applyClickHit({
            kind: 'background',
            geometryRevision: controller.snapshot.geometryRevision,
            worldPoint: { u: 0, v: 0, z: 0 },
          });
          break;
        case 'scene':
        case 'regions':
          presentation.reset(true);
          controller.setScene(action === 'scene' ? snapshot() : controller.snapshot);
          expect(() => controller.setFocus('A')).toThrow(RangeError);
          break;
      }
      const expected = controller.focusedId;
      show(open);
      expect(controller.focusedId, action).toBe(expected);
    }
  },
);

it('keeps controlled state, suppresses stale hover and allows a fresh hit to restore it', () => {
  const { controller, show, hover } = fixture(true);
  show(open);
  controller.setFocus('n3');
  show(closed);
  expect(hover.mock.lastCall?.[0]).toMatchObject({ previousId: 'n3', next: null, source: 'scene' });
  expect(controller.hoveredId).toBe('n3');
  controller.sync({ selection: ['n4'] });
  controller.setFocus('A');
  show(open);
  expect(controller.selection).toEqual(['n4']);
  expect(controller.focusedId).toBe('n3');
  const roles = () => controller.getHighlights().find((item) => item.id === 'n3')?.roles;
  expect(roles()).toEqual(['focused']);
  controller.applyHoverHit(hit(controller, 'n3'));
  expect(roles()).toEqual(['hovered', 'focused']);
  show(closed, 'n12');
  expect(hover.mock.lastCall?.[0].next?.id).toBe('n12');
  show(open, 'n3');
  expect(roles()).toEqual(['hovered', 'focused']);
});
