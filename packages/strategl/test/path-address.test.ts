import { expect, it } from 'vitest';
import {
  buildSpatialIndex,
  getTransferList,
  packScene,
  type Edge,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';

function edge(id: string, from: string, to: string): Edge {
  return {
    id,
    directed: true,
    source: { entityId: 'left', portId: from },
    target: { entityId: 'right', portId: to },
    metadata: { sourceLabel: id + '-start', targetLabel: id + '-end' },
  };
}

const input: PlacedScene = {
  origin: { u: 0, v: 0 },
  containers: [{ id: 'root', parentId: null }],
  fragments: [
    {
      fragmentId: 'floor',
      logicalContainerId: 'root',
      spatialHostId: 'root',
      role: 'primary',
      u: 0,
      v: 0,
      spanU: 32,
      spanV: 16,
    },
  ],
  nodes: ['left', 'right'].map((id, i) => ({
    id,
    containerId: 'root',
    footprint: [1, 2],
    ports: ['a', 'b'].map((name, j) => ({
      id: name,
      side: i ? 'uMin' : 'uMax',
      u: 1 - i,
      v: j + 0.5,
      z: 0,
    })),
  })),
  placements: ['left', 'right'].map((entityId, i) => ({
    entityId,
    fragmentId: 'floor',
    u: i ? 18 : 13,
    v: 2,
    baseZ: 0,
    heightEnvelope: 1,
  })),
  landmarks: [],
  corridors: [],
  edges: [edge('direct', 'a', 'a'), edge('bent', 'b', 'b')],
  routes: [
    {
      edgeId: 'direct',
      points: [
        { u: 14, v: 2.5 },
        { u: 18, v: 2.5 },
      ],
    },
    {
      edgeId: 'bent',
      points: [
        { u: 14, v: 3.5 },
        { u: 15, v: 3.5 },
        { u: 15, v: 6 },
        { u: 17, v: 6 },
        { u: 17, v: 3.5 },
        { u: 18, v: 3.5 },
      ],
    },
  ],
};

// Reconstruct the clipped polyline from the receiver's local path and span addresses.
function route(snapshot: SceneSnapshot, id: string) {
  const path = snapshot.edges.findIndex((e) => e.id === id);
  const { offsets, startU, startV, endU, endV } = snapshot.edgeSpans;
  const first = offsets[path]!;
  const end = offsets[path + 1]!;
  const pieces = snapshot.chunks
    .flatMap(({ edges }) =>
      Array.from(edges.spanIndex, (span, row) => ({
        span,
        pathIndex: edges.pathIndex[row],
        t0: edges.t0[row]!,
        t1: edges.t1[row]!,
      })),
    )
    .filter(({ pathIndex }) => pathIndex === path)
    .sort((a, b) => a.span - b.span || a.t0 - b.t0);
  const vertices = [];
  for (let span = first; span < end; span++) {
    const point = (t: number) => ({
      u: startU[span]! + (endU[span]! - startU[span]!) * t,
      v: startV[span]! + (endV[span]! - startV[span]!) * t,
    });
    let cursor = 0;
    for (const piece of pieces.filter((p) => p.span === span)) {
      expect(piece.t0).toBe(cursor);
      vertices.push(point(piece.t0));
      cursor = piece.t1;
    }
    expect(cursor).toBe(1);
    if (span + 1 === end) {
      vertices.push(point(1));
    }
  }
  return vertices;
}

function receive(scene: PlacedScene) {
  const snapshot = packScene(scene);
  const index = buildSpatialIndex(snapshot);
  const result = structuredClone(
    { snapshot, index },
    {
      transfer: [...getTransferList(snapshot), ...getTransferList(index)],
    },
  );
  expect(index.buffer.byteLength).toBe(0);
  expect(result.index.entityCount).toBe(2);
  expect(result.snapshot.edges).toEqual(scene.edges);
  for (const edge of result.snapshot.edges) {
    const points = route(result.snapshot, edge.id);
    for (const end of ['source', 'target'] as const) {
      expect(edge.metadata?.[end + 'Label']).toBe(edge.id + (end === 'source' ? '-start' : '-end'));
      const { entityId, portId } = edge[end];
      const port = result.snapshot.nodes
        .find((n) => n.id === entityId)!
        .ports.find((p) => p.id === portId)!;
      const base = scene.placements.find((p) => p.entityId === entityId)!;
      expect(points.at(end === 'source' ? 0 : -1)).toEqual({
        u: base.u + port.u,
        v: base.v + port.v,
      });
    }
  }
  return result.snapshot;
}

it('keeps independently named parallel paths and endpoint labels across permutations and edits', () => {
  const direct = [
    { u: 14, v: 2.5 },
    { u: 16, v: 2.5 },
    { u: 18, v: 2.5 },
  ];
  for (const edges of [input.edges, [...input.edges].reverse()]) {
    for (const routes of [input.routes, [...input.routes].reverse()]) {
      // The edit crosses the direct path twice without creating junctions.
      for (const height of [6, 1]) {
        const adjusted = routes.map((r) => ({
          ...r,
          points: r.points.map(({ u, v }) => ({ u, v: v === 6 ? height : v })),
        }));
        const received = receive({ ...input, edges, routes: adjusted });
        expect(route(received, 'direct')).toEqual(direct);
        expect(route(received, 'bent')).toEqual([
          { u: 14, v: 3.5 },
          { u: 15, v: 3.5 },
          { u: 15, v: height },
          { u: 16, v: height },
          { u: 17, v: height },
          { u: 17, v: 3.5 },
          { u: 18, v: 3.5 },
        ]);
      }
    }
  }
});

it('preserves coordinate order at a vertical cut and separates both arms of a shared trunk', () => {
  const scene = {
    ...input,
    edges: [edge('fork', 'a', 'b'), input.edges[0]!],
    routes: [
      input.routes[0]!,
      {
        edgeId: 'fork',
        points: [
          { u: 14, v: 2.5 },
          { u: 15, v: 2.5 },
          { u: 15, v: 3.5 },
          { u: 18, v: 3.5 },
        ],
      },
    ],
  };
  const received = receive(scene);
  const crossings = received.edges
    .flatMap(({ id }) =>
      route(received, id)
        .filter(({ u }) => u === 16)
        .map(({ v }) => ({ id, v })),
    )
    .sort((a, b) => a.v - b.v);
  expect(crossings).toEqual([
    { id: 'direct', v: 2.5 },
    { id: 'fork', v: 3.5 },
  ]);
  expect(route(received, 'fork')).toEqual([
    { u: 14, v: 2.5 },
    { u: 15, v: 2.5 },
    { u: 15, v: 3.5 },
    { u: 16, v: 3.5 },
    { u: 18, v: 3.5 },
  ]);
  expect(route(received, 'direct')).toEqual([
    { u: 14, v: 2.5 },
    { u: 16, v: 2.5 },
    { u: 18, v: 2.5 },
  ]);
});
