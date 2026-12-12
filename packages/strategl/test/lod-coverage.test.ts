import { expect, it } from 'vitest';
import { layoutGraph, packScene, type LayoutGraph } from '../src/layout.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { coverage } from './lod-reference.js';

const world = compileWorldPack(Prisms);

function sample(graph: LayoutGraph, origin = 0) {
  const { scene } = layoutGraph(graph, { origin: { u: origin, v: origin } });
  const snapshot = packScene(scene);
  const binding = prepareScene(snapshot, world, 'sample', undefined, { maxInstances: 1_000_000 });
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
  return { frame, rows, patch, scene };
}

const modes = ['plan', 'isometric'] as const;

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
    const { frame, rows, patch, scene } = sample(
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
      const gap = frame(
        createViewportCamera({
          mode,
          widthCss: 2,
          heightCss: 2,
          zoom: 32,
          centerU: empty.u,
          centerV: empty.v,
        }),
      );
      expect(gap.view.targets.visible('c256')).toBe(true);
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
