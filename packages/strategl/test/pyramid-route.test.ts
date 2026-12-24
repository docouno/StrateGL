import { expect, it, vi } from 'vitest';
import { compileWorldPack, createViewportCamera, Prisms } from '../src/index.js';
import {
  buildLayoutPyramid,
  createEdgeRouter,
  layoutGraph,
  openPyramidPart,
  type EdgeEnd,
  type LayoutGraph,
  type LayoutOptions,
  type Port,
  type PyramidEdge,
  type PyramidEntry,
} from '../src/layout.js';
import { buildPyramidTargetIndex } from '../src/interaction/target-index.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { physicalRegion } from '../src/runtime/pyramid-region.js';
import { PyramidResidency } from '../src/runtime/pyramid-residency.js';
import { PyramidTrace } from '../src/runtime/pyramid-route.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { preparePyramidHighlight } from '../src/runtime/routing.js';
import { preparePyramidScene } from '../src/runtime/scene.js';
import { visibleGround } from '../src/runtime/visibility.js';
import { nested } from './nested-fixture.js';
import { checkGeometry, metrics } from './route-oracle.js';
import { broad, summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const world = compileWorldPack(Prisms);

function fixture(graph: LayoutGraph, layout: LayoutOptions = {}, skip?: string, only?: string[]) {
  const buffers = new Map<number, ArrayBuffer>();
  const locations = new Map<string, number>();
  const ref = buildLayoutPyramid(
    graph,
    { limits, version, layout, onLocation: (id, terminal) => locations.set(id, terminal) },
    ({ partId }, buffer) => buffers.set(partId, buffer),
  );
  const root = openPyramidPart(buffers.get(0)!, { kind: 'root', ref }, limits);
  const store = new PyramidResidency(root);
  function insert(entry: PyramidEntry) {
    const part = openPyramidPart(
      buffers.get(entry.ref.partId)!.slice(0),
      { kind: 'child', entry },
      limits,
    );
    store.insert(part);
  }
  function load(ids?: string[]) {
    for (const entry of store.entries.values()) {
      if (
        !store.parts.has(entry.ref.partId) &&
        entry.summary.id !== skip &&
        (!ids ||
          ids.some(
            (id) =>
              entry.firstTerminal <= locations.get(id)! && locations.get(id)! < entry.endTerminal,
          ))
      ) {
        insert(entry);
      }
    }
  }
  load(only);
  const scene = preparePyramidScene(root, world, 'test', { maxInstances: 32_000 });
  const trace = new PyramidTrace(store, root);
  const end = (entityId: string, portId?: string) => ({
    entityId,
    terminal: locations.get(entityId)!,
    ...(portId && { portId }),
  });
  const edge = (from: string, to: string): PyramidEdge => ({
    id: from + '-' + to,
    source: end(from),
    target: end(to),
    directed: false,
  });
  const camera = createViewportCamera({ mode: 'plan', widthCss: 900, heightCss: 700 });
  camera.fitBounds(root.summary.bounds, { durationMs: 0 });
  function frame(closed: readonly number[] = [], detail = FULL) {
    const { snapshot, overview } = scene.stage(store.parts);
    const { regions } = snapshot.model;
    const level = new Uint8Array(regions.length);
    const active: number[] = [];
    for (const [i, region] of regions.entries()) {
      if (region.parent >= 0 && level[region.parent] !== OPEN) {
        continue;
      }
      level[i] =
        region.unloaded || closed.includes(region.partId!) || !region.count
          ? SUMMARY
          : region.children.length
            ? OPEN
            : detail;
      active.push(i);
    }
    const view = createRegionView(buildPyramidTargetIndex(snapshot), overview).prepare(camera, {
      active,
      level,
      requiredInstances: null,
    });
    return {
      snapshot,
      view,
      show(row: PyramidEdge) {
        trace.select(row);
        const status = trace.resolve(snapshot, view, camera);
        return {
          status,
          points: status === 'portal' || status === 'shown' ? trace.route()?.points : undefined,
        };
      },
    };
  }
  const entry = (id: string) =>
    [...store.entries.values()].find((e) => e.summary.kind === 'primary' && e.summary.id === id)!;
  return { root, store, insert, entry, frame, trace, camera, edge, end, load };
}

function doors(): LayoutGraph {
  const graph = summaryGraph();
  return {
    ...graph,
    nodes: graph.nodes.map((node, i) =>
      [1, 13, 14].includes(i)
        ? {
            ...node,
            ports: [
              {
                id: 'door' + i,
                side: i === 14 ? 'uMax' : 'vMin',
                u: i === 14 ? 1 : 0.5,
                v: 0,
                z: 0,
              },
            ],
          }
        : node,
    ),
    edges: [13, 14].map((i) => ({
      id: 'e' + i,
      directed: true,
      source: { entityId: 'n1', portId: 'door1' },
      target: { entityId: 'n' + i, portId: 'door' + i },
    })),
  };
}

it('matches the full nested example route in both directions', () => {
  const layout = layoutGraph(nested);
  const result = createEdgeRouter(layout).route('cross');
  if (result.status !== 'routed') {
    throw new Error('Unroutable example');
  }
  const { points } = result.route;
  const { frame, end } = fixture(nested);
  const opened = frame();
  const source = end('direct', 'entry'),
    target = end('peer', 'entry');
  expect(opened.show({ id: 'cross', directed: true, source, target })).toEqual({
    status: 'shown',
    points,
  });
  expect(
    opened.show({ id: 'back', directed: true, source: target, target: source }).points,
  ).toEqual(points.toReversed());
});

it('shares a temporary entrance then matches both full routes exactly, including their direction', () => {
  const graph = doors();
  const router = createEdgeRouter(layoutGraph(graph));
  const { frame, end, entry, insert, trace, edge } = fixture(graph, {}, 'B');
  const b = entry('B');
  const rows = graph.edges.map(({ id, source, target, directed }) => ({
    id,
    directed,
    source: end(source.entityId, source.portId),
    target: end(target.entityId, target.portId),
  }));
  const cold = frame();
  const line = cold.show(rows[0]!);
  expect(line.status).toBe('portal');
  expect(line.points?.at(0)).toEqual({ u: 6.5, v: 19 });
  expect(line.points?.at(-1)).toEqual({ u: 2.5, v: 2 });
  expect(cold.show(rows[1]!)).toEqual(line);
  expect(cold.show(edge('n13', 'n14')).status).toBe('hidden');
  expect(cold.show(edge('n1', 'n12')).status).toBe('portal');
  expect(trace.target.entityId).toBe('');
  expect(cold.show(edge('n1', 'B')).status).toBe('portal');
  expect(cold.show(edge('B', 'n13')).status).toBe('blocked');
  insert(b);
  expect(frame([b.ref.partId]).show(rows[0]!)).toEqual(line);
  const full = frame([], COARSE);
  for (const row of rows) {
    const expected = router.route(row.id);
    if (expected.status !== 'routed') {
      throw new Error('Unroutable reference');
    }
    expect(full.show(row)).toEqual({ status: 'shown', points: expected.route.points });
    const reverse = { ...row, source: row.target, target: row.source, directed: false };
    expect(full.show(reverse).points).toEqual(expected.route.points.toReversed());
    expect(cold.show(reverse).points).toEqual(line.points?.toReversed());
  }
  expect(full.show(rows[1]!).points?.slice(-2)).toEqual([
    { u: 8.5, v: 3 },
    { u: 8, v: 3 },
  ]);
  expect(full.show(edge('n1', 'B')).status).toBe('shown');
  expect(full.show(edge('n1', 'A1')).status).toBe('blocked');
  const summary = frame([entry('A').ref.partId, b.ref.partId]);
  expect(summary.show(rows[0]!).status).toBe('portal');
  expect([trace.source.kind, trace.target.kind]).toEqual(['portal', 'portal']);
  expect(summary.show(edge('n1', 'n10')).status).toBe('hidden');
});

it.each([1, 5])(
  'retains a straight approach across a margin of %i on temporary and exact traces',
  (padding) => {
    const graph: LayoutGraph = {
      containers: [
        { id: 'r', parentId: null },
        { id: 'A', parentId: 'r' },
        { id: 'B', parentId: 'r' },
      ],
      nodes: [
        { id: 'x', containerId: 'A', footprint: [1, 9] },
        { id: 'y', containerId: 'B', footprint: [1, 9] },
      ],
      landmarks: [],
      edges: [{ id: 'x-y', source: { entityId: 'x' }, target: { entityId: 'y' }, directed: false }],
    };
    const v = 2 ** 52 - 1;
    const options = { origin: { u: 0, v }, padding, reserveRatio: 0, minFreeSlots: 0 };
    const { frame, entry, edge } = fixture(graph, options);
    const collapsed = frame([entry('B').ref.partId]);
    const top = v + padding;
    const lane = top - (padding === 1 ? 0.5 : 1);
    const points = [
      { u: padding + 1.5, v: top + 1 },
      { u: padding + 1.5, v: lane },
      { u: padding + 7.5, v: lane },
      { u: padding + 7.5, v: top },
    ];
    expect(collapsed.show(edge('x', 'y'))).toEqual({ status: 'portal', points });
    expect(collapsed.show(edge('y', 'x')).points).toEqual(points.toReversed());
    const result = createEdgeRouter(layoutGraph(graph, options)).route('x-y');
    if (result.status !== 'routed') {
      throw new Error('Unroutable reference');
    }
    const full = frame();
    expect(full.show(edge('x', 'y'))).toEqual({ status: 'shown', points: result.route.points });
    expect(full.show(edge('y', 'x')).points).toEqual(result.route.points.toReversed());
  },
);

it.each(['u', 'v'] as const)(
  'uses the proven %s gap between branches when both insets disappear',
  (axis) => {
    const point = (normal: number, along: number) =>
      axis === 'u' ? { u: normal, v: along } : { u: along, v: normal };
    const port = (first: boolean, inset: number): Port => ({
      id: 'out',
      side: first ? `${axis}Max` : `${axis}Min`,
      ...point(first ? 3 + 2 * inset : 0, inset + (first ? 0.5 : 2.5)),
      z: 0,
    });
    const rooms = Array.from({ length: 4 }, (_, i) => ({
      id: 'c' + i,
      parentId: 'r',
      ports: [port(!i, 1)],
    }));
    const rows = ['n', 'c'].map((k) => ({
      id: k,
      source: { entityId: k + '0', portId: 'out' },
      target: { entityId: k + (axis === 'u' ? 1 : 2), portId: 'out' },
      directed: false,
    }));
    const graph: LayoutGraph = {
      containers: [{ id: 'r', parentId: null }, ...rooms],
      nodes: rooms.map(({ id }, i) => ({
        id: 'n' + i,
        containerId: id,
        footprint: [3, 3],
        ports: [port(!i, 0)],
      })),
      landmarks: [],
      edges: rows,
    };
    for (const gap of [1, 2, 3, 4]) {
      for (const offset of [2 ** 52, -(2 ** 52) - 40]) {
        const options = { origin: point(offset, 0), reserveRatio: 0, minFreeSlots: 0, gap };
        const layout = layoutGraph(graph, options);
        const router = createEdgeRouter(layout);
        const { frame, end, trace, camera } = fixture(graph, options);
        const full = frame();
        for (const e of rows) {
          const source = end(e.source.entityId, 'out'),
            target = end(e.target.entityId, 'out');
          const expected = router.route(e.id);
          const forward = full.show({ ...e, source, target });
          const reverse = full.show({ ...e, source: target, target: source });
          if (gap === 1) {
            expect(expected.status).toBe('blocked');
            expect(forward.points).toBeUndefined();
            expect(reverse.points).toBeUndefined();
            expect(
              preparePyramidHighlight(trace, full.snapshot, full.view, camera, 32000, undefined),
            ).toBe('blocked');
            continue;
          }
          if (expected.status !== 'routed') {
            throw new Error('Unreachable gap ' + gap);
          }
          const { points } = expected.route;
          checkGeometry(layout, e, points, graph);
          expect(metrics(points)).toEqual([gap + (e.id === 'n' ? 4 : 2), 2]);
          expect(forward).toEqual({ status: 'shown', points });
          expect(reverse).toEqual({ status: 'shown', points: points.toReversed() });
        }
      }
    }
  },
);

it.each(['u', 'v'] as const)(
  'continues either normal through a free strip after losing %s half steps',
  (axis) => {
    const point = (along: number, normal: number) =>
      axis === 'u' ? { u: along, v: normal } : { u: normal, v: along };
    const normal = axis === 'u' ? 'v' : 'u';
    const ports = (size: number): Port[] => [
      { id: 'min', side: `${normal}Min`, ...point((size + 1) / 2, 0), z: 0 },
      { id: 'max', side: `${normal}Max`, ...point((size + 1) / 2, size), z: 0 },
    ];
    const rooms = Array.from({ length: 4 }, (_, i) => ({
      id: 'c' + i,
      parentId: 'r',
      ports: ports(5),
    }));
    const across = axis === 'u' ? 1 : 2;
    const edges = (
      [
        ['c', 'c'],
        ['n', 'c'],
        ['c', 'n'],
        ['n', 'n'],
      ] as const
    ).map(([a, b]) => ({
      id: a + b,
      source: { entityId: a + '0', portId: 'max' },
      target: { entityId: b + across, portId: 'max' },
      directed: false,
    }));
    const diagonal = {
      id: 'diagonal',
      source: { entityId: 'n0', portId: 'max' },
      target: { entityId: 'n3', portId: 'min' },
      directed: false,
    };
    const outside = [0, across].map((i) => ({
      id: 'margin' + i,
      source: { entityId: 'n' + i, portId: 'min' },
      target: { entityId: 'n' + (i + 3 - across), portId: 'min' },
      directed: false,
    }));
    const graph: LayoutGraph = {
      containers: [{ id: 'r', parentId: null }, ...rooms],
      nodes: rooms.map(({ id }, i) => ({
        id: 'n' + i,
        containerId: id,
        footprint: [3, 3],
        ports: ports(3),
      })),
      edges: [...outside, diagonal, ...edges],
      landmarks: [],
    };
    for (const [gap, padding, offset] of [
      [2, 2, 2 ** 52],
      [3, 4, -(2 ** 52) - 48],
      [4, 3, 2 ** 52 - 2],
    ] as const) {
      const options = { origin: point(offset, 0), reserveRatio: 0, minFreeSlots: 0, gap, padding };
      for (const mode of ['separated', 'continuous', 'docked'] as const) {
        const layout = layoutGraph(graph, { ...options, placementMode: () => mode });
        const router = createEdgeRouter(layout);
        const pyramid = mode === 'separated' ? fixture(graph, options) : undefined;
        const frame = pyramid?.frame();
        for (const edge of pyramid ? graph.edges : outside) {
          const result = router.route(edge.id);
          if (result.status !== 'routed') {
            throw new Error('Unreachable strip ' + edge.id);
          }
          const { points } = result.route;
          checkGeometry(layout, edge, points, graph);
          const [length, bends] = metrics(points);
          if (edge.id.startsWith('margin')) {
            expect(length + bends).toBeLessThanOrEqual(18 + (pyramid ? gap : 0));
          } else if (edge === diagonal) {
            // A horizontal cut immediately above a shelf is clear across its
            // entire width. Its transpose can hit an unknown sibling.
            if (axis === 'u') {
              expect([length, bends]).toEqual([7 + 2 * gap, 2]);
            } else {
              expect(length + bends).toBeLessThanOrEqual(27 + 3 * gap);
            }
          } else {
            const approach =
              1 +
              Number(edge.source.entityId.startsWith('n')) +
              Number(edge.target.entityId.startsWith('n'));
            expect(length + bends).toBeLessThanOrEqual(7 + gap + approach);
          }
          if (pyramid && frame) {
            const source = pyramid.end(edge.source.entityId, edge.source.portId);
            const target = pyramid.end(edge.target.entityId, edge.target.portId);
            expect(frame.show({ ...edge, source, target }).points).toEqual(points);
            expect(frame.show({ ...edge, source: target, target: source }).points).toEqual(
              points.toReversed(),
            );
          }
        }
      }
    }
  },
);

it('turns beyond the full width of a partly reserved grid', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'r', parentId: null }],
    landmarks: [],
    nodes: [
      { id: 'wide', containerId: 'r', footprint: [10, 2] },
      ...Array.from({ length: 3 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'r',
        ports: [{ id: 'out', side: 'vMin' as const, u: 1, v: 0, z: 0 }],
      })),
    ],
    edges: [
      {
        id: 'margin',
        source: { entityId: 'n0', portId: 'out' },
        target: { entityId: 'n2', portId: 'out' },
        directed: false,
        weight: 0,
      },
    ],
  };
  const options = { origin: { u: 2 ** 52, v: 0 }, reserveRatio: 0, minFreeSlots: 1 };
  const layout = layoutGraph(graph, options);
  const result = createEdgeRouter(layout).route('margin');
  if (result.status !== 'routed') {
    throw new Error('Unreachable grid turn');
  }
  const { points } = result.route;
  checkGeometry(layout, graph.edges[0]!, points, graph);
  expect(metrics(points)).toEqual([7, 4]);
  const { frame, end } = fixture(graph, options);
  expect(
    frame().show({
      id: 'margin',
      source: end('n0', 'out'),
      target: end('n2', 'out'),
      directed: false,
    }).points,
  ).toEqual(points);
});

function site(
  id: string,
  containerId: string,
  footprint: [number, number],
  side: Port['side'],
  u: number,
  v: number,
) {
  return { id, containerId, footprint, ports: [{ id: 'p', side, u, v, z: 0 }] };
}

function shiftedEdge(
  containers: LayoutGraph['containers'],
  nodes: LayoutGraph['nodes'],
  options: LayoutOptions,
  score?: number,
) {
  const edge = {
    id: 'ab',
    directed: false,
    weight: 0,
    source: { entityId: 'a', portId: 'p' },
    target: { entityId: 'b', portId: 'p' },
  };
  const reverse = { ...edge, id: 'ba', source: edge.target, target: edge.source };
  const graph = { containers, nodes, landmarks: [], edges: [edge, reverse] };
  const layout = layoutGraph(graph, options);
  const router = createEdgeRouter(layout);
  const { frame, end } = fixture(graph, options, undefined, ['a', 'b']);
  const cut = frame();
  const result = router.route(edge.id);
  const back = router.route(reverse.id);
  const points = result.status === 'routed' ? result.route.points : undefined;
  expect(back.status).toBe(result.status);
  if (back.status === 'routed') {
    expect(back.route.points).toEqual(points?.toReversed());
  }
  const source = end('a', 'p'),
    target = end('b', 'p');
  expect(cut.show({ ...edge, source, target })).toEqual({ status: 'shown', points });
  expect(cut.show({ ...reverse, source: target, target: source })).toEqual({
    status: 'shown',
    points: points?.toReversed(),
  });
  if (score === undefined) {
    expect(result.status).toBe('blocked');
    return;
  }
  if (!points) {
    throw new Error('Unreachable strip');
  }
  checkGeometry(layout, edge, points, graph);
  const [length, bends] = metrics(points);
  expect(length + bends).toBeLessThanOrEqual(score);
}

it('keeps the normal beyond the last reserved or occupied slot', () => {
  const rooms = [
    { id: 'r', parentId: null },
    { id: 'A', parentId: 'r' },
    { id: 'B', parentId: 'r' },
  ];
  for (const occupied of [true, false]) {
    const options = {
      origin: { u: 0, v: occupied ? -(2 ** 52) - 64 : 2 ** 52 },
      padding: 1,
      gap: 4,
      reserveRatio: 0,
      minFreeSlots: occupied ? 0 : 1,
    };
    for (const u of [1, 1.25, 2]) {
      shiftedEdge(
        rooms,
        [
          site('a', 'A', [3, 2], 'uMin', 0, 1),
          site('b', 'B', [3, 3], 'vMax', u, 3),
          ...(occupied
            ? ['A', 'B'].map((containerId) => ({ id: 'unit' + containerId, containerId }))
            : []),
        ],
        options,
        u === 1 ? undefined : 13 + u,
      );
    }
  }
});

it('rules out an isolated unit site on the shelves above the grid', () => {
  for (const u of [2 ** 52, -(2 ** 52) - 64]) {
    for (const minFreeSlots of [0, 1]) {
      shiftedEdge(
        [{ id: 'r', parentId: null }],
        [
          site('a', 'r', [2, 1], 'uMax', 2, 0),
          site('b', 'r', [4, 1], 'vMin', 2, 0),
          { id: 'other', containerId: 'r', footprint: [2, 1] },
        ],
        { origin: { u, v: 0 }, reserveRatio: 0, minFreeSlots },
        7,
      );
    }
  }
});

it('checks a straight crossing past a grid and between the only two children', () => {
  const rooms = [
    { id: 'r', parentId: null },
    { id: 'A', parentId: 'r' },
    { id: 'B', parentId: 'r' },
  ];
  const options = { padding: 1, gap: 4, reserveRatio: 0 };
  for (const u of [1.25, 2]) {
    for (const minFreeSlots of [0, 1]) {
      shiftedEdge(
        rooms,
        [
          site('a', 'A', [3, 2], 'vMin', u, 0),
          site('b', 'B', [3, 3], 'vMax', u, 3),
          ...(minFreeSlots
            ? []
            : ['A', 'B'].map((containerId) => ({ id: 'extra' + containerId, containerId }))),
        ],
        { ...options, minFreeSlots },
        8,
      );
    }
  }
  // An unknown middle room would fit here. Both ends account for
  // all physical children, even when one is a direct block.
  shiftedEdge(
    [rooms[0]!, rooms[2]!],
    [site('a', 'r', [2, 1], 'uMin', 0, 0), site('b', 'B', [2, 1], 'uMax', 2, 0)],
    { ...options, minFreeSlots: 0, gap: 7 },
    9,
  );
});

it('distinguishes an empty shelf end from a third child outside the two loaded paths', () => {
  const parent = [
    { id: 'r', parentId: null },
    { id: 'A', parentId: 'r' },
    { id: 'B', parentId: 'r' },
    { id: 'C', parentId: 'A' },
  ];
  const neighbors = [
    { id: 'wide', containerId: 'C', footprint: [6, 1] as const },
    site('b', 'B', [1, 7], 'uMin', 0, 5.5),
  ];
  const pair = [...parent, { id: 'D', parentId: 'A' }];
  const nodes = [...neighbors, site('a', 'D', [1, 1], 'uMax', 1, 0.5)];
  for (const u of [0, 2 ** 52, -(2 ** 52) - 128]) {
    const options = { origin: { u, v: 0 }, padding: 1, gap: 1, reserveRatio: 0, minFreeSlots: 0 };
    // The upper shelf spans eight units. The lower shelf holds a
    // three-unit child and can fit another immediately to its right.
    shiftedEdge(pair, nodes, options, 9);
    shiftedEdge(
      [...pair, { id: 'E', parentId: 'A' }],
      [...nodes, { id: 'extra', containerId: 'E' }],
      options,
      u ? undefined : 17,
    );
    // Address the same physical child by its own port instead of its object.
    shiftedEdge(
      [
        ...parent,
        { id: 'a', parentId: 'A', ports: [{ id: 'p', side: 'uMax', u: 3, v: 1.5, z: 0 }] },
      ],
      [...neighbors, { id: 'inside', containerId: 'a' }],
      options,
      8,
    );
  }
});

it('uses all eight child rectangles and the separate direct block on each branch', () => {
  const rooms = ['A', 'B'].flatMap((parentId) =>
    Array.from({ length: 7 }, (_, i) => ({ id: parentId + i, parentId })),
  );
  for (const v of [0, 2 ** 52, -(2 ** 52) - 128]) {
    shiftedEdge(
      [
        { id: 'r', parentId: null },
        { id: 'A', parentId: 'r' },
        { id: 'B', parentId: 'r' },
        { id: 'C', parentId: 'A' },
        { id: 'D', parentId: 'B' },
        ...rooms,
      ],
      [
        site('a', 'C', [4, 7], 'vMax', 3.5, 7),
        site('b', 'D', [4, 7], 'vMin', 3.5, 0),
        ...['A', 'B', ...rooms.map(({ id }) => id)].map((containerId) => ({
          id: 'item' + containerId,
          containerId,
          footprint: [2, 4] as const,
        })),
      ],
      { origin: { u: 0, v }, padding: 1, gap: 1, reserveRatio: 0, minFreeSlots: 0 },
      12,
    );
  }
});

it('checks the full child bounds before turning in a wide parent margin', () => {
  const rooms = [
    { id: 'r', parentId: null },
    { id: 'A', parentId: 'r' },
    { id: 'B', parentId: 'r' },
    { id: 'left', parentId: 'A' },
    { id: 'right', parentId: 'A' },
  ];
  const options = { padding: 5, gap: 1, reserveRatio: 0, minFreeSlots: 0 };
  shiftedEdge(
    rooms,
    [
      { id: 'other', containerId: 'left' },
      site('a', 'right', [1, 1], 'vMax', 0.5, 1),
      site('b', 'B', [11, 1], 'vMin', 5.5, 0),
    ],
    options,
    8,
  );
  shiftedEdge(
    [...rooms, { id: 'near', parentId: 'B' }, { id: 'far', parentId: 'B' }],
    [
      site('a', 'left', [1, 1], 'uMax', 1, 0.5),
      { id: 'other', containerId: 'right' },
      site('b', 'near', [1, 1], 'uMin', 0, 0.5),
      { id: 'spare', containerId: 'far' },
    ],
    { ...options, gap: 4 },
    16,
  );
});

it('uses the known shelf above the unit grid for both ends on one leaf', () => {
  shiftedEdge(
    [{ id: 'r', parentId: null }],
    [site('a', 'r', [3, 3], 'vMax', 1, 3), site('b', 'r', [1, 2], 'vMax', 1, 2)],
    { origin: { u: -(2 ** 52) - 64, v: 0 }, reserveRatio: 0, minFreeSlots: 1 },
    8,
  );
});

it('closes the turn when a third site fills the same leaf margin', () => {
  const options = {
    origin: { u: 2 ** 52, v: 0 },
    padding: 2,
    gap: 1,
    reserveRatio: 0,
    minFreeSlots: 3,
  };
  const rooms = [
    { id: 'r', parentId: null },
    { id: 'A', parentId: 'r' },
    { id: 'B', parentId: 'r' },
  ];
  const nodes: LayoutGraph['nodes'] = [
    site('a', 'A', [2, 2], 'uMin', 0, 1.5),
    site('b', 'B', [1, 2], 'uMax', 1, 1.5),
  ];
  shiftedEdge(rooms, nodes, options, 19);
  shiftedEdge(rooms, [...nodes, { id: 'extra', containerId: 'B', footprint: [1, 2] }], options);
});

it('finds a turn on a common shelf without loading its hidden sibling', () => {
  shiftedEdge(
    [
      { id: 'r', parentId: null },
      { id: 'nest', parentId: 'r' },
      { id: 'A', parentId: 'nest' },
      { id: 'B', parentId: 'r' },
      { id: 'C', parentId: 'nest' },
    ],
    [
      site('a', 'A', [1, 3], 'uMax', 1, 0.5),
      site('b', 'B', [2, 2], 'vMin', 0, 0),
      { id: 'extra', containerId: 'C', footprint: [3, 3] },
    ],
    { origin: { u: 2 ** 52 - 5, v: 0 }, padding: 2, gap: 1, reserveRatio: 0, minFreeSlots: 4 },
    19.5,
  );
});

it('uses resident child hulls for wide margins and drops them on eviction', () => {
  const rooms = Array.from({ length: 17 }, (_, i) => ({ id: 'c' + i, parentId: 'A' }));
  const graph: LayoutGraph = {
    containers: [
      { id: 'r', parentId: null },
      { id: 'A', parentId: 'r' },
      { id: 'spare', parentId: 'r' },
      ...rooms,
    ],
    nodes: [
      ...rooms.map(({ id }, i) => ({ id: 'n' + i, containerId: id })),
      { id: 'mixed', containerId: 'A' },
      { id: 'unused', containerId: 'spare' },
    ],
    landmarks: [],
    edges: [{ id: 'go', directed: false, source: { entityId: 'n0' }, target: { entityId: 'n1' } }],
  };
  const padding = 5;
  const options = {
    padding,
    origin: { u: 0, v: 2 ** 52 - padding - 1 },
    minFreeSlots: 0,
    reserveRatio: 0,
  };
  const ids = ['n0', 'n1'];
  const { root, store, entry, insert, load, edge, frame } = fixture(graph, options, undefined, ids);
  const a = entry('A');
  const region = store.regions.get(a.ref.partId)!;
  const children = store.parts.get(a.ref.partId)!.children;
  expect(children.some((t) => t.summary.kind === 'group')).toBe(true);
  expect(children.some((t) => t.summary.kind === 'direct' && t.summary.leaf)).toBe(true);
  const { u, v, spanU, spanV } = region.box;
  const margin = region.envelope;
  expect(margin).toEqual({
    u: u + padding,
    v: v + padding,
    spanU: spanU - 2 * padding,
    spanV: spanV - 2 * padding,
  });
  expect(() => insert(a)).toThrow('Duplicate pyramid part');
  expect(region.envelope).toBe(margin);
  const expected = createEdgeRouter(layoutGraph(graph, options)).route('go');
  if (expected.status !== 'routed') {
    throw new Error('Unroutable reference');
  }
  const shown = { status: 'shown', points: expected.route.points };
  expect(frame().show(edge('n0', 'n1'))).toEqual(shown);
  const charge = store.protect(root, []);
  const spare = entry('spare');
  store.makeRoom(
    spare,
    { ...limits, maxBytes: charge.total.bytes + spare.ref.byteLength },
    0,
    0,
    charge,
    (part) => {
      if (part.summary.kind === 'group') {
        expect(region.envelope).toBe(margin);
      }
    },
  );
  expect(store.parts.has(a.ref.partId)).toBe(false);
  expect(region.envelope).toBeUndefined();
  load(ids);
  expect(region.envelope).toEqual(margin);
  expect(frame().show(edge('n0', 'n1'))).toEqual(shown);
});

it('ignores technical tiles and approaches the enclosing root from inside at the Float64 edge', () => {
  const graph = {
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 600 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  };
  const v = -(2 ** 52);
  const { store, root, trace, frame, edge } = fixture(graph, { origin: { u: 0, v } });
  const parts = [...store.parts.values()].filter((p) => !p.childCount);
  const a = parts[0]!;
  const b = parts.at(-1)!;
  const row = edge(a.objects[0]!.id, b.objects[0]!.id);
  const cut = frame([b.ref.partId]);
  const { points, status } = cut.show(row);
  expect(status).toBe('portal');
  expect(trace.target.partId).toBe(root.ref.partId);
  expect(points?.at(-1)).toEqual({ u: 0.5, v });
  expect(points?.at(-2)!.v).toBeGreaterThan(v);
  expect(points?.every((point) => point.v >= v)).toBe(true);
  expect(cut.show({ ...row, source: row.target, target: row.source }).points).toEqual(
    points?.toReversed(),
  );
  expect(cut.show(edge('R', row.target.entityId)).status).toBe('blocked');
});

it('uses the mixed direct block, never its tight hull, grouping tiles or hidden children', () => {
  const graph = broad(90);
  const { store, trace, frame, edge } = fixture(graph);
  const mixed = [...store.entries.values()].find(
    (e) => e.summary.kind === 'direct' && e.summary.leaf,
  )!;
  const leaf = mixed.summary.leaf!;
  expect(mixed.summary.bounds.minU).toBeGreaterThan(leaf.u);
  const row = edge('c0-0', 'R-0');
  const cut = frame([mixed.ref.partId]);
  expect(cut.show(row).points?.at(-1)).toEqual({ u: leaf.u + 0.5, v: leaf.v });
  expect(trace.target.partId).toBe(mixed.ref.partId);
  const group = [...store.entries.values()].find(
    (e) =>
      e.summary.kind === 'group' &&
      e.firstTerminal <= row.source.terminal &&
      row.source.terminal < e.endTerminal,
  )!;
  expect(frame([group.ref.partId]).show(row).status).toBe('portal');
  expect(trace.source.partId).toBe(0);
  expect(frame([0]).show(row).status).toBe('hidden');
  const full = frame();
  const expected = createEdgeRouter(layoutGraph({ ...graph, edges: [row] })).route(row.id);
  if (expected.status !== 'routed') {
    throw new Error('Unroutable reference');
  }
  expect(full.show(row).points).toEqual(expected.route.points);
});

it('reuses the price of an unaffordable or impossible path until its anchors change', () => {
  const { trace, camera, edge, entry, frame, store } = fixture(doors());
  const { snapshot, view } = frame();
  const build = vi.spyOn(trace, 'route');
  const prepare = (available: number) =>
    preparePyramidHighlight(trace, snapshot, view, camera, available, undefined);
  const row = edge('n1', 'n13');
  trace.select(row);
  const line = prepare(32_000);
  if (typeof line === 'string') {
    throw new Error('Expected a visible route');
  }
  const { cost } = line;
  const inspect = vi.spyOn(store, 'allowsTerminal');
  expect(preparePyramidHighlight(trace, snapshot, view, camera, cost - 1, line)).toBe('budget');
  for (let i = 0; i < 10; i++) {
    expect(prepare(i % cost)).toBe('budget');
  }
  expect(build).toHaveBeenCalledTimes(1);
  expect(prepare(cost)).toMatchObject({ cost });
  expect(build).toHaveBeenCalledTimes(2);
  expect(inspect).not.toHaveBeenCalled();
  trace.select(edge('n1', 'n1'));
  expect(inspect).toHaveBeenCalled();
  for (let i = 0; i < 10; i++) {
    expect(prepare(32_000)).toBe('blocked');
  }
  expect(build).toHaveBeenCalledTimes(3);
  trace.select(row);
  expect(prepare(0)).toBe('budget');
  const closed = frame([entry('B').ref.partId]);
  expect(preparePyramidHighlight(trace, closed.snapshot, closed.view, camera, 0, undefined)).toBe(
    'budget',
  );
  expect(build).toHaveBeenCalledTimes(5);
});

it('retains a blocked verdict after evidence leaves the cache, even across a selection change', () => {
  const { store, root, frame, trace, entry, edge, end, insert } = fixture(doors(), {}, 'B');
  const invalid = { ...edge('n1', 'n13'), target: end('n13', 'not-a-port') };
  const valid = edge('n1', 'n13');
  const cold = frame();
  expect(cold.show({ ...valid, target: end('n12', 'bad') }).status).toBe('blocked');
  expect(cold.show({ ...valid, target: end('B', 'bad') }).status).toBe('blocked');
  expect(
    cold.show({ ...valid, target: { ...end('B'), terminal: end('A1').terminal } }).status,
  ).toBe('blocked');
  expect(cold.show(invalid).status).toBe('portal');
  const b = entry('B');
  insert(b);
  trace.check();
  const charge = store.protect(root, []);
  store.retain(charge, entry('A1').ref.partId);
  const spare = entry('A2');
  const evictions: number[] = [];
  store.makeRoom(
    spare,
    { maxBytes: charge.total.bytes + spare.ref.byteLength, maxRecords: limits.maxRecords },
    0,
    0,
    charge,
    (p) => evictions.push(p.ref.partId),
  );
  expect(evictions).toContain(b.ref.partId);
  expect(cold.show(valid).status).toBe('portal');
  expect(cold.show(invalid).status).toBe('blocked');
  expect(cold.show({ ...invalid }).status).toBe('portal');
});

it('checks physical links without making them required for packet decoding', () => {
  const { root, store, entry } = fixture(summaryGraph());
  const parent = store.regions.get(0)!;
  const child = entry('A');
  const summary = child.summary;
  expect(physicalRegion(child, parent).connected).toBe(true);
  expect(
    physicalRegion(
      { ...child, summary: { ...summary, portalLink: { ...summary.portalLink!, points: [] } } },
      parent,
    ).connected,
  ).toBe(false);
  expect(
    physicalRegion({ ...child, summary: { ...summary, parentOrigin: { u: 42, v: 0 } } }, parent)
      .connected,
  ).toBe(false);
  expect(
    physicalRegion(
      {
        ...child,
        summary: { ...summary, fragment: { ...summary.fragment, u: root.summary.fragment.u } },
      },
      parent,
    ).connected,
  ).toBe(false);
});

it('keeps hidden empty primaries out of the route and accepts active empty leaves', () => {
  const graph = summaryGraph();
  const { frame, entry, edge, trace } = fixture({
    ...graph,
    containers: [...graph.containers, { id: 'empty', parentId: 'A' }],
  });
  const row = edge('n14', 'empty');
  expect(frame().show(row).status).toBe('shown');
  const a = entry('A').ref.partId;
  expect(frame([a]).show(row).status).toBe('portal');
  expect(trace.target.partId).toBe(a);
});

it('does not climb above a common region whose ground is invisible below a visible roof', () => {
  const graph = summaryGraph();
  const { entry, frame, camera, edge, root, store, trace } = fixture({
    ...graph,
    nodes: graph.nodes.map((n) =>
      n.id === 'n1' ? { ...n, heightEnvelope: 10, attributes: { metric: 1 } } : n,
    ),
  });
  const a = entry('A1');
  const row = store.objects.get('n1')!;
  camera.setViewMode('isometric');
  camera.resize(32, 32);
  camera.flyTo({ centerU: row.u - 3, centerV: row.v - 3, zoom: 128 }, 0);
  expect(visibleGround(camera, root.summary.bounds, 0)).toBe(true);
  expect(visibleGround(camera, a.summary.bounds, 0)).toBe(false);
  const cut = frame();
  expect(cut.view.targets.visible('n1')).toBe(true);
  expect(cut.show(edge('n1', 'n2')).status).toBe('hidden');
  const visible = trace.source;
  expect(visible.entityId).toBe('n1');
  expect(trace.resolve(cut.snapshot, cut.view, camera)).toBe('hidden');
  expect(trace.source).toBe(visible);
  expect(trace.cost).toBeUndefined();
  expect(cut.show(edge('n1', 'A1')).status).toBe('blocked');
});

it('uses only indexed rows and the two terminal paths even for unrelated large branches', () => {
  const { store, frame, edge } = fixture(broad(130));
  const cut = frame();
  const row = edge('c0-0', 'c129-0');
  const reads = vi.spyOn(store.parts, 'get');
  const touched = vi.spyOn(store, 'touch');
  for (const table of [store.objects, store.entries, store.parts]) {
    vi.spyOn(table, 'values').mockImplementation(() => {
      throw new Error('Unexpected index scan');
    });
  }
  expect(cut.show(row).points?.length).toBeGreaterThan(1);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(4 * 6);
  expect(touched).not.toHaveBeenCalled();
  expect(cut.view.level[0]).not.toBe(HIDDEN);
});

it('matches a complete layout for landmarks, named ports, parallel rows, coincident wrappers and loops', () => {
  const base = broad(12, 4);
  const owners = ['c0', 'c1', 'c3', 'c11', 'R'];
  const graph: LayoutGraph = {
    ...base,
    containers: [
      ...base.containers.map((c) => (c.id === 'R' ? { ...c, parentId: 'outer' } : c)),
      { id: 'outer', parentId: null },
    ],
    landmarks: owners.map((containerId, i) => ({
      id: 'land' + i,
      kind: 'marker',
      containerId,
      footprint: [3, 2],
      heightEnvelope: 2,
      ports: [
        { id: 'far', u: 1, v: 2, z: 1, side: 'vMax' },
        { id: 'side', u: 3, v: 0, z: 0, side: 'uMax' },
      ],
    })),
  };
  const endpoints: EdgeEnd[] = [
    ...[...base.nodes, ...base.containers].map(({ id }) => ({ entityId: id })),
    ...graph.landmarks.flatMap(({ id }) =>
      ['far', 'side'].map((portId) => ({ entityId: id, portId })),
    ),
  ];
  const pairs = endpoints.flatMap((source, i) =>
    endpoints.map((target, j) => ({ id: i + '-' + j, source, target, directed: i % 2 === 0 })),
  );
  const input = { ...graph, edges: pairs };
  const options = { origin: { u: 2 ** 36, v: -(2 ** 39) } };
  const router = createEdgeRouter(layoutGraph(input, options));
  const { frame, end } = fixture(input, options);
  const cut = frame();
  for (const { source, target, id, directed } of pairs) {
    const row = {
      id,
      directed,
      source: end(source.entityId, source.portId),
      target: end(target.entityId, target.portId),
    };
    const expected = router.route(id);
    const actual = cut.show(row);
    expect(actual.points, id).toEqual(
      expected.status === 'routed' ? expected.route.points : undefined,
    );
  }
});

it('rejects altered grid slots, missing insets and touching sites in the selected paths', () => {
  const shape = {
    containers: [{ id: 'R', parentId: null }],
    nodes: [
      { id: 'a', containerId: 'R' },
      { id: 'b', containerId: 'R' },
    ],
    landmarks: [
      { id: 'p', containerId: 'R', kind: 'marker', footprint: [3, 2] as const },
      { id: 'q', containerId: 'R', kind: 'marker', footprint: [3, 2] as const },
    ],
    edges: [],
  };
  const { store, edge, frame, root } = fixture(shape);
  const cut = frame();
  const a = store.objects.get('a')!;
  const leaf = root.summary.leaf!;
  store.objects.set('a', { ...a, u: leaf.u });
  expect(cut.show(edge('a', 'b')).status).toBe('blocked');
  store.objects.set('a', { ...a, u: a.u + 1 });
  expect(cut.show(edge('a', 'b')).status).toBe('blocked');
  // The partial publication promises a dense prefix. The final row is reserved.
  const grid = leaf.grid!;
  expect(grid).toMatchObject({ columns: 2, rows: 2, occupied: 2 });
  store.objects.set('a', { ...a, u: grid.u, v: grid.v + 2 });
  expect(cut.show(edge('a', 'b')).status).toBe('blocked');
  store.objects.set('a', a);
  const p = store.objects.get('p')!;
  const q = store.objects.get('q')!;
  store.objects.set('q', { ...q, u: p.u, v: p.v });
  expect(cut.show(edge('p', 'q')).status).toBe('blocked');
  store.regions.set(
    0,
    physicalRegion({
      ...root,
      summary: { ...root.summary, leaf: { ...leaf, grid: { ...grid, u: leaf.u } } },
    }),
  );
  expect(cut.show(edge('a', 'b')).status).toBe('blocked');
});

it('takes the same proven lane when an unseen shelf may block the apparent shortcut', () => {
  function exercise(closed: boolean) {
    const from = 'n30_0',
      to = 'n66_0';
    const nodes = Array.from({ length: 3750 }, (_, i) => {
      const x = i % 50,
        y = Math.floor(i / 50);
      const wide = y === 30 || y === 66 || (closed && y === 49) ? 0 : 1;
      const side = y === 30 ? ('vMax' as const) : ('vMin' as const);
      const ports =
        x === 0 && (y === 30 || y === 66)
          ? [{ id: 'p', side, u: 2.5, v: y === 30 ? 1 : 0, z: 0 }]
          : [];
      return {
        id: 'n' + y + '_' + x,
        containerId: 'r',
        footprint: [x === wide ? 3 : 2, 1] as const,
        ports,
      };
    });
    const row = {
      id: 'link',
      source: { entityId: from, portId: 'p' },
      target: { entityId: to, portId: 'p' },
      weight: 0,
      directed: true,
    };
    const graph = { containers: [{ id: 'r', parentId: null }], nodes, landmarks: [], edges: [row] };
    const opts = { minFreeSlots: 0 };
    const layout = layoutGraph(graph, opts);
    const hits = layout.scene.placements.filter(
      (p, i) => p.u < 3.5 && p.u + nodes[i]!.footprint[0] > 3.5 && p.v >= 62 && p.v < 133,
    );
    expect(hits.map((p) => p.entityId)).toEqual(closed ? ['n49_0'] : []);
    const local = createEdgeRouter(layout).route('link');
    if (local.status !== 'routed') {
      throw new Error('Missing local path');
    }
    const { points } = local.route;
    expect(points[0]).toEqual({ u: 3.5, v: 62 });
    expect(points.at(-1)).toEqual({ u: 3.5, v: 133 });
    expect(metrics(points)).toEqual([77, 4]);
    expect(points.some((p) => p.u === 0.5)).toBe(true);
    const { store, root, load, frame, end } = fixture(graph, opts, undefined, [from, to]);
    const edge = { ...row, source: end(from, 'p'), target: end(to, 'p') };
    const charge = store.protect(root, []);
    const accepted = Array.from(store.parts.values());
    for (const id of store.parts.keys()) {
      store.retain(charge, id);
    }
    function verify() {
      const cut = frame();
      const touch = vi.spyOn(store, 'touch');
      expect(cut.show(edge)).toEqual({ status: 'shown', points });
      expect(cut.show({ ...edge, source: edge.target, target: edge.source }).points).toEqual(
        points.toReversed(),
      );
      expect(touch).not.toHaveBeenCalled();
      touch.mockRestore();
    }
    expect(store.objects.has('n49_0')).toBe(false);
    verify();
    load(['n49_0']);
    expect(store.objects.has('n49_0')).toBe(true);
    verify();
    const spare = Array.from(store.entries.values()).find(
      (c) =>
        !store.parts.has(c.ref.partId) && accepted.some((a) => a.ref.partId === c.parentPartId),
    )!;
    expect(
      store.makeRoom(
        spare,
        { ...limits, maxBytes: charge.total.bytes + spare.ref.byteLength },
        0,
        0,
        charge,
        () => {},
      ),
    ).toBe('ready');
    expect(store.objects.has('n49_0')).toBe(false);
    verify();
    return { accepted, points };
  }
  expect(exercise(true)).toEqual(exercise(false));
});

it('reverses the shared trace between two temporary entrances before and after expansion', () => {
  const owners = ['a', 'b', 'c', 'd'];
  const sizes = [
    [3, 1],
    [3, 3],
    [1, 2],
    [2, 6],
  ] as const;
  const graph: LayoutGraph = {
    containers: [
      { id: 'r', parentId: null },
      { id: 'A', parentId: 'r' },
      { id: 'B', parentId: 'r' },
      ...owners.map((id, i) => ({ id, parentId: i < 2 ? 'A' : 'B' })),
    ],
    nodes: sizes.map((footprint, i) => ({ id: 'n' + i, containerId: owners[i]!, footprint })),
    landmarks: [],
    edges: [
      {
        id: 'go',
        directed: true,
        source: { entityId: 'n0' },
        target: { entityId: 'n2' },
        weight: 0,
      },
    ],
  };
  const options = { gap: 6, padding: 1, minFreeSlots: 0, reserveRatio: 0 };
  const { frame, entry, edge, insert, load, store } = fixture(graph, options, undefined, []);
  for (const id of ['A', 'B']) {
    insert(entry(id));
  }
  function pair(closed: number[], status: 'portal' | 'shown') {
    const view = frame(closed);
    const before = store.parts.size;
    const path = view.show(edge('n0', 'n2'));
    expect(path.status).toBe(status);
    expect(path.points).toBeDefined();
    expect(view.show(edge('n2', 'n0'))).toEqual({ status, points: path.points!.toReversed() });
    expect(store.parts.size).toBe(before);
    return path.points!;
  }
  const cold = pair([], 'portal');
  load();
  const full = pair([], 'shown');
  expect(createEdgeRouter(layoutGraph(graph, options)).route('go')).toMatchObject({
    status: 'routed',
    route: { points: full },
  });
  expect(
    pair(
      owners.map((id) => entry(id).ref.partId),
      'portal',
    ),
  ).toEqual(cold);
});
