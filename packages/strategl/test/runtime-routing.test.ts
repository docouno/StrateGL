import { expect, it } from 'vitest';
import { compileWorldPack, createViewportCamera, Prisms } from '../src/index.js';
import {
  buildFlatScene,
  buildSpatialIndex,
  createEdgeRouter,
  getTransferList,
  layoutGraph,
  openSnapshot,
  packScene,
  type EdgeRoute,
  type GraphLayout,
  type PackOptions,
  type SceneSnapshot,
} from '../src/layout.js';
import { createInteractionController } from '../src/interaction/controller.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
  routeSections,
} from '../src/runtime/ground.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { orderedPlanChunks } from '../src/runtime/plan-order.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { prepareHighlight } from '../src/runtime/routing.js';
import { prepareExplicit, prepareScene, readSceneOptions } from '../src/runtime/scene.js';

const world = compileWorldPack(Prisms);
const edge = { id: 'a-b', source: { entityId: 'a' }, target: { entityId: 'b' }, directed: true };
const layout = layoutGraph({
  containers: [
    { id: 'root', parentId: null },
    { id: 'child', parentId: 'root' },
  ],
  nodes: [
    {
      id: 'a',
      containerId: 'child',
      heightEnvelope: 2.1,
      ports: [{ id: 'out', side: 'uMin', u: 0, v: 0, z: 1 }],
    },
    { id: 'b', containerId: 'child' },
  ],
  landmarks: [{ id: 'c', containerId: 'root', kind: 'marker', footprint: [2, 2] }],
  edges: [
    { ...edge, source: { entityId: 'a', portId: 'out' } },
    { ...edge, id: 'other' },
  ],
});
const { scene } = layout;

it('packs layout leaves into the snapshot and validates routing strictly from the snapshot', () => {
  const snapshot = packScene(layout);
  expect(snapshot.leaves).toEqual(layout.leaves);
  const binding = prepareScene(snapshot, world, 'test', { routing: true });
  expect(binding.routing).toBeDefined();

  // Plain PlacedScene snapshots have no leaves and cannot enable routing.
  const withoutLeaves = packScene(scene);
  expect(withoutLeaves.leaves).toEqual([]);
  expect(() => prepareScene(withoutLeaves, world, 'test', { routing: true })).toThrow(RangeError);
  expect(() =>
    prepareScene(packScene(buildFlatScene({ nodeCount: 100, seed: 0 })), world, 'test', {
      routing: true,
    }),
  ).toThrow(RangeError);

  // Invalid inputs to packScene and prepareScene throw RangeError, never raw TypeError.
  for (const bad of [null, undefined, 42, { scene }, { leaves: layout.leaves }]) {
    expect(() => packScene(bad as unknown as GraphLayout)).toThrow(RangeError);
  }
  for (const bad of [null, 42, 'yes', []]) {
    expect(() =>
      prepareScene(snapshot, world, 'test', { routing: bad as unknown as boolean }),
    ).toThrow(RangeError);
  }
  expect(() =>
    prepareScene(
      { ...snapshot, origin: null as unknown as SceneSnapshot['origin'] },
      world,
      'test',
      { routing: true },
    ),
  ).toThrow(RangeError);

  // Static corridors or routes in a GraphLayout are rejected at pack time and scene setup.
  expect(() =>
    packScene({
      ...layout,
      scene: {
        ...scene,
        corridors: [
          {
            id: 'k',
            points: [
              { u: 0, v: 0 },
              { u: 0, v: 1 },
            ],
          },
        ],
      },
    }),
  ).toThrow(RangeError);
  expect(() =>
    packScene({
      ...layout,
      scene: {
        ...scene,
        routes: [
          {
            edgeId: 'other',
            points: [
              { u: 0, v: 0 },
              { u: 0, v: 1 },
            ],
          },
        ],
      },
    }),
  ).toThrow(RangeError);

  // Tampered snapshot edges, leaves or container hierarchy are rejected when routing is enabled.
  expect(() =>
    prepareScene({ ...snapshot, edges: [snapshot.edges[0]!, snapshot.edges[0]!] }, world, 'test', {
      routing: true,
    }),
  ).toThrow(RangeError);
  expect(() =>
    prepareScene(
      {
        ...snapshot,
        edges: [{ ...snapshot.edges[0]!, weight: -1 }, snapshot.edges[1]!],
      },
      world,
      'test',
      { routing: true },
    ),
  ).toThrow(RangeError);
  expect(() =>
    prepareScene(
      {
        ...snapshot,
        leaves: [{ ...snapshot.leaves[0]!, u: 99 }, snapshot.leaves[1]!],
      },
      world,
      'test',
      { routing: true },
    ),
  ).toThrow(RangeError);
  expect(() =>
    prepareScene(
      {
        ...snapshot,
        containers: snapshot.containers.map((c) => ({ ...c, parentId: null })),
      },
      world,
      'test',
      { routing: true },
    ),
  ).toThrow(RangeError);
});

it('validates packScene options, blocks corridor TOCTOU, and validates leaves even without routing', () => {
  for (const bad of [null, 42, 'bad', true, [], { geometryRevision: -1 }]) {
    expect(() => packScene(layout, bad as unknown as PackOptions)).toThrow(RangeError);
  }
  const corridors: { id: string; points: { u: number; v: number }[] }[] = [];
  const poisonedScene = {
    ...layout.scene,
    corridors,
    get origin() {
      corridors.push({
        id: 'sneaky',
        points: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
        ],
      });
      return layout.scene.origin;
    },
  };
  const clean = packScene({ ...layout, scene: poisonedScene });
  expect(clean.corridorIds).toEqual([]);
  expect(clean.corridorSpans.startU).toHaveLength(0);
  expect(prepareScene(clean, world, 'toctou-free', { routing: true }).routing).toBeDefined();

  // Physical leaves are validated even when routing is disabled.
  const base = packScene(layout);
  const missingLeaves = { ...base, leaves: undefined } as unknown as SceneSnapshot;
  const badLeaf = {
    ...base,
    leaves: [{ ...base.leaves[0]!, spanU: 0 }],
  } as unknown as SceneSnapshot;
  for (const invalid of [missingLeaves, badLeaf]) {
    expect(() => buildSpatialIndex(invalid)).toThrow(RangeError);
    expect(() => prepareScene(invalid, world, 'no-routing')).toThrow(RangeError);
  }
  // Invalid containerAccents throw RangeError, never raw TypeError.
  for (const bad of [null, 42, {}, 'ab', ['x']]) {
    expect(() =>
      prepareScene(base, world, 'bad-accents', {
        containerAccents: bad as unknown as ReadonlyMap<string, string>,
      }),
    ).toThrow(RangeError);
  }
});

it('rejects local coordinate precision loss at 2^52 origins and rejects openSnapshot/edges TOCTOU', () => {
  const farLayout = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        {
          id: 'a',
          containerId: 'root',
          footprint: [3, 4],
          ports: [{ id: 'p', side: 'vMin', u: 1, v: 0, z: 0 }],
        },
        {
          id: 'b',
          containerId: 'root',
          footprint: [3, 4],
          ports: [{ id: 'p', side: 'vMin', u: 1, v: 0, z: 0 }],
        },
      ],
      landmarks: [],
      edges: [
        {
          id: 'ab',
          source: { entityId: 'a', portId: 'p' },
          target: { entityId: 'b', portId: 'p' },
          directed: true,
        },
      ],
    },
    { origin: { u: 2 ** 52, v: 0 }, minFreeSlots: 0, reserveRatio: 0 },
  );
  const far = packScene(farLayout);
  expect(prepareScene(far, world, 'far-ok', { routing: true }).routing).toBeDefined();
  const drifted = structuredClone(far);
  drifted.chunks[0]!.nodes.u[0] = Math.fround(1.4999999);
  expect(() => prepareScene(drifted, world, 'far-drifted', { routing: true })).toThrow(RangeError);

  // openSnapshot checks chunk buffers after corridorSpans/edgeSpans getters run.
  const detaching = packScene(layout);
  const { corridorSpans } = detaching;
  Object.defineProperty(detaching, 'corridorSpans', {
    get() {
      const buf = detaching.chunks[0]!.origin.buffer;
      structuredClone(buf, { transfer: [buf] });
      return corridorSpans;
    },
  });
  expect(() => openSnapshot(detaching)).toThrow(RangeError);

  // Mutating edges.length mid-iteration during routing validation is rejected.
  const mutEdges = packScene(layout);
  const list = [...mutEdges.edges];
  const first = list[0]!;
  Object.defineProperty(list, 0, {
    get() {
      list.length = 0;
      return first;
    },
  });
  expect(() =>
    prepareScene({ ...mutEdges, edges: list }, world, 'mut-edges', { routing: true }),
  ).toThrow(RangeError);
});

it('reveals an empty unary wrapper and its empty leaf only once the wrapper opens', () => {
  const unaryEmpty = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'wrap', parentId: 'root' },
        { id: 'empty', parentId: 'wrap' },
        { id: 'peer', parentId: 'root' },
      ],
      nodes: [{ id: 'n', containerId: 'peer' }],
      landmarks: [],
      edges: [
        {
          id: 'e-wrap',
          source: { entityId: 'wrap' },
          target: { entityId: 'peer' },
          directed: true,
        },
        {
          id: 'e-leaf',
          source: { entityId: 'empty' },
          target: { entityId: 'peer' },
          directed: true,
        },
      ],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const snapshot = packScene(unaryEmpty);
  const binding = prepareScene(snapshot, world, 'unary-empty', {
    routing: true,
    lod: { maxInstances: 1000 },
  });
  const index = buildTargetIndex(snapshot);
  const views = createRegionView(index, binding.overview!);
  const { regions, regionByFragment } = binding.overview!.model;
  const rootPart = regionByFragment[0]!;
  const wrapPart = regionByFragment[1]!;
  const emptyPart = regionByFragment[2]!;
  const peerPart = regionByFragment[3]!;
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 800,
    heightCss: 600,
    centerU: 5,
    centerV: 5,
    zoom: 40,
  });
  const reqWrap = prepareHighlight(binding.routing!, index, 'e-wrap', 1000);
  const reqLeaf = prepareHighlight(binding.routing!, index, 'e-leaf', 1000);

  const wrapClosed = new Uint8Array(regions.length);
  wrapClosed[rootPart] = OPEN;
  wrapClosed[wrapPart] = SUMMARY;
  wrapClosed[peerPart] = FULL;
  const closedView = views.prepare(camera, {
    level: wrapClosed,
    active: [rootPart, wrapPart, peerPart],
    requiredInstances: null,
  });
  expect(reqWrap.admit(camera, 1000, closedView)).toBe('hidden');
  expect(reqLeaf.admit(camera, 1000, closedView)).toBe('hidden');

  const wrapOpen = new Uint8Array(regions.length);
  wrapOpen[rootPart] = OPEN;
  wrapOpen[wrapPart] = OPEN;
  wrapOpen[emptyPart] = SUMMARY;
  wrapOpen[peerPart] = FULL;
  const openView = views.prepare(camera, {
    level: wrapOpen,
    active: [rootPart, wrapPart, emptyPart, peerPart],
    requiredInstances: null,
  });
  expect(reqWrap.admit(camera, 1000, openView)).toBe('shown');
  expect(reqLeaf.admit(camera, 1000, openView)).toBe('shown');
});

it('captures snapshot metadata once and resists shadowed iterators, lengths and mutating getters', () => {
  const snapshot = packScene(layout);
  const control = packScene(layout);
  const baselineBounds = prepareScene(control, world, 'test', { routing: true }).bounds;
  Object.defineProperty(control.chunks, Symbol.iterator, { value: () => [].values() });
  Object.defineProperty(control.chunks, 'map', {
    value: () => {
      throw new Error('unexpected chunks.map');
    },
  });
  Object.defineProperty(control.fragments, 'map', {
    value: () => {
      throw new Error('unexpected fragments.map');
    },
  });
  Object.defineProperty(control.containers, Symbol.iterator, { value: () => [].values() });
  Object.defineProperty(control.edges, Symbol.iterator, { value: () => [].values() });
  for (let ci = 0; ci < control.chunks.length; ci++) {
    const chunk = control.chunks[ci]!;
    Object.defineProperty(chunk.nodes.entityIndex, 'length', { value: 0 });
    Object.defineProperty(chunk.landmarks.entityIndex, 'length', { value: 0 });
  }
  const bound = prepareScene(control, world, 'test', { routing: true, lod: { maxInstances: 200 } });
  expect(bound.bounds).toEqual(baselineBounds);
  expect(control.chunks[0]!.nodes.entityIndex.length).toBe(0);
  const reference = prepareScene(snapshot, world, 'test', {
    routing: true,
    lod: { maxInstances: 200 },
  });
  expect(bound.lod!.detail).toEqual(reference.lod!.detail);
  expect(bound.routing).toBeDefined();
  const noopBackend = { setChunk() {}, setOverlay() {} };
  expect(() => createHighlights(noopBackend, control, world, 'hl:', {}, false)).not.toThrow();

  // A mutating edge ID getter must be read once and never bypass duplicate detection.
  const dup = packScene(layout);
  let idReads = 0;
  const firstEdge = { ...dup.edges[0]! };
  Object.defineProperty(firstEdge, 'id', {
    enumerable: true,
    get() {
      return ++idReads === 1 ? 'a-b' : 'different';
    },
  });
  expect(() =>
    prepareScene({ ...dup, edges: [firstEdge, { ...dup.edges[0]! }] }, world, 'test', {
      routing: true,
    }),
  ).toThrow(RangeError);
  expect(idReads).toBe(1);

  // Detaching buffers during an edge getter must still be caught before Pass 2.
  const detached = packScene(layout);
  const detEdge = { ...detached.edges[0]! };
  const source = detEdge.source;
  Object.defineProperty(detEdge, 'source', {
    enumerable: true,
    get() {
      const buffer = detached.edgeSpans.offsets.buffer;
      structuredClone(buffer, { transfer: [buffer] });
      return source;
    },
  });
  expect(() =>
    prepareScene({ ...detached, edges: [detEdge, detached.edges[1]!] }, world, 'test', {
      routing: true,
    }),
  ).toThrow(RangeError);

  // Shadowed port iterators must not diverge between routing, LOD summaries and contact rings.
  const chunk = snapshot.chunks.find((part) => part.nodes.entityIndex.includes(0))!;
  const ports = snapshot.nodes[0]!.ports;
  const draw = () =>
    createDecorationBuilder(world)(
      snapshot,
      chunk,
      0,
      chunk.nodes.entityIndex.length,
      new Float64Array(chunk.nodes.entityIndex.length),
    );
  const baseline = draw();
  Object.defineProperty(ports, Symbol.iterator, {
    value: () => [{ ...ports[0]!, u: 1, side: 'uMax', z: 99 }].values(),
  });
  expect(
    prepareScene(snapshot, world, 'test', { routing: true, lod: { maxInstances: 200 } }).routing,
  ).toBeDefined();
  expect(draw()).toEqual(baseline);
});

it('reveals an empty leaf container endpoint in adaptive LOD when its parent is open', () => {
  const emptyLeafLayout = layoutGraph({
    containers: [
      { id: 'root', parentId: null },
      { id: 'empty', parentId: 'root' },
      { id: 'filled', parentId: 'root' },
    ],
    nodes: [{ id: 'n', containerId: 'filled' }],
    landmarks: [],
    edges: [
      {
        id: 'e-empty-node',
        source: { entityId: 'empty' },
        target: { entityId: 'n' },
        directed: true,
      },
      {
        id: 'e-empty-filled',
        source: { entityId: 'empty' },
        target: { entityId: 'filled' },
        directed: true,
      },
    ],
  });
  const snapshot = packScene(emptyLeafLayout);
  const binding = prepareScene(snapshot, world, 'empty-leaf', {
    routing: true,
    lod: { maxInstances: 1000 },
  });
  const index = buildTargetIndex(snapshot);
  const views = createRegionView(index, binding.overview!);
  const { regions, regionByFragment } = binding.overview!.model;
  const rootPart = regionByFragment[0]!;
  const emptyPart = regionByFragment[1]!;
  const filledPart = regionByFragment[2]!;
  // Empty leaf has extent 0 in summary-tree and stays at SUMMARY forever once root opens.
  expect(regions[emptyPart]!.extent).toBe(0);

  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 800,
    heightCss: 600,
    centerU: 5,
    centerV: 5,
    zoom: 40,
  });
  const reqs = ['e-empty-node', 'e-empty-filled'].map((id) =>
    prepareHighlight(binding.routing!, index, id, 1000),
  );
  const closedLevel = new Uint8Array(regions.length);
  closedLevel[rootPart] = SUMMARY;
  const closedView = views.prepare(camera, {
    level: closedLevel,
    active: [rootPart],
    requiredInstances: null,
  });
  for (const req of reqs) {
    expect(req.admit(camera, 1000, closedView)).toBe('hidden');
  }

  const openLevel = new Uint8Array(regions.length);
  openLevel[rootPart] = OPEN;
  openLevel[emptyPart] = SUMMARY;
  openLevel[filledPart] = FULL;
  const openView = views.prepare(camera, {
    level: openLevel,
    active: [rootPart, emptyPart, filledPart],
    requiredInstances: null,
  });
  for (const req of reqs) {
    expect(req.admit(camera, 1000, openView)).toBe('shown');
  }
});

it('uses flat z = 0 bounds for container endpoints in isometric view even with tall descendants', () => {
  const tallLayout = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'A', parentId: 'root' },
        { id: 'X', parentId: 'root' },
        { id: 'Y', parentId: 'root' },
        { id: 'B', parentId: 'root' },
        { id: 'D', parentId: 'B' },
      ],
      nodes: [
        { id: 'padA', containerId: 'A', footprint: [14, 14] },
        { id: 'padX', containerId: 'X', footprint: [14, 14] },
        { id: 'padY', containerId: 'Y', footprint: [14, 14] },
        { id: 'tall', containerId: 'D', footprint: [1, 1], heightEnvelope: 20 },
      ],
      landmarks: [{ id: 'padD', containerId: 'D', kind: 'fixture', footprint: [12, 12] }],
      edges: [{ id: 'A-B', source: { entityId: 'A' }, target: { entityId: 'B' }, directed: true }],
    },
    { minFreeSlots: 0, reserveRatio: 0, gap: 4, padding: 2 },
  );
  const snapshot = packScene(tallLayout);
  const binding = prepareScene(snapshot, world, 'tall-container', { routing: true });
  const index = buildTargetIndex(snapshot);
  const req = prepareHighlight(binding.routing!, index, 'A-B', Infinity);
  const fragA = snapshot.fragments.find((f) => f.logicalContainerId === 'A')!;
  const fragB = snapshot.fragments.find((f) => f.logicalContainerId === 'B')!;
  // Center tightly on A so B's flat ground is completely offscreen, while a tall AABB corner would intersect.
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: fragA.u + fragA.spanU / 2,
    centerV: fragA.v + fragA.spanV / 2,
    zoom: 160,
  });
  expect(req.admit(camera, Infinity)).toBe('hidden');
  // Zoom out to include both A and B on screen.
  const wideCamera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: (fragA.u + fragB.u + fragB.spanU) / 2,
    centerV: (fragA.v + fragB.v + fragB.spanV) / 2,
    zoom: 8,
  });
  expect(req.admit(wideCamera, Infinity)).toBe('shown');
});

it('drops highlight writes if disposed reentrantly while reading lazy entity attributes', () => {
  const snapshot = packScene(layout);
  const chunks = new Set<string>();
  const highlights = createHighlights(
    {
      setChunk(id, chunk) {
        if (chunk === null) {
          chunks.delete(id);
        } else {
          chunks.add(id);
        }
      },
      setOverlay() {},
    },
    snapshot,
    world,
    'hl:',
    {},
    true,
  );
  const binding = prepareScene(snapshot, world, 'reentrant-hl', { lod: { maxInstances: 500 } });
  const index = buildTargetIndex(snapshot);
  const views = createRegionView(index, binding.overview!);
  const { regions } = binding.overview!.model;
  const level = new Uint8Array(regions.length).fill(FULL);
  level[0] = OPEN;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 800,
    heightCss: 600,
    centerU: 4,
    centerV: 4,
    zoom: 40,
  });
  const view = views.prepare(camera, {
    level,
    active: regions.map((_, i) => i),
    requiredInstances: null,
  });
  const attrs = snapshot.nodes[0]!.attributes;
  Object.defineProperty(snapshot.nodes[0]!, 'attributes', {
    configurable: true,
    get() {
      highlights.dispose();
      return attrs;
    },
  });
  const chunk = index.entityChunks[0]!;
  const row = index.entityRows[0]!;
  const target = {
    storage: 'snapshot' as const,
    kind: 'node' as const,
    id: 'a',
    fragmentIndex: snapshot.chunks[chunk]!.nodes.fragmentIndex[row]!,
    address: { chunk, kind: 'nodes' as const, row },
    bounds: { minU: 0, minV: 0, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 2.1 },
    roles: ['selected' as const],
  };
  highlights.sync([target]);
  highlights.appendLod(view, 'isometric', () => [], 'mandatory', [], 0);
  expect([...chunks]).toEqual([]);
});

it.each([-1_000_000, -19, 0, 1_000_000])(
  'matches packed sections, turns, directions and closure at origin %i',
  (offset) => {
    const origin = { u: offset, v: -offset };
    const build = createGroundBuilder(world);
    const points = [
      [16, 0],
      [16, 80],
      [48, 80],
      [48, 16],
      [-1, 16],
      [-1, 0],
      [16, 0],
    ].map(([u, v]) => ({ u: u! + origin.u, v: v! + origin.v }));
    for (const path of [points, points.slice(0, 4), points.toReversed()]) {
      const route = { edgeId: 'other', points: path };
      const packed = packScene({ ...scene, origin, routes: [route] });
      const { cells, cost } = routeSections(route, origin, Infinity);
      const intervals = new Map<number, number[][]>();
      let rows = 0;
      for (const chunk of packed.chunks) {
        const count = chunk.edges.t0.length;
        if (!count) {
          continue;
        }
        const cell = cells.get(chunk.cellU + ':' + chunk.cellV)!;
        expect(cell.rows).toEqual(
          Array.from(
            build({ snapshot: packed, chunk }).polylines!.find((line) => line.color === 'contact')!
              .segments,
          ),
        );
        rows += count;
        for (let i = 0; i < cell.rows.length; i += 15) {
          const distance = cell.rows[i + 12]!;
          const group = intervals.get(distance) ?? [];
          group.push([cell.rows[i + 13]!, cell.rows[i + 14]!]);
          intervals.set(distance, group);
        }
      }
      expect(rows).toBe(cost);
      expect(intervals.size).toBe(path.length - 1);
      for (const sections of intervals.values()) {
        let last = 0;
        for (const [lo, hi] of sections.sort((a, b) => a[0]! - b[0]!)) {
          expect(lo).toBe(last);
          expect(hi).toBeGreaterThan(last);
          last = hi!;
        }
        expect(last).toBe(1);
      }
      expect(routeSections(route, origin, cost - 1).cells.size).toBe(0);
    }
  },
);

it('prices a long route before materializing any page', () => {
  const route: EdgeRoute = {
    edgeId: 'long',
    points: [
      { u: 0, v: 0 },
      { u: 2 ** 34, v: 0 },
    ],
  };
  const { cost, cells } = routeSections(route, { u: 0, v: 0 }, 64_000);
  expect(cost).toBe(2 ** 30);
  expect(cells.size).toBe(0);
});

it('agrees on physical links for mixed blocks and coincident wrappers', () => {
  const mixed = layoutGraph({
    containers: [
      { id: 'root', parentId: null },
      { id: 'wrapper', parentId: 'root' },
      { id: 'child', parentId: 'wrapper' },
    ],
    nodes: [
      { id: 'a', containerId: 'child' },
      { id: 'b', containerId: 'root' },
    ],
    edges: [edge],
    landmarks: [],
  });
  const links = mixed.portalLinks;
  expect(links).toHaveLength(3);
  const block = links.find((l) => l.childId === 'b:root')!;
  expect(block.points).toHaveLength(4);
  expect(links.find((l) => l.childId === 'p:child')!.points).toHaveLength(1);
  const reordered = { ...mixed, portalLinks: [...links].reverse() };
  expect(createEdgeRouter(reordered).route(edge.id).status).toBe('routed');
  expect(
    prepareScene(packScene(reordered), world, 'mixed', { routing: true }).routing?.edges.has(
      edge.id,
    ),
  ).toBe(true);
  for (const portalLinks of [
    undefined,
    null,
    [],
    links.slice(1),
    [...links, block],
    links.map((l) => (l === block ? { ...l, parentId: 'p:child' } : l)),
    links.map((l) => (l === block ? { ...l, points: [...l.points].reverse() } : l)),
  ]) {
    const invalid = { ...mixed, portalLinks } as GraphLayout;
    expect(() => createEdgeRouter(invalid)).toThrow(/portal/);
    expect(() => packScene(invalid)).toThrow(/portal/);
  }
});

it('preserves routing leaves across structured transfer and rejects malformed layout wrappers', () => {
  const packed = packScene(layout);
  expect(packed.leaves).toEqual(layout.leaves);
  const transferred = structuredClone(packed, { transfer: getTransferList(packed) });
  expect(transferred.leaves).toEqual(layout.leaves);
  const binding = prepareScene(transferred, world, 'transferred', { routing: true });
  expect(binding.routing?.edges.has('a-b')).toBe(true);
  expect(() =>
    packScene({ scene: layout.scene, leaves: undefined } as unknown as GraphLayout),
  ).toThrow(RangeError);
});

it('rejects invalid GraphLayout routing topology and negative weights before ground expansion', () => {
  const withLandmark = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n1', containerId: 'root' }],
      landmarks: [{ id: 'lm', kind: 'hub', containerId: 'root', footprint: [2, 2] }],
      edges: [{ id: 'e', source: { entityId: 'n1' }, target: { entityId: 'lm' }, directed: true }],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  // Negative edge weight, shifted leaf, fractional node/landmark footprints, and non-zero baseZ.
  expect(() =>
    packScene({
      ...layout,
      scene: {
        ...layout.scene,
        edges: layout.scene.edges.map((e, i) => (i === 0 ? { ...e, weight: -0.5 } : e)),
      },
    }),
  ).toThrow(/Invalid routing weight/);
  expect(() =>
    packScene({
      ...layout,
      leaves: layout.leaves.map((l, i) => (i === 0 ? { ...l, u: l.u + 1 } : l)),
    }),
  ).toThrow(RangeError);
  expect(() =>
    packScene({
      ...withLandmark,
      scene: {
        ...withLandmark.scene,
        nodes: withLandmark.scene.nodes.map((n) => ({ ...n, footprint: [1.5, 1] as const })),
      },
    }),
  ).toThrow(RangeError);
  expect(() =>
    packScene({
      ...withLandmark,
      scene: {
        ...withLandmark.scene,
        landmarks: withLandmark.scene.landmarks.map((m) => ({
          ...m,
          footprint: [1.5, 2] as const,
        })),
      },
    }),
  ).toThrow(RangeError);
  expect(() =>
    packScene({
      ...layout,
      scene: {
        ...layout.scene,
        placements: layout.scene.placements.map((p, i) => (i === 0 ? { ...p, baseZ: 1 } : p)),
      },
    }),
  ).toThrow(RangeError);

  // Huge root (would fail chunk count if ground expanded first) must fail on routing validation first.
  const hugeRoot = {
    ...withLandmark,
    scene: {
      ...withLandmark.scene,
      fragments: withLandmark.scene.fragments.map((f) => ({
        ...f,
        spanU: 100_000,
        spanV: 100_000,
      })),
      edges: withLandmark.scene.edges.map((e) => ({ ...e, weight: -1 })),
    },
  };
  expect(() => packScene(hugeRoot)).toThrow(/Invalid routing weight/);
  const hugeBadLeaf = {
    ...hugeRoot,
    scene: { ...hugeRoot.scene, edges: withLandmark.scene.edges },
  };
  expect(() => packScene(hugeBadLeaf)).toThrow(/Missing or mismatched physical leaf/);
});

it('routes landmark endpoints across direct and LOD cuts and rejects static paths with leaves', () => {
  const landmarkLayout = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'left', parentId: 'root' },
        { id: 'right', parentId: 'root' },
      ],
      nodes: [{ id: 'n1', containerId: 'left', heightEnvelope: 1 }],
      landmarks: [
        {
          id: 'lm',
          kind: 'hub',
          containerId: 'right',
          footprint: [2, 2],
          heightEnvelope: 12,
          ports: [{ id: 'p', side: 'vMin', u: 1, v: 0, z: 0 }],
        },
      ],
      edges: [
        {
          id: 'to-lm',
          source: { entityId: 'n1' },
          target: { entityId: 'lm', portId: 'p' },
          directed: true,
        },
      ],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const snapshot = packScene(landmarkLayout);
  const binding = prepareScene(snapshot, world, 'lm-route', {
    routing: true,
    lod: { maxInstances: 1000 },
  });
  const index = buildTargetIndex(snapshot);
  const req = prepareHighlight(binding.routing!, index, 'to-lm', 1000);
  const views = createRegionView(index, binding.overview!);
  const { regions, regionByFragment } = binding.overview!.model;
  const rootPart = regionByFragment[0]!;
  const leftPart = regionByFragment[1]!;
  const rightPart = regionByFragment[2]!;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 800,
    heightCss: 600,
    centerU: 5,
    centerV: 5,
    zoom: 24,
  });
  expect(req.admit(camera, 1000)).toBe('shown');

  const summaryLevel = new Uint8Array(regions.length);
  summaryLevel[rootPart] = OPEN;
  summaryLevel[leftPart] = FULL;
  summaryLevel[rightPart] = SUMMARY;
  const summaryView = views.prepare(camera, {
    level: summaryLevel,
    active: [rootPart, leftPart, rightPart],
    requiredInstances: null,
  });
  expect(req.admit(camera, 1000, summaryView)).toBe('hidden');

  for (const detailLevel of [COARSE, FULL] as const) {
    const level = new Uint8Array(regions.length);
    level[rootPart] = OPEN;
    level[leftPart] = detailLevel;
    level[rightPart] = detailLevel;
    const view = views.prepare(camera, {
      level,
      active: [rootPart, leftPart, rightPart],
      requiredInstances: null,
    });
    expect(req.admit(camera, 1000, view)).toBe('shown');
  }

  // Snapshots that carry valid leaves alongside static corridors or edgeSpans fail at prepareScene.
  const staticCorridor = packScene({
    ...layout.scene,
    corridors: [
      {
        id: 'c0',
        points: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
        ],
      },
    ],
  });
  const routed = createEdgeRouter(layout).route('a-b');
  expect(routed.status).toBe('routed');
  const staticRoute = packScene({
    ...layout.scene,
    routes: [{ edgeId: 'a-b', points: routed.status === 'routed' ? routed.route.points : [] }],
  });
  for (const polluted of [staticCorridor, staticRoute]) {
    expect(() =>
      prepareScene({ ...polluted, leaves: layout.leaves }, world, 'static-reject', {
        routing: true,
      }),
    ).toThrow(/Routing snapshot must not contain static paths/);
  }
});

it('rejects mid-loop/last-row chunk detach, multi-buffer/handle TOCTOU, and serializes reentrant highlights', () => {
  // 1a. Mid-loop detach on 2nd read (prepareRows row 0) must throw RangeError, not TypeError.
  const twoNodes = packScene(layout);
  const firstNode = twoNodes.nodes[0]!;
  const firstAttrs = firstNode.attributes;
  let firstReads = 0;
  Object.defineProperty(firstNode, 'attributes', {
    get() {
      if (++firstReads === 2) {
        const buf = twoNodes.chunks[0]!.nodes.entityIndex.buffer;
        structuredClone(buf, { transfer: [buf] });
      }
      return firstAttrs;
    },
  });
  expect(() => prepareScene(twoNodes, world, 'detach-mid-loop')).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
  expect(firstReads).toBe(2);

  // 1b. Detach on the last node of a chunk (both direct and LOD) throws RangeError before prepareDecorations.
  for (const lod of [undefined, { maxInstances: 100 }] as const) {
    const lastDetach = packScene(layout);
    const lastNode = lastDetach.nodes[1]!;
    const lastAttrs = lastNode.attributes;
    let lastReads = 0;
    Object.defineProperty(lastNode, 'attributes', {
      get() {
        if (++lastReads === 2) {
          const buf = lastDetach.chunks[0]!.nodes.entityIndex.buffer;
          structuredClone(buf, { transfer: [buf] });
        }
        return lastAttrs;
      },
    });
    expect(() => prepareScene(lastDetach, world, 'detach-last', lod ? { lod } : {})).toThrow(
      new RangeError('Invalid or detached snapshot chunk'),
    );
    expect(lastReads).toBe(2);
  }

  // 1c. Multi-buffer chunk target attachment checks captured buffers without re-reading host getters.
  const multiBuf = packScene(layout);
  const chunk0 = multiBuf.chunks[0]!;
  const separateU = new Float32Array(chunk0.nodes.u);
  const splitNodes = { ...chunk0.nodes, u: separateU };
  let spanReads = 0;
  const origSpanV = chunk0.nodes.spanV;
  Object.defineProperty(splitNodes, 'spanV', {
    get() {
      spanReads++;
      return origSpanV;
    },
  });
  const multiSnap: SceneSnapshot = {
    ...multiBuf,
    chunks: [{ ...chunk0, nodes: splitNodes }, ...multiBuf.chunks.slice(1)],
  };
  const multiCtrl = createInteractionController({ snapshot: multiSnap });
  const readsAfterInit = spanReads;
  // getTarget reads captured chunk columns, never re-reading live host getters.
  expect(multiCtrl.getTarget('a')).not.toBeNull();
  expect(spanReads).toBe(readsAfterInit);
  const uBuf = separateU.buffer;
  structuredClone(uBuf, { transfer: [uBuf] });
  expect(() => multiCtrl.getTarget('a')).toThrow(RangeError);
  expect(spanReads).toBe(readsAfterInit);

  // 1d. openSnapshot.patchAttribute rejects buffer detach triggered by an attribute getter.
  const revDetach = packScene(layout);
  const revChunk = revDetach.chunks[0]!;
  const revAttributes = revDetach.nodes[0]!.attributes;
  let revArmed = false;
  Object.defineProperty(revDetach.nodes[0]!, 'attributes', {
    get() {
      if (revArmed) {
        revArmed = false;
        const buf = revChunk.origin.buffer;
        structuredClone(buf, { transfer: [buf] });
      }
      return revAttributes;
    },
  });
  const revHandle = openSnapshot(revDetach);
  revArmed = true;
  expect(() => revHandle.patchAttribute('a', 'weight', 2)).toThrow(
    'Cannot patch a transferred snapshot',
  );
  expect('weight' in revDetach.nodes[0]!.attributes).toBe(false);

  // 2. Reentrant setDebug, patch, drop, and throwing recovery inside highlights leave zero orphan/stale pages.
  const snap = packScene(layout);
  const registered = new Set<string>();
  const overlayRevisions = new Map<string, number>();
  const overlaySegments = new Map<string, Float64Array>();
  const backend = {
    setChunk(id: string, chunk: unknown) {
      if (chunk === null) {
        registered.delete(id);
        overlayRevisions.delete(id);
        overlaySegments.delete(id);
      } else {
        registered.add(id);
      }
    },
    setOverlay(
      id: string,
      overlay: {
        readonly revision: number;
        readonly polylines?: readonly { readonly segments: Float64Array }[];
      } | null,
    ) {
      expect(registered.has(id)).toBe(true);
      if (overlay) {
        overlayRevisions.set(id, overlay.revision);
        const firstLine = overlay.polylines?.[0];
        if (firstLine) {
          expect(firstLine.segments.length).toBeGreaterThan(0);
          overlaySegments.set(id, new Float64Array(firstLine.segments));
        }
      }
    },
  };
  const controller = createInteractionController({ snapshot: snap });
  const highlights = createHighlights(backend, snap, world, 're:', {}, false);
  const nodeA = snap.nodes[0]!;
  const nodeB = snap.nodes[1]!;
  const attrsB = nodeB.attributes;
  const portsA = nodeA.ports;

  // Pre-select 'a' on fullselected; hovering 'b' uses a distinct fullhovered page so only queued patch('a') can update fullBefore[0].
  controller.select('a');
  highlights.sync(controller.getHighlights());
  const fullBefore: string[] = [];
  highlights.appendChunks([0], 'isometric', 'full', fullBefore, 0);
  expect(fullBefore).toHaveLength(1);
  const revBeforePatch = overlayRevisions.get(fullBefore[0]!)!;
  const segsBeforePatch = overlaySegments.get(fullBefore[0]!)!;

  let mode: 'none' | 'debug-and-patch' | 'drop-on-port' | 'throw-after-queue' = 'debug-and-patch';
  Object.defineProperty(nodeB, 'attributes', {
    get() {
      if (mode === 'debug-and-patch') {
        mode = 'none';
        (nodeA.attributes as { metric?: number }).metric = 1;
        highlights.setDebug({ footprint: true });
        highlights.patch('a');
      } else if (mode === 'throw-after-queue') {
        mode = 'none';
        highlights.setDebug({});
        highlights.apply(['a', 'b']);
        throw new Error('transient getter failure');
      }
      return attrsB;
    },
  });
  controller.setHover('b');
  highlights.apply(controller.getHighlights());
  expect(mode).toBe('none');
  const fullPages: string[] = [];
  const coarsePages: string[] = [];
  highlights.appendChunks([0], 'isometric', 'full', fullPages, 0);
  highlights.appendChunks([0], 'isometric', 'coarse', coarsePages, 0);
  // 3 pages each: isometric debugOutline + hovered('b') + selected('a').
  expect(fullPages).toHaveLength(3);
  expect(coarsePages).toHaveLength(3);
  expect(overlayRevisions.get(fullBefore[0]!)!).toBeGreaterThan(revBeforePatch);
  expect(Array.from(overlaySegments.get(fullBefore[0]!)!)).not.toEqual(Array.from(segsBeforePatch));
  for (const id of [...fullPages, ...coarsePages]) {
    expect(registered.has(id)).toBe(true);
  }

  // Throwing after queueing setDebug({}) + apply(['a', 'b']) must still drain queued drops and rethrow.
  mode = 'throw-after-queue';
  expect(() => highlights.setDebug({ origin: true })).toThrow('transient getter failure');
  expect(mode).toBe('none');
  expect(registered.size).toBe(0);

  // Reentrant drop inside ports getter during setDebug({ ports: true }) must leave zero orphan pages.
  controller.setHover(null);
  controller.select('a');
  highlights.sync(controller.getHighlights());
  const origPort = portsA[0]!;
  const portWithGetter = {
    ...origPort,
    get u() {
      if (mode === 'drop-on-port') {
        mode = 'none';
        highlights.apply(['a']);
      }
      return origPort.u;
    },
  };
  (portsA as unknown as (typeof portWithGetter)[])[0] = portWithGetter;
  mode = 'drop-on-port';
  highlights.setDebug({ ports: true });
  expect(mode).toBe('none');
  expect(registered.size).toBe(0);

  // Detached chunk buffer inside highlights.placement() throws RangeError, not TypeError.
  const detachSnap = packScene(layout);
  const detachCtrl = createInteractionController({ snapshot: detachSnap });
  detachCtrl.select('a');
  const detachHighlights = createHighlights(backend, detachSnap, world, 'dh:', {}, false);
  const targetA = detachCtrl.getHighlights();
  const nodeBuf = detachSnap.chunks[0]!.nodes.entityIndex.buffer;
  structuredClone(nodeBuf, { transfer: [nodeBuf] });
  expect(() => detachHighlights.apply(targetA)).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
  detachHighlights.dispose();
  highlights.dispose();
});

it('guards summary/direct/hit/handle detach edges and keeps highlights flush atomic across reentrancy and failures', () => {
  // 1. Detachment while resolving a recipe must abort before summarization.
  const summarySnap = packScene(layout);
  const summaryNode = summarySnap.nodes[0]!;
  const summaryAttrs = summaryNode.attributes;
  let attributeReads = 0;
  Object.defineProperty(summaryNode, 'attributes', {
    get() {
      if (++attributeReads === 2) {
        const buf = summarySnap.chunks[0]!.nodes.entityIndex.buffer;
        structuredClone(buf, { transfer: [buf] });
      }
      return summaryAttrs;
    },
  });
  expect(() =>
    prepareScene(summarySnap, world, 'detach-summary', { lod: { maxInstances: 100 } }),
  ).toThrow(new RangeError('Invalid or detached snapshot chunk'));
  expect(attributeReads).toBe(2);

  // 2. Direct-mode multi-buffer column detach on the last row throws RangeError before prepareInstances/decor.
  const directMulti = packScene(layout);
  const dmChunk0 = directMulti.chunks[0]!;
  const separateU = new Float32Array(dmChunk0.nodes.u);
  const dmWrappedChunk = {
    ...dmChunk0,
    nodes: { ...dmChunk0.nodes, u: separateU },
  };
  const dmSnap: SceneSnapshot = {
    ...directMulti,
    chunks: [dmWrappedChunk, ...directMulti.chunks.slice(1)],
  };
  const dmNode0 = dmSnap.nodes[0]!;
  const dmNode0Ports = dmNode0.ports;
  let dmPortReads = 0;
  Object.defineProperty(dmNode0, 'ports', {
    get() {
      dmPortReads++;
      return dmNode0Ports;
    },
  });
  const dmLastNode = dmSnap.nodes[1]!;
  const dmLastAttrs = dmLastNode.attributes;
  let dmReads = 0;
  Object.defineProperty(dmLastNode, 'attributes', {
    get() {
      if (++dmReads === 2) {
        const buf = separateU.buffer;
        structuredClone(buf, { transfer: [buf] });
      }
      return dmLastAttrs;
    },
  });
  expect(() => prepareScene(dmSnap, world, 'detach-direct-multi')).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
  expect(dmReads).toBe(2);
  // ports is read once during validateSceneSnapshot; scene.ts must reject before prepareDecorations reads it again.
  expect(dmPortReads).toBe(1);

  // 3. Landmark validateHit captures untrusted getters before assertSlotAttached (throws RangeError, not TypeError).
  const hitSnap = packScene(layout);
  const hitCtrl = createInteractionController({ snapshot: hitSnap });
  const landmarkTarget = hitCtrl.getTarget('c')!;
  expect(landmarkTarget.kind).toBe('landmark');
  if (landmarkTarget.kind !== 'landmark') {
    throw new Error('Expected landmark target');
  }
  const hitObj = {
    storage: 'snapshot' as const,
    kind: 'landmark' as const,
    id: landmarkTarget.id,
    geometryRevision: hitSnap.geometryRevision,
    address: landmarkTarget.address,
    fragmentIndex: landmarkTarget.fragmentIndex,
    fragmentId: landmarkTarget.fragmentId,
    landmarkKind: landmarkTarget.landmarkKind,
    worldPoint: { u: 0, v: 0, z: 0 },
    get containerId() {
      const buf = hitSnap.chunks[0]!.landmarks.entityIndex.buffer;
      if (buf.byteLength > 0) {
        structuredClone(buf, { transfer: [buf] });
      }
      return landmarkTarget.containerId;
    },
  };
  expect(() => hitCtrl.applyClickHit(hitObj)).toThrow(RangeError);

  // 4. openSnapshot.patchAttribute catches detached swapped entityIndex triggered while reading attributes.
  const swapSnap = packScene(layout);
  const swapChunk = swapSnap.chunks[0]!;
  const swapAttributes = swapSnap.nodes[0]!.attributes;
  const swappedIds = new Uint32Array(swapChunk.nodes.entityIndex);
  let swapArmed = false;
  const swapHandle = openSnapshot(swapSnap);
  Object.defineProperty(swapChunk.nodes, 'entityIndex', { value: swappedIds, configurable: true });
  Object.defineProperty(swapSnap.nodes[0]!, 'attributes', {
    get() {
      if (swapArmed) {
        swapArmed = false;
        const buf = swappedIds.buffer;
        structuredClone(buf, { transfer: [buf] });
      }
      return swapAttributes;
    },
  });
  swapArmed = true;
  expect(() => swapHandle.patchAttribute('a', 'weight', 5)).toThrow(
    'Cannot patch a transferred snapshot',
  );
  expect('weight' in swapSnap.nodes[0]!.attributes).toBe(false);

  // 5. Detached chunk.origin throws RangeError in setDebug, container highlight, and never bricks append().
  const originSnap = packScene(layout);
  const originRegistered = new Set<string>();
  const originBackend = {
    setChunk(id: string, chunk: unknown) {
      if (chunk === null) {
        originRegistered.delete(id);
      } else {
        originRegistered.add(id);
      }
    },
    setOverlay(id: string, overlay: { readonly revision: number } | null) {
      expect(originRegistered.has(id)).toBe(true);
      void overlay;
    },
  };
  const originCtrl = createInteractionController({ snapshot: originSnap });
  const originHighlights = createHighlights(originBackend, originSnap, world, 'oh:', {}, false);
  originCtrl.select('a');
  originHighlights.sync(originCtrl.getHighlights());
  const originBuf = originSnap.chunks[0]!.origin.buffer;
  structuredClone(originBuf, { transfer: [originBuf] });
  expect(() => originHighlights.setDebug({ footprint: true })).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
  // Every page emitted by append() must remain registered on the backend.
  const emittedAfterOriginFail: string[] = [];
  originHighlights.appendChunks([0], 'isometric', 'full', emittedAfterOriginFail, 0);
  expect(emittedAfterOriginFail.length).toBeGreaterThan(0);
  for (const id of emittedAfterOriginFail) {
    expect(originRegistered.has(id)).toBe(true);
  }
  originCtrl.select('root');
  const rootTargets = originCtrl.getHighlights();
  expect(() => originHighlights.sync(rootTargets)).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
  originHighlights.dispose();
  expect(originRegistered.size).toBe(0);

  // 6. Reentrant apply(['a']) inside backend.setChunk during flush() leaves 0 orphans and 0 empty polylines.
  const flushSnap = packScene(layout);
  const flushCtrl = createInteractionController({ snapshot: flushSnap });
  const flushRegistered = new Set<string>();
  let reenterFlush = true;
  const flushHighlights = createHighlights(
    {
      setChunk(id: string, chunk: unknown) {
        if (chunk === null) {
          flushRegistered.delete(id);
          return;
        }
        flushRegistered.add(id);
        if (reenterFlush) {
          reenterFlush = false;
          flushHighlights.apply(['a']);
        }
      },
      setOverlay(
        id: string,
        overlay: { readonly polylines?: readonly { readonly segments: Float64Array }[] } | null,
      ) {
        expect(flushRegistered.has(id)).toBe(true);
        for (const line of overlay?.polylines ?? []) {
          expect(line.segments.length).toBeGreaterThan(0);
        }
      },
    },
    flushSnap,
    world,
    'fl:',
    {},
    false,
  );
  flushCtrl.select('a');
  flushHighlights.sync(flushCtrl.getHighlights());
  expect(reenterFlush).toBe(false);
  expect(flushRegistered.size).toBe(0);
  flushHighlights.dispose();

  // 7. Failed upload on a new revision===0 page releases dropped GPU pages in Phase 1, evicts incomplete entries, and recovers on retry.
  const failSnap = packScene(layout);
  const failCtrl = createInteractionController({ snapshot: failSnap });
  const failRegistered = new Set<string>();
  let failNextCreate = false;
  const failBackend = {
    setChunk(id: string, chunk: unknown) {
      if (chunk === null) {
        failRegistered.delete(id);
        return;
      }
      if (failNextCreate) {
        failNextCreate = false;
        throw new RangeError('Simulated chunk upload failure');
      }
      failRegistered.add(id);
    },
    setOverlay(id: string) {
      expect(failRegistered.has(id)).toBe(true);
    },
  };
  const failHighlights = createHighlights(failBackend, failSnap, world, 'fail:', {}, false);
  failCtrl.select('a');
  failHighlights.sync(failCtrl.getHighlights());
  const droppedSelectedIds = Array.from(failRegistered);
  expect(droppedSelectedIds.length).toBeGreaterThan(0);
  // Apply [hoveredB, 'a'] so hoveredB's new revision===0 pages precede 'a''s emptied pages in dirty.
  failCtrl.clearSelection();
  failCtrl.setHover('b');
  const [hoveredB] = failCtrl.getHighlights();
  expect(hoveredB?.id).toBe('b');
  failNextCreate = true;
  expect(() => failHighlights.apply([hoveredB!, 'a'])).toThrow('Simulated chunk upload failure');
  expect(failNextCreate).toBe(false);
  // Phase 1 must have released every dropped page before Phase 2 threw, and incomplete 'b' must be fully evicted.
  for (const droppedId of droppedSelectedIds) {
    expect(failRegistered.has(droppedId)).toBe(false);
  }
  expect(failRegistered.size).toBe(0);
  const emittedAfterUploadFail: string[] = [];
  failHighlights.appendChunks([0], 'isometric', 'full', emittedAfterUploadFail, 0);
  failHighlights.appendChunks(
    [0],
    'plan',
    'full',
    emittedAfterUploadFail,
    emittedAfterUploadFail.length,
  );
  expect(emittedAfterUploadFail).toHaveLength(0);
  // Retrying sync() after the transient failure must restore both plan and isometric contours cleanly.
  failHighlights.sync(failCtrl.getHighlights());
  const planAfterRetry: string[] = [];
  const isoAfterRetry: string[] = [];
  failHighlights.appendChunks([0], 'plan', 'full', planAfterRetry, 0);
  failHighlights.appendChunks([0], 'isometric', 'full', isoAfterRetry, 0);
  expect(planAfterRetry).toHaveLength(1);
  expect(isoAfterRetry).toHaveLength(1);
  expect(failRegistered.has(planAfterRetry[0]!)).toBe(true);
  expect(failRegistered.has(isoAfterRetry[0]!)).toBe(true);
  failHighlights.dispose();
  expect(failRegistered.size).toBe(0);

  // 8. LOD appendLod throws RangeError on detached entityIndex and recovers cleanly after creating/updating upload failures.
  const lodSnap = packScene(layout);
  const lodCtrl = createInteractionController({ snapshot: lodSnap });
  const lodRegistered = new Set<string>();
  let failLodCreate = true;
  let failLodUpdate = false;
  const lodBackend = {
    setChunk(id: string, chunk: unknown) {
      if (chunk === null) {
        lodRegistered.delete(id);
        return;
      }
      if (failLodCreate) {
        failLodCreate = false;
        throw new RangeError('Transient LOD create failure');
      }
      lodRegistered.add(id);
    },
    setOverlay(id: string) {
      expect(lodRegistered.has(id)).toBe(true);
      if (failLodUpdate) {
        failLodUpdate = false;
        throw new RangeError('Transient LOD overlay update failure');
      }
    },
  };
  const lodHighlights = createHighlights(lodBackend, lodSnap, world, 'lod:', {}, true);
  lodCtrl.select('a');
  lodHighlights.sync(lodCtrl.getHighlights());
  const lodView = {
    targets: {
      unsupported: false,
      slots: [1],
      visible: (id: string) => id === 'a',
      parent: () => -1,
    },
    detailAt: (rank: number) =>
      Number.isInteger(rank) && rank === 0 ? ('full' as const) : undefined,
    ownerAt: (rank: number) => (rank === 0 ? 0 : -1),
    level: Uint8Array.of(FULL),
  };
  // First appendLod fails on creating===true; incomplete entry is fully evicted so Frame 2 recovers cleanly.
  expect(() => lodHighlights.appendLod(lodView, 'plan', () => [], 'mandatory', [], 0)).toThrow(
    'Transient LOD create failure',
  );
  expect(lodRegistered.size).toBe(0);
  const planRecovered: string[] = [];
  lodHighlights.appendLod(lodView, 'plan', () => [], 'mandatory', planRecovered, 0);
  expect(planRecovered).toHaveLength(1);
  const isoRecovered: string[] = [];
  lodHighlights.appendLod(lodView, 'isometric', () => [], 'mandatory', isoRecovered, 0);
  expect(isoRecovered).toHaveLength(1);
  // Failing creating===false setOverlay during patch('a') evicts stale GPU page so next appendLod rebuilds cleanly.
  (lodSnap.nodes[0]!.attributes as { metric?: number }).metric = 1;
  failLodUpdate = true;
  expect(() => lodHighlights.patch('a', 'full')).toThrow('Transient LOD overlay update failure');
  expect(failLodUpdate).toBe(false);
  expect(lodRegistered.size).toBe(0);
  const isoAfterPatchFail: string[] = [];
  lodHighlights.appendLod(lodView, 'isometric', () => [], 'mandatory', isoAfterPatchFail, 0);
  expect(isoAfterPatchFail).toHaveLength(1);
  expect(lodRegistered.has(isoAfterPatchFail[0]!)).toBe(true);
  const lodNodeBuf = lodSnap.chunks[0]!.nodes.entityIndex.buffer;
  structuredClone(lodNodeBuf, { transfer: [lodNodeBuf] });
  expect(() => lodHighlights.appendLod(lodView, 'isometric', () => [], 'mandatory', [], 0)).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
  lodHighlights.dispose();
  expect(lodRegistered.size).toBe(0);

  // 9. Reentrant dispose() that throws during setChunk(creating) still releases the newly registered chunk.
  const dispSnap = packScene(layout);
  const dispCtrl = createInteractionController({ snapshot: dispSnap });
  const dispRegistered = new Set<string>();
  let triggerDisposeThrow = false;
  let throwOnNullOnce = false;
  const dispHighlights = createHighlights(
    {
      setChunk(id: string, chunk: unknown) {
        if (chunk === null) {
          dispRegistered.delete(id);
          if (throwOnNullOnce) {
            throwOnNullOnce = false;
            throw new Error('dispose teardown error');
          }
          return;
        }
        dispRegistered.add(id);
        if (triggerDisposeThrow) {
          triggerDisposeThrow = false;
          throwOnNullOnce = true;
          dispHighlights.dispose();
        }
      },
      setOverlay(id: string) {
        expect(dispRegistered.has(id)).toBe(true);
      },
    },
    dispSnap,
    world,
    'dt:',
    {},
    false,
  );
  dispCtrl.select('a');
  dispHighlights.sync(dispCtrl.getHighlights());
  dispCtrl.setHover('b');
  const hoveredForDispose = dispCtrl.getHighlights().find((t) => t.id === 'b')!;
  triggerDisposeThrow = true;
  expect(() => dispHighlights.apply([hoveredForDispose])).toThrow('dispose teardown error');
  expect(dispRegistered.size).toBe(0);

  // 10. Reentrant controller.setScene() inside hit getter during applyClickHit/applyHoverHit throws and never leaks stale IDs.
  const altLayout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'z', containerId: 'root', attributes: {} }],
    landmarks: [],
    edges: [],
  });
  for (const mode of ['click', 'hover'] as const) {
    const snap1 = packScene(layout);
    const snap2 = packScene(altLayout);
    const reCtrl = createInteractionController({ snapshot: snap1 });
    const nodeTarget = reCtrl.getTarget('a')!;
    if (nodeTarget.kind !== 'node') {
      throw new Error('Expected node target');
    }
    const evilHit = {
      storage: 'snapshot' as const,
      kind: 'node' as const,
      id: nodeTarget.id,
      geometryRevision: snap1.geometryRevision,
      address: nodeTarget.address,
      fragmentIndex: nodeTarget.fragmentIndex,
      fragmentId: nodeTarget.fragmentId,
      worldPoint: { u: 0, v: 0, z: 0 },
      get containerId() {
        reCtrl.setScene(snap2);
        return nodeTarget.containerId;
      },
    };
    if (mode === 'click') {
      expect(() => reCtrl.applyClickHit(evilHit)).toThrow('Scene changed during pick validation');
      expect(reCtrl.selection).toEqual([]);
    } else {
      expect(() => reCtrl.applyHoverHit(evilHit)).toThrow('Scene changed during pick validation');
      expect(reCtrl.hoveredId).toBeNull();
    }
  }

  // 11. ground.ts rejects detached fragment/origin buffers and scene.countVisible() rejects post-mount chunk detach.
  const groundDetachSnap = packScene(layout);
  const frag0 = groundDetachSnap.fragments[0]!;
  const origFragU = frag0.u;
  let fragUReads = 0;
  Object.defineProperty(frag0, 'u', {
    get() {
      if (++fragUReads === 2) {
        const buf = groundDetachSnap.chunks[0]!.origin.buffer;
        structuredClone(buf, { transfer: [buf] });
      }
      return origFragU;
    },
  });
  const groundBinding = prepareScene(groundDetachSnap, world, 'ground-origin-detach');
  expect(fragUReads).toBe(1);
  expect(frag0.u).toBe(origFragU);
  expect(groundBinding.snapshot.chunks[0]!.origin.byteLength).toBe(0);
  expect(() =>
    createGroundBuilder(world)({
      snapshot: groundBinding.snapshot,
      chunk: groundBinding.snapshot.chunks[0]!,
    }),
  ).toThrow(RangeError);
  const visSnap = packScene(layout);
  const visBinding = prepareScene(visSnap, world, 'vis-detach');
  const visCam = createViewportCamera({ widthCss: 800, heightCss: 600, mode: 'plan' });
  expect(visBinding.countVisible(visCam, [0], 0)).toBeGreaterThan(0);
  const visBuf = visSnap.chunks[0]!.nodes.entityIndex.buffer;
  structuredClone(visBuf, { transfer: [visBuf] });
  expect(() => visBinding.countVisible(visCam, [0], 0)).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );

  // 12. Transient debug-page upload failure evicts cleanly and recovers on retry in both Direct and LOD modes.
  for (const isLod of [false, true] as const) {
    const dbgSnap = packScene(layout);
    const dbgCtrl = createInteractionController({ snapshot: dbgSnap });
    const dbgRegistered = new Set<string>();
    let failDebugOnce = true;
    const dbgHighlights = createHighlights(
      {
        setChunk(id: string, chunk: unknown) {
          if (chunk === null) {
            dbgRegistered.delete(id);
            return;
          }
          if (failDebugOnce && id.endsWith(':1')) {
            failDebugOnce = false;
            throw new RangeError('Transient debug upload failure');
          }
          dbgRegistered.add(id);
        },
        setOverlay(id: string) {
          expect(dbgRegistered.has(id)).toBe(true);
        },
      },
      dbgSnap,
      world,
      isLod ? 'dbg-lod:' : 'dbg-dir:',
      { footprint: true },
      isLod,
    );
    dbgCtrl.select('a');
    if (isLod) {
      dbgHighlights.sync(dbgCtrl.getHighlights());
      expect(() =>
        dbgHighlights.appendLod(lodView, 'isometric', () => [], 'mandatory', [], 0),
      ).toThrow('Transient debug upload failure');
      expect(failDebugOnce).toBe(false);
      expect(dbgRegistered.size).toBe(0);
      const mandRecovered: string[] = [];
      const dbgRecovered: string[] = [];
      dbgHighlights.appendLod(lodView, 'isometric', () => [], 'mandatory', mandRecovered, 0);
      dbgHighlights.appendLod(lodView, 'isometric', () => [], 'debug', dbgRecovered, 0);
      expect(mandRecovered).toHaveLength(1);
      expect(dbgRecovered).toHaveLength(1);
    } else {
      expect(() => dbgHighlights.sync(dbgCtrl.getHighlights())).toThrow(
        'Transient debug upload failure',
      );
      expect(failDebugOnce).toBe(false);
      expect(dbgRegistered.size).toBe(0);
      dbgHighlights.sync(dbgCtrl.getHighlights());
      const isoRecoveredDbg: string[] = [];
      dbgHighlights.appendChunks([0], 'isometric', 'full', isoRecoveredDbg, 0);
      expect(isoRecoveredDbg).toHaveLength(2);
    }
    dbgHighlights.dispose();
    expect(dbgRegistered.size).toBe(0);
  }

  // 13. assertAttached rejects detached ground geometry buffers on controller.setScene(sameSnap),
  // and prepareScene uses validated.chunkBounds instead of re-reading chunk.bounds in orderedPlanChunks.
  const groundCtrlSnap = packScene(layout);
  const groundCtrl = createInteractionController({ snapshot: groundCtrlSnap });
  const groundBuf = groundCtrlSnap.chunks[0]!.ground.fragmentIndex.buffer;
  structuredClone(groundBuf, { transfer: [groundBuf] });
  expect(() => groundCtrl.setScene(groundCtrlSnap)).toThrow(
    new RangeError('Interaction snapshot has detached geometry'),
  );

  const wideLayout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 120 }, (_, i) => ({
      id: `n${i}`,
      containerId: 'root',
      attributes: {},
    })),
    landmarks: [],
    edges: [],
  });
  const planOrderSnap = packScene(wideLayout);
  const poChunk0 = planOrderSnap.chunks[0]!;
  // Swap two rows in chunk 0 so orderedPlanChunks enters the unordered sweep path.
  const swapRow01 = (arr: Uint32Array | Float32Array | Float64Array) => {
    const t = arr[0]!;
    arr[0] = arr[1]!;
    arr[1] = t;
  };
  swapRow01(poChunk0.nodes.entityIndex);
  swapRow01(poChunk0.nodes.fragmentIndex);
  swapRow01(poChunk0.nodes.u);
  swapRow01(poChunk0.nodes.v);
  swapRow01(poChunk0.nodes.baseZ);
  swapRow01(poChunk0.nodes.heightEnvelope);
  swapRow01(poChunk0.nodes.spanU);
  swapRow01(poChunk0.nodes.spanV);
  const poChunk1 = planOrderSnap.chunks[1]!;
  const origPoBounds = poChunk1.bounds;
  let poBoundsReads = 0;
  Object.defineProperty(poChunk1, 'bounds', {
    get() {
      poBoundsReads++;
      return origPoBounds;
    },
  });
  prepareScene(planOrderSnap, world, 'plan-order-captured-bounds');
  // validateSceneSnapshot reads chunk1.bounds once; orderedPlanChunks and prepareInstances read it 0 times.
  expect(poBoundsReads).toBe(1);

  // 14. Captured chunk views prevent live getter re-reads across targetFor, highlightFor, endpointBounds, and countVisible.
  const capSnap = packScene(layout);
  const capBinding = prepareScene(capSnap, world, 'captured-views', {
    routing: true,
  });
  const capCtrl = createInteractionController({ snapshot: capSnap });
  const capChunk = capSnap.chunks[0]!;
  const capOrigin = capChunk.origin;
  const capNodes = capChunk.nodes;
  const capLandmarks = capChunk.landmarks;
  let liveChunkReads = 0;
  for (const key of ['origin', 'nodes', 'landmarks'] as const) {
    Object.defineProperty(capChunk, key, {
      get() {
        liveChunkReads++;
        return null;
      },
      configurable: true,
    });
  }
  expect(capCtrl.getTarget('a')?.bounds.maxHeightZ).toBeGreaterThan(0);
  expect(capCtrl.getTarget('c')?.kind).toBe('landmark');
  capCtrl.select('a');
  expect(capCtrl.getHighlights()).toHaveLength(1);
  const capReq = prepareHighlight(
    capBinding.routing!,
    buildTargetIndex(capSnap, capBinding.targets),
    'a-b',
    Infinity,
  );
  expect(capReq.edgeId).toBe('a-b');
  const capCamera = createViewportCamera({ mode: 'isometric', widthCss: 400, heightCss: 300 });
  expect(capBinding.countVisible(capCamera, [0], 0)).toBeGreaterThanOrEqual(0);
  expect(liveChunkReads).toBe(0);
  // Real buffer detachment still rejects deterministically with RangeError.
  const capNodeBuf = capNodes.heightEnvelope.buffer;
  structuredClone(capNodeBuf, { transfer: [capNodeBuf] });
  expect(() =>
    prepareHighlight(
      capBinding.routing!,
      buildTargetIndex(capSnap, capBinding.targets),
      'a-b',
      Infinity,
    ),
  ).toThrow(RangeError);
  expect(() => capBinding.countVisible(capCamera, [0], 0)).toThrow(RangeError);
  expect(liveChunkReads).toBe(0);
  Object.defineProperty(capChunk, 'origin', { value: capOrigin, configurable: true });
  Object.defineProperty(capChunk, 'nodes', { value: capNodes, configurable: true });
  Object.defineProperty(capChunk, 'landmarks', { value: capLandmarks, configurable: true });

  // 15. chunk.bounds (direct + LOD prepareScene) and fragment.bounds (buildSummaries) are each read once.
  for (const lod of [undefined, { maxInstances: 100 }] as const) {
    const cbSnap = packScene(layout);
    const cbChunk = cbSnap.chunks[0]!;
    const cbOrigBounds = cbChunk.bounds;
    let cbReads = 0;
    Object.defineProperty(cbChunk, 'bounds', {
      get() {
        return ++cbReads === 1 ? cbOrigBounds : null;
      },
    });
    expect(() =>
      prepareScene(cbSnap, world, lod ? 'cb-lod' : 'cb-direct', lod ? { lod } : {}),
    ).not.toThrow();
    expect(cbReads).toBe(1);
  }
  const fbSnap = packScene(layout);
  const fbCounts = fbSnap.fragments.map(() => 0);
  for (let i = 0; i < fbSnap.fragments.length; i++) {
    const frag = fbSnap.fragments[i]!;
    const orig = frag.bounds;
    Object.defineProperty(frag, 'bounds', {
      get() {
        return ++fbCounts[i]! === 1 ? orig : null;
      },
    });
  }
  const prepared = prepareScene(fbSnap, world, 'fragment-bounds', {
    lod: { maxInstances: 100 },
  });
  expect(fbCounts.every((c) => c === 1)).toBe(true);
  for (const region of prepared.overview!.model.regions) {
    expect(region.fragment).toBe(prepared.snapshot.fragments[region.fragmentIndex]);
  }

  // 16. orderedPlanChunks overhang scan rejects detached column buffers with RangeError (never NaN/TypeError).
  const ohSnap = packScene(wideLayout);
  const ohChunk0 = ohSnap.chunks[0]!;
  swapRow01(ohChunk0.nodes.entityIndex);
  swapRow01(ohChunk0.nodes.fragmentIndex);
  swapRow01(ohChunk0.nodes.u);
  swapRow01(ohChunk0.nodes.v);
  swapRow01(ohChunk0.nodes.baseZ);
  swapRow01(ohChunk0.nodes.heightEnvelope);
  swapRow01(ohChunk0.nodes.spanU);
  swapRow01(ohChunk0.nodes.spanV);
  const ohOrigCellU = ohChunk0.cellU;
  const ohSeparateU = new Float32Array(ohChunk0.nodes.u);
  const ohWrapped0 = {
    ...ohChunk0,
    nodes: { ...ohChunk0.nodes, u: ohSeparateU },
    get cellU() {
      const buf = ohSeparateU.buffer;
      if (buf.byteLength > 0) {
        structuredClone(buf, { transfer: [buf] });
      }
      return ohOrigCellU;
    },
  };
  const ohDetachedSnap: SceneSnapshot = {
    ...ohSnap,
    chunks: [ohWrapped0, ...ohSnap.chunks.slice(1)],
  };
  const ohIndex = buildSpatialIndex(ohSnap);
  expect(() => orderedPlanChunks(ohDetachedSnap, ohIndex)).toThrow(
    new RangeError('Invalid or detached snapshot chunk'),
  );
});

it('validates own rows and reports invalid layout data consistently', () => {
  const snapshot = packScene(layout);
  function inherited<T>(rows: readonly T[]) {
    const copy = rows.slice();
    Reflect.deleteProperty(copy, 0);
    Object.setPrototypeOf(copy, rows);
    return copy;
  }
  expect(() => buildSpatialIndex({ ...snapshot, nodes: inherited(snapshot.nodes) })).toThrow(
    RangeError,
  );
  expect(() => openSnapshot({ ...snapshot, nodes: inherited(snapshot.nodes) })).toThrow(RangeError);
  const links = layout.portalLinks.map((link) => ({ ...link, points: inherited(link.points) }));
  expect(links.some((link) => link.points.length > 0)).toBe(true);
  for (const invalid of [
    { ...layout, portalLinks: links },
    { ...layout, scene: { ...scene, nodes: inherited(scene.nodes) } },
    { ...layout, leaves: inherited(layout.leaves) },
    { ...layout, portalLinks: inherited(layout.portalLinks) },
  ]) {
    expect(() => createEdgeRouter(invalid)).toThrow(RangeError);
    expect(() => packScene(invalid)).toThrow(RangeError);
  }
  const bad = structuredClone(layout);
  Object.assign(bad.scene.nodes[0]!.ports![0]!, { u: 1 });
  expect(() => createEdgeRouter(bad)).toThrow(RangeError);
  expect(() => packScene(bad)).toThrow(RangeError);
  Object.assign(snapshot.nodes[0]!.ports[0]!, { u: 1 });
  expect(() => prepareScene(snapshot, world, 'invalid', { routing: true })).toThrow(RangeError);
});

it('does not redirect a patch or overwrite a nested edit during copy-on-write', () => {
  for (const mode of ['standalone', 'direct', 'lod']) {
    const snapshot = packScene(layout);
    const chunk = snapshot.chunks[0]!;
    const ids = chunk.nodes.entityIndex;
    let swapped = false;
    Object.defineProperty(chunk.nodes, 'entityIndex', {
      get() {
        return swapped ? Uint32Array.of(1, 0) : ids;
      },
    });
    const handle = mode === 'standalone' ? openSnapshot(snapshot) : null;
    const binding = handle
      ? null
      : prepareScene(snapshot, world, 'patch', {
          routing: true,
          ...(mode === 'lod' && { lod: { maxInstances: 100 } }),
        });
    swapped = true;
    const patch = () =>
      handle
        ? handle.patchAttribute('a', 'tag', 1)
        : binding!.patch({ patchInstances() {} }, 'a', 'tag', 1);
    expect(patch).toThrow(RangeError);
    expect(snapshot.nodes.map((n) => n.attributes.tag)).toEqual([undefined, undefined]);
    expect(chunk.attributeRevision).toBe(0);
  }
  for (const field of ['origin', 'attributes']) {
    const snapshot = packScene(layout);
    const chunk = snapshot.chunks[0]!;
    const handle = openSnapshot(snapshot);
    let nested = false;
    const initial = field === 'origin' ? chunk.origin : chunk.geometryRevision;
    Object.defineProperty(field === 'attributes' ? snapshot.nodes[0]!.attributes : chunk, field, {
      enumerable: true,
      get() {
        if (!nested) {
          nested = true;
          expect(handle.patchAttribute('a', 'inner', 42)?.attributeRevision).toBe(1);
        }
        return initial;
      },
    });
    expect(() => handle.patchAttribute('a', 'outer', 99)).toThrow(/changed during attribute patch/);
    expect(snapshot.nodes[0]!.attributes.inner).toBe(42);
    expect(snapshot.nodes[0]!.attributes.outer).toBeUndefined();
    expect(chunk.attributeRevision).toBe(1);
  }
});

it('prepares rows, contacts and detail from one set of validated geometry views', () => {
  for (const lod of [undefined, { maxInstances: 100 }]) {
    const snapshot = packScene(layout);
    function once<T extends object, K extends keyof T>(target: T, key: K) {
      const value = target[key];
      let reads = 0;
      Object.defineProperty(target, key, {
        get() {
          if (++reads > 1) {
            throw new Error('Second read of ' + String(key));
          }
          return value;
        },
      });
    }
    const chunk = snapshot.chunks[0]!;
    const columns = chunk.nodes;
    const port = snapshot.nodes[0]!.ports[0]!;
    const u = columns.u;
    once(port, 'v');
    once(columns, 'u');
    once(snapshot.fragments[0]!, 'u');
    for (const key of [
      'origin',
      'nodes',
      'landmarks',
      'cellU',
      'cellV',
      'ground',
      'bounds',
    ] as const) {
      once(chunk, key);
    }
    once(snapshot, 'chunks');
    once(snapshot, 'origin');
    const binding = prepareScene(snapshot, world, 'captured', {
      routing: true,
      ...(lod && { lod }),
    });
    const index = buildTargetIndex(binding.snapshot, binding.targets);
    const req = prepareHighlight(binding.routing!, index, 'a-b', 100);
    expect(req.cost).toBeGreaterThan(0);
    expect(binding.snapshot.chunks[0]!.nodes).toBe(binding.targets.chunkNodes[0]);
    expect(binding.snapshot.nodes[0]!.ports[0]!.v).toBe(0);
    expect(binding.snapshot.chunks[0]!.nodes.u).toBe(u);
  }
});

it('checks structural layouts, input IDs and accent iterators consistently', () => {
  class LayoutView {
    get scene() {
      return scene;
    }
    get leaves() {
      return layout.leaves;
    }
    get branches() {
      return layout.branches;
    }
    get portalLinks() {
      return layout.portalLinks;
    }
  }
  const view = Object.freeze(new LayoutView());
  expect(createEdgeRouter(view).route('a-b').status).toBe('routed');
  expect(packScene(view).leaves).toEqual(layout.leaves);
  for (const field of ['node', 'entityId', 'fragmentId', 'parentId', 'spanU', 'spanV']) {
    const candidate = structuredClone(layout);
    const invalid = { toString: 'x' };
    if (field === 'parentId') {
      Object.assign(candidate.scene.containers[0]!, { parentId: invalid });
    } else if (field === 'spanU' || field === 'spanV') {
      Object.assign(candidate.scene.fragments[0]!, {
        [field]: Symbol(),
        ports: scene.nodes[0]!.ports,
      });
    } else if (field === 'node') {
      Object.assign(candidate.scene.nodes[0]!, { id: invalid });
    } else {
      Object.assign(candidate.scene.placements[0]!, { [field]: invalid });
    }
    expect(() => createEdgeRouter(candidate)).toThrow(RangeError);
    expect(() => packScene(candidate)).toThrow(RangeError);
  }
  const accents = new Map([['root', '#00ff00']]);
  let reads = 0;
  Object.defineProperty(accents, Symbol.iterator, {
    get() {
      if (++reads > 1) {
        throw new Error('Second iterator read');
      }
      return accents.entries.bind(accents);
    },
  });
  const result = prepareScene(packScene(layout), world, 'accents', { containerAccents: accents });
  expect(result.accents.get('root')).toBe('#00ff00');
  expect(reads).toBe(1);
});

it('binds attribute edits to the installed record and chunk, and publishes without calling a setter', () => {
  for (const mode of ['standalone', 'direct', 'lod']) {
    const snapshot = packScene(layout);
    const chunk = snapshot.chunks[0]!;
    const record = snapshot.nodes[0]!;
    const original = record.attributes;
    const copies = structuredClone(snapshot);
    let nested = 0;
    Object.defineProperty(record, 'attributes', {
      get: () => original,
      set() {
        nested++;
        if (nested === 1) {
          patch('inner');
        }
      },
    });
    let installed = false;
    const source = {
      ...snapshot,
      get nodes() {
        return installed ? copies.nodes : snapshot.nodes;
      },
      get chunks() {
        return installed ? copies.chunks : snapshot.chunks;
      },
    };
    const handle = mode === 'standalone' ? openSnapshot(source) : null;
    const binding = handle
      ? null
      : prepareScene(source, world, 'patch', {
          routing: true,
          ...(mode === 'lod' && { lod: { maxInstances: 100 } }),
        });
    function patch(key: string) {
      return handle
        ? handle.patchAttribute('a', key, 1)
        : binding!.patch({ patchInstances() {} }, 'a', key, 1).patch;
    }
    installed = true;
    expect(patch('outer')?.attributeRevision).toBe(1);
    expect(patch('tag')?.attributeRevision).toBe(2);
    expect(chunk.attributeRevision).toBe(2);
    expect(record.attributes).toEqual({ outer: 1, tag: 1 });
    expect(nested).toBe(0);
    expect(copies.chunks[0]!.attributeRevision).toBe(0);
    expect(copies.nodes[0]!.attributes).toEqual({});
    if (binding) {
      expect(binding.snapshot.nodes[0]!.attributes).toBe(record.attributes);
    }
  }
});

it('rejects a candidate edited after resolving its first object', () => {
  for (const lod of [undefined, { maxInstances: 100 }]) {
    const snapshot = packScene(layout);
    const editor = openSnapshot(snapshot);
    const b = snapshot.nodes[1]!;
    const { attributes } = b;
    let reads = 0;
    Object.defineProperty(b, 'attributes', {
      get() {
        if (++reads === 2) {
          editor.patchAttribute('a', 'metric', 1);
        }
        return attributes;
      },
    });
    expect(() =>
      prepareScene(snapshot, world, 'candidate', { routing: true, ...(lod && { lod }) }),
    ).toThrow(/Scene changed during preparation/);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(snapshot.chunks[0]!.attributeRevision).toBe(1);
  }
});

it('checks route IDs and coordinates before formatting or adding port offsets', () => {
  const routed = createEdgeRouter(layout).route('a-b');
  if (routed.status !== 'routed') {
    throw new Error('Expected a routed edge');
  }
  const placed = { ...scene, routes: [routed.route] };
  expect(() => packScene(placed)).not.toThrow();
  for (const field of ['edgeId', 'u', 'v', 'port']) {
    const candidate = structuredClone(placed);
    if (field === 'edgeId') {
      Object.assign(candidate.routes[0]!, { edgeId: { toString: 'x' } });
    } else if (field === 'port') {
      Object.assign(candidate.nodes[0]!.ports![0]!, { u: 1n });
    } else {
      Object.assign(
        candidate.placements.find((p) => p.entityId === 'a')!,
        { [field]: Symbol() },
      );
    }
    expect(() => packScene(candidate)).toThrow(RangeError);
  }
});

it('requires a data property for chunk revisions without executing a late getter', () => {
  const snapshot = packScene(
    layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'n0', containerId: 'root' }],
        edges: [],
        landmarks: [],
      },
      { minFreeSlots: 80 },
    ),
  );
  expect(snapshot.chunks.length).toBeGreaterThan(1);
  const editor = openSnapshot(snapshot);
  let reads = 0;
  Object.defineProperty(snapshot.chunks.at(-1)!, 'attributeRevision', {
    get() {
      if (++reads === 2) {
        editor.patchAttribute('n0', 'metric', 1);
      }
      return 0;
    },
  });
  Object.defineProperty(snapshot.chunks[0]!, 'geometryRevision', {
    get() {
      reads++;
      return snapshot.geometryRevision;
    },
    configurable: true,
  });
  expect(() => editor.patchAttribute('n0', 'metric', 1)).toThrow(/data property/);
  expect(() => openSnapshot(snapshot)).toThrow(/data property/);
  Object.defineProperty(snapshot.chunks[0]!, 'geometryRevision', {
    value: snapshot.geometryRevision,
  });
  expect(() => openSnapshot(snapshot)).toThrow(/attributeRevision/);
  for (const lod of [undefined, { maxInstances: 100 }]) {
    expect(() =>
      prepareScene(snapshot, world, 'revision', { routing: true, ...(lod && { lod }) }),
    ).toThrow(/attributeRevision/);
  }
  expect(reads).toBe(0);
});

it('checks routing cell ownership even when world positions match', () => {
  const snapshot = packScene(
    layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'a', containerId: 'root' }],
        landmarks: [{ id: 'b', containerId: 'root', kind: 'marker', footprint: [1, 1] }],
        edges: [edge],
      },
      { minFreeSlots: 100 },
    ),
  );
  const first = snapshot.chunks[0]!;
  for (const lod of [undefined, { maxInstances: 100 }]) {
    const prepare = (chunks: SceneSnapshot['chunks']) =>
      prepareScene({ ...snapshot, chunks }, world, 'ownership', {
        routing: true,
        ...(lod && { lod }),
      });
    expect(prepare(snapshot.chunks).routing).toBeDefined();
    for (const table of ['nodes', 'landmarks'] as const) {
      for (const axis of ['u', 'v'] as const) {
        const neighbor = snapshot.chunks[axis === 'u' ? 2 : 1]!;
        const rows = structuredClone(first[table]);
        rows[axis][0] = rows[axis][0]! - 16;
        const moved = snapshot.chunks.map((chunk) => {
          if (chunk === first) {
            return { ...first, [table]: neighbor[table] };
          }
          if (chunk === neighbor) {
            return {
              ...neighbor,
              [table]: rows,
              bounds: { ...neighbor.bounds, minU: 0, minV: 0, maxHeightZ: 1 },
            };
          }
          return chunk;
        });
        expect(() => prepare(moved)).toThrow(/routing object cell/);
      }
    }
    const empty = snapshot.chunks.at(-1)!;
    const ground = {
      fragmentIndex: new Uint32Array(),
      minU: new Float32Array(),
      minV: new Float32Array(),
      maxU: new Float32Array(),
      maxV: new Float32Array(),
    };
    const separate = { ...first, cellU: -1, ground };
    const rest = [
      { ...first, nodes: empty.nodes, landmarks: empty.landmarks },
      ...snapshot.chunks.slice(1),
    ];
    expect(() => prepare([separate, ...rest])).toThrow(/routing chunk address/);
  }
});

it('indexes the same captured ports on installation and when enabling routing later', () => {
  const snapshot = packScene(layout);
  const port = snapshot.nodes[0]!.ports[0]!;
  const fragments = snapshot.fragments;
  Object.assign(fragments[0]!, { ports: [port] });
  Object.assign(snapshot.landmarks[0]!, { ports: [port] });
  for (const lod of [undefined, { maxInstances: 100 }]) {
    const options = { routing: true, ...(lod && { lod }) };
    const installed = prepareScene(snapshot, world, 'ports', options);
    const plain = prepareScene(snapshot, world, 'plain', lod ? { lod } : {});
    const enabled = prepareExplicit(snapshot, world, 'enabled', readSceneOptions(options), plain);
    for (const binding of [installed, enabled]) {
      const { nodes, landmarks, fragments } = binding.snapshot;
      for (const [id, ports] of [
        [nodes[0]!.id, nodes[0]!.ports],
        [landmarks[0]!.id, landmarks[0]!.ports],
        [fragments[0]!.logicalContainerId, fragments[0]!.ports!],
      ] as const) {
        const owner = binding.routing!.ends.get(id)!;
        expect(owner.ports!.get(port.id)).toBe(ports[0]);
        expect(ports[0]).not.toBe(port);
      }
    }
  }
  Object.assign(snapshot.nodes[0]!, { ports: [port, port] });
  expect(() => prepareScene(snapshot, world, 'duplicate', { routing: true })).toThrow(
    /Duplicate port/,
  );
});
