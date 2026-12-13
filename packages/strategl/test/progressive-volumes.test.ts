import { expect, it } from 'vitest';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { produceGraph } from '../src/progressive/delivery.js';
import { INSTANCE_STRIDE } from '../src/render/descriptors.js';
import { prepareGraphScene } from '../src/runtime/scene.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

it.each([
  { boxes: 3, split: false, oversized: false },
  { boxes: 256, split: true, oversized: false },
  { boxes: 512, split: true, oversized: true },
])('bounds uploads between yields with $boxes boxes per node', ({ boxes, split, oversized }) => {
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
    nodes: Array.from({ length: 192 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(drain(readGraph(input)), {}, pack);
  const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }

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
      let count = 0;
      for (const { geometry } of source.volumes ?? []) {
        count += geometry.length / INSTANCE_STRIDE;
      }
      installed.set(id, count);
      rows += count;
    },
    setChunk() {},
  });

  let uploads = 0;
  let foundOversized = false;
  for (;;) {
    const before = installed.size;
    rows = 0;
    const step = steps.next();
    if (rows) {
      uploads++;
    }
    if (rows > 24_576) {
      expect(installed.size - before).toBe(1);
      foundOversized = true;
    }
    if (step.done) {
      const detail = step.value.lod!.detail.flat();
      const total = detail.reduce((sum, page) => sum + installed.get(page.full)!, 0);
      expect(total).toBe(input.nodes.length * boxes);
      break;
    }
  }
  expect(uploads > 1).toBe(split);
  expect(foundOversized).toBe(oversized);
});
