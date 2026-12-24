import { expect, it } from 'vitest';
import { layoutGraph, packScene, type LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { verifyWorkerDelivery } from '../src/progressive/validate-delivery.js';
import { fromWire, toWire, wireTransfers } from '../src/progressive/wire.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { defaultPrismsHeightSpec } from '../src/world/heights.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';

function example() {
  const attributes = { value: 7 };
  const ports = [{ id: 'a', side: 'uMin', u: 0, v: 0.5, z: 0.5 }] as const;
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'node', containerId: 'root', attributes: { ...attributes }, ports }],
    landmarks: [
      { id: 'mark', kind: 'marker', containerId: 'root', attributes: { ...attributes }, ports },
    ],
    edges: [],
  };
  const source = structuredClone(graph);
  const results = Array.from(produceGraph(readGraph(source), {})).filter(Boolean);
  const [overview, complete] = results;
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected both deliveries');
  }
  const wire = structuredClone(toWire(complete));
  if (wire.phase !== 'complete') {
    throw new Error('Expected full geometry');
  }
  return { graph, source, overview, wire };
}

it('omits empty topology from the wire and rejects unsupported snapshot data', () => {
  const { source, wire } = example();
  expect(wire.snapshot).not.toHaveProperty('leaves');
  expect(wire.snapshot).not.toHaveProperty('branches');
  const result = drain(fromWire(wire, source));
  if (result.phase !== 'complete') {
    throw new Error('Expected full snapshot');
  }
  expect(result.snapshot).toMatchObject({ schemaVersion: 5, leaves: [], branches: [] });
  for (const fields of [{ schemaVersion: 4 }, { leaves: [] }, { branches: [{ mode: 'docked' }] }]) {
    const snapshot = { ...wire.snapshot };
    Object.assign(snapshot, fields);
    expect(() => drain(fromWire({ ...wire, snapshot }, source))).toThrow(/snapshot schema/);
  }
  Object.assign(result.snapshot, { branches: [{ mode: 'continuous' }] });
  expect(() => toWire(result)).toThrow(/snapshot schema/);
  expect(() => drain(verifyWorkerDelivery(result, source, {}, heightsMetaFor(source)))).toThrow(
    /graph snapshot/,
  );
});

it('reuses captured records for detail while keeping host and overview data independent', () => {
  const { graph, source, overview, wire } = example();
  const result = drain(fromWire(wire, source));
  if (result.phase !== 'complete') {
    throw new Error('Expected full snapshot');
  }
  drain(verifyWorkerDelivery(result, source, {}, heightsMetaFor(source), overview));
  for (const table of ['nodes', 'landmarks'] as const) {
    const row = result.snapshot[table][0]!;
    const host = graph[table][0]!;
    expect(row.attributes).toBe(source[table][0]!.attributes);
    expect(row.ports).toBe(source[table][0]!.ports);
    expect(row.attributes).not.toBe(host.attributes);
    expect(row.ports[0]).not.toBe(host.ports![0]);
    expect(row.attributes).not.toBe(overview.peak!.attributes);
    expect(row.ports[0]).not.toBe(overview.peak!.ports[0]);
  }
});

it('preserves shared cell lists through a worker transfer and checks every region', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'middle', parentId: 'root' },
      { id: 'leaf', parentId: 'middle' },
    ],
    nodes: [{ id: 'node', containerId: 'leaf', footprint: [32, 32] }],
    landmarks: [],
    edges: [],
  };
  const complete = Array.from(produceGraph(readGraph(graph), {})).at(-1);
  if (complete?.phase !== 'complete') {
    throw new Error('Expected full snapshot');
  }
  // Keep the same cells but give the middle region a distinct list.
  const [root, middle, leaf] = complete.model.regions;
  expect(root!.cells).toBe(leaf!.cells);
  Object.assign(middle!, { cells: [...root!.cells] });
  const message = toWire(complete);
  const wire = structuredClone(message, { transfer: wireTransfers(message) });
  if (wire.phase !== 'complete') {
    throw new Error('Expected full geometry');
  }
  const result = drain(fromWire(wire, graph));
  if (result.phase !== 'complete') {
    throw new Error('Expected full snapshot');
  }
  drain(verifyWorkerDelivery(result, graph, {}, heightsMetaFor(graph)));
  for (const regions of [wire.model.regions, result.model.regions]) {
    expect(regions[0]!.cells).toBe(regions[2]!.cells);
    expect(regions[0]!.cells).not.toBe(regions[1]!.cells);
    expect(regions[0]!.cells[0]).toBe(regions[1]!.cells[0]);
  }
  Object.assign(wire.model.regions[2]!, { fragmentIndex: -1 });
  expect(() => drain(fromWire(wire, graph))).toThrow(/fragment reference/);
});

it('rejects a cell rank table exceeding decoded cell count before indexing', () => {
  const { source, wire } = example();
  Object.assign(wire.model.regions[0]!, { cells: [...Array<number>(8192).fill(0), -1] });
  expect(() => drain(fromWire(wire, source))).toThrow(/exceeds decoded cell count/);
});

it('can pause while preparing the independent copy of a wide overview peak', () => {
  const { graph } = example();
  const input = readGraph({ ...graph, landmarks: [] });
  const { attributes } = input.nodes[0]!;
  let reads = 0;
  for (let i = 0; i < 8192; i++) {
    Object.defineProperty(attributes, 'key' + i, { enumerable: true, get: () => ++reads });
  }
  for (const delivery of produceGraph(input, {})) {
    if (reads || delivery) {
      break;
    }
  }
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(8192);
});

it.each(['attributes', 'ports'])('pauses while extracting wide input %s', (table) => {
  const { graph } = example();
  const baseRow = structuredClone(graph.nodes[0]!);
  const fields = Array.from({ length: 8192 }, (_, i) => 'key' + i);
  let reads = 0;
  const row =
    table === 'attributes'
      ? {
          ...baseRow,
          attributes: Object.defineProperties(
            {},
            Object.fromEntries(
              fields.map((key) => [
                key,
                {
                  enumerable: true,
                  get: () => ++reads,
                },
              ]),
            ),
          ),
        }
      : {
          ...baseRow,
          ports: fields.map((key) => ({
            ...baseRow.ports![0]!,
            get id() {
              reads++;
              return key;
            },
          })),
        };
  const steps = extractGraphColumns(
    { ...graph, nodes: [row], landmarks: [] },
    defaultPrismsHeightSpec(),
  );
  let maximum = 0;
  for (;;) {
    const before = reads;
    const { done } = steps.next();
    maximum = Math.max(maximum, reads - before);
    if (done) {
      break;
    }
  }
  expect(reads).toBe(fields.length);
  expect(maximum).toBeLessThanOrEqual(2048);
});

it('restores geometry in placement order with no source names or ports in either reply', () => {
  const root = 'source-root';
  const child = 'source-child';
  const ports = [{ id: 'source-gate', side: 'uMin', u: 0, v: 0.5, z: 1 + 2 ** -25 }] as const;
  const graph: LayoutGraph = {
    containers: [
      { id: child, parentId: root, ports },
      { id: root, parentId: null, ports },
    ],
    nodes: [],
    landmarks: [{ id: 'source-peak', kind: 'source-kind', containerId: child }],
    edges: [],
  };
  const input = structuredClone(graph);
  const replies = [];
  for (const result of produceGraph(readGraph(input), {})) {
    if (!result) {
      continue;
    }
    const message = toWire(result);
    expect(JSON.stringify(message)).not.toContain('source-');
    const wire = structuredClone(message, { transfer: wireTransfers(message) });
    replies.push(drain(fromWire(wire, input)));
  }
  const [first, last] = replies;
  if (first?.phase !== 'overview' || last?.phase !== 'complete') {
    throw new Error('Expected both deliveries');
  }
  const inputMeta = heightsMetaFor(input);
  drain(verifyWorkerDelivery(first, input, {}, inputMeta));
  drain(verifyWorkerDelivery(last, input, {}, inputMeta, first));
  expect(first.root.peak).toMatchObject({
    fragmentIndex: 1,
    fragmentId: 'p:' + child,
    landmarkKind: 'source-kind',
  });
  expect(first.root.bounds).toBe(first.root.fragment.bounds);
  expect(first.root.fragment.ports![0]).not.toBe(input.containers[1]!.ports![0]);
  expect(last.snapshot.fragments[0]!.ports).toBe(input.containers[1]!.ports);
  expect(last.snapshot.fragments[1]!.ports).toBe(input.containers[0]!.ports);
  expect(last.snapshot.fragments[0]!.ports![0]).not.toBe(ports[0]);
  expect(last.model.regions[0]!.peak).toBe(last.model.regions[1]!.peak);
  for (const region of last.model.regions) {
    expect(region.fragment).toBe(last.snapshot.fragments[region.fragmentIndex]);
  }
  Object.assign(first.root.fragment.ports![0]!, { z: 0 });
  expect(last.snapshot.fragments[0]!.ports).toEqual(ports);
  const expected = packScene(layoutGraph(graph).scene);
  expect(last.snapshot).toEqual(expected);
  expect(Object.keys(last.snapshot.fragments[0]!)).toEqual(Object.keys(expected.fragments[0]!));
  const wrong = toWire(last);
  if (wrong.phase !== 'complete') {
    throw new Error('Expected detail geometry');
  }
  Object.assign(wrong.model.regions[0]!.peak!, { fragmentIndex: 0 });
  expect(() => drain(fromWire(wrong, input))).toThrow(/peak owner/);
});

it('checks fragment columns and references before looking up captured records', () => {
  const { source, wire } = example();
  const fragments = wire.snapshot.fragments;
  const { owners } = fragments;
  for (const invalid of [
    new Int32Array(1),
    new Uint32Array(0),
    new Uint32Array(new SharedArrayBuffer(4)),
  ]) {
    Object.assign(fragments, { owners: invalid });
    expect(() => drain(fromWire(wire, source))).toThrow(/fragment table/);
  }
  Object.assign(fragments, { owners });
  owners[0] = source.containers.length;
  expect(() => drain(fromWire(wire, source))).toThrow(/owner rank/);
  owners[0] = 0;
  Object.assign(wire.model.regions[0]!, { fragmentIndex: 0.5 });
  expect(() => drain(fromWire(wire, source))).toThrow(/fragment reference/);
  Object.assign(wire.model.regions[0]!, { fragmentIndex: 0 });
  Object.assign(fragments.rows[0]!, { ports: [] });
  expect(() => drain(fromWire(wire, source))).toThrow(/fragment record/);
});

it('shares a read budget when copying overview root and peak ports', () => {
  const { source, overview } = example();
  let reads = 0;
  const ports = Array.from({ length: 3072 }, (_, i) => ({
    side: 'uMin' as const,
    u: 0,
    v: 0,
    z: 0,
    get id() {
      reads++;
      return 'port' + i;
    },
  }));
  Object.assign(source.containers[0]!, { ports });
  Object.assign(source.nodes[0]!, { ports });
  Object.assign(source.landmarks[0]!, { ports });
  const steps = fromWire(toWire(overview), source);
  for (;;) {
    const before = reads;
    const { done } = steps.next();
    expect(reads - before).toBeLessThanOrEqual(2048);
    if (done) {
      break;
    }
  }
  expect(reads).toBe(ports.length * 2);
});
