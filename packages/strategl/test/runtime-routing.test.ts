import { expect, it } from 'vitest';
import { compileWorldPack, Prisms } from '../src/index.js';
import {
  layoutGraph,
  packScene,
  type EdgeRoute,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
  routeSections,
} from '../src/runtime/ground.js';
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

it('binds only the physical layout that produced the snapshot, ignoring scalar changes', () => {
  const bind = (s: SceneSnapshot) => prepareScene(s, world, 'test', undefined, undefined, layout);
  const a = scene.nodes[0]!;
  const b = scene.nodes[1]!;
  const p = a.ports![0]!;
  const ab = scene.edges[0]!;
  const accepted = packScene({
    ...scene,
    nodes: [{ ...a, attributes: { value: 1 } }, b],
    edges: [{ ...ab, weight: 0 }, scene.edges[1]!],
  });
  expect(bind(accepted).routing).toBeDefined();
  const reject = (patch: Partial<PlacedScene>) =>
    expect(() => bind(packScene({ ...scene, ...patch }))).toThrow(/Routing layout/);
  reject({ origin: { u: -3, v: 1 } });
  reject({ nodes: [{ ...a, ports: [{ ...p, side: 'vMin' }] }, b] });
  reject({ nodes: [{ ...a, ports: [{ ...p, z: 0 }] }, b] });
  reject({ nodes: [a, { ...b, footprint: [2, 1] }] });
  reject({ landmarks: [{ ...scene.landmarks[0]!, kind: 'other' }] });
  reject({ edges: [{ ...ab, source: ab.target, target: ab.source }, scene.edges[1]!] });
  reject({ edges: [{ ...ab, directed: false }, scene.edges[1]!] });
  reject({ edges: [edge, scene.edges[1]!] });
  reject({
    corridors: [
      {
        id: 'k',
        points: [
          { u: 0, v: 0 },
          { u: 0, v: 1 },
        ],
      },
    ],
  });
  reject({
    routes: [
      {
        edgeId: 'other',
        points: [
          { u: 0, v: 0 },
          { u: 0, v: 1 },
        ],
      },
    ],
  });
  for (const delta of [{ baseZ: 1 }, { heightEnvelope: 3 }, { u: 1 }]) {
    reject({
      placements: scene.placements.map((row) =>
        row.entityId === 'a' ? { ...row, ...delta } : row,
      ),
    });
  }
  expect(() => bind({ ...accepted, edges: [ab, ab] })).toThrow(/Routing layout/);
  expect(() =>
    bind({ ...accepted, containers: accepted.containers.map((c) => ({ ...c, parentId: null })) }),
  ).toThrow();
});

it('checks physical rows and static paths even with shadowed iterators and lengths', () => {
  const bind = (s: SceneSnapshot) => prepareScene(s, world, 'test', undefined, undefined, layout);
  const reversed = packScene({
    ...scene,
    edges: scene.edges.map((e) => ({ ...e, directed: false })),
  });
  const shifted = () =>
    packScene({
      ...scene,
      placements: scene.placements.map((row) => ({ ...row, u: row.u + 1 })),
    });
  const hidden = shifted();
  const skipped = shifted();
  Object.defineProperty(skipped.chunks, 'map', { value: () => [] });
  const control = packScene(scene);
  const bounds = bind(control).bounds;
  Object.defineProperty(control.chunks, Symbol.iterator, { value: () => [].values() });
  expect(bind(control).bounds).toEqual(bounds);
  const truncated = packScene(scene);
  const path = packScene({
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
  });
  Object.defineProperty(reversed.edges, Symbol.iterator, { value: () => [].values() });
  Object.defineProperty(hidden.chunks, Symbol.iterator, { value: () => [].values() });
  for (const chunk of truncated.chunks) {
    Object.defineProperty(chunk.nodes.entityIndex, 'length', { value: 0 });
    Object.defineProperty(chunk.landmarks.entityIndex, 'length', { value: 0 });
  }
  Object.defineProperty(path.edgeSpans.startU, 'length', { value: 0 });
  for (const invalid of [reversed, hidden, skipped, truncated, path]) {
    expect(() => bind(invalid)).toThrow(/Routing layout/);
  }
});

it('rejects fragment bounds that exclude the routed primary', () => {
  const snapshot = packScene(scene);
  for (const patch of [{ minU: scene.fragments[1]!.u + 1 }, { minZ: 1 }, { maxHeightZ: 1 }]) {
    const fragments = snapshot.fragments.map((f) =>
      f.logicalContainerId === 'child' ? { ...f, bounds: { ...f.bounds, ...patch } } : f,
    );
    expect(() =>
      prepareScene({ ...snapshot, fragments }, world, 'test', undefined, undefined, layout),
    ).toThrow(/Routing layout/);
  }
});

it('matches routes against the rows actually submitted after reading edge metadata', () => {
  const grid = layoutGraph({
    containers: [{ id: 'r', parentId: null }],
    nodes: ['a', 'b', 'c'].map((id) => ({ id, containerId: 'r' })),
    landmarks: [],
    edges: [edge],
  });
  for (const lod of [undefined, { maxInstances: 100 }]) {
    const snapshot = packScene(grid.scene);
    const first = snapshot.edges[0]!;
    const source = first.source;
    const ids = snapshot.chunks[0]!.nodes.entityIndex;
    Object.defineProperty(first, 'source', {
      get() {
        ids[0] = 2;
        ids[2] = 0;
        return source;
      },
    });
    expect(() => prepareScene(snapshot, world, 'test', undefined, lod, grid)).toThrow(
      /Routing layout/,
    );
  }
});

it('uses indexed port positions for both routing and the contact rings', () => {
  const snapshot = packScene(scene);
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
    value: () => [{ ...ports[0]!, u: 1, side: 'uMax' }].values(),
  });
  expect(prepareScene(snapshot, world, 'test', undefined, undefined, layout).routing).toBeDefined();
  expect(draw()).toEqual(baseline);
});

it('validates candidate buffers after reading routing metadata from the snapshot', () => {
  const snapshot = packScene(scene);
  const first = snapshot.edges[0]!;
  const source = first.source;
  Object.defineProperty(first, 'source', {
    get() {
      const buffer = snapshot.edgeSpans.offsets.buffer;
      structuredClone(buffer, { transfer: [buffer] });
      return source;
    },
  });
  expect(() => prepareScene(snapshot, world, 'test', undefined, undefined, layout)).toThrow(
    RangeError,
  );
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
