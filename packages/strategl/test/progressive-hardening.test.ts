import { expect, it } from 'vitest';
import {
  type EngineOptions,
  type GraphInstallation,
  type GraphSnapshot,
  type HoverChangeEvent,
  type SelectionChangeEvent,
} from '../src/index.js';
import { createInteractionControllerWithLifetime } from '../src/interaction/controller.js';
import {
  buildSpatialIndex,
  getTransferList,
  layoutGraph,
  packScene,
  type LayoutGraph,
} from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { validateSpatialIndex } from '../src/layout/spatial-index.js';
import { buildFocusTraversal } from '../src/interaction/focus-traversal.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { drain } from '../src/layout/steps.js';
import { validateSnapshotSteps } from '../src/layout/validate-snapshot.js';
import { produceGraph } from '../src/progressive/delivery.js';
import { measureHeights } from '../src/progressive/heights.js';
import { validateDelivery } from '../src/progressive/validate-delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { checkedGraphEnvelope, extractHeightSpec } from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';

function completeFor(graph: LayoutGraph) {
  const deliveries = [...produceGraph(drain(readGraph(graph)), {})].filter(Boolean);
  const overview = deliveries[0];
  const complete = deliveries[1];
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected overview and complete deliveries');
  }
  return { overview, complete };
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
    expect(() => drain(measureHeights(graph, spec))).toThrow();
    if (invalid < 0 || !Number.isFinite(invalid)) {
      expect(() => layoutGraph(graph)).toThrow();
    }
  }
});

it('handles distinct tall non-unit footprints without shape key collisions in validateGrid', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'a', containerId: 'root', footprint: [1, 257] },
      { id: 'b', containerId: 'root', footprint: [257, 1] },
    ],
    landmarks: [],
    edges: [],
  };
  const { overview, complete } = completeFor(graph);
  expect(() => drain(validateDelivery(overview, graph, {}))).not.toThrow();
  expect(() => drain(validateDelivery(complete, graph, {}, Prisms, overview))).not.toThrow();
});

it('rejects empty regions, invalid region.parent, loose direct bounds, and invalid empty snapshot origins', () => {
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
  const { complete } = completeFor(graph);

  // Empty regions array rejected.
  expect(() =>
    drain(validateDelivery({ ...complete, model: { ...complete.model, regions: [] } }, graph, {})),
  ).toThrow();

  // Invalid region.parent rejected.
  const badParent = structuredClone(complete);
  Object.assign(badParent.model.regions[1]!, { parent: 99 });
  expect(() => drain(validateDelivery(badParent, graph, {}))).toThrow();

  // Loose direct region bounds rejected.
  const looseBounds = structuredClone(complete);
  const direct = looseBounds.model.regions.find((r) => r.kind === 'direct')!;
  Object.assign(direct.bounds, { maxU: direct.bounds.maxU + 10 });
  expect(() => drain(validateDelivery(looseBounds, graph, {}))).toThrow();

  // Over-limit region array rejected in fromWire.
  const wire = toWire(complete);
  if (wire.phase !== 'complete') {
    throw new Error('Expected complete wire');
  }
  const tooMany = structuredClone(wire);
  Object.assign(tooMany.model, {
    regions: Array.from({ length: 10 }, () => tooMany.model.regions[0]!),
  });
  expect(() => drain(fromWire(tooMany, graph))).toThrow();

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

  // Same-realm in-place mutation of SpatialIndex header bytes is rejected even when cached.
  const index = buildSpatialIndex(complete.snapshot);
  const actual = drain(validateSnapshotSteps(complete.snapshot));
  expect(() => drain(validateSpatialIndex(index, actual.structure))).not.toThrow();
  new Uint32Array(index.buffer, 0, 1)[0] = 0;
  expect(() => drain(validateSpatialIndex(index, actual.structure))).toThrow();
});

it('rejects detached chunk buffers during accessible traversal lookups (presentedInfo)', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [],
  };
  const snapshot = packScene(layoutGraph(graph).scene);
  const index = buildTargetIndex(snapshot);
  const traversal = buildFocusTraversal(index);
  expect(traversal.info('n0', false)?.id).toBe('n0');
  structuredClone(snapshot, { transfer: getTransferList(snapshot) });
  expect(() => traversal.info('n0', false)).toThrow(/detached/i);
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
  // Compile-time assertions on public v1 contract.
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
