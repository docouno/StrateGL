import { expect, it } from 'vitest';
import { buildHighlights, buildPyramidTargetIndex } from '../src/interaction/target-index.js';
import { buildLayoutPyramid, openPyramidPart } from '../src/layout.js';
import { COARSE, OPEN, SUMMARY } from '../src/layout/detail.js';
import type { RenderBackend, RenderOverlay } from '../src/render/backend.js';
import { createHighlights, type RuntimeHighlights } from '../src/runtime/highlights.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { preparePyramidScene, type PyramidBinding } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };

function fixture(selection = ['tower', 'B', 'A2']) {
  const graph = {
    ...summaryGraph(),
    landmarks: [{ id: 'tower', kind: 'marker', containerId: 'B', heightEnvelope: 9 }],
  };
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, (ref, data) => {
    buffers.set(ref.partId, data);
  });
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const entry = root.children.find((child) => child.summary.id === 'A')!;
  const part = openPyramidPart(buffers.get(entry.ref.partId)!, { kind: 'child', entry }, limits);
  const first = preparePyramidScene(root, world, 'tree', { maxInstances: 32_000 });
  first.install({ installSceneChunk() {} });
  const next = first.stage(new Map([[part.ref.partId, part]]));
  const live = new Map<string, RenderOverlay>();
  const writes: string[] = [];
  const removed: string[] = [];
  const backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'> = {
    setChunk(id, chunk) {
      if (chunk) {
        expect(live.has(id)).toBe(false);
      } else {
        expect(live.delete(id)).toBe(true);
        removed.push(id);
      }
    },
    setOverlay(id, overlay) {
      live.set(id, overlay!);
      writes.push(id);
    },
  };
  let serial = 0;
  function show(binding: PyramidBinding, previous?: RuntimeHighlights) {
    const { snapshot, overview, lod } = binding;
    const index = buildPyramidTargetIndex(snapshot);
    const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
    camera.fitBounds(binding.bounds, { durationMs: 0 });
    const { regions, regionByFragment } = snapshot.model;
    const views = createRegionView(index, overview);
    const overlay = createHighlights(
      backend,
      snapshot,
      world,
      'layer' + serial++ + '/',
      {},
      true,
      previous?.retained,
    );
    function draw(mode: 'plan' | 'isometric', focus: string | null = null, hideB = false) {
      const level = Uint8Array.from(regions, (r) =>
        hideB && r.id === 'B' ? 0 : r.children.length ? OPEN : r.rows.length ? COARSE : SUMMARY,
      );
      const view = views.prepare(camera, {
        active: regions.map((_, i) => i).filter((i) => level[i]),
        level,
        requiredInstances: null,
      });
      overlay.sync(buildHighlights(index, selection, null, focus, view.targets).targets);
      const ids: string[] = [];
      overlay.appendLod(view, mode, (i) => lod.ground[regionByFragment[i]!]!, 'mandatory', ids, 0);
      for (const id of ids) {
        expect(live.has(id)).toBe(true);
      }
      return ids;
    }
    return { overlay, draw };
  }
  return { first, next, part, show, live, writes, removed, backend };
}

it.each([true, false])(
  'keeps every prepared projection across delivery in plan (selection offscreen: %s)',
  (hideB) => {
    const { first, next, show, live, writes, removed } = fixture(['tower', 'B']);
    const active = show(first);
    const plan = active.draw('plan');
    const iso = active.draw('isometric');
    expect(new Set([...plan, ...iso]).size).toBe(3);
    expect(active.draw('plan', null, true)).toEqual([]);
    writes.length = 0;
    const staged = show(next, active.overlay);
    expect(staged.draw('plan', null, hideB)).toEqual(hideB ? [] : plan);
    active.overlay.dispose();
    expect(removed).toEqual([]);
    expect(staged.draw('isometric')).toEqual(iso);
    expect(staged.draw('plan')).toEqual(plan);
    expect(writes).toEqual([]);
    staged.overlay.sync([]);
    expect(live.size).toBe(0);
    staged.overlay.dispose();
  },
);

it('rolls back a hidden selection without preparing the unopened projection', () => {
  const { first, next, show, live, writes, removed } = fixture(['tower', 'B']);
  const active = show(first);
  const plan = active.draw('plan');
  writes.length = 0;
  const staged = show(next, active.overlay);
  expect(staged.draw('isometric', null, true)).toEqual([]);
  staged.overlay.dispose();
  expect(active.draw('plan')).toEqual(plan);
  expect(writes).toEqual([]);
  expect(removed).toEqual([]);
  active.overlay.dispose();
  expect(live.size).toBe(0);
});

it.each(['plan', 'isometric'] as const)(
  'retains a selected %s landmark and its field as packet delivery renumbers both',
  (mode) => {
    const { first, next, part, show, live, writes, removed, backend } = fixture();
    expect(next.snapshot.ranks.get('tower')).not.toBe(first.snapshot.ranks.get('tower'));
    const active = show(first);
    const before = active.draw(mode);
    expect(before).toHaveLength(2);
    writes.length = 0;
    const staged = show(next, active.overlay);
    const added = staged.draw(mode).filter((id) => !before.includes(id));
    // The only new contour belongs to A2, a child of the arriving packet.
    expect(added).toHaveLength(1);
    expect(writes).toEqual(added);
    active.overlay.dispose();
    expect(removed).toEqual([]);
    next.evict(part.ref.partId, backend as RenderBackend);
    const smaller = show(next.stage(new Map()), staged.overlay);
    expect(smaller.draw(mode)).toEqual(before);
    expect(writes).toEqual(added);
    staged.overlay.dispose();
    expect(removed).toEqual(added);
    smaller.overlay.dispose();
    expect(live.size).toBe(0);
  },
);

it('rolls back new roles and variants without invalidating the presented selection', () => {
  const { first, next, show, live, writes, removed } = fixture();
  const active = show(first);
  const before = active.draw('plan');
  writes.length = 0;
  const staged = show(next, active.overlay);
  staged.draw('isometric');
  expect(writes).toHaveLength(2);
  const changed = staged.draw('plan', 'tower');
  const focused = changed.find((id) => live.get(id)!.polylines[0]!.dash)!;
  expect(focused).toBeDefined();
  expect(before).not.toContain(focused);
  staged.overlay.dispose();
  expect(new Set(removed)).toEqual(new Set(writes));
  writes.length = 0;
  expect(active.draw('plan')).toEqual(before);
  expect(writes).toEqual([]);
  active.overlay.dispose();
  expect(live.size).toBe(0);
});

it('discards a failed contour before a new packet inherits the selection', () => {
  const { first, next, show, live, backend } = fixture(['tower']);
  const active = show(first);
  expect(active.draw('plan')).toHaveLength(1);
  const upload = backend.setOverlay.bind(backend);
  backend.setOverlay = (id, overlay) => {
    upload(id, overlay);
    throw new Error('Failed contour upload');
  };
  expect(() => active.draw('isometric')).toThrow('Failed contour upload');
  expect(live.size).toBe(0);
  backend.setOverlay = upload;

  const staged = show(next, active.overlay);
  expect(staged.draw('isometric')).toHaveLength(1);
  active.overlay.dispose();
  expect(staged.draw('plan')).toHaveLength(1);
  staged.overlay.dispose();
  expect(live.size).toBe(0);
});
