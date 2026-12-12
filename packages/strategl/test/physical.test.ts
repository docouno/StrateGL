import { expect, it } from 'vitest';
import { pick } from '../src/interaction/pick.js';
import {
  buildSpatialIndex,
  getTransferList,
  layoutGraph,
  openSnapshot,
  packScene,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { coarseSilhouette, compileWorldPack, resolveAssemblyRender } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const world = compileWorldPack(Prisms);

function scene(offset = 0): PlacedScene {
  const origin = { u: offset, v: -offset };
  return {
    origin,
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'floor',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        ...origin,
        spanU: 32,
        spanV: 4,
      },
    ],
    nodes: [
      {
        id: 'left',
        containerId: 'root',
        footprint: [1.5, 0.75],
        ports: [{ id: 'end', side: 'uMax', u: 1.5, v: 0.375, z: 0 }],
      },
      { id: 'right', containerId: 'root' },
    ],
    landmarks: [],
    placements: [
      {
        entityId: 'left',
        fragmentId: 'floor',
        u: offset + 15.25,
        v: 2 - offset,
        baseZ: 0,
        heightEnvelope: 1,
      },
      {
        entityId: 'right',
        fragmentId: 'floor',
        u: offset + 17,
        v: 2 - offset,
        baseZ: 0,
        heightEnvelope: 1,
      },
    ],
    edges: [
      {
        id: 'path',
        directed: true,
        source: { entityId: 'right' },
        target: { entityId: 'left', portId: 'end' },
      },
    ],
    routes: [
      {
        edgeId: 'path',
        points: [
          { u: offset + 17, v: 2.375 - offset },
          { u: offset + 16.75, v: 2.375 - offset },
        ],
      },
    ],
    corridors: [],
  };
}

function transfer(input: PlacedScene) {
  const snapshot = packScene(input);
  const index = buildSpatialIndex(snapshot);
  const transfer = [...getTransferList(snapshot), ...getTransferList(index)];
  const data = structuredClone({ snapshot, index }, { transfer });
  expect(index.buffer.byteLength).toBe(0);
  expect(snapshot.chunks[0]!.nodes.spanU.byteLength).toBe(0);
  return { ...data, world };
}

it('requires the current scene schema independently of the spatial index schema', () => {
  const data = transfer(scene());
  expect(data.snapshot.schemaVersion).toBe(3);
  expect(data.index.schemaVersion).toBe(1);
  const snapshot = { ...data.snapshot, schemaVersion: 0 } as unknown as SceneSnapshot;
  expect(() => getTransferList(snapshot)).toThrow(RangeError);
  expect(() => openSnapshot(snapshot)).toThrow(/schemaVersion/);
  expect(() => buildSpatialIndex(snapshot)).toThrow(RangeError);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 100, heightCss: 100 });
  expect(() => pick({ ...data, snapshot, camera, xCss: 50, yCss: 50 })).toThrow(RangeError);
});

it.each([0, 1_000_000, -1_000_000])(
  'picks a transferred fractional overhang and its gap from origin %i',
  (offset) => {
    const data = transfer(scene(offset));
    const { snapshot } = data;
    const owner = snapshot.chunks[0]!;
    expect(owner.cellU).toBe(0);
    expect(owner.nodes.spanU).toEqual(new Float64Array([1.5]));
    expect(owner.nodes.spanV).toEqual(new Float64Array([0.75]));
    expect(owner.bounds.maxU).toBe(offset + 16.75);
    const port = snapshot.nodes[0]!.ports[0]!;
    const end = [
      owner.origin[0]! + owner.nodes.u[0]! + port.u,
      owner.origin[1]! + owner.nodes.v[0]! + port.v,
    ];
    expect(end).toEqual([offset + 16.75, 2.375 - offset]);
    expect([snapshot.edgeSpans.endU[0], snapshot.edgeSpans.endV[0]]).toEqual(end);
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: offset + 16.875,
      centerV: 2.375 - offset,
      zoom: 80,
      widthCss: 80,
      heightCss: 80,
    });
    for (const [xCss, id] of [
      [10, 'left'],
      [40, 'root'],
      [60, 'right'],
    ] as const) {
      expect(pick({ ...data, camera, xCss, yCss: 40 })).toMatchObject({ id });
    }
    camera.setViewMode('isometric');
    camera.resize(80, 160);
    const point = camera.project(offset + 16.5, 2.375 - offset, Math.fround(0.36), { x: 0, y: 0 });
    expect(pick({ ...data, camera, xCss: point.x, yCss: point.y, detail: 'coarse' })).toMatchObject(
      {
        kind: 'node',
        id: 'left',
        face: 'top',
        address: { kind: 'nodes', chunk: 0, row: 0 },
      },
    );
  },
);

it('keeps a sub-Float32 tail of a fractional span inside the transferred search bounds', () => {
  const input = scene();
  const width = 1.5 + 2 ** -24;
  const data = transfer({
    ...input,
    edges: [],
    routes: [],
    nodes: [{ id: 'left', containerId: 'root', footprint: [width, 0.75] }, input.nodes[1]!],
  });
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16.75,
    centerV: 2.375,
    zoom: 128,
    widthCss: 64,
    heightCss: 64,
  });
  expect(data.snapshot.chunks[0]!.nodes.spanU[0]).toBe(width);
  expect(pick({ ...data, camera, xCss: 32 + 2 ** -17, yCss: 32 })).toMatchObject({ id: 'left' });
  expect(pick({ ...data, camera, xCss: 32 + 2 ** -16, yCss: 32 })).toMatchObject({ id: 'root' });
});

it('rejects fractional grid slots, out-of-bounds ports and collapsed physical extents', () => {
  const input = scene();
  expect(() => layoutGraph(input)).toThrow(/integer grid footprint/);
  const left = input.nodes[0]!;
  expect(() =>
    packScene({ ...input, nodes: [{ ...left, footprint: [1.499, 0.75] }, input.nodes[1]!] }),
  ).toThrow(/port/);
  expect(() =>
    world.resolve({
      source: { type: 'node', footprint: [1, Number.MIN_VALUE], heightEnvelope: 1 },
      view: { mode: 'plan' },
    }),
  ).toThrow(/footprint/);
  for (const span of [0, NaN, Infinity, 2 ** 32, 2 ** -23]) {
    expect(() =>
      packScene({
        ...input,
        edges: [],
        routes: [],
        nodes: [{ id: 'left', containerId: 'root', footprint: [span, 0.75] }, input.nodes[1]!],
      }),
    ).toThrow(/footprint/);
    const snapshot = packScene(input);
    snapshot.chunks[0]!.nodes.spanU[0] = span;
    expect(() => buildSpatialIndex(snapshot)).toThrow(/object bounds/);
  }
});

it('measures the visible shell with the same mapped stage and scale as the renderer', () => {
  const request = {
    source: { type: 'node', footprint: [1.5, 0.75], heightEnvelope: 4 },
    view: { mode: 'isometric' },
    detail: 'coarse',
    attributes: { metric: 1 },
  } as const;
  const initial = resolveAssemblyRender(world, request);
  expect(initial.actualHeight).toBeCloseTo(3.98, 6);
  expect(coarseSilhouette(initial)).toEqual(world.resolve(request).silhouette);
  const edited = resolveAssemblyRender(world, request, { key: 'metric', value: 0 });
  expect(edited.actualHeight).toBeCloseTo(1.44, 6);
  expect(coarseSilhouette(edited)).toEqual(
    world.resolve({ ...request, attributes: { metric: 0 } }).silhouette,
  );
  expect(resolveAssemblyRender(world, request, { key: 'height', value: 0 }).actualHeight).toBe(
    initial.actualHeight,
  );
  const flat = resolveAssemblyRender(world, {
    ...request,
    source: { ...request.source, heightEnvelope: 0 },
  });
  expect(flat.actualHeight).toBe(0);
  expect(coarseSilhouette(flat)).toEqual({ type: 'rectangle', footprint: [1.5, 0.75] });
});
