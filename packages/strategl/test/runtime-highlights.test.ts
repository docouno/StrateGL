import { expect, test } from 'vitest';
import {
  createInteractionController,
  subscribeHighlightChanges,
} from '../src/interaction/controller.js';
import { getControllerTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, openSnapshot, packScene, type SceneSnapshot } from '../src/layout.js';
import type { RenderOverlay } from '../src/render/backend.js';
import { createHighlights } from '../src/runtime/highlights.js';
import type { CameraView } from '../src/viewport/camera.js';
import { compileWorldPack, createViewportCamera, Prisms, type ViewMode } from '../src/index.js';
import { sampleScene } from './scene-fixture.js';

function editHighlightedEntity(count: number) {
  const scene = sampleScene();
  const snapshot = packScene({
    ...scene,
    nodes: Array.from({ length: count }, (_, i) => ({ id: 'node-' + i, containerId: 'root' })),
    landmarks: [],
    routes: [],
    edges: [],
    placements: Array.from({ length: count }, (_, i) => ({
      entityId: 'node-' + i,
      fragmentId: 'ground',
      u: 0,
      v: 0,
      baseZ: 0,
      heightEnvelope: 1,
    })),
  });
  const controller = createInteractionController({
    snapshot,
    defaultSelection: snapshot.nodes.map(({ id }) => id),
  });
  const writes: [string, RenderOverlay][] = [];
  const highlights = createHighlights(
    {
      setChunk() {},
      setOverlay(id, overlay) {
        writes.push([id, overlay!]);
      },
    },
    snapshot,
    compileWorldPack(Prisms),
    'scene/',
    {},
  );
  highlights.sync(controller.getHighlights());
  const indices = [
    ...new Set(snapshot.chunks.flatMap((chunk, index) => (chunk.nodes.u.length ? [index] : []))),
  ];
  expect(indices).toHaveLength(1);
  const handle = openSnapshot(snapshot);
  const id = 'node-16';
  writes.length = 0;
  handle.patchAttribute(id, 'lit', true);
  highlights.patch(id);
  expect(writes).toEqual([]);
  handle.patchAttribute(id, 'metric', 1);
  highlights.patch(id);
  expect(writes.every(([, overlay]) => overlay.dynamic === true)).toBe(true);
  expect(writes).toHaveLength(2);
  const changedIterations = writes.map(([page, { polylines }]) => [
    page,
    polylines[0]!.segments.length,
  ]);

  const unsubscribe = subscribeHighlightChanges(controller, (changes) => {
    if (!changes) {
      throw new Error('Expected addressed highlight changes');
    }
    highlights.apply(changes);
  });
  writes.length = 0;
  controller.setFocus(id);
  expect(writes).toHaveLength(6);
  expect(writes.filter(([, overlay]) => overlay.polylines[0]!.dash !== undefined)).toHaveLength(3);
  const overlays = new Map(writes);
  for (const [mode, detail] of [
    ['plan', 'full'],
    ['isometric', 'full'],
    ['isometric', 'coarse'],
  ] as const) {
    const pages: string[] = [];
    highlights.append(indices[0]!, mode, detail, pages, 0);
    const focused = pages.flatMap((page) =>
      (overlays.get(page)?.polylines ?? []).filter(({ dash }) => dash !== undefined),
    );
    expect(focused).toHaveLength(1);
    expectContinuousPrefix(mode, focused[0]!.segments);
  }
  unsubscribe();
  return changedIterations;
}

function expectContinuousPrefix(mode: ViewMode, segments: Float64Array): void {
  const camera = createViewportCamera({ mode });
  const pitch = camera.cellPitchCss();
  let distance = 0;
  for (let i = 0; i < segments.length; i += 15) {
    const a = camera.project(segments[i]!, segments[i + 1]!, segments[i + 2]!, { x: 0, y: 0 });
    const b = camera.project(segments[i + 3]!, segments[i + 4]!, segments[i + 5]!, { x: 0, y: 0 });
    expect(segments[i + 12]! * pitch).toBeCloseTo(distance, 8);
    distance += Math.hypot(b.x - a.x, b.y - a.y);
  }
  expect(distance).toBeGreaterThan(pitch);
}

test('publishes the same addressed contour pages for one stage edit in a small or large selection', () => {
  const small = editHighlightedEntity(64);
  const large = editHighlightedEntity(5000);
  expect(large).toEqual(small);
});

function lodHighlights(snapshot: SceneSnapshot) {
  const controller = createInteractionController({
    snapshot,
    defaultSelection: snapshot.nodes.map(({ id }) => id),
  });
  const index = getControllerTargetIndex(controller)!;
  const overlays = new Map<string, RenderOverlay>();
  const writes: string[] = [];
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          overlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        writes.push(id);
        overlays.set(id, overlay!);
      },
    },
    snapshot,
    compileWorldPack(Prisms),
    'lod/',
    {},
    true,
  );
  const camera = {
    mode: 'isometric' as ViewMode,
    centerU: 8,
    centerV: 8,
    widthCss: 100,
    heightCss: 100,
    zoom: 1,
  } satisfies CameraView;
  function cost(id: string, detail: 'coarse' | 'full' = 'coarse', margin = 0) {
    return highlights.cost(id, detail, camera, margin, index);
  }
  function show(ids: string[], layer: 'mandatory' | 'hover' | 'debug' = 'mandatory', margin = 0) {
    const view = {
      targets: {
        slots: ids.map((id) => index.slots.get(id)!),
        unsupported: false,
        visible: (id: string) => ids.includes(id),
        parent: () => -1,
      },
      detailAt: (rank: number): 'full' | 'coarse' => (rank === 0 ? 'full' : 'coarse'),
    };
    const pages: string[] = [];
    expect(highlights.appendLod(view, camera, margin, layer, pages, 0)).toEqual(pages.length);
    const lines = pages.flatMap((id) => overlays.get(id)!.polylines);
    const rows = lines.reduce((total, batch) => total + batch.segments.length / 15, 0);
    return { rows, pages, lines };
  }
  return { camera, cost, show, controller, highlights, writes, overlays };
}

test('prices pending and resident object outlines at their displayed detail without staging hidden IDs', () => {
  const snapshot = packScene(
    layoutGraph({
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: 256 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'R',
        // The middle box projects beyond the base only at the higher stage.
        heightEnvelope: 0.5,
        attributes: { metric: 1 },
      })),
      landmarks: [
        { id: 'L', kind: 'large', containerId: 'R', heightEnvelope: 1, footprint: [3, 2] },
      ],
      edges: [],
    }).scene,
  );
  const { camera, cost, show, controller, highlights, writes, overlays } = lodHighlights(snapshot);
  const full = cost('n0', 'full');
  const coarse = cost('L');
  expect(full).toBeGreaterThan(coarse);
  expect(coarse).toBe(6);
  controller.setFocus('n0');
  controller.setHover('n0');
  controller.select('L', 'add');
  highlights.sync(controller.getHighlights());
  expect(writes).toEqual([]);
  expect(show([]).rows).toBe(0);
  const displayed = show(['n0', 'L']);
  expect(displayed.rows).toBe(full + coarse);
  expect(displayed.lines.filter((line) => line.dash)).toHaveLength(1);
  expect(show(['n0', 'L'], 'hover').rows).toBe(0);
  expect(cost('n0', 'full')).toBe(full);
  expect(cost('L')).toBe(coarse);
  writes.length = 0;
  expect(show(['L']).rows).toBe(coarse);
  expect(show(['n0', 'L']).pages).toEqual(displayed.pages);
  camera.mode = 'plan';
  expect(show(['n0', 'L']).rows).toBe(8);
  expect(writes).toEqual([]);

  camera.mode = 'isometric';
  const handle = openSnapshot(snapshot);
  expect(cost('n1', 'full')).toBe(full);
  handle.patchAttribute('n1', 'metric', 0);
  highlights.patch('n1');
  expect(cost('n1', 'full')).not.toBe(full);
  expect(writes).toEqual([]);
  handle.patchAttribute('n0', 'metric', 0);
  highlights.patch('n0');
  expect(show(['n0']).rows).toBe(cost('n0', 'full'));
  expect(cost('n0', 'full')).toBe(cost('n1', 'full'));
  controller.clearSelection();
  controller.setHover('L');
  highlights.sync(controller.getHighlights());
  highlights.setDebug({ footprint: true });
  const visible = ['R', 'n0', 'L'];
  expect(show(visible, 'mandatory').rows).toBe(cost('n0', 'full'));
  expect(show(visible, 'hover').rows).toBe(coarse);
  expect(show(visible, 'debug').rows).toBe(8);
  highlights.dispose();
  expect(overlays.size).toBe(0);
});

test('counts and appends the same clipped ground pieces including the closed CSS margin', () => {
  const scene = sampleScene();
  const snapshot = packScene({
    ...scene,
    fragments: [{ ...scene.fragments[0]!, spanU: 48, spanV: 48 }],
    nodes: [],
    landmarks: [],
    edges: [],
    routes: [],
    placements: [],
  });
  const { camera, controller, highlights, cost, show, writes } = lodHighlights(snapshot);
  Object.assign(camera, { mode: 'plan', widthCss: 4, heightCss: 4 });
  expect(cost('root')).toBe(2);
  expect(writes).toHaveLength(0);
  controller.setFocus('root');
  highlights.sync(controller.getHighlights());
  expect(show(['root']).rows).toBe(2);
  writes.length = 0;
  camera.centerU = camera.centerV = 24;
  expect(cost('root')).toBe(0);
  expect(show(['root']).rows).toBe(0);
  expect(cost('root', 'coarse', 6)).toBe(12);
  expect(show(['root'], 'mandatory', 6).rows).toBe(12);
  expect(writes).toHaveLength(0);
});
