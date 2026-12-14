import { expect, it, vi } from 'vitest';
import { pickScene } from '../src/interaction/pick.js';
import {
  buildHighlights,
  buildOverviewTargets,
  buildTargetIndex,
  type TargetIndex,
} from '../src/interaction/target-index.js';
import { FULL } from '../src/layout/detail.js';
import { encodeEdges } from '../src/layout/edges.js';
import { readGraph } from '../src/layout/graph.js';
import type { LayoutGraph, LayoutOptions } from '../src/layout/model.js';
import { drain } from '../src/layout/steps.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { SEGMENT_STRIDE, type ChunkData } from '../src/render/descriptors.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createLodFrame } from '../src/runtime/lod-pages.js';
import { prepareScene, type SceneBinding } from '../src/runtime/scene.js';
import { summaryTemplates } from '../src/runtime/summary-blocks.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import * as assemblies from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { produceGraph } from './produce-graph.js';
import { summaryGraph } from './summary-fixture.js';

const world = assemblies.compileWorldPack(Prisms);
const lod = { maxInstances: 10_000 };

function deliveries(options: LayoutOptions = {}) {
  const input = {
    ...summaryGraph(),
    landmarks: [
      {
        id: 'tower',
        containerId: 'A2',
        kind: 'marker',
        footprint: [3, 2] as const,
        heightEnvelope: 10,
        ports: [{ id: 'raised', side: 'uMin' as const, u: 0, v: 1, z: 2 }],
      },
    ],
  };
  const results = produceGraph({ ...input, edges: encodeEdges(input) }, options);
  const [first, second] = Array.from(results).filter((value) => value !== undefined);
  if (first?.phase !== 'overview' || second?.phase !== 'complete') {
    throw new Error('Missing graph delivery');
  }
  return { first, second };
}

function renderer() {
  const pages = new Map<string, RenderChunk>();
  const costs = new Map<string, number>();
  const contacts = new Map<string, Float64Array>();
  return {
    pages,
    contacts,
    state: 'ready' as const,
    contextLost: false,
    batchSceneChunks(apply: () => void) {
      apply();
    },
    installSceneChunk(id: string, chunk: ChunkData, overlay?: RenderOverlay) {
      pages.set(id, chunk.source);
      let rows = 0;
      for (const { rectangles } of chunk.source.ground ?? []) {
        rows += rectangles.length / 4;
      }
      for (const { segments } of [
        ...(chunk.source.polylines ?? []),
        ...(overlay?.polylines ?? []),
      ]) {
        rows += segments.length / SEGMENT_STRIDE;
      }
      for (const { geometry } of chunk.source.volumes ?? []) {
        for (let i = 3; i < geometry.length; i += 6) {
          rows += Number(geometry[i]! > 0);
        }
      }
      costs.set(id, rows);
    },
    setChunk(id: string, chunk: RenderChunk | null) {
      if (chunk) {
        pages.set(id, chunk);
      } else {
        pages.delete(id);
        costs.delete(id);
        contacts.delete(id);
      }
    },
    setOverlay(id: string, overlay: RenderOverlay | null) {
      if (overlay) {
        costs.set(id, overlay.polylines[0]!.segments.length / SEGMENT_STRIDE);
        if (overlay.polylines[0]!.color === 'contact') {
          contacts.set(id, overlay.polylines[0]!.segments);
        }
      }
    },
    instanceCount(id: string) {
      return costs.get(id)!;
    },
  };
}

it.each([
  { size: 1, plan: 0, isometric: 0 },
  { size: 2, plan: 1, isometric: 1 },
  { size: 257, plan: 22, isometric: 22 },
])('uploads only reachable, occupied summary rows at size $size', (fixture) => {
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: Array.from({ length: fixture.size }, (_, i) => ({
      id: 'n' + i,
      containerId: 'r',
      attributes: { metric: i === 1 ? 1 : 0 },
    })),
    landmarks: [],
    edges: [],
  };
  const templates = summaryTemplates();
  for (const delivery of produceGraph(readGraph(input), {})) {
    if (!delivery) {
      continue;
    }
    const backend = renderer();
    const binding = drain(prepareGraphScene(delivery, world, 'graph', undefined, lod, backend));
    const { blocks, overview } = binding.lod.summary;
    const lazy = binding.lod.lazy!;
    const used = new Set<string>();
    for (const [i, tiles] of blocks.entries()) {
      const { count, cells, peak } = overview.model.regions[i]!;
      for (const mode of ['plan', 'isometric'] as const) {
        lazy.ensureSummaryBlocks(i, mode);
        let rows = 0;
        const covered: string[] = [];
        const far = cells[0]?.far ?? false;
        const rects: [number, number, number, number][] = [];
        for (const tile of tiles) {
          const id = tile[mode];
          used.add(id);
          rows += backend.instanceCount(id);
          const { volumes, originU, originV } = backend.pages.get(id)!;
          expect(volumes!.length).toBeGreaterThan(0);
          for (const { geometry, template } of volumes!) {
            const vertices = templates.get(template)?.vertices ?? [0];
            expect(geometry.length).toBeGreaterThan(0);
            for (let j = 0; j < geometry.length; j += 6) {
              expect(geometry[j + 3]).toBeGreaterThan(0);
              const u = originU + geometry[j]!;
              const v = originV + geometry[j + 1]!;
              if (far) {
                rects.push([u, v, geometry[j + 3]!, geometry[j + 4]!]);
              } else {
                // Read the first vertex of each top face in the unit run.
                for (let k = 0; k < vertices.length; k += mode === 'plan' ? 32 : 192) {
                  covered.push([u + vertices[k]!, v].join(','));
                }
              }
            }
          }
        }
        if (far) {
          expect(rects.length).toBeGreaterThan(0);
          expect(rects.length).toBeLessThan(count);
          for (const [u, v, w, h] of rects) {
            expect(
              u + w <= peak!.u ||
                u >= peak!.u + peak!.spanU ||
                v + h <= peak!.v ||
                v >= peak!.v + peak!.spanV,
            ).toBe(true);
          }
        } else {
          // Plan retains the base under a peak only if the cell has other members.
          const omit = mode === 'isometric' || cells.some((cell) => cell.blockCount === 0);
          expect(covered).toHaveLength(count - Number(omit));
          expect(new Set(covered).size).toBe(covered.length);
          expect(covered.includes([peak!.u, peak!.v].join(','))).toBe(!omit);
        }
        if (i === overview.model.root) {
          expect(rows).toBe(fixture[mode]);
        }
      }
    }
    expect(new Set([...backend.pages.keys()].filter((id) => id.includes(':block:')))).toEqual(used);
  }
});

it('reserves full page slots for stage changes only in editable scenes', () => {
  const pack = structuredClone(Prisms);
  const variant = pack.assemblies[0]!.variants[0]!;
  const early = variant.stages[0]!;
  Object.assign(early, { boxes: early.boxes.slice(0, 1) });
  Object.assign(variant, {
    channels: [...variant.channels!, { attribute: 'scale', channel: 'height' }],
  });
  const compiled = assemblies.compileWorldPack(pack);
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: [
      { id: 'short', containerId: 'r', attributes: { metric: 0, scale: 1 } },
      { id: 'flat', containerId: 'r', attributes: { metric: 1, scale: 0 } },
      { id: 'tall', containerId: 'r', attributes: { metric: 1, scale: 1 } },
    ],
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(readGraph(input), {}, pack);
  const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const backend = renderer();
  function slots(binding: SceneBinding) {
    const pages = binding.lod!.detail.flat();
    expect(pages).toHaveLength(1);
    const { geometry } = backend.pages.get(pages[0]!.full!.volume)!.volumes![0]!;
    return Array.from({ length: geometry.length / 6 }, (_, i) => {
      if (geometry[i * 6 + 3] === 0) {
        return 'empty';
      }
      return geometry[i * 6 + 5] === 0 ? 'flat' : 'box';
    });
  }
  const graph = drain(prepareGraphScene(delivery, compiled, 'graph', undefined, lod, backend));
  expect(graph.lod.detail.flat()).toHaveLength(0);
  graph.lod.lazy!.ensureDetail(0, 'isometric', FULL);
  const tall = ['box', 'box', 'box'];
  expect(slots(graph)).toEqual(['box', 'flat', ...tall]);

  const snapshot = structuredClone(delivery.snapshot);
  const placed = prepareScene(snapshot, compiled, 'placed', undefined, lod);
  placed.install(backend);
  const neighbors = ['flat', 'empty', 'empty', ...tall];
  expect(slots(placed)).toEqual(['box', 'empty', 'empty', ...neighbors]);
  const writer = { patchInstances() {} };
  placed.patch(writer, 'short', 'metric', 1);
  expect(slots(placed)).toEqual([...tall, ...neighbors]);
  placed.patch(writer, 'flat', 'scale', 1);
  expect(slots(placed)).toEqual([...tall, ...tall, ...tall]);
});

it.each(['plan', 'isometric'] as const)(
  'uploads diagnostics only when the entire visible layer fits in %s',
  (mode) => {
    const { first, second } = deliveries();
    const camera = createViewportCamera({ mode, widthCss: 1600, heightCss: 1200, zoom: 1 });
    for (const delivery of [first, second]) {
      const backend = renderer();
      const binding = drain(prepareGraphScene(delivery, world, 'graph', undefined, lod, backend));
      const index =
        delivery.phase === 'overview'
          ? buildOverviewTargets(delivery)
          : buildTargetIndex(delivery.snapshot);
      const highlights = createHighlights(backend, index.snapshot, world, 'lines', {}, true);
      highlights.sync(buildHighlights(index, [], 'R', 'tower').targets);
      function draw(budget: number) {
        const chunks: string[] = [];
        const frame = createLodFrame(
          { ...binding.lod, budget },
          index,
          backend,
          { camera, widthPx: 1600, heightPx: 1200, background: [0, 0, 0, 1], chunks },
          camera,
          highlights,
          { intent: { id: null, revision: 0 }, focusOrigin: 'tower', selected: new Set<string>() },
        );
        const view = frame.prepare(0, 0, true);
        expect(view.targets.visible('tower')).toBe(true);
        return { count: frame.append(view, chunks), chunks };
      }
      const base = draw(lod.maxInstances);
      expect(base.chunks.some((id) => id.endsWith(':grid'))).toBe(true);
      highlights.setDebug({ ports: true, origin: true, footprint: true });
      expect(backend.contacts.size).toBe(0);
      expect(draw(base.count! + 7)).toEqual(base);
      expect(backend.contacts.size).toBe(0);
      const complete = draw(base.count! + 8);
      expect(complete.count).toBe(base.count! + 8);
      expect(backend.contacts.size).toBe(1);
      const [id, segments] = [...backend.contacts][0]!;
      expect(complete.chunks).toContain(id);
      expect(segments[2]).toBe(mode === 'plan' ? 0 : 2);
      expect(draw(base.count! + 7)).toEqual(base);
      highlights.setDebug({});
      expect(backend.contacts.size).toBe(0);
      highlights.setDebug({ ports: true });
      backend.setOverlay = () => {
        backend.contextLost = true;
      };
      expect(draw(base.count! + 2).count).toBeNull();
      highlights.dispose();
    }
  },
);

function frame(
  binding: SceneBinding,
  index: TargetIndex,
  camera: ViewportCamera,
  backend: ReturnType<typeof renderer>,
  fromOverview = false,
) {
  const highlights = createHighlights(backend, index.snapshot, world, 'lines', {}, true);
  const targets = ['R', 'tower'];
  highlights.sync(buildHighlights(index, targets, null, 'tower').targets);
  return createLodFrame(
    binding.lod!,
    index,
    backend,
    {
      camera,
      widthPx: camera.widthCss,
      heightPx: camera.heightCss,
      background: [0, 0, 0, 1],
      chunks: [],
    },
    camera,
    highlights,
    { intent: { id: 'tower', revision: 1 }, focusOrigin: 'tower', selected: new Set(targets) },
    fromOverview,
  );
}

it.each(['plan', 'isometric'] as const)(
  'hands the exact root to local detail with a nonzero promoted rank in %s',
  (mode) => {
    const { first, second } = deliveries({ origin: { u: 2 ** 40, v: -(2 ** 40) } });
    const peak = first.root.peak!;
    expect(peak).toMatchObject({ id: 'tower', rank: 36, containerId: 'A2', address: null });
    const camera = createViewportCamera({
      mode,
      centerU: peak.u + 1.5,
      centerV: peak.v + 1,
      zoom: 12,
      widthCss: 1600,
      heightCss: 1200,
    });
    const point = camera.project(camera.centerU, camera.centerV, peak.height, { x: 0, y: 0 });
    const early = renderer();
    const root = drain(prepareGraphScene(first, world, 'root', undefined, lod, early));
    expect(root.snapshot).toBeUndefined();
    expect(root.index).toBeUndefined();
    expect(root.overview.index).toBe(first.overviewIndex);
    const before = frame(root, buildOverviewTargets(first), camera, early);
    const view = before.prepare(0, 0, false);
    expect(view.detail).toBe('summary');
    expect(view.targets.slots).toEqual([0, 1]);
    expect(view.targets.parent(1)).toBe(0);
    expect(view.detailAt(36)).toBe('coarse');
    expect(view.detailAt(0)).toBeUndefined();
    expect(view.targets.visible('n0')).toBe(false);
    expect(pickScene(root, camera, point.x, point.y, 'coarse', undefined, view)).toMatchObject({
      id: 'tower',
      address: null,
      fragmentIndex: peak.fragmentIndex,
      kind: 'landmark',
    });
    const cost = before.append(view, []);
    expect(cost).toBeGreaterThan(0);
    before.commit();
    expect(before.transitioning).toBe(false);

    const full = renderer();
    const resident = drain(prepareGraphScene(second, world, 'detail', undefined, lod, full));
    expect(resident.index).toBe(second.index);
    expect(resident.overview.index).toBe(second.overviewIndex);
    expect(resident.overview.model).toBe(second.model);
    const after = frame(resident, buildTargetIndex(second.snapshot), camera, full, true);
    const start = after.prepare(0, 10, false);
    expect(start.detail).toBe('summary');
    expect(start.targets.visible('tower')).toBe(true);
    expect(start.targets.visible('n0')).toBe(false);
    expect(after.append(start, [])).toBe(cost);
    expect(pickScene(resident, camera, point.x, point.y, 'coarse', undefined, start)).toMatchObject(
      {
        id: 'tower',
        address: { kind: 'landmarks' },
        fragmentIndex: peak.fragmentIndex,
      },
    );
    after.commit();
    expect(after.transitioning).toBe(true);
    const middle = after.prepare(0, 100, false, after.selection, start);
    expect(middle.detail).toBe('summary');
    expect(after.blend).toMatchObject({ weightB: 0.5, active: 'a' });
    expect(after.append(middle, [])).toBeGreaterThan(cost!);
    after.commit();
    const end = after.prepare(0, 190, false, after.selection, middle);
    expect(end.targets.visible('tower')).toBe(true);
    expect(end.targets.visible('n0')).toBe(true);
    after.commit();
    expect(after.transitioning).toBe(false);
  },
);

it('keeps the same clipped root pages across deliveries at a distant origin', () => {
  const origin = { u: 2 ** 40, v: -(2 ** 40) };
  const { first, second } = deliveries({ padding: 32, origin });
  const { spanU, spanV } = first.root.fragment;
  const pages = [first, second].map((delivery) => {
    const binding = drain(prepareGraphScene(delivery, world, 'scene', undefined, lod, renderer()));
    return binding.lod.ground[binding.overview.model.root]!;
  });
  expect(pages[0]).toEqual(pages[1]);
  expect(pages[0]!.length).toBeGreaterThan(1);
  let area = 0;
  for (const { bounds, originU, originV } of pages[0]!) {
    expect(originU).toBe(bounds.minU);
    expect(originV).toBe(bounds.minV);
    expect(bounds.minU).toBeGreaterThanOrEqual(origin.u);
    expect(bounds.minV).toBeGreaterThanOrEqual(origin.v);
    expect(bounds.maxU).toBeLessThanOrEqual(origin.u + spanU);
    expect(bounds.maxV).toBeLessThanOrEqual(origin.v + spanV);
    area += (bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV);
  }
  expect(area).toBe(spanU * spanV);
});

it('unwinds a partially registered candidate on cancellation and failed upload', () => {
  const { first, second } = deliveries({ padding: 32 });
  const backend = renderer();
  drain(prepareGraphScene(first, world, 'first', undefined, lod, backend));
  const shown = backend.pages.size;
  const steps = prepareGraphScene(second, world, 'next', undefined, lod, backend);
  while (backend.pages.size === shown && !steps.next().done) {
    // Cancel once the first batch has actually acquired resources.
  }
  expect(backend.pages.size).toBeGreaterThan(shown);
  const open: Generator<void, unknown> = steps;
  open.return(undefined);
  expect(backend.pages.size).toBe(shown);
  let count = 0;
  const interrupted = {
    ...backend,
    installSceneChunk(id: string, chunk: ChunkData) {
      backend.installSceneChunk(id, chunk);
      if (++count === 3) {
        throw new Error('Upload stopped');
      }
    },
  };
  expect(() =>
    drain(prepareGraphScene(second, world, 'retry', undefined, lod, interrupted)),
  ).toThrow('Upload stopped');
  expect(backend.pages.size).toBe(shown);
  expect([...backend.pages.keys()].every((id) => id.startsWith('first:'))).toBe(true);
});

it('keeps the hovered peak coarse through handoff without resolving a full contour', () => {
  const { first, second } = deliveries();
  const camera = createViewportCamera({ widthCss: 1600, heightCss: 1200, zoom: 1 });
  for (const delivery of [first, second]) {
    const backend = renderer();
    const binding = drain(prepareGraphScene(delivery, world, 'root', undefined, lod, backend));
    const index =
      delivery.phase === 'overview'
        ? buildOverviewTargets(delivery)
        : buildTargetIndex(delivery.snapshot);
    const view = frame(binding, index, camera, backend, delivery === second).prepare(0, 0, false);
    expect(view.detailAt(first.root.peak!.rank)).toBe('coarse');
    const resolved = vi.spyOn(assemblies, 'resolveAssemblyOutline');
    const highlights = createHighlights(backend, index.snapshot, world, 'hover:', {}, true);
    highlights.sync(buildHighlights(index, [], 'tower', null).targets);
    const used = new Set<string>();
    for (const mode of ['plan', 'isometric'] as const) {
      const pages: string[] = [];
      expect(highlights.appendLod(view, mode, () => [], 'hover', pages, 0)).toBe(1);
      used.add(pages[0]!);
    }
    expect(resolved.mock.calls.length).toBeGreaterThan(0);
    expect(resolved.mock.calls.every(([, request]) => request.detail === 'coarse')).toBe(true);
    resolved.mockRestore();
    expect(used.size).toBe(2);
    expect(new Set([...backend.pages.keys()].filter((id) => id.startsWith('hover:')))).toEqual(
      used,
    );
  }
});

it('recovers lazy primary ground state after a WebGL context loss inside ensureGround', () => {
  const { second } = deliveries();
  const base = renderer();
  let lostOnce = false;
  const backend = {
    ...base,
    state: 'ready' as const,
    contextLost: false,
    installSceneChunk(id: string, chunk: ChunkData, overlay?: RenderOverlay) {
      base.installSceneChunk(id, chunk, overlay);
      if (!lostOnce && !id.startsWith('ctx:p0:') && id.includes(':p') && id.includes(':g')) {
        lostOnce = true;
        backend.contextLost = true;
      }
    },
  };
  const binding = drain(prepareGraphScene(second, world, 'ctx', undefined, lod, backend));
  expect(lostOnce).toBe(false);
  expect(backend.contextLost).toBe(false);
  const index = buildTargetIndex(second.snapshot);
  const rootBounds = second.model.regions[second.model.root]!.bounds;
  const camera = createViewportCamera({ widthCss: 1280, heightCss: 720, zoom: 8 });
  camera.flyTo(
    {
      centerU: (rootBounds.minU + rootBounds.maxU) / 2,
      centerV: (rootBounds.minV + rootBounds.maxV) / 2,
      zoom: 8,
    },
    0,
  );
  const lodFrame = frame(binding, index, camera, backend, true);
  const firstView = lodFrame.prepare(0, 0, true);
  expect(lodFrame.append(firstView, [])).toBeNull();
  expect(lostOnce).toBe(true);

  backend.contextLost = false;
  const nextView = lodFrame.prepare(0, 16, true);
  const count = lodFrame.append(nextView, []);
  expect(count).not.toBeNull();
  expect(count!).toBeGreaterThan(0);
});

it('cooperatively slices prewarmView on direct/group frontiers, honors budgets, and supports ViewMode switching', () => {
  const input: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 2_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      heightEnvelope: 2,
    })),
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(readGraph(input), {}, Prisms);
  const complete = Array.from(flow).find((d) => d?.phase === 'complete');
  if (complete?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  expect(complete.model.regions.length).toBeGreaterThan(32);

  const rootBounds = complete.model.regions[complete.model.root]!.bounds;
  const centerU = (rootBounds.minU + rootBounds.maxU) / 2;
  const centerV = (rootBounds.minV + rootBounds.maxV) / 2;
  const prewarm = {
    camera: {
      mode: 'plan' as const,
      centerU,
      centerV,
      zoom: 4,
      widthCss: 1280,
      heightCss: 720,
    },
    pitchCss: 4,
  };

  // Run prepareGraphScene step-by-step and verify prewarm yields cooperatively before upload batches.
  const base = renderer();
  const steps = prepareGraphScene(
    complete,
    world,
    'pw',
    undefined,
    { maxInstances: 256 },
    base,
    undefined,
    'plan',
    undefined,
    prewarm,
  );
  let yieldsBeforeUpload = 0;
  let totalYields = 0;
  let binding;
  for (;;) {
    const step = steps.next();
    if (step.done) {
      binding = step.value;
      break;
    }
    totalYields++;
    if (base.pages.size === 0) {
      yieldsBeforeUpload++;
    }
  }
  expect(yieldsBeforeUpload).toBeGreaterThanOrEqual(2);
  expect(totalYields).toBeGreaterThan(yieldsBeforeUpload);
  expect(base.pages.size).toBeGreaterThan(1);

  let cappedInstances = 0;
  for (const id of base.pages.keys()) {
    cappedInstances += base.instanceCount(id);
    // Plan prewarm must not eagerly upload isometric summary or coarse detail pages.
    expect(id).not.toMatch(/:i(?:$|:)/);
    expect(id).not.toContain(':coarse');
  }
  // Compare with a generous budget to prove maxInstances: 256 actually bounded prewarm.
  const wideBase = renderer();
  drain(
    prepareGraphScene(
      complete,
      world,
      'pw-wide',
      undefined,
      { maxInstances: 65_536 },
      wideBase,
      undefined,
      'plan',
      undefined,
      prewarm,
    ),
  );
  let wideInstances = 0;
  for (const id of wideBase.pages.keys()) {
    wideInstances += wideBase.instanceCount(id);
  }
  expect(cappedInstances).toBeGreaterThan(0);
  expect(cappedInstances).toBeLessThanOrEqual(256);
  expect(cappedInstances).toBeLessThan(wideInstances);
  expect(base.pages.size).toBeLessThan(wideBase.pages.size);

  // Switching ViewMode after plan prewarm cleanly renders isometric without stale cached plan pages.
  const index = buildTargetIndex(complete.snapshot);
  const isoCamera = createViewportCamera({
    widthCss: 1280,
    heightCss: 720,
    mode: 'isometric',
    zoom: 8,
  });
  isoCamera.flyTo({ centerU, centerV, zoom: 8 }, 0);
  const lodFrame = frame(binding, index, isoCamera, base, true);
  const view = lodFrame.prepare(0, 0, true);
  const ids: string[] = [];
  const rows = lodFrame.append(view, ids);
  expect(rows).not.toBeNull();
  expect(rows!).toBeGreaterThan(0);
  expect(ids.length).toBeGreaterThan(0);
  const volumeOrSummaryIds = ids.filter((id) => !id.includes(':g'));
  expect(volumeOrSummaryIds.length).toBeGreaterThan(0);
  for (const id of volumeOrSummaryIds) {
    expect(id).not.toMatch(/:p(?:$|:)/);
    expect(id).not.toContain(':plan');
  }
});

it('renders valid heightEnvelope at MAX_VOLUME_EXTENT (2^32) in isometric and across plan -> isometric switch', () => {
  const maxHeight = 2 ** 32;
  const input: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'tall', containerId: 'root', heightEnvelope: maxHeight }],
    landmarks: [],
    edges: [],
  };
  const results = Array.from(produceGraph(readGraph(input), {}, Prisms)).filter(
    (d): d is NonNullable<typeof d> => d !== undefined,
  );
  const [overview, complete] = results;
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected overview and complete deliveries');
  }

  // Direct isometric preparation for both overview and complete plus full detail upload.
  const isoBase = renderer();
  const ovBinding = drain(
    prepareGraphScene(overview, world, 'max-ov', undefined, lod, isoBase, undefined, 'isometric'),
  );
  expect(ovBinding.bounds.maxHeightZ).toBe(maxHeight);
  const fullBinding = drain(
    prepareGraphScene(complete, world, 'max-full', undefined, lod, isoBase, undefined, 'isometric'),
  );
  fullBinding.lod.lazy!.ensureDetail(complete.model.root, 'isometric', FULL);
  expect(isoBase.pages.size).toBeGreaterThan(0);

  // Plan preparation followed by switching ViewMode to isometric.
  const planBase = renderer();
  const planBinding = drain(
    prepareGraphScene(complete, world, 'max-plan', undefined, lod, planBase, undefined, 'plan'),
  );
  const index = buildTargetIndex(complete.snapshot);
  const isoCamera = createViewportCamera({
    widthCss: 800,
    heightCss: 600,
    mode: 'isometric',
    zoom: 32,
  });
  isoCamera.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
  const lodFrame = frame(planBinding, index, isoCamera, planBase, true);
  const view = lodFrame.prepare(0, 0, true);
  const ids: string[] = [];
  const rows = lodFrame.append(view, ids);
  expect(rows).not.toBeNull();
  expect(rows!).toBeGreaterThan(0);
});
