import { expect, it } from 'vitest';
import {
  buildSpatialIndex,
  layoutGraph,
  packScene,
  type Footprint,
  type LayoutGraph,
  type LayoutLeaf,
  type LayoutOptions,
  type Point,
} from '../src/layout.js';

interface Rect extends Point {
  spanU: number;
  spanV: number;
}

function checkSpacing(parent: Rect, children: Rect[], gap: number, inset: number) {
  children.forEach((a, i) => {
    expect(
      Math.min(
        a.u - parent.u,
        a.v - parent.v,
        parent.u + parent.spanU - a.u - a.spanU,
        parent.v + parent.spanV - a.v - a.spanV,
      ),
    ).toBeGreaterThanOrEqual(inset);
    for (const b of children.slice(i + 1)) {
      expect(
        Math.max(
          a.u - b.u - b.spanU,
          b.u - a.u - a.spanU,
          a.v - b.v - b.spanV,
          b.v - a.v - a.spanV,
        ),
      ).toBeGreaterThanOrEqual(gap);
    }
  });
}

// Walk every free unit cell from the outer lane, treating even reserved slots as obstacles.
function checkLanes(leaf: LayoutLeaf, obstacles: Rect[]) {
  const { spanU: w, spanV: h } = leaf;
  const blocked = new Set<number>();
  for (const box of obstacles) {
    for (let i = 0; i < box.spanU; i++) {
      for (let j = 0; j < box.spanV; j++) {
        blocked.add((box.v - leaf.v + j) * w + box.u - leaf.u + i);
      }
    }
  }
  const reached = new Set([0]);
  for (const p of reached) {
    const neighbors = [p - w, p + w];
    if (p % w > 0) {
      neighbors.push(p - 1);
    }
    if (p % w < w - 1) {
      neighbors.push(p + 1);
    }
    for (const q of neighbors) {
      if (q >= 0 && q < w * h && !blocked.has(q)) {
        reached.add(q);
      }
    }
  }
  expect(reached.size + blocked.size).toBe(w * h);
}

function checkTree(input: LayoutGraph, options: LayoutOptions) {
  const result = layoutGraph(input, options);
  expect(layoutGraph(input, options)).toEqual(result);
  const {
    scene: { fragments, placements },
    leaves,
  } = result;
  expect(fragments.length).toBe(input.containers.length);
  const objects = [...input.nodes, ...input.landmarks];
  expect(placements.map((p) => p.entityId)).toEqual(objects.map((n) => n.id));
  const nested = new Set<string>();
  for (const f of fragments) {
    const id = f.logicalContainerId;
    const children = fragments.filter((c) => c.spatialHostId === id && c !== f);
    const leaf = leaves.find((l) => l.logicalContainerId === id);
    const direct: Rect[] = placements.flatMap((p, i) => {
      const node = objects[i]!;
      if (node.containerId !== id) {
        return [];
      }
      expect(p.fragmentId).toBe(f.fragmentId);
      const [spanU, spanV] = node.footprint ?? [1, 1];
      return [{ ...p, spanU, spanV }];
    });
    if (children.length === 0 || direct.length) {
      expect(leaf?.id).toBe((children.length ? 'b:' : 'p:') + id);
    } else {
      expect(leaf).toBeUndefined();
    }
    const boxes: Rect[] = leaf ? [...children, leaf] : children;
    if (boxes.length === 1) {
      const { u, v, spanU, spanV } = boxes[0]!;
      expect(f).toMatchObject({ u, v, spanU, spanV });
    } else {
      checkSpacing(
        f,
        boxes,
        options.gap ?? (nested.has(id) ? 2 : 4),
        options.padding ?? (nested.has(id) ? 1 : 2),
      );
    }
    if (boxes.length > 1 || nested.has(id)) {
      children.forEach((c) => nested.add(c.logicalContainerId));
    }
    if (!leaf) {
      continue;
    }
    const { grid } = leaf;
    const units = direct.filter((b) => b.spanU === 1 && b.spanV === 1);
    const capacity =
      units.length +
      Math.max(options.minFreeSlots ?? 1, Math.ceil(units.length * (options.reserveRatio ?? 0.1)));
    expect(Boolean(grid)).toBe(capacity > 0);
    if (grid) {
      expect(grid.occupied).toBe(units.length);
      expect(grid.columns * grid.rows).toBeGreaterThanOrEqual(capacity);
      for (let i = 0; i < grid.rows * grid.columns; i++) {
        const row = Math.floor(i / grid.columns);
        const col = i % grid.columns;
        const u = grid.u + 2 * (row % 2 ? grid.columns - 1 - col : col);
        const v = grid.v + 2 * row;
        if (i < grid.occupied) {
          expect(units).toContainEqual(expect.objectContaining({ u, v }));
        } else {
          direct.push({ u, v, spanU: 1, spanV: 1 });
        }
      }
    }
    checkSpacing(leaf, direct, 1, 1);
    checkLanes(leaf, direct);
  }
  return result;
}

const root = { id: 'r', parentId: null };
function tree(seed: number): LayoutGraph {
  let state = seed;
  function next(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  }
  const containers: { id: string; parentId: string | null }[] = [root];
  for (let i = 1; i < 20; i++) {
    containers.push({ id: 'c' + i, parentId: containers[next(i)]!.id });
  }
  const sizes: Footprint[] = [
    [3, 1],
    [3, 2],
    [1, 4],
    [12, 2],
    [1, 1],
    [1, 1],
  ];
  const nodes = Array.from({ length: 42 }, (_, i) => ({
    id: 'n' + i,
    containerId: containers[next(20)]!.id,
    footprint: sizes[next(sizes.length)]!,
  }));
  const landmarks = nodes.splice(24).map((n) => ({ ...n, kind: 'test' }));
  return { containers: containers.reverse(), nodes, landmarks, edges: [] };
}

it('keeps siblings, sites, reserved slots and lanes disjoint on uneven trees', () => {
  for (let seed = 1; seed <= 12; seed++) {
    checkTree(
      tree(seed),
      [{}, { gap: 3 }, { padding: 4 }, { minFreeSlots: 0, reserveRatio: 0 }][seed % 4]!,
    );
  }
});

it('translates all geometry together, including across chunk boundaries', () => {
  const graph = tree(27);
  const origin = { u: 1_000_000, v: -1_000_000 };
  const base = checkTree(graph, {});
  const shifted = layoutGraph(graph, { origin });
  const translate = <T extends Point>(p: T) => ({ ...p, u: p.u + origin.u, v: p.v + origin.v });
  expect(shifted.scene.placements).toEqual(base.scene.placements.map(translate));
  expect(shifted.scene.fragments).toEqual(base.scene.fragments.map(translate));
  expect(shifted.leaves).toEqual(
    base.leaves.map((l) => ({ ...translate(l), grid: l.grid && translate(l.grid) })),
  );
  const snapshot = packScene(shifted.scene);
  expect(buildSpatialIndex(snapshot).chunkCount).toBeGreaterThan(1);
  const actual = new Map<string, Point>();
  for (const c of snapshot.chunks) {
    for (const kind of ['nodes', 'landmarks'] as const) {
      const t = c[kind];
      t.entityIndex.forEach((index, i) =>
        actual.set(snapshot[kind][index]!.id, {
          u: c.origin[0]! + t.u[i]!,
          v: c.origin[1]! + t.v[i]!,
        }),
      );
    }
  }
  for (const { entityId, u, v } of shifted.scene.placements) {
    expect(actual.get(entityId)).toEqual({ u, v });
  }
});

it('keeps the first equal score, then prefers a compact two-row layout for four siblings', () => {
  function squares(n: number) {
    return layoutGraph({
      containers: [
        root,
        ...Array.from({ length: n }, (_, i) => ({ id: String(i), parentId: 'r' })),
      ],
      nodes: [],
      landmarks: [],
      edges: [],
    }).scene.fragments;
  }
  expect(squares(2).map((f) => [f.u, f.v])).toEqual([
    [0, 0],
    [2, 2],
    [2, 9],
  ]);
  const four = squares(4);
  expect(four[0]).toMatchObject({ spanU: 14, spanV: 14 });
  expect(four.slice(1).map((f) => [f.u, f.v])).toEqual([
    [2, 2],
    [9, 2],
    [2, 9],
    [9, 9],
  ]);
});

it('fills a shelf to its exact limit and wraps when one cell narrower', () => {
  function sites(h: number) {
    const nodes = [h, 4].map((v, i) => ({
      id: String(i),
      containerId: 'r',
      footprint: [3, v] as const,
    }));
    return layoutGraph({ containers: [root], nodes, landmarks: [], edges: [] }).scene.placements;
  }
  expect(sites(5)[1]).toMatchObject({ u: 5, v: 1 });
  expect(sites(3)[1]).toMatchObject({ u: 1, v: 5 });
});
