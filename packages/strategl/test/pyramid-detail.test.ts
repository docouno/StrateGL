import { expect, it } from 'vitest';
import { pickScene } from '../src/interaction/pick.js';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type LayoutOptions,
  type PyramidObject,
  type PyramidPart,
} from '../src/layout.js';
import { COARSE, OPEN, SUMMARY } from '../src/layout/detail.js';
import { preparePyramidScene } from '../src/runtime/scene.js';
import { createSelector, type Selection } from '../src/runtime/selector.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { drawPrepared } from './lod-draws.js';
import { summaryGraph } from './summary-fixture.js';

const world = compileWorldPack(Prisms);
const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };

function delivery(graph: LayoutGraph, layout: LayoutOptions = {}) {
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version, layout }, (part, buffer) => {
    buffers.set(part.partId, buffer);
  });
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const loaded = new Map<number, PyramidPart>([[ref.partId, root]]);
  function open(parent: PyramidPart, row = 0) {
    const entry = parent.children[row]!;
    const id = entry.ref.partId;
    const child = openPyramidPart(buffers.get(id)!, { kind: 'child', entry }, limits);
    loaded.set(id, child);
    return child;
  }
  function project() {
    const binding = preparePyramidScene(root, world, 'tree', { maxInstances: 32_000 });
    return drawPrepared(binding.stage(loaded));
  }
  return { root, project, loaded, open };
}

it.each(['plan', 'isometric'] as const)(
  'requests only eligible %s frontiers and skips empty primaries',
  (mode) => {
    const graph = summaryGraph();
    const { project, root } = delivery({
      ...graph,
      containers: [...graph.containers, { id: 'empty', parentId: 'R' }],
    });
    const cold = project();
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    camera.fitBounds(cold.binding.bounds, { durationMs: 0 });
    const draw = cold.replay(camera, 1);
    const first = draw();
    expect(first.lod.used).toEqual([root.ref.partId]);
    const nonempty = root.children.filter((c) => c.summary.count > 0);
    expect(new Set(first.lod.demand)).toEqual(new Set(nonempty.map((c) => c.ref.partId)));
    const leaf = nonempty.find((entry) => entry.summary.id === 'B')!;
    const { u, v } = leaf.summary.peak!;
    camera.flyTo({ centerU: u, centerV: v, zoom: 2048 }, 0);
    expect(draw().lod.demand).toEqual([leaf.ref.partId]);
    camera.flyTo({ centerU: u, centerV: v, zoom: 0.01 }, 0);
    expect(draw().lod.demand).toEqual([]);
  },
);

it('remaps both sides and their elapsed time when an earlier sibling arrives', () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'left', parentId: 'root' },
      { id: 'right', parentId: 'root' },
      { id: 'A', parentId: 'left' },
      { id: 'B', parentId: 'right' },
    ],
    nodes: Array.from({ length: 8 }, (_, i) => ({ id: 'n' + i, containerId: i < 4 ? 'A' : 'B' })),
    landmarks: [],
    edges: [],
  };
  const { root, open, project, loaded } = delivery(graph);
  const cold = project();
  const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720 });
  camera.fitBounds(cold.binding.bounds, { durationMs: 0 });
  const start = cold.replay(camera, 1)(0);
  const late = open(root, 1);
  const leaf = open(late);
  const precise = leaf.objects.find((row) => row.id !== leaf.summary.peak!.id)!;
  const partial = project();
  const draw = partial.replay(camera, 1, 32_000, { history: start.lod.history! });
  expect(draw(10).view.targets.visible(precise.id)).toBe(false);
  const mid = draw(145);
  expect(mid.blend).toMatchObject({ active: 'b', weightB: 0.75 });
  expect(mid.view.targets.visible(precise.id)).toBe(true);
  const early = open(root);
  open(early);
  const full = project();
  const before = partial.binding.snapshot.regionByPart.get(late.ref.partId)!;
  const after = full.binding.snapshot.regionByPart.get(late.ref.partId)!;
  expect(after).toBeGreaterThan(before);
  const continueDraw = full.replay(camera, 2, 32_000, { history: mid.lod.history! });
  const next = continueDraw(154);
  expect(next.blend).toMatchObject({ active: 'b', weightB: Math.fround(144 / 180) });
  expect(next.view.targets.visible(precise.id)).toBe(true);
  expect(next.view.level[after]).toBe(OPEN);
  expect(next.view.level[after + 1]).toBe(COARSE);
  expect(new Set(next.lod.used)).toEqual(new Set(loaded.keys()));
  expect(next.lod.used.length).toBe(loaded.size);
  expect(continueDraw(540).view.visibleInstances).toBe(8);
});

it.each(['plan', 'isometric'] as const)(
  'charges the confirmed %s focus once and keeps the previous representative until handoff',
  (mode) => {
    const { project, loaded, open } = delivery(summaryGraph());
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    const first = project();
    camera.fitBounds(first.binding.bounds, { durationMs: 0 });
    const old = {
      intent: { id: null, revision: 1 },
      focusOrigin: 'n1',
      reveal: null,
      focusAncestors: ['A1', 'A', 'R'],
      selectionRevision: 0,
      selected: new Set<string>(),
    };
    const cold = first.replay(camera, 1, 32_000, { interaction: old })(0);
    expect(first.index.slots.has('n1')).toBe(false);
    expect(cold.lod.focusId).toBe('A');
    expect(cold.count).toBe(cold.choice.cost);

    for (const part of loaded.values()) {
      for (let i = 0; i < part.children.length; i++) {
        open(part, i);
      }
    }
    const full = project();
    const interaction = {
      intent: { id: 'n13', revision: 2 },
      focusOrigin: null,
      focusAncestors: [],
      reveal: 'n13',
      selectionRevision: 0,
      selected: new Set<string>(),
    };
    const exact = full.replay(camera, 1, 32_000, { interaction })();
    expect(exact.lod.focusId).toBe('n13');
    expect(exact.lod.focusedReveal).toBe(true);
    const price = exact.choice.cost;
    expect(exact.count).toBe(price);
    const shared = full.replay(camera, 1, 32_000, {
      interaction: { ...interaction, selectionRevision: 1, selected: new Set(['n13']) },
    })();
    expect(shared.choice.cost).toBe(price);

    const reduced = delivery({
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: 60 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
      edges: [],
      landmarks: [],
    }).project();
    const minimum = reduced.replay(camera, 2, 32_000, { interaction })().choice.cost;
    const at = reduced.replay(camera, 2, minimum, { interaction })();
    expect(at.lod.focusedReveal).toBe(true);
    expect(at.count).toBe(minimum);
    const under = reduced.replay(camera, 2, minimum - 1, { interaction })();
    expect(under.lod.focusId).toBeNull();
    expect(under.lod.focusedReveal).toBe(false);
    expect(under.lod.revealDeferred).toBe(true);

    const handoff = full.replay(camera, 1, 32_000, {
      interaction: { ...interaction, focusOrigin: 'A' },
      history: cold.lod.history!,
    });
    handoff(10);
    expect(handoff(100).lod.focusId).toBe('A');
    expect(handoff(101).lod.focusId).toBe('n13');
  },
);

it('probes a clipped technical frontier without publishing a speculative step', () => {
  const { root, project } = delivery({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 4096 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  });
  const first = root.children[0]!;
  const { maxU, maxV } = first.summary.bounds;
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 90,
    heightCss: 90,
    zoom: 8,
    centerU: maxU - 10,
    centerV: maxV - 10,
  });
  const start = project().replay(camera, 1)();
  expect(start.choice.active).toEqual([0]);
  expect(start.lod.demand).toContain(first.ref.partId);
});

it('continues past invisible intermediate summaries to a late exact roof', () => {
  const { root, project, open } = delivery(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'A' },
      ],
      nodes: [28, 23, 29].map((heightEnvelope, i) => ({
        id: 'n' + i,
        containerId: 'B',
        heightEnvelope,
        footprint: [1, 1],
        attributes: { metric: 0 },
      })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const cold = project();
  const a = open(root);
  const mid = project();
  const b = open(a);
  const exact = project();
  const roof = b.objects.find((o) => o.id === 'n0')!;
  const offset = 0.2 - Math.sqrt(1.5) * roof.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    zoom: 8192,
    centerU: roof.u + offset,
    centerV: roof.v + offset,
  });
  const start = cold.replay(camera, 1)();
  expect(start.choice.active).toEqual([]);
  expect(start.lod.demand).toEqual([a.ref.partId]);
  expect(start.view.targets.unsupported).toBe(true);
  const draw = mid.replay(camera, 1);
  const pending = draw();
  expect(pending.choice.active).toEqual([]);
  expect(pending.lod.demand).toEqual([b.ref.partId]);
  expect(pending.view.targets.unsupported).toBe(true);
  const final = exact.replay(camera, 1)();
  expect([...final.view.level]).toEqual([OPEN, OPEN, COARSE]);
  expect(final.view.targets.visible('n0')).toBe(true);
  expect(final.lod.demand).toEqual([]);
  expect(final.view.targets.unsupported).toBe(false);
  const interaction = {
    intent: { id: 'n0', revision: 1 },
    focusOrigin: 'n0',
    reveal: null,
    focusAncestors: ['B', 'A', 'R'],
    selectionRevision: 0,
    selected: new Set<string>(),
  };
  const focused = exact.replay(camera, 1, 32_000, { interaction })();
  expect(focused.lod.focusId).toBe('n0');
  expect(focused.count).toBeGreaterThan(final.count!);
  expect(exact.replay(camera, 1, focused.count!, { interaction })().count).toBe(focused.count);
  expect(
    exact.replay(camera, 1, focused.count! - 1, { interaction })().view.targets.unsupported,
  ).toBe(true);
  const selector = createSelector(exact.index, exact.binding.snapshot.model);
  const prices = {
    cost: (i: number, level: number) =>
      level === SUMMARY ? (i === 0 ? 1 : 1000) : level === COARSE ? 50 : 0,
  };
  const noFocus = { id: null, revision: 0 };
  const over = selector.select(camera, 51, noFocus, prices);
  expect(over.requiredInstances).toBe(52);
  expect(over.active).toEqual([]);
  expect(selector.select(camera, 52, noFocus, prices).cost).toBe(50);
  camera.flyTo({ centerU: -1000, centerV: -1000, zoom: 8192 }, 0);
  const outside = draw();
  expect(outside.view.targets.slots.length).toBe(0);
  expect(outside.view.targets.unsupported).toBe(false);
});

function roofBranches(a: number[], b: number[], depth = 1) {
  const chain = Array.from({ length: depth }, (_, i) => ({
    id: 'A' + i,
    parentId: i ? 'A' + (i - 1) : 'R',
  }));
  return delivery(
    {
      containers: [{ id: 'R', parentId: null }, ...chain, { id: 'B', parentId: 'R' }],
      nodes: [...a, ...b].map((heightEnvelope, i) => ({
        id: 'n' + i,
        containerId: i < a.length ? chain.at(-1)!.id : 'B',
        heightEnvelope,
        footprint: [1, 1],
        attributes: { metric: 0 },
      })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
}

it('keeps an exact roof when a retained intermediate summary starts fitting the budget', () => {
  const heights = {
    C: [239, 245, 278],
    D: [251, 276, 266, 276, 281, 275, 261],
    E: [267, 242, 247, 258, 250, 278, 281, 262, 255, 259],
  };
  const { loaded, open, project } = delivery(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'R' },
        { id: 'C', parentId: 'A' },
        { id: 'D', parentId: 'C' },
        { id: 'E', parentId: 'D' },
        { id: 'F', parentId: 'A' },
      ],
      nodes: Object.entries(heights).flatMap(([containerId, rows]) =>
        rows.map((heightEnvelope, i) => ({
          id: containerId + i,
          containerId,
          heightEnvelope,
          attributes: { metric: 0 },
        })),
      ),
      edges: [],
      landmarks: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  for (const part of loaded.values()) {
    for (let i = 0; i < part.children.length; i++) {
      open(part, i);
    }
  }
  const probe = project();
  const roof = probe.binding.snapshot.objects.find((row) => row.id === 'D2')!;
  const offset = 0.5 - Math.sqrt(1.5) * roof.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: roof.u + offset,
    centerV: roof.v + offset,
    zoom: 8192,
  });
  const interaction = {
    intent: { id: null as string | null, revision: 0 },
    focusOrigin: null as string | null,
    reveal: null,
    focusAncestors: ['D', 'C', 'A', 'R'],
    selectionRevision: 0,
    selected: new Set<string>(),
  };
  // A costs 11 plus one row of reserve on entry and 11 on replay.
  // C still costs 12, but the complete path down to D2 costs only seven.
  const draw = probe.replay(camera, 1, 11, { interaction });
  for (const now of [0, 10, 100, 200]) {
    const { count, blend, view, choice } = draw(now);
    expect(count).toBe(7);
    expect(blend).toBeUndefined();
    expect(choice.deferredExpansions).toBe(0);
    expect(view.visibleInstances).toBe(1);
    expect(pickScene(probe.binding, camera, 320, 210, 'coarse', undefined, view)).toMatchObject({
      id: roof.id,
      address: { source: 'object' },
    });
  }

  // Its six-row outline forces a fallback only as far as D.
  interaction.intent = { id: roof.id, revision: 1 };
  interaction.focusOrigin = roof.id;
  const fallback = draw();
  expect(fallback.count).toBe(5);
  expect(fallback.lod.focusId).toBe('D');
  expect(fallback.choice.deferredExpansions).toBe(1);
  interaction.intent = { id: null, revision: 2 };
  interaction.focusOrigin = null;
  expect(draw().view.targets.visible(roof.id)).toBe(true);
});

function retainedRoofs(loadSibling: boolean) {
  const { root, project, open } = roofBranches([280, 281], [286], 3);
  const sibling = root.children.find((entry) => entry.summary.id === 'B')!;
  const first = open(
    root,
    root.children.findIndex((entry) => entry.summary.id === 'A0'),
  );
  const terminal = open(open(first));
  if (loadSibling) {
    open(root, root.children.indexOf(sibling));
  }
  const { u, v, height } = root.summary.peak!;
  const offset = 0.5 - Math.sqrt(1.5) * height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: u + offset,
    centerV: v + offset,
    zoom: 10,
  });
  const probe = project();
  const { model, regionByPart } = probe.binding.snapshot;
  const selector = createSelector(probe.index, model);
  const leaf = regionByPart.get(terminal.ref.partId)!;
  return { selector, model, camera, leaf, sibling };
}

it('waits for the complete retained path to fit before requesting its unloaded sibling', () => {
  const { selector, model, camera, leaf, sibling } = retainedRoofs(false);
  const measure = (summary: number, exact: number, previous?: Selection) =>
    selector.select(
      camera,
      50,
      { id: null, revision: 0 },
      {
        cost(i, level) {
          if (level === SUMMARY) {
            return i === model.root || model.regions[i]!.id === 'B' ? 1 : summary;
          }
          return level === COARSE ? exact : 0;
        },
      },
      previous,
    );
  const warm = measure(20, 10);
  expect(warm.level[leaf]).toBe(COARSE);
  const refused = measure(70, 50, warm);
  expect(refused.active).toEqual([model.root]);
  expect(refused.deferredExpansions).toBe(1);
  expect(selector.coverage.deferred).toEqual([model.regions[model.root]!.partId]);
  expect(selector.demand).toEqual([]);
  const restored = measure(70, 49, warm);
  expect(restored.cost).toBe(50);
  expect(restored.level[leaf]).toBe(COARSE);
  expect(restored.openOrder[leaf]).toBe(4);
  expect(restored.fullOrder[leaf]).toBe(0);
  expect(selector.demand).toEqual([sibling.ref.partId]);
});

it('retries the focused path when a sibling pays for their shared ancestor', () => {
  const { selector, model, camera, leaf } = retainedRoofs(true);
  const measure = (summary: number, previous?: Selection) =>
    selector.select(
      camera,
      50,
      { id: 'n0', revision: 1 },
      {
        cost(i, level) {
          if (level === SUMMARY) {
            return i === model.root ? 1 : summary;
          }
          return level === COARSE ? (i === leaf ? 20 : 5) : 0;
        },
      },
      previous,
    );
  // The two summaries cost 70. Opening A first would still cost 55.
  // B fits at 40, up from one for the root. A and B together cost 25.
  let choice = measure(20);
  for (let i = 0; i < 3; i++) {
    choice = measure(35, choice);
    expect(choice.level[leaf]).toBe(COARSE);
    expect(choice.cost).toBe(25);
    expect(choice.deferredExpansions).toBe(0);
  }
});

it('retries a step that hid the only visible roof as soon as its sibling supplies one', () => {
  const { root, project, loaded, open } = roofBranches(
    [280, 230, 281],
    [282, 279, 279, 279, 279, 279, 265, 265, 265, 265, 265, 279, 265],
  );
  const cold = project();
  const b = open(root, 0);
  const onlyB = project();
  const a = open(root, 1);
  const both = project();
  loaded.delete(b.ref.partId);
  const onlyA = project();
  const roof = a.objects.find((o) => o.id === 'n0')!;
  const shift = 0.2 - Math.sqrt(1.5) * roof.height - 408 / 32;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: roof.u + shift - 4.1,
    centerV: roof.v + shift + 4.1,
    zoom: 32,
  });
  // B's block clips the corner. Only A's exact roof lets B drop its block.
  for (const prior of [onlyB, cold, onlyA]) {
    const before = prior.replay(camera, 1)();
    const hit = pickScene(prior.binding, camera, 629, 415, 'coarse', undefined, before.view);
    expect(hit).toMatchObject({ kind: 'container', id: 'B' });
    const frame = both.replay(camera, 1, 32_000, { history: before.lod.history! })();
    expect([...frame.view.level]).toEqual([OPEN, COARSE, COARSE]);
    expect(frame.count).toBe(16);
    for (const id of ['n10', 'n11', 'n12']) {
      expect(frame.view.targets.visible(id)).toBe(true);
    }
    const after = pickScene(both.binding, camera, 629, 415, 'coarse', undefined, frame.view);
    expect(after).toMatchObject({ kind: 'background' });
  }
});

function repeatedPeak(depth: number) {
  const { root, project, open } = roofBranches([28, 23, 20], [29], depth);
  let a = open(
    root,
    root.children.findIndex((entry) => entry.summary.id === 'A0'),
  );
  while (a.children.length) {
    a = open(a);
  }
  const anchor = a.summary.peak!;
  const offset = 0.2 - Math.sqrt(1.5) * anchor.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    zoom: 8192,
    centerU: anchor.u + offset,
    centerV: anchor.v + offset,
  });
  const probe = project();
  const i = probe.binding.snapshot.regionByPart.get(a.ref.partId)!;
  return { probe, camera, i, anchor };
}

it('retains the first visible summary above the ground and probes past an unaffordable one', () => {
  const { probe, camera, i } = repeatedPeak(1);
  const selector = createSelector(probe.index, probe.binding.snapshot.model);
  const noFocus = { id: null, revision: 0 };
  const measure = (summary: number, exact: number) =>
    selector.select(camera, 50, noFocus, {
      cost: (part, level) =>
        level === SUMMARY ? (part === i ? summary : 1) : level === COARSE ? exact : 0,
    });
  const expensive = measure(100, 200);
  expect(expensive.active).toEqual([]);
  expect(expensive.requiredInstances).toBe(103);
  const held = measure(20, 100);
  expect(held.level[i]).toBe(SUMMARY);
  expect(held.cost).toBe(20);
  const final = measure(100, 30);
  expect(final.level[i]).toBe(COARSE);
  expect(final.cost).toBe(30);
});

it.each(['selection', 'focus'])(
  'bounds path and outline work when every visible roof exceeds the budget with %s',
  (mode) => {
    const depth = 64;
    const { probe, camera, anchor } = repeatedPeak(depth);
    const warm = probe.replay(camera, 1, 8)();
    expect(warm.count).toBe(3);
    const selection = mode === 'selection' ? [anchor.id] : [];
    const focusOrigin = mode === 'focus' ? anchor.id : null;
    const interaction = {
      intent: { id: focusOrigin, revision: 1 },
      focusOrigin,
      focusAncestors: [],
      reveal: null,
      selectionRevision: selection.length,
      selected: new Set(selection),
    };
    const options = { interaction, history: warm.lod.history! };
    // Count both ancestor replay and the forward walk over focus fallbacks.
    let reads = 0;
    for (const region of probe.binding.snapshot.model.regions) {
      for (const key of ['parent', 'kind'] as const) {
        const value = region[key];
        Object.defineProperty(region, key, {
          get() {
            reads++;
            return value;
          },
        });
      }
    }
    const refused = probe.replay(camera, 1, 8, options)();
    expect(refused.choice.active).toEqual([]);
    expect(refused.choice.visited).toBe(depth + 2);
    expect(refused.choice.requiredInstances).toBe(10);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(16 * depth);
    // A retained path pays for three objects and one six-segment outline.
    const shown = probe.replay(camera, 1, 9, options)();
    expect(shown.count).toBe(9);
    expect(shown.lod.focusId).toBe(focusOrigin);
    expect(shown.view.targets.visible(anchor.id)).toBe(true);
  },
);

function aimAtRoof(camera: ViewportCamera, roof: PyramidObject, pitch: number, inset = 4) {
  const zoom = pitch / Math.sqrt(1.25);
  const shift = 0.2 - Math.sqrt(1.5) * roof.height - (camera.heightCss - inset) / zoom;
  camera.flyTo({ centerU: roof.u + shift, centerV: roof.v + shift, zoom }, 0);
}

function isolatedRoof(count = 50) {
  const { root, project, open, loaded } = delivery(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'A' },
      ],
      nodes: [28, ...Array<number>(count - 2).fill(23), 29].map((heightEnvelope, i) => ({
        id: 'B' + i,
        containerId: 'B',
        heightEnvelope,
        attributes: { metric: 0 },
      })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const parent = open(root);
  const b = open(parent);
  const roof = b.objects.find((o) => o.id === 'B0')!;
  const peak = b.summary.peak!;
  const offset = 0.2 - Math.sqrt(1.5) * peak.height;
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    centerU: peak.u + offset,
    centerV: peak.v + offset,
    zoom: 8192,
  });
  const interaction = {
    intent: { id: null as string | null, revision: 0 },
    focusOrigin: null as string | null,
    focusAncestors: ['A', 'R'],
    reveal: null,
    selectionRevision: 0,
    selected: new Set<string>(),
  };
  return {
    camera,
    interaction,
    aim: (pitch: number, inset?: number) => aimAtRoof(camera, roof, pitch, inset),
    model: project(),
    partId: b.ref.partId,
    parent,
    loaded,
    project,
  };
}

it.each([false, true])(
  'restores an eligible roof after the root exceeds the budget (parent evicted %s)',
  (evicted) => {
    const { camera, interaction, aim, model, partId, parent, loaded, project } = isolatedRoof(9);
    const draw = model.replay(camera, 1, 11, { interaction });
    aim(6);
    expect(draw().view.targets.visible('B0')).toBe(true);
    interaction.selectionRevision++;
    interaction.selected.add('R');
    aim(5.5, 8);
    const shown = draw();
    expect(shown.count).toBe(9);
    if (evicted) {
      loaded.delete(partId);
      loaded.delete(parent.ref.partId);
    }
    const replay = evicted
      ? project().replay(camera, 1, 11, { interaction, history: shown.lod.history! })
      : draw;
    // Panning the root into view also brings its mandatory selection outline.
    aim(5.5, 31);
    const refused = replay();
    expect(refused.choice.requiredInstances).toBe(14);
    expect(refused.view.targets.unsupported).toBe(true);
    expect(refused.lod.used).toEqual([]);
    expect(refused.lod.demand).toEqual([]);
    aim(5.5, 8);
    let resume = draw;
    if (evicted) {
      const pending = replay();
      expect(pending.lod.demand).toEqual([parent.ref.partId]);
      resume = model.replay(camera, 1, 11, { interaction, history: pending.lod.history! });
    }
    const restored = resume();
    expect(restored.count).toBe(9);
    const hit = pickScene(model.binding, camera, 320, 416, 'coarse', undefined, restored.view);
    expect(hit).toMatchObject({
      id: 'B0',
      face: 'top',
      address: { source: 'object', partId, row: 0 },
    });

    aim(5.1 - 1e-10, 31);
    expect(resume().choice.requiredInstances).toBe(14);
    aim(5.5, 8);
    expect(resume().view.targets.visible('B0')).toBe(false);
  },
);

it('drops only the offscreen branch when the root exceeds the budget', () => {
  const { root, loaded, open, project } = delivery(summaryGraph());
  for (const part of loaded.values()) {
    for (let i = 0; i < part.children.length; i++) {
      open(part, i);
    }
  }
  const model = project();
  const camera = createViewportCamera({ mode: 'plan', widthCss: 1280, heightCss: 720, zoom: 3 });
  const shown = model.replay(camera, 1)();
  expect(shown.view.targets.visible('n1')).toBe(true);
  expect(shown.view.targets.visible('n13')).toBe(true);
  const { u, v } = root.children.find((c) => c.summary.id === 'B')!.summary.peak!;
  camera.resize(1, 1);
  camera.flyTo({ centerU: u + 0.5, centerV: v + 0.5, zoom: 2.75 }, 0);
  const refused = model.replay(camera, 1, 1, { history: shown.lod.history! })();
  expect(refused.view.targets.unsupported).toBe(true);
  camera.resize(1280, 720);
  const restored = model.replay(camera, 1, 32_000, { history: refused.lod.history! })();
  expect(restored.view.targets.visible('n1')).toBe(false);
  expect(restored.view.targets.visible('n13')).toBe(true);
});

it.each([55, 56])(
  'reprices the retained roof after focus and selection clear at %i rows',
  (budget) => {
    const { camera, interaction, aim, model, partId } = isolatedRoof();
    const draw = model.replay(camera, 1, budget, { interaction });
    expect(draw().view.targets.visible('B49')).toBe(true);
    interaction.selectionRevision++;
    interaction.selected.add('B0');
    interaction.intent = { id: 'B', revision: 1 };
    interaction.focusOrigin = 'B';
    draw();
    aim(5.5);
    for (let i = 0; i < 2; i++) {
      const { choice, view, count, lod } = draw();
      expect(lod.demand).toEqual([]);
      expect(choice.requiredInstances).toBeNull();
      expect(count).toBe(budget === 56 ? 56 : 0);
      expect(view.targets.visible('B0')).toBe(budget === 56);
      expect(view.targets.unsupported).toBe(budget === 55);
    }

    interaction.intent = { id: null, revision: 2 };
    interaction.focusOrigin = null;
    const withoutFocus = draw();
    expect(withoutFocus.view.targets.unsupported).toBe(budget === 55);
    expect(withoutFocus.count).toBe(budget === 56 ? 56 : 0);

    interaction.selectionRevision++;
    interaction.selected.clear();
    const resume = model.replay(camera, 1, budget, {
      interaction,
      history: withoutFocus.lod.history!,
    });
    const { count, view } = resume();
    expect(count).toBe(50);
    expect(view.targets.unsupported).toBe(false);
    expect(pickScene(model.binding, camera, 320, 418, 'coarse', undefined, view)).toMatchObject({
      id: 'B0',
      face: 'top',
      address: { source: 'object', partId, row: 0 },
    });
    camera.flyTo({ centerU: -1000, centerV: -1000, zoom: camera.zoom }, 0);
    expect(draw().view.targets.unsupported).toBe(false);
  },
);

it('requires a fresh opening after an unpaid probe or a drop below the retention threshold', () => {
  const { camera, interaction, aim, model } = isolatedRoof();
  const draw = model.replay(camera, 1, 55, { interaction });
  interaction.selectionRevision++;
  interaction.selected.add('B0');
  aim(6);
  expect(draw().choice.requiredInstances).toBe(58);
  interaction.selectionRevision++;
  interaction.selected.clear();
  aim(5.5);
  expect(draw().view.targets.visible('B0')).toBe(false);
  aim(6);
  expect(draw().count).toBe(50);
  interaction.selectionRevision++;
  interaction.selected.add('B0');
  aim(5.1);
  expect(draw().view.targets.unsupported).toBe(true);
  aim(5.1 - 1e-10);
  expect(draw().view.targets.unsupported).toBe(false);
  interaction.selectionRevision++;
  interaction.selected.clear();
  aim(5.5);
  expect(draw().view.targets.visible('B0')).toBe(false);
});

it.each([5.1, 5.1 - 1e-10])(
  'rechecks the retained roof at %s CSS px while its parent is evicted',
  (pitch) => {
    const { camera, interaction, aim, model, partId, parent, loaded, project } = isolatedRoof();
    const draw = model.replay(camera, 1, 55, { interaction });
    aim(6);
    expect(draw().view.targets.visible('B0')).toBe(true);
    interaction.intent = { id: 'B0', revision: 1 };
    interaction.focusOrigin = 'B0';
    aim(5.5);
    const refused = draw();
    expect(refused.view.targets.unsupported).toBe(true);
    expect(refused.lod.used).toEqual([]);

    loaded.delete(partId);
    loaded.delete(parent.ref.partId);
    const absent = project().replay(camera, 1, 55, { interaction, history: refused.lod.history! });
    aim(pitch);
    expect(absent().lod.demand).toEqual([parent.ref.partId]);
    aim(5);
    absent(undefined, false);
    interaction.intent = { id: null, revision: 2 };
    interaction.focusOrigin = null;
    aim(5.5);
    const cleared = absent();
    expect(cleared.view.targets.unsupported).toBe(true);
    loaded.set(parent.ref.partId, parent);
    const pending = project().replay(camera, 1, 55, {
      interaction,
      history: cleared.lod.history!,
    })();
    const retained = pitch >= 5.1;
    expect(pending.lod.demand).toEqual(retained ? [partId] : []);
    expect(pending.view.targets.unsupported).toBe(retained);

    const options = { interaction, history: pending.lod.history! };
    expect(model.replay(camera, 1, 49, options)().view.targets.unsupported).toBe(retained);
    const restored = model.replay(camera, 1, 55, options)();
    expect(restored.count).toBe(retained ? 50 : 0);
    expect(restored.view.targets.visible('B0')).toBe(retained);
    if (retained) {
      const hit = pickScene(model.binding, camera, 320, 418, 'coarse', undefined, restored.view);
      expect(hit).toMatchObject({
        id: 'B0',
        face: 'top',
        address: { source: 'object', partId, row: 0 },
      });
    }
  },
);

it('keeps the admitted path through a clipped technical group until its roof returns', () => {
  const { root, open, project } = delivery(
    {
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: 4096 }, (_, i) => ({
        id: 'B' + String(i).padStart(4, '0'),
        containerId: 'R',
        // The local and far peaks both miss the roof at the first corner.
        heightEnvelope: i === 0 ? 28 : i === 3 ? 29 : i === 112 ? 30 : 23,
        attributes: { metric: 0 },
      })),
      edges: [],
      landmarks: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const sparse = project();
  const group = open(root);
  const terminal = open(open(group));
  const roof = terminal.objects[0]!;
  const full = project();
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 640, heightCss: 420 });
  aimAtRoof(camera, roof, 6);
  const shown = full.replay(camera, 1)();
  expect(shown.view.targets.visible(roof.id)).toBe(true);
  aimAtRoof(camera, roof, 5.5);
  const refused = full.replay(camera, 1, 1, { history: shown.lod.history! })();
  expect(refused.view.targets.unsupported).toBe(true);
  const draw = sparse.replay(camera, 1, 32_000, { history: refused.lod.history! });
  expect(draw().lod.demand).toEqual([group.ref.partId]);
  const pending = draw();
  expect(pending.lod.demand).toEqual([group.ref.partId]);
  expect(pending.view.targets.unsupported).toBe(true);
  const restored = full.replay(camera, 1, 32_000, { history: pending.lod.history! })();
  expect(restored.view.targets.visible(roof.id)).toBe(true);
});

it('keeps the minimum roof price while the cache probes another branch at the same pose', () => {
  const branches = ['A', 'C', 'D', 'E'];
  const { root, project, loaded, open } = delivery(
    {
      containers: [
        { id: 'R', parentId: null },
        ...branches.map((id) => ({ id, parentId: 'R' })),
        { id: 'B', parentId: 'A' },
        { id: 'F', parentId: 'E' },
      ],
      nodes: branches.flatMap((name) => {
        const id = name === 'A' ? 'B' : name === 'E' ? 'F' : name;
        return Array.from({ length: 15 }, (_, i) => ({
          id: id + i,
          containerId: id,
          heightEnvelope: i === 0 ? 28 : i === 14 ? 29 : 23,
          footprint: [1, 1] as const,
          attributes: { metric: 0 },
        }));
      }),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const child = (id: string) =>
    open(
      root,
      root.children.findIndex((e) => e.summary.id === id),
    );
  const a = child('A');
  const b = open(a);
  const roof = b.objects.find((o) => o.id === 'B0')!;
  const offset = 0.2 - Math.sqrt(1.5) * roof.height;
  const pose = { centerU: roof.u + offset, centerV: roof.v + offset, zoom: 8192 };
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 640,
    heightCss: 420,
    ...pose,
  });
  const probe = project();
  const proof = probe.replay(camera, 1, 12)();
  expect(proof.choice.requiredInstances).toBe(20);
  const success = probe.replay(camera, 1, 20, { history: proof.lod.history! })();
  expect(success.view.targets.visible('B0')).toBe(true);
  expect(success.count).toBe(20);
  expect(success.choice.requiredInstances).toBeNull();

  loaded.delete(b.ref.partId);
  const e = child('E');
  const partial = project();
  const mid = partial.replay(camera, 1, 12, { history: proof.lod.history! })();
  expect(mid.choice.requiredInstances).toBe(20);
  const selected = {
    intent: { id: null, revision: 0 },
    focusOrigin: null,
    focusAncestors: [],
    reveal: null,
    selectionRevision: 1,
    selected: new Set(['B0']),
  };
  const changed = partial.replay(camera, 1, 12, {
    history: proof.lod.history!,
    interaction: selected,
  })();
  expect(changed.choice.requiredInstances).toBeNull();
  const priced = probe.replay(camera, 1, 12, {
    history: changed.lod.history!,
    interaction: selected,
  })();
  expect(priced.choice.requiredInstances).toBeGreaterThan(20);
  expect(
    partial.replay(camera, 2, 12, { history: proof.lod.history! })().choice.requiredInstances,
  ).toBeNull();
  expect(
    partial.replay(camera, 1, 20, { history: proof.lod.history! })().choice.requiredInstances,
  ).toBeNull();
  loaded.delete(a.ref.partId);
  open(e);
  const end = project();
  const draw = end.replay(camera, 1, 12, { history: mid.lod.history! });
  for (let i = 0; i < 2; i++) {
    const { choice, view } = draw();
    expect(choice.requiredInstances).toBe(20);
    expect(view.targets.unsupported).toBe(true);
  }
  camera.flyTo({ ...pose, zoom: 4096 }, 0);
  expect(draw(undefined, false).choice.requiredInstances).toBeNull();
  camera.flyTo(pose, 0);
  expect(draw().choice.requiredInstances).toBe(20);
  camera.flyTo({ ...pose, zoom: 4096 }, 0);
  expect(draw().choice.requiredInstances).toBeNull();
  camera.flyTo(pose, 0);
  expect(draw().choice.requiredInstances).toBeNull();
});

it('invalidates an otherwise identical target set when a peak gains its exact address', () => {
  const { root, project, open } = delivery({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
    ],
    nodes: [{ id: 'one', containerId: 'A', footprint: [6, 6] }],
    edges: [],
    landmarks: [],
  });
  const child = open(root);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 640, heightCss: 420, zoom: 1 });
  const draw = project().replay(camera, 1);
  const prior = draw().view.targets;
  expect(prior.address?.(0)).toMatchObject({ source: 'peak', partId: root.ref.partId });
  camera.flyTo({ centerU: 6, centerV: 6, zoom: 4 }, 0);
  const next = draw().view.targets;
  expect(Array.from(next.slots)).toEqual(Array.from(prior.slots));
  expect(next.address?.(0)).toMatchObject({ source: 'object', partId: child.ref.partId });
  expect(next).not.toBe(prior);
});

it('extends the focus path when a technical frontier acquires children', () => {
  const { root, project, open } = delivery({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 600 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      footprint: [1, 1],
    })),
    landmarks: [],
    edges: [],
  });
  const camera = createViewportCamera({
    mode: 'plan',
    widthCss: 100,
    heightCss: 100,
    centerU: 18,
    centerV: 20,
    zoom: 4,
  });
  const interaction = {
    intent: { id: 'R', revision: 1 },
    focusOrigin: 'R',
    focusAncestors: [],
    reveal: null,
    selectionRevision: 0,
    selected: new Set<string>(),
  };
  const cold = project().replay(camera, 1, 122, { interaction })();
  const group = open(root);
  const mid = project().replay(camera, 1, 122, { interaction, history: cold.lod.history! })();
  const leaf = open(group, 3);
  const ready = project();
  const draw = ready.replay(camera, 1, 122, { interaction, history: mid.lod.history! });
  const frame = draw();
  const index = ready.binding.snapshot.regionByPart.get(leaf.ref.partId)!;
  expect(frame.choice.focusRegion).toBe(index);
  expect(frame.choice.level[index]).toBe(COARSE);
  expect(frame.count).toBe(122);
  expect(frame.view.visibleInstances).toBe(57);
  expect(draw().choice.focusRegion).toBe(index);
});

it('isolates the price of an invisible branch from a simultaneously delivered roof', () => {
  const { root, project, open } = delivery(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'R' },
        ...[0, 1, 2, 3].map((i) => ({ id: 'c' + i, parentId: 'A' })),
      ],
      nodes: [
        ...Array.from({ length: 900 }, (_, i) => ({
          id: 'm' + i,
          containerId: 'c' + (i % 4),
          heightEnvelope: 80,
          attributes: { metric: 0 },
        })),
        ...[220, ...Array<number>(62).fill(23), 221].map((heightEnvelope, i) => ({
          id: 'b' + i,
          containerId: 'B',
          heightEnvelope,
          attributes: { metric: 0 },
        })),
      ],
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const initial = project();
  const b = open(
    root,
    root.children.findIndex((p) => p.summary.id === 'B'),
  );
  const alone = project();
  const a = open(
    root,
    root.children.findIndex((p) => p.summary.id === 'A'),
  );
  const together = project();
  for (const i of [0, 2, 3]) {
    open(a, i);
  }
  const complete = project();
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 640, heightCss: 420 });
  camera.fitBounds(initial.binding.bounds, { paddingCss: 8, durationMs: 0 });
  const draw = initial.replay(camera, 1, 135);
  draw();
  const roof = b.objects.find((o) => o.id === 'b0')!;
  const zoom = 10;
  const offset = 0.2 - Math.sqrt(1.5) * roof.height - 410 / zoom;
  camera.flyTo({ centerU: roof.u + offset, centerV: roof.v + offset, zoom }, 0);
  const awaiting = draw();
  const history = awaiting.lod.history!;
  const expected = alone.replay(camera, 1, 135, { history })();
  expect(expected.view.targets.visible('b0')).toBe(true);
  expect(expected.count).toBe(129);
  const minimum = alone.replay(camera, 1, 129, { history })().choice.requiredInstances;
  expect(minimum).toBeGreaterThan(129);
  for (const probe of [together, complete]) {
    const index = probe.binding.snapshot.regionByPart;
    expect(probe.replay(camera, 1, 129, { history })().choice.requiredInstances).toBe(minimum);
    const show = probe.replay(camera, 1, 135, { history });
    for (let i = 0; i < 2; i++) {
      const frame = show();
      expect(frame.choice.requiredInstances).toBeNull();
      expect(frame.choice.level[index.get(a.ref.partId)!]).toBe(SUMMARY);
      expect(frame.choice.level[index.get(b.ref.partId)!]).toBe(COARSE);
      expect(frame.view.targets.visible('b0')).toBe(true);
      expect(frame.count).toBe(expected.count);
    }
  }
});
