import { expect, it } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { drain } from '../src/layout/steps.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { extractHeightSpec } from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';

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
  { table: 'nodes', rows: 64, width: 128 },
  { table: 'edges', rows: 64, width: 128 },
  { table: 'wide-node', rows: 1, width: 8192 },
  { table: 'wide-edge', rows: 1, width: 8192 },
])(
  'pauses within and across records while validating $table attributes/metadata',
  ({ table, rows, width }) => {
    const isEdge = table === 'edges' || table === 'wide-edge';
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
        attributes: isEdge ? {} : fields,
      })),
      landmarks: [],
      edges: isEdge
        ? Array.from({ length: rows }, (_, i) => ({
            id: 'e' + i,
            source: { entityId: 'root' },
            target: { entityId: 'n' + i },
            directed: true,
            metadata: fields,
          }))
        : [],
    };
    const spec = extractHeightSpec(Prisms);
    const result = measure(extractGraphColumns(graph, spec), () => reads);
    expect(result.total).toBe(rows * width);
    // Batched inline check + ReadBudget deferred loop bounds reads per generator step.
    expect(result.maximum).toBeLessThanOrEqual(4096);

    const badGraph: LayoutGraph = {
      ...graph,
      ...(isEdge
        ? {
            edges: [
              {
                id: 'e-bad',
                source: { entityId: 'root' },
                target: { entityId: 'n0' },
                directed: true,
                metadata: { bad: Number.NaN },
              },
            ],
          }
        : {
            nodes: [{ id: 'n0', containerId: 'root', attributes: { bad: Number.NaN } }],
          }),
    };
    expect(() => drain(extractGraphColumns(badGraph, spec))).toThrow(/Invalid scalar/);
  },
);

it('pauses inside port lists on containers and objects during extraction', () => {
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
  const result = measure(extractGraphColumns(graph, extractHeightSpec(Prisms)), () => reads);
  expect(result.total).toBeGreaterThanOrEqual(ports.length * 2);
  expect(result.maximum).toBeLessThanOrEqual(2048);
});
