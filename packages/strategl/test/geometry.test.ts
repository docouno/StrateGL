import { expect, it, vi } from 'vitest';
import * as grid from '../src/layout/grid.js';
import { packGraphColumns } from '../src/layout/pack.js';
import { packScene, type SceneSnapshot } from '../src/layout.js';
import { sampleScene } from './scene-fixture.js';

it('stores a boundary-straddling landmark once with its complete closed bounds and far-side port', () => {
  const s = sampleScene();
  const packed = packScene(s);
  const owners = packed.chunks.filter((c) => c.landmarks.u.length);
  expect(owners).toHaveLength(1);
  const owner = owners[0]!;
  expect([owner.cellU, owner.cellV]).toEqual([-1, 0]);
  expect(Array.from(owner.origin)).toEqual([-16, 0, 0]);
  expect(Array.from(owner.landmarks.entityIndex)).toEqual([0]);
  expect(owner.bounds).toEqual({ minU: -1, minV: 15, minZ: 2, maxU: 2, maxV: 17, maxHeightZ: 6 });
  const port = packed.landmarks[0]!.ports[0]!;
  expect([
    owner.origin[0]! + owner.landmarks.u[0]! + port.u,
    owner.origin[1]! + owner.landmarks.v[0]! + port.v,
    owner.landmarks.baseZ[0]! + port.z,
  ]).toEqual([2, 16, 2 + 1 / 64]);
  expect(packed.fragments[0]!.bounds).toEqual({
    minU: -1,
    minV: 0,
    minZ: 0,
    maxU: 2,
    maxV: 17,
    maxHeightZ: 6,
  });
});

it.each([
  [1, 15.5, 0, 16.5],
  [3, 16, 1, 19],
  [3, 14.5, 0, 17.5],
])('assigns a %s-wide node at %s to a single owner', (spanU, u, cell, maxU) => {
  const s = sampleScene();
  const packed = packScene({
    ...s,
    nodes: [{ ...s.nodes[0]!, footprint: [spanU, 1] }],
    placements: [{ ...s.placements[0]!, u, v: 31.5 }, s.placements[1]!],
  });
  const owners = packed.chunks.filter((c) => c.nodes.u.length);
  expect(owners).toHaveLength(1);
  const owner = owners[0]!;
  expect([
    owner.cellU,
    owner.cellV,
    owner.nodes.u.length,
    owner.bounds.maxU,
    owner.bounds.maxV,
  ]).toEqual([cell, 1, 1, maxU, 32.5]);
});

function sections(snapshot: SceneSnapshot, index: number) {
  const source = snapshot.corridorSpans;
  return snapshot.chunks
    .flatMap((c) =>
      Array.from(c.corridors.spanIndex, (span, row) => {
        const start = source.startU[span]!;
        const end = source.endU[span]!;
        const t0 = c.corridors.t0[row]!;
        const t1 = c.corridors.t1[row]!;
        return {
          span,
          t0,
          t1,
          path: c.corridors.pathIndex[row],
          owner: c.cellU,
          from: t0 === 0 ? start : start + (end - start) * t0,
          to: t1 === 1 ? end : start + (end - start) * t1,
        };
      }),
    )
    .filter((piece) => piece.path === index)
    .sort((a, b) => a.span - b.span || a.t0 - b.t0);
}

it('splits ground and directed sections at the exact grid boundary for a fractional origin', () => {
  const s = sampleScene();
  const origin = { u: 0.1, v: 0 };
  const b = origin.u + 4 * 16;
  const left = b - 2 ** -46; // Adjacent binary64 below B(4).
  expect(Math.floor((b - origin.u) / 16)).toBe(3);
  const intervals = [
    [b, b + 1],
    [b + 1, b],
    [b - 1, b + 1],
    [b + 1, b - 1],
    [b + 33, b - 17],
  ];
  const snapshot = packScene({
    ...s,
    origin,
    placements: [
      { ...s.placements[0]!, u: left },
      { ...s.placements[1]!, u: b },
    ],
    fragments: [{ ...s.fragments[0]!, u: b, spanU: 18 }],
    routes: [],
    corridors: intervals.map(([lo, hi], i) => ({
      id: `line${i}`,
      points: [
        { u: lo!, v: 32 },
        { u: hi!, v: 32 },
      ],
    })),
  });
  expect(snapshot.chunks.find((c) => c.nodes.u.length)?.cellU).toBe(3);
  expect(snapshot.chunks.find((c) => c.landmarks.u.length)?.cellU).toBe(4);
  expect(snapshot.chunks.find((c) => c.landmarks.u.length)?.landmarks.u[0]).toBe(0);
  expect(
    snapshot.chunks
      .filter((c) => c.ground.minU.length)
      .map((c) => [c.cellU, c.ground.minU[0], c.ground.maxU[0]]),
  ).toEqual([
    [4, 0, 16],
    [5, 0, 2],
  ]);
  const owners = intervals.map((_, i) => sections(snapshot, i).map((p) => p.owner));
  expect(owners).toEqual([[4], [4], [3, 4], [4, 3], [6, 5, 4, 3, 2]]);
  for (const [i, [start, end]] of intervals.entries()) {
    const pieces = sections(snapshot, i);
    expect(pieces[0]!.from).toBeCloseTo(start!, 12);
    expect(pieces.at(-1)!.to).toBeCloseTo(end!, 12);
    expect(pieces.reduce((sum, p) => sum + Math.abs(p.to - p.from), 0)).toBeCloseTo(
      Math.abs(end! - start!),
      12,
    );
    for (let n = 1; n < pieces.length; n++) {
      expect(pieces[n - 1]!.to).toBeCloseTo(pieces[n]!.from, 12);
      expect(pieces[n - 1]!.t1).toBe(pieces[n]!.t0);
    }
  }
  expect(
    snapshot.chunks
      .filter((c) => c.cellV === 2)
      .every((c) => c.bounds.minV === 32 && c.bounds.maxV === 32),
  ).toBe(true);
});

it.each([-1_000_000, 1_000_000])('keeps 1/64 local offsets exact at world origin %i', (offset) => {
  const s = sampleScene();
  const u = offset + 1 / 64,
    v = -offset + 1 / 64;
  expect(Math.fround(u)).toBe(offset);
  const snapshot = packScene({
    ...s,
    origin: { u: offset, v: -offset },
    edges: [],
    routes: [],
    landmarks: [],
    fragments: [{ ...s.fragments[0]!, u: offset, v: -offset }],
    placements: [{ ...s.placements[0]!, u, v }],
  });
  const c = snapshot.chunks[0]!;
  expect([c.nodes.u[0], c.nodes.v[0]]).toEqual([1 / 64, 1 / 64]);
  expect([c.origin[0]! + c.nodes.u[0]!, c.origin[1]! + c.nodes.v[0]!]).toEqual([u, v]);
});

it('bounds include decoded coordinates when a decimal rounds outwards', () => {
  const s = sampleScene();
  const u = 16.1;
  const snapshot = packScene({
    ...s,
    placements: [{ ...s.placements[0]!, u, v: 32.1 }, s.placements[1]!],
  });
  const owner = snapshot.chunks.find((c) => c.nodes.u.length)!;
  expect(owner.nodes.u[0]).toBe(Math.fround(u - 16));
  expect(owner.bounds.maxU).toBeGreaterThanOrEqual(16 + owner.nodes.u[0]! + 1);
  expect(owner.bounds.maxU).toBeGreaterThan(u + 1);
});

it('owns a single-ULP section by its interval in either direction', () => {
  const s = sampleScene();
  const origin = { u: 0.1, v: 0 };
  const b = origin.u + 64;
  const next = b + 2 ** -46;
  const snapshot = packScene({
    ...s,
    origin,
    corridors: [
      [b, next],
      [next, b],
    ].map(([from, to], i) => ({
      id: String(i),
      points: [
        { u: from!, v: 5 },
        { u: to!, v: 5 },
      ],
    })),
  });
  expect(sections(snapshot, 0)).toEqual([
    { span: 0, t0: 0, t1: 1, path: 0, owner: 4, from: b, to: next },
  ]);
  expect(sections(snapshot, 1)).toEqual([
    { span: 1, t0: 0, t1: 1, path: 1, owner: 4, from: next, to: b },
  ]);
});

it('preserves a path section too short for rounded local endpoints', () => {
  const boundary = 1_000_016;
  const start = boundary - 2 ** -33;
  const end = boundary + 1 / 64;
  expect(Math.fround(start - 1_000_000)).toBe(Math.fround(boundary - 1_000_000));
  const snapshot = packScene({
    origin: { u: 1_000_000, v: 0 },
    containers: [],
    placements: [],
    fragments: [],
    edges: [],
    routes: [],
    landmarks: [],
    nodes: [],
    corridors: [
      {
        id: 'precise',
        points: [
          { u: start, v: 0 },
          { u: end, v: 0 },
        ],
      },
    ],
  });
  const pieces = sections(snapshot, 0);
  expect(pieces.map((piece) => piece.owner)).toEqual([0, 1]);
  expect(pieces[0]).toMatchObject({ from: start, to: boundary });
  expect(pieces[1]).toMatchObject({ from: boundary, to: end });
  expect(pieces[0]!.t1).toBe(pieces[1]!.t0);
});

it.each([
  [1, 2049, 1],
  [2049, 1, 1],
  [4, 4, 129],
])('pauses while expanding %s by %s ground cells, fragment count %s', (width, depth, count) => {
  const containers = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    parentId: i ? String(i - 1) : null,
  }));
  const { origin, fragments } = sampleScene();
  const steps = packGraphColumns(
    {
      origin,
      containers,
      fragments: containers.map(({ id, parentId }) => ({
        ...fragments[0]!,
        fragmentId: id,
        logicalContainerId: id,
        spatialHostId: parentId ?? id,
        spanU: width * 16 - 1,
        spanV: depth * 16 - 2,
      })),
      fragmentOwners: Uint32Array.from(containers, (_, i) => i),
      leaves: [],
      portalLinks: [],
      groups: [],
      links: {
        offsets: new Uint32Array(1),
        peers: new Uint32Array(0),
        weights: new Float64Array(0),
      },
    },
    {
      nodeCount: 0,
      landmarkCount: 0,
      spanU: new Uint32Array(0),
      spanV: new Uint32Array(0),
      envelopes: new Float64Array(0),
    },
  );
  // Only count steps that convert ground coordinates, excluding later column writes.
  const coordinates = vi.spyOn(grid, 'local');
  let batches = 0;
  let result = steps.next();
  while (!result.done) {
    if (coordinates.mock.calls.length) {
      batches++;
    }
    coordinates.mockClear();
    result = steps.next();
  }
  expect(batches).toBeGreaterThan(1);
  expect(result.value.snapshot.chunks).toHaveLength(width * depth);
  const last = result.value.snapshot.chunks.at(-1)!.ground;
  expect(last.fragmentIndex).toHaveLength(count);
  expect([last.fragmentIndex.at(-1), last.maxU.at(-1), last.maxV.at(-1)]).toEqual([
    count - 1,
    15,
    14,
  ]);
});

it('rejects impossible chunk counts before enumerating ground or path slices', () => {
  const s = sampleScene();
  const enumerate = vi.spyOn(grid, 'readSlice').mockImplementation(() => {
    throw new Error('Started enumeration');
  });
  expect(() =>
    packScene({ ...s, fragments: [{ ...s.fragments[0]!, spanU: 16 * 65536, spanV: 16 * 65536 }] }),
  ).toThrow(/chunk count/);
  expect(() =>
    packScene({
      origin: s.origin,
      nodes: [],
      landmarks: [],
      containers: [],
      placements: [],
      fragments: [],
      edges: [],
      routes: [],
      corridors: [
        {
          id: 'long',
          points: [
            { u: 0, v: 32 },
            { u: 2 ** 36, v: 32 },
          ],
        },
      ],
    }),
  ).toThrow(/chunk count/);
  expect(enumerate).not.toHaveBeenCalled();
});

it('includes the decoded height of a port on the upper edge in the owner and fragment bounds', () => {
  const s = sampleScene();
  const height = 0.9 * 2 ** 30;
  const snapshot = packScene({
    ...s,
    landmarks: [],
    edges: [],
    routes: [],
    nodes: [{ ...s.nodes[0]!, ports: [{ id: 'top', side: 'uMin', u: 0, v: 0, z: height }] }],
    placements: [{ ...s.placements[0]!, baseZ: 0.1 * 2 ** 30, heightEnvelope: height }],
  });
  const owner = snapshot.chunks[0]!;
  const portZ = owner.nodes.baseZ[0]! + snapshot.nodes[0]!.ports[0]!.z;
  expect(portZ).toBeGreaterThan(2 ** 30 + 1);
  expect(owner.bounds.maxHeightZ).toBeGreaterThanOrEqual(portZ);
  expect(snapshot.fragments[0]!.bounds.maxHeightZ).toBeGreaterThanOrEqual(portZ);
});

it('checks the total sections of a whole path before expanding any ground or path', () => {
  const s = sampleScene();
  const enumerate = vi.spyOn(grid, 'readSlice').mockImplementation(() => {
    throw new Error('Started enumeration');
  });
  const points = [
    { u: 0, v: 0 },
    { u: 34359738384, v: 0 },
    { u: 0, v: 0 },
  ];
  const edge = { ...s.edges[0]!, source: { entityId: 'root' }, target: { entityId: 'b' } };
  expect(() => packScene({ ...s, edges: [edge], routes: [{ edgeId: edge.id, points }] })).toThrow(
    /path section count/,
  );
  expect(() =>
    packScene({
      ...s,
      corridors: [
        {
          id: 'first',
          points: [
            { u: 0, v: 0 },
            { u: 16, v: 0 },
          ],
        },
        { id: 'too long', points },
      ],
    }),
  ).toThrow(/path section count/);
  expect(enumerate).not.toHaveBeenCalled();
});

it('counts distinct chunk owners when several valid ranges could overflow the output array', () => {
  const s = sampleScene();
  const enumerate = vi.spyOn(grid, 'readSlice').mockImplementation(() => {
    throw new Error('Started enumeration');
  });
  const half = 2 ** 35;
  const empty = {
    ...s,
    nodes: [],
    landmarks: [],
    edges: [],
    routes: [],
    fragments: [],
    placements: [],
    containers: [],
  };
  const path = (lastU: number) => ({
    id: 'p',
    points: [
      { u: 0, v: 0 },
      { u: half, v: 0 },
      { u: lastU, v: 0 },
    ],
  });
  expect(() => packScene({ ...empty, corridors: [path(2 * half)] })).toThrow(/chunk count/);
  expect(enumerate).not.toHaveBeenCalled();
  // Same section count, but the return leg reuses every owner. Stop before allocation.
  expect(() => packScene({ ...empty, corridors: [path(0)] })).toThrow('Started enumeration');
});
