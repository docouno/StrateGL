import { expect, test } from 'vitest';
import {
  buildGraphTargets,
  buildOverviewTargets,
  buildPyramidTargetIndex,
  buildTargetIndex,
} from '../src/interaction/target-index.js';
import { checkDiagram } from '../src/layout/diagram.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { buildLayoutPyramid, layoutGraph, openPyramidPart, packScene } from '../src/layout.js';
import { drain } from '../src/layout/steps.js';
import type { VerifiedGraphDelivery } from '../src/progressive/produce.js';
import { packDiagram } from '../src/runtime/diagram.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import {
  collectPresentedContainers,
  queryPresentedObjectsInRect,
  readScreenRect,
  resolvePresentedTarget,
} from '../src/runtime/presented-queries.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { prepareExplicit, preparePyramidScene, prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack, getHeightSpec } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { produceGraph } from './produce-graph.js';
import { sampleScene } from './scene-fixture.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const noopBackend = {
  state: 'ready' as const,
  batchSceneChunks(fn: () => void) {
    fn();
  },
  installSceneChunk() {},
  setChunk() {},
};

test('readScreenRect validates finite non-negative bounds and reads getters once', () => {
  for (const bad of [
    null,
    undefined,
    12,
    { x: NaN, y: 0, width: 10, height: 10 },
    { x: 0, y: Infinity, width: 10, height: 10 },
    { x: 0, y: 0, width: -1, height: 10 },
    { x: 0, y: 0, width: 10, height: -0.1 },
    { x: 1e308, y: 0, width: 1e308, height: 10 },
    { x: 0, y: 1e308, width: 10, height: 1e308 },
  ]) {
    expect(() => readScreenRect(bad as never)).toThrow(RangeError);
  }
  let reads = 0;
  class BoxLike {
    get x() {
      reads++;
      return 10;
    }
    get y() {
      reads++;
      return 20;
    }
    get width() {
      reads++;
      return 0;
    }
    get height() {
      reads++;
      return 50;
    }
  }
  expect(readScreenRect(new BoxLike())).toEqual({ x: 10, y: 20, width: 0, height: 50 });
  expect(reads).toBe(4);
});

test('direct SceneSnapshot reports physical isometric roof, plan z=0, frozen records, preview exclusion, and subCamera fallback', () => {
  const placed = sampleScene();
  const snapshot = packScene({
    ...placed,
    nodes: [
      { id: 'small', containerId: 'root', footprint: [1, 1], attributes: { metric: 0 } },
      { id: 'tall', containerId: 'root', footprint: [1, 1], attributes: { metric: 1 } },
    ],
    landmarks: [{ id: 'lm', containerId: 'root', kind: 'fixture', footprint: [1, 1] }],
    edges: [],
    routes: [],
    placements: [
      { entityId: 'small', fragmentId: 'ground', u: 1, v: 1, baseZ: 0, heightEnvelope: 1 },
      { entityId: 'tall', fragmentId: 'ground', u: 4, v: 1, baseZ: 2, heightEnvelope: 4 },
      { entityId: 'lm', fragmentId: 'ground', u: 7, v: 1, baseZ: 0, heightEnvelope: 2 },
    ],
  });
  const binding = prepareScene(snapshot, world, 'direct', {});
  const index = buildTargetIndex(snapshot, binding.targets);

  const iso = createViewportCamera({
    mode: 'isometric',
    centerU: 4,
    centerV: 2,
    zoom: 64,
    widthCss: 800,
    heightCss: 600,
  });
  const small = resolvePresentedTarget(binding, index, undefined, iso, 'full', 'small');
  expect(small).toMatchObject({
    kind: 'node',
    id: 'small',
    containerId: 'root',
    representation: 'exact',
    bounds: { minU: 1, minV: 1, minZ: 0, maxU: 2, maxV: 2, maxHeightZ: 1 },
    anchor: { u: 1.5, v: 1.5 },
  });
  expect(small!.anchor.z).toBeCloseTo(0.36, 5);
  expect(Object.isFrozen(small)).toBe(true);
  expect(Object.isFrozen(small!.bounds)).toBe(true);
  expect(Object.isFrozen(small!.anchor)).toBe(true);

  const tall = resolvePresentedTarget(binding, index, undefined, iso, 'full', 'tall');
  expect(tall!.anchor.z).toBeGreaterThan(5);
  const lm = resolvePresentedTarget(binding, index, undefined, iso, 'full', 'lm');
  expect(lm).toMatchObject({ kind: 'landmark', id: 'lm', representation: 'exact' });

  // Isometric queryPresentedObjectsInRect exercises trySnapshotRow's vertical-envelope pre-cull:
  // tight rect around tall's elevated roof hits 'tall' even when ground y > bottom; rects strictly
  // below roof or strictly above yEnvTop return [].
  const tallRoof = iso.project(tall!.anchor.u, tall!.anchor.v, tall!.anchor.z, { x: 0, y: 0 });
  const tallGround = iso.project(tall!.anchor.u, tall!.anchor.v, 2, { x: 0, y: 0 });
  const tallEnvTop = iso.project(tall!.anchor.u, tall!.anchor.v, 6, { x: 0, y: 0 });
  expect(tallGround.y).toBeGreaterThan(tallRoof.y + 4);
  expect(
    queryPresentedObjectsInRect(
      binding,
      index,
      undefined,
      iso,
      'full',
      { x: tallRoof.x - 4, y: tallRoof.y - 4, width: 8, height: 8 },
      () => false,
    ).map((o) => o.id),
  ).toEqual(['tall']);
  expect(
    queryPresentedObjectsInRect(
      binding,
      index,
      undefined,
      iso,
      'full',
      { x: tallRoof.x - 4, y: tallRoof.y + 2, width: 8, height: tallGround.y - tallRoof.y },
      () => false,
    ),
  ).toEqual([]);
  expect(
    queryPresentedObjectsInRect(
      binding,
      index,
      undefined,
      iso,
      'full',
      { x: tallRoof.x - 4, y: Math.max(0, tallEnvTop.y - 20), width: 8, height: 10 },
      () => false,
    ),
  ).toEqual([]);

  // Inclusive boundary precision check: baseZ > 0 with heightEnvelope === 0 must never be falsely
  // culled by IEEE-754 cancellation when rect top or bottom equals the projected anchor y.
  const flatElevatedSnap = packScene({
    origin: { u: 0, v: 0 },
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'f0',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: 0,
        v: 0,
        spanU: 120,
        spanV: 120,
      },
    ],
    nodes: [
      { id: 'flatA', containerId: 'root', footprint: [1, 1] },
      { id: 'flatB', containerId: 'root', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
    routes: [],
    corridors: [],
    placements: [
      { entityId: 'flatA', fragmentId: 'f0', u: 80, v: 85, baseZ: 1.5, heightEnvelope: 0 },
      { entityId: 'flatB', fragmentId: 'f0', u: 93, v: 93, baseZ: 1.5, heightEnvelope: 0 },
    ],
  });
  const flatBinding = prepareScene(flatElevatedSnap, world, 'flat-iso', {});
  const flatIndex = buildTargetIndex(flatElevatedSnap, flatBinding.targets);
  const flatCam = createViewportCamera({
    mode: 'isometric',
    centerU: 100,
    centerV: 100,
    zoom: 30,
    widthCss: 800,
    heightCss: 600,
  });
  const flatA = resolvePresentedTarget(
    flatBinding,
    flatIndex,
    undefined,
    flatCam,
    'full',
    'flatA',
  )!;
  const flatB = resolvePresentedTarget(
    flatBinding,
    flatIndex,
    undefined,
    flatCam,
    'full',
    'flatB',
  )!;
  const ptA = flatCam.project(flatA.anchor.u, flatA.anchor.v, flatA.anchor.z, { x: 0, y: 0 });
  const ptB = flatCam.project(flatB.anchor.u, flatB.anchor.v, flatB.anchor.z, { x: 0, y: 0 });
  expect(
    queryPresentedObjectsInRect(
      flatBinding,
      flatIndex,
      undefined,
      flatCam,
      'full',
      { x: ptA.x - 10, y: ptA.y, width: 20, height: 20 },
      () => false,
    ).map((o) => o.id),
  ).toEqual(['flatA']);
  expect(
    queryPresentedObjectsInRect(
      flatBinding,
      flatIndex,
      undefined,
      flatCam,
      'full',
      { x: ptB.x - 10, y: 0, width: 20, height: ptB.y },
      () => false,
    ).map((o) => o.id),
  ).toEqual(['flatB']);

  const containers = collectPresentedContainers(index, undefined, iso);
  expect(containers).toHaveLength(1);
  expect(containers[0]).toMatchObject({
    kind: 'container',
    id: 'root',
    parentId: null,
    state: 'open',
    bounds: { minZ: 0, maxHeightZ: 0 },
    anchor: { z: 0 },
  });
  expect(Object.isFrozen(containers)).toBe(true);

  const plan = createViewportCamera({
    mode: 'plan',
    centerU: 4,
    centerV: 2,
    zoom: 32,
    widthCss: 800,
    heightCss: 600,
  });
  const smallPlan = resolvePresentedTarget(binding, index, undefined, plan, 'full', 'small');
  expect(smallPlan!.anchor.z).toBe(0);

  // Exclude objects whose projected anchor is covered by a preview clip.
  const smallScreen = plan.project(1.5, 1.5, 0, { x: 0, y: 0 });
  const visible = queryPresentedObjectsInRect(
    binding,
    index,
    undefined,
    plan,
    'full',
    { x: 0, y: 0, width: 800, height: 600 },
    (x, y) => Math.hypot(x - smallScreen.x, y - smallScreen.y) < 5,
  );
  expect(visible.map((o) => o.id)).toEqual(['lm', 'tall']);
  expect(Object.isFrozen(visible)).toBe(true);

  // Empty clipped rect returns frozen empty list.
  expect(
    queryPresentedObjectsInRect(
      binding,
      index,
      undefined,
      plan,
      'full',
      { x: 900, y: 0, width: 50, height: 50 },
      () => false,
    ),
  ).toEqual([]);

  // Overflowing subCamera centerU falls back cleanly to the presented camera.
  const huge = {
    mode: 'plan' as const,
    centerU: Number.MAX_VALUE,
    centerV: 0,
    zoom: 1 / 256,
    widthCss: 800,
    heightCss: 600,
  };
  expect(
    queryPresentedObjectsInRect(
      binding,
      index,
      undefined,
      huge,
      'full',
      { x: 500, y: 0, width: 300, height: 300 },
      () => false,
    ),
  ).toEqual([]);
});

test('PlanDiagram reads targets cleanly without calling objectById', () => {
  const diagram = checkDiagram({
    kind: 'diagram',
    geometryRevision: 1,
    containerId: 'sheet',
    steps: [
      {
        id: 's1',
        shape: 'rectangle',
        text: 'Start',
        u: 2,
        v: 2,
        footprint: [4, 2],
        ports: [{ id: 'out', side: 'uMax', u: 4, v: 1, z: 0 }],
      },
      {
        id: 's2',
        shape: 'rectangle',
        text: 'End',
        u: 10,
        v: 2,
        footprint: [4, 2],
        ports: [{ id: 'in', side: 'uMin', u: 0, v: 1, z: 0 }],
      },
    ],
    segments: [{ id: 'seg1', from: { u: 6, v: 3 }, to: { u: 10, v: 3 } }],
    connections: [
      {
        id: 'c1',
        source: { entityId: 's1', portId: 'out' },
        target: { entityId: 's2', portId: 'in' },
        directed: true,
        segments: ['seg1'],
      },
    ],
  });
  const snapshot = packDiagram(diagram);
  const binding = prepareExplicit(
    snapshot,
    world,
    'diag',
    { budget: undefined, accents: new Map(), enabled: false, placement: undefined },
    undefined,
    diagram,
  );
  expect(binding.objectById('s1')).toBeUndefined();
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 8,
    centerV: 4,
    zoom: 20,
    widthCss: 800,
    heightCss: 600,
  });
  const s1 = resolvePresentedTarget(binding, index, undefined, camera, 'full', 's1');
  expect(s1).toMatchObject({
    kind: 'node',
    id: 's1',
    containerId: 'sheet',
    representation: 'exact',
    anchor: { u: 4, v: 3, z: 0 },
  });
  expect(collectPresentedContainers(index, undefined, camera).map((c) => c.id)).toEqual(['sheet']);
  expect(
    queryPresentedObjectsInRect(
      binding,
      index,
      undefined,
      camera,
      'full',
      { x: 0, y: 0, width: 800, height: 600 },
      () => false,
    ).map((o) => o.id),
  ).toEqual(['s1', 's2']);
});

test('OverviewBinding (peak.rank > 0) and ProgressiveSceneBinding expose peak vs exact representations', () => {
  const graph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'c1', parentId: 'root' },
    ],
    nodes: [
      { id: 'low', containerId: 'c1', heightEnvelope: 1, attributes: { metric: 0 } },
      { id: 'peak', containerId: 'c1', heightEnvelope: 4, attributes: { metric: 1 } },
    ],
    landmarks: [],
    edges: [],
  };
  const deliveries = [...produceGraph(graph, {}, getHeightSpec(world))].filter(
    (step): step is VerifiedGraphDelivery => step !== undefined,
  );
  const overviewDelivery = deliveries.find((d) => d.phase === 'overview')!;
  const completeDelivery = deliveries.find((d) => d.phase === 'complete')!;
  expect(overviewDelivery.root.peak!.id).toBe('peak');
  expect(overviewDelivery.root.peak!.rank).toBeGreaterThan(0);

  const overviewBinding = drain(
    prepareGraphScene(
      overviewDelivery,
      world,
      'ov',
      undefined,
      { maxInstances: 4096 },
      noopBackend,
    ),
  );
  const overviewIndex = buildOverviewTargets(overviewDelivery);
  const iso = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  iso.fitBounds(overviewBinding.bounds, { durationMs: 0 });
  const ovView = createRegionView(overviewIndex, overviewBinding.overview).prepare(iso, {
    active: [0],
    level: Uint8Array.of(SUMMARY),
    requiredInstances: null,
  });
  const ovPeak = resolvePresentedTarget(
    overviewBinding,
    overviewIndex,
    ovView,
    iso,
    'coarse',
    'peak',
  );
  expect(ovPeak).toMatchObject({
    kind: 'node',
    id: 'peak',
    representation: 'peak',
    anchor: { z: overviewDelivery.root.peak!.height },
  });
  expect(
    queryPresentedObjectsInRect(
      overviewBinding,
      overviewIndex,
      ovView,
      iso,
      'coarse',
      { x: 0, y: 0, width: 800, height: 600 },
      () => false,
    ).map((o) => [o.id, o.representation]),
  ).toEqual([['peak', 'peak']]);

  const completeIndex = buildTargetIndex(completeDelivery.snapshot);
  const graphTargets = buildGraphTargets(completeDelivery.snapshot, completeIndex);
  const completeBinding = drain(
    prepareGraphScene(
      completeDelivery,
      world,
      'gr',
      undefined,
      { maxInstances: 4096 },
      noopBackend,
      undefined,
      'isometric',
      completeIndex,
    ),
  );
  const { regions } = completeBinding.overview.model;
  const level = Uint8Array.from(regions, (r) => (r.children.length ? OPEN : FULL));
  const grView = createRegionView(graphTargets, completeBinding.overview).prepare(iso, {
    active: regions.map((_, i) => i),
    level,
    requiredInstances: null,
  });
  const lowExact = resolvePresentedTarget(
    completeBinding,
    graphTargets,
    grView,
    iso,
    'coarse',
    'low',
  );
  expect(lowExact).toMatchObject({ kind: 'node', id: 'low', representation: 'exact' });
  expect(lowExact!.anchor.z).toBeCloseTo(0.36, 5);
});

test('PyramidBinding handles unloaded empty parent as summary, empty leaf as open, and terminal-root SUMMARY as peak', () => {
  const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
  const version = { source: 's', view: 'v', data: '1', access: 'all', layout: '1' };
  const graph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'empty-parent', parentId: 'root' },
      { id: 'empty-child', parentId: 'empty-parent' },
      { id: 'empty-leaf', parentId: 'root' },
      { id: 'filled', parentId: 'root' },
    ],
    nodes: [
      { id: 'n0', containerId: 'filled', heightEnvelope: 1, attributes: { metric: 0 } },
      { id: 'n1', containerId: 'filled', heightEnvelope: 4, attributes: { metric: 1 } },
    ],
    landmarks: [],
    edges: [],
  };
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, (partRef, data) => {
    buffers.set(partRef.partId, data);
  });
  const rootPart = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const binding = preparePyramidScene(rootPart, world, 'pyr', { maxInstances: 32_000 });
  const index = buildPyramidTargetIndex(binding.snapshot);
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds, { durationMs: 0 });
  const { regions } = binding.snapshot.model;
  const views = createRegionView(index, binding.overview);

  // Root open, children at SUMMARY (none of the child packets are loaded).
  const level = Uint8Array.from(regions, (r) => (r.parent < 0 ? OPEN : SUMMARY));
  const summaryView = views.prepare(camera, {
    active: regions.map((_, i) => i),
    level,
    requiredInstances: null,
  });
  const containers = collectPresentedContainers(index, summaryView, camera);
  const states = new Map(containers.map((c) => [c.id, c.state]));
  expect(states.get('root')).toBe('open');
  expect(states.get('empty-parent')).toBe('summary');
  expect(states.get('empty-leaf')).toBe('open');
  expect(states.get('filled')).toBe('summary');
  expect(resolvePresentedTarget(binding, index, summaryView, camera, 'coarse', 'n1')).toMatchObject(
    { kind: 'node', id: 'n1', representation: 'peak' },
  );
  // Unloaded non-peak node is null.
  expect(resolvePresentedTarget(binding, index, summaryView, camera, 'coarse', 'n0')).toBeNull();

  // Terminal-root SUMMARY (only 1 part, root at SUMMARY) still reports peak representation.
  const singleGraph = {
    containers: [{ id: 'only', parentId: null }],
    nodes: [{ id: 'solo', containerId: 'only', heightEnvelope: 1, attributes: { metric: 0 } }],
    landmarks: [],
    edges: [],
  };
  const singleBufs = new Map<number, ArrayBuffer>();
  const singleRef = buildLayoutPyramid(singleGraph, { limits, version }, (r, data) => {
    singleBufs.set(r.partId, data);
  });
  const singlePart = openPyramidPart(
    singleBufs.get(singleRef.partId)!,
    { kind: 'root', ref: singleRef },
    limits,
  );
  const singleBinding = preparePyramidScene(singlePart, world, 'solo', { maxInstances: 32_000 });
  const singleIndex = buildPyramidTargetIndex(singleBinding.snapshot);
  const singleView = createRegionView(singleIndex, singleBinding.overview).prepare(camera, {
    active: [0],
    level: Uint8Array.of(SUMMARY),
    requiredInstances: null,
  });
  expect(
    resolvePresentedTarget(singleBinding, singleIndex, singleView, camera, 'coarse', 'solo'),
  ).toMatchObject({
    kind: 'node',
    id: 'solo',
    representation: 'peak',
  });
  const coarseView = createRegionView(singleIndex, singleBinding.overview).prepare(camera, {
    active: [0],
    level: Uint8Array.of(COARSE),
    requiredInstances: null,
  });
  const exactSolo = resolvePresentedTarget(
    singleBinding,
    singleIndex,
    coarseView,
    camera,
    'coarse',
    'solo',
  );
  expect(exactSolo).toMatchObject({ kind: 'node', id: 'solo', representation: 'exact' });
  expect(exactSolo!.anchor.z).toBeCloseTo(0.36, 5);
});

test('LOD SceneSnapshot distinguishes summary vs open containers and peak vs exact objects', () => {
  const placed = layoutGraph(summaryGraph());
  const snapshot = packScene(placed);
  const binding = prepareScene(snapshot, world, 'lod', { lod: { maxInstances: 8192 } });
  const index = buildTargetIndex(binding.snapshot, binding.targets);
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  camera.fitBounds(binding.bounds!, { durationMs: 0 });
  const { regions } = binding.overview!.model;
  const views = createRegionView(index, binding.overview!);
  const summaryLevel = new Uint8Array(regions.length);
  summaryLevel[0] = SUMMARY;
  const vSummary = views.prepare(camera, {
    active: [0],
    level: summaryLevel,
    requiredInstances: null,
  });
  expect(collectPresentedContainers(index, vSummary, camera)).toMatchObject([
    { id: 'R', state: 'summary' },
  ]);
  const peakId = regions[0]!.peak!.id;
  expect(resolvePresentedTarget(binding, index, vSummary, camera, 'coarse', peakId)).toMatchObject({
    id: peakId,
    representation: 'peak',
  });
});

test('queryPresentedObjectsInRect preserves matches under Float64 subCenter rounding at large Floating Origins', () => {
  const originU = 2 ** 52;
  // Construct a PlacedScene directly at origin { u: 2**52, v: 0 } so region.bounds.minU ===
  // target.anchor.u === 2**52 + 2 (under IEEE-754 ties-to-even). Mutating queryMarginCss back to 1
  // would yield halfX = 0.527 < 1.0 and falsely cull the region.
  const snapshot = packScene({
    origin: { u: originU, v: 0 },
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'f0',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: originU + 2,
        v: 0,
        spanU: 1,
        spanV: 1,
      },
    ],
    nodes: [{ id: 'far-node', containerId: 'root', footprint: [1, 1], attributes: { metric: 1 } }],
    landmarks: [],
    edges: [],
    routes: [],
    corridors: [],
    placements: [
      { entityId: 'far-node', fragmentId: 'f0', u: originU + 2, v: 0, baseZ: 0, heightEnvelope: 1 },
    ],
  });
  expect(snapshot.origin.u).toBe(originU);

  const directBinding = prepareScene(snapshot, world, 'far-direct');
  const directIndex = buildTargetIndex(directBinding.snapshot, directBinding.targets);
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: originU,
    centerV: 0.5,
    zoom: 128,
    widthCss: 1000,
    heightCss: 600,
  });
  const target = resolvePresentedTarget(
    directBinding,
    directIndex,
    undefined,
    camera,
    'full',
    'far-node',
  )!;
  expect(target.kind).toBe('node');
  expect(target.anchor.u).toBeGreaterThanOrEqual(originU);

  const pt = camera.project(target.anchor.u, target.anchor.v, 0, { x: 0, y: 0 });
  const rect = { x: pt.x - 132, y: pt.y - 10, width: 133, height: 20 };
  const dx = ((rect.x + rect.x + rect.width) / 2 - camera.widthCss / 2) / camera.zoom;
  const subCenterU = camera.centerU + dx;
  const errU = Math.abs(subCenterU - camera.centerU - dx);
  expect(errU).toBeGreaterThan(0.4);

  const directHits = queryPresentedObjectsInRect(
    directBinding,
    directIndex,
    undefined,
    camera,
    'full',
    rect,
    () => false,
  );
  expect(directHits.map((o) => o.id)).toEqual(['far-node']);

  // Also verify LOD region culling handles the exact same Float64 rounding margin.
  const lodBinding = prepareScene(snapshot, world, 'far-lod', { lod: { maxInstances: 4096 } });
  const lodIndex = buildTargetIndex(lodBinding.snapshot, lodBinding.targets);
  const lodViews = createRegionView(lodIndex, lodBinding.overview!);
  const lodView = lodViews.prepare(camera, {
    active: [0],
    level: Uint8Array.of(COARSE),
    requiredInstances: null,
  });
  const lodHits = queryPresentedObjectsInRect(
    lodBinding,
    lodIndex,
    lodView,
    camera,
    'coarse',
    rect,
    () => false,
  );
  expect(lodHits.map((o) => o.id)).toEqual(['far-node']);
});
