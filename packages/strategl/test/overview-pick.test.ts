import { expect, it, vi } from 'vitest';
import { pick, pickOverview, pickScene, type PickOverview } from '../src/interaction/pick.js';
import { buildOverviewIndex, validateOverviewIndex } from '../src/layout/overview-index.js';
import { packScene } from '../src/layout/pack.js';
import { buildSpatialIndex } from '../src/layout/spatial-index.js';
import { buildSummaries } from '../src/layout/summary.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { AssemblySilhouette } from '../src/world/types.js';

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
    ['B', 'A'],
    ({ chunk, kind, row }) => snapshot.chunks[chunk]![kind].heightEnvelope[row]!,
  );
  const { regions } = model;
  const { geometryRevision } = snapshot;
  const silhouettes: AssemblySilhouette[] = [
    { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [3, 2, 4] }] },
    { type: 'rectangle', footprint: [1, 1] },
  ];
  const expanded = new Uint8Array(2);
  const view: PickOverview = {
    model,
    index: buildOverviewIndex(regions, geometryRevision),
    expanded,
    silhouettes,
  };
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16,
    centerV: 4,
    widthCss: 800,
    heightCss: 600,
    zoom: 32,
  });
  const at = (u: number, v: number, z = 0) => {
    const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
    return { xCss: x, yCss: y };
  };
  const hit = (u: number, v: number, z = 0, needsHit?: (id: string | null) => boolean) => {
    const { xCss, yCss } = at(u, v, z);
    return pickScene(scene, camera, xCss, yCss, 'full', needsHit, view);
  };
  return { scene, view, expanded, camera, at, hit, silhouettes };
}

it('filters hidden leaves and fragments before choosing the winner on shared pages and edges', () => {
  const { scene, expanded, camera, at, hit } = setup();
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
  expanded[0] = 1;
  expect(hit(16, 3.25)).toMatchObject({ id: 'low' });
  expect(hit(15, 8)).toMatchObject({ id: 'child' });
  expect(hit(42.5, 3.5)).toMatchObject({ id: 'other' });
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
  const { hit, camera, view, silhouettes, scene } = setup();
  const { index, model } = view;
  camera.setViewMode('isometric');
  // Through the empty part of the footprint a ray must reach the ground.
  silhouettes[0] = { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [0.5, 0.5, 4] }] };
  expect(hit(18.5, 4.5, 2)).toMatchObject({ id: 'A', worldPoint: { z: 0 } });
  model.preparePatch('tower', 0)!.commit();
  silhouettes[0] = { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [1, 1, 3] }] };
  validateOverviewIndex(index, model.regions, scene.snapshot.geometryRevision);
  expect(hit(18.5, 4.5, 0.5)).toMatchObject({ id: 'A', worldPoint: { z: 0.5 } });
  expect(hit(19.5, 3.5, 3)).toMatchObject({ id: 'high', face: 'top' });
  camera.setViewMode('plan');
  expect(hit(17, 4)).toMatchObject({ id: 'A' });
  expect(hit(19.5, 3.5)).toMatchObject({ id: 'high' });
});

it('queries transferred runs and a multi-level overview tree without a resident snapshot', () => {
  const { scene, view, camera, at, silhouettes } = setup(80);
  const { regions } = view.model;
  const { geometryRevision } = scene.snapshot;
  const ground = scene.snapshot.fragments.filter((f) => f.logicalContainerId !== 'child');
  const index = buildOverviewIndex(regions, geometryRevision, ground);
  const transfer = [
    index.boxes.buffer,
    ...regions.flatMap((r) => r.cells.map((c) => c.runs.buffer)),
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
