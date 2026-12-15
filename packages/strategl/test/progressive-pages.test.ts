import { expect, it, vi } from 'vitest';
import { FULL } from '../src/layout/detail.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import type { GraphDelivery } from '../src/progressive/produce.js';
import { buildTargetDataFromSnapshot } from '../src/progressive/validate-delivery.js';
import type { RenderBackend, RenderOverlay } from '../src/render/backend.js';
import * as descriptors from '../src/render/descriptors.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import { countDecorations } from '../src/runtime/ground.js';
import * as lines from '../src/runtime/lines.js';
import { createLodPages } from '../src/runtime/lod-pages.js';
import { createLazySummaryPages } from '../src/runtime/summary-pages.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { produceGraph } from './produce-graph.js';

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
  for (const delivery of produceGraph(readGraph(input), {})) {
    if (delivery?.phase === phase) {
      return delivery;
    }
  }
  throw new Error('Missing graph delivery');
}

it('leaves untouched regions without ground, detail or summary page arrays', () => {
  const delivery = deliveryFor('complete');
  if (delivery.phase !== 'complete') {
    throw new Error('Expected complete delivery');
  }
  const { model, overviewIndex } = delivery;
  const register = vi.fn();
  const lazy = createLazySummaryPages(
    model,
    compileWorldPack(Prisms),
    overviewIndex,
    'lazy',
    vi.fn(),
    register,
    register,
  );
  const pages = createLodPages(10_000, register).finish(lazy.summary);
  expect(Object.keys(pages.ground)).toHaveLength(0);
  expect(Object.keys(pages.detail)).toHaveLength(0);
  expect(Object.keys(pages.summary.blocks)).toHaveLength(0);
  expect(Object.keys(pages.summary.overview.silhouettes)).toHaveLength(0);
  lazy.priceBlocks(model.root, 'plan');
  expect(Object.keys(pages.summary.blocks)).toEqual([String(model.root)]);
});

it('pauses while preparing root ground and rolls back a partial upload for overview', () => {
  const delivery = deliveryFor('overview');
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
  expect(Math.max(...batches)).toBeLessThanOrEqual(64);
  const total = batches.reduce((a, b) => a + b, 0);
  expect(uploaded).toBeGreaterThan(0);
  expect(uploaded).toBeLessThan(total);
  const candidate: Generator<void, unknown> = steps;
  candidate.return(undefined);
  expect([...pages]).toEqual(['shown']);

  const retry = drain(prepareGraphScene(delivery, world, 'next', undefined, lod, backend));
  const ground = retry.lod.ground.flat();
  expect(ground).toHaveLength(total);
  expect(ground.every((page) => page && pages.has(page.id))).toBe(true);
});

it('stages only root ground for deep complete graphs and uploads child ground lazily on demand', () => {
  const delivery = deliveryFor('complete');
  if (delivery.phase !== 'complete') {
    throw new Error('Expected complete delivery');
  }
  expect(delivery.snapshot.chunks).toHaveLength(1);
  expect(delivery.snapshot.chunks[0]!.ground.fragmentIndex).toHaveLength(513);
  const pages = new Set<string>();
  const groundPages: string[] = [];
  const backend = {
    state: 'ready' as const,
    batchSceneChunks(apply: () => void) {
      apply();
    },
    installSceneChunk(id: string, chunk: descriptors.ChunkData) {
      pages.add(id);
      if (chunk.source.ground?.length) {
        groundPages.push(id);
      }
    },
    setChunk(id: string) {
      pages.delete(id);
    },
  };
  const binding = drain(
    prepareGraphScene(
      delivery,
      compileWorldPack(Prisms),
      'deep',
      undefined,
      { maxInstances: 100_000 },
      backend,
      undefined,
      'isometric',
      drain(buildTargetDataFromSnapshot(delivery.snapshot, false)),
    ),
  );
  expect(Object.keys(binding.lod.ground)).toEqual(['0']);
  expect(Object.keys(binding.lod.detail)).toEqual([]);
  expect(binding.lod.ground).toHaveLength(1);
  expect(binding.lod.detail).toHaveLength(0);
  expect(binding.lod.ground[0]).toHaveLength(1);
  expect(groundPages).toEqual([binding.lod.ground[0]![0]!.id]);
  const lazy = binding.lod.lazy!;
  for (let part = 1; part < delivery.model.regions.length; part++) {
    for (const tile of lazy.priceGround(part).keys()) {
      expect(lazy.getGroundTile(part, tile)).toBeUndefined();
    }
  }
  const tile = lazy.ensureGroundTile(512, 0);
  expect(lazy.getGroundTile(512, 0)).toBe(tile);
  expect(pages.has(tile.id)).toBe(true);
  // Release before the backend finishes registering the next tile.
  vi.spyOn(backend, 'installSceneChunk').mockImplementationOnce((id) => {
    binding.release(backend as unknown as RenderBackend);
    pages.add(id);
  });
  lazy.ensureGroundTile(511, 0);
  lazy.ensureGroundTile(510, 0);
  expect(pages.size).toBe(0);
});

it.each([
  { nodes: 48, ports: 4, split: false },
  { nodes: 48, ports: 64, split: true },
  { nodes: 3, ports: 200, split: true },
  { nodes: 1, ports: 512, split: false },
  { nodes: 1, ports: 600, split: true },
  { nodes: 1, ports: 12_000, split: true },
])(
  'defers port rings until detail is demanded and splits pages cleanly for $nodes × $ports ports',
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
    const flow = produceGraph(readGraph(input), { reserveRatio: 0, minFreeSlots: 0 });
    const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
    if (delivery?.phase !== 'complete') {
      throw new Error('Missing complete graph');
    }
    expect(delivery.snapshot.chunks).toHaveLength(1);
    const pageSegments: number[] = [];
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
          pageSegments.push(segmentCount(overlay.polylines, 'contact'));
          outlines += segmentCount(overlay.polylines, 'outline');
        }
      },
      setChunk() {},
    };
    const binding = drain(
      prepareGraphScene(
        delivery,
        compileWorldPack(Prisms),
        'ports',
        undefined,
        { maxInstances: 100_000 },
        backend,
        undefined,
        'isometric',
        drain(buildTargetDataFromSnapshot(delivery.snapshot, false)),
      ),
    );
    // Detail overlays are never uploaded eagerly during cold opening.
    expect(pages).toBe(0);
    expect(binding.lod.detail.flat()).toHaveLength(0);

    const lazy = binding.lod.lazy!;
    const allocate = vi.spyOn(lines, 'allocateObjectDecor');
    let price = 0;
    try {
      for (const [i] of lazy.detailPages(0).entries()) {
        price += lazy.priceDetailPage(0, i, 'isometric', FULL, false, true);
      }
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      allocate.mockRestore();
    }
    expect(pages).toBe(0);
    for (const [i] of lazy.detailPages(0).entries()) {
      lazy.ensureDetailPage(0, i, 'isometric', FULL, true, true);
    }
    const total = nodes * ports * 16;
    expect(price).toBe(total + nodes * 4);
    expect(outlines).toBe(nodes * 4);
    if (nodes === 1) {
      expect(binding.lod.detail.flat()).toHaveLength(1);
    }
    expect(pages > 1).toBe(split);
    expect(pageSegments.reduce((a, b) => a + b, 0)).toBe(total);
    expect(Math.max(...pageSegments)).toBeLessThanOrEqual(512 * 16);
    const unit = ports > 512 ? 16 : ports * 16;
    expect(pageSegments.every((n) => n % unit === 0)).toBe(true);
  },
);

function segmentCount(lines: RenderOverlay['polylines'], color: 'contact' | 'outline'): number {
  return lines.reduce(
    (count, line) =>
      count + (line.color === color ? line.segments.length / descriptors.SEGMENT_STRIDE : 0),
    0,
  );
}

it('prices collapsed port rings like the closed contact paths', () => {
  const ports = [{ id: 'p', side: 'uMin' as const, u: 0, v: 0.5, z: 0 }];
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: [{ id: 'n', containerId: 'r', ports }],
    landmarks: [],
    edges: [],
  };
  const delivery = Array.from(produceGraph(readGraph(input), {})).find(
    (d) => d?.phase === 'complete',
  );
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const { snapshot } = delivery;
  const chunk = snapshot.chunks.find((item) => item.nodes.entityIndex.length)!;
  const u = chunk.nodes.u[0]!;
  const v = chunk.nodes.v[0]!;
  for (const radius of [Number.MIN_VALUE, Number.EPSILON, 0.05]) {
    const out = lines.allocateObjectDecor(1, 1);
    lines.appendObjectDecor(
      out,
      { u, v, z: 0, footprint: [1, 1], ports },
      'isometric',
      radius,
      true,
    );
    expect(countDecorations(snapshot, chunk, 0, 1, new Uint32Array([0]), radius)).toBe(
      (out.outline!.length + out.contact.length) / descriptors.SEGMENT_STRIDE,
    );
  }
});
