import { expect, it } from 'vitest';
import {
  layoutGraph,
  packScene,
  type LayoutGraph,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import { buildSummaries, RUN_STRIDE, type SummaryRegion } from '../src/layout/summary.js';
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
    ['R'],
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
  const ids = ['B', 'A'];
  const heights: number[] = scene.nodes.map((_, i) =>
    i === 0 ? 3.98 : i === 9 || i === 12 ? 2.985 : 0.36,
  );
  const model = buildSummaries(
    snapshot,
    ids,
    ({ chunk, kind, row }) => heights[snapshot.chunks[chunk]![kind].entityIndex[row]!]!,
  );
  ids.length = 0;
  expect([...model.regionByFragment]).toEqual([-1, 0, 0, 0, 1]);
  const a = model.regions[0]!;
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
    extent: 1,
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
      const t = model.totals[i]!;
      const values = heights.slice(lo, hi);
      const sum = values.reduce((n, h) => n + h, 0);
      expect(t.count).toBe(hi - lo);
      expect(t.occupiedArea).toBe(hi - lo);
      expect(t.heightSum).toBeCloseTo(sum, 6);
      expect(t.meanHeight).toBeCloseTo(sum / (hi - lo), 6);
      expect(t.bounds).toBe(fragments[i]!.bounds);
      expect(t.peak!.height).toBe(Math.max(...values));
    }
    for (const region of model.regions) {
      const rows = region === a ? scene.placements.slice(0, 12) : scene.placements.slice(12);
      const peak = region.peak!;
      const { chunk, kind, row } = peak.address;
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
    expect(patch.peak!.id).toBe(winner);
    expect(patch.cells).toHaveLength(a.peak!.id === winner ? 1 : 2);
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
  expect(summarize(packScene(scene), [7, 1, 1]).totals[0]!.meanHeight).toBe(3);
  expect(summarize(packScene(scene), [7, 5, 6]).totals[0]!.meanHeight).toBe(6);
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
    expect(result.totals[i]).toMatchObject({
      count: 4,
      occupiedArea: 4,
      meanHeight: 2.5,
      peak: { id: 'n0' },
    });
  }
  expect(result.totals[4]).toMatchObject({
    count: 0,
    occupiedArea: 0,
    meanHeight: 0,
    density: 0,
    peak: null,
  });
  const empty = buildSummaries(packScene(tree), ['empty'], () => 0).regions[0]!;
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
  const result = buildSummaries(packScene(scene), ['R'], ({ kind }) => (kind === 'nodes' ? 1 : 3));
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
  expect(region.cells.every((cell) => cell.bounds.maxHeightZ === 22)).toBe(true);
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
    fragments: fixed.fragments.map((f) => ({ ...f, spanU: 8000 })),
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

it('retains a tiny residual, re-elects a neighbor within one group and breaks zero ties by ID', () => {
  const snapshot = packScene(layoutGraph(flat(2, 2 ** 32)).scene);
  const tiny = 9.95e-8;
  const model = summarize(snapshot, [4273492480, tiny]);
  const region = model.regions[0]!;
  expect(region.cells[0]!.blockHeight).toBe(tiny);
  const patch = model.preparePatch('n0', 0)!;
  expect(patch.cells).toEqual([0]);
  expect(patch.nextCells[0]!.blockHeight).toBe(0);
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
    return buildSummaries(snapshot, ['R'], ({ chunk, row }) => {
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

it('updates a bounded reduction path for a wide leaf and iterates through deep wrappers', () => {
  const wide = packScene(layoutGraph(flat(4096)).scene);
  const model = buildSummaries(wide, ['R'], () => 1);
  const patch = model.preparePatch('n0', 0)!;
  expect(patch.visited).toBeLessThan(100);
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
  const wrappers = buildSummaries(packScene(deep.scene), ['0'], () => 1);
  wrappers.preparePatch('deep', 0)!.commit();
  expect(wrappers.regions[0]).toMatchObject({ count: 1, peak: { id: 'deep', height: 0 } });
});

it('rejects invalid regions and inconsistent ownership, while accepting edges without routes', () => {
  const { scene } = layoutGraph(summaryGraph());
  const edge = { id: 'e', source: { entityId: 'n0' }, target: { entityId: 'n1' }, directed: false };
  const snapshot = packScene({ ...scene, edges: [edge] });
  const model = buildSummaries(snapshot, ['A'], () => 1);
  const a = model.regions[0]!;
  expect(a.count).toBe(12);
  const outside = model.preparePatch('n12', 3)!;
  expect(outside).toMatchObject({ regionIndex: -1, cells: [], peak: null });
  outside.commit();
  expect(model.totals[0]!.peak!.id).toBe('n12');
  expect(a.peak!.id).toBe('n0');
  for (const ids of [null, new Array<string>(1), ['b:A'], ['n0'], ['A', 'A'], ['A2', 'A']]) {
    expect(() => buildSummaries(snapshot, ids as string[], () => 1)).toThrow(/summary/i);
  }
  const hole = new Array<string>(1);
  const inherited = ['A'];
  let reads = 0;
  Object.defineProperty(inherited, 0, {
    get() {
      reads++;
      return 'A';
    },
  });
  Object.setPrototypeOf(hole, inherited);
  expect(() => buildSummaries(snapshot, hole, () => 1)).toThrow(/summary/i);
  expect(reads).toBe(0);
  const fragments = snapshot.fragments.map((f) =>
    f.logicalContainerId === 'A1' ? { ...f, spatialHostId: 'B' } : f,
  );
  expect(() => buildSummaries({ ...snapshot, fragments }, ['A', 'A1'], () => 1)).toThrow(
    /ownership/,
  );
  const narrow = snapshot.fragments.map((f) =>
    f.logicalContainerId === 'A' ? { ...f, bounds: { ...f.bounds, maxHeightZ: 3 } } : f,
  );
  expect(() => buildSummaries({ ...snapshot, fragments: narrow }, ['A'], () => 1)).toThrow(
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
    expect(() => buildSummaries(packScene(withPath), ['A'], () => 1)).toThrow(/corridors/);
  }
});

it('checks containment, integer grid and disjoint interiors, allowing a shared boundary', () => {
  const { scene } = layoutGraph({
    ...flat(2),
    containers: [root, { id: 'left', parentId: 'R' }, { id: 'right', parentId: 'R' }],
  });
  const [first, second] = scene.placements;
  const [outer, left, right] = scene.fragments;
  const make = (input: Partial<PlacedScene>, ids = ['R']) =>
    buildSummaries(packScene({ ...scene, ...input }), ids, () => 1);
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
  for (const ids of [['R'], ['left', 'right']]) {
    const overlap = { ...right!, u: left!.u, v: left!.v };
    expect(() => make({ fragments: [outer!, left!, overlap] }, ids)).toThrow(/Overlapping/);
  }
});
