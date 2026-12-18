import { expect, it } from 'vitest';
import { compileWorldPack, Prisms, queryFrustumChunks, type MapLabel } from '../src/index.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { bindOwners, copyLabels, longestRun, readLabelInput } from '../src/labels/owners.js';
import { drawable } from '../src/labels/raster.js';
import { measureLabel } from '../src/labels/font.js';
import { createLabelPlacer } from '../src/labels/placement.js';
import { createOcclusion } from '../src/labels/occlusion.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { prepareScene } from '../src/runtime/scene.js';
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
  const binding = bindOwners(readLabelInput(labels, scene)!, direct);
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
    expect(() =>
      bindOwners(readLabelInput(copyLabels([node, item as MapLabel]), scene)!, direct),
    ).toThrow();
  }
});

it('rejects invalid rows atomically and preserves host text for classification', () => {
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
  for (const text of [
    'AB\n',
    'a\tb',
    'a\x7f',
    'B\x80',
    'x\u2028',
    'y\u2029',
    'a\ud800',
    '\udc00a',
    '站'.repeat(1025),
  ]) {
    expect(drawable(text)).toBe(false);
  }
  expect(measureLabel('А'.repeat(1025))!.count).toBe(1025);
  for (const text of ['A\u0300', 'x\u65e5', 'a\u200d', '👩‍🚀', '\u200f12', '❤︎', '中'.repeat(1024)]) {
    expect(drawable(text)).toBe(true);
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

it('merges a straight run split across the closure of a path', () => {
  const ring = [
    [5, 0],
    [10, 0],
    [10, 3],
    [4, 3],
    [4, 4],
    [0, 4],
    [0, 0],
  ].map(([u, v]) => ({ u: u!, v: v! }));
  for (let i = 0; i < ring.length; i++) {
    const loop = [...ring.slice(i), ...ring.slice(0, i + 1)];
    for (const points of [loop, loop.slice().reverse()]) {
      const snapshot = packScene({ ...input, corridors: [{ id: 'c', points }] });
      expect(longestRun(snapshot.corridorSpans, 0)).toEqual({ u: 0, v: 0, du: 5, dv: 0 });
    }
  }
});

it('rejects ambiguous corridor identities in received snapshots', () => {
  const snapshot = packScene({
    ...input,
    corridors: [
      { id: 'same', points: path },
      { id: 'other', points: path.slice(0, 2) },
    ],
  });
  for (const corridorIds of [['same', 'same'], ['same', ''], new Array<string>(2)]) {
    const received = { ...snapshot, corridorIds };
    expect(() => readLabelInput([road], received)).toThrow(/corridor ID/);
  }
});

it('visits a ground anchor once when two visible chunks share a cell', () => {
  const base = {
    ...input,
    nodes: [],
    landmarks: [],
    placements: [],
    fragments: [{ ...input.fragments[0]!, u: 0, v: 0, spanU: 12, spanV: 12 }],
    corridors: ['near', 'far'].map((id, i) => ({
      id,
      points: [2, 10].map((u) => ({ u: u + 32 * i, v: 2 })),
    })),
  };
  const ground = packScene({ ...base, corridors: [] });
  const paths = packScene({ ...base, containers: [], fragments: [] });
  const snapshot = {
    ...ground,
    corridorIds: paths.corridorIds,
    corridorSpans: paths.corridorSpans,
    chunks: [...ground.chunks, ...paths.chunks],
  };
  const binding = prepareScene(snapshot, world, 'map');
  const names: MapLabel[] = [
    { ...road, id: 'far', text: 'FAR' },
    { kind: 'container', id: 'P', text: 'HERE', priority: 1 },
  ];
  const labels = bindOwners(readLabelInput(names, snapshot)!, binding);
  for (const centerU of [38, 6, 6, 38]) {
    const camera = createViewportCamera({
      mode: 'plan',
      centerU,
      centerV: 6,
      zoom: 32,
      widthCss: 640,
      heightCss: 420,
    });
    const chunks = queryFrustumChunks(binding.index, camera);
    expect(chunks).toEqual(centerU === 38 ? [2] : [0, 1]);
    const count = labels.collect(camera, chunks, 'full');
    expect(labels.visible.slice(0, count)).toEqual(centerU === 38 ? [0] : [1]);
  }
});

it('keeps ground and title anchors inside their last cell at large origins', () => {
  for (const mode of ['plan', 'isometric'] as const) {
    for (const vertical of [false, true]) {
      for (const [base, span] of [
        [0, 1],
        [2 ** 52, 1],
        [2 ** 52, 1.5],
      ] as const) {
        const point = (along: number) =>
          vertical ? { u: 0, v: base + along } : { u: base + along, v: 0 };
        const snapshot = packScene({
          origin: point(0),
          containers: input.containers,
          fragments: [
            {
              fragmentId: 'P',
              logicalContainerId: 'P',
              spatialHostId: 'P',
              role: 'primary',
              ...point(15),
              spanU: vertical ? 1 : span,
              spanV: vertical ? span : 1,
            },
          ],
          nodes: [],
          landmarks: [],
          placements: [],
          edges: [],
          routes: [],
          corridors: [{ id: 'same', points: [point(15), point(16)] }],
        });
        expect(snapshot.chunks).toHaveLength(1);
        const binding = prepareScene(snapshot, world, 'map');
        const camera = createViewportCamera({
          mode,
          centerU: point(15).u,
          centerV: point(15).v,
          zoom: mode === 'plan' ? 128 : 256,
          widthCss: 640,
          heightCss: 420,
        });
        for (const name of [road, { ...road, kind: 'container' as const, id: 'P' }]) {
          const labels = bindOwners(readLabelInput([name], snapshot)!, binding);
          const placer = createLabelPlacer();
          if (name.kind === 'container') {
            // The ground ends at the representable seam, even for span 1.5.
            expect(labels.owners[0]).toMatchObject({ du: 0.5, dv: 0.5 });
          }
          const batch = placer.prepare(
            labels,
            { visitPages() {} },
            { camera, background: [0, 0, 0, 1], chunks: [] },
            { masks: [], maskCount: 0 },
            [0],
            'full',
            undefined,
            Infinity,
          );
          expect([batch.groundCount, batch.screenCount]).toEqual(name === road ? [3, 0] : [0, 5]);
        }
      }
    }
  }
});

it('keeps camera reads independent of the number of competing corridors', () => {
  const corridors = Array.from({ length: 32 }, (_, i) => ({ id: String(i), points: path }));
  const snapshot = packScene({ ...input, corridors });
  const binding = prepareScene(snapshot, world, 'map');
  const chunks = snapshot.chunks.map((_, i) => i);
  const names = corridors.map(({ id }) => ({ ...road, id }));
  function reads(count: number) {
    let calls = 0;
    const camera = {
      mode: 'plan' as const,
      centerU: 16,
      centerV: 0,
      widthCss: 400,
      heightCss: 200,
      get zoom() {
        calls++;
        return 8.25;
      },
    };
    const labels = bindOwners(readLabelInput(names.slice(0, count), snapshot)!, binding);
    const placer = createLabelPlacer();
    const batch = placer.prepare(
      labels,
      { visitPages() {} },
      { camera, background: [0, 0, 0, 1], chunks: [] },
      { masks: [], maskCount: 0 },
      chunks,
      'full',
      undefined,
      Infinity,
    );
    expect(batch.groundCount).toBe(3);
    return calls;
  }
  expect(reads(names.length)).toBe(reads(1));
});

it.each(['plan', 'isometric'] as const)('settles the area cutoff in one %s frame', (mode) => {
  function run(id: string, u: number, v: number, half = 0.5) {
    return {
      id,
      points: [
        { u: u - half, v },
        { u: u + half, v },
      ],
    };
  }
  const plan = mode === 'plan';
  // A four-pixel pan admits AB. The retained ExceededLimit now exceeds
  // the area quota and is too close to the right edge to enter again.
  const corridors = plan
    ? [run('AB', -22.375, 0), run('ExceededLimit', 17.125, 0), run('I', 0, 0)]
    : [run('AB', -5.59375, 5.59375), run('ExceededLimit', 3.84375, -3.84375, 8)];
  const snapshot = packScene({
    ...input,
    nodes: [],
    landmarks: [],
    placements: [],
    corridors,
  });
  const binding = prepareScene(snapshot, world, 'map');
  const names = corridors.map(({ id }, i) => ({ ...road, id, text: id, priority: 3 - i }));
  const labels = bindOwners(readLabelInput(names, snapshot)!, binding);
  const placer = createLabelPlacer();
  const camera = createViewportCamera({
    mode,
    centerU: plan ? 0.5 : 0.125,
    centerV: plan ? 0 : -0.125,
    zoom: plan ? 8 : 32,
    widthCss: 400,
    heightCss: plan ? 200 : 330,
  });
  function paint() {
    const batch = placer.prepare(
      labels,
      { visitPages() {} },
      { camera, background: [0, 0, 0, 1], chunks: [] },
      { masks: [], maskCount: 0 },
      queryFrustumChunks(binding.index, camera),
      'full',
      undefined,
      Infinity,
    );
    placer.commit();
    return [batch.groundCount, batch.screenCount];
  }
  expect(paint()).toEqual(plan ? [0, 15] : [13, 0]);
  camera.panBy(4, 0);
  // Plan has room for I. In isometric view the same road fits on a plaque.
  const settled = plan ? [0, 7] : [0, 19];
  expect(paint()).toEqual(settled);
  expect(paint()).toEqual(settled);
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
  const labels = bindOwners(readLabelInput([road], scene)!, direct);
  const placer = createLabelPlacer();
  const half = measureLabel('Way')!.right * 16;
  const frame = { camera, background: [0, 0, 0, 1] as const, chunks: [] };
  const chunks = scene.chunks.map((_, i) => i);
  function paint(gap: number, commit = true) {
    camera.flyTo({ centerU: 16, centerV: 0, zoom: (half + gap) / 16 }, 0);
    const batch = placer.prepare(
      labels,
      { visitPages() {} },
      frame,
      { masks: [], maskCount: 0 },
      chunks,
      'full',
      undefined,
      Infinity,
    );
    if (commit) {
      placer.commit();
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
  const scene = prepareScene(snapshot, world, 'grid', { lod: { maxInstances: 10000 } });
  const index = buildTargetIndex(snapshot, scene.targets);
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
  const binding = bindOwners(readLabelInput(labels, snapshot)!, scene);
  const view = createRegionView(index, overview).prepare(camera, {
    level,
    active: Array.from(level.keys()),
    requiredInstances: null,
  });
  const placer = createLabelPlacer();
  const hidden = bindOwners(
    readLabelInput(
      labels.map((l) => ({ ...l, text: 'W'.repeat(512) })),
      snapshot,
    )!,
    scene,
  );
  const frame = { camera, background: [0, 0, 0, 1] as const, chunks: [] };
  for (const budget of [0, 2, 10000]) {
    const batch = placer.prepare(
      hidden,
      { visitPages() {} },
      frame,
      { masks: [], maskCount: 0 },
      [],
      'full',
      view,
      budget,
    );
    expect(batch.groundCount + batch.screenCount).toBe(0);
    if (budget < 3) {
      expect(hidden.owners.every((o) => o.text!.metrics === undefined)).toBe(true);
    }
  }
  expect(hidden.owners.some((o) => o.text!.metrics?.count === 512)).toBe(true);
  expect(hidden.owners.some((o) => o.text!.metrics && 'glyphs' in o.text!.metrics)).toBe(false);
  const count = binding.collect(camera, [], 'full', view);
  const ids = binding.visible.slice(0, count).map((rank) => binding.owners[rank]!.label.id);
  const exact = leaves
    .slice(0, 2)
    .flatMap((i) => overview.model.regions[i]!.rows.map((rank) => snapshot.nodes[rank]!.id));
  expect(ids).toEqual(exact.sort());
  expect(binding.collect(camera, [], 'full')).toBe(0);
  expect(binding.visible.length).toBe(count);
  expect(binding.collect(camera, [], 'full', view)).toBe(count);
  expect(binding.visible.slice(0, count).map((rank) => binding.owners[rank]!.label.id)).toEqual(
    ids,
  );
  expect(view.targets.visible(overview.model.regions[leaves[2]!]!.peak!.id)).toBe(true);
});

it('rebinds only the last committed placement and forgets it on a hidden frame', () => {
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16,
    centerV: 0,
    widthCss: 800,
    heightCss: 400,
    zoom: 8,
  });
  const placer = createLabelPlacer();
  const names = readLabelInput([road], scene)!;
  const first = bindOwners(names, direct);
  placer.prepare(
    first,
    { visitPages() {} },
    { camera, background: [0, 0, 0, 1], chunks: [] },
    { masks: [], maskCount: 0 },
    queryFrustumChunks(direct.index, camera),
    'full',
    undefined,
    Infinity,
  );
  placer.commit();
  expect(first.owners[0]!.shown).toBe('ground');
  const next = bindOwners(names, direct, first);
  expect(next.owners[0]!.text).not.toBe(first.owners[0]!.text);
  expect(next.owners[0]!.text!.metrics).toBe(first.owners[0]!.text!.metrics);
  placer.rebind(next);
  expect(first.owners[0]!.shown).toBeUndefined();
  expect(next.owners[0]!.shown).toBe('ground');
  placer.discard();
  expect(next.owners[0]!.shown).toBe('ground');
  placer.clearShown();
  expect(next.owners[0]!.shown).toBeUndefined();
});
