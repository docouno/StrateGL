import { expect, it, vi } from 'vitest';
import { layoutGraph, packScene } from '../src/layout.js';
import { prepareGraph, readGraph } from '../src/layout/graph.js';
import * as grid from '../src/layout/grid.js';
import { planLayout, planLayoutFromColumns } from '../src/layout/layout-graph.js';
import { packGraphColumns } from '../src/layout/pack.js';
import { measure } from '../src/layout/shelves.js';
import { drain } from '../src/layout/steps.js';
import { partitionSteps } from '../src/layout/summary-partition.js';
import * as sort from '../src/layout/summary-sort.js';
import { buildSummaryTreeSteps } from '../src/layout/summary-tree.js';
import { produceGraphFromColumns } from '../src/progressive/produce.js';
import { localLinks, weightedOrder } from '../src/layout/weighted-order.js';
import { extractGraphColumns, type GraphColumns } from '../src/worker/input.js';
import { defaultPrismsHeightSpec } from '../src/world/heights.js';

function layoutShape(columns: GraphColumns) {
  const { containers, parents, owners, spanU, spanV, edges } = columns;
  return { containers, parents, owners, spanU, spanV, edges };
}

it('keeps leaf grids and portal links only on the full placement plan and layout', () => {
  const graph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [
      { id: 'a', containerId: 'root' },
      { id: 'b', containerId: 'child' },
      { id: 'c', containerId: 'child' },
    ],
    landmarks: [],
    edges: [],
  };
  const options = { origin: { u: 77, v: -35 } };
  const plan = planLayout(readGraph(graph), options);
  const layout = layoutGraph(graph, options);
  expect(plan.leaves).toHaveLength(2);
  expect(plan.portalLinks).toHaveLength(2);
  expect(layout.leaves).toEqual(plan.leaves);
  expect(layout.portalLinks).toEqual(plan.portalLinks);
  const { columns } = drain(extractGraphColumns(graph, defaultPrismsHeightSpec()));
  const core = drain(planLayoutFromColumns(layoutShape(columns), options));
  expect(core).not.toHaveProperty('leaves');
  expect(core).not.toHaveProperty('portalLinks');
  expect(core.groups).toEqual(plan.groups);
  expect(core.fragments).toEqual(plan.fragments);
});

it('shares the slice budget across leaves during both packing and grouping', () => {
  const children = Array.from({ length: 100 }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
  const graph = {
    containers: [{ id: 'root', parentId: null }, ...children],
    nodes: Array.from({ length: 10_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'c' + Math.floor(i / 100),
    })),
    landmarks: [],
    edges: [],
  };
  const { columns } = drain(extractGraphColumns(graph, defaultPrismsHeightSpec()));
  let members = 0;
  const spanU = new Proxy(columns.spanU, {
    get(spans, key): unknown {
      members++;
      return Reflect.get(spans, key);
    },
  });
  // Each child port is checked once, just before grouping that leaf's units.
  let leaves = 0;
  const port = {
    get id() {
      leaves++;
      return 'p';
    },
    side: 'uMin' as const,
    u: 0,
    v: 0,
    z: 0,
  };
  const containerPorts = [undefined, ...children.map(() => [port])];
  const steps = planLayoutFromColumns({ ...layoutShape(columns), spanU, containerPorts });
  for (;;) {
    const beforeMembers = members;
    const beforeLeaves = leaves;
    const result = steps.next();
    expect(members - beforeMembers).toBeLessThanOrEqual(2048);
    // Each unit consumes a coordinate pair and a member copy.
    expect(leaves - beforeLeaves).toBeLessThanOrEqual(Math.ceil(2048 / (2 * 100)));
    if (result.done) {
      break;
    }
  }
  expect(members).toBe(graph.nodes.length);
  expect(leaves).toBe(children.length);
});

it('pauses within sibling ordering and shelf trials, keeping source order for ties', () => {
  const children = Array.from({ length: 8193 }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
  const input = {
    containers: [{ id: 'root', parentId: null }, ...children],
    nodes: [],
    landmarks: [],
    edges: [],
  };
  const graph = prepareGraph(readGraph(input));
  const root = graph.order[0]!;
  let reads = 0;
  for (const [i, child] of root.children.entries()) {
    child.spanU = 1 + (i % 5);
    Object.defineProperty(child, 'spanV', {
      get() {
        reads++;
        return 1 + ((i * 37) % 13);
      },
    });
  }
  const expected = root.children.slice().sort((a, b) => b.spanV - a.spanV || b.spanU - a.spanU);
  const steps = measure(root, graph, {});
  for (;;) {
    reads = 0;
    const result = steps.next();
    // Two height reads per comparison, one per box on each shelf pass.
    expect(reads).toBeLessThan(24_000);
    if (result.done) {
      break;
    }
  }
  const placed = root.children.slice().sort((a, b) => a.v - b.v || a.u - b.u);
  expect(placed.map((g) => g.container.id)).toEqual(expected.map((g) => g.container.id));
  expect(root.children.map((g) => g.container.id)).toEqual(children.map((c) => c.id));
});

it('pauses while grouping children around a direct row in a mixed container', () => {
  const children = Array.from({ length: 8192 }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
  const { scene } = layoutGraph({
    containers: [{ id: 'root', parentId: null }, ...children],
    nodes: [{ id: 'a', containerId: 'root' }],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(scene);
  const seen = new Set<string>();
  for (const child of snapshot.fragments.slice(1)) {
    const u = child.u;
    Object.defineProperty(child, 'u', {
      get() {
        seen.add(child.fragmentId);
        return u;
      },
    });
  }
  const { u, v } = scene.placements[0]!;
  const steps = buildSummaryTreeSteps(snapshot, [
    [{ rank: 0, id: 'a', u, v, spanU: 1, spanV: 1, heightEnvelope: 1 }],
  ]);
  for (;;) {
    seen.clear();
    const result = steps.next();
    expect(seen.size).toBeLessThan(children.length);
    if (result.done) {
      break;
    }
  }
});

it('bounds box reads while separating multi-cell footprints across a quadrant cut', () => {
  const size = 65536;
  // One offset box makes the two quadrant bounds overlap despite the clear horizontal lanes.
  const entries = Array.from({ length: size / 4 }, (_, i) => ({
    u: i === 1 ? size / 2 : size / 2 - 2,
    v: i * 4,
    spanU: 4,
    spanV: 4,
  }));
  const part = () => ({
    level: 0,
    tileU: 0,
    tileV: 0,
    bounds: { minU: 0, minV: 0, minZ: 0, maxU: size, maxV: size, maxHeightZ: 1 },
  });
  let reads = 0;
  const steps = partitionSteps(
    { u: 0, v: 0, spanU: size, spanV: size },
    entries,
    256,
    (item) => {
      reads++;
      return item;
    },
    part,
    part,
    () => {
      throw new Error('Expected a free lane');
    },
  );
  for (;;) {
    reads = 0;
    const result = steps.next();
    expect(reads).toBeLessThanOrEqual(4096);
    if (result.done) {
      break;
    }
  }
});

it('pauses every 1024 chunks while sizing the column pools', () => {
  const graph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'wide', containerId: 'root', footprint: [16 * 1100 - 2, 1] as const }],
    landmarks: [],
    edges: [],
  };
  const { columns } = drain(extractGraphColumns(graph, defaultPrismsHeightSpec()));
  const plan = drain(planLayoutFromColumns(layoutShape(columns)));
  const steps = packGraphColumns(plan, { ...columns, containerPorts: [] });
  const { stableSort } = sort;
  let reads = 0;
  // Count chunk reads only after sorting, before the pools are filled.
  vi.spyOn(sort, 'stableSort').mockImplementationOnce(function* (items, compare) {
    const ordered = yield* stableSort(items, compare);
    return new Proxy(ordered, {
      get(target, key): unknown {
        if (typeof key === 'string' && key !== 'length') {
          reads++;
        }
        return Reflect.get(target, key);
      },
    });
  });
  while (!reads && !steps.next().done) {
    // Skip placement, ground expansion and sorting.
  }
  expect(reads).toBe(1024);
  expect(drain(steps).snapshot.chunks).toHaveLength(1100);
});

it('bounds parent walks, range checks and bounds propagation in a single deep chunk', () => {
  const count = 8192;
  const containers = Array.from({ length: count }, (_, i) => ({
    id: 'c' + i,
    parentId: i ? 'c' + (i - 1) : null,
  })).reverse();
  const input = {
    containers,
    nodes: [{ id: 'n', containerId: containers[0]!.id, heightEnvelope: 7 }],
    landmarks: [],
    edges: [],
  };
  const { columns } = drain(extractGraphColumns(input, defaultPrismsHeightSpec()));
  const plan = drain(planLayoutFromColumns(layoutShape(columns), {}, columns.peakRank));
  const steps = packGraphColumns(plan, {
    nodeCount: columns.nodeCount,
    landmarkCount: columns.landmarkCount,
    spanU: columns.spanU,
    spanV: columns.spanV,
    envelopes: columns.envelopes,
  });
  const ranges = vi.spyOn(grid, 'groundAxisRange');
  let maxRanges = 0;
  try {
    for (;;) {
      ranges.mockClear();
      const result = steps.next();
      maxRanges = Math.max(maxRanges, ranges.mock.calls.length);
      if (result.done) {
        expect(result.value.snapshot.chunks).toHaveLength(1);
        expect(result.value.snapshot.chunks[0]!.ground.fragmentIndex).toHaveLength(count);
        expect(result.value.snapshot.fragments[0]!.bounds.maxHeightZ).toBe(7);
        break;
      }
    }
  } finally {
    ranges.mockRestore();
  }
  expect(maxRanges).toBeGreaterThan(0);
  expect(maxRanges).toBeLessThan(count);
});

it('resolves repeated long endpoint IDs without rescanning their characters on every edge', () => {
  const prefix = 'x'.repeat(1024);
  const source = { entityId: prefix + 'a' };
  const target = { entityId: prefix + 'b' };
  const graph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [source, target].map(({ entityId }) => ({ id: entityId, containerId: 'root' })),
    landmarks: [],
    edges: Array.from({ length: 16 }, (_, i) => ({
      id: prefix + i,
      source,
      target,
      directed: true,
    })),
  };
  const scans = vi.spyOn(String.prototype, 'charCodeAt');
  try {
    const { scene } = layoutGraph(graph);
    expect(scans.mock.calls.length).toBeLessThan(prefix.length);
    expect(scene.edges).toEqual(graph.edges);
  } finally {
    scans.mockRestore();
  }
  expect(() => layoutGraph({ ...graph, edges: [...graph.edges, graph.edges[0]!] })).toThrow(
    /Duplicate edge.id/,
  );
  expect(() => layoutGraph({ ...graph, nodes: graph.nodes.slice(1) })).toThrow(/Unknown edge/);
});

it.each([
  [1, 4097],
  [65, 64],
])('bounds port checks when extracting %i objects with %i ports each', (count, length) => {
  let reads = 0;
  const ports = Array.from({ length }, (_, i) => ({
    id: 'p' + i,
    side: 'uMin' as const,
    u: 0,
    v: i / length,
    get z() {
      reads++;
      return 1;
    },
  }));
  const input = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'node', containerId: 'root', ports }],
    landmarks: Array.from({ length: count - 1 }, (_, i) => ({
      id: 'm' + i,
      kind: 'marker',
      containerId: 'root',
      ports,
    })),
    edges: [],
  };
  const steps = extractGraphColumns(input, defaultPrismsHeightSpec());
  let maxStep = 0;
  for (;;) {
    const before = reads;
    const { done } = steps.next();
    maxStep = Math.max(maxStep, reads - before);
    if (done) {
      break;
    }
  }
  expect(maxStep).toBeLessThanOrEqual(4096);
  expect(reads).toBe(count * length);
});

it('carries a cumulative work budget across small containers in weightedOrder', () => {
  const groupCount = 60;
  const perGroup = 250;
  const totalNodes = groupCount * perGroup;
  const containers = [
    { id: 'root', parentId: null },
    ...Array.from({ length: groupCount }, (_, g) => ({ id: 'g' + g, parentId: 'root' })),
  ];
  const nodes = Array.from({ length: totalNodes }, (_, i) => ({
    id: 'n' + i,
    containerId: 'g' + Math.floor(i / perGroup),
  }));
  const edges = [];
  for (let g = 0; g < groupCount; g++) {
    const base = g * perGroup;
    for (let i = 0; i < perGroup; i++) {
      const a = 'n' + (base + i);
      const b = 'n' + (base + ((i + 1) % perGroup));
      const c = 'n' + (base + ((i + 7) % perGroup));
      edges.push(
        { id: `e${g}_${i}_1`, source: { entityId: a }, target: { entityId: b }, directed: false },
        { id: `e${g}_${i}_2`, source: { entityId: a }, target: { entityId: c }, directed: false },
      );
    }
  }
  const input = { containers, nodes, landmarks: [], edges };
  const { columns } = drain(extractGraphColumns(input, defaultPrismsHeightSpec()));
  const adjacency = drain(localLinks(columns.owners, columns.edges));
  const groups = Array.from({ length: groupCount }, (_, g) => ({
    members: Array.from({ length: perGroup }, (_, i) => g * perGroup + i),
  }));
  const steps = weightedOrder(groups as never, adjacency);
  let yields = 0;
  while (!steps.next().done) {
    yields++;
  }
  // Each group alone is ~1,250 work (< 16,384), so cumulative budgeting across groups must yield >= 3 times.
  expect(yields).toBeGreaterThanOrEqual(3);
  expect(groups.every((g) => g.members.length === perGroup)).toBe(true);
});

it('checks port height before rounding and includes its exact local top in bounds', () => {
  const heightEnvelope = 1 + 2 ** -25;
  const baseZ = 1 + 3 * 2 ** -25;
  const { scene } = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n', containerId: 'root' }],
    landmarks: [],
    edges: [],
  });
  function pack(z: number) {
    const port = { id: 'p', side: 'vMin' as const, u: 1, v: 0, z };
    return packScene({
      ...scene,
      nodes: [{ ...scene.nodes[0]!, ports: [port] }],
      placements: [{ ...scene.placements[0]!, heightEnvelope, baseZ }],
    });
  }
  const result = pack(heightEnvelope);
  const top = Math.fround(baseZ) + heightEnvelope;
  expect(result.chunks[0]!.bounds.maxHeightZ).toBe(top);
  expect(result.fragments[0]!.bounds.maxHeightZ).toBe(top);
  expect(() => pack(heightEnvelope + Number.EPSILON)).toThrow(/heightEnvelope/);
});

it('visits object and container ports in bounded steps when building progressive summaries', () => {
  const heightEnvelope = 1 + 2 ** -25;
  let reads = 0;
  const ports = Array.from({ length: 4097 }, (_, i) => ({
    id: 'p' + i,
    u: 0,
    v: 0,
    side: 'uMin' as const,
    get z() {
      reads++;
      return i === 2048 ? heightEnvelope : 0;
    },
  }));
  const input = {
    containers: [
      { id: 'root', parentId: null, ports },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [],
    landmarks: [{ id: 'm', kind: 'marker', containerId: 'root', heightEnvelope, ports }],
    edges: [],
  };
  const extractSteps = extractGraphColumns(input, defaultPrismsHeightSpec());
  let columns;
  for (;;) {
    const before = reads;
    const step = extractSteps.next();
    expect(reads - before).toBeLessThanOrEqual(2048);
    if (step.done) {
      columns = step.value.columns;
      break;
    }
  }
  expect(reads).toBe(ports.length * 2);
  let complete;
  for (const delivery of produceGraphFromColumns(columns, {})) {
    if (delivery?.phase === 'complete') {
      complete = delivery;
    }
  }
  if (complete?.phase !== 'complete') {
    throw new Error('Expected complete delivery');
  }
  const direct = complete.model.regions.find((region) => region.kind === 'direct')!;
  expect(direct.bounds.maxHeightZ).toBe(heightEnvelope);
  expect(direct.peak!.heightEnvelope).toBe(Math.fround(heightEnvelope));
});
