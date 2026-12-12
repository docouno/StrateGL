import { expect, it } from 'vitest';
import { layoutGraph, packScene, type LayoutGraph, type LayoutOptions } from '../src/layout.js';
import { encodeEdges } from '../src/layout/edges.js';
import { drain } from '../src/layout/steps.js';
import { buildSummaries } from '../src/layout/summary.js';
import { takeValidatedTargets } from '../src/layout/validate-snapshot.js';
import {
  produceGraph,
  validateDelivery,
  type CompleteDelivery,
  type OverviewDelivery,
} from '../src/progressive/delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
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
      drain<void>(validateDelivery(delivery, graph, layout, pack));
    } else {
      expect(overview).toBeDefined();
      expect(received.phase === 'complete' && !('nodes' in received.snapshot)).toBe(true);
      complete = delivery;
      drain<void>(validateDelivery(delivery, graph, layout, pack, overview));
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
  expect(takeValidatedTargets(complete.snapshot)?.slots.size).toBe(
    graph.containers.length + graph.nodes.length + graph.landmarks.length,
  );
  expect(takeValidatedTargets(complete.snapshot)).toBeUndefined();
  return overview.root;
}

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
    expect(() => drain<void>(validateDelivery(value, graph, {}))).toThrow();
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
    expect(() => drain<void>(validateDelivery(value, graph, {}))).toThrow();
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
  expect(() =>
    drain<void>(validateDelivery({ ...complete, index: shifted.index }, graph, {})),
  ).toThrow(/spatial index/i);
  const current = structuredClone(overview);
  Object.assign(current.root.peak!, { u: 0 });
  expect(() => drain<void>(validateDelivery(complete, graph, {}, Prisms, current))).toThrow(
    /root changed/i,
  );
});
