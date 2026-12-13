import { expect, test, vi } from 'vitest';
import {
  createInteractionController,
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
} from '../src/interaction/controller.js';
import { getControllerTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, openSnapshot, packScene, type SceneSnapshot } from '../src/layout.js';
import type { RenderOverlay } from '../src/render/backend.js';
import {
  createHighlights,
  type GroundContour,
  RETIRED_HIGHLIGHTS,
} from '../src/runtime/highlights.js';
import { createLodFrame } from '../src/runtime/lod-pages.js';
import { prepareScene } from '../src/runtime/scene.js';
import * as silhouette from '../src/runtime/silhouette.js';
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
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot, interaction: { defaultSelection: snapshot.nodes.map(({ id }) => id) } },
    () => true,
  );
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
    ground: GroundContour[] = [],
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
    expect(
      highlights.appendLod(view, camera.mode, () => ground, layer, pages, 0, remaining),
    ).toEqual(pages.length);
    const lines = pages.flatMap((id) => overlays.get(id)!.polylines);
    const rows = lines.reduce((total, batch) => total + batch.segments.length / 15, 0);
    return { rows, pages, lines };
  }
  return { camera, cost, show, controller, presentation, index, highlights, writes, overlays };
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

test.each([
  ['chunks', false],
  ['nodes', false],
  ['fragments', false],
  ['chunks', true],
  ['nodes', true],
] as const)('stops before indexing a retired %s table (LOD %s)', (table, lod) => {
  const snapshot = packScene(sampleScene());
  const { controller, highlights, show, writes } = highlightFixture(snapshot, lod);
  if (table === 'fragments') {
    controller.select('root');
  } else if (lod && table === 'nodes') {
    // Visit the smaller set of visible slots.
    controller.select('b', 'add');
  }
  const targets = controller.getHighlights();
  if (lod) {
    highlights.sync(targets);
  }
  const rows = snapshot[table];
  const read = vi.fn();
  for (let i = 0; i < rows.length; i++) {
    onFirstRead(rows, i, read);
  }
  onFirstRead(snapshot, table, () => highlights.dispose());
  if (lod) {
    expect(() => show(['a'])).toThrow(RETIRED_HIGHLIGHTS);
  } else {
    highlights.sync(targets);
    expect(() => highlights.checkActive()).toThrow(RETIRED_HIGHLIGHTS);
  }
  expect(read).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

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

test.each(['ground', 'port', 'stage'])('stops within a retired %s record', (field) => {
  const snapshot = packScene(sampleScene());
  const { controller, highlights } = highlightFixture(snapshot, false);
  controller.select(field === 'ground' ? 'root' : field === 'port' ? 'b' : 'a');
  const targets = controller.getHighlights();
  const late = vi.fn();
  const release = () => highlights.dispose();
  if (field === 'ground') {
    const fragment = snapshot.fragments[0]!;
    onFirstRead(fragment, 'u', release);
    onFirstRead(fragment, 'v', late);
  } else if (field === 'port') {
    const port = snapshot.landmarks[0]!.ports[0]!;
    highlights.setDebug({ ports: true });
    onFirstRead(port, 'u', release);
    onFirstRead(port, 'v', late);
  } else {
    const attrs = snapshot.nodes[0]!.attributes;
    onFirstRead(attrs, 'metric', release);
    Object.defineProperty(attrs, 'lit', { get: late });
  }
  highlights.sync(targets);
  expect(() => highlights.checkActive()).toThrow(RETIRED_HIGHLIGHTS);
  expect(late).not.toHaveBeenCalled();
});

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

function elevatedNode() {
  const scene = sampleScene();
  return packScene({
    ...scene,
    placements: [{ ...scene.placements[0]!, heightEnvelope: 0.5 }, scene.placements[1]!],
  });
}

test('traces an outline only once from pricing to focus, including a pending return', () => {
  const snapshot = elevatedNode();
  const { cost, show, controller, highlights, writes } = highlightFixture(snapshot);
  const trace = vi.spyOn(silhouette, 'traceSilhouette');
  const full = cost('a', 'full');
  expect(cost('a')).toBeLessThan(full);
  expect(writes).toEqual([]);
  controller.setFocus('a');
  highlights.sync(controller.getHighlights());
  const displayed = show(['a']);
  expect(displayed.rows).toBe(full);
  expect(displayed.lines[0]!.dash).toBeDefined();
  expectContinuousPrefix('isometric', displayed.lines[0]!.segments);
  expect(trace).toHaveBeenCalledTimes(2);
  highlights.dispose();
});

function focusAtEdge() {
  const snapshot = packScene(
    layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'a', containerId: 'root', heightEnvelope: 0.5, attributes: { metric: 1 } },
        { id: 'b', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    }).scene,
  );
  const { controller, presentation, highlights, index, overlays, cost } =
    highlightFixture(snapshot);
  controller.clearSelection();
  controller.setFocus('a');
  highlights.sync(controller.getHighlights());
  const { maxU, maxV } = controller.getTarget('a')!.bounds;
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 640, heightCss: 420 });
  const scene = prepareScene(snapshot, compileWorldPack(Prisms), 'scene/', undefined, {
    maxInstances: 1150,
  });
  // Isolate highlight costs while exercising real visibility and focus projection.
  const rows = (id: string) => (overlays.get(id)?.polylines[0]!.segments.length ?? 0) / 15;
  const frame = createLodFrame(
    scene.lod!,
    index,
    { instanceCount: rows, state: 'ready', contextLost: false },
    { camera, widthPx: 640, heightPx: 420, background: [0, 0, 0, 1], chunks: [] },
    camera,
    highlights,
    presentation,
  );
  let shown: ReturnType<typeof frame.prepare> | undefined;
  function move(offset: number) {
    camera.flyTo({ centerU: maxU + offset, centerV: maxV + offset, zoom: 40 }, 0);
    shown = frame.prepare(0, 0, true, shown && frame.selection, shown);
    const changes = presentation.prepare(shown.targets);
    if (changes) {
      highlights.apply(changes);
    }
    const pages: string[] = [];
    const count = frame.append(shown, pages);
    frame.commit();
    presentation.commit();
    presentation.flush();
    return { count, lines: pages.flatMap((id) => overlays.get(id)?.polylines ?? []) };
  }
  return { snapshot, controller, highlights, overlays, cost, move };
}

test.each([false, true])(
  'reuses the focus contour after an edge pan without keeping pages (selected %s)',
  (selected) => {
    const { controller, highlights, overlays, move } = focusAtEdge();
    if (selected) {
      controller.select('a');
      highlights.sync(controller.getHighlights());
    }
    const initial = move(0);
    expect(controller.focusedId).toBe('a');
    expect(initial.count).toBeGreaterThan(6);
    const pages = [...overlays.keys()];
    expect(pages).toHaveLength(2);
    const trace = vi.spyOn(silhouette, 'traceSilhouette');
    // Four CSS pixels beyond the top edge, then one pixel farther within the band.
    move(10.7);
    expect(controller.focusedId).toBe('root');
    expect(pages.some((page) => overlays.has(page))).toBe(false);
    move(10.75);
    const restored = move(0);
    expect(restored.count).toBe(initial.count);
    expect(controller.focusedId).toBe('a');
    expect(trace).not.toHaveBeenCalled();
    const line = restored.lines[0]!;
    expect(line.dash).toBeDefined();
    expectContinuousPrefix('isometric', line.segments);
    highlights.dispose();
  },
);

test('invalidates an unregistered focus price on reshape, cancellation and disposal', () => {
  const { snapshot, controller, highlights, overlays, cost, move } = focusAtEdge();
  const initial = move(0);
  move(100);
  expect(controller.getHighlights()).toEqual([]);
  expect(overlays.size).toBe(0);
  expect(highlights.knownFullCost('a', 'isometric')).toBe(initial.count);
  openSnapshot(snapshot).patchAttribute('a', 'metric', 0);
  highlights.patch('a');
  expect(highlights.knownFullCost('a', 'isometric')).toBeUndefined();
  const updated = cost('a', 'full');
  expect(updated).toBeLessThan(initial.count!);
  expect(move(0).count).toBe(updated);
  move(100);
  controller.setFocus(null);
  move(0);
  expect(controller.focusedId).toBeNull();
  expect(highlights.knownFullCost('a', 'isometric')).toBeUndefined();
  controller.setFocus('a');
  highlights.sync(controller.getHighlights());
  move(0);
  move(100);
  expect(highlights.knownFullCost('a', 'isometric')).toBe(updated);
  highlights.dispose();
  expect(highlights.knownFullCost('a', 'isometric')).toBeUndefined();
});

test('defers hover without spending its budget on uploads or suppressing diagnostics', () => {
  const snapshot = elevatedNode();
  const { camera, cost, show, controller, highlights, writes } = highlightFixture(snapshot);
  controller.clearSelection();
  controller.setHover('a');
  highlights.sync(controller.getHighlights());
  const trace = vi.spyOn(silhouette, 'traceSilhouette');
  expect(show(['a'], 'hover', 0).rows).toBe(0);
  expect(trace).not.toHaveBeenCalled();
  expect(show(['a'], 'hover', 4).rows).toBe(0);
  const full = cost('a', 'full');
  expect(show(['a'], 'hover', full - 1).rows).toBe(0);
  camera.mode = 'plan';
  expect(show(['a'], 'hover', 3).rows).toBe(0);
  expect(writes).toEqual([]);
  camera.mode = 'isometric';
  highlights.setDebug({ footprint: true });
  expect(show(['a'], 'debug', 4).rows).toBe(4);
  expect(show(['a'], 'hover', full).rows).toBe(full);
  expect(show(['a'], 'hover', full - 1).rows).toBe(0);
  expect(trace).toHaveBeenCalledOnce();
  highlights.dispose();
});

test('prices a clipped container hover before registering any of its chunks', () => {
  const { show, controller, highlights, writes } = highlightFixture(packScene(sampleScene()));
  controller.clearSelection();
  controller.setHover('root');
  highlights.sync(controller.getHighlights());
  const ground = [0, 1].map((chunk) => ({
    chunk,
    origin: new Float64Array([chunk, 0]),
    perimeter: new Float64Array(2 * 15),
  }));
  expect(show(['root'], 'hover', 3, ground).rows).toBe(0);
  expect(writes).toEqual([]);
  expect(show(['root'], 'hover', 4, ground).rows).toBe(4);
  expect(writes).toHaveLength(2);
  highlights.dispose();
});

test('reprices pending and resident hover contours after a stage change', () => {
  const snapshot = elevatedNode();
  const { cost, show, controller, highlights, writes } = highlightFixture(snapshot);
  controller.clearSelection();
  controller.setHover('a');
  highlights.sync(controller.getHighlights());
  const before = cost('a', 'full');
  const handle = openSnapshot(snapshot);
  handle.patchAttribute('a', 'metric', 0);
  highlights.patch('a', 'full');
  const after = cost('a', 'full');
  expect(after).toBeLessThan(before);
  expect(writes).toEqual([]);
  expect(show(['a'], 'hover', after).rows).toBe(after);
  writes.length = 0;
  handle.patchAttribute('a', 'metric', 1);
  highlights.patch('a', 'full');
  expect(show(['a'], 'hover', after).rows).toBe(0);
  expect(writes).toEqual([]);
  expect(show(['a'], 'hover', before).rows).toBe(before);
  expect(writes).toHaveLength(1);
  highlights.dispose();
});

test('cancels a hover removed during pricing without leaving a page', () => {
  const snapshot = elevatedNode();
  const { show, controller, highlights, writes } = highlightFixture(snapshot);
  controller.clearSelection();
  controller.setHover('a');
  highlights.sync(controller.getHighlights());
  onFirstRead(snapshot.nodes[0]!, 'ports', () => {
    controller.setHover(null);
    highlights.sync(controller.getHighlights());
  });
  expect(show(['a'], 'hover', 32).rows).toBe(0);
  expect(writes).toEqual([]);
  highlights.dispose();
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
