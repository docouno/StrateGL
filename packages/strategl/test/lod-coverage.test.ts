import { expect, it } from 'vitest';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  packScene,
  type LayoutGraph,
} from '../src/layout.js';
import { OPEN, SUMMARY } from '../src/layout/detail.js';
import { preparePyramidScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { drawPrepared, drawProbe } from './lod-draws.js';
import { coverage } from './lod-reference.js';

function sample(graph: LayoutGraph, origin = 0) {
  const { scene } = layoutGraph(graph, { origin: { u: origin, v: origin } });
  const snapshot = packScene(scene);
  const probe = drawProbe(snapshot);
  const { binding } = probe;
  // Only the first and last node stages and the fixed landmark occur here.
  const heights = scene.placements.map(({ heightEnvelope }, rank) => {
    const node = scene.nodes[rank];
    const scale = !node ? 0.61 : node.attributes?.['metric'] === 1 ? 0.995 : 0.36;
    return heightEnvelope * Math.fround(scale);
  });
  const { frame, rows } = coverage(scene, snapshot, binding.overview!, heights);
  function patch(metric: number) {
    binding.patch({ patchInstances() {} }, 'tower', 'metric', metric);
    rows[0]!.height = rows[0]!.top * Math.fround(metric ? 0.995 : 0.36);
  }
  return { frame, rows, patch, scene, probe };
}

const modes = ['plan', 'isometric'] as const;

it.each(modes)('keeps a visible far block without granting it another step in %s', (mode) => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
    ],
    nodes: (
      [
        [500, 1],
        [22, 2],
        [1, 22],
      ] as const
    ).map((footprint, i) => ({
      id: 'N' + i,
      containerId: 'R',
      footprint,
    })),
    landmarks: [],
    edges: [],
  };
  const local = drawProbe(packScene(layoutGraph(graph).scene));
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  let bytes!: ArrayBuffer;
  const ref = buildLayoutPyramid(graph, { limits, version }, (_, buffer) => {
    bytes = buffer;
  });
  const part = openPyramidPart(bytes, { kind: 'root', ref }, limits);
  const remote = drawPrepared(
    preparePyramidScene(part, local.binding.world, 'mixed', { maxInstances: 32_000 }),
  );
  for (const probe of [local, remote]) {
    const camera = createViewportCamera({
      mode,
      widthCss: 640,
      heightCss: 420,
      centerU: 4,
      centerV: 3.5,
      zoom: 128,
    });
    const draw = probe.replay(camera, 1);
    expect(draw(0).view.targets.visible('N0')).toBe(true);

    // A enters, while the direct branch retains only the gap bridged by
    // its block. Neither the old detail nor a hidden row can justify opening it.
    camera.flyTo(
      { centerU: mode === 'plan' ? 7 : 8, centerV: 29, zoom: mode === 'plan' ? 32 : 54 },
      0,
    );
    const shown = draw(1);
    expect([...shown.choice.level]).toEqual([OPEN, SUMMARY, SUMMARY]);
    expect(shown.view.level).toEqual(shown.choice.level);
    expect(shown.view.targets.visible('A')).toBe(true);
    expect(shown.view.visibleInstances).toBe(0);
    expect(probe.decode(camera, shown).get(9, 25)).toEqual({ blocks: 1, objects: 0 });

    const tight = probe.replay(camera, 1, shown.choice.cost - 1)();
    expect(tight.choice.level[0]).toBe(SUMMARY);
    expect(tight.view.targets.visible('A')).toBe(false);
    camera.flyTo({ centerU: 9.5, centerV: 25, zoom: 512 }, 0);
    expect(draw().choice.active).toEqual([0]);
  }
});

it.each(modes)('covers a branching 64-level tree through large zoom jumps in %s', (mode) => {
  const chain = Array.from({ length: 64 }, (_, i) => ({
    id: 'c' + i,
    parentId: i === 0 ? null : 'c' + (i - 1),
  }));
  const sides = Array.from({ length: 8 }, (_, i) => ({ id: 's' + i, parentId: 'c' + (i * 8 + 6) }));
  const { frame, scene } = sample({
    containers: [...chain, ...sides],
    nodes: Array.from({ length: 41 }, (_, i) => ({
      id: 'n' + i,
      containerId: i < 32 ? 's' + Math.floor(i / 4) : 'c63',
    })),
    landmarks: [],
    edges: [],
  });
  const root = scene.fragments[0]!;
  const sizes: number[] = [];
  for (const zoom of [0.02, 0.25, 4, 24, 5, 1, 0.02]) {
    const { view } = frame(
      createViewportCamera({
        mode,
        widthCss: 1280,
        heightCss: 720,
        zoom,
        centerU: root.spanU / 2,
        centerV: root.spanV / 2,
      }),
    );
    sizes.push(view.targets.slots.length);
  }
  expect(sizes[0]).toBe(2);
  expect(sizes[1]).toBeGreaterThan(2);
  expect(sizes[1]).toBeLessThan(Math.max(...sizes));
  expect(sizes.at(-1)).toBe(2);
});

it.each(modes)(
  'tracks the owner, promoted address and clipped supports across patches in %s',
  (mode) => {
    const children = Array.from({ length: 257 }, (_, i) => ({ id: 'c' + i, parentId: 'P' }));
    const { frame, rows, patch, scene, probe } = sample(
      {
        containers: [...children, { id: 'P', parentId: null }],
        nodes: [
          {
            id: 'tower',
            containerId: 'P',
            heightEnvelope: 16,
            attributes: { metric: 1 },
            ports: [{ id: 'out', side: 'vMin', u: 0.5, v: 0, z: 15 }],
          },
          ...Array.from({ length: 256 }, (_, i) => ({ id: 'n' + i, containerId: 'P' })),
          ...Array.from({ length: 256 }, (_, i) => ({ id: 'm' + i, containerId: 'c' + i })),
        ],
        landmarks: [
          { id: 'b:P', containerId: 'P', kind: 'marker', footprint: [3, 2], heightEnvelope: 20 },
        ],
        edges: [],
      },
      2 ** 50,
    );
    const root = scene.fragments[0]!;
    const tower = rows[0]!;
    const empty = scene.fragments.find((f) => f.logicalContainerId === 'c256')!;
    const centered = (zoom: number) =>
      createViewportCamera({
        mode,
        widthCss: 1280,
        heightCss: 720,
        zoom,
        centerU: root.u + root.spanU / 2,
        centerV: root.v + root.spanV / 2,
      });
    for (const metric of [1, 0, 1]) {
      patch(metric);
      const { view } = frame(centered(0.01));
      expect(view.targets.visible('tower')).toBe(Boolean(metric));
      expect(view.targets.visible('b:P')).toBe(!metric);
      frame(centered(2));
      frame(centered(6), 180);
      frame(centered(21));
      // The tiny isometric view intersects the top envelope but misses the ground.
      const lift = mode === 'plan' ? 0 : Math.sqrt(1.5) * 15;
      const edge = frame(
        createViewportCamera({
          mode,
          widthCss: 6,
          heightCss: 6,
          zoom: 12,
          centerU: tower.u + 0.5 - lift,
          centerV: tower.v + 0.5 - lift,
        }),
      );
      expect(edge.view.targets.visible('tower')).toBe(true);
      const gap = createViewportCamera({
        mode,
        widthCss: 2,
        heightCss: 2,
        zoom: 32,
        centerU: empty.u,
        centerV: empty.v,
      });
      expect(frame(gap).view.targets.visible('c256')).toBe(true);
      const drawn = probe.replay(gap, 1)();
      const owners = scene.fragments
        .filter(
          (f) =>
            f.u <= gap.centerU &&
            f.u + f.spanU >= gap.centerU &&
            f.v <= gap.centerV &&
            f.v + f.spanV >= gap.centerV,
        )
        .map((f) => f.logicalContainerId);
      expect(owners.sort()).toEqual(['P', 'c256']);
      expect(probe.groundAt(drawn.ids, gap.centerU, gap.centerV)).toEqual(new Set(owners));
      const outside = frame(
        createViewportCamera({
          mode,
          widthCss: 8,
          heightCss: 8,
          zoom: 8,
          centerU: root.u - 100,
          centerV: root.v - 100,
        }),
      );
      expect(outside.view.detail).toBe('empty');
    }
  },
);

it.each(modes)('agrees on the visible target and volume at a closed chunk edge in %s', (mode) => {
  const { scene } = layoutGraph(
    {
      containers: [{ id: 'P', parentId: null }],
      nodes: Array.from({ length: 50 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'P',
        heightEnvelope: 1,
      })),
      landmarks: [],
      edges: [],
    },
    { origin: { u: -16, v: 0 } },
  );
  // Repacking the same placement one unit over moves the edge at u=0
  // from the end of one chunk to the interior of a different chunk.
  expect(scene.placements[19]).toMatchObject({ entityId: 'n19', u: -1, v: 1 });
  const heights = scene.placements.map(() => Math.fround(0.36));
  for (const u of [-16, -15]) {
    const snapshot = packScene({ ...scene, origin: { u, v: 0 } });
    const probe = drawProbe(snapshot);
    const { frame } = coverage(scene, snapshot, probe.binding.overview!, heights);
    const camera = createViewportCamera({
      mode,
      widthCss: mode === 'plan' ? 800 : 400,
      heightCss: 600,
    });
    const draw = probe.replay(camera, 1);
    function check(centerU: number, centerV: number, zoom: number, expected: number) {
      camera.flyTo({ centerU, centerV, zoom }, 0);
      const shown = draw();
      expect(frame(camera).view.visibleInstances).toBe(expected);
      expect(shown.view.visibleInstances).toBe(expected);
      expect(shown.view.targets.visible('n19')).toBe(Boolean(expected));
      expect(probe.decode(camera, shown).get(-1, 1).objects).toBe(expected);
    }
    const v = mode === 'plan' ? 1.5 : 1;
    check(0.1, v, 4000, 1);
    check(0.1 - Number.EPSILON, v, 4000, 1);
    check(0.125 + 4 * Number.EPSILON, v, 3200, 0);
    if (mode === 'isometric') {
      // Approach a horizontal contact, then a vertical contact on a clipped edge.
      check(-0.38251, 0.4925, 3200, 1);
      check(-0.3825, 0.4925, 3200, 1);
      check(-0.38249, 0.4925, 3200, 0);
      check(0.15, 2.15 - 1e-11, 4000, 1);
      check(0.15, 2.15, 4000, 1);
      check(0.15, 2.15 + 1e-11, 4000, 0);
    }
    // A collapsed viewport is empty even when centered inside the object.
    camera.resize(400, 0);
    check(-0.5, 1.5, 4000, 0);
    camera.resize(0, 600);
    check(-0.5, 1.5, 4000, 0);
  }
});

it.each(modes)('includes rounded opening and retention thresholds in %s', (mode) => {
  // Extents of 47 and 21 round just below 6 after projection.
  const { scene, probe, frame } = sample({
    containers: [
      { id: 'P', parentId: null },
      { id: 'Q', parentId: 'P' },
    ],
    nodes: Array.from({ length: mode === 'plan' ? 450 : 90 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'Q',
      heightEnvelope: 1,
    })),
    landmarks: [],
    edges: [],
  });
  const child = scene.fragments[1]!;
  const extent = Math.max(child.spanU, child.spanV);
  const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
  const draw = probe.replay(camera, 1);
  for (const [pitch, expected] of [
    [6 - 1e-10, false],
    [6, true],
    [5.1, true],
    [5.1 - 1e-10, false],
  ] as const) {
    const zoom = mode === 'plan' ? pitch / extent : (2 * pitch) / extent / Math.sqrt(1.25);
    camera.flyTo({ centerU: 10, centerV: 10, zoom }, 0);
    expect(frame(camera).view.targets.visible('Q')).toBe(expected);
    expect(draw().view.targets.visible('Q')).toBe(expected);
  }
});
