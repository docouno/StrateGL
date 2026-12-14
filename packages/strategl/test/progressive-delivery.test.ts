import { expect, it } from 'vitest';
import { queryFrustumChunks, type CameraView } from '../src/index.js';
import {
  buildSpatialIndex,
  layoutGraph,
  packScene,
  type LayoutGraph,
  type LayoutOptions,
  type Port,
} from '../src/layout.js';
import { groundColumns } from '../src/layout/columns.js';
import { encodeEdges } from '../src/layout/edges.js';
import { buildOverviewIndex } from '../src/layout/overview-index.js';
import { drain } from '../src/layout/steps.js';
import { buildSummaries } from '../src/layout/summary.js';
import { validateSnapshotSteps } from '../src/layout/validate-snapshot.js';
import {
  produceGraph,
  type CompleteDelivery,
  type OverviewDelivery,
} from '../src/progressive/delivery.js';
import { validateDelivery } from '../src/progressive/validate-delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
import { ISO_HEIGHT } from '../src/viewport/geometry.js';
import { transferList } from '../src/worker/protocol.js';
import { compileWorldPack, resolveAssemblyRender } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { WorldPack } from '../src/world/types.js';
import { summaryGraph } from './summary-fixture.js';

function deliveries(graph: LayoutGraph, pack = Prisms, layout: LayoutOptions = {}) {
  const steps = produceGraph({ ...graph, edges: drain(encodeEdges(graph)) }, layout, pack);
  let overview: OverviewDelivery | undefined;
  let complete: CompleteDelivery | undefined;
  for (const result of steps) {
    if (!result) {
      continue;
    }
    const wire = toWire(result);
    const buffers = transferList(wire);
    const received = structuredClone(wire, { transfer: buffers });
    expect(buffers.every((buffer) => buffer.byteLength === 0)).toBe(true);
    const delivery = drain(fromWire(received, graph));
    if (delivery.phase === 'overview') {
      expect(overview).toBeUndefined();
      overview = delivery;
      expect('snapshot' in delivery).toBe(false);
      drain(validateDelivery(delivery, graph, layout, pack));
    } else {
      expect(overview).toBeDefined();
      expect(received.phase === 'complete' && !('nodes' in received.snapshot)).toBe(true);
      complete = delivery;
      const targets = drain(validateDelivery(delivery, graph, layout, pack, overview));
      expect(targets?.slots.size).toBe(
        graph.containers.length + graph.nodes.length + graph.landmarks.length,
      );
    }
  }
  expect(complete).toBeDefined();
  return { overview: overview!, complete: complete! };
}

function compare(graph: LayoutGraph, pack = Prisms, layout: LayoutOptions = {}) {
  const { overview, complete } = deliveries(graph, pack, layout);
  const scene = layoutGraph(graph, layout).scene;
  const snapshot = packScene(scene);
  expect(complete.snapshot).toEqual(snapshot);
  const world = compileWorldPack(pack);
  const model = buildSummaries(snapshot, ({ kind, row, chunk }) => {
    const columns = snapshot.chunks[chunk]![kind];
    const entity = columns.entityIndex[row]!;
    return resolveAssemblyRender(world, {
      view: { mode: 'isometric' },
      attributes: snapshot[kind][entity]!.attributes,
      source: {
        ...(kind === 'nodes'
          ? { type: 'node' }
          : { type: 'landmark', kind: snapshot.landmarks[entity]!.kind }),
        footprint: [columns.spanU[row]!, columns.spanV[row]!],
        heightEnvelope: columns.heightEnvelope[row]!,
      },
    }).actualHeight;
  });
  const root = model.regions[0]!;
  expect(overview.root).toEqual({
    ...root,
    end: 1,
    children: [],
    rows: [],
    peak: root.peak && { ...root.peak, address: null },
  });
  expect(complete.model.regions).toEqual(model.regions);
  return overview.root;
}

function unitGraph(count: number): LayoutGraph {
  return {
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: count }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  };
}

function viewAt(u: number, v: number, z: number): CameraView {
  return {
    mode: z ? 'isometric' : 'plan',
    centerU: u - ISO_HEIGHT * z,
    centerV: v - ISO_HEIGHT * z,
    widthCss: 64,
    heightCss: 64,
    zoom: 128,
  };
}

it('requires the first ground chunk to cover fragment ports in plan and isometric views', () => {
  const graph = unitGraph(128);
  const layout = { origin: { u: 71, v: -39 } };
  const without = deliveries(graph, Prisms, layout).complete;
  const { u, v, spanU, spanV } = without.snapshot.fragments[0]!;
  const ports: Port[] = [
    { id: 'raised', side: 'uMin', u: 0, v: 0.5, z: 100 },
    { id: 'east', side: 'uMax', u: spanU, v: 0.5, z: 0 },
    { id: 'south', side: 'vMax', u: 0.5, v: spanV, z: 0 },
  ];
  for (const port of ports) {
    const input = { ...graph, containers: [{ ...graph.containers[0]!, ports: [port] }] };
    const { overview, complete } = deliveries(input, Prisms, layout);
    const view = viewAt(u + port.u, v + port.v, port.z);
    expect(queryFrustumChunks(complete.index, view)).toContain(0);
    expect(queryFrustumChunks(without.index, view)).not.toContain(0);
    const stale = {
      ...complete,
      snapshot: { ...complete.snapshot, chunks: without.snapshot.chunks },
      index: without.index,
    };
    expect(() => drain(validateDelivery(stale, input, layout, Prisms, overview))).toThrow(/port/);
  }
});

it('bounds fragment port reads across pauses and checks the highest port after a pause', () => {
  const snapshot = packScene(layoutGraph(unitGraph(1)).scene);
  let reads = 0;
  let height = 1;
  const ports = Array.from({ length: 4097 }, (_, i) => ({
    id: 'p' + i,
    side: 'uMin' as const,
    u: 0,
    v: 0.5,
    get z() {
      reads++;
      return i === 3000 ? height : 0;
    },
  }));
  const fragments = [{ ...snapshot.fragments[0]!, ports }];
  const steps = validateSnapshotSteps({ ...snapshot, fragments });
  for (;;) {
    const before = reads;
    const { done } = steps.next();
    expect(reads - before).toBeLessThanOrEqual(2048);
    if (done) {
      break;
    }
  }
  height = 100;
  expect(() => buildSpatialIndex({ ...snapshot, fragments })).toThrow(/fragment port coverage/);
});

it('requires the chunk and primary to include the source envelope even on a rounded direct tile', () => {
  const height = 2 ** 29 + 29;
  const graph: LayoutGraph = {
    ...unitGraph(0),
    containers: [
      { id: 'root', parentId: null },
      { id: 'owner', parentId: 'root' },
      { id: 'child', parentId: 'owner' },
    ],
    landmarks: [{ id: 'm', kind: 'star', containerId: 'owner', heightEnvelope: height }],
  };
  const { overview, complete } = deliveries(graph);
  const { snapshot, model } = complete;
  const rounded = Math.fround(height);
  const direct = model.regions[model.regionByRank[0]!]!;
  expect(direct).toMatchObject({ kind: 'direct', bounds: { maxHeightZ: rounded } });
  const { u, v, address } = direct.peak!;
  const view = viewAt(u + 0.5, v + 0.5, height);
  const chunk = snapshot.chunks[address!.chunk]!;
  expect(queryFrustumChunks(complete.index, view)).toContain(address!.chunk);
  Object.assign(chunk.bounds, { maxHeightZ: rounded });
  const index = buildSpatialIndex(snapshot);
  expect(queryFrustumChunks(index, view)).not.toContain(address!.chunk);
  expect(() =>
    drain(validateDelivery({ ...complete, index }, graph, {}, Prisms, overview)),
  ).toThrow(/graph placement/);
  Object.assign(chunk.bounds, { maxHeightZ: height });
  Object.assign(direct.fragment.bounds, { maxHeightZ: rounded });
  const overviewIndex = buildOverviewIndex(model.regions, 0);
  expect(() => drain(validateDelivery({ ...complete, overviewIndex }, graph, {}))).toThrow(
    /graph placement/,
  );
});

it('yields during primary ordering even when a deep hierarchy contains just one node', () => {
  let reads = 0;
  const graph = {
    ...unitGraph(1),
    containers: Array.from({ length: 5000 }, (_, i) => ({
      id: i ? String(i) : 'R',
      get parentId() {
        reads++;
        return i > 1 ? String(i - 1) : i ? 'R' : null;
      },
    })),
  };
  const { overview } = deliveries(graph);
  reads = 0;
  const steps = validateDelivery(overview, graph, {});
  let max = 0;
  for (;;) {
    const before = reads;
    const { done } = steps.next();
    max = Math.max(max, reads - before);
    if (done) {
      break;
    }
  }
  expect(reads).toBeGreaterThanOrEqual(graph.containers.length);
  expect(max).toBeLessThan(graph.containers.length);
});

it('checks shared unary cells once below the root and still verifies every wrapper', () => {
  const graph: LayoutGraph = {
    ...unitGraph(0),
    containers: Array.from({ length: 12 }, (_, i) => ({
      id: String(i),
      parentId: i ? String(i - 1) : null,
    })),
    nodes: [{ id: 'n', containerId: '11', footprint: [128, 128] }],
  };
  const { complete } = deliveries(graph);
  const { regions } = complete.model;
  const { cells } = regions[0]!;
  expect(regions.every((region) => region.cells === cells)).toBe(true);
  let reads = 0;
  const { bounds } = cells[0]!;
  const { maxHeightZ } = bounds;
  Object.defineProperty(bounds, 'maxHeightZ', {
    get() {
      reads++;
      return maxHeightZ;
    },
  });
  drain(validateDelivery(complete, graph, {}));
  expect(reads).toBe(2);

  const wrapper = regions[4]!;
  const peak = wrapper.peak!;
  for (const change of [
    { count: 2 },
    { occupiedArea: wrapper.occupiedArea + 1 },
    { density: wrapper.density + 1 },
    { heightSum: wrapper.heightSum + 1 },
    { meanHeight: wrapper.meanHeight + 1 },
    { extent: wrapper.extent + 1 },
    { peak: { ...peak, u: peak.u + wrapper.fragment.spanU, v: peak.v - 1 } },
    { cells: cells.slice(1) },
  ]) {
    const original = { ...wrapper };
    Object.assign(wrapper, change);
    expect(() => drain(validateDelivery(complete, graph, {}))).toThrow();
    Object.assign(wrapper, original);
  }
});

it('rejects overview indices carrying chunkCount in both delivery phases', () => {
  const graph = unitGraph(4);
  const { overview, complete } = deliveries(graph);
  for (const delivery of [overview, complete]) {
    for (const chunkCount of [0, undefined]) {
      Object.assign(delivery.overviewIndex, { chunkCount });
      expect(() => drain(validateDelivery(delivery, graph, {}))).toThrow(/overview index/);
    }
  }
});

it('requires a fresh revision even on a chunk with only ground', () => {
  const graph: LayoutGraph = {
    ...unitGraph(0),
    nodes: [{ id: 'wide', containerId: 'R', footprint: [24, 1] }],
  };
  const { overview, complete } = deliveries(graph);
  const ground = complete.snapshot.chunks[1]!;
  expect(ground.nodes.entityIndex).toHaveLength(0);
  Object.assign(ground, { attributeRevision: 7 });
  expect(() => drain(validateDelivery(complete, graph, {}, Prisms, overview))).toThrow(/chunk/);
});

it('rejects a second chunk for the same cell even if the object is local to it', () => {
  const graph = unitGraph(1);
  const { overview, complete } = deliveries(graph);
  const chunk = complete.snapshot.chunks[0]!;
  const chunks = [
    { ...chunk, nodes: chunk.landmarks },
    { ...chunk, ground: drain(groundColumns([])) },
  ];
  const snapshot = { ...complete.snapshot, chunks };
  Object.assign(complete.model.regions[0]!.peak!.address!, { chunk: 1 });
  const index = buildSpatialIndex(snapshot);
  expect(() =>
    drain(validateDelivery({ ...complete, snapshot, index }, graph, {}, Prisms, overview)),
  ).toThrow(/graph chunk/);
});

it.each(['nodes', 'landmarks', 'ground'] as const)(
  'requires source order for %s even with a matching spatial index',
  (kind) => {
    const graph = {
      ...unitGraph(3),
      containers: [
        { id: 'W', parentId: null },
        { id: 'A', parentId: 'W' },
        { id: 'R', parentId: 'A' },
      ],
      landmarks: unitGraph(3).nodes.map(({ id, containerId }) => ({
        id: 'm' + id,
        containerId,
        kind: 'star',
      })),
    };
    const { overview, complete } = deliveries(graph);
    const columns = complete.snapshot.chunks[0]![kind];
    for (const column of Object.values(columns)) {
      [column[1], column[2]] = [column[2]!, column[1]!];
    }
    const index = buildSpatialIndex(complete.snapshot);
    expect(() =>
      drain(validateDelivery({ ...complete, index }, graph, {}, Prisms, overview)),
    ).toThrow(/row order/);
  },
);

it.each([
  { axis: 'u', footprint: [24, 1], from: 0, to: 1, local: -15 },
  { axis: 'v', footprint: [1, 14], from: 1, to: 0, local: 16 },
] as const)(
  'rejects the same world position in another chunk at $axis = $local',
  ({ axis, footprint, from, to, local }) => {
    const graph: LayoutGraph = {
      ...unitGraph(1),
      landmarks: [{ id: 'm', containerId: 'R', kind: 'star', footprint }],
    };
    const { overview, complete } = deliveries(graph);
    const { chunks, fragments } = complete.snapshot;
    const source = chunks[from]!;
    const target = chunks[to]!;
    const offset = axis === 'u' ? 0 : 1;
    expect(source.origin[offset]! + source.nodes[axis][0]!).toBe(target.origin[offset]! + local);
    const { nodes } = source;
    nodes[axis][0] = local;
    Object.assign(source, { nodes: target.nodes });
    Object.assign(target, { nodes, bounds: fragments[0]!.bounds });
    const index = buildSpatialIndex(complete.snapshot);
    expect(() =>
      drain(validateDelivery({ ...complete, index }, graph, {}, Prisms, overview)),
    ).toThrow(/graph placement/);
  },
);

it.each(['u', 'v'] as const)(
  'rejects a fractional local %s that rounds to the accepted world position',
  (axis) => {
    const graph = unitGraph(1);
    const layout = { origin: { u: 2 ** 52, v: -(2 ** 52) } };
    const { overview, complete } = deliveries(graph, Prisms, layout);
    const local = complete.snapshot.chunks[0]!.nodes[axis];
    local[0]! += 0.25;
    expect(layout.origin[axis] + local[0]!).toBe(overview.root.peak![axis]);
    const shifted = { ...complete, index: buildSpatialIndex(complete.snapshot) };
    expect(() => drain(validateDelivery(shifted, graph, layout, Prisms, overview))).toThrow(
      /graph placement/,
    );
  },
);

it('keeps the unit pitch and the clear lane across adjacent overview cells', () => {
  const graph = unitGraph(2);
  const { overview } = deliveries(graph);
  const { runs } = overview.root.cells[0]!;
  expect([...runs]).toEqual([1, 1, 1, 1, 2, 2]);
  runs[4] = 1;
  expect(() => drain(validateDelivery(overview, graph, {}))).toThrow(/run/);

  const partial = unitGraph(4);
  const tail = deliveries(partial).overview;
  expect(tail.root.cells[0]!.runs[6]).toBe(5);
  tail.root.cells[0]!.runs[6] = 3;
  expect(() => drain(validateDelivery(tail, partial, {}))).toThrow(/unit slot/);

  const branches: LayoutGraph = {
    ...graph,
    containers: [...graph.containers, { id: 'A', parentId: 'R' }, { id: 'B', parentId: 'R' }],
    nodes: [
      { id: 'z', containerId: 'A' },
      { id: 'a', containerId: 'B' },
    ],
  };
  const layout = { gap: 2, padding: 2 };
  const split = deliveries(branches, Prisms, layout).overview;
  const [first, second] = split.root.cells;
  expect(first!.peakOffset).toBe(-1);
  expect(second!.runs[1]).toBe(8);
  first!.runs[1] = 7;
  expect(() => drain(validateDelivery(split, branches, layout))).toThrow(/support/);

  // The tall shelf neighbor votes in another cell, so these two wide
  // supports legitimately share a run with a longer step.
  const shelf: LayoutGraph = {
    ...unitGraph(3),
    nodes: [
      { id: 'a', containerId: 'R', footprint: [2, 1] },
      { id: 'b', containerId: 'R', footprint: [1, 16] },
      { id: 'c', containerId: 'R', footprint: [2, 1] },
    ],
  };
  expect(deliveries(shelf).overview.root.cells[0]!.runs[4]).toBe(5);
});

it('rejects shifts into reserve slots before accepting a nested or mixed overview', () => {
  const wrapped: LayoutGraph = {
    ...unitGraph(10),
    containers: [
      { id: 'W', parentId: null },
      { id: 'R', parentId: 'W' },
    ],
  };
  const unary = deliveries(wrapped).overview;
  const runs = unary.root.cells[0]!.runs;
  expect([...runs.slice(12)]).toEqual([1, 5, 1, 1, 2, 2]);
  runs[16] = 3;
  expect(() => drain(validateDelivery(unary, wrapped, {}))).toThrow(/coverage checksum/);

  const mixed: LayoutGraph = {
    ...unitGraph(4),
    landmarks: [{ id: 'z', containerId: 'R', kind: 'L', footprint: [2, 1] }],
  };
  const shelf = deliveries(mixed).overview;
  const tail = shelf.root.cells[0]!.runs;
  expect(tail[12]).toBe(5);
  tail[12] = 3;
  expect(() => drain(validateDelivery(shelf, mixed, {}))).toThrow(/coverage checksum/);
});

it('checks the types and metrics used by the first presentation', () => {
  const graph = unitGraph(2);
  const { overview } = deliveries(graph);
  for (const change of [
    { level: 1 },
    { tileU: 1 },
    { tileV: -1 },
    { extent: 3 },
    { children: { length: 0 } },
    { rows: new Uint32Array() },
    { peak: { ...overview.root.peak!, fragmentIndex: '0' } },
  ]) {
    const invalid = structuredClone(overview);
    Object.assign(invalid.root, change);
    expect(() => drain(validateDelivery(invalid, graph, {}))).toThrow();
  }
  const nested = summaryGraph();
  const branch = deliveries(nested).overview;
  for (const extent of [0, 3.5, branch.root.fragment.spanU + branch.root.fragment.spanV]) {
    Object.assign(branch.root, { extent });
    expect(() => drain(validateDelivery(branch, nested, {}))).toThrow(/extent/);
  }

  const unary = {
    ...graph,
    containers: [
      { id: 'W', parentId: null },
      { id: 'R', parentId: 'W' },
    ],
  };
  const wrapper = deliveries(unary).overview;
  Object.assign(wrapper.root, { extent: 3 });
  expect(() => drain(validateDelivery(wrapper, unary, {}))).toThrow(/extent/);
});

it('keeps the accepted set of ranks per cell and checks physical row order', () => {
  const graph = unitGraph(34);
  const { overview, complete } = deliveries(graph);
  expect(overview.root.cells[0]!.count).toBe(16);
  const within = structuredClone(overview);
  const across = structuredClone(overview);
  for (const [value, other] of [
    [within, 2],
    [across, 16],
  ] as const) {
    const { members } = value;
    [members[1], members[other]] = [members[other]!, members[1]!];
  }
  drain(validateDelivery(within, graph, {}));
  expect(() => drain(validateDelivery(across, graph, {}))).toThrow(/coverage checksum/);
  drain(validateDelivery(complete, graph, {}, Prisms, within));
  expect(() => drain(validateDelivery(complete, graph, {}, Prisms, across))).toThrow(
    /cell membership/,
  );

  const wire = structuredClone(toWire(complete));
  if (wire.phase !== 'complete') {
    throw new Error('Expected the complete wire table');
  }
  const { u, v } = wire.snapshot.chunks[0]!.nodes;
  for (const column of [u, v]) {
    [column[1], column[16]] = [column[16]!, column[1]!];
  }
  Object.assign(wire, {
    index: buildSpatialIndex({ ...complete.snapshot, chunks: wire.snapshot.chunks }),
  });
  const reordered = drain(fromWire(wire, graph));
  expect(() => drain(validateDelivery(reordered, graph, {}))).toThrow(/row order/);
  const root = wire.model.regions[0]!;
  Object.assign(root, {
    rows: root.rows.map((rank) => (rank === 1 ? 16 : rank === 16 ? 1 : rank)),
  });
  const swapped = drain(fromWire(wire, graph));
  expect(() => drain(validateDelivery(swapped, graph, {}, Prisms, overview))).toThrow(
    /cell membership/,
  );
});

it('checks terminal and parent tiles before exposing a completed hierarchy', () => {
  const flat = unitGraph(257);
  const { complete, overview } = deliveries(flat);
  const leaf = complete.model.regions[2]!;
  expect(leaf).toMatchObject({ kind: 'direct', level: 0, tileU: 0, tileV: 0 });
  Object.assign(leaf, { level: 1 });
  expect(() => drain(validateDelivery(complete, flat, {}, Prisms, overview))).toThrow(/tile/);

  const graph: LayoutGraph = {
    ...flat,
    containers: [
      ...flat.containers,
      ...Array.from({ length: 257 }, (_, i) => ({ id: 'c' + i, parentId: 'R' })),
    ],
  };
  const layout = { origin: { u: 2 ** 48 + 11, v: -513 } };
  const mixed = deliveries(graph, Prisms, layout).complete;
  for (const kind of ['direct', 'group']) {
    for (const terminal of [true, false]) {
      const part = mixed.model.regions.find(
        (p) => p.kind === kind && (p.level === 0) === terminal,
      )!;
      for (const key of ['level', 'tileU', 'tileV'] as const) {
        const value = part[key];
        Object.assign(part, { [key]: value + 1 });
        expect(() => drain(validateDelivery(mixed, graph, layout))).toThrow(/tile/);
        Object.assign(part, { [key]: value });
      }
    }
  }
});

it('keeps unsplit direct rows in a mixed owner even if they span several squares', () => {
  const graph: LayoutGraph = {
    ...unitGraph(256),
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
    ],
  };
  const { complete } = deliveries(graph);
  const direct = complete.model.regions.at(-1)!;
  expect(direct).toMatchObject({ kind: 'direct', level: 0, count: 256 });
  expect(direct.bounds.maxU - direct.bounds.minU).toBeGreaterThan(16);
  Object.assign(direct, { tileV: 1 });
  expect(() => drain(validateDelivery(complete, graph, {}))).toThrow(/tile/);
});

it('delivers an empty primary, a mixed tree with exact ports, and an offset wide leaf', () => {
  const base = summaryGraph();
  const containers = [{ id: 'R', parentId: null }];
  expect(compare({ ...base, containers, nodes: [] }).count).toBe(0);
  const tree: LayoutGraph = {
    ...base,
    containers: [
      ...base.containers.slice(1),
      { id: 'R', parentId: null, ports: [{ id: 'top', u: 0, v: 0, side: 'uMin', z: 22 }] },
    ],
    landmarks: [
      {
        id: 'm',
        kind: 'star',
        containerId: 'A',
        footprint: [3, 2],
        heightEnvelope: 12,
        ports: [{ id: 'p', u: 3, v: 1, side: 'uMax', z: 12 }],
      },
    ],
    edges: [
      {
        id: 'e',
        source: { entityId: 'm', portId: 'p' },
        target: { entityId: 'n1' },
        directed: true,
        weight: 3,
        metadata: { tag: 'x' },
      },
    ],
  };
  const root = compare(tree, Prisms, { origin: { u: 2 ** 40 + 7, v: -513 } });
  expect(root.bounds.maxHeightZ).toBe(22);
  expect(root.peak).toMatchObject({
    id: 'm',
    landmarkKind: 'star',
    containerId: 'A',
    fragmentIndex: 1,
    address: null,
  });
  const nodes = Array.from({ length: 267 }, (_, i) => ({
    id: 'n' + i,
    containerId: 'R',
    heightEnvelope: 1 + i / 128,
    attributes: { metric: i / 300 },
    footprint: [i % 11 ? 1 : 3, 1] as const,
  }));
  compare({ ...base, nodes, containers });
});

it('elects a different real peak without coupling final placement to growth or a worker transfer', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 48 }, (_, i) => ({
      id: i === 0 ? 'a' : i === 1 ? 'b' : 'n' + i,
      containerId: 'root',
      attributes: { metric: i === 1 ? 1 : 0 },
      heightEnvelope: i === 0 ? 2 : 1 + Number.EPSILON,
    })),
    landmarks: [],
    edges: [
      {
        id: 'e',
        source: { entityId: 'n23' },
        target: { entityId: 'n40' },
        directed: false,
        weight: 5,
      },
    ],
  };
  const fixed: WorldPack = {
    ...Prisms,
    assemblies: Prisms.assemblies.map((assembly) => ({
      ...assembly,
      variants: assembly.variants.map((variant) => ({ ...variant, channels: [] })),
    })),
  };
  const b = compare(graph).peak!;
  const a = compare(graph, fixed).peak!;
  expect(b.id).toBe('b');
  expect(b.height).toBeCloseTo(0.995);
  expect(a.id).toBe('a');
  expect(a.height).toBeCloseTo(0.72);
});

it('checks support, totals, promotion, addresses and index references before publication', () => {
  const graph = summaryGraph();
  const { overview, complete } = deliveries(graph);
  function rejectOverview(change: (value: OverviewDelivery) => void) {
    const value = structuredClone(overview);
    change(value);
    expect(() => drain(validateDelivery(value, graph, {}))).toThrow();
  }
  rejectOverview(({ root }) => {
    Object.assign(root, { cells: root.cells.slice(1) });
  });
  rejectOverview(({ root }) => {
    Object.assign(root.peak!, { u: root.peak!.u + 1 });
  });
  rejectOverview(({ members }) => {
    members[0] = members[1]!;
  });
  rejectOverview(({ root }) => {
    root.cells[0]!.runs[0]!++;
  });
  rejectOverview(({ root }) => {
    Object.assign(root.cells[0]!, { heightSum: 7 });
  });
  rejectOverview(({ root }) => {
    Object.assign(root.peak!, { fragmentIndex: 4 });
  });
  rejectOverview(({ peak }) => {
    Object.assign(peak!.attributes, { metric: 0 });
  });
  rejectOverview(({ overviewIndex }) => {
    overviewIndex.refs[0] = 0;
  });
  rejectOverview(({ members }) => {
    structuredClone(members, { transfer: [members.buffer] });
  });
  function rejectComplete(change: (value: CompleteDelivery) => void) {
    const value = structuredClone(complete);
    change(value);
    expect(() => drain(validateDelivery(value, graph, {}))).toThrow();
  }
  rejectComplete(({ model }) => {
    model.regionByRank[0] = 0;
  });
  rejectComplete(({ model }) => {
    Object.assign(model.regions[0]!.peak!.address!, { row: 999 });
  });
  rejectComplete(({ model }) => {
    Object.assign(model.regions[1]!, { parent: 1 });
  });
  rejectComplete(({ overviewIndex }) => {
    overviewIndex.refs[0] = 0;
  });
  rejectComplete(({ index }) => {
    structuredClone(index.buffer, { transfer: [index.buffer] });
  });
  const shifted = deliveries(graph, Prisms, { origin: { u: 1, v: 1 } }).complete;
  expect(() => drain(validateDelivery({ ...complete, index: shifted.index }, graph, {}))).toThrow(
    /spatial index/i,
  );
  const current = structuredClone(overview);
  Object.assign(current.root.peak!, { u: 0 });
  expect(() => drain(validateDelivery(complete, graph, {}, Prisms, current))).toThrow(
    /root changed/i,
  );
});
