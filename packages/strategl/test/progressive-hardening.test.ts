import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import {
  type EngineOptions,
  type GraphInstallation,
  type PyramidNavigation,
  type GraphSnapshot,
  type HoverChangeEvent,
  type SelectionChangeEvent,
} from '../src/index.js';
import { createInteractionControllerWithLifetime } from '../src/interaction/controller.js';
import { focusTargetInfo } from '../src/interaction/focus-traversal.js';
import {
  buildTargetIndex,
  resolveVisibleFocus,
  targetFor,
} from '../src/interaction/target-index.js';
import {
  buildSpatialIndex,
  layoutGraph,
  packScene,
  type LayoutGraph,
  type LayoutOptions,
} from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { validateOverviewIndexSteps } from '../src/layout/overview-index.js';
import { decodeSpatialIndex } from '../src/layout/spatial-index.js';
import { drain } from '../src/layout/steps.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import { hydratePeak } from '../src/progressive/delivery.js';
import {
  captureSnapshot,
  fingerprint,
  materializeSnapshot,
  saveSnapshot,
  verifySnapshot,
  type StoredGraphSnapshot,
} from '../src/progressive/cache.js';
import {
  verifyCachedDelivery,
  verifyWorkerDelivery,
} from '../src/progressive/validate-delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
import { decodeCells, encodeCells } from '../src/progressive/wire-cells.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { groundTileStep } from '../src/runtime/ground.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { checkedEnvelope, extractHeightSpec } from '../src/world/heights.js';
import { compileWorldPack, snapshotWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';

function completeFor(graph: LayoutGraph, layout: LayoutOptions = {}) {
  const deliveries = [...produceGraph(readGraph(graph), layout)].filter(Boolean);
  const overview = deliveries[0];
  const complete = deliveries[1];
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected overview and complete deliveries');
  }
  return { overview, complete, meta: heightsMetaFor(graph, Prisms, layout) };
}

it('rejects subnormal and oversized heightEnvelope values consistently in layout and worker extraction', () => {
  const spec = extractHeightSpec(Prisms);
  expect(checkedEnvelope(0, 'test', true)).toBe(0);
  expect(checkedEnvelope(1e-50, 'test')).toBe(0);
  for (const invalid of [1e-46, 2 ** 32 + 1, NaN, Infinity, -1]) {
    expect(() => checkedEnvelope(invalid, 'test', true)).toThrow();
    const graph: LayoutGraph = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'root', heightEnvelope: invalid }],
      landmarks: [],
      edges: [],
    };
    expect(() => drain(extractGraphColumns(graph, spec))).toThrow();
    if (invalid < 0 || !Number.isFinite(invalid)) {
      expect(() => layoutGraph(graph)).toThrow();
    }
  }
});

it('handles distinct tall non-unit footprints without shape key collisions in live verification', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'a', containerId: 'root', footprint: [1, 257] },
      { id: 'b', containerId: 'root', footprint: [257, 1] },
    ],
    landmarks: [],
    edges: [],
  };
  const { overview, complete, meta } = completeFor(graph);
  expect(() => drain(verifyWorkerDelivery(overview, graph, {}, meta))).not.toThrow();
  expect(() => drain(verifyWorkerDelivery(complete, graph, {}, meta, overview))).not.toThrow();
});

it('enforces the page height bound for wire and live summary cells', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'a', containerId: 'root' }],
    landmarks: [],
    edges: [],
  };
  const { overview, meta } = completeFor(graph);
  const cell = overview.root.cells[0]!;
  expect(cell.count).toBe(1);
  const verify = () => drain(verifyWorkerDelivery(overview, graph, {}, meta));
  const decode = () => drain(decodeCells(encodeCells([cell])));
  const { meanHeight, heightSum } = cell;
  for (const invalid of [cell.bounds.maxHeightZ + 1, 1e20]) {
    Object.assign(cell, { meanHeight: invalid, heightSum });
    expect(verify).toThrow('Invalid summary grid cell');
    Object.assign(cell, { meanHeight, heightSum: invalid });
    expect(verify).toThrow('Invalid summary grid cell');
    // The wire stores only the sum, which is also the mean for one member.
    expect(decode).toThrow('Invalid summary cell values');
  }

  const pair = { ...graph, nodes: [...graph.nodes, { id: 'b', containerId: 'root' }] };
  const two = completeFor(pair);
  const block = two.overview.root.cells[0]!;
  expect(block.blockCount).toBe(1);
  Object.assign(block, { blockHeight: block.bounds.maxHeightZ * (1 + 1e-9) });
  expect(() => drain(decodeCells(encodeCells([block])))).toThrow('Invalid summary cell values');
  expect(() => drain(verifyWorkerDelivery(two.overview, pair, {}, two.meta))).toThrow(
    'Invalid summary grid cell',
  );
});

it('checks the overview peak against its source footprint and Float32 envelope', () => {
  const graph: LayoutGraph = {
    containers: [
      {
        id: 'root',
        parentId: null,
        ports: [{ id: 'p', side: 'uMin', u: 0, v: 0, z: 2 }],
      },
    ],
    nodes: [{ id: 'a', containerId: 'root', footprint: [129, 1] }],
    landmarks: [],
    edges: [],
  };
  const { overview, meta } = completeFor(graph);
  expect(overview.root.cells[0]!.far).toBe(true);
  expect(() => drain(verifyWorkerDelivery(overview, graph, {}, meta))).not.toThrow();
  const shifted = structuredClone(overview);
  Object.assign(shifted.root.peak!, { u: shifted.root.peak!.u + 1 });
  expect(() => drain(verifyWorkerDelivery(shifted, graph, {}, meta))).toThrow(
    'Invalid overview coverage checksum',
  );
  for (const change of [
    { heightEnvelope: 0.5 },
    { heightEnvelope: 1 + 2 ** -24 + 2 ** -25 },
    { spanU: 128 },
  ]) {
    const forged = structuredClone(overview);
    Object.assign(forged.root.peak!, change);
    expect(() => drain(verifyWorkerDelivery(forged, graph, {}, meta))).toThrow(
      'Invalid overview peak',
    );
  }
});

it('keeps non-peak rows inside both the owning fragment and the direct region', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'owner', parentId: 'root' },
      { id: 'child', parentId: 'owner' },
    ],
    nodes: [
      { id: 'a', containerId: 'owner' },
      { id: 'b', containerId: 'owner' },
      { id: 'c', containerId: 'root' },
    ],
    landmarks: [],
    edges: [],
  };
  const { complete, meta } = completeFor(graph);
  const verify = () => drain(verifyWorkerDelivery(complete, graph, {}, meta));
  const { model, snapshot } = complete;
  const direct = model.regions[model.regionByRank[1]!]!;
  expect(direct.peak?.rank).toBe(0);
  const { nodes } = snapshot.chunks[0]!;
  const u = nodes.u[1]!;
  nodes.u[1] = direct.fragment.u - 1;
  expect(verify).toThrow('Invalid graph node row');
  nodes.u[1] = u;
  Object.assign(direct.bounds, { maxU: u });
  expect(verify).toThrow('Invalid summary row bounds');
});

it('checks chunk grid positions and clipped ground rows at a shifted origin', () => {
  const graph: LayoutGraph = {
    containers: [
      {
        id: 'root',
        parentId: null,
        ports: [{ id: 'p', side: 'vMin', u: 0, v: 0, z: 2 }],
      },
    ],
    nodes: [{ id: 'a', containerId: 'root', footprint: [24, 24] }],
    landmarks: [],
    edges: [],
  };
  const layout = { origin: { u: -31, v: 17 } };
  const { complete, meta } = completeFor(graph, layout);
  const verify = () => drain(verifyWorkerDelivery(complete, graph, layout, meta));
  expect(verify).not.toThrow();
  const chunk = complete.snapshot.chunks.at(-1)!;
  const { cellU, origin, ground } = chunk;
  Object.assign(chunk, { cellU: Number.MAX_SAFE_INTEGER });
  expect(verify).toThrow('Invalid graph chunk');
  Object.assign(chunk, { cellU });
  origin[0]!++;
  expect(verify).toThrow('Invalid graph chunk');
  origin[0]!--;
  const maxU = ground.maxU[0]!;
  expect(maxU).toBeGreaterThan(1);
  expect(maxU).toBeLessThan(16);
  ground.maxU[0] = maxU - 1;
  expect(verify).toThrow('Invalid graph ground row');
  ground.maxU[0] = maxU + 1;
  expect(verify).toThrow('Invalid graph ground row');
  ground.maxU[0] = maxU;
  ground.minU[0] = ground.maxU[0]!;
  expect(verify).toThrow('Invalid graph ground row');
  ground.minU[0] = -2e38;
  ground.maxU[0] = 2e38;
  expect(verify).toThrow('Invalid graph ground row');
});

it('rejects malformed hierarchy, runs, owners, chunk counts, and mutated same-realm SpatialIndex in live validators', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [
      { id: 'n0', containerId: 'child' },
      { id: 'n1', containerId: 'root' },
    ],
    landmarks: [],
    edges: [],
  };
  const { overview, complete, meta } = completeFor(graph);

  // Empty regions array rejected.
  expect(() =>
    drain(
      verifyWorkerDelivery(
        { ...complete, model: { ...complete.model, regions: [] } },
        graph,
        {},
        meta,
      ),
    ),
  ).toThrow();

  // Invalid region.parent and cyclic children rejected.
  const badParent = structuredClone(complete);
  Object.assign(badParent.model.regions[1]!, { parent: 99 });
  expect(() => drain(verifyWorkerDelivery(badParent, graph, {}, meta))).toThrow();

  const cyclicChildren = structuredClone(complete);
  Object.assign(cyclicChildren.model.regions[0]!, { children: [0] });
  expect(() => drain(verifyWorkerDelivery(cyclicChildren, graph, {}, meta))).toThrow();

  // Out-of-range rows / regionByRank rejected.
  const badRows = structuredClone(complete);
  Object.assign(badRows.model.regions[1]!, { rows: [9999] });
  expect(() => drain(verifyWorkerDelivery(badRows, graph, {}, meta))).toThrow();

  const badRegionByRank = structuredClone(complete);
  badRegionByRank.model.regionByRank[0] = 9999;
  expect(() => drain(verifyWorkerDelivery(badRegionByRank, graph, {}, meta))).toThrow();

  // Wrong peak.address.kind rejected.
  const badPeakKind = structuredClone(complete);
  Object.assign(badPeakKind.model.regions[0]!.peak!.address!, { kind: 'landmarks' });
  expect(() => drain(verifyWorkerDelivery(badPeakKind, graph, {}, meta))).toThrow();

  // NaN / Infinity runs rejected in decodeCells / fromWire AND verifyWorkerDelivery.
  const badRuns = structuredClone(overview);
  badRuns.root.cells[0]!.runs[5] = Infinity;
  expect(() => drain(verifyWorkerDelivery(badRuns, graph, {}, meta))).toThrow();

  const wireOv = toWire(overview);
  if (wireOv.phase !== 'overview') {
    throw new Error('Expected overview wire');
  }
  const badWireRuns = structuredClone(wireOv);
  badWireRuns.root.cells.runs[5] = Infinity;
  expect(() => drain(fromWire(badWireRuns, graph))).toThrow();

  // NaN chunk spanU rejected in buildTargetDataFromSnapshot via verifyWorkerDelivery.
  const nanSpan = structuredClone(complete);
  nanSpan.snapshot.chunks[0]!.nodes.spanU[0] = NaN;
  expect(() => drain(verifyWorkerDelivery(nanSpan, graph, {}, meta))).toThrow();

  // Duplicate owners rejected in fromWire.
  const wire = toWire(complete);
  if (wire.phase !== 'complete') {
    throw new Error('Expected complete wire');
  }
  const dupOwners = structuredClone(wire);
  dupOwners.snapshot.fragments.owners[1] = dupOwners.snapshot.fragments.owners[0]!;
  expect(() => drain(fromWire(dupOwners, graph))).toThrow(/owner rank/);

  // Over-limit region array rejected in fromWire.
  const tooMany = structuredClone(wire);
  Object.assign(tooMany.model, {
    regions: Array.from({ length: 10 }, () => tooMany.model.regions[0]!),
  });
  expect(() => drain(fromWire(tooMany, graph))).toThrow();

  // Missing root peak on non-empty graph rejected by verifyCachedDelivery.
  const missingPeak = structuredClone(complete);
  Object.assign(missingPeak.model.regions[0]!, { peak: null });
  expect(() => drain(verifyCachedDelivery(missingPeak, graph, {}))).toThrow();

  // Same-realm in-place mutation of SpatialIndex header bytes is rejected even when cached.
  const index = buildSpatialIndex(complete.snapshot);
  expect(() => drain(verifyWorkerDelivery({ ...complete, index }, graph, {}, meta))).not.toThrow();
  new Uint32Array(index.buffer, 0, 1)[0] = 0;
  expect(() => drain(verifyWorkerDelivery({ ...complete, index }, graph, {}, meta))).toThrow();

  // Empty snapshot with non-finite origin rejected.
  const emptySnap = packScene({
    origin: { u: 0, v: 0 },
    containers: [],
    fragments: [],
    nodes: [],
    landmarks: [],
    placements: [],
    corridors: [],
    edges: [],
    routes: [],
  });
  expect(() => validateSceneSnapshot({ ...emptySnap, origin: { u: NaN, v: 0 } })).toThrow();
});

it('rejects chunkNodeCounts swap between snapshot and SpatialIndex in verifyWorkerDelivery', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'left', parentId: 'root' },
      { id: 'right', parentId: 'root' },
    ],
    nodes: [
      { id: 'n0', containerId: 'left', footprint: [14, 1] },
      { id: 'n1', containerId: 'right', footprint: [1, 1] },
      { id: 'n2', containerId: 'right', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
  };
  const { complete, meta } = completeFor(graph);
  const swapGraph: LayoutGraph = {
    ...graph,
    nodes: [
      { id: 'n0', containerId: 'left', footprint: [14, 1] },
      { id: 'n1', containerId: 'left', footprint: [1, 1] },
      { id: 'n2', containerId: 'right', footprint: [1, 1] },
    ],
  };
  const other = completeFor(swapGraph).complete;
  expect(complete.snapshot.chunks.length).toBe(other.snapshot.chunks.length);
  expect(complete.snapshot.chunks.map((c) => c.nodes.entityIndex.length)).not.toEqual(
    other.snapshot.chunks.map((c) => c.nodes.entityIndex.length),
  );
  expect(() =>
    drain(verifyWorkerDelivery({ ...complete, index: other.index }, graph, {}, meta)),
  ).toThrow(/spatial index|chunk counts/i);
});

const spatialGraph: LayoutGraph = {
  containers: [
    { id: 'child', parentId: 'root' },
    { id: 'root', parentId: null },
  ],
  nodes: [{ id: 'node', containerId: 'child' }],
  landmarks: [{ id: 'mark', kind: 'marker', containerId: 'child' }],
  edges: [],
};

it('hydrates the overview root by index even when a frozen container table hides it', () => {
  const { overview } = completeFor(spatialGraph);
  const containers = spatialGraph.containers.slice();
  Object.defineProperty(containers, Symbol.iterator, { value: () => [][Symbol.iterator]() });
  const graph = { ...spatialGraph, containers: Object.freeze(containers) };
  const restored = drain(fromWire(toWire(overview), graph));
  expect(restored).toMatchObject({ phase: 'overview', root: { id: 'root' } });
});

it('rejects a spatial index from the same graph at a different origin', () => {
  const { complete, meta } = completeFor(spatialGraph);
  const layout = { origin: { u: 64, v: 64 } };
  const shifted = completeFor(spatialGraph, layout).complete;
  expect(() => drain(verifyWorkerDelivery(shifted, spatialGraph, layout, meta))).not.toThrow();
  const { chunkCount, fragmentCount, entityCount } = complete.index;
  expect(shifted.index).toMatchObject({ chunkCount, fragmentCount, entityCount });
  const swapped = { ...complete, index: shifted.index };
  expect(() => drain(verifyWorkerDelivery(swapped, spatialGraph, {}, meta))).toThrow(
    /Invalid spatial index (fragment|chunk) bounds/,
  );
});

it.each([
  ['chunkTreeBoxes', 'Invalid spatial index chunk bounds'],
  ['fragmentTreeBoxes', 'Invalid spatial index fragment bounds'],
  ['fragmentDepths', 'Invalid spatial index fragment depth'],
  ['entityTreeBoxes', 'Invalid spatial index entity bounds'],
  ['entityTreeLevels', 'Invalid spatial tree level offset'],
] as const)('rejects a single changed %s entry before publication', (field, message) => {
  const { complete, meta } = completeFor(spatialGraph);
  const values = decodeSpatialIndex(complete.index)[field];
  // Shrink a leaf within its parent or change the root depth to another in-range value.
  values[0] = values[0]! + 1;
  expect(() => drain(verifyWorkerDelivery(complete, spatialGraph, {}, meta))).toThrow(message);
});

it('rejects a correctly addressed peak whose rank belongs to a sibling subtree', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 300 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
    landmarks: [],
    edges: [],
  };
  const { complete, meta } = completeFor(graph);
  const verify = () => drain(verifyWorkerDelivery(complete, graph, {}, meta));
  expect(verify).not.toThrow();

  const { regions, regionByRank } = complete.model;
  const leaf = regions.find((r) => r.kind === 'direct' && r.rows.length > 1)!;
  const sibling = regions.find((r) => r !== leaf && r.parent === leaf.parent && r.rows.length > 1)!;
  const peak = leaf.peak!.rank;
  const other = sibling.rows.find((rank) => rank !== sibling.peak!.rank)!;
  const owner = regionByRank[peak]!;
  const outside = regionByRank[other]!;
  expect(outside).toBeGreaterThanOrEqual(leaf.end);

  // Move membership only. Both peak records keep their exact geometry and chunk addresses.
  Object.assign(leaf, { rows: leaf.rows.map((rank) => (rank === peak ? other : rank)) });
  Object.assign(sibling, { rows: sibling.rows.map((rank) => (rank === other ? peak : rank)) });
  regionByRank[peak] = outside;
  regionByRank[other] = owner;
  expect(verify).toThrow(/^Invalid summary row bounds$/);
  // Let the swapped row fit so the peak ownership check runs independently.
  Object.assign(leaf, { bounds: regions[leaf.parent]!.bounds });
  expect(verify).toThrow(/^Invalid graph peak address$/);
});

it('rejects detached sibling chunk buffers inside focusTargetInfo/presentedInfo with an active view', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'n0', containerId: 'root', footprint: [16, 16] },
      { id: 'n1', containerId: 'root', footprint: [16, 16] },
      { id: 'n2', containerId: 'root', footprint: [16, 16] },
    ],
    landmarks: [],
    edges: [],
  };
  const snapshot = packScene(layoutGraph(graph).scene);
  expect(snapshot.chunks.length).toBeGreaterThan(1);
  // Build a view with 2+ visible nodes in DISTINCT chunks, then detach ONLY the sibling
  // chunk's buffer so focusTargetInfo -> presentedInfo catches it.
  const index = buildTargetIndex(snapshot);
  const slotN0 = index.slots.get('n0')!;
  const slotN2 = index.slots.get('n2')!;
  const targetN0 = targetFor(index, 'n0')!;
  const targetN2 = targetFor(index, 'n2')!;
  expect(targetN0.kind === 'node' && targetN0.storage === 'snapshot').toBe(true);
  expect(targetN2.kind === 'node' && targetN2.storage === 'snapshot').toBe(true);
  const chunkN0 =
    targetN0.kind === 'node' && targetN0.storage === 'snapshot' ? targetN0.address!.chunk : -1;
  const chunkN2 =
    targetN2.kind === 'node' && targetN2.storage === 'snapshot' ? targetN2.address!.chunk : -1;
  expect(chunkN0).toBeGreaterThanOrEqual(0);
  expect(chunkN2).toBeGreaterThanOrEqual(0);
  expect(chunkN0).not.toBe(chunkN2);
  index.view = {
    slots: [0, slotN0, slotN2],
    unsupported: false,
    visible: (id) => id === 'root' || id === 'n0' || id === 'n2',
    parent: (slot) => (slot === 0 ? -1 : 0),
  };
  expect(focusTargetInfo(index, targetN0, false)?.id).toBe('n0');
  const siblingOriginBuf = snapshot.chunks[chunkN2]!.origin.buffer;
  structuredClone(siblingOriginBuf, { transfer: [siblingOriginBuf] });
  expect(() => focusTargetInfo(index, targetN0, false)).toThrow(/detached/i);
});

it('copies material bytes from Node buffers when capturing a WorldPack', () => {
  const pack = structuredClone(Prisms);
  const tile = pack.materials.tiles[0]!;
  const albedo = Buffer.from(tile.albedo);
  const masks = Buffer.from(tile.masks);
  Object.assign(tile, { albedo, masks });
  const captured = snapshotWorldPack(pack).materials.tiles[0]!;
  albedo.fill(0);
  masks.fill(0);
  expect(captured.albedo).toEqual(Prisms.materials.tiles[0]!.albedo);
  expect(captured.masks).toEqual(Prisms.materials.tiles[0]!.masks);
});

it('handles extra host methods, non-enumerable declared WorldPack fields, and strict PageHasher types', async () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [],
  };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const { signal } = new AbortController();

  // Extra host helper method on WorldPack must be ignored by fingerprint().
  const withHelper = Object.assign(structuredClone(Prisms), { debug: () => 'ok' });
  const keyBase = await fingerprint({ input: graph }, Prisms, signal);
  const keyHelper = await fingerprint({ input: graph }, withHelper, signal);
  expect(keyHelper).toBe(keyBase);

  // Non-enumerable declared WorldPack field must still participate in fingerprint().
  const nonEnum = structuredClone(Prisms);
  Object.defineProperty(nonEnum, 'id', {
    value: 'custom-non-enum-id',
    enumerable: false,
    configurable: true,
  });
  const keyNonEnum = await fingerprint({ input: graph }, nonEnum, signal);
  expect(keyNonEnum).not.toBe(keyBase);

  // O(1) synchronous captureSnapshot survives immediate host buffer transfer and verifies async.
  const { complete } = completeFor(graph);
  const saved = (await saveSnapshot(version, keyBase, complete, signal)) as StoredGraphSnapshot;
  const captured = captureSnapshot(saved, version);
  expect(typeof captured).not.toBe('string');
  if (typeof captured === 'string') {
    throw new Error(captured);
  }
  // Host transfers its own buffers immediately after captureSnapshot returns.
  structuredClone(saved.payload.index.buffer, { transfer: [saved.payload.index.buffer] });
  const materialized = await materializeSnapshot(captured, signal);
  await expect(
    verifySnapshot(materialized, { input: graph, version }, Prisms, signal),
  ).resolves.toBeUndefined();

  // Malformed non-integer / out-of-range u32 fields in WireComplete are rejected by PageHasher.
  const badU32 = structuredClone(materialized);
  Object.assign(badU32.payload.index, { chunkCount: -1 });
  await expect(verifySnapshot(badU32, { input: graph, version }, Prisms, signal)).rejects.toThrow();

  // Non-number f64 field is rejected by PageHasher instead of silently coercing to NaN.
  const badF64 = structuredClone(materialized);
  Object.assign(badF64.payload.snapshot.origin, { u: '0' });
  await expect(verifySnapshot(badF64, { input: graph, version }, Prisms, signal)).rejects.toThrow();
});

it('restores controlled hover when transitioning from an LOD view back to direct mode', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [],
  };
  const snapshot = packScene(layoutGraph(graph).scene);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot, interaction: { hover: 'n0' } },
    () => true,
  );
  expect(controller.hoveredId).toBe('n0');
  // Enter LOD view where n0 is hidden (only root visible).
  presentation.prepare({
    slots: [0],
    unsupported: false,
    visible: (id) => id === 'root',
    parent: () => -1,
  });
  presentation.commit();
  expect(controller.getHighlights().some((h) => h.id === 'n0')).toBe(false);
  // Leave LOD view back to direct mode via reset(false): controlled hover 'n0' must restore.
  presentation.reset(false);
  expect(controller.hoveredId).toBe('n0');
  expect(controller.getHighlights().some((h) => h.id === 'n0' && h.roles.includes('hovered'))).toBe(
    true,
  );
});

it('exposes clean v1 API types for workerFactory, opaque GraphSnapshot, and installation events', () => {
  const opts: Pick<EngineOptions, 'workerFactory'> = {};
  expect(opts.workerFactory).toBeUndefined();
  const installation: GraphInstallation = Object.freeze({}) as GraphInstallation;
  const hoverEventCheck = (
    e: HoverChangeEvent,
  ): GraphInstallation | PyramidNavigation | undefined => e.installation;
  const selectionEventCheck = (
    e: SelectionChangeEvent,
  ): GraphInstallation | PyramidNavigation | undefined => e.installation;
  const snapshotCheck = (s: GraphSnapshot): GraphSnapshot['format'] => s.format;
  expect(typeof hoverEventCheck).toBe('function');
  expect(typeof selectionEventCheck).toBe('function');
  expect(typeof snapshotCheck).toBe('function');
  expect(installation).toBeDefined();
});

it('rejects edges with missing source/target entityId at index 0 and across batch boundaries', () => {
  const spec = extractHeightSpec(Prisms);
  const badAtZero: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [
      {
        id: 'e0',
        source: {} as unknown as LayoutGraph['edges'][number]['source'],
        target: { entityId: 'n0' },
        directed: true,
      },
    ],
  };
  expect(() => drain(extractGraphColumns(badAtZero, spec))).toThrow();

  const validEdges = Array.from({ length: 4096 }, (_, i) => ({
    id: 'e' + i,
    source: { entityId: 'n0' },
    target: { entityId: 'n0' },
    directed: true,
  }));
  const badAtBoundary: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [
      ...validEdges,
      {
        id: 'e4096',
        source: {} as unknown as LayoutGraph['edges'][number]['source'],
        target: { entityId: 'n0' },
        directed: true,
      },
    ],
  };
  expect(() => drain(extractGraphColumns(badAtBoundary, spec))).toThrow();
});

it('rejects forged wire cell counts, summary region metadata, unloaded flags, and fragment mismatches', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [
      { id: 'n0', containerId: 'child', heightEnvelope: 2 },
      { id: 'n1', containerId: 'child', heightEnvelope: 1 },
    ],
    landmarks: [],
    edges: [],
  };
  const { overview, complete, meta } = completeFor(graph);

  // Self-consistent oversized forged cell.count must be rejected by the count bound without DoS/OOM.
  const badOverview = structuredClone(overview);
  Object.assign(badOverview.root.cells[0]!, {
    count: 50_000_000,
    blockCount: 49_999_999,
    peakOffset: 0,
    runs: new Float64Array([0, 0, 1, 1, 0, 50_000_000]),
  });
  expect(() => drain(verifyWorkerDelivery(badOverview, graph, {}, meta))).toThrow(
    /Invalid overview coverage checksum/,
  );

  const badCompleteCount = structuredClone(complete);
  Object.assign(badCompleteCount.model.regions[0]!.cells[0]!, {
    count: 50_000_000,
    blockCount: 49_999_999,
    peakOffset: 0,
    runs: new Float64Array([0, 0, 1, 1, 0, 50_000_000]),
  });
  expect(() => drain(verifyWorkerDelivery(badCompleteCount, graph, {}, meta))).toThrow(
    /Invalid summary grid cell/,
  );

  // Underflowed area (NaN density), occupiedArea > area, oversized blockHeight/runs, bad cell density/bounds.
  for (const patch of [
    { spanU: 1e-200, spanV: 1e-200, occupiedArea: 0 },
    { occupiedArea: 1000 },
    { density: 2 },
    { blockHeight: 1e308 },
    { maxHeight: 1e308 },
    { runs: new Float64Array([0, 0, 1e308, 1, 0, 2]) },
    { runs: new Float64Array([0, 0, 1e-46, 1, 0, 2]) },
    { bounds: { minU: 0, minV: 0, minZ: 1, maxU: 1, maxV: 1, maxHeightZ: 1 } },
    { bounds: { minU: 0, minV: 0, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 1e308 } },
  ]) {
    const badCell = structuredClone(overview);
    Object.assign(badCell.root.cells[0]!, patch);
    expect(() => drain(verifyWorkerDelivery(badCell, graph, {}, meta))).toThrow();
  }

  // Overview root density > 1 and oversized empty near cells array (> 256).
  const badOverviewDensity = structuredClone(overview);
  Object.assign(badOverviewDensity.root, { density: 2 });
  expect(() => drain(verifyWorkerDelivery(badOverviewDensity, graph, {}, meta))).toThrow();

  const emptyNearCell = {
    ...structuredClone(overview.root.cells[0]!),
    count: 0,
    blockCount: 0,
    peakOffset: -1,
    heightSum: 0,
    meanHeight: 0,
    maxHeight: 0,
    blockHeight: 0,
    runs: new Float64Array(0),
  };
  const floodedCells = structuredClone(overview);
  Object.assign(floodedCells.root, {
    cells: [floodedCells.root.cells[0]!, ...Array.from({ length: 5000 }, () => emptyNearCell)],
  });
  expect(() => drain(verifyWorkerDelivery(floodedCells, graph, {}, meta))).toThrow(
    /Invalid summary grid/,
  );

  // Subnormal peak span and out-of-range chunk origin.
  const subnormalPeak = structuredClone(overview);
  Object.assign(subnormalPeak.root.peak!, { spanU: 1e-46 });
  expect(() => drain(verifyWorkerDelivery(subnormalPeak, graph, {}, meta))).toThrow();

  const badCompletePeak = structuredClone(complete);
  Object.assign(badCompletePeak.model.regions[0]!.peak!, { spanU: 1e-46 });
  expect(() => drain(verifyWorkerDelivery(badCompletePeak, graph, {}, meta))).toThrow();

  const hugeOrigin = structuredClone(complete);
  hugeOrigin.snapshot.chunks[0]!.origin[0] = 1e30;
  expect(() => drain(verifyWorkerDelivery(hugeOrigin, graph, {}, meta))).toThrow();

  // Corrupted SummaryRegion metadata (level, tileU, count, unloaded).
  for (const patch of [
    { level: 99 },
    { tileU: -1 },
    { count: 999 },
    { density: 2 },
    { occupiedArea: -1 },
  ]) {
    const mutated = structuredClone(complete);
    Object.assign(mutated.model.regions[1]!, patch);
    expect(() => drain(verifyWorkerDelivery(mutated, graph, {}, meta))).toThrow();
  }

  const completeWire = toWire(complete);
  if (completeWire.phase !== 'complete') {
    throw new Error('Expected complete wire');
  }
  const withUnloaded = structuredClone(completeWire);
  Object.assign(withUnloaded.model.regions[0]!, { unloaded: true });
  expect(() => drain(fromWire(withUnloaded, graph))).toThrow();

  // Entity fragmentIndex pointing to a fragment owned by a different containerId.
  const badFragmentOwner = structuredClone(complete);
  const firstNodeChunk = badFragmentOwner.snapshot.chunks.find(
    (c) => c.nodes.entityIndex.length > 0,
  )!;
  firstNodeChunk.nodes.fragmentIndex[0] = 0; // root fragment, while n0 belongs to 'child'
  expect(() => drain(verifyWorkerDelivery(badFragmentOwner, graph, {}, meta))).toThrow();
});

it('hardens snapshotWorldPack against __proto__ landmarks and null tintSource', () => {
  const landmarks = Object.create(null) as Record<string, { assembly: string; variant: string }>;
  landmarks['__proto__'] = {
    assembly: Prisms.assemblies[0]!.id,
    variant: Prisms.assemblies[0]!.variants[0]!.id,
  };
  const packWithProto = { ...Prisms, landmarks };
  const snapped = snapshotWorldPack(packWithProto);
  expect(Object.getPrototypeOf(snapped.landmarks)).toBeNull();
  expect(snapped.landmarks?.['__proto__']?.assembly).toBe(Prisms.assemblies[0]!.id);

  const packNullTint = structuredClone(Prisms);
  Object.assign(packNullTint.materials.tiles[0]!, { tintSource: null });
  const snappedNullTint = snapshotWorldPack(packNullTint);
  expect(snappedNullTint.materials.tiles[0]!.tintSource).toBeNull();
  expect(() => compileWorldPack(snappedNullTint)).toThrow();
});

it('enforces exact Float64 peak spans, bounded fragment/cell/chunk geometry, and strict wire projection', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [
      { id: 'n0', containerId: 'child', heightEnvelope: 2 },
      { id: 'n1', containerId: 'child', heightEnvelope: 1 },
    ],
    landmarks: [],
    edges: [],
  };
  const { overview, complete, meta } = completeFor(graph);

  // Exact Float64 peak span equality rejects Float32-aliasing perturbation 1 + 2^-25.
  const perturbedPeak = structuredClone(complete);
  Object.assign(perturbedPeak.model.regions[0]!.peak!, { spanU: 1 + 2 ** -25 });
  expect(() => drain(verifyWorkerDelivery(perturbedPeak, graph, {}, meta))).toThrow(
    /Invalid graph peak address/,
  );

  // Forged oversized child fragment span and out-of-root child fragment must reject.
  const hugeChildSpan = structuredClone(complete);
  Object.assign(hugeChildSpan.snapshot.fragments[1]!, { spanU: 1e10 });
  expect(() => drain(verifyWorkerDelivery(hugeChildSpan, graph, {}, meta))).toThrow(
    /Invalid graph fragment/,
  );

  const outsideRootChild = structuredClone(complete);
  Object.assign(outsideRootChild.snapshot.fragments[1]!, {
    u: outsideRootChild.snapshot.fragments[0]!.u + outsideRootChild.snapshot.fragments[0]!.spanU,
  });
  expect(() => drain(verifyWorkerDelivery(outsideRootChild, graph, {}, meta))).toThrow(
    /Invalid graph fragment/,
  );

  const hugeRootSpan = structuredClone(overview);
  Object.assign(hugeRootSpan.root.fragment, { spanU: Number.MAX_SAFE_INTEGER });
  Object.assign(hugeRootSpan.root.bounds, { maxU: Number.MAX_SAFE_INTEGER });
  expect(() => drain(verifyWorkerDelivery(hugeRootSpan, graph, {}, meta))).toThrow(
    /Invalid graph root/,
  );

  // Forged cell.bounds, near run outside bounds, blockHeight > maxHeightZ, chunk u=1e38.
  const hugeCellBounds = structuredClone(complete);
  Object.assign(hugeCellBounds.model.regions[0]!.cells[0]!.bounds, {
    minU: 1e100,
    maxU: 1e100 + 4,
  });
  expect(() => drain(verifyWorkerDelivery(hugeCellBounds, graph, {}, meta))).toThrow(
    /Invalid summary grid cell/,
  );

  const forgedNearRun = structuredClone(complete);
  Object.assign(forgedNearRun.model.regions[0]!.cells[0]!, {
    runs: new Float64Array([1e100, 0, 1, 1, 0, 2]),
  });
  expect(() => drain(verifyWorkerDelivery(forgedNearRun, graph, {}, meta))).toThrow(
    /Invalid summary grid cell/,
  );

  const forgedBlockHeight = structuredClone(complete);
  Object.assign(forgedBlockHeight.model.regions[0]!.cells[0]!, { blockHeight: 100 });
  Object.assign(forgedBlockHeight.model.regions[0]!.cells[0]!.bounds, { maxHeightZ: 0 });
  expect(() => drain(verifyWorkerDelivery(forgedBlockHeight, graph, {}, meta))).toThrow(
    /Invalid summary grid cell/,
  );

  const forgedChunkU = structuredClone(complete);
  const nodeChunk = forgedChunkU.snapshot.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
  nodeChunk.nodes.u[0] = 1e38;
  expect(() => drain(verifyWorkerDelivery(forgedChunkU, graph, {}, meta))).toThrow(
    /Invalid graph node row/,
  );

  // hydratePeak projects explicitly (no extra keys / single read); decodeCells/fromWire/overviewIndex reject null & shadowed .buffer with RangeError.
  let rankReads = 0;
  const hostilePeak = {
    get rank() {
      rankReads++;
      return 0;
    },
    fragmentIndex: 1,
    u: 1,
    v: 1,
    spanU: 1,
    spanV: 1,
    height: 1,
    heightEnvelope: 2,
    address: null,
    extra: 'injected',
  };
  const hydrated = hydratePeak(graph, hostilePeak, complete.snapshot.fragments);
  expect(rankReads).toBe(1);
  expect('extra' in hydrated).toBe(false);

  expect(() => drain(decodeCells(null as never))).toThrow(RangeError);
  expect(() => {
    drain(validateOverviewIndexSteps(null as never, [overview.root]));
  }).toThrow(RangeError);
  const shadowedIndex = {
    dimensions: 3 as const,
    boxes: overview.overviewIndex.boxes,
    indices: overview.overviewIndex.indices,
    levels: overview.overviewIndex.levels,
    refs: overview.overviewIndex.refs,
  };
  const badBoxes = new Float64Array(new ArrayBuffer(overview.overviewIndex.boxes.byteLength));
  badBoxes.set(overview.overviewIndex.boxes);
  Object.defineProperty(badBoxes, 'buffer', { value: overview.overviewIndex.boxes.buffer });
  expect(() => {
    drain(validateOverviewIndexSteps({ ...shadowedIndex, boxes: badBoxes }, [overview.root]));
  }).toThrow(/Invalid overview index sections/);

  // Shadowed .byteOffset on an aliased indices view inside the same ArrayBuffer must be rejected.
  const aliasedIndices = new Uint32Array(
    overview.overviewIndex.boxes.buffer,
    0,
    overview.overviewIndex.indices.length,
  );
  Object.defineProperty(aliasedIndices, 'byteOffset', {
    value: overview.overviewIndex.indices.byteOffset,
  });
  expect(() => {
    drain(
      validateOverviewIndexSteps({ ...shadowedIndex, indices: aliasedIndices }, [overview.root]),
    );
  }).toThrow(/Invalid overview index sections/);

  const wire = toWire(overview);
  if (wire.phase !== 'overview') {
    throw new Error('Expected overview wire');
  }
  const nullBoundsWire = structuredClone(wire);
  Object.assign(nullBoundsWire.root.fragment, { bounds: null });
  expect(() => drain(fromWire(nullBoundsWire, graph))).toThrow(RangeError);
});

it('blocks shadowed TypedArray methods, wire iterator/phase/kind TOCTOU, decoupled cell bounds, and invalid cached graphs', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [
      { id: 'n0', containerId: 'root' },
      { id: 'n1', containerId: 'child' },
    ],
    landmarks: [],
    edges: [],
  };
  const { overview, complete, meta } = completeFor(graph);

  // 1. decodeCells ignores shadowed .subarray and .length on runs/values.
  const ovWire = toWire(overview);
  if (ovWire.phase !== 'overview') {
    throw new Error('Expected overview wire');
  }
  const evilRuns = new Float64Array(12);
  evilRuns.set(ovWire.root.cells.runs.subarray(0, 6), 0);
  evilRuns.set([0, 0, 1, 1, 0, 1_000_000], 6);
  const tamperedRuns = new Float64Array(ovWire.root.cells.runs);
  Object.defineProperty(tamperedRuns, 'subarray', { value: () => evilRuns });
  const decodedCells = drain(
    decodeCells({ values: ovWire.root.cells.values, runs: tamperedRuns }, 256),
  );
  expect(decodedCells[0]!.runs.length).toBe(6);

  const expectedCells = ovWire.root.cells.values.length / 18;
  const expandingValues = new Float64Array(ovWire.root.cells.values);
  let lenReads = 0;
  Object.defineProperty(expandingValues, 'length', {
    get() {
      return ++lenReads <= 2 ? ovWire.root.cells.values.length : 18_000_000;
    },
  });
  expect(
    drain(decodeCells({ values: expandingValues, runs: ovWire.root.cells.runs }, expectedCells))
      .length,
  ).toBe(expectedCells);

  // 2. fromWire rejects forged Symbol.iterator, double-read region.kind, and projects children/rows.
  const compWire = toWire(complete);
  if (compWire.phase !== 'complete') {
    throw new Error('Expected complete wire');
  }
  const iterWire = structuredClone(compWire);
  Object.defineProperty(iterWire.model.regions, Symbol.iterator, {
    value() {
      throw new Error('Symbol.iterator must not be invoked');
    },
  });
  const iterDecoded = drain(fromWire(iterWire, graph));
  expect(iterDecoded.phase).toBe('complete');

  const kindFlipWire = structuredClone(compWire);
  let kindReads = 0;
  const r1 = kindFlipWire.model.regions[1]!;
  Object.defineProperty(r1, 'kind', {
    enumerable: true,
    get() {
      return ++kindReads === 1 ? 'group' : 'primary';
    },
  });
  Object.assign(r1.bounds, { maxU: r1.bounds.maxU + 5 });
  const decodedKind = drain(fromWire(kindFlipWire, graph));
  expect(kindReads).toBe(1);
  expect(decodedKind.phase === 'complete' && decodedKind.model.regions[1]!.kind).toBe('group');

  // 3. Decoupled near cell.bounds vs cell.u/spanU is rejected.
  const decoupled = structuredClone(complete);
  const cell0 = decoupled.model.regions[0]!.cells[0]!;
  Object.assign(cell0.bounds, {
    minU: cell0.bounds.minU + 1,
    maxU: cell0.bounds.maxU + 1,
  });
  expect(() => drain(verifyWorkerDelivery(decoupled, graph, {}, meta, overview))).toThrow(
    /Invalid summary grid cell/,
  );

  // 4. Swapped root fragment (child placed at index 0) is rejected even when peak fragmentIndex matches.
  const swappedWire = structuredClone(compWire);
  swappedWire.snapshot.fragments.owners.set([1, 0]);
  for (const peak of new Set(swappedWire.model.regions.map((reg) => reg.peak))) {
    if (peak) {
      Object.assign(peak, { fragmentIndex: 1 - peak.fragmentIndex });
    }
  }
  const swapped = drain(fromWire(swappedWire, graph));
  expect(() => drain(verifyWorkerDelivery(swapped, graph, {}, meta, overview))).toThrow(
    /Graph root changed|Invalid graph root/,
  );

  // 5. Degenerate non-distinct local span (1e-30 at non-zero coordinate) is rejected.
  const degSnap = structuredClone(complete);
  degSnap.snapshot.chunks[0]!.nodes.spanU[0] = 1e-30;
  expect(() => drain(verifyWorkerDelivery(degSnap, graph, {}, meta, overview))).toThrow(
    /Invalid graph node row/,
  );

  // 6. verifyCachedDelivery rejects maxHeightZ > MAX_VOLUME_EXTENT, container cycles, duplicate IDs, and NaN ports.
  const hugeZ = structuredClone(complete);
  Object.assign(hugeZ.model.regions[0]!.bounds, { maxHeightZ: 2 ** 32 + 1 });
  expect(() => drain(verifyCachedDelivery(hugeZ, graph, {}))).toThrow(/Invalid graph root/);

  // 3-container graph keeps rootCount === 1 so the cycle detector itself triggers strictly.
  const threeGraph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'a', parentId: 'root' },
      { id: 'b', parentId: 'a' },
    ],
    nodes: [{ id: 'n0', containerId: 'b' }],
    landmarks: [],
    edges: [],
  };
  const { complete: threeComplete } = completeFor(threeGraph);
  const cyclic = structuredClone(threeComplete);
  Object.assign(cyclic.snapshot.containers[1]!, { parentId: 'b' });
  expect(() => drain(verifyCachedDelivery(cyclic, threeGraph, {}))).toThrow(/Container cycle/);

  const dupId = structuredClone(complete);
  Object.assign(dupId.snapshot.nodes[1]!, { id: 'n0' });
  expect(() => drain(verifyCachedDelivery(dupId, graph, {}))).toThrow(/Invalid graph node ID/);

  const nanPort = structuredClone(complete);
  Object.assign(nanPort.snapshot.nodes[0]!, {
    ports: [{ id: 'bad', side: 'uMin', u: 0, v: 0, z: Number.NaN }],
  });
  expect(() => drain(verifyCachedDelivery(nanPort, graph, {}))).toThrow(
    /Invalid coordinates or side of port/,
  );

  // 7. verifyCachedDelivery enforces per-entity heightEnvelope even when a sibling raises chunk.bounds.maxHeightZ.
  const tallSiblingGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'short', containerId: 'root', heightEnvelope: 1 },
      { id: 'tall', containerId: 'root', heightEnvelope: 100 },
    ],
    landmarks: [],
    edges: [],
  };
  const { complete: sibComplete } = completeFor(tallSiblingGraph);
  const highNodePort = structuredClone(sibComplete);
  Object.assign(highNodePort.snapshot.nodes[0]!, {
    ports: [{ id: 'tooHigh', side: 'uMin', u: 0, v: 0, z: 50 }],
  });
  expect(() => drain(verifyCachedDelivery(highNodePort, tallSiblingGraph, {}))).toThrow(
    /Port above heightEnvelope/,
  );

  // 8. verifyWorkerDelivery validates fragment.ports on overview & complete (off-face and above maxHeightZ).
  const portGraph: LayoutGraph = {
    containers: [
      {
        id: 'root',
        parentId: null,
        ports: [{ id: 'p0', side: 'uMin', u: 0, v: 0, z: 1 }],
      },
    ],
    nodes: [{ id: 'n0', containerId: 'root', heightEnvelope: 1 }],
    landmarks: [],
    edges: [],
  };
  const { overview: portOv, complete: portComp, meta: portMeta } = completeFor(portGraph);
  const badOvPort = structuredClone(portOv);
  Object.assign(badOvPort.root.fragment, {
    ports: [{ id: 'p0', side: 'uMax', u: 9999, v: 0, z: 1 }],
  });
  expect(() => drain(verifyWorkerDelivery(badOvPort, portGraph, {}, portMeta))).toThrow(
    /Invalid coordinates or side of port/,
  );
  const badCompPortZ = structuredClone(portComp);
  Object.assign(badCompPortZ.snapshot.fragments[0]!, {
    ports: [{ id: 'p0', side: 'uMin', u: 0, v: 0, z: 50 }],
  });
  expect(() => drain(verifyWorkerDelivery(badCompPortZ, portGraph, {}, portMeta, portOv))).toThrow(
    /Port above heightEnvelope/,
  );

  // 9. Overview inflated root span OOM bomb is rejected by input-derived maxRootSpans, and groundTileStep bounds tile counts.
  const tinyGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [],
  };
  const { overview: tinyOv, meta: tinyMeta } = completeFor(tinyGraph);
  const inflatedOv = structuredClone(tinyOv);
  Object.assign(inflatedOv.root.fragment, { spanU: 16 * 1_000_000 });
  Object.assign(inflatedOv.root.bounds, {
    maxU: inflatedOv.root.fragment.u + 16 * 1_000_000,
  });
  expect(() => drain(verifyWorkerDelivery(inflatedOv, tinyGraph, {}, tinyMeta))).toThrow(
    /Invalid graph root/,
  );
  const extremeStep = groundTileStep(16_000_000, 16_000_000);
  expect(
    Math.ceil(16_000_000 / extremeStep.stepU) * Math.ceil(16_000_000 / extremeStep.stepV),
  ).toBeLessThanOrEqual(4096);

  // 10. Complete delivery rejects unary non-primary chains.
  const { overview: threeOverview, complete: threeComp, meta: threeMeta } = completeFor(threeGraph);
  const unaryComp = structuredClone(threeComp);
  const rootReg = unaryComp.model.regions[0]!;
  const origA = unaryComp.model.regions[1]!;
  const origB = unaryComp.model.regions[2]!;
  const bogusGroup = {
    ...origA,
    kind: 'group' as const,
    fragmentIndex: 0,
    fragment: rootReg.fragment,
    id: rootReg.id,
    parent: 0,
    end: 4,
    children: [2],
    rows: [],
  };
  const shiftedA = { ...origA, parent: 1, end: 4, children: [3] };
  const shiftedB = { ...origB, parent: 2, end: 4 };
  Object.assign(unaryComp.model, {
    regions: [rootReg, bogusGroup, shiftedA, shiftedB],
  });
  Object.assign(rootReg, { end: 4, children: [1] });
  unaryComp.model.regionByFragment[origA.fragmentIndex] = 2;
  unaryComp.model.regionByFragment[origB.fragmentIndex] = 3;
  expect(() =>
    drain(verifyWorkerDelivery(unaryComp, threeGraph, {}, threeMeta, threeOverview)),
  ).toThrow(/Invalid summary hierarchy/);

  // 11. resolveVisibleFocus rejects mutated cyclic parentId chains without hanging.
  const cycScene = packScene(layoutGraph(threeGraph).scene);
  const cycIndex = buildTargetIndex(cycScene);
  Object.assign(cycIndex.snapshot.containers[1]!, { parentId: 'b' });
  expect(() =>
    resolveVisibleFocus(
      cycIndex,
      {
        slots: [],
        unsupported: false,
        visible: () => false,
        parent: () => -2,
      },
      'n0',
    ),
  ).toThrow(/Cyclic container parent chain/);

  // 12. RuntimeHighlights guards against reentrant dispose() inside snapshot getters so no zombie GPU chunks leak.
  const liveChunks = new Set<string>();
  const hScene = packScene(layoutGraph(tinyGraph).scene);
  const hIndex = buildTargetIndex(hScene);
  const hWorld = compileWorldPack(Prisms);
  const hTarget = targetFor(hIndex, 'n0')!;
  const hFake = createHighlights(
    {
      setChunk(id, chunk) {
        if (chunk === null) {
          liveChunks.delete(id);
        } else {
          liveChunks.add(id);
        }
      },
      setOverlay() {},
    },
    hScene,
    hWorld,
    'reentrant-h',
    { footprint: false, ports: false, origin: false },
    false,
  );
  const origAttrs = hScene.nodes[0]!.attributes;
  Object.defineProperty(hScene.nodes[0]!, 'attributes', {
    configurable: true,
    enumerable: true,
    get() {
      hFake.dispose();
      return origAttrs;
    },
  });
  hFake.sync([
    {
      ...hTarget,
      roles: ['selected'],
    } as never,
  ]);
  expect(liveChunks.size).toBe(0);
});
