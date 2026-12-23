import { expect, it } from 'vitest';
import { layoutGraph, type Edge, type GraphLayout, type Point } from '../src/layout.js';
import { checkGeometry, reference } from './route-oracle.js';

const root = { id: 'r', parentId: null };
const tight = { reserveRatio: 0, minFreeSlots: 0 };

function pair(from: string, to: string, portId?: string): Edge[] {
  const source = { entityId: from, portId: 'p' };
  const target = portId ? { entityId: to, portId } : { entityId: to };
  return [
    { id: 'forward', source, target, directed: true, weight: 0 },
    { id: 'back', source: target, target: source, directed: true, weight: 0 },
  ];
}

function verify(layout: GraphLayout, path: Point[], failure?: string) {
  for (const [i, edge] of layout.scene.edges.entries()) {
    const check = () => checkGeometry(layout, edge, i ? path.toReversed() : path);
    if (failure) {
      expect(check).toThrow(failure);
      expect(reference(layout, edge)).toBe(Infinity);
    } else {
      check();
      expect(Number.isFinite(reference(layout, edge))).toBe(true);
    }
  }
}

it('keeps reference turns off room boundaries when an inset rounds to an integer', () => {
  for (const u of [2 ** 52, -(2 ** 52) - 128]) {
    for (const padding of [1, 2]) {
      const layout = layoutGraph(
        {
          containers: [root, { id: 'a', parentId: 'r' }, { id: 'b', parentId: 'r' }],
          nodes: [
            {
              id: 'left',
              containerId: 'a',
              footprint: [3, 3],
              ports: [{ id: 'p', side: 'uMin', u: 0, v: 1.5, z: 0 }],
            },
            {
              id: 'right',
              containerId: 'b',
              footprint: [3, 3],
              ports: [{ id: 'p', side: 'uMax', u: 3, v: 1.5, z: 0 }],
            },
          ],
          landmarks: [],
          edges: pair('left', 'right', 'p'),
        },
        { ...tight, padding, origin: { u, v: 0 }, placementMode: () => 'continuous' },
      );
      // Only a two-unit margin leaves an integer strictly inside it.
      for (const edge of layout.scene.edges) {
        expect(Number.isFinite(reference(layout, edge))).toBe(padding === 2);
      }
    }
  }
});

it('cannot replace a lost outside lane by following an exposed edge between two turns', () => {
  for (const u of [0, 2 ** 52, -(2 ** 52) - 128]) {
    const layout = layoutGraph(
      {
        containers: [
          root,
          { id: 'a', parentId: 'r' },
          { id: 'b', parentId: 'r', ports: [{ id: 'p', side: 'vMin', u: 4, v: 0, z: 0 }] },
          { id: 'c', parentId: 'r' },
        ],
        nodes: [
          { id: 'x', containerId: 'a', footprint: [2, 3] },
          { id: 'y', containerId: 'b', footprint: [2, 4] },
          {
            id: 'z',
            containerId: 'c',
            footprint: [1, 2],
            ports: [{ id: 'p', side: 'vMax', u: 0, v: 2, z: 0 }],
          },
        ],
        landmarks: [],
        edges: pair('z', 'b', 'p'),
      },
      { ...tight, padding: 1, origin: { u, v: 0 }, placementMode: () => 'continuous' },
    );
    const lane = u + 12.5;
    verify(
      layout,
      [
        { u: u + 10, v: 4 },
        { u: u + 10, v: 5.5 },
        { u: lane, v: 5.5 },
        { u: lane, v: 0.5 },
        { u: u + 5, v: 0.5 },
        { u: u + 5, v: 1 },
      ],
      u === 0 ? undefined : 'along boundary',
    );
  }
});

it('requires the same clearance around a direct block and a child of the same size', () => {
  for (const owner of ['r', 'b']) {
    const containers = [root, { id: 'a', parentId: 'r' }];
    if (owner === 'b') {
      containers.push({ id: owner, parentId: 'r' });
    }
    for (const u of [0, 2 ** 52, -(2 ** 52) - 128]) {
      const layout = layoutGraph(
        {
          containers,
          nodes: [
            {
              id: 'x',
              containerId: 'a',
              footprint: [3, 3],
              ports: [{ id: 'p', side: 'vMax', u: 1, v: 3, z: 0 }],
            },
            {
              id: 'y',
              containerId: owner,
              footprint: [3, 3],
              ports: [{ id: 'p', side: 'uMin', u: 0, v: 1.5, z: 0 }],
            },
          ],
          landmarks: [],
          edges: pair('x', 'y', 'p'),
        },
        { ...tight, padding: 1, origin: { u, v: 0 }, placementMode: () => 'continuous' },
      );
      // The target needs a turn strictly between the left edge and the footprint.
      const lane = u === 0 ? 1.5 : u + 1;
      verify(
        layout,
        [
          { u: u + 3, v: 5 },
          { u: u + 3, v: 6.5 },
          { u: lane, v: 6.5 },
          { u: lane, v: 8.5 },
          { u: u + 2, v: 8.5 },
        ],
        u === 0 ? undefined : 'turn on boundary',
      );
    }
  }
});

it.each(['separated', 'continuous', 'docked'] as const)(
  'keeps an addressed container and its coincident child inside their common boundary in %s',
  (mode) => {
    const ports = [
      { id: 'p', side: 'vMin', u: 1, v: 0, z: 0 },
      { id: 'q', side: 'vMin', u: 2, v: 0, z: 0 },
    ] as const;
    for (const to of ['b', 'child']) {
      const layout = layoutGraph(
        {
          containers: [
            root,
            { id: 'b', parentId: 'r', ports },
            { id: 'child', parentId: 'b', ports },
            { id: 'c', parentId: 'r' },
          ],
          nodes: [],
          landmarks: [],
          edges: pair('b', to, 'q'),
        },
        { ...tight, placementMode: () => mode },
      );
      const { u, v } = layout.scene.fragments.find((f) => f.logicalContainerId === 'b')!;
      verify(
        layout,
        [
          { u: u + 1, v },
          { u: u + 1, v: v - 0.5 },
          { u: u + 2, v: v - 0.5 },
          { u: u + 2, v },
        ],
        'left common ancestor',
      );
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'allows an outward corner normal only past both neighbors in %s',
  (mode) => {
    for (const height of [2, 3]) {
      const v = height + 2;
      const layout = layoutGraph(
        {
          containers: [
            root,
            { id: 'a', parentId: 'r' },
            { id: 'b', parentId: 'r', ports: [{ id: 'p', side: 'vMax', u: 0, v, z: 0 }] },
          ],
          nodes: [
            { id: 'x', containerId: 'a', footprint: [1, 3] },
            { id: 'y', containerId: 'b', footprint: [1, height] },
          ],
          landmarks: [],
          edges: pair('b', 'x'),
        },
        { ...tight, placementMode: () => mode },
      );
      verify(
        layout,
        [
          { u: 5, v: v + 2 },
          { u: 5, v: 7.5 },
          { u: 1.5, v: 7.5 },
          { u: 1.5, v: 2.5 },
          { u: 3.5, v: 2.5 },
          { u: 3.5, v: 3 },
        ],
        height === 2 ? 'boundary crossing' : undefined,
      );
    }
  },
);

it.each([
  [1e-17, 0, false],
  [1e-17, -1, false],
  [0.7, 2 ** 51, false],
  [0.7, 0, true],
  [0.5, 2 ** 51, true],
] as const)('checks the individual port offset %s at origin %s', (offset, origin, valid) => {
  const layout = layoutGraph(
    {
      containers: [root],
      nodes: [
        { id: 'x', containerId: 'r', ports: [{ id: 'p', side: 'vMin', u: offset, v: 0, z: 0 }] },
        { id: 'y', containerId: 'r' },
      ],
      landmarks: [],
      edges: pair('x', 'y'),
    },
    { ...tight, origin: { u: origin, v: 0 } },
  );
  const a = origin + 1 + offset,
    b = origin + 3.5;
  verify(
    layout,
    [
      { u: a, v: 1 },
      { u: a, v: 0.5 },
      { u: b, v: 0.5 },
      { u: b, v: 1 },
    ],
    valid ? undefined : 'lost port offset',
  );
});

function nearSeam(offset: number) {
  return layoutGraph(
    {
      containers: [root, { id: 'a', parentId: 'r' }, { id: 'b', parentId: 'r' }],
      nodes: [
        { id: 'x', containerId: 'a', ports: [{ id: 'p', side: 'vMin', u: offset, v: 0, z: 0 }] },
        { id: 'y', containerId: 'a' },
      ],
      landmarks: [],
      edges: pair('x', 'y'),
    },
    { ...tight, origin: { u: -15, v: 0 }, padding: 14 },
  );
}

function acrossSeam(offset: number) {
  return [
    { u: offset, v: 15 },
    { u: offset, v: 14.5 },
    { u: 2.5, v: 14.5 },
    { u: 2.5, v: 15 },
  ];
}

it.each([
  [1 - 2 ** -53, true],
  [1 - 2 ** -50, true],
  [1 - 10 * 2 ** -53, false],
  [1 - 2 ** -49, false],
  [1, false],
] as const)('checks the world position of port %s near a chunk boundary', (offset, lost) => {
  // The chunk boundary is at 1. Subtracting the origin rounds the two
  // closest offsets up to 16, erasing a nonzero part of the path.
  verify(nearSeam(offset), acrossSeam(offset), lost ? 'lost port offset' : undefined);
});

it('rejects a cut that collapses only when interpolated from the opposite end', () => {
  // Both offsets survive packing. In reverse the cut parameter rounds
  // to a value that reconstructs the left endpoint instead of the seam.
  const offset = 1 - 9 * 2 ** -53;
  const layout = nearSeam(offset);
  const path = acrossSeam(offset);
  for (const [i, edge] of layout.scene.edges.entries()) {
    expect(() => checkGeometry(layout, edge, i ? path.toReversed() : path)).toThrow(
      'collapsed chunk span',
    );
    expect(reference(layout, edge)).toBeCloseTo(14.5);
  }
});
