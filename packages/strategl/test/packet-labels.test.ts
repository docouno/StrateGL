import { expect, it, vi } from 'vitest';
import { buildPyramidTargetIndex } from '../src/interaction/target-index.js';
import * as font from '../src/labels/font.js';
import { DynamicText } from '../src/labels/dynamic-text.js';
import { createLabelPlacer } from '../src/labels/placement.js';
import { TextCache } from '../src/labels/text-cache.js';
import { openPyramidPart, type LayoutGraph } from '../src/layout.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { readPyramidPart } from '../src/layout/pyramid-codec.js';
import * as values from '../src/layout/label-value.js';
import type { RenderBackend } from '../src/render/backend.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { preparePyramidScene, type PyramidBinding } from '../src/runtime/scene.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { broad, packets, summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const lod = { maxInstances: 32_000 };
const backend = { installSceneChunk() {}, visitPages() {}, setChunk() {} };
const renderer = backend as unknown as RenderBackend;
const masks = { masks: [], maskCount: 0 };
const byId = (id: string) => ({ text: id, priority: 1 });
const origin = { u: 2 ** 52, v: -(2 ** 52) };
const single: LayoutGraph = {
  containers: [{ id: 'R', parentId: null }],
  nodes: [{ id: 'a', containerId: 'R', heightEnvelope: 4, attributes: { metric: 0 } }],
  landmarks: [{ id: 'z', containerId: 'R', kind: 'marker', heightEnvelope: 0 }],
  edges: [],
};

function cut(binding: PyramidBinding, camera: ViewportCamera, level: number[]) {
  const view = createRegionView(buildPyramidTargetIndex(binding.snapshot), binding.overview);
  return view.prepare(camera, {
    level: Uint8Array.from(level),
    active: [...level.keys()],
    requiredInstances: null,
  });
}

function candidates(binding: PyramidBinding, camera: ViewportCamera, view: RegionView) {
  const labels = binding.labels!;
  const count = labels.collect(camera, [], 'coarse', view);
  return Array.from({ length: count }, (_, i) => labels.at(i));
}

function frame(camera: ViewportCamera) {
  return { camera, background: [0, 0, 0, 1] as const, chunks: [] };
}

it.each(['plan', 'isometric'] as const)(
  'uses the exact %s height and row even when the peak has an object address',
  (mode) => {
    const { root } = packets(single, byId, origin);
    const scene = preparePyramidScene(root, world, 'map', lod);
    scene.install(backend);
    const camera = createViewportCamera({
      mode,
      zoom: 80,
      centerU: origin.u + 4,
      centerV: origin.v + 4,
      widthCss: 1280,
      heightCss: 720,
    });
    const summary = cut(scene, camera, [SUMMARY]);
    expect(scene.snapshot.peakAddresses[0]?.source).toBe('object');
    expect(summary.detailAt(scene.snapshot.ranks.get(root.summary.peak!.id)!)).toBe('coarse');
    expect(candidates(scene, camera, summary).map((o) => o.label.id)).toEqual(['R']);
    const placer = createLabelPlacer();
    for (const level of [COARSE, FULL]) {
      const view = cut(scene, camera, [level]);
      const [mark, node] = candidates(scene, camera, view);
      expect(mark!.label.id).toBe('z');
      expect(node!.label.id).toBe('a');
      const row = root.objects.find((o) => o.id === 'a')!;
      expect(row.height).toBeLessThan(row.heightEnvelope);
      const scale = mode === 'plan' ? 80 : 40;
      const u = row.u - camera.centerU + 0.5;
      const v = row.v - camera.centerV + 0.5;
      expect(node!.x).toBe(640 + scale * (mode === 'plan' ? u : u - v));
      expect(node!.y).toBeCloseTo(
        360 + scale * (mode === 'plan' ? v : (u + v) / 2 - Math.sqrt(1.5) * row.height),
      );
      const draw = (budget: number) =>
        placer.prepare(scene.labels!, backend, frame(camera), masks, [], 'coarse', view, budget);
      expect(draw(2).screenCount).toBe(0);
      expect(draw(3).screenCount).toBe(3);
      placer.commit();
      expect(mark!.shown).toBeDefined();
      expect(node!.shown).toBeUndefined();
      draw(0);
      placer.discard();
      expect(mark!.shown).toBeDefined();
      placer.clearShown();
      expect(mark!.shown).toBeUndefined();
      // Seeing an ID or a rank alone cannot authorize an exact label.
      const wrongRow = {
        ...view,
        targets: {
          ...view.targets,
          address: (rank: number) => ({ ...view.targets.address!(rank)!, row: 9 }),
        },
      };
      expect(candidates(scene, camera, wrongRow)).toEqual([]);
      expect(candidates(scene, camera, { ...view, ownerAt: () => -1 })).toEqual([]);
    }
  },
);

it('binds only the active physical owners across nested, direct and grouped parts', () => {
  const priority = (id: string) => (id === 'A1' ? 1 : id.length % 2);
  for (const graph of [summaryGraph(), broad(23)]) {
    const { root, parts } = packets(graph, (id) => ({ text: id, priority: priority(id) }));
    const base = preparePyramidScene(root, world, 'map', lod);
    base.install(backend);
    const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
    camera.fitBounds(base.bounds, { durationMs: 0 });
    const scene = base.stage(parts);
    scene.install(backend);
    const { regions } = scene.snapshot.model;
    const level = regions.map((r) => (r.children.length ? OPEN : SUMMARY));
    const names = (codes: number[]) =>
      candidates(scene, camera, cut(scene, camera, codes)).map((o) => o.label.id);
    const sorted = (ids: string[]) =>
      ids.sort((a, b) => priority(b) - priority(a) || (a < b ? -1 : a > b ? 1 : 0));
    expect(names(level)).toEqual(
      sorted(regions.filter((r) => !r.children.length && r.kind === 'primary').map((r) => r.id)),
    );
    expect(names(level.map((l) => (l === SUMMARY ? COARSE : l)))).toEqual(
      sorted(graph.nodes.map((row) => row.id)),
    );
    if (graph.containers.length === 5) {
      const region = (id: string) => regions.findIndex((r) => r.id === id);
      const mixed: number[] = level.slice();
      mixed[region('B')] = COARSE;
      const all = names(mixed);
      expect(all).toContain('n12');
      expect(all).not.toContain('B');
      expect(all[0]).toBe('A1');
      expect(all.at(-1)).toBe('A2');
      expect(all).not.toContain('n0');
    }
  }
});

it('charges and releases shared metrics exactly with installed packets, including cancelled stages', () => {
  const { root, parts } = packets(summaryGraph(), (id, kind) => {
    if (kind === 'container') {
      return { text: id, priority: 0 };
    }
    if (id === 'n13' || id === 'n1') {
      return { text: 'باب', priority: 3 };
    }
    return undefined;
  });
  const scene = preparePyramidScene(root, world, 'map', lod);
  expect(scene.labels).toBeUndefined();
  scene.install(backend);
  const { cache } = scene.labels!;
  expect(cache.size).toBe(3);
  const b = root.children.find((c) => c.summary.id === 'B')!.ref.partId;
  const chunk = new Map([[b, parts.get(b)!]]);
  const rejected = scene.stage(chunk);
  rejected.rollback(renderer);
  expect(cache.has('باب')).toBe(false);
  const addition = scene.stage(chunk);
  addition.install(backend);
  addition.install(backend);
  expect(cache.hasDynamic).toBe(true);
  addition.rollback(renderer);
  expect(cache.has('باب')).toBe(false);
  // A text-only retry leaves the page installed before its view was published.
  scene.stage(chunk).install(backend);
  expect(scene.snapshot.parts.has(b)).toBe(false);
  scene.evict(b, renderer);
  expect(cache.has('باب')).toBe(false);
  const full = scene.stage(parts);
  full.install(backend);
  full.commit(renderer);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
  camera.fitBounds(full.bounds, { durationMs: 0 });
  const levels = full.snapshot.model.regions.map((r) => (r.children.length ? OPEN : COARSE));
  const view = cut(full, camera, levels);
  const [aName, bName] = candidates(full, camera, view);
  expect(aName!.text).toBe(bName!.text);
  expect(aName!.text!.refs).toBe(2);
  const dynamic = new DynamicText({} as HTMLElement, () => {});
  const measure = vi.spyOn(dynamic, 'measure').mockReturnValueOnce(null).mockReturnValue(undefined);
  const placer = createLabelPlacer();
  placer.prepare(full.labels!, backend, frame(camera), masks, [], 'coarse', view, 32_000, dynamic);
  placer.commit();
  expect(measure).toHaveBeenCalledOnce();
  const next = full.stage(parts);
  next.install(backend);
  const again = cut(next, camera, levels);
  placer.prepare(next.labels!, backend, frame(camera), masks, [], 'coarse', again, 32_000, dynamic);
  expect(measure).toHaveBeenCalledTimes(2);
  expect(candidates(next, camera, again)[0]).toBe(aName);
  next.evict(b, renderer);
  expect(candidates(next, camera, again)).toEqual([aName]);
  expect(bName!.text).toBeUndefined();
  expect(aName!.text!.refs).toBe(1);
  expect(cache.has('B')).toBe(true);
  expect(cache.has('باب')).toBe(true);
  next.evict([...parts.values()].find((p) => p.summary.id === 'A1')!.ref.partId, renderer);
  expect(candidates(next, camera, again)).toEqual([]);
  expect(cache.has('باب')).toBe(false);
  expect(cache.hasDynamic).toBe(false);
  next.release(renderer);
  expect(cache.size).toBe(0);
});

it('shares one base measurement across 257 owners and two sizes, without large warm allocations', () => {
  const text = 'A'.repeat(100_000);
  const graph = {
    ...single,
    landmarks: [],
    nodes: Array.from({ length: 256 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
  };
  const { root, parts } = packets(graph, () => ({ text, priority: 0 }));
  expect(root.children).toHaveLength(0);
  expect(root.labels).toHaveLength(257);
  expect(root.ref.byteLength).toBeLessThan(400_000);
  const checked = vi.spyOn(values, 'checkLabelText');
  const bytes = readPyramidPart(root).index.boxes.buffer.slice(0);
  openPyramidPart(
    bytes,
    { kind: 'root', ref: root.ref },
    { maxBytes: 2_097_152, maxRecords: 32_768 },
  );
  expect(checked).toHaveBeenCalledOnce();
  const classify = vi.spyOn(font, 'isBaseText');
  const measure = vi.spyOn(font, 'measureLabel');
  const scene = preparePyramidScene(root, world, 'map', lod);
  scene.install(backend);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
  camera.fitBounds(scene.bounds, { durationMs: 0 });
  const placer = createLabelPlacer();
  function paint(binding: PyramidBinding, level: number) {
    const view = cut(binding, camera, [level]);
    const batch = placer.prepare(
      binding.labels!,
      backend,
      frame(camera),
      masks,
      [],
      'coarse',
      view,
      lod.maxInstances,
    );
    placer.commit();
    return batch.screenCount;
  }
  expect(paint(scene, SUMMARY)).toBe(0);
  expect(paint(scene, COARSE)).toBe(0);
  expect(scene.labels!.at(0).text!.refs).toBe(257);
  const sizes: number[] = [];
  try {
    for (const Type of [
      Float32Array,
      Float64Array,
      Int32Array,
      Uint32Array,
      Uint8Array,
      ArrayBuffer,
    ]) {
      vi.stubGlobal(
        Type.name,
        new Proxy(Type, {
          construct(target, args) {
            const result = Reflect.construct(target, args) as ArrayBuffer;
            if (result.byteLength >= 4096) {
              sizes.push(result.byteLength);
            }
            return result;
          },
        }),
      );
    }
    const next = scene.stage(parts);
    next.install(backend);
    expect(paint(next, COARSE)).toBe(0);
    expect(paint(next, SUMMARY)).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(sizes).toEqual([]);
  expect(checked).toHaveBeenCalledOnce();
  expect(classify).toHaveBeenCalledOnce();
  expect(measure).toHaveBeenCalledOnce();
});

it('looks up each shared name once per decoded terminal and releases it by reference', () => {
  const long = 'Ф'.repeat(100_000);
  const short = '東京';
  const graph = {
    ...broad(2),
    nodes: Array.from({ length: 512 }, (_, i) => ({
      id: 'n' + i,
      containerId: i < 256 ? 'c0' : 'c1',
    })),
  };
  const { root, parts } = packets(graph, (id, kind) => ({
    text: kind === 'node' && Number(id.slice(1)) % 2 === 0 ? long : short,
    priority: 0,
  }));
  const base = preparePyramidScene(root, world, 'map', lod);
  base.install(backend);
  const { cache } = base.labels!;
  const reads = vi.spyOn(cache['entries'], 'get');
  const scene = base.stage(parts);
  scene.install(backend);
  scene.commit(renderer);
  // Both terminals refer to the same two strings in their own dictionaries.
  expect(reads.mock.calls.length).toBe(4);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
  camera.fitBounds(scene.bounds, { durationMs: 0 });
  const owners = candidates(scene, camera, cut(scene, camera, [OPEN, COARSE, COARSE]));
  const shared = owners.find((o) => o.label.text === short)!.text!;
  expect(owners).toHaveLength(512);
  expect(shared.title!.refs).toBe(3);
  expect(shared.normal!.refs).toBe(256);
  reads.mockClear();
  scene.evict(root.children[0]!.ref.partId, renderer);
  expect(shared.normal!.refs).toBe(128);
  expect(cache.size).toBe(2);
  scene.evict(root.children[1]!.ref.partId, renderer);
  expect(shared.normal).toBeUndefined();
  expect(shared.refs).toBe(3);
  expect(cache.has(long)).toBe(false);
  scene.release(renderer);
  expect(reads.mock.calls.length).toBe(0);
  expect(shared.refs).toBe(0);
  expect(shared.title).toBeUndefined();
  expect(cache.size).toBe(0);
});

it('keeps platform metrics per size and snapshots previous cache values without retaining its owners', () => {
  const prior = new TextCache();
  const title = { kind: 'container', id: 't', text: '東京', priority: 0 } as const;
  const node = { ...title, kind: 'node' } as const;
  const entry = prior.add(title);
  expect(prior.add(node)).toBe(entry);
  entry.normal!.revision = 7;
  entry.title!.revision = 9;
  const next = new TextCache();
  const copy = next.add(node, prior);
  expect(copy.normal!.revision).toBe(7);
  expect(copy.title).toBeUndefined();
  expect(copy.normal).not.toBe(entry.normal);
  prior.remove(node, entry);
  expect(entry.normal).toBeUndefined();
  expect(prior.has(node.text)).toBe(true);
  prior.clear();
  expect(next.has(node.text)).toBe(true);
  expect(copy.refs).toBe(1);
});
