import { expect, test } from 'vitest';
import {
  createInteractionController,
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
} from '../src/interaction/controller.js';
import {
  buildHighlights,
  buildOverviewTargets,
  buildPyramidTargetIndex,
  buildTargetIndex,
  getControllerTargetIndex,
} from '../src/interaction/target-index.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  openSnapshot,
  packScene,
} from '../src/layout.js';
import { drain } from '../src/layout/steps.js';
import type { VerifiedGraphDelivery } from '../src/progressive/produce.js';
import type { RenderBackend, RenderFrame, RenderOverlay } from '../src/render/backend.js';
import type { RequestedEdge } from '../src/runtime/routing.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createLodFrame } from '../src/runtime/lod-pages.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import { preparePyramidScene, prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack, getHeightSpec } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { produceGraph } from './produce-graph.js';
import { sampleScene } from './scene-fixture.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);

test('direct mode draws target layer before interaction, restores on unselect, patches height, and disposes cleanly', () => {
  const placed = sampleScene();
  const snapshot = packScene({
    ...placed,
    nodes: [
      { id: 'a', containerId: 'root', attributes: { metric: 0 } },
      { id: 'b', containerId: 'root', attributes: { metric: 0 } },
    ],
    landmarks: [],
    edges: [],
    routes: [],
    placements: [
      { entityId: 'a', fragmentId: 'ground', u: 0, v: 0, baseZ: 0, heightEnvelope: 4 },
      { entityId: 'b', fragmentId: 'ground', u: 1, v: 0, baseZ: 0, heightEnvelope: 4 },
    ],
  });
  const index = buildTargetIndex(snapshot);
  const controller = createInteractionController({ snapshot });
  const chunks = new Set<string>();
  const overlays = new Map<string, RenderOverlay>();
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
        overlays.set(id, overlay!);
      },
    },
    snapshot,
    world,
    'dir/',
    {},
    false,
    undefined,
    undefined,
    index,
  );
  const unsub = subscribeHighlightChanges(controller, (changes) => {
    if (changes) {
      highlights.apply(changes);
    } else {
      highlights.sync(controller.getHighlights());
    }
  });
  highlights.syncTargetHighlights(['a', 'b', 'unknown']);
  const chunkIndex = index.entityChunks[0]!;
  const initialPages: string[] = [];
  highlights.appendChunks([chunkIndex], 'plan', 'full', initialPages, 0);
  expect(initialPages).toHaveLength(1);
  expect(overlays.get(initialPages[0]!)!.polylines[0]).toMatchObject({
    color: 'accent',
    width: 2.5,
  });

  // Select 'a': 'a' leaves targetEntries and moves to selected; 'b' stays on target layer drawn BEFORE selected.
  controller.select('a');
  const mixedPages: string[] = [];
  highlights.appendChunks([chunkIndex], 'plan', 'full', mixedPages, 0);
  expect(mixedPages).toHaveLength(2);
  expect(overlays.get(mixedPages[0]!)!.polylines[0]).toMatchObject({ color: 'accent', width: 2.5 });
  expect(overlays.get(mixedPages[1]!)!.polylines[0]).toMatchObject({ color: 'outline', width: 3 });

  // Patch unselected target 'b': updates iso contour height in place.
  const handle = openSnapshot(snapshot);
  const beforeIso: string[] = [];
  highlights.appendChunks([chunkIndex], 'isometric', 'full', beforeIso, 0);
  const targetIsoBefore = overlays.get(beforeIso[0]!)!.polylines[0]!.segments.slice();
  handle.patchAttribute('b', 'metric', 1);
  highlights.patch('b');
  const targetIsoAfter = overlays.get(beforeIso[0]!)!.polylines[0]!.segments;
  expect(targetIsoAfter).not.toEqual(targetIsoBefore);

  // Clear selection: two-phase restore brings 'a' back to target layer without duplicates.
  controller.clearSelection();
  const restoredPages: string[] = [];
  highlights.appendChunks([chunkIndex], 'plan', 'full', restoredPages, 0);
  expect(restoredPages).toHaveLength(1);
  expect(overlays.get(restoredPages[0]!)!.polylines[0]!.segments.length).toBe(
    overlays.get(initialPages[0]!)!.polylines[0]!.segments.length,
  );

  // Dispose while overlapping selection and target highlights: releases every GPU chunk cleanly.
  controller.select('a');
  unsub();
  highlights.dispose();
  expect(chunks.size).toBe(0);
  expect(overlays.size).toBe(0);
});

test('LOD target highlights skip promoted SUMMARY peaks (including OverviewBinding) and highlight exact objects and primary containers', () => {
  const placed = layoutGraph(summaryGraph());
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'lod', { lod: { maxInstances: 8192 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const overlays = new Map<string, RenderOverlay>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          overlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        overlays.set(id, overlay!);
      },
    },
    binding.snapshot,
    world,
    'lod/',
    {},
    true,
    undefined,
    undefined,
    index,
  );
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const { regions } = binding.overview!.model;
  const views = createRegionView(index, binding.overview!);
  const peakId = regions[0]!.peak!.id;

  // Root at SUMMARY: peakId MUST NOT be highlighted, root container R MUST be highlighted.
  const summaryLevel = new Uint8Array(regions.length);
  summaryLevel[0] = SUMMARY;
  const vSummary = views.prepare(camera, {
    active: [0],
    level: summaryLevel,
    requiredInstances: null,
  });
  highlights.syncTargetHighlights([peakId]);
  const peakPages: string[] = [];
  expect(highlights.appendLod(vSummary, 'isometric', () => [], 'target', peakPages, 0)).toBe(0);
  expect(peakPages).toEqual([]);

  // Primary container 'R' in SUMMARY IS allowed.
  highlights.syncTargetHighlights(['R', peakId]);
  const containerPages: string[] = [];
  const ground = binding.lod!.ground[0]!;
  expect(
    highlights.appendLod(vSummary, 'isometric', () => ground, 'target', containerPages, 0),
  ).toBeGreaterThan(0);
  expect(overlays.get(containerPages[0]!)!.polylines[0]).toMatchObject({
    color: 'accent',
    width: 2.5,
  });

  // Once the leaf containing peakId opens to COARSE, peakId IS highlighted!
  const openLevel = Uint8Array.from(regions, (r) => (r.children.length ? OPEN : COARSE));
  const vOpen = views.prepare(camera, {
    active: regions.map((_, i) => i),
    level: openLevel,
    requiredInstances: null,
  });
  highlights.syncTargetHighlights([peakId]);
  const exactPages: string[] = [];
  expect(highlights.appendLod(vOpen, 'isometric', () => [], 'target', exactPages, 0)).toBe(1);
  expect(overlays.get(exactPages[0]!)!.polylines[0]).toMatchObject({
    color: 'accent',
    width: 2.5,
  });

  // OverviewBinding peak is also strictly excluded.
  const deliveries = [...produceGraph(summaryGraph(), {}, getHeightSpec(world))].filter(
    (step): step is VerifiedGraphDelivery => step !== undefined,
  );
  const ovDelivery = deliveries.find((d) => d.phase === 'overview')!;
  const ovBinding = drain(
    prepareGraphScene(
      ovDelivery,
      world,
      'ov',
      undefined,
      { maxInstances: 4096 },
      {
        state: 'ready',
        batchSceneChunks(fn) {
          fn();
        },
        installSceneChunk() {},
        setChunk() {},
      },
    ),
  );
  const ovIndex = buildOverviewTargets(ovDelivery);
  const ovView = createRegionView(ovIndex, ovBinding.overview).prepare(camera, {
    active: [0],
    level: Uint8Array.of(SUMMARY),
    requiredInstances: null,
  });
  const ovHighlights = createHighlights(
    { setChunk() {}, setOverlay() {} },
    ovIndex.snapshot,
    world,
    'ov/',
    {},
    true,
    undefined,
    undefined,
    ovIndex,
  );
  ovHighlights.syncTargetHighlights([ovDelivery.root.peak!.id]);
  const ovOut: string[] = [];
  expect(ovHighlights.appendLod(ovView, 'isometric', () => [], 'target', ovOut, 0)).toBe(0);
  ovHighlights.dispose();
  highlights.dispose();
});

test('LOD frame respects budget priority (mandatory > hover > target > debug) and Pass-3 z-order (target < debug < hover < mandatory)', () => {
  const placed = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 6 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      footprint: [1, 1] as const,
    })),
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(placed);
  const chunks = new Map<string, number>();
  const overlays = new Map<string, RenderOverlay>();
  const backend = {
    state: 'ready' as const,
    contextLost: false,
    installSceneChunk(
      id: string,
      data: {
        source: {
          ground?: { rectangles: Float64Array }[];
          volumes?: { geometry: Float64Array }[];
          polylines?: { segments: Float64Array }[];
        };
      },
    ) {
      let count = 0;
      for (const b of data.source.ground ?? []) {
        count += b.rectangles.length / 4;
      }
      for (const b of data.source.volumes ?? []) {
        count += b.geometry.length / 6;
      }
      for (const b of data.source.polylines ?? []) {
        count += b.segments.length / 15;
      }
      chunks.set(id, count);
    },
    setChunk(id: string, chunk: unknown) {
      if (!chunk) {
        chunks.delete(id);
        overlays.delete(id);
      } else {
        chunks.set(id, 0);
      }
    },
    setOverlay(id: string, overlay: RenderOverlay | null) {
      if (!overlay) {
        overlays.delete(id);
        return;
      }
      overlays.set(id, overlay);
      let count = 0;
      for (const p of overlay.polylines) {
        count += p.segments.length / 15;
      }
      chunks.set(id, count);
    },
    instanceCount(id: string) {
      return chunks.get(id) ?? 0;
    },
  };
  const binding = prepareScene(snapshot, world, 'ord', { lod: { maxInstances: 200 } });
  binding.install(backend as never);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { interaction: undefined, snapshot: binding.snapshot, validatedTargets: binding.targets },
    () => true,
  );
  const index = getControllerTargetIndex(controller)!;
  const highlights = createHighlights(
    backend,
    binding.snapshot,
    world,
    'hl/',
    { footprint: true },
    true,
    undefined,
    undefined,
    index,
  );
  controller.select('n0');
  controller.setHover('n1');
  highlights.sync(controller.getHighlights());
  highlights.syncTargetHighlights(['n2', 'n3', 'n4', 'n5']);

  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const frame: RenderFrame = {
    camera,
    widthPx: 800,
    heightPx: 600,
    chunks: [],
    background: [0, 0, 0, 1],
  };
  const lodFrame = createLodFrame(
    binding.lod!,
    index,
    backend,
    frame,
    camera,
    highlights,
    presentation,
    false,
  );
  const fakeEdge: RequestedEdge = {
    edgeId: 'e0',
    cost: 2,
    anchors: undefined,
    install() {},
    release() {},
    admit: () => 'shown',
    append(list) {
      list.push('edge/0');
    },
  };
  const view = lodFrame.prepare(0, 0, true);
  const out: string[] = [];
  const total = lodFrame.append(view, out, undefined, fakeEdge);
  expect(total).not.toBeNull();
  expect(lodFrame.selection.requiredInstances).toBeNull();

  // Extract overlay layers in draw order from out[].
  const overlayLayers = out
    .filter((id) => id.startsWith('hl/') || id === 'edge/0')
    .map((id) => {
      if (id === 'edge/0') {
        return 'edge';
      }
      const p = overlays.get(id)!.polylines[0]!;
      return `${typeof p.color === 'string' ? p.color : 'rgb'}:${p.width}`;
    });
  // Exact Pass-3 z-order: target (accent:2.5) < debug (outline:1.25) < hover (outline:1.5) < selected (outline:3) < edge.
  const firstTarget = overlayLayers.indexOf('accent:2.5');
  const lastTarget = overlayLayers.lastIndexOf('accent:2.5');
  const firstDebug = overlayLayers.indexOf('outline:1.25');
  const lastDebug = overlayLayers.lastIndexOf('outline:1.25');
  const firstHover = overlayLayers.indexOf('outline:1.5');
  const firstSelected = overlayLayers.indexOf('outline:3');
  const firstEdge = overlayLayers.indexOf('edge');
  expect(firstTarget).toBeGreaterThanOrEqual(0);
  expect(firstDebug).toBeGreaterThan(lastTarget);
  expect(firstHover).toBeGreaterThan(lastDebug);
  expect(firstSelected).toBeGreaterThan(firstHover);
  expect(firstEdge).toBeGreaterThan(firstSelected);

  // Verify double = true detail-transition blend path preserves the exact same Pass-3 z-order.
  const blendCamera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  blendCamera.flyTo({ centerU: 5, centerV: 5, zoom: 0.4 }, 0);
  const blendFrame: RenderFrame = {
    camera: blendCamera,
    widthPx: 800,
    heightPx: 600,
    chunks: [],
    background: [0, 0, 0, 1],
  };
  const blendLod = createLodFrame(
    binding.lod!,
    index,
    backend,
    blendFrame,
    blendCamera,
    highlights,
    presentation,
    false,
  );
  const summaryView = blendLod.prepare(0, 0, false);
  const summaryOut: string[] = [];
  expect(blendLod.append(summaryView, summaryOut, undefined, fakeEdge)).not.toBeNull();
  blendLod.commit();
  blendCamera.fitBounds(binding.bounds!, { durationMs: 0 });
  const startView = blendLod.prepare(0, 16, false, undefined, summaryView);
  expect(blendLod.append(startView, [], undefined, fakeEdge)).not.toBeNull();
  blendLod.commit();
  const transitionView = blendLod.prepare(0, 136, false, undefined, startView);
  const transitionOut: string[] = [];
  expect(blendLod.append(transitionView, transitionOut, undefined, fakeEdge)).not.toBeNull();
  expect(blendLod.blend).toBeDefined();
  expect(blendLod.blend!.active).toBe('b');
  const blendLayers = blendLod
    .blend!.highlights.filter((id) => id.startsWith('hl/') || id === 'edge/0')
    .map((id) => {
      if (id === 'edge/0') {
        return 'edge';
      }
      const p = overlays.get(id)!.polylines[0]!;
      return `${typeof p.color === 'string' ? p.color : 'rgb'}:${p.width}`;
    });
  const bLastTarget = blendLayers.lastIndexOf('accent:2.5');
  const bFirstDebug = blendLayers.indexOf('outline:1.25');
  const bLastDebug = blendLayers.lastIndexOf('outline:1.25');
  const bFirstHover = blendLayers.indexOf('outline:1.5');
  const bFirstSelected = blendLayers.indexOf('outline:3');
  const bFirstEdge = blendLayers.indexOf('edge');
  expect(blendLayers.indexOf('accent:2.5')).toBeGreaterThanOrEqual(0);
  expect(bFirstDebug).toBeGreaterThan(bLastTarget);
  expect(bFirstHover).toBeGreaterThan(bLastDebug);
  expect(bFirstSelected).toBeGreaterThan(bFirstHover);
  expect(bFirstEdge).toBeGreaterThan(bFirstSelected);

  // Tight budget test: admit mandatory + hover + only 1 of 4 targets without leaking rejected target pages.
  const tightBinding = prepareScene(snapshot, world, 'tight', { lod: { maxInstances: 24 } });
  const tightChunks = new Map<string, number>();
  const tightOverlays = new Map<string, RenderOverlay>();
  const tightBackend = {
    state: 'ready' as const,
    contextLost: false,
    installSceneChunk(
      id: string,
      data: {
        source: {
          ground?: { rectangles: Float64Array }[];
          volumes?: { geometry: Float64Array }[];
          polylines?: { segments: Float64Array }[];
        };
      },
    ) {
      let count = 0;
      for (const b of data.source.ground ?? []) {
        count += b.rectangles.length / 4;
      }
      for (const b of data.source.volumes ?? []) {
        count += b.geometry.length / 6;
      }
      for (const b of data.source.polylines ?? []) {
        count += b.segments.length / 15;
      }
      tightChunks.set(id, count);
    },
    setChunk(id: string, chunk: unknown) {
      if (!chunk) {
        tightChunks.delete(id);
        tightOverlays.delete(id);
      } else {
        tightChunks.set(id, 0);
      }
    },
    setOverlay(id: string, overlay: RenderOverlay | null) {
      if (!overlay) {
        tightOverlays.delete(id);
        return;
      }
      tightOverlays.set(id, overlay);
      let count = 0;
      for (const p of overlay.polylines) {
        count += p.segments.length / 15;
      }
      tightChunks.set(id, count);
    },
    instanceCount(id: string) {
      return tightChunks.get(id) ?? 0;
    },
  };
  tightBinding.install(tightBackend as never);
  const tightCtrl = createInteractionControllerWithLifetime(
    {
      interaction: undefined,
      snapshot: tightBinding.snapshot,
      validatedTargets: tightBinding.targets,
    },
    () => true,
  );
  const tightIndex = getControllerTargetIndex(tightCtrl.controller)!;
  const tightHighlights = createHighlights(
    tightBackend,
    tightBinding.snapshot,
    world,
    'thl/',
    {},
    true,
    undefined,
    undefined,
    tightIndex,
  );
  tightCtrl.controller.select('n0');
  tightCtrl.controller.setHover('n1');
  tightHighlights.sync(tightCtrl.controller.getHighlights());
  tightHighlights.syncTargetHighlights(['n2', 'n3', 'n4', 'n5']);
  const tightLod = createLodFrame(
    tightBinding.lod!,
    tightIndex,
    tightBackend,
    frame,
    camera,
    tightHighlights,
    tightCtrl.presentation,
    false,
  );
  const tightView = tightLod.prepare(0, 0, true);
  // Mandatory = 1 ground + 4 ground border + 6 volumes + 4 selected = 15. Hover = 4 (total 19).
  // Remaining for targets = 24 - 19 = 5 -> admits exactly 1 target (4 edges), stops before 2nd without creating its page!
  const tightOut: string[] = [];
  const tightTotal = tightLod.append(tightView, tightOut);
  expect(tightTotal).not.toBeNull();
  expect(tightTotal!).toBeLessThanOrEqual(24);
  expect(tightLod.selection.requiredInstances).toBeNull();
  const admittedHover = tightOut.filter(
    (id) => id.startsWith('thl/') && tightOverlays.get(id)?.polylines[0]?.width === 1.5,
  );
  const admittedTargets = tightOut.filter(
    (id) => id.startsWith('thl/') && tightOverlays.get(id)?.polylines[0]?.color === 'accent',
  );
  const createdTargets = [...tightOverlays.entries()].filter(
    ([id, ov]) => id.startsWith('thl/') && ov.polylines[0]?.color === 'accent',
  );
  expect(admittedHover).toHaveLength(1);
  expect(admittedTargets).toHaveLength(1);
  expect(createdTargets).toHaveLength(admittedTargets.length);
  tightHighlights.dispose();
  highlights.dispose();
});

test('PyramidContours inherits targetEntries independently of entries and drops evicted targets', () => {
  const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const graph = {
    ...summaryGraph(),
    landmarks: [{ id: 'tower', kind: 'marker', containerId: 'B', heightEnvelope: 9 }],
  };
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, (r, data) => {
    buffers.set(r.partId, data);
  });
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const entryA = root.children.find((c) => c.summary.id === 'A')!;
  const partA = openPyramidPart(
    buffers.get(entryA.ref.partId)!,
    { kind: 'child', entry: entryA },
    limits,
  );
  const first = preparePyramidScene(root, world, 'p0', { maxInstances: 32_000 });
  first.install({ installSceneChunk() {} });
  const next = first.stage(new Map([[partA.ref.partId, partA]]));

  const live = new Map<string, RenderOverlay>();
  const writes: string[] = [];
  const removed: string[] = [];
  const backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'> = {
    setChunk(id, chunk) {
      if (!chunk) {
        expect(live.delete(id)).toBe(true);
        removed.push(id);
      }
    },
    setOverlay(id, overlay) {
      live.set(id, overlay!);
      writes.push(id);
    },
  };

  function setup(binding: typeof first, prev?: ReturnType<typeof createHighlights>) {
    const idx = buildPyramidTargetIndex(binding.snapshot);
    const cam = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
    cam.fitBounds(binding.bounds, { durationMs: 0 });
    const { regions, regionByFragment } = binding.snapshot.model;
    const views = createRegionView(idx, binding.overview);
    const hl = createHighlights(
      backend,
      binding.snapshot,
      world,
      't/',
      {},
      true,
      prev?.retained,
      undefined,
      idx,
    );
    hl.sync(buildHighlights(idx, ['R'], null, null).targets);
    hl.syncTargetHighlights(['B', 'A2']);
    const level = Uint8Array.from(regions, (r) =>
      r.children.length ? OPEN : r.rows.length ? COARSE : SUMMARY,
    );
    const view = views.prepare(cam, {
      active: regions.map((_, i) => i),
      level,
      requiredInstances: null,
    });
    const out: string[] = [];
    hl.appendLod(view, 'plan', (i) => binding.lod.ground[regionByFragment[i]!]!, 'target', out, 0);
    return { hl, out };
  }

  const s0 = setup(first);
  expect(s0.out).toHaveLength(1); // Only 'B' is resident in root; 'A2' is not loaded yet.
  writes.length = 0;

  // Stage partA: 'B' MUST be inherited with 0 extra writes even after sync() consumed priorEntries!
  const s1 = setup(next, s0.hl);
  expect(s1.out).toHaveLength(2); // 'B' (inherited) + 'A2' (newly created)
  expect(writes).toHaveLength(1); // Only 'A2' was written!
  s0.hl.dispose();
  expect(removed).toEqual([]); // 'B' page survived because s1 incremented owners!

  // Evict partA: 'A2' is no longer resident, only 'B' survives.
  next.evict(partA.ref.partId, backend as RenderBackend);
  const s2 = setup(next.stage(new Map()), s1.hl);
  expect(s2.out).toEqual(s0.out);
  s1.hl.dispose();
  expect(removed).toHaveLength(1); // 'A2' page released cleanly!
  s2.hl.dispose();
  expect(live.size).toBe(0);
});

test('reentrant syncTargetHighlights([]) from entity.attributes getter rolls back appendLod cleanly', () => {
  const placed = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'n0', containerId: 'root', footprint: [1, 1] },
      { id: 'n1', containerId: 'root', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 're', { lod: { maxInstances: 4096 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const chunks = new Set<string>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (chunk) {
          chunks.add(id);
        } else {
          chunks.delete(id);
        }
      },
      setOverlay() {},
    },
    binding.snapshot,
    world,
    're/',
    {},
    true,
    undefined,
    undefined,
    index,
  );
  highlights.syncTargetHighlights(['n0', 'n1']);
  const attrs = binding.snapshot.nodes[1]!.attributes;
  Object.defineProperty(binding.snapshot.nodes[1]!, 'attributes', {
    configurable: true,
    get() {
      highlights.syncTargetHighlights([]);
      return attrs;
    },
  });
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const { regions } = binding.overview!.model;
  const view = createRegionView(index, binding.overview!).prepare(camera, {
    active: regions.map((_, i) => i),
    level: Uint8Array.from(regions, (r) => (r.children.length ? OPEN : FULL)),
    requiredInstances: null,
  });
  const out = ['keep'];
  expect(highlights.appendLod(view, 'isometric', () => [], 'target', out, 1)).toBe(1);
  expect(out).toEqual(['keep']);
  expect(chunks.size).toBe(0);
  highlights.dispose();
});

test('direct mode appendChunks orders target layer globally before interaction layers across chunks', () => {
  const placed = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'left', parentId: 'root' },
        { id: 'right', parentId: 'root' },
      ],
      nodes: [
        { id: 'leftNode', containerId: 'left', footprint: [1, 1], attributes: { metric: 0 } },
        { id: 'rightNode', containerId: 'right', footprint: [1, 1], attributes: { metric: 0 } },
      ],
      landmarks: [],
      edges: [],
    },
    { gap: 64 },
  );
  const snapshot = packScene(placed);
  expect(snapshot.chunks.length).toBeGreaterThanOrEqual(2);
  const overlays = new Map<string, RenderOverlay>();
  const index = buildTargetIndex(snapshot);
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          overlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        if (overlay) {
          overlays.set(id, overlay);
        }
      },
    },
    snapshot,
    world,
    'mc/',
    {},
    false,
    undefined,
    undefined,
    index,
  );
  const controller = createInteractionController({ snapshot });
  const unsub = subscribeHighlightChanges(controller, (changes) => {
    if (changes) {
      highlights.apply(changes);
    } else {
      highlights.sync(controller.getHighlights());
    }
  });
  controller.select('leftNode');
  highlights.syncTargetHighlights(['rightNode']);

  const chunkIndices = snapshot.chunks.map((_, i) => i);
  const out: string[] = [];
  highlights.appendChunks(chunkIndices, 'plan', 'full', out, 0);
  const layers = out.map((id) => {
    const p = overlays.get(id)!.polylines[0]!;
    return `${typeof p.color === 'string' ? p.color : 'rgb'}:${p.width}`;
  });
  expect(layers.indexOf('accent:2.5')).toBeGreaterThanOrEqual(0);
  expect(layers.indexOf('outline:3')).toBeGreaterThan(layers.lastIndexOf('accent:2.5'));
  unsub();
  highlights.dispose();
});

test('LOD tight budget skips an oversized container target without starving smaller visible targets', () => {
  const placed = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'n0', containerId: 'root', footprint: [1, 1] },
      { id: 'n1', containerId: 'root', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'skip', { lod: { maxInstances: 4096 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const chunks = new Set<string>();
  const overlays = new Map<string, RenderOverlay>();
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
        if (overlay) {
          overlays.set(id, overlay);
        }
      },
    },
    binding.snapshot,
    world,
    'sk/',
    {},
    true,
    undefined,
    undefined,
    index,
  );
  // Make targetIds larger than slots.length so visitLod takes the preorder slots branch where slots[0] === 'root'.
  highlights.syncTargetHighlights(['root', 'n0', 'n1', 'ghost-1', 'ghost-2', 'ghost-3', 'ghost-4']);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const { regions } = binding.overview!.model;
  const view = createRegionView(index, binding.overview!).prepare(camera, {
    active: regions.map((_, i) => i),
    level: Uint8Array.from(regions, () => FULL),
    requiredInstances: null,
  });
  // Supply a multi-segment ground perimeter for 'root' costing 20 (> remaining=8), while each node costs 4.
  const hugePerimeter = new Float64Array(20 * 15);
  const out: string[] = [];
  const end = highlights.appendLod(
    view,
    'plan',
    () => [{ originU: 0, originV: 0, perimeter: hugePerimeter }],
    'target',
    out,
    0,
    8,
  );
  expect(end).toBe(2);
  expect(chunks.size).toBe(2);
  highlights.dispose();
});

test('LOD targetEntries evicts off-screen target chunks to stay bounded across repeated pans', () => {
  const nodes = Array.from({ length: 650 }, (_, i) => ({
    id: `n${i}`,
    containerId: i < 550 ? 'west' : 'east',
    footprint: [1, 1] as [number, number],
  }));
  const placed = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'west', parentId: 'root' },
        { id: 'east', parentId: 'root' },
      ],
      nodes,
      landmarks: [],
      edges: [],
    },
    { padding: 20, gap: 80 },
  );
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'cap', { lod: { maxInstances: 32_000 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const chunks = new Set<string>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (chunk) {
          chunks.add(id);
        } else {
          chunks.delete(id);
        }
      },
      setOverlay() {},
    },
    binding.snapshot,
    world,
    'cap/',
    {},
    true,
    undefined,
    undefined,
    index,
  );
  highlights.syncTargetHighlights(nodes.map((n) => n.id));
  const { regions } = binding.overview!.model;
  const westPart = regions.findIndex((r) => r.id === 'west');
  const eastPart = regions.findIndex((r) => r.id === 'east');
  const subtreeOf = (rootPart: number) => {
    const ids = new Set<number>([rootPart]);
    let grew = true;
    while (grew) {
      grew = false;
      for (let i = 0; i < regions.length; i++) {
        if (!ids.has(i) && regions[i]!.parent >= 0 && ids.has(regions[i]!.parent)) {
          ids.add(i);
          grew = true;
        }
      }
    }
    return [...ids];
  };
  const westParts = subtreeOf(westPart);
  const eastParts = subtreeOf(eastPart);
  const rv = createRegionView(index, binding.overview!);
  const cam = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });

  // View west (550 visible targets across child groups -> creates 550 target chunks).
  cam.fitBounds(regions[westPart]!.bounds, { durationMs: 0 });
  const westSet = new Set(westParts);
  const westView = rv.prepare(cam, {
    active: westParts,
    level: Uint8Array.from(regions, (r, i) =>
      westSet.has(i) ? (r.children.length ? OPEN : FULL) : SUMMARY,
    ),
    requiredInstances: null,
  });
  highlights.appendLod(westView, 'plan', () => [], 'target', [], 0, 10_000);
  expect(chunks.size).toBe(550);

  // Pan to east (100 visible targets) for 4 frames -> off-screen west chunks evict back to <= 512.
  cam.fitBounds(regions[eastPart]!.bounds, { durationMs: 0 });
  const eastSet = new Set(eastParts);
  for (let pass = 0; pass < 4; pass++) {
    const eastView = rv.prepare(cam, {
      active: eastParts,
      level: Uint8Array.from(regions, (r, i) =>
        eastSet.has(i) ? (r.children.length ? OPEN : FULL) : SUMMARY,
      ),
      requiredInstances: null,
    });
    highlights.appendLod(eastView, 'plan', () => [], 'target', [], 0, 10_000);
  }
  expect(chunks.size).toBeLessThanOrEqual(512);
  highlights.dispose();
  expect(chunks.size).toBe(0);
});

test('docked unary wrapper chains coalesce target highlights and yield when a sibling wrapper is selected', () => {
  const placed = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'outer', parentId: 'root' },
        { id: 'inner', parentId: 'outer' },
        { id: 'sibling', parentId: 'root' },
      ],
      nodes: [
        { id: 'a', containerId: 'inner', footprint: [1, 1] },
        { id: 'b', containerId: 'sibling', footprint: [1, 1] },
      ],
      landmarks: [],
      edges: [],
    },
    { placementMode: () => 'docked' },
  );
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'dock');
  expect(binding.docked?.get('outer')).toEqual(['outer', 'inner']);
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const overlays = new Map<string, RenderOverlay>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          overlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        if (overlay) {
          overlays.set(id, overlay);
        }
      },
    },
    binding.snapshot,
    world,
    'dk/',
    {},
    false,
    undefined,
    binding,
    index,
  );
  const controller = createInteractionController({ snapshot: binding.snapshot });
  const unsub = subscribeHighlightChanges(controller, (changes) => {
    if (changes) {
      highlights.apply(changes);
    } else {
      highlights.sync(controller.getHighlights());
    }
  });

  // Highlighting both wrappers emits only one target contour.
  highlights.syncTargetHighlights(['outer', 'inner']);
  const countTargetPages = () =>
    [...overlays.values()].filter((o) => o.polylines[0]?.color === 'accent').length;
  expect(countTargetPages()).toBe(1);

  // Selecting outer suppresses inner's target contour too; clearing selection restores it.
  controller.select('outer');
  expect(countTargetPages()).toBe(0);
  controller.clearSelection();
  expect(countTargetPages()).toBe(1);

  // Cross-wrapper (inner selected while outer/inner targeted): suppresses outer's target contour and restores on clear.
  controller.select('inner');
  expect(countTargetPages()).toBe(0);
  controller.clearSelection();
  expect(countTargetPages()).toBe(1);

  // Also test fresh syncTargetHighlights while inner is already selected.
  controller.select('inner');
  highlights.syncTargetHighlights(['outer']);
  expect(countTargetPages()).toBe(0);
  controller.clearSelection();
  expect(countTargetPages()).toBe(1);

  // Reverse cross-wrapper: only inner targeted while outer is selected.
  highlights.syncTargetHighlights(['inner']);
  expect(countTargetPages()).toBe(1);
  controller.select('outer');
  expect(countTargetPages()).toBe(0);
  controller.clearSelection();
  expect(countTargetPages()).toBe(1);

  unsub();
  highlights.dispose();

  // LOD mode: visible inner selection suppresses outer target contour, while hidden inner selection
  // under a collapsed SUMMARY outer container still permits outer's visible SUMMARY target contour.
  const lodBinding = prepareScene(snapshot, world, 'dock-lod', { lod: { maxInstances: 8192 } });
  const lodIndex = buildTargetIndex(lodBinding.snapshot, lodBinding.targets);
  const lodOverlays = new Map<string, RenderOverlay>();
  const lodHighlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          lodOverlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        if (overlay) {
          lodOverlays.set(id, overlay);
        }
      },
    },
    lodBinding.snapshot,
    world,
    'dkl/',
    {},
    true,
    undefined,
    lodBinding,
    lodIndex,
  );
  const lodController = createInteractionController({ snapshot: lodBinding.snapshot });
  const lodViews = createRegionView(lodIndex, lodBinding.overview!);
  const lodCamera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  lodCamera.fitBounds(lodBinding.bounds!, { durationMs: 0 });
  const groundFor = () => [{ originU: 0, originV: 0, perimeter: new Float64Array(4 * 15).fill(1) }];

  const lodRegions = lodBinding.overview!.model.regions;
  const openLevels = Uint8Array.from(lodRegions, (r) => (r.children.length > 0 ? OPEN : FULL));
  const openView = lodViews.prepare(lodCamera, {
    active: lodRegions.map((_, i) => i),
    level: openLevels,
    requiredInstances: null,
  });
  lodController.select('inner');
  lodHighlights.sync(lodController.getHighlights());
  lodHighlights.syncTargetHighlights(['outer', 'inner']);
  const openOut: string[] = [];
  lodHighlights.appendLod(openView, 'plan', groundFor, 'target', openOut, 0, 100);
  expect(openOut).toHaveLength(0);

  // Collapsed summary: only outer is visible (inner is hidden inside outer's SUMMARY); outer still highlights!
  const rootPart = lodRegions.findIndex((r) => r.parent < 0);
  const summaryLevels = new Uint8Array(lodRegions.length);
  summaryLevels[rootPart] = OPEN;
  const summaryActive = [rootPart, ...lodRegions[rootPart]!.children];
  for (const child of lodRegions[rootPart]!.children) {
    summaryLevels[child] = SUMMARY;
  }
  const summaryView = lodViews.prepare(lodCamera, {
    active: summaryActive,
    level: summaryLevels,
    requiredInstances: null,
  });
  expect(summaryView.targets.visible('outer')).toBe(true);
  expect(summaryView.targets.visible('inner')).toBe(false);
  const summaryOut: string[] = [];
  lodHighlights.appendLod(summaryView, 'plan', groundFor, 'target', summaryOut, 0, 100);
  expect(summaryOut).toHaveLength(1);
  expect(lodOverlays.get(summaryOut[0]!)?.polylines[0]?.color).toBe('accent');

  lodHighlights.dispose();
});

test('LOD isometric target highlights allocate only isometric pages (zero unused plan GPU buffers)', () => {
  const placed = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'n0', containerId: 'root', footprint: [1, 1], attributes: { metric: 0 } },
      { id: 'n1', containerId: 'root', footprint: [1, 1], attributes: { metric: 1 } },
    ],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'iso-only', { lod: { maxInstances: 8192 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const overlays = new Map<string, RenderOverlay>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          overlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        if (overlay) {
          overlays.set(id, overlay);
        }
      },
    },
    binding.snapshot,
    world,
    'iso/',
    {},
    true,
    undefined,
    binding,
    index,
  );
  const views = createRegionView(index, binding.overview!);
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const view = views.prepare(camera, {
    active: [0],
    level: Uint8Array.of(FULL),
    requiredInstances: null,
  });
  highlights.syncTargetHighlights(['n0', 'n1']);
  const out: string[] = [];
  highlights.appendLod(view, 'isometric', () => [], 'target', out, 0, 100);
  expect(out).toHaveLength(2);
  // Exactly 1 isometric page per target — zero extra unused 'plan' GPU pages (would be 4 otherwise)!
  expect(overlays.size).toBe(2);
  for (const id of out) {
    const line = overlays.get(id)!.polylines[0]!;
    expect(line.color).toBe('accent');
    expect(line.segments.length / 15).toBeGreaterThanOrEqual(6);
  }
  highlights.dispose();
  expect(overlays.size).toBe(0);
});

test('LOD isometric tight budget caps cold silhouette probes and reuses warm pieces with zero extra probes', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const placed = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: ids.map((id) => ({
      id,
      containerId: 'root',
      footprint: [1, 1],
      attributes: { metric: 0 },
    })),
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'iso-cap', { lod: { maxInstances: 8192 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  let probeReads = 0;
  for (const node of binding.snapshot.nodes) {
    const original = node.attributes;
    Object.defineProperty(node, 'attributes', {
      configurable: true,
      get() {
        probeReads++;
        return original;
      },
    });
  }
  const overlays = new Map<string, RenderOverlay>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (!chunk) {
          overlays.delete(id);
        }
      },
      setOverlay(id, overlay) {
        if (overlay) {
          overlays.set(id, overlay);
        }
      },
    },
    binding.snapshot,
    world,
    'cap/',
    {},
    true,
    undefined,
    binding,
    index,
  );
  const views = createRegionView(index, binding.overview!);
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const view = views.prepare(camera, {
    active: [0],
    level: Uint8Array.of(FULL),
    requiredInstances: null,
  });

  // Budget = 5 (< 6-edge 3D prism): cold isometric probes are capped at MAX_COLD_ISO_REJECTS (4)
  // instead of probing all 10 visible targets, and 0 GPU pages are uploaded.
  highlights.syncTargetHighlights(ids);
  const tightOut: string[] = [];
  highlights.appendLod(view, 'isometric', () => [], 'target', tightOut, 0, 5);
  expect(tightOut).toHaveLength(0);
  expect(overlays.size).toBe(0);
  expect(probeReads).toBe(4);

  // Relaxing budget admits all 10 targets once; a second frame reuses warmPiece with zero probes!
  probeReads = 0;
  const admittedOut: string[] = [];
  highlights.appendLod(view, 'isometric', () => [], 'target', admittedOut, 0, 200);
  expect(admittedOut).toHaveLength(10);
  expect(overlays.size).toBe(10);
  expect(probeReads).toBe(10);

  probeReads = 0;
  const warmOut: string[] = [];
  highlights.appendLod(view, 'isometric', () => [], 'target', warmOut, 0, 200);
  expect(warmOut).toEqual(admittedOut);
  expect(probeReads).toBe(0);

  highlights.dispose();
  expect(overlays.size).toBe(0);
});

test('resolves a coincident wrapper chain once per target pass', () => {
  const wrappers = Array.from({ length: 64 }, (_, i) => ({
    id: 'w' + i,
    parentId: i ? 'w' + (i - 1) : 'root',
  }));
  const snapshot = packScene(
    layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          ...wrappers,
          { id: 'other', parentId: 'root' },
        ],
        nodes: [
          { id: 'a', containerId: wrappers.at(-1)!.id, footprint: [1, 1] },
          { id: 'b', containerId: 'other', footprint: [1, 1] },
        ],
        landmarks: [],
        edges: [],
      },
      { placementMode: () => 'docked' },
    ),
  );
  const binding = prepareScene(snapshot, world, 'chain', { lod: { maxInstances: 8192 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const highlights = createHighlights(
    { setChunk() {}, setOverlay() {} },
    binding.snapshot,
    world,
    'chain/',
    {},
    true,
    undefined,
    binding,
    index,
  );
  const ids = wrappers.map((w) => w.id);
  expect(binding.docked?.get(ids[0]!)).toEqual(ids);
  highlights.syncTargetHighlights(ids.reverse());
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const { regions } = binding.overview!.model;
  const view = createRegionView(index, binding.overview!).prepare(camera, {
    active: regions.map((_, i) => i),
    level: Uint8Array.from(regions, (r) => (r.children.length ? OPEN : FULL)),
    requiredInstances: null,
  });
  let calls = 0;
  const targets = {
    ...view.targets,
    visible(id: string) {
      calls++;
      return view.targets.visible(id);
    },
  };
  const ground = () => [{ originU: 0, originV: 0, perimeter: new Float64Array(60) }];
  const out: string[] = [];
  highlights.appendLod({ ...view, targets }, 'plan', ground, 'target', out, 0);
  expect(out).toHaveLength(1);
  expect(calls).toBeLessThanOrEqual(2 * wrappers.length);
  highlights.dispose();
});

test('ages offscreen contours across consecutive pyramid installations of new leaves', () => {
  const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const leaves = Array.from({ length: 5 }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
  const graph = {
    containers: [{ id: 'root', parentId: null }, ...leaves],
    nodes: leaves.flatMap(({ id }) =>
      Array.from({ length: 150 }, (_, i) => ({
        id: id + '-' + i,
        containerId: id,
        footprint: [1, 1] as const,
      })),
    ),
    landmarks: [],
    edges: [],
  };
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, (r, data) => {
    buffers.set(r.partId, data);
  });
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const live = new Set<string>();
  const backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'> = {
    setChunk(id, chunk) {
      if (!chunk) {
        live.delete(id);
      }
    },
    setOverlay(id) {
      live.add(id);
    },
  };
  let binding = preparePyramidScene(root, world, 'age', { maxInstances: 32_000 });
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  const ids = graph.nodes.map((node) => node.id);
  const parts = new Map<number, ReturnType<typeof openPyramidPart>>();
  let previous: ReturnType<typeof createHighlights> | undefined;
  for (const entry of root.children) {
    const id = entry.ref.partId;
    parts.set(id, openPyramidPart(buffers.get(id)!, { kind: 'child', entry }, limits));
    binding = binding.stage(parts);
    const index = buildPyramidTargetIndex(binding.snapshot);
    const highlights = createHighlights(
      backend,
      binding.snapshot,
      world,
      'age/',
      {},
      true,
      previous?.retained,
      undefined,
      index,
    );
    highlights.syncTargetHighlights(ids);
    camera.fitBounds(entry.summary.bounds, { durationMs: 0 });
    const regions = binding.snapshot.model.regions;
    const part = regions.findIndex((r) => r.id === entry.summary.id);
    const view = createRegionView(index, binding.overview).prepare(camera, {
      active: [part],
      level: new Uint8Array(regions.length).fill(FULL),
      requiredInstances: null,
    });
    const out: string[] = [];
    highlights.appendLod(view, 'plan', () => [], 'target', out, 0);
    previous?.dispose();
    previous = highlights;
    expect(out).toHaveLength(150);
    expect(live.size).toBeLessThanOrEqual(512);
  }
  expect(live.size).toBe(512);
  previous?.dispose();
  expect(live.size).toBe(0);
});
