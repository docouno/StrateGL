import { expect, it, vi } from 'vitest';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { produceGraph, type GraphDelivery } from '../src/progressive/delivery.js';
import type { RenderOverlay } from '../src/render/backend.js';
import * as descriptors from '../src/render/descriptors.js';
import { prepareGraphScene } from '../src/runtime/scene.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

function deliveryFor(phase: GraphDelivery['phase']) {
  const depth = phase === 'complete' ? 513 : 1;
  const span = phase === 'complete' ? 1 : 512;
  const input = {
    containers: Array.from({ length: depth }, (_, i) => ({
      id: 'r' + i,
      parentId: i ? 'r' + (i - 1) : null,
    })),
    nodes: [{ id: 'n', containerId: 'r' + (depth - 1), footprint: [span, span] as const }],
    edges: [],
    landmarks: [],
  };
  for (const delivery of produceGraph(drain(readGraph(input)), {})) {
    if (delivery?.phase === phase) {
      return delivery;
    }
  }
  throw new Error('Missing graph delivery');
}

it.each(['overview', 'complete'] as const)(
  'pauses while preparing ground and rolls back a partial upload for %s',
  (phase) => {
    const delivery = deliveryFor(phase);
    if (delivery.phase === 'complete') {
      expect(delivery.snapshot.chunks).toHaveLength(1);
      expect(delivery.snapshot.chunks[0]!.ground.fragmentIndex).toHaveLength(513);
    }
    const pages = new Set(['shown']);
    let uploaded = 0;
    const backend = {
      state: 'ready' as const,
      batchSceneChunks(apply: () => void) {
        apply();
      },
      installSceneChunk(id: string, chunk: descriptors.ChunkData) {
        pages.add(id);
        if (chunk.source.ground?.length) {
          uploaded++;
        }
      },
      setChunk(id: string) {
        pages.delete(id);
      },
    };
    const world = compileWorldPack(Prisms);
    const lod = { maxInstances: 100_000 };
    const steps = prepareGraphScene(delivery, world, 'next', undefined, lod, backend);
    // Count real surface descriptors between pauses, independently of machine speed.
    const checked = vi.spyOn(descriptors, 'validateChunk');
    const batches: number[] = [];
    while (!uploaded && !steps.next().done) {
      const fields = checked.mock.calls.filter(([chunk]) => chunk.ground?.length).length;
      if (fields) {
        batches.push(fields);
      }
      checked.mockClear();
    }
    checked.mockRestore();
    expect(batches.length).toBeGreaterThan(1);
    expect(Math.max(...batches)).toBeLessThanOrEqual(128);
    const total = batches.reduce((a, b) => a + b, 0);
    expect(uploaded).toBeGreaterThan(0);
    expect(uploaded).toBeLessThan(total);
    const candidate: Generator<void, unknown> = steps;
    candidate.return(undefined);
    expect([...pages]).toEqual(['shown']);

    const retry = drain(prepareGraphScene(delivery, world, 'next', undefined, lod, backend));
    const ground = retry.lod!.ground.flat();
    expect(ground).toHaveLength(total);
    expect(ground.every(({ id }) => pages.has(id))).toBe(true);
  },
);

it.each([
  { nodes: 48, ports: 4, split: false },
  { nodes: 48, ports: 64, split: true },
  { nodes: 3, ports: 200, split: true },
  { nodes: 1, ports: 512, split: false },
  { nodes: 1, ports: 600, split: true },
  { nodes: 1, ports: 12_000, split: true },
])(
  'bounds each step while preparing and uploading rings for $nodes × $ports ports',
  ({ nodes, ports, split }) => {
    const input = {
      containers: [{ id: 'r', parentId: null }],
      nodes: Array.from({ length: nodes }, (_, i) => ({
        id: 'n' + i,
        containerId: 'r',
        ports: Array.from({ length: ports }, (_, j) => ({
          id: 'p' + j,
          side: 'uMin' as const,
          u: 0,
          v: j / ports,
          z: 0,
        })),
      })),
      edges: [],
      landmarks: [],
    };
    const flow = produceGraph(drain(readGraph(input)), { reserveRatio: 0, minFreeSlots: 0 });
    const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
    if (delivery?.phase !== 'complete') {
      throw new Error('Missing complete graph');
    }
    expect(delivery.snapshot.chunks).toHaveLength(1);
    const prepared: number[] = [];
    const uploaded: number[] = [];
    let segments = 0;
    let outlines = 0;
    let pages = 0;
    const backend = {
      state: 'ready' as const,
      batchSceneChunks(apply: () => void) {
        apply();
      },
      installSceneChunk(_id: string, _chunk: descriptors.ChunkData, overlay?: RenderOverlay) {
        if (overlay) {
          pages++;
          segments += segmentCount(overlay.polylines, 'contact');
          outlines += segmentCount(overlay.polylines, 'outline');
        }
      },
      setChunk() {},
    };
    const lod = { maxInstances: 100_000 };
    const steps = prepareGraphScene(
      delivery,
      compileWorldPack(Prisms),
      'ports',
      undefined,
      lod,
      backend,
    );
    const checked = vi.spyOn(descriptors, 'checkLines');
    let step = steps.next();
    while (!step.done) {
      const count = checked.mock.calls.reduce(
        (sum, [lines]) => sum + segmentCount(lines, 'contact'),
        0,
      );
      if (count) {
        prepared.push(count);
      }
      checked.mockClear();
      if (segments) {
        uploaded.push(segments);
        segments = 0;
      }
      step = steps.next();
    }
    checked.mockRestore();
    const total = nodes * ports * 16;
    expect(outlines).toBe(nodes * 4);
    if (nodes === 1) {
      expect(step.value.lod!.detail.flat()).toHaveLength(1);
    }
    expect(pages > 1).toBe(split);
    for (const batches of [prepared, uploaded]) {
      expect(batches.reduce((a, b) => a + b, 0)).toBe(total);
      expect(batches.length > 1).toBe(split);
      expect(Math.max(...batches)).toBeLessThanOrEqual(512 * 16);
      const unit = ports > 512 ? 16 : ports * 16;
      expect(batches.every((n) => n % unit === 0)).toBe(true);
    }
  },
);

function segmentCount(lines: RenderOverlay['polylines'], color: 'contact' | 'outline'): number {
  return lines.reduce(
    (count, line) =>
      count + (line.color === color ? line.segments.length / descriptors.SEGMENT_STRIDE : 0),
    0,
  );
}
