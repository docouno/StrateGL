import { expect, it, vi } from 'vitest';
import { layoutGraph } from '../src/layout.js';
import { prepareGraph, readGraph } from '../src/layout/graph.js';
import * as grid from '../src/layout/grid.js';
import { packSceneSteps } from '../src/layout/pack.js';
import { measure } from '../src/layout/shelves.js';
import { drain } from '../src/layout/steps.js';

it('pauses within sibling ordering and shelf trials, keeping source order for ties', () => {
  const children = Array.from({ length: 8193 }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
  const input = {
    containers: [{ id: 'root', parentId: null }, ...children],
    nodes: [],
    landmarks: [],
    edges: [],
  };
  const graph = drain(prepareGraph(drain(readGraph(input))));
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

it('bounds parent walks, range checks and bounds propagation in a single deep chunk', () => {
  const count = 8192;
  const containers = Array.from({ length: count }, (_, i) => ({
    id: 'c' + i,
    parentId: i ? 'c' + (i - 1) : null,
  })).reverse();
  const { scene } = layoutGraph({
    containers,
    nodes: [{ id: 'n', containerId: containers[0]!.id, heightEnvelope: 7 }],
    landmarks: [],
    edges: [],
  });
  const steps = packSceneSteps(scene);
  const ranges = vi.spyOn(grid, 'groundAxisRange');
  const lookups = vi.spyOn(Map.prototype, 'get');
  let maxLookups = 0;
  let maxRanges = 0;
  try {
    for (;;) {
      ranges.mockClear();
      lookups.mockClear();
      const result = steps.next();
      maxLookups = Math.max(maxLookups, lookups.mock.calls.length);
      maxRanges = Math.max(maxRanges, ranges.mock.calls.length);
      if (result.done) {
        expect(result.value.chunks).toHaveLength(1);
        expect(result.value.chunks[0]!.ground.fragmentIndex).toHaveLength(count);
        expect(result.value.fragments[0]!.bounds.maxHeightZ).toBe(7);
        break;
      }
    }
  } finally {
    lookups.mockRestore();
    ranges.mockRestore();
  }
  expect(maxLookups).toBeLessThan(count);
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
