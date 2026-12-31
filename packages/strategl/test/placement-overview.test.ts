import { expect, it } from 'vitest';
import { pickScene } from '../src/interaction/pick.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type LayoutTransaction } from '../src/layout.js';
import { FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { validateOverviewIndex } from '../src/layout/overview-index.js';
import type { PlacementDraft, PlacementReason } from '../src/layout/placement.js';
import type { RenderChunk } from '../src/render/backend.js';
import type { OwnedWebGL2Backend } from '../src/render/webgl2.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { prepareScene } from '../src/runtime/scene.js';
import type { EditableSummaryPages } from '../src/runtime/summary-pages.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { drawPrepared, drawProbe } from './lod-draws.js';

const world = compileWorldPack(Prisms);
const origin = { u: 2 ** 48 + 3, v: -(2 ** 48) + 2 };
type Slot = readonly [number, number];

function setup(side: number, slots: readonly Slot[], metric = 1, portHeight = 0) {
  const layout = layoutGraph(
    {
      containers: [
        {
          id: 'wrapper',
          parentId: null,
          ports: portHeight ? [{ id: 'gate', side: 'uMin', u: 0, v: 1, z: portHeight }] : [],
        },
        { id: 'field', parentId: 'wrapper' },
      ],
      nodes: slots.map((_, i) => ({
        id: 'n' + i,
        containerId: 'field',
        heightEnvelope: i === 0 ? 5 : 3,
        attributes: { metric: i === 0 ? metric : Number(i === 1) },
      })),
      edges: [],
      landmarks: [],
    },
    { origin, reserveRatio: 0, minFreeSlots: side * side - slots.length },
  );
  // Use explicit positions for the reference, independently of edit and save.
  const placements = layout.scene.placements.map((row) => {
    const [u, v] = slots[Number(row.entityId.slice(1))]!;
    return { ...row, u: origin.u + u, v: origin.v + v };
  });
  const snapshot = packScene({ ...layout, scene: { ...layout.scene, placements } });
  const binding = prepareScene(snapshot, world, 'test', {
    placement: { baseKey: 'fixture', canMove: () => true },
    lod: { maxInstances: 10000 },
  });
  const placement = binding.placement!;
  const overview = binding.overview!;
  const model = overview.model;
  const summary = binding.lod!.summary;
  const pages = new Map<string, RenderChunk>();
  const backend: Pick<OwnedWebGL2Backend, 'installSceneChunk' | 'setChunk'> = {
    installSceneChunk(id, chunk) {
      if (pages.has(id)) {
        throw new Error('Unreleased page ' + id);
      }
      pages.set(id, chunk.source);
    },
    setChunk(id, page) {
      if (page || !pages.delete(id)) {
        throw new Error('Unexpected release ' + id);
      }
    },
  };
  binding.install(backend);
  const targets = buildTargetIndex(binding.snapshot, binding.targets);
  const views = createRegionView(targets, overview);
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: origin.u + side,
    centerV: origin.v + side,
    widthCss: 1024,
    heightCss: 768,
    zoom: 240 / side,
  });
  let shown: RegionView | undefined;
  function show(cut: 'root' | 'leaves' | 'full' | number) {
    const level = new Uint8Array(model.regions.length);
    const active: number[] = [];
    for (const [i, region] of model.regions.entries()) {
      if (region.parent !== -1 && level[region.parent] !== OPEN) {
        continue;
      }
      active.push(i);
      level[i] =
        cut === 'root' || cut === i
          ? SUMMARY
          : region.children.length
            ? OPEN
            : cut === 'full'
              ? FULL
              : SUMMARY;
    }
    shown = views.prepare(camera, { level, active, requiredInstances: null }, shown);
    return shown;
  }
  function hit([u, v]: Slot, z = 0, view = shown) {
    const { x, y } = camera.project(origin.u + u + 0.5, origin.v + v + 0.5, z, { x: 0, y: 0 });
    return pickScene(binding, camera, x, y, 'full', undefined, view);
  }
  function publish(draft: PlacementDraft | PlacementReason) {
    if (typeof draft === 'string') {
      throw new Error(draft);
    }
    const edit = binding.prepareMove(draft);
    edit.commit(backend);
    draft.commit();
    return draft.transaction;
  }
  function move([localU, localV]: Slot) {
    return publish(placement.move('n0', { explicitContainerId: 'field', localU, localV }));
  }
  function undo(transaction: LayoutTransaction) {
    publish(placement.undo(transaction));
  }
  function patch(value: number) {
    binding.patch({ patchInstances() {} }, 'n0', 'metric', value);
  }
  function readPages() {
    const read = (id: string) => {
      const { originU, originV, volumes } = pages.get(id)!;
      return { originU, originV, volumes };
    };
    return model.regions.map(({ peak }, i) =>
      (['plan', 'isometric'] as const).map((mode) => ({
        peak: peak && read(summary.peakPage(i, mode)),
        blocks: summary.blocks[i]!.map((tile) => read(tile[mode])),
      })),
    );
  }
  return {
    binding,
    camera,
    show,
    hit,
    swap: (other: string, from = 'n0') => publish(placement.swap(from, other, placement.revision)),
    move,
    undo,
    patch,
    model,
    overview,
    pages,
    readPages,
    summary,
  };
}

function verify(actual: ReturnType<typeof setup>, rebuilt: ReturnType<typeof setup>) {
  const { regions } = actual.model;
  validateOverviewIndex(
    actual.overview.index,
    regions.map(({ bounds }) => ({ bounds, cells: [] })),
  );
  for (const [i, region] of regions.entries()) {
    validateOverviewIndex(actual.overview.sections![i]!, [region]);
  }
  expect(actual.overview.silhouettes).toEqual(rebuilt.overview.silhouettes);
  expect(actual.pages.size).toBe(rebuilt.pages.size);
  expect(actual.readPages()).toEqual(rebuilt.readPages());
}

function verifyDraws(actual: ReturnType<typeof setup>, rebuilt: ReturnType<typeof setup>) {
  const live = drawPrepared(actual.binding);
  const fresh = drawPrepared(rebuilt.binding);
  const camera = createViewportCamera(actual.camera);
  for (const mode of ['plan', 'isometric'] as const) {
    camera.setViewMode(mode);
    for (const zoom of [0.125, 1, 7]) {
      camera.flyTo({ centerU: camera.centerU, centerV: camera.centerV, zoom }, 0);
      const draw = live.replay(camera, 1)();
      const reference = fresh.replay(camera, 1)();
      expect(draw.count).toBe(reference.count);
      expect(draw.view.visibleInstances).toBe(reference.view.visibleInstances);
      expect(live.decode(camera, draw)).toEqual(fresh.decode(camera, reference));
    }
  }
}

it.each([
  [17, 'plan', 11, 'full'],
  [32, 'isometric', 6, 'coarse'],
] as const)(
  'ignores empty sections when reporting detail in a %i-column field',
  (side, mode, zoom, detail) => {
    const start: Slot = [2 * side - 1, 1];
    const probe = setup(side, [start, [1, 1]]);
    const { camera, binding, model } = probe;
    const terminal = model.regionByRank[0]!;
    const section = side === 17 ? terminal : model.regions[terminal]!.parent;
    camera.setViewMode(mode);
    camera.flyTo({ centerU: camera.centerU, centerV: camera.centerV, zoom }, 0);
    const frame = () => drawPrepared(binding).replay(camera, 1)();
    const before = frame();
    const transaction = probe.move([3, 1]);
    const moved = frame();
    expect(model.regions[section]).toMatchObject({ kind: 'direct', count: 0 });
    expect(model.regions[section]!.children).toHaveLength(side === 17 ? 0 : 2);
    expect(moved.view.level[section]).toBe(SUMMARY);
    expect(moved.view.detail).toBe(detail);
    expect(moved.view.visibleInstances).toBe(2);
    expect(moved.count).toBe(before.count);
    expect(moved.view.targets.visible('n0')).toBe(true);
    expect(probe.hit(start, 0, moved.view)).toMatchObject({ kind: 'container', id: 'field' });
    probe.undo(transaction);
    expect(frame().view.detail).toBe(detail);
    expect(before.view.detail).toBe(detail);
  },
);

it('keeps an empty primary in the summary and target set', () => {
  const view = setup(8, []).show('leaves');
  expect(view.detail).toBe('summary');
  expect(view.targets.visible('field')).toBe(true);
});

it('reports summary detail when an open primary has only empty collapsed child groups', () => {
  const layout = layoutGraph({
    containers: [
      { id: 'R', parentId: null },
      ...Array.from({ length: 10 }, (_, i) => ({ id: 'B' + i, parentId: 'R' })),
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(layout);
  const camera = createViewportCamera({ widthCss: 640, heightCss: 480 });
  camera.setViewMode('plan');
  camera.flyTo({ centerU: 7, centerV: 17.5, zoom: 3 }, 0);
  const probe = drawProbe(snapshot);
  const frame = probe.replay(camera, 1, 11)();
  expect(frame.view.detail).toBe('summary');
  expect(frame.view.targets.visible('R')).toBe(true);
  expect(frame.choice.deferredExpansions).toBe(2);
  expect(probe.groundAt(frame.ids, 7, 17.5).has('R')).toBe(true);
});

it('splits a shared population, follows a moving peak and re-elects it after a height patch', () => {
  const start: Slot = [1, 1];
  const end: Slot = [63, 63];
  const rest: Slot[] = [
    [17, 1],
    [19, 3],
    [21, 3],
  ];
  const probe = setup(32, [start, ...rest]);
  const { regions, regionByRank } = probe.model;
  const from = regionByRank[0]!;
  const oldChunk = probe.binding.targets.entityChunks[0]!;
  expect(probe.show('full').detailChunks[oldChunk]).toBe(1);
  expect(probe.hit(start)).toMatchObject({ id: 'n0' });
  expect(probe.summary.peakPage(0, 'plan')).toBe(probe.summary.peakPage(1, 'plan'));
  const transaction = probe.move(end);
  const to = regionByRank[0]!;
  const page = probe.summary.peakPage(0, 'plan');
  expect(probe.pages.get(page)!.geometryRevision).toBe(transaction.revision);
  expect(to).not.toBe(from);
  expect(regions[from]!.peak?.id).toBe('n1');
  expect(regions[to]!.peak?.id).toBe('n0');
  expect(probe.binding.snapshot.chunks[oldChunk]!.nodes.entityIndex.length).toBe(0);
  const moved = setup(32, [end, ...rest]);
  verify(probe, moved);
  verifyDraws(probe, moved);
  const target = regions[to]!.peak!;
  for (const mode of ['plan', 'isometric'] as const) {
    probe.camera.setViewMode(mode);
    for (const cut of ['root', 'leaves', 'full'] as const) {
      // Reusing a view buffer must clear the old chunk even after its last row moved.
      expect(probe.show(cut).detailChunks[oldChunk]).toBe(0);
      expect(probe.hit(start)?.kind).toBe('container');
      expect(probe.hit(end, target.height)).toMatchObject({ id: 'n0', address: target.address });
    }
  }
  probe.patch(0);
  expect(regions[0]!.peak?.id).toBe('n1');
  verify(probe, setup(32, [end, ...rest], 0));
  probe.undo(transaction);
  verify(probe, setup(32, [start, ...rest], 0));
  probe.patch(1);
  verify(probe, setup(32, [start, ...rest]));
});

it('updates overview sections, support prices and picks across 256 and 257 members', () => {
  const start: Slot = [1, 1];
  const end: Slot = [33, 33];
  const rest = Array.from({ length: 256 }, (_, i): Slot => [
    33 + 2 * (i % 16),
    1 + 2 * Math.floor(i / 16),
  ]);
  const probe = setup(32, [start, ...rest]);
  const { regions, regionByRank } = probe.model;
  const right = regions[regionByRank[1]!]!.parent;
  const before = probe.overview.sections![right]!;
  expect(regions[right]!.count).toBe(256);
  expect(regions[right]!.cells[0]!.far).toBe(false);
  const transaction = probe.move(end);
  expect(regions[right]!.count).toBe(257);
  expect(regions[right]!.peak?.id).toBe('n0');
  expect(regions[right]!.cells[0]!.far).toBe(true);
  expect(probe.overview.sections![right]).not.toBe(before);
  const moved = setup(32, [end, ...rest]);
  verify(probe, moved);
  verifyDraws(probe, moved);
  function comparePicks(fresh: ReturnType<typeof setup>) {
    for (const mode of ['plan', 'isometric'] as const) {
      probe.camera.setViewMode(mode);
      fresh.camera.setViewMode(mode);
      probe.show(right);
      fresh.show(right);
      for (const point of [start, end, rest[0]!, rest[42]!]) {
        expect(probe.hit(point)).toEqual(fresh.hit(point));
      }
      const peak = regions[right]!.peak!;
      expect(probe.hit([peak.u - origin.u, peak.v - origin.v], peak.height)).toMatchObject({
        id: peak.id,
      });
    }
  }
  comparePicks(moved);
  probe.undo(transaction);
  expect(regions[right]!.cells[0]!.far).toBe(false);
  expect(regions[right]!.peak?.id).toBe('n1');
  const restored = setup(32, [start, ...rest]);
  verify(probe, restored);
  verifyDraws(probe, restored);
  comparePicks(restored);
});

it('retains the peak and block pages of a far cell when a hidden member moves inside it', () => {
  // Two fixed non-peak corners preserve the residual support rectangle.
  const rest: Slot[] = [
    [7, 1],
    [1, 1],
    [7, 7],
  ];
  for (let i = 0; i < 256; i++) {
    rest.push([1 + 2 * (i % 16), 17 + 2 * Math.floor(i / 16)]);
  }
  const probe = setup(64, [[3, 3], ...rest], 0, 12);
  const root = probe.model.regions[0]!;
  // Equal cells can have different culling envelopes because of a port.
  expect(root.bounds.maxHeightZ).toBe(12);
  expect(probe.model.regions[1]!.bounds.maxHeightZ).toBe(5);
  expect(root.cells[0]!.far).toBe(true);
  expect(root.peak?.id).toBe('n1');
  const retained = new Map<string, RenderChunk>();
  for (const mode of ['plan', 'isometric'] as const) {
    const peak = probe.summary.peakPage(0, mode);
    retained.set(peak, probe.pages.get(peak)!);
    for (const tile of probe.summary.blocks[0]!) {
      retained.set(tile[mode], probe.pages.get(tile[mode])!);
    }
  }
  const cells = root.cells.slice();
  const index = probe.overview.sections![0];
  const blocks = probe.summary.blocks[0];
  probe.move([5, 3]);
  expect(root.cells).toEqual(cells);
  expect(probe.overview.sections![0]).toBe(index);
  expect(probe.summary.blocks[0]).toBe(blocks);
  verify(probe, setup(64, [[5, 3], ...rest], 0, 12));
  for (const [id, page] of retained) {
    expect(probe.pages.get(id)).toBe(page);
  }
});

it('discards a failed page preparation and keeps unrelated cells, branches and pages resident', () => {
  const slots: Slot[] = [
    [1, 1],
    [17, 1],
    [1, 17],
    [17, 17],
  ];
  const probe = setup(128, slots);
  const { binding, overview, model, summary } = probe;
  const { sections, index } = overview;
  const before = sections!.slice();
  const top = index.boxes.slice();
  const pages = structuredClone(probe.readPages());
  const point = { u: origin.u + 255, v: origin.v + 255 };
  const geometry = binding.working!.prepare(new Map([['n0', point]]));
  const draft = model.prepareMove!(geometry.moved, geometry.addresses);
  let staged = 0;
  expect(() =>
    (summary as EditableSummaryPages).prepareMove(
      draft,
      () => {
        if (++staged === 2) {
          throw new Error('Interrupted registration');
        }
      },
      () => {},
    ),
  ).toThrow('Interrupted registration');
  expect(index.boxes).toEqual(top);
  expect(probe.readPages()).toEqual(pages);
  expect(sections!.every((section, i) => section === before[i])).toBe(true);
  const transaction = probe.move([255, 255]);
  expect(index.levels.length).toBeGreaterThan(1);
  expect(draft.regions.size).toBeLessThan(before.length / 4);
  expect(sections![draft.terminals.get(0)!]).not.toBe(before[draft.terminals.get(0)!]);
  for (const [i, section] of sections!.entries()) {
    if (!draft.regions.has(i)) {
      expect(section).toBe(before[i]);
    }
  }
  verify(probe, setup(128, [[255, 255], ...slots.slice(1)]));
  probe.undo(transaction);
  verify(probe, setup(128, slots));
  const local = setup(16, slots);
  const tiles = local.summary.blocks[0]!.slice();
  expect(tiles).toHaveLength(4);
  const oldSize = local.pages.size;
  for (let i = 0; i < 10; i++) {
    const move = local.move([3, 3]);
    local.undo(move);
    expect(local.pages.size).toBe(oldSize);
    expect(local.summary.blocks[0]!.filter((tile, j) => tile === tiles[j])).toHaveLength(3);
  }
});

it('rebinds promotion bounds when a stationary leader gains a taller neighbor in a swap', () => {
  const initial: Slot[] = [
    [63, 63],
    [1, 1],
    [3, 1],
  ];
  const swapped: Slot[] = [
    [3, 1],
    [1, 1],
    [63, 63],
  ];
  const probe = setup(32, initial, 0);
  const terminal = probe.model.regionByRank[1]!;
  const region = probe.model.regions[terminal]!;
  expect(region).toMatchObject({ peak: { id: 'n1' }, count: 2, bounds: { maxHeightZ: 3 } });
  const transaction = probe.swap('n2');
  expect(region).toMatchObject({ peak: { id: 'n1' }, count: 2, bounds: { maxHeightZ: 5 } });
  const check = (slots: Slot[], value: number) => {
    const fresh = setup(32, slots, value);
    verify(probe, fresh);
    expect(probe.model.regions).toEqual(fresh.model.regions);
    for (const cut of ['leaves', 'full'] as const) {
      probe.show(cut);
      fresh.show(cut);
      for (const slot of slots) {
        expect(probe.hit(slot)).toEqual(fresh.hit(slot));
      }
    }
  };
  check(swapped, 0);
  probe.patch(1);
  expect(region.peak?.id).toBe('n0');
  check(swapped, 1);
  probe.undo(transaction);
  check(initial, 1);
});

it('retains identical block pages while updating membership and the promoted slot', () => {
  const slots: Slot[] = [
    [1, 1],
    [3, 1],
    [5, 1],
  ];
  const probe = setup(8, slots, 0);
  const before = probe.summary.blocks[0]!;
  const transaction = probe.swap('n2');
  expect(probe.summary.blocks[0]).toBe(before);
  probe.patch(1);
  const promoted = probe.summary.blocks[0]!;
  expect(probe.model.regions[0]!.cells[0]!.peakOffset).toBe(2);
  verify(probe, setup(8, slots.slice().reverse()));
  probe.undo(transaction);
  expect(probe.summary.blocks[0]).not.toBe(promoted);
  verify(probe, setup(8, slots));
});

it('retains identical blocks when different near cells exchange equal members', () => {
  const probe = setup(16, [
    [1, 1],
    [3, 1],
    [15, 1],
    [17, 1],
  ]);
  const blocks = probe.summary.blocks.slice();
  const transaction = probe.swap('n3', 'n2');
  for (const [index, before] of blocks.entries()) {
    expect(probe.summary.blocks[index]).toBe(before);
  }
  probe.undo(transaction);
  for (const [index, before] of blocks.entries()) {
    expect(probe.summary.blocks[index]).toBe(before);
  }
});
