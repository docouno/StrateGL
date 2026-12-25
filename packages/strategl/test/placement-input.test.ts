import { expect, it, vi } from 'vitest';
import { createInteractionControllerWithLifetime } from '../src/interaction/controller.js';
import { pickScene } from '../src/interaction/pick.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type GraphLayout, type PlacementState } from '../src/layout.js';
import { FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { placementRegion } from '../src/layout/summary.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { SEGMENT_STRIDE } from '../src/render/descriptors.js';
import { attachRuntimeInput } from '../src/runtime/input.js';
import { createPlacementRuntime, type PlacementPreview } from '../src/runtime/placement.js';
import { createPlacementInput } from '../src/runtime/placement-input.js';
import { visibleMarker } from '../src/runtime/placement-overlay.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createSelector } from '../src/runtime/selector.js';
import { visibleSummary } from '../src/runtime/visibility.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { createSurfaceKeys } from '../src/viewport/surface-events.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const world = compileWorldPack(Prisms);
const first = { explicitContainerId: 'root', localU: 1, localV: 3 };
const second = { ...first, localU: 3 };

function mountInput(
  origin = 0,
  adaptive = false,
  reserve = 1,
  layout?: GraphLayout,
  withPreview = true,
  initial?: PlacementState,
) {
  const events: (PlacementPreview | 'change' | null)[] = [];
  const host = {
    visible: true,
    allowed: true,
    canMove: undefined as ((id: string) => boolean) | undefined,
    onView: undefined as (() => void) | undefined,
    onSample: undefined as (() => void) | undefined,
    canPick: () => true,
    focus: () => true,
    onPreview: (p: PlacementPreview | null) => {
      events.push(p);
    },
  };
  const graph =
    layout ??
    layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: Array.from({ length: 4 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { origin: { u: origin, v: origin }, minFreeSlots: reserve },
    );
  const scene = prepareScene(packScene(graph), world, 'test', {
    ...(adaptive && { lod: { maxInstances: 500 } }),
    placement: {
      baseKey: 'fixture',
      ...(initial && { initial }),
      canMove: (id) => (host.canMove ? host.canMove(id) : host.allowed),
      ...(withPreview && { onPreview: (p: PlacementPreview | null) => host.onPreview(p) }),
      onChange: () => events.push('change'),
    },
  });
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: origin + 3,
    centerV: origin + 3,
    widthCss: 600,
    heightCss: 600,
    zoom: 60,
  });
  const overlays = new Map<string, RenderOverlay>();
  const chunks = new Map<string, RenderChunk>();
  const renderer = {
    setChunk(id: string, value: RenderChunk | null) {
      if (value) {
        chunks.set(id, value);
      } else {
        chunks.delete(id);
        overlays.delete(id);
      }
    },
    setOverlay: vi.fn((id: string, value: RenderOverlay | null) => {
      if (value) {
        overlays.set(id, value);
      }
    }),
  };
  let regions: RegionView | undefined;
  const runtime = createPlacementRuntime({
    scene: () => scene,
    ready: () => true,
    active: () => input.active,
    begin: (id) => input.begin(id),
    cancel: () => input.cancel(),
    publish(_binding, draft, accepted) {
      draft.commit();
      accepted();
    },
  });
  const invalidate = vi.fn();
  const abandon = vi.fn();
  function sample(x: number, y: number) {
    return { x, y, hit: pickScene(scene, camera, x, y, 'full', undefined, regions)! };
  }
  const pick = vi.fn((x: number, y: number) => {
    host.onSample?.();
    return host.visible ? sample(x, y) : null;
  });
  const input: ReturnType<typeof createPlacementInput> = createPlacementInput(
    {
      scene: () => scene,
      regions: () => regions,
      directDetail: () => 'full',
      previewsReady: () => true,
      allow: runtime.allow,
      move: runtime.move,
      invalidate,
    },
    {
      view: () => {
        host.onView?.();
        return camera;
      },
      canPick: () => host.canPick(),
      shapeRevision: () => 1,
      exposed: (view, x, y) =>
        x >= 0 && y >= 0 && x < view.widthCss && y < view.heightCss
          ? { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5, marginX: 1 / 16, marginY: 1 / 16 }
          : null,
      sample: pick,
      owns: () => host.visible,
      remember() {},
      preview(deliver) {
        deliver();
      },
      needsHover: () => false,
      focus: () => host.focus(),
      abandon,
    },
  );
  runtime.install();
  const editor = runtime.editor!;

  function frame(budget = Infinity, summary: boolean | number = false) {
    if (scene.overview) {
      const index = buildTargetIndex(scene.snapshot, scene.targets);
      const { regions: parts } = scene.overview.model;
      const level = Uint8Array.from(parts, (part) =>
        part.children.length ? OPEN : part.count ? FULL : SUMMARY,
      );
      let active: number[];
      if (summary === true) {
        level.fill(0);
        level[0] = SUMMARY;
        active = [0];
      } else {
        if (typeof summary === 'number') {
          level[summary] = SUMMARY;
        }
        active = Array.from(level.keys());
      }
      regions = createRegionView(index, scene.overview).prepare(camera, {
        level,
        active,
        requiredInstances: null,
      });
    }
    const overlay = input.prepare(renderer, camera, regions, budget, 'full');
    const ids: string[] = [];
    overlay?.append(ids);
    expect(overlay?.maskCount ?? 0).toBe(ids.length);
    const lines = ids.flatMap((id) => overlays.get(id)!.polylines);
    const count = lines.reduce((price, p) => price + p.segments.length / SEGMENT_STRIDE, 0);
    expect(overlay?.cost ?? 0).toBe(count);
    input.commit();
    input.flush();
    return count;
  }

  function press(x: number, y: number) {
    return input.press(
      {
        pointerId: 7,
        isPrimary: true,
        pointerType: 'mouse',
        shiftKey: false,
        clientX: x,
        clientY: y,
      },
      sample(x, y).hit,
      x,
      y,
    );
  }
  frame();
  return {
    scene,
    editor,
    host,
    input,
    camera,
    events,
    pick,
    press,
    frame,
    invalidate,
    abandon,
    renderer,
    chunks,
  };
}

// Plan centers are (210,210) for n0, (210,330) and (330,330) for the two holes.
it('requires a frame of the final drop target and leaves no stale overlay', () => {
  const { press, input, editor, events, invalidate, renderer, frame, chunks } = mountInput();
  const drag = press(210, 210)!;
  drag.move(210, 330, true);
  expect(frame()).toBe(8);
  expect(events).toHaveLength(1);
  drag.move(215, 330, true);
  expect(invalidate).toHaveBeenCalledTimes(1);
  drag.move(270, 330, true);
  expect(frame()).toBe(4);
  drag.release(330, 330, true);
  expect(editor.revision).toBe(0);
  expect(editor.move('n0', first)).toEqual({ ok: false, reason: 'unavailable' });
  expect(frame()).toBe(8);
  expect(events).toEqual([
    expect.objectContaining({ reason: null, target: first }),
    expect.objectContaining({ reason: 'outside', target: null }),
    expect.objectContaining({ reason: null, target: second }),
    'change',
    null,
  ]);
  expect(renderer.setOverlay).toHaveBeenCalledTimes(2);
  expect(editor.get('n0')).toEqual({ slot: second, pinned: true });
  expect(input.active).toBe(false);
  expect(frame()).toBe(0);
  expect(chunks.size).toBe(0);
});

it('distinguishes a tangent hit from an exposed part of the node for both gestures', () => {
  const { editor, camera, frame, press } = mountInput();
  camera.flyTo({ centerU: 7, centerV: 3, zoom: 60 }, 0);
  frame();
  // Picking includes a boundary, but a node ending at x=0 is not visible.
  expect(editor.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
  expect(press(0, 210)).toBeUndefined();
  camera.panBy(1, 0);
  frame();
  expect(editor.begin('n0')).toEqual({ ok: true });
  editor.cancel();
  press(0, 210)!.release(91, 330, true);
  frame();
  expect(editor.get('n0')?.slot).toEqual(second);
});

it('gives both indicators their full price or refuses the whole hint', () => {
  const { press, editor, frame, events, chunks } = mountInput();
  const drag = press(210, 210)!;
  drag.move(330, 210, true);
  expect(events.at(-1)).toMatchObject({ reason: 'occupied' });
  expect(frame(10)).toBe(10);
  drag.move(210, 330, true);
  expect(frame(7)).toBe(0);
  expect(chunks.size).toBe(0);
  expect(events.at(-1)).toMatchObject({ reason: 'unavailable' });
  drag.release(210, 330, true);
  expect(events.at(-1)).toBeNull();
  expect(editor.revision).toBe(0);
});

it('reuses the same-slot hover hit and samples a displayed destination once on release', () => {
  const { editor, input, pick, frame, press } = mountInput();
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(210, 330, true);
  frame();
  pick.mockClear();
  const hit = input.hover(211, 330, true);
  expect(pick).toHaveBeenCalledOnce();
  expect(hit).toMatchObject({ kind: 'container', id: 'root' });
  expect(pick).toHaveReturnedWith({ x: 211, y: 330, hit });
  const choice = press(211, 330)!;
  pick.mockClear();
  choice.release(211, 330, false);
  expect(pick).toHaveBeenCalledOnce();
  expect(editor.get('n0')).toEqual({ slot: first, pinned: true });
});

it('reuses cross-slot hover hits without onPreview and defers to refreshHover when sample is null', () => {
  const { host, editor, input, pick } = mountInput(0, false, 1, undefined, false);
  expect(editor.begin('n0')).toEqual({ ok: true });
  const firstHit = input.hover(210, 330, true);
  expect(firstHit).toMatchObject({ kind: 'container', id: 'root' });
  pick.mockClear();
  const secondHit = input.hover(330, 330, true);
  expect(pick).toHaveBeenCalledOnce();
  expect(secondHit).toMatchObject({ kind: 'container', id: 'root' });
  host.visible = false;
  expect(input.hover(330, 330, true)).toBeUndefined();
});

it('cancels an armed press if synchronous canMove shifts the sampled destination', () => {
  const { host, editor, input, pick, press, events } = mountInput();
  let shifted = false;
  const originalPick = pick.getMockImplementation()!;
  pick.mockImplementation((x, y) => (shifted ? originalPick(210, 330) : originalPick(x, y)));
  expect(editor.begin('n0')).toEqual({ ok: true });
  let allowCalls = 0;
  host.canMove = () => {
    if (++allowCalls === 1) {
      shifted = true;
    }
    return true;
  };
  // Press on occupied n1 at (330, 210); canMove shifts sampling to free slot (210, 330).
  const action = press(330, 210);
  expect(action).toBeUndefined();
  expect(input.active).toBe(false);
  expect(events.at(-2)).toMatchObject({ reason: 'cancelled' });
  expect(events.at(-1)).toBeNull();
  expect(editor.revision).toBe(0);
});

it('cancels a direct drag release without move if canMove shifts the sampled destination', () => {
  const { host, editor, input, pick, press, frame, events } = mountInput();
  let shifted = false;
  const originalPick = pick.getMockImplementation()!;
  pick.mockImplementation((x, y) => (shifted ? originalPick(330, 330) : originalPick(x, y)));
  let allowCalls = 0;
  host.canMove = () => {
    if (++allowCalls === 2) {
      shifted = true;
    }
    return true;
  };
  // Press on n0 at (210, 210), then release directly over occupied n1 at (330, 210) with dragging=true.
  const action = press(210, 210)!;
  action.release(330, 210, true);
  expect(input.active).toBe(false);
  expect(events).toEqual([]);
  expect(editor.revision).toBe(0);

  // Positive control: without a shift, releasing directly over the free slot commits on the next frame.
  shifted = false;
  host.canMove = () => true;
  const direct = press(210, 210)!;
  direct.release(330, 330, true);
  frame();
  expect(input.active).toBe(false);
  expect(editor.revision).toBe(1);
});

it('preserves the primary onPreview error when cancel cleanup also throws', () => {
  const { host, editor, input, events } = mountInput();
  const report = host.onPreview;
  const primary = new Error('cancelled failed');
  const cleanup = new Error('clear failed');
  expect(editor.begin('n0')).toEqual({ ok: true });
  host.onPreview = (value) => {
    report(value);
    throw value ? primary : cleanup;
  };
  expect(() => editor.cancel()).toThrow(primary);
  expect(events.at(-2)).toMatchObject({ reason: 'cancelled' });
  expect(events.at(-1)).toBeNull();
  expect(input.active).toBe(false);
});

it('refuses a sibling roof as unavailable only over a slot of the source grid', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const layout = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }, ...ids.map((id) => ({ id, parentId: 'root' }))],
      nodes: ids.map((containerId, i) => ({
        id: 'n' + i,
        containerId,
        heightEnvelope: i === 3 ? 3.3 : 1,
        attributes: { metric: 1 },
      })),
      landmarks: [],
      edges: [],
    },
    { gap: 1, padding: 1 },
  );
  const { editor, input, camera, events, pick } = mountInput(0, false, 1, layout);
  camera.flyTo({ centerU: 5.5, centerV: 4.5, zoom: 40 }, 0);
  for (const mode of ['plan', 'isometric'] as const) {
    camera.setViewMode(mode);
    expect(editor.begin('n0')).toEqual({ ok: true });
    // The roof of n3 projects onto the free slot at (4, 2) in container a.
    const { x, y } = camera.project(8.5, 6.5, 3.3 * 0.995, { x: 0, y: 0 });
    input.hover(x, y, true);
    expect(pick.mock.results.at(-1)).toMatchObject({
      value: { hit: { kind: 'node', id: 'n3', ...(mode === 'isometric' && { face: 'top' }) } },
    });
    expect(events.at(-1)).toMatchObject({
      target: null,
      reason: mode === 'plan' ? 'outside' : 'unavailable',
    });
    editor.cancel();
  }
});

it('binds a destination click to the same revealed slot throughout the contact', () => {
  const { press, editor, input, events, frame, abandon } = mountInput(0, true);
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(210, 330, true);
  expect(frame()).toBe(8);
  const choice = press(210, 330)!;
  expect(choice.blocksTap).toBe(true);
  choice.move(239, 330, false);
  choice.move(240, 330, false);
  choice.release(239, 330, false);
  expect(abandon).toHaveBeenCalledWith(7);
  expect(events.at(-2)).toMatchObject({ reason: 'cancelled' });
  expect(editor.revision).toBe(0);
  expect(editor.begin('n0')).toEqual({ ok: true });
  press(210, 330)!.release(210, 330, false);
  expect(frame()).toBe(8);
  expect(editor.get('n0')).toEqual({ slot: first, pinned: true });
});

it('cancels a release when a later frame promotes the source as a summary peak', () => {
  const { editor, press, input, frame } = mountInput(0, true);
  press(210, 210)!.release(210, 330, true);
  expect(frame(Infinity, true)).toBe(0);
  expect(input.active).toBe(false);
  expect(editor.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
  frame();
  expect(editor.revision).toBe(0);
});

it('allows a free slot in an empty terminal with no visible summary blocks', () => {
  // A 17 × 16 grid splits after column eight. All four nodes are on the left.
  const { camera, press, editor, frame } = mountInput(0, true, 256);
  camera.flyTo({ centerU: 10, centerV: 3, zoom: 20 }, 0);
  frame();
  press(130, 270)!.release(450, 270, true);
  expect(frame()).toBe(8);
  expect(editor.get('n0')?.slot).toEqual({ ...first, localU: 17, localV: 1 });
});

it('retires the candidate if it disappears before crossing the threshold', () => {
  const { press, editor, input, frame } = mountInput(0, true);
  const drag = press(210, 210)!;
  frame(Infinity, true);
  expect(input.active).toBe(false);
  frame();
  drag.release(210, 330, true);
  frame();
  expect(editor.revision).toBe(0);
});

it('cannot recover a destination that vanished for a frame while held', () => {
  const { host, press, editor, events, frame } = mountInput();
  const drag = press(210, 210)!;
  drag.move(210, 330, true);
  frame();
  host.visible = false;
  frame();
  host.visible = true;
  drag.release(210, 330, true);
  frame();
  expect(events.at(-2)).toMatchObject({ reason: 'cancelled' });
  expect(editor.revision).toBe(0);
});

it.each(['revoked', 'covered', 'cancelled', 'camera'])(
  'checks the deferred release again when %s',
  (kind) => {
    const { host, press, editor, frame, camera, input, events } = mountInput();
    press(210, 210)!.release(210, 330, true);
    if (kind === 'revoked') {
      host.allowed = false;
    }
    if (kind === 'covered') {
      host.visible = false;
    }
    if (kind === 'cancelled') {
      expect(editor.cancel()).toBe(true);
    }
    if (kind === 'camera') {
      camera.panBy(1, 0);
    }
    frame();
    expect(events.at(-2)).toMatchObject({
      reason: kind === 'revoked' ? 'denied' : kind === 'covered' ? 'unavailable' : 'cancelled',
    });
    expect(events.at(-1)).toBeNull();
    expect(editor.revision).toBe(0);
    expect(input.active).toBe(false);
    expect(editor.cancel()).toBe(false);
  },
);

it('keeps focus and notification reentry from reviving an old gesture', () => {
  const { host, input, editor, press, frame } = mountInput();
  host.focus = () => editor.cancel();
  expect(editor.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
  host.focus = () => true;
  host.onPreview = (value) => {
    if (value?.reason === null) {
      expect(editor.cancel()).toBe(true);
      expect(editor.begin('n1')).toEqual({ ok: true });
    }
  };
  press(210, 210)!.release(210, 330, true);
  expect(frame()).toBe(4);
  expect(input.active).toBe(true);
  expect(editor.revision).toBe(0);
  expect(editor.cancel()).toBe(true);
});

it('clears capture and leaves input reusable when onPreview throws', () => {
  const { host, editor, press, input, abandon, events } = mountInput();
  const report = host.onPreview;
  host.onPreview = (value) => {
    report(value);
    throw new Error(value ? 'preview failed' : 'cleanup failed');
  };
  const drag = press(210, 210)!;
  expect(() => drag.move(210, 330, true)).toThrow('preview failed');
  expect(events.at(-1)).toBeNull();
  expect(input.active).toBe(false);
  expect(abandon).toHaveBeenCalledWith(7);
  host.onPreview = report;
  expect(editor.begin('n0')).toEqual({ ok: true });
  expect(editor.cancel()).toBe(true);
});

it('preserves local fractions at a large origin and does not snap across a lane', () => {
  const { editor, input, events, frame, chunks } = mountInput(2 ** 52);
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(239, 330, true);
  expect(events.at(-1)).toMatchObject({ target: first, reason: null });
  expect(frame()).toBe(8);
  expect([...chunks.values()]).toContainEqual(
    expect.objectContaining({ originU: 2 ** 52 + 1, originV: 2 ** 52 + 3 }),
  );
  input.hover(240, 330, true);
  expect(events.at(-1)).toMatchObject({ target: null, reason: 'outside' });
});

it('reserves both projected footprints for labels at a distant isometric origin', () => {
  const { editor, input, camera, renderer } = mountInput(2 ** 52);
  camera.setViewMode('isometric');
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(180, 270, true);
  const hint = input.prepare(renderer, camera, undefined, Infinity, 'full')!;
  // One tile covers 120 by 60 CSS pixels at this zoom, plus the stroke on each side.
  expect(hint.maskCount).toBe(2);
  expect(hint.masks).toEqual([
    { left: 237.5, top: 177.5, right: 362.5, bottom: 242.5 },
    { left: 117.5, top: 237.5, right: 242.5, bottom: 302.5 },
  ]);
});

it('keeps gesture unpublished during canMove and focus, and retires denied drags before onPreview', () => {
  const { host, editor, input, press, frame, events, abandon } = mountInput();

  // 1. Synchronous hover during a denied begin()'s canMove emits no preview and leaves no active gesture.
  host.canMove = () => {
    input.hover(210, 330, true);
    return false;
  };
  expect(editor.begin('n0')).toEqual({ ok: false, reason: 'denied' });
  expect(input.active).toBe(false);
  expect(events).toEqual([]);

  // 2. Synchronous drag press+release inside begin()'s focus() cannot turn begin into a zombie released gesture.
  host.canMove = () => true;
  host.focus = () => {
    press(210, 210)?.release(210, 330, true);
    return true;
  };
  expect(editor.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
  expect(frame()).toBe(8);
  expect(editor.get('n0')).toEqual({ slot: first, pinned: true });
  expect(input.active).toBe(false);

  // 3. Denied drag retires capture and gesture before onPreview(denied), so reentrant release cannot revive it
  //    and the callback can immediately start another gesture.
  host.focus = () => true;
  events.length = 0;
  let allowCalls = 0;
  host.canMove = () => {
    allowCalls++;
    return allowCalls !== 2;
  };
  const drag = press(330, 210)!;
  let nestedBegin: unknown = null;
  const report = host.onPreview;
  host.onPreview = (value) => {
    report(value);
    if (value?.reason === 'denied') {
      drag.release(210, 210, true);
      nestedBegin = editor.begin('n0');
    }
  };
  drag.move(210, 210, true);
  expect(abandon).toHaveBeenCalledWith(7);
  expect(nestedBegin).toEqual({ ok: true });
  expect(input.active).toBe(true);
  expect(events.map((e) => (e && e !== 'change' ? `${e.nodeId}:${e.reason}` : e))).toEqual([
    'n1:denied',
    'n0:outside',
  ]);
  expect(editor.cancel()).toBe(true);
});

it('retires denied or throwing drag when release nests inside canMove, and rechecks canStart after final canPick', () => {
  for (const mode of ['deny', 'throw'] as const) {
    const { host, editor, input, press, frame } = mountInput();
    let calls = 0;
    const ref: { drag?: NonNullable<ReturnType<typeof press>> } = {};
    host.canMove = () => {
      if (++calls === 2) {
        ref.drag!.release(330, 330, true);
        if (mode === 'throw') {
          throw new Error('denied');
        }
        return false;
      }
      return true;
    };
    ref.drag = press(210, 210)!;
    ref.drag.move(210, 330, true);
    frame();
    frame();
    expect(calls).toBe(2);
    expect(editor.revision).toBe(0);
    expect(input.active).toBe(false);
  }

  const { host, editor, input } = mountInput();
  let pickCalls = 0;
  let inner: unknown = null;
  host.canPick = () => {
    // 1st: initial check, 2nd: after sourceVisible, 3rd: final check after focus()
    if (++pickCalls === 3) {
      inner = editor.begin('n1');
    }
    return true;
  };
  expect(editor.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
  expect(inner).toEqual({ ok: true });
  expect(input.active).toBe(true);
  expect(editor.cancel()).toBe(true);

  // Early cancellation during initial view() or first canPick() aborts start before canMove().
  for (const stage of ['view', 'first-pick'] as const) {
    const early = mountInput();
    let allowCalls = 0;
    early.host.canMove = () => {
      allowCalls++;
      return true;
    };
    if (stage === 'view') {
      let fired = false;
      early.host.onView = () => {
        if (!fired) {
          fired = true;
          early.input.cancel();
        }
      };
    } else {
      let fired = false;
      early.host.canPick = () => {
        if (!fired) {
          fired = true;
          early.input.cancel();
        }
        return true;
      };
    }
    expect(early.editor.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
    expect(allowCalls).toBe(0);
    expect(early.input.active).toBe(false);
  }

  // Throwing sample() inside release() retires the active drag without wedging the editor.
  const broken = mountInput();
  const drag = broken.press(210, 210)!;
  drag.move(210, 330, true);
  broken.frame();
  let threw = false;
  broken.host.onSample = () => {
    if (!threw) {
      threw = true;
      throw new Error('release sample boom');
    }
  };
  expect(() => drag.release(210, 330, true)).toThrow('release sample boom');
  expect(broken.input.active).toBe(false);
  expect(broken.editor.revision).toBe(0);
  expect(broken.editor.begin('n1')).toEqual({ ok: true });
  expect(broken.editor.cancel()).toBe(true);
});

it('abandons armed press on Shift or non-primary mouse and resyncs blocked previews on cover or summary collapse', () => {
  for (const mod of [{ shiftKey: true }, { isPrimary: false }] as const) {
    const { editor, input, pick, abandon } = mountInput();
    expect(editor.begin('n0')).toEqual({ ok: true });
    const action = input.press(
      {
        pointerId: 11,
        isPrimary: true,
        pointerType: 'mouse',
        shiftKey: false,
        clientX: 330,
        clientY: 210,
        ...mod,
      },
      pick(330, 210)!.hit,
      330,
      210,
    );
    expect(action).toBeUndefined();
    expect(abandon).toHaveBeenCalledWith(11);
    expect(input.active).toBe(false);
  }

  // Stationary blocked target resyncs to unavailable when covered, and stays quiet after hover exit.
  const { host, editor, input, events, frame, invalidate } = mountInput(0, true);
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(330, 210, true);
  expect(frame()).toBe(10);
  expect(events.at(-1)).toMatchObject({ reason: 'occupied' });
  host.visible = false;
  frame();
  expect(events.at(-1)).toMatchObject({ target: null, reason: 'unavailable' });
  expect(frame()).toBe(4);
  invalidate.mockClear();
  expect(frame()).toBe(4);
  expect(invalidate).not.toHaveBeenCalled();

  // Leaving surface with host visible clears stale coordinates so even the first post-exit frame stays quiet.
  host.visible = true;
  input.hover(330, 210, false);
  invalidate.mockClear();
  expect(frame()).toBe(4);
  expect(events.at(-1)).toMatchObject({ target: null, reason: 'outside' });
  expect(invalidate).not.toHaveBeenCalled();
  expect(frame()).toBe(4);
  expect(invalidate).not.toHaveBeenCalled();
  expect(editor.cancel()).toBe(true);

  // Split adaptive grid: collapsing only the target's terminal to SUMMARY drops the blocked X on that frame.
  const split = mountInput(0, true, 256, undefined, true, {
    baseKey: 'fixture',
    revision: 1,
    patch: { nodePins: [{ nodeId: 'n1', ...first, localU: 17, localV: 1 }] },
    undoOf: null,
  });
  split.camera.flyTo({ centerU: 10, centerV: 3, zoom: 20 }, 0);
  split.frame();
  const rightRegion = split.scene.overview!.model.regions.findIndex(
    (part, i) =>
      i > 0 &&
      part.children.length === 0 &&
      part.count > 0 &&
      part.bounds.minU <= 17 &&
      part.bounds.maxU >= 18,
  );
  expect(rightRegion).toBeGreaterThan(0);
  expect(split.editor.begin('n0')).toEqual({ ok: true });
  split.input.hover(450, 270, true);
  expect(split.frame()).toBe(10);
  expect(split.events.at(-1)).toMatchObject({ reason: 'occupied' });
  expect(split.frame(Infinity, rightRegion)).toBe(4);
  expect(split.events.at(-1)).toMatchObject({ target: null, reason: 'unavailable' });
  expect(split.editor.cancel()).toBe(true);

  // Oscillating onPreview coverage (e.g. a panel growing on occupied and shrinking on unavailable) cancels in <= 2 frames.
  const osc = mountInput();
  let oscillating = false;
  osc.host.onPreview = (p) => {
    osc.events.push(p);
    if (!oscillating || !p) {
      return;
    }
    if (p.reason === 'occupied') {
      osc.host.visible = false;
    } else if (p.reason === 'unavailable') {
      osc.host.visible = true;
    }
  };
  expect(osc.editor.begin('n0')).toEqual({ ok: true });
  osc.input.hover(330, 210, true);
  osc.frame();
  oscillating = true;
  osc.host.visible = false;
  osc.frame();
  expect(osc.input.active).toBe(true);
  osc.frame();
  expect(osc.input.active).toBe(false);
  expect(osc.events.at(-2)).toMatchObject({ reason: 'cancelled' });
  expect(osc.events.at(-1)).toBeNull();
  osc.invalidate.mockClear();
  expect(osc.frame()).toBe(0);
  expect(osc.invalidate).not.toHaveBeenCalled();

  // Tight LOD budget keeps 'unavailable' on blocked release instead of flipping to raw 'occupied'.
  const tight = mountInput();
  const tightDrag = tight.press(210, 210)!;
  tightDrag.move(330, 210, true);
  expect(tight.frame(5)).toBe(0);
  expect(tight.events.at(-1)).toMatchObject({ reason: 'unavailable' });
  const beforeRelease = tight.events.length;
  tightDrag.release(330, 210, true);
  expect(tight.events.slice(beforeRelease)).toEqual([null]);
  expect(tight.editor.revision).toBe(0);
});

it('visibleMarker clips offscreen axis-aligned edges in plan mode without probing exposed()', () => {
  const camera = {
    mode: 'plan' as const,
    centerU: 0,
    centerV: 0,
    widthCss: 100,
    heightCss: 100,
    zoom: 10,
  };
  const exposed = vi.fn(() => true);
  // Tile projects outside viewport on each of the four sides (left, right, top, bottom).
  for (const point of [
    { u: -10, v: 0 },
    { u: 10, v: 0 },
    { u: 0, v: -10 },
    { u: 0, v: 10 },
  ]) {
    expect(visibleMarker(camera, point, exposed)).toBe(false);
  }
  expect(exposed).not.toHaveBeenCalled();

  // Partially visible tile on the right boundary clips the offscreen right vertical edge
  // and only probes in-viewport coordinates.
  const probed: Array<[number, number]> = [];
  expect(
    visibleMarker(camera, { u: 4.5, v: 0 }, (x, y) => {
      probed.push([x, y]);
      return false;
    }),
  ).toBe(false);
  expect(probed.length).toBeGreaterThan(0);
  for (const [x, y] of probed) {
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x).toBeLessThan(camera.widthCss);
    expect(y).toBeGreaterThanOrEqual(0);
    expect(y).toBeLessThan(camera.heightCss);
  }
});

it('allows empty reserve slots in offscreen-only direct SUMMARY regions while rejecting visible, bridging, budget-refused, and primary summaries', () => {
  function mountAdaptive(nodeCount: number, minFreeSlots: number, budget = 1000) {
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: Array.from({ length: nodeCount }, (_, i) => ({
          id: 'n' + String(i).padStart(4, '0'),
          containerId: 'root',
        })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots },
    );
    const events: (PlacementPreview | null)[] = [];
    const scene = prepareScene(packScene(graph), world, 'adaptive-open-slot', {
      lod: { maxInstances: budget },
      placement: {
        baseKey: 'adaptive-open-slot',
        canMove: () => true,
        onPreview: (p) => events.push(p),
      },
    });
    const overview = scene.overview!;
    const index = buildTargetIndex(scene.snapshot, scene.targets);
    const selector = createSelector(index, overview.model);
    const regionView = createRegionView(index, overview);
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 200,
      heightCss: 80,
      zoom: 20,
    });
    const prices = {
      cost(region: number, level: number) {
        const part = overview.model.regions[region]!;
        return level === SUMMARY
          ? Math.max(1, part.cells.length)
          : level === OPEN
            ? 1
            : Math.max(1, part.rows.length);
      },
    };
    let regions: RegionView | undefined;
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => input.active,
      begin: (id) => input.begin(id),
      cancel: () => input.cancel(),
      publish(_binding, draft, accepted) {
        draft.commit();
        accepted();
      },
    });
    const input = createPlacementInput(
      {
        scene: () => scene,
        regions: () => regions,
        directDetail: () => 'full',
        previewsReady: () => true,
        allow: runtime.allow,
        move: runtime.move,
        invalidate: vi.fn(),
      },
      {
        view: () => camera,
        canPick: () => true,
        shapeRevision: () => 1,
        exposed: (view, x, y) =>
          x >= 0 && y >= 0 && x < view.widthCss && y < view.heightCss
            ? { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5, marginX: 1 / 16, marginY: 1 / 16 }
            : null,
        sample(x, y) {
          return { x, y, hit: pickScene(scene, camera, x, y, 'full', undefined, regions)! };
        },
        owns: () => true,
        remember() {},
        preview(deliver) {
          deliver();
        },
        needsHover: () => false,
        focus: () => true,
        abandon: vi.fn(),
      },
    );
    runtime.install();
    const model = scene.placement!;
    const editor = runtime.editor!;

    function selectView(
      centerU: number,
      centerV: number,
      widthCss: number,
      heightCss: number,
      zoom: number,
      cap: number,
      focusId: string | null = null,
    ) {
      camera.resize(widthCss, heightCss);
      camera.flyTo({ centerU, centerV, zoom }, 0);
      const cut = selector.select(camera, cap, { id: focusId, revision: focusId ? 1 : 0 }, prices);
      regions = regionView.prepare(camera, cut);
      return { cut, view: regions };
    }

    function hoverWorld(u: number, v: number) {
      const pt = camera.project(u, v, 0, { x: 0, y: 0 });
      events.length = 0;
      input.hover(pt.x, pt.y, true);
      return events.at(-1) ?? null;
    }

    return {
      scene,
      overview,
      index,
      model,
      editor,
      camera,
      input,
      regionView,
      selectView,
      hoverWorld,
      setRegions(next: RegionView) {
        regions = next;
      },
    };
  }

  // 1. Two-terminal adaptive grid (19 x 18 = 342 > 256): 275 nodes fill rows 0..13 plus the
  //    left 9 columns of even row 14, leaving row 14 in rightPart as empty reserve with all
  //    occupied nodes of rightPart strictly above it.
  const two = mountAdaptive(275, 67);
  const rootTwo = two.overview.model.regions[0]!;
  expect(rootTwo.kind).toBe('primary');
  expect(rootTwo.children).toHaveLength(2);
  const [leftIdx, rightIdx] = rootTwo.children as [number, number];
  const leftPart = two.overview.model.regions[leftIdx]!;
  const rightPart = two.overview.model.regions[rightIdx]!;
  expect(leftPart.kind).toBe('direct');
  expect(rightPart.kind).toBe('direct');
  expect(rightPart.count).toBeGreaterThan(0);

  // Find a node in leftPart whose row has an empty reserve slot just across the split in rightPart,
  // with all occupied rows of rightPart strictly above that row.
  const maxRightV = Math.max(
    ...rightPart.rows.map((rank) => {
      const id = two.scene.snapshot.nodes[rank]!.id;
      return two.model.world(two.editor.get(id)!.slot).v;
    }),
  );
  const sourceRank2 = leftPart.rows.find((rank) => {
    const id = two.scene.snapshot.nodes[rank]!.id;
    const w = two.model.world(two.editor.get(id)!.slot);
    return w.v > maxRightV && w.u === leftPart.bounds.maxU - 1;
  })!;
  expect(sourceRank2).toBeDefined();
  const sourceId2 = two.scene.snapshot.nodes[sourceRank2]!.id;
  const sourceWorld2 = two.model.world(two.editor.get(sourceId2)!.slot);
  const reserveU2 = rightPart.bounds.minU;
  const reserveV2 = sourceWorld2.v;
  const reserveSlot2 = two.model.slotAt(sourceId2, reserveU2, reserveV2)!;
  expect(two.model.check(sourceId2, reserveSlot2)).toBeNull();
  expect(placementRegion(two.overview.model, 0, reserveU2, reserveV2)).toBe(rightIdx);

  // Viewport spans v in [reserveV2 - 0.25, reserveV2 + 3.75], excluding all occupied rows of rightPart (v <= maxRightV + 1).
  const cut2 = two.selectView(
    (sourceWorld2.u + reserveU2 + 1) / 2,
    reserveV2 + 1.75,
    200,
    80,
    20,
    1000,
  );
  expect(cut2.view.level[0]).toBe(OPEN);
  expect(cut2.view.level[leftIdx]).toBe(FULL);
  expect(cut2.view.level[rightIdx]).toBe(SUMMARY);
  expect(visibleSummary(two.camera, rightPart, two.overview.model.raisedPortZ)).toBe(false);
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: reserveSlot2,
    reason: null,
  });
  two.editor.cancel();

  // 2. Budget-refused direct SUMMARY with visible peak/blocks (visibleSummary === true)
  //    must still reject empty reserve slots inside rightPart as 'unavailable'.
  const budgetCut = two.selectView(
    (sourceWorld2.u + reserveU2 + 1) / 2,
    reserveV2 - 0.5,
    240,
    140,
    20,
    leftPart.rows.length + rightPart.cells.length + 20,
    sourceId2,
  );
  expect(budgetCut.view.level[leftIdx]).toBe(FULL);
  expect(budgetCut.view.level[rightIdx]).toBe(SUMMARY);
  expect(visibleSummary(two.camera, rightPart, two.overview.model.raisedPortZ)).toBe(true);
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  two.editor.cancel();

  // 3. Bridging far summary block overlapping the onscreen reserve slot while all real rows of
  //    rightPart are offscreen must be detected by visibleSummary() and rejected as 'unavailable'.
  two.selectView((sourceWorld2.u + reserveU2 + 1) / 2, reserveV2 + 1.75, 200, 80, 20, 1000);
  const frag2 = rightPart.fragment;
  const bridgingCell = {
    u: reserveU2,
    v: reserveV2,
    spanU: 1,
    spanV: 1,
    bounds: {
      minU: reserveU2,
      minV: reserveV2,
      minZ: 0,
      maxU: reserveU2 + 1,
      maxV: reserveV2 + 1,
      maxHeightZ: 1,
    },
    occupiedArea: 1,
    count: 1,
    density: 1,
    heightSum: 1,
    meanHeight: 1,
    maxHeight: 1,
    blockCount: 1,
    blockHeight: 1,
    peakOffset: -1,
    far: true,
    runs: new Float64Array([reserveU2 - frag2.u, reserveV2 - frag2.v, 1, 1, 1, 1]),
  };
  const bridgedPart = { ...rightPart, cells: [...rightPart.cells, bridgingCell] };
  expect(visibleSummary(two.camera, bridgedPart, two.overview.model.raisedPortZ)).toBe(true);
  const bridgedRegions = two.overview.model.regions.slice();
  bridgedRegions[rightIdx] = bridgedPart;
  const bridgedView: RegionView = {
    ...two.selectView((sourceWorld2.u + reserveU2 + 1) / 2, reserveV2 + 1.75, 200, 80, 20, 1000)
      .view,
    model: { ...two.overview.model, regions: bridgedRegions },
  };
  two.setRegions(bridgedView);
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  two.editor.cancel();

  // 4. Four-terminal adaptive grid (32 x 32 = 1024, primary -> [L, R], R -> [R1, R2]):
  //    528 nodes fill rows 0..15 plus the left 16 columns of row 16, so R1 is occupied (offscreen)
  //    and R2 is completely empty (onscreen) -> level[R] === SUMMARY, level[R2] === HIDDEN ->
  //    empty reserve slot in R2 is accepted (reason: null).
  const four = mountAdaptive(528, 496, 2000);
  const regions4 = four.overview.model.regions;
  const [l4, r4] = regions4[0]!.children as [number, number];
  expect(regions4[l4]!.children.length).toBeGreaterThanOrEqual(2);
  expect(regions4[r4]!.children.length).toBeGreaterThanOrEqual(2);
  const rParent = regions4[r4]!;
  expect(rParent.kind).toBe('direct');
  expect(rParent.count).toBeGreaterThan(0);
  // Find an empty terminal inside r4 (R2) and a nearby occupied node in l4 on the same row.
  const emptyLeafIdx = regions4.findIndex(
    (part, idx) => idx > r4 && idx < rParent.end && part.children.length === 0 && part.count === 0,
  );
  expect(emptyLeafIdx).toBeGreaterThan(r4);
  const emptyLeaf = regions4[emptyLeafIdx]!;
  const maxOccupiedInR4 = Math.max(
    ...regions4
      .slice(r4, rParent.end)
      .flatMap((part) => part.rows)
      .map((rank) => {
        const id = four.scene.snapshot.nodes[rank]!.id;
        return four.model.world(four.editor.get(id)!.slot).v;
      }),
  );
  expect(emptyLeaf.bounds.minV).toBeGreaterThan(maxOccupiedInR4);
  const sourceRank4 = regions4
    .slice(l4, regions4[l4]!.end)
    .flatMap((part) => part.rows)
    .find((rank) => {
      const id = four.scene.snapshot.nodes[rank]!.id;
      const w = four.model.world(four.editor.get(id)!.slot);
      return w.v >= emptyLeaf.bounds.minV && w.u === regions4[l4]!.bounds.maxU - 1;
    })!;
  expect(sourceRank4).toBeDefined();
  const sourceId4 = four.scene.snapshot.nodes[sourceRank4]!.id;
  const sourceWorld4 = four.model.world(four.editor.get(sourceId4)!.slot);
  const reserveU4 = emptyLeaf.bounds.minU;
  const reserveV4 = sourceWorld4.v;
  const reserveSlot4 = four.model.slotAt(sourceId4, reserveU4, reserveV4)!;
  expect(four.model.check(sourceId4, reserveSlot4)).toBeNull();
  expect(placementRegion(four.overview.model, 0, reserveU4, reserveV4)).toBe(emptyLeafIdx);

  const cut4 = four.selectView(
    (sourceWorld4.u + reserveU4 + 1) / 2,
    reserveV4 + 1.75,
    200,
    80,
    20,
    2000,
  );
  expect(cut4.view.level[r4]).toBe(SUMMARY);
  expect(cut4.view.level[emptyLeafIdx]).toBe(HIDDEN);
  expect(visibleSummary(four.camera, rParent, four.overview.model.raisedPortZ)).toBe(false);
  expect(four.editor.begin(sourceId4)).toEqual({ ok: true });
  expect(four.hoverWorld(reserveU4 + 0.5, reserveV4 + 0.5)).toMatchObject({
    target: reserveSlot4,
    reason: null,
  });
  four.editor.cancel();

  // 5. Collapsed primary SUMMARY (part.kind === 'primary') is always rejected even if
  //    !visibleSummary(camera, primary).
  const baseView = two.selectView(
    (sourceWorld2.u + reserveU2 + 1) / 2,
    reserveV2 + 1.75,
    200,
    80,
    20,
    1000,
  ).view;
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  const collapsedPrimaryLevel = baseView.level.slice();
  collapsedPrimaryLevel[0] = SUMMARY;
  const emptyPrimaryModel = {
    ...two.overview.model,
    regions: two.overview.model.regions.map((part, idx) =>
      idx === 0 ? { ...part, peak: null, cells: [] } : part,
    ),
  };
  expect(visibleSummary(two.camera, emptyPrimaryModel.regions[0]!)).toBe(false);
  two.setRegions({
    ...baseView,
    level: collapsedPrimaryLevel,
    model: emptyPrimaryModel,
  });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  two.editor.cancel();
});

it('clears publishingSample on commitMove and isolates frame recordHover commits from outer publishHover', () => {
  class FakeElement extends EventTarget {
    ownerDocument!: FakeDocument;
    parentNode: FakeElement | null = null;
    shadowRoot: null = null;
    assignedSlot: null = null;
    isContentEditable = false;
    matches() {
      return false;
    }
    getRootNode() {
      return this.ownerDocument;
    }
    getBoundingClientRect(): DOMRectReadOnly {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 600,
        bottom: 600,
        width: 600,
        height: 600,
        toJSON() {
          return this;
        },
      };
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    contains(other: unknown) {
      return other === this;
    }
    setPointerCapture() {}
    releasePointerCapture() {}
    hasPointerCapture() {
      return false;
    }
  }
  class FakeDocument extends EventTarget {
    defaultView!: FakeWindow;
    hidden = false;
    activeElement: FakeElement | null = null;
    surface!: FakeElement;
    elementFromPoint() {
      return this.surface;
    }
  }
  class FakeShadowRoot {}
  class FakeLabelElement {}
  class FakeDetailsElement {}
  class FakeWindow extends EventTarget {
    Document = FakeDocument;
    ShadowRoot = FakeShadowRoot;
    Element = FakeElement;
    HTMLElement = FakeElement;
    HTMLLabelElement = FakeLabelElement;
    HTMLDetailsElement = FakeDetailsElement;
    AbortController = globalThis.AbortController;
    devicePixelRatio = 1;
    getComputedStyle() {
      return { zoom: '1', fontSize: '16px' };
    }
  }

  function mountRuntime(controlled: boolean, onHover: (id: string | null) => void) {
    const graph = layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
        { id: 'n2', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    });
    const scene = prepareScene(packScene(graph), world, 'runtime-input-test', {
      placement: { baseKey: 'runtime-input-test', canMove: () => true },
    });
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const win = new FakeWindow();
    const doc = new FakeDocument();
    const surface = new FakeElement();
    doc.defaultView = win;
    doc.surface = surface;
    doc.activeElement = surface;
    surface.ownerDocument = doc;
    let canPickFlag = true;
    const { controller, presentation } = createInteractionControllerWithLifetime(
      {
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        interaction: {
          ...(controlled ? { hover: null } : {}),
          onHoverChange(event) {
            onHover(event.next?.id ?? null);
          },
        },
      },
      () => true,
      () => canPickFlag,
      (id, settle) => runtimeInput.recordHover(id, settle),
    );
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => runtimeInput.placement.active,
      begin: (id) => runtimeInput.placement.begin(id),
      cancel: () => runtimeInput.placement.cancel(),
      publish(_binding, draft, accepted) {
        draft.commit();
        accepted();
      },
    });
    runtime.install();
    const runtimeInput = attachRuntimeInput(
      surface as unknown as HTMLElement,
      camera,
      {
        controller,
        placement: {
          scene: () => scene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          allow: runtime.allow,
          move: runtime.move,
          invalidate: vi.fn(),
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        shapeRevision: () => 1,
        canResolve: () => canPickFlag,
        canPick: () => canPickFlag,
        previews: {
          contains: () => false,
          exposedPixel: (x, y, _c, out) => {
            out.x = x;
            out.y = y;
            out.marginX = 1;
            out.marginY = 1;
            return out;
          },
        },
        resolve(_source, x, y, needsHit) {
          return pickScene(scene, camera, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    const pt = (id: string) => {
      const b = controller.getTarget(id)!.bounds;
      return camera.project((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, 0, { x: 0, y: 0 });
    };
    function move(x: number, y: number) {
      const ev = Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        buttons: 0,
        composedPath: () => [surface],
      });
      surface.dispatchEvent(ev);
    }
    return {
      camera,
      controller,
      presentation,
      input: runtimeInput,
      pt,
      move,
      setCanPick(value: boolean) {
        canPickFlag = value;
      },
    };
  }

  // 1. commitMove() inside live publishHover() bumps generation; publishingSample must be cleared
  //    (not leaked permanently) so a subsequent 'propose' + 'sync' settles on the live sample.
  let movedInPublish = false;
  const ref1 = mountRuntime(true, (id) => {
    if (!movedInPublish && id === 'n1') {
      movedInPublish = true;
      ref1.input.commitMove(() => {});
    }
  });
  try {
    const p1 = ref1.pt('n1');
    const p2 = ref1.pt('n2');
    ref1.move(p1.x, p1.y);
    expect(movedInPublish).toBe(true);
    ref1.setCanPick(false);
    ref1.move(p2.x, p2.y);
    expect(ref1.input.hoverPending).toBe(true);
    ref1.input.recordHover('n2', 'propose');
    ref1.input.recordHover('n2', 'sync');
    expect(ref1.input.hoverPending).toBe(false);
  } finally {
    ref1.input.dispose();
  }

  // 2. Reentrant presentation.commit() during live publishHover() uses 'frame-propose'
  //    (preparedHoverSample), never outer publishingSample, even before commitHover() runs.
  let nestedProposeRan = false;
  const ref2 = mountRuntime(true, (id) => {
    if (!nestedProposeRan && id === 'n1') {
      nestedProposeRan = true;
      ref2.controller.sync({ hover: 'n1' });
      const p2 = ref2.pt('n2');
      ref2.setCanPick(false);
      ref2.move(p2.x, p2.y);
      ref2.setCanPick(true);
      const hit = ref2.input.prepareHover(ref2.camera, 'full', false);
      expect(hit && hit.kind === 'node' ? hit.id : null).toBe('n2');
      expect(ref2.presentation.prepare(undefined, hit)).not.toBe(false);
      ref2.presentation.commit();
      // Before commitHover(): 'frame-propose' stamped preparedHoverSample (sample 2), so
      // 'sync' settles sample 2 immediately; outer publishingSample (sample 1) would miss.
      ref2.input.recordHover('n2', 'sync');
      expect(ref2.input.hoverPending).toBe(false);
      ref2.input.commitHover();
    }
  });
  try {
    const p1 = ref2.pt('n1');
    ref2.move(p1.x, p1.y);
    expect(nestedProposeRan).toBe(true);
  } finally {
    ref2.input.dispose();
  }

  // 3. Reentrant presentation.commit() on uncontrolled hover during live publishHover() uses
  //    'frame' and must not regress settledHoverSample backwards to outer publishingSample.
  let nestedFrameRan = false;
  const ref3 = mountRuntime(false, (id) => {
    if (!nestedFrameRan && id === 'n1') {
      nestedFrameRan = true;
      const p2 = ref3.pt('n2');
      ref3.setCanPick(false);
      ref3.move(p2.x, p2.y);
      ref3.setCanPick(true);
      // Settle sample 2 via programmatic setHover('n0'), then run a frame hitting 'n2'.
      ref3.controller.setHover('n0', 'programmatic');
      expect(ref3.input.hoverPending).toBe(false);
      const hit = ref3.input.prepareHover(ref3.camera, 'full', false);
      expect(hit && hit.kind === 'node' ? hit.id : null).toBe('n2');
      expect(ref3.presentation.prepare(undefined, hit)).not.toBe(false);
      ref3.presentation.commit();
      // Before commitHover(): 'frame' leaves settledHoverSample at sample 2 (not regressed
      // to outer publishingSample = sample 1), so hoverPending stays false.
      expect(ref3.input.hoverPending).toBe(false);
      ref3.input.commitHover();
    }
  });
  try {
    const p1 = ref3.pt('n1');
    ref3.move(p1.x, p1.y);
    expect(nestedFrameRan).toBe(true);
  } finally {
    ref3.input.dispose();
  }
});
