import { deepStrictEqual } from 'node:assert';
import { expect, it } from 'vitest';
import { buildFlatScene, packScene } from '../src/layout.js';
import { views } from './scene-fixture.js';

it.each([100, 377, 10_000])(
  'builds a reproducible flat scene with exactly %i nodes',
  (nodeCount) => {
    const scene = buildFlatScene({ nodeCount });
    expect(scene.nodes.length).toBe(nodeCount);
    expect(scene.landmarks[0]!.footprint).toEqual([3, 2]);
    expect(scene.nodes.some((n) => n.footprint?.[0] === 3)).toBe(true);
    expect(scene.nodes.some((n) => n.footprint?.[0] === 1)).toBe(true);
    expect(scene.edges.some((e) => !e.directed)).toBe(true);
    deepStrictEqual(scene, buildFlatScene({ nodeCount, seed: 0, origin: { u: 0, v: 0 } }));
    expect(scene.nodes[0]!.attributes).not.toEqual(
      buildFlatScene({ seed: 1 }).nodes[0]!.attributes,
    );
  },
);

it.each([-1e6, 1e6])(
  'translates exact fixtures to %i without changing any local bytes',
  (offset) => {
    const a = packScene(buildFlatScene());
    const b = packScene(buildFlatScene({ origin: { u: offset, v: -offset } }));
    deepStrictEqual(a.nodes, b.nodes);
    deepStrictEqual(a.landmarks, b.landmarks);
    deepStrictEqual(a.edges, b.edges);
    const localA = views(a).filter((v) => !(v instanceof Float64Array));
    const localB = views(b).filter((v) => !(v instanceof Float64Array));
    deepStrictEqual(localA, localB);
    deepStrictEqual(
      a.chunks.map((c) => [c.cellU, c.cellV]),
      b.chunks.map((c) => [c.cellU, c.cellV]),
    );
  },
);

it('keeps interiors disjoint and routes through reserved lanes between the selected ports', () => {
  const s = buildFlatScene({ nodeCount: 101 });
  const nodes = [...s.nodes, ...s.landmarks];
  const positions = new Map(s.placements.map((p) => [p.entityId, p]));
  const rectangles = nodes.map((n) => {
    const p = positions.get(n.id)!;
    return { u: p.u, v: p.v, endU: p.u + n.footprint![0], endV: p.v + n.footprint![1] };
  });
  for (const [i, r] of rectangles.entries()) {
    for (const other of rectangles.slice(i + 1)) {
      if (r.u < other.endU && r.endU > other.u && r.v < other.endV && r.endV > other.v) {
        throw new Error('Overlapping objects');
      }
    }
    for (const path of [...s.corridors, ...s.routes]) {
      for (let j = 1; j < path.points.length; j++) {
        const a = path.points[j - 1]!,
          b = path.points[j]!;
        if (
          Math.max(a.u, b.u) > r.u &&
          Math.min(a.u, b.u) < r.endU &&
          Math.max(a.v, b.v) > r.v &&
          Math.min(a.v, b.v) < r.endV
        ) {
          throw new Error('Path enters object interior');
        }
      }
    }
  }
  const ends = new Map(
    s.nodes.map((n) => {
      const p = positions.get(n.id)!;
      return [n.id, { u: p.u + n.ports![0]!.u, v: p.v + n.ports![0]!.v }];
    }),
  );
  for (const [i, edge] of s.edges.entries()) {
    const route = s.routes[i]!;
    expect(route.edgeId).toBe(edge.id);
    expect([route.points[0], route.points.at(-1)]).toEqual([
      ends.get(edge.source.entityId),
      ends.get(edge.target.entityId),
    ]);
  }
});

it('rejects invalid counts, seeds and unrepresentable worlds at the builder boundary', () => {
  for (const nodeCount of [99, 10_001, 100.5]) {
    expect(() => buildFlatScene({ nodeCount })).toThrow(/nodeCount/);
  }
  for (const seed of [-1, 2 ** 32, NaN]) {
    expect(() => buildFlatScene({ seed })).toThrow(/seed/);
  }
  for (const u of [Infinity, 2 ** 60, 2 ** 54]) {
    expect(() => buildFlatScene({ origin: { u, v: 0 } })).toThrow();
  }
  for (const u of [2 ** 52, -(2 ** 53)]) {
    expect(() => buildFlatScene({ origin: { u, v: 0 } })).toThrow(/port offset/);
  }
});
