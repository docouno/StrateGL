import { expect, it } from 'vitest';
import {
  layoutGraph,
  packScene,
  type GraphLayout,
  type LayoutGraph,
  type Point,
  type RowAddress,
  type SceneSnapshot,
} from '../src/layout.js';
import { buildSummaries, placementRegion } from '../src/layout/summary.js';

function flat(count: number, containerId = 'R'): LayoutGraph {
  return {
    containers: [{ id: containerId, parentId: null }],
    nodes: Array.from({ length: count }, (_, i) => ({
      id: 'n' + i,
      containerId,
      heightEnvelope: i === 0 ? 8 : 5,
    })),
    edges: [],
    landmarks: [],
  };
}

function slot(layout: GraphLayout, x: number, y: number): Point {
  const grid = layout.leaves.find((leaf) => leaf.grid?.occupied)!.grid!;
  return { u: grid.u + 2 * x, v: grid.v + 2 * y };
}

function places(layout: GraphLayout, position: (rank: number) => Point | undefined): GraphLayout {
  const { scene } = layout;
  return {
    ...layout,
    scene: {
      ...scene,
      placements: scene.placements.map((row, i) => ({ ...row, ...position(i) })),
    },
  };
}

function addresses(snapshot: SceneSnapshot) {
  const rows = new Map<number, RowAddress>();
  for (const [chunk, page] of snapshot.chunks.entries()) {
    for (const kind of ['nodes', 'landmarks'] as const) {
      for (const [row, entity] of page[kind].entityIndex.entries()) {
        const rank = kind === 'nodes' ? entity : snapshot.nodes.length + entity;
        rows.set(rank, { chunk, kind, row });
      }
    }
  }
  return rows;
}

// Repack a separate copy on each step. Only the changed chunks' new row
// addresses enter the incremental model. Neither model supplies the other
// with cell membership, leader election, geometry or height totals.
function fixture(
  initial: GraphLayout,
  heights: number[] = initial.scene.placements.map((_, i) => (i ? 1 : 7)),
) {
  function summarize(snapshot: SceneSnapshot) {
    return buildSummaries(
      snapshot,
      ({ chunk, kind, row }) => {
        const entity = snapshot.chunks[chunk]![kind].entityIndex[row]!;
        return heights[kind === 'nodes' ? entity : snapshot.nodes.length + entity]!;
      },
      true,
    );
  }
  let layout = initial;
  let snapshot = packScene(layout);
  const model = summarize(snapshot);
  const verify = () => {
    const fresh = summarize(snapshot);
    expect(model.regionByRank).toEqual(fresh.regionByRank);
    expect(model.regions).toEqual(fresh.regions);
  };
  return {
    model,
    swap(this: void, a: number, b: number) {
      const current = layout.scene.placements;
      const positions = new Map([
        [a, current[b]!],
        [b, current[a]!],
      ]);
      const next = places(layout, (n) => {
        const point = positions.get(n);
        return point && { u: point.u, v: point.v };
      });
      const packed = packScene(next);
      const rows = addresses(packed);
      const local = new Map(
        [...rows].filter(
          ([, { chunk }]) => chunk === rows.get(a)!.chunk || chunk === rows.get(b)!.chunk,
        ),
      );
      const change = model.prepareMove!(positions, local);
      verify();
      change.commit();
      layout = next;
      snapshot = packed;
      verify();
    },
    move(this: void, rank: number, position: Point, discard = false) {
      const prior = structuredClone(model.regions);
      const next = places(layout, (n) => (n === rank ? position : undefined));
      const packed = packScene(next);
      const rows = addresses(packed);
      const from = addresses(snapshot).get(rank)!.chunk;
      const to = rows.get(rank)!.chunk;
      const local = new Map([...rows].filter(([, { chunk }]) => chunk === from || chunk === to));
      const change = model.prepareMove!(new Map([[rank, position]]), local);
      expect(model.regions).toEqual(prior);
      if (!discard) {
        change.commit();
        layout = next;
        snapshot = packed;
        expect(model.regionByRank[rank]).toBe(change.terminals.get(rank));
      }
      verify();
      return change;
    },
    patch(this: void, rank: number, height: number) {
      const old = model.regions.map(({ bounds }) => bounds);
      const id = layout.scene.placements[rank]!.entityId;
      model.preparePatch(id, height)?.commit();
      heights[rank] = height;
      expect(model.regions.every(({ bounds }, i) => bounds === old[i])).toBe(true);
      verify();
    },
  };
}

it('updates ordered near runs and peak omission inside the same cell', () => {
  const layout = layoutGraph(flat(4));
  const { model, move, patch } = fixture(layout);
  const root = model.regions[0]!;
  move(0, slot(layout, 0, 1));
  expect(root.cells).toHaveLength(1);
  const cell = root.cells[0]!;
  expect(cell).toMatchObject({ far: false, occupiedArea: 4, peakOffset: 2, blockCount: 3 });
  expect([...cell.runs]).toEqual([3, 1, 1, 1, 2, 2, 1, 3, 1, 1, 4, 2]);
  move(1, slot(layout, 0, 0));
  patch(0, 0.125);
  expect(root.cells[0]!.peakOffset).toBe(0);
});

it('moves a leader into empty reserve, drops the old terminal and restores the original support', () => {
  const layout = layoutGraph(flat(2), { minFreeSlots: 510 });
  const a = slot(layout, 0, 0);
  const b = slot(layout, 1, 0);
  const c = slot(layout, 20, 20);
  const d = slot(layout, 21, 20);
  const { model, move, patch } = fixture(layout);
  const root = model.regions[0]!;
  const from = model.regionByRank[0]!;
  const to = placementRegion(model, 0, c.u, c.v);
  const before = structuredClone(model.regions);
  expect(from).not.toBe(to);
  expect(model.regions[to]).toMatchObject({ rows: [], cells: [], peak: null, count: 0 });
  expect(model.regions[from]!.count).toBe(2);
  move(0, c, true);
  move(0, c);
  expect(model.regions[from]!.peak?.id).toBe('n1');
  expect(model.regions[to]!.peak?.id).toBe('n0');
  expect(root.peak).toMatchObject({ id: 'n0', ...c });
  patch(0, 0.1);
  expect(root.peak?.id).toBe('n1');
  patch(0, 7);
  move(1, d);
  expect(model.regions[from]).toMatchObject({
    rows: [],
    cells: [],
    peak: null,
    count: 0,
    occupiedArea: 0,
    density: 0,
    extent: 0,
    bounds: { maxHeightZ: 0 },
  });
  move(1, b);
  move(0, a);
  expect(model.regions).toEqual(before);
});

it('opens and empties a distant far section with a port above the packed envelope', () => {
  const z = 8 + 2 ** -30;
  const graph = flat(1);
  const layout = layoutGraph(
    {
      ...graph,
      nodes: [
        {
          ...graph.nodes[0]!,
          heightEnvelope: z,
          ports: [{ id: 'exit', side: 'uMin', u: 0, v: 0.5, z }],
        },
      ],
    },
    { minFreeSlots: 20_000 },
  );
  const { model, move, patch } = fixture(layout);
  const root = model.regions[0]!;
  const source = model.regions[root.children[0]!]!;
  const destination = model.regions[root.children[1]!]!;
  const { columns, rows } = layout.leaves[0]!.grid!;
  expect(source.cells[0]!.far).toBe(true);
  expect(source.bounds.maxHeightZ).toBe(z);
  expect(destination.cells).toEqual([]);
  move(0, slot(layout, columns - 1, rows - 1));
  expect(source.cells).toEqual([]);
  expect(source.bounds.maxHeightZ).toBe(0);
  expect(destination.cells[0]!.far).toBe(true);
  expect(destination.bounds.maxHeightZ).toBe(z);
  patch(0, 3.5);
  move(0, slot(layout, 0, 0));
  expect(destination.cells).toEqual([]);
  expect(source.bounds.maxHeightZ).toBe(z);
});

it('switches a bounded intermediate field from 256 near members to 257 far and back', () => {
  const layout = layoutGraph(flat(514), { minFreeSlots: 136, reserveRatio: 0 });
  expect(layout.leaves[0]!.grid).toMatchObject({ columns: 26, rows: 25 });
  const sample = places(layout, (rank) => {
    const local = rank < 258 ? rank : rank - 258;
    return slot(layout, (rank < 258 ? 13 : 0) + (local % 13), Math.floor(local / 13));
  });
  const { model, move, patch } = fixture(sample);
  const left = model.regions[model.regions[0]!.children[0]!]!;
  const right = model.regions[model.regions[0]!.children[1]!]!;
  expect(left.children.length).toBeGreaterThan(0);
  expect(left.count).toBe(256);
  expect(left.cells.every(({ far }) => !far)).toBe(true);
  expect(left.density).toBe(256 / (25 * 49));
  expect(right.count).toBe(258);
  move(0, slot(layout, 12, 24));
  expect(left.count).toBe(257);
  expect(left.cells.every(({ far }) => far)).toBe(true);
  expect(right.count).toBe(257);
  patch(0, 0.25);
  patch(300, 3.25);
  move(0, slot(layout, 13, 0));
  expect(left.count).toBe(256);
  expect(left.cells.every(({ far }) => !far)).toBe(true);
  patch(0, 6);
  patch(300, 1);
});

it('preserves the physical mixed block and its large shelf at a distant origin', () => {
  const children = Array.from({ length: 20 }, (_, i) => ({ id: 'c' + i, parentId: 'R' }));
  const layout = layoutGraph(
    {
      ...flat(4),
      containers: [{ id: 'R', parentId: null }, ...children],
      landmarks: [
        { id: 'l', kind: 'fixture', containerId: 'R', footprint: [11, 3], heightEnvelope: 3 },
      ],
    },
    { origin: { u: 2 ** 47, v: -(2 ** 47) }, minFreeSlots: 400 },
  );
  const { model, move, patch } = fixture(layout);
  const shelf = model.regions[model.regionByRank[4]!]!;
  expect(shelf.rows).toEqual([4]);
  const cells = shelf.cells;
  move(0, slot(layout, 20, 18));
  move(1, slot(layout, 19, 18));
  move(2, slot(layout, 18, 18));
  move(3, slot(layout, 17, 18));
  expect(shelf.cells).toBe(cells);
  patch(4, 2.5);
  move(0, slot(layout, 0, 0));
});

it('retains shared coverage on coincident unary wrappers and leaves distant cells untouched', () => {
  const layout = layoutGraph({
    ...flat(800, 'B'),
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'A' },
    ],
  });
  const { model, move, patch } = fixture(layout);
  const [a, b, c] = model.regions;
  const before = a!.cells.slice();
  expect(a!.cells).toBe(b!.cells);
  expect(a!.cells).toBe(c!.cells);
  const target = slot(layout, 15, 28);
  move(0, target);
  expect(a!.cells).toBe(b!.cells);
  expect(a!.cells).toBe(c!.cells);
  expect(a!.cells.filter((cell) => !before.includes(cell))).toHaveLength(2);
  patch(0, 4);
  patch(600, 4.5);
  move(0, slot(layout, 0, 0));
});

it('matches a fresh hierarchy after interleaved moves and fractional height edits', () => {
  const layout = layoutGraph(flat(412), { minFreeSlots: 360 });
  const { columns, rows, occupied } = layout.leaves[0]!.grid!;
  const positions = Array.from({ length: columns * rows }, (_, i) =>
    slot(layout, i % columns, Math.floor(i / columns)),
  );
  const sample = places(layout, (rank) => positions[rank]);
  const { move, patch } = fixture(
    sample,
    sample.scene.nodes.map((_, i) => (i % 23) / 7),
  );
  let seed = 43012;
  const pick = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let i = 0; i < 24; i++) {
    const rank = pick(occupied);
    const target = occupied + pick(positions.length - occupied);
    if (i % 4 === 0) {
      move(rank, positions[target]!, true);
    }
    move(rank, positions[target]!);
    [positions[rank], positions[target]] = [positions[target]!, positions[rank]!];
    patch(i % 2 ? rank : pick(occupied), pick(50) / 11);
  }
});

it('retains a far support after an interior move while changing the member used by later patches', () => {
  const layout = layoutGraph(flat(300));
  const sample = places(layout, (rank) => (rank === 2 ? slot(layout, 18, 17) : undefined));
  const { model, move, patch } = fixture(sample);
  const root = model.regions[0]!;
  const support = root.cells[0]!;
  expect(support.far).toBe(true);
  move(1, slot(layout, 2, 0));
  expect(root.cells[0]).toBe(support);
  patch(1, 4.5);
  expect(root.cells[0]).not.toBe(support);
  patch(0, 0.125);
  expect(root.peak).toMatchObject({ id: 'n1', u: 5, v: 1 });
});

it(
  'keeps a sub-ULP residual and a tall spanning neighbor in a dense far bucket',
  { timeout: 15_000 },
  () => {
    const count = 2048;
    const graph = flat(count);
    const layout = layoutGraph({
      ...graph,
      landmarks: [
        { id: 'shelf', kind: 'fixture', containerId: 'R', footprint: [4096, 2], heightEnvelope: 9 },
      ],
    });
    const tiny = 2 ** -60;
    const heights = Array.from({ length: count + 1 }, (_, i) => (i ? tiny : 7));
    const { model, move, patch } = fixture(layout, heights);
    const root = model.regions[0]!;
    expect(root.cells[0]).toMatchObject({ far: true, count, blockHeight: tiny });
    const target = slot(layout, 43, 45);
    const staged = move(0, target, true);
    expect(staged.visited).toBeLessThan(count);
    patch(700, 2);
    move(0, target);
    expect(root.cells[0]!.blockCount).toBe(count);
    patch(count, 8.5);
    expect(root.peak?.id).toBe('shelf');
    move(0, slot(layout, 0, 0));
    patch(count, tiny);
    patch(700, tiny);
    expect(root.cells[0]!.blockHeight).toBe(tiny);
  },
);

it.each([5, 256, 257, 800])(
  'replaces both members of shared near and far cells with %i occupants',
  (count) => {
    const layout = layoutGraph(flat(count), { minFreeSlots: 0, reserveRatio: 0 });
    const { swap, patch } = fixture(layout);
    swap(0, 1);
    patch(0, 0.25);
    swap(1, count - 1);
    patch(count - 1, 4.5);
    swap(1, count - 1);
    swap(0, 1);
    patch(0, 7);
  },
);
