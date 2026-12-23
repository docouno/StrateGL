import { expect, it, vi } from 'vitest';
import { pick, pickScene, type PickQuery, type PickResult } from '../src/interaction/pick.js';
import {
  buildPyramidTargetIndex,
  buildTargetIndex,
  requireTarget,
  targetFor,
  validateHit,
} from '../src/interaction/target-index.js';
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
import { encodePyramidPart, readPyramidPart } from '../src/layout/pyramid-codec.js';
import { buildSpatialIndex } from '../src/layout/spatial-index.js';
import { buildStaticGrid } from '../src/layout/summary-grid.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { preparePyramidScene, prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { CompiledWorldPack } from '../src/world/types.js';
import { drawPrepared } from './lod-draws.js';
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

function loaded(host: Pick<ReturnType<typeof serve>, 'part' | 'child'>) {
  const parts = new Map<number, PyramidPart>();
  const pending = [host.part];
  while (pending.length) {
    const part = pending.pop()!;
    parts.set(part.ref.partId, part);
    pending.push(...part.children.map(host.child));
  }
  const { snapshot, overview } = preparePyramidScene(host.part, world, 'mounted', lod).stage(parts);
  const index = buildPyramidTargetIndex(snapshot);
  const views = createRegionView(index, overview);
  return { snapshot, index, views };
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
    const local = prepareScene(packScene(layoutGraph(graph).scene), world, 'local', { lod });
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
      [terminal, 'n15', 9.5, 3.5, 0.36],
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
  const rank = scene.snapshot.ranks.get('n15')!;
  const visit = vi.spyOn(view, 'ownerAt');
  const { xCss, yCss } = screen(camera, 9.5, 3.5);
  expect(pickScene(scene, camera, xCss, yCss, undefined, undefined, view)).toMatchObject({
    id: 'n15',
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

it.each(['plan', 'isometric'] as const)(
  'tracks the displayed carrier through three levels of the same promoted ID in %s',
  (mode) => {
    const host = serve(summaryGraph());
    const { snapshot, index, views } = loaded(host);
    const { regions } = snapshot.model;
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    camera.fitBounds(host.part.summary.bounds, { durationMs: 0 });
    const { xCss, yCss } = screen(camera, 4.5, 19.5, 3.98);
    const a = host.part.children.find((entry) => entry.summary.id === 'A')!;
    const child = snapshot.parts.get(a.ref.partId)!;
    const a1 = child.children.find((entry) => entry.summary.id === 'A1')!;
    const terminal = snapshot.parts.get(a1.ref.partId)!;
    const exact = {
      partId: terminal.ref.partId,
      source: 'object',
      row: terminal.objects.findIndex((row) => row.id === 'n0'),
    };
    const first = {
      partId: host.part.ref.partId,
      source: 'peak',
      row: host.part.children.indexOf(a),
    };
    const second = { partId: child.ref.partId, source: 'peak', row: child.children.indexOf(a1) };
    expect(targetFor(index, 'n0')).toMatchObject({ address: exact });

    let displayed: RegionView | undefined;
    const cut = (open: readonly string[]) => {
      const level = new Uint8Array(regions.length);
      const active: number[] = [];
      for (const [i, region] of regions.entries()) {
        if (i !== 0 && level[region.parent] !== OPEN) {
          continue;
        }
        active.push(i);
        level[i] = open.includes(region.id) ? (region.children.length ? OPEN : COARSE) : SUMMARY;
      }
      displayed = views.prepare(camera, { level, active, requiredInstances: null }, displayed);
      return displayed;
    };

    let previous: PickResult | undefined;
    for (const [open, address] of [
      [[], first],
      [['R'], first],
      [['R', 'A'], second],
      [['R', 'A', 'A1'], exact],
    ] as const) {
      const view = cut(open);
      index.view = view.targets;
      const hit = pickScene({ snapshot }, camera, xCss, yCss, undefined, undefined, view)!;
      const expected = {
        id: 'n0',
        partId: address.partId,
        address,
        containerId: 'A1',
        fragmentId: 'p:A1',
      };
      expect(hit).toMatchObject(expected);
      expect(targetFor(index, 'n0')).toMatchObject(expected);
      expect(validateHit(index, hit)).toBe('n0');
      if (previous?.storage === 'pyramid' && previous.partId !== address.partId) {
        expect(() => validateHit(index, previous)).toThrow(/pyramid object/);
      }
      previous = hit;
      if (address === second) {
        for (const [u, v, z] of [
          [6.5, 19.5, 0.36],
          [7.5, 19.5, 0],
        ] as const) {
          const point = screen(camera, u, v, z);
          const ground = pickScene(
            { snapshot },
            camera,
            point.xCss,
            point.yCss,
            undefined,
            undefined,
            view,
          );
          expect(ground).toMatchObject({ id: 'A1', partId: a.ref.partId, kind: 'container' });
          expect(validateHit(index, ground)).toBe('A1');
          expect(() => validateHit(index, { ...ground, partId: host.part.ref.partId })).toThrow();
        }
      }
    }

    // Hidden residents are immediately unavailable on eviction. A higher
    // carrier remains valid even before the next projection is committed.
    index.view = cut(['R', 'A']).targets;
    expect(targetFor(index, 'n1')).toMatchObject({ address: { source: 'object' } });
    for (const entry of child.children) {
      snapshot.evict(entry.ref.partId);
    }
    expect(targetFor(index, 'n1')).toBeNull();
    expect(() => requireTarget(index, 'n1')).toThrow(/Unknown/);
    expect(targetFor(index, 'n0')).toMatchObject({ address: second });
    index.view = cut(['R']).targets;
    snapshot.evict(a.ref.partId);
    expect(targetFor(index, 'A1')).toBeNull();
    expect(() => requireTarget(index, 'A1')).toThrow(/Unknown/);
    expect(targetFor(index, 'n0')).toMatchObject({ address: first });
    expect(targetFor(index, 'n0', null)).toMatchObject({ address: first });
  },
);

it('compares depths across technical groups and visits only indices under the ray', () => {
  const shape = broad(64);
  const graph = {
    ...shape,
    nodes: shape.nodes.map((node) => ({ ...node, heightEnvelope: 64, attributes: { metric: 1 } })),
  };
  const origin = { u: 1_000_000, v: -1_000_000 };
  const host = serve(graph, origin);
  const { snapshot, views } = loaded(host);
  const local = packScene(layoutGraph(graph, { origin }).scene);
  const index = buildSpatialIndex(local);
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 1280, heightCss: 720 });
  camera.fitBounds(host.part.summary.bounds, { durationMs: 0 });
  const { regions } = snapshot.model;
  const level = Uint8Array.from(regions, (region) => (region.children.length ? OPEN : COARSE));
  const view = views.prepare(camera, {
    level,
    active: regions.map((_, i) => i),
    requiredInstances: null,
  });
  const groups = new Map<string, number>();
  for (const part of snapshot.parts.values()) {
    const terminal = part.firstTerminal;
    const group = host.part.children.find(
      (entry) => entry.firstTerminal <= terminal && terminal < entry.endTerminal,
    )!;
    for (const object of part.objects) {
      groups.set(object.id, group.ref.partId);
    }
  }
  const visit = vi.spyOn(snapshot.parts, 'get');
  let occlusions = 0;
  for (const row of snapshot.objects) {
    const point = screen(camera, row.u + 0.5, row.v + 0.5);
    const expected = pick({ snapshot: local, index, ...point, world, detail: 'coarse' });
    if (expected.kind !== 'node') {
      throw new Error('Expected to hit the object or an occluding neighbor');
    }
    if (groups.get(expected.id) !== groups.get(row.id)) {
      occlusions++;
    }
    visit.mockClear();
    const hit = pickScene({ snapshot }, camera, point.xCss, point.yCss, undefined, undefined, view);
    expect(hit).toMatchObject({
      kind: expected.kind,
      id: expected.id,
      worldPoint: expected.worldPoint,
    });
    expect(visit.mock.calls.length).toBeLessThan(snapshot.parts.size);
  }
  expect(occlusions).toBeGreaterThan(0);
});

it('prefers the deepest presented primary on a shared ground edge across packets', () => {
  const host = serve({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  // Remove the shelf gap so B touches the boundary shared by A and A1.
  const root = readPyramidPart(host.part);
  const a = host.child(host.part.children[0]!);
  const b = readPyramidPart(host.child(host.part.children[1]!));
  const v = a.summary.bounds.maxV;
  const fragment = b.summary.fragment;
  const bounds = { ...fragment.bounds, minV: v, maxV: v + fragment.spanV };
  const summary = {
    ...b.summary,
    bounds,
    fragment: { ...fragment, v, bounds },
    leaf: { ...b.summary.leaf!, v, grid: null },
    portalLink: { ...b.summary.portalLink!, points: [{ u: fragment.u, v }] },
  };
  const packet = encodePyramidPart({ ...b, summary }, version, b.ref.partId, limits);
  const children = [root.children[0]!, { ...root.children[1]!, summary, ref: packet.ref }];
  const { ref, buffer } = encodePyramidPart({ ...root, children }, version, 0, limits);
  const part = openPyramidPart(buffer, { kind: 'root', ref }, limits);
  openPyramidPart(packet.buffer, { kind: 'child', entry: part.children[1]! }, limits);
  const scene = preparePyramidScene(part, world, 'mounted', lod).stage(
    new Map([
      [ref.partId, part],
      [a.ref.partId, a],
    ]),
  );
  const draw = drawPrepared(scene);
  for (const mode of ['plan', 'isometric'] as const) {
    const camera = createViewportCamera({
      mode,
      widthCss: 600,
      heightCss: 400,
      centerU: fragment.u + fragment.spanU / 2,
      centerV: v,
      zoom: 16,
    });
    const { view } = draw.replay(camera, 1)();
    const hit = (y: number) => pickScene(scene, camera, 300, y, undefined, undefined, view);
    expect(hit(199)).toMatchObject({ id: 'A1', partId: a.ref.partId });
    expect(hit(200)).toMatchObject({ id: 'A1', partId: a.ref.partId });
    expect(hit(201)).toMatchObject({ id: 'B', partId: ref.partId });
    // At standalone root depth the tie between A and B follows submission order.
    expect(pick({ part, world, camera, xCss: 300, yCss: 200 })).toMatchObject({ id: 'B' });
  }
});

it('resolves a shared edge by source rank in plan and submission order in isometric', () => {
  // The built-in shelf layout leaves gaps. Publish a checked alternative
  // with two touching terminals, reversing the physical and source orders.
  const source = serve({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: [],
    landmarks: ['A', 'B'].map((containerId) => ({
      id: 'l' + containerId,
      kind: 'marker',
      containerId,
      heightEnvelope: 0,
    })),
    edges: [],
  });
  const root = readPyramidPart(source.part);
  const rows = root.children.map(({ summary }, i) => ({
    ...summary.peak!,
    id: i === 0 ? 'left' : 'right',
    rank: 1 - i,
    origin: { u: i, v: 0 },
    u: i,
    v: 0,
    spanU: 1,
    spanV: 1,
  }));
  const packets = root.children.map((entry, i) => {
    const peak = rows[i]!;
    const bounds = { minU: i, minV: 0, minZ: 0, maxU: i + 1, maxV: 2, maxHeightZ: 0 };
    const box = { u: i, v: 0, spanU: 1, spanV: 2 };
    const fragment = { ...entry.summary.fragment, ...box, bounds };
    const leaf = { ...entry.summary.leaf!, ...box, grid: null };
    const cells = buildStaticGrid(fragment, bounds, [peak], 0, 1, peak, false);
    const summary = { ...entry.summary, fragment, leaf, peak, cells, bounds, density: 0.5 };
    const child = {
      ...entry,
      summary,
      children: [],
      objects: [peak],
      labels: [],
      worldPackId: world.id,
    };
    const { ref, buffer } = encodePyramidPart(child, version, entry.ref.partId, limits);
    return { entry: { ...entry, summary, ref }, buffer };
  });
  const peak = rows[0]!;
  const cells = buildStaticGrid(
    root.summary.fragment,
    root.summary.bounds,
    rows,
    0,
    2,
    peak,
    false,
  );
  const summary = { ...root.summary, peak, cells, extent: 2 };
  const children = packets.map(({ entry }) => entry);
  const { ref, buffer } = encodePyramidPart({ ...root, summary, children }, version, 0, limits);
  const part = openPyramidPart(buffer, { kind: 'root', ref }, limits);
  const { snapshot, views } = loaded({
    part,
    child: (entry) =>
      openPyramidPart(packets[entry.ref.partId - 1]!.buffer, { kind: 'child', entry }, limits),
  });
  const camera = createViewportCamera({ widthCss: 600, heightCss: 400, centerU: 1, centerV: 0.5 });
  for (const mode of ['plan', 'isometric'] as const) {
    camera.setViewMode(mode);
    for (const left of [SUMMARY, COARSE]) {
      for (const right of [SUMMARY, COARSE]) {
        const view = views.prepare(camera, {
          level: Uint8Array.of(OPEN, left, right),
          active: [0, 1, 2],
          requiredInstances: null,
        });
        const hit = pickScene({ snapshot }, camera, 300, 200, undefined, undefined, view);
        const exact = (mode === 'plan' ? right : left) === COARSE;
        expect(hit).toMatchObject({
          kind: 'landmark',
          id: mode === 'plan' ? 'right' : 'left',
          partId: exact ? (mode === 'plan' ? 2 : 1) : 0,
          address: { source: exact ? 'object' : 'peak' },
        });
        const { x, y } = camera.project(1, 1.5, 0, { x: 0, y: 0 });
        expect(pickScene({ snapshot }, camera, x, y, undefined, undefined, view)).toMatchObject({
          kind: 'container',
          partId: 0,
          id: children[1]!.summary.id,
        });
      }
    }
  }
});
