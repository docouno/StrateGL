import { expect, it } from 'vitest';
import { pickScene } from '../src/interaction/pick.js';
import {
  buildHighlights,
  buildOverviewTargets,
  buildTargetIndex,
  type TargetIndex,
} from '../src/interaction/target-index.js';
import { encodeEdges } from '../src/layout/edges.js';
import type { LayoutOptions } from '../src/layout/model.js';
import { drain } from '../src/layout/steps.js';
import { produceGraph } from '../src/progressive/delivery.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { SEGMENT_STRIDE, type ChunkData } from '../src/render/descriptors.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createLodFrame } from '../src/runtime/lod-pages.js';
import { prepareGraphScene, type SceneBinding } from '../src/runtime/scene.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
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
  const results = produceGraph({ ...input, edges: drain(encodeEdges(input)) }, options);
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
          { ...binding.lod!, budget },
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
    expect(root.overview!.index).toBe(first.overviewIndex);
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
    expect(resident.overview!.index).toBe(second.overviewIndex);
    expect(resident.overview!.model).toBe(second.model);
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
    return binding.lod!.ground[binding.overview!.model.root]!;
  });
  expect(pages[0]).toEqual(pages[1]);
  expect(pages[0]!.length).toBeGreaterThan(1);
  let area = 0;
  for (const { bounds, origin: anchor } of pages[0]!) {
    expect(anchor[0]).toBe(bounds.minU);
    expect(anchor[1]).toBe(bounds.minV);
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
