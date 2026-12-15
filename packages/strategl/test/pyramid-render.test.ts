import { expect, it } from 'vitest';
import { buildPyramidTargetIndex } from '../src/interaction/target-index.js';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  packScene,
  type LayoutGraph,
  type LayoutOptions,
  type PyramidPart,
} from '../src/layout.js';
import { COARSE, OPEN, SUMMARY } from '../src/layout/detail.js';
import type { RenderBackend } from '../src/render/backend.js';
import { SEGMENT_STRIDE, type ChunkData } from '../src/render/descriptors.js';
import { worldPalette } from '../src/runtime/appearance.js';
import { createSelector } from '../src/runtime/selector.js';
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

function prepare(graph: LayoutGraph, options: LayoutOptions = layout) {
  let payload: ArrayBuffer | undefined;
  const ref = buildLayoutPyramid(graph, { limits, version, layout: options }, (_, buffer) => {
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
    expect(remote.replay(camera, 1, 1)().choice.requiredInstances).toBeGreaterThan(1);
    expect(remote.pages.size).toBe(0);
    const draw = remote.replay(camera, 2);
    const first = draw();
    expect(new Set(remote.pages.keys())).toEqual(new Set(first.ids));
    expect(remote.decode(camera, first)).toEqual(local.decode(camera, start));
    expect([...first.choice.level]).toEqual([OPEN, SUMMARY, SUMMARY]);
    expect(remote.groundAt(first.ids, u + 7.5, v + 19.5)).toEqual(new Set(['R', 'A']));
    expect(remote.groundAt(first.ids, u + 5, v + 15)).toEqual(new Set(['R']));
    expect(first.view.targets.visible('n0')).toBe(true);
    expect(first.view.targets.visible('A1')).toBe(false);
    expect(first.view.targets.visible('n1')).toBe(false);
    expect(remote.binding.lod.ground.map((pages) => pages?.length ?? 0)).toEqual([1, 1, 1]);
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
    expect(new Set(remote.pages.keys())).toEqual(new Set(exact.ids));
    expect(exact.choice.level[0]).toBe(COARSE);
    expect(exact.view.visibleInstances).toBe(36);
    expect(exact.blend).toBeUndefined();
    camera.flyTo({ centerU: camera.centerU, centerV: camera.centerV, zoom: 0.1 }, 0);
    draw(1);
    const outgoing = draw(91);
    expect(outgoing.blend).toMatchObject({ weightB: 0.5, active: 'a' });
    expect(new Set(remote.pages.keys())).toEqual(
      new Set([...outgoing.ids, ...outgoing.blend!.chunksB]),
    );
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

it.each([
  [1, 1, 1],
  [16_777_215, 1, 2],
  [16_777_217, 1, 2],
  [1, 16_777_215, 2],
  [1, 16_777_217, 2],
  // Both axes cannot require a split within the Uint32 ground chunk limit.
] as const)('keeps the field and outline aligned around a %i by %i site', (w, h, rectangles) => {
  const remote = prepare(
    { ...flat(0), nodes: [{ id: 'n', containerId: 'R', footprint: [w, h] }] },
    { ...layout, minFreeSlots: 0 },
  );
  const { minU, minV, maxU, maxV } = remote.binding.bounds;
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 320,
    heightCss: 240,
    centerU: maxU - 0.5,
    centerV: maxV - 0.5,
    zoom: 1024,
  });
  const field = remote.binding.lod.ground[0]![0]!;
  const { deferred } = remote.binding.lod;
  const { palette } = worldPalette(world, 'plan', 'dark', false);
  const price = rectangles + 4;
  expect(deferred!.price(field.id, { ...palette, outline: [0, 0, 0, 0] })).toBe(rectangles);
  expect(deferred!.price(field.id, palette)).toBe(price);
  expect(remote.replay(camera, 2, price - 1)().choice.requiredInstances).toBe(price);
  expect(remote.pages.size).toBe(0);
  const { ids, count } = remote.replay(camera, 2, price)();
  expect(count).toBe(price);
  expect(deferred!.price(field.id, palette)).toBeUndefined();
  expect(remote.replay(camera, 2, price - 1)().choice.requiredInstances).toBe(price);
  expect(remote.groundAt(ids, minU + 0.5, minV + 0.5)).toEqual(new Set(['R']));
  expect(remote.groundAt(ids, maxU - 0.5, maxV - 0.5)).toEqual(new Set(['R']));
  expect(remote.groundAt(ids, maxU + 0.5, maxV - 0.5).size).toBe(0);
  expect(remote.groundAt(ids, maxU - 0.5, maxV + 0.5).size).toBe(0);
  const edges = field.perimeter!;
  expect(edges).toHaveLength(4 * SEGMENT_STRIDE);
  expect(field.originU + edges[0]!).toBe(minU);
  expect(field.originV + edges[1]!).toBe(minV);
  expect(field.originU + edges[3]!).toBe(maxU);
  expect(field.originV + edges[SEGMENT_STRIDE + 4]!).toBe(maxV);
});

it.each(['plan', 'isometric'] as const)(
  'positions the %s peak and both blocks across gaps larger than a local page',
  (mode) => {
    const graph: LayoutGraph = {
      ...flat(0),
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'R' },
        { id: 'C', parentId: 'R' },
      ],
      nodes: [
        { id: 'c', containerId: 'A' },
        { id: 'b', containerId: 'B' },
        { id: 'a', containerId: 'C' },
      ],
    };
    const options = { ...layout, gap: 2 ** 33 };
    const { placements } = layoutGraph(graph, options).scene;
    expect(placements[2]!.u - placements[0]!.u).toBeGreaterThan(options.gap);
    const remote = prepare(graph, options);
    const camera = createViewportCamera({ mode, widthCss: 640, heightCss: 420 });
    const draw = remote.replay(camera, 1);
    for (const { u, v, entityId } of placements) {
      camera.flyTo({ centerU: u, centerV: v, zoom: 0.5 }, 0);
      const { choice, view, ids } = draw();
      expect(choice.level[0]).toBe(SUMMARY);
      expect(view.targets.visible(entityId)).toBe(entityId === 'a');
      const volumes = ids
        .map((id) => remote.pages.get(id)!)
        .filter((page) => page.volumes !== undefined);
      expect(volumes).toHaveLength(1);
      const { originU, originV, volumes: batches } = volumes[0]!;
      const { geometry } = batches![0]!;
      expect(geometry).toHaveLength(6);
      expect(originU + geometry[0]!).toBe(u);
      expect(originV + geometry[1]!).toBe(v);
      expect(geometry[3]).toBe(1);
      expect(geometry[4]).toBe(1);
    }
  },
);

it('anchors wide terminal objects individually when the terminal spans more than MAX_VOLUME_EXTENT', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'R', parentId: null }],
    nodes: [
      { id: 'left', containerId: 'R', footprint: [2 ** 32 - 1, 1] },
      { id: 'right', containerId: 'R', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
  };
  const remote = prepare(graph, { ...layout, gap: 100, minFreeSlots: 0 });
  expect(remote.binding.lod.detail[0]!.length).toBe(2);
  const { minU, minV } = remote.binding.bounds;
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 640,
    heightCss: 480,
    centerU: minU + 100,
    centerV: minV + 1,
    zoom: 16,
  });
  const drawn = remote.replay(camera, 2)();
  expect(drawn.choice.level[0]).toBe(COARSE);
  expect(drawn.count).toBeGreaterThan(0);
  expect(new Set(remote.pages.keys())).toEqual(new Set(drawn.ids));
  expect(remote.binding.lod.detail[0]!.filter((page) => remote.pages.has(page.plan))).toHaveLength(
    1,
  );
});

it('keeps the root open when zooming inside unloaded direct or group children with peak offscreen', () => {
  for (const graph of [flat(300), broad(9)]) {
    const remote = prepare(graph);
    const regions = remote.binding.snapshot.model.regions;
    const child = regions.find(
      (r, i) => i > 0 && r.unloaded && r.cells.some((c) => !c.far && c.blockCount > 0),
    )!;
    expect(child).toBeDefined();
    const cell = child.cells.find((c) => !c.far && c.blockCount > 0)!;
    // Find the first non-peak object footprint inside this near cell.
    let targetU = 0;
    let targetV = 0;
    let found = false;
    let ordinal = 0;
    for (let i = 0; i < cell.runs.length && !found; i += 6) {
      for (let j = 0; j < cell.runs[i + 5]!; j++, ordinal++) {
        if (ordinal !== cell.peakOffset) {
          targetU =
            child.fragment.u + cell.runs[i]! + j * cell.runs[i + 4]! + cell.runs[i + 2]! / 2;
          targetV = child.fragment.v + cell.runs[i + 1]! + cell.runs[i + 3]! / 2;
          found = true;
          break;
        }
      }
    }
    expect(found).toBe(true);
    for (const mode of ['plan', 'isometric'] as const) {
      const camera = createViewportCamera({
        mode,
        widthCss: 24,
        heightCss: 24,
        centerU: targetU,
        centerV: targetV,
        zoom: 16,
      });
      const drawn = remote.replay(camera, 2)();
      expect(drawn.choice.level[0]).toBe(OPEN);
    }
  }
});

it('reports retry-sufficient requiredInstances on already-open above-ground budget failure and null in hysteresis', () => {
  const heights = [28, ...Array<number>(48).fill(23), 29];
  const graph: LayoutGraph = {
    containers: [{ id: 'R', parentId: null }],
    nodes: heights.map((heightEnvelope, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope,
      attributes: { metric: 0 },
    })),
    landmarks: [],
    edges: [],
  };
  const remote = prepare(graph, { origin: { u: 0, v: 0 }, minFreeSlots: 0, reserveRatio: 0 });
  const n0 = remote.binding.snapshot.objects.find((o) => o.id === 'n0')!;
  const center = n0.u + 0.2 - Math.sqrt(1.5) * n0.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: center,
    centerV: center,
    zoom: 8192,
  });
  const selector = createSelector(remote.index, remote.binding.snapshot.model);
  const prices = {
    cost: (_region: number, level: number) => (level === COARSE ? 50 : 2),
  };
  const noFocus = { id: null, revision: 0 };
  const rootFocus = { id: 'R', revision: 1 };
  // Open cleanly on generous budget so previous.openOrder[0] === 1.
  const opened = selector.select(camera, 1000, noFocus, prices);
  expect(opened.level[0]).toBe(COARSE);
  expect(opened.openOrder[0]).toBeGreaterThan(0);

  // Refusal on a fresh selector, on an already-open selector, and with root focus
  // must all report 52 (50 + 2% reserve), never 50.
  const freshRefusal = selector.select(camera, 49, noFocus, prices);
  const retainedRefusal = selector.select(camera, 49, noFocus, prices, opened);
  const focusedRefusal = selector.select(camera, 49, rootFocus, prices, opened);
  expect(freshRefusal.requiredInstances).toBe(52);
  expect(retainedRefusal.requiredInstances).toBe(52);
  expect(focusedRefusal.requiredInstances).toBe(52);

  // Fresh retry at 52 succeeds; 51 fails with requiredInstances === 52.
  expect(selector.select(camera, 52, noFocus, prices).level[0]).toBe(COARSE);
  expect(selector.select(camera, 51, noFocus, prices).requiredInstances).toBe(52);

  // In the [5.1, 6) hysteresis band, an already-open refusal must report null because
  // a fresh retry at this zoom cannot reopen the root without refitting.
  const hystCamera = createViewportCamera({
    mode: 'isometric',
    widthCss: 1,
    heightCss: 1,
    centerU: center,
    centerV: center,
    zoom: 5.5 / Math.sqrt(1.25),
  });
  expect(hystCamera.cellPitchCss(2)).toBeGreaterThan(5.1);
  expect(hystCamera.cellPitchCss(2)).toBeLessThan(6);
  const hystRefusal = selector.select(hystCamera, 49, noFocus, prices, opened);
  expect(hystRefusal.active).toEqual([]);
  expect(hystRefusal.requiredInstances).toBeNull();
});

function packets(graph: LayoutGraph) {
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version, layout }, (ref, buffer) => {
    buffers.set(ref.partId, buffer);
  });
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const parts = new Map<number, PyramidPart>([[ref.partId, root]]);
  for (const packet of parts.values()) {
    for (const entry of packet.children) {
      const id = entry.ref.partId;
      parts.set(id, openPyramidPart(buffers.get(id)!, { kind: 'child', entry }, limits));
    }
  }
  return { root, parts };
}

it('replays a deep path once for the first visible roof, then rechecks its queued sibling', () => {
  const chain = Array.from({ length: 30 }, (_, i) => ({
    id: 'c' + i,
    parentId: i ? 'c' + (i - 1) : null,
  }));
  const parentId = chain.at(-1)!.id;
  const { root, parts } = packets({
    containers: [...chain, { id: 'A', parentId }, { id: 'B', parentId }],
    nodes: [2800, 2300, 2801, 2300].map((heightEnvelope, i) => ({
      id: 'n' + i,
      containerId: i === 3 ? 'B' : 'A',
      heightEnvelope,
      attributes: { metric: 0 },
    })),
    landmarks: [],
    edges: [],
  });
  const base = preparePyramidScene(root, world, 'mounted', { maxInstances: 32_000 });
  const { snapshot } = base.stage(parts);
  const roof = snapshot.objects.find((o) => o.id === 'n0')!;
  const offset = 0.2 - Math.sqrt(1.5) * roof.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 8,
    centerU: roof.u + offset,
    centerV: roof.v + offset,
    zoom: 32,
  });
  let climbs = 0;
  let outlines = 0;
  const regions = snapshot.model.regions.map((region) => ({
    ...region,
    get parent() {
      climbs++;
      return region.parent;
    },
  }));
  const selector = createSelector(buildPyramidTargetIndex(snapshot), {
    ...snapshot.model,
    regions,
  });
  const focus = { id: roof.id, revision: 1 };
  const prices = {
    cost: () => 1,
    focusCost() {
      outlines++;
      return { cost: 1, reserve: 0 };
    },
  };
  // Every summary misses the viewport. A needs the entire path, B's
  // summary and one focus outline. A fresh retry also needs one spare row.
  const count = chain.length + 2;
  const refused = selector.select(camera, count, focus, prices);
  expect(refused.active).toEqual([]);
  expect(refused.requiredInstances).toBe(count + 2);
  expect(outlines).toBe(2);
  // Opening A makes B's pending offer viable even though B has no visible roof.
  const shown = selector.select(camera, count + 1, focus, prices, refused);
  expect([...shown.level.slice(-2)]).toEqual([COARSE, COARSE]);
  expect(shown.cost).toBe(count + 1);
  expect(climbs).toBeLessThanOrEqual(2 * count);
  expect(outlines).toBe(5);
});

it('checks each summary and exact row at most once while opening siblings above ground', () => {
  const graph = broad(32);
  const { root, parts } = packets({
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      heightEnvelope: node.id === 'c31-0' ? 1000 : 1500,
      attributes: { metric: Number(node.id === 'c31-0') },
    })),
  });
  const base = preparePyramidScene(root, world, 'mounted', { maxInstances: 32_000 });
  const { snapshot } = base.stage(parts);
  let checks = 0;
  const index = buildPyramidTargetIndex({
    ...snapshot,
    get silhouettes() {
      checks++;
      return snapshot.silhouettes;
    },
  });
  // Only one rendered roof reaches the camera, despite every envelope intersecting.
  const roof = snapshot.objects.find((o) => o.id === 'c31-0')!;
  const offset = 0.2 - Math.sqrt(1.5) * roof.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 1280,
    heightCss: 720,
    centerU: roof.u + offset,
    centerV: roof.v + offset,
    zoom: 6.1,
  });
  const selector = createSelector(index, snapshot.model);
  const frame = selector.select(camera, 1000, { id: null, revision: 0 }, { cost: () => 1 });
  expect(frame.level.filter((level) => level === COARSE)).toHaveLength(graph.nodes.length);
  expect(checks).toBeGreaterThan(0);
  expect(checks).toBeLessThanOrEqual(frame.visited + graph.nodes.length);
});

it.each(['plan', 'isometric'] as const)(
  'draws a complete %s cut from packet-local pages regardless of delivery order',
  (mode) => {
    const graph = summaryGraph();
    const { root, parts } = packets(graph);
    const { placements } = layoutGraph(graph, layout).scene;
    function project(resident: ReadonlyMap<number, PyramidPart>) {
      const binding = preparePyramidScene(root, world, 'mounted', { maxInstances: 32_000 });
      const remote = drawPrepared(binding.stage(resident));
      const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
      camera.fitBounds(remote.binding.bounds, { durationMs: 0 });
      const shown = remote.replay(camera, 2)();
      const support = remote.decode(camera, shown);
      expect(shown.view.visibleInstances).toBe(placements.length);
      expect(shown.view.targets.slots).toHaveLength(placements.length + graph.containers.length);
      expect(remote.binding.lod.ground.flat()).toHaveLength(graph.containers.length);
      for (const { entityId, u, v } of placements) {
        expect(support.get(u, v)).toEqual({ objects: 1, blocks: 0 });
        const { snapshot } = remote.binding;
        const rank = snapshot.ranks.get(entityId)!;
        const address = snapshot.addressAt(rank)!;
        expect(address.source).toBe('object');
        expect(parts.get(address.partId)!.objects[address.row]!.id).toBe(entityId);
      }
      return shown.ids;
    }
    expect(project(new Map([...parts].reverse()))).toEqual(project(parts));
  },
);

it('stages additions, rolls back and evicts a subtree without re-registering a moved sibling', () => {
  const graph = summaryGraph();
  const { root, parts } = packets({
    ...graph,
    containers: [...graph.containers, { id: 'B1', parentId: 'B' }],
    nodes: graph.nodes.map((node) =>
      node.containerId === 'B' ? { ...node, containerId: 'B1' } : node,
    ),
  });
  const a = parts.get(root.children[0]!.ref.partId)!;
  const b = parts.get(root.children[1]!.ref.partId)!;
  const firstLeaf = b.children[0]!.ref.partId;
  const small = new Map(parts);
  for (const packet of [a, ...a.children]) {
    small.delete(packet.ref.partId);
  }
  const pages = new Map<string, ChunkData>();
  const backend = {
    installSceneChunk(id: string, chunk: ChunkData) {
      expect(pages.has(id)).toBe(false);
      pages.set(id, chunk);
    },
    setChunk(id: string, value: null) {
      expect(value).toBeNull();
      expect(pages.delete(id)).toBe(true);
    },
  };
  const renderer = backend as unknown as RenderBackend;
  const base = preparePyramidScene(root, world, 'mounted', { maxInstances: 32_000 });
  base.install(backend);
  const neighbor = base.stage(small);
  neighbor.install(backend);
  neighbor.commit(renderer);
  expect(pages.size).toBe(0);
  const bIndex = neighbor.snapshot.regionByPart.get(firstLeaf)!;
  const terminal = neighbor.lod.detail[bIndex]![0]!;
  neighbor.lod.deferred!.ensure([terminal.plan], () => true);
  const before = new Map(pages);
  expect(before.size).toBe(1);

  const rejected = neighbor.stage(parts);
  rejected.install(backend);
  expect(pages).toEqual(before);
  const aIndex = rejected.snapshot.regionByPart.get(a.children[0]!.ref.partId)!;
  const add = rejected.lod.detail[aIndex]![0]!;
  rejected.lod.deferred!.ensure([add.plan, add.coarse], () => pages.size === before.size);
  expect(pages.size).toBeGreaterThan(before.size);
  expect(pages.has(add.coarse)).toBe(false);
  rejected.rollback(renderer);
  expect(pages).toEqual(before);
  expect(rejected.lod.deferred!.price(add.coarse, undefined)).toBeUndefined();

  const full = neighbor.stage(parts);
  full.install(backend);
  full.lod.deferred!.ensure([add.plan, terminal.plan], () => true);
  expect(pages.has(add.plan)).toBe(true);
  full.commit(renderer);
  const moved = full.snapshot.regionByPart.get(firstLeaf)!;
  expect(moved).not.toBe(bIndex);
  expect(full.lod.detail[moved]![0]).toBe(terminal);
  const { snapshot } = full;
  const id = a.summary.peak!.id;
  const hiddenId = parts.get(a.children[0]!.ref.partId)!.objects.find((row) => row.id !== id)!.id;
  const peak = snapshot.ranks.get(id)!;
  const hidden = snapshot.ranks.get(hiddenId)!;
  expect(snapshot.addressAt(peak)?.source).toBe('object');
  for (const packet of [...a.children, a]) {
    full.evict(packet.ref.partId, renderer);
  }
  expect(pages.size).toBe(before.size);
  expect(full.lod.deferred!.price(add.coarse, undefined)).toBeUndefined();
  for (const [id, chunk] of before) {
    expect(pages.get(id)).toBe(chunk);
  }
  expect(snapshot.addressAt(hidden)).toBeUndefined();
  expect(snapshot.addressAt(peak)).toMatchObject({ partId: root.ref.partId, source: 'peak' });
  expect(snapshot.parts.size).toBe(small.size);
  const retained = full.stage(small);
  retained.install(backend);
  retained.commit(renderer);
  expect(retained.lod.detail[bIndex]![0]).toBe(terminal);
  expect(retained.snapshot.ranks.has(hiddenId)).toBe(false);
  retained.release(renderer);
  expect(pages.size).toBe(0);
});

it('rejects a mismatched physical height before attaching a terminal to a working parent', () => {
  const { root, parts } = packets(summaryGraph());
  const pack = structuredClone(Prisms);
  // All delivered peaks are tall. Only an exact short row uses this stage.
  const short = pack.assemblies[0]!.variants[0]!.stages[0]!.boxes.at(-1)!;
  Object.assign(short, { max: [short.max[0], short.max[1], 0.39] });
  const scene = preparePyramidScene(root, compileWorldPack(pack), 'new', { maxInstances: 32_000 });
  const b = [...parts.values()].find((part) => part.summary.id === 'B')!;
  expect(() => scene.validate(b)).toThrow('Pyramid assembly height mismatch');
  expect(scene.snapshot.parts.size).toBe(1);
  expect(scene.snapshot.ranks.has('n21')).toBe(false);
  const a = [...parts.values()].find((part) => part.summary.id === 'A')!;
  scene.validate(a);
  const resident = new Map([
    [root.ref.partId, root],
    [a.ref.partId, a],
  ]);
  expect(scene.stage(resident).snapshot.ranks.has('n9')).toBe(true);
});

it('retains exact CPU columns and addresses when inserting an earlier terminal', () => {
  const { root, parts } = packets({
    ...flat(512),
    landmarks: [{ id: 'm', kind: 'marker', containerId: 'R' }],
  });
  const firstLeaf = [...parts.values()].find((part) =>
    part.objects.some((row) => row.id === 'n0'),
  )!;
  const smaller = new Map(parts);
  smaller.delete(firstLeaf.ref.partId);
  const scene = preparePyramidScene(root, world, 'mounted', { maxInstances: 32_000 });
  const partial = scene.stage(smaller);
  const before = partial.snapshot;
  const after = partial.stage(parts).snapshot;
  expect(before.objects.length).toBeLessThan(after.objects.length);
  expect(after.objects).toHaveLength(513);
  expect(after.landmarks[0]!.id).toBe('m');
  let checked = 0;
  for (const [rank, address] of before.addresses.entries()) {
    if (address.source === 'object') {
      const current = after.ranks.get(before.objects[rank]!.id)!;
      expect(after.chunks[current]).toBe(before.chunks[rank]);
      expect(after.addressAt(current)).toBe(address);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(0);
});
