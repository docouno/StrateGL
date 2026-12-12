import { expect, it } from 'vitest';
import {
  buildFlatScene,
  buildSpatialIndex,
  layoutGraph,
  packScene,
  type PlacedScene,
} from '../src/layout.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { orderedPlanChunks } from '../src/runtime/plan-order.js';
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
  const index = overview.index;
  const detailBuffer = detail.buffer;
  const overviewBuffer = index.boxes.buffer;
  const detailBytes = new Uint8Array(detailBuffer).slice();
  const overviewBytes = new Uint8Array(overviewBuffer).slice();
  const before = frame(whole, [0, 0]);
  const neighbor = overview.model.regions[1]!;
  const clone = structuredClone(neighbor);
  function verifyPatch(metric: number) {
    expect(binding.index).toBe(detail);
    expect(detail.buffer).toBe(detailBuffer);
    expect(new Uint8Array(detail.buffer)).toEqual(detailBytes);
    expect(binding.overview).toBe(overview);
    expect(overview.index).toBe(index);
    for (const section of [index.boxes, index.indices, index.levels, index.refs]) {
      expect(section.buffer).toBe(overviewBuffer);
    }
    expect(new Uint8Array(overviewBuffer)).toEqual(overviewBytes);
    expect(overview.model.regions[1]).toBe(neighbor);
    expect(neighbor).toEqual(clone);
    expect(snapshot.nodes[0]!.attributes['metric']).toBe(metric);

    // The fixture uses only the first and last Prisms stages. Measure from
    // source placements without reading the resolved recipes or cached totals.
    const source = scene.placements.map(({ entityId: id, u, v, heightEnvelope }) => {
      const tall = id === 'n0' ? metric === 1 : id === 'n9' || id === 'n12';
      return { id, u, v, height: heightEnvelope * Math.fround(tall ? 0.995 : 0.36) };
    });
    const sum = (rows: typeof source) => rows.reduce((total, row) => total + row.height, 0);
    const inside = (u: number, v: number, spanU: number, spanV: number) =>
      source.filter((p) => p.u >= u && p.u < u + spanU && p.v >= v && p.v < v + spanV);
    for (const [i, fragment] of scene.fragments.entries()) {
      const { u, v, spanU, spanV } = fragment;
      const rows = inside(u, v, spanU, spanV);
      const total = overview.model.totals[i]!;
      const highest = Math.max(...rows.map((p) => p.height));
      const winner = rows
        .filter((p) => p.height === highest)
        .map((p) => p.id)
        .sort()[0]!;
      expect(total.count).toBe(rows.length);
      expect(total.occupiedArea).toBe(rows.length);
      expect(total.density).toBeCloseTo(rows.length / (spanU * spanV), 6);
      expect(total.heightSum).toBeCloseTo(sum(rows), 6);
      expect(total.meanHeight).toBeCloseTo(sum(rows) / rows.length, 6);
      expect(total.peak?.id).toBe(winner);
      expect(total.peak?.height).toBeCloseTo(highest, 6);
    }
    const region = overview.model.regions[0]!;
    const leader = metric === 1 ? 'n0' : 'n9';
    expect(region.peak?.id).toBe(leader);
    expect(region.cells).toHaveLength(2);
    for (const cell of region.cells) {
      const u = region.fragment.u + cell.u;
      const v = region.fragment.v + cell.v;
      const group = inside(u, v, cell.spanU, cell.spanV);
      const rest = group.filter((p) => p.id !== leader);
      expect(cell.count).toBe(group.length);
      expect(cell.occupiedArea).toBe(group.length);
      expect(cell.density).toBeCloseTo(group.length / (cell.spanU * cell.spanV), 6);
      expect(cell.heightSum).toBeCloseTo(sum(group), 6);
      expect(cell.meanHeight).toBeCloseTo(sum(group) / group.length, 6);
      expect(cell.blockCount).toBe(rest.length);
      expect(cell.blockHeight).toBeCloseTo(rest.length ? sum(rest) / rest.length : 0, 6);
    }
  }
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
  verifyPatch(0);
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
  verifyPatch(1);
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
      [11, 11, 6, 0],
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

function measureOrder(scene: PlacedScene) {
  const snapshot = packScene(scene);
  const index = buildSpatialIndex(snapshot);
  const visits = { nodes: 0, rows: 0 };
  const orders = orderedPlanChunks(snapshot, index, visits);
  // Count both internal bounds and candidate pairs, including cached columns.
  expect(visits.nodes).toBeLessThan(64 * index.entityCount);
  expect(visits.rows).toBeLessThan(16 * index.entityCount);
  return { visits, runs: [...orders.values()].map((keys) => new Set(keys).size) };
}

it('prunes disjoint strips even when ground fills the neighboring chunk', () => {
  const count = 1024;
  const scene = placed(
    Array.from({ length: 2 * count }, (_, i) => [
      i % 2 ? 17 : 15.25,
      11 + Math.floor(i / 2) / count,
      i % 2 ? 1 : 1.5,
      1,
    ]),
  );
  const nodes = scene.nodes.map((node) => ({
    ...node,
    footprint: [node.footprint![0], 1 / count] as const,
  }));
  const { runs } = measureOrder({ ...scene, nodes });
  expect(runs).toEqual([]);
});

it.each([false, true])('resolves interleaved stacks with extra unrelated rows=%s', (extra) => {
  const count = 512;
  const rows: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    rows.push([15.25, 0, 1.5, 1], [extra ? 16.5 + (0.2 * i) / count : 16.5, 0, 1.5, 1]);
    if (extra) {
      rows.push([20, 0, 1, 1]);
    }
  }
  const { runs } = measureOrder(placed(rows));
  expect(runs).toEqual([count, count]);
});

it.each([false, true])(
  'skips unrelated ranks around dense stacks, reversed centers=%s',
  (reversed) => {
    const count = 1024;
    const left = Array.from({ length: count }, (): [number, number, number, number] => [
      15.25, 11, 1.5, 1,
    ]);
    const right = left.map((_, i): [number, number, number, number] => [
      reversed ? 16.5 - (0.25 * i) / count : 16.5,
      11,
      1,
      1,
    ]);
    if (reversed) {
      right.unshift([19, 11, 1, 1]);
    }
    const scene = placed([[20, 11, 1, 1], ...left, ...right]);
    const { runs } = measureOrder(scene);
    expect(runs).toEqual([1, 1]);
  },
);

it.each([1.35, 1.55])('prunes decimal seams inside rounded index bounds at width %f', (width) => {
  const count = 1024;
  const left: [number, number, number, number][] = [];
  const right: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    left.push([15.25, 1 + i / count, width, 1]);
    right.push([15.25 + width, 1 + i / count, 1, 1]);
  }
  const scene = placed([...left, right[0]!, [15, 0, 2, 1], ...right.slice(1)]);
  const { runs } = measureOrder(scene);
  expect(runs).toEqual([]);
});

it.each([
  [0, 15.25, 1.25],
  [0.2, 15.25, 1.25],
  [1_000_000.2, 15.25, 1.25],
  [0, 1e-10, 16.4999999999],
])('prunes touching stacks at scene origin %f and local start %f', (u, start, width) => {
  const count = 1024;
  const left: [number, number, number, number][] = [];
  const right: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    left.push([u + start, i / count, width, 1]);
    right.push([u + 16.5, i / count, 1, 1]);
  }
  const scene = placed([...right, ...left, [u + 20, 0, 1, 1]]);
  const fragments = [{ ...scene.fragments[0]!, u, v: 0, spanU: 32, spanV: 16 }];
  const { runs } = measureOrder({ ...scene, origin: { u, v: 0 }, fragments });
  expect(runs).toEqual([]);
});

it.each([false, true])('prunes strips spanning many chunks, transposed=%s', (transpose) => {
  const count = 1024;
  const span = 16 * count;
  const rows: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    rows.push([16.7, i / count, 1, span - 1]);
  }
  for (let i = 0; i < count; i++) {
    rows.push([15.45, 16 * i, 1.25, 1]);
  }
  rows.push([20.2, 0, 1, 1]);
  const origin = transpose ? { u: 0, v: 0.2 } : { u: 0.2, v: 0 };
  const scene = placed(rows.map(([u, v]) => (transpose ? [v, u, 1, 1] : [u, v, 1, 1])));
  const nodes = scene.nodes.map((node, i) => {
    const [, , w, h] = rows[i]!;
    return { ...node, footprint: transpose ? ([h, w] as const) : ([w, h] as const) };
  });
  const fragments = [
    {
      ...scene.fragments[0]!,
      ...origin,
      spanU: transpose ? span : 32,
      spanV: transpose ? 32 : span,
    },
  ];
  const { runs } = measureOrder({ ...scene, origin, nodes, fragments });
  expect(runs).toEqual([]);
});

it('separates wide and tall stacks with coincident centers and no overlapping rival', () => {
  const count = 1024;
  const left: [number, number, number, number][] = [];
  const right: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    const d = Math.floor(i / 2) / (8 * count);
    // Each narrow footprint ends at the left edge of the rival.
    // The wider footprint at the same center ends below it.
    left.push(i % 2 ? [15, 0.25 + d, 2.05, 1] : [15.25, d, 1.55, 1]);
    right.push([16.8, 0.875 + i / (16 * count), 1, 1]);
  }
  const scene = placed([...left, right[0]!, [15, 0, 2, 1], ...right.slice(1)]);
  const nodes = scene.nodes.map((node, i) => {
    const height = i === count + 1 ? 0.25 : i < count && i % 2 ? 0.5 : 1;
    return { ...node, footprint: [node.footprint![0], height] as const };
  });
  const { runs } = measureOrder({ ...scene, nodes });
  expect(runs).toEqual([]);
});

it('submits whole pages through a chain of one-way overlaps', () => {
  const rows: [number, number, number, number][] = [];
  for (let i = 0; i < 64; i++) {
    rows.push([15, i, 2, 1], [16, i, 17, 1], [32, i, 1, 1]);
  }
  for (const reverse of [false, true]) {
    const source = placed(reverse ? [...rows].reverse() : rows);
    const fragments = [{ ...source.fragments[0]!, u: 0, v: 0, spanU: 48, spanV: 64 }];
    const { frame } = prepare({ ...source, fragments });
    const { visible, volumes } = frame(whole);
    expect(visible).toBe(192);
    expect(new Set(volumes.map((row) => row.id)).size).toBe(12);
    for (let i = 0; i < 64; i++) {
      const strip = volumes.filter((row) => row.v === i);
      expect(strip.map((row) => row.u)).toEqual(reverse ? [32, 16, 15] : [15, 16, 32]);
    }
  }
});

it('limits source-order splits to plan runs straddling a conflict', () => {
  function preparePairs(conflict: boolean) {
    const scene = placed(
      Array.from({ length: 256 }, (_, i) => {
        const pair = Math.floor(i / 2);
        const u = i % 2 ? pair % 8 : 16 + (pair % 8);
        // Rank 1 must land after rank 0 at u=16 and before rank 2 at u=17.
        return [
          i === 1 ? (conflict ? 15 : 14) : u,
          Math.floor(pair / 8),
          i === 1 ? (conflict ? 3 : 2) : 1,
          0,
        ];
      }),
    );
    return prepare({
      ...scene,
      fragments: [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: 32, spanV: 16 }],
    });
  }
  const ordinary = preparePairs(false);
  const crossing = preparePairs(true);
  const iso = { ...whole, mode: 'isometric' as const };
  const pageIds = (f: ReturnType<typeof crossing.frame>) => new Set(f.volumes.map((row) => row.id));
  expect(ordinary.pages.size).toBe(18);
  expect(crossing.pages.size).toBe(ordinary.pages.size + 1);
  expect(pageIds(crossing.frame(iso))).toEqual(pageIds(ordinary.frame(iso)));
  const plan = crossing.frame(whole);
  expect(pageIds(plan).size).toBe(5);
  expect(plan.volumes.slice(0, 2).map((row) => row.u)).toEqual([16, 15]);
  // The target lies in the second plan run and must keep its own patch address.
  expect(crossing.patch('2', 'lit', true).patch).not.toBeNull();
  expect(crossing.writes).toContain(plan.volumes.find((row) => row.u === 17)!.id);
});

it('bounds plan cuts by row count for footprints crossing every later chunk', () => {
  const count = 256;
  const scene = placed(Array.from({ length: count }, (_, i) => [16 * i, 0, 16 * (count - i), 0]));
  const fragments = [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: count * 16, spanV: 1 }];
  const reverse = [...scene.nodes].reverse();
  // Adding one more row to the first chunk also exercises interleaved ranks.
  const mixed = { ...scene.nodes[0]!, id: 'extra' };
  const duplicate = { ...scene.placements[0]!, entityId: 'extra' };
  for (const nodes of [scene.nodes, reverse, [...scene.nodes, mixed]]) {
    const placements = nodes.length > count ? [...scene.placements, duplicate] : scene.placements;
    const snapshot = packScene({ ...scene, fragments, nodes, placements });
    const orders = orderedPlanChunks(snapshot, buildSpatialIndex(snapshot));
    const markers = [...orders.values()].reduce((sum, cuts) => sum + cuts.length, 0);
    expect(markers).toBeLessThanOrEqual(nodes.length > count ? nodes.length : 0);
  }
});

it('avoids enumerating all chunk pairs for long disjoint overhangs', () => {
  const count = 1024;
  const scene = placed([
    ...Array.from({ length: count }, (_, i): [number, number, number, number] => [
      16 * i,
      i / count,
      16 * (count - i),
      0,
    ]),
    [0, 1, 1, 0],
  ]);
  const fragments = [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: count * 16, spanV: 2 }];
  const nodes = scene.nodes.map((node, i) => ({
    ...node,
    footprint: [node.footprint![0], i === count ? 1 : 0.5 / count] as const,
  }));
  const { visits, runs } = measureOrder({ ...scene, nodes, fragments });
  expect(runs).toEqual([]);
  expect(visits.nodes).toBeGreaterThan(0);
});

it('batches overlapping strips with disjoint rank ranges in either source order', () => {
  const count = 1024;
  const scene = placed(
    Array.from({ length: 2 * count }, (_, i) => [
      i < count ? 15.25 : 16.5,
      11 + (i % count) / count,
      i < count ? 1.5 : 1,
      0,
    ]),
  );
  const nodes = scene.nodes.map((node) => ({
    ...node,
    footprint: [node.footprint![0], 1 / count] as const,
  }));
  for (const order of [nodes, [...nodes].reverse()]) {
    const { frame } = prepare({ ...scene, nodes: order });
    const { volumes } = frame(whole);
    expect(new Set(volumes.map((row) => row.id)).size).toBe(32);
    expect(volumes[0]!.u).toBe(order === nodes ? 15.25 : 16.5);
  }
  // An unrelated first row in the second chunk interleaves its rank range
  // with the first chunk, without requiring any cuts inside the left strip.
  const extra = { ...nodes[0]!, id: 'outside', footprint: [1, 1] as const };
  const { frame } = prepare({
    ...scene,
    nodes: [extra, ...nodes],
    placements: [{ ...scene.placements[0]!, entityId: extra.id, u: 20 }, ...scene.placements],
  });
  const { volumes } = frame(whole);
  expect(new Set(volumes.map((row) => row.id)).size).toBeLessThanOrEqual(34);
  expect(volumes.filter(({ u }) => u !== 20).map(({ u }) => u)).toEqual([
    ...Array<number>(count).fill(15.25),
    ...Array<number>(count).fill(16.5),
  ]);
  const unrelated = nodes.slice(0, count).map((node) => ({ ...node, id: 'outside-' + node.id }));
  const alternating = nodes.slice(0, count).flatMap((left, i) => [left, nodes[i + count]!]);
  for (const order of [alternating, [...alternating].reverse()]) {
    const plan = prepare({ ...scene, nodes: order }).frame(whole);
    expect(new Set(plan.volumes.map(({ id }) => id)).size).toBe(32);
    expect(plan.volumes[0]!.u).toBe(order === alternating ? 15.25 : 16.5);
  }
  const staggered = nodes
    .slice(0, count)
    .flatMap((left, i) => (i % 2 ? [nodes[i + count]!, left] : [left, nodes[i + count]!]));
  const crossing = prepare({ ...scene, nodes: staggered });
  const plan = crossing.frame(whole);
  expect(new Set(plan.volumes.map(({ id }) => id)).size).toBe(32);
  const firstInStrip = new Map<number, number>();
  for (const { u, v } of plan.volumes) {
    if (!firstInStrip.has(v)) {
      firstInStrip.set(v, u);
    }
  }
  for (let i = 0; i < count; i++) {
    expect(firstInStrip.get(11 + i / count)).toBe(i % 2 ? 16.5 : 15.25);
  }
  const iso = crossing.frame({ ...whole, mode: 'isometric' });
  expect(new Set(iso.volumes.map(({ id }) => id)).size).toBe(32);
  const remote = [
    { ...extra, id: 'right' },
    { ...extra, id: 'left', footprint: [1.5, 1] as const },
  ];
  const combined = prepare({
    ...scene,
    nodes: [...alternating, ...remote],
    placements: [
      ...scene.placements,
      ...remote.map(({ id }, i) => ({
        ...scene.placements[0]!,
        entityId: id,
        u: i ? 47.25 : 48.5,
      })),
    ],
    fragments: [{ ...scene.fragments[0]!, spanU: 48 }],
  }).frame(whole);
  expect(new Set(combined.volumes.map(({ id }) => id)).size).toBe(34);
  // Independent groups may be submitted in either order. Check the
  // winner of every strip and both objects of the distant conflict.
  const positions = combined.volumes.map(({ u }) => u);
  expect(positions.filter((u) => u < 32)).toEqual([
    ...Array<number>(count).fill(15.25),
    ...Array<number>(count).fill(16.5),
  ]);
  expect(positions.filter((u) => u >= 32)).toEqual([48.5, 47.25]);
  const mixed = nodes.slice(0, count).flatMap((node, i) => [node, unrelated[i]!]);
  const placements = [
    ...scene.placements,
    ...unrelated.map(({ id }, i) => ({ ...scene.placements[i]!, entityId: id, u: 20 })),
  ];
  for (const order of [
    [...mixed, ...nodes.slice(count)],
    [...nodes.slice(count), ...mixed],
  ]) {
    const { frame } = prepare({ ...scene, placements, nodes: order });
    const { volumes } = frame(whole);
    expect(new Set(volumes.map((row) => row.id)).size).toBe(48);
    expect(volumes.find(({ u }) => u !== 20)!.u).toBe(order[0] === nodes[0] ? 15.25 : 16.5);
  }
});

it('batches interleaved regions and keeps culling, decor and patches on their source rows', () => {
  const base = placed(
    Array.from({ length: 256 }, (_, i) => [
      (i % 2 ? 0 : 8) + ((i >> 1) % 8),
      Math.floor(i / 16),
      1,
      i === 255 || i === 0 ? 2 : 1,
    ]),
  );
  const root = { ...base.fragments[0]!, u: 0, v: 0, spanU: 16, spanV: 16 };
  const regions = ['A', 'B'];
  const scene: PlacedScene = {
    ...base,
    containers: [...base.containers, ...regions.map((id) => ({ id, parentId: 'R' }))],
    fragments: [
      root,
      ...regions.map((id, i) => ({
        ...root,
        fragmentId: 'p:' + id,
        logicalContainerId: id,
        u: i * 8,
        spanU: 8,
      })),
    ],
    nodes: base.nodes.map((node, i) => ({ ...node, containerId: i % 2 ? 'A' : 'B' })),
    placements: base.placements.map((row, i) => ({ ...row, fragmentId: i % 2 ? 'p:A' : 'p:B' })),
  };
  for (const ids of [regions, ['A']]) {
    const { frame, pages, patch, writes } = prepare(scene, ids);
    const plan = frame(whole, [1, 1]);
    expect(plan.visible).toBe(256);
    expect(new Set(plan.volumes.map(({ id }) => id)).size).toBe(4);
    expect([...pages.keys()].filter((id) => id.includes(':decor:'))).toHaveLength(4);
    const partial = frame(whole, [0, 1]);
    expect(partial.visible).toBe(129);
    expect(partial.decor.reduce((n, p) => n + p.segments.length / (15 * 4), 0)).toBe(128);
    const narrow = { ...whole, centerU: 7.5, centerV: 15.5, widthCss: 1, heightCss: 1 };
    expect(frame(narrow, [0, 1]).visible).toBe(1);
    patch('255', 'lit', true);
    expect(writes).toContain(plan.volumes.find(({ u, v }) => u === 7 && v === 15)!.id);
    patch('255', 'metric', 0);
    expect(frame(narrow, [0, 1]).visible).toBe(0);
    expect(frame(narrow, [1, 1]).visible).toBe(1);
    expect(frame(whole, [0, 1]).visible).toBe(129);
  }
});

it('keeps region batches independent of overlaps in the outside sequence', () => {
  const pairs: [number, number, number, number][] = [];
  for (let i = 0; i < 112; i++) {
    const v = Math.floor(i / 7);
    pairs.push([8 + (i % 7), v, 1, 1], [i % 7, v, 1, 1]);
  }
  for (const u of [16.5, 15.5, 8.5]) {
    const source = placed([...pairs, [u, 0, 1, 1], [15, 0, 2, 1]]);
    const root = { ...source.fragments[0]!, u: 0, v: 0, spanU: 32, spanV: 16 };
    const regions = ['A', 'B'];
    const nodes = source.nodes.map((node, i) => ({
      ...node,
      containerId: i >= pairs.length ? 'R' : i % 2 ? 'A' : 'B',
    }));
    const scene = {
      ...source,
      containers: [...source.containers, ...regions.map((id) => ({ id, parentId: 'R' }))],
      fragments: [
        root,
        ...regions.map((id, i) => ({
          ...root,
          fragmentId: 'p:' + id,
          logicalContainerId: id,
          u: i * 8,
          spanU: 7,
        })),
      ],
      nodes: [
        ...nodes.slice(0, 2),
        nodes[pairs.length]!,
        ...nodes.slice(2, pairs.length),
        nodes.at(-1)!,
      ],
      placements: source.placements.map((row, i) => ({
        ...row,
        fragmentId: 'p:' + nodes[i]!.containerId,
      })),
    };
    const { frame, pages } = prepare(scene, regions);
    expect(pages.size).toBeLessThan(50);
    for (const mode of ['plan', 'isometric'] as const) {
      const view = frame({ ...whole, mode }, [1, 1]);
      expect(view.visible).toBe(226);
      expect(new Set(view.volumes.map((row) => row.id)).size).toBeLessThanOrEqual(8);
      expect(frame({ ...whole, mode }, [0, 0]).visible).toBe(4);
      if (mode === 'plan') {
        const first = view.volumes.findIndex((row) => row.u === u);
        expect(first).toBeGreaterThanOrEqual(0);
        if (u === 8.5) {
          expect(first).toBeGreaterThan(
            view.volumes.findIndex((row) => row.u === 8 && row.v === 0),
          );
          expect(first).toBeLessThan(view.volumes.findIndex((row) => row.u === 9 && row.v === 0));
        } else {
          expect(first).toBeLessThan(view.volumes.findIndex((row) => row.u === 15));
        }
      }
    }
  }
});

it('batches overlapping grid layers even when the winning side alternates', () => {
  const count = 256;
  const base = placed(
    Array.from({ length: count * 2 }, (_, i) => [i % 16, Math.floor((i % count) / 16), 1, 1]),
  );
  const root = { ...base.fragments[0]!, u: 0, v: 0, spanU: 16, spanV: 16 };
  const inside = base.nodes.slice(0, count).map((node) => ({ ...node, containerId: 'A' }));
  const outside = base.nodes
    .slice(count)
    .map((node) => ({ ...node, footprint: [0.75, 1] as const }));
  const scene = {
    ...base,
    containers: [...base.containers, { id: 'A', parentId: 'R' }],
    fragments: [root, { ...root, logicalContainerId: 'A', fragmentId: 'p:A' }],
    placements: base.placements.map((row, i) =>
      i < count ? { ...row, fragmentId: 'p:A' } : { ...row, u: row.u + 0.125, baseZ: 2 },
    ),
  };
  // Every even outside row also reaches the next member. Separate
  // pairs have no reason to serialize each other.
  const shifted = outside.map((node) => ({ ...node, footprint: [0.5, 1] as const }));
  const chains = prepare(
    {
      ...scene,
      nodes: inside.flatMap((node, i) => [node, shifted[i]!]),
      placements: scene.placements.map((row, i) =>
        i < count ? row : { ...row, u: Math.floor(row.u) + (i % 2 ? 0.375 : 0.75) },
      ),
    },
    ['A'],
  );
  expect(chains.pages.size).toBe(43);
  for (const mode of ['plan', 'isometric'] as const) {
    const open = chains.frame({ ...whole, mode }, [1]);
    expect(new Set(open.volumes.map(({ id }) => id)).size).toBe(8);
    expect(chains.frame({ ...whole, mode }, [0]).visible).toBe(count + 1);
  }
  const submitted = chains.frame(whole, [1]).volumes.map(({ u, v }) => u + 16 * v);
  for (let i = 0; i < count; i += 2) {
    const positions = [i, i + 0.75, i + 1, i + 1.375].map((x) => submitted.indexOf(x));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  }

  const paired = inside.flatMap((node, i) => [node, outside[i]!]);
  for (const nodes of [
    [...inside, ...outside],
    [...outside, ...inside],
    paired,
    [...paired].reverse(),
    inside.flatMap((node, i) => (i % 2 ? [outside[i]!, node] : [node, outside[i]!])),
  ]) {
    const { frame, pages, patch } = prepare({ ...scene, nodes }, ['A']);
    expect(pages.size).toBe(43);
    for (const mode of ['plan', 'isometric'] as const) {
      const open = frame({ ...whole, mode }, [1]);
      expect(open.visible).toBe(2 * count);
      expect(new Set(open.volumes.map((row) => row.id)).size).toBe(8);
      expect(frame({ ...whole, mode }, [0]).visible).toBe(count + 1);
    }
    const plan = frame(whole, [1]);
    const order = plan.volumes.map(({ u, v }) => u + 16 * v);
    for (let i = 0; i < count; i++) {
      const firstInside = nodes.indexOf(inside[i]!) < nodes.indexOf(outside[i]!);
      expect(order.indexOf(i) < order.indexOf(i + 0.125)).toBe(firstInside);
    }
    // Move the peak across groups with overlapping source-rank ranges.
    expect(patch('0', 'metric', 0).leaderChange).toEqual(['0', '1']);
    const collapsed = frame(whole, [0]);
    expect(collapsed.visible).toBe(count + 1);
    const exact = collapsed.volumes.slice(0, count + 1);
    const peak = exact.findIndex(({ u }) => Number.isInteger(u));
    expect(exact[peak]).toMatchObject({ u: 1, v: 0 });
    const rival = exact.findIndex(({ u, v }) => u === 1.125 && v === 0);
    expect(peak < rival).toBe(nodes.indexOf(inside[1]!) < nodes.indexOf(outside[1]!));
  }
});
