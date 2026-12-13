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

function highlightFixture(snapshot: SceneSnapshot, lod = true) {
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
    lod,
  );
  const camera = {
    mode: 'isometric' as ViewMode,
    centerU: 8,
    centerV: 8,
    widthCss: 100,
    heightCss: 100,
    zoom: 1,
  } satisfies CameraView;
  function cost(id: string, detail: 'coarse' | 'full' = 'coarse') {
    return highlights.objectCost(id, detail, camera.mode, index);
  }
  function show(
    ids: string[],
    layer: 'mandatory' | 'hover' | 'debug' = 'mandatory',
    remaining = Infinity,
  ) {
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
    expect(highlights.appendLod(view, camera.mode, () => [], layer, pages, 0, remaining)).toEqual(
      pages.length,
    );
    const lines = pages.flatMap((id) => overlays.get(id)!.polylines);
    const rows = lines.reduce((total, batch) => total + batch.segments.length / 15, 0);
    return { rows, pages, lines };
  }
  return { camera, cost, show, controller, highlights, writes, overlays };
}

function onFirstRead<T extends object>(record: T, key: keyof T, edit: () => void) {
  const value = record[key];
  Object.defineProperty(record, key, {
    get() {
      Object.defineProperty(record, key, { value });
      edit();
      return value;
    },
  });
}

test.each([true, false])('drops the entire selection during a contour read (LOD %s)', (lod) => {
  const snapshot = packScene(sampleScene());
  const { camera, show, controller, highlights, overlays } = highlightFixture(snapshot, lod);
  controller.select('b', 'add');
  onFirstRead(snapshot.nodes[0]!, 'ports', () => {
    controller.clearSelection();
    highlights.sync(controller.getHighlights());
  });
  highlights.sync(controller.getHighlights());
  if (lod) {
    camera.mode = 'plan';
    expect(show(['a']).rows).toBe(0);
  }
  expect(controller.selection).toEqual([]);
  expect(overlays.size).toBe(0);
  highlights.dispose();
  expect(overlays.size).toBe(0);
});

test.each([true, false])(
  'keeps only the focus outline after a nested role change (LOD %s)',
  (lod) => {
    const snapshot = packScene(sampleScene());
    const { camera, show, controller, highlights, overlays } = highlightFixture(snapshot, lod);
    onFirstRead(snapshot.nodes[0]!, 'ports', () => {
      controller.setFocus('a');
      highlights.apply(controller.getHighlights());
    });
    highlights.sync(controller.getHighlights());
    if (lod) {
      camera.mode = 'plan';
      show(['a']);
      expect(show(['a']).lines).toHaveLength(1);
    }
    expect(overlays.size).toBe(lod ? 1 : 3);
    for (const overlay of overlays.values()) {
      expect(overlay.polylines[0]!.dash).toBeDefined();
    }
    highlights.dispose();
    expect(overlays.size).toBe(0);
  },
);

test.each([true, false])('drops diagnostics removed during a port read (LOD %s)', (lod) => {
  const snapshot = packScene(sampleScene());
  const { show, controller, highlights, overlays } = highlightFixture(snapshot, lod);
  controller.select('b');
  highlights.sync(controller.getHighlights());
  if (lod) {
    show(['b']);
  }
  onFirstRead(snapshot.landmarks[0]!.ports[0]!, 'u', () => {
    controller.clearSelection();
    highlights.apply(['b']);
  });
  highlights.setDebug({ ports: true });
  if (lod) {
    expect(show(['b'], 'debug').rows).toBe(0);
  }
  expect(controller.selection).toEqual([]);
  expect(overlays.size).toBe(0);
  highlights.dispose();
  expect(overlays.size).toBe(0);
});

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
  const { camera, cost, show, controller, highlights, writes, overlays } =
    highlightFixture(snapshot);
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
  expect(writes).toEqual([]);
  expect(cost('n0', 'full')).toBe(cost('n1', 'full'));
  expect(show(['n0']).rows).toBe(cost('n0', 'full'));
  expect(cost('n0', 'full')).toBe(cost('n1', 'full'));
  controller.clearSelection();
  controller.setHover('L');
  highlights.sync(controller.getHighlights());
  highlights.setDebug({ footprint: true });
  const visible = ['R', 'n0', 'L'];
  expect(show(visible, 'mandatory').rows).toBe(cost('n0', 'full'));
  expect(show(visible, 'hover').rows).toBe(coarse);
  writes.length = 0;
  expect(show(visible, 'debug', 7).rows).toBe(0);
  expect(writes).toEqual([]);
  expect(show(visible, 'debug', 8).rows).toBe(8);
  expect(writes).toHaveLength(2);
  highlights.dispose();
  expect(overlays.size).toBe(0);
});
