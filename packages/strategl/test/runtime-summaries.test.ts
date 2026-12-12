import { expect, it } from 'vitest';
import { buildFlatScene, layoutGraph, packScene, type PlacedScene } from '../src/layout.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { prepareScene } from '../src/runtime/scene.js';
import type { CameraView } from '../src/viewport/camera.js';
import { queryFrustumChunks } from '../src/viewport/frustum.js';
import { ISO_HEIGHT } from '../src/viewport/geometry.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const whole: CameraView = {
  mode: 'plan',
  centerU: 11,
  centerV: 14,
  zoom: 5,
  widthCss: 1280,
  heightCss: 720,
};

function prepare(scene: PlacedScene, regions?: string[]) {
  const snapshot = packScene(scene);
  const binding = prepareScene(snapshot, world, 'test', undefined, regions);
  const pages = new Map<string, RenderChunk>();
  const overlays = new Map<string, RenderOverlay>();
  binding.install({
    installSceneChunk(id, chunk, overlay) {
      pages.set(id, chunk.source);
      if (overlay) {
        overlays.set(id, overlay);
      }
    },
  });
  const writes: string[] = [];
  function patch(id: string, key: string, value: number | boolean) {
    return binding.patch(
      {
        patchInstances(page) {
          writes.push(page);
        },
      },
      id,
      key,
      value,
    );
  }
  function frame(camera: CameraView, open: number[] = []) {
    const chunks = queryFrustumChunks(binding.index, camera);
    const expanded = new Uint8Array(open);
    const visible = binding.countVisible(camera, chunks, 0, expanded);
    const ids: string[] = [];
    ids.length = binding.append(chunks, camera.mode, 'full', ids, expanded);
    expect(new Set(ids).size).toBe(ids.length);
    const decor = ids.flatMap((id) => overlays.get(id)?.polylines ?? []);
    const ground = ids.reduce(
      (n, id) => n + (pages.get(id)!.ground?.[0]?.rectangles.length ?? 0) / 4,
      0,
    );
    const volumes = ids.flatMap((id) => {
      const { originU, originV, volumes } = pages.get(id)!;
      const rows = [];
      for (const { geometry, attributes } of volumes ?? []) {
        for (let i = 0; i < geometry.length; i += 6) {
          if (geometry[i + 3]) {
            rows.push({
              id,
              u: originU + geometry[i]!,
              v: originV + geometry[i + 1]!,
              height: geometry[i + 5]!,
              color: Array.from(attributes.slice((i / 6) * 4, (i / 6) * 4 + 3)),
            });
          }
        }
      }
      return rows;
    });
    return { visible, chunks, volumes, decor, ground };
  }
  return { binding, snapshot, pages, writes, patch, frame };
}

it('partitions ground, decor and exact pages even when both branches occupy the same chunk', () => {
  const { scene } = layoutGraph(summaryGraph());
  const ids = ['B', 'A'];
  const { binding, snapshot, frame } = prepare({ ...scene, origin: { u: 0, v: 9 } }, ids);
  ids.length = 0;
  expect(binding.summaryRegions).toEqual(['A', 'B']);
  expect(
    snapshot.chunks.some(
      ({ nodes }) =>
        nodes.entityIndex.some((i) => i < 12) && nodes.entityIndex.some((i) => i >= 12),
    ),
  ).toBe(true);
  const closed = frame(whole, [0, 0]);
  const openA = frame(whole, [1, 0]);
  const open = frame(whole, [1, 1]);
  expect([closed.visible, openA.visible, open.visible]).toEqual([2, 13, 36]);
  const hiddenGround = snapshot.chunks.reduce(
    (count, chunk) => count + chunk.ground.fragmentIndex.filter((i) => i === 2 || i === 3).length,
    0,
  );
  expect(hiddenGround).toBeGreaterThan(0);
  expect(closed.ground).toBe(open.ground - hiddenGround);
  expect(openA.ground).toBe(open.ground);
  expect(closed.decor).toEqual([]);
  const outlines = (shown: typeof closed) =>
    shown.decor.reduce((n, p) => n + p.segments.length / (15 * 4), 0);
  expect(outlines(openA)).toBe(12);
  expect(outlines(open)).toBe(36);
  // One plan base under each peak. The exact pages take the equal-depth tie.
  expect(closed.volumes).toHaveLength(38);
  const support = (rows: typeof closed.volumes) => rows.map(({ u, v }) => [u, v].join(',')).sort();
  expect(support(closed.volumes.slice(2))).toEqual(support(open.volumes));
  for (const peak of closed.volumes.slice(0, 2)) {
    const base = closed.volumes.slice(2).find((row) => row.u === peak.u && row.v === peak.v)!;
    expect(base.color).not.toEqual(peak.color);
  }
  const iso = frame({ ...whole, mode: 'isometric' }, [0, 0]);
  expect(support(iso.volumes)).toEqual(support(open.volumes));
  expect(
    iso.volumes
      .slice(0, 2)
      .map((row) => row.height)
      .sort(),
  ).toEqual([expect.closeTo(2.985), expect.closeTo(3.98)]);
  expect(frame(whole, [0, 0])).toEqual(closed);
});

it('patches just the changed groups and peak and keeps the neighboring pages and indexes resident', () => {
  const { scene } = layoutGraph(summaryGraph());
  const { binding, snapshot, pages, writes, patch, frame } = prepare(
    { ...scene, origin: { u: 0, v: 9 } },
    ['A', 'B'],
  );
  const overview = binding.overview!;
  const detail = binding.index;
  const before = frame(whole, [0, 0]);
  const neighbor = overview.model.regions[1]!;
  const clone = structuredClone(neighbor);
  const neighborPages = new Set(
    frame(whole, [1, 1])
      .volumes.filter((row) => row.v < 14)
      .map((row) => row.id),
  );
  const saved = structuredClone(pages);
  const revisions = snapshot.chunks.map((c) => c.attributeRevision);
  const change = patch('n0', 'metric', 0);
  expect(change).toMatchObject({
    changedRegion: 0,
    leaderChange: ['n0', 'n9'],
    patch: { geometryRevision: 0, attributeRevision: 1 },
  });
  expect(binding.index).toBe(detail);
  expect(binding.overview).toBe(overview);
  expect(overview.model.regions[1]).toBe(neighbor);
  expect(neighbor).toEqual(clone);
  expect(snapshot.chunks.map((c) => c.attributeRevision)).toEqual(
    revisions.map((revision, i) => revision + Number(i === change.patch!.chunk)),
  );
  expect(writes.length).toBeGreaterThan(0);
  for (const page of writes) {
    expect(neighborPages.has(page)).toBe(false);
    expect(page).not.toContain(':region:1:');
  }
  for (const [id, page] of pages) {
    if (!writes.includes(id)) {
      expect(page).toEqual(saved.get(id));
    }
  }
  const changed = frame(whole, [0, 0]);
  const expected = scene.placements.find((row) => row.entityId === 'n9')!;
  expect(changed.volumes.slice(0, 2)).toContainEqual(
    expect.objectContaining({ u: expected.u, v: expected.v }),
  );
  writes.length = 0;
  expect(patch('n0', 'metric', 0).patch).toBe(null);
  expect(() => patch('n0', 'metric', NaN)).toThrow();
  expect(() => patch('unknown', 'metric', 0)).toThrow();
  expect(writes).toEqual([]);
  expect(frame(whole, [0, 0])).toEqual(changed);
  expect(patch('n0', 'metric', 1).leaderChange).toEqual(['n9', 'n0']);
  expect(frame(whole, [0, 0])).toEqual(before);
  const stable = overview.model.regions[0]!.cells.slice();
  expect(patch('n0', 'lit', true)).toMatchObject({ changedRegion: -1, visualChanged: true });
  stable.forEach((cell, i) => expect(overview.model.regions[0]!.cells[i]).toBe(cell));
});

function placed(values: readonly [number, number, number, number][]): PlacedScene {
  return {
    origin: { u: 0, v: 0 },
    containers: [{ id: 'R', parentId: null }],
    fragments: [
      {
        fragmentId: 'p:R',
        logicalContainerId: 'R',
        spatialHostId: 'R',
        role: 'primary',
        u: 10,
        v: 10,
        spanU: 24,
        spanV: 24,
      },
    ],
    nodes: values.map((entry, i) => ({
      id: String(i),
      containerId: 'R',
      footprint: [entry[2], 1],
      attributes: { metric: 1 },
    })),
    placements: values.map(([u, v, , heightEnvelope], i) => ({
      entityId: String(i),
      fragmentId: 'p:R',
      u,
      v,
      baseZ: 0,
      heightEnvelope,
    })),
    landmarks: [],
    edges: [],
    corridors: [],
    routes: [],
  };
}

it('retains the top of a mean-height block when its low source chunk and ground are outside the frustum', () => {
  const { frame, patch, snapshot } = prepare(
    placed([
      [15, 15, 1, 1],
      [17, 17, 1, 30],
      [25, 25, 1, 40],
    ]),
    ['R'],
  );
  const low = snapshot.chunks.findIndex((chunk) => chunk.nodes.entityIndex.includes(0));
  for (const height of [0.995, 0.36]) {
    const expected = (0.995 + height * 30) / 2;
    const center = 15.5 - ISO_HEIGHT * expected;
    const view = frame(
      { mode: 'isometric', widthCss: 2, heightCss: 2, zoom: 20, centerU: center, centerV: center },
      [0],
    );
    expect(view.chunks).not.toContain(low);
    const block = view.volumes.find((row) => row.u === 15 && row.v === 15);
    expect(block?.height).toBeCloseTo(expected);
    patch('1', 'metric', 0);
  }
});

it('submits interleaved plan ranks in source order while keeping isometric chunk order', () => {
  const { frame } = prepare(
    placed([
      [11, 11, 1, 0],
      [16.25, 11, 1, 0],
      [15.25, 11, 3, 0],
    ]),
  );
  expect(frame(whole).volumes.map((row) => row.u)).toEqual([11, 16.25, 15.25]);
  expect(frame({ ...whole, mode: 'isometric' }).volumes.map((row) => row.u)).toEqual([
    11, 15.25, 16.25,
  ]);
  const flat = prepare(buildFlatScene());
  const visible = flat.frame(whole);
  expect(new Set(visible.volumes.map((row) => row.id)).size).toBe(
    flat.snapshot.chunks.filter((c) => c.nodes.u.length + c.landmarks.u.length).length,
  );
});

it('never commits a prepared peak change if the source revision cannot advance', () => {
  const { binding, frame, snapshot, patch, writes } = prepare(
    placed([
      [11, 11, 1, 4],
      [12, 11, 1, 3],
    ]),
    ['R'],
  );
  const before = frame(whole, [0]);
  const region = binding.overview!.model.regions[0]!;
  const aggregate = structuredClone(region);
  Object.freeze(snapshot.chunks[region.peak!.address.chunk]);
  expect(() => patch('0', 'metric', 0)).toThrow(/attributeRevision/);
  expect(snapshot.nodes[0]!.attributes['metric']).toBe(1);
  expect(writes).toEqual([]);
  expect(region).toEqual(aggregate);
  expect(frame(whole, [0])).toEqual(before);
});

it('draws the flat peak and residual support once each in the isometric view', () => {
  const { binding, frame } = prepare(
    placed([
      [13, 11, 1, 0],
      [11, 11, 1, 0],
    ]),
    ['R'],
  );
  expect(binding.overview!.silhouettes).toEqual([{ type: 'rectangle', footprint: [1, 1] }]);
  const iso = frame({ ...whole, mode: 'isometric' }, [0]);
  expect(iso.visible).toBe(1);
  expect(iso.volumes.map(({ u, height }) => [u, height])).toEqual([
    [13, 0],
    [11, 0],
  ]);
});
