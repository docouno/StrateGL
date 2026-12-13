import { expect, it, vi } from 'vitest';
import {
  acceptsKeyboardInput,
  awaitingFocus,
  createInteractionControllerWithLifetime,
  dispatchInput,
  type FocusChangeEvent,
  type HoverChangeEvent,
  type InteractionController,
} from '../src/interaction/controller.js';
import {
  buildFocusTraversal,
  focusTargetInfo,
  type FocusTraversal,
} from '../src/interaction/focus-traversal.js';
import {
  buildTargetIndex,
  isResident,
  idAtSlot,
  targetFor,
  type TargetIndex,
  getControllerTargetIndex,
  type TargetView,
} from '../src/interaction/target-index.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../src/layout/detail.js';
import { buildOverviewIndex } from '../src/layout/overview-index.js';
import { buildSummaries } from '../src/layout/summary.js';
import { createRegionView } from '../src/runtime/region-view.js';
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
    index: buildOverviewIndex(model.regions, snapshot.geometryRevision),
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

function hit(controller: InteractionController, id: string) {
  const target = controller.getTarget(id);
  if (target?.kind !== 'node') {
    throw new Error('Expected a node');
  }
  return {
    ...target,
    geometryRevision: controller.snapshot.geometryRevision,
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
  'reports a superseded direct %s before checking visibility on another installation',
  (method) => {
    const { controller, presentation, open, show, selection, hover } = fixture();
    show(open);
    const target = hit(controller, 'n0');
    const record = controller.snapshot.fragments[target.fragmentIndex]!;
    Object.defineProperty(record, 'logicalContainerId', {
      get() {
        presentation.clear(null);
        return target.containerId;
      },
    });
    expect(() => controller[method](target)).toThrow(
      new RangeError('Interaction installation changed'),
    );
    expect(controller.getTarget(target.id)).toBeNull();
    expect(hover).not.toHaveBeenCalled();
    expect(selection).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'abandons a frame withdrawn while resolving a hover target, controlled=%s',
  (controlled) => {
    const { controller, presentation, open, show, hover } = fixture(controlled);
    show(open);
    const target = hit(controller, 'n0');
    const record = controller.snapshot.fragments[target.fragmentIndex]!;
    let replaced = false;
    Object.defineProperty(record, 'logicalContainerId', {
      get() {
        replaced = true;
        presentation.clear(null);
        return target.containerId;
      },
    });
    hover.mockClear();
    expect(presentation.prepare(open, target)).toBeNull();
    expect(replaced).toBe(true);
    presentation.commit();
    presentation.flush();
    expect(controller.getTarget(target.id)).toBeNull();
    expect(controller.getHighlights()).toEqual([]);
    expect(hover).not.toHaveBeenCalled();
  },
);

it('keeps focus restoration when a newer selection interrupts activation', () => {
  const { controller, presentation, open, closed, show } = fixture();
  show(open);
  controller.setFocus('n3');
  show(closed);
  const intent = presentation.intent;
  const record = controller.snapshot.fragments[0]!;
  const u = record.u;
  Object.defineProperty(record, 'u', {
    get() {
      controller.select('n3');
      return u;
    },
  });
  controller.select('R');
  expect(controller.selection).toEqual(['n3']);
  expect(presentation.intent).toBe(intent);
  expect(awaitingFocus(controller)).toBe(true);
  show(open);
  expect(controller.focusedId).toBe('n3');
});

it.each([true, false])(
  'keeps focus restoration if the last bounds read invalidates a native click, controlled=%s',
  (controlled) => {
    let current = true;
    const { controller, presentation, open, closed, show, selection } = fixture(
      controlled,
      false,
      undefined,
      () => current,
    );
    show(open);
    controller.setFocus('n3');
    show(closed);
    const intent = presentation.intent;
    const before = controller.getHighlights();
    const fragment = controller.snapshot.fragments[0]!;
    const width = fragment.spanU;
    // Both paths build an event target. Only internal selection also reads
    // the bounds when constructing the highlight.
    let remaining = controlled ? 1 : 2;
    Object.defineProperty(fragment, 'spanU', {
      get() {
        if (--remaining === 0) {
          current = false;
        }
        return width;
      },
    });
    const result = dispatchInput(controller, (input) =>
      input.applyClickHit({
        kind: 'container',
        id: 'R',
        fragmentId: fragment.fragmentId,
        fragmentIndex: 0,
        geometryRevision: controller.snapshot.geometryRevision,
        worldPoint: { u: 0, v: 0, z: 0 },
      }),
    );
    expect(remaining).toBe(0);
    expect(result).toBeNull();
    expect(selection).not.toHaveBeenCalled();
    expect(controller.getHighlights()).toBe(before);
    expect(presentation.intent).toBe(intent);
    expect(awaitingFocus(controller)).toBe(true);
    current = true;
    show(open);
    expect(controller.focusedId).toBe('n3');
  },
);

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

it.each(['during', 'after'])(
  'abandons a hover frame when focus changes %s target preparation',
  (when) => {
    const { controller, presentation, open, show, hover } = fixture();
    show(open);
    const target = hit(controller, 'n0');
    const focus = () => controller.setFocus('B');
    if (when === 'during') {
      Object.defineProperty(controller.snapshot.fragments[target.fragmentIndex]!, 'fragmentId', {
        get() {
          focus();
          return target.fragmentId;
        },
      });
    }
    presentation.prepare(open, target);
    if (when === 'after') {
      focus();
    }
    presentation.commit();
    presentation.flush();
    expect(controller.focusedId).toBe('B');
    expect(controller.hoveredId).toBeNull();
    expect(controller.getHighlights()).toMatchObject([{ id: 'B', roles: ['focused'] }]);
    expect(hover).not.toHaveBeenCalled();
  },
);

it('ignores commands addressing the retiring index while binding the new scene', () => {
  const { controller, presentation, open, show, selection } = fixture();
  show(open);
  controller.select('R');
  const next = snapshot();
  const targets = buildTargetIndex(next);
  const fragment = next.fragments[0]!;
  const u = fragment.u;
  Object.defineProperty(fragment, 'u', {
    get() {
      controller.select('n3');
      return u;
    },
  });
  selection.mockClear();
  presentation.setScene(targets);
  expect(controller.snapshot).toBe(next);
  expect(controller.selection).toEqual(['R']);
  expect(controller.getHighlights()).toMatchObject([{ id: 'R', roles: ['selected'] }]);
  expect(selection).not.toHaveBeenCalled();
  controller.select('n3');
  expect(controller.selection).toEqual(['n3']);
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
    controller.applyClickHit({
      kind: 'background',
      geometryRevision: controller.snapshot.geometryRevision,
      worldPoint: { u: 0, v: 0, z: 0 },
    });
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
            kind: 'background',
            geometryRevision: controller.snapshot.geometryRevision,
            worldPoint: { u: 0, v: 0, z: 0 },
          });
          break;
        case 'scene':
        case 'disable':
          presentation.reset(true);
          controller.setScene(action === 'scene' ? snapshot() : controller.snapshot);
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
