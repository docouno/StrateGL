import { expect, it } from 'vitest';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import {
  layoutGraph,
  packScene,
  type LayoutGraph,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import { buildStaticGrid, checkDisjointSteps } from '../src/layout/summary-grid.js';
import { buildSummaries, RUN_STRIDE, type SummaryRegion } from '../src/layout/summary.js';
import { stableSort } from '../src/layout/summary-sort.js';
import { createSelector } from '../src/runtime/selector.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { checkFlatBlocks } from './block-pages.js';
import { checkFlatCoverage } from './lod-reference.js';
import { summaryGraph } from './summary-fixture.js';

const root = { id: 'R', parentId: null };

function flat(count: number, heightEnvelope = 8): LayoutGraph {
  return {
    containers: [root],
    nodes: Array.from({ length: count }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope,
    })),
    landmarks: [],
    edges: [],
  };
}

function summarize(snapshot: SceneSnapshot, heights: readonly number[]) {
  return buildSummaries(
    snapshot,
    ({ chunk, kind, row }) => heights[snapshot.chunks[chunk]![kind].entityIndex[row]!]!,
  );
}

function supports(region: SummaryRegion, omitPeak: boolean) {
  const rectangles: string[] = [];
  for (const { runs, peakOffset } of region.cells) {
    let at = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      for (let j = 0; j < runs[i + 5]!; j++, at++) {
        if (!omitPeak || at !== peakOffset) {
          const u = region.fragment.u + runs[i]! + j * runs[i + 4]!;
          const v = region.fragment.v + runs[i + 1]!;
          rectangles.push([u, v, runs[i + 2], runs[i + 3]].join(','));
        }
      }
    }
  }
  return rectangles.sort();
}

it('matches direct source counts, coverage and heights throughout a two-region round trip', () => {
  const { scene } = layoutGraph(summaryGraph());
  const snapshot = packScene(scene);
  const { fragments } = snapshot;
  expect(
    fragments.map(({ logicalContainerId, u, v, spanU, spanV }) => [
      logicalContainerId,
      u,
      v,
      spanU,
      spanV,
    ]),
  ).toEqual([
    ['R', 0, 0, 22, 28],
    ['A', 2, 17, 18, 9],
    ['A1', 3, 18, 9, 7],
    ['A2', 14, 18, 5, 5],
    ['B', 2, 2, 13, 11],
  ]);
  const heights: number[] = scene.nodes.map((_, i) =>
    i === 0 ? 3.98 : i === 9 || i === 12 ? 2.985 : 0.36,
  );
  const model = summarize(snapshot, heights);
  expect(model.regions.map(({ id }) => id)).toEqual(['R', 'B', 'A', 'A1', 'A2']);
  expect([...model.regionByFragment]).toEqual([0, 2, 3, 4, 1]);
  const a = model.regions[2]!;
  const b = model.regions[1]!;
  expect(a).toMatchObject({
    id: 'A',
    extent: 9,
    count: 12,
    density: 12 / 162,
    peak: { id: 'n0', containerId: 'A1', fragmentId: 'p:A1' },
  });
  expect(b).toMatchObject({
    id: 'B',
    extent: 2,
    count: 24,
    density: 24 / 143,
    peak: { id: 'n12' },
  });
  const referenceB = structuredClone(b);
  const before = b.cells.slice();
  const buffers = a.cells.map(({ runs }) => runs.buffer);

  function verify() {
    // Independent flat reference. No use of parent totals, cached groups or reductions.
    const ranges = [
      [0, 36],
      [0, 12],
      [0, 9],
      [9, 12],
      [12, 36],
    ] as const;
    for (const [i, [lo, hi]] of ranges.entries()) {
      const t = model.regions[model.regionByFragment[i]!]!;
      const values = heights.slice(lo, hi);
      const sum = values.reduce((n, h) => n + h, 0);
      expect(t.count).toBe(hi - lo);
      expect(t.occupiedArea).toBe(hi - lo);
      expect(t.heightSum).toBeCloseTo(sum, 6);
      expect(t.meanHeight).toBeCloseTo(sum / (hi - lo), 6);
      expect(t.bounds).toEqual(fragments[i]!.bounds);
      expect(t.peak!.height).toBe(Math.max(...values));
    }
    for (const region of model.regions) {
      const [lo, hi] = ranges[region.fragmentIndex]!;
      const rows = scene.placements.slice(lo, hi);
      const peak = region.peak!;
      const { chunk, kind, row } = peak.address!;
      expect(snapshot.chunks[chunk]![kind].entityIndex[row]).toBe(peak.rank);
      expect(peak).toMatchObject({
        u: scene.placements[peak.rank]!.u,
        v: scene.placements[peak.rank]!.v,
      });
      for (const omit of [true, false]) {
        expect(supports(region, omit)).toEqual(
          rows
            .filter((p) => !omit || p.entityId !== peak.id)
            .map(({ u, v }) => [u, v, 1, 1].join(','))
            .sort(),
        );
      }
      for (const cell of region.cells) {
        const u0 = cell.u + region.fragment.u;
        const v0 = cell.v + region.fragment.v;
        const group = rows.filter(
          ({ u, v }) => u >= u0 && u < u0 + cell.spanU && v >= v0 && v < v0 + cell.spanV,
        );
        const rest = group.filter((p) => p.entityId !== peak.id);
        const sum = (items: typeof rows) =>
          items.reduce((total, p) => total + heights[Number(p.entityId.slice(1))]!, 0);
        expect(cell.count).toBe(group.length);
        expect(cell.occupiedArea).toBe(group.length);
        expect(cell.heightSum).toBeCloseTo(sum(group), 6);
        expect(cell.blockCount).toBe(rest.length);
        expect(cell.blockHeight).toBeCloseTo(rest.length ? sum(rest) / rest.length : 0, 6);
      }
    }
    expect(b).toEqual(referenceB);
    b.cells.forEach((cell, index) => expect(cell).toBe(before[index]));
    a.cells.forEach((cell, index) => expect(cell.runs.buffer).toBe(buffers[index]));
    expect(a.bounds.maxHeightZ).toBe(4);
  }
  verify();
  for (const [height, winner] of [
    [1.44, 'n9'],
    [2.985, 'n0'],
    [3.98, 'n0'],
  ] as const) {
    const patch = model.preparePatch('n0', height)!;
    expect(patch.changes.map((change) => change.regionIndex)).toEqual([3, 2, 0]);
    const change = patch.changes[1]!;
    expect(change.peak.id).toBe(winner);
    expect(change.cells).toHaveLength(a.peak!.id === winner ? 1 : 2);
    verify();
    patch.commit();
    heights[0] = height;
    expect(a.peak!.id).toBe(winner);
    expect(model.preparePatch('n0', height)).toBeNull();
    verify();
  }
  expect(() => model.preparePatch('n0', 5)).toThrow(/height/);
  expect(() => model.preparePatch('absent', 0)).toThrow(/target/);
  verify();
});

it('distinguishes equal peaks and weights by object across uneven, unary and empty groups', () => {
  const scene = layoutGraph(flat(3)).scene;
  expect(summarize(packScene(scene), [7, 1, 1]).regions[0]!.meanHeight).toBe(3);
  expect(summarize(packScene(scene), [7, 5, 6]).regions[0]!.meanHeight).toBe(6);
  const graph = flat(4);
  const { scene: tree } = layoutGraph({
    ...graph,
    containers: [
      root,
      { id: 'wrap', parentId: 'R' },
      ...['one', 'three', 'empty'].map((id) => ({ id, parentId: 'wrap' })),
    ],
    nodes: graph.nodes.map((node, i) => ({ ...node, containerId: i ? 'three' : 'one' })),
  });
  const result = summarize(packScene(tree), [7, 1, 1, 1]);
  for (const i of [0, 1]) {
    expect(result.regions[result.regionByFragment[i]!]).toMatchObject({
      count: 4,
      occupiedArea: 4,
      meanHeight: 2.5,
      peak: { id: 'n0' },
    });
  }
  expect(result.regions[result.regionByFragment[4]!]).toMatchObject({
    count: 0,
    occupiedArea: 0,
    meanHeight: 0,
    density: 0,
    peak: null,
  });
  const empty = result.regions[result.regionByFragment[4]!]!;
  expect(empty).toMatchObject({ peak: null, cells: [] });
});

it('includes a direct landmark once and retains descendant and port bounds', () => {
  const { scene } = layoutGraph({
    ...flat(1),
    containers: [
      root,
      { id: 'child', parentId: 'R', ports: [{ id: 'p', u: 0, v: 1, side: 'uMin', z: 22 }] },
    ],
    nodes: [{ id: 'b:R', containerId: 'child' }],
    landmarks: [{ id: 'm', kind: 'mark', containerId: 'R', footprint: [3, 2], heightEnvelope: 4 }],
  });
  const result = buildSummaries(packScene(scene), ({ kind }) => (kind === 'nodes' ? 1 : 3));
  const region = result.regions[0]!;
  expect(region).toMatchObject({
    count: 2,
    occupiedArea: 7,
    meanHeight: 2,
    bounds: { maxHeightZ: 22 },
    peak: {
      id: 'm',
      landmarkKind: 'mark',
      spanU: 3,
      spanV: 2,
      rank: 1,
      address: { kind: 'landmarks' },
    },
  });
  expect(Math.max(...region.cells.map((cell) => cell.bounds.maxHeightZ))).toBe(4);
  expect(result.regions[result.regionByFragment[1]!]!.bounds.maxHeightZ).toBe(22);
  result.preparePatch('m', 0)!.commit();
  expect(region.peak!.id).toBe('b:R');
});

it('counts local centers once and divides only area across clipped cells and chunks', () => {
  const origin = 2 ** 52;
  const { scene } = layoutGraph(flat(3), { origin: { u: origin, v: 0 } });
  const sizes = [
    [1, 1],
    [2, 1],
    [3, 2],
  ] as const;
  const fixed: PlacedScene = {
    ...scene,
    nodes: scene.nodes.map((node, i) => ({ ...node, footprint: sizes[i]! })),
    fragments: [{ ...scene.fragments[0]!, spanU: 18, spanV: 7 }],
    placements: scene.placements.map((row, i) => ({
      ...row,
      u: origin + (i === 2 ? 15 : 7),
      v: i === 1 ? 4 : 1,
    })),
  };
  const region = summarize(packScene(fixed), [7, 6, 5]).regions[0]!;
  expect(
    region.cells.map((c) => [c.u, c.spanU, c.count, c.occupiedArea, c.heightSum, c.density]),
  ).toEqual([
    [0, 8, 1, 2, 7, 2 / 56],
    [8, 8, 1, 3, 6, 3 / 56],
    [16, 2, 1, 4, 5, 4 / 14],
  ]);
  expect(region.cells[1]!.bounds.minU).toBe(origin + 7);
  expect(region.cells[2]!.bounds.minU).toBe(origin + 15);
  expect(region.cells[0]!.blockCount).toBe(0);
  const sparse = packScene({
    ...fixed,
    placements: fixed.placements.map((row, i) => (i === 1 ? { ...row, u: origin + 3 } : row)),
    fragments: fixed.fragments.map((f) => ({ ...f, spanU: 128 })),
  });
  const model = summarize(sparse, [7, 6, 5]);
  expect(model.regions[0]!.cells).toHaveLength(3);
  expect(model.regions[0]!.cells[1]).toMatchObject({
    count: 0,
    occupiedArea: 2,
    meanHeight: 0,
    blockCount: 0,
  });
  model.preparePatch('n2', 8)!.commit();
  expect(model.regions[0]!.cells[2]!.blockCount).toBe(0);
  expect(model.regions[0]!.cells[0]!.blockCount).toBe(2);
});

it('keeps the physical grid when packing widens a primary at the near threshold', () => {
  const { scene } = layoutGraph(flat(3));
  const positions = [
    [3, 1],
    [19, 1],
    [20, 3],
  ] as const;
  function region(originU: number) {
    const snapshot = packScene({
      ...scene,
      origin: { u: originU, v: 0 },
      fragments: [{ ...scene.fragments[0]!, spanU: 128, spanV: 5 }],
      placements: scene.placements.map((row, i) => ({
        ...row,
        u: positions[i]![0],
        v: positions[i]![1],
      })),
    });
    return summarize(snapshot, [7, 2, 4]).regions[0]!;
  }
  const aligned = region(2);
  const widened = region(2 + 2 ** -23);
  expect(widened.bounds.maxU).toBeGreaterThan(128);
  expect(widened.bounds).toBe(widened.fragment.bounds);
  expect(widened.density).toBe(3 / (128 * 5));
  expect(widened.cells).toEqual(aligned.cells);
  expect(widened.cells.every((cell) => !cell.far)).toBe(true);
  expect(supports(widened, true)).toEqual(['19,1,1,1', '20,3,1,1']);
});

it('retains a tiny residual, re-elects a neighbor within one group and breaks zero ties by ID', () => {
  const snapshot = packScene(layoutGraph(flat(2, 2 ** 32)).scene);
  const tiny = 9.95e-8;
  const model = summarize(snapshot, [4273492480, tiny]);
  const region = model.regions[0]!;
  expect(region.cells[0]!.blockHeight).toBe(tiny);
  const patch = model.preparePatch('n0', 0)!;
  expect(patch.changes[0]!.cells).toEqual([0]);
  expect(patch.changes[0]!.nextCells[0]!.blockHeight).toBe(0);
  patch.commit();
  expect(region.peak!.id).toBe('n1');
  model.preparePatch('n1', 0)!.commit();
  expect(region.peak!.id).toBe('n0');
  expect(region.meanHeight).toBe(0);
});

it('preserves reductions and support under reordering of the source tables at fixed places', () => {
  const { scene } = layoutGraph(flat(64, 2 ** 32));
  const reversed = {
    ...scene,
    nodes: scene.nodes.slice().reverse(),
    placements: scene.placements.slice().reverse(),
  };
  function result(input: PlacedScene) {
    const snapshot = packScene(input);
    return buildSummaries(snapshot, ({ chunk, row }) => {
      const node = snapshot.nodes[snapshot.chunks[chunk]!.nodes.entityIndex[row]!]!;
      return node.id === 'n2' || node.id === 'n10' ? 2 ** 32 : 1e-7;
    }).regions[0]!;
  }
  const one = result(scene);
  const two = result(reversed);
  expect([one.peak!.id, two.peak!.id]).toEqual(['n10', 'n10']);
  expect(two.heightSum).toBe(one.heightSum);
  expect(two.cells).toEqual(one.cells);
});

it('updates a large forced-exact region without summing untouched cells', () => {
  const { scene } = layoutGraph({
    ...flat(2),
    containers: [root, { id: 'child', parentId: 'R' }],
  });
  // Direct objects straddle the child, forcing exact coverage across 257 cells.
  const spanU = 257 * 8;
  const snapshot = packScene({
    ...scene,
    nodes: [{ ...scene.nodes[0]!, footprint: [spanU, 1] }, scene.nodes[1]!],
    fragments: [
      { ...scene.fragments[0]!, spanU, spanV: 8 },
      { ...scene.fragments[1]!, u: 2, v: 2 },
    ],
    placements: scene.placements.map((row, i) => ({ ...row, u: 0, v: i * 7 })),
  });
  const model = buildSummaries(snapshot, () => 1);
  const direct = model.regions.find((region) => region.kind === 'direct')!;
  expect(direct.cells).toHaveLength(257);
  const untouched = direct.cells[1]!;
  expect(untouched.far).toBe(false);
  let reads = 0;
  const { heightSum } = untouched;
  Object.defineProperty(untouched, 'heightSum', {
    get() {
      reads++;
      return heightSum;
    },
  });
  model.preparePatch('n0', 2)!.commit();
  expect(reads).toBe(0);
  expect(direct.heightSum).toBe(3);
});

it('updates a bounded reduction path for a wide leaf and iterates through deep wrappers', () => {
  const wide = packScene(layoutGraph(flat(4096)).scene);
  const model = buildSummaries(wide, () => 1);
  const patch = model.preparePatch('n0', 0)!;
  expect(patch.visited).toBeLessThan(150);
  patch.commit();
  expect(model.regions[0]!.peak!.id).toBe('n1');
  const count = 10000;
  const deep = layoutGraph({
    ...flat(1),
    containers: Array.from({ length: count }, (_, i) => ({
      id: String(i),
      parentId: i ? String(i - 1) : null,
    })),
    nodes: [{ id: 'deep', containerId: String(count - 1) }],
  });
  const snapshot = packScene(deep.scene);
  const wrappers = buildSummaries(snapshot, () => 1);
  expect(wrappers.regions).toHaveLength(count);
  const shared = wrappers.regions[0]!.cells;
  expect(wrappers.regions.every((part) => part.cells === shared && part.end === count)).toBe(true);
  const change = wrappers.preparePatch('deep', 0)!;
  expect(change.changes).toHaveLength(count);
  expect(change.visited).toBe(count + 2);
  change.commit();
  expect(wrappers.regions[0]).toMatchObject({ count: 1, peak: { id: 'deep', height: 0 } });
  const selector = createSelector(buildTargetIndex(snapshot), wrappers);
  const selected = selector.select(
    createViewportCamera({ mode: 'plan', widthCss: 64, heightCss: 64, zoom: 3 }),
    100_000,
    { id: null, revision: 0 },
    { cost: () => 1 },
  );
  expect(selected.active).toHaveLength(count);
});

it('rejects invalid regions and inconsistent ownership, while accepting edges without routes', () => {
  const { scene } = layoutGraph(summaryGraph());
  const edge = { id: 'e', source: { entityId: 'n0' }, target: { entityId: 'n1' }, directed: false };
  const snapshot = packScene({ ...scene, edges: [edge] });
  const model = buildSummaries(snapshot, () => 1);
  const a = model.regions[model.regionByFragment[1]!]!;
  expect(a.count).toBe(12);
  const patch = model.preparePatch('n12', 3)!;
  expect(patch.changes.map((change) => change.regionIndex)).toEqual([1, 0]);
  patch.commit();
  expect(model.regions[0]!.peak!.id).toBe('n12');
  expect(a.peak!.id).toBe('n0');
  const fragments = snapshot.fragments.map((f) =>
    f.logicalContainerId === 'A1' ? { ...f, spatialHostId: 'B' } : f,
  );
  expect(() => buildSummaries({ ...snapshot, fragments }, () => 1)).toThrow(/ownership/);
  const narrow = snapshot.fragments.map((f) =>
    f.logicalContainerId === 'A' ? { ...f, bounds: { ...f.bounds, maxHeightZ: 3 } } : f,
  );
  expect(() => buildSummaries({ ...snapshot, fragments: narrow }, () => 1)).toThrow(
    /bounds exclude a descendant/,
  );
  const points = [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
  ];
  for (const withPath of [
    { ...scene, edges: [edge], routes: [{ edgeId: 'e', points }] },
    { ...scene, corridors: [{ id: 'p', points }] },
  ]) {
    expect(() => buildSummaries(packScene(withPath), () => 1)).toThrow(/corridors/);
  }
});

it('checks containment, integer grid and disjoint interiors, allowing a shared boundary', () => {
  const { scene } = layoutGraph({
    ...flat(2),
    containers: [root, { id: 'left', parentId: 'R' }, { id: 'right', parentId: 'R' }],
  });
  const [first, second] = scene.placements;
  const [outer, left, right] = scene.fragments;
  const make = (input: Partial<PlacedScene>) =>
    buildSummaries(packScene({ ...scene, ...input }), () => 1);
  const replace = (change: Partial<PlacedScene['placements'][number]>) =>
    make({ placements: [{ ...first!, ...change }, second!] });
  expect(() => replace({ baseZ: 1 })).toThrow(/grounded/);
  expect(() => replace({ u: 0.25 })).toThrow(/integer/);
  const nodes = [{ ...scene.nodes[0]!, footprint: [0.5, 1] as const }, scene.nodes[1]!];
  expect(() => make({ nodes })).toThrow(/integer/);
  expect(() => replace({ u: outer!.spanU })).toThrow(/outside/);
  expect(() => replace({ u: left!.u, v: left!.v })).toThrow(/Overlapping/);
  expect(() => replace({ u: second!.u, v: second!.v })).toThrow(/Overlapping/);
  expect(() => replace({ u: second!.u - 1, v: second!.v })).not.toThrow();
  expect(() => make({ fragments: [outer!, { ...left!, u: outer!.spanU }, right!] })).toThrow(
    /outside/,
  );
  const overlap = { ...right!, u: left!.u, v: left!.v };
  expect(() => make({ fragments: [outer!, left!, overlap] })).toThrow(/Overlapping/);
});

it('yields during a wide sibling sweep before reporting overlapping interiors', () => {
  const { scene } = layoutGraph(flat(4097));
  const first = scene.placements[0]!;
  const boxes = scene.placements.map((row, i) => ({
    u: i === 4096 ? first.u : row.u,
    v: i === 4096 ? first.v : row.v,
    spanU: 1,
    spanV: 1,
  }));
  const steps = checkDisjointSteps(boxes, []);
  let pauses = 0;
  expect(() => {
    while (!steps.next().done) {
      pauses++;
    }
  }).toThrow(/Overlapping/);
  expect(pauses).toBeGreaterThan(1);
});

it('bounds comparisons per step and preserves ties across uneven runs', () => {
  const items = Array.from({ length: 32_771 }, (_, index) => ({ index, key: (index * 37) % 73 }));
  const expected = items.slice().sort((a, b) => a.key - b.key);
  let comparisons = 0;
  const steps = stableSort(items, (a, b) => {
    comparisons++;
    return a.key - b.key;
  });
  for (;;) {
    comparisons = 0;
    const result = steps.next();
    expect(comparisons).toBeLessThan(16_384);
    if (result.done) {
      expect(result.value).toEqual(expected);
      break;
    }
  }
});

it('partitions only wide lists and keeps crossing landmarks whole across chunk boundaries', () => {
  const small = buildSummaries(packScene(layoutGraph(flat(256)).scene), () => 1);
  expect(small.regions).toHaveLength(1);
  expect(small.regions[0]!.rows).toHaveLength(256);
  expect(small.regions[0]!.cells.every((cell) => !cell.far)).toBe(true);
  const { scene } = layoutGraph({
    ...flat(256),
    landmarks: [{ id: 'm', kind: 'mark', containerId: 'R', footprint: [3, 2], heightEnvelope: 9 }],
  });
  const shifted = {
    ...scene,
    placements: scene.placements.map((row) => (row.entityId === 'm' ? { ...row, u: 15 } : row)),
  };
  const make = (origin: number) =>
    buildSummaries(packScene({ ...shifted, origin: { u: origin, v: origin } }), ({ kind }) =>
      kind === 'landmarks' ? 9 : 1,
    );
  const first = make(0);
  const second = make(9);
  expect(first.regions[0]!.peak!.address).not.toEqual(second.regions[0]!.peak!.address);
  const parts = (model: typeof first) =>
    model.regions.map(({ rows, parent, level, tileU, tileV, count, cells, bounds }) => ({
      rows,
      parent,
      level,
      tileU,
      tileV,
      count,
      cells,
      bounds,
    }));
  expect(parts(second)).toEqual(parts(first));
  expect(first.regions[0]!.children.length).toBeGreaterThan(1);
  expect(first.regions[0]!.cells.every((cell) => cell.far)).toBe(true);
  expect(first.regions.flatMap((part) => part.rows).sort((a, b) => a - b)).toEqual(
    Array.from({ length: 257 }, (_, i) => i),
  );
  const places = new Map(shifted.placements.map((row) => [row.entityId, row]));
  const byRank = [...shifted.nodes, ...shifted.landmarks].map(({ id }) => places.get(id)!);
  for (const { rows } of first.regions) {
    const positions = rows.map((rank) => byRank[rank]!);
    expect(positions).toEqual(positions.toSorted((a, b) => a.v - b.v || a.u - b.u));
  }
  const leaf = first.regions[first.regionByRank[256]!]!;
  expect(leaf).toMatchObject({
    kind: 'direct',
    tileU: 0,
    // The footprint crosses u=16. The fallback separates at an unobstructed
    // lane instead of leaving two summary rectangles on top of each other.
    level: 1,
    bounds: { maxU: 32, maxHeightZ: 9 },
    peak: { id: 'm', rank: 256, u: 15, containerId: 'R', fragmentId: 'p:R' },
  });
  for (const index of first.regions[leaf.parent]!.children) {
    const sibling = first.regions[index]!;
    if (sibling !== leaf) {
      expect(
        sibling.bounds.minU >= leaf.bounds.maxU ||
          sibling.bounds.maxU <= leaf.bounds.minU ||
          sibling.bounds.minV >= leaf.bounds.maxV ||
          sibling.bounds.maxV <= leaf.bounds.minV,
      ).toBe(true);
    }
  }
  expect(supports(leaf, false)).toContain('15,1,3,2');
  expect(supports(leaf, true)).not.toContain('15,1,3,2');
});

it('bounds broad primary groups and separates a mixed owner’s direct objects', () => {
  for (const n of [8, 9, 256, 257]) {
    const children = Array.from({ length: n }, (_, i) => ({ id: 'c' + i, parentId: 'R' }));
    const { scene } = layoutGraph({
      ...flat(1),
      containers: [root, ...children],
      landmarks: [{ id: 'b:R', kind: 'mark', containerId: 'R', footprint: [3, 2] }],
    });
    const model = buildSummaries(packScene(scene), () => 1);
    const top = model.regions[0]!;
    if (n <= 8) {
      expect(top.children.length).toBe(n + 1);
    } else {
      expect(top.children.length).toBeGreaterThanOrEqual(2);
      expect(top.children.length).toBeLessThanOrEqual(5);
    }
    expect(model.regions[top.children.at(-1)!]!.kind).toBe('direct');
    expect(model.regions.filter((part) => part.kind === 'primary')).toHaveLength(n + 1);
    expect(model.regions[model.regionByRank[0]!]).toMatchObject({
      kind: 'direct',
      id: 'R',
      count: 2,
      extent: 2,
      parent: 0,
      occupiedArea: 7,
      peak: { id: 'b:R', containerId: 'R', fragmentId: 'p:R' },
    });
    expect(model.regionByRank[0]).toBe(model.regionByRank[1]);
    for (const [index, part] of model.regions.entries()) {
      if (part.kind === 'group') {
        expect(part.count).toBe(0);
        expect(part.children.length).toBeGreaterThan(1);
        expect(part.children.length).toBeLessThanOrEqual(part.level ? 4 : 8);
        if (part.level === 0) {
          const positions = part.children.map((child) => model.regions[child]!.fragment);
          expect(positions).toEqual(positions.toSorted((a, b) => a.v - b.v || a.u - b.u));
        }
      }
      for (const child of part.children) {
        expect(model.regions[child]!.parent).toBe(index);
        expect(model.regions[child]!.end).toBeLessThanOrEqual(part.end);
      }
    }
  }
});

it(
  'bounds distant supports across a 100k pyramid and patches only one path',
  { timeout: 30_000 },
  () => {
    const { scene } = layoutGraph({
      ...flat(0),
      nodes: Array.from({ length: 100_000 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'R',
        heightEnvelope: i === 0 ? 4 : 1,
        attributes: { metric: i === 0 ? 1 : 0 },
      })),
    });
    const snapshot = packScene(scene);
    // Keep only one pyramid alive alongside the independent source traversal.
    const model = checkFlatCoverage(scene, snapshot);
    const root = model.regions[0]!;
    checkFlatBlocks(scene, model);
    expect(snapshot.chunks).toHaveLength(1764);
    expect(root).toMatchObject({ count: 100_000, occupiedArea: 100_000, peak: { id: 'n0' } });
    expect(root.cells.every((cell) => cell.far)).toBe(true);
    function verifySupport() {
      let exact = 0;
      for (const { cells, children, count } of model.regions) {
        expect(cells.length).toBeLessThanOrEqual(256);
        expect(cells.reduce((n, cell) => n + cell.count, 0)).toBe(count);
        if (cells[0]!.far) {
          expect(cells.every((cell) => cell.runs.length <= 4 * RUN_STRIDE)).toBe(true);
        } else if (!children.length) {
          for (const cell of cells) {
            for (let i = 5; i < cell.runs.length; i += RUN_STRIDE) {
              exact += cell.runs[i]!;
            }
          }
        }
      }
      expect(exact).toBe(100_000);
    }
    verifySupport();
    const path = [];
    for (let i = model.regionByRank[0]!; i >= 0; i = model.regions[i]!.parent) {
      path.push(i);
    }
    expect(path.length).toBeGreaterThan(4);
    const neighbor = model.regions[model.regionByRank[99999]!]!;
    const before = structuredClone(neighbor);
    const oldBounds = model.regions.map((part) => part.bounds);
    for (const [height, winner] of [
      [0, 'n1'],
      [Math.fround(0.995) * 4, 'n0'],
    ] as const) {
      const patch = model.preparePatch('n0', height)!;
      expect(patch.visited).toBeLessThan(250);
      expect(patch.changes.map((change) => change.regionIndex)).toEqual(path);
      expect(root.peak!.id).not.toBe(winner);
      patch.commit();
      expect(root.peak!.id).toBe(winner);
      expect(neighbor).toEqual(before);
      expect(model.regions.every((part, i) => part.bounds === oldBounds[i])).toBe(true);
      verifySupport();
    }
  },
);

it('clips residuals around a promoted footprint and updates every intersected cell', () => {
  for (const origin of [-1_000_000, 1_000_000]) {
    const { scene } = layoutGraph(flat(5), { origin: { u: origin, v: origin } });
    const boxes = [
      [4, 4, 2, 2],
      [1, 1, 1, 1],
      [8, 8, 1, 1],
      [19, 1, 22, 2],
      [51, 1, 3, 4],
    ] as const;
    const snapshot = packScene({
      ...scene,
      fragments: [{ ...scene.fragments[0]!, spanU: 160, spanV: 10 }],
      nodes: scene.nodes.map((row, i) => ({ ...row, footprint: [boxes[i]![2], boxes[i]![3]] })),
      placements: scene.placements.map((row, i) => ({
        ...row,
        u: origin + boxes[i]![0],
        v: origin + boxes[i]![1],
      })),
    });
    const heights = [7, 1, 3, 5, 4];
    const model = summarize(snapshot, heights);
    const root = model.regions[0]!;
    expect(
      root.cells.map((c) => [
        c.u,
        c.count,
        c.occupiedArea,
        c.heightSum,
        c.maxHeight,
        c.blockCount,
        c.blockHeight,
      ]),
    ).toEqual([
      [0, 3, 6, 11, 7, 2, 2],
      [10, 0, 2, 0, 0, 1, 5],
      [20, 0, 20, 0, 0, 1, 5],
      [30, 1, 20, 5, 5, 1, 5],
      [40, 0, 2, 0, 0, 1, 5],
      [50, 1, 12, 4, 4, 1, 4],
    ]);
    expect([...root.cells[0]!.runs]).toEqual([
      1, 1, 8, 3, 0, 1, 1, 6, 8, 3, 0, 1, 1, 4, 3, 2, 0, 1, 6, 4, 3, 2, 0, 1,
    ]);
    expect([...root.cells[4]!.runs]).toEqual([40, 1, 1, 2, 0, 1]);
    expect([...root.cells[5]!.runs]).toEqual([51, 1, 3, 4, 0, 1]);
    const old = structuredClone(root.cells);
    const patch = model.preparePatch('n3', 8)!;
    expect(root.cells).toEqual(old);
    expect(patch.changes[0]!.cells).toEqual([0, 1, 2, 3, 4]);
    patch.commit();
    heights[3] = 8;
    expect(root.cells).toEqual(summarize(snapshot, heights).regions[0]!.cells);
    expect(root.cells.slice(1, 5).every((c) => !c.runs.length && !c.blockCount)).toBe(true);
    expect([...root.cells[0]!.runs]).toEqual([1, 1, 8, 8, 0, 1]);
    model.preparePatch('n3', 5)!.commit();
    expect(root.cells).toEqual(old);
  }
});

it('preserves tiny residuals and incrementally re-elects winners in dense far cells', () => {
  const count = 2048;
  const { scene } = layoutGraph(flat(count, 2 ** 32));
  const snapshot = packScene({ ...scene, fragments: [{ ...scene.fragments[0]!, spanU: 4096 }] });
  const tiny = 2 ** -40;
  const heights = Array<number>(count).fill(tiny);
  heights[0] = 2 ** 32;
  const model = summarize(snapshot, heights);
  const root = model.regions[0]!;
  expect(root.cells).toHaveLength(1);
  expect(root.cells[0]).toMatchObject({
    far: true,
    count,
    blockCount: count - 1,
    blockHeight: tiny,
  });
  for (const [rank, height] of [
    [560, 3],
    [1732, 5],
    [0, tiny],
    [1732, tiny],
    [77, 4],
    [560, 4],
  ] as const) {
    const patch = model.preparePatch('n' + rank, height)!;
    expect(patch.visited).toBeLessThan(200);
    patch.commit();
    heights[rank] = height;
    const fresh = summarize(snapshot, heights);
    for (const { regionIndex } of patch.changes) {
      expect(model.regions[regionIndex]).toEqual(fresh.regions[regionIndex]);
    }
  }
  expect(root.peak?.id).toBe('n560');
});

it('streams complete and partial reduction levels in the same order as the editable model', () => {
  for (const count of [1, 255, 256, 257, 4095, 4096, 4097, 4353]) {
    const { scene } = layoutGraph(flat(count));
    const snapshot = packScene({ ...scene, fragments: [{ ...scene.fragments[0]!, spanU: 4096 }] });
    const heights = scene.nodes.map((_, i) => (i === count - 1 ? 7 : (i % 13) / 7));
    const { regions } = summarize(snapshot, heights);
    const region = regions[0]!;
    const items = regions.flatMap(({ rows }) =>
      rows.map((rank) => {
        const row = scene.placements[rank]!;
        return { ...row, id: row.entityId, height: heights[rank]!, spanU: 1, spanV: 1 };
      }),
    );
    expect(region.cells).toHaveLength(1);
    expect(
      buildStaticGrid(region.fragment, region.bounds, items, 0, items.length, region.peak, false),
    ).toEqual(region.cells);
  }
});

it('leaves far grids untouched when preparePatch is discarded without commit and handles dense multi-cell buckets', () => {
  const count = 1100;
  const graph: LayoutGraph = {
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: count }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: 5,
      footprint: i === 0 ? ([48, 12] as const) : ([1, 1] as const),
    })),
    landmarks: [],
    edges: [],
  };
  const { scene } = layoutGraph(graph, { minFreeSlots: 0 });
  // Widen the primary fragment so step = 32 and n0 spans >= 2 dense far buckets (> 16 members each).
  const snapshot = packScene({ ...scene, fragments: [{ ...scene.fragments[0]!, spanU: 512 }] });
  const heights = scene.nodes.map((_, i) => (i === 0 ? 5 : i === 500 ? 4.5 : 1 + (i % 5) * 0.2));
  const model = summarize(snapshot, heights);
  const root = model.regions[0]!;
  expect(root).not.toHaveProperty('exact');
  expect(root).not.toHaveProperty('cullingBounds');
  expect(root.cells[0]!.far).toBe(true);
  const n0 = scene.placements.find((p) => p.entityId === 'n0')!;
  const touched = root.cells.filter(
    (c) =>
      c.bounds.minU < n0.u + 48 &&
      c.bounds.maxU > n0.u &&
      c.bounds.minV < n0.v + 12 &&
      c.bounds.maxV > n0.v,
  );
  // Prove n0 intersects at least two dense buckets with > 16 members (levels.length >= 2).
  expect(touched.filter((c) => c.count > 16).length).toBeGreaterThanOrEqual(2);
  const before = structuredClone(root.cells);
  const beforePeak = structuredClone(root.peak);

  // Discard a multi-cell peak demotion (which would elect n500 in another dense bucket) without commit.
  const discarded = model.preparePatch('n0', 0.5)!;
  expect(discarded.changes.length).toBeGreaterThan(0);
  expect(root.cells).toEqual(before);
  expect(root.peak).toEqual(beforePeak);

  // Commit edits on nodes in DIFFERENT FANOUT-16 leaf groups (at >= 1, via findLastIndex / high v)
  // in BOTH dense buckets touched by n0: reduce(levels[0], 0, at, value) must read untouched levels[0][0],
  // so any leaked in-place mutation from the discarded n0 patch immediately breaks parity.
  for (const [bIndex, bucketCell] of touched.slice(0, 2).entries()) {
    const siblingIndex = scene.placements.findLastIndex(
      (p, idx) =>
        idx > 0 &&
        idx !== 500 &&
        p.u >= bucketCell.bounds.minU &&
        p.u < bucketCell.bounds.maxU &&
        p.v >= bucketCell.bounds.minV + 16 &&
        p.v < bucketCell.bounds.maxV,
    );
    expect(siblingIndex).toBeGreaterThan(16);
    const siblingId = scene.placements[siblingIndex]!.entityId;
    const siblingRank = scene.nodes.findIndex((node) => node.id === siblingId);
    const nextHeight = 2.75 + bIndex * 0.25;
    model.preparePatch(siblingId, nextHeight)!.commit();
    heights[siblingRank] = nextHeight;
    const afterSibling = summarize(snapshot, heights);
    expect(root.peak).toEqual(afterSibling.regions[0]!.peak);
    expect(root.peak?.id).toBe('n0');
    expect(root.cells).toEqual(afterSibling.regions[0]!.cells);
  }

  // Finally commit the multi-cell peak demotion on n0 across its dense buckets and verify parity.
  model.preparePatch('n0', 0.25)!.commit();
  heights[0] = 0.25;
  const fresh = summarize(snapshot, heights);
  expect(root.peak).toEqual(fresh.regions[0]!.peak);
  expect(root.peak?.id).toBe('n500');
  expect(root.cells).toEqual(fresh.regions[0]!.cells);
});
