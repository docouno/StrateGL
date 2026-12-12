import { expect, it } from 'vitest';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  packScene,
  type LayoutGraph,
} from '../src/layout.js';
import { COARSE, OPEN, SUMMARY } from '../src/layout/detail.js';
import { preparePyramidScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { drawPrepared, drawProbe } from './lod-draws.js';
import { broad, summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const layout = { origin: { u: 1_000_000, v: -1_000_000 } };

function prepare(graph: LayoutGraph) {
  let payload: ArrayBuffer | undefined;
  const ref = buildLayoutPyramid(graph, { limits, version, layout }, (_, buffer) => {
    payload = buffer;
  });
  const part = openPyramidPart(payload!, { kind: 'root', ref }, limits);
  const scene = preparePyramidScene(part, world, 'bounded', { maxInstances: 32_000 });
  expect(scene.overview.index).toBe(scene.snapshot.part.index);
  return drawPrepared(scene);
}

function flat(count: number): LayoutGraph {
  return {
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: count }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  };
}

it.each(['plan', 'isometric'] as const)(
  'presents the complete first %s cut, with no deeper pages',
  (mode) => {
    const graph = summaryGraph();
    const local = drawProbe(packScene(layoutGraph(graph, layout).scene));
    const remote = prepare(graph);
    const { u, v } = layout.origin;
    const camera = createViewportCamera({
      mode,
      widthCss: 1280,
      heightCss: 720,
      centerU: u + 11,
      centerV: v + 14,
      zoom: mode === 'plan' ? 0.55 : 1,
    });
    const start = local.replay(camera, 1)();
    const draw = remote.replay(camera, 2);
    const first = draw();
    expect(remote.decode(camera, first)).toEqual(local.decode(camera, start));
    expect([...first.choice.level]).toEqual([OPEN, SUMMARY, SUMMARY]);
    expect(remote.groundAt(first.ids, u + 7.5, v + 19.5)).toEqual(new Set(['R', 'A']));
    expect(remote.groundAt(first.ids, u + 5, v + 15)).toEqual(new Set(['R']));
    expect(first.view.targets.visible('n0')).toBe(true);
    expect(first.view.targets.visible('A1')).toBe(false);
    expect(first.view.targets.visible('n1')).toBe(false);
    expect(remote.binding.lod.ground.map((pages) => pages.length)).toEqual([1, 1, 1]);
    expect(remote.binding.lod.detail.flat()).toHaveLength(0);

    const budget = first.choice.cost - 1;
    const held = remote.replay(camera, 1, budget)();
    expect(held.choice.active).toEqual([0]);
    expect(held.choice.level[0]).toBe(SUMMARY);
    expect(held.choice.deferredExpansions).toBe(1);
    expect(held.view.targets.visible('A')).toBe(false);
    const rootCost = held.choice.cost;
    const denied = remote.replay(camera, 1, rootCost - 1)();
    expect(denied.choice.requiredInstances).toBe(rootCost);
    expect(denied.view.targets.slots).toHaveLength(0);
    expect(denied.ids).toHaveLength(0);

    camera.fitBounds(remote.binding.bounds, { durationMs: 0 });
    expect([...draw().choice.level]).toEqual([OPEN, SUMMARY, SUMMARY]);
    camera.flyTo({ centerU: u + 6.5, centerV: v + 19.5, zoom: 90 }, 0);
    const close = draw();
    expect(close.view.targets.visible('n1')).toBe(false);
    expect(close.view.targets.visible('A1')).toBe(false);
    expect(close.view.targets.visible('A')).toBe(true);
    camera.flyTo({ centerU: u + 80, centerV: v + 80, zoom: 90 }, 0);
    expect(draw().ids).toEqual([]);
  },
);

it.each(['plan', 'isometric'] as const)(
  'switches between only the two attainable %s cuts',
  (mode) => {
    const remote = prepare(flat(36));
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    camera.fitBounds(remote.binding.bounds, { durationMs: 0 });
    const draw = remote.replay(camera, 1);
    const exact = draw(0);
    expect(exact.choice.level[0]).toBe(COARSE);
    expect(exact.view.visibleInstances).toBe(36);
    expect(exact.blend).toBeUndefined();
    camera.flyTo({ centerU: camera.centerU, centerV: camera.centerV, zoom: 0.1 }, 0);
    draw(1);
    const outgoing = draw(91);
    expect(outgoing.blend).toMatchObject({ weightB: 0.5, active: 'a' });
    expect(outgoing.view.visibleInstances).toBe(36);
    expect(draw(92).view.visibleInstances).toBe(1);
    expect(draw(200).view.detail).toBe('summary');
  },
);

it('limits a partial view to witnessed extents without dropping neighboring summaries', () => {
  const remote = prepare(flat(4096));
  const camera = createViewportCamera({ mode: 'plan', widthCss: 90, heightCss: 90, zoom: 8 });
  const draw = remote.replay(camera, 1);
  const { regions } = remote.binding.snapshot.model;
  const branch = regions[1]!;
  // A corner containing only hidden slots cannot prove a slot pitch.
  camera.flyTo({ centerU: branch.bounds.maxU - 10, centerV: branch.bounds.maxV - 10, zoom: 8 }, 0);
  expect(draw().choice.active).toEqual([0]);
  const peak = branch.peak!;
  camera.flyTo({ centerU: peak.u, centerV: peak.v, zoom: 8 }, 0);
  const partial = draw();
  expect(partial.choice.level[0]).toBe(OPEN);
  expect(partial.view.targets.visible(peak.id)).toBe(true);
  const adjacent = regions[2]!.peak!;
  camera.flyTo({ centerU: adjacent.u, centerV: adjacent.v, zoom: 4 }, 0);
  expect([...draw().choice.level]).toEqual([OPEN, SUMMARY, SUMMARY]);
  expect(remote.binding.lod.ground.flat()).toHaveLength(1);
});

it.each([
  [1484, 0],
  [48, 8],
] as const)('keeps the direct winner clear of %i neighboring fields', (count, taller) => {
  const remote = prepare(broad(count, taller));
  const direct = remote.binding.snapshot.model.regions.at(-1)!;
  const peak = direct.peak!;
  expect(direct.kind).toBe('direct');
  for (const mode of ['plan', 'isometric'] as const) {
    const camera = createViewportCamera({ mode, widthCss: 1600, heightCss: 1200 });
    camera.fitBounds(remote.binding.bounds, { durationMs: 0 });
    const shown = remote.replay(camera, 2)();
    expect(shown.choice.level[0]).toBe(OPEN);
    expect(shown.view.targets.visible('R-0')).toBe(true);
    const base =
      mode === 'plan' && direct.cells.some((cell) => cell.peakOffset !== -1 && cell.blockCount > 0);
    expect(remote.decode(camera, shown).get(peak.u, peak.v)).toEqual({
      objects: 1,
      blocks: Number(base),
    });
  }
});

it('keeps an empty root selectable and charges a constant field cost', () => {
  const remote = prepare(flat(0));
  const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
  camera.fitBounds(remote.binding.bounds, { durationMs: 0 });
  const draw = remote.replay(camera, 2, 5)();
  expect(draw.count).toBe(5);
  expect(draw.view.targets.visible('R')).toBe(true);
  expect(draw.view.visibleInstances).toBe(0);
});
