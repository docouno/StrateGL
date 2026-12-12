import { expect, it } from 'vitest';
import { compileWorldPack, Prisms, type MapLabel } from '../src/index.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { bindOwners, copyLabels, longestRun } from '../src/labels/owners.js';
import { measureLabel } from '../src/labels/font.js';
import { prepareLabels } from '../src/labels/placement.js';
import { createOcclusion } from '../src/labels/occlusion.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { prepareScene, readSceneStyle } from '../src/runtime/scene.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { createViewportCamera } from '../src/viewport/camera.js';

const world = compileWorldPack(Prisms);
const input = layoutGraph({
  containers: [{ id: 'P', parentId: null }],
  nodes: [{ id: 'same', containerId: 'P' }],
  landmarks: [{ id: 'mark', containerId: 'P', kind: 'station' }],
  edges: [],
}).scene;
const path = [
  { u: 0, v: 0 },
  { u: 16, v: 0 },
  { u: 32, v: 0 },
  { u: 32, v: 32 },
  { u: 32, v: 16 },
];
const scene = packScene({ ...input, corridors: [{ id: 'same', points: path }] });
const direct = prepareScene(scene, world, 'map');
const targets = buildTargetIndex(scene);
const road: MapLabel = { kind: 'corridor', id: 'same', text: 'Way', priority: 3 };
const node: MapLabel = { ...road, kind: 'node' };

it('reads each name once, preserves spaces and sorts literal, kind-scoped keys', () => {
  let reads = 0;
  const raw = {
    ...node,
    get text() {
      reads++;
      return ' A  B ';
    },
  };
  const labels = copyLabels([
    raw,
    { ...road, id: 'mark', kind: 'landmark' },
    road,
    { ...road, kind: 'container', id: 'P' },
  ]);
  raw.id = 'mark';
  const binding = bindOwners(labels, direct, targets);
  expect(reads).toBe(1);
  expect(binding.byKind.node.get('same')!.label.text).toBe(' A  B ');
  expect(labels.map((l) => l.kind)).toEqual(['container', 'corridor', 'landmark', 'node']);
  expect(copyLabels(['z', 'Z', 'a'].map((id) => ({ ...node, id }))).map((l) => l.id)).toEqual([
    'Z',
    'a',
    'z',
  ]);
  expect(binding.byKind.corridor.get('same')).not.toBe(binding.byKind.node.get('same'));
  for (const item of [
    node,
    { ...road, kind: 'container' },
    { ...node, id: 'mark' },
    { ...road, id: 'P' },
  ]) {
    expect(() => bindOwners(copyLabels([node, item as MapLabel]), direct, targets)).toThrow();
  }
});

it('rejects invalid rows atomically and skips unsupported strings as a unit', () => {
  for (const row of [
    null,
    {},
    'string',
    { kind: 'edge' },
    { id: 4 },
    { priority: NaN },
    { priority: Infinity },
    { priority: '1' },
    { text: '' },
    { text: ' \t ' },
    { text: 1 },
  ]) {
    const value =
      typeof row === 'object' && row && Object.keys(row).length ? { ...road, ...row } : row;
    expect(() => copyLabels([node, value] as MapLabel[])).toThrow();
  }
  expect(() => copyLabels(new Array<MapLabel>(1))).toThrow();
  for (const text of ['AB\n', 'a\tb', 'A\u0300', 'x\u65e5']) {
    const labels = copyLabels([{ ...road, text }]);
    expect(labels[0]!.text).toBe(text);
    expect(measureLabel(text)).toBeUndefined();
  }
});

it('chooses a single canonical run at bends and seams without merging a reversal', () => {
  for (const points of [path, [...path].reverse()]) {
    const snapshot = packScene({ ...input, corridors: [{ id: 'road', points }] });
    expect(longestRun(snapshot.corridorSpans, 0)).toEqual({ u: 0, v: 0, du: 16, dv: 0 });
  }
  const both = [
    { u: 10, v: 0 },
    { u: 0, v: 0 },
    { u: 0, v: 10 },
  ];
  for (const points of [both, [...both].reverse()]) {
    expect(
      longestRun(packScene({ ...input, corridors: [{ id: 'c', points }] }).corridorSpans, 0),
    ).toEqual({ u: 0, v: 0, du: 0, dv: 5 });
  }
});

it('uses the last successful placement for entry and return thresholds', () => {
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16,
    centerV: 0,
    zoom: 8,
    widthCss: 400,
    heightCss: 200,
  });
  const labels = prepareLabels([road], direct, targets)!;
  const half = measureLabel('Way')!.right * 16;
  const frame = { camera, background: [0, 0, 0, 1] as const, chunks: [] };
  const chunks = scene.chunks.map((_, i) => i);
  function paint(gap: number, commit = true) {
    camera.flyTo({ centerU: 16, centerV: 0, zoom: (half + gap) / 16 }, 0);
    const batch = labels.prepare(
      { visitPages() {} },
      frame,
      { masks: [], maskCount: 0 },
      chunks,
      'full',
      undefined,
      Infinity,
    );
    if (commit) {
      labels.commit();
    }
    return [batch.groundCount, batch.screenCount];
  }
  expect(paint(3)).toEqual([0, 5]);
  expect(paint(5)).toEqual([3, 0]);
  expect(paint(1, false)).toEqual([0, 5]);
  expect(paint(3)).toEqual([3, 0]);
  expect(paint(1)).toEqual([0, 5]);
  expect(paint(3)).toEqual([0, 5]);
  expect(paint(5)).toEqual([3, 0]);
});

it('distinguishes an empty corner of the ground AABB from actual contact with a flat box', () => {
  const occlusion = createOcclusion();
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 400,
    heightCss: 200,
    zoom: 20,
  });
  const band = { x: 170, y: 75, ux: 80, uy: 40, vx: -20, vy: 10 };
  const geometry = new Float64Array([0, 3, 0, 1, 1, 0]);
  occlusion.prepare(
    {
      visitPages(_ids, visit) {
        visit(
          {
            originU: 0,
            originV: 0,
            geometryRevision: 1,
            volumes: [
              {
                template: 'box',
                material: 'flat',
                geometry,
                attributes: new Float32Array(4),
                bounds: { minU: 0, minV: 0, minZ: 0, maxU: 1, maxV: 4, maxHeightZ: 2 },
              },
            ],
          },
          undefined,
        );
      },
    },
    { camera, background: [0, 0, 0, 1], chunks: ['test'] },
  );
  expect(occlusion.clear(band, 2)).toBe(true);
  geometry[1] = 1;
  expect(occlusion.clear(band, 0)).toBe(false);
  occlusion.reset();
});

it('never promotes a technical group or a summary peak to a named target', () => {
  const graph = layoutGraph({
    containers: input.containers,
    nodes: Array.from({ length: 257 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'P',
      heightEnvelope: 1,
    })),
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(graph.scene);
  const scene = prepareScene(
    snapshot,
    world,
    'grid',
    readSceneStyle(undefined, { maxInstances: 10000 }),
  );
  const index = buildTargetIndex(snapshot);
  const overview = scene.overview!;
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 1024,
    heightCss: 1024,
    centerU: 16,
    centerV: 16,
    zoom: 12,
  });
  const level = new Uint8Array(overview.model.regions.length).fill(OPEN);
  const leaves: number[] = [];
  overview.model.regions.forEach((region, i) => {
    if (region.rows.length) {
      leaves.push(i);
      level[i] = SUMMARY;
    }
  });
  expect(leaves.length).toBeGreaterThanOrEqual(3);
  level[leaves[0]!] = COARSE;
  level[leaves[1]!] = FULL;
  const labels = copyLabels([
    { ...node, id: 'P', kind: 'container' },
    ...snapshot.nodes.map(({ id }) => ({ ...node, id })),
  ]);
  const binding = bindOwners(labels, scene, index);
  const view = createRegionView(index, overview).prepare(camera, {
    level,
    active: Array.from(level.keys()),
    requiredInstances: null,
  });
  binding.collect(camera, [], 'full', view);
  const ids = binding.visible.map((rank) => binding.owners[rank]!.label.id);
  const exact = leaves
    .slice(0, 2)
    .flatMap((i) => overview.model.regions[i]!.rows.map((rank) => snapshot.nodes[rank]!.id));
  expect(ids).toEqual(exact.sort());
  expect(view.targets.visible(overview.model.regions[leaves[2]!]!.peak!.id)).toBe(true);
});
