import { expect, test, vi } from 'vitest';
import {
  createInteractionController,
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
} from '../src/interaction/controller.js';
import { getControllerTargetIndex } from '../src/interaction/target-index.js';
import { COARSE, FULL } from '../src/layout/detail.js';
import { layoutGraph, openSnapshot, packScene, type SceneSnapshot } from '../src/layout.js';
import type { RenderOverlay } from '../src/render/backend.js';
import { createHighlights, type GroundContour } from '../src/runtime/highlights.js';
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
    highlights.appendChunks([indices[0]!], mode, detail, pages, 0);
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

test('stops flushing when a chunk removal synchronously disposes highlights', () => {
  const snapshot = packScene(sampleScene());
  const controller = createInteractionController({ snapshot, defaultSelection: ['a'] });
  const dispose = vi.fn(() => highlights.dispose());
  const highlights = createHighlights(
    {
      setChunk(_id, chunk) {
        if (!chunk) {
          dispose();
        }
      },
      setOverlay() {},
    },
    snapshot,
    compileWorldPack(Prisms),
    'scene/',
    {},
  );
  highlights.sync(controller.getHighlights());
  controller.clearSelection();
  expect(() => highlights.sync(controller.getHighlights())).not.toThrow();
  expect(dispose).toHaveBeenCalled();
});

test.each([
  { lod: false, during: 'setChunk' },
  { lod: false, during: 'setOverlay' },
  { lod: true, during: 'visibleGround' },
  { lod: true, during: 'setChunk' },
  { lod: true, during: 'setOverlay' },
  { lod: true, during: 'second tile' },
])('releases pages when disposed during $during (LOD=$lod)', ({ lod, during }) => {
  const snapshot = packScene(sampleScene());
  const controller = createInteractionController({
    snapshot,
    defaultSelection: [lod ? 'root' : 'a'],
  });
  const chunks = new Set<string>();
  const overlays = new Set<string>();
  const dispose = vi.fn(() => highlights.dispose());
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          chunks.delete(id);
          overlays.delete(id);
          return;
        }
        chunks.add(id);
        if (during === 'setChunk') {
          dispose();
        }
      },
      setOverlay(id) {
        expect(dispose).not.toHaveBeenCalled();
        overlays.add(id);
        if (during === 'setOverlay' || (during === 'second tile' && overlays.size === 2)) {
          dispose();
        }
      },
    },
    snapshot,
    compileWorldPack(Prisms),
    'scene/',
    {},
    lod,
  );
  highlights.sync(controller.getHighlights());
  if (lod) {
    const view = {
      targets: { slots: [0], unsupported: false, visible: () => true, parent: () => -1 },
      detailAt: () => 'full' as const,
      ownerAt: () => 0,
      level: Uint8Array.of(FULL),
    };
    const ground = () => {
      if (during === 'visibleGround') {
        dispose();
      }
      return [0, 1].map((originU) => ({ originU, originV: 0, perimeter: new Float64Array(15) }));
    };
    const pages = ['ground'];
    expect(highlights.appendLod(view, 'plan', ground, 'mandatory', pages, 1)).toBe(1);
    expect(pages).toEqual(['ground']);
  }
  expect(dispose).toHaveBeenCalledOnce();
  expect(chunks.size).toBe(0);
  expect(overlays.size).toBe(0);
});

function highlightFixture(snapshot: SceneSnapshot, lod = true) {
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot, interaction: { defaultSelection: snapshot.nodes.map(({ id }) => id) } },
    () => true,
  );
  const index = getControllerTargetIndex(controller)!;
  const chunks = new Set<string>();
  const overlays = new Map<string, RenderOverlay>();
  const writes: string[] = [];
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (chunk) {
          chunks.add(id);
        } else {
          chunks.delete(id);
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
      ownerAt: (rank: number) => (rank === 0 ? 0 : 1),
      level: Uint8Array.of(FULL, COARSE),
    };
    const pages: string[] = [];
    expect(
      highlights.appendLod(view, camera.mode, () => ground, layer, pages, 0, remaining),
    ).toEqual(pages.length);
    const lines = pages.flatMap((id) => overlays.get(id)!.polylines);
    const rows = lines.reduce((total, batch) => total + batch.segments.length / 15, 0);
    return { rows, pages, lines };
  }
  return {
    camera,
    cost,
    show,
    controller,
    presentation,
    index,
    highlights,
    writes,
    overlays,
    chunks,
  };
}

function elevatedNode() {
  const scene = sampleScene();
  return packScene({
    ...scene,
    placements: [{ ...scene.placements[0]!, heightEnvelope: 0.5 }, scene.placements[1]!],
  });
}

test.each(['sync', 'apply', 'appendLod'] as const)(
  'drops the whole selection when an attribute getter clears it during %s',
  (operation) => {
    const snapshot = elevatedNode();
    const { controller, highlights, show, chunks, overlays, writes } = highlightFixture(
      snapshot,
      operation === 'appendLod',
    );
    controller.select('b', 'add');
    const targets = controller.getHighlights();
    const node = snapshot.nodes[0]!;
    const attributes = node.attributes;
    const clear = vi.fn(() => {
      controller.clearSelection();
      highlights.sync(controller.getHighlights());
      return attributes;
    });
    Object.defineProperty(node, 'attributes', { get: clear });
    if (operation === 'appendLod') {
      highlights.sync(targets);
      expect(show(['a', 'b']).pages).toEqual([]);
    } else {
      // Clear before the second target would build any geometry.
      highlights[operation]([...targets].sort((a, b) => a.id.localeCompare(b.id)));
    }
    expect(clear).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
    expect(overlays.size).toBe(0);
    highlights.dispose();
    expect(chunks.size).toBe(0);
  },
);

test.each(['apply', 'setDebug'] as const)(
  'writes each footprint once when a getter patches the same target during %s',
  (phase) => {
    const snapshot = elevatedNode();
    const { controller, highlights, overlays, writes, chunks } = highlightFixture(snapshot, false);
    if (phase === 'apply') {
      highlights.setDebug({ footprint: true });
    } else {
      highlights.apply(controller.getHighlights());
      writes.length = 0;
    }
    const node = snapshot.nodes[0]!;
    const attributes = node.attributes;
    const patch = vi.fn(() => {
      highlights.patch('a');
      return attributes;
    });
    Object.defineProperty(node, 'attributes', {
      get: vi.fn(() => attributes).mockImplementationOnce(patch),
    });
    if (phase === 'apply') {
      highlights.apply(controller.getHighlights());
    } else {
      highlights.setDebug({ footprint: true });
    }
    expect(patch).toHaveBeenCalledOnce();
    // Two footprints and three selection contours.
    expect(overlays.size).toBe(5);
    expect(writes).toHaveLength(phase === 'apply' ? 5 : 2);
    highlights.setDebug({});
    expect(overlays.size).toBe(3);
    highlights.dispose();
    expect(chunks.size).toBe(0);
  },
);

test('builds debug ports for a later target patched during batched apply', () => {
  const snapshot = elevatedNode();
  const { controller, highlights, overlays } = highlightFixture(snapshot, false);
  controller.select('b', 'add');
  highlights.setDebug({ ports: true });
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  const patch = vi.fn(() => {
    highlights.patch('b');
    return attributes;
  });
  Object.defineProperty(node, 'attributes', {
    get: vi.fn(() => attributes).mockImplementationOnce(patch),
  });
  highlights.apply([...controller.getHighlights()].sort((a, b) => a.id.localeCompare(b.id)));
  expect(patch).toHaveBeenCalledOnce();
  // Only b has a port, with one cross in each view mode.
  const ports = [...overlays.values()].filter(({ polylines }) => polylines[0]!.color === 'contact');
  expect(ports).toHaveLength(2);
  highlights.dispose();
});

test.each([false, true])(
  'honors container changes during perimeter reads (reselect=%s)',
  (reselect) => {
    const snapshot = packScene(sampleScene());
    const { controller, highlights, chunks, writes } = highlightFixture(snapshot, false);
    controller.select('root');
    const targets = controller.getHighlights();
    const fragment = snapshot.fragments[0]!;
    const u = fragment.u;
    const clear = vi
      .fn(() => u)
      .mockImplementationOnce(() => {
        controller.clearSelection();
        highlights.sync(controller.getHighlights());
        if (reselect) {
          controller.select('root');
          highlights.sync(controller.getHighlights());
        }
        return u;
      });
    Object.defineProperty(fragment, 'u', { get: clear });
    highlights.sync(targets);
    expect(clear).toHaveBeenCalled();
    expect(writes).toHaveLength(reselect ? 1 : 0);
    expect(chunks.size).toBe(reselect ? 1 : 0);
    highlights.dispose();
  },
);

test('does not revisit a target removed and reselected during LOD submission', () => {
  const snapshot = elevatedNode();
  const { controller, highlights, show, chunks } = highlightFixture(snapshot);
  highlights.sync(controller.getHighlights());
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  const read = vi
    .fn(() => attributes)
    .mockImplementationOnce(() => {
      controller.clearSelection();
      highlights.apply(['a']);
      controller.select('a');
      highlights.apply(controller.getHighlights());
      return attributes;
    });
  Object.defineProperty(node, 'attributes', { get: read });
  expect(show(['a']).pages).toEqual([]);
  expect(read).toHaveBeenCalledOnce();
  expect(show(['a']).pages).toHaveLength(1);
  highlights.dispose();
  expect(chunks.size).toBe(0);
});

test.each([false, true])('drops an outline removed during shape resolution (LOD=%s)', (lod) => {
  const snapshot = elevatedNode();
  const { controller, highlights, show, chunks, writes } = highlightFixture(snapshot, lod);
  const remove = vi.fn(() => {
    controller.select('a', 'remove');
    highlights.apply(['a']);
    return 1;
  });
  Object.defineProperty(snapshot.nodes[0]!.attributes, 'metric', { get: remove });
  highlights.sync(controller.getHighlights());
  if (lod) {
    expect(show(['a']).pages).toEqual([]);
  }
  expect(remove).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
  highlights.dispose();
  expect(chunks.size).toBe(0);
});

test('finishes a focused outline when a metric getter clears its selection', () => {
  const snapshot = elevatedNode();
  const { controller, highlights, overlays, chunks } = highlightFixture(snapshot, false);
  controller.setFocus('a');
  Object.defineProperty(snapshot.nodes[0]!.attributes, 'metric', {
    get: vi
      .fn(() => 1)
      .mockImplementationOnce(() => {
        controller.clearSelection();
        highlights.sync(controller.getHighlights());
        return 1;
      }),
  });
  highlights.sync(controller.getHighlights());
  expect(controller.selection).toEqual([]);
  expect(overlays.size).toBe(3);
  for (const overlay of overlays.values()) {
    expect(overlay.polylines[0]!.dash).toBeDefined();
  }
  highlights.dispose();
  expect(chunks.size).toBe(0);
});

test.each([false, true])('finishes a reshape interrupted by an unrelated patch (LOD=%s)', (lod) => {
  const snapshot = elevatedNode();
  const { controller, highlights, cost, show } = highlightFixture(snapshot, lod);
  highlights.sync(controller.getHighlights());
  const before = lod ? show(['a']).rows : cost('a', 'full');
  openSnapshot(snapshot).patchAttribute('a', 'metric', 0);
  Object.defineProperty(snapshot.nodes[0]!.attributes, 'metric', {
    get: vi
      .fn(() => 0)
      .mockImplementationOnce(() => {
        highlights.patch('b');
        return 0;
      }),
  });
  highlights.patch('a', 'full');
  expect(lod ? show(['a']).rows : cost('a', 'full')).toBeLessThan(before);
  highlights.dispose();
});

test('rebuilds the focused LOD contour when a patch getter clears selection', () => {
  const snapshot = elevatedNode();
  const { controller, highlights, show, chunks } = highlightFixture(snapshot);
  controller.setFocus('a');
  highlights.sync(controller.getHighlights());
  const previous = show(['a']);
  openSnapshot(snapshot).patchAttribute('a', 'metric', 0);
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  Object.defineProperty(node, 'attributes', {
    get: vi
      .fn(() => attributes)
      .mockImplementationOnce(() => {
        controller.clearSelection();
        highlights.sync(controller.getHighlights());
        return attributes;
      }),
  });
  highlights.patch('a', 'full');
  expect(chunks.has(previous.pages[0]!)).toBe(false);
  const next = show(['a']);
  expect(next.rows).toBeLessThan(previous.rows);
  expect(next.lines[0]!.dash).toBeDefined();
  highlights.dispose();
});

test.each([false, true])('keeps only the new role after a getter changes focus (LOD=%s)', (lod) => {
  const snapshot = elevatedNode();
  const { controller, highlights, show, chunks, overlays } = highlightFixture(snapshot, lod);
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  const read = vi
    .fn(() => attributes)
    .mockImplementationOnce(() => {
      controller.setFocus('a');
      highlights.apply(controller.getHighlights());
      return attributes;
    });
  Object.defineProperty(node, 'attributes', { get: read });
  highlights.sync(controller.getHighlights());
  if (lod) {
    expect(show(['a']).pages).toEqual([]);
    expect(show(['a']).lines).toHaveLength(1);
  }
  expect(overlays.size).toBeGreaterThan(0);
  for (const overlay of overlays.values()) {
    expect(overlay.polylines[0]!.dash).toBeDefined();
  }
  highlights.dispose();
  expect(chunks.size).toBe(0);
});

test.each([false, true])('stops debug geometry when a getter disables it (LOD=%s)', (lod) => {
  const snapshot = elevatedNode();
  const { controller, highlights, show, chunks, overlays, writes } = highlightFixture(
    snapshot,
    lod,
  );
  highlights.sync(controller.getHighlights());
  if (lod) {
    show(['a']);
  }
  const retained = new Set(chunks);
  writes.length = 0;
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  const disable = vi.fn(() => {
    highlights.setDebug({});
    return attributes;
  });
  Object.defineProperty(node, 'attributes', {
    get: lod ? vi.fn(() => disable()).mockReturnValueOnce(attributes) : disable,
  });
  highlights.setDebug({ footprint: true });
  if (lod) {
    expect(show(['a'], 'debug').pages).toEqual([]);
  }
  expect(disable).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
  expect(chunks).toEqual(retained);
  highlights.dispose();
  expect(overlays.size).toBe(0);
  expect(chunks.size).toBe(0);
});

test('skips over-budget ports when a getter changes debug flags during LOD submission', () => {
  const scene = sampleScene();
  const ports = Array.from({ length: 10 }, (_, i) => ({
    id: 'p' + i,
    side: 'uMin' as const,
    u: 0,
    v: i / 10,
    z: 0,
  }));
  const snapshot = packScene({
    ...scene,
    nodes: [...scene.nodes, { id: 'b', containerId: 'root', ports }],
    landmarks: [],
    edges: [],
    routes: [],
  });
  const { controller, highlights, show, chunks, writes } = highlightFixture(snapshot);
  highlights.sync([...controller.getHighlights()].sort((a, b) => a.id.localeCompare(b.id)));
  highlights.setDebug({ footprint: true });
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  const change = vi.fn(() => {
    highlights.setDebug({ ports: true });
    return attributes;
  });
  // Price both footprints before switching to ports on the first write.
  Object.defineProperty(node, 'attributes', {
    get: vi
      .fn(() => attributes)
      .mockReturnValueOnce(attributes)
      .mockImplementationOnce(change),
  });
  for (let frame = 0; frame < 2; frame++) {
    expect(show(['a', 'b'], 'debug', 8).pages).toEqual([]);
    expect(change).toHaveBeenCalledOnce();
    expect(chunks.size).toBe(0);
    expect(writes).toEqual([]);
  }
  highlights.dispose();
});

test('prices and renders a focused outline with continuous dashed prefix', () => {
  const snapshot = elevatedNode();
  const { cost, show, controller, highlights, writes } = highlightFixture(snapshot);
  const full = cost('a', 'full');
  expect(cost('a')).toBeLessThan(full);
  expect(writes).toEqual([]);
  controller.setFocus('a');
  highlights.sync(controller.getHighlights());
  const displayed = show(['a']);
  expect(displayed.rows).toBe(full);
  expect(displayed.lines[0]!.dash).toBeDefined();
  expectContinuousPrefix('isometric', displayed.lines[0]!.segments);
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
  const scene = prepareScene(snapshot, compileWorldPack(Prisms), 'scene/', {
    lod: { maxInstances: 1150 },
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
  function prepare(offset: number) {
    camera.flyTo({ centerU: maxU + offset, centerV: maxV + offset, zoom: 40 }, 0);
    return frame.prepare(0, 0, true, shown && frame.selection, shown);
  }
  function move(offset: number) {
    shown = prepare(offset);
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
  return { snapshot, controller, highlights, overlays, cost, prepare, move };
}

test('reprices the next isometric frame after a patch during full contour pricing', () => {
  const { snapshot, highlights, cost, prepare, move } = focusAtEdge();
  const handle = openSnapshot(snapshot);
  const coarse = cost('a');
  const patch = vi.fn(() => {
    handle.patchAttribute('a', 'metric', 0);
    highlights.patch('a');
    return 1;
  });
  Object.defineProperty(snapshot.nodes[0]!.attributes, 'metric', {
    get: vi.fn(() => 1).mockImplementationOnce(patch),
  });
  prepare(0);
  expect(patch).toHaveBeenCalledOnce();
  const next = move(0);
  expect(next.count).toBe(coarse);
  expect(next.lines[0]!.segments).toHaveLength(coarse * 15);
  highlights.dispose();
});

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
    // Four CSS pixels beyond the top edge, then one pixel farther within the band.
    move(10.7);
    expect(controller.focusedId).toBe('root');
    expect(pages.some((page) => overlays.has(page))).toBe(false);
    move(10.75);
    const restored = move(0);
    expect(restored.count).toBe(initial.count);
    expect(controller.focusedId).toBe('a');
    const line = restored.lines[0]!;
    expect(line.dash).toBeDefined();
    expectContinuousPrefix('isometric', line.segments);
    highlights.dispose();
  },
);

test('invalidates a focus contour on reshape, cancellation and disposal', () => {
  const { snapshot, controller, highlights, overlays, cost, move } = focusAtEdge();
  const initial = move(0);
  move(100);
  expect(controller.getHighlights()).toEqual([]);
  expect(overlays.size).toBe(0);
  openSnapshot(snapshot).patchAttribute('a', 'metric', 0);
  highlights.patch('a');
  const updated = cost('a', 'full');
  expect(updated).toBeLessThan(initial.count!);
  expect(move(0).count).toBe(updated);
  move(100);
  controller.setFocus(null);
  move(0);
  expect(controller.focusedId).toBeNull();
  controller.setFocus('a');
  highlights.sync(controller.getHighlights());
  expect(move(0).count).toBe(updated);
  highlights.dispose();
  expect(overlays.size).toBe(0);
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
  highlights.dispose();
});

test('does not stage an over-budget hover when a patch interrupts contour pricing', () => {
  const snapshot = elevatedNode();
  const { controller, highlights, show, chunks, writes } = highlightFixture(snapshot);
  controller.clearSelection();
  controller.setHover('a');
  highlights.sync(controller.getHighlights());
  const node = snapshot.nodes[0]!;
  const attributes = node.attributes;
  const patch = vi.fn(() => {
    highlights.patch('other');
    return attributes;
  });
  Object.defineProperty(node, 'attributes', {
    get: vi.fn(() => attributes).mockImplementationOnce(patch),
  });
  for (let frame = 0; frame < 2; frame++) {
    expect(show(['a'], 'hover', 1).pages).toEqual([]);
    expect(chunks.size).toBe(0);
    expect(writes).toEqual([]);
  }
  expect(patch).toHaveBeenCalledOnce();
  highlights.dispose();
});

test('prices a clipped container hover before registering any of its chunks', () => {
  const { show, controller, highlights, writes } = highlightFixture(packScene(sampleScene()));
  controller.clearSelection();
  controller.setHover('root');
  highlights.sync(controller.getHighlights());
  const ground = [0, 1].map((chunk) => ({
    chunk,
    originU: chunk,
    originV: 0,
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
