import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  acceptsKeyboardInput,
  awaitingFocus,
  createInteractionControllerWithLifetime,
  dispatchInput,
  type FocusChangeEvent,
  type HoverChangeEvent,
  type SelectionChangeEvent,
  type ActiveController,
} from '../src/interaction/controller.js';
import {
  buildFocusTraversal,
  focusTargetInfo,
  type FocusTraversal,
} from '../src/interaction/focus-traversal.js';
import {
  buildHighlights,
  buildPyramidTargetIndex,
  buildTargetIndex,
  isResident,
  idAtSlot,
  targetFor,
  type TargetIndex,
  getControllerTargetIndex,
  type TargetView,
} from '../src/interaction/target-index.js';
import { compileWorldPack, Prisms, type PyramidNavigation } from '../src/index.js';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  packScene,
  type LayoutGraph,
  type PyramidPart,
} from '../src/layout.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { buildOverviewIndex } from '../src/layout/overview-index.js';
import { buildSummaries } from '../src/layout/summary.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createPyramidCache } from '../src/runtime/pyramid-cache.js';
import { createPyramidNavigation } from '../src/runtime/pyramid-navigation.js';
import { createPyramidView } from '../src/runtime/pyramid-view.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { preparePyramidScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { drawPrepared } from './lod-draws.js';
import { summaryGraph } from './summary-fixture.js';

function snapshot(landmark = false) {
  const landmarks = landmark ? [{ id: 'l', containerId: 'A1', kind: 'marker' }] : [];
  return packScene(layoutGraph({ ...summaryGraph(), landmarks }).scene);
}

const camera = {
  mode: 'plan' as const,
  centerU: 0,
  centerV: 0,
  zoom: 1,
  widthCss: 1280,
  heightCss: 720,
};

function overview(index: TargetIndex) {
  if (index.storage !== 'snapshot') {
    throw new Error('Expected resident fixture');
  }
  const snapshot = index.snapshot;
  if (!isResident(snapshot)) {
    throw new Error('Expected resident fixture');
  }
  const model = buildSummaries(
    snapshot,
    ({ chunk, kind, row }) => snapshot.chunks[chunk]![kind].heightEnvelope[row]!,
  );
  return {
    model,
    index: buildOverviewIndex(model.regions),
    silhouettes: [],
  };
}

it('indexes only the presented rows when many parts of one leaf show different peaks', () => {
  const index = buildTargetIndex(
    packScene(
      layoutGraph({
        containers: [{ id: 'R', parentId: null }],
        nodes: Array.from({ length: 4096 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
        edges: [],
        landmarks: [],
      }).scene,
    ),
  );
  const data = overview(index);
  const { regions } = data.model;
  const views = createRegionView(index, data);
  const level = Uint8Array.from(regions, (region) => (region.children.length ? OPEN : SUMMARY));
  const active = regions.map((_, i) => i);
  const exact = level.indexOf(SUMMARY);
  level[exact] = COARSE;
  const visible = views.prepare(camera, { level, active, requiredInstances: null });
  index.view = visible.targets;
  const expected = regions.flatMap((region, i) =>
    i === exact
      ? region.rows.map((rank) => index.snapshot.nodes[rank]!.id)
      : level[i] === SUMMARY
        ? [region.peak!.id]
        : [],
  );
  expect(expected.length).toBeGreaterThan(64);
  expect(expected.length).toBeLessThan(256);
  const points = expected.map((id) => {
    const { bounds } = targetFor(index, id)!;
    return { id, u: bounds.minU, v: bounds.minV };
  });
  points.sort((a, b) => a.v - b.v || a.u - b.u);
  const sorted = ['R', ...points.map(({ id }) => id)];
  const parent = vi.spyOn(index.view, 'parent');
  const table = buildFocusTraversal(index);
  expect(parent.mock.calls.length).toBeLessThan(3 * sorted.length);
  expect(step(table)).toEqual(sorted);
  expect(step(table, true)).toEqual([...sorted].reverse());
  for (const [i, id] of sorted.entries()) {
    const info = table.info(id, false);
    expect(info).toEqual(focusTargetInfo(index, targetFor(index, id)!, false));
    if (i > 0) {
      expect(info).toMatchObject({
        containerId: 'R',
        level: 2,
        setSize: expected.length,
        posInSet: i,
      });
    }
  }
  expect(table.byDirection(null, 'ArrowRight', camera)).toBe(sorted[1]);
  expect(table.byDirection(sorted[1]!, 'ArrowRight', camera)).toBe(sorted[2]);
  const full = level.slice();
  full[exact] = FULL;
  const finer = views.prepare(camera, { level: full, active, requiredInstances: null }, visible);
  expect(finer.targets).toBe(index.view);
  expect(finer.detailAt(regions[exact]!.rows[0]!)).toBe('full');
  const sparse = views.prepare(
    { ...camera, centerU: 70, widthCss: 10 },
    { level: full, active, requiredInstances: null },
    finer,
  );
  expect(sparse.targets).not.toBe(index.view);
  index.view = sparse.targets;
  const ids = Array.from(index.view.slots, (slot) => idAtSlot(index.snapshot, slot));
  expect(step(buildFocusTraversal(index))).toEqual(sorted.filter((id) => ids.includes(id)));
});

function hit(controller: ActiveController, id: string) {
  const target = controller.getTarget(id);
  if (target?.kind !== 'node' || target.storage !== 'snapshot') {
    throw new Error('Expected a node');
  }
  return {
    ...target,
    geometryRevision: controller.snapshot!.geometryRevision,
    worldPoint: { u: target.bounds.minU, v: target.bounds.minV, z: 0 },
  };
}

function fixture(
  controlled = false,
  landmark = false,
  hasPresentation = () => true,
  isHitCurrent = () => true,
) {
  const focus = vi.fn<(event: FocusChangeEvent) => void>();
  const hover = vi.fn<(event: HoverChangeEvent) => void>();
  const selection = vi.fn();
  const invalidate = vi.fn();
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: snapshot(landmark),
      interaction: {
        ...(controlled && { selection: ['n2'], hover: 'n3' }),
        onFocusChange: focus,
        onHoverChange: hover,
        onSelectionChange: selection,
      },
      invalidate,
    },
    () => true,
    isHitCurrent,
    undefined,
    hasPresentation,
  );
  presentation.reset(true);
  const index = getControllerTargetIndex(controller)!;
  const data = overview(index);
  function frame(states: Record<string, number>, requiredInstances: number | null = null) {
    const level = Uint8Array.from(data.model.regions, (region) => states[region.id] ?? 0);
    const active = data.model.regions.map((_, i) => i).filter((i) => level[i]);
    return createRegionView(index, data).prepare(camera, { level, active, requiredInstances })
      .targets;
  }
  const root = frame({ R: SUMMARY });
  const closed = frame({ R: OPEN, A: SUMMARY, B: SUMMARY });
  const partial = frame({ R: OPEN, A: OPEN, A1: SUMMARY, A2: SUMMARY, B: SUMMARY });
  const open = frame({ R: OPEN, A: OPEN, A1: COARSE, A2: COARSE, B: SUMMARY });
  const empty = frame({});
  const unsupported = frame({}, 1);

  function show(next: TargetView | undefined, target?: string) {
    presentation.prepare(next, target ? hit(controller, target) : undefined);
    presentation.commit();
    presentation.flush();
  }
  return {
    controller,
    presentation,
    focus,
    selection,
    hover,
    invalidate,
    show,
    index,
    root,
    closed,
    partial,
    open,
    empty,
    unsupported,
  };
}

function step(table: FocusTraversal, backwards = false) {
  const result = [];
  let current = table.byOrder(null, backwards ? 'End' : 'Home');
  while (current !== null && result.length < 8192) {
    result.push(current);
    const next = table.byOrder(current, backwards ? '[' : ']');
    if (next === current) {
      break;
    }
    current = next;
  }
  return result;
}

it.each(['applyClickHit', 'applyHoverHit'] as const)(
  'reports a committed %s only once if a subscriber invalidates the hit',
  (method) => {
    let current = true;
    const { controller, open, show, selection, hover } = fixture(
      false,
      false,
      undefined,
      () => current,
    );
    show(open);
    controller.subscribe(() => {
      current = false;
    });
    const target = hit(controller, 'n0');
    expect(dispatchInput(controller, (input) => input[method](target))).toBeUndefined();
    const event = method === 'applyClickHit' ? selection : hover;
    expect(event.mock.calls).toMatchObject([[{ source: 'scene', hit: null }]]);
  },
);

it('abandons a hover frame when focus changes after target preparation', () => {
  const { controller, presentation, open, show, hover } = fixture();
  show(open);
  const target = hit(controller, 'n0');
  presentation.prepare(open, target);
  controller.setFocus('B');
  presentation.commit();
  presentation.flush();
  expect(controller.focusedId).toBe('B');
  expect(controller.hoveredId).toBeNull();
  expect(controller.getHighlights()).toMatchObject([{ id: 'B', roles: ['focused'] }]);
  expect(hover).not.toHaveBeenCalled();
});

it('skips resident hidden branches and updates accessible owners on both cold and warm paths', () => {
  const { index, controller, show, open, closed, root, partial } = fixture();
  expect(() => controller.setFocus('A')).toThrow(RangeError);
  expect(() => controller.setHover('A')).toThrow(RangeError);
  expect(buildFocusTraversal(index).byOrder(null, 'Home')).toBeNull();
  show(open);
  const table = buildFocusTraversal(index);
  expect(table.byOrder(null, 'End')).toBe('n11');
  expect(table.info('n0', false)).toMatchObject({
    containerId: 'A1',
    fragmentId: 'p:A1',
    level: 4,
    posInSet: 1,
    setSize: 9,
  });
  const expected = ['R', 'B', 'n12', 'A', 'n0'];
  for (const before of [open, root]) {
    show(before);
    show(closed);
    const active = buildFocusTraversal(index);
    expect(step(active)).toEqual(expected);
    expect(step(active, true)).toEqual([...expected].reverse());
    expect(active.info('A', false)?.childCount).toBe(1);
    expect(active.info('B', false)?.childCount).toBe(1);
    expect(active.info('n12', false)).toMatchObject({ posInSet: 1, setSize: 1 });
    expect(active.info('A1', false)).toBeNull();
    expect(active.info('n3', false)).toBeNull();
    for (const { id } of [...index.snapshot.containers, ...index.snapshot.nodes]) {
      expect(active.info(id, true)).toEqual(
        focusTargetInfo(index, controller.getTarget(id)!, true),
      );
    }
    for (const mode of ['plan', 'isometric'] as const) {
      for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'] as const) {
        for (const id of [null, ...expected]) {
          expect(expected).toContain(
            active.byDirection(id, key, { mode, centerU: 5, centerV: 24 }),
          );
        }
      }
    }
  }
  controller.setFocus('n0');
  controller.select('n0');
  expect(buildFocusTraversal(index).info('n0', true)).toMatchObject({
    containerId: 'A',
    fragmentId: 'p:A',
    level: 3,
    posInSet: 1,
    setSize: 1,
    selected: true,
  });
  expect(controller.getTarget('n0')).toMatchObject({ containerId: 'A1', fragmentId: 'p:A1' });
  for (const [frame, owner, level, setSize] of [
    [root, 'R', 2, 1],
    [closed, 'A', 3, 1],
    [partial, 'A1', 4, 1],
    [open, 'A1', 4, 9],
  ] as const) {
    show(frame);
    expect(controller.focusedId).toBe('n0');
    expect(buildFocusTraversal(index).info('n0', true)).toMatchObject({
      containerId: owner,
      level,
      setSize,
    });
  }
});

it('promotes a landmark and changes focus only when its ID becomes hidden', () => {
  const { index, controller, show, focus, open, closed } = fixture(false, true);
  show(open);
  controller.setFocus('l');
  const data = overview(index);
  data.model.preparePatch('n0', 0)!.commit();
  data.model.preparePatch('n9', 0)!.commit();
  const level = Uint8Array.from(data.model.regions, (region) =>
    region.id === 'R' ? OPEN : region.id === 'A' || region.id === 'B' ? SUMMARY : 0,
  );
  const active = data.model.regions.map((_, i) => i).filter((i) => level[i]);
  const promoted = createRegionView(index, data).prepare(camera, {
    level,
    active,
    requiredInstances: null,
  }).targets;
  show(promoted);
  const table = buildFocusTraversal(index);
  const actual = controller.getTarget('l')!;
  expect(actual).toMatchObject({ kind: 'landmark', containerId: 'A1', fragmentId: 'p:A1' });
  expect(table.info('l', false)).toEqual(focusTargetInfo(index, actual, false));
  expect(table.info('l', false)).toMatchObject({
    kind: 'landmark',
    landmarkKind: 'marker',
    containerId: 'A',
    fragmentId: 'p:A',
    level: 3,
    setSize: 1,
  });
  expect(focus).toHaveBeenCalledTimes(1);
  show(closed);
  expect(controller.focusedId).toBe('A');
  show(promoted);
  expect(controller.focusedId).toBe('l');
  expect(focus.mock.lastCall?.[0]).toMatchObject({ source: 'scene', next: actual });
});

it('stages focus and hover together, drops failed candidates and delivers after publication', () => {
  const { controller, presentation, focus, selection, hover, invalidate, show, open, closed } =
    fixture();
  show(open);
  controller.select('n2');
  controller.setFocus('n3');
  controller.setHover('n3');
  selection.mockClear();
  focus.mockClear();
  hover.mockClear();
  invalidate.mockClear();
  const snapshot = controller.snapshot;
  const oldHit = hit(controller, 'n3');
  const before = controller.getHighlights();
  const staged = presentation.prepare(closed);
  expect(staged).toEqual(
    expect.arrayContaining(['n3', expect.objectContaining({ id: 'A', roles: ['focused'] })]),
  );
  expect(controller.getHighlights()).toBe(before);
  expect(controller.focusedId).toBe('n3');
  expect(controller.hoveredId).toBe('n3');
  show(open);
  expect(focus).not.toHaveBeenCalled();
  expect(hover).not.toHaveBeenCalled();
  presentation.prepare(closed, hit(controller, 'n0'));
  presentation.commit();
  expect(controller.snapshot).toBe(snapshot);
  expect(controller.selection).toEqual(['n2']);
  expect(controller.focusedId).toBe('A');
  expect(controller.hoveredId).toBe('n0');
  expect(focus).not.toHaveBeenCalled();
  expect(hover).not.toHaveBeenCalled();
  presentation.flush();
  expect(focus).toHaveBeenCalledTimes(1);
  expect(hover).toHaveBeenCalledTimes(1);
  expect(hover.mock.lastCall?.[0]).toMatchObject({
    previousId: 'n3',
    next: { id: 'n0', containerId: 'A1' },
    source: 'pointer',
  });
  expect(() => controller.applyHoverHit(oldHit)).toThrow(RangeError);
  expect(() => controller.applyClickHit(oldHit)).toThrow(RangeError);
  expect(() => controller.setHover('n2')).toThrow(RangeError);
  expect(() => controller.setFocus('n3')).toThrow(RangeError);
  show(closed);
  show(open);
  expect(controller.focusedId).toBe('n3');
  expect(focus.mock.calls.map(([event]) => [event.source, event.next?.id])).toEqual([
    ['scene', 'A'],
    ['scene', 'n3'],
  ]);
  expect(selection).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it.each([true, false])(
  'distinguishes clearing selection from background activation during focus return, controlled=%s',
  (controlled) => {
    const { controller, presentation, invalidate, show, open, closed } = fixture(controlled);
    show(open);
    if (!controlled) {
      controller.select('n2');
    }
    controller.setFocus('n3');
    const intent = presentation.intent;
    show(closed);
    expect(controller.focusedId).toBe('A');
    controller.clearSelection();
    if (controlled) {
      controller.sync({ selection: [] });
    }
    expect(controller.selection).toEqual([]);
    invalidate.mockClear();
    controller.clearSelection();
    expect(invalidate).not.toHaveBeenCalled();
    expect(presentation.intent).toBe(intent);
    show(open);
    expect(controller.focusedId).toBe('n3');

    show(closed);
    const background = {
      storage: 'snapshot' as const,
      kind: 'background' as const,
      geometryRevision: controller.snapshot!.geometryRevision,
      worldPoint: { u: 0, v: 0, z: 0 },
    };
    controller.applyClickHit(background, 'toggle');
    expect(awaitingFocus(controller)).toBe(true);
    show(open);
    expect(controller.focusedId).toBe('n3');

    show(closed);
    controller.applyClickHit(background);
    expect(awaitingFocus(controller)).toBe(false);
    show(open);
    expect(controller.focusedId).toBe('A');
  },
);

it.each([true, false])(
  'cancels restoration on interventions even when selection is unchanged or rejected, controlled=%s',
  (controlled) => {
    for (const action of [
      'move',
      'clear',
      'confirm',
      'enter',
      'select',
      'background',
      'scene',
      'disable',
    ]) {
      const { controller, presentation, show, open, closed } = fixture(controlled);
      show(open);
      if (controlled) {
        controller.sync({ selection: ['A'] });
      } else {
        controller.select('A');
      }
      controller.setFocus('n3');
      show(closed);
      expect(controller.focusedId).toBe('A');
      switch (action) {
        case 'move':
          controller.setFocus('B');
          break;
        case 'clear':
          controller.setFocus(null);
          break;
        case 'confirm':
          controller.setFocus('A');
          break;
        case 'enter':
          controller.select('A', 'replace', 'keyboard');
          break;
        case 'select':
          controller.select('B');
          break;
        case 'background':
          controller.applyClickHit({
            storage: 'snapshot',
            kind: 'background',
            geometryRevision: controller.snapshot!.geometryRevision,
            worldPoint: { u: 0, v: 0, z: 0 },
          });
          break;
        case 'scene':
        case 'disable':
          presentation.reset(true);
          controller.setScene(action === 'scene' ? snapshot() : controller.snapshot!);
          expect(() => controller.setFocus('A')).toThrow(RangeError);
          break;
      }
      const expected = controller.focusedId;
      show(open);
      expect(controller.focusedId, action).toBe(expected);
    }
  },
);

it('keeps controlled state, suppresses stale hover and allows a fresh hit to restore it', () => {
  const { controller, show, hover, closed, open } = fixture(true);
  show(open);
  controller.setFocus('n3');
  show(closed);
  expect(hover.mock.lastCall?.[0]).toMatchObject({ previousId: 'n3', next: null, source: 'scene' });
  expect(controller.hoveredId).toBe('n3');
  controller.sync({ selection: ['n4'] });
  show(open);
  expect(controller.selection).toEqual(['n4']);
  expect(controller.focusedId).toBe('n3');
  const roles = () => controller.getHighlights().find((item) => item.id === 'n3')?.roles;
  expect(roles()).toEqual(['focused']);
  controller.applyHoverHit(hit(controller, 'n3'));
  expect(roles()).toEqual(['hovered', 'focused']);
  show(closed, 'n12');
  expect(hover.mock.lastCall?.[0].next?.id).toBe('n12');
  show(open, 'n3');
  expect(roles()).toEqual(['hovered', 'focused']);
});

it('resolves every fallback from the same origin and expires it on a repeated command', () => {
  const {
    controller,
    presentation,
    show,
    open,
    partial,
    root,
    closed,
    empty,
    unsupported,
    focus,
    invalidate,
  } = fixture();
  show(open);
  controller.setFocus('n3');
  const intent = presentation.intent;
  expect(intent.id).toBe('n3');
  for (const [view, expected] of [
    [root, 'R'],
    [empty, null],
    [closed, 'A'],
    [partial, 'A1'],
    [unsupported, null],
    [partial, 'A1'],
    [open, 'n3'],
  ] as const) {
    show(view);
    expect(controller.focusedId).toBe(expected);
    expect(awaitingFocus(controller)).toBe(expected !== 'n3');
    expect(presentation.intent).toBe(intent);
    expect(presentation.focusOrigin).toBe('n3');
  }
  show(closed);
  focus.mockClear();
  invalidate.mockClear();
  controller.setFocus('A', 'keyboard');
  expect(presentation.intent.id).toBe('A');
  expect(presentation.intent.revision).toBeGreaterThan(intent.revision);
  expect(awaitingFocus(controller)).toBe(false);
  expect(invalidate).toHaveBeenCalledOnce();
  const confirmed = presentation.intent;
  controller.setFocus('A');
  expect(presentation.intent.revision).toBeGreaterThan(confirmed.revision);
  expect(invalidate).toHaveBeenCalledTimes(2);
  show(open);
  expect(controller.focusedId).toBe('A');
  expect(focus).not.toHaveBeenCalled();
});

it('cancels a pending return at null without a focus event or a selection change', () => {
  const { controller, presentation, show, unsupported, root, focus, invalidate } = fixture();
  show(root);
  controller.select('n2');
  controller.setFocus('R');
  show(unsupported);
  expect(controller.focusedId).toBeNull();
  expect(awaitingFocus(controller)).toBe(true);
  expect(presentation.focusOrigin).toBe('R');
  show(unsupported);
  expect(presentation.focusOrigin).toBe('R');
  focus.mockClear();
  invalidate.mockClear();
  controller.setFocus(null);
  expect(invalidate).toHaveBeenCalledOnce();
  expect(presentation.focusOrigin).toBeNull();
  expect(presentation.intent.id).toBeNull();
  expect(awaitingFocus(controller)).toBe(false);
  show(root);
  expect(focus).not.toHaveBeenCalled();
  expect(controller.selection).toEqual(['n2']);
});

it('keeps focus addressable for recovery but refuses input without an image', () => {
  let ready = true;
  const { controller, presentation, show, open } = fixture(false, false, () => ready);
  show(open);
  controller.setFocus('n2');
  const intent = presentation.intent;
  ready = false;
  expect(acceptsKeyboardInput(controller)).toBe(false);
  expect(() => controller.setHover('A')).toThrow(RangeError);
  expect(() => controller.setFocus('A')).toThrow(RangeError);
  ready = true;
  expect(acceptsKeyboardInput(controller)).toBe(true);
  expect(controller.focusedId).toBe('n2');
  expect(presentation.intent).toBe(intent);
});

it.each(['hover', 'sync'])(
  'drops a controlled pointer proposal superseded by %s in a focus observer',
  (source) => {
    const { controller, open, closed, show, focus, hover } = fixture(true);
    show(open);
    controller.setFocus('n3');
    focus.mockImplementationOnce(() => {
      if (source === 'sync') {
        controller.sync({ hover: 'n12' });
      } else {
        controller.setHover('n12');
      }
    });
    show(closed, 'n0');
    expect(hover.mock.calls.map(([event]) => event.next?.id)).toEqual(
      source === 'sync' ? [] : ['n12'],
    );
    expect(controller.hoveredId).toBe(source === 'sync' ? 'n12' : 'n3');
  },
);

function navigation() {
  const installation: PyramidNavigation = {
    reveal: vi.fn(),
    retry: vi.fn(),
    loadEntityEdges: vi.fn(),
    setEdgeHighlight: vi.fn(),
  };
  return {
    installation,
    onIntent: vi.fn(),
    onSelection: vi.fn((ids: ReadonlySet<string>) => ids),
  };
}

function pyramidScene(graph: LayoutGraph) {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, ({ partId }, buffer) => {
    buffers.set(partId, buffer);
  });
  const part = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  function load(parent: PyramidPart, id: string) {
    const entry = parent.children.find((child) => child.summary.id === id)!;
    return openPyramidPart(
      buffers.get(entry.ref.partId)!.slice(0),
      { kind: 'child', entry },
      limits,
    );
  }
  const scene = preparePyramidScene(part, compileWorldPack(Prisms), 'test', {
    maxInstances: 32_000,
  });
  return { scene, part, load, buffers, limits };
}

function pyramidFixture(graph = summaryGraph(), controlled = false) {
  const { scene, part, load } = pyramidScene(graph);
  const pyramid = navigation();
  const focus = vi.fn<(event: FocusChangeEvent) => void>();
  const hover = vi.fn<(event: HoverChangeEvent) => void>();
  const selection = vi.fn<(event: SelectionChangeEvent) => void>();
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      interaction: {
        ...(controlled && { selection: [], hover: null }),
        onFocusChange: focus,
        onHoverChange: hover,
        onSelectionChange: selection,
      },
      snapshot: scene.snapshot,
      pyramid,
    },
    () => true,
  );
  const index = getControllerTargetIndex(controller)!;
  function stage(parts: PyramidPart[]) {
    const snapshot = createPyramidView(
      part,
      scene.world,
      new Map(parts.map((p) => [p.ref.partId, p])),
    );
    const next = buildPyramidTargetIndex(snapshot);
    presentation.stage(next);
    const { model, silhouettes } = snapshot;
    const level = Uint8Array.from(model.regions, (region) =>
      region.children.length ? OPEN : region.rows.length ? COARSE : SUMMARY,
    );
    const view = createRegionView(next, { model, index: snapshot.part.index, silhouettes }).prepare(
      camera,
      { level, active: Array.from(level.keys()), requiredInstances: null },
    );
    return view.targets;
  }
  function publish(parts: PyramidPart[]) {
    presentation.prepare(stage(parts));
    presentation.commit();
    presentation.flush();
    return getControllerTargetIndex(controller)!;
  }
  function show(expanded: boolean) {
    const level = new Uint8Array(1 + part.children.length);
    level[0] = expanded ? (part.children.length ? OPEN : COARSE) : SUMMARY;
    if (expanded) {
      level.fill(SUMMARY, 1);
    }
    const active = expanded ? Array.from(level.keys()) : [0];
    const view = createRegionView(index, scene.overview).prepare(camera, {
      level,
      active,
      requiredInstances: null,
    });
    presentation.prepare(view.targets);
    presentation.commit();
    presentation.flush();
    return view;
  }
  return {
    scene,
    part,
    controller,
    presentation,
    index,
    show,
    load,
    stage,
    publish,
    focus,
    hover,
    selection,
    ...pyramid,
  };
}

it('publishes ordered selection changes without repinning the same map paths', () => {
  const { controller, installation, show, onSelection, presentation } = pyramidFixture(
    summaryGraph(),
    true,
  );
  show(true);
  controller.sync({ installation, selection: ['A', 'B'] });
  const selected = presentation.selected;
  const revision = presentation.selectionRevision;
  const highlights = controller.getHighlights();
  const published: string[][] = [];
  controller.subscribe(() => published.push([...controller.selection]));
  controller.sync({ installation, selection: ['B', 'A'] });
  expect(published).toEqual([['B', 'A']]);
  expect(controller.getHighlights()).toBe(highlights);
  expect(presentation.selected).toBe(selected);
  expect(presentation.selectionRevision).toBe(revision);
  expect(onSelection).toHaveBeenCalledOnce();
  controller.sync({ installation, selection: ['B', 'R'] });
  expect(onSelection).toHaveBeenCalledTimes(2);
  expect(presentation.selected).toEqual(new Set(['B', 'R']));
  expect(presentation.selectionRevision).toBeGreaterThan(revision);
});

it('invalidates map costs on a selection delta in the same set', () => {
  const { controller, show, onSelection, presentation } = pyramidFixture();
  show(true);
  controller.select('A');
  const selected = presentation.selected;
  const revision = presentation.selectionRevision;
  controller.select('B', 'add');
  expect(presentation.selected).toBe(selected);
  expect(presentation.selectionRevision).toBeGreaterThan(revision);
  expect(onSelection).toHaveBeenCalledTimes(2);
  expect(onSelection).toHaveBeenLastCalledWith(new Set(['A', 'B']));
});

it('binds proposals to their installation and pins only the accepted IDs', () => {
  const { controller, presentation, installation, selection, hover, onSelection, show } =
    pyramidFixture(summaryGraph(), true);
  show(true);
  const initial = presentation.selectionRevision;
  controller.select('n0');
  controller.setHover('A');
  expect(presentation.selectionRevision).toBe(initial);
  expect(controller.installation).toBe(installation);
  expect(selection.mock.calls[0]![0].installation).toBe(installation);
  expect(hover.mock.calls[0]![0].installation).toBe(installation);
  expect(onSelection).not.toHaveBeenCalled();
  const read = vi.fn(() => ['n0']);
  for (const token of [{}, { installation: navigation().installation }]) {
    expect(() =>
      controller.sync({
        ...token,
        get selection() {
          return read();
        },
      }),
    ).toThrow('Invalid interaction installation');
  }
  expect(read).not.toHaveBeenCalled();
  controller.sync({ installation, selection: ['n0'] });
  expect(onSelection).toHaveLastReturnedWith(new Set(['n0']));
  expect(onSelection.mock.calls[0]![0]).toBe(presentation.selected);
  expect(presentation.selectionRevision).not.toBe(initial);
  controller.sync({ installation, selection: [] });
  expect(onSelection).toHaveLastReturnedWith(new Set());
});

it.each([false, true])(
  'recovers focus from unloaded ancestors without keeping a target slot, controlled=%s',
  (controlled) => {
    const { controller, part, load, publish, focus, presentation, installation } = pyramidFixture(
      summaryGraph(),
      controlled,
    );
    const parent = load(part, 'A');
    const terminal = load(parent, 'A1');
    const warm = buildFocusTraversal(publish([parent, terminal]));
    controller.setFocus('n3');
    if (controlled) {
      controller.sync({ installation, hover: 'n3' });
    } else {
      controller.setHover('n3');
    }
    expect(presentation.focusAncestors).toEqual(['A1', 'A', 'R']);
    focus.mockClear();
    publish([]);
    expect(controller.getTarget('n3')).toBeNull();
    expect(controller.hoveredId).toBeNull();
    expect(controller.focusedId).toBe('A');
    expect(controller.getHighlights()).toMatchObject([{ id: 'A', roles: ['focused'] }]);
    publish([parent]);
    expect(controller.focusedId).toBe('A1');
    expect(presentation.focusOrigin).toBe('n3');
    const cold = buildFocusTraversal(publish([parent, load(parent, 'A1')]));
    expect(controller.focusedId).toBe('n3');
    expect(controller.hoveredId).toBeNull();
    expect(step(cold)).toEqual(step(warm));
    expect(step(cold, true)).toEqual(step(warm, true));
    expect(cold.info('n3', false)).toEqual(warm.info('n3', false));
    expect(cold.byDirection('n3', 'ArrowDown', camera)).toBe(
      warm.byDirection('n3', 'ArrowDown', camera),
    );
    expect(focus.mock.calls.map(([event]) => [event.next?.id, event.source])).toEqual([
      ['A', 'scene'],
      ['A1', 'scene'],
      ['n3', 'scene'],
    ]);
  },
);

it('keeps unchanged selection descriptors across a staged map and a discarded promotion', () => {
  const { controller, installation, presentation, scene, part, load, publish } = pyramidFixture(
    summaryGraph(),
    true,
  );
  const branch = load(part, 'A');
  const terminal = load(branch, 'A1');
  const leaf = load(part, 'B');
  const current = publish([leaf]);
  if (current.storage !== 'pyramid') {
    throw new Error('Expected a pyramid');
  }
  const previous = current.snapshot;
  const selection = ['B', 'n0', ...leaf.objects.map(({ id }) => id).reverse()];
  controller.sync({ installation, selection });
  const before = controller.getHighlights();
  function stage(parts: PyramidPart[]) {
    const resident = new Map(parts.map((p) => [p.ref.partId, p]));
    const next = buildPyramidTargetIndex(createPyramidView(part, scene.world, resident, previous));
    const staged = presentation.stage(next);
    expect(staged).toEqual(buildHighlights(next, selection, null, null).targets);
    const lookups = vi.spyOn(next.slots, 'get');
    try {
      presentation.prepare({
        slots: [],
        visible: () => false,
        parent: () => -1,
        unsupported: false,
      });
      expect(lookups.mock.calls.length).toBeLessThan(leaf.objects.length);
    } finally {
      lookups.mockRestore();
    }
    return staged;
  }
  expect(stage([leaf, branch])).toBe(before);
  presentation.discard();
  const promoted = stage([leaf, branch, terminal]);
  for (const target of promoted) {
    if (target.id === 'n0') {
      expect(target).toMatchObject({ address: { source: 'object' } });
    } else {
      expect(target).toBe(before.find(({ id }) => id === target.id));
    }
  }
  presentation.discard();
  expect(controller.getHighlights()).toBe(before);
  expect(before.find(({ id }) => id === 'n0')).toMatchObject({ address: { source: 'peak' } });
});

it('reorders surviving highlights after compaction and restores absent rows', () => {
  const graph = summaryGraph();
  const { controller, installation, presentation, scene, part, load, publish } = pyramidFixture(
    { ...graph, nodes: graph.nodes.slice(0, 20) },
    true,
  );
  const branch = load(part, 'A');
  const terminal = load(branch, 'A2');
  const leaf = load(part, 'B');
  const parts = [branch, terminal, leaf];
  const current = publish(parts);
  if (current.storage !== 'pyramid') {
    throw new Error('Expected a pyramid');
  }
  const selection = ['A1', 'B', 'n9', 'n10', ...leaf.objects.map(({ id }) => id)];
  controller.sync({ installation, selection, hover: 'n12' });
  controller.setFocus('B');
  const before = controller.getHighlights();
  const remaining = buildPyramidTargetIndex(
    createPyramidView(
      part,
      scene.world,
      new Map([
        [leaf.ref.partId, leaf],
        [branch.ref.partId, branch],
      ]),
      current.snapshot,
    ),
  );
  const staged = presentation.stage(remaining);
  expect(staged).toEqual(buildHighlights(remaining, selection, 'n12', 'B').targets);
  const order = (items: typeof before) => items.map(({ id }) => id).filter((id) => id !== 'n10');
  expect(order(staged)).not.toEqual(order(before));
  expect(staged.find(({ id }) => id === 'n9')).toMatchObject({ address: { source: 'peak' } });
  presentation.discard();
  publish([leaf]);
  expect(controller.getHighlights().some(({ id }) => id === 'n10')).toBe(false);
  publish(parts);
  expect(controller.getHighlights()).toEqual(before);
});

it('updates selected peak addresses without scanning offscreen highlights', () => {
  const { controller, installation, presentation, part, load, publish } = pyramidFixture(
    summaryGraph(),
    true,
  );
  const leaf = load(part, 'B');
  const index = publish([leaf]);
  if (index.storage !== 'pyramid') {
    throw new Error('Expected a pyramid');
  }
  const { model, silhouettes, part: root } = index.snapshot;
  const makeView = (active: number[]) =>
    createRegionView(index, { model, silhouettes, index: root.index }).prepare(camera, {
      level: Uint8Array.from(model.regions, (region) => (region.children.length ? OPEN : SUMMARY)),
      active,
      requiredInstances: null,
    }).targets;
  const overview = makeView(model.regions.map((_, i) => i));
  const empty = makeView([]);
  const exact = index.view!;
  controller.sync({ installation, selection: leaf.objects.map(({ id }) => id) });
  const selected = () => controller.getHighlights().find(({ id }) => id === 'n12');
  const untouched = controller.getHighlights().find(({ id }) => id === 'n13');
  function show(view: TargetView) {
    presentation.prepare(view);
    presentation.commit();
    presentation.flush();
  }

  show(empty);
  const lookups = vi.spyOn(index.slots, 'get');
  try {
    show(overview);
    expect(selected()).toMatchObject({ address: { source: 'peak' } });
    show(empty);
    expect(selected()).toMatchObject({ address: { source: 'object' } });
    expect(lookups.mock.calls.length).toBeLessThan(leaf.objects.length);
  } finally {
    lookups.mockRestore();
  }
  show(overview);
  presentation.reset(true);
  show(empty);
  expect(selected()).toMatchObject({ address: { source: 'object' } });
  show(overview);
  show(exact);
  expect(selected()).toMatchObject({ address: { source: 'object' } });
  expect(controller.getHighlights().find(({ id }) => id === 'n13')).toBe(untouched);
});

it('requires a committed exact target to complete a reveal of an already visible peak', () => {
  const { controller, part, load, show, stage, focus, presentation } = pyramidFixture();
  show(true);
  controller.select('n0');
  const parent = load(part, 'A');
  const terminal = load(parent, 'A1');
  presentation.beginReveal();
  presentation.setReveal('n0');
  const candidate = { focusId: 'n0', focusedReveal: true };
  presentation.prepare(stage([parent, terminal]), undefined, candidate);
  presentation.discard();
  expect(controller.getTarget('n0')).toMatchObject({ address: { source: 'peak' } });
  expect(controller.getTarget('n3')).toBeNull();
  expect(controller.focusedId).toBeNull();
  expect(focus).not.toHaveBeenCalled();
  presentation.prepare(stage([parent, terminal]), undefined, candidate);
  presentation.commit();
  const address = { source: 'object', partId: terminal.ref.partId };
  expect(controller.getHighlights()).toMatchObject([
    { id: 'n0', address, roles: ['selected', 'focused'] },
  ]);
  expect(controller.getTarget('n0')).toMatchObject({ address });
  expect(focus).not.toHaveBeenCalled();
  presentation.flush();
  expect(focus).toHaveBeenCalledExactlyOnceWith({
    source: 'programmatic',
    next: controller.getTarget('n0'),
    previous: null,
  });
  expect(awaitingFocus(controller)).toBe(false);
  expect(presentation.focusOrigin).toBe('n0');
});

it('cancels a pyramid focus return on a modified background click', () => {
  const { controller, part, load, publish, onIntent } = pyramidFixture();
  const parent = load(part, 'A');
  const terminal = load(parent, 'A1');
  publish([parent, terminal]);
  controller.setFocus('n3');
  publish([]);
  expect(controller.focusedId).toBe('A');
  controller.applyClickHit(
    {
      storage: 'pyramid',
      kind: 'background',
      partId: part.ref.partId,
      version: part.ref.version,
      worldPoint: { u: 0, v: 0, z: 0 },
    },
    'toggle',
  );
  expect(onIntent).toHaveBeenLastCalledWith(null);
  expect(awaitingFocus(controller)).toBe(false);
  publish([parent, terminal]);
  expect(controller.focusedId).toBe('A');
});

// The exact destination with a focus contour costs 22 instances. Selecting P
// first forces even that cut to wait for the host to move selection to B1.
async function focusTransfer(budget: number, accept: boolean) {
  const { scene, part, buffers, limits } = pyramidScene({
    containers: [
      { id: 'P', parentId: null },
      { id: 'A', parentId: 'P' },
      { id: 'B', parentId: 'P' },
    ],
    nodes: ['A', 'B'].flatMap((containerId) =>
      Array.from({ length: 8 }, (_, i) => ({
        id: containerId + i,
        containerId,
        heightEnvelope: i === 0 ? (containerId === 'A' ? 5 : 4) : 1,
        attributes: { metric: Number(i === 0) },
      })),
    ),
    edges: [],
    landmarks: [],
  });
  const cache = createPyramidCache(
    {
      ref: part.ref,
      limits,
      cache: limits,
      read: ({ partId }) => Promise.resolve(buffers.get(partId)!.slice(0)),
      loadEntityEdges: vi.fn(),
      locate: vi.fn(),
    },
    part,
    { changed: vi.fn(), evict: vi.fn(), error: vi.fn() },
  );
  const demand = part.children.map(({ ref }) => ref.partId);
  cache.commit({
    used: [],
    demand,
    demandKey: 0,
    coverage: { missed: [], waiting: [], deferred: [], sole: null, cheaper: false },
  });
  await setImmediate();
  expect(cache.parts.size).toBe(1 + demand.length);
  const resident = scene.stage(cache.parts);
  const nav = createPyramidNavigation(cache, {
    live: () => true,
    selectEdge: vi.fn(),
    publishing: () => presentation.publishing,
    available: () => true,
    begin: () => presentation.beginReveal(),
    focus: (id) => presentation.setReveal(id),
    afterAccessibility: (release) => presentation.afterAccessibility(release),
    invalidate: vi.fn(),
  });
  const { installation } = nav;
  const selection = vi.fn<(event: SelectionChangeEvent) => void>();
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: resident.snapshot,
      interaction: { selection: [], onSelectionChange: selection },
      pyramid: { installation, onIntent: nav.cancel, onSelection: (ids) => cache.select(ids) },
    },
    () => true,
  );
  const camera = createViewportCamera({ mode: 'plan', widthCss: 640, heightCss: 420, zoom: 0.1 });
  const draw = drawPrepared(resident).replay(camera, 1, budget, { interaction: presentation });
  function frame(now: number) {
    nav.prepare(camera);
    const { lod, view } = draw(now);
    presentation.prepare(view.targets, undefined, lod);
    presentation.commit();
    nav.commit(lod);
    presentation.flush();
    return lod;
  }
  frame(0);
  controller.setFocus('A0');
  if (accept) {
    controller.sync({ installation, selection: ['P'] });
  }
  frame(200);
  const result = installation.reveal('B1');
  await setImmediate();
  expect(frame(400).transitioning).toBe(true);
  expect(controller.focusedId).toBe('P');
  expect(presentation.focusOrigin).toBe('A0');
  expect(presentation.reveal).toBe('B1');
  return { controller, presentation, result, selection, frame, cache };
}

it.each([
  [false, 21, 'budget'],
  [false, 22, 'focused'],
  [false, 23, 'focused'],
  [true, 21, 'budget'],
  [true, 22, 'focused'],
  [true, 23, 'focused'],
] as const)(
  'keeps reveal priority when selecting its destination mid-transition, accepted=%s budget=%i',
  async (accepted, budget, expected) => {
    const { controller, presentation, result, selection, frame, cache } = await focusTransfer(
      budget,
      accepted,
    );
    const intent = presentation.intent;
    controller.select('B1');
    const proposal = selection.mock.calls[0]![0];
    if (accepted) {
      controller.sync({ installation: proposal.installation!, selection: proposal.next });
      controller.select('B1');
      expect(selection).toHaveBeenCalledOnce();
    }
    expect(presentation.focusOrigin).toBe('P');
    expect(presentation.focusAncestors).toEqual([]);
    frame(600);
    frame(900);
    expect(await result).toBe(expected);
    expect(cache.detail().lastError).toBeNull();
    expect(controller.selection).toEqual(accepted ? ['B1'] : []);
    expect(controller.focusedId).toBe(expected === 'focused' ? 'B1' : 'P');
    expect(awaitingFocus(controller)).toBe(false);
    if (expected === 'focused') {
      expect(presentation.intent).toBe(intent);
    }
  },
);

it.each(['A0', 'P'])('cancels a competing reveal when selecting %s mid-transition', async (id) => {
  const { controller, presentation, result } = await focusTransfer(22, false);
  controller.select(id);
  expect(await result).toBe('cancelled');
  expect(presentation.intent.id).toBeNull();
  expect(presentation.focusOrigin).toBe(id);
  expect(awaitingFocus(controller)).toBe(id === 'A0');
});

it('rebinds an unchanged focus and selection when the carrier changes in a resident tree', () => {
  const { controller, part, load, publish, presentation, focus } = pyramidFixture();
  const parent = load(part, 'A');
  const terminal = load(parent, 'A1');
  const index = publish([parent, terminal]);
  if (index.storage !== 'pyramid') {
    throw new Error('Expected pyramid');
  }
  const { model, silhouettes } = index.snapshot;
  const { id } = terminal.summary.peak!;
  const views = createRegionView(index, { model, index: index.snapshot.part.index, silhouettes });
  let previous: ReturnType<typeof views.prepare> | undefined;
  function show(exact: boolean) {
    const level = Uint8Array.from(model.regions, (region) =>
      region.children.length ? OPEN : exact && region.rows.length ? COARSE : SUMMARY,
    );
    const view = views.prepare(
      camera,
      { level, active: Array.from(level.keys()), requiredInstances: null },
      previous,
    );
    previous = view;
    presentation.prepare(view.targets);
    presentation.commit();
    presentation.flush();
  }
  const target = controller.getTarget(id)!;
  if (target.storage !== 'pyramid' || target.kind !== 'node') {
    throw new Error('Expected node');
  }
  controller.setFocus(id);
  controller.select(id);
  focus.mockClear();
  const stale = { ...target, worldPoint: { u: 0, v: 0, z: 0 } };
  show(false);
  expect(controller.getTarget(id)).toMatchObject({
    address: { source: 'peak', partId: parent.ref.partId },
  });
  expect(controller.getHighlights()).toMatchObject([
    { id, address: { source: 'peak', partId: parent.ref.partId }, roles: ['selected', 'focused'] },
  ]);
  expect(() => controller.applyHoverHit(stale)).toThrow(RangeError);
  show(true);
  expect(controller.getHighlights()).toMatchObject([{ id, address: target.address }]);
  expect(controller.getTarget(id)).toEqual(target);
  expect(focus).not.toHaveBeenCalled();
});

it('cancels a pending reveal on explicit focus or activation even without a state change', () => {
  const { controller, presentation, onIntent, show } = pyramidFixture(summaryGraph(), true);
  show(true);
  presentation.beginReveal();
  expect(awaitingFocus(controller)).toBe(true);
  controller.setFocus(null);
  expect(onIntent).toHaveBeenCalledExactlyOnceWith();
  expect(awaitingFocus(controller)).toBe(false);
  presentation.beginReveal();
  controller.select('A');
  expect(onIntent).toHaveBeenLastCalledWith('A');
  expect(controller.selection).toEqual([]);
});

it('keeps logical peak ownership distinct from its accessible parent in a compact part', () => {
  const { controller, index, part, show } = pyramidFixture();
  const open = show(true);
  const { version, partId } = part.ref;
  expect(index.slots.size).toBe(5);
  expect(index.entityRows).toHaveLength(2);
  expect(open.detailChunks).toHaveLength(2);
  for (const id of ['A1', 'A2', 'n1', 'n9']) {
    expect(controller.getTarget(id)).toBeNull();
    expect(() => controller.select(id)).toThrow('Unknown interaction target');
  }
  const tower = controller.getTarget('n0')!;
  const row = part.children.findIndex((child) => child.summary.id === 'A');
  expect(tower).toMatchObject({
    storage: 'pyramid',
    version,
    partId,
    kind: 'node',
    id: 'n0',
    containerId: 'A1',
    fragmentId: 'p:A1',
    address: { version, partId, row, source: 'peak' },
  });
  expect(tower).not.toHaveProperty('fragmentIndex');
  if (tower.storage !== 'pyramid' || tower.kind !== 'node') {
    throw new Error('Expected peak');
  }
  expect(Object.isFrozen(tower.address)).toBe(true);
  expect(Object.isFrozen(tower.version)).toBe(true);
  const hit = { ...tower, worldPoint: { u: 4.5, v: 19.5, z: 0 } };
  controller.applyClickHit(hit);
  controller.setFocus('n0');
  expect(controller.getHighlights()).toMatchObject([
    {
      storage: 'pyramid',
      version,
      partId,
      fragmentId: 'p:A1',
      address: tower.address,
      roles: ['selected', 'focused'],
    },
  ]);
  expect(controller.getHighlights()[0]).not.toHaveProperty('containerId');
  expect(controller.getHighlights()[0]).not.toHaveProperty('parentId');
  const table = buildFocusTraversal(index);
  expect(step(table)).toEqual(['R', 'B', 'n12', 'A', 'n0']);
  expect(table.info('n0', true)).toEqual(focusTargetInfo(index, tower, true));
  expect(table.info('n0', true)).toMatchObject({ containerId: 'A', fragmentId: 'p:A', level: 3 });
  for (const wrong of [
    { ...hit, partId: partId + 1 },
    { ...hit, version: { ...version, access: 'revoked' } },
    { ...hit, address: { ...hit.address, row: row + 1 } },
    { ...hit, address: { ...hit.address, version: { ...version, source: 'other' } } },
    { ...hit, containerId: 'A', fragmentId: 'p:A' },
  ]) {
    expect(() => controller.applyHoverHit(wrong)).toThrow(RangeError);
  }
  expect(controller.hoveredId).toBeNull();
  controller.setFocus('n12');
  show(false);
  expect(controller.focusedId).toBe('R');
  expect(controller.selection).toEqual(['n0']);
  expect(step(buildFocusTraversal(index))).toEqual(['R', 'n0']);
  expect(buildFocusTraversal(index).info('n0', true)).toMatchObject({ containerId: 'R', level: 2 });
  expect(() => controller.setHover('n12')).toThrow('not visible');
  show(true);
  expect(controller.focusedId).toBe('n12');
});

it('addresses exact rows in terminal order and limits controlled writes to delivered IDs', () => {
  const graph = {
    containers: [{ id: 'r', parentId: null }],
    nodes: Array.from({ length: 10 }, (_, i) => ({ id: 'n' + i, containerId: 'r' })),
    landmarks: [{ id: 'tower', kind: 'marker', containerId: 'r', heightEnvelope: 3 }],
    edges: [],
  };
  const { controller, index, part, show, scene, installation } = pyramidFixture(graph, true);
  const view = show(true);
  const expected = ['r', ...part.objects.map((object) => object.id)];
  expect(step(buildFocusTraversal(index))).toEqual(expected);
  for (const [row, { id, landmarkKind }] of part.objects.entries()) {
    expect(controller.getTarget(id)).toMatchObject({
      storage: 'pyramid',
      kind: landmarkKind ? 'landmark' : 'node',
      address: { row, source: 'object' },
    });
  }
  const shifted = part.objects.find(({ rank }, i) => rank !== i)!;
  const backend = { setChunk: vi.fn(), setOverlay: vi.fn() };
  const highlights = createHighlights(backend, scene.snapshot, scene.world, 'object/', {
    lod: true,
  });
  controller.sync({ installation, selection: [shifted.id] });
  highlights.sync(controller.getHighlights());
  const pages: string[] = [];
  expect(highlights.appendLod(view, 'isometric', () => [], 'mandatory', pages, 0)).toBe(1);
  expect(backend.setChunk).toHaveBeenCalledTimes(2);
  expect(backend.setChunk).toHaveBeenCalledWith(pages[0], {
    originU: shifted.u,
    originV: shifted.v,
    geometryRevision: 0,
  });
  highlights.dispose();
  controller.sync({ installation, selection: ['n3'], hover: 'n2' });
  show(false);
  expect(() => controller.sync({ installation, hover: 'n2' })).toThrow('not visible');
  expect(() => controller.sync({ installation, selection: ['hidden'] })).toThrow(
    'Unknown interaction target',
  );
  expect(controller.selection).toEqual(['n3']);
  controller.sync({ installation, selection: [], hover: null });
  expect(controller.getHighlights()).toHaveLength(0);
});

it('retains and releases a ground contour without any object chunks', () => {
  const { controller, scene, show } = pyramidFixture({
    containers: [{ id: 'empty', parentId: null }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  const view = show(false);
  expect(scene.snapshot.chunks).toHaveLength(0);
  const backend = { setChunk: vi.fn(), setOverlay: vi.fn() };
  const highlights = createHighlights(backend, scene.snapshot, scene.world, 'ground/', {
    lod: true,
  });
  controller.setFocus('empty');
  highlights.sync(controller.getHighlights());
  const field = scene.lod.ground[0]![0]!;
  for (const mode of ['plan', 'isometric'] as const) {
    const pages: string[] = [];
    expect(highlights.appendLod(view, mode, () => [field], 'mandatory', pages, 0)).toBe(1);
    expect(pages).toEqual(['ground/0']);
  }
  expect(backend.setChunk).toHaveBeenCalledOnce();
  expect(backend.setChunk).toHaveBeenCalledWith('ground/0', {
    originU: field.originU,
    originV: field.originV,
    geometryRevision: 0,
  });
  expect(backend.setOverlay).toHaveBeenCalledOnce();
  expect(backend.setOverlay).toHaveBeenCalledWith(
    'ground/0',
    expect.objectContaining({
      polylines: [expect.objectContaining({ segments: field.perimeter })],
    }),
  );
  highlights.dispose();
  expect(backend.setChunk).toHaveBeenLastCalledWith('ground/0', null);
});
