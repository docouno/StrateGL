import { expect, it } from 'vitest';
import {
  createEdgeRouter,
  layoutGraph,
  type Edge,
  type EdgeEnd,
  type EdgeRouter,
  type GraphLayout,
  type LayoutGraph,
  type PlacementMode,
  type Point,
  type Port,
} from '../src/layout.js';

interface Box extends Point {
  spanU: number;
  spanV: number;
}

// Classify each rectangle by containment alone, independently of the routing tree.
// A container endpoint and all coincident wrappers are obstacles, even for its own path.
function surrounds(box: Box, child: Box) {
  return (
    child.u > box.u &&
    child.v > box.v &&
    child.u + child.spanU < box.u + box.spanU &&
    child.v + child.spanV < box.v + box.spanV
  );
}

function crossesInterior(box: Box, a: Point, b: Point) {
  return (
    Math.min(a.u, b.u) < box.u + box.spanU &&
    Math.max(a.u, b.u) > box.u &&
    Math.min(a.v, b.v) < box.v + box.spanV &&
    Math.max(a.v, b.v) > box.v
  );
}

// Derive the crossing from rectangles alone. A corner has no positive overlap.
// A remote path may follow a wall tangentially after leaving through the top.
function crossing(box: Box, otherEnd: Box, regions: Box[]) {
  let u = box.u + 0.5;
  for (const other of regions) {
    const left = Math.max(box.u, other.u);
    const right = Math.min(box.u + box.spanU, other.u + other.spanU);
    const top = Math.max(box.v, other.v);
    const bottom = Math.min(box.v + box.spanV, other.v + other.spanV);
    if (left === right && top < bottom && surrounds(other, otherEnd)) {
      return { point: { u: left, v: (top + bottom) / 2 }, neighbor: other };
    }
    if (top === bottom && left < right) {
      if (surrounds(other, otherEnd)) {
        return { point: { u: (left + right) / 2, v: top }, neighbor: other };
      }
      if (top === box.v && left === box.u) {
        u = (left + right) / 2;
      }
    }
  }
  return { point: { u, v: box.v }, neighbor: null };
}

function checkGeometry(
  { scene, leaves }: GraphLayout,
  edge: Edge,
  points: readonly Point[],
  input: LayoutGraph = scene,
) {
  expect(points.length).toBeGreaterThan(1);
  let horizontal: boolean | undefined;
  for (const [i, p] of points.entries()) {
    if (!Number.isFinite(p.u) || !Number.isFinite(p.v)) {
      throw new Error('Non-finite point');
    }
    if (i > 0) {
      const prev = points[i - 1]!;
      const alongU = prev.v === p.v;
      if (alongU === (prev.u === p.u) || alongU === horizontal) {
        throw new Error('Expected nonzero orthogonal spans with turns');
      }
      horizontal = alongU;
    }
  }

  const objects = [...input.nodes, ...input.landmarks].map((n) => {
    const [spanU, spanV] = n.footprint ?? [1, 1];
    const placement = scene.placements.find((p) => p.entityId === n.id)!;
    return { ...placement, spanU, spanV, ports: n.ports };
  });
  function checkEnd({ entityId, portId }: EdgeEnd, p: Point, next: Point) {
    const box =
      objects.find((o) => o.entityId === entityId) ??
      scene.fragments.find((f) => f.logicalContainerId === entityId)!;
    const port =
      portId === undefined
        ? { side: 'vMin' as const, u: box.spanU / 2, v: 0 }
        : box.ports!.find((candidate) => candidate.id === portId)!;
    expect(p).toEqual({ u: box.u + port.u, v: box.v + port.v });
    const side = next.u < p.u ? 'uMin' : next.u > p.u ? 'uMax' : next.v < p.v ? 'vMin' : 'vMax';
    expect(side, 'port normal').toBe(port.side);
    return box;
  }
  const source = checkEnd(edge.source, points[0]!, points[1]!);
  const target = checkEnd(edge.target, points.at(-1)!, points.at(-2)!);

  const regions = [...scene.fragments, ...leaves];
  const obstacles: Box[] = [...objects, ...regions];
  for (const { grid } of leaves) {
    if (!grid) {
      continue;
    }
    for (let i = grid.occupied; i < grid.rows * grid.columns; i++) {
      const row = Math.floor(i / grid.columns);
      const col = i % grid.columns;
      obstacles.push({
        u: grid.u + 2 * (row % 2 ? grid.columns - 1 - col : col),
        v: grid.v + 2 * row,
        spanU: 1,
        spanV: 1,
      });
    }
  }
  for (const box of obstacles) {
    const from = surrounds(box, source);
    const to = surrounds(box, target);
    const path = to && !from ? points.toReversed() : points;
    let start = 1;
    if (from || to) {
      const exit = path.findIndex((p) => !crossesInterior(box, p, p));
      if (from && to) {
        expect(exit, 'left a common ancestor').toBe(-1);
        continue;
      }
      // A folded span can cross a portal without a vertex on the boundary.
      expect(exit).toBeGreaterThan(0);
      const a = path[exit - 1]!;
      const b = path[exit]!;
      const { point, neighbor } = crossing(box, from ? target : source, regions);
      const hit = {
        u: Math.max(box.u, Math.min(box.u + box.spanU, b.u)),
        v: Math.max(box.v, Math.min(box.v + box.spanV, b.v)),
      };
      expect(hit, edge.id + ' boundary crossing').toEqual(point);
      if (neighbor) {
        expect(crossesInterior(neighbor, a, b), edge.id + ' must cross directly').toBe(true);
      }
      start = exit + 1;
    }
    for (let i = start; i < path.length; i++) {
      if (crossesInterior(box, path[i - 1]!, path[i]!)) {
        throw new Error(`${edge.id} crosses obstacle at (${box.u}, ${box.v})`);
      }
    }
  }
}

const root = { id: 'r', parentId: null };
const tight = { gap: 1, padding: 1, reserveRatio: 0, minFreeSlots: 0 };
const a = { id: 'a', containerId: 'r' };
const b = { id: 'b', containerId: 'r' };

function edge(id: string, from: string, to: string, out?: string, into?: string): Edge {
  return {
    id,
    directed: true,
    source: out ? { entityId: from, portId: out } : { entityId: from },
    target: into ? { entityId: to, portId: into } : { entityId: to },
  };
}

function reverse(e: Edge): Edge {
  return { ...e, id: e.id + '-reverse', source: e.target, target: e.source };
}

function routed(router: EdgeRouter, e: Edge) {
  const result = router.route(e.id);
  if (result.status !== 'routed') {
    throw new Error(`Unexpected block for ${e.id}`);
  }
  expect(result.edge).toStrictEqual(e);
  expect(result.route.edgeId).toBe(e.id);
  return result.route.points;
}

function checkBothWays(layout: GraphLayout, router: EdgeRouter, e: Edge, input?: LayoutGraph) {
  const points = routed(router, e);
  checkGeometry(layout, e, points, input);
  expect(routed(router, reverse(e))).toEqual(points.toReversed());
  return points;
}

it('leaves the named side at a corner and folds a loop without losing its entrance', () => {
  const corner = { id: 'west', side: 'uMin', u: 0, v: 0, z: 1 } as const;
  const ports: Port[] = [
    corner,
    { ...corner, id: 'north', side: 'vMin' },
    { ...corner, id: 'same', z: 0 },
  ];
  const plain = edge('plain', 'a', 'b');
  const west = edge('west', 'a', 'b', 'west');
  const north = edge('north', 'a', 'b', 'north');
  const loop = edge('loop', 'a', 'a', 'west', 'north');
  const blocked = [edge('same', 'a', 'a', 'west', 'same'), edge('self', 'a', 'a')];
  const edges = [plain, west, north, loop];
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [{ ...a, ports }, b],
      landmarks: [],
      edges: [...edges, ...edges.map(reverse), ...blocked],
    },
    tight,
  );
  const router = createEdgeRouter(layout);
  expect(checkBothWays(layout, router, plain)).toEqual([
    { u: 1.5, v: 1 },
    { u: 1.5, v: 0.5 },
    { u: 3.5, v: 0.5 },
    { u: 3.5, v: 1 },
  ]);
  checkBothWays(layout, router, west);
  const wrongSide = checkBothWays(layout, router, north);
  expect(() => checkGeometry(layout, west, wrongSide)).toThrow('port normal');
  checkBothWays(layout, router, loop);
  for (const e of blocked) {
    expect(router.route(e.id)).toStrictEqual({ status: 'blocked', edge: e });
  }
});

it('rejects a shortcut through a footprint even when both port normals match', () => {
  // Keep the obstacle between the two endpoints during weighted placement.
  const e = { ...edge('across', 'a', 'b', 'out', 'in'), weight: 0 };
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        { ...a, ports: [{ id: 'out', side: 'uMax', u: 1, v: 0.5, z: 0 }] },
        { id: 'middle', containerId: 'r' },
        { ...b, ports: [{ id: 'in', side: 'uMin', u: 0, v: 0.5, z: 0 }] },
        { id: 'd', containerId: 'r' },
        { id: 'e', containerId: 'r' },
      ],
      landmarks: [],
      edges: [e, reverse(e)],
    },
    tight,
  );
  const points = checkBothWays(layout, createEdgeRouter(layout), e);
  expect(() => checkGeometry(layout, e, [points[0]!, points.at(-1)!])).toThrow('crosses obstacle');
});

it('crosses coincident container boundaries at the addressed port in both directions', () => {
  const e = edge('across', 'c', 'n', 'east');
  const blocked = [edge('root', 'r', 'n'), edge('inside', 'n', 's'), edge('same', 'u', 'c')];
  const layout = layoutGraph(
    {
      containers: [
        root,
        { id: 'u', parentId: 'r' },
        { id: 'c', parentId: 'u', ports: [{ id: 'east', side: 'uMax', u: 3, v: 1, z: 0 }] },
        { id: 's', parentId: 'r' },
      ],
      nodes: [{ id: 'n', containerId: 's' }],
      landmarks: [],
      edges: [e, reverse(e), ...blocked],
    },
    tight,
  );
  const router = createEdgeRouter(layout);
  const points = checkBothWays(layout, router, e);
  expect(points[0]).toEqual({ u: 4, v: 2 });
  expect(points[1]!.u).toBeGreaterThan(4);
  for (const candidate of blocked) {
    expect(router.route(candidate.id)).toStrictEqual({ status: 'blocked', edge: candidate });
  }
});

it('blocks container self-loops and mixed parent-to-direct edges, and routes container siblings', () => {
  const cLoop = edge('c-loop', 'c1', 'c1', 'east', 'south');
  const mixedDirect = edge('mixed-direct', 'r', 'direct');
  const sibEastWest = edge('sib-ew', 'c1', 'c2', 'east', 'west');
  const sibSouthTop = edge('sib-st', 'c1', 'c2', 'south', 'top');
  const layout = layoutGraph(
    {
      containers: [
        root,
        {
          id: 'c1',
          parentId: 'r',
          ports: [
            { id: 'east', side: 'uMax', u: 3, v: 1, z: 0 },
            { id: 'south', side: 'vMax', u: 1, v: 3, z: 0 },
          ],
        },
        {
          id: 'c2',
          parentId: 'r',
          ports: [
            { id: 'west', side: 'uMin', u: 0, v: 1, z: 0 },
            { id: 'top', side: 'vMin', u: 1, v: 0, z: 0 },
          ],
        },
      ],
      nodes: [{ id: 'direct', containerId: 'r' }],
      landmarks: [],
      edges: [
        cLoop,
        mixedDirect,
        sibEastWest,
        reverse(sibEastWest),
        sibSouthTop,
        reverse(sibSouthTop),
      ],
    },
    tight,
  );
  const router = createEdgeRouter(layout);
  expect(router.route(cLoop.id)).toStrictEqual({ status: 'blocked', edge: cLoop });
  expect(router.route(mixedDirect.id)).toStrictEqual({ status: 'blocked', edge: mixedDirect });
  checkBothWays(layout, router, sibEastWest);
  checkBothWays(layout, router, sibSouthTop);
});

it('keeps parallel edges and shared branches distinct on a frozen mixed layout', () => {
  const first = {
    ...edge('__proto__', 'b:r', '__proto__', '__proto__', 'in'),
    directed: false,
    weight: 2.5,
    metadata: { group: 'first' },
  };
  const second = edge('b:r', 'b:r', 'p:r', '__proto__', 'in');
  const parallel = { ...first, directed: true, id: 'parallel' };
  const marker = edge('marker', 'wide', 'p:r');
  const between = edge('between', 'other', 'deep');
  const pairs = [first, second, marker, between];
  const graph: LayoutGraph = {
    containers: [
      { id: 'deep', parentId: 'side' },
      { id: 'side', parentId: 'r' },
      { id: 'other', parentId: 'r' },
      root,
    ],
    nodes: [
      {
        id: 'b:r',
        containerId: 'r',
        ports: [{ id: '__proto__', side: 'uMax', u: 1, v: 0.3, z: 1 }],
      },
      {
        id: '__proto__',
        containerId: 'deep',
        ports: [{ id: 'in', side: 'vMax', u: 0, v: 1, z: 0 }],
      },
      { id: 'p:r', containerId: 'other', ports: [{ id: 'in', side: 'uMin', u: 0, v: 1, z: 0 }] },
    ],
    landmarks: [{ id: 'wide', kind: 'test', containerId: 'r', footprint: [5, 2] }],
    edges: [...pairs, ...pairs.map(reverse), parallel],
  };
  const layout = layoutGraph(graph);
  function freeze(value: unknown) {
    if (value && typeof value === 'object') {
      Object.freeze(value);
      Object.values(value).forEach(freeze);
    }
  }
  freeze(layout);
  const router = createEdgeRouter(layout);
  expect(router.route(first.id).edge).toBe(layout.scene.edges[0]);
  const original = checkBothWays(layout, router, first);
  const before = structuredClone(original);
  const branch = checkBothWays(layout, router, second);
  expect(branch.slice(0, 4)).toEqual(before.slice(0, 4));
  expect(branch.at(-1)).not.toEqual(before.at(-1));
  checkBothWays(layout, router, marker);
  checkBothWays(layout, router, between);
  expect(routed(router, parallel)).toEqual(before);
  expect(() => router.route('missing')).toThrow();
  expect(() => router.route(null as unknown as string)).toThrow();
  expect(routed(router, first)).toEqual(before);
  expect(original).toEqual(before);
  // Mutating a returned route must not affect subsequent calls.
  const mutable = routed(router, first) as { u: number; v: number }[];
  mutable[0]!.u = -999;
  mutable.pop();
  expect(routed(router, first)).toEqual(before);
  expect(layout.scene.routes).toEqual([]);
  expect(layout.scene.corridors).toEqual([]);
  for (const nodes of [graph.nodes, graph.nodes.map((n) => ({ ...n, attributes: { value: 7 } }))]) {
    const next = createEdgeRouter(layoutGraph({ ...graph, nodes }));
    expect(routed(next, second)).toEqual(branch);
    expect(routed(next, first)).toEqual(before);
  }
});

function faces(width: number, height: number): Port[] {
  return [
    { id: 'left', side: 'uMin', u: 0, v: 0, z: 0 },
    { id: 'right', side: 'uMax', u: width, v: height, z: 0 },
    { id: 'top', side: 'vMin', u: 0, v: 0, z: 1 },
    { id: 'bottom', side: 'vMax', u: width, v: height, z: 1 },
    { id: 'left-in', side: 'uMin', u: 0, v: 0.2, z: 1 },
    { id: 'right-in', side: 'uMax', u: width, v: 0.25, z: 1 },
    { id: 'top-in', side: 'vMin', u: 0.7, v: 0, z: 0 },
    { id: 'bottom-in', side: 'vMax', u: 0.5, v: height, z: 0 },
  ];
}

it('clears shelves, grid cells and unrelated branches at unequal depths on every face', () => {
  for (const depth of [0, 1, 4]) {
    const containers = Array.from({ length: depth }, (_, i) => ({
      id: 'c' + i,
      parentId: i ? 'c' + (i - 1) : 'r',
    }));
    const nodes = [root, ...containers].flatMap(({ id }) =>
      (
        [
          [5, 2],
          [1, 7],
          [1, 1],
          [1, 1],
          [1, 1],
          [1, 1],
        ] as const
      ).map((footprint, i) => ({
        id: id + '-' + i,
        containerId: id,
        footprint,
        ports: faces(footprint[0], footprint[1]),
      })),
    );
    const ends = ['r-0', 'r-2', nodes.at(-1)!.id];
    const edges = ends.flatMap((id, k) =>
      faces(1, 1).flatMap(({ id: from }, i) =>
        faces(1, 1).map(({ id: to }, j) =>
          edge(`${k}-${i}-${j}`, id, k === 2 ? 'r-3' : 'r-1', from, to),
        ),
      ),
    );
    edges.push(edge('grid', 'r-3', 'r-4'));
    const graph = {
      containers: [root, ...containers, { id: 'unrelated', parentId: 'r' }],
      nodes,
      landmarks: [
        { id: 'marker', kind: 'm', containerId: 'unrelated', footprint: [7, 4] as const },
      ],
      edges: [...edges, ...edges.map(reverse)],
    };
    const layout = layoutGraph(graph, {
      ...tight,
      origin: { u: 1_000_000, v: -1_000_000 },
    });
    const router = createEdgeRouter(layout);
    for (const e of edges) {
      checkBothWays(layout, router, e);
    }
  }
});

it('blocks lost offsets without poisoning representable edges', () => {
  const ordinary = edge('ordinary', 'a', 'b');
  const far = edge('far', 'a', 'c');
  const tiny = edge('tiny', 'a', 'b', 'almost');
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        { ...a, ports: [{ id: 'almost', side: 'vMin', u: 1e-17, v: 0, z: 0 }] },
        b,
        { id: 'c', containerId: 'r' },
        { id: 'd', containerId: 'r' },
        { id: 'e', containerId: 'r' },
      ],
      landmarks: [],
      edges: [far, reverse(far), tiny, reverse(tiny), ordinary, reverse(ordinary)],
    },
    { ...tight, origin: { u: 2 ** 52 - 5, v: 0 } },
  );
  const router = createEdgeRouter(layout);
  for (const e of [far, reverse(far), tiny, reverse(tiny)]) {
    expect(router.route(e.id)).toStrictEqual({ status: 'blocked', edge: e });
  }
  checkBothWays(layout, router, ordinary);
});

it('checks half-lanes before folding a retrace between facing ports', () => {
  // Keep the obstacle between the two endpoints during weighted placement.
  const e = { ...edge('across', 'a', 'b', 'out', 'in'), weight: 0 };
  const graph: LayoutGraph = {
    containers: [root],
    nodes: [
      { ...a, ports: [{ id: 'out', side: 'uMax', u: 1, v: 0, z: 0 }] },
      { ...b, ports: [{ id: 'in', side: 'uMin', u: 0, v: 0, z: 0 }] },
    ],
    landmarks: [],
    edges: [e],
  };
  expect(routed(createEdgeRouter(layoutGraph(graph, tight)), e)).toEqual([
    { u: 2, v: 1 },
    { u: 3, v: 1 },
  ]);
  const distant = layoutGraph(graph, { ...tight, origin: { u: 0, v: 2 ** 52 } });
  expect(createEdgeRouter(distant).route(e.id)).toStrictEqual({ status: 'blocked', edge: e });
});

it('blocks a folded span in both directions when only one order loses the seam parameter', () => {
  const e = edge('seam', 'a', 'b', 'near');
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        {
          ...a,
          footprint: [15, 90],
          ports: [{ id: 'near', side: 'vMin', u: 14.999999999999998, v: 0, z: 0 }],
        },
        { ...b, footprint: [64, 90] },
      ],
      landmarks: [],
      edges: [e, reverse(e)],
    },
    tight,
  );
  const router = createEdgeRouter(layout);
  for (const candidate of layout.scene.edges) {
    expect(router.route(candidate.id)).toStrictEqual({ status: 'blocked', edge: candidate });
  }
});

it('blocks a loop whose distinct world endpoints coincide in their only chunk', () => {
  const loop = edge('loop', 'a', 'a', 'left', 'near');
  const ordinary = edge('ordinary', 'a', 'b');
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        {
          ...a,
          ports: [
            { id: 'left', side: 'vMin', u: 0, v: 0, z: 0 },
            { id: 'near', side: 'vMin', u: 1e-17, v: 0, z: 0 },
          ],
        },
        b,
      ],
      landmarks: [],
      edges: [ordinary, loop, reverse(loop)],
    },
    { ...tight, origin: { u: -1, v: 0 } },
  );
  const router = createEdgeRouter(layout);
  checkGeometry(layout, ordinary, routed(router, ordinary));
  for (const candidate of [loop, reverse(loop)]) {
    expect(router.route(candidate.id)).toStrictEqual({ status: 'blocked', edge: candidate });
  }
});

function north(id: string, u: number): Port {
  return { id, u, v: 0, z: 0, side: 'vMin' };
}

function checkPorts(nodes: LayoutGraph['nodes'], u: number, valid: Edge[], blocked: Edge[]) {
  const edges = [...valid, ...blocked];
  const layout = layoutGraph(
    { containers: [root], nodes, landmarks: [], edges: [...edges, ...edges.map(reverse)] },
    { ...tight, origin: { u, v: 0 } },
  );
  const router = createEdgeRouter(layout);
  for (const e of valid) {
    checkBothWays(layout, router, e);
  }
  for (const e of [...blocked, ...blocked.map(reverse)]) {
    expect(router.route(e.id)).toStrictEqual({ status: 'blocked', edge: e });
  }
}

it('blocks lost fixed coordinates when two different faces meet at the same packed corner', () => {
  checkPorts(
    [
      {
        ...a,
        ports: [
          { id: 'west', side: 'uMin', u: 0, v: 0, z: 0 },
          north('near', 1e-17),
          north('decimal', 0.1),
        ],
      },
      b,
    ],
    -1,
    [edge('visible', 'a', 'a', 'decimal', 'west')],
    [edge('collapsed', 'a', 'a', 'near', 'west')],
  );
});

it('keeps decimal ports but blocks an offset rounded to another interior exit', () => {
  const half = edge('half', 'a', 'b', 'half');
  const decimal = edge('decimal', 'a', 'b', 'decimal');
  const nodes = [{ ...a, ports: [north('half', 0.5), north('decimal', 0.7)] }, b];
  checkPorts(nodes, 1_000_000, [half, decimal], []);
  checkPorts(nodes, 2 ** 51, [half], [decimal]);
  checkPorts(
    [
      { ...a, footprint: [3, 4], ports: [north('half', 0.5), north('one', 1)] },
      { ...b, footprint: [3, 4], ports: [north('one', 1)] },
    ],
    2 ** 52,
    [edge('one', 'a', 'b', 'one', 'one')],
    [edge('half', 'a', 'b', 'half', 'one'), edge('center', 'a', 'b', undefined, 'one')],
  );
});

it('checks the actual local cut when the reverse parameter is just below one', () => {
  checkPorts(
    [
      { id: 'z', containerId: 'r', footprint: [13, 62] },
      { ...a, footprint: [1, 61], ports: [north('near', 0.999999999999999)] },
      { ...b, footprint: [3, 60], ports: [north('far', 2.8)] },
    ],
    -15,
    [],
    [edge('cut', 'a', 'b', 'near', 'far')],
  );
});

it('distinguishes a loop only if the packed endpoint words differ', () => {
  const ports = [north('a', 0.1), north('b', 0.1000000000000003), north('c', 0.1000000000000005)];
  checkPorts(
    [{ ...a, ports }],
    0,
    [edge('visible', 'a', 'a', 'a', 'c')],
    [edge('collapsed', 'a', 'a', 'a', 'b')],
  );
});

it('blocks distinct high words whose low words restore the same endpoint', () => {
  const mid = 0.5 + 2 ** -24;
  const ports = [
    north('a', mid),
    north('b', mid + Number.EPSILON),
    north('c', mid + 16 * Number.EPSILON),
  ];
  checkPorts(
    [{ ...a, ports }],
    0,
    [edge('distinct', 'a', 'a', 'a', 'c')],
    [edge('tie', 'a', 'a', 'a', 'b')],
  );
});

it.each([0, 1, 2, 3, 4, 5])(
  'routes every object pair through the correct faces in both directions on map %i',
  (seed) => {
    // Start with a square grid, including diagonal corner contacts. Then vary shelf
    // lengths, direct blocks, depth and reserve while retaining an exact wrapper.
    const containers = [
      { id: 'leaf', parentId: 'c0' },
      ...Array.from({ length: 9 }, (_, i) => ({
        id: 'c' + i,
        parentId: !seed || i < 6 ? 'r' : i < 8 ? 'c1' : 'c6',
      })),
      root,
    ];
    const owners = containers.filter(({ id }) => id !== 'c0' && id !== (seed ? 'c2' : 'r'));
    const objects = owners.map(({ id }, i) => {
      const width = seed && i % 2 === 0 ? 1 + ((i + seed) % 4) : 1;
      const height = seed && i % 3 !== 2 ? 1 + ((i * 3 + seed) % 5) : 1;
      return {
        id: 'n' + i,
        containerId: id,
        footprint: [width, height] as const,
        ports: faces(width, height),
      };
    });
    const pairs = objects.flatMap((source, i) =>
      objects
        .slice(i + 1)
        .map((target, j) =>
          edge(
            source.id + '-' + target.id,
            source.id,
            target.id,
            source.ports[(seed + j) % source.ports.length]!.id,
            target.ports[(seed + i) % target.ports.length]!.id,
          ),
        ),
    );
    const graph = {
      containers,
      nodes: objects.slice(1),
      landmarks: [{ ...objects[0]!, kind: 'fixture' }],
      edges: [...pairs, ...pairs.map(reverse)],
    };
    const modes: PlacementMode[] = ['separated', 'continuous', 'docked'];
    const parents = ['r', 'c1', 'c6'];
    for (const mode of [...modes, 'mixed'] as const) {
      const layout = layoutGraph(graph, {
        ...tight,
        minFreeSlots: seed % 3,
        origin: { u: 16 - seed, v: -32 + seed },
        placementMode: ({ id }) =>
          mode === 'mixed' ? modes[(seed + parents.indexOf(id)) % modes.length]! : mode,
      });
      const router = createEdgeRouter(layout);
      for (const e of pairs) {
        checkBothWays(layout, router, e, graph);
      }
    }
  },
);

it('rejects a straight shortcut through a closed wall even with matching port normals', () => {
  const e = edge('wall', 'x', 'y', 'out', 'in');
  const layout = layoutGraph(
    {
      containers: [root, { id: 'a', parentId: 'r' }, { id: 'b', parentId: 'r' }],
      nodes: [
        {
          id: 'x',
          containerId: 'a',
          footprint: [1, 3],
          ports: [{ id: 'out', side: 'uMax', u: 1, v: 1, z: 0 }],
        },
        {
          id: 'y',
          containerId: 'b',
          footprint: [1, 3],
          ports: [{ id: 'in', side: 'uMin', u: 0, v: 1, z: 0 }],
        },
      ],
      landmarks: [],
      edges: [e, reverse(e)],
    },
    { ...tight, placementMode: () => 'docked' },
  );
  const points = checkBothWays(layout, createEdgeRouter(layout), e);
  expect(() => checkGeometry(layout, e, [points[0]!, points.at(-1)!])).toThrow('boundary crossing');
});
