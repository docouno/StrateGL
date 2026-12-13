import { expect, it } from 'vitest';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type LayoutGraph, type PlacedScene } from '../src/layout.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { buildSummaries } from '../src/layout/summary.js';
import { createSelector, type Prices, type Selection } from '../src/runtime/selector.js';
import { intersects, rowVisible, visibleRank } from '../src/runtime/visibility.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import type { ScreenPoint, ViewMode } from '../src/viewport/geometry.js';

const root = { id: 'P', parentId: null };
const automatic = { id: null, revision: 0 };
const equal: Prices = { cost: () => 1 };

function objects(containerId: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: containerId + i,
    containerId,
    heightEnvelope: 1,
  }));
}

function flat(count: number): LayoutGraph {
  return { containers: [root], nodes: objects('P', count), landmarks: [], edges: [] };
}

function prepare(scene: PlacedScene) {
  const snapshot = packScene(scene);
  const index = buildTargetIndex(snapshot);
  const model = buildSummaries(snapshot, () => 1);
  const { select } = createSelector(index, model);
  const part = (id: string) => model.regions.findIndex((region) => region.id === id);
  return { select, model, part, index };
}

function view(mode: ViewMode, pitch: number, centerU = 0, centerV = 0) {
  return createViewportCamera({
    mode,
    centerU,
    centerV,
    widthCss: 2048,
    heightCss: 2048,
    zoom: mode === 'plan' ? pitch : (pitch * 2) / Math.sqrt(1.25),
  });
}

function neighbors() {
  const nodes = ['L', 'R'].flatMap((id) =>
    objects(id, 64).map((node, i) => ({
      ...node,
      // Three sites make a single five-unit shelf. The 19×23 leaves
      // meet the horizontal reserve band at u=21 and u=25.
      footprint: i < 61 ? ([1, 1] as const) : ([3, 5] as const),
    })),
  );
  const { scene } = layoutGraph({
    ...flat(0),
    nodes,
    containers: [root, { id: 'L', parentId: 'P' }, { id: 'R', parentId: 'P' }],
  });
  return prepare(scene);
}

it.each([0, 2 ** 50])('uses only intersecting children even at origin %i', (origin) => {
  const { scene } = layoutGraph(
    {
      ...flat(0),
      containers: [root, { id: 'H', parentId: 'P' }, { id: 'S', parentId: 'P' }],
      nodes: [...objects('H', 9000), ...objects('S', 1)],
    },
    { origin: { u: origin, v: origin } },
  );
  const { select, part } = prepare(scene);
  const camera = view('plan', 1, origin + 4.5, origin + 206.5);
  camera.resize(6, 6);
  expect(select(camera, 100, automatic, equal).active).toEqual([part('P')]);
  camera.panBy(0, 2.5);
  expect(select(camera, 100, automatic, equal).active).toEqual([part('P'), part('H'), part('S')]);
  const close = view('plan', 8, origin + 4.5, origin + 206.5);
  close.resize(60, 60);
  const shown = select(close, 100, automatic, equal);
  expect(shown.active).toEqual([part('P'), part('S')]);
  expect(shown.level[part('S')]).toBe(COARSE);
});

it.each(['plan', 'isometric'] as const)(
  'compares projected box corners on every separating axis in %s',
  (mode) => {
    const origin = 2 ** 50;
    const { scene } = layoutGraph(
      {
        ...flat(0),
        landmarks: [
          { id: 'tall', kind: 'test', containerId: 'P', footprint: [3, 2], heightEnvelope: 8 },
        ],
      },
      { origin: { u: origin, v: origin } },
    );
    const { chunks, fragments } = packScene(scene);
    const chunk = chunks[0]!;
    const placement = scene.placements[0]!;
    const camera = view(mode, 4);
    camera.resize(6, 8);
    const screen = [
      [0, 0],
      [0, 8],
      [6, 0],
      [6, 8],
    ];
    // A separating line for two convex polygons is parallel to an edge.
    // Enumerate all pairs of projected corners without constructing their hull.
    function visible(u: number, v: number, width: number, depth: number) {
      const corners: ScreenPoint[] = [];
      for (const x of [u, u + width]) {
        for (const y of [v, v + depth]) {
          for (const z of [0, 8]) {
            corners.push(camera.project(x, y, z, { x: 0, y: 0 }));
          }
        }
      }
      const axes = [
        [1, 0],
        [0, 1],
      ];
      for (const a of corners) {
        for (const b of corners) {
          axes.push([a.y - b.y, b.x - a.x]);
        }
      }
      return axes.every(([dx, dy]) => {
        const box = corners.map(({ x, y }) => x * dx! + y * dy!);
        const canvas = screen.map(([x, y]) => x! * dx! + y! * dy!);
        return (
          Math.min(...box) <= Math.max(...canvas) + 1e-10 &&
          Math.min(...canvas) <= Math.max(...box) + 1e-10
        );
      });
    }
    for (let u = -10; u <= 8; u++) {
      for (let v = -10; v <= 8; v++) {
        camera.flyTo({ centerU: origin + u, centerV: origin + v, zoom: camera.zoom }, 0);
        const region = fragments[0]!;
        expect(intersects(camera, region.bounds)).toBe(
          visible(region.u, region.v, region.spanU, region.spanV),
        );
        expect(rowVisible(camera, chunk, chunk.landmarks, 0)).toBe(
          visible(placement.u, placement.v, 3, 2),
        );
      }
    }
  },
);

it.each([1, 257])('admits a raised port without exposing the rounded volume for %i rows', (n) => {
  const height = 100_000_003;
  const { scene } = layoutGraph({
    ...flat(0),
    nodes: [
      {
        id: 'raised',
        containerId: 'P',
        footprint: [2, 2],
        heightEnvelope: height,
        ports: [{ id: 'port', side: 'uMax', u: 2, v: 1, z: height }],
      },
      ...objects('P', n - 1),
    ],
  });
  const { select, model, index } = prepare(scene);
  const { u, v } = scene.placements[0]!;
  const lift = Math.sqrt(1.5) * height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    zoom: 400,
    centerU: u + 2 - lift,
    centerV: v + 1 - lift,
  });
  const part = model.regionByRank[0]!;
  expect(model.regions[part]!.bounds.maxHeightZ).toBeGreaterThan(Math.fround(height));
  expect(visibleRank(index, camera, 0)).toBe(false);
  const frame = select(camera, 100, { id: 'raised', revision: 1 }, equal);
  expect(frame.level[part]).toBe(FULL);
  expect(frame.focusRegion).toBe(-1);
});

it('retains the fractional offset of a raised port beyond the grid precision at 2^50', () => {
  const height = 100_000_003;
  const { scene } = layoutGraph(
    {
      ...flat(0),
      nodes: [
        {
          id: 'raised',
          containerId: 'P',
          footprint: [2, 2],
          heightEnvelope: height,
          ports: [{ id: 'port', side: 'uMax', u: 2, v: 1.0625, z: height }],
        },
      ],
    },
    { origin: { u: 2 ** 50, v: 2 ** 50 } },
  );
  const { select, index } = prepare(scene);
  const { u, v } = scene.placements[0]!;
  const lift = Math.sqrt(1.5) * height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 20,
    heightCss: 420,
    zoom: 400,
    centerU: u + 2 - lift,
    centerV: v + 1 - lift,
  });
  // The port projects 0.0625 * 200 = 12.5 CSS pixels left of center.
  expect(select(camera, 100, automatic, equal).level[0]).toBe(SUMMARY);
  camera.resize(25, 420);
  expect(select(camera, 100, automatic, equal).level[0]).toBe(FULL);
  expect(visibleRank(index, camera, 0)).toBe(false);
});

it.each(['plan', 'isometric'] as const)(
  'keeps both lower boundaries closed to reversals in %s',
  (mode) => {
    const { select } = prepare(layoutGraph(flat(1)).scene);
    let frame: Selection | undefined;
    function show(pitch: number) {
      frame = select(view(mode, pitch), 100, automatic, equal, frame);
      return frame.level[0];
    }
    expect([2.97, 3, 2.97, 2.55, 2.547, 2.58].map(show)).toEqual([
      SUMMARY,
      COARSE,
      COARSE,
      COARSE,
      SUMMARY,
      SUMMARY,
    ]);
    expect([9.9, 10, 9.9, 8, 7.99, 8.1].map(show)).toEqual([
      COARSE,
      FULL,
      FULL,
      FULL,
      COARSE,
      COARSE,
    ]);
    for (const [hi, lo, from, to] of [
      [3, 2.55, SUMMARY, COARSE],
      [10, 8, COARSE, FULL],
    ] as const) {
      expect(show(hi)).toBe(to);
      for (let i = 0; i < 20; i++) {
        expect(show(hi * (i % 2 ? 1.01 : 0.99))).toBe(to);
      }
      expect(show(lo * 0.99)).toBe(from);
      for (let i = 0; i < 20; i++) {
        expect(show(lo * (i % 2 ? 0.99 : 1.01))).toBe(from);
      }
    }
  },
);

it.each(['plan', 'isometric'] as const)(
  'orders ties, retained steps, focus and reserve in %s',
  (mode) => {
    const { select, part } = neighbors();
    const camera = view(mode, 4, 23, 13.5);
    const left = part('L');
    const right = part('R');
    let rightDelta = 50;
    let band = 4;
    const prices: Prices = {
      cost(i, level, wider) {
        if (i === 0) {
          return (level === SUMMARY ? 40 : 0) + (wider ? band : 0);
        }
        return 20 + (level === SUMMARY ? 0 : i === left ? 50 : rightDelta);
      },
    };
    const focus = { id: 'R', revision: 1 };
    const initial = select(camera, 100, automatic, prices);
    expect(initial.cost).toBe(90);
    expect(initial.level[left]).toBe(COARSE);
    expect(initial.deferredExpansions).toBe(1);
    camera.panBy(-0.1, 0);
    const held = select(camera, 100, automatic, prices, initial);
    expect(held.level[left]).toBe(COARSE);
    expect(select(camera, 100, automatic, prices).level[right]).toBe(COARSE);
    expect(select(camera, 100, focus, prices, held).level[right]).toBe(COARSE);
    rightDelta = 61;
    expect(select(camera, 100, focus, prices, held).level[left]).toBe(COARSE);
    rightDelta = 55;
    band = 6;
    expect(select(camera, 100, automatic, prices).level[right]).toBe(SUMMARY);
    const forced = select(camera, 100, focus, prices);
    expect(forced.level[right]).toBe(COARSE);
    expect(select(camera, 100, automatic, prices, forced).level[right]).toBe(COARSE);
    const reverse = view(mode, 2.8, 23, 13.5);
    expect(select(reverse, 100, focus, prices).level[right]).toBe(SUMMARY);
  },
);

it('reserves an incoming neighbor without showing or charging it before contact', () => {
  const { select, part } = neighbors();
  const camera = view('plan', 4, 14.75, 13.5);
  camera.resize(80, 80);
  const left = part('L');
  const right = part('R');
  const prices: Prices = {
    cost(i, level) {
      return i === left ? (level === SUMMARY ? 40 : 95) : i === right ? 6 : 0;
    },
  };
  // R starts one CSS pixel beyond the edge. With no reserve, 95 would fit
  // now and jump to 101 on the next pan.
  const before = select(camera, 100, automatic, prices);
  expect(before.level[left]).toBe(SUMMARY);
  expect(before.level[right]).toBe(HIDDEN);
  expect(before.cost).toBe(40);
  expect(before.deferredExpansions).toBe(1);
  camera.panBy(-1, 0);
  const arrived = select(camera, 100, automatic, prices, before);
  expect(arrived.cost).toBe(46);
  expect(arrived.level[right]).toBe(SUMMARY);
  camera.panBy(8, 0);
  const away = select(camera, 100, automatic, prices, arrived);
  expect(away.cost).toBe(95);
  expect(away.level[left]).toBe(COARSE);
  camera.panBy(-7, 0);
  expect(select(camera, 100, automatic, prices, away).cost).toBe(95);
});

it('prices focus with the entire trial, including the minimum, and retries after a discount', () => {
  const { select, part } = neighbors();
  const camera = view('plan', 4, 22, 14);
  const left = part('L');
  const right = part('R');
  const accepted: number[] = [];
  const prices: Prices = {
    cost(i, level) {
      if (i === 0) {
        return level === SUMMARY ? 94 : 0;
      }
      return level === SUMMARY || i === right ? 20 : 74;
    },
    focusCost(level) {
      return { cost: level[right] === COARSE ? 4 : 6, reserve: 0 };
    },
    accept(i) {
      accepted.push(i);
    },
  };
  const unsupported = select(camera, 99, automatic, prices);
  expect(unsupported).toMatchObject({ active: [], cost: 0, requiredInstances: 100 });
  expect(accepted).toEqual([]);
  const supported = select(camera, 100, automatic, prices, unsupported);
  expect(supported.requiredInstances).toBeNull();
  expect(accepted).toEqual([0, 0, right, left]);
  expect(supported.cost).toBe(98);
  expect(supported.deferredExpansions).toBe(0);
});

it('retries a Full page that only fits after a neighbor becomes cheaper', () => {
  const { select, part } = neighbors();
  const camera = view('plan', 12, 22, 14);
  const left = part('L');
  const right = part('R');
  const accepted: number[] = [];
  const limits: (number | undefined)[] = [];
  const prices: Prices = {
    cost(i, level, wide, limit) {
      if (i === 0) {
        return 10;
      }
      if (i === right) {
        return level === SUMMARY ? 30 : 10;
      }
      if (level === FULL && !wide) {
        limits.push(limit);
        // The body alone can rule out the first attempt.
        if (limit !== undefined && limit < 70) {
          return 70;
        }
      }
      return level === FULL ? 80 : 20;
    },
    accept(i) {
      accepted.push(i);
    },
  };
  const result = select(camera, 100, { id: 'L0', revision: 1 }, prices);
  expect(limits).toEqual([60, 80]);
  expect(accepted).toEqual([0, 0, left, right, left, right]);
  expect(result.level[left]).toBe(FULL);
  expect(result.cost).toBe(100);
  expect(result.deferredExpansions).toBe(0);
});

it('retries a partially priced Full band when another leaf releases its reserve', () => {
  const { select, part } = neighbors();
  const camera = view('plan', 12, 22, 14);
  const left = part('L');
  const right = part('R');
  const limits: (number | undefined)[] = [];
  const result = select(camera, 100, automatic, {
    cost(i, level, band, limit) {
      if (i === right) {
        return band && level !== FULL ? 30 : 10;
      }
      if (i !== left || level !== FULL) {
        return i === left ? 20 : 10;
      }
      if (!band) {
        return 40;
      }
      limits.push(limit);
      return limit !== undefined && limit < 65 ? 65 : 80;
    },
  });
  expect(limits).toEqual([60, 80]);
  expect(result.level[left]).toBe(FULL);
  expect(result.cost).toBe(60);
  expect(result.deferredExpansions).toBe(0);
});

it('prices a priority Full band only when a competing leaf needs the reserve', () => {
  const { select, part } = neighbors();
  const camera = view('plan', 12, 22, 14);
  const left = part('L');
  const right = part('R');
  const bands: number[] = [];
  const prices: Prices = {
    cost(i, level, band) {
      if (level === FULL && band) {
        bands.push(i);
        if (i === left) {
          return 90;
        }
      }
      return i === right && level === FULL ? 30 : 10;
    },
  };
  const retained = select(camera, 100, automatic, equal);
  const replay = select(camera, 100, automatic, prices, retained);
  expect(replay.level[left]).toBe(FULL);
  expect(replay.level[right]).toBe(FULL);
  expect(bands).toEqual([]);
  const competing = select(camera, 100, { id: 'L0', revision: 1 }, prices);
  expect(competing.level[left]).toBe(FULL);
  expect(competing.level[right]).toBe(COARSE);
  expect(bands).toEqual([left]);
});

it('retries deferred detail when only the cost of incoming pages drops', () => {
  const { select, part } = neighbors();
  const camera = view('plan', 4, 23, 13.5);
  const left = part('L');
  const right = part('R');
  const accepted: number[] = [];
  const prices: Prices = {
    cost(i, level, wider) {
      if (i === 0) {
        return level === SUMMARY ? 40 : 0;
      }
      if (i === right) {
        return wider && level === SUMMARY ? 27 : 20;
      }
      return level === SUMMARY ? 20 : 74;
    },
    accept(i) {
      accepted.push(i);
    },
  };
  // Opening the parent keeps the actual cost at 40 but needs seven more rows nearby.
  expect(select(camera, 46, automatic, prices).level[0]).toBe(SUMMARY);
  accepted.length = 0;
  expect(select(camera, 100, automatic, prices).cost).toBe(94);
  expect(accepted).toEqual([0, 0, right, left]);
});

it.each(['plan', 'isometric'] as const)(
  'pins one eligible technical path to explicit focus in %s',
  (mode) => {
    const { scene } = layoutGraph(flat(257));
    const { select, model } = prepare({
      ...scene,
      fragments: [{ ...scene.fragments[0]!, spanU: 32, spanV: 9 }],
      placements: scene.placements.map((row, i) => ({
        ...row,
        u: (i % 16) + (i >= 129 ? 16 : 0),
        v: Math.floor((i < 129 ? i : i - 128) / 16),
      })),
    });
    expect(model.regions).toHaveLength(3);
    const [left, right] = model.regions[0]!.children;
    const camera = view(mode, 4, 16, 4.5);
    const prices: Prices = {
      cost(i, level) {
        return i === 0 ? 0 : level === SUMMARY ? 20 : 70;
      },
    };
    const focus = { id: 'P', revision: 1 };
    camera.panBy(0.1, 0);
    let frame = select(camera, 100, focus, prices);
    expect(frame.level[left!]).toBe(COARSE);
    for (let i = 0; i < 20; i++) {
      camera.panBy(i % 2 ? 0.2 : -0.2, 0);
      frame = select(camera, i === 6 ? 75 : 100, focus, prices, frame);
      expect(frame.focusRegion).toBe(left);
      expect(frame.level[left!]).toBe(i === 6 ? SUMMARY : COARSE);
    }
    camera.panBy(-0.2, 0);
    const repeat = { ...focus, revision: 2 };
    const failed = select(camera, 100, repeat, prices, frame);
    expect(failed.level[right!]).toBe(COARSE);
    expect(select(camera, 100, focus, prices, frame).level[left!]).toBe(COARSE);
    const fresh = select(camera, 100, repeat, prices, frame);
    expect(fresh.level[right!]).toBe(COARSE);
    const target = { id: 'P0', revision: 3 };
    expect(select(camera, 100, target, prices, fresh).level[left!]).toBe(COARSE);
  },
);

function splitLeaf() {
  return prepare(
    layoutGraph({
      ...flat(0),
      nodes: objects('P', 257).map((node) => ({ ...node, footprint: [1, 2] as const })),
    }).scene,
  );
}

it('holds the chosen terminal through budget loss without reopening it below threshold', () => {
  const { select, model } = splitLeaf();
  const before = select(view('plan', 4, 16.5, 37), 42, automatic, equal);
  const camera = view('plan', 2.8, 26, 17);
  const focus = { id: 'P', revision: 1 };
  // The nearest path 1 → 5 is too expensive. Opening 9 costs one row, then
  // 10 and 11 save one each, admitting 6. Moving 6 first would block 9.
  expect(model.regions[0]!.children).toEqual([1, 6, 9, 12]);
  const summary = [40, 10, 10, 10, 10, 10, 10, 6, 6, 10, 6, 5, 10];
  const prices: Prices = {
    cost(i, level) {
      if (level === OPEN) {
        return 0;
      }
      if (level === SUMMARY) {
        return summary[i]!;
      }
      return i === 10 || i === 11 ? summary[i]! - 1 : 100;
    },
  };
  let frame = before;
  for (let i = 0; i < 3; i++) {
    frame = select(camera, 42, focus, prices, frame);
    expect(frame.focusRegion).toBe(5);
    expect(frame.cost).toBe(41);
    expect([...frame.openOrder]).toEqual([1, 0, 0, 0, 0, 0, 5, 0, 0, 2, 3, 4, 0]);
  }
  frame = select(camera, 500, focus, prices, frame);
  expect(frame.level[1]).toBe(SUMMARY);
  // A fresh command must reach a terminal. The closer group 6 has none
  // eligible in this band, so the closest valid path is 9 → 11.
  frame = select(camera, 500, { ...focus, revision: 2 }, prices, frame);
  expect(frame.focusRegion).toBe(11);
});

it('replaces only the hidden suffix of an owner focus path', () => {
  const { select } = splitLeaf();
  const focus = { id: 'P', revision: 1 };
  const start = select(view('plan', 4, 26, 17), 100, focus, equal);
  expect(start.focusRegion).toBe(5);
  // The viewport now intersects 1 → 3 and the closer 6 → 7, but no longer 1 → 5.
  const moved = view('plan', 4, 31, 8);
  moved.resize(44, 40);
  const next = select(moved, 100, focus, equal, start);
  expect(next.focusRegion).toBe(3);
  expect(select(moved, 100, { ...focus, revision: 2 }, equal, next).focusRegion).toBe(7);
});

function nested() {
  return layoutGraph({
    containers: [
      root,
      { id: 'A', parentId: 'P' },
      { id: 'X', parentId: 'P' },
      { id: 'D', parentId: 'A' },
      { id: 'E', parentId: 'A' },
      { id: 'F', parentId: 'A' },
      { id: 'Y', parentId: 'X' },
    ],
    nodes: [...objects('D', 1), ...objects('E', 1), ...objects('F', 1), ...objects('Y', 24)],
    landmarks: [],
    edges: [],
  }).scene;
}

it('replays the accepted sequence through intermediate discounts before a larger sibling', () => {
  const { model, select, part } = prepare(nested());
  // Opening A takes +17. D, E, F then each save one row. X (+5) has a
  // larger pitch and would prevent A from opening if it jumped the queue.
  const table: Record<string, number[]> = {
    P: [79, 0],
    A: [39, 2],
    X: [40, 5],
    D: [18, 17],
    E: [18, 17],
    F: [18, 17],
    Y: [40, 100],
  };
  const costs: number[] = [];
  let total = 0;
  let candidate = 0;
  const prices: Prices = {
    cost(i, level) {
      return table[model.regions[i]!.id]![Number(level !== SUMMARY)]!;
    },
    focusCost(levels) {
      candidate = levels.reduce(
        (sum, level, i) => (level ? sum + prices.cost(i, level, false) : sum),
        0,
      );
      return { cost: 0, reserve: 0 };
    },
    accept() {
      if (candidate !== total) {
        costs.push(candidate);
      }
      total = candidate;
    },
  };
  let frame = select(view('plan', 4), 100, { id: 'A', revision: 1 }, prices);
  expect(frame.level[part('X')]).toBe(OPEN);
  expect(costs).toEqual([79, 96, 95, 94, 93, 98]);
  for (let i = 0; i < 21; i++) {
    costs.length = 0;
    frame = select(view('plan', i === 0 ? 4 : i % 2 ? 3.96 : 4.04), 100, automatic, prices, frame);
    expect(costs).toEqual([79, 96, 95, 94, 93, 98]);
    expect(frame.deferredExpansions).toBe(1);
    expect(frame.cost).toBe(98);
  }
  expect(select(view('plan', 4), 100, automatic, prices).level[part('A')]).toBe(SUMMARY);
});

it.each(['plan', 'isometric'] as const)(
  'matches a sorted full-view reference through changing prices in %s',
  (mode) => {
    const scene = nested();
    const { select, model } = prepare(scene);
    const fragments = scene.fragments;
    // No technical groups in this fixture. Derive the frontier directly from
    // the input tree and rebuild every candidate's total after every step.
    const children = new Map(
      scene.containers.map(
        ({ id }) =>
          [id, scene.containers.filter((c) => c.parentId === id).map((c) => c.id)] as const,
      ),
    );
    let previous: Selection | undefined;
    let accepted: string[] = [];
    for (let frame = 0; frame < 60; frame++) {
      const pitch = [2, 4, 2.8, 10.1, 8.1, 6][frame % 6]!;
      const budget = 55 + (frame % 23);
      const goal = frame % 5 === 0 ? 'D0' : frame % 7 === 0 ? 'Y' : null;
      const focus = { id: goal, revision: frame };
      const priority = goal === 'D0' ? ['P', 'A', 'D', 'D+'] : goal === 'Y' ? ['P', 'X', 'Y'] : [];
      const camera = view(mode, pitch, frame % 24, 12);
      const reserve = frame % 4;
      function price(id: string, level: number) {
        if (id === 'P') {
          return level === SUMMARY ? 10 : 2;
        }
        return 1 + ((id.charCodeAt(0) * (level + frame) + level * 17) % 21);
      }
      const prices: Prices = {
        cost(i, level, band) {
          return price(model.regions[i]!.id, level) + (band && i === 0 ? reserve : 0);
        },
      };
      const next: string[] = [];
      let shown = new Map<string, number>([['P', SUMMARY]]);
      const sum = (state: Map<string, number>) =>
        [...state].reduce((cost, [id, level]) => cost + price(id, level), 0);
      let blocked: number;
      for (;;) {
        const steps = [];
        for (const [id, level] of shown) {
          if (level === FULL || level === OPEN) {
            continue;
          }
          const full = level === COARSE;
          const key = full ? id + '+' : id;
          const old = accepted.indexOf(key);
          const childIds = children.get(id)!;
          const boxes = fragments.filter((f) => childIds.includes(f.logicalContainerId));
          const extent = boxes.length
            ? Math.max(...boxes.map((f) => Math.max(f.spanU, f.spanV)))
            : 2;
          const size = pitch * (full ? 1 : extent);
          const threshold = full ? (old < 0 ? 10 : 8) : old < 0 ? 6 : 5.1;
          if (size < threshold) {
            continue;
          }
          const rect = fragments.find((f) => f.logicalContainerId === id)!;
          const du = rect.u + rect.spanU / 2 - camera.centerU;
          const dv = rect.v + rect.spanV / 2 - camera.centerV;
          const d = mode === 'plan' ? Math.hypot(du, dv) : Math.hypot(du - dv, (du + dv) / 2);
          const trial = new Map(shown);
          trial.set(id, full ? FULL : childIds.length ? OPEN : COARSE);
          for (const child of childIds) {
            trial.set(child, SUMMARY);
          }
          const rank = priority.includes(key) ? -1 : old < 0 ? Infinity : old;
          steps.push({ rank, size, d, key, trial });
        }
        steps.sort(
          (a, b) => a.rank - b.rank || b.size - a.size || a.d - b.d || (a.key < b.key ? -1 : 1),
        );
        const winner = steps.find(({ trial, rank }) => {
          const cost = sum(trial);
          const buffer =
            cost > sum(shown) && rank === Infinity ? Math.max(reserve, Math.ceil(budget / 50)) : 0;
          return cost + buffer <= budget;
        });
        if (!winner) {
          blocked = steps.length;
          break;
        }
        shown = winner.trial;
        next.push(winner.key);
      }
      previous = select(camera, budget, focus, prices, previous);
      const actual: string[] = [];
      for (const [i, region] of model.regions.entries()) {
        expect(previous.level[i]).toBe(shown.get(region.id) ?? HIDDEN);
        if (previous.openOrder[i]) {
          actual[previous.openOrder[i] - 1] = region.id;
        }
        if (previous.fullOrder[i]) {
          actual[previous.fullOrder[i] - 1] = region.id + '+';
        }
      }
      expect(actual).toEqual(next);
      expect(previous.cost).toBe(sum(shown));
      expect(previous.deferredExpansions).toBe(blocked);
      accepted = next;
    }
  },
);

it('rechecks the experimental 69-pixel outer span against physical grid pitch', () => {
  for (const [count, pitch] of [
    [1, 3],
    [257, 2.9],
  ] as const) {
    const { scene } = layoutGraph(flat(count));
    const { select } = prepare(scene);
    const { spanU, spanV } = scene.fragments[0]!;
    const probe = Math.max(spanU, spanV) * pitch >= 69;
    let wideQueries = 0;
    const frame = select(view('plan', pitch), 100, automatic, {
      cost(_index, _level, wide) {
        wideQueries += Number(wide);
        return 1;
      },
    });
    expect(frame.level[0] !== SUMMARY).toBe(!probe);
    expect(frame.level[0] !== SUMMARY).toBe(pitch * 2 >= 6);
    if (pitch < 3) {
      expect(wideQueries).toBe(0);
      expect(frame.visited).toBe(1);
    }
  }
});
