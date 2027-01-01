import { expect, it, vi } from 'vitest';
import { pick } from '../src/interaction/pick.js';
import { layoutGraph } from '../src/layout/layout-graph.js';
import type { GraphLayout, Point } from '../src/layout/model.js';
import { packScene } from '../src/layout/pack.js';
import * as packed from '../src/layout/packed-tree.js';
import { createPlacement } from '../src/layout/placement.js';
import type { PlacementState } from '../src/layout/placement-state.js';
import {
  createPlacementGeometry,
  type PlacementGeometry,
} from '../src/layout/placement-geometry.js';
import { MAX_FLOAT32 } from '../src/layout/round-bounds.js';
import type { SceneSnapshot } from '../src/layout/snapshot.js';
import * as spatial from '../src/layout/spatial-index.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { queryFrustumChunks } from '../src/viewport/frustum.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const world = compileWorldPack(Prisms);
const root = { id: 'root', parentId: null };

function open(snapshot: SceneSnapshot, initial?: PlacementState) {
  const validated = validateSceneSnapshot(snapshot, { collectTargets: true, buildRouting: true });
  const placement = createPlacement(validated, 'grid', initial);
  const geometry = createPlacementGeometry(validated, placement);
  return { placement, geometry };
}

function move(geometry: PlacementGeometry, rank: number, u: number, v: number) {
  const { id } = geometry.snapshot.nodes[rank]!;
  return geometry.prepare(new Map([[id, { u, v }]]));
}

function arrange(layout: GraphLayout, positions: readonly Point[]): GraphLayout {
  const { scene } = layout;
  const placements = scene.placements.map((row, i) => {
    const point = positions[i];
    return point ? { ...row, u: point.u, v: point.v } : row;
  });
  return { ...layout, scene: { ...scene, placements } };
}

function compare(geometry: PlacementGeometry, layout: GraphLayout, maskedUnitChunk?: number): void {
  const packed = packScene(layout);
  const chunks = packed.chunks.slice();
  if (maskedUnitChunk !== undefined) {
    // In the grid fixture a height of 3 hid the exact ceiling of the remaining
    // unit rows. Their packed values cannot distinguish 1 from 1 + 2^-24.
    const chunk = chunks[maskedUnitChunk]!;
    expect(chunk.bounds.maxHeightZ).toBe(1);
    const maxHeightZ = chunk.bounds.maxHeightZ + 2 ** -24;
    chunks[maskedUnitChunk] = { ...chunk, bounds: { ...chunk.bounds, maxHeightZ } };
  }
  const rebuilt = { ...packed, chunks };
  const oracle = spatial.decodeSpatialIndex(spatial.buildSpatialIndex(rebuilt));
  const live = spatial.decodeSpatialIndex(geometry.index);
  expect(live.chunkTreeBoxes).toEqual(oracle.chunkTreeBoxes);
  expect(live.chunkNodeCounts).toEqual(oracle.chunkNodeCounts);
  expect(geometry.snapshot.chunks).toEqual(rebuilt.chunks);
  const expected = validateSceneSnapshot(rebuilt, { collectTargets: true }).targets!;
  expect(geometry.targets.entityChunks).toEqual(expected.entityChunks);
  expect(geometry.targets.entityRows).toEqual(expected.entityRows);
  for (const [ci, section] of live.entitySections!.entries()) {
    if (!section) {
      continue;
    }
    const first = oracle.chunkEntityNodeOffsets[ci]!;
    const end = oracle.chunkEntityNodeOffsets[ci + 1]!;
    expect(section.entityTreeIndices).toEqual(oracle.entityTreeIndices.subarray(first, end));
    expect(section.entityTreeBoxes).toEqual(oracle.entityTreeBoxes.subarray(first * 6, end * 6));
    expect(section.entityTreeLevels).toEqual(
      oracle.entityTreeLevels.subarray(
        oracle.chunkEntityLevelOffsets[ci],
        oracle.chunkEntityLevelOffsets[ci + 1],
      ),
    );
  }
}

it('moves the last elevated row to an empty cell at a distant origin and refits all ancestors', () => {
  const origin = { u: 2 ** 40 + 5, v: -(2 ** 40) + 7 };
  const top = 1 + 2 ** -25;
  const layout = layoutGraph(
    {
      containers: [{ ...root, ports: [{ id: 'gate', side: 'uMin', u: 0, v: 1, z: 0.25 }] }],
      nodes: [
        {
          id: 'a',
          containerId: 'root',
          heightEnvelope: top,
          attributes: { metric: 1 },
          ports: [{ id: 'out', side: 'uMax', u: 1, v: 0.5, z: top }],
        },
      ],
      landmarks: [],
      edges: [],
    },
    { origin, minFreeSlots: 18_495 },
  );
  const source = packScene(layout);
  const original = { snapshot: source, index: spatial.buildSpatialIndex(source) };
  const { geometry } = open(source);
  const tree = spatial.decodeSpatialIndex(geometry.index);
  expect(tree.chunkTreeLevels.length).toBeGreaterThan(2);
  const start = layout.scene.placements[0]!;
  const end = { u: origin.u + 271, v: origin.v + 271 };
  const ci = geometry.snapshot.chunks.findIndex(
    (chunk) => chunk.cellU === 16 && chunk.cellV === 16,
  );
  const untouched = geometry.snapshot.chunks[1];
  function hits(binding: typeof original, at: Point) {
    return (['plan', 'isometric'] as const).map((mode) => {
      const centerU = at.u + 0.5;
      const centerV = at.v + 0.5;
      const camera = createViewportCamera({
        mode,
        centerU,
        centerV,
        widthCss: 100,
        heightCss: 100,
        zoom: 32,
      });
      const { x, y } = camera.project(centerU, centerV, 0.995, { x: 0, y: 0 });
      return pick({ ...binding, world, camera, xCss: x, yCss: y }).kind;
    });
  }

  const next = move(geometry, 0, end.u, end.v);
  expect([...next.chunks.keys()]).toEqual([0, ci]);
  expect(next.addresses.get(0)!).toEqual({ chunk: ci, kind: 'nodes', row: 0 });
  expect(hits(geometry, start)).toEqual(['node', 'node']);
  expect(hits(geometry, end)).toEqual(['container', 'container']);
  expect(tree.entitySections!.filter(Boolean)).toHaveLength(0);
  next.commit();
  expect(hits(geometry, end)).toEqual(['node', 'node']);
  expect(hits(geometry, start)).toEqual(['container', 'container']);
  expect(geometry.snapshot.chunks[0]!.bounds.maxHeightZ).toBe(0.25);
  expect(geometry.snapshot.chunks[ci]!.bounds.maxHeightZ).toBe(top);
  expect(geometry.snapshot.chunks[1]).toBe(untouched);
  expect(tree.entitySections!.filter(Boolean)).toHaveLength(2);
  expect(geometry.targets.base!.entityChunks[0]).toBe(0);
  expect(hits(original, start)).toEqual(['node', 'node']);
  expect(hits(original, end)).toEqual(['container', 'container']);
  const moved = arrange(layout, [end]);
  const camera = {
    mode: 'isometric' as const,
    centerU: end.u,
    centerV: end.v,
    widthCss: 100,
    heightCss: 100,
    zoom: 32,
  };
  expect(queryFrustumChunks(geometry.index, camera)).toEqual(
    queryFrustumChunks(spatial.buildSpatialIndex(packScene(moved)), camera),
  );
  compare(geometry, moved);
  move(geometry, 0, start.u, start.v).commit();
  compare(geometry, layout);
  expect(hits(geometry, start)).toEqual(['node', 'node']);
  expect(hits(geometry, end)).toEqual(['container', 'container']);
});

function grid(count: number, minFreeSlots = 1): GraphLayout {
  return layoutGraph(
    {
      containers: [root],
      nodes: Array.from({ length: count }, (_, i) => ({
        id: String(i),
        containerId: 'root',
        heightEnvelope: i === 0 ? 3 : 1,
      })),
      landmarks: [{ id: 'm', containerId: 'root', kind: 'marker', heightEnvelope: 2 }],
      edges: [],
    },
    { minFreeSlots },
  );
}

function elevated(...heights: number[]) {
  return layoutGraph(
    {
      containers: [root],
      nodes: heights.map((heightEnvelope, i) => ({
        id: String(i),
        containerId: 'root',
        heightEnvelope,
      })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 256 - heights.length, reserveRatio: 0 },
  );
}

it('preserves the Float64 ceiling seen by a tangent isometric camera through move and undo', () => {
  const top = 1.65;
  const layout = elevated(top);
  const source = packScene(layout);
  const { geometry } = open(source);
  // Place the bottom of the view between the packed and authored heights.
  const center = -1 - (Math.sqrt(1.5) * (top + Math.fround(top))) / 2;
  const camera = {
    mode: 'isometric' as const,
    centerU: center,
    centerV: center,
    widthCss: 64,
    heightCss: 64,
    zoom: 64,
  };
  const query = () => queryFrustumChunks(geometry.index, camera);
  expect(query()).toEqual([0]);
  const next = move(geometry, 0, 31, 31);
  next.commit();
  const moved = geometry.snapshot.chunks[next.addresses.get(0)!.chunk]!.bounds.maxHeightZ;
  expect(query()).toEqual([]);
  move(geometry, 0, 1, 1).commit();
  const restored = geometry.snapshot.chunks[0]!.bounds.maxHeightZ;
  expect({ moved, restored, visible: query() }).toEqual({
    moved: top,
    restored: top,
    visible: [0],
  });
  compare(geometry, layout);
});

it.each([
  [1.65 - 2 ** -29, 1.65, 1.65],
  [1.65, 3, Math.fround(1.65) + 2 ** -24],
  [1, 2, 1 + 2 ** -24],
  [0, 2, 0],
  [2 ** -149, 2, 2 ** -149 + 2 ** -150],
  [MAX_FLOAT32, MAX_FLOAT32 + 2 ** 102, MAX_FLOAT32 + 2 ** 102],
])('bounds a %d row masked by %d across moves and reload', (height, neighbor, expected) => {
  const layout = elevated(height, neighbor);
  const source = packScene(layout);
  const { geometry } = open(source);
  const next = move(geometry, 0, 31, 31);
  next.commit();
  const ci = next.addresses.get(0)!.chunk;
  expect(geometry.snapshot.chunks[ci]!.bounds.maxHeightZ).toBe(expected);
  const { geometry: restored } = open(source, {
    baseKey: 'grid',
    revision: 1,
    automaticSlots: [],
    undoOf: null,
    patch: { nodePins: [{ nodeId: '0', explicitContainerId: 'root', localU: 31, localV: 31 }] },
  });
  expect(restored.snapshot.chunks[ci]!.bounds.maxHeightZ).toBe(expected);
  move(restored, 0, 1, 1).commit();
  compare(restored, layout);
});

it('restores a padded source bound only when the original members return', () => {
  const layout = arrange(elevated(1, 2), [
    { u: 1, v: 1 },
    { u: 31, v: 31 },
  ]);
  const source = packScene(layout);
  const chunks = source.chunks.slice();
  const first = chunks[0]!;
  chunks[0] = { ...first, bounds: { ...first.bounds, maxHeightZ: 9 } };
  const { geometry } = open(
    { ...source, chunks },
    {
      baseKey: 'grid',
      revision: 3,
      automaticSlots: [],
      undoOf: null,
      patch: {
        nodePins: [
          { nodeId: '0', explicitContainerId: 'root', localU: 31, localV: 31 },
          { nodeId: '1', explicitContainerId: 'root', localU: 1, localV: 1 },
        ],
      },
    },
  );
  expect(geometry.snapshot.chunks[0]!.bounds.maxHeightZ).toBe(2);
  move(geometry, 1, 29, 31).commit();
  move(geometry, 0, 1, 1).commit();
  expect(geometry.snapshot.chunks[0]!.bounds.maxHeightZ).toBe(9);
});

it('retains a positive Float64 port that rounds to zero under a taller neighbor', () => {
  const source = packScene(elevated(0, 1));
  const nodes = source.nodes.slice();
  const port = { id: 'out', side: 'uMin' as const, u: 0, v: 0.5, z: 2 ** -151 };
  nodes[0] = { ...nodes[0]!, ports: [port] };
  const { geometry } = open({ ...source, nodes });
  const next = move(geometry, 0, 31, 31);
  next.commit();
  expect(geometry.snapshot.chunks[next.addresses.get(0)!.chunk]!.bounds.maxHeightZ).toBe(port.z);
});

it('never revisits object ports to refit a changed chunk', () => {
  const top = 1 + 2 ** -25;
  const ports = Array.from({ length: 1024 }, (_, i) => ({
    id: String(i),
    side: 'uMin' as const,
    u: 0,
    v: i / 1024,
    z: top,
  }));
  const owner = { containerId: 'root', heightEnvelope: top, ports };
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        { id: 'moving', ...owner },
        { id: 'stationary', ...owner },
      ],
      landmarks: [{ id: 'fixed', kind: 'marker', ...owner }],
      edges: [],
    },
    { minFreeSlots: 253, reserveRatio: 0 },
  );
  const { geometry } = open(packScene(layout));
  const { nodes, landmarks } = geometry.snapshot;
  let reads = 0;
  for (const object of [...nodes, ...landmarks]) {
    watch(object.ports, () => reads++);
  }
  const next = move(geometry, 0, 31, 31);
  next.commit();
  expect(geometry.snapshot.chunks[0]!.bounds.maxHeightZ).toBe(top);
  expect(geometry.snapshot.chunks[next.addresses.get(0)!.chunk]!.bounds.maxHeightZ).toBe(top);
  move(geometry, 0, 1, 1).commit();
  expect(reads).toBe(0);
  expect(nodes[0]!.ports[0]!.z).toBe(top);
  expect(reads).toBe(1);
});

it('keeps a pin on its base slot without duplicating the borrowed table', () => {
  const layout = grid(100);
  const source = packScene(layout);
  const from = layout.scene.placements[0]!;
  const { placement, geometry } = open(source, {
    baseKey: 'grid',
    revision: 2,
    automaticSlots: [],
    undoOf: null,
    patch: {
      nodePins: [{ nodeId: '0', explicitContainerId: 'root', localU: from.u, localV: from.v }],
    },
  });
  expect(placement.get('0')?.pinned).toBe(true);
  expect(geometry.targets.chunkNodeBuffers[0]).toBe(geometry.targets.base!.chunkNodeBuffers[0]);
  expect(geometry.snapshot.chunks[0]!.nodes.u.buffer).toBe(source.chunks[0]!.nodes.u.buffer);
});

it('recovers unsorted dependent pins in one pass and rewrites all shifted addresses on every move', () => {
  const layout = grid(100, 160);
  const source = packScene(layout);
  const from = layout.scene.placements[0]!;
  const second = layout.scene.placements[1]!;
  const end = { u: 19, v: 19 };
  const { geometry } = open(source, {
    baseKey: 'grid',
    revision: 2,
    automaticSlots: [],
    undoOf: null,
    patch: {
      nodePins: [
        { nodeId: '1', explicitContainerId: 'root', localU: from.u, localV: from.v },
        { nodeId: '0', explicitContainerId: 'root', localU: end.u, localV: end.v },
      ],
    },
  });
  const masked = geometry.targets.base!.entityChunks[0]!;
  compare(geometry, arrange(layout, [end, from]), masked);
  const within = { u: 21, v: 19 };
  const local = move(geometry, 0, within.u, within.v);
  expect(local.chunks.size).toBe(1);
  local.commit();
  compare(geometry, arrange(layout, [within, from]), masked);
  const cross = move(geometry, 0, second.u, second.v);
  expect(cross.chunks.size).toBe(2);
  cross.commit();
  for (const [rank, address] of cross.addresses) {
    const { targets } = geometry;
    expect([address.chunk, address.row]).toEqual([
      targets.entityChunks[rank],
      targets.entityRows[rank],
    ]);
  }
  compare(geometry, arrange(layout, [second, from]));
  move(geometry, 0, within.u, within.v).commit();
  compare(geometry, arrange(layout, [within, from]), masked);
  expect(source).toEqual(packScene(layout));
});

it.each(['origin', 'source', 'destination', 'landmarks'] as const)(
  'rejects a detached %s buffer before publishing either chunk',
  (field) => {
    const source = packScene(grid(100, 160));
    const ci = source.chunks.findIndex((chunk) => chunk.cellU === 1 && chunk.cellV === 1);
    const chunks = source.chunks.map((chunk, index) =>
      index === ci
        ? {
            ...chunk,
            nodes: { ...chunk.nodes, v: chunk.nodes.v.slice() },
            landmarks: { ...chunk.landmarks, spanU: chunk.landmarks.spanU.slice() },
          }
        : chunk,
    );
    const { geometry } = open({ ...source, chunks });
    const before = geometry.snapshot.chunks.slice();
    const tree = spatial.decodeSpatialIndex(geometry.index);
    const boxes = tree.chunkTreeBoxes.slice();
    const buffer = {
      origin: chunks[0]!.origin.buffer,
      source: chunks[0]!.nodes.u.buffer,
      destination: chunks[ci]!.nodes.v.buffer,
      landmarks: chunks[ci]!.landmarks.spanU.buffer,
    }[field];
    structuredClone(buffer, { transfer: [buffer] });
    expect(() => move(geometry, 0, 19, 19)).toThrow(/detached/);
    expect(geometry.snapshot.chunks[0]).toBe(before[0]);
    expect(geometry.snapshot.chunks[ci]).toBe(before[ci]);
    expect(geometry.targets.entityChunks).toEqual(geometry.targets.base!.entityChunks);
    expect(geometry.targets.entityRows).toEqual(geometry.targets.base!.entityRows);
    expect(tree.chunkTreeBoxes).toEqual(boxes);
    expect(tree.entitySections!.filter(Boolean)).toHaveLength(0);
  },
);

it('uses bounded private pools when each chunk has independently transferable tables', () => {
  const layout = grid(100, 800);
  const source = packScene(layout);
  const chunks = source.chunks.map((chunk) => ({
    ...chunk,
    origin: chunk.origin.slice(),
    nodes: { ...chunk.nodes, v: chunk.nodes.v.slice() },
    landmarks: { ...chunk.landmarks, spanU: chunk.landmarks.spanU.slice() },
  }));
  const { geometry } = open({ ...source, chunks });
  const { targets } = geometry;
  for (const key of ['chunkOriginBuffers', 'chunkNodeBuffers', 'chunkLandmarkBuffers'] as const) {
    expect(new Set(targets[key]).size).toBe(1);
    expect(targets[key][0]).not.toBe(targets.base![key][0]);
  }
  structuredClone(chunks[0]!.origin, { transfer: [chunks[0]!.origin.buffer] });
  move(geometry, 0, 19, 19).commit();
  compare(geometry, arrange(layout, [{ u: 19, v: 19 }]), geometry.targets.base!.entityChunks[0]);
});

function watch<T>(items: readonly T[], read: (i: number) => void): void {
  for (let i = 0; i < items.length; i++) {
    let value: T = items[i]!;
    Object.defineProperty(items, i, {
      get() {
        read(i);
        return value;
      },
      set(next: T) {
        value = next;
      },
    });
  }
}

function watchRefits() {
  const reads = new Set<number>();
  const writes = new Set<number>();
  const original = packed.createTreeRefit;
  vi.spyOn(packed, 'createTreeRefit').mockImplementation((tree) => {
    const boxes = new Proxy(tree.boxes, {
      get(target, field) {
        const index = Number(field);
        reads.add(Math.floor(index / 6));
        return target[index];
      },
      set(target, field, value: number) {
        const index = Number(field);
        writes.add(Math.floor(index / 6));
        target[index] = value;
        return true;
      },
    });
    return original({ ...tree, boxes });
  });
  return { reads, writes };
}

it.each([100, 10_000, 100_000])(
  'touches two fixed local chunks as the map grows to %i nodes',
  (count) => {
    const layout = grid(count, 512);
    const { columns } = layout.leaves[0]!.grid!;
    const positions = layout.scene.placements.map((_, i) => {
      if (i < 3) {
        return { u: [1, 3, 19][i]!, v: 1 };
      }
      const row = i - 3;
      return { u: 1 + 2 * (row % columns), v: 17 + 2 * Math.floor(row / columns) };
    });
    const { reads, writes } = watchRefits();
    const { geometry } = open(packScene(arrange(layout, positions)));
    const rebuild = vi.spyOn(spatial, 'buildSpatialIndexFromStructure');
    const chunks = new Set<number>();
    const rows = new Set<number>();
    watch(geometry.snapshot.chunks, (ci) => chunks.add(ci));
    watch(geometry.targets.chunkNodes, (ci) => rows.add(ci));
    move(geometry, 0, 5, 1).commit();
    move(geometry, 0, 1, 1).commit();
    expect(chunks).toEqual(new Set([0]));
    expect(rows).toEqual(chunks);
    expect(reads.size).toBe(1);
    expect(writes.size).toBe(0);

    const next = move(geometry, 0, 17, 1);
    next.commit();
    move(geometry, 0, 1, 1).commit();
    expect(rebuild).not.toHaveBeenCalled();
    expect(next.addresses.size).toBe(3);
    expect(chunks).toEqual(new Set([0, next.addresses.get(0)!.chunk]));
    expect(rows).toEqual(chunks);
    const levels = spatial.decodeSpatialIndex(geometry.index).chunkTreeLevels.length;
    expect(writes.size).toBeGreaterThanOrEqual(levels);
    expect(writes.size).toBeLessThanOrEqual(2 * levels);
    expect(reads.size).toBeLessThanOrEqual(2 + 2 * (levels - 1) * (packed.SPATIAL_NODE_SIZE + 1));
    // A full traversal must be visible to the same read counters.
    geometry.snapshot.chunks.slice();
    geometry.targets.chunkNodes.slice();
    expect(chunks.size).toBe(geometry.snapshot.chunks.length);
    expect(rows.size).toBe(chunks.size);
  },
);

it('rebuilds each affected section once for a swap and its inverse from JSON', () => {
  const base = layoutGraph(
    {
      containers: [root],
      edges: [],
      landmarks: [],
      nodes: [
        {
          id: 'a',
          containerId: 'root',
          heightEnvelope: 3,
          ports: [{ id: 'tip', side: 'uMax', u: 1, v: 0.5, z: 3 }],
        },
        { id: 'b', containerId: 'root', heightEnvelope: 1 },
      ],
    },
    { minFreeSlots: 254, reserveRatio: 0 },
  );
  const source = { u: 1, v: 1 };
  for (const target of [
    { u: 3, v: 1 },
    { u: 31, v: 31 },
  ]) {
    const initial = arrange(base, [source, target]);
    const snapshot = packScene(initial);
    const { placement, geometry } = open(snapshot);
    const pair = placement.swap('a', 'b', 0);
    if (typeof pair === 'string') {
      throw new Error(pair);
    }
    const edit = geometry.prepare(pair.positions);
    expect(edit.moved.size).toBe(2);
    expect(edit.chunks.size).toBe(target.u === 3 ? 1 : 2);
    compare(geometry, initial);
    edit.commit();
    pair.commit();
    const swapped = arrange(base, [target, source]);
    compare(geometry, swapped);
    expect(snapshot).toEqual(packScene(initial));
    const reopened = open(snapshot, JSON.parse(JSON.stringify(placement.save())) as PlacementState);
    compare(reopened.geometry, swapped);
    const undo = reopened.placement.undo(pair.transaction);
    if (typeof undo === 'string') {
      throw new Error(undo);
    }
    reopened.geometry.prepare(undo.positions).commit();
    undo.commit();
    compare(reopened.geometry, initial);
  }
});
