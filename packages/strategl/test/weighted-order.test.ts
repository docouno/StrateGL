import { expect, it } from 'vitest';
import type { Edge, LayoutGraph } from '../src/layout.js';
import { prepareGraph } from '../src/layout/graph.js';
import { weightedOrder } from '../src/layout/weighted-order.js';

type Link = readonly [from: number, to: number, weight?: number];

function leaf(n: number, links: Link[]): LayoutGraph {
  return {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: n }, (_, i) => ({ id: String(i), containerId: 'root' })),
    landmarks: [],
    edges: links.map(([a, b, weight], i): Edge => ({
      id: 'e' + (i + 1),
      source: { entityId: String(a) },
      target: { entityId: String(b) },
      directed: true,
      ...(weight === undefined ? {} : { weight }),
    })),
  };
}

// Slow reference for small inputs. Rebuild every prefix cut from the original edges.
function reference(ids: number[], links: Link[]): number[] {
  if (ids.length <= 8) {
    return ids;
  }
  const local = links.filter(
    ([a, b, w]) => w !== 0 && a !== b && ids.includes(a) && ids.includes(b),
  );
  const queue = new Set<number>();
  for (const id of ids) {
    if (queue.has(id)) {
      continue;
    }
    const component = [id];
    queue.add(id);
    for (const x of component) {
      for (const [a, b] of local) {
        if (x !== a && x !== b) {
          continue;
        }
        const next = x === a ? b : a;
        if (!queue.has(next)) {
          component.push(next);
          queue.add(next);
        }
      }
    }
  }
  const bfs = [...queue];
  let best = Infinity;
  let split = Math.floor(ids.length / 2);
  for (let k = Math.ceil(ids.length / 3); k <= Math.floor((2 * ids.length) / 3); k++) {
    const prefix = new Set(bfs.slice(0, k));
    let cut = 0,
      left = 0,
      right = 0;
    for (const [a, b, w = 1] of local) {
      if (prefix.has(a) !== prefix.has(b)) {
        cut += w;
      }
      for (const x of [a, b]) {
        if (prefix.has(x)) {
          left += w;
        } else {
          right += w;
        }
      }
    }
    const score = cut / Math.min(left, right);
    if (score < best) {
      best = score;
      split = k;
    }
  }
  return [...reference(bfs.slice(0, split), local), ...reference(bfs.slice(split), local)];
}

function order(graph: LayoutGraph): number[] {
  return weightedOrder(prepareGraph(graph).order[0]!.items).map((item) => Number(item.id));
}

function fork(weak: number): LayoutGraph {
  return leaf(
    16,
    Array.from({ length: 15 }, (_, i) => [
      Math.max(0, i - 1),
      i + 1,
      i + 1 === weak || i === weak ? 1 : 10,
    ]),
  );
}

it('moves the first split from 6 to 8 when only weights change', () => {
  const a = fork(6),
    b = fork(8);
  expect(order(a)).toEqual([0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 7, 9, 11, 13, 15]);
  expect(order(b)).toEqual(b.nodes.map((_, i) => i));
  expect(order(a)).not.toEqual(order({ ...a, edges: a.edges.map((e) => ({ ...e, weight: 1 })) }));
});

it.each([8, 9, 16, 25, 37, 66])('matches exhaustive cuts on %i vertices', (n) => {
  const ids = Array.from({ length: n }, (_, i) => i);
  const links: Link[] = [
    [0, n - 1, 512.25],
    [0, n - 1, 0.5],
    [n - 1, 0],
    [1, 1, 1024],
    [0, 2, 0],
    ...ids.map((i): Link => [i, (i * 7 + 3) % n, [0.25, 1, 0, 512, 1.5][i % 5]!]),
    ...ids.filter((i) => i % 3 === 0).map((i): Link => [i, 0]),
  ];
  for (const edges of [
    [],
    links,
    links.slice(0, 7),
    ids
      .slice(1)
      .reverse()
      .map((i): Link => [0, i]),
  ]) {
    const expected = reference(ids, edges);
    expect(order(leaf(n, edges))).toEqual(expected);
    expect(
      order(
        leaf(
          n,
          edges.map(([a, b, w]): Link => (w === undefined ? [b, a] : [b, a, w])),
        ),
      ),
    ).toEqual(expected);
  }
});

it('ignores external, container, self and zero links even during BFS', () => {
  const base = fork(6);
  const extra: Edge[] = ['root', 'outside', '0', '15'].map((entityId, i) => ({
    id: 'extra' + i,
    source: { entityId: '0' },
    target: { entityId },
    directed: false,
    weight: i === 3 ? 0 : 10000,
  }));
  const mixed = {
    containers: [...base.containers, { id: 'child', parentId: 'root' }],
    nodes: [...base.nodes.slice(0, -1), { id: 'outside', containerId: 'child' }],
    landmarks: [{ id: '15', kind: 'marker', containerId: 'root', footprint: [3, 2] as const }],
    edges: [...extra, ...base.edges],
  };
  expect(order(mixed)).toEqual(order(base));
  expect(prepareGraph(mixed).edges).toEqual(mixed.edges);
});

it.each([2, 10])('rejects overflow on %i vertices', (n) => {
  expect(() =>
    order(
      leaf(n, [
        [0, 1, Number.MAX_VALUE],
        [1, 0, Number.MAX_VALUE],
      ]),
    ),
  ).toThrow('weight');
});
