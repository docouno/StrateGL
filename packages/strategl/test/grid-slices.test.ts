import { expect, it, vi } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import type { PackedFragment } from '../src/layout/snapshot.js';
import { createGrid } from '../src/layout/summary-grid.js';
import { verifyWorkerDelivery } from '../src/progressive/validate-delivery.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';

function countSteps<T, R>(steps: Generator<T, R>) {
  let yields = 0;
  for (;;) {
    const next = steps.next();
    if (next.done || next.value) {
      return { next, yields };
    }
    yields++;
  }
}

it('cooperatively slices far-grid construction and verification on a 10,000-node graph', () => {
  const count = 10_000;
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: count }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      footprint: [2, 2] as const,
    })),
    edges: [],
    landmarks: [],
  };
  const meta = heightsMetaFor(graph);
  const flow = produceGraph(readGraph(graph), {});
  const first = countSteps(flow);
  const last = countSteps(flow);
  const overview = first.next.value;
  const complete = last.next.value;
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected both deliveries');
  }
  expect(overview.root.cells[0]!.far).toBe(true);
  expect(first.yields).toBeGreaterThanOrEqual(4);
  expect(last.yields).toBeGreaterThanOrEqual(4);

  const accepted = countSteps(verifyWorkerDelivery(overview, graph, {}, meta));
  const checked = countSteps(verifyWorkerDelivery(complete, graph, {}, meta, overview));
  expect(accepted.next.done && checked.next.done).toBe(true);
  expect(accepted.yields).toBeGreaterThanOrEqual(2);
  expect(checked.yields).toBeGreaterThanOrEqual(2);

  for (const root of [overview.root, complete.model.regions[0]!]) {
    expect(root.cells.reduce((sum, cell) => sum + cell.occupiedArea, 0)).toBe(count * 4);
    expect(root.cells.reduce((sum, cell) => sum + cell.count, 0)).toBe(count);
  }
});

it('bounds sparse near-grid cell lookups per cover step below 4096', () => {
  const fragment: PackedFragment = {
    fragmentId: 'p:root',
    logicalContainerId: 'root',
    spatialHostId: 'root',
    role: 'primary',
    u: 0,
    v: 0,
    spanU: 16_789,
    spanV: 40,
    ports: [],
    bounds: { minU: 0, minV: 0, minZ: 0, maxU: 16_789, maxV: 40, maxHeightZ: 1 },
  };
  const grid = createGrid(fragment);
  const box = { u: 0, v: 0, spanU: 16_789, spanV: 40 };
  const lookups = vi.spyOn(Map.prototype, 'get');
  let total = 0;
  let maximum = 0;
  let pauses = 0;
  try {
    for (;;) {
      lookups.mockClear();
      const done = grid.cover(box);
      const step = lookups.mock.calls.length;
      total += step;
      maximum = Math.max(maximum, step);
      if (done) {
        break;
      }
      pauses++;
    }
  } finally {
    lookups.mockRestore();
  }
  expect(total).toBeGreaterThan(4096);
  expect(pauses).toBeGreaterThanOrEqual(2);
  expect(maximum).toBeLessThanOrEqual(4096);
});
