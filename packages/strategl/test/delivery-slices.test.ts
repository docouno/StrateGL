import { expect, it } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { produceGraph } from '../src/progressive/delivery.js';
import { validateDelivery } from '../src/progressive/validate-delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';

function deliveries(graph: LayoutGraph) {
  const [overview, complete] = [...produceGraph(drain(readGraph(graph)), {})].filter(Boolean);
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected both deliveries');
  }
  return { overview, complete };
}

// Count source reads so the independent snapshot validation cannot mask a long comparison.
function measure(steps: Generator<void, unknown>, reads: () => number) {
  const start = reads();
  let maximum = 0;
  for (;;) {
    const before = reads();
    const { done } = steps.next();
    maximum = Math.max(maximum, reads() - before);
    if (done) {
      return { total: reads() - start, maximum };
    }
  }
}

it.each([
  { table: 'peak', rows: 1, width: 8192 },
  { table: 'nodes', rows: 64, width: 128 },
  { table: 'edges', rows: 64, width: 128 },
])('pauses within and across records while comparing $table', ({ table, rows, width }) => {
  const fields: Record<string, number> = {};
  let reads = 0;
  for (let i = 0; i < width; i++) {
    Object.defineProperty(fields, 'field' + i, {
      enumerable: true,
      get() {
        reads++;
        return i;
      },
    });
  }
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: rows }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      attributes: table === 'edges' ? {} : fields,
    })),
    landmarks: [],
    edges:
      table === 'edges'
        ? Array.from({ length: rows }, (_, i) => ({
            id: 'e' + i,
            source: { entityId: 'root' },
            target: { entityId: 'n' + i },
            directed: true,
            metadata: fields,
          }))
        : [],
  };
  const { overview, complete } = deliveries(graph);
  const delivery = table === 'peak' ? overview : complete;
  const result = measure(validateDelivery(delivery, graph, {}), () => reads);
  expect(result.total).toBe(rows * width);
  expect(result.maximum).toBeLessThanOrEqual(2048);

  if (table !== 'peak') {
    // Wire detail reuses the captured fields. Only the snapshot's scalar checks remain.
    const shared = drain(fromWire(toWire(complete), graph));
    const reused = measure(validateDelivery(shared, graph, {}), () => reads);
    expect(reused.total).toBe(table === 'edges' ? 0 : rows * width);
  }

  const tail =
    table === 'peak'
      ? overview.peak!.attributes
      : table === 'edges'
        ? complete.snapshot.edges.at(-1)!.metadata!
        : complete.snapshot.nodes.at(-1)!.attributes;
  Object.assign(tail, { ['field' + (width - 1)]: -1 });
  expect(() => drain(validateDelivery(delivery, graph, {}))).toThrow(/Invalid graph (object|edge)/);
});

it('pauses inside port lists on both the root fragment and the promoted object', () => {
  let reads = 0;
  const ports = Array.from({ length: 4096 }, (_, i) => ({
    get id() {
      reads++;
      return 'port' + i;
    },
    side: 'uMin' as const,
    u: 0,
    v: 0.5,
    z: 0.5,
  }));
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null, ports }],
    nodes: [{ id: 'n', containerId: 'root', ports }],
    landmarks: [],
    edges: [],
  };
  const { overview, complete } = deliveries(graph);
  for (const delivery of [overview, complete]) {
    const result = measure(validateDelivery(delivery, graph, {}), () => reads);
    expect(result.total).toBeGreaterThanOrEqual(ports.length * 2);
    expect(result.maximum).toBeLessThanOrEqual(2048);
  }
});
