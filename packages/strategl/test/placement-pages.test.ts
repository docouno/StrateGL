import { deepStrictEqual } from 'node:assert';
import { expect, it, vi } from 'vitest';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { bindOwners, readLabelInput, type MapLabel } from '../src/labels/owners.js';
import { layoutGraph, packScene, type GraphLayout, type NodeSlot } from '../src/layout.js';
import { FULL } from '../src/layout/detail.js';
import type { PlacementDraft, PlacementReason } from '../src/layout/placement.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import * as descriptors from '../src/render/descriptors.js';
import type { OwnedWebGL2Backend } from '../src/render/webgl2.js';
import * as instances from '../src/runtime/instances.js';
import { createRegionView } from '../src/runtime/region-view.js';
import {
  assertSnapshotUnchanged,
  prepareExplicit,
  preparePages,
  prepareScene,
  readSceneOptions,
  type ExplicitSceneBinding,
} from '../src/runtime/scene.js';
import { createViewportCamera, type CameraView } from '../src/viewport/camera.js';
import { queryFrustumChunks } from '../src/viewport/frustum.js';
import { ISO_HEIGHT } from '../src/viewport/geometry.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { drawPrepared } from './lod-draws.js';

const world = compileWorldPack(Prisms);
const origin = { u: 2 ** 40 + 9, v: 5 - 2 ** 40 };
const placement = { baseKey: 'field', canMove: () => true };
const start = slot(1, 1);
const target = slot(33, 33);

function slot(localU: number, localV: number): NodeSlot {
  return { explicitContainerId: 'field', localU, localV };
}

function fixture(single = false): GraphLayout {
  const count = single ? 1 : 4;
  const graph = layoutGraph(
    {
      containers: [{ id: 'field', parentId: null }],
      nodes: Array.from({ length: count }, (_, rank) => ({
        id: 'n' + rank,
        containerId: 'field',
        attributes: { metric: rank ? 0.3 : 1 },
        heightEnvelope: rank ? 1 : 3,
        ports: [{ id: 'exit', side: 'uMax', u: 1, v: 0.5, z: rank ? 1 : 2.5 }],
      })),
      landmarks: single ? [] : [{ id: 'marker', containerId: 'field', kind: 'fixed' }],
      edges: [],
    },
    { origin, minFreeSlots: 400 - (single ? 1 : count + 1), reserveRatio: 0 },
  );
  // n1 and n2 change row on the first move. n3 is in an untouched chunk.
  const places = [start, slot(5, 1), slot(33, 35), slot(17, 17), slot(1, 3)];
  const placements = graph.scene.placements.map((row, i) => ({
    ...row,
    u: origin.u + places[i]!.localU,
    v: origin.v + places[i]!.localV,
  }));
  return { ...graph, scene: { ...graph.scene, placements } };
}

function settings(adaptive: boolean) {
  return { placement, ...(adaptive && { lod: { maxInstances: 10_000 } }) };
}

function sceneOf(layout: GraphLayout, adaptive: boolean) {
  const scene = prepareScene(packScene(layout), world, 'map', settings(adaptive));
  const names: MapLabel[] = scene.snapshot.nodes.map(({ id }) => ({
    id,
    kind: 'node',
    text: id,
    priority: 1,
  }));
  if (scene.snapshot.landmarks.length) {
    names.push({ id: 'marker', kind: 'landmark', text: 'M', priority: 1 });
  }
  scene.labels = bindOwners(readLabelInput(names, scene.snapshot)!, scene);
  return scene;
}

function display(scene: ExplicitSceneBinding) {
  const pages = new Map<string, RenderChunk>();
  const overlays = new Map<string, RenderOverlay>();
  const uploaded: string[] = [];
  const backend = {
    installSceneChunk(id, chunk, overlay) {
      pages.set(id, chunk.source);
      if (overlay) {
        overlays.set(id, overlay);
      }
      uploaded.push(id);
    },
    setChunk(id, source) {
      expect(source).toBeNull();
      expect(pages.delete(id)).toBe(true);
      overlays.delete(id);
    },
    patchInstances(id) {
      expect(pages.has(id)).toBe(true);
    },
  } satisfies Pick<OwnedWebGL2Backend, 'installSceneChunk' | 'setChunk' | 'patchInstances'>;
  scene.install(backend);
  uploaded.length = 0;
  function apply(step: PlacementDraft | PlacementReason) {
    if (typeof step === 'string') {
      throw new Error(step);
    }
    const prepared = scene.prepareMove(step);
    prepared.commit(backend);
    step.commit();
    return step.transaction;
  }
  return { pages, overlays, uploaded, backend, apply };
}

function labelAt(scene: ExplicitSceneBinding, id: string, place: NodeSlot) {
  const { labels, targets, snapshot, overview } = scene;
  const entry = scene.objectById(id)!;
  const owner = labels!.byKind[entry.request.source.type].get(id)!;
  expect(owner.object).toBe(entry);
  const camera: CameraView = {
    mode: 'plan',
    centerU: origin.u + place.localU + 0.5,
    centerV: origin.v + place.localV + 0.5,
    zoom: 20,
    widthCss: 20,
    heightCss: 20,
  };
  const chunks = queryFrustumChunks(scene.index, camera);
  let view;
  if (overview) {
    const level = new Uint8Array(overview.model.regions.length);
    level[entry.region] = FULL;
    view = createRegionView(buildTargetIndex(snapshot, targets), overview).prepare(camera, {
      active: [entry.region],
      level,
      requiredInstances: null,
    });
  }
  expect(labels!.collect(camera, chunks, 'full', view)).toBe(1);
  expect(labels!.at(0)).toBe(owner);
  expect([owner.x, owner.y]).toEqual([10, 10]);
}

function expectRows(scene: ExplicitSceneBinding, other: ExplicitSceneBinding) {
  for (const { id } of [...scene.snapshot.nodes, ...scene.snapshot.landmarks]) {
    const entry = scene.objectById(id)!;
    const fresh = other.objectById(id)!;
    expect(entry.region).toBe(fresh.region);
    expect(entry.addresses).toEqual(fresh.addresses);
    expect(scene.targets.entityChunks[entry.rank]).toBe(other.targets.entityChunks[entry.rank]);
    expect(scene.targets.entityRows[entry.rank]).toBe(other.targets.entityRows[entry.rank]);
  }
  // An empty terminal may have been vacated or never populated.
  if (scene.lod) {
    for (let i = 0; i < scene.overview!.model.regions.length; i++) {
      expect(scene.lod.detail[i] ?? []).toEqual(other.lod!.detail[i] ?? []);
    }
  }
}

it.each([false, true])(
  'repacks one or two chunks and rebinds visible labels, adaptive=%s',
  (adaptive) => {
    const layout = fixture();
    const scene = sceneOf(layout, adaptive);
    const { pages, uploaded, apply, backend } = display(scene);
    const base = structuredClone(scene.source);
    const remote = scene.objectById('n3')!;
    const retained = new Map(pages);
    const model = scene.placement!;
    const rows = vi.spyOn(instances, 'prepareRows');
    const first = apply(model.move('n0', target));
    expect(rows).toHaveBeenCalledTimes(2);
    expect(scene.source).toEqual(base);
    expect(scene.objectById('n3')).toBe(remote);
    for (const { page } of remote.addresses) {
      expect(pages.get(page.id)).toBe(retained.get(page.id));
    }
    expect(uploaded.filter((id) => id.includes(':ground:'))).toEqual([]);
    expect(scene.targets.entityRows[1]).toBe(0);
    expect(scene.targets.entityRows[2]).toBe(1);
    labelAt(scene, 'n0', target);
    labelAt(scene, 'n1', slot(5, 1));
    labelAt(scene, 'n2', slot(33, 35));
    labelAt(scene, 'marker', slot(1, 3));

    rows.mockClear();
    const fresh = sceneOf(
      {
        ...layout,
        scene: {
          ...layout.scene,
          placements: layout.scene.placements.map((row) =>
            row.entityId === 'n0'
              ? { ...row, u: origin.u + target.localU, v: origin.v + target.localV }
              : row,
          ),
        },
      },
      adaptive,
    );
    expect(rows).toHaveBeenCalledTimes(base.chunks.length);
    expectRows(scene, fresh);

    const changedChunk = scene.targets.entityChunks[0]!;
    const oldChunk = scene.targets.base!.entityChunks[0]!;
    expect(oldChunk).not.toBe(changedChunk);
    expect(scene.patch(backend, 'n0', 'metric', 0).patch).toEqual({
      chunk: oldChunk,
      kind: 'nodes',
      row: 0,
      key: 'metric',
      geometryRevision: base.geometryRevision,
      attributeRevision: 1,
    });
    expect(scene.patch(backend, 'n1', 'lit', true).patch).toMatchObject({
      chunk: oldChunk,
      kind: 'nodes',
      row: 1,
      attributeRevision: 2,
    });
    expect(scene.source.chunks[changedChunk]!.attributeRevision).toBe(0);
    expect(scene.snapshot.nodes[0]!.attributes.metric).toBe(0);
    expect(scene.snapshot.nodes[1]!.attributes.lit).toBe(true);
    expect(scene.patch(backend, 'n1', '__proto__', 'own').patch).toMatchObject({
      chunk: oldChunk,
      kind: 'nodes',
      row: 1,
      attributeRevision: 3,
    });
    expect(Object.hasOwn(scene.snapshot.nodes[1]!.attributes, '__proto__')).toBe(true);
    assertSnapshotUnchanged(scene);
    rows.mockClear();
    apply(model.undo(first));
    expect(rows).toHaveBeenCalledTimes(2);
    labelAt(scene, 'n0', start);
    expect(scene.source.nodes[0]!.attributes.metric).toBe(0);
    expectRows(scene, prepareScene(scene.source, world, 'map', settings(adaptive)));
    const untouched = scene.objectById('n2');
    rows.mockClear();
    const same = apply(model.move('n0', slot(7, 1)));
    expect(rows).toHaveBeenCalledTimes(1);
    expect(scene.objectById('n2')).toBe(untouched);
    labelAt(scene, 'n0', slot(7, 1));
    apply(model.undo(same));
    expect(rows).toHaveBeenCalledTimes(2);
    rows.mockRestore();
    expect(pages.size).toBe(retained.size);
    assertSnapshotUnchanged(scene);
  },
);

it.each([false, true])(
  'moves the last row into empty reserve, restores and rethemes it, adaptive=%s',
  (adaptive) => {
    const layout = fixture(true);
    const scene = sceneOf(layout, adaptive);
    const { apply, pages, overlays } = display(scene);
    const model = scene.placement!;
    const transaction = apply(model.move('n0', target));
    const moved = scene.targets.entityChunks[0]!;
    const before = scene.targets.base!.entityChunks[0]!;
    expect(scene.snapshot.chunks[before]!.nodes.entityIndex.length).toBe(0);
    expect(scene.snapshot.chunks[moved]!.nodes.entityIndex.length).toBe(1);
    expect(scene.snapshot.chunks[moved]!.bounds.maxHeightZ).toBe(3);
    expect([...overlays.keys()]).toEqual(['map:' + moved + ':decor:0']);
    for (const { page } of scene.objectById('n0')!.addresses) {
      expect(pages.get(page.id)?.geometryRevision).toBe(1);
    }
    labelAt(scene, 'n0', target);
    if (!adaptive) {
      for (const mode of ['plan', 'isometric'] as const) {
        for (const detail of ['full', 'coarse'] as const) {
          const ids: string[] = [];
          const camera: CameraView = {
            mode,
            centerU: origin.u + 33,
            centerV: origin.v + 33,
            zoom: 30,
            widthCss: 300,
            heightCss: 300,
          };
          const chunks = queryFrustumChunks(scene.index, camera);
          expect(scene.countVisible(camera, chunks, 2)).toBe(1);
          ids.length = scene.append(chunks, camera, detail, ids);
          const volumes = ids.flatMap((id) => pages.get(id)!.volumes ?? []);
          expect(volumes).toHaveLength(1);
          expect([...volumes[0]!.geometry.slice(0, 2)]).toEqual([1, 1]);
          expect(ids.some((id) => overlays.has(id))).toBe(detail === 'full');
          const old = { ...camera, centerU: origin.u, centerV: origin.v };
          expect(scene.countVisible(old, queryFrustumChunks(scene.index, old), 2)).toBe(0);
        }
      }
    }
    const state = model.save();
    const next = preparePages(
      scene,
      compileWorldPack({ ...Prisms, id: 'alternate' }),
      'map',
      scene.lod?.budget,
    );
    expect(next.placement).toBe(model);
    expectRows(next, scene);
    const allowed = vi.fn(() => true);
    const load = readSceneOptions({
      ...settings(adaptive),
      routing: true,
      placement: { ...placement, initial: state, canMove: allowed },
    });
    const hydrated = prepareExplicit(scene.source, next.world, 'map', load, next);
    expect(hydrated.placement).not.toBe(next.placement);
    expect(hydrated.placementOptions!.canMove).toBe(allowed);
    expect(allowed).not.toHaveBeenCalled();
    expect(hydrated.routing!.ends.get('n0')).toMatchObject({ u: origin.u + 33, v: origin.v + 33 });
    expectRows(hydrated, next);
    const reopened = display(hydrated);
    reopened.apply(hydrated.placement!.undo(transaction));
    expect(hydrated.placement!.get('n0')).toEqual({ slot: start, pinned: false });
    expectRows(hydrated, sceneOf(layout, adaptive));
    const plain = prepareExplicit(scene.source, next.world, 'map', readSceneOptions(), next);
    expect(plain.placement).toBeUndefined();
    expect(plain.targets.entityChunks[0]).toBe(before);
    expect(next.targets.entityChunks[0]).toBe(moved);
  },
);

it('drops split decorations, including the last port on a chunk boundary', () => {
  const layout = fixture(true);
  const row = layout.scene.nodes[0]!;
  const ports = Array.from({ length: instances.PORTS_PER_PAGE + 1 }, (_, i) => ({
    ...row.ports![0]!,
    id: 'exit' + i,
  }));
  const graph = { ...layout, scene: { ...layout.scene, nodes: [{ ...row, ports }] } };
  const scene = sceneOf(graph, false);
  const { apply, overlays } = display(scene);
  const before = new Map(overlays);
  expect(before.size).toBe(2);
  const destination = slot(15, 17);
  const moved = apply(scene.placement!.move('n0', destination));
  expect(overlays.size).toBe(2);
  for (const id of before.keys()) {
    expect(overlays.has(id)).toBe(false);
  }
  const other = sceneOf(
    {
      ...graph,
      scene: {
        ...graph.scene,
        placements: graph.scene.placements.map((row) => ({
          ...row,
          u: origin.u + 15,
          v: origin.v + 17,
        })),
      },
    },
    false,
  );
  deepStrictEqual(overlays, display(other).overlays);
  apply(scene.placement!.undo(moved));
  deepStrictEqual(overlays, before);
});

it.each([false, true])(
  'retains separate volume and decoration pages across shifted rows, adaptive=%s',
  (adaptive) => {
    const graph = fixture();
    const nodes = graph.scene.nodes.map((node, i) => {
      if (i !== 1 && i !== 2) {
        return node;
      }
      const ports = Array.from({ length: i * instances.PORTS_PER_PAGE + 1 }, (_, j) => ({
        ...node.ports![0]!,
        id: 'exit' + j,
      }));
      return { ...node, ports };
    });
    // The source also has a separate, ordinary multi-row page after n1.
    const placements = graph.scene.placements.map((row) =>
      row.entityId === 'n3' ? { ...row, u: origin.u + 7, v: origin.v + 1 } : row,
    );
    const scene = sceneOf({ ...graph, scene: { ...graph.scene, nodes, placements } }, adaptive);
    const { apply, pages, overlays, uploaded, backend } = display(scene);
    const model = scene.placement!;
    const before = new Map(overlays);
    before.delete('map:' + scene.targets.entityChunks[0]! + ':decor:0');
    let reads = 0;
    for (const index of [1, 2]) {
      const node = scene.snapshot.nodes[index]!;
      Object.defineProperty(node, 'ports', {
        value: new Proxy(node.ports, {
          get(target, key, receiver): unknown {
            if (typeof key === 'string' && /^\d+$/.test(key)) {
              reads++;
            }
            return Reflect.get(target, key, receiver);
          },
        }),
      });
    }
    function checkPages() {
      expect(reads).toBe(0);
      const local = uploaded.filter((id) => !id.includes(':region:'));
      expect(local).toHaveLength(4);
      uploaded.length = 0;
      expect(overlays.size).toBe(before.size + 1);
      expect([...before].every(([id, overlay]) => overlays.get(id) === overlay)).toBe(true);
      labelAt(scene, 'n1', slot(5, 1));
      labelAt(scene, 'n2', slot(33, 35));
      labelAt(scene, 'n3', slot(7, 1));
      labelAt(scene, 'marker', slot(1, 3));
      if (!adaptive) {
        // See n1's raised port but not its footprint, even after its row shifts.
        const camera: CameraView = {
          mode: 'isometric',
          centerU: origin.u + 6 - ISO_HEIGHT,
          centerV: origin.v + 1.5 - ISO_HEIGHT,
          widthCss: 4,
          heightCss: 4,
          zoom: 128,
        };
        const chunks = queryFrustumChunks(scene.index, camera);
        const ids: string[] = [];
        scene.countVisible(camera, chunks, 0);
        ids.length = scene.append(chunks, camera, 'full', ids);
        expect(ids.filter((id) => overlays.has(id))).toHaveLength(2);
      }
    }
    for (const destination of [slot(15, 1), target]) {
      const step = apply(model.move('n0', destination));
      checkPages();
      const patch = vi.spyOn(backend, 'patchInstances');
      for (const id of ['n1', 'n2', 'n3']) {
        const { rank, addresses } = scene.objectById(id)!;
        const { page } = addresses[0];
        const result = scene.patch(backend, id, 'lit', destination !== target);
        expect(result.patch!.row).toBe(scene.targets.base!.entityRows[rank]);
        expect(patch.mock.calls.some(([key]) => key === page.id)).toBe(true);
        expect(pages.get(page.id)!.volumes![0]!.attributes).toBe(page.attributes);
      }
      patch.mockRestore();
      apply(model.undo(step));
      checkPages();
      expectRows(scene, prepareScene(scene.source, world, 'map', settings(adaptive)));
    }
  },
);

it('checks the original attribute address after moving to private columns', () => {
  const base = packScene(fixture());
  const chunks = base.chunks.map((chunk) => ({
    ...chunk,
    nodes: { ...chunk.nodes, u: new Float32Array(chunk.nodes.u) },
  }));
  const scene = prepareScene({ ...base, chunks }, world, 'map', { placement });
  const { apply, backend } = display(scene);
  const source = chunks[scene.targets.entityChunks[0]!]!;
  apply(scene.placement!.move('n0', target));
  const buffer = source.nodes.u.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expect(() => assertSnapshotUnchanged(scene)).toThrow(/changed/);
  expect(() => scene.patch(backend, 'n0', 'metric', 0)).toThrow(/transferred/);
  expect(source.attributeRevision).toBe(0);
  expect(scene.source.nodes[0]!.attributes.metric).toBe(1);
  expect(scene.snapshot.nodes[0]!.attributes.metric).toBe(1);
});

it.each(['plan', 'isometric'] as const)(
  'ends an old LOD transition before drawing a new placement in %s',
  (mode) => {
    const scene = sceneOf(fixture(true), true);
    const model = scene.placement!;
    const probe = drawPrepared(scene);
    const center = { centerU: origin.u + 20, centerV: origin.v + 20 };
    const camera = createViewportCamera({
      mode,
      ...center,
      widthCss: 1600,
      heightCss: 1200,
      zoom: 0.125,
    });
    const draw = probe.replay(camera, 1, scene.lod!.budget);
    const { lod } = draw(0);
    function apply(draft: PlacementDraft | PlacementReason) {
      if (typeof draft === 'string') {
        throw new Error(draft);
      }
      const change = scene.prepareMove(draft);
      change.commit(probe.backend);
      draft.commit();
      lod.reset(change.regions);
      return draft.transaction;
    }
    function checkFrame(now: number, current: NodeSlot, vacated: NodeSlot) {
      const frame = draw(now);
      expect(frame.blend).toBeUndefined();
      expect(lod.transitioning).toBe(false);
      expect(frame.view.targets.visible('n0')).toBe(true);
      const drawn = probe.decode(camera, frame);
      expect(drawn.get(origin.u + current.localU, origin.v + current.localV).objects).toBe(1);
      expect(drawn.get(origin.u + vacated.localU, origin.v + vacated.localV).objects).toBe(0);
    }
    camera.flyTo({ ...center, zoom: 20 }, 0);
    draw(1);
    expect(draw(91).blend?.weightB).toBe(0.5);
    const transaction = apply(model.move('n0', target));
    checkFrame(92, target, start);
    camera.flyTo({ ...center, zoom: 0.125 }, 0);
    draw(100);
    expect(draw(190).blend?.weightB).toBe(0.5);
    apply(model.undo(transaction));
    checkFrame(191, start, target);
  },
);

it.each([false, true])(
  'stages without host reads and keeps a failed replacement invisible, adaptive=%s',
  (adaptive) => {
    const scene = sceneOf(fixture(), adaptive);
    const { apply, uploaded, pages } = display(scene);
    const model = scene.placement!;
    const before = scene.snapshot.chunks.slice();
    const original = scene.objectById('n0');
    const current = new Map(pages);
    const scalar = scene.source.nodes[1]!.attributes;
    const read = vi.fn(() => scalar);
    Object.defineProperty(scene.source.nodes[1]!, 'attributes', { get: read, configurable: true });
    const validate = descriptors.validateChunk;
    const failure = vi
      .spyOn(descriptors, 'validateChunk')
      .mockImplementationOnce(validate)
      .mockImplementationOnce(() => {
        throw new Error('Second registration failed');
      });
    const draft = model.move('n0', target);
    expect(() => apply(draft)).toThrow('Second registration failed');
    expect(failure).toHaveBeenCalledTimes(2);
    failure.mockRestore();
    expect(model.revision).toBe(0);
    expect(model.check('n0', target)).toBeNull();
    expect(scene.objectById('n0')).toBe(original);
    for (const [ci, chunk] of before.entries()) {
      expect(scene.snapshot.chunks[ci]).toBe(chunk);
    }
    expect(uploaded).toHaveLength(0);
    expect(pages).toEqual(current);
    labelAt(scene, 'n0', start);
    apply(draft);
    expect(read).not.toHaveBeenCalled();
    const offsite = scene.objectById('n0');
    for (let i = 0; i < 8; i++) {
      const back = apply(model.move('n0', start));
      apply(model.undo(back));
      expect(pages.size).toBe(current.size);
    }
    expect(read).not.toHaveBeenCalled();
    expect(scene.objectById('n0')!.addresses).toEqual(offsite!.addresses);
    labelAt(scene, 'n0', target);
  },
);

it('requires routing-grade topology even without a route request', () => {
  const layout = fixture();
  expect(() => prepareScene(packScene(layout.scene), world, 'plain', { placement })).toThrow(
    RangeError,
  );
  const paths = packScene({
    ...layout.scene,
    corridors: [{ id: 'guide', points: [origin, { u: origin.u + 1, v: origin.v }] }],
  });
  expect(() =>
    prepareScene({ ...paths, leaves: layout.leaves }, world, 'paths', { placement }),
  ).toThrow(/static paths/);
  const field = sceneOf(layout, false);
  const initial = { ...field.placement!.save(), baseKey: 'other' };
  const failed = readSceneOptions({ placement: { ...placement, initial } });
  expect(() => prepareExplicit(field.source, world, 'next', failed, field)).toThrow(RangeError);
  expect(field.placement!.get('n0')).toEqual({ slot: start, pinned: false });
});

it.each([false, true])(
  'exchanges labels and pages within and across chunks, adaptive=%s',
  (adaptive) => {
    const layout = fixture();
    for (const rank of [1, 2]) {
      const scene = sceneOf(layout, adaptive);
      const model = scene.placement!;
      const { apply, backend, pages } = display(scene);
      const other = 'n' + rank;
      const end = model.get(other)!.slot;
      const remote = scene.objectById('n3')!;
      const stable = remote.addresses.map(({ page }) => pages.get(page.id));
      const base = structuredClone(scene.source);
      const tx = apply(model.swap('n0', other, 0));
      const fresh = sceneOf(
        {
          ...layout,
          scene: {
            ...layout.scene,
            placements: layout.scene.placements.map((row, i) => {
              if (i !== 0 && i !== rank) {
                return row;
              }
              const { u, v } = layout.scene.placements[i ? 0 : rank]!;
              return { ...row, u, v };
            }),
          },
        },
        adaptive,
      );
      expectRows(scene, fresh);
      expect(scene.source).toEqual(base);
      expect(scene.objectById('n3')).toBe(remote);
      remote.addresses.forEach(({ page }, i) => expect(pages.get(page.id)).toBe(stable[i]));
      labelAt(scene, 'n0', end);
      labelAt(scene, other, start);
      const patch = scene.patch(backend, other, 'metric', 0.8);
      expect(patch.patch).toMatchObject({
        chunk: scene.targets.base!.entityChunks[rank],
        row: scene.targets.base!.entityRows[rank],
      });
      apply(model.undo(tx));
      labelAt(scene, 'n0', start);
      labelAt(scene, other, end);
      expect(scene.snapshot.nodes[rank]!.attributes.metric).toBe(0.8);
    }
  },
);

it.each([false, true])(
  'keeps the previous exchange undoable when staging either operation fails, adaptive=%s',
  (adaptive) => {
    const scene = sceneOf(fixture(), adaptive);
    const model = scene.placement!;
    const { apply, pages, uploaded } = display(scene);
    const first = apply(model.swap('n0', 'n1', 0));
    const saved = model.save();
    const before = new Map(pages);
    const chunks = scene.snapshot.chunks.slice();
    uploaded.length = 0;
    for (const draft of [model.swap('n0', 'n2', 1), model.undo(first)]) {
      // Label ownership is staged after the chunk and overview replacements.
      vi.spyOn(scene.labels!, 'prepareMove').mockImplementationOnce(() => {
        throw new Error('Cannot stage labels');
      });
      expect(() => apply(draft)).toThrow('Cannot stage labels');
      expect(model.save()).toEqual(saved);
      expect(uploaded).toEqual([]);
      expect(pages.size).toBe(before.size);
      for (const [id, page] of before) {
        expect(pages.get(id)).toBe(page);
      }
      chunks.forEach((chunk, index) => expect(scene.snapshot.chunks[index]).toBe(chunk));
      labelAt(scene, 'n0', slot(5, 1));
      labelAt(scene, 'n1', start);
      labelAt(scene, 'n2', slot(33, 35));
    }
    apply(model.undo(first));
    expect(model.save()).toMatchObject({ revision: 2, undoOf: null, automaticSlots: [] });
    expectRows(scene, sceneOf(fixture(), adaptive));
  },
);
