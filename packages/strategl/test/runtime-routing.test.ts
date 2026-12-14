import { expect, it } from 'vitest';
import { compileWorldPack, createViewportCamera, Prisms } from '../src/index.js';
import {
  buildFlatScene,
  buildSpatialIndex,
  getTransferList,
  layoutGraph,
  openSnapshot,
  packScene,
  type EdgeRoute,
  type GraphLayout,
  type PackOptions,
  type SceneSnapshot,
} from '../src/layout.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
  routeSections,
} from '../src/runtime/ground.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { prepareHighlight } from '../src/runtime/routing.js';
import { prepareScene } from '../src/runtime/scene.js';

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
  const clean = packScene({ scene: poisonedScene, leaves: layout.leaves });
  expect(clean.corridorIds).toEqual([]);
  expect(clean.corridorSpans.startU).toHaveLength(0);
  expect(prepareScene(clean, world, 'toctou-free', { routing: true }).routing).toBeDefined();

  // Schema v4 validates snapshot.leaves even when routing is disabled.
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
  for (const chunk of control.chunks) {
    Object.defineProperty(chunk.nodes.entityIndex, 'length', { value: 0 });
    Object.defineProperty(chunk.landmarks.entityIndex, 'length', { value: 0 });
  }
  const bound = prepareScene(control, world, 'test', { routing: true, lod: { maxInstances: 200 } });
  expect(bound.bounds).toEqual(baselineBounds);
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
            build(packed, chunk).polylines!.find((line) => line.color === 'contact')!.segments,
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
