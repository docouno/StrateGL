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
  highlights.append(chunkIndex, 'plan', 'full', initialPages, 0, true);
  expect(initialPages).toHaveLength(1);
  expect(overlays.get(initialPages[0]!)!.polylines[0]).toMatchObject({
    color: 'accent',
    width: 2.5,
  });

  // Select 'a': 'a' leaves targetEntries and moves to selected; 'b' stays on target layer drawn BEFORE selected.
  controller.select('a');
  const mixedPages: string[] = [];
  highlights.append(chunkIndex, 'plan', 'full', mixedPages, 0, true);
  expect(mixedPages).toHaveLength(2);
  expect(overlays.get(mixedPages[0]!)!.polylines[0]).toMatchObject({ color: 'accent', width: 2.5 });
  expect(overlays.get(mixedPages[1]!)!.polylines[0]).toMatchObject({ color: 'outline', width: 3 });

  // Patch unselected target 'b': updates iso contour height in place.
  const handle = openSnapshot(snapshot);
  const beforeIso: string[] = [];
  highlights.append(chunkIndex, 'isometric', 'full', beforeIso, 0, true);
  const targetIsoBefore = overlays.get(beforeIso[0]!)!.polylines[0]!.segments.slice();
  handle.patchAttribute('b', 'metric', 1);
  highlights.patch('b');
  const targetIsoAfter = overlays.get(beforeIso[0]!)!.polylines[0]!.segments;
  expect(targetIsoAfter).not.toEqual(targetIsoBefore);

  // Clear selection: two-phase restore brings 'a' back to target layer without duplicates.
  controller.clearSelection();
  const restoredPages: string[] = [];
  highlights.append(chunkIndex, 'plan', 'full', restoredPages, 0, true);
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

test('D3.1-A: LOD target highlights skip promoted SUMMARY peaks (including OverviewBinding) and highlight exact objects and primary containers', () => {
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
    'd31/',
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
  const view = lodFrame.prepare(0, 0, true);
  const out: string[] = [];
  const total = lodFrame.append(view, out);
  expect(total).not.toBeNull();
  expect(lodFrame.selection.requiredInstances).toBeNull();

  // Extract overlay layers in draw order from out[].
  const overlayColors = out
    .filter((id) => id.startsWith('hl/'))
    .map((id) => {
      const p = overlays.get(id)!.polylines[0]!;
      return `${typeof p.color === 'string' ? p.color : 'rgb'}:${p.width}`;
    });
  // target (accent:2.5) must precede debug/hover (outline:1.5) which must precede selected (outline:3).
  const firstTarget = overlayColors.indexOf('accent:2.5');
  const lastTarget = overlayColors.lastIndexOf('accent:2.5');
  const firstHover = overlayColors.indexOf('outline:1.5');
  const firstSelected = overlayColors.indexOf('outline:3');
  expect(firstTarget).toBeGreaterThanOrEqual(0);
  expect(firstHover).toBeGreaterThan(lastTarget);
  expect(firstSelected).toBeGreaterThan(firstHover);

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
