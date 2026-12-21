import { expect, it } from 'vitest';
import {
  buildSpatialIndex,
  layoutGraph,
  packScene,
  type Footprint,
  type GraphLayout,
  type LayoutBranch,
  type LayoutContact,
  type LayoutGraph,
  type LayoutLeaf,
  type LayoutOptions,
  type LocalLayoutOptions,
  type PlacementMode,
  type Point,
} from '../src/layout.js';

interface Rect extends Point {
  spanU: number;
  spanV: number;
}

function checkSpacing(parent: Rect, children: Rect[], gap: number, inset: number) {
  expect([parent.u, parent.v, parent.spanU, parent.spanV].every(Number.isSafeInteger)).toBe(true);
  expect(Math.min(parent.spanU, parent.spanV)).toBeGreaterThan(0);
  children.forEach((a, i) => {
    expect(
      Math.min(
        a.u - parent.u,
        a.v - parent.v,
        parent.u + parent.spanU - a.u - a.spanU,
        parent.v + parent.spanV - a.v - a.spanV,
      ),
    ).toBeGreaterThanOrEqual(inset);
    for (let j = 0; j < i; j++) {
      const b = children[j]!;
      const distance = Math.max(
        a.u - b.u - b.spanU,
        b.u - a.u - a.spanU,
        a.v - b.v - b.spanV,
        b.v - a.v - a.spanV,
      );
      if (distance < gap) {
        throw new Error('Insufficient clearance ' + JSON.stringify({ a, b, gap }));
      }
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

function checkGrid(leaf: LayoutLeaf, direct: Rect[], options: LayoutOptions) {
  const { grid } = leaf;
  const units = direct.filter((b) => b.spanU === 1 && b.spanV === 1);
  const capacity =
    units.length +
    Math.max(options.minFreeSlots ?? 1, Math.ceil(units.length * (options.reserveRatio ?? 0.1)));
  expect(Boolean(grid)).toBe(capacity > 0);
  if (grid) {
    expect(grid.occupied).toBe(units.length);
    expect(grid.columns * grid.rows).toBeGreaterThanOrEqual(capacity);
    const occupied: number[][] = [];
    for (let i = 0; i < grid.rows * grid.columns; i++) {
      const row = Math.floor(i / grid.columns);
      const col = i % grid.columns;
      const u = grid.u + 2 * (row % 2 ? grid.columns - 1 - col : col);
      const v = grid.v + 2 * row;
      if (i < grid.occupied) {
        occupied.push([u, v]);
      } else {
        direct.push({ u, v, spanU: 1, spanV: 1 });
      }
    }
    expect(units.map(({ u, v }) => [u, v]).sort()).toEqual(occupied.sort());
  }
  checkSpacing(leaf, direct, 1, 1);
  checkLanes(leaf, direct);
}

// Enumerate every ordered pair of physical children, independent of shelf order.
function contacts(parent: Rect, children: (Rect & { id: string })[], mode: PlacementMode) {
  const result: LayoutContact[] = [];
  for (const a of children) {
    for (const b of children) {
      for (const axis of ['u', 'v'] as const) {
        const vertical = axis === 'u';
        if (a[axis] + (vertical ? a.spanU : a.spanV) !== b[axis]) {
          continue;
        }
        const along = vertical ? 'v' : 'u';
        const span = vertical ? 'spanV' : 'spanU';
        const start = Math.max(a[along], b[along]) - parent[along];
        const end = Math.min(a[along] + a[span], b[along] + b[span]) - parent[along];
        if (start >= end) {
          continue;
        }
        const at = b[axis] - parent[axis];
        const mid = (start + end) / 2;
        result.push({
          beforeId: a.id,
          afterId: b.id,
          axis,
          at,
          start,
          end,
          portal: mode === 'docked' ? (vertical ? { u: at, v: mid } : { u: mid, v: at }) : null,
        });
      }
    }
  }
  if (mode === 'separated') {
    expect(result).toHaveLength(0);
  } else {
    const reached = new Set([children[0]!.id]);
    for (const id of reached) {
      for (const { beforeId, afterId } of result) {
        if (beforeId === id) {
          reached.add(afterId);
        }
        if (afterId === id) {
          reached.add(beforeId);
        }
      }
    }
    expect(reached.size).toBe(children.length);
  }
  return result.sort((a, b) =>
    a.axis === b.axis ? a.at - b.at || a.start - b.start || a.end - b.end : a.axis === 'u' ? -1 : 1,
  );
}

function checkTree(input: LayoutGraph, options: LocalLayoutOptions) {
  const result = layoutGraph(input, options);
  expect(layoutGraph(input, options)).toEqual(result);
  const { scene, leaves, branches } = result;
  const { fragments, placements } = scene;
  expect(scene.origin).toEqual(options.origin ?? { u: 0, v: 0 });
  expect(fragments[0]).toMatchObject(scene.origin);
  expect(scene.containers).toEqual(input.containers.map(({ id, parentId }) => ({ id, parentId })));
  expect(scene.edges).toEqual(input.edges);
  expect(scene.corridors).toEqual([]);
  expect(scene.routes).toEqual([]);
  const objects = [...input.nodes, ...input.landmarks];
  expect(
    placements.map(({ entityId, fragmentId, baseZ }) => [entityId, fragmentId, baseZ]),
  ).toEqual(objects.map((n) => [n.id, 'p:' + n.containerId, 0]));
  expect(placements.every((p) => Number.isSafeInteger(p.u) && Number.isSafeInteger(p.v))).toBe(
    true,
  );
  for (const kind of ['nodes', 'landmarks'] as const) {
    const offset = kind === 'nodes' ? 0 : input.nodes.length;
    expect(
      scene[kind].map((row, i) => ({
        ...row,
        heightEnvelope: placements[offset + i]!.heightEnvelope,
      })),
    ).toEqual(input[kind].map((row) => ({ heightEnvelope: 1, ...row })));
  }

  // Drive the oracle from the input, so losing or duplicating a complete
  // subtree cannot shrink the set of checked objects or branches.
  const byId = new Map(fragments.map((f) => [f.logicalContainerId, f]));
  const expectedBranches: LayoutBranch[] = [];
  const expectedLeaves: string[] = [];
  const pending = [input.containers.find((c) => c.parentId === null)!];
  const nested = new Set<string>();
  let position = 0;
  while (pending.length) {
    const container = pending.pop()!;
    const { id, parentId } = container;
    const f = fragments[position++]!;
    expect(f).toMatchObject({
      fragmentId: 'p:' + id,
      logicalContainerId: id,
      spatialHostId: parentId ?? id,
      role: 'primary',
    });
    expect(f.ports).toEqual(container.ports);
    const children = input.containers.filter((c) => c.parentId === id);
    pending.push(...children.slice().reverse());
    const leaf = leaves.find((l) => l.logicalContainerId === id);
    const direct: Rect[] = placements.flatMap((p, i) => {
      const node = objects[i]!;
      if (node.containerId !== id) {
        return [];
      }
      const [spanU, spanV] = node.footprint ?? [1, 1];
      return [{ ...p, spanU, spanV }];
    });
    if (children.length === 0 || direct.length) {
      const leafId = (children.length ? 'b:' : 'p:') + id;
      expect(leaf?.id).toBe(leafId);
      expectedLeaves.push(leafId);
    } else {
      expect(leaf).toBeUndefined();
    }
    const boxes: (Rect & { id: string })[] = children.map((c) => ({
      ...byId.get(c.id)!,
      id: 'p:' + c.id,
    }));
    if (leaf) {
      boxes.push(leaf);
    }
    if (boxes.length === 1) {
      const { u, v, spanU, spanV } = boxes[0]!;
      expect(f).toMatchObject({ u, v, spanU, spanV });
    } else {
      const mode = options.placementMode?.(container) ?? 'separated';
      const gap = options.gap ?? (nested.has(id) ? 2 : 4);
      checkSpacing(
        f,
        boxes,
        mode === 'separated' ? gap : 0,
        options.padding ?? (nested.has(id) ? 1 : 2),
      );
      expectedBranches.push({ parentId: 'p:' + id, mode, contacts: contacts(f, boxes, mode) });
    }
    if (boxes.length > 1 || nested.has(id)) {
      children.forEach((c) => nested.add(c.id));
    }
    if (leaf) {
      checkGrid(leaf, direct, options);
    }
  }
  expect(fragments).toHaveLength(position);
  expect(leaves.map((l) => l.id)).toEqual(expectedLeaves);
  expect(branches).toEqual(expectedBranches);
  return result;
}

function local({ scene, leaves }: GraphLayout) {
  const byPrimary = new Map(leaves.map((l) => ['p:' + l.logicalContainerId, l]));
  return {
    leaves: leaves.map(({ u, v, grid, ...leaf }) => ({
      ...leaf,
      grid: grid && { ...grid, u: grid.u - u, v: grid.v - v },
    })),
    placements: scene.placements.map((p) => {
      const leaf = byPrimary.get(p.fragmentId)!;
      return { ...p, u: p.u - leaf.u, v: p.v - leaf.v };
    }),
  };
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
  const nodes = Array.from({ length: 42 }, (_, i) => {
    const footprint = sizes[next(sizes.length)]!;
    return {
      // Entity and edge IDs may also look like physical addresses.
      id: i === 0 ? 'p:r' : i === 1 ? 'b:r' : 'n' + i,
      containerId: i < 2 ? 'r' : containers[next(20)]!.id,
      footprint,
      heightEnvelope: 1 + next(8),
      ports: [{ id: 'p', side: 'uMax' as const, u: footprint[0], v: footprint[1] / 2, z: 0.5 }],
    };
  });
  const landmarks = nodes.splice(24).map((n) => ({ ...n, kind: 'test' }));
  const edges = [0, 0.5, 9].map((weight, i) => ({
    id: nodes[i]!.id,
    source: { entityId: 'p:r', portId: 'p' },
    target: { entityId: i === 2 ? landmarks[0]!.id : 'b:r', portId: 'p' },
    weight,
    directed: i !== 1,
    metadata: { seed },
  }));
  // The root may follow its children or sit between unrelated subtrees.
  for (let i = containers.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [containers[i], containers[j]] = [containers[j]!, containers[i]!];
  }
  return {
    containers: containers.map((c) => ({
      ...c,
      ports: [{ id: 'p', side: 'vMin' as const, u: 1, v: 0, z: 0 }],
    })),
    nodes,
    landmarks,
    edges,
  };
}

const modes: PlacementMode[] = ['separated', 'continuous', 'docked'];

function checkModes(graph: LayoutGraph, options: LayoutOptions) {
  const original = structuredClone(graph);
  const base = layoutGraph(graph, options);
  const localBase = local(base);
  for (const mode of modes) {
    const layout = checkTree(graph, { ...options, placementMode: () => mode });
    if (mode === 'separated') {
      expect(layout).toEqual(base);
    }
    expect(local(layout), mode).toEqual(localBase);
  }
  const mixed = checkTree(graph, {
    ...options,
    placementMode: (parent) =>
      modes[graph.containers.findIndex((c) => c.id === parent.id) % modes.length]!,
  });
  expect(local(mixed)).toEqual(localBase);
  expect(layoutGraph(graph, options)).toEqual(base);
  expect(graph).toEqual(original);
}

it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
  'checks every contact, owner, local placement and lane on uneven tree seed %i',
  (seed) => {
    checkModes(
      tree(seed),
      [{}, { gap: 3 }, { padding: 4 }, { minFreeSlots: 0, reserveRatio: 0 }][seed % 4]!,
    );
  },
);

it('covers empty, flat, wide and deep trees with reserved and partially filled rows', () => {
  const flat = { containers: [root], nodes: [], landmarks: [], edges: [] };
  checkModes(flat, {});
  const nodes = Array.from({ length: 301 }, (_, i) => ({ id: 'n' + i, containerId: 'r' }));
  checkModes({ ...flat, nodes }, { minFreeSlots: 100 });
  const chain = Array.from({ length: 128 }, (_, i) => ({
    id: 'c' + i,
    parentId: i === 0 ? 'r' : 'c' + (i - 1),
  }));
  const wide = Array.from({ length: 19 }, (_, i) => ({ id: 'w' + i, parentId: chain.at(-1)!.id }));
  checkModes(
    { ...flat, nodes, containers: [root, ...chain, ...wide] },
    { origin: { u: -16, v: 31 }, padding: 1 },
  );
});

it('keeps the one-unit contact between two T junctions on a direct block', () => {
  // Shelves of widths [4, 3] and [3, 3] split the common line into 3, 1 and 2 units.
  const input: LayoutGraph = {
    containers: [root, ...['a', 'b', 'c'].map((id) => ({ id, parentId: 'r' }))],
    nodes: [
      { id: 'direct', containerId: 'r', footprint: [2, 2] },
      { id: 'tall', containerId: 'a', footprint: [1, 2] },
    ],
    landmarks: [],
    edges: [],
  };
  const { branches, portalLinks } = checkTree(input, {
    placementMode: () => 'docked',
    minFreeSlots: 0,
    reserveRatio: 0,
  });
  const portal = { u: 5.5, v: 6 };
  expect(branches[0]!.contacts).toContainEqual({
    beforeId: 'b:r',
    afterId: 'p:c',
    axis: 'v',
    start: 5,
    end: 6,
    at: 6,
    portal,
  });
  expect(portalLinks.find((link) => link.childId === 'p:b')!.points[0]).toEqual({ u: 3.5, v: 6 });
  expect(portalLinks.find((link) => link.childId === 'p:c')!.points[0]).toEqual(portal);
});

it.each(modes)('translates %s geometry together across chunk boundaries', (mode) => {
  const graph = tree(27);
  const origin = { u: 2 ** 40, v: -(2 ** 40) };
  const placementMode = () => mode;
  const base = checkTree(graph, { placementMode });
  const shifted = layoutGraph(graph, { origin, placementMode });
  const translate = <T extends Point>(p: T) => ({ ...p, u: p.u + origin.u, v: p.v + origin.v });
  expect(shifted.scene.placements).toEqual(base.scene.placements.map(translate));
  expect(shifted.scene.fragments).toEqual(base.scene.fragments.map(translate));
  expect(shifted.leaves).toEqual(
    base.leaves.map((l) => ({ ...translate(l), grid: l.grid && translate(l.grid) })),
  );
  expect(shifted.branches).toEqual(base.branches);
  expect(shifted.portalLinks).toEqual(base.portalLinks);
  const snapshot = packScene(shifted);
  expect(buildSpatialIndex(snapshot).chunkCount).toBeGreaterThan(1);
  const actual = new Map<string, Rect>();
  for (const c of snapshot.chunks) {
    for (const kind of ['nodes', 'landmarks'] as const) {
      const t = c[kind];
      t.entityIndex.forEach((index, i) => {
        const { id, containerId } = graph[kind][index]!;
        expect(snapshot[kind][index]!.id).toBe(id);
        expect(snapshot.fragments[t.fragmentIndex[i]!]!.logicalContainerId).toBe(containerId);
        expect(actual.has(id)).toBe(false);
        actual.set(id, {
          u: c.origin[0]! + t.u[i]!,
          v: c.origin[1]! + t.v[i]!,
          spanU: t.spanU[i]!,
          spanV: t.spanV[i]!,
        });
      });
    }
  }
  const objects = [...graph.nodes, ...graph.landmarks];
  expect(actual.size).toBe(objects.length);
  for (const [rank, { entityId, u, v }] of shifted.scene.placements.entries()) {
    const [spanU, spanV] = objects[rank]!.footprint ?? [1, 1];
    expect(actual.get(entityId)).toEqual({ u, v, spanU, spanV });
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
