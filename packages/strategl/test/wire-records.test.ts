import { expect, it } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { captureGraph, readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { validateSnapshotSteps } from '../src/layout/validate-snapshot.js';
import { produceGraph, validateDelivery } from '../src/progressive/delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';

function example() {
  const attributes = { value: 7 };
  const ports = [{ id: 'a', side: 'uMin', u: 0, v: 0.5, z: 0.5 }] as const;
  const object = { containerId: 'root', attributes, ports };
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'node', ...object }],
    landmarks: [{ id: 'mark', kind: 'marker', ...object }],
    edges: [],
  };
  const source = drain(captureGraph(graph, new AbortController().signal));
  const results = Array.from(produceGraph(drain(readGraph(source)), {})).filter(Boolean);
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

it('reuses captured records for detail while keeping host and overview data independent', () => {
  const { graph, source, overview, wire } = example();
  const result = drain(fromWire(wire, source));
  if (result.phase !== 'complete') {
    throw new Error('Expected full snapshot');
  }
  drain(validateDelivery(result, source, {}, undefined, overview));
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

it('pauses inside a long region and rejects invalid cell ranks after resumption', () => {
  const { source, wire } = example();
  Object.assign(wire.model.regions[0]!, { cells: [...Array<number>(8192).fill(0), -1] });
  const steps = fromWire(wire, source);
  expect(steps.next().done).toBe(false);
  expect(() => drain(steps)).toThrow(/summary cell rank/);
});

it('can pause while preparing the independent copy of a wide overview peak', () => {
  const { graph } = example();
  const input = drain(readGraph({ ...graph, landmarks: [] }));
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

it.each(['attributes', 'ports'])('pauses while checking wide snapshot %s', (table) => {
  const { source, wire } = example();
  const full = drain(fromWire(wire, source));
  if (full.phase !== 'complete') {
    throw new Error('Expected full snapshot');
  }
  const row = full.snapshot.nodes[0]!;
  const fields = Array.from({ length: 8192 }, (_, i) => 'key' + i);
  let reads = 0;
  if (table === 'attributes') {
    for (const key of fields) {
      Object.defineProperty(row.attributes, key, { enumerable: true, get: () => ++reads });
    }
  } else {
    const ports = fields.map((key) => ({
      ...row.ports[0]!,
      get id() {
        reads++;
        return key;
      },
    }));
    Object.assign(row, { ports });
  }
  const steps = validateSnapshotSteps(full.snapshot, true);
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
