import { expect, it, vi } from 'vitest';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { produceGraph } from '../src/progressive/delivery.js';
import type { RenderChunk } from '../src/render/backend.js';
import * as descriptors from '../src/render/descriptors.js';
import { prepareGraphScene } from '../src/runtime/scene.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

function volumeRows(chunk: RenderChunk): number {
  let count = 0;
  for (const { geometry } of chunk.volumes ?? []) {
    count += geometry.length / descriptors.INSTANCE_STRIDE;
  }
  return count;
}

it.each([
  { boxes: 3, nodes: 192, split: false },
  { boxes: 256, nodes: 192, split: true },
  { boxes: 512, nodes: 192, split: true },
  { boxes: 5_120, nodes: 72, split: true },
  { boxes: 24_577, nodes: 2, split: true },
])('bounds preparation and uploads for $nodes × $boxes boxes', ({ boxes, nodes, split }) => {
  const pack = structuredClone(Prisms);
  Object.assign(pack.assemblies[0]!.variants[0]!.stages[0]!, {
    boxes: Array.from({ length: boxes }, (_, i) => ({
      material: 'accent',
      min: [0, 0, i / boxes],
      max: [1, 1, (i + 1) / boxes],
    })),
  });
  const input = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: nodes }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(drain(readGraph(input)), {}, pack);
  const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const sizes = delivery.snapshot.chunks.map((chunk) => chunk.nodes.entityIndex.length);
  expect(Math.max(...sizes)).toBeGreaterThanOrEqual(Math.min(nodes, 64));

  const installed = new Map<string, number>();
  let rows = 0;
  const lod = { maxInstances: 4096 };
  const steps = prepareGraphScene(delivery, compileWorldPack(pack), 'scene', undefined, lod, {
    state: 'ready',
    batchSceneChunks(apply) {
      const before = installed.size;
      apply();
      expect(installed.size).toBeGreaterThan(before);
    },
    installSceneChunk(id, { source }) {
      const count = volumeRows(source);
      installed.set(id, count);
      rows += count;
    },
    setChunk() {},
  });

  const checked = vi.spyOn(descriptors, 'validateChunk');
  let prepared = 0;
  const uploads: number[] = [];
  for (;;) {
    const before = installed.size;
    rows = 0;
    const step = steps.next();
    const built = checked.mock.calls.reduce((sum, [chunk]) => sum + volumeRows(chunk), 0);
    checked.mockClear();
    // One indivisible object can exceed the limit. Preparation includes
    // its coarse and plan rows, but those are uploaded separately.
    expect(built).toBeLessThanOrEqual(Math.max(24_576, boxes + 2));
    prepared += built;
    if (rows) {
      uploads.push(rows);
    }
    if (rows > 24_576) {
      expect(installed.size - before).toBe(1);
      expect(rows).toBe(boxes);
    }
    if (step.done) {
      checked.mockRestore();
      const detail = step.value.lod!.detail.flat();
      const total = detail.reduce((sum, page) => sum + installed.get(page.full)!, 0);
      expect(total).toBe(nodes * boxes);
      for (const page of detail) {
        const count = installed.get(page.plan)!;
        expect(installed.get(page.coarse)).toBe(count);
        expect(installed.get(page.full)).toBe(count * boxes);
      }
      break;
    }
  }
  expect(prepared).toBe(uploads.reduce((a, b) => a + b, 0));
  expect(uploads.length > 1).toBe(split);
  expect(uploads.filter((rows) => rows > 24_576)).toHaveLength(boxes > 24_576 ? nodes : 0);
});
