import { expect, it } from 'vitest';
import { queryFrustumChunks, type CameraView } from '../src/index.js';
import {
  buildSpatialIndex,
  layoutGraph,
  openSnapshot,
  packScene,
  type LayoutGraph,
  type LayoutOptions,
  type Port,
} from '../src/layout.js';
import { groundColumnPool } from '../src/layout/columns.js';
import { encodeEdges } from '../src/layout/edges.js';
import { buildOverviewIndex } from '../src/layout/overview-index.js';
import { drain } from '../src/layout/steps.js';
import { buildSummaries } from '../src/layout/summary.js';
import { cellStats, support } from '../src/layout/summary-grid.js';
import { coverageChecksum } from '../src/progressive/checksum.js';
import type { CompleteDelivery, VerifiedOverviewDelivery } from '../src/progressive/produce.js';
import { verifyWorkerDelivery } from '../src/progressive/validate-delivery.js';
import { fromWire, toWire, wireTransfers } from '../src/progressive/wire.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { defaultPrismsHeightSpec, resolveSpecHeight } from '../src/world/heights.js';
import { ISO_HEIGHT } from '../src/viewport/geometry.js';
import { compileWorldPack, resolveAssemblyRender } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { WorldPack } from '../src/world/types.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';
import { summaryGraph } from './summary-fixture.js';

function deliveries(graph: LayoutGraph, pack = Prisms, layout: LayoutOptions = {}) {
  const meta = heightsMetaFor(graph, pack, layout);
  const steps = produceGraph({ ...graph, edges: encodeEdges(graph) }, layout, pack);
  let overview: VerifiedOverviewDelivery | undefined;
  let complete: CompleteDelivery | undefined;
  for (const result of steps) {
    if (!result) {
      continue;
    }
    const wire = toWire(result);
    const buffers = wireTransfers(wire);
    const received = structuredClone(wire, { transfer: buffers });
    expect(buffers.every((buffer) => buffer.byteLength === 0)).toBe(true);
    const delivery = drain(fromWire(received, graph));
    if (delivery.phase === 'overview') {
      expect(overview).toBeUndefined();
      overview = delivery;
      expect('snapshot' in delivery).toBe(false);
      drain(verifyWorkerDelivery(delivery, graph, layout, meta));
    } else {
      expect(overview).toBeDefined();
      expect(received.phase === 'complete' && !('nodes' in received.snapshot)).toBe(true);
      complete = delivery;
      const targets = drain(verifyWorkerDelivery(delivery, graph, layout, meta, overview));
      expect(targets?.slots.size).toBe(
        graph.containers.length + graph.nodes.length + graph.landmarks.length,
      );
    }
  }
  expect(complete).toBeDefined();
  return { overview: overview!, complete: complete!, meta };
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

it('ignores a non-enumerable metric in Prisms stages, heights and peak selection', () => {
  const attributes = Object.freeze(
    Object.defineProperty({}, 'metric', { value: 1, enumerable: false }),
  );
  const graph: LayoutGraph = {
    ...unitGraph(0),
    nodes: [
      { id: 'hidden', containerId: 'R', attributes },
      { id: 'peak', containerId: 'R', heightEnvelope: 2 },
    ],
  };
  const world = compileWorldPack(Prisms);
  const request = {
    source: { type: 'node', footprint: [1, 1], heightEnvelope: 1 },
    view: { mode: 'isometric' },
    attributes: {},
  } as const;
  const baseline = world.resolve(request);
  const height = resolveAssemblyRender(world, request).actualHeight;
  expect(resolveSpecHeight(defaultPrismsHeightSpec(), undefined, 1, attributes)).toBe(height);
  const resolved = world.resolve({ ...request, attributes });
  expect(resolved.stage).toBe(baseline.stage);
  expect(resolved.scale).toEqual(baseline.scale);
  expect(resolveAssemblyRender(world, { ...request, attributes }).actualHeight).toBe(height);
  const root = compare(graph);
  expect(root.peak).toMatchObject({ id: 'peak', height: 2 * height });
  expect(root.cells[0]!.blockHeight).toBe(height);
});

it('isolates the first attribute edit on cloned and directly opened progressive snapshots', () => {
  const shared = { metric: 0.25, title: 'shared' };
  const base = unitGraph(4);
  const graph = {
    ...base,
    nodes: base.nodes.map((node, i) => (i < 2 ? node : { ...node, attributes: shared })),
  };
  const { complete } = deliveries(graph);
  for (const snapshot of [structuredClone(complete.snapshot), complete.snapshot]) {
    const [empty, target, first, sibling] = snapshot.nodes;
    const editor = openSnapshot(snapshot);
    expect(editor.patchAttribute('n1', 'metric', 0.66)).not.toBeNull();
    expect(target!.attributes.metric).toBe(0.66);
    expect(empty!.attributes).toEqual({});
    expect(first!.attributes).toEqual(shared);
    expect(sibling!.attributes).toEqual(shared);
    const owned = target!.attributes;
    editor.patchAttribute('n1', 'state', true);
    expect(target!.attributes).toBe(owned);
    expect(target!.attributes).toEqual({ metric: 0.66, state: true });
    editor.patchAttribute('n2', 'metric', 0.5);
    expect(first!.attributes).toEqual({ metric: 0.5, title: 'shared' });
    expect(sibling!.attributes).toEqual({ metric: 0.25, title: 'shared' });
    expect(shared).toEqual({ metric: 0.25, title: 'shared' });
  }
});

it.each(['containers', 'nodes', 'landmarks', 'edges'] as const)(
  'rejects a sparse %s table whose prototype supplies a valid row',
  (table) => {
    const graph: LayoutGraph = {
      ...unitGraph(1),
      landmarks: [{ id: 'm', kind: 'marker', containerId: 'R' }],
      edges: [{ id: 'e', source: { entityId: 'n0' }, target: { entityId: 'm' }, directed: true }],
    };
    const sparse = new Array<unknown>(1);
    Object.setPrototypeOf(sparse, [graph[table][0]!]);
    const invalid = { ...graph, [table]: sparse };
    expect(() => layoutGraph(invalid)).toThrow();
    expect(() => drain(extractGraphColumns(invalid, defaultPrismsHeightSpec()))).toThrow(
      /Invalid row/,
    );
  },
);

it('preserves exact near region totals through placement and height edits', () => {
  const graph = {
    ...unitGraph(0),
    nodes: [6, 0.03, 0.03].map((heightEnvelope, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope,
    })),
  };
  const { overview, complete } = deliveries(graph);
  const root = complete.model.regions[0]!;
  expect(root.cells[0]!.far).toBe(false);
  expect(root.heightSum).toBe(overview.root.heightSum);
  expect(root.meanHeight).toBe(overview.root.meanHeight);

  const spec = defaultPrismsHeightSpec();
  const model = buildSummaries(complete.snapshot, ({ chunk, row }) => {
    const columns = complete.snapshot.chunks[chunk]!.nodes;
    return resolveSpecHeight(spec, undefined, columns.heightEnvelope[row]!, undefined);
  });
  model.preparePatch('n0', 0)!.commit();
  model.preparePatch('n0', root.peak!.height)!.commit();
  expect(model.regions[0]!.heightSum).toBe(root.heightSum);
  expect(model.regions[0]!.meanHeight).toBe(root.meanHeight);
});

it('reduces near cell heights in exactly the same order before and after placement', () => {
  const heights = [1, 0.375, ...new Array<number>(6).fill(2 ** -54)];
  const base = unitGraph(heights.length);
  const graph = {
    ...base,
    nodes: base.nodes.map((node, i) => ({ ...node, heightEnvelope: heights[i]! })),
  };
  const pack: WorldPack = {
    ...Prisms,
    assemblies: Prisms.assemblies.map((assembly) => ({
      ...assembly,
      variants: assembly.variants.map((variant) => ({
        ...variant,
        stages: variant.stages.map((stage) => ({
          ...stage,
          boxes: [
            { min: [0, 0, 0] as const, max: [1, 1, 1] as const, material: variant.coarseMaterial },
          ],
        })),
      })),
    })),
  };
  const { overview, complete } = deliveries(graph, pack);
  const before = overview.root.cells[0]!;
  const after = complete.model.regions[0]!.cells[0]!;
  expect(before).toMatchObject({ far: false, count: 8, maxHeight: 1 });
  const residual = 0.375 + 6 * 2 ** -54;
  expect(before.meanHeight).toBe((1 + residual) / 8);
  expect(before.blockHeight).toBe(residual / 7);
  expect(after.meanHeight).toBe(before.meanHeight);
  expect(after.blockHeight).toBe(before.blockHeight);
});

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
    const { complete } = deliveries(input, Prisms, layout);
    const view = viewAt(u + port.u, v + port.v, port.z);
    expect(queryFrustumChunks(complete.index, view)).toContain(0);
    expect(queryFrustumChunks(without.index, view)).not.toContain(0);
  }
});

it('bounds fragment port reads across pauses and checks the highest port after a pause', () => {
  const graph = unitGraph(1);
  const snapshot = packScene(layoutGraph(graph).scene);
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
  const steps = extractGraphColumns(
    { ...graph, containers: [{ ...graph.containers[0]!, ports }] },
    defaultPrismsHeightSpec(),
  );
  let extracted;
  for (;;) {
    const before = reads;
    const step = steps.next();
    expect(reads - before).toBeLessThanOrEqual(2048);
    if (step.done) {
      extracted = step.value;
      break;
    }
  }
  expect(reads).toBe(ports.length);
  expect(extracted.columns.maximum).toBe(1);
  const fragments = [{ ...snapshot.fragments[0]!, ports }];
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
  const { complete } = deliveries(graph);
  const { snapshot, model } = complete;
  const rounded = Math.fround(height);
  const direct = model.regions[model.regionByRank[0]!]!;
  expect(direct).toMatchObject({ kind: 'direct', bounds: { maxHeightZ: rounded } });
  const { u, v, address } = direct.peak!;
  const view = viewAt(u + 0.5, v + 0.5, height);
  const chunk = snapshot.chunks[address!.chunk]!;
  expect(queryFrustumChunks(complete.index, view)).toContain(address!.chunk);
  expect(chunk.bounds.maxHeightZ).toBe(height);
  expect(direct.fragment.bounds.maxHeightZ).toBe(height);
});

it('checks non-peak geometry and exact port heights against the delivered chunk', () => {
  const graph = unitGraph(2);
  const { complete, meta } = deliveries(graph);
  const verify = () => drain(verifyWorkerDelivery(complete, graph, {}, meta));
  const { nodes, bounds } = complete.snapshot.chunks[0]!;
  expect(meta.peakRank).toBe(0);
  nodes.spanU[1] = 2;
  expect(verify).toThrow('Invalid graph node row');
  nodes.spanU[1] = 1;
  nodes.heightEnvelope[1] = 0.5;
  expect(verify).toThrow('Invalid graph node row');
  nodes.heightEnvelope[1] = 1;

  const z = 1 + 2 ** -25;
  expect(Math.fround(z)).toBe(bounds.maxHeightZ);
  Object.assign(complete.snapshot.nodes[1]!, {
    ports: [{ id: 'raised', side: 'uMin', u: 0, v: 0, z }],
  });
  expect(verify).toThrow('Port above heightEnvelope');
});

it('checks the grouped upper edge of a non-peak row at a large origin', () => {
  const graph = unitGraph(2);
  const layout = { origin: { u: 2 ** 52, v: 0 } };
  const { complete, meta } = deliveries(graph, Prisms, layout);
  const { nodes, bounds } = complete.snapshot.chunks[0]!;
  nodes.u[1] = 4.5;
  const ou = layout.origin.u;
  expect(ou + 4.5 + 1).toBe(bounds.maxU);
  expect(ou + (4.5 + 1)).toBeGreaterThan(bounds.maxU);
  expect(() => drain(verifyWorkerDelivery(complete, graph, layout, meta))).toThrow(
    'Invalid graph node row',
  );
  // This offset rounds back to the original world position.
  nodes.u[1] = 3.25;
  expect(() => drain(verifyWorkerDelivery(complete, graph, layout, meta))).toThrow(
    'Invalid graph grid position',
  );
});

it('keeps ports above the rounded envelope inside the direct region', () => {
  const z = 1 + 2 ** -25;
  const graph: LayoutGraph = {
    ...unitGraph(0),
    containers: [
      { id: 'R', parentId: null },
      { id: 'child', parentId: 'R' },
    ],
    nodes: [
      { id: 'a', containerId: 'R' },
      {
        id: 'b',
        containerId: 'R',
        heightEnvelope: z,
        ports: [{ id: 'raised', side: 'uMin', u: 0, v: 0, z }],
      },
    ],
  };
  const { complete, meta } = deliveries(graph);
  const { regions, regionByRank } = complete.model;
  const direct = regions[regionByRank[1]!]!;
  expect(direct.bounds.maxHeightZ).toBe(z);
  Object.assign(direct.bounds, { maxHeightZ: Math.fround(z) });
  Object.assign(complete, { overviewIndex: buildOverviewIndex(regions) });
  expect(() => drain(verifyWorkerDelivery(complete, graph, {}, meta))).toThrow(
    'Invalid summary row bounds',
  );
});

it('rejects overview indices carrying chunkCount in both delivery phases', () => {
  const graph = unitGraph(4);
  const { overview, complete, meta } = deliveries(graph);
  for (const delivery of [overview, complete]) {
    for (const chunkCount of [0, undefined]) {
      Object.assign(delivery.overviewIndex, { chunkCount });
      expect(() => drain(verifyWorkerDelivery(delivery, graph, {}, meta))).toThrow(
        /overview index/,
      );
    }
  }
});

it('requires a fresh revision even on a chunk with only ground', () => {
  const graph: LayoutGraph = {
    ...unitGraph(0),
    nodes: [{ id: 'wide', containerId: 'R', footprint: [24, 1] }],
  };
  const { overview, complete, meta } = deliveries(graph);
  const ground = complete.snapshot.chunks[1]!;
  expect(ground.nodes.entityIndex).toHaveLength(0);
  Object.assign(ground, { attributeRevision: 7 });
  expect(() => drain(verifyWorkerDelivery(complete, graph, {}, meta, overview))).toThrow(/chunk/);
});

it('requires exactly one ground row per covered chunk of a nested fragment', () => {
  const graph: LayoutGraph = {
    ...unitGraph(0),
    containers: [
      { id: 'W', parentId: null },
      { id: 'R', parentId: 'W' },
    ],
    nodes: [{ id: 'wide', containerId: 'R', footprint: [24, 1] }],
  };
  const { complete, meta } = deliveries(graph);
  const verify = () => drain(verifyWorkerDelivery(complete, graph, {}, meta));
  const chunks = complete.snapshot.chunks;
  expect(chunks.map((chunk) => [...chunk.ground.fragmentIndex])).toEqual([
    [0, 1],
    [0, 1],
  ]);
  const { ground } = chunks[1]!;
  for (const column of Object.values(ground)) {
    column[1] = column[0]!;
  }
  expect(verify).toThrow('Invalid graph ground row');
  for (const [key, column] of Object.entries(ground)) {
    Object.assign(ground, { [key]: column.subarray(0, 1) });
  }
  expect(verify).toThrow('Incomplete graph ground coverage');
});

it('rejects a second chunk for the same cell even if the object is local to it', () => {
  const graph = unitGraph(1);
  const { overview, complete, meta } = deliveries(graph);
  const chunk = complete.snapshot.chunks[0]!;
  const chunks = [
    { ...chunk, nodes: chunk.landmarks },
    { ...chunk, ground: groundColumnPool(0).full },
  ];
  const snapshot = { ...complete.snapshot, chunks };
  Object.assign(complete.model.regions[0]!.peak!.address!, { chunk: 1 });
  const index = buildSpatialIndex(snapshot);
  expect(() =>
    drain(verifyWorkerDelivery({ ...complete, snapshot, index }, graph, {}, meta, overview)),
  ).toThrow(/graph chunk count/);

  // Also reject duplicate (cellU, cellV) when total chunk count matches the root grid.
  const wideGraph: LayoutGraph = {
    ...unitGraph(0),
    nodes: [{ id: 'wide', containerId: 'R', footprint: [24, 1] }],
  };
  const wide = deliveries(wideGraph);
  expect(wide.complete.snapshot.chunks).toHaveLength(2);
  const first = wide.complete.snapshot.chunks[0]!;
  const dupChunks = [{ ...first, nodes: first.landmarks }, { ...first }];
  const dupSnapshot = { ...wide.complete.snapshot, chunks: dupChunks };
  Object.assign(wide.complete.model.regions[0]!.peak!.address!, { chunk: 1 });
  expect(() =>
    drain(
      verifyWorkerDelivery(
        { ...wide.complete, snapshot: dupSnapshot },
        wideGraph,
        {},
        wide.meta,
        wide.overview,
      ),
    ),
  ).toThrow(/^Invalid graph chunk$/);
});

it.each(['nodes', 'landmarks'] as const)(
  'requires ascending entity order for %s even with a matching spatial index',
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
    const { overview, complete, meta } = deliveries(graph);
    const columns = complete.snapshot.chunks[0]![kind];
    for (const column of Object.values(columns)) {
      [column[1], column[2]] = [column[2]!, column[1]!];
    }
    const index = buildSpatialIndex(complete.snapshot);
    expect(() =>
      drain(verifyWorkerDelivery({ ...complete, index }, graph, {}, meta, overview)),
    ).toThrow(/row/);
  },
);

it('pauses within a large cell and hashes its members independently of order', () => {
  const members = Uint32Array.from({ length: 8193 }, (_, i) => i);
  const root = { u: 0, v: 0, spanU: 512, spanV: 512 };
  const checksum = coverageChecksum(members, root, 2, null);
  const steps = checksum.cell(0, members.length, -1);
  expect(steps.next().done).toBe(false);
  expect(steps.next().done).toBe(false);
  expect(steps.next().done).toBe(true);

  const reversed = coverageChecksum(members.reverse(), root, 2, null);
  drain(reversed.cell(0, members.length, -1));
  expect(reversed.value()).toBe(checksum.value());
});

it('keeps near cell bounds isolated across concurrent delivery checks', () => {
  const side = 65;
  const graph = unitGraph(side * side);
  const { overview, meta } = deliveries(graph);
  const { root, members } = overview;
  const peak = root.peak!;
  const checksum = coverageChecksum(members, root.fragment, root.extent, peak);
  // Force a single near cell large enough to pause during slot expansion.
  const slots = Array.from(graph.nodes, (_, i) => {
    const u = i % side;
    const v = Math.floor(i / side);
    checksum.slot(u, v, 1, 1);
    return { u, v, spanU: 1, spanV: 1 };
  });
  const draft = { u: 0, v: 0, spanU: 8, spanV: 8, occupiedArea: 64, group: slots };
  const cell = cellStats(
    support(root.fragment, draft, slots, meta.maximum),
    slots.map(() => peak.height),
    peak.v * side + peak.u,
  );
  drain(checksum.cell(0, cell.count, cell.peakOffset));

  function verify(maxU: number) {
    const cells = [{ ...cell, bounds: { ...cell.bounds, maxU } }];
    const region = { ...root, cells };
    const overviewIndex = buildOverviewIndex([region]);
    return verifyWorkerDelivery(
      { ...overview, root: region, overviewIndex, coverageChecksum: checksum.value() },
      graph,
      {},
      meta,
    );
  }

  const valid = verify(side);
  const narrow = verify(side - 1);
  // Pause first in the member scan, then inside the same near run in both checks.
  for (let i = 0; i < 2; i++) {
    expect(valid.next().done).toBe(false);
    expect(narrow.next().done).toBe(false);
  }
  expect(() => drain(valid)).not.toThrow();
  expect(() => drain(narrow)).toThrow(/Invalid summary grid cell/);
});

it('detects overview run and member tampering via live coverageChecksum verification', () => {
  const graph = unitGraph(34);
  const { overview, meta } = deliveries(graph);
  expect(overview.root.cells[0]!.count).toBe(16);

  // Swapping two members within the same cell preserves its checksum.
  const within = structuredClone(overview);
  [within.members[1], within.members[2]] = [within.members[2]!, within.members[1]!];
  expect(() => drain(verifyWorkerDelivery(within, graph, {}, meta))).not.toThrow();

  // Swapping members across cells breaks coverageChecksum.
  const across = structuredClone(overview);
  [across.members[1], across.members[16]] = [across.members[16]!, across.members[1]!];
  expect(() => drain(verifyWorkerDelivery(across, graph, {}, meta))).toThrow(/coverage checksum/);

  // Shifting a slot run step or origin breaks coverageChecksum.
  const shiftedRun = structuredClone(overview);
  shiftedRun.root.cells[0]!.runs[4] = 1;
  expect(() => drain(verifyWorkerDelivery(shiftedRun, graph, {}, meta))).toThrow(
    /coverage checksum/,
  );

  // Tall shelf neighbor legitimately produces a wider step.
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

it('rejects shifts into reserve slots via live coverageChecksum on nested and mixed overviews', () => {
  const wrapped: LayoutGraph = {
    ...unitGraph(10),
    containers: [
      { id: 'W', parentId: null },
      { id: 'R', parentId: 'W' },
    ],
  };
  const { overview: unary, meta: unaryMeta } = deliveries(wrapped);
  const runs = unary.root.cells[0]!.runs;
  expect([...runs.slice(12)]).toEqual([1, 5, 1, 1, 2, 2]);
  runs[16] = 3;
  expect(() => drain(verifyWorkerDelivery(unary, wrapped, {}, unaryMeta))).toThrow(
    /coverage checksum/,
  );

  const mixed: LayoutGraph = {
    ...unitGraph(4),
    landmarks: [{ id: 'z', containerId: 'R', kind: 'L', footprint: [2, 1] }],
  };
  const { overview: shelf, meta: shelfMeta } = deliveries(mixed);
  const tail = shelf.root.cells[0]!.runs;
  expect(tail[12]).toBe(5);
  tail[12] = 3;
  expect(() => drain(verifyWorkerDelivery(shelf, mixed, {}, shelfMeta))).toThrow(
    /coverage checksum/,
  );
});

it('checks the complete near peak offset even on a shared run', () => {
  const graph = {
    ...unitGraph(2),
    containers: [
      { id: 'R', parentId: null },
      { id: 'empty', parentId: 'R' },
    ],
  };
  const { complete, meta } = deliveries(graph);
  const { regions } = complete.model;
  const direct = regions.find((region) => region.kind === 'direct')!;
  const cell = direct.cells[0]!;
  expect(cell).toMatchObject({ far: false, count: 2, peakOffset: 0 });
  expect(cell.runs).toBe(regions[0]!.cells[0]!.runs);
  Object.assign(direct, { cells: [{ ...cell, peakOffset: 1 }] });
  expect(() => drain(verifyWorkerDelivery(complete, graph, {}, meta))).toThrow(
    'Invalid graph peak address',
  );
});

it('checks root fields and overview types before publication', () => {
  const graph = unitGraph(2);
  const { overview, meta } = deliveries(graph);
  for (const change of [
    { level: 1 },
    { tileU: 1 },
    { tileV: -1 },
    { extent: -1 },
    { children: { length: 0 } },
    { rows: new Uint32Array() },
  ]) {
    const invalid = structuredClone(overview);
    Object.assign(invalid.root, change);
    expect(() => drain(verifyWorkerDelivery(invalid, graph, {}, meta))).toThrow();
  }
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
  const { overview, complete, meta } = deliveries(graph);
  function rejectOverview(change: (value: VerifiedOverviewDelivery) => void) {
    const value = structuredClone(overview);
    change(value);
    expect(() => drain(verifyWorkerDelivery(value, graph, {}, meta))).toThrow();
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
  rejectOverview(({ overviewIndex }) => {
    overviewIndex.refs[0] = 0;
  });
  rejectOverview(({ members }) => {
    structuredClone(members, { transfer: [members.buffer] });
  });

  function rejectComplete(change: (value: CompleteDelivery) => void) {
    const value = structuredClone(complete);
    change(value);
    expect(() => drain(verifyWorkerDelivery(value, graph, {}, meta))).toThrow();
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
  const current = structuredClone(overview);
  Object.assign(current.root.peak!, { u: 0 });
  expect(() => drain(verifyWorkerDelivery(complete, graph, {}, meta, current))).toThrow(
    /root changed/i,
  );
});

it('preserves Floating Origin center precision on far grids at |origin| >= 2^52', () => {
  const origin = { u: 2 ** 52, v: -(2 ** 52) };
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 260 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      // n3 sits at local u = 7, where world (2^52 + 7) + 0.5 rounds up to 2^52 + 8 (the next bucket).
      heightEnvelope: i === 3 ? 10 : 1,
    })),
    landmarks: [
      {
        id: 'wide',
        containerId: 'root',
        kind: 'fixture',
        footprint: [3, 2],
        heightEnvelope: 3,
      },
    ],
    edges: [],
  };
  const { overview, complete } = deliveries(graph, Prisms, { origin });
  const meta = heightsMetaFor(graph);
  const peak = overview.root.peak!;
  expect(overview.root.cells.some((c) => c.far)).toBe(true);
  expect(peak.id).toBe('n3');
  const firstCell = overview.root.cells[0]!;
  expect(peak.u - origin.u).toBe(firstCell.spanU - 1);
  // Confirm world-space half-span addition crosses the bucket boundary (proving origin subtraction is active).
  expect(peak.u + peak.spanU / 2).toBeGreaterThanOrEqual(origin.u + firstCell.spanU);
  drain(verifyWorkerDelivery(overview, graph, { origin }, meta));
  drain(verifyWorkerDelivery(complete, graph, { origin }, meta, overview));
});

it('allows Float32-widened root bounds on complete while rejecting shrunk complete and widened overview bounds', () => {
  const graph = unitGraph(4);
  const { overview, complete, meta } = deliveries(graph);

  const widenedComplete = structuredClone(complete);
  const f = widenedComplete.snapshot.fragments[0]!;
  const widened = {
    ...f.bounds,
    minU: f.bounds.minU - 1,
    minV: f.bounds.minV - 1,
    maxU: f.bounds.maxU + 1,
    maxV: f.bounds.maxV + 1,
  };
  Object.assign(f, { bounds: widened });
  Object.assign(widenedComplete.model.regions[0]!, { fragment: f, bounds: widened });
  Object.assign(widenedComplete, {
    overviewIndex: buildOverviewIndex(widenedComplete.model.regions),
  });
  expect(() => drain(verifyWorkerDelivery(widenedComplete, graph, {}, meta))).not.toThrow();

  const shrunkComplete = structuredClone(complete);
  const fs = shrunkComplete.snapshot.fragments[0]!;
  const shrunk = { ...fs.bounds, maxU: fs.bounds.maxU - 1 };
  Object.assign(fs, { bounds: shrunk });
  Object.assign(shrunkComplete.model.regions[0]!, { fragment: fs, bounds: shrunk });
  expect(() => drain(verifyWorkerDelivery(shrunkComplete, graph, {}, meta))).toThrow(/root/);

  const widenedOverview = structuredClone(overview);
  const ovBounds = { ...widenedOverview.root.bounds, maxU: widenedOverview.root.bounds.maxU + 1 };
  Object.assign(widenedOverview.root.fragment, { bounds: ovBounds });
  Object.assign(widenedOverview.root, { bounds: ovBounds });
  expect(() => drain(verifyWorkerDelivery(widenedOverview, graph, {}, meta))).toThrow(/root/);
});
