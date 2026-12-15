import { expect, it, vi } from 'vitest';
import { COARSE, FULL } from '../src/layout/detail.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { buildTargetDataFromSnapshot } from '../src/progressive/validate-delivery.js';
import type { RenderChunk } from '../src/render/backend.js';
import * as descriptors from '../src/render/descriptors.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import * as instances from '../src/runtime/instances.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { produceGraph } from './produce-graph.js';

function volumeRows(chunk: RenderChunk): number {
  let count = 0;
  for (const { geometry } of chunk.volumes ?? []) {
    count += geometry.length / descriptors.INSTANCE_STRIDE;
  }
  return count;
}

it.each([
  { boxes: 3, nodes: 192 },
  { boxes: 256, nodes: 192 },
  { boxes: 512, nodes: 192 },
  { boxes: 5_120, nodes: 72 },
  { boxes: 24_577, nodes: 2 },
])(
  'defers detail volumes during cold open and uploads exact plan/coarse/full rows on demand for $nodes × $boxes boxes',
  ({ boxes, nodes }) => {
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
    const flow = produceGraph(readGraph(input), {}, pack);
    const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
    if (delivery?.phase !== 'complete') {
      throw new Error('Missing complete graph');
    }
    const sizes = delivery.snapshot.chunks.map((chunk) => chunk.nodes.entityIndex.length);
    expect(Math.max(...sizes)).toBeGreaterThanOrEqual(Math.min(nodes, 64));

    const installed = new Map<string, number>();
    const binding = drain(
      prepareGraphScene(
        delivery,
        compileWorldPack(pack),
        'scene',
        undefined,
        { maxInstances: 4096 },
        {
          state: 'ready',
          batchSceneChunks(apply) {
            apply();
          },
          installSceneChunk(id, { source }) {
            installed.set(id, volumeRows(source));
          },
          setChunk(id, chunk) {
            if (!chunk) {
              installed.delete(id);
            }
          },
        },
        undefined,
        'isometric',
        drain(buildTargetDataFromSnapshot(delivery.snapshot, false)),
      ),
    );
    // Detail volume pages remain unbuilt until requested for a terminal region.
    expect(binding.lod.detail.flat()).toHaveLength(0);

    const lazy = binding.lod.lazy!;
    const allocate = vi.spyOn(instances, 'makePage');
    let priced = 0;
    try {
      for (let part = 0; part < delivery.model.regions.length; part++) {
        for (const [i] of lazy.detailPages(part).entries()) {
          priced += lazy.priceDetailPage(part, i, 'isometric', FULL, true, false);
        }
      }
      expect(priced).toBe(nodes * boxes);
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      allocate.mockRestore();
    }
    for (let part = 0; part < delivery.model.regions.length; part++) {
      for (const [i] of lazy.detailPages(part).entries()) {
        lazy.ensureDetailPage(part, i, 'plan', COARSE, true, false);
        lazy.ensureDetailPage(part, i, 'isometric', COARSE, true, false);
        lazy.ensureDetailPage(part, i, 'isometric', FULL, true, true);
      }
    }
    const detail = binding.lod.detail.flatMap((pages) => pages ?? []);
    const total = detail.reduce((sum, page) => sum + installed.get(page.full!.volume)!, 0);
    expect(total).toBe(nodes * boxes);
    for (const page of detail) {
      const count = installed.get(page.plan)!;
      expect(installed.get(page.coarse)).toBe(count);
      expect(installed.get(page.full!.volume)).toBe(count * boxes);
    }
  },
);

it('uploads multi-material detail volume chunks through the precomputed-bounds fast path', () => {
  const pack = structuredClone(Prisms);
  const materials = pack.materials.tiles.map((m) => m.id);
  expect(materials.length).toBeGreaterThanOrEqual(2);
  Object.assign(pack.assemblies[0]!.variants[0]!.stages[0]!, {
    boxes: [
      { material: materials[0]!, min: [0, 0, 0], max: [1, 1, 0.5] },
      { material: materials[1]!, min: [0.1, 0.1, 0.5], max: [0.9, 0.9, 1] },
    ],
  });
  const input = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 16 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(readGraph(input), {}, pack);
  const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const uploaded = new Map<
    string,
    { source: RenderChunk; bounds: descriptors.ChunkData['bounds'] }
  >();
  const validateSpy = vi.spyOn(descriptors, 'validateChunk');
  try {
    const binding = drain(
      prepareGraphScene(
        delivery,
        compileWorldPack(pack),
        'multi',
        undefined,
        { maxInstances: 4096 },
        {
          state: 'ready',
          batchSceneChunks(apply) {
            apply();
          },
          installSceneChunk(id, { source, bounds }) {
            uploaded.set(id, { source, bounds });
          },
          setChunk(id, chunk) {
            if (!chunk) {
              uploaded.delete(id);
            }
          },
        },
        undefined,
        'isometric',
        drain(buildTargetDataFromSnapshot(delivery.snapshot, false)),
      ),
    );
    expect(validateSpy).toHaveBeenCalled();
    validateSpy.mockClear();
    const lazy = binding.lod.lazy!;
    for (let part = 0; part < delivery.model.regions.length; part++) {
      for (const [i] of lazy.detailPages(part).entries()) {
        lazy.ensureDetailPage(part, i, 'isometric', FULL, true, true);
      }
    }
    // Every volume chunk must bypass validateChunk through the precomputed-bounds fast path.
    for (const [chunk] of validateSpy.mock.calls) {
      expect(chunk.volumes).toBeUndefined();
    }
    const detail = binding.lod.detail.flatMap((pages) => pages ?? []);
    expect(detail.length).toBeGreaterThan(0);
    let totalRows = 0;
    let sawMultiMaterial = false;
    for (const page of detail) {
      const entry = uploaded.get(page.full!.volume)!;
      expect(entry.bounds).not.toBeNull();
      expect(entry.bounds!.maxU).toBeGreaterThan(entry.bounds!.minU);
      expect(entry.bounds!.maxZ).toBeGreaterThan(entry.bounds!.minZ);
      const chunk = entry.source;
      expect(chunk.volumes).toBeDefined();
      for (const batch of chunk.volumes!) {
        totalRows += batch.geometry.length / descriptors.INSTANCE_STRIDE;
        expect(batch.bounds).toBeDefined();
        if (Array.isArray(batch.material)) {
          sawMultiMaterial = true;
          expect(new Set(batch.material)).toEqual(new Set([materials[0], materials[1]]));
        }
      }
    }
    expect(sawMultiMaterial).toBe(true);
    expect(totalRows).toBe(16 * 2);
  } finally {
    validateSpy.mockRestore();
  }
});
