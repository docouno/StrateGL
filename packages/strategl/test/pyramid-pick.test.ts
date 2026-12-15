import { expect, it, vi } from 'vitest';
import { pick, pickScene, type PickQuery } from '../src/interaction/pick.js';
import { buildPyramidTargetIndex, buildTargetIndex } from '../src/interaction/target-index.js';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  packScene,
  type LayoutGraph,
  type PyramidEntry,
  type PyramidPart,
} from '../src/layout.js';
import { COARSE, OPEN, SUMMARY } from '../src/layout/detail.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { preparePyramidScene, prepareScene, readSceneStyle } from '../src/runtime/scene.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { CompiledWorldPack } from '../src/world/types.js';
import { broad, summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const lod = { maxInstances: 32_000 };
const world = compileWorldPack(Prisms);

function serve(graph: LayoutGraph, origin = { u: 0, v: 0 }) {
  const buffers = new Map<number, ArrayBuffer>();
  const root = buildLayoutPyramid(graph, { limits, version, layout: { origin } }, (ref, buffer) => {
    buffers.set(ref.partId, buffer);
  });
  const reads: number[] = [];
  function read(partId: number) {
    reads.push(partId);
    const copy = buffers.get(partId)!.slice(0);
    const delivered = structuredClone(copy, { transfer: [copy] });
    expect(copy.byteLength).toBe(0);
    return delivered;
  }
  return {
    reads,
    part: openPyramidPart(read(root.partId), { kind: 'root', ref: root }, limits),
    child: (entry: PyramidEntry) =>
      openPyramidPart(read(entry.ref.partId), { kind: 'child', entry }, limits),
  };
}

function screen(camera: ViewportCamera, u: number, v: number, z = 0) {
  const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
  return { camera, xCss: x, yCss: y };
}

function presented(part: PyramidPart, camera: ViewportCamera, expanded: boolean) {
  const scene = preparePyramidScene(part, world, 'delivered', lod);
  const index = buildPyramidTargetIndex(scene.snapshot);
  const region = createRegionView(index, scene.overview);
  const level = new Uint8Array(1 + part.children.length);
  level[0] = expanded ? (part.children.length ? OPEN : COARSE) : SUMMARY;
  if (expanded) {
    level.fill(SUMMARY, 1);
  }
  const active = expanded ? Array.from(level.keys()) : [0];
  const view = region.prepare(camera, { level, active, requiredInstances: null });
  return (x: number, y: number) => pickScene(scene, camera, x, y, 'full', undefined, view);
}

it.each(['plan', 'isometric'] as const)(
  'matches the local frontier and the standalone part at the same %s cut',
  (mode) => {
    const graph = summaryGraph();
    const { part, child, reads } = serve(graph);
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    camera.fitBounds(part.summary.bounds, { durationMs: 0 });
    const mounted = presented(part, camera, true);
    const closed = presented(part, camera, false);
    const local = prepareScene(
      packScene(layoutGraph(graph).scene),
      world,
      'local',
      readSceneStyle(undefined, lod),
    );
    const localOverview = local.overview!;
    const active = [0, ...localOverview.model.regions[0]!.children];
    const level = new Uint8Array(localOverview.model.regions.length);
    for (const i of active) {
      level[i] = i === 0 ? OPEN : SUMMARY;
    }
    const localView = createRegionView(buildTargetIndex(local.snapshot), localOverview).prepare(
      camera,
      { active, level, requiredInstances: null },
    );
    const owner = { storage: 'pyramid', partId: part.ref.partId, version };
    for (const [u, v, z, id] of [
      [7.5, 19.5, 0, 'A'],
      [5, 15, 0, 'R'],
      [4.5, 19.5, 3.98, 'n0'],
      [3.5, 3.5, 2.985, 'n12'],
      [6.5, 19.5, 0.36, 'A'],
      [-5, 10, 0, null],
    ] as const) {
      const point = screen(camera, u, v, z);
      const { xCss, yCss } = point;
      const expected = pickScene(local, camera, xCss, yCss, 'coarse', undefined, localView)!;
      const hit = pick({ part, world, ...point });
      expect(hit).toEqual(mounted(xCss, yCss));
      expect(hit).toMatchObject({
        ...owner,
        kind: expected.kind,
        worldPoint: expected.worldPoint,
        ...(id === null ? {} : { id }),
      });
      expect(expected).toMatchObject({ storage: 'snapshot', ...(id === null ? {} : { id }) });
      expect(hit).not.toHaveProperty('fragmentIndex');
      expect(hit).not.toHaveProperty('geometryRevision');
      if (id === 'n0') {
        const row = part.children.findIndex((entry) => entry.summary.id === 'A');
        expect(hit).toMatchObject({
          kind: 'node',
          containerId: 'A1',
          fragmentId: 'p:A1',
          address: { version, partId: part.ref.partId, row, source: 'peak' },
          ...(mode === 'isometric' ? { face: 'top' } : {}),
        });
      }
      if (id === 'A') {
        expect(closed(xCss, yCss)).toMatchObject({ id: 'R', kind: 'container' });
      }
    }
    expect(reads).toEqual([part.ref.partId]);

    const b = child(part.children.find((entry) => entry.summary.id === 'B')!);
    expect(b.index.levelCount).toBeGreaterThan(1);
    const exact = presented(b, camera, true);
    const summary = presented(b, camera, false);
    for (const [row, object] of b.objects.entries()) {
      const { id, u, v, height } = object;
      const point = screen(camera, u + 0.5, v + 0.5, height);
      const hit = pick({ part: b, world, ...point });
      expect(hit).toEqual(exact(point.xCss, point.yCss));
      expect(hit).toMatchObject({
        id,
        kind: 'node',
        partId: b.ref.partId,
        address: { version, partId: b.ref.partId, row, source: 'object' },
      });
      if (id !== 'n12') {
        expect(summary(point.xCss, point.yCss)).not.toMatchObject({ id });
      }
    }
    const a = child(part.children.find((entry) => entry.summary.id === 'A')!);
    expect(pick({ part: a, world, ...screen(camera, 4.5, 19.5, 3.98) })).toMatchObject({
      id: 'n0',
      partId: a.ref.partId,
    });
    expect(reads).toEqual([part.ref.partId, b.ref.partId, a.ref.partId]);
  },
);

it.each(['plan', 'isometric'] as const)(
  'uses the public Coarse resolver for wrapped peaks and terminal objects in %s',
  (mode) => {
    const { part, child } = serve(summaryGraph());
    const terminal = child(part.children.find(({ summary }) => summary.id === 'B')!);
    const camera = createViewportCamera({ mode, widthCss: 800, heightCss: 600 });
    const wrapped: CompiledWorldPack = {
      ...world,
      resolve(request) {
        expect(this).toBe(wrapped);
        expect(request.detail).toBe('coarse');
        expect(request.view.mode).toBe('isometric');
        camera.panBy(100, 100);
        return world.resolve(request);
      },
    };
    for (const [packet, id, u, v, z] of [
      [part, 'n0', 4.5, 19.5, 3.98],
      [terminal, 'n21', 9.5, 3.5, 0.36],
    ] as const) {
      camera.fitBounds(packet.summary.bounds, { durationMs: 0 });
      const query = { part: packet, ...screen(camera, u, v, z) };
      const expected = pick({ ...query, world });
      expect(expected).toMatchObject({ kind: 'node', id });
      expect(pick({ ...query, world: { ...world } })).toEqual(expected);
      expect(pick({ ...query, world: wrapped })).toEqual(expected);
    }
  },
);

it('checks physical heights even when the public resolver changes under the same ID', () => {
  const { part } = serve({
    containers: [{ id: 'R', parentId: null }],
    nodes: [],
    landmarks: [{ id: 'flat', kind: 'marker', containerId: 'R', heightEnvelope: 0 }],
    edges: [],
  });
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  const wrapped: CompiledWorldPack = { ...world };
  const query = { part, world: wrapped, ...screen(camera, 1.5, 1.5) };
  expect(pick(query)).toMatchObject({ kind: 'landmark', id: 'flat' });
  wrapped.resolve = (request) => {
    const { source } = request;
    if (source.type !== 'landmark') {
      throw new Error('Expected a landmark');
    }
    return world.resolve({ ...request, source: { ...source, heightEnvelope: 1 } });
  };
  expect(() => pick(query)).toThrow(/assembly height mismatch/);
});

it('picks the owner only within the independently opened technical bounds', () => {
  const origin = { u: -1_000_000, v: 1_000_000 };
  const host = serve(
    {
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: 300 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
      landmarks: [],
      edges: [],
    },
    origin,
  );
  const part = host.child(host.part.children[0]!);
  expect(part.summary.kind).toBe('direct');
  const { minU, minV } = part.summary.bounds;
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: minU,
    centerV: minV,
    widthCss: 640,
    heightCss: 640,
    zoom: 16,
  });
  expect(pick({ part, world, ...screen(camera, minU - 0.5, minV + 0.5) })).toMatchObject({
    kind: 'background',
  });
  expect(pick({ part, world, ...screen(camera, minU + 1.5, minV + 0.5) })).toMatchObject({
    kind: 'container',
    id: 'R',
  });
});

it('does not clip elevated silhouettes at ground boundaries or expose unverified parts', () => {
  const { part } = serve({
    containers: [{ id: 'R', parentId: null }],
    nodes: [],
    landmarks: [{ id: 'tower', kind: 'marker', containerId: 'R', heightEnvelope: 32 }],
    edges: [],
  });
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  const point = screen(camera, 1.5, 1.5, 32 * 0.61);
  const query = { part, world, ...point };
  expect(camera.unproject(point.xCss, point.yCss, 0, { u: 0, v: 0, z: 0 }).u).toBeLessThan(0);
  expect(pick(query)).toMatchObject({
    kind: 'landmark',
    id: 'tower',
    landmarkKind: 'marker',
    face: 'top',
    address: { row: 0, source: 'object' },
  });
  expect(() => pick({ ...query, part: { ...part } })).toThrow();
  expect(() => pick({ ...query, detail: 'coarse' } as unknown as PickQuery)).toThrow();
  expect(() => pick({ ...query, world: compileWorldPack({ ...Prisms, id: 'other' }) })).toThrow();
  expect(() => pick({ ...query, xCss: NaN })).toThrow();
  camera.resize(0, 0);
  expect(pick(query)).toMatchObject({ storage: 'pyramid', kind: 'background' });
});

it('visits the indexed terminal row and rejects a cut from a different installation', () => {
  const { part, child } = serve(summaryGraph());
  const entry = part.children.find(({ summary }) => summary.id === 'B')!;
  const scene = preparePyramidScene(child(entry), world, 'terminal', lod);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 640, heightCss: 480, zoom: 8 });
  const targets = buildPyramidTargetIndex(scene.snapshot);
  const view = createRegionView(targets, scene.overview).prepare(camera, {
    level: Uint8Array.of(COARSE),
    active: [0],
    requiredInstances: null,
  });
  const rank = scene.snapshot.ranks.get('n21')!;
  const visit = vi.spyOn(view, 'ownerAt');
  const { xCss, yCss } = screen(camera, 9.5, 3.5);
  expect(pickScene(scene, camera, xCss, yCss, undefined, undefined, view)).toMatchObject({
    id: 'n21',
  });
  expect(visit).toHaveBeenCalledExactlyOnceWith(rank);
  const other = preparePyramidScene(child(entry), world, 'repeat', lod);
  expect(() => pickScene(other, camera, xCss, yCss, undefined, undefined, view)).toThrow(
    /presentation/,
  );
});

it('picks child primaries and peaks inside an independently opened technical group part', () => {
  const host = serve(broad(9));
  const groupEntry = host.part.children.find((entry) => entry.summary.kind === 'group')!;
  const groupPart = host.child(groupEntry);
  expect(groupPart.summary.kind).toBe('group');
  expect(groupPart.children.length).toBeGreaterThan(1);
  const childPrimary = groupPart.children.find((entry) => entry.summary.kind === 'primary')!;
  const peak = childPrimary.summary.peak!;
  const { maxU, maxV } = groupPart.summary.bounds;
  for (const mode of ['plan', 'isometric'] as const) {
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    camera.fitBounds(groupPart.summary.bounds, { durationMs: 0 });
    expect(
      pick({
        part: groupPart,
        world,
        ...screen(
          camera,
          peak.u + peak.spanU / 2,
          peak.v + peak.spanV / 2,
          mode === 'plan' ? 0 : peak.height,
        ),
      }),
    ).toMatchObject({
      storage: 'pyramid',
      partId: groupPart.ref.partId,
      kind: 'node',
      id: peak.id,
      address: {
        partId: groupPart.ref.partId,
        source: 'peak',
        row: groupPart.children.indexOf(childPrimary),
      },
    });
    const childFrag = childPrimary.summary.fragment;
    // Use the frontmost corner (maxU, maxV) so the elevated peak never occludes the ground in isometric.
    expect(
      pick({
        part: groupPart,
        world,
        ...screen(
          camera,
          childFrag.u + childFrag.spanU - 0.25,
          childFrag.v + childFrag.spanV - 0.25,
          0,
        ),
      }),
    ).toMatchObject({
      storage: 'pyramid',
      partId: groupPart.ref.partId,
      kind: 'container',
      id: childPrimary.summary.id,
      fragmentId: childFrag.fragmentId,
    });
    // Pick the shelf gap between two sibling primaries inside groupPart.summary.bounds:
    // the technical group has no selectable identity, so the owning primary R wins.
    const sameRow = groupPart.children
      .filter(
        (entry) => entry.summary.kind === 'primary' && entry.summary.fragment.v === childFrag.v,
      )
      .sort((a, b) => a.summary.fragment.u - b.summary.fragment.u);
    expect(sameRow.length).toBeGreaterThanOrEqual(2);
    const gapU = sameRow[0]!.summary.fragment.u + sameRow[0]!.summary.fragment.spanU + 0.5;
    expect(
      pick({ part: groupPart, world, ...screen(camera, gapU, childFrag.v + 0.5, 0) }),
    ).toMatchObject({
      storage: 'pyramid',
      partId: groupPart.ref.partId,
      kind: 'container',
      id: groupPart.summary.id,
      fragmentId: groupPart.summary.fragment.fragmentId,
    });
    expect(
      pick({ part: groupPart, world, ...screen(camera, maxU + 2, maxV + 2, 0) }),
    ).toMatchObject({
      storage: 'pyramid',
      partId: groupPart.ref.partId,
      kind: 'background',
    });
  }
});
