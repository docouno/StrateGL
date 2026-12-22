import { expect, it } from 'vitest';
import { compileWorldPack, createViewportCamera, Prisms } from '../src/index.js';
import {
  layoutGraph,
  packScene,
  type LayoutGraph,
  type PlacementMode,
  type SceneSnapshot,
} from '../src/layout.js';
import { OPEN, SUMMARY } from '../src/layout/detail.js';
import type { RenderChunk } from '../src/render/backend.js';
import { SEGMENT_STRIDE } from '../src/render/descriptors.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createSelector } from '../src/runtime/selector.js';
import { createWallSelection } from '../src/runtime/wall-selection.js';
import { prepareHighlight } from '../src/runtime/routing.js';
import { drawPrepared, drawProbe } from './lod-draws.js';

const root = { id: 'r', parentId: null };

function grid(placement: PlacementMode, origin = 0, size = 14) {
  const children = Array.from({ length: 9 }, (_, i) => ({ id: 'c' + i, parentId: 'r' }));
  const graph: LayoutGraph = {
    containers: [root, ...children],
    nodes: children.map(({ id }) => ({ id: 'n' + id, containerId: id, footprint: [size, size] })),
    landmarks: [],
    edges: [],
  };
  return packScene(
    layoutGraph(graph, {
      placementMode: () => placement,
      origin: { u: origin, v: -origin },
      reserveRatio: 0,
      minFreeSlots: 0,
    }),
  );
}

function direct(snapshot: SceneSnapshot) {
  const chunks: RenderChunk[] = [];
  prepareScene(snapshot, compileWorldPack(Prisms), 'draw').install({
    installSceneChunk(_id, chunk) {
      chunks.push(chunk.source);
    },
  });
  return chunks;
}

it.each([
  [14, 48, 8],
  [29, 56, 48],
  [46, 96, 16],
])(
  'shares matching wall meshes across chunk anchors for %i-unit objects',
  (size, count, shapes) => {
    const { binding, pages } = drawProbe(grid('docked', 0, size));
    const ids = new Set<string>();
    for (const walls of binding.lod!.walls!.values()) {
      for (const { open, closed } of walls) {
        ids.add(open);
        ids.add(closed);
      }
    }
    const batches = [...ids].map((id) => pages.get(id)!.polylines![0]!);
    // At 29 the same open segment occurs on walls with different closed
    // cuts. At 46 two full-length clips need different endpoints.
    expect(ids.size).toBe(count);
    expect(new Set(batches.map((batch) => batch.segments.join(','))).size).toBe(shapes);
    expect(new Set(batches).size).toBe(shapes);
  },
);

// Inspect submitted segments, including the clip parameters. An opaque
// overdraw would hide duplicates in the framebuffer.
function intervals(
  chunks: readonly RenderChunk[],
  axis: 'u' | 'v',
  at: number,
  from: number,
  to: number,
  origin = 0,
  color = 'outline',
) {
  const result: number[][] = [];
  for (const { originU, originV, polylines } of chunks) {
    const offsets = [originU - origin, originV + origin];
    const normal = axis === 'u' ? 0 : 1;
    const along = 1 - normal;
    for (const batch of polylines ?? []) {
      if (batch.color !== color) {
        continue;
      }
      const s = batch.segments;
      for (let i = 0; i < s.length; i += SEGMENT_STRIDE) {
        if (s[i + normal]! + offsets[normal]! !== at || s[i + normal] !== s[i + 3 + normal]) {
          continue;
        }
        const a = offsets[along]! + s[i + along]!;
        const d = s[i + 3 + along]! - s[i + along]!;
        const x = a + d * s[i + 13]!;
        const y = a + d * s[i + 14]!;
        const lo = Math.max(from, Math.min(x, y));
        const hi = Math.min(to, Math.max(x, y));
        if (hi > lo) {
          result.push([lo, hi]);
        }
      }
    }
  }
  return result.sort((a, b) => a[0]! - b[0]!);
}

const open = [
  [2, 9.5],
  [10.5, 16],
  [16, 18],
];
const closed = [
  [2, 16],
  [16, 18],
];
const seam = (chunks: readonly RenderChunk[], origin = 0) =>
  intervals(chunks, 'u', 34, 2, 18, origin);

it.each([0, 2 ** 40, -(2 ** 40)])(
  'cuts a single wall in both directions at origin %i',
  (origin) => {
    const pages = direct(grid('docked', origin));
    expect(seam(pages, origin)).toEqual(open);
    expect(intervals(pages, 'v', 34, 2, 18, origin)).toEqual(open);
    expect(intervals(pages, 'u', 34, 2, 18, origin, 'hairline')).toEqual([]);
    expect(seam(direct(grid('continuous', origin)), origin)).toEqual([]);
  },
);

it('preserves the unshared part of a stepped wall and suppresses coincident wrappers', () => {
  const graph: LayoutGraph = {
    containers: [
      root,
      { id: 'a', parentId: 'r' },
      { id: 'b', parentId: 'r' },
      { id: 'c', parentId: 'b' },
      { id: 'd', parentId: 'c' },
    ],
    nodes: [{ id: 'long', containerId: 'a', footprint: [6, 1] }],
    landmarks: [],
    edges: [],
  };
  for (const mode of ['docked', 'continuous'] as const) {
    const layout = layoutGraph(graph, {
      placementMode: () => mode,
      minFreeSlots: 0,
      reserveRatio: 0,
    });
    const { axis, at, start, end } = layout.branches[0]!.contacts[0]!;
    expect([axis, at, start, end]).toEqual(['v', 5, 2, 5]);
    const pages = direct(packScene(layout));
    expect(intervals(pages, 'v', 5, 2, 10)).toEqual(
      mode === 'docked'
        ? [
            [2, 3],
            [4, 5],
            [5, 10],
          ]
        : [],
    );
    expect(intervals(pages, 'v', 8, 2, 5)).toEqual(mode === 'docked' ? [[2, 5]] : []);
  }
});

const pose = {
  mode: 'plan',
  centerU: 34,
  centerV: 10,
  zoom: 32,
  widthCss: 640,
  heightCss: 480,
} as const;

it('keeps both ends of a one-unit wall between two T junctions', () => {
  const graph: LayoutGraph = {
    containers: [root, ...['a', 'b', 'c'].map((id) => ({ id, parentId: 'r' }))],
    nodes: [
      { id: 'direct', containerId: 'r', footprint: [2, 2] },
      { id: 'tall', containerId: 'a', footprint: [1, 2] },
    ],
    landmarks: [],
    edges: [],
  };
  const snapshot = packScene(
    layoutGraph(graph, { placementMode: () => 'docked', minFreeSlots: 0, reserveRatio: 0 }),
  );
  const { replay, pages } = drawProbe(snapshot);
  const frame = replay(createViewportCamera({ ...pose, centerU: 5.5, centerV: 6 }), 1)();
  for (const chunks of [direct(snapshot), frame.ids.map((id) => pages.get(id)!)]) {
    expect(intervals(chunks, 'v', 6, 5, 6)).toEqual([
      [5, 5.25],
      [5.75, 6],
    ]);
  }
});

it.each(['continuous', 'docked'] as const)(
  'charges one outer perimeter above a wrapped %s branch',
  (mode) => {
    const chain = Array.from({ length: 7 }, (_, i) => ({
      id: 'c' + i,
      parentId: i ? 'c' + (i - 1) : null,
    }));
    const children = ['a', 'b'].map((id) => ({ id, parentId: 'c6' }));
    const layout = layoutGraph(
      {
        containers: [...chain, ...children],
        nodes: children.map(({ id }) => ({ id: 'n' + id, containerId: id })),
        landmarks: [],
        edges: [],
      },
      { placementMode: () => mode, minFreeSlots: 0, reserveRatio: 0 },
    );
    const scene = { ...layout.scene, fragments: layout.scene.fragments.toReversed() };
    const snapshot = packScene({ ...layout, scene });
    const outside = (chunks: RenderChunk[]) => intervals(chunks, 'u', 0, 0, 10);
    expect(outside(direct(packScene(scene)))).toHaveLength(7);
    expect(outside(direct(snapshot))).toEqual([[0, 10]]);

    const probe = drawProbe(snapshot);
    const camera = createViewportCamera({ ...pose, centerU: 5, centerV: 6 });
    const frame = probe.replay(camera, 1, 32)();
    expect(outside(frame.ids.map((id) => probe.pages.get(id)!))).toEqual([[0, 10]]);
    expect(frame.count).toBe(mode === 'continuous' ? 23 : 31);
    expect(frame.choice.cost).toBe(frame.count);
    expect(frame.view.targets.visible('na')).toBe(true);
    expect(frame.view.targets.visible('nb')).toBe(true);
  },
);

it.each([29, 34])('charges the wall exactly once from either side at u=%i', (centerU) => {
  const probe = drawProbe(grid('docked'));
  const camera = createViewportCamera({ ...pose, centerU });
  const sample = (budget: number) => {
    const frame = probe.replay(camera, 1, budget)();
    const chunks = frame.ids.map((id) => probe.pages.get(id)!);
    return {
      wall: seam(chunks),
      count: frame.count,
      cost: frame.choice.cost,
      targets: ['c1', 'c2'].map((id) => frame.view.targets.visible(id)),
    };
  };
  expect(sample(8)).toEqual({ wall: [], count: 8, cost: 8, targets: [false, false] });
  expect(sample(23)).toEqual({
    wall: closed,
    count: centerU === 29 ? 22 : 18,
    cost: centerU === 29 ? 22 : 18,
    targets: [centerU === 29, centerU !== 29],
  });
  // 23 visible instances and one instance of admission headroom.
  expect(sample(24)).toEqual({ wall: open, count: 23, cost: 23, targets: [true, true] });
  camera.flyTo({ centerU: 34, centerV: 9, zoom: 27 }, 0);
  expect(sample(29).wall).toEqual(closed);
  const expanded = probe.replay(camera, 2, 30)();
  expect(expanded.choice).toMatchObject({ cost: 23, bandCost: 30 });
  expect(seam(expanded.ids.map((id) => probe.pages.get(id)!))).toEqual(open);
});

it('queries the visible sections of a wall spanning 96 chunk rows as the camera moves', () => {
  const children = ['a', 'b'].map((id) => ({ id, parentId: 'r' }));
  const layout = layoutGraph(
    {
      containers: [root, ...children],
      nodes: children.map(({ id }) => ({ id: 'n' + id, containerId: id, footprint: [14, 1530] })),
      landmarks: [],
      edges: [],
    },
    { placementMode: () => 'docked', minFreeSlots: 0, reserveRatio: 0 },
  );
  const probe = drawProbe(packScene(layout));
  const camera = createViewportCamera({ ...pose, centerU: 18, centerV: 8, zoom: 64 });
  const draw = probe.replay(camera, 1);
  function wallAt(centerV: number) {
    camera.flyTo({ centerU: 18, centerV, zoom: 64 }, 0);
    const chunks = draw().ids.map((id) => probe.pages.get(id)!);
    return intervals(chunks, 'u', 18, 2, 1534);
  }
  expect(wallAt(8)).toEqual([[2, 16]]);
  expect(wallAt(768)).toEqual([
    [752, 767.5],
    [768.5, 784],
  ]);
  expect(wallAt(1528)).toEqual([[1520, 1534]]);
  expect(wallAt(8)).toEqual([[2, 16]]);
});

it('retries a rejected neighbor when a growing frame makes shared walls cheaper', () => {
  const { binding, index, pages } = drawProbe(grid('docked'));
  const camera = createViewportCamera({
    ...pose,
    centerU: 29,
    centerV: 17.65,
    zoom: 20,
    widthCss: 380,
    heightCss: 640,
  });
  const model = binding.overview!.model;
  const selector = createSelector(index, model);
  const walls = createWallSelection(
    binding.lod!.walls!,
    model.regions,
    camera,
    (id) => pages.get(id)!.polylines![0]!.segments.length / SEGMENT_STRIDE,
  );
  const [left, right] = model.regions[model.root]!.children;
  walls.begin(1, 0, 0);
  // Isolate sharing. Opening left first would cost 5 + 7, above the
  // reserved limit of 11. Opening right grows the frame from 5 to 6,
  // but now left only costs 5, so it must return to the queue.
  const choice = selector.select(
    camera,
    12,
    { id: null, revision: 0 },
    {
      walls,
      cost: (i, detail) => (i === right && detail === SUMMARY ? 5 : 0),
    },
  );
  expect(choice.openOrder[right!]!).toBeLessThan(choice.openOrder[left!]!);
  expect(choice.level[left!]).toBe(OPEN);
  expect(choice.level[right!]).toBe(OPEN);
  expect(choice.deferredExpansions).toBe(0);
  expect(choice.cost).toBe(11);
  expect(walls.visit(choice)).toBe(choice.cost);
});

it.each(['continuous', 'docked'] as const)(
  'prices a full selection perimeter in %s',
  (placement) => {
    const probe = drawProbe(grid(placement));
    const camera = createViewportCamera(pose);
    const normal = probe.replay(camera, 1)();
    const selected = probe.replay(camera, 1, 80, {
      interaction: {
        intent: { id: null, revision: 0 },
        focusOrigin: null,
        focusAncestors: [],
        reveal: null,
        selectionRevision: 1,
        selected: new Set(['c1']),
      },
    })();
    // Each of the four sides of c1 is split over two chunks.
    expect(selected.count).toBe(normal.count! + 8);
    expect(selected.choice.cost).toBe(normal.choice.cost + 8);
    expect(seam(selected.ids.map((id) => probe.pages.get(id)!))).toEqual(
      placement === 'continuous' ? [] : open,
    );
  },
);

it('prices each transition cut including when it reverses before settling', () => {
  const probe = drawProbe(grid('docked'));
  const camera = createViewportCamera({ ...pose, zoom: 0.1 });
  const draw = probe.replay(camera, 1, 160);
  const wall = (ids: readonly string[]) => seam(ids.map((id) => probe.pages.get(id)!));
  expect(wall(draw(0).ids)).toEqual([]);
  camera.flyTo(pose, 0);
  draw(20);
  for (const [time, side] of [
    [90, 'a'],
    [145, 'b'],
  ] as const) {
    const frame = draw(time);
    expect(frame.blend!.active).toBe(side);
    expect(wall(frame.ids)).toEqual([]);
    expect(wall(frame.blend!.chunksB)).toEqual(open);
    expect(frame.count).toBe(8 + 31);
  }
  expect(wall(draw(240).ids)).toEqual(open);
  camera.flyTo({ ...pose, zoom: 0.1 }, 0);
  draw(250);
  const closing = draw(320);
  expect(wall(closing.ids)).toEqual(open);
  expect(wall(closing.blend!.chunksB)).toEqual([]);
  camera.flyTo(pose, 0);
  draw(340);
  const settled = draw(500);
  expect(settled.blend).toBeUndefined();
  expect(settled.count).toBe(31);
  expect(wall(settled.ids)).toEqual(open);
});

function transit(side: number, size: number, i: number, j: number) {
  const children = Array.from({ length: side ** 2 }, (_, k) => ({ id: 'c' + k, parentId: 'r' }));
  const map = layoutGraph(
    {
      containers: [root, ...children],
      landmarks: [],
      nodes: children.map(({ id: containerId }, k) => ({
        id: 'n' + k,
        containerId,
        footprint: [size, size],
        ports: [
          { id: 'p', side: 'uMax', u: size, v: size / 2, z: 0 },
          { id: 'q', side: 'uMin', u: 0, v: size / 2, z: 0 },
        ],
      })),
      edges: [
        {
          id: 'go',
          source: { entityId: 'n' + i, portId: 'p' },
          target: { entityId: 'n' + j, portId: 'q' },
          directed: true,
          weight: 0,
        },
      ],
    },
    { minFreeSlots: 0, reserveRatio: 0, placementMode: () => 'docked' },
  );
  const binding = prepareScene(packScene(map), compileWorldPack(Prisms), 'flat', {
    lod: { maxInstances: 32000 },
    routing: true,
  });
  const probe = drawPrepared(binding);
  const edge = prepareHighlight(binding.routing!, binding.targets, 'go', 32000);
  edge.install(probe.backend, () => true);
  return { ...probe, edge };
}

it.each([
  {
    side: 4,
    size: 3,
    i: 0,
    j: 7,
    centerU: 7,
    centerV: 3.5,
    zoom: 20,
    base: 60,
    q: 12,
    delta: 2,
    changes: 2,
  },
  // The door is centered on v=16. Both chunk pages change but neither gains a row.
  {
    side: 3,
    size: 26,
    i: 1,
    j: 8,
    centerU: 16,
    centerV: 15,
    zoom: 5,
    base: 125,
    q: 14,
    delta: 0,
    changes: 2,
  },
])(
  'opens just the traversed one-sided walls with a $delta instance surcharge',
  ({ side, size, i, j, centerU, centerV, zoom, base, q, delta, changes }) => {
    const { binding, replay, edge, overlays } = transit(side, size, i, j);
    const camera = createViewportCamera({
      mode: 'plan',
      centerU,
      centerV,
      zoom,
      widthCss: 640,
      heightCss: 480,
    });
    const pages = new Set([...binding.lod!.walls!.values()].flat());
    const limit = base + q + delta;
    expect(edge.cost).toBe(q);
    for (const budget of [limit - 1, limit, limit + 1]) {
      const draw = replay(camera, 2, budget);
      const before = draw();
      const cut = before.view.level.slice();
      const expected = before.ids.slice();
      const opened = [...pages].filter(
        (w) => expected.includes(w.closed) && edge.doors!.has(w.contact),
      );
      expect(before.count).toBe(base);
      expect(opened.length).toBe(changes);
      const after = draw(undefined, true, edge);
      const fits = budget >= limit;
      expect(after.lod.edgeStatus).toBe(fits ? 'shown' : 'budget');
      expect(after.count).toBe(fits ? limit : base);
      expect(after.view.level).toEqual(cut);
      expect(after.lod.remaining).toBe(budget - after.count!);
      const route = after.ids.filter((id) => id.startsWith('route:'));
      expect(
        route.reduce(
          (n, id) => n + overlays.get(id)!.polylines[0]!.segments.length / SEGMENT_STRIDE,
          0,
        ),
      ).toBe(fits ? q : 0);
      for (const page of pages) {
        expect(after.ids.includes(page.open)).toBe(
          expected.includes(page.open) || (fits && opened.includes(page)),
        );
        expect(after.ids.includes(page.closed)).toBe(
          expected.includes(page.closed) && !(fits && opened.includes(page)),
        );
      }
      const restored = draw();
      expect(restored.count).toBe(base);
      expect(restored.ids).toEqual(expected);
    }
  },
);

it.each([73, 74, 75])('prices the same door independently in both cuts at budget %i', (budget) => {
  const { binding, replay, edge } = transit(4, 3, 0, 7);
  const from = { centerU: 0, centerV: 3.5, zoom: 10 };
  const to = { centerU: 7, centerV: 3.5, zoom: 20 };
  const camera = createViewportCamera({ ...from, mode: 'plan', widthCss: 640, heightCss: 480 });
  const draw = replay(camera, 1, budget);
  const walls = [...new Set([...binding.lod!.walls!.values()].flat())].filter((page) =>
    edge.doors!.has(page.contact),
  );
  function read(time: number) {
    const { blend, count, ids, lod } = draw(time, true, edge);
    const closed = (list: readonly string[]) => walls.filter((w) => list.includes(w.closed)).length;
    return {
      active: blend?.active,
      status: lod.edgeStatus,
      charged: [count! - lod.expectedB, lod.expectedB],
      closed: [closed(ids), closed(blend?.chunksB ?? [])],
    };
  }
  expect(read(0).status).toBe('hidden');
  camera.flyTo(to, 0);
  read(20);
  expect(read(85)).toEqual({ active: 'a', status: 'hidden', charged: [44, 60], closed: [1, 2] });
  const fits = budget >= 74;
  expect(read(155)).toEqual({
    active: 'b',
    status: fits ? 'shown' : 'budget',
    charged: fits ? [45, 74] : [44, 60],
    closed: fits ? [0, 0] : [1, 2],
  });
  const settled = read(250);
  expect(settled.charged).toEqual([fits ? 74 : 60, 0]);
  camera.flyTo(from, 0);
  expect(read(260)).toMatchObject({ status: 'budget', closed: [2, 0] });
  camera.flyTo(to, 0);
  expect(read(500)).toEqual(settled);
});
