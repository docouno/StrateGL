import { expect, it, vi } from 'vitest';
import { compileWorldPack, createViewportCamera, Prisms, type ViewMode } from '../src/index.js';
import { createInteractionControllerWithLifetime } from '../src/interaction/controller.js';
import { buildFocusTraversal } from '../src/interaction/focus-traversal.js';
import { pick, pickScene } from '../src/interaction/pick.js';
import { getControllerTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type LayoutGraph, type PlacementMode } from '../src/layout.js';
import { FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { prepareScene } from '../src/runtime/scene.js';

const world = compileWorldPack(Prisms);
const root = { id: 'root', parentId: null };

function fixture(graph: LayoutGraph, placement: PlacementMode, mode: ViewMode) {
  const snapshot = packScene(
    layoutGraph(graph, {
      placementMode: () => placement,
      minFreeSlots: 0,
      reserveRatio: 0,
    }),
  );
  const scene = prepareScene(snapshot, world, 'placement', { lod: { maxInstances: 500 } });
  const overview = scene.overview!;
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot: scene.snapshot, validatedTargets: scene.targets, interaction: {} },
    () => true,
  );
  presentation.reset(true);
  const index = getControllerTargetIndex(controller)!;
  const views = createRegionView(index, overview);
  const camera = createViewportCamera({
    mode,
    widthCss: 640,
    heightCss: 480,
    centerU: 6,
    centerV: 6,
    zoom: 32,
  });
  let current: RegionView | undefined;
  function show(...levels: number[]) {
    expect(levels).toHaveLength(overview.model.regions.length);
    const level = Uint8Array.from(levels);
    const active = levels.map((_, i) => i).filter((i) => level[i] !== HIDDEN);
    const view = views.prepare(camera, { level, active, requiredInstances: null }, current);
    const previous = controller.focusedId;
    presentation.prepare(view.targets);
    expect(controller.focusedId).toBe(previous);
    presentation.commit();
    presentation.flush();
    current = view;
    return buildFocusTraversal(index);
  }
  function at(u: number, v: number, z = 0, standalone?: 'full' | 'coarse') {
    const { x, y } = camera.project(u, v, mode === 'plan' ? 0 : z, { x: 0, y: 0 });
    if (standalone) {
      return pick({
        snapshot,
        index: scene.index,
        camera,
        world,
        xCss: x,
        yCss: y,
        detail: standalone,
      });
    }
    return pickScene(scene, camera, x, y, 'full', undefined, current)!;
  }
  function ground(u: number, v: number, id: string) {
    const hit = at(u, v, 0, 'full');
    expect(hit).toMatchObject({
      kind: 'container',
      id,
      fragmentId: 'p:' + id,
      worldPoint: { u, v, z: 0 },
    });
    expect(at(u, v)).toEqual(hit);
  }
  return { scene, regions: overview.model.regions, controller, show, at, ground };
}

for (const mode of ['plan', 'isometric'] as const) {
  it.each(['continuous', 'docked'] as const)(
    'uses the snapshot fragment order at a %s T junction in ' + mode,
    (placement) => {
      // The wide primary is last in the snapshot but first on the shelves.
      const { regions, show, ground } = fixture(
        {
          containers: [root, ...['left', 'right', 'wide'].map((id) => ({ id, parentId: 'root' }))],
          nodes: [{ id: 'bar', containerId: 'wide', footprint: [4, 1] }],
          landmarks: [],
          edges: [],
        },
        placement,
        mode,
      );
      expect(regions.map((r) => r.fragmentIndex)).toEqual([0, 3, 1, 2]);
      for (const detail of [SUMMARY, FULL]) {
        show(OPEN, detail, detail, detail);
        for (const [u, below] of [
          [3.5, 'left'],
          [6.5, 'right'],
        ] as const) {
          ground(u, 4.75, 'wide');
          ground(u, 5, 'wide');
          ground(u, 5.25, below);
        }
        ground(5, 5, 'wide');
        ground(4.75, 6.5, 'left');
        ground(5, 6.5, 'right');
        ground(5.25, 6.5, 'right');
        ground(5, 8, 'right');
        ground(5, 8.25, 'root');
      }
    },
  );

  it.each(['separated', 'continuous', 'docked'] as const)(
    'keeps the active primary, focus and peak distinct across a %s direct block in ' + mode,
    (placement) => {
      const { scene, controller, regions, show, at, ground } = fixture(
        {
          containers: [root, { id: 'wrap', parentId: 'root' }, { id: 'inner', parentId: 'wrap' }],
          nodes: [
            { id: 'direct', containerId: 'root' },
            { id: 'peak', containerId: 'inner', heightEnvelope: 2 },
          ],
          landmarks: [],
          edges: [],
        },
        placement,
        mode,
      );
      const directV = placement === 'separated' ? 10 : 6;
      const full = [OPEN, OPEN, FULL, FULL];
      const traversal = show(...full);
      expect(traversal.byOrder('root', ']')).toBe('direct');
      expect(traversal.info('inner', false)).toMatchObject({ parentId: 'wrap', level: 3 });
      expect(controller.getTarget('b:root')).toBeNull();
      ground(3.5, 4.75, 'inner');
      ground(3.5, 5, 'inner');
      ground(3.5, 5.25, 'root');
      if (placement === 'separated') {
        ground(3.5, 7, 'root');
      }
      const hit = at(3.5, 5);
      controller.applyClickHit(hit);
      controller.setFocus('inner');
      const partial = show(OPEN, SUMMARY, HIDDEN, FULL);
      expect(controller.selection).toEqual(['inner']);
      expect(controller.focusedId).toBe('wrap');
      expect(partial.info('inner', true)).toBeNull();
      expect(partial.info('peak', false)).toMatchObject({ containerId: 'wrap', level: 3 });
      expect(at(3.5, 5)).toMatchObject({ kind: 'container', id: 'wrap' });
      const collapsed = [SUMMARY, HIDDEN, HIDDEN, HIDDEN];
      const summary = show(...collapsed);
      expect(controller.focusedId).toBe('root');
      expect(summary.byOrder(null, 'End')).toBe('peak');
      expect(summary.info('direct', false)).toBeNull();
      expect(at(3.5, 5)).toMatchObject({ kind: 'container', id: 'root' });
      const block = at(3.5, directV + 0.5, 0.36);
      expect(block).toMatchObject({ kind: 'container', id: 'root' });
      expect(block.worldPoint.z).toBeCloseTo(mode === 'plan' ? 0 : 0.36);
      expect(at(3.5, 3.5, 0.72)).toMatchObject({ kind: 'node', id: 'peak', containerId: 'inner' });
      const region = regions[0]!;
      expect(region).toMatchObject({
        count: 2,
        occupiedArea: 2,
        peak: { id: 'peak', u: 3, v: 3, containerId: 'inner' },
      });
      expect(region.heightSum).toBeCloseTo(1.08);
      expect(region.meanHeight).toBeCloseTo(0.54);
      show(...full);
      expect(controller.selection).toEqual(['inner']);
      expect(controller.focusedId).toBe('inner');
      scene.patch({ patchInstances: vi.fn() }, 'direct', 'metric', 1);
      const updated = show(...collapsed);
      expect(updated.byOrder(null, 'End')).toBe('direct');
      expect(region.peak).toMatchObject({ id: 'direct', u: 3, v: directV, containerId: 'root' });
      expect(at(3.5, directV + 0.5, 0.995)).toMatchObject({ kind: 'node', id: 'direct' });
      expect(at(3.5, 3.5, 0.72)).toMatchObject({ kind: 'container', id: 'root' });
    },
  );
}

it.each(['continuous', 'docked'] as const)(
  'keeps a %s shelf pocket with the parent and honors an occluding face',
  (placement) => {
    const graph: LayoutGraph = {
      containers: [
        root,
        ...['short', 'tall', 'left', 'right'].map((id) => ({ id, parentId: 'root' })),
      ],
      nodes: [
        { id: 'post', containerId: 'tall', footprint: [1, 3] },
        { id: 'tower', containerId: 'right', heightEnvelope: 3, attributes: { metric: 1 } },
      ],
      landmarks: [],
      edges: [],
    };
    for (const mode of ['plan', 'isometric'] as const) {
      const { show, at, ground } = fixture(graph, placement, mode);
      for (const detail of [SUMMARY, FULL]) {
        show(OPEN, detail, detail, detail, detail);
        ground(6.5, 5, 'short');
        ground(6.5, 6, 'root');
        ground(6.5, 7, 'right');
        const corner = at(5, 7);
        // Promoted peaks use the coarse shell even when detail pages are full.
        expect(corner).toEqual(at(5, 7, 0, detail === FULL ? 'full' : 'coarse'));
        if (mode === 'plan') {
          expect(corner).toMatchObject({ kind: 'container', id: 'right' });
        } else {
          expect(corner).toMatchObject({ kind: 'node', id: 'tower' });
          expect(corner.worldPoint.z).toBeGreaterThan(0);
        }
      }
    }
  },
);
