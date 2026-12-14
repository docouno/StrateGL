import { expect, it } from 'vitest';
import {
  type EngineOptions,
  type GraphInstallation,
  type GraphSnapshot,
  type HoverChangeEvent,
  type SelectionChangeEvent,
} from '../src/index.js';
import { createInteractionControllerWithLifetime } from '../src/interaction/controller.js';
import { focusTargetInfo } from '../src/interaction/focus-traversal.js';
import { buildTargetIndex, targetFor } from '../src/interaction/target-index.js';
import { buildSpatialIndex, layoutGraph, packScene, type LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { validateSnapshotSteps } from '../src/layout/validate-snapshot.js';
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
import { extractGraphColumns } from '../src/worker/input.js';
import { checkedGraphEnvelope, extractHeightSpec } from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';

function completeFor(graph: LayoutGraph) {
  const deliveries = [...produceGraph(drain(readGraph(graph)), {})].filter(Boolean);
  const overview = deliveries[0];
  const complete = deliveries[1];
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected overview and complete deliveries');
  }
  return { overview, complete, meta: heightsMetaFor(graph) };
}

it('rejects subnormal and oversized heightEnvelope values consistently in layout and worker extraction', () => {
  const spec = extractHeightSpec(Prisms);
  expect(checkedGraphEnvelope(0)).toBe(0);
  for (const invalid of [1e-46, 2 ** 32 + 1, NaN, Infinity, -1]) {
    expect(() => checkedGraphEnvelope(invalid)).toThrow();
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
  expect(() => drain(validateSnapshotSteps({ ...emptySnap, origin: { u: NaN, v: 0 } }))).toThrow();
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

it('rejects detached sibling chunk buffers inside focusTargetInfo/presentedInfo with an active view', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'n0', containerId: 'root', footprint: [1, 1] },
      { id: 'n1', containerId: 'root', footprint: [20, 1] },
      { id: 'n2', containerId: 'root', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
  };
  const snapshot = packScene(layoutGraph(graph).scene);
  expect(snapshot.chunks.length).toBeGreaterThan(1);
  // Build a view with 2+ visible nodes including a node in chunk 0 and a node in a later chunk,
  // then detach ONLY a sibling chunk's buffer so focusTargetInfo -> presentedInfo catches it.
  const index = buildTargetIndex(snapshot);
  const slotN0 = index.slots.get('n0')!;
  const slotN2 = index.slots.get('n2')!;
  index.view = {
    slots: [0, slotN0, slotN2],
    unsupported: false,
    visible: (id) => id === 'root' || id === 'n0' || id === 'n2',
    parent: (slot) => (slot === 0 ? -1 : 0),
  };
  const target = targetFor(index, 'n0')!;
  expect(focusTargetInfo(index, target, false)?.id).toBe('n0');
  // Detach chunk 0's origin buffer directly so presentedInfo catches detached buffers on active view.
  const originBuf = snapshot.chunks[0]!.origin.buffer;
  structuredClone(originBuf, { transfer: [originBuf] });
  expect(() => focusTargetInfo(index, target, false)).toThrow(/detached/i);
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
  const hoverEventCheck = (e: HoverChangeEvent): GraphInstallation | undefined => e.installation;
  const selectionEventCheck = (e: SelectionChangeEvent): GraphInstallation | undefined =>
    e.installation;
  const snapshotCheck = (s: GraphSnapshot): GraphSnapshot['format'] => s.format;
  expect(typeof hoverEventCheck).toBe('function');
  expect(typeof selectionEventCheck).toBe('function');
  expect(typeof snapshotCheck).toBe('function');
  expect(installation).toBeDefined();
});
