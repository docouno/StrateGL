import { expect, it, vi } from 'vitest';
import {
  buildFlatScene,
  buildSpatialIndex,
  layoutGraph,
  packScene,
  type PlacedScene,
} from '../src/layout.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { orderedPlanChunks } from '../src/runtime/plan-order.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createInteractionController } from '../src/interaction/controller.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createLodFrame } from '../src/runtime/lod-pages.js';
import { summaryTemplates } from '../src/runtime/summary-pages.js';
import { createViewportCamera, type CameraView } from '../src/viewport/camera.js';
import { queryFrustumChunks } from '../src/viewport/frustum.js';
import { ISO_HEIGHT } from '../src/viewport/geometry.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const whole: CameraView = {
  mode: 'plan',
  centerU: 11,
  centerV: 14,
  zoom: 5,
  widthCss: 1280,
  heightCss: 720,
};

function prepare(scene: PlacedScene, lod = false) {
  const snapshot = packScene(scene);
  const binding = prepareScene(
    snapshot,
    world,
    'test',
    undefined,
    lod ? { maxInstances: 1_000_000 } : undefined,
  );
  const pages = new Map<string, RenderChunk>();
  const overlays = new Map<string, RenderOverlay>();
  binding.install({
    installSceneChunk(id, chunk, overlay) {
      pages.set(id, chunk.source);
      if (overlay) {
        overlays.set(id, overlay);
      }
    },
  });
  const writes: string[] = [];
  function patch(id: string, key: string, value: number | boolean) {
    return binding.patch(
      {
        patchInstances(page) {
          writes.push(page);
        },
      },
      id,
      key,
      value,
    );
  }
  const templates = summaryTemplates();
  function frame(camera: CameraView, budget = 1_000_000) {
    const chunks = queryFrustumChunks(binding.index, camera);
    const ids: string[] = [];
    let visible: number;
    if (binding.lod) {
      function instanceCount(id: string) {
        const chunk = pages.get(id)!;
        let count = 0;
        for (const batch of chunk.ground ?? []) {
          count += batch.rectangles.length / 4;
        }
        for (const batch of [...(chunk.polylines ?? []), ...(overlays.get(id)?.polylines ?? [])]) {
          count += batch.segments.length / 15;
        }
        for (const batch of chunk.volumes ?? []) {
          for (let i = 3; i < batch.geometry.length; i += 6) {
            count += Number(batch.geometry[i]! > 0);
          }
        }
        return count;
      }
      const highlights = createHighlights(
        { setChunk() {}, setOverlay() {} },
        snapshot,
        world,
        'test',
        {},
        true,
      );
      const lod = createLodFrame(
        { ...binding.lod, budget },
        buildTargetIndex(snapshot),
        { instanceCount, state: 'ready', contextLost: false },
        {
          camera,
          widthPx: camera.widthCss,
          heightPx: camera.heightCss,
          background: [0, 0, 0, 1],
          chunks: ids,
        },
        createViewportCamera(camera),
        highlights,
        { intent: { id: null, revision: 0 }, focusOrigin: null, selected: new Set<string>() },
      );
      const view = lod.prepare(0, 0, true);
      visible = view.visibleInstances;
      expect(lod.append(view, ids)).toBeLessThanOrEqual(budget);
    } else {
      visible = binding.countVisible(camera, chunks, 0);
      ids.length = binding.append(chunks, camera.mode, 'full', ids);
    }
    expect(new Set(ids).size).toBe(ids.length);
    const decor = ids.flatMap((id) => overlays.get(id)?.polylines ?? []);
    const ground = ids.reduce(
      (n, id) => n + (pages.get(id)!.ground?.[0]?.rectangles.length ?? 0) / 4,
      0,
    );
    const volumes = ids.flatMap((id) => {
      const { originU, originV, volumes } = pages.get(id)!;
      const rows = [];
      for (const { geometry, attributes, template } of volumes ?? []) {
        const copies =
          (templates.get(template)?.indices.length ?? 0) / (camera.mode === 'plan' ? 6 : 36) || 1;
        for (let i = 0; i < geometry.length; i += 6) {
          if (geometry[i + 3]) {
            for (let j = 0; j < copies; j++) {
              rows.push({
                id,
                u: originU + geometry[i]! + 2 * j,
                v: originV + geometry[i + 1]!,
                height: geometry[i + 5]!,
                color: Array.from(attributes.slice((i / 6) * 4, (i / 6) * 4 + 3)),
              });
            }
          }
        }
      }
      return rows;
    });
    return { visible, chunks, volumes, decor, ground };
  }
  return { binding, snapshot, pages, writes, patch, frame };
}

it('partitions ground, decor and exact pages even when both branches occupy the same chunk', () => {
  const { scene } = layoutGraph(summaryGraph());
  const { snapshot, frame } = prepare({ ...scene, origin: { u: 0, v: 9 } }, true);
  expect(
    snapshot.chunks.some(
      ({ nodes }) =>
        nodes.entityIndex.some((i) => i < 12) && nodes.entityIndex.some((i) => i >= 12),
    ),
  ).toBe(true);
  const closed = frame({ ...whole, zoom: 0.55 });
  const intermediate = frame({ ...whole, zoom: 1.9 });
  const open = frame({ ...whole, zoom: 11 });
  expect([closed.visible, intermediate.visible, open.visible]).toEqual([2, 3, 36]);
  const hiddenGround = snapshot.chunks.reduce(
    (count, chunk) => count + chunk.ground.fragmentIndex.filter((i) => i === 2 || i === 3).length,
    0,
  );
  expect(hiddenGround).toBeGreaterThan(0);
  expect(closed.ground).toBe(open.ground - hiddenGround);
  expect(intermediate.ground).toBe(open.ground);
  expect(closed.decor).toEqual([]);
  const outlines = (shown: typeof closed) =>
    shown.decor.reduce((n, p) => n + p.segments.length / (15 * 4), 0);
  expect(outlines(intermediate)).toBe(0);
  expect(outlines(open)).toBe(36);
  // One plan base under each peak. The exact pages take the equal-depth tie.
  expect(closed.volumes).toHaveLength(38);
  const support = (rows: typeof closed.volumes) => rows.map(({ u, v }) => [u, v].join(',')).sort();
  expect(support(closed.volumes.slice(2))).toEqual(support(open.volumes));
  for (const peak of closed.volumes.slice(0, 2)) {
    const base = closed.volumes.slice(2).find((row) => row.u === peak.u && row.v === peak.v)!;
    expect(base.color).not.toEqual(peak.color);
  }
  const iso = frame({ ...whole, mode: 'isometric', zoom: 1 });
  expect(support(iso.volumes)).toEqual(support(open.volumes));
  expect(
    iso.volumes
      .slice(0, 2)
      .map((row) => row.height)
      .sort(),
  ).toEqual([expect.closeTo(2.985), expect.closeTo(3.98)]);
  expect(frame({ ...whole, zoom: 0.55 })).toEqual(closed);
});

it('patches just the changed groups and peak and keeps the neighboring pages and indexes resident', () => {
  const { scene } = layoutGraph(summaryGraph());
  const { binding, snapshot, pages, writes, patch, frame } = prepare(
    { ...scene, origin: { u: 0, v: 9 } },
    true,
  );
  const overview = binding.overview!;
  const detail = binding.index;
  const index = overview.index;
  const detailBuffer = detail.buffer;
  const overviewBuffer = index.boxes.buffer;
  const detailBytes = new Uint8Array(detailBuffer).slice();
  const overviewBytes = new Uint8Array(overviewBuffer).slice();
  const before = frame({ ...whole, zoom: 0.55 });
  const b = overview.model.regions.findIndex((region) => region.id === 'B');
  const a = overview.model.regions.findIndex((region) => region.id === 'A');
  const neighbor = overview.model.regions[b]!;
  const clone = structuredClone(neighbor);
  function verifyPatch(metric: number) {
    expect(binding.index).toBe(detail);
    expect(detail.buffer).toBe(detailBuffer);
    expect(new Uint8Array(detail.buffer)).toEqual(detailBytes);
    expect(binding.overview).toBe(overview);
    expect(overview.index).toBe(index);
    for (const section of [index.boxes, index.indices, index.levels, index.refs]) {
      expect(section.buffer).toBe(overviewBuffer);
    }
    expect(new Uint8Array(overviewBuffer)).toEqual(overviewBytes);
    expect(overview.model.regions[b]).toBe(neighbor);
    expect(neighbor).toEqual(clone);
    expect(snapshot.nodes[0]!.attributes['metric']).toBe(metric);

    // The fixture uses only the first and last Prisms stages. Measure from
    // source placements without reading the resolved recipes or cached totals.
    const source = scene.placements.map(({ entityId: id, u, v, heightEnvelope }) => {
      const tall = id === 'n0' ? metric === 1 : id === 'n9' || id === 'n12';
      return { id, u, v, height: heightEnvelope * Math.fround(tall ? 0.995 : 0.36) };
    });
    const sum = (rows: typeof source) => rows.reduce((total, row) => total + row.height, 0);
    const inside = (u: number, v: number, spanU: number, spanV: number) =>
      source.filter((p) => p.u >= u && p.u < u + spanU && p.v >= v && p.v < v + spanV);
    for (const [i, fragment] of scene.fragments.entries()) {
      const { u, v, spanU, spanV } = fragment;
      const rows = inside(u, v, spanU, spanV);
      const total = overview.model.regions[overview.model.regionByFragment[i]!]!;
      const highest = Math.max(...rows.map((p) => p.height));
      const winner = rows
        .filter((p) => p.height === highest)
        .map((p) => p.id)
        .sort()[0]!;
      expect(total.count).toBe(rows.length);
      expect(total.occupiedArea).toBe(rows.length);
      expect(total.density).toBeCloseTo(rows.length / (spanU * spanV), 6);
      expect(total.heightSum).toBeCloseTo(sum(rows), 6);
      expect(total.meanHeight).toBeCloseTo(sum(rows) / rows.length, 6);
      expect(total.peak?.id).toBe(winner);
      expect(total.peak?.height).toBeCloseTo(highest, 6);
    }
    const region = overview.model.regions[a]!;
    const leader = metric === 1 ? 'n0' : 'n9';
    expect(region.peak?.id).toBe(leader);
    expect(region.cells).toHaveLength(2);
    for (const cell of region.cells) {
      const u = region.fragment.u + cell.u;
      const v = region.fragment.v + cell.v;
      const group = inside(u, v, cell.spanU, cell.spanV);
      const rest = group.filter((p) => p.id !== leader);
      expect(cell.count).toBe(group.length);
      expect(cell.occupiedArea).toBe(group.length);
      expect(cell.density).toBeCloseTo(group.length / (cell.spanU * cell.spanV), 6);
      expect(cell.heightSum).toBeCloseTo(sum(group), 6);
      expect(cell.meanHeight).toBeCloseTo(sum(group) / group.length, 6);
      expect(cell.blockCount).toBe(rest.length);
      expect(cell.blockHeight).toBeCloseTo(rest.length ? sum(rest) / rest.length : 0, 6);
    }
  }
  const neighborPages = new Set(
    [...before.volumes, ...frame({ ...whole, zoom: 11 }).volumes]
      .filter((row) => row.v < 14)
      .map((row) => row.id),
  );
  const saved = structuredClone(pages);
  const revisions = snapshot.chunks.map((c) => c.attributeRevision);
  const change = patch('n0', 'metric', 0);
  expect(change.changes).toContainEqual({ regionIndex: a, leaderChange: ['n0', 'n9'] });
  expect(change.patch).toMatchObject({ geometryRevision: 0, attributeRevision: 1 });
  verifyPatch(0);
  expect(snapshot.chunks.map((c) => c.attributeRevision)).toEqual(
    revisions.map((revision, i) => revision + Number(i === change.patch!.chunk)),
  );
  expect(writes.length).toBeGreaterThan(0);
  for (const page of writes) {
    expect(neighborPages.has(page)).toBe(false);
  }
  for (const [id, page] of pages) {
    if (!writes.includes(id)) {
      expect(page).toEqual(saved.get(id));
    }
  }
  const changed = frame({ ...whole, zoom: 0.55 });
  const expected = scene.placements.find((row) => row.entityId === 'n9')!;
  expect(changed.volumes.slice(0, 2)).toContainEqual(
    expect.objectContaining({ u: expected.u, v: expected.v }),
  );
  writes.length = 0;
  expect(patch('n0', 'metric', 0).patch).toBe(null);
  expect(() => patch('n0', 'metric', NaN)).toThrow();
  expect(() => patch('unknown', 'metric', 0)).toThrow();
  expect(writes).toEqual([]);
  expect(frame({ ...whole, zoom: 0.55 })).toEqual(changed);
  expect(patch('n0', 'metric', 1).changes).toContainEqual({
    regionIndex: a,
    leaderChange: ['n9', 'n0'],
  });
  verifyPatch(1);
  expect(frame({ ...whole, zoom: 0.55 })).toEqual(before);
  const stable = overview.model.regions[a]!.cells.slice();
  expect(patch('n0', 'lit', true)).toMatchObject({
    visualChanged: true,
    changes: [],
    reshaped: [],
  });
  stable.forEach((cell, i) => expect(overview.model.regions[a]!.cells[i]).toBe(cell));
});

function placed(values: readonly [number, number, number, number][]): PlacedScene {
  return {
    origin: { u: 0, v: 0 },
    containers: [{ id: 'R', parentId: null }],
    fragments: [
      {
        fragmentId: 'p:R',
        logicalContainerId: 'R',
        spatialHostId: 'R',
        role: 'primary',
        u: 10,
        v: 10,
        spanU: 24,
        spanV: 24,
      },
    ],
    nodes: values.map((entry, i) => ({
      id: String(i),
      containerId: 'R',
      footprint: [entry[2], 1],
      attributes: { metric: 1 },
    })),
    placements: values.map(([u, v, , heightEnvelope], i) => ({
      entityId: String(i),
      fragmentId: 'p:R',
      u,
      v,
      baseZ: 0,
      heightEnvelope,
    })),
    landmarks: [],
    edges: [],
    corridors: [],
    routes: [],
  };
}

it('draws all contact pages together with one footprint and the highest port bound', () => {
  const high = 1 + 2 ** -30;
  const base = placed([[11, 11, 1, high]]);
  // Repeat the first 512 positions to exercise the shared overlay cache.
  const ports = Array.from({ length: 1025 }, (_, i) => ({
    id: 'p' + i,
    side: 'uMin' as const,
    u: 0,
    v: (i % 512) / 512,
    z: i === 1024 ? 0 : high,
  }));
  const scene = { ...base, nodes: [{ ...base.nodes[0]!, ports }] };
  for (const adaptive of [false, true]) {
    const { frame, binding } = prepare(scene, adaptive);
    if (adaptive) {
      expect(binding.lod!.detail.flat().map(({ bounds }) => bounds.maxHeightZ)).toEqual([high]);
    }
    for (const mode of ['plan', 'isometric'] as const) {
      const camera = { ...whole, mode, zoom: 30 };
      const full = frame(camera);
      expect(full.visible).toBe(1);
      expect(full.decor.map(({ color }) => color)).toEqual([
        'outline',
        'contact',
        'contact',
        'contact',
      ]);
      expect(full.decor.map(({ segments }) => segments.length / 15)).toEqual([4, 8192, 8192, 16]);
      expect(full.decor.at(-1)!.segments[2]).toBe(0);
      if (adaptive) {
        const tight = frame(camera, ports.length * 16);
        expect(tight.visible).toBe(1);
        expect(tight.decor).toEqual([]);
      }
    }
  }
});

it('keeps depth local to each volume page while allowing a taller peak after a patch', () => {
  const scene = placed(
    Array.from({ length: 65 }, (_, i) => [1 + (i % 9), 1 + Math.floor(i / 9), 1, i === 64 ? 4 : 3]),
  );
  const { binding, pages, patch } = prepare(
    {
      ...scene,
      fragments: [
        {
          ...scene.fragments[0]!,
          u: 0,
          v: 0,
          ports: [{ id: 'high', side: 'uMin', u: 0, v: 1, z: 2 ** 30 }],
        },
      ],
      nodes: scene.nodes.map((node, i) =>
        i === 64 ? { ...node, attributes: { metric: 0 } } : node,
      ),
    },
    true,
  );
  const { detail, summary } = binding.lod!;
  const root = summary.overview.model.regions[0]!;
  expect(root.bounds.maxHeightZ).toBe(2 ** 30);
  const top = (id: string) => pages.get(id)!.volumes![0]!.bounds!.maxHeightZ;
  expect(detail[0]!.map((page) => top(page.plan))).toEqual([0, 0]);
  for (const level of ['coarse', 'full'] as const) {
    expect(detail[0]!.map((page) => top(page[level]))).toEqual([
      expect.closeTo(3),
      expect.closeTo(4),
    ]);
  }
  expect(top(summary.peakPage(0, 'isometric'))).toBeCloseTo(4);
  expect(top(summary.blocks[0]![0]!.isometric)).toBeCloseTo(4);
  expect(root.peak!.id).toBe('0');
  patch('64', 'metric', 1);
  expect(root.peak!.id).toBe('64');
});

it.each([48, 665])('prices and uploads only the visible perimeter of a %i-unit field', (size) => {
  const scene = placed([]);
  const { snapshot, binding } = prepare(
    {
      ...scene,
      fragments: [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: size, spanV: size }],
    },
    true,
  );
  expect(snapshot.chunks).toHaveLength(size === 48 ? 9 : 1764);
  const camera = createViewportCamera({
    ...whole,
    widthCss: 4,
    heightCss: 4,
    centerU: 24,
    centerV: 24,
    zoom: 1,
  });
  const reads = vi.spyOn(camera, 'centerU', 'get');
  const controller = createInteractionController({ snapshot });
  const costs = new Map<string, number>();
  let uploads = 0;
  const highlights = createHighlights(
    {
      setChunk() {},
      setOverlay(id, overlay) {
        uploads++;
        costs.set(id, overlay!.polylines[0]!.segments.length / 15);
      },
    },
    snapshot,
    world,
    'highlight',
    {},
    true,
  );
  controller.setFocus('R');
  highlights.sync(controller.getHighlights());
  // Isolate the mandatory contour from the field's own draw price.
  const lod = createLodFrame(
    binding.lod!,
    buildTargetIndex(snapshot),
    { instanceCount: (id) => costs.get(id) ?? 0, state: 'ready', contextLost: false },
    { camera, widthPx: 4, heightPx: 4, background: [0, 0, 0, 1], chunks: [] },
    camera,
    highlights,
    { intent: { id: 'R', revision: 1 }, focusOrigin: 'R', selected: new Set<string>() },
  );
  function show(center: number, margin = 0) {
    camera.flyTo({ centerU: center, centerV: center, zoom: 1 }, 0);
    reads.mockClear();
    const count = lod.append(lod.prepare(margin, 0, true), []);
    expect(count).toBe(lod.selection.cost);
    expect(reads.mock.calls.length).toBeLessThan(128);
    return count;
  }
  expect(show(24)).toBe(0);
  expect(uploads).toBe(0);
  expect(show(8)).toBe(2);
  expect(uploads).toBe(1);
  expect(show(24)).toBe(0);
  // A closed margin of six touches all nine nearby chunks.
  expect(show(24, 6)).toBe(size === 48 ? 12 : 6);
  expect(uploads).toBe(size === 48 ? 8 : 5);
  uploads = 0;
  expect(show(8)).toBe(2);
  expect(uploads).toBe(0);
});

function pricing(scene: PlacedScene) {
  const { snapshot, binding } = prepare(scene, true);
  const pages = binding.lod!;
  const camera = createViewportCamera({ ...whole, mode: 'isometric', zoom: 24 });
  const highlights = createHighlights(
    { setChunk() {}, setOverlay() {} },
    snapshot,
    world,
    'highlight',
    {},
    true,
  );
  const price = vi.spyOn(highlights, 'objectCost');
  const index = buildTargetIndex(snapshot);
  function choose(
    budget: number,
    instanceCount: (id: string) => number,
    selected: string[],
    focusOrigin: string | null,
    intent = focusOrigin,
  ) {
    const interaction = {
      intent: { id: intent, revision: 1 },
      focusOrigin,
      selected: new Set(selected),
    };
    const frame = createLodFrame(
      { ...pages, budget },
      index,
      { instanceCount, state: 'ready', contextLost: false },
      { camera, widthPx: 1280, heightPx: 720, background: [0, 0, 0, 1], chunks: [] },
      camera,
      highlights,
      interaction,
    );
    const view = frame.prepare(0, 0, true);
    return { frame, view, selection: frame.selection, interaction };
  }
  function warm(id: string) {
    const cost = highlights.objectCost(id, 'full', camera.mode, index);
    price.mockClear();
    return cost;
  }
  return { pages, price, choose, camera, warm };
}

it.each([
  ['selected', false],
  ['focused', false],
  ['selected', true],
  ['focused', true],
] as const)('skips an unaffordable %s Full contour (nested: %s)', (role, nested) => {
  const scene = nested
    ? layoutGraph({
        containers: [
          { id: 'R', parentId: null },
          { id: 'S', parentId: 'R' },
        ],
        nodes: [{ id: '0', containerId: 'S' }],
        landmarks: [],
        edges: [],
      }).scene
    : placed([[11, 11, 1, 1]]);
  const { pages, price, choose } = pricing(scene);
  const root = pages.summary.overview.model.root;
  const full = pages.detail.flat()[0]!.full;
  const ground = pages.ground[root]![0]!.id;
  function instanceCount(id: string) {
    if (id === full) {
      return nested ? 52 : 256;
    }
    return id === ground ? 16 : 1;
  }
  const { view, selection } = choose(
    64,
    instanceCount,
    role === 'selected' ? ['0'] : [],
    role === 'focused' ? '0' : null,
    '0',
  );
  expect(view.detailAt(0)).toBe('coarse');
  expect(selection.deferredExpansions).toBe(1);
  expect(price.mock.calls.map(([, detail]) => detail)).toContain('coarse');
  expect(price.mock.calls.map(([, detail]) => detail)).not.toContain('full');
});

it('keeps the minimum reserve before pricing a new Full contour', () => {
  const { pages, price, choose } = pricing(placed([[11, 11, 1, 1]]));
  const full = pages.detail.flat()[0]!.full;
  // The visible pages leave one row. Growth needs two in reserve.
  const { view } = choose(64, (id) => (id === full ? 63 : 0), ['0'], null);
  expect(view.detailAt(0)).toBe('coarse');
  expect(price.mock.calls.map(([, detail]) => detail)).not.toContain('full');
});

function neighboringPrices() {
  const { scene } = layoutGraph({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: [
      { id: 'a0', containerId: 'A' },
      { id: 'a1', containerId: 'A' },
      { id: 'b0', containerId: 'B' },
    ],
    landmarks: [],
    edges: [],
  });
  return pricing(scene);
}

it.each(['pages', 'selection', 'focus', 'exact fit'])(
  'checks the whole retained cut before tracing Full outlines with %s',
  (scenario) => {
    const { pages, price, choose, camera, warm } = neighboringPrices();
    const full = new Set(pages.detail.flat().map((page) => page.full));
    const outline = warm('b0');
    const budget = 40 + outline - Number(scenario !== 'exact fit');
    const { frame, selection, interaction, view } = choose(
      budget,
      (id) => (full.has(id) ? 20 : 0),
      [],
      null,
    );
    expect(view.detail).toBe('full');
    frame.commit();
    interaction.selected.add('a0');
    if (scenario === 'pages') {
      interaction.selected.add('a1');
    } else if (scenario === 'selection') {
      interaction.selected.add('b0');
    } else if (scenario === 'focus') {
      interaction.focusOrigin = 'b0';
    }
    // At this pitch only the previous side can propose Full.
    camera.flyTo({ centerU: 11, centerV: 14, zoom: 12 }, 0);
    const next = frame.prepare(0, 1, false, selection);
    frame.commit();
    expect(next.detail).toBe(scenario === 'exact fit' ? 'full' : 'coarse');
    expect(frame.transitioning).toBe(scenario === 'exact fit');
    const traces = price.mock.calls.filter(([, detail]) => detail === 'full');
    expect(traces).toHaveLength(scenario === 'selection' || scenario === 'focus' ? 0 : 1);
  },
);

it.each(['A', 'B'])('stops pricing both retained cuts when %s exceeds the budget', (expensive) => {
  const { pages, price, choose, camera } = neighboringPrices();
  const { regions } = pages.summary.overview.model;
  const full = new Map(
    pages.detail.flatMap((rows, i) => rows.map(({ full }) => [full, regions[i]!.id] as const)),
  );
  let increased = false;
  function count(id: string) {
    if (increased && full.get(id) === expensive) {
      return 101;
    }
    return full.has(id) ? 60 : 0;
  }
  const { frame, interaction, view } = choose(100, count, [], null, 'a0');
  expect(view.detailAt(0)).toBe('full');
  expect(view.detailAt(2)).toBe('coarse');
  frame.commit();
  interaction.intent = { id: 'b0', revision: 2 };
  for (const now of [1, 61]) {
    frame.prepare(0, now, false, frame.selection);
    frame.commit();
  }
  expect(frame.blend?.weightB).toBeGreaterThan(0);
  // A third destination arrives while one side shows A and the other B in Full.
  increased = true;
  interaction.selected.add('a0');
  interaction.selected.add('b0');
  camera.flyTo({ centerU: 11, centerV: 14, zoom: 12 }, 0);
  const next = frame.prepare(0, 62, false, frame.selection);
  expect(next.detail).toBe('coarse');
  expect(frame.blend).toBeUndefined();
  expect(price.mock.calls.filter(([, level]) => level === 'full')).toHaveLength(0);
});

it.each(['selection', 'focus'])('skips the unused Full band for an incoming %s', (role) => {
  const { price, choose, camera } = pricing(
    placed([
      [11, 11, 1, 1],
      [17, 11, 1, 1],
    ]),
  );
  const { frame, interaction, selection, view } = choose(64, () => 1, [], null);
  expect(view.detail).toBe('full');
  frame.commit();
  // The target enters the band four CSS pixels outside the viewport.
  camera.flyTo({ centerU: 24.5625, centerV: 3.4375, zoom: 64 }, 0);
  if (role === 'selection') {
    interaction.selected.add('0');
  } else {
    interaction.focusOrigin = '0';
  }
  const next = frame.prepare(0, 1, true, selection);
  expect(next.detailAt(0)).toBeUndefined();
  expect(next.detailAt(1)).toBe('full');
  expect(price.mock.calls.filter(([, level]) => level === 'full')).toHaveLength(0);
});

it.each([3, 4])('stops pricing %i selected outlines once Full cannot fit', (count) => {
  const { price, choose } = pricing(
    placed([
      [11, 11, 1, 1],
      [13, 11, 1, 1],
      [15, 11, 1, 1],
      [17, 11, 1, 1],
    ]),
  );
  price.mockImplementation((_, level) => (level === 'full' ? 100 : 6));
  const { view } = choose(64, () => 1, ['0', '1', '2', '3'].slice(0, count), null);
  expect(view.detailAt(0)).toBe('coarse');
  expect(price.mock.calls.filter(([, detail]) => detail === 'full')).toHaveLength(1);
});

it.each([4, 5])('bounds work just outside the viewport with %i selected targets', (count) => {
  const { price, choose, camera } = pricing(
    placed([
      [11, 11, 1, 1],
      [13, 13, 1, 1],
      [15, 15, 1, 1],
      [17, 17, 1, 1],
      [19, 11, 1, 1],
    ]),
  );
  // The right edge of each diagonal footprint is four pixels left of the viewport.
  camera.flyTo({ centerU: 24.5625, centerV: 3.4375, zoom: 64 }, 0);
  price.mockImplementation((_, level) => (level === 'full' ? 100 : 6));
  const selected = ['0', '1', '2', '3', 'R'].slice(0, count);
  const { view } = choose(64, () => 1, selected, null);
  expect(view.detailAt(4)).toBe('coarse');
  expect(price.mock.calls.filter(([, detail]) => detail === 'full')).toHaveLength(1);
  price.mockClear();
  const wide = choose(500, () => 1, selected, null);
  expect(wide.view.detailAt(4)).toBe('full');
  expect(price.mock.calls.filter(([, detail]) => detail === 'full')).toHaveLength(4);
});

it.each([
  ['selected', ['0', '2'], null],
  ['rows', ['0', '1', '2'], null],
  ['focus', ['0'], '2'],
] as const)('charges a known Full outline from %s before tracing another', (_, ids, focus) => {
  const { pages, price, choose, warm } = pricing(
    placed([
      [11, 11, 1, 1],
      [13, 11, 1, 1],
      [15, 11, 1, 1],
    ]),
  );
  const full = pages.detail.flat()[0]!.full;
  const known = warm('2');
  const count = (id: string) => (id === full ? 65 - known : 0);
  const { view } = choose(64, count, [...ids], focus);
  expect(view.detailAt(0)).toBe('coarse');
  expect(price.mock.calls.filter(([id, detail]) => detail === 'full' && id !== '2')).toEqual([]);
  expect(choose(100, count, [...ids], focus).view.detailAt(0)).toBe('full');
});

it.each([true, false])(
  'prices visible Full outlines before the band (outside first: %s)',
  (outsideFirst) => {
    const { pages, price, choose, camera } = pricing(
      placed([
        [11, 11, 1, 1],
        [13, 13, 1, 1],
        [15, 15, 1, 1],
        [17, 11, 1, 1],
        [19, 11, 1, 1],
      ]),
    );
    camera.flyTo({ centerU: 24.5625, centerV: 3.4375, zoom: 64 }, 0);
    const full = pages.detail.flat()[0]!.full;
    const count = (id: string) => (id === full ? 52 : 0);
    const selected = ['0', '1', '2', '3'];
    const { view } = choose(64, count, outsideFirst ? selected : selected.reverse(), null);
    expect(view.detailAt(3)).toBe('coarse');
    const traced = price.mock.calls.filter(([id, detail]) => detail === 'full' && id !== '3');
    expect(traced).toHaveLength(1);
    expect(choose(100, count, selected, null).view.detailAt(3)).toBe('full');
  },
);

it.each(['known band', 'new focus'])(
  'checks the %s before tracing other Full outlines',
  (scenario) => {
    const { pages, price, choose, camera, warm } = pricing(
      placed([
        [11, 11, 1, 1],
        [13, 13, 1, 1],
        [15, 15, 1, 1],
        [17, 11, 1, 1],
      ]),
    );
    camera.flyTo({ centerU: 24.5625, centerV: 3.4375, zoom: 64 }, 0);
    const full = pages.detail.flat()[0]!.full;
    const count = (id: string) => (id === full ? 61 : 0);
    const selected = ['0', '1', '2'];
    const focus = scenario === 'new focus' ? '3' : null;
    if (!focus) {
      warm('0');
      selected.push('3');
    }
    const { view } = choose(64, count, selected, focus);
    expect(view.detailAt(3)).toBe('coarse');
    const traced = price.mock.calls.filter(
      ([id, detail]) => detail === 'full' && id !== (focus ?? '0'),
    );
    expect(traced).toEqual([]);
    expect(choose(128, count, selected, focus).view.detailAt(3)).toBe('full');
  },
);

it('reserves the return of a focused object in a neighboring branch', () => {
  const { scene } = layoutGraph({
    containers: [
      { id: 'root', parentId: null },
      { id: 'other', parentId: 'root' },
      { id: 'sub', parentId: 'root' },
    ],
    nodes: [
      { id: 'peak', containerId: 'sub' },
      { id: 'peer', containerId: 'other' },
      { id: 'peer2', containerId: 'other' },
    ],
    landmarks: [],
    edges: [],
  });
  const { pages, price, choose, camera } = pricing(scene);
  camera.resize(640, 420);
  camera.flyTo({ centerU: 4, centerV: 4, zoom: 40 }, 0);
  price.mockImplementation((_, level) => (level === 'full' ? 80 : 6));
  const sub = pages.summary.overview.model.regions.findIndex((region) => region.id === 'sub');
  const full = pages.detail[sub]![0]!.full;
  const { frame, selection } = choose(110, (id) => (id === full ? 60 : 1), ['peak'], 'peer');
  frame.commit();
  price.mockClear();
  // The retained branch now needs the focus outline only in the band.
  camera.flyTo({ centerU: 14.7, centerV: 14.7, zoom: 40 }, 0);
  const view = frame.prepare(0, 1, true, selection);
  expect(view.detailAt(0)).toBe('coarse');
  const ids = price.mock.calls.filter(([, detail]) => detail === 'full').map(([id]) => id);
  expect(ids).toContain('peer');
  expect(ids).not.toContain('peak');
});

it.each([100, 300])('keeps focus in the neighboring branch at budget %i', (budget) => {
  const { scene } = layoutGraph({
    containers: [
      { id: 'root', parentId: null },
      { id: 'a', parentId: 'root' },
      { id: 'b', parentId: 'root' },
    ],
    nodes: [
      { id: 'peak', containerId: 'a' },
      { id: 'peer', containerId: 'b' },
    ],
    landmarks: [],
    edges: [],
  });
  const { pages, price, choose } = pricing(scene);
  price.mockImplementation((_, level) => (level === 'full' ? 60 : 6));
  const a = pages.summary.overview.model.regions.findIndex((region) => region.id === 'a');
  const full = pages.detail[a]![0]!.full;
  choose(budget, (id) => (id === full ? 50 : 1), ['peak'], 'peer');
  const ids = price.mock.calls.filter(([, detail]) => detail === 'full').map(([id]) => id);
  expect(ids).toContain('peer');
  expect(ids.includes('peak')).toBe(budget === 300);
});

it('retains the top of a mean-height block when its low source chunk and ground are outside the frustum', () => {
  const { frame, patch, snapshot } = prepare(
    placed([
      [15, 15, 1, 1],
      [17, 17, 1, 30],
      [25, 25, 1, 40],
    ]),
    true,
  );
  const low = snapshot.chunks.findIndex((chunk) => chunk.nodes.entityIndex.includes(0));
  for (const height of [0.995, 0.36]) {
    const expected = (0.995 + height * 30) / 2;
    const center = 15.5 - ISO_HEIGHT * expected;
    const view = frame({
      mode: 'isometric',
      widthCss: 0.2,
      heightCss: 0.2,
      zoom: 2,
      centerU: center,
      centerV: center,
    });
    expect(view.chunks).not.toContain(low);
    const block = view.volumes.find((row) => row.u === 15 && row.v === 15);
    expect(block?.height).toBeCloseTo(expected);
    patch('1', 'metric', 0);
  }
});

it('submits interleaved plan ranks in source order while keeping isometric chunk order', () => {
  const { frame } = prepare(
    placed([
      [11, 11, 6, 0],
      [16.25, 11, 1, 0],
      [15.25, 11, 3, 0],
    ]),
  );
  expect(frame(whole).volumes.map((row) => row.u)).toEqual([11, 16.25, 15.25]);
  expect(frame({ ...whole, mode: 'isometric' }).volumes.map((row) => row.u)).toEqual([
    11, 15.25, 16.25,
  ]);
  const flat = prepare(buildFlatScene());
  const visible = flat.frame(whole);
  expect(new Set(visible.volumes.map((row) => row.id)).size).toBe(
    flat.snapshot.chunks.filter((c) => c.nodes.u.length + c.landmarks.u.length).length,
  );
});

it('never commits a prepared peak change if the source revision cannot advance', () => {
  const { binding, frame, snapshot, patch, writes } = prepare(
    placed([
      [11, 11, 1, 4],
      [12, 11, 1, 3],
    ]),
    true,
  );
  const before = frame({ ...whole, zoom: 1 });
  const region = binding.overview!.model.regions[0]!;
  const aggregate = structuredClone(region);
  Object.freeze(snapshot.chunks[region.peak!.address!.chunk]);
  expect(() => patch('0', 'metric', 0)).toThrow(/attributeRevision/);
  expect(snapshot.nodes[0]!.attributes['metric']).toBe(1);
  expect(writes).toEqual([]);
  expect(region).toEqual(aggregate);
  expect(frame({ ...whole, zoom: 1 })).toEqual(before);
});

it('draws the flat peak and residual support once each in the isometric view', () => {
  const { binding, frame } = prepare(
    placed([
      [13, 11, 1, 0],
      [11, 11, 1, 0],
    ]),
    true,
  );
  expect(binding.overview!.silhouettes).toEqual([{ type: 'rectangle', footprint: [1, 1] }]);
  const iso = frame({ ...whole, mode: 'isometric', zoom: 1 });
  expect(iso.visible).toBe(1);
  expect(iso.volumes.map(({ u, height }) => [u, height])).toEqual([
    [13, 0],
    [11, 0],
  ]);
});

function measureOrder(scene: PlacedScene) {
  const snapshot = packScene(scene);
  const index = buildSpatialIndex(snapshot);
  const visits = { nodes: 0, rows: 0 };
  const orders = orderedPlanChunks(snapshot, index, visits);
  // Count both internal bounds and candidate pairs, including cached columns.
  expect(visits.nodes).toBeLessThan(64 * index.entityCount);
  expect(visits.rows).toBeLessThan(16 * index.entityCount);
  return { visits, runs: [...orders.values()].map((keys) => new Set(keys).size) };
}

it('prunes disjoint strips even when ground fills the neighboring chunk', () => {
  const count = 1024;
  const scene = placed(
    Array.from({ length: 2 * count }, (_, i) => [
      i % 2 ? 17 : 15.25,
      11 + Math.floor(i / 2) / count,
      i % 2 ? 1 : 1.5,
      1,
    ]),
  );
  const nodes = scene.nodes.map((node) => ({
    ...node,
    footprint: [node.footprint![0], 1 / count] as const,
  }));
  const { runs } = measureOrder({ ...scene, nodes });
  expect(runs).toEqual([]);
});

it.each([false, true])('resolves interleaved stacks with extra unrelated rows=%s', (extra) => {
  const count = 512;
  const rows: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    rows.push([15.25, 0, 1.5, 1], [extra ? 16.5 + (0.2 * i) / count : 16.5, 0, 1.5, 1]);
    if (extra) {
      rows.push([20, 0, 1, 1]);
    }
  }
  const { runs } = measureOrder(placed(rows));
  expect(runs).toEqual([count, count]);
});

it.each([false, true])(
  'skips unrelated ranks around dense stacks, reversed centers=%s',
  (reversed) => {
    const count = 1024;
    const left = Array.from({ length: count }, (): [number, number, number, number] => [
      15.25, 11, 1.5, 1,
    ]);
    const right = left.map((_, i): [number, number, number, number] => [
      reversed ? 16.5 - (0.25 * i) / count : 16.5,
      11,
      1,
      1,
    ]);
    if (reversed) {
      right.unshift([19, 11, 1, 1]);
    }
    const scene = placed([[20, 11, 1, 1], ...left, ...right]);
    const { runs } = measureOrder(scene);
    expect(runs).toEqual([1, 1]);
  },
);

it.each([1.35, 1.55])('prunes decimal seams inside rounded index bounds at width %f', (width) => {
  const count = 1024;
  const left: [number, number, number, number][] = [];
  const right: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    left.push([15.25, 1 + i / count, width, 1]);
    right.push([15.25 + width, 1 + i / count, 1, 1]);
  }
  const scene = placed([...left, right[0]!, [15, 0, 2, 1], ...right.slice(1)]);
  const { runs } = measureOrder(scene);
  expect(runs).toEqual([]);
});

it.each([
  [0, 15.25, 1.25],
  [0.2, 15.25, 1.25],
  [1_000_000.2, 15.25, 1.25],
  [0, 1e-10, 16.4999999999],
])('prunes touching stacks at scene origin %f and local start %f', (u, start, width) => {
  const count = 1024;
  const left: [number, number, number, number][] = [];
  const right: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    left.push([u + start, i / count, width, 1]);
    right.push([u + 16.5, i / count, 1, 1]);
  }
  const scene = placed([...right, ...left, [u + 20, 0, 1, 1]]);
  const fragments = [{ ...scene.fragments[0]!, u, v: 0, spanU: 32, spanV: 16 }];
  const { runs } = measureOrder({ ...scene, origin: { u, v: 0 }, fragments });
  expect(runs).toEqual([]);
});

it.each([false, true])('prunes strips spanning many chunks, transposed=%s', (transpose) => {
  const count = 1024;
  const span = 16 * count;
  const rows: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    rows.push([16.7, i / count, 1, span - 1]);
  }
  for (let i = 0; i < count; i++) {
    rows.push([15.45, 16 * i, 1.25, 1]);
  }
  rows.push([20.2, 0, 1, 1]);
  const origin = transpose ? { u: 0, v: 0.2 } : { u: 0.2, v: 0 };
  const scene = placed(rows.map(([u, v]) => (transpose ? [v, u, 1, 1] : [u, v, 1, 1])));
  const nodes = scene.nodes.map((node, i) => {
    const [, , w, h] = rows[i]!;
    return { ...node, footprint: transpose ? ([h, w] as const) : ([w, h] as const) };
  });
  const fragments = [
    {
      ...scene.fragments[0]!,
      ...origin,
      spanU: transpose ? span : 32,
      spanV: transpose ? 32 : span,
    },
  ];
  const { runs } = measureOrder({ ...scene, origin, nodes, fragments });
  expect(runs).toEqual([]);
});

it('separates wide and tall stacks with coincident centers and no overlapping rival', () => {
  const count = 1024;
  const left: [number, number, number, number][] = [];
  const right: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    const d = Math.floor(i / 2) / (8 * count);
    // Each narrow footprint ends at the left edge of the rival.
    // The wider footprint at the same center ends below it.
    left.push(i % 2 ? [15, 0.25 + d, 2.05, 1] : [15.25, d, 1.55, 1]);
    right.push([16.8, 0.875 + i / (16 * count), 1, 1]);
  }
  const scene = placed([...left, right[0]!, [15, 0, 2, 1], ...right.slice(1)]);
  const nodes = scene.nodes.map((node, i) => {
    const height = i === count + 1 ? 0.25 : i < count && i % 2 ? 0.5 : 1;
    return { ...node, footprint: [node.footprint![0], height] as const };
  });
  const { runs } = measureOrder({ ...scene, nodes });
  expect(runs).toEqual([]);
});

it('submits whole pages through a chain of one-way overlaps', () => {
  const rows: [number, number, number, number][] = [];
  for (let i = 0; i < 64; i++) {
    rows.push([15, i, 2, 1], [16, i, 17, 1], [32, i, 1, 1]);
  }
  for (const reverse of [false, true]) {
    const source = placed(reverse ? [...rows].reverse() : rows);
    const fragments = [{ ...source.fragments[0]!, u: 0, v: 0, spanU: 48, spanV: 64 }];
    const { frame } = prepare({ ...source, fragments });
    const { visible, volumes } = frame(whole);
    expect(visible).toBe(192);
    expect(new Set(volumes.map((row) => row.id)).size).toBe(12);
    for (let i = 0; i < 64; i++) {
      const strip = volumes.filter((row) => row.v === i);
      expect(strip.map((row) => row.u)).toEqual(reverse ? [32, 16, 15] : [15, 16, 32]);
    }
  }
});

it('limits source-order splits to plan runs straddling a conflict', () => {
  function preparePairs(conflict: boolean) {
    const scene = placed(
      Array.from({ length: 256 }, (_, i) => {
        const pair = Math.floor(i / 2);
        const u = i % 2 ? pair % 8 : 16 + (pair % 8);
        // Rank 1 must land after rank 0 at u=16 and before rank 2 at u=17.
        return [
          i === 1 ? (conflict ? 15 : 14) : u,
          Math.floor(pair / 8),
          i === 1 ? (conflict ? 3 : 2) : 1,
          0,
        ];
      }),
    );
    return prepare({
      ...scene,
      fragments: [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: 32, spanV: 16 }],
    });
  }
  const ordinary = preparePairs(false);
  const crossing = preparePairs(true);
  const iso = { ...whole, mode: 'isometric' as const };
  const pageIds = (f: ReturnType<typeof crossing.frame>) => new Set(f.volumes.map((row) => row.id));
  expect(ordinary.pages.size).toBe(18);
  expect(crossing.pages.size).toBe(ordinary.pages.size + 1);
  expect(pageIds(crossing.frame(iso))).toEqual(pageIds(ordinary.frame(iso)));
  const plan = crossing.frame(whole);
  expect(pageIds(plan).size).toBe(5);
  expect(plan.volumes.slice(0, 2).map((row) => row.u)).toEqual([16, 15]);
  // The target lies in the second plan run and must keep its own patch address.
  expect(crossing.patch('2', 'lit', true).patch).not.toBeNull();
  expect(crossing.writes).toContain(plan.volumes.find((row) => row.u === 17)!.id);
});

it('bounds plan cuts by row count for footprints crossing every later chunk', () => {
  const count = 256;
  const scene = placed(Array.from({ length: count }, (_, i) => [16 * i, 0, 16 * (count - i), 0]));
  const fragments = [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: count * 16, spanV: 1 }];
  const reverse = [...scene.nodes].reverse();
  // Adding one more row to the first chunk also exercises interleaved ranks.
  const mixed = { ...scene.nodes[0]!, id: 'extra' };
  const duplicate = { ...scene.placements[0]!, entityId: 'extra' };
  for (const nodes of [scene.nodes, reverse, [...scene.nodes, mixed]]) {
    const placements = nodes.length > count ? [...scene.placements, duplicate] : scene.placements;
    const snapshot = packScene({ ...scene, fragments, nodes, placements });
    const orders = orderedPlanChunks(snapshot, buildSpatialIndex(snapshot));
    const markers = [...orders.values()].reduce((sum, cuts) => sum + cuts.length, 0);
    expect(markers).toBeLessThanOrEqual(nodes.length > count ? nodes.length : 0);
  }
});

it('avoids enumerating all chunk pairs for long disjoint overhangs', () => {
  const count = 1024;
  const scene = placed([
    ...Array.from({ length: count }, (_, i): [number, number, number, number] => [
      16 * i,
      i / count,
      16 * (count - i),
      0,
    ]),
    [0, 1, 1, 0],
  ]);
  const fragments = [{ ...scene.fragments[0]!, u: 0, v: 0, spanU: count * 16, spanV: 2 }];
  const nodes = scene.nodes.map((node, i) => ({
    ...node,
    footprint: [node.footprint![0], i === count ? 1 : 0.5 / count] as const,
  }));
  const { visits, runs } = measureOrder({ ...scene, nodes, fragments });
  expect(runs).toEqual([]);
  expect(visits.nodes).toBeGreaterThan(0);
});

it('batches overlapping strips with disjoint rank ranges in either source order', () => {
  const count = 1024;
  const scene = placed(
    Array.from({ length: 2 * count }, (_, i) => [
      i < count ? 15.25 : 16.5,
      11 + (i % count) / count,
      i < count ? 1.5 : 1,
      0,
    ]),
  );
  const nodes = scene.nodes.map((node) => ({
    ...node,
    footprint: [node.footprint![0], 1 / count] as const,
  }));
  for (const order of [nodes, [...nodes].reverse()]) {
    const { frame } = prepare({ ...scene, nodes: order });
    const { volumes } = frame(whole);
    expect(new Set(volumes.map((row) => row.id)).size).toBe(32);
    expect(volumes[0]!.u).toBe(order === nodes ? 15.25 : 16.5);
  }
  // An unrelated first row in the second chunk interleaves its rank range
  // with the first chunk, without requiring any cuts inside the left strip.
  const extra = { ...nodes[0]!, id: 'outside', footprint: [1, 1] as const };
  const { frame } = prepare({
    ...scene,
    nodes: [extra, ...nodes],
    placements: [{ ...scene.placements[0]!, entityId: extra.id, u: 20 }, ...scene.placements],
  });
  const { volumes } = frame(whole);
  expect(new Set(volumes.map((row) => row.id)).size).toBeLessThanOrEqual(34);
  expect(volumes.filter(({ u }) => u !== 20).map(({ u }) => u)).toEqual([
    ...Array<number>(count).fill(15.25),
    ...Array<number>(count).fill(16.5),
  ]);
  const unrelated = nodes.slice(0, count).map((node) => ({ ...node, id: 'outside-' + node.id }));
  const alternating = nodes.slice(0, count).flatMap((left, i) => [left, nodes[i + count]!]);
  for (const order of [alternating, [...alternating].reverse()]) {
    const plan = prepare({ ...scene, nodes: order }).frame(whole);
    expect(new Set(plan.volumes.map(({ id }) => id)).size).toBe(32);
    expect(plan.volumes[0]!.u).toBe(order === alternating ? 15.25 : 16.5);
  }
  const staggered = nodes
    .slice(0, count)
    .flatMap((left, i) => (i % 2 ? [nodes[i + count]!, left] : [left, nodes[i + count]!]));
  const crossing = prepare({ ...scene, nodes: staggered });
  const plan = crossing.frame(whole);
  expect(new Set(plan.volumes.map(({ id }) => id)).size).toBe(32);
  const firstInStrip = new Map<number, number>();
  for (const { u, v } of plan.volumes) {
    if (!firstInStrip.has(v)) {
      firstInStrip.set(v, u);
    }
  }
  for (let i = 0; i < count; i++) {
    expect(firstInStrip.get(11 + i / count)).toBe(i % 2 ? 16.5 : 15.25);
  }
  const iso = crossing.frame({ ...whole, mode: 'isometric' });
  expect(new Set(iso.volumes.map(({ id }) => id)).size).toBe(32);
  const remote = [
    { ...extra, id: 'right' },
    { ...extra, id: 'left', footprint: [1.5, 1] as const },
  ];
  const combined = prepare({
    ...scene,
    nodes: [...alternating, ...remote],
    placements: [
      ...scene.placements,
      ...remote.map(({ id }, i) => ({
        ...scene.placements[0]!,
        entityId: id,
        u: i ? 47.25 : 48.5,
      })),
    ],
    fragments: [{ ...scene.fragments[0]!, spanU: 48 }],
  }).frame(whole);
  expect(new Set(combined.volumes.map(({ id }) => id)).size).toBe(34);
  // Independent groups may be submitted in either order. Check the
  // winner of every strip and both objects of the distant conflict.
  const positions = combined.volumes.map(({ u }) => u);
  expect(positions.filter((u) => u < 32)).toEqual([
    ...Array<number>(count).fill(15.25),
    ...Array<number>(count).fill(16.5),
  ]);
  expect(positions.filter((u) => u >= 32)).toEqual([48.5, 47.25]);
  const mixed = nodes.slice(0, count).flatMap((node, i) => [node, unrelated[i]!]);
  const placements = [
    ...scene.placements,
    ...unrelated.map(({ id }, i) => ({ ...scene.placements[i]!, entityId: id, u: 20 })),
  ];
  for (const order of [
    [...mixed, ...nodes.slice(count)],
    [...nodes.slice(count), ...mixed],
  ]) {
    const { frame } = prepare({ ...scene, placements, nodes: order });
    const { volumes } = frame(whole);
    expect(new Set(volumes.map((row) => row.id)).size).toBe(48);
    expect(volumes.find(({ u }) => u !== 20)!.u).toBe(order[0] === nodes[0] ? 15.25 : 16.5);
  }
});

it('batches interleaved regions and keeps culling, decor and patches on their source rows', () => {
  const base = placed(
    Array.from({ length: 256 }, (_, i) => [
      (i % 2 ? 0 : 8) + ((i >> 1) % 8),
      Math.floor(i / 16),
      1,
      i === 255 || i === 0 ? 2 : 1,
    ]),
  );
  const root = { ...base.fragments[0]!, u: 0, v: 0, spanU: 16, spanV: 16 };
  const regions = ['A', 'B'];
  const scene: PlacedScene = {
    ...base,
    containers: [...base.containers, ...regions.map((id) => ({ id, parentId: 'R' }))],
    fragments: [
      root,
      ...regions.map((id, i) => ({
        ...root,
        fragmentId: 'p:' + id,
        logicalContainerId: id,
        u: i * 8,
        spanU: 8,
      })),
    ],
    nodes: base.nodes.map((node, i) => ({ ...node, containerId: i % 2 ? 'A' : 'B' })),
    placements: base.placements.map((row, i) => ({ ...row, fragmentId: i % 2 ? 'p:A' : 'p:B' })),
  };
  const { frame, pages, patch, writes } = prepare(scene, true);
  const plan = frame({ ...whole, zoom: 11 });
  expect(plan.visible).toBe(256);
  expect(new Set(plan.volumes.map(({ id }) => id)).size).toBe(4);
  expect([...pages.keys()].filter((id) => id.includes(':decor:'))).toHaveLength(4);
  const partial = frame({ ...whole, zoom: 11 }, 850);
  expect(partial.visible).toBe(256);
  expect(partial.decor.reduce((n, p) => n + p.segments.length / (15 * 4), 0)).toBe(128);
  const narrow = { ...whole, centerU: 7.5, centerV: 15.5, widthCss: 1, heightCss: 1 };
  expect(frame({ ...narrow, zoom: 1 }).visible).toBe(1);
  patch('255', 'lit', true);
  expect(writes).toContain(plan.volumes.find(({ u, v }) => u === 7 && v === 15)!.id);
  patch('255', 'metric', 0);
  expect(frame({ ...narrow, zoom: 1 }).visible).toBe(0);
  expect(frame(narrow).visible).toBe(1);
  expect(frame({ ...whole, zoom: 1 }).visible).toBe(2);
});

it('rejects nongrid data only with a budget, before a page can be installed', () => {
  const overlap = placed([
    [11, 11, 1, 1],
    [11.5, 11, 1, 1],
  ]);
  expect(() => prepare(overlap, true)).toThrow();
  expect(prepare(overlap).frame(whole).visible).toBe(2);
  const snapshot = packScene(layoutGraph(summaryGraph()).scene);
  for (const lod of [
    null,
    {},
    ...[0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((maxInstances) => ({
      maxInstances,
    })),
  ]) {
    expect(() =>
      prepareScene(snapshot, world, 'test', undefined, lod as { maxInstances: number }),
    ).toThrow(/maxInstances/);
  }
  let reads = 0;
  const binding = prepareScene(snapshot, world, 'test', undefined, {
    get maxInstances() {
      return ++reads;
    },
  });
  expect(binding.lod?.budget).toBe(1);
  expect(reads).toBe(1);
});
