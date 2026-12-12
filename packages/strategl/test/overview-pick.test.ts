import { expect, it, vi } from 'vitest';
import { pick, pickOverview, pickScene, type PressGeometry } from '../src/interaction/pick.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { layoutGraph } from '../src/layout/layout-graph.js';
import {
  buildOverviewIndex,
  buildOverviewIndexSteps,
  validateOverviewIndex,
  validateOverviewIndexSteps,
} from '../src/layout/overview-index.js';
import { packScene } from '../src/layout/pack.js';
import { buildSpatialIndex } from '../src/layout/spatial-index.js';
import { buildSummaries } from '../src/layout/summary.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createSelector } from '../src/runtime/selector.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { AssemblySilhouette } from '../src/world/types.js';
import { regionShape, summaryGraph } from './summary-fixture.js';

function selection(level: Uint8Array) {
  const active = Array.from(level.keys()).filter((i) => level[i] !== HIDDEN);
  return { level, active, requiredInstances: null };
}

function setup(width = 0) {
  const containers = [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'child', parentId: 'A' },
    { id: 'B', parentId: 'R' },
  ];
  const fragment = (index: number, u: number, spanU: number) => ({
    logicalContainerId: containers[index]!.id,
    fragmentId: 'p:' + containers[index]!.id,
    role: 'primary' as const,
    spatialHostId: containers[index]!.parentId ?? 'R',
    u,
    v: index,
    spanU,
    spanV: 24 - 2 * index,
  });
  const place = (entityId: string, u: number, heightEnvelope: number, owner = 'child') => ({
    entityId,
    fragmentId: 'p:' + owner,
    u,
    v: 3,
    baseZ: 0,
    heightEnvelope,
  });
  const distant = Array.from({ length: width }, (_, i) => 'far' + i);
  const snapshot = packScene({
    origin: { u: 0, v: 0 },
    containers,
    fragments: [
      fragment(0, 0, 64 + 8 * width),
      fragment(1, 12, 24),
      fragment(2, 13, 16),
      fragment(3, 40, 16 + 8 * width),
    ],
    nodes: [
      { id: 'low', containerId: 'child', footprint: [2, 1] },
      { id: 'high', containerId: 'child' },
      { id: 'other', containerId: 'B' },
      ...distant.map((id) => ({ id, containerId: 'B' })),
    ],
    landmarks: [{ id: 'tower', containerId: 'child', kind: 'marker', footprint: [3, 2] }],
    placements: [
      place('low', 14, 1),
      place('high', 19, 3),
      place('tower', 16, 4),
      place('other', 42, 0, 'B'),
      ...distant.map((id, i) => place(id, 50 + 8 * i, 0, 'B')),
    ],
    corridors: [],
    edges: [],
    routes: [],
  });
  const index = buildSpatialIndex(snapshot);
  const world = compileWorldPack(Prisms);
  const scene = { snapshot, index, world };
  const model = buildSummaries(
    snapshot,
    ({ chunk, kind, row }) => snapshot.chunks[chunk]![kind].heightEnvelope[row]!,
  );
  const { regions, regionByFragment } = model;
  const { geometryRevision } = snapshot;
  const silhouettes = regions.map(({ peak }): AssemblySilhouette =>
    peak!.height
      ? {
          type: 'boxes',
          boxes: [{ min: [0, 0, 0], max: [peak!.spanU, peak!.spanV, peak!.height] }],
        }
      : { type: 'rectangle', footprint: [1, 1] },
  );
  const level = new Uint8Array(regions.length);
  const a = regionByFragment[1]!;
  const child = regionByFragment[2]!;
  level[model.root] = OPEN;
  level[a] = SUMMARY;
  level[regionByFragment[3]!] = SUMMARY;
  const overview = {
    model,
    index: buildOverviewIndex(regions, geometryRevision),
    silhouettes,
  };
  const presentation = createRegionView(buildTargetIndex(snapshot), overview);
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 26,
    centerV: 4,
    widthCss: 960,
    heightCss: 600,
    zoom: 16,
  });
  const at = (u: number, v: number, z = 0) => {
    const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
    return { xCss: x, yCss: y };
  };
  const hit = (u: number, v: number, z = 0, needsHit?: (id: string | null) => boolean) => {
    const { xCss, yCss } = at(u, v, z);
    const view = presentation.prepare(camera, selection(level));
    return pickScene(scene, camera, xCss, yCss, 'full', needsHit, view);
  };
  return { scene, overview, level, a, child, camera, at, hit, silhouettes };
}

it('pauses inside a single wide region during both overview build and validation', () => {
  const { overview } = setup();
  const root = overview.model.regions[0]!;
  const cell = root.cells.find((entry) => entry.count > 0)!;
  let reads = 0;
  const watched = {
    ...cell,
    get bounds() {
      reads++;
      return cell.bounds;
    },
  };
  const cells = Array.from({ length: 8193 }, () => watched);
  const regions = [{ ...root, cells }];
  const build = buildOverviewIndexSteps(regions, 0);
  let result = build.next();
  let copying = false;
  let packing = false;
  while (!result.done) {
    copying ||= reads > 0 && reads < cells.length;
    packing ||= reads === cells.length;
    result = build.next();
  }
  expect(copying && packing).toBe(true);
  expect(result.value.refs.length).toBe((cells.length + 1) * 2);

  reads = 0;
  const check = validateOverviewIndexSteps(result.value, regions, 0);
  let matching = false;
  while (!check.next().done) {
    matching ||= reads > 0 && reads < cells.length;
  }
  expect(matching).toBe(true);
  expect(reads).toBe(cells.length);
});

it('filters hidden leaves and fragments before choosing the winner on shared pages and edges', () => {
  const { scene, level, a, child, camera, at, hit } = setup();
  const region = { kind: 'container', id: 'A', fragmentId: 'p:A', fragmentIndex: 1 };
  const peak = {
    kind: 'landmark',
    id: 'tower',
    containerId: 'child',
    fragmentId: 'p:child',
    landmarkKind: 'marker',
    address: { kind: 'landmarks', row: 0 },
  };
  expect(pick({ ...scene, camera, ...at(16, 3.25) })).toMatchObject({ id: 'low' });
  expect(hit(16, 3.25)).toMatchObject(peak);
  expect(hit(17, 4)).toMatchObject(peak);
  expect(hit(15, 3.5)).toMatchObject(region);
  expect(hit(15, 8)).toMatchObject(region);
  expect(hit(38, 4)).toMatchObject({ kind: 'container', id: 'R' });
  expect(hit(42.5, 3.5)).toMatchObject({ kind: 'node', id: 'other' });
  const needsHit = vi.fn(() => false);
  expect(hit(15, 3.5, 0, needsHit)).toBeNull();
  expect(needsHit).toHaveBeenLastCalledWith('A');
  expect(hit(16, 3.25, 0, needsHit)).toBeNull();
  expect(needsHit).toHaveBeenLastCalledWith('tower');
  level[a] = OPEN;
  level[child] = SUMMARY;
  expect(hit(17, 4)).toMatchObject(peak);
  expect(hit(15, 3.5)).toMatchObject({ kind: 'container', id: 'child' });
  level[child] = COARSE;
  expect(hit(16, 3.25)).toMatchObject({ id: 'low' });
  const chunk = scene.snapshot.chunks.findIndex((entry) => entry.landmarks.entityIndex.includes(0));
  expect(chunk).toBeGreaterThan(0);
  expect(hit(17, 4)).toMatchObject({
    ...peak,
    address: { kind: 'landmarks', row: 0, chunk },
  });
  expect(hit(15, 8)).toMatchObject({ id: 'child' });
  expect(hit(42.5, 3.5)).toMatchObject({ id: 'other' });
});

it('skips closed detail trees and rejects clipped rows beside an active row', () => {
  const { scene, overview, level, a, child, camera, at } = setup();
  const index = buildTargetIndex(scene.snapshot);
  const presentation = createRegionView(index, overview);
  const closed = presentation.prepare(camera, selection(level));
  const ownerAt = vi.spyOn(closed, 'ownerAt');
  const low = at(15, 3.5);
  expect(pickScene(scene, camera, low.xCss, low.yCss, 'full', undefined, closed)).toMatchObject({
    id: 'A',
  });
  expect(ownerAt).not.toHaveBeenCalledWith(0);

  level[a] = OPEN;
  level[child] = FULL;
  level[overview.model.regionByFragment[3]!] = HIDDEN;
  camera.flyTo({ centerU: 17, centerV: 4, zoom: 32 }, 0);
  camera.resize(32, 32);
  const clipped = presentation.prepare(camera, selection(level), closed);
  const high = at(19.5, 3.5);
  expect(clipped.targets.visible('tower')).toBe(true);
  expect(clipped.targets.visible('high')).toBe(false);
  expect(pick({ ...scene, camera, ...high })).toMatchObject({ id: 'high' });
  expect(pickScene(scene, camera, high.xCss, high.yCss, 'full', undefined, clipped)).toMatchObject({
    id: 'child',
  });
});

it('prunes hidden descendants for both peak and ground rays through 10,000 coincident frames', () => {
  const count = 10_000;
  const layout = layoutGraph({
    containers: Array.from({ length: count }, (_, i) => ({
      id: String(i),
      parentId: i ? String(i - 1) : null,
    })),
    nodes: [{ id: 'deep', containerId: String(count - 1) }],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(layout.scene);
  const scene = { snapshot, index: buildSpatialIndex(snapshot), world: compileWorldPack(Prisms) };
  const model = buildSummaries(snapshot, () => 0);
  const targets = buildTargetIndex(snapshot);
  const presentation = createRegionView(targets, {
    model,
    index: buildOverviewIndex(model.regions, snapshot.geometryRevision),
    silhouettes: new Array<AssemblySilhouette>(count).fill({
      type: 'rectangle',
      footprint: [1, 1],
    }),
  });
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 1.5,
    centerV: 1.5,
    widthCss: 64,
    heightCss: 64,
    zoom: 1,
  });
  const choice = createSelector(targets, model).select(
    camera,
    100,
    { id: null, revision: 0 },
    { cost: () => 1 },
  );
  expect(choice.active).toEqual([0]);
  const root = presentation.prepare(camera, choice);
  const level = new Uint8Array(count);
  level.fill(OPEN, 0, 11);
  level[11] = SUMMARY;
  const opened = selection(level);
  // The selector's acceptance order need not match preorder at hover time.
  opened.active.reverse();
  const partial = presentation.prepare(camera, opened, root);
  expect(partial.partRanges).toBe(root.partRanges);

  for (const [view, ground] of [
    [root, '0'],
    [partial, '11'],
  ] as const) {
    let reads = 0;
    const observed = {
      ...view,
      level: new Proxy(view.level, {
        get(target, key) {
          reads++;
          return Reflect.get(target, key, target) as unknown;
        },
      }),
    };
    for (const mode of ['plan', 'isometric'] as const) {
      camera.setViewMode(mode);
      for (const [u, id] of [
        [1.5, 'deep'],
        [2.5, ground],
      ] as const) {
        reads = 0;
        const { x, y } = camera.project(u, 1.5, 0, { x: 0, y: 0 });
        expect(pickScene(scene, camera, x, y, 'full', undefined, observed)).toMatchObject({ id });
        expect(reads).toBeLessThan(64);
      }
    }
  }
});

it('uses the block mean beyond a low envelope, sides outside the footprint and exact peak depth', () => {
  const { hit, camera } = setup();
  camera.setViewMode('isometric');
  // The peak starts in a different chunk. The hidden support under it is omitted.
  for (const [u, v, z] of [
    [14.5, 3.75, 2],
    [14.5, 4, 1.75],
  ] as const) {
    const result = hit(u, v, z);
    expect(result).toMatchObject({ kind: 'container', id: 'A' });
    expect(result!.worldPoint.u).toBeCloseTo(u);
    expect(result!.worldPoint.v).toBeCloseTo(v);
    expect(result!.worldPoint.z).toBeCloseTo(z);
  }
  expect(hit(17, 4, 4)).toMatchObject({ kind: 'landmark', id: 'tower', face: 'top' });
  expect(hit(15, 8)).toMatchObject({ kind: 'container', id: 'A', worldPoint: { z: 0 } });
});

it('omits the promoted support in isometric view and reuses the index after a peak change', () => {
  const { hit, camera, overview, a, silhouettes, scene } = setup();
  const { index, model } = overview;
  camera.setViewMode('isometric');
  // Through the empty part of the footprint a ray must reach the ground.
  silhouettes[a] = { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [0.5, 0.5, 4] }] };
  expect(hit(18.5, 4.5, 2)).toMatchObject({ id: 'A', worldPoint: { z: 0 } });
  model.preparePatch('tower', 0)!.commit();
  silhouettes[a] = { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [1, 1, 3] }] };
  validateOverviewIndex(index, model.regions, scene.snapshot.geometryRevision);
  expect(hit(18.5, 4.5, 0.5)).toMatchObject({ id: 'A', worldPoint: { z: 0.5 } });
  expect(hit(19.5, 3.5, 3)).toMatchObject({ id: 'high', face: 'top' });
  camera.setViewMode('plan');
  expect(hit(17, 4)).toMatchObject({ id: 'A' });
  expect(hit(19.5, 3.5)).toMatchObject({ id: 'high' });
});

it('queries transferred runs and a multi-level overview tree without a resident snapshot', () => {
  const { scene, overview, level, camera, at } = setup(80);
  const closed = (_: unknown, i: number) => level[i] === SUMMARY;
  const regions = overview.model.regions.filter(closed).map(regionShape);
  const silhouettes = overview.silhouettes.filter(closed);
  const { geometryRevision } = scene.snapshot;
  const ground = scene.snapshot.fragments.filter((f) => f.logicalContainerId !== 'child');
  const index = buildOverviewIndex(regions, geometryRevision, ground);
  const transfer = [
    ...new Set([index.boxes.buffer, ...regions.flatMap((r) => r.cells.map((c) => c.runs.buffer))]),
  ];
  const query = structuredClone(
    { ground, index, geometryRevision, regions, silhouettes },
    { transfer },
  );
  expect(transfer.every((buffer) => buffer.byteLength === 0)).toBe(true);
  expect(() => validateOverviewIndex(index, regions, geometryRevision, ground)).toThrow();
  validateOverviewIndex(query.index, query.regions, geometryRevision, ground);
  const visits = { regions: 0, cells: 0 };
  const hit = (u: number, v: number, z = 0) => {
    const { xCss, yCss } = at(u, v, z);
    return pickOverview(query, camera, xCss, yCss, visits);
  };
  expect(hit(15, 3.5)).toMatchObject({ kind: 'container', id: 'A' });
  expect(visits).toEqual({ regions: 1, cells: 1 });
  expect(hit(17, 4)).toMatchObject({ kind: 'landmark', id: 'tower', containerId: 'child' });
  expect(hit(17, 4)).not.toHaveProperty('address');
  expect(hit(38, 4)).toMatchObject({ id: 'R' });
  expect(hit(50 + 8 * 79 + 0.5, 3.5)).toMatchObject({ id: 'B' });
  expect(hit(-5, 10)).toMatchObject({ kind: 'background' });
  expect(visits.cells).toBeLessThan(8);
  camera.setViewMode('isometric');
  expect(hit(17, 4, 4)).toMatchObject({ id: 'tower', face: 'top' });
  expect(hit(14.5, 4, 1.75)).toMatchObject({ kind: 'container', id: 'A' });
  expect(() =>
    validateOverviewIndex(query.index, query.regions, geometryRevision + 1, ground),
  ).toThrow();
  expect(() =>
    validateOverviewIndex(query.index, [...query.regions].reverse(), geometryRevision, ground),
  ).toThrow();
  query.index.refs[0] = 2;
  expect(() =>
    validateOverviewIndex(query.index, query.regions, geometryRevision, ground),
  ).toThrow();
});

it('breaks exact ties by the submission order of each view, including promoted rows', () => {
  const snapshot = packScene({
    origin: { u: 0, v: 0 },
    containers: [
      { id: 'P', parentId: null },
      { id: 'L', parentId: 'P' },
      { id: 'R', parentId: 'P' },
    ],
    fragments: ['P', 'R', 'L'].map((id) => ({
      logicalContainerId: id,
      fragmentId: 'p:' + id,
      role: 'primary',
      spatialHostId: 'P',
      u: id === 'R' ? 8 : 0,
      v: 0,
      spanU: id === 'P' ? 16 : 8,
      spanV: 4,
    })),
    nodes: [{ id: 'right', containerId: 'R' }],
    landmarks: [{ id: 'left', containerId: 'L', kind: 'marker', footprint: [3, 2] }],
    placements: [
      { entityId: 'right', fragmentId: 'p:R', u: 8, v: 1, baseZ: 0, heightEnvelope: 0 },
      { entityId: 'left', fragmentId: 'p:L', u: 5, v: 1, baseZ: 0, heightEnvelope: 0 },
    ],
    edges: [],
    corridors: [],
    routes: [],
  });
  const scene = prepareScene(snapshot, compileWorldPack(Prisms), 'ties', undefined, {
    maxInstances: 100,
  });
  const overview = scene.overview!;
  const presentation = createRegionView(buildTargetIndex(snapshot), overview);
  const camera = createViewportCamera({ widthCss: 600, heightCss: 400, centerU: 8, centerV: 1.5 });
  // Both objects share a chunk. A node precedes a landmark in the source,
  // while the left region submits first in isometric view.
  for (const [left, right] of [
    [SUMMARY, COARSE],
    [COARSE, SUMMARY],
    [FULL, FULL],
    [SUMMARY, SUMMARY],
  ] as const) {
    const level = Uint8Array.of(OPEN, left, right);
    for (const mode of ['plan', 'isometric'] as const) {
      camera.setViewMode(mode);
      const view = presentation.prepare(camera, selection(level));
      expect(pickScene(scene, camera, 300, 200, 'full', undefined, view)).toMatchObject({
        id: mode === 'plan' ? 'right' : 'left',
      });
      // The last ground in spatial order wins despite reversed fragment indices.
      const { x, y } = camera.project(8, 3.5, 0, { x: 0, y: 0 });
      expect(pickScene(scene, camera, x, y, 'full', undefined, view)).toMatchObject({
        kind: 'container',
        id: 'R',
      });
    }
  }
});

it('uses independent shells, assemblies and summary supports within one logical leaf', () => {
  const { scene } = layoutGraph({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 257 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: 1,
    })),
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene({ ...scene, origin: { u: 8, v: 8 } });
  const binding = prepareScene(snapshot, compileWorldPack(Prisms), 'parts', undefined, {
    maxInstances: 5000,
  });
  const overview = binding.overview!;
  const { regions } = overview.model;
  const level = new Uint8Array(regions.length).fill(OPEN);
  const groups = regions.flatMap((r, i) => {
    if (!r.rows.length) {
      return [];
    }
    level[i] = SUMMARY;
    return r.rows.length >= 2 ? [i] : [];
  });
  expect(groups.length).toBeGreaterThanOrEqual(3);
  level[groups[0]!] = COARSE;
  level[groups[1]!] = FULL;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 1024,
    heightCss: 1024,
    centerU: 16,
    centerV: 16,
    zoom: 24,
  });
  const view = createRegionView(buildTargetIndex(snapshot), overview).prepare(
    camera,
    selection(level),
  );
  expect(view.detail).toBe('mixed');
  const points = new Map(scene.placements.map((p) => [p.entityId, p]));
  for (const part of groups.slice(0, 3)) {
    const region = regions[part]!;
    const object = snapshot.nodes[region.rows.find((rank) => rank !== region.peak!.rank)!]!;
    const { u, v } = points.get(object.id)!;
    const { x, y } = camera.project(u + 0.02, v + 0.5, 0.18, { x: 0, y: 0 });
    const query = { ...binding, camera, xCss: x, yCss: y };
    const coarse = pick({ ...query, detail: 'coarse' });
    const full = pick({ ...query, detail: 'full' });
    expect(coarse.worldPoint.z).toBeGreaterThan(full.worldPoint.z);
    const hit = pickScene(
      binding,
      camera,
      x,
      y,
      level[part] === FULL ? 'coarse' : 'full',
      undefined,
      view,
    );
    if (level[part] === SUMMARY) {
      expect(hit).toMatchObject({
        kind: 'container',
        id: 'R',
        worldPoint: { z: coarse.worldPoint.z },
      });
      const peak = region.peak!;
      const point = camera.project(peak.u + 0.5, peak.v + 0.5, peak.height, { x: 0, y: 0 });
      expect(pickScene(binding, camera, point.x, point.y, 'full', undefined, view)).toMatchObject({
        id: peak.id,
        containerId: 'R',
        address: peak.address,
      });
    } else {
      expect(hit).toEqual(level[part] === FULL ? full : coarse);
    }
  }
});

it('retains the pressed peak through a patch replacing it at multiple depths', () => {
  const { scene } = layoutGraph(summaryGraph());
  const snapshot = packScene(scene);
  const world = compileWorldPack(Prisms);
  const binding = prepareScene(snapshot, world, 'press', undefined, { maxInstances: 1000 });
  const overview = binding.overview!;
  const presentation = createRegionView(buildTargetIndex(snapshot), overview);
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 1280,
    heightCss: 720,
    centerU: 11,
    centerV: 14,
    zoom: 5,
  });
  const level = new Uint8Array(overview.model.regions.length);
  const { root, regions } = overview.model;
  level[root] = OPEN;
  for (const i of regions[root]!.children) {
    level[i] = SUMMARY;
  }
  const displayed = presentation.prepare(camera, selection(level));
  const peak = regions[root]!.peak!;
  const { x, y } = camera.project(peak.u + 0.5, peak.v + 0.5, 0, { x: 0, y: 0 });
  const before = pickScene(binding, camera, x, y, 'full', undefined, displayed);
  expect(before).toMatchObject({ id: 'n0', containerId: 'A1' });
  const press: PressGeometry = { world, attributes: new Map(), regions: new Map() };
  binding.patch({ patchInstances: vi.fn() }, 'n0', 'metric', 0, press);
  expect(regions[root]!.peak!.id).not.toBe('n0');
  const next = presentation.prepare(camera, selection(level), displayed);
  expect(pickScene(binding, camera, x, y, 'full', undefined, next)).toMatchObject({ id: 'A' });
  expect(pickScene(binding, camera, x, y, 'full', undefined, displayed, press)).toEqual(before);
});
