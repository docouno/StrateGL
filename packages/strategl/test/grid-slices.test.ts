import { expect, it, vi } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { verifyWorkerDelivery } from '../src/progressive/validate-delivery.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';

// Count sparse cell lookups between pauses, independent of CPU speed and GC.
// Other maps (placement, chunks and indices) also contribute on the same step.
function measureSteps<T, R>(steps: Generator<T, R>) {
  const lookups = vi.spyOn(Map.prototype, 'get');
  let maximum = 0;
  try {
    for (;;) {
      lookups.mockClear();
      const next = steps.next();
      maximum = Math.max(maximum, lookups.mock.calls.length);
      if (next.done || next.value) {
        return { next, maximum };
      }
    }
  } finally {
    lookups.mockRestore();
  }
}

it.each([
  { count: 1, width: 16_789, depth: 17 },
  { count: 90, width: 65, depth: 57 },
])(
  'bounds grid work per step in both phases for $count × $width × $depth',
  ({ count, width, depth }) => {
    const graph: LayoutGraph = {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: count }, (_, i) => ({
        id: 'n' + i,
        containerId: 'root',
        footprint: [width, depth] as const,
      })),
      edges: [],
      landmarks: [],
    };
    const meta = heightsMetaFor(graph);
    const flow = produceGraph(drain(readGraph(graph)), {});
    const first = measureSteps(flow);
    const last = measureSteps(flow);
    const overview = first.next.value;
    const complete = last.next.value;
    if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
      throw new Error('Expected both deliveries');
    }
    const accepted = measureSteps(verifyWorkerDelivery(overview, graph, {}, meta));
    const checked = measureSteps(verifyWorkerDelivery(complete, graph, {}, meta, overview));
    expect(accepted.next.done && checked.next.done).toBe(true);
    for (const result of [first, last, accepted, checked]) {
      expect(result.maximum).toBeLessThan(4096);
    }
    for (const root of [overview.root, complete.model.regions[0]!]) {
      expect(root.cells.reduce((sum, cell) => sum + cell.occupiedArea, 0)).toBe(
        count * width * depth,
      );
      expect(root.cells.reduce((sum, cell) => sum + cell.count, 0)).toBe(count);
    }
  },
);
