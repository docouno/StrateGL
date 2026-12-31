import v8 from 'node:v8';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';
import { attachRuntimeAccessibility } from '../src/interaction/accessibility.js';
import {
  createInteractionControllerWithLifetime,
  getNativeInput,
  subscribeHighlightChanges,
} from '../src/interaction/controller.js';
import { pickScene } from '../src/interaction/pick.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type GraphLayout, type PlacementState } from '../src/layout.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { placementRegion } from '../src/layout/summary.js';
import type { PolylineBatch, RenderChunk, RenderOverlay } from '../src/render/backend.js';
import {
  INSTANCE_STRIDE,
  readPolylines,
  SEGMENT_STRIDE,
  WALL_CONTOUR,
  type WallPolylineBatch,
} from '../src/render/descriptors.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { attachRuntimeInput } from '../src/runtime/input.js';
import {
  createPlacementRuntime,
  type PlacementOptions,
  type PlacementPreview,
} from '../src/runtime/placement.js';
import { createPlacementInput } from '../src/runtime/placement-input.js';
import { visibleMarker } from '../src/runtime/placement-overlay.js';
import { createPreviews } from '../src/runtime/previews.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createSelector, visibleExtent } from '../src/runtime/selector.js';
import { visibleNode, visibleSummaryBlocks } from '../src/runtime/visibility.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { attachNavigation, attachViewportNavigation } from '../src/viewport/navigation.js';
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
  canSwap?: PlacementOptions['canSwap'],
) {
  const events: (PlacementPreview | 'change' | null)[] = [];
  const host = {
    ready: true,
    visible: true,
    allowed: true,
    shapeRevision: 1,
    canMove: undefined as ((id: string) => boolean) | undefined,
    onView: undefined as (() => void) | undefined,
    onSample: undefined as (() => void) | undefined,
    isExposed: undefined as ((x: number, y: number) => boolean) | undefined,
    withinRadius: undefined as (() => boolean) | undefined,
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
      ...(canSwap && { canSwap }),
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
    ready: () => host.ready,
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
  const surfaceRect = () =>
    ({
      left: 0,
      top: 0,
      right: camera.widthCss,
      bottom: camera.heightCss,
      width: camera.widthCss,
      height: camera.heightCss,
    }) as DOMRect;
  const input: ReturnType<typeof createPlacementInput> = createPlacementInput(
    {
      scene: () => scene,
      regions: () => regions,
      directDetail: () => 'full',
      previewsReady: () => true,
      checkMove: runtime.checkMove,
      preview: { revision: 0 },
      checkSwap: runtime.checkSwap,
      swap: runtime.swap,
      move: runtime.move,
      invalidate,
    },
    {
      view: () => {
        host.onView?.();
        return camera;
      },
      presented: () => camera,
      frameId: () => 1,
      canPick: () => host.canPick(),
      shapeRevision: () => host.shapeRevision,
      rect: surfaceRect,
      exposed: (view, x, y) =>
        x >= 0 &&
        y >= 0 &&
        x < view.widthCss &&
        y < view.heightCss &&
        (host.isExposed?.(x, y) ?? true)
          ? { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5, marginX: 1 / 16, marginY: 1 / 16 }
          : null,
      sample: pick,
      owns: () => host.visible,
      withinRadius: () => host.withinRadius?.() ?? true,
      remember: () => 0,
      preview(deliver) {
        deliver();
      },
      needsHover: () => false,
      focus: () => host.focus(),
      focused: () => true,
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
    const details = {
      pointerId: 7,
      isPrimary: true,
      pointerType: 'mouse',
      shiftKey: false,
      clientX: x,
      clientY: y,
    };
    return input.press(details, details, sample(x, y).hit, x, y, surfaceRect());
  }
  function captureRelease(
    action: NonNullable<ReturnType<typeof press>>,
    clientX: number,
    clientY: number,
  ) {
    return action.captureRelease({ clientX, clientY }, input.snapshotRelease(), surfaceRect());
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
    captureRelease,
    rect: surfaceRect,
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
  expect(events.at(-1)).toMatchObject({ reason: 'denied' });
  expect(frame(10)).toBe(10);
  drag.move(210, 330, true);
  expect(frame(7)).toBe(0);
  expect(chunks.size).toBe(0);
  expect(events.at(-1)).toMatchObject({ reason: 'unavailable' });
  drag.release(210, 330, true);
  expect(events.at(-1)).toBeNull();
  expect(editor.revision).toBe(0);
});

function exchangeInput(canSwap: PlacementOptions['canSwap'] = () => true) {
  return mountInput(0, true, 1, undefined, true, undefined, canSwap);
}

it('keeps a landmark occupied without offering the host a pair', () => {
  const graph = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [{ id: 'fixed', kind: 'anchor', containerId: 'root' }],
    edges: [],
  });
  const permission = vi.fn(() => true);
  const { scene, editor, input, events, frame } = mountInput(
    0,
    false,
    1,
    graph,
    true,
    undefined,
    permission,
  );
  const target = scene.placement!.slotFor('fixed')!;
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(150 + 60 * target.localU, 150 + 60 * target.localV, true);
  expect(frame()).toBe(10);
  expect(events.at(-1)).toMatchObject({ reason: 'occupied', target, swap: null });
  expect(permission).not.toHaveBeenCalled();
});

it('prices both arrows, preserves a displayed proposal by value and publishes exactly once', () => {
  const policy = vi.fn(() => true);
  const { press, captureRelease, frame, events, editor, renderer, chunks, input } =
    exchangeInput(policy);
  const a = editor.get('n0')!;
  const b = editor.get('n1')!;
  const drag = press(210, 210)!;
  drag.move(330, 210, true);
  const swapped = [
    { nodeId: 'n0', from: a, to: { slot: b.slot, pinned: true } },
    { nodeId: 'n1', from: b, to: a },
  ];
  expect(events).toEqual([{ nodeId: 'n0', from: a, target: b.slot, reason: null, swap: swapped }]);
  expect(policy).toHaveBeenCalledWith(swapped, 'swap');
  expect(frame(16)).toBe(16);
  for (const [, overlay] of renderer.setOverlay.mock.calls) {
    if (overlay) {
      for (const line of overlay.polylines) {
        if (Array.isArray(line.color)) {
          expect(line.color[0]).toBe(line.color[1]);
          expect(line.color[1]).toBe(line.color[2]);
        }
      }
    }
  }
  expect(frame(16)).toBe(16);
  expect(policy).toHaveBeenCalledTimes(1);
  expect(chunks.size).toBe(2);
  expect(editor.revision).toBe(0);
  drag.move(332, 210, true);
  expect(events).toHaveLength(1);
  expect(renderer.setOverlay).toHaveBeenCalledTimes(2);
  const capture = captureRelease(drag, 331, 210);
  drag.release(331, 210, true, capture);
  drag.release(331, 210, true, capture);
  expect(events.slice(1)).toEqual(['change', null]);
  expect(editor.revision).toBe(1);
  expect(editor.get('n0')).toEqual(swapped[0]!.to);
  expect(editor.get('n1')).toEqual(a);
  expect(input.active).toBe(false);
  expect(frame()).toBe(0);
  expect(chunks.size).toBe(0);
});

it.each(['early', 'during', 'missing', 'budget', 'change', 'free', 'nested'] as const)(
  'never defers or replaces an exchange on release (%s)',
  (variant) => {
    const { press, captureRelease, frame, events, editor, input, chunks } = exchangeInput();
    const drag = press(210, 210)!;
    drag.move(330, 210, true);
    if (variant === 'budget') {
      expect(frame(15)).toBe(0);
      expect(chunks.size).toBe(0);
      expect(events.at(-1)).toMatchObject({ reason: 'unavailable', swap: null });
    } else if (variant !== 'early' && variant !== 'during') {
      expect(frame()).toBe(16);
    }
    const free = variant === 'free' || variant === 'nested';
    const rx = free ? 210 : variant === 'change' ? 450 : 330;
    const ry = free ? 330 : 210;
    const before = variant === 'missing' ? undefined : captureRelease(drag, rx, ry);
    if (variant === 'during') {
      expect(frame()).toBe(16);
    }
    if (variant === 'nested') {
      drag.move(210, 330, true);
    }
    drag.release(rx, ry, true, before);
    expect(input.active).toBe(false);
    expect(frame()).toBe(0);
    expect(events.at(-2)).toMatchObject({
      swap: null,
      reason: variant === 'nested' ? 'cancelled' : 'unavailable',
    });
    expect(events.at(-1)).toBeNull();
    expect(events).not.toContain('change');
    expect(editor.revision).toBe(0);
    expect(editor.begin('n0')).toEqual({ ok: true });
  },
);

it('does not convert a free move into an exchange at release or on a later frame', () => {
  const { press, captureRelease, frame, editor, events, input } = exchangeInput();
  const drag = press(210, 210)!;
  drag.move(210, 330, true);
  expect(frame()).toBe(8);
  drag.release(330, 210, true, captureRelease(drag, 330, 210));
  expect(frame()).toBe(0);
  expect(input.active).toBe(false);
  expect(events).not.toContain('change');
  expect(editor.revision).toBe(0);
});

it.each(['neighbor', 'pair', 'throw', 'granted-late', 'covered'] as const)(
  'checks the presented pair and current policy at release (%s)',
  (variant) => {
    let releasing = false;
    const lab = exchangeInput(() => {
      if (!releasing) {
        return variant !== 'granted-late';
      }
      if (variant === 'throw') {
        throw Error('policy');
      }
      if (variant === 'covered') {
        lab.host.visible = false;
      }
      return variant !== 'pair';
    });
    const { editor, press, captureRelease, events, frame, input, host } = lab;
    const drag = press(210, 210)!;
    drag.move(330, 210, true);
    expect(frame()).toBe(variant === 'granted-late' ? 10 : 16);
    host.canMove = (id) => id !== 'n1' || variant !== 'neighbor';
    releasing = true;
    drag.release(330, 210, true, captureRelease(drag, 330, 210));
    expect(events.at(-2)).toMatchObject({
      reason: variant === 'covered' ? 'unavailable' : 'denied',
      swap: null,
    });
    expect(input.active).toBe(false);
    expect(events.at(-1)).toBeNull();
    expect(events).not.toContain('change');
    expect(editor.revision).toBe(0);
  },
);

it.each(['drag', 'armed', 'choice'] as const)(
  'revokes the displayed pair when a coalesced %s sample visits another node',
  (phase) => {
    for (const visit of ['same', 'away', 'redraw']) {
      const { editor, events, press, captureRelease, frame, input } = exchangeInput();
      const dragging = phase === 'drag';
      const samples = [
        { clientX: visit === 'same' ? 331 : 450, clientY: 210 },
        { clientX: 330, clientY: 210 },
      ] as PointerEvent[];
      const start = () => press(330, 210)!;
      let action;
      if (dragging) {
        action = press(210, 210)!;
        action.move(330, 210, true);
      } else {
        expect(editor.begin('n0')).toEqual({ ok: true });
        input.hover(330, 210, true);
      }
      expect(frame()).toBe(16);
      if (phase === 'choice') {
        action = start();
      }
      if (action) {
        action.move(330, 210, dragging, samples);
      } else {
        input.hover(330, 210, true, samples);
      }
      if (visit === 'redraw') {
        frame();
      }
      action ??= start();
      action.release(330, 210, dragging, captureRelease(action, 330, 210));
      expect(editor.revision).toBe(
        visit === 'same' || (phase !== 'choice' && visit === 'redraw') ? 1 : 0,
      );
      expect(input.active).toBe(false);
      expect(events.filter((p) => p && p !== 'change' && p.swap)).toHaveLength(1);
    }
  },
);

it.each([true, false])(
  'withholds release during an unfinished hit test, coalesced=%s',
  (coalesced) => {
    const { host, press, captureRelease, editor, input, frame, events } = exchangeInput();
    const drag = press(210, 210)!;
    drag.move(330, 210, true);
    frame();
    host.onSample = () => {
      host.onSample = undefined;
      drag.release(330, 210, true, captureRelease(drag, 330, 210));
    };
    const away = { clientX: 450, clientY: 210 } as PointerEvent;
    const move = input.guardMotion((event) => {
      drag.move(
        coalesced ? 330 : event.clientX,
        event.clientY,
        true,
        coalesced ? [event] : undefined,
      );
    });
    move(away);
    expect(events.at(-1)).toBeNull();
    expect(input.active).toBe(false);
    expect(frame()).toBe(0);
    expect(editor.revision).toBe(0);
  },
);

it.each(['move', 'release'])(
  'cancels a free choice interrupted by another %s during a trip outside',
  (nested) => {
    const { host, press, captureRelease, editor, input, frame, events } = exchangeInput();
    expect(editor.begin('n0')).toEqual({ ok: true });
    input.hover(239, 330, true);
    expect(frame()).toBe(8);
    const choice = press(239, 330)!;
    const inside = {
      pointerId: 7,
      pointerType: 'mouse',
      clientX: 239,
      clientY: 330,
    } as PointerEvent;
    const move = input.guardMotion((event) => {
      choice.move(event.clientX, event.clientY, false, event.getCoalescedEvents?.());
    });
    const release = () => choice.release(239, 330, false, captureRelease(choice, 239, 330));
    const interrupt = vi.fn(() => {
      host.onSample = undefined;
      if (nested === 'move') {
        move(inside);
      } else {
        release();
      }
    });
    host.onSample = interrupt;
    move({ ...inside, getCoalescedEvents: () => [{ ...inside, clientX: 240 }, inside] });
    expect(interrupt).toHaveBeenCalledOnce();
    release();
    expect(input.active).toBe(false);
    expect(frame()).toBe(0);
    expect(editor.revision).toBe(0);
    expect(events.at(-2)).toMatchObject({ reason: 'cancelled' });
  },
);

it('retires a displayed pair if an intervening sample fails', () => {
  const { host, press, captureRelease, editor, input, frame, events } = exchangeInput();
  const drag = press(210, 210)!;
  drag.move(330, 210, true);
  frame();
  const failure = new Error('Sample interrupted');
  host.onSample = () => {
    host.onSample = undefined;
    throw failure;
  };
  const move = input.guardMotion((event) => drag.move(event.clientX, event.clientY, true));
  expect(() => move({ clientX: 450, clientY: 210 } as PointerEvent)).toThrow(failure);
  drag.release(330, 210, true, captureRelease(drag, 330, 210));
  expect(events.at(-1)).toBeNull();
  expect(input.active).toBe(false);
  expect(frame()).toBe(0);
  expect(editor.revision).toBe(0);
});

it.each(['drag', 'armed', 'choice', 'release'] as const)(
  'checks the hit between permission callbacks during %s',
  (phase) => {
    const policy = vi.fn(() => true);
    const { host, press, captureRelease, editor, input, frame, events } = exchangeInput(policy);
    const arm = phase === 'armed' || phase === 'choice';
    const drag = arm ? undefined : press(210, 210)!;
    if (arm) {
      expect(editor.begin('n0')).toEqual({ ok: true });
    }
    if (phase === 'release') {
      drag!.move(330, 210, true);
      frame();
      policy.mockClear();
    }
    host.canMove = (id) => {
      if (id === 'n1') {
        host.visible = false;
      }
      return true;
    };
    if (phase === 'armed') {
      input.hover(330, 210, true);
    } else if (phase === 'choice') {
      press(330, 210);
    } else if (phase === 'release') {
      drag!.release(330, 210, true, captureRelease(drag!, 330, 210));
    } else {
      drag!.move(330, 210, true);
    }
    expect(policy).not.toHaveBeenCalled();
    expect(input.active).toBe(false);
    expect(frame()).toBe(0);
    expect(editor.revision).toBe(0);
    if (phase !== 'release') {
      expect(events.some((p) => p && p !== 'change' && p.swap)).toBe(false);
    }
  },
);

it.each(['canMove', 'canSwap'])(
  'reports a press during %s as unavailable when no policy refused it',
  (policy) => {
    const lab = exchangeInput(() => {
      if (policy === 'canSwap') {
        lab.press(210, 330);
      }
      return true;
    });
    const { editor, host, input, events, press } = lab;
    expect(editor.begin('n0')).toEqual({ ok: true });
    input.hover(210, 330, true);
    host.canMove = (id) => {
      if (policy === 'canMove' && id === 'n1') {
        press(210, 330);
      }
      return true;
    };
    input.hover(330, 210, true);
    expect(events.at(-2)).toMatchObject({ reason: 'unavailable', swap: null });
    expect(events.at(-1)).toBeNull();
    expect(input.active).toBe(false);
    expect(editor.revision).toBe(0);
    host.allowed = false;
    host.canMove = undefined;
    expect(editor.begin('n0')).toEqual({ ok: false, reason: 'denied' });
  },
);

it.each(['before', 'during'])(
  'distinguishes an unavailable frame %s a policy check from a denied swap',
  (timing) => {
    const policy = vi.fn(() => true);
    const { host, press, captureRelease, editor, frame, events } = exchangeInput(policy);
    const drag = press(210, 210)!;
    drag.move(330, 330, true);
    // A displayed hit can still be resolved while a frame is being prepared.
    host.ready = timing !== 'before';
    host.canMove = (id) => {
      if (id === 'n1') {
        host.ready = false;
      }
      return true;
    };
    drag.move(330, 210, true);
    expect(events.at(-1)).toMatchObject({ reason: 'unavailable', swap: null });
    expect(policy).not.toHaveBeenCalled();
    expect(editor.revision).toBe(0);
    host.ready = true;
    host.canMove = undefined;
    drag.move(330, 210, true);
    expect(frame()).toBe(16);
    drag.release(330, 210, true, captureRelease(drag, 330, 210));
    expect(policy).toHaveBeenCalledTimes(2);
    expect(editor.revision).toBe(1);
  },
);

it('withdraws a shown pair as soon as only its neighbor becomes a summary', () => {
  const { scene, editor, camera, input, frame, events } = mountInput(
    0,
    true,
    256,
    undefined,
    true,
    {
      baseKey: 'fixture',
      revision: 1,
      patch: { nodePins: [{ nodeId: 'n1', ...first, localU: 17, localV: 1 }] },
      automaticSlots: [],
      undoOf: null,
    },
    () => true,
  );
  camera.flyTo({ centerU: 10, centerV: 3, zoom: 20 }, 0);
  frame();
  const region = placementRegion(scene.overview!.model, 0, 17, 1);
  expect(region).toBeGreaterThan(0);
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(450, 270, true);
  expect(frame()).toBe(16);
  expect(frame(Infinity, region)).toBe(0);
  expect(input.active).toBe(false);
  expect(events.at(-2)).toMatchObject({ swap: null, reason: 'cancelled' });
  expect(events.at(-1)).toBeNull();
  expect(editor.revision).toBe(1);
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
    const { host, editor, input, events, press, frame } = mountInput();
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
    expect(
      events.map((e) =>
        e && e !== 'change' ? `${e.nodeId}:${e.reason}:${e.target ? 'slot' : 'none'}` : e,
      ),
      `nested-release-${mode}-events`,
    ).toEqual(['n0:denied:none', null]);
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

  // Even if the gesture becomes stale (e.g. shapeRevision changes) right before throwing
  // inside release(), fail() must still finish and detach it instead of orphaning active=true.
  const staleBroken = mountInput();
  const staleDrag = staleBroken.press(210, 210)!;
  staleDrag.move(210, 330, true);
  staleBroken.frame();
  let staleThrew = false;
  staleBroken.host.onSample = () => {
    if (!staleThrew) {
      staleThrew = true;
      staleBroken.host.shapeRevision++;
      throw new Error('stale release sample boom');
    }
  };
  expect(() => staleDrag.release(210, 330, true)).toThrow('stale release sample boom');
  expect(staleBroken.input.active).toBe(false);
  expect(staleBroken.events.at(-1)).toBeNull();
  expect(staleBroken.editor.revision).toBe(0);
  expect(staleBroken.editor.begin('n1')).toEqual({ ok: true });
  expect(staleBroken.editor.cancel()).toBe(true);
});

it('abandons armed press on Shift or non-primary mouse and resyncs blocked previews on cover or summary collapse', () => {
  for (const mod of [{ shiftKey: true }, { isPrimary: false }] as const) {
    const { editor, input, pick, abandon, rect } = mountInput();
    expect(editor.begin('n0')).toEqual({ ok: true });
    const details = {
      pointerId: 11,
      isPrimary: true,
      pointerType: 'mouse',
      shiftKey: false,
      clientX: 330,
      clientY: 210,
      ...mod,
    };
    const action = input.press(details, details, pick(330, 210)!.hit, 330, 210, rect());
    expect(action).toBeUndefined();
    expect(abandon).toHaveBeenCalledWith(11);
    expect(input.active).toBe(false);
  }

  // Stationary blocked target resyncs to unavailable when covered, and stays quiet after hover exit.
  const { host, editor, input, events, frame, invalidate } = mountInput(0, true);
  expect(editor.begin('n0')).toEqual({ ok: true });
  input.hover(330, 210, true);
  expect(frame()).toBe(10);
  expect(events.at(-1)).toMatchObject({ reason: 'denied' });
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
    automaticSlots: [],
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
  expect(split.events.at(-1)).toMatchObject({ reason: 'denied' });
  expect(split.frame(Infinity, rightRegion)).toBe(4);
  expect(split.events.at(-1)).toMatchObject({ target: null, reason: 'unavailable' });
  // Moving explicitly to another slot inside the same SUMMARY terminal clears the prior
  // pair refusal so reopening to FULL resyncs to free slot (17, 3) instead of cancelling.
  split.input.hover(450, 310, true);
  expect(split.frame(Infinity, rightRegion)).toBe(4);
  expect(split.frame()).toBe(4);
  expect(split.input.active).toBe(true);
  expect(split.events.at(-1)).toMatchObject({
    reason: null,
    swap: null,
    target: { localU: 17, localV: 3 },
  });
  expect(split.frame()).toBe(8);
  expect(split.editor.cancel()).toBe(true);

  // Oscillating onPreview coverage (e.g. a panel growing on denial and shrinking on unavailable) cancels in <= 2 frames.
  const osc = mountInput();
  let oscillating = false;
  osc.host.onPreview = (p) => {
    osc.events.push(p);
    if (!oscillating || !p) {
      return;
    }
    if (p.reason === 'denied') {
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

  // Tight LOD budget keeps 'unavailable' on blocked release instead of flipping to raw 'denied'.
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
  function mountAdaptive(
    nodeCount: number,
    minFreeSlots: number,
    budget = 1000,
    options?: {
      mode?: 'plan' | 'isometric';
      nodeExtra?: (i: number) => Partial<{
        heightEnvelope: number;
        ports: {
          id: string;
          side: 'uMin' | 'uMax' | 'vMin' | 'vMax';
          u: number;
          v: number;
          z: number;
        }[];
      }>;
    },
  ) {
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: Array.from({ length: nodeCount }, (_, i) => ({
          id: 'n' + String(i).padStart(4, '0'),
          containerId: 'root',
          ...(options?.nodeExtra?.(i) ?? {}),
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
      mode: options?.mode ?? 'plan',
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
        checkMove: runtime.checkMove,
        preview: { revision: 0 },
        checkSwap: runtime.checkSwap,
        swap: runtime.swap,
        move: runtime.move,
        invalidate: vi.fn(),
      },
      {
        view: () => camera,
        presented: () => camera,
        frameId: () => 1,
        canPick: () => true,
        shapeRevision: () => 1,
        rect: () =>
          ({
            left: 0,
            top: 0,
            right: camera.widthCss,
            bottom: camera.heightCss,
            width: camera.widthCss,
            height: camera.heightCss,
          }) as DOMRect,
        exposed: (view, x, y) =>
          x >= 0 && y >= 0 && x < view.widthCss && y < view.heightCss
            ? { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5, marginX: 1 / 16, marginY: 1 / 16 }
            : null,
        sample(x, y) {
          return { x, y, hit: pickScene(scene, camera, x, y, 'full', undefined, regions)! };
        },
        owns: () => true,
        remember: () => 0,
        preview(deliver) {
          deliver();
        },
        needsHover: () => false,
        focus: () => true,
        focused: () => true,
        abandon: vi.fn(),
      },
    );
    runtime.install();
    const model = scene.placement!;
    const editor = runtime.editor!;

    let lastCut: ReturnType<typeof selector.select> | undefined;
    function selectView(
      centerU: number,
      centerV: number,
      widthCss: number,
      heightCss: number,
      zoom: number,
      cap: number,
      focusId: string | null = null,
      retainPrevious = false,
    ) {
      camera.resize(widthCss, heightCss);
      camera.flyTo({ centerU, centerV, zoom }, 0);
      const cut = selector.select(
        camera,
        cap,
        { id: focusId, revision: focusId ? 1 : 0 },
        prices,
        retainPrevious ? lastCut : undefined,
      );
      lastCut = cut;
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
  expect(visibleSummaryBlocks(two.camera, rightPart)).toBe(false);
  expect(visibleExtent(two.index, two.overview.model, rightIdx, two.camera)).toBe(0);
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: reserveSlot2,
    reason: null,
  });
  two.editor.cancel();

  // 2. Budget-refused direct SUMMARY with visible peak/blocks must still reject
  //    empty reserve slots inside rightPart as 'unavailable'.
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
  expect(
    visibleSummaryBlocks(two.camera, rightPart) ||
      visibleExtent(two.index, two.overview.model, rightIdx, two.camera) > 0,
  ).toBe(true);
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  two.editor.cancel();

  // 3. Bridging far summary block overlapping the onscreen reserve slot while all real rows of
  //    rightPart are offscreen must be detected by visibleSummaryBlocks() and rejected as 'unavailable'.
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
  expect(visibleSummaryBlocks(two.camera, bridgedPart)).toBe(true);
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
  expect(visibleSummaryBlocks(four.camera, rParent)).toBe(false);
  expect(visibleExtent(four.index, four.overview.model, r4, four.camera)).toBe(0);
  expect(four.editor.begin(sourceId4)).toEqual({ ok: true });
  expect(four.hoverWorld(reserveU4 + 0.5, reserveV4 + 0.5)).toMatchObject({
    target: reserveSlot4,
    reason: null,
  });
  four.editor.cancel();

  // 5. Collapsed primary SUMMARY (part.kind === 'primary') is always rejected even if
  //    it has no visible blocks or rows.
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
  expect(visibleSummaryBlocks(two.camera, emptyPrimaryModel.regions[0]!)).toBe(false);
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

  // 6. Hysteresis band [5.1, 6.0): source quadrant stays open via CLOSE_PITCH = 5.1, while a
  //    closed direct SUMMARY sibling (both non-empty offscreen-only and empty) cannot open at
  //    OPEN_PITCH = 6.0, so openSlot must reject both as 'unavailable'.
  two.selectView((sourceWorld2.u + reserveU2 + 1) / 2, reserveV2 + 1.5, 40, 20, 10, 1000);
  const hyst2 = two.selectView(
    (sourceWorld2.u + reserveU2 + 1) / 2,
    reserveV2 + 1.5,
    30,
    8,
    2.8, // cellPitch(SLOT_PITCH=2) = 5.6 in [5.1, 6.0)
    1000,
    null,
    true,
  );
  expect(hyst2.view.level[leftIdx]).toBe(COARSE);
  expect(hyst2.view.level[rightIdx]).toBe(SUMMARY);
  expect(visibleSummaryBlocks(two.camera, rightPart)).toBe(false);
  expect(visibleExtent(two.index, two.overview.model, rightIdx, two.camera)).toBe(0);
  expect(two.editor.begin(sourceId2)).toEqual({ ok: true });
  expect(two.hoverWorld(reserveU2 + 0.5, reserveV2 + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  two.editor.cancel();

  // Empty direct SUMMARY leaf (count === 0) in the hysteresis band [5.1, 6.0) must also reject.
  // First open r4 at zoom = 10 (framing the boundary between occupied R1 and empty R2 = emptyLeafIdx),
  // then zoom out to zoom = 2.8 (pitch 5.6 in [5.1, 6.0)) keeping R open and emptyLeafIdx at SUMMARY.
  four.selectView((sourceWorld4.u + reserveU4 + 1) / 2, maxOccupiedInR4 + 1.5, 80, 80, 10, 2000);
  const hystEmpty = four.selectView(
    (sourceWorld4.u + reserveU4 + 1) / 2,
    reserveV4 + 0.5,
    40,
    12,
    2.8,
    2000,
    null,
    true,
  );
  expect(hystEmpty.view.level[r4]).toBe(OPEN);
  expect(hystEmpty.view.level[emptyLeafIdx]).toBe(SUMMARY);
  expect(emptyLeaf.count).toBe(0);
  expect(four.editor.begin(sourceId4)).toEqual({ ok: true });
  expect(four.hoverWorld(reserveU4 + 0.5, reserveV4 + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  four.editor.cancel();

  // 7. Isometric mixed-height near cell: tall offscreen neighbor (maxHeightZ = 20) shares a
  //    summary cell with short h = 1 runs (blockHeight = 1). A reserve slot must stay accepted
  //    when every real row and blockHeight box in isoR is offscreen, even though extruding the
  //    short run to cell.bounds.maxHeightZ = 20 enters the viewport.
  const isoMixed = mountAdaptive(275, 67, 2000, { mode: 'isometric' });
  const [isoLIdx, isoRIdx] = isoMixed.overview.model.regions[0]!.children as [number, number];
  const isoL = isoMixed.overview.model.regions[isoLIdx]!;
  const isoR = isoMixed.overview.model.regions[isoRIdx]!;
  const isoSrcRank = isoL.rows.find((rank) => {
    const id = isoMixed.scene.snapshot.nodes[rank]!.id;
    const w = isoMixed.model.world(isoMixed.editor.get(id)!.slot);
    return w.v > maxRightV && w.u === isoL.bounds.maxU - 1;
  })!;
  const isoSrcId = isoMixed.scene.snapshot.nodes[isoSrcRank]!.id;
  const isoSrcW = isoMixed.model.world(isoMixed.editor.get(isoSrcId)!.slot);
  // Every occupied node in isoR has u >= isoR.bounds.minU and v <= maxRightV, so u - v >= minU - maxRightV.
  // Pick reserve slot at (minU, isoSrcW.v + 2) which shares u - v = isoSrcW.u - isoSrcW.v (same isometric x),
  // strictly left of every occupied node in isoR!
  const isoResU = isoR.bounds.minU;
  const isoResV = isoSrcW.v + 2;
  const isoResSlot = isoMixed.model.slotAt(isoSrcId, isoResU, isoResV)!;
  expect(isoMixed.model.check(isoSrcId, isoResSlot)).toBeNull();
  const isoCut = isoMixed.selectView(
    (isoSrcW.u + isoResU + 1) / 2,
    (isoSrcW.v + isoResV + 1) / 2,
    60,
    96,
    24,
    2000,
  );
  expect(isoCut.view.level[isoLIdx]).toBe(FULL);
  expect(isoCut.view.level[isoRIdx]).toBe(SUMMARY);
  // Place a mixed-height cell directly below in isometric screen-y (same u - v, larger u + v):
  // at blockHeight = 1 it is strictly below the viewport, while cell.bounds.maxHeightZ = 20
  // projects up into the viewport.
  const belowU = isoResU + 6;
  const belowV = isoResV + 6;
  const fragIso = isoR.fragment;
  const mixedIsoCell = {
    u: belowU,
    v: belowV,
    spanU: 1,
    spanV: 1,
    bounds: {
      minU: belowU,
      minV: belowV,
      minZ: 0,
      maxU: belowU + 1,
      maxV: belowV + 1,
      maxHeightZ: 20,
    },
    occupiedArea: 1,
    count: 2,
    density: 1,
    heightSum: 2,
    meanHeight: 1,
    maxHeight: 20,
    blockCount: 1,
    blockHeight: 1,
    peakOffset: -1,
    far: false,
    runs: new Float64Array([belowU - fragIso.u, belowV - fragIso.v, 1, 1, 1, 1]),
  };
  const isoRWithMixed = { ...isoR, cells: [...isoR.cells, mixedIsoCell] };
  const isoRegionsMixed = isoMixed.overview.model.regions.slice();
  isoRegionsMixed[isoRIdx] = isoRWithMixed;
  expect(isoMixed.camera.intersectsBounds(mixedIsoCell.bounds)).toBe(true);
  expect(visibleSummaryBlocks(isoMixed.camera, isoRWithMixed)).toBe(false);
  expect(visibleExtent(isoMixed.index, isoMixed.overview.model, isoRIdx, isoMixed.camera)).toBe(0);
  isoMixed.setRegions({
    ...isoCut.view,
    model: { ...isoMixed.overview.model, regions: isoRegionsMixed },
  });
  expect(isoMixed.editor.begin(isoSrcId)).toEqual({ ok: true });
  expect(isoMixed.hoverWorld(isoResU + 0.5, isoResV + 0.5)).toMatchObject({
    target: isoResSlot,
    reason: null,
  });
  isoMixed.editor.cancel();

  // 8. Isometric visible summary-block roof (blockHeight = 14 projects into viewport while all
  //    real rows of isoR are offscreen) must be rejected by visibleSummaryBlocks().
  const tallBlockCell = { ...mixedIsoCell, blockHeight: 14 };
  const isoRWithTallBlock = { ...isoR, cells: [...isoR.cells, tallBlockCell] };
  const isoRegionsTallBlock = isoMixed.overview.model.regions.slice();
  isoRegionsTallBlock[isoRIdx] = isoRWithTallBlock;
  expect(visibleSummaryBlocks(isoMixed.camera, isoRWithTallBlock)).toBe(true);
  expect(visibleExtent(isoMixed.index, isoMixed.overview.model, isoRIdx, isoMixed.camera)).toBe(0);
  isoMixed.setRegions({
    ...isoCut.view,
    model: { ...isoMixed.overview.model, regions: isoRegionsTallBlock },
  });
  expect(isoMixed.editor.begin(isoSrcId)).toEqual({ ok: true });
  expect(isoMixed.hoverWorld(isoResU + 0.5, isoResV + 0.5)).toMatchObject({
    target: null,
    reason: 'unavailable',
  });
  isoMixed.editor.cancel();

  // 9. Isometric budget-refused non-peak raised port (including Float32-rounded z = 100_000_003):
  //    visibleSummaryBlocks === false, visibleExtent > 0 -> openSlot rejects as 'unavailable'.
  const skyRank = isoR.rows.find((r) => r !== isoR.peak?.rank)!;
  const peakHolderRank = isoR.rows.find((r) => r !== skyRank)!;
  const skyIdx = Number(isoMixed.scene.snapshot.nodes[skyRank]!.id.slice(1));
  const peakHolderIdx = Number(isoMixed.scene.snapshot.nodes[peakHolderRank]!.id.slice(1));
  const raisedZ = 100_000_003;
  const isoSky = mountAdaptive(275, 67, 2000, {
    mode: 'isometric',
    nodeExtra: (i) =>
      i === skyIdx
        ? {
            heightEnvelope: raisedZ,
            ports: [{ id: 'sky', side: 'vMax', u: 0.5, v: 1, z: raisedZ }],
          }
        : i === peakHolderIdx
          ? { heightEnvelope: raisedZ + 8 }
          : {},
  });
  const [skyLIdx, skyRIdx] = isoSky.overview.model.regions[0]!.children as [number, number];
  const skyL = isoSky.overview.model.regions[skyLIdx]!;
  const skyR = isoSky.overview.model.regions[skyRIdx]!;
  const skyNodeId = 'n' + String(skyIdx).padStart(4, '0');
  expect(skyR.peak?.rank).not.toBe(
    isoSky.scene.targets.slots.get(skyNodeId)! - isoSky.scene.targets.containerCount,
  );
  const skyW = isoSky.model.world(isoSky.editor.get(skyNodeId)!.slot);
  isoSky.selectView(skyW.u + 0.5 - 0.75 * raisedZ, skyW.v + 1 - 0.75 * raisedZ, 180, 90, 24, 2000);
  expect(visibleSummaryBlocks(isoSky.camera, skyR)).toBe(false);
  expect(
    visibleExtent(isoSky.index, isoSky.overview.model, skyRIdx, isoSky.camera),
  ).toBeGreaterThan(0);

  // End-to-end openSlot() check with a real non-peak node (short Prisms stage via metric: 0,
  // tall heightEnvelope: 8 and port z: 8) pinned strictly below (isoSrcW, isoRes) in isometric
  // screen-y: blockHeight stays strictly below the viewport (visibleSummaryBlocks === false),
  // while visibleExtent > 0 detects the tall envelope/port and openSlot rejects as 'unavailable'.
  const portSlot = isoSky.model.slotAt(skyNodeId, isoResU + 4, isoResV + 4)!;
  expect(portSlot).toBeDefined();
  const realPortScene = mountAdaptive(275, 67, 2000, {
    mode: 'isometric',
    nodeExtra: (i) =>
      i === skyIdx
        ? {
            heightEnvelope: 6,
            ports: [{ id: 'antenna', side: 'uMin', u: 0, v: 0.5, z: 6 }],
          }
        : i === peakHolderIdx
          ? { heightEnvelope: 7 }
          : {},
  });
  const [rpLIdx, rpRIdx] = realPortScene.overview.model.regions[0]!.children as [number, number];
  const rpL = realPortScene.overview.model.regions[rpLIdx]!;
  expect(realPortScene.editor.move(skyNodeId, portSlot).ok).toBe(true);
  const rpR = realPortScene.overview.model.regions[rpRIdx]!;
  expect(rpR.peak?.rank).not.toBe(
    realPortScene.scene.targets.slots.get(skyNodeId)! - realPortScene.scene.targets.containerCount,
  );
  const pinnedEvents: (PlacementPreview | null)[] = [];
  const pinnedScene = prepareScene(
    packScene(
      layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: Array.from({ length: 275 }, (_, i) => ({
            id: 'n' + String(i).padStart(4, '0'),
            containerId: 'root',
            ...(i === skyIdx
              ? {
                  heightEnvelope: 6,
                  attributes: { metric: 0 },
                  ports: [{ id: 'antenna', side: 'uMin' as const, u: 0, v: 0.5, z: 6 }],
                }
              : i === peakHolderIdx
                ? { heightEnvelope: 7 }
                : {}),
          })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 67 },
      ),
    ),
    world,
    'iso-port-open-slot',
    {
      lod: { maxInstances: 2000 },
      placement: {
        baseKey: 'adaptive-open-slot',
        initial: realPortScene.editor.save(),
        canMove: () => true,
        onPreview: (p) => pinnedEvents.push(p),
      },
    },
  );
  const pinnedOverview = pinnedScene.overview!;
  const pinnedIndex = buildTargetIndex(pinnedScene.snapshot, pinnedScene.targets);
  const pinnedSelector = createSelector(pinnedIndex, pinnedOverview.model);
  const pinnedRegionView = createRegionView(pinnedIndex, pinnedOverview);
  const [pLIdx, pRIdx] = pinnedOverview.model.regions[0]!.children as [number, number];
  const pL = pinnedOverview.model.regions[pLIdx]!;
  const pR = pinnedOverview.model.regions[pRIdx]!;
  expect(pR.peak?.rank).not.toBe(
    pinnedScene.targets.slots.get(skyNodeId)! - pinnedScene.targets.containerCount,
  );
  const pinnedCam = createViewportCamera({
    mode: 'isometric',
    centerU: (isoSrcW.u + isoResU + 1) / 2,
    centerV: (isoSrcW.v + isoResV + 1) / 2,
    widthCss: 60,
    heightCss: 40,
    zoom: 24,
  });
  const pinnedPrices = {
    cost(region: number, level: number) {
      const part = pinnedOverview.model.regions[region]!;
      return level === SUMMARY
        ? Math.max(1, part.cells.length)
        : level === OPEN
          ? 1
          : Math.max(1, part.rows.length);
    },
  };
  const pinnedCut = pinnedSelector.select(
    pinnedCam,
    pL.rows.length + pR.cells.length + 5,
    { id: isoSrcId, revision: 1 },
    pinnedPrices,
  );
  const pinnedRegions = pinnedRegionView.prepare(pinnedCam, pinnedCut);
  expect(pinnedRegions.level[pLIdx]).toBe(FULL);
  expect(pinnedRegions.level[pRIdx]).toBe(SUMMARY);
  expect(visibleSummaryBlocks(pinnedCam, pR)).toBe(false);
  expect(visibleExtent(pinnedIndex, pinnedOverview.model, pRIdx, pinnedCam)).toBeGreaterThan(0);
  const pinnedRuntime = createPlacementRuntime({
    scene: () => pinnedScene,
    ready: () => true,
    active: () => pinnedInput.active,
    begin: (id) => pinnedInput.begin(id),
    cancel: () => pinnedInput.cancel(),
    publish(_binding, draft, accepted) {
      draft.commit();
      accepted();
    },
  });
  const pinnedInput = createPlacementInput(
    {
      scene: () => pinnedScene,
      regions: () => pinnedRegions,
      directDetail: () => 'full',
      previewsReady: () => true,
      checkMove: pinnedRuntime.checkMove,
      preview: { revision: 0 },
      checkSwap: pinnedRuntime.checkSwap,
      swap: pinnedRuntime.swap,
      move: pinnedRuntime.move,
      invalidate: vi.fn(),
    },
    {
      view: () => pinnedCam,
      presented: () => pinnedCam,
      frameId: () => 1,
      canPick: () => true,
      shapeRevision: () => 1,
      rect: () =>
        ({
          left: 0,
          top: 0,
          right: pinnedCam.widthCss,
          bottom: pinnedCam.heightCss,
          width: pinnedCam.widthCss,
          height: pinnedCam.heightCss,
        }) as DOMRect,
      exposed: (view, x, y) =>
        x >= 0 && y >= 0 && x < view.widthCss && y < view.heightCss
          ? { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5, marginX: 1 / 16, marginY: 1 / 16 }
          : null,
      sample: (x, y) => ({
        x,
        y,
        hit: pickScene(pinnedScene, pinnedCam, x, y, 'full', undefined, pinnedRegions)!,
      }),
      owns: () => true,
      remember: () => 0,
      preview: (deliver) => deliver(),
      needsHover: () => false,
      focus: () => true,
      focused: () => true,
      abandon: vi.fn(),
    },
  );
  pinnedRuntime.install();
  expect(pinnedRuntime.editor!.begin(isoSrcId)).toEqual({ ok: true });
  const ptRes = pinnedCam.project(isoResU + 0.5, isoResV + 0.5, 0, { x: 0, y: 0 });
  pinnedEvents.length = 0;
  pinnedInput.hover(ptRes.x, ptRes.y, true);
  expect(pinnedEvents.at(-1)).toMatchObject({ target: null, reason: 'unavailable' });
  pinnedRuntime.editor!.cancel();
  void [skyL, rpL];
});

it('clears publishingSample on commitMove and isolates frame recordHover commits from outer publishHover', () => {
  class FakeElement {
    private readonly listeners = new Map<string, Set<(event: Event) => void>>();
    ownerDocument!: FakeDocument;
    parentNode: FakeElement | null = null;
    shadowRoot: null = null;
    assignedSlot: null = null;
    isContentEditable = false;
    addEventListener(
      type: string,
      fn: (event: Event) => void,
      options?: boolean | AddEventListenerOptions,
    ) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
      if (typeof options === 'object' && options?.signal) {
        options.signal.addEventListener('abort', () => set.delete(fn), { once: true });
      }
    }
    removeEventListener(type: string, fn: (event: Event) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event: Event): boolean {
      for (const fn of [...(this.listeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return !event.defaultPrevented;
    }
    matches(selector: string): boolean {
      return selector === '';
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
      (id, settle, hidden) => runtimeInput.recordHover(id, settle, hidden),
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
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate: vi.fn(),
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        presentedView: () => camera,
        frameId: () => 1,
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

  // 4. Async controlled hover return-to-hoveredId/background/leave, preview sync isolation,
  //    rejected pointerup hover clearing, and nested commit() draining preservation.
  function mountExtended(options: {
    controlled: boolean;
    initialHover?: string | null;
    onHover?: (id: string | null) => void;
    onPreview?: (preview: PlacementPreview | null) => void;
    onSelect?: (ids: readonly string[]) => void;
  }) {
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: [
          { id: 'n0', containerId: 'root' },
          { id: 'n1', containerId: 'root' },
          { id: 'n2', containerId: 'root' },
        ],
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 4 },
    );
    const scene = prepareScene(packScene(graph), world, 'runtime-ext-test', {
      placement: {
        baseKey: 'runtime-ext-test',
        canMove: () => true,
        ...(options.onPreview ? { onPreview: options.onPreview } : {}),
      },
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
    const control = new FakeElement();
    control.ownerDocument = doc;
    control.parentNode = surface;
    control.matches = (sel: string) => sel.includes('button');
    doc.defaultView = win;
    doc.surface = surface;
    doc.activeElement = surface;
    surface.ownerDocument = doc;
    let canPickFlag = true;
    let coveredFlag = false;
    let invalidations = 0;
    let viewFlag: typeof camera | null = camera;
    const { controller, presentation } = createInteractionControllerWithLifetime(
      {
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {
          invalidations++;
        },
        interaction: {
          ...(options.controlled ? { hover: options.initialHover ?? null } : {}),
          onHoverChange(event) {
            options.onHover?.(event.next?.id ?? null);
          },
          onSelectionChange(event) {
            options.onSelect?.(event.next);
          },
        },
      },
      () => true,
      () => canPickFlag,
      (id, settle, hidden) => runtimeInput.recordHover(id, settle, hidden),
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
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate: vi.fn(),
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => viewFlag,
        presentedView: () => viewFlag,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => canPickFlag,
        canPick: () => canPickFlag,
        previews: {
          contains: () => coveredFlag,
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
    const dispatchPointer = (
      type: string,
      props: Record<string, unknown>,
      prevent = false,
      path: unknown[] = [surface],
    ) => {
      const ev = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: type === 'pointerdown' ? 1 : 0,
        composedPath: () => path,
        ...props,
      });
      if (prevent) {
        ev.preventDefault();
      }
      surface.dispatchEvent(ev);
    };
    return {
      camera,
      controller,
      presentation,
      input: runtimeInput,
      editor: runtime.editor!,
      surface,
      control,
      pt,
      dispatchPointer,
      setCanPick(value: boolean) {
        canPickFlag = value;
      },
      setCovered(value: boolean) {
        coveredFlag = value;
      },
      setView(value: typeof camera | null) {
        viewFlag = value;
      },
      invalidations: () => invalidations,
      resetInvalidations() {
        invalidations = 0;
      },
    };
  }

  // 4a. Background return before delayed sync({ hover: 'n1' })
  const extA = mountExtended({ controlled: true });
  try {
    const p1 = extA.pt('n1');
    extA.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extA.dispatchPointer('pointermove', { clientX: 5, clientY: 5 });
    expect(extA.input.hoverPending).toBe(false);
    extA.controller.sync({ hover: 'n1' });
    expect(extA.input.hoverPending).toBe(true);
  } finally {
    extA.input.dispose();
  }

  // 4b. Return to current hoveredId ('n0' -> 'n1' -> 'n0') before delayed sync({ hover: 'n1' })
  const extB = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p0 = extB.pt('n0');
    const p1 = extB.pt('n1');
    extB.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extB.dispatchPointer('pointermove', { clientX: p0.x, clientY: p0.y });
    expect(extB.input.hoverPending).toBe(false);
    extB.controller.sync({ hover: 'n1' });
    expect(extB.input.hoverPending).toBe(true);
  } finally {
    extB.input.dispose();
  }

  // 4c. Frame-path return to background ('frame' + commitHover) before delayed sync({ hover: 'n1' })
  const extC = mountExtended({ controlled: true });
  try {
    const p1 = extC.pt('n1');
    extC.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extC.setCanPick(false);
    extC.dispatchPointer('pointermove', { clientX: 5, clientY: 5 });
    extC.setCanPick(true);
    const hit = extC.input.prepareHover(extC.camera, 'full', false);
    expect(extC.presentation.prepare(undefined, hit)).not.toBe(false);
    extC.presentation.commit();
    extC.input.commitHover();
    expect(extC.input.hoverPending).toBe(false);
    extC.controller.sync({ hover: 'n1' });
    expect(extC.input.hoverPending).toBe(true);
  } finally {
    extC.input.dispose();
  }

  // 4d. Silent decline on 'n1' -> pointerleave -> UNRELATED explicit sync({ hover: 'n2' }) stays settled
  const extD = mountExtended({ controlled: true });
  try {
    const p1 = extD.pt('n1');
    extD.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extD.dispatchPointer('pointerleave', { clientX: 0, clientY: 0 });
    expect(extD.input.hoverPending).toBe(false);
    extD.controller.sync({ hover: 'n2' });
    expect(extD.input.hoverPending).toBe(false);
  } finally {
    extD.input.dispose();
  }

  // 4e. Silent decline on 'n1' -> return to 'n0' -> unsettled move onto 'n2' -> explicit unrelated
  //     sync({ hover: 'n2' }) settles immediately (0 FPS) and clears proposalTarget so a later
  //     sidebar sync({ hover: 'n1' }) stays settled instead of waking a frame.
  const extE0 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p0 = extE0.pt('n0');
    const p1 = extE0.pt('n1');
    const p2 = extE0.pt('n2');
    extE0.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extE0.dispatchPointer('pointermove', { clientX: p0.x, clientY: p0.y });
    extE0.setCanPick(false);
    extE0.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    expect(extE0.input.hoverPending).toBe(true);
    extE0.controller.sync({ hover: 'n2' });
    expect(extE0.input.hoverPending).toBe(false);
    extE0.setCanPick(true);
    const hit = extE0.input.prepareHover(extE0.camera, 'full', false);
    expect(hit).toBeUndefined();
    extE0.input.commitHover();
    expect(extE0.input.hoverPending).toBe(false);
    extE0.controller.sync({ hover: 'n1' });
    expect(extE0.input.hoverPending).toBe(false);
  } finally {
    extE0.input.dispose();
  }

  // 4f. Declined null hover exit followed by pointerleave while view() is null must not re-propose
  //     null on the next frame when needsHover(null) is false.
  const extF0 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    extF0.dispatchPointer('pointerleave', { clientX: 0, clientY: 0 });
    expect(extF0.input.hoverPending).toBe(false);
    extF0.setView(null);
    extF0.dispatchPointer('pointerleave', { clientX: 0, clientY: 0 });
    expect(extF0.input.hoverPending).toBe(true);
    extF0.setView(extF0.camera);
    expect(extF0.input.prepareHover(extF0.camera, 'full', false)).toBeUndefined();
    extF0.input.commitHover();
    expect(extF0.input.hoverPending).toBe(false);
  } finally {
    extF0.input.dispose();
  }

  // 4g. Active stale frame-propose 'n1' at S1 + mid-draw move to 'n2' (S2) + host decline
  //     from 'n0' via sync({ hover: null }) must keep S2 unsettled so the next frame probes 'n2'.
  const extG0 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p1 = extG0.pt('n1');
    const p2 = extG0.pt('n2');
    extG0.setCanPick(false);
    extG0.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extG0.setCanPick(true);
    const hit1 = extG0.input.prepareHover(extG0.camera, 'full', false);
    expect(hit1 && hit1.kind === 'node' ? hit1.id : null).toBe('n1');
    // Mid-draw move to 'n2' advances hoverSample to S2 before frame-propose commits S1.
    extG0.setCanPick(false);
    extG0.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    extG0.setCanPick(true);
    expect(extG0.presentation.prepare(undefined, hit1)).not.toBe(false);
    extG0.presentation.commit();
    extG0.input.commitHover();
    extG0.controller.sync({ hover: null });
    expect(extG0.input.hoverPending).toBe(true);
    const hit2 = extG0.input.prepareHover(extG0.camera, 'full', false);
    expect(hit2 && hit2.kind === 'node' ? hit2.id : null).toBe('n2');
    extG0.input.discardHover();
  } finally {
    extG0.input.dispose();
  }

  // 4h. Intervening no-op ack sync({ hover: 'n0' }) on an active stale proposal (both
  //     frame-propose and live propose) must NOT alias it into a preserved historical proposal
  //     when a later decline sync({ hover: null }) arrives during an unsettled move to 'n2'.
  for (const mode of ['frame-propose', 'propose'] as const) {
    const extH0 = mountExtended({ controlled: true, initialHover: 'n0' });
    try {
      const p1 = extH0.pt('n1');
      const p2 = extH0.pt('n2');
      if (mode === 'frame-propose') {
        extH0.setCanPick(false);
        extH0.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
        extH0.setCanPick(true);
        const hit1 = extH0.input.prepareHover(extH0.camera, 'full', false);
        expect(hit1 && hit1.kind === 'node' ? hit1.id : null).toBe('n1');
        extH0.setCanPick(false);
        extH0.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
        extH0.setCanPick(true);
        expect(extH0.presentation.prepare(undefined, hit1)).not.toBe(false);
        extH0.presentation.commit();
        extH0.input.commitHover();
      } else {
        extH0.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
        extH0.setCanPick(false);
        extH0.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
        extH0.setCanPick(true);
      }
      // No-op ack mutates proposed back to 'n0' while proposalSample !== hoverSample.
      extH0.controller.sync({ hover: 'n0' });
      extH0.controller.sync({ hover: null });
      expect(extH0.input.hoverPending).toBe(true);
      const hit2 = extH0.input.prepareHover(extH0.camera, 'full', false);
      expect(hit2 && hit2.kind === 'node' ? hit2.id : null).toBe('n2');
      extH0.input.discardHover();
    } finally {
      extH0.input.dispose();
    }
  }

  // 4i. Stationary pointer (proposalSample === hoverSample) returning to hoveredId via camera pan
  //     or DOM/preview cover preserves proposalTarget across delayed sync({ hover: 'n1' }) and
  //     intervening no-op acks, while unrelated sync({ hover: 'n2' }) stays settled at 0 FPS.
  for (const withAck of [false, true] as const) {
    const extI0 = mountExtended({ controlled: true, initialHover: 'n0' });
    try {
      const p0 = extI0.pt('n0');
      const p1 = extI0.pt('n1');
      extI0.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
      // Pan 'n0' underneath the stationary pointer (hoverSample stays unchanged).
      extI0.camera.panBy(p1.x - p0.x, p1.y - p0.y);
      const hitBack = extI0.input.prepareHover(extI0.camera, 'full', false);
      expect(hitBack && hitBack.kind === 'node' ? hitBack.id : null).toBe('n0');
      expect(extI0.presentation.prepare(undefined, hitBack)).not.toBe(false);
      extI0.presentation.commit();
      extI0.input.commitHover();
      expect(extI0.input.hoverPending).toBe(false);
      if (withAck) {
        extI0.controller.sync({ hover: 'n0' });
      }
      // Delayed acceptance of stale 'n1' must un-settle and re-probe 'n0' on the next frame.
      extI0.controller.sync({ hover: 'n1' });
      expect(extI0.input.hoverPending).toBe(true);
      const hitProbe = extI0.input.prepareHover(extI0.camera, 'full', false);
      expect(hitProbe && hitProbe.kind === 'node' ? hitProbe.id : null).toBe('n0');
      expect(extI0.presentation.prepare(undefined, hitProbe)).not.toBe(false);
      extI0.presentation.commit();
      extI0.input.commitHover();
      expect(extI0.input.hoverPending).toBe(false);
    } finally {
      extI0.input.dispose();
    }
  }

  // Stationary pointer covered by a preview/overlay while initialHover === null:
  const extI1 = mountExtended({ controlled: true });
  try {
    const p1 = extI1.pt('n1');
    extI1.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extI1.setCovered(true);
    extI1.input.flush(true);
    expect(extI1.input.hoverPending).toBe(false);
    extI1.controller.sync({ hover: 'n1' });
    expect(extI1.input.hoverPending).toBe(true);
    expect(extI1.input.prepareHover(extI1.camera, 'full', false)).toBeNull();
    extI1.input.discardHover();
  } finally {
    extI1.input.dispose();
  }

  // Negative control: stationary return + unrelated sync({ hover: 'n2' }) stays settled at 0 FPS.
  const extI2 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p0 = extI2.pt('n0');
    const p1 = extI2.pt('n1');
    extI2.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extI2.camera.panBy(p1.x - p0.x, p1.y - p0.y);
    const hitBack = extI2.input.prepareHover(extI2.camera, 'full', false);
    expect(extI2.presentation.prepare(undefined, hitBack)).not.toBe(false);
    extI2.presentation.commit();
    extI2.input.commitHover();
    extI2.controller.sync({ hover: 'n2' });
    expect(extI2.input.hoverPending).toBe(false);
  } finally {
    extI2.input.dispose();
  }

  // syncProposal preservation branch: stale proposal 'n1' -> no-op ack sets proposed='n0' ->
  // frame probes 'n0' (!needsHover -> commitHover -> syncProposal sets proposalPreserved=true) ->
  // unsettled move onto 'n2' -> unrelated sync({ hover: 'n2' }) settles at 0 FPS.
  const extI3 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p0 = extI3.pt('n0');
    const p1 = extI3.pt('n1');
    const p2 = extI3.pt('n2');
    extI3.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extI3.setCanPick(false);
    extI3.dispatchPointer('pointermove', { clientX: p0.x, clientY: p0.y });
    extI3.controller.sync({ hover: 'n0' });
    extI3.setCanPick(true);
    expect(extI3.input.prepareHover(extI3.camera, 'full', false)).toBeUndefined();
    extI3.input.commitHover();
    extI3.setCanPick(false);
    extI3.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    expect(extI3.input.hoverPending).toBe(true);
    extI3.controller.sync({ hover: 'n2' });
    expect(extI3.input.hoverPending).toBe(false);
  } finally {
    extI3.input.dispose();
  }

  // 4j. Hidden LOD targets (displayedHover !== nextHover) must preserve sync/ack settlement
  //     semantics while clearing proposed to undefined.
  //     (A1) pointerleave + target collapses to hidden + delayed sync({ hover: 'n1' }) must
  //          un-settle, invalidate a follow-up frame, and probe null.
  //     (A2) stationary background return + target collapses to hidden + delayed sync({ hover: 'n1' })
  //          must invalidate a follow-up frame and probe null.
  //     (A3) negative control: pointerleave + unrelated hidden sync({ hover: 'n2' }) stays settled at 0 FPS.
  //     (B) hidden hoveredId='n0' + active proposal 'n1' + unsettled move to 'n2' + hidden no-op
  //         ack sync({ hover: 'n0' }) + decline sync({ hover: null }) must keep 'n2' unsettled.
  const hiddenView = (visibleIds: readonly string[]) => ({
    slots: visibleIds.map((id) => 0 * id.length),
    unsupported: false,
    visible: (id: string) => visibleIds.includes(id),
    parent: () => -1,
  });

  // (A1) pointerleave + collapse + delayed sync({ hover: 'n1' })
  const extJ1 = mountExtended({ controlled: true });
  try {
    const p1 = extJ1.pt('n1');
    extJ1.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extJ1.dispatchPointer('pointerleave', { clientX: 0, clientY: 0 });
    expect(extJ1.presentation.prepare(hiddenView(['root']))).not.toBe(false);
    extJ1.presentation.commit();
    extJ1.input.commitHover();
    extJ1.resetInvalidations();
    extJ1.controller.sync({ hover: 'n1' });
    expect(extJ1.invalidations()).toBe(1);
    expect(extJ1.input.hoverPending).toBe(true);
    expect(extJ1.input.prepareHover(extJ1.camera, 'full', false)).toBeNull();
    extJ1.input.discardHover();
  } finally {
    extJ1.input.dispose();
  }

  // (A2) stationary background + collapse + delayed sync({ hover: 'n1' })
  const extJ2 = mountExtended({ controlled: true });
  try {
    const p1 = extJ2.pt('n1');
    extJ2.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extJ2.camera.panBy(250, 250);
    const hitAway = extJ2.input.prepareHover(extJ2.camera, 'full', false);
    expect(hitAway && hitAway.kind).toBe('background');
    expect(extJ2.presentation.prepare(hiddenView(['root']), hitAway)).not.toBe(false);
    extJ2.presentation.commit();
    extJ2.input.commitHover();
    extJ2.resetInvalidations();
    extJ2.controller.sync({ hover: 'n1' });
    expect(extJ2.invalidations()).toBe(1);
    expect(extJ2.input.hoverPending).toBe(true);
    const hitBg = extJ2.input.prepareHover(extJ2.camera, 'full', false);
    expect(hitBg && hitBg.kind).toBe('background');
    extJ2.input.discardHover();
  } finally {
    extJ2.input.dispose();
  }

  // (A3) negative control: pointerleave + unrelated hidden sync({ hover: 'n2' }) stays 0 FPS
  const extJ3 = mountExtended({ controlled: true });
  try {
    const p1 = extJ3.pt('n1');
    extJ3.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extJ3.dispatchPointer('pointerleave', { clientX: 0, clientY: 0 });
    expect(extJ3.presentation.prepare(hiddenView(['root']))).not.toBe(false);
    extJ3.presentation.commit();
    extJ3.input.commitHover();
    extJ3.resetInvalidations();
    extJ3.controller.sync({ hover: 'n2' });
    expect(extJ3.invalidations()).toBe(0);
    expect(extJ3.input.hoverPending).toBe(false);
  } finally {
    extJ3.input.dispose();
  }

  // (B) hidden hoveredId='n0' no-op ack must not clear active stale proposal 'n1'
  const extJ4 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p1 = extJ4.pt('n1');
    const p2 = extJ4.pt('n2');
    expect(extJ4.presentation.prepare(hiddenView(['root', 'n1', 'n2']))).not.toBe(false);
    extJ4.presentation.commit();
    extJ4.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extJ4.setCanPick(false);
    extJ4.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    // Intervening hidden no-op ack for 'n0' (displayedHover=null !== 'n0'):
    extJ4.controller.sync({ hover: 'n0' });
    extJ4.controller.sync({ hover: null });
    extJ4.setCanPick(true);
    expect(extJ4.input.hoverPending).toBe(true);
    const hit2 = extJ4.input.prepareHover(extJ4.camera, 'full', false);
    expect(hit2 && hit2.kind === 'node' ? hit2.id : null).toBe('n2');
    extJ4.input.discardHover();
  } finally {
    extJ4.input.dispose();
  }

  // (C) Clearing proposed to undefined when hidden=true (input.ts:727):
  //     (C1) settled hidden sync({ hover: 'n1' }) with pointerKnown=true keeps input.hoverPending=true
  //          and allows prepareHover to verify 'n1' once visibility returns (fails if proposed='n1').
  const extJ5 = mountExtended({ controlled: true });
  try {
    const p1 = extJ5.pt('n1');
    extJ5.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    expect(extJ5.presentation.prepare(hiddenView(['root']))).not.toBe(false);
    extJ5.presentation.commit();
    extJ5.controller.sync({ hover: 'n1' });
    expect(extJ5.input.hoverPending).toBe(true);
    // Restore visibility without moving pointer: prepareHover must return 'n1' so displayedHover restores.
    expect(extJ5.presentation.prepare(undefined)).not.toBe(false);
    extJ5.presentation.commit();
    const hit1 = extJ5.input.prepareHover(extJ5.camera, 'full', false);
    expect(hit1 && hit1.kind === 'node' ? hit1.id : null).toBe('n1');
    extJ5.input.discardHover();
  } finally {
    extJ5.input.dispose();
  }

  //     (C2) hidden no-op ack sync({ hover: 'n0' }) during an unsettled move onto 'n0' clears
  //          proposed to undefined so restoring visibility lets prepareHover verify 'n0'.
  const extJ6 = mountExtended({ controlled: true, initialHover: 'n0' });
  try {
    const p0 = extJ6.pt('n0');
    const p1 = extJ6.pt('n1');
    expect(extJ6.presentation.prepare(hiddenView(['root', 'n1']))).not.toBe(false);
    extJ6.presentation.commit();
    extJ6.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extJ6.setCanPick(false);
    extJ6.dispatchPointer('pointermove', { clientX: p0.x, clientY: p0.y });
    // Hidden no-op ack for 'n0' (displayedHover=null !== 'n0'): must clear proposed to undefined.
    extJ6.controller.sync({ hover: 'n0' });
    extJ6.setCanPick(true);
    expect(extJ6.presentation.prepare(undefined)).not.toBe(false);
    extJ6.presentation.commit();
    const hit0 = extJ6.input.prepareHover(extJ6.camera, 'full', false);
    expect(hit0 && hit0.kind === 'node' ? hit0.id : null).toBe('n0');
    extJ6.input.discardHover();
  } finally {
    extJ6.input.dispose();
  }

  // 5. Controlled sync matching proposalTarget inside onPreview(OUTSIDE) (report),
  //    onPreview(null) (detach), and onPreview(final: 'cancelled') (detach) during an unsettled
  //    hover sample (proposalSample !== hoverSample && settledHoverSample !== hoverSample)
  //    must settle via previewSample === hoverSample on all three sites independently.
  let syncOnInitialPreview = false;
  let syncOnNullPreview = false;
  let syncOnFinalPreview = false;
  let armedCase: 'outside' | 'null' | 'final' = 'outside';
  const extE = mountExtended({
    controlled: true,
    onPreview(preview) {
      if (armedCase === 'outside' && preview?.reason === 'outside' && !syncOnInitialPreview) {
        syncOnInitialPreview = true;
        extE.controller.sync({ hover: 'n1' });
      } else if (armedCase === 'null' && preview === null && !syncOnNullPreview) {
        syncOnNullPreview = true;
        extE.controller.sync({ hover: 'n1' });
      } else if (armedCase === 'final' && preview?.reason === 'cancelled' && !syncOnFinalPreview) {
        syncOnFinalPreview = true;
        extE.controller.sync({ hover: 'n1' });
      }
    },
  });
  try {
    const p1 = extE.pt('n1');
    const p2 = extE.pt('n2');
    // (a) report(s) onPreview(OUTSIDE) via begin() with unsettled sample gap
    armedCase = 'outside';
    extE.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extE.setCanPick(false);
    extE.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    expect(extE.input.hoverPending).toBe(true);
    extE.setCanPick(true);
    expect(extE.editor.begin('n0')).toEqual({ ok: true });
    expect(syncOnInitialPreview).toBe(true);
    expect(extE.input.hoverPending).toBe(false);

    // (b) detach() onPreview(null) via cancel() with unsettled sample gap
    armedCase = 'null';
    extE.controller.sync({ hover: null });
    extE.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extE.setCanPick(false);
    extE.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    expect(extE.input.hoverPending).toBe(true);
    extE.setCanPick(true);
    expect(extE.editor.cancel()).toBe(true);
    expect(syncOnNullPreview).toBe(true);
    expect(extE.input.hoverPending).toBe(false);

    // (c) detach('cancelled') onPreview(final) via cancel() with unsettled sample gap
    armedCase = 'final';
    extE.controller.sync({ hover: null });
    expect(extE.editor.begin('n0')).toEqual({ ok: true });
    extE.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    extE.setCanPick(false);
    extE.dispatchPointer('pointermove', { clientX: p2.x, clientY: p2.y });
    expect(extE.input.hoverPending).toBe(true);
    extE.setCanPick(true);
    expect(extE.editor.cancel()).toBe(true);
    expect(syncOnFinalPreview).toBe(true);
    expect(extE.input.hoverPending).toBe(false);
  } finally {
    extE.input.dispose();
  }

  // 6. Rejected pointerup (defaultPrevented or pathHasControl) during active choice clears
  //    hover even when onPreview performs a no-op controlled sync or throws.
  for (const mode of ['prevented-noop', 'control-throw'] as const) {
    let previewRan = false;
    const extF = mountExtended({
      controlled: mode === 'prevented-noop',
      initialHover: 'n0',
      onPreview(preview) {
        if (preview === null && !previewRan) {
          previewRan = true;
          if (mode === 'prevented-noop') {
            extF.controller.sync({ hover: extF.controller.hoveredId });
          } else {
            throw new Error('preview boom');
          }
        }
      },
    });
    try {
      const p0 = extF.pt('n0');
      const p1 = extF.pt('n1');
      extF.dispatchPointer('pointermove', { clientX: p0.x, clientY: p0.y });
      expect(extF.controller.hoveredId).toBe('n0');
      expect(extF.editor.begin('n0')).toEqual({ ok: true });
      extF.dispatchPointer('pointerdown', { clientX: p1.x, clientY: p1.y, buttons: 1 });
      const runUp = () =>
        extF.dispatchPointer(
          'pointerup',
          { clientX: p1.x, clientY: p1.y, buttons: 0 },
          mode === 'prevented-noop',
          mode === 'control-throw' ? [extF.control, extF.surface] : [extF.surface],
        );
      if (mode === 'control-throw') {
        expect(runUp).toThrow('preview boom');
        expect(extF.controller.hoveredId).toBeNull();
        expect(extF.input.hoverPending).toBe(false);
      } else {
        runUp();
        // clearPointer() ran before interrupt(), so no-op controlled sync leaves hoverPending
        // armed and the next frame probes null instead of stranding 'n0' at 0 FPS.
        expect(extF.input.hoverPending).toBe(true);
        const nextHit = extF.input.prepareHover(extF.camera, 'full', false);
        expect(nextHit).toBeNull();
      }
      expect(previewRan).toBe(true);
    } finally {
      extF.input.dispose();
    }
  }

  // 7. Nested input.commit() inside tap drain() preserves outer draining = true so flushing
  //    inside onSelectionChange cannot re-enter drain() ahead of the outer loop.
  let committedInsideTap = false;
  const selections: string[][] = [];
  const extG = mountExtended({
    controlled: false,
    onSelect(ids) {
      selections.push([...ids]);
      if (!committedInsideTap && ids[0] === 'n0') {
        committedInsideTap = true;
        extG.input.commit();
        extG.input.flush();
        expect(selections).toHaveLength(1);
      }
    },
  });
  try {
    const p0 = extG.pt('n0');
    const p1 = extG.pt('n1');
    extG.dispatchPointer('pointerdown', { clientX: p0.x, clientY: p0.y, buttons: 1 });
    extG.setCanPick(false);
    extG.dispatchPointer('pointerup', { clientX: p0.x, clientY: p0.y, buttons: 0 });
    extG.setCanPick(true);
    extG.dispatchPointer('pointerdown', { clientX: p1.x, clientY: p1.y, buttons: 1 });
    extG.setCanPick(false);
    extG.dispatchPointer('pointerup', { clientX: p1.x, clientY: p1.y, buttons: 0 });
    extG.setCanPick(true);
    extG.input.flush();
    expect(committedInsideTap).toBe(true);
    expect(selections).toEqual([['n0'], ['n1']]);
  } finally {
    extG.input.dispose();
  }

  // 8a. exitHover must not publish null hover when onPreview(OUTSIDE) drops the presented view
  //     and calls input.reset() (which increments generation and hover.revision equally).
  let dropOnOutside = false;
  let outsideDroppedView = false;
  const hoverEventsH: (string | null)[] = [];
  const extH = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsH.push(id);
    },
    onPreview(preview) {
      if (dropOnOutside && preview?.reason === 'outside') {
        dropOnOutside = false;
        outsideDroppedView = true;
        extH.setView(null);
        extH.input.reset();
      }
    },
  });
  try {
    const p1 = extH.pt('n1');
    expect(extH.editor.begin('n0')).toEqual({ ok: true });
    extH.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    hoverEventsH.length = 0;
    dropOnOutside = true;
    extH.dispatchPointer('pointerleave', { clientX: -10, clientY: -10 });
    expect(outsideDroppedView).toBe(true);
    expect(hoverEventsH).toEqual([]);
    expect(extH.input.hoverPending).toBe(true);
  } finally {
    extH.input.dispose();
  }

  // 8b. refreshHover must not treat a silent options.view() -> null loss during
  //     surface.getBoundingClientRect() as a pointer exit.
  let rectDroppedView = false;
  const hoverEventsI: (string | null)[] = [];
  const extI = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsI.push(id);
    },
  });
  try {
    const p1 = extI.pt('n1');
    const origRect = extI.surface.getBoundingClientRect.bind(extI.surface);
    extI.surface.getBoundingClientRect = () => {
      if (!rectDroppedView) {
        rectDroppedView = true;
        extI.setView(null);
      }
      return origRect();
    };
    extI.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    expect(rectDroppedView).toBe(true);
    expect(hoverEventsI).toEqual([]);
  } finally {
    extI.input.dispose();
  }

  // 8c. exitHover must check sample === hoverSample so a reentrant input.remember() from a
  //     primary pointerdown inside onPreview(OUTSIDE) that cancels during choice preview is not
  //     overwritten and settled as null.
  let armExitReentry = false;
  let cancelChoiceJ = false;
  let reenteredInExit = false;
  let cancelledChoiceJ = false;
  const hoverEventsJ: (string | null)[] = [];
  const extJ = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsJ.push(id);
    },
    onPreview(preview) {
      if (armExitReentry && preview?.reason === 'outside') {
        armExitReentry = false;
        reenteredInExit = true;
        cancelChoiceJ = true;
        const p2 = extJ.pt('n2');
        extJ.dispatchPointer('pointerdown', {
          pointerId: 2,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
      } else if (cancelChoiceJ && preview?.reason === 'denied') {
        cancelChoiceJ = false;
        cancelledChoiceJ = true;
        extJ.editor.cancel();
      }
    },
  });
  try {
    const p1 = extJ.pt('n1');
    expect(extJ.editor.begin('n0')).toEqual({ ok: true });
    extJ.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    hoverEventsJ.length = 0;
    armExitReentry = true;
    extJ.dispatchPointer('pointerleave', { clientX: -10, clientY: -10 });
    expect(reenteredInExit).toBe(true);
    expect(cancelledChoiceJ).toBe(true);
    expect(hoverEventsJ).toEqual([]);
    expect(extJ.input.hoverPending).toBe(true);
    const hitJ = extJ.input.prepareHover(extJ.camera, 'full', false);
    expect(hitJ && hitJ.kind === 'node' ? hitJ.id : null).toBe('n2');
    extJ.input.discardHover();
  } finally {
    extJ.input.dispose();
  }

  // 8d. navigation blur -> clearIfCurrent must check hoverSample so a reentrant input.remember()
  //     after re-arming during cancellation preview is not wiped by the outer clearHover().
  let armBlurReentry = false;
  let cancelChoiceK = false;
  let reenteredInBlur = false;
  let cancelledChoiceK = false;
  const hoverEventsK: (string | null)[] = [];
  const extK = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsK.push(id);
    },
    onPreview(preview) {
      if (armBlurReentry && preview?.reason === 'cancelled') {
        armBlurReentry = false;
        reenteredInBlur = true;
        expect(extK.editor.begin('n0')).toEqual({ ok: true });
        cancelChoiceK = true;
        const p2 = extK.pt('n2');
        extK.dispatchPointer('pointerdown', {
          pointerId: 2,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
      } else if (cancelChoiceK && preview?.reason === 'denied') {
        cancelChoiceK = false;
        cancelledChoiceK = true;
        extK.editor.cancel();
      }
    },
  });
  try {
    const p1 = extK.pt('n1');
    expect(extK.editor.begin('n0')).toEqual({ ok: true });
    extK.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    hoverEventsK.length = 0;
    armBlurReentry = true;
    extK.surface.dispatchEvent(new Event('blur'));
    expect(reenteredInBlur).toBe(true);
    expect(cancelledChoiceK).toBe(true);
    expect(hoverEventsK).toEqual([]);
    expect(extK.input.hoverPending).toBe(true);
    const hitK = extK.input.prepareHover(extK.camera, 'full', false);
    expect(hitK && hitK.kind === 'node' ? hitK.id : null).toBe('n2');
    extK.input.discardHover();
  } finally {
    extK.input.dispose();
  }

  // 8e. navigation up() with index < 0 after interruptStart must guard reportHover(event)
  //     with currentHover(intent, sample) so a reentrant remember() at p2 inside cancelled preview
  //     is not overwritten by the stale outer p1 event.
  let nestedUpFired = false;
  let rearmedOnCancelL = false;
  let cancelledChoiceL = false;
  const hoverEventsL: (string | null)[] = [];
  const extL = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsL.push(id);
    },
    onPreview(preview) {
      if (!nestedUpFired && preview?.reason === 'denied') {
        nestedUpFired = true;
        const p1 = extL.pt('n1');
        extL.dispatchPointer('pointerup', {
          pointerId: 1,
          clientX: p1.x,
          clientY: p1.y,
          buttons: 0,
        });
      } else if (nestedUpFired && !rearmedOnCancelL && preview?.reason === 'cancelled') {
        rearmedOnCancelL = true;
        expect(extL.editor.begin('n0')).toEqual({ ok: true });
        const p2 = extL.pt('n2');
        extL.dispatchPointer('pointerdown', {
          pointerId: 2,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
      } else if (rearmedOnCancelL && !cancelledChoiceL && preview?.reason === 'denied') {
        cancelledChoiceL = true;
        extL.editor.cancel();
      }
    },
  });
  try {
    const p1 = extL.pt('n1');
    expect(extL.editor.begin('n0')).toEqual({ ok: true });
    hoverEventsL.length = 0;
    extL.dispatchPointer('pointerdown', {
      pointerId: 1,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    expect(nestedUpFired).toBe(true);
    expect(rearmedOnCancelL).toBe(true);
    expect(cancelledChoiceL).toBe(true);
    expect(hoverEventsL).toEqual([]);
    const hitL = extL.input.prepareHover(extL.camera, 'full', false);
    expect(hitL && hitL.kind === 'node' ? hitL.id : null).toBe('n2');
    extL.input.discardHover();
  } finally {
    extL.input.dispose();
  }

  // 8e-move. navigation move() with index < 0 after interruptStart must also guard reportHover
  //          with currentHover(intent, sample) so reentrant remember(p2) is preserved.
  let nestedMoveFired = false;
  let rearmedOnCancelL2 = false;
  let cancelledChoiceL2 = false;
  const hoverEventsL2: (string | null)[] = [];
  const extL2 = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsL2.push(id);
    },
    onPreview(preview) {
      if (!nestedMoveFired && preview?.reason === 'denied') {
        nestedMoveFired = true;
        const p1 = extL2.pt('n1');
        extL2.dispatchPointer('pointermove', {
          pointerId: 1,
          clientX: p1.x,
          clientY: p1.y,
          buttons: 0,
        });
      } else if (nestedMoveFired && !rearmedOnCancelL2 && preview?.reason === 'cancelled') {
        rearmedOnCancelL2 = true;
        expect(extL2.editor.begin('n0')).toEqual({ ok: true });
        const p2 = extL2.pt('n2');
        extL2.dispatchPointer('pointerdown', {
          pointerId: 2,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
      } else if (rearmedOnCancelL2 && !cancelledChoiceL2 && preview?.reason === 'denied') {
        cancelledChoiceL2 = true;
        extL2.editor.cancel();
      }
    },
  });
  try {
    const p1 = extL2.pt('n1');
    expect(extL2.editor.begin('n0')).toEqual({ ok: true });
    hoverEventsL2.length = 0;
    extL2.dispatchPointer('pointerdown', {
      pointerId: 1,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    expect(nestedMoveFired).toBe(true);
    expect(rearmedOnCancelL2).toBe(true);
    expect(cancelledChoiceL2).toBe(true);
    expect(hoverEventsL2).toEqual([]);
    const hitL2 = extL2.input.prepareHover(extL2.camera, 'full', false);
    expect(hitL2 && hitL2.kind === 'node' ? hitL2.id : null).toBe('n2');
    extL2.input.discardHover();
  } finally {
    extL2.input.dispose();
  }

  // 8f. navigation up() currentHover(intent, sample) after contact.action.release() and
  //     pointer.tap() must preserve a reentrant remember(p2) instead of overwriting with p1,
  //     and must still refresh hover on a non-reentrant release() via releasedSample.
  let releasePendingM = false;
  let rearmedOnReleaseM = false;
  let cancelledChoiceM = false;
  let tapReenteredM = false;
  let cancelledTapChoiceM = false;
  const hoverEventsM: (string | null)[] = [];
  const extM = mountExtended({
    controlled: true,
    initialHover: 'n2',
    onHover(id) {
      hoverEventsM.push(id);
    },
    onPreview(preview) {
      if (rearmedOnReleaseM && !cancelledChoiceM && preview?.reason === 'denied') {
        cancelledChoiceM = true;
        extM.editor.cancel();
      } else if (releasePendingM && !rearmedOnReleaseM && preview === null) {
        rearmedOnReleaseM = true;
        expect(extM.editor.begin('n0')).toEqual({ ok: true });
        const p2 = extM.pt('n2');
        extM.dispatchPointer('pointerdown', {
          pointerId: 3,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
      } else if (tapReenteredM && !cancelledTapChoiceM && preview?.reason === 'denied') {
        cancelledTapChoiceM = true;
        extM.editor.cancel();
      }
    },
    onSelect() {
      if (!tapReenteredM) {
        tapReenteredM = true;
        expect(extM.editor.begin('n0')).toEqual({ ok: true });
        const p2 = extM.pt('n2');
        extM.dispatchPointer('pointerdown', {
          pointerId: 4,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
      }
    },
  });
  try {
    const p1 = extM.pt('n1');
    // Part 1a: real contact.action.release() (no shiftKey) on occupied choice at p1 whose
    // onPreview(null) re-arms and remembers p2; reportHover(p1) must be suppressed.
    expect(extM.editor.begin('n0')).toEqual({ ok: true });
    extM.dispatchPointer('pointerdown', {
      pointerId: 1,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    hoverEventsM.length = 0;
    releasePendingM = true;
    extM.dispatchPointer('pointerup', {
      pointerId: 1,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 0,
    });
    releasePendingM = false;
    expect(rearmedOnReleaseM).toBe(true);
    expect(cancelledChoiceM).toBe(true);
    expect(hoverEventsM).toEqual([]);
    const hitM1 = extM.input.prepareHover(extM.camera, 'full', false);
    expect(hitM1 && hitM1.kind === 'node' ? hitM1.id : null).toBe('n2');
    extM.input.discardHover();

    // Part 1b: non-reentrant contact.action.release() (no shiftKey) moving from p2 to occupied p1
    // must keep currentHover(intent, releasedSample) true so hover refreshes from 'n2' to 'n1'.
    const p2 = extM.pt('n2');
    expect(extM.editor.begin('n0')).toEqual({ ok: true });
    extM.dispatchPointer('pointerdown', {
      pointerId: 6,
      clientX: p2.x,
      clientY: p2.y,
      buttons: 1,
    });
    hoverEventsM.length = 0;
    extM.dispatchPointer('pointerup', {
      pointerId: 6,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 0,
    });
    expect(hoverEventsM).toEqual(['n1']);

    // Part 2: normal tap at p1 whose onSelectionChange re-arms + remembers p2 + cancels.
    hoverEventsM.length = 0;
    extM.dispatchPointer('pointerdown', {
      pointerId: 2,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    extM.dispatchPointer('pointerup', {
      pointerId: 2,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 0,
    });
    expect(tapReenteredM).toBe(true);
    expect(cancelledTapChoiceM).toBe(true);
    expect(hoverEventsM).toEqual([]);
    const hitM2 = extM.input.prepareHover(extM.camera, 'full', false);
    expect(hitM2 && hitM2.kind === 'node' ? hitM2.id : null).toBe('n2');
    extM.input.discardHover();
  } finally {
    extM.input.dispose();
  }

  // 8g. prepareHover() must check preparedHoverSample === hoverSample across getBoundingClientRect()
  //     (both inside and outside allowsPoint) so a reentrant remember() invalidates the stale hit.
  let triggerRectHookN = false;
  let shiftRectOutN = false;
  let rectRememberedN = false;
  let cancelledChoiceN = false;
  const extN = mountExtended({
    controlled: true,
    onPreview(preview) {
      if (rectRememberedN && !cancelledChoiceN && preview?.reason === 'denied') {
        cancelledChoiceN = true;
        extN.editor.cancel();
      }
    },
  });
  try {
    const p1 = extN.pt('n1');
    const p2 = extN.pt('n2');
    const origRect = extN.surface.getBoundingClientRect.bind(extN.surface);
    extN.surface.getBoundingClientRect = () => {
      if (triggerRectHookN && !rectRememberedN) {
        rectRememberedN = true;
        expect(extN.editor.begin('n0')).toEqual({ ok: true });
        extN.dispatchPointer('pointerdown', {
          pointerId: 5,
          clientX: p2.x,
          clientY: p2.y,
          buttons: 1,
        });
        if (shiftRectOutN) {
          const base = origRect();
          return {
            ...base,
            left: base.left + 10_000,
            right: base.right + 10_000,
            top: base.top + 10_000,
            bottom: base.bottom + 10_000,
            x: base.x + 10_000,
            y: base.y + 10_000,
            width: base.width,
            height: base.height,
            toJSON: () => ({}),
          };
        }
      }
      return origRect();
    };
    extN.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    triggerRectHookN = true;
    const hitN = extN.input.prepareHover(extN.camera, 'full', true);
    triggerRectHookN = false;
    expect(rectRememberedN).toBe(true);
    expect(cancelledChoiceN).toBe(true);
    expect(hitN).toBeUndefined();
    extN.input.discardHover();

    // Outside allowsPoint (!allowsPoint branch): reentrant remember() inside getBoundingClientRect
    // must still return undefined rather than null.
    rectRememberedN = false;
    cancelledChoiceN = false;
    extN.dispatchPointer('pointermove', { clientX: p1.x, clientY: p1.y });
    shiftRectOutN = true;
    triggerRectHookN = true;
    const hitNOut = extN.input.prepareHover(extN.camera, 'full', true);
    triggerRectHookN = false;
    shiftRectOutN = false;
    expect(rectRememberedN).toBe(true);
    expect(cancelledChoiceN).toBe(true);
    expect(hitNOut).toBeUndefined();
    extN.input.discardHover();
  } finally {
    extN.input.dispose();
  }

  // 8h. input.reset(true) inside blur -> onPreview(cancelled) must advance hoverSample so the
  //     outer navigation clearIfCurrent() does not undo clearPointer or emit a stale clearHover().
  let resetFiredP = false;
  const hoverEventsP: (string | null)[] = [];
  const extP = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsP.push(id);
    },
    onPreview(preview) {
      if (!resetFiredP && preview?.reason === 'cancelled') {
        resetFiredP = true;
        extP.input.reset(true);
      }
    },
  });
  try {
    const p1 = extP.pt('n1');
    expect(extP.editor.begin('n0')).toEqual({ ok: true });
    extP.dispatchPointer('pointerdown', {
      pointerId: 7,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    hoverEventsP.length = 0;
    extP.surface.dispatchEvent(new Event('blur'));
    expect(resetFiredP).toBe(true);
    expect(extP.input.hoverPending).toBe(false);
    expect(hoverEventsP).toEqual([]);
  } finally {
    extP.input.dispose();
  }

  // 8i. Reentrant dispose() inside blur -> onPreview(cancelled) (with sync preserving hoverToken)
  //     and inside pointercancel releasePointerCapture must not emit post-dispose clearHover().
  let disposedInBlurQ = false;
  let hoverRevAfterDisposeQ = -1;
  const hoverEventsQ: (string | null)[] = [];
  const extQ = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsQ.push(id);
    },
    onPreview(preview) {
      if (!disposedInBlurQ && preview?.reason === 'cancelled') {
        disposedInBlurQ = true;
        extQ.controller.sync({ hover: 'n1' });
        extQ.input.dispose();
        hoverRevAfterDisposeQ = getNativeInput(extQ.controller).hover.revision;
      }
    },
  });
  try {
    const p1 = extQ.pt('n1');
    expect(extQ.editor.begin('n0')).toEqual({ ok: true });
    extQ.dispatchPointer('pointerdown', {
      pointerId: 8,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    hoverEventsQ.length = 0;
    extQ.surface.dispatchEvent(new Event('blur'));
    expect(disposedInBlurQ).toBe(true);
    expect(hoverEventsQ).toEqual([]);
    expect(getNativeInput(extQ.controller).hover.revision).toBe(hoverRevAfterDisposeQ);
  } finally {
    extQ.input.dispose();
  }

  // Action-bearing pointercancel: dispose() inside releasePointerCapture must skip clearPointer()
  // so hover.pending and hoverPending stay false post-dispose.
  let disposedInReleaseR1 = false;
  const hoverEventsR1: (string | null)[] = [];
  const extR1 = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsR1.push(id);
    },
  });
  try {
    const p1 = extR1.pt('n1');
    extR1.dispatchPointer('pointerdown', {
      pointerId: 9,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    expect(getNativeInput(extR1.controller).hover.pending).toBe(false);
    expect(extR1.input.hoverPending).toBe(false);
    const origRelease = extR1.surface.releasePointerCapture.bind(extR1.surface);
    extR1.surface.hasPointerCapture = () => true;
    extR1.surface.releasePointerCapture = () => {
      if (!disposedInReleaseR1) {
        disposedInReleaseR1 = true;
        extR1.input.dispose();
      }
      origRelease();
    };
    hoverEventsR1.length = 0;
    extR1.dispatchPointer('pointercancel', {
      pointerId: 9,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 0,
    });
    expect(disposedInReleaseR1).toBe(true);
    expect(hoverEventsR1).toEqual([]);
    expect(getNativeInput(extR1.controller).hover.pending).toBe(false);
    expect(extR1.input.hoverPending).toBe(false);
  } finally {
    extR1.input.dispose();
  }

  // Non-action pointercancel (background press): dispose() inside releasePointerCapture must skip
  // clearHover() so hover.revision stays unchanged post-dispose.
  let disposedInReleaseR2 = false;
  let hoverRevAfterDisposeR2 = -1;
  const hoverEventsR2: (string | null)[] = [];
  const extR2 = mountExtended({
    controlled: true,
    initialHover: 'n1',
    onHover(id) {
      hoverEventsR2.push(id);
    },
  });
  try {
    extR2.dispatchPointer('pointerdown', {
      pointerId: 10,
      clientX: 2,
      clientY: 2,
      buttons: 1,
    });
    const origRelease = extR2.surface.releasePointerCapture.bind(extR2.surface);
    extR2.surface.hasPointerCapture = () => true;
    extR2.surface.releasePointerCapture = () => {
      if (!disposedInReleaseR2) {
        disposedInReleaseR2 = true;
        extR2.input.dispose();
        hoverRevAfterDisposeR2 = getNativeInput(extR2.controller).hover.revision;
      }
      origRelease();
    };
    hoverEventsR2.length = 0;
    extR2.dispatchPointer('pointercancel', {
      pointerId: 10,
      clientX: 2,
      clientY: 2,
      buttons: 0,
    });
    expect(disposedInReleaseR2).toBe(true);
    expect(hoverEventsR2).toEqual([]);
    expect(getNativeInput(extR2.controller).hover.revision).toBe(hoverRevAfterDisposeR2);
  } finally {
    extR2.input.dispose();
  }

  // pointerup pan: dispose() inside releasePointerCapture must skip post-dispose camera.panBy().
  let disposedInUpPan = false;
  const extR3a = mountExtended({ controlled: true });
  try {
    extR3a.dispatchPointer('pointerdown', {
      pointerId: 11,
      clientX: 10,
      clientY: 10,
      buttons: 1,
    });
    extR3a.dispatchPointer('pointermove', {
      pointerId: 11,
      clientX: 40,
      clientY: 40,
      buttons: 1,
    });
    const beforeCenterU = extR3a.camera.centerU;
    const beforeCenterV = extR3a.camera.centerV;
    const origRelease = extR3a.surface.releasePointerCapture.bind(extR3a.surface);
    extR3a.surface.hasPointerCapture = () => true;
    extR3a.surface.releasePointerCapture = () => {
      if (!disposedInUpPan) {
        disposedInUpPan = true;
        extR3a.input.dispose();
      }
      origRelease();
    };
    extR3a.dispatchPointer('pointerup', {
      pointerId: 11,
      clientX: 60,
      clientY: 60,
      buttons: 0,
    });
    expect(disposedInUpPan).toBe(true);
    expect(extR3a.camera.centerU).toBe(beforeCenterU);
    expect(extR3a.camera.centerV).toBe(beforeCenterV);
  } finally {
    extR3a.input.dispose();
  }

  // pointerup tap: dispose() inside releasePointerCapture must skip post-dispose tap enqueue.
  let disposedInUpTap = false;
  const selectedInUpTap: (readonly string[])[] = [];
  const extR3b = mountExtended({
    controlled: false,
    onSelect(ids) {
      selectedInUpTap.push(ids);
    },
  });
  try {
    const p1 = extR3b.pt('n1');
    extR3b.dispatchPointer('pointerdown', {
      pointerId: 12,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 1,
    });
    const origRelease = extR3b.surface.releasePointerCapture.bind(extR3b.surface);
    extR3b.surface.hasPointerCapture = () => true;
    extR3b.surface.releasePointerCapture = () => {
      if (!disposedInUpTap) {
        disposedInUpTap = true;
        extR3b.input.dispose();
      }
      origRelease();
    };
    extR3b.dispatchPointer('pointerup', {
      pointerId: 12,
      clientX: p1.x,
      clientY: p1.y,
      buttons: 0,
    });
    expect(disposedInUpTap).toBe(true);
    expect(selectedInUpTap).toEqual([]);
    expect(extR3b.input.trackingPress).toBe(false);
  } finally {
    extR3b.input.dispose();
  }
});

it('clamps exposedPixel to backing framebuffer bounds and probes clipped iso corners inside thin spans', () => {
  const previews = createPreviews({
    setChunk() {},
  } as unknown as Parameters<typeof createPreviews>[0]);
  const cam = createViewportCamera({ mode: 'isometric', widthCss: 800, heightCss: 600 });
  previews.collect(
    {
      camera: cam,
      widthPx: 880,
      heightPx: 660,
      background: [0, 0, 0, 1],
      chunks: [],
    } as unknown as Parameters<typeof previews.collect>[0],
    'dark',
    false,
  );
  const out = { x: 0, y: 0, marginX: 0, marginY: 0 };
  // Float64 upper boundary where x < widthCss yet x * (880 / 800) === 880 (out of framebuffer).
  expect(previews.exposedPixel(799.9999999999999, 10, true, out)).toBeNull();
  expect(previews.exposedPixel(799.5, 10, true, out)).not.toBeNull();
  expect(out.x).toBeLessThan(800);

  // Non-square [3, 1] coarse prism box separates topX and bottomX by k * (3 - 1) = 10 CSS px:
  // bottom-edge clip (topX=99.8, top=99.7) puts bottomX=109.8 outside [99.2, 100], so ONLY
  // column(topX) can pass; symmetric top-edge clip (bottomX=99.8, bottom=0.3) puts topX=89.8
  // outside [99.2, 100], so ONLY column(bottomX) can pass.
  const layout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root', footprint: [3, 1] }],
    landmarks: [],
    edges: [],
  });
  const scene = prepareScene(packScene(layout), world, 'thin-span');
  const rank = scene.targets.slots.get('n0')! - scene.targets.containerCount;
  const chunk = scene.snapshot.chunks[scene.targets.entityChunks[rank]!]!;
  const row = scene.targets.entityRows[rank]!;
  const entry = scene.objectById('n0')!;
  const { page, offset, capacity } = entry.addresses[1];
  expect(capacity).toBe(1);
  const base = offset * INSTANCE_STRIDE;
  expect(page.geometry[base + 3]).toBe(3);
  expect(page.geometry[base + 4]).toBe(1);
  const u = page.geometry[base]!;
  const v = page.geometry[base + 1]!;
  const z1 = page.geometry[base + 2]! + page.geometry[base + 5]!;
  const probeCam = createViewportCamera({
    mode: 'isometric',
    centerU: 0,
    centerV: 0,
    zoom: 10,
    widthCss: 100,
    heightCss: 100,
  });
  const delta = probeCam.unproject(99.8, 99.7, z1, { u: 0, v: 0, z: 0 });
  const thinCam = createViewportCamera({
    mode: 'isometric',
    centerU: chunk.origin[0]! + u - delta.u,
    centerV: chunk.origin[1]! + v - delta.v,
    zoom: 10,
    widthCss: 100,
    heightCss: 100,
  });
  const visible = visibleNode(
    thinCam,
    chunk,
    row,
    entry,
    'coarse',
    (x, y) => {
      if (x < 99.75 || x > 99.85 || y >= 100) {
        return null;
      }
      return { x, y, marginX: 0.01, marginY: 0.01 };
    },
    undefined,
  );
  expect(visible).toBe(true);

  // Symmetric top-edge case: bottom corner at (bottomX = 99.8, bottom = 0.3) has span 0.8 <= 1
  // and middle = 99.6 !== bottomX; exposing only the bottomX sliver proves column(bottomX)
  // succeeds where bottom - 0.5 (-0.2) would lie above y = 0.
  const u1 = u + page.geometry[base + 3]!;
  const v1 = v + page.geometry[base + 4]!;
  const z0 = page.geometry[base + 2]!;
  const deltaBottom = probeCam.unproject(99.8, 0.3, z0, { u: 0, v: 0, z: 0 });
  const topEdgeCam = createViewportCamera({
    mode: 'isometric',
    centerU: chunk.origin[0]! + u1 - deltaBottom.u,
    centerV: chunk.origin[1]! + v1 - deltaBottom.v,
    zoom: 10,
    widthCss: 100,
    heightCss: 100,
  });
  const visibleBottomCorner = visibleNode(
    topEdgeCam,
    chunk,
    row,
    entry,
    'coarse',
    (x, y) => {
      if (x < 99.75 || x > 99.85 || y <= 0) {
        return null;
      }
      return { x, y, marginX: 0.01, marginY: 0.01 };
    },
    undefined,
  );
  expect(visibleBottomCorner).toBe(true);
});

it('reuses the active swap pair on coalesced samples inside the same target', () => {
  const { scene, press, captureRelease, editor, input, frame } = exchangeInput();
  const drag = press(210, 210)!;
  drag.move(330, 210, true);
  expect(frame()).toBe(16);
  const spy = vi.spyOn(scene.placement!, 'exchange');
  const samples = Array.from(
    { length: 16 },
    (_, i) =>
      ({
        pointerId: 7,
        pointerType: 'mouse',
        clientX: 331 + i,
        clientY: 210,
      }) as PointerEvent,
  );
  drag.move(330, 210, true, samples);
  expect(spy).not.toHaveBeenCalled();
  // Leaving the target still invalidates and re-evaluates the swap pair.
  drag.move(330, 210, true, [
    { pointerId: 7, pointerType: 'mouse', clientX: 450, clientY: 210 } as PointerEvent,
  ]);
  expect(spy).toHaveBeenCalledTimes(1);
  drag.release(330, 210, true, captureRelease(drag, 330, 210));
  expect(editor.revision).toBe(0);
  expect(input.active).toBe(false);

  // A denied choice also reuses the cached physical swap across coalesced samples
  // while keeping the public preview free of swap steps.
  const denied = exchangeInput(() => false);
  expect(denied.editor.begin('n0')).toEqual({ ok: true });
  denied.input.hover(330, 210, true);
  expect(denied.frame()).toBe(10);
  const choice = denied.press(330, 210)!;
  expect(denied.events.at(-1)).toMatchObject({ reason: 'denied', swap: null });
  const deniedSpy = vi.spyOn(denied.scene.placement!, 'exchange');
  choice.move(330, 210, false, samples);
  expect(deniedSpy).not.toHaveBeenCalled();
  choice.release(330, 210, false, denied.captureRelease(choice, 330, 210));
  expect(denied.editor.revision).toBe(0);
  expect(denied.input.active).toBe(false);

  // A visually unavailable choice (exposed target pixel, occluded marker) also
  // reuses the cached physical swap across coalesced samples without leaking swap.
  const unavailable = exchangeInput();
  unavailable.host.isExposed = (x, y) =>
    Math.hypot(x - 330, y - 210) < 25 || Math.hypot(x - 210, y - 210) < 25;
  expect(unavailable.editor.begin('n0')).toEqual({ ok: true });
  unavailable.input.hover(330, 210, true);
  expect(unavailable.frame()).toBe(10);
  const hiddenChoice = unavailable.press(330, 210)!;
  expect(unavailable.events.at(-1)).toMatchObject({ reason: 'unavailable', swap: null });
  const hiddenSpy = vi.spyOn(unavailable.scene.placement!, 'exchange');
  hiddenChoice.move(330, 210, false, samples);
  expect(hiddenSpy).not.toHaveBeenCalled();
  hiddenChoice.release(330, 210, false, unavailable.captureRelease(hiddenChoice, 330, 210));
  expect(unavailable.editor.revision).toBe(0);
  expect(unavailable.input.active).toBe(false);
});

it('rejects a swap when the pointer pixel itself is occluded in the drawing buffer', () => {
  const { press, captureRelease, editor, input, frame, events, host } = exchangeInput();
  let hiddenPoint: { x: number; y: number } | undefined;
  host.isExposed = (x, y) =>
    !(hiddenPoint && Math.abs(x - hiddenPoint.x) < 0.5 && Math.abs(y - hiddenPoint.y) < 0.5);
  // Occluding only the pressed pixel on n0 blocks drag start while leaving
  // programmatic begin() available through the rest of n0's silhouette.
  hiddenPoint = { x: 210, y: 210 };
  expect(press(210, 210)).toBeUndefined();
  expect(input.active).toBe(false);
  expect(editor.begin('n0')).toEqual({ ok: true });
  expect(editor.cancel()).toBe(true);

  // Occluding the pressed pixel after pointerdown blocks the pressed -> drag transition.
  hiddenPoint = undefined;
  events.length = 0;
  const blockedDrag = press(210, 210)!;
  expect(input.active).toBe(true);
  hiddenPoint = { x: 210, y: 210 };
  blockedDrag.move(330, 210, true);
  expect(input.active).toBe(false);
  expect(events).toEqual([]);

  // Hide only the exact pointer pixel over n1 while leaving the rest of n1 exposed.
  hiddenPoint = undefined;
  const drag = press(210, 210)!;
  drag.move(330, 210, true);
  expect(frame()).toBe(16);
  hiddenPoint = { x: 330, y: 210 };
  expect(frame()).toBe(0);
  expect(events.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
  expect(events.at(-1)).toBeNull();
  drag.release(330, 210, true, captureRelease(drag, 330, 210));
  expect(editor.revision).toBe(0);
  expect(input.active).toBe(false);

  // Moving onto a visually unavailable physical swap pair and releasing directly
  // onto a nearby free slot must not turn the refused pair into a free move.
  hiddenPoint = undefined;
  const occludedPair = press(210, 210)!;
  occludedPair.move(330, 210, true);
  expect(frame()).toBe(16);
  hiddenPoint = { x: 331, y: 210 };
  occludedPair.move(331, 210, true);
  expect(events.at(-1)).toMatchObject({ reason: 'unavailable', swap: null });
  occludedPair.release(330, 330, true, captureRelease(occludedPair, 330, 330));
  expect(frame()).toBe(0);
  expect(input.active).toBe(false);
  expect(editor.revision).toBe(0);

  // Control: explicitly moving onto the free slot before release still allows a free move.
  hiddenPoint = { x: 331, y: 210 };
  const freeAfterPair = press(210, 210)!;
  freeAfterPair.move(331, 210, true);
  expect(events.at(-1)).toMatchObject({ reason: 'unavailable', swap: null });
  freeAfterPair.move(330, 330, true);
  expect(events.at(-1)).toMatchObject({ reason: null, swap: null });
  freeAfterPair.release(330, 330, true, captureRelease(freeAfterPair, 330, 330));
  expect(frame()).toBe(8);
  expect(editor.revision).toBe(1);
});

it('finishes an invalidated gesture synchronously on release before flush', () => {
  const { host, press, captureRelease, editor, input, frame, events, renderer, camera } =
    exchangeInput();
  const drag = press(210, 210)!;
  drag.move(330, 210, true);
  expect(frame()).toBe(16);
  host.visible = false;
  expect(input.prepare(renderer, camera, undefined, 100, 'full')).toBeUndefined();
  input.commit();
  const admission = captureRelease(drag, 330, 210);
  expect(admission.shown).toBe(false);
  drag.release(330, 210, true, admission);
  expect(input.active).toBe(false);
  expect(events.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
  expect(events.at(-1)).toBeNull();
  host.visible = true;
  expect(editor.begin('n2')).toEqual({ ok: true });
  input.flush();
  expect(input.active).toBe(true);
  expect(editor.cancel()).toBe(true);
});

it('interrupts active edits when capture release throws and rejects child DOM covers over canvas', () => {
  const layout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'n0', containerId: 'root' },
      { id: 'n1', containerId: 'root' },
      { id: 'n2', containerId: 'root' },
    ],
    landmarks: [],
    edges: [],
  });
  const previews: (PlacementPreview | null)[] = [];
  let canSwapCalls = 0;
  let allowSwap = true;
  let allowPick = true;
  let hideArrowNear: { readonly x: number; readonly y: number } | undefined;
  let hidePixelNear:
    { readonly x: number; readonly y: number; readonly radius: number } | undefined;
  let onCanMove: (() => boolean | void) | undefined;
  let onCanSwap: (() => void) | undefined;
  let onPreviewHook: ((value: PlacementPreview | null) => void) | undefined;
  const scene = prepareScene(packScene(layout), world, 'capture-throw-and-child-cover', {
    placement: {
      baseKey: 'capture-throw-and-child-cover',
      canMove: () => onCanMove?.() ?? true,
      canSwap: () => {
        canSwapCalls++;
        onCanSwap?.();
        return allowSwap;
      },
      onPreview: (value) => {
        previews.push(value);
        onPreviewHook?.(value);
      },
    },
  });
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 2,
    centerV: 2,
    zoom: 60,
    widthCss: 600,
    heightCss: 600,
  });

  type MiniListener = { fn: (event: Event) => void; capture: boolean };
  class MiniTarget {
    private readonly map = new Map<string, Set<MiniListener>>();
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions | boolean,
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const fn = typeof listener === 'function' ? listener : (e: Event) => listener.handleEvent(e);
      const entry: MiniListener = { fn, capture };
      let set = this.map.get(type);
      if (!set) {
        set = new Set();
        this.map.set(type, set);
      }
      set.add(entry);
      if (typeof options === 'object' && options?.signal) {
        const current = set;
        options.signal.addEventListener('abort', () => current.delete(entry), { once: true });
      }
    }
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener !== 'function') {
        return;
      }
      const set = this.map.get(type);
      if (!set) {
        return;
      }
      for (const entry of set) {
        if (entry.fn === listener) {
          set.delete(entry);
        }
      }
    }
    listenerCount(type: string) {
      return this.map.get(type)?.size ?? 0;
    }
    dispatchEvent(event: Event, captureOnly?: boolean) {
      for (const entry of [...(this.map.get(event.type) ?? [])]) {
        if (captureOnly !== undefined && entry.capture !== captureOnly) {
          continue;
        }
        Object.defineProperty(event, 'currentTarget', {
          value: this,
          configurable: true,
        });
        entry.fn(event);
      }
      return !event.defaultPrevented;
    }
  }
  class MiniElement extends MiniTarget {
    ownerDocument!: MiniDoc;
    parentNode: MiniElement | null = null;
    assignedSlot = null;
    shadowRoot = null;
    isContentEditable = false;
    offsetWidth = 600;
    offsetHeight = 600;
    captured = new Set<number>();
    getRootNode() {
      return this.ownerDocument;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
    }
    matches() {
      return false;
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    setPointerCapture(id: number) {
      this.captured.add(id);
    }
    hasPointerCapture(id: number) {
      return this.captured.has(id);
    }
    releasePointerCapture(id: number) {
      this.captured.delete(id);
    }
  }
  class MiniDoc extends MiniTarget {
    defaultView!: MiniWin;
    hidden = false;
    activeElement: MiniElement | null = null;
    hitTarget!: MiniElement;
    elementFromPoint(x?: number, y?: number) {
      void x;
      void y;
      return this.hitTarget;
    }
  }
  class MiniWin extends MiniTarget {
    Document = MiniDoc;
    ShadowRoot = class {};
    Element = MiniElement;
    HTMLElement = MiniElement;
    HTMLLabelElement = class {};
    HTMLDetailsElement = class {};
    AbortController = globalThis.AbortController;
    devicePixelRatio = 1;
    getComputedStyle() {
      return { width: '600px', height: '600px', boxSizing: 'border-box' };
    }
  }

  const doc = new MiniDoc();
  const win = new MiniWin();
  const surface = new MiniElement();
  const canvas = new MiniElement();
  const childCover = new MiniElement();
  canvas.parentNode = surface;
  childCover.parentNode = surface;
  surface.ownerDocument = canvas.ownerDocument = childCover.ownerDocument = doc;
  doc.defaultView = win;
  doc.activeElement = surface;
  doc.hitTarget = canvas;

  const { controller } = createInteractionControllerWithLifetime(
    {
      interaction: undefined,
      snapshot: scene.snapshot,
      validatedTargets: scene.targets,
      invalidate() {},
    },
    () => true,
    () => true,
    (id, settle, hidden) => runtimeInput.recordHover(id, settle, hidden),
  );
  const runtime = createPlacementRuntime({
    scene: () => scene,
    ready: () => true,
    active: () => runtimeInput.placement.active,
    begin: (id) => runtimeInput.placement.begin(id),
    cancel: () => runtimeInput.placement.cancel(),
    publish(_binding, draft, accepted) {
      const preparedMove = scene.prepareMove(draft);
      draft.commit();
      preparedMove.commit({ installSceneChunk() {}, setChunk() {} });
      accepted();
    },
  });
  runtime.install();
  const invalidate = vi.fn();
  let directFrameId = 1;
  let directPresentedVisible = true;
  let directEditable = true;
  let directScale = 1;
  let directViewCalls = 0;
  let directCanResolveCalls = 0;
  const runtimeInput = attachRuntimeInput(
    surface as unknown as HTMLElement,
    camera,
    {
      canvas: canvas as unknown as HTMLCanvasElement,
      controller,
      placement: {
        scene: () => (directEditable ? scene : undefined),
        regions: () => undefined,
        directDetail: () => 'full',
        previewsReady: () => true,
        checkMove: runtime.checkMove,
        preview: { revision: 0 },
        checkSwap: runtime.checkSwap,
        swap: runtime.swap,
        move: runtime.move,
        invalidate,
      },
      size: () => ({ width: 600, height: 600 }),
      scale: () => ({ x: directScale, y: directScale }),
      zoomAt() {},
      view: () => {
        directViewCalls++;
        return camera;
      },
      presentedView: () => (directPresentedVisible ? camera : null),
      frameId: () => directFrameId,
      shapeRevision: () => 1,
      canResolve: () => {
        directCanResolveCalls++;
        return true;
      },
      canPick: () => allowPick,
      previews: {
        contains: () => false,
        exposedPixel: (x, y, _c, out, strokeCss) => {
          if (
            hideArrowNear &&
            strokeCss !== undefined &&
            Math.hypot(x - hideArrowNear.x, y - hideArrowNear.y) < 40
          ) {
            return null;
          }
          if (
            hidePixelNear &&
            Math.hypot(x - hidePixelNear.x, y - hidePixelNear.y) < hidePixelNear.radius
          ) {
            return null;
          }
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
    const bounds = controller.getTarget(id)!.bounds;
    return camera.project((bounds.minU + bounds.maxU) / 2, (bounds.minV + bounds.maxV) / 2, 0, {
      x: 0,
      y: 0,
    });
  };
  const dispatch = (
    type: string,
    x: number,
    y: number,
    pointerId: number,
    extra: {
      readonly trusted?: boolean;
      readonly capture?: boolean;
      readonly prevented?: boolean;
      readonly buttons?: number;
      readonly pointerType?: string;
      readonly shiftKey?: boolean;
      readonly onPath?: () => void;
      readonly coalesced?: readonly { readonly x: number; readonly y: number }[];
    } = {},
  ) => {
    let stopped = false;
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerId,
      pointerType: extra.pointerType ?? 'mouse',
      isPrimary: true,
      button: 0,
      buttons: extra.buttons ?? (type === 'pointerup' || type === 'pointercancel' ? 0 : 1),
      clientX: x,
      clientY: y,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: extra.shiftKey ?? false,
      composedPath: () => {
        extra.onPath?.();
        return [doc.hitTarget, surface];
      },
      ...(extra.coalesced
        ? {
            getCoalescedEvents: () =>
              extra.coalesced!.map(
                ({ x: cx, y: cy }) => ({ clientX: cx, clientY: cy }) as PointerEvent,
              ),
          }
        : {}),
      stopPropagation() {
        stopped = true;
      },
    });
    if (extra.trusted) {
      Object.defineProperty(event, 'isTrusted', { value: true });
    }
    if (extra.prevented) {
      event.preventDefault();
    }
    if (extra.capture) {
      win.dispatchEvent(event, true);
      if (stopped) {
        return;
      }
    }
    surface.dispatchEvent(event);
  };
  const showFrame = (budget = 100) => {
    const renderer = {
      setChunk() {},
      setOverlay() {},
    };
    const overlay = runtimeInput.placement.prepare(renderer, camera, undefined, budget, 'full');
    runtimeInput.placement.commit();
    return overlay?.cost ?? 0;
  };

  try {
    const p0 = pt('n0');
    const p1 = pt('n1');
    // Opaque child div inside surface AND clipped canvas exposing surface itself
    // must both block placement start even though neither is a control.
    for (const target of [childCover, surface]) {
      doc.hitTarget = target;
      dispatch('pointerdown', p0.x, p0.y, 1);
      expect(runtimeInput.placement.active).toBe(false);
    }

    // Canvas target is accepted, and a throwing releasePointerCapture still cancels the edit.
    doc.hitTarget = canvas;
    for (const [index, mode] of (['pointercancel', 'blur', 'pointerup'] as const).entries()) {
      const id = 10 + index;
      dispatch('pointerdown', p0.x, p0.y, id);
      expect(runtimeInput.placement.active).toBe(true);
      const failure = new Error(`release-${mode}`);
      surface.releasePointerCapture = () => {
        throw failure;
      };
      expect(() => {
        if (mode === 'blur') {
          surface.dispatchEvent(new Event('blur'));
        } else {
          dispatch(mode, p0.x, p0.y, id);
        }
      }).toThrow(failure);
      expect(runtimeInput.placement.active, mode).toBe(false);
      Reflect.deleteProperty(surface, 'releasePointerCapture');
    }

    // editor.cancel() with a throwing releasePointerCapture still invalidates and delivers onPreview(null).
    dispatch('pointerdown', p0.x, p0.y, 20);
    dispatch('pointermove', p1.x, p1.y, 20);
    expect(previews.at(-1)?.swap).not.toBeNull();
    const invBefore = invalidate.mock.calls.length;
    const cancelError = new Error('release-editor-cancel');
    surface.releasePointerCapture = () => {
      throw cancelError;
    };
    expect(() => runtime.editor!.cancel()).toThrow(cancelError);
    Reflect.deleteProperty(surface, 'releasePointerCapture');
    expect(runtimeInput.placement.active).toBe(false);
    expect(invalidate.mock.calls.length).toBeGreaterThan(invBefore);
    expect(previews.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
    expect(previews.at(-1)).toBeNull();

    // pointercancel where releasePointerCapture calls editor.cancel() alone still clears hover.
    controller.setHover('n1', 'programmatic');
    dispatch('pointerdown', p0.x, p0.y, 21);
    surface.releasePointerCapture = () => {
      runtime.editor!.cancel();
    };
    dispatch('pointercancel', p0.x, p0.y, 21);
    Reflect.deleteProperty(surface, 'releasePointerCapture');
    expect(controller.hoveredId).toBeNull();

    // Host setHover inside canSwap during choice pointerdown must not be overwritten by input.remember.
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    onCanSwap = () => controller.setHover('n0', 'programmatic');
    canSwapCalls = 0;
    dispatch('pointerdown', p1.x, p1.y, 22);
    onCanSwap = undefined;
    expect(canSwapCalls).toBeGreaterThan(0);
    expect(controller.hoveredId).toBe('n0');
    expect(runtimeInput.hoverPending).toBe(false);
    dispatch('pointercancel', p1.x, p1.y, 22);

    // Adding a second contact inside getCoalescedEvents during read-only pan must not single-pan.
    const panBefore = camera.centerU;
    let panCoalescedCalled = false;
    dispatch('pointerdown', 20, 20, 30);
    const panMove = Object.assign(new Event('pointermove', { cancelable: true }), {
      pointerId: 30,
      pointerType: 'touch',
      isPrimary: true,
      button: 0,
      buttons: 1,
      clientX: 23,
      clientY: 20,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      composedPath: () => [canvas, surface],
      getCoalescedEvents: () => {
        panCoalescedCalled = true;
        dispatch('pointerdown', 120, 20, 31);
        return [];
      },
    });
    surface.dispatchEvent(panMove);
    expect(panCoalescedCalled).toBe(true);
    expect(camera.centerU).toBe(panBefore);
    dispatch('pointercancel', 23, 20, 30);
    dispatch('pointercancel', 120, 20, 31);

    // A read-only pan whose final point already exceeds TAP_RADIUS_CSS must skip
    // capture rect reads, getCoalescedEvents(), and per-sample DOM hit-tests.
    const rootPt = camera.project(0.5, 0.5, 0, { x: 0, y: 0 });
    dispatch('pointerdown', rootPt.x, rootPt.y, 32, { capture: true });
    const hitSpy = vi.spyOn(doc, 'elementFromPoint');
    const rectSpy = vi.spyOn(surface, 'getBoundingClientRect');
    const coalescedSpy = vi.fn(() =>
      [1, 2, 3, 4, 8].map(
        (dx) =>
          ({
            clientX: rootPt.x + dx,
            clientY: rootPt.y,
          }) as PointerEvent,
      ),
    );
    const panBeforeCoalesced = camera.centerU;
    const fastPan = Object.assign(new Event('pointermove', { cancelable: true }), {
      pointerId: 32,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: 1,
      clientX: rootPt.x + 8,
      clientY: rootPt.y,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      composedPath: () => [canvas, surface],
      getCoalescedEvents: coalescedSpy,
    });
    win.dispatchEvent(fastPan, true);
    surface.dispatchEvent(fastPan);
    expect(coalescedSpy).not.toHaveBeenCalled();
    expect(hitSpy).not.toHaveBeenCalled();
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(camera.centerU).not.toBe(panBeforeCoalesced);
    rectSpy.mockRestore();
    hitSpy.mockRestore();
    dispatch('pointerup', rootPt.x + 8, rootPt.y, 32, { capture: true });
    camera.flyTo({ centerU: 2, centerV: 2, zoom: 60 }, 0);

    // A read-only move exiting a pressed node within TAP_RADIUS_CSS checks the final point
    // before intermediate coalesced probes, and a read-only pan/modifier pointerup avoids a
    // redundant composedPath() call when tap is already ruled out.
    {
      onCanMove = () => false;
      let edgeX = Math.floor(p0.x);
      while (edgeX < p0.x + 80) {
        dispatch('pointermove', edgeX + 1, p0.y, 320, { buttons: 0 });
        if (controller.hoveredId !== 'n0') {
          break;
        }
        edgeX++;
      }
      // Step 1 px inside n0 so intermediate samples (+0.5, +1) remain on n0 while +3 exits it.
      edgeX--;
      expect(edgeX).toBeGreaterThan(p0.x);
      dispatch('pointerdown', edgeX, p0.y, 321, { capture: true });
      const boundaryHitSpy = vi.spyOn(doc, 'elementFromPoint');
      const exitMove = Object.assign(new Event('pointermove', { cancelable: true }), {
        pointerId: 321,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 1,
        clientX: edgeX + 3,
        clientY: p0.y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => [canvas, surface],
        getCoalescedEvents: () =>
          [0.5, 1, 1.5, 2, 2.5, 3].map(
            (dx) => ({ clientX: edgeX + dx, clientY: p0.y }) as PointerEvent,
          ),
      });
      surface.dispatchEvent(exitMove);
      // 1 checkTap on final endpoint (drops press) + 1 reportHover on final endpoint.
      expect(boundaryHitSpy.mock.calls.length, 'readonly-exit-coalesced-hits').toBe(2);
      expect(boundaryHitSpy.mock.calls[0]?.[0], 'readonly-exit-endpoint-first').toBe(edgeX + 3);
      boundaryHitSpy.mockRestore();
      dispatch('pointerup', edgeX + 3, p0.y, 321, { capture: true });

      // Intermediate coalesced excursion past TAP_RADIUS_CSS still switches to dragging even
      // when the final point already left the node silhouette.
      const panBeforeExcursion = camera.centerU;
      dispatch('pointerdown', edgeX, p0.y, 322, { capture: true });
      const excursionMove = Object.assign(new Event('pointermove', { cancelable: true }), {
        pointerId: 322,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 1,
        clientX: edgeX + 3,
        clientY: p0.y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => [canvas, surface],
        getCoalescedEvents: () =>
          [
            { clientX: edgeX + 10, clientY: p0.y },
            { clientX: edgeX + 3, clientY: p0.y },
          ] as PointerEvent[],
      });
      surface.dispatchEvent(excursionMove);
      expect(camera.centerU, 'readonly-exit-excursion-pans').not.toBe(panBeforeExcursion);
      dispatch('pointerup', edgeX + 3, p0.y, 322, { capture: true });
      camera.flyTo({ centerU: 2, centerV: 2, zoom: 60 }, 0);

      // Single-jump read-only pan or Alt-modified pointerup must call composedPath() only once.
      for (const upKind of ['pan', 'alt'] as const) {
        const id = upKind === 'pan' ? 323 : 324;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        const pathSpy = vi.fn(() => [canvas, surface]);
        const releaseEvent = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: upKind === 'pan' ? p0.x + 9 : p0.x,
          clientY: p0.y,
          altKey: upKind === 'alt',
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: pathSpy,
        });
        surface.dispatchEvent(releaseEvent);
        expect(pathSpy.mock.calls.length, `readonly-up-composedPath-${upKind}`).toBe(1);
        camera.flyTo({ centerU: 2, centerV: 2, zoom: 60 }, 0);
      }

      // Nested movement during pointerup's composedPath() or checkTap() must invalidate the
      // cached tapCandidate so cancelled taps never fire selection changes.
      for (const tapCase of ['pathDrag', 'checkTapDip', 'pathStay'] as const) {
        const id = tapCase === 'pathDrag' ? 325 : tapCase === 'checkTapDip' ? 326 : 327;
        const startX = tapCase === 'checkTapDip' ? edgeX : p0.x;
        controller.select('n2', 'replace', 'programmatic');
        dispatch('pointerdown', startX, p0.y, id, { capture: true });
        let nestedMoved = false;
        if (tapCase === 'checkTapDip') {
          const origHit = doc.elementFromPoint.bind(doc);
          doc.elementFromPoint = (hx?: number, hy?: number) => {
            if (!nestedMoved) {
              nestedMoved = true;
              doc.elementFromPoint = origHit;
              const dipMove = Object.assign(new Event('pointermove', { cancelable: true }), {
                pointerId: id,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons: 1,
                clientX: startX,
                clientY: p0.y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [canvas, surface],
                getCoalescedEvents: () =>
                  [
                    { clientX: startX + 3, clientY: p0.y },
                    { clientX: startX, clientY: p0.y },
                  ] as PointerEvent[],
              });
              surface.dispatchEvent(dipMove);
            }
            return origHit(hx, hy);
          };
          dispatch('pointerup', startX, p0.y, id, { capture: true });
          doc.elementFromPoint = origHit;
        } else {
          dispatch('pointerup', startX, p0.y, id, {
            capture: true,
            onPath: () => {
              if (!nestedMoved) {
                nestedMoved = true;
                dispatch('pointermove', startX + (tapCase === 'pathDrag' ? 5 : 3), p0.y, id, {
                  capture: true,
                });
              }
            },
          });
        }
        expect(nestedMoved, `readonly-up-reentrant-ran-${tapCase}`).toBe(true);
        expect([...controller.selection], `readonly-up-reentrant-sel-${tapCase}`).toEqual(
          tapCase === 'pathStay' ? ['n0'] : ['n2'],
        );
        camera.flyTo({ centerU: 2, centerV: 2, zoom: 60 }, 0);
      }
      controller.clearSelection('programmatic');
      onCanMove = undefined;
    }

    // Inactive read-only pointerleave must not read clientX/clientY, and startTap must omit
    // the keepHover closure when no placement gesture is active.
    let leaveCoordReads = 0;
    const inactiveLeave = Object.assign(new Event('pointerleave', { cancelable: true }), {
      pointerId: 33,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: 0,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      composedPath: () => [canvas, surface],
    });
    Object.defineProperties(inactiveLeave, {
      clientX: {
        get: () => {
          leaveCoordReads++;
          return 0;
        },
      },
      clientY: {
        get: () => {
          leaveCoordReads++;
          return 0;
        },
      },
    });
    surface.dispatchEvent(inactiveLeave);
    expect(leaveCoordReads).toBe(0);

    const pressSpy = vi.spyOn(runtimeInput.placement, 'press');
    dispatch('pointerdown', rootPt.x, rootPt.y, 34, { capture: true });
    expect(pressSpy).toHaveBeenCalledTimes(1);
    expect(pressSpy.mock.calls[0]?.[6]).toBeUndefined();
    dispatch('pointercancel', rootPt.x, rootPt.y, 34, { capture: true });
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    dispatch('pointerdown', p1.x, p1.y, 35, { capture: true });
    expect(pressSpy).toHaveBeenCalledTimes(2);
    expect(typeof pressSpy.mock.calls[1]?.[6]).toBe('function');
    dispatch('pointercancel', p1.x, p1.y, 35, { capture: true });
    runtime.editor!.cancel();
    pressSpy.mockRestore();

    // Under a stationary pointer, flush() and release must cancel rather than turn a refused
    // physical swap pair (unavailable or denied) into a free move on a real free slot (1, 3),
    // both directly and after an intermediate outside resync, and in armed mode under budget 9.
    const freeHoleHit = pickScene(scene, camera, p0.x, p0.y + 120, 'full');
    expect(freeHoleHit).toMatchObject({ kind: 'container', id: 'root' });
    let shiftId = 100;
    for (const kind of ['unavailable', 'denied'] as const) {
      for (const viaOutside of [false, true] as const) {
        for (const settle of ['flush', 'release'] as const) {
          const id = shiftId++;
          allowSwap = kind !== 'denied';
          hideArrowNear = kind === 'unavailable' ? p0 : undefined;
          dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true });
          expect(previews.at(-1), `${kind}-${viaOutside}-${settle}`).toMatchObject({
            reason: kind,
            swap: null,
          });
          expect(showFrame(), `${kind}-${viaOutside}-${settle}`).toBe(10);
          if (viaOutside) {
            // Shift 60 CSS px so p0 lands in the aisle (outside), resync, confirm an idle frame,
            // then shift another 60 CSS px onto free slot (1, 3) without moving the mouse.
            surface.getBoundingClientRect = () =>
              ({ left: 0, top: -60, right: 600, bottom: 540, width: 600, height: 600 }) as DOMRect;
            runtimeInput.placement.flush();
            expect(showFrame(), `outside-${kind}-${settle}`).toBe(4);
            runtimeInput.placement.flush();
          }
          // Shift surface up by 120 CSS px so stationary p0 = (270, 270) lands on free slot (1, 3).
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
          if (settle === 'release') {
            dispatch('pointerup', p0.x, p0.y, id, { capture: true });
            showFrame();
            runtimeInput.placement.flush();
          } else {
            runtimeInput.placement.flush();
            dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          }
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtimeInput.placement.active, `${kind}-${viaOutside}-${settle}`).toBe(false);
          expect(runtime.editor!.revision, `${kind}-${viaOutside}-${settle}`).toBe(0);
          allowSwap = true;
          hideArrowNear = undefined;
        }
      }
    }

    // Armed mode with budget < 10 (refused pair evaluated but unshown) must still reject a
    // stationary click after surface shift onto free slot (1, 3) OR onto a different node n2.
    for (const kind of ['denied', 'unavailable'] as const) {
      for (const shiftTarget of ['free', 'otherNode'] as const) {
        const id = shiftId++;
        allowSwap = kind !== 'denied';
        hideArrowNear = kind === 'unavailable' ? p0 : undefined;
        expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
        dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
        expect(showFrame(9), `armed-budget9-${kind}-${shiftTarget}`).toBe(0);
        if (shiftTarget === 'otherNode') {
          allowSwap = true;
          hideArrowNear = undefined;
          surface.getBoundingClientRect = () =>
            ({
              left: -120,
              top: -120,
              right: 480,
              bottom: 480,
              width: 600,
              height: 600,
            }) as DOMRect;
        } else {
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
        }
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        expect(runtimeInput.placement.active, `armed-budget9-down-${kind}-${shiftTarget}`).toBe(
          false,
        );
        showFrame();
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
        showFrame();
        runtimeInput.placement.flush();
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtimeInput.placement.active, `armed-budget9-${kind}-${shiftTarget}`).toBe(false);
        expect(runtime.editor!.revision, `armed-budget9-${kind}-${shiftTarget}`).toBe(0);
        allowSwap = true;
        hideArrowNear = undefined;
      }
    }

    // Before a pair frame renders, a stationary pointermove after a surface shift onto outside
    // or another node n2 must cancel immediately rather than wipe intentPair for a later free move.
    for (const gestureKind of ['drag', 'armed'] as const) {
      for (const pairKind of ['unavailable', 'swap', 'shiftOtherNode'] as const) {
        const id = shiftId++;
        hideArrowNear = pairKind !== 'swap' ? p0 : undefined;
        if (gestureKind === 'drag') {
          dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true });
        } else {
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
        }
        if (pairKind === 'shiftOtherNode') {
          hideArrowNear = undefined;
          surface.getBoundingClientRect = () =>
            ({
              left: -120,
              top: -120,
              right: 480,
              bottom: 480,
              width: 600,
              height: 600,
            }) as DOMRect;
        } else {
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -60, right: 600, bottom: 540, width: 600, height: 600 }) as DOMRect;
        }
        dispatch('pointermove', p0.x, p0.y, id, {
          capture: true,
          buttons: gestureKind === 'drag' ? 1 : 0,
        });
        expect(runtimeInput.placement.active, `unrendered-${gestureKind}-${pairKind}`).toBe(false);
        surface.getBoundingClientRect = () =>
          ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
        if (gestureKind === 'armed') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        }
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
        showFrame();
        runtimeInput.placement.flush();
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtime.editor!.revision, `unrendered-${gestureKind}-${pairKind}`).toBe(0);
        hideArrowNear = undefined;
      }
    }

    // In armed mode, a prevented stationary pointermove, a stationary mouse pointerleave, or a
    // pen pointerleave during a surface shift must keep the stationary-shift guard intact.
    for (const kind of ['denied', 'unavailable', 'swap', 'leave', 'penLeave'] as const) {
      const id = shiftId++;
      allowSwap = kind !== 'denied';
      hideArrowNear = kind === 'unavailable' ? p0 : undefined;
      expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
      dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
      const drawSwap = kind === 'swap' || kind === 'leave' || kind === 'penLeave';
      expect(showFrame(drawSwap ? Infinity : 9), `armed-prevented-${kind}`).toBe(drawSwap ? 16 : 0);
      if (kind === 'leave') {
        surface.getBoundingClientRect = () =>
          ({ left: 290, top: 0, right: 890, bottom: 600, width: 600, height: 600 }) as DOMRect;
        dispatch('pointerleave', p0.x, p0.y, id, { buttons: 0 });
        expect(showFrame(), 'armed-leave-quiet').toBe(4);
      } else if (kind === 'penLeave') {
        dispatch('pointerleave', p0.x + 200, p0.y, id + 50, {
          buttons: 0,
          pointerType: 'pen',
        });
        expect(previews.at(-1)?.swap?.[1].nodeId, 'armed-pen-leave-keeps-swap').toBe('n0');
      }
      surface.getBoundingClientRect = () =>
        ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
      if (kind !== 'leave' && kind !== 'penLeave') {
        dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0, prevented: true });
      }
      dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
      dispatch('pointerup', p0.x, p0.y, id, { capture: true });
      showFrame(drawSwap ? Infinity : 9);
      runtimeInput.placement.flush();
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      expect(runtimeInput.placement.active, `armed-prevented-${kind}`).toBe(false);
      expect(runtime.editor!.revision, `armed-prevented-${kind}`).toBe(0);
      allowSwap = true;
      hideArrowNear = undefined;
    }

    const p2 = pt('n2');

    // A shown allowed free slot shifted under a stationary pointer onto node n0 must cancel
    // in both armed and drag modes rather than turn into a swap without pointer travel, while
    // explicit pointer motion after the shift still proposes the swap.
    const freePt = { x: p0.x, y: p0.y + 120 };
    for (const gestureKind of ['armed', 'drag'] as const) {
      for (const budget of [100, 4] as const) {
        const id = shiftId++;
        if (gestureKind === 'armed') {
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
        } else {
          dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
        }
        expect(showFrame(budget), `shown-free-${gestureKind}-${budget}`).toBe(budget >= 8 ? 8 : 0);
        surface.getBoundingClientRect = () =>
          ({ left: 0, top: 120, right: 600, bottom: 720, width: 600, height: 600 }) as DOMRect;
        if (gestureKind === 'armed') {
          dispatch('pointerdown', freePt.x, freePt.y, id, { capture: true });
        } else {
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
        }
        expect(runtimeInput.placement.active, `shown-free-cancel-${gestureKind}-${budget}`).toBe(
          false,
        );
        showFrame(budget);
        dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtime.editor!.revision, `shown-free-rev-${gestureKind}-${budget}`).toBe(0);
      }
    }
    expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
    dispatch('pointermove', freePt.x, freePt.y, shiftId, { capture: true, buttons: 0 });
    expect(showFrame(), 'shown-free-explicit-move-before').toBe(8);
    surface.getBoundingClientRect = () =>
      ({ left: 0, top: 120, right: 600, bottom: 720, width: 600, height: 600 }) as DOMRect;
    dispatch('pointermove', freePt.x + 1, freePt.y, shiftId, { capture: true, buttons: 0 });
    expect(previews.at(-1)?.swap?.[1].nodeId, 'shown-free-explicit-move').toBe('n0');
    expect(showFrame(), 'shown-free-explicit-move-after').toBe(16);
    expect(runtime.editor!.cancel()).toBe(true);
    Reflect.deleteProperty(surface, 'getBoundingClientRect');
    shiftId++;

    // Covering a shown free slot right before pointerup still finishes as 'unavailable',
    // while shifting it onto another node (visible or occluded), same node, or outside cancels.
    for (const releaseCase of [
      'covered',
      'shiftedToNode',
      'shiftedToOccludedNode',
      'shiftedToSame',
      'shiftedToOutside',
    ] as const) {
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
      expect(showFrame(), `free-release-${releaseCase}`).toBe(8);
      if (releaseCase === 'covered') {
        doc.hitTarget = childCover;
      } else if (releaseCase === 'shiftedToSame') {
        const left = freePt.x - p1.x;
        const top = freePt.y - p1.y;
        surface.getBoundingClientRect = () =>
          ({ left, top, right: left + 600, bottom: top + 600, width: 600, height: 600 }) as DOMRect;
      } else if (releaseCase === 'shiftedToOutside') {
        surface.getBoundingClientRect = () =>
          ({ left: 0, top: 380, right: 600, bottom: 980, width: 600, height: 600 }) as DOMRect;
      } else {
        if (releaseCase === 'shiftedToOccludedNode') {
          hideArrowNear = p0;
        }
        surface.getBoundingClientRect = () =>
          ({ left: 0, top: 120, right: 600, bottom: 720, width: 600, height: 600 }) as DOMRect;
      }
      dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
      doc.hitTarget = canvas;
      hideArrowNear = undefined;
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      expect(previews.at(-2)?.reason, `free-release-${releaseCase}`).toBe(
        releaseCase === 'covered' ? 'unavailable' : 'cancelled',
      );
      expect(runtime.editor!.revision, `free-release-${releaseCase}`).toBe(0);
    }

    // In armed mode on a valid free slot, a stationary pointerleave or defaultPrevented
    // pointermove (including an intermediate stationary pointermove over an aisle) must keep
    // stationary-shift protection intact even if a frame renders after down.
    for (const exitKind of ['leave', 'prevented'] as const) {
      for (const budget of [100, 4] as const) {
        for (const viaAisle of [false, true] as const) {
          const id = shiftId++;
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
          expect(showFrame(budget), `armed-free-${exitKind}-${budget}-${viaAisle}`).toBe(
            budget >= 8 ? 8 : 0,
          );
          if (exitKind === 'leave') {
            surface.getBoundingClientRect = () =>
              ({ left: 290, top: 0, right: 890, bottom: 600, width: 600, height: 600 }) as DOMRect;
            dispatch('pointerleave', freePt.x, freePt.y, id, { buttons: 0 });
            expect(showFrame(), `armed-free-leave-quiet-${budget}-${viaAisle}`).toBe(4);
          } else {
            surface.getBoundingClientRect = () =>
              ({ left: 0, top: 60, right: 600, bottom: 660, width: 600, height: 600 }) as DOMRect;
            dispatch('pointermove', freePt.x, freePt.y, id, {
              capture: true,
              buttons: 0,
              prevented: true,
            });
          }
          if (viaAisle) {
            surface.getBoundingClientRect = () =>
              ({ left: 0, top: 60, right: 600, bottom: 660, width: 600, height: 600 }) as DOMRect;
            dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
          }
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: 120, right: 600, bottom: 720, width: 600, height: 600 }) as DOMRect;
          if (viaAisle) {
            runtimeInput.placement.flush();
          }
          dispatch('pointerdown', freePt.x, freePt.y, id, { capture: true });
          expect(
            runtimeInput.placement.active,
            `armed-free-cancel-${exitKind}-${budget}-${viaAisle}`,
          ).toBe(false);
          showFrame();
          dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
          showFrame();
          runtimeInput.placement.flush();
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.revision, `armed-free-rev-${exitKind}-${budget}-${viaAisle}`).toBe(
            0,
          );
        }
      }
    }
    // Positive control: explicit 1 px travel after stationary pointerleave on a free slot still swaps.
    {
      const id = shiftId++;
      expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
      dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
      expect(showFrame(), 'armed-free-leave-explicit-before').toBe(8);
      surface.getBoundingClientRect = () =>
        ({ left: 290, top: 0, right: 890, bottom: 600, width: 600, height: 600 }) as DOMRect;
      dispatch('pointerleave', freePt.x, freePt.y, id, { buttons: 0 });
      surface.getBoundingClientRect = () =>
        ({ left: 0, top: 120, right: 600, bottom: 720, width: 600, height: 600 }) as DOMRect;
      dispatch('pointermove', freePt.x + 1, freePt.y, id, { capture: true, buttons: 0 });
      expect(previews.at(-1)?.swap?.[1].nodeId, 'armed-free-leave-explicit').toBe('n0');
      expect(showFrame(), 'armed-free-leave-explicit-after').toBe(16);
      expect(runtime.editor!.cancel()).toBe(true);
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
    }

    // Stationary pointerdown over an aisle after a stationary exit enters choice with
    // s.exited cleared, so flush() immediately cancels the held choice while source stays visible.
    for (const exitKind of ['leave', 'prevented'] as const) {
      for (const trigger of ['shift', 'cover'] as const) {
        const id = shiftId++;
        expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
        dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), `choice-exit-before-${exitKind}-${trigger}`).toBe(8);
        if (exitKind === 'leave') {
          surface.getBoundingClientRect = () =>
            ({ left: 290, top: 0, right: 890, bottom: 600, width: 600, height: 600 }) as DOMRect;
          dispatch('pointerleave', freePt.x, freePt.y, id, { buttons: 0 });
          expect(showFrame(), `choice-exit-quiet-${exitKind}-${trigger}`).toBe(4);
        } else {
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: 60, right: 600, bottom: 660, width: 600, height: 600 }) as DOMRect;
          dispatch('pointermove', freePt.x, freePt.y, id, {
            capture: true,
            buttons: 0,
            prevented: true,
          });
        }
        surface.getBoundingClientRect = () =>
          ({ left: 0, top: 60, right: 600, bottom: 660, width: 600, height: 600 }) as DOMRect;
        dispatch('pointerdown', freePt.x, freePt.y, id, { capture: true });
        expect(runtimeInput.placement.active, `choice-exit-active-${exitKind}-${trigger}`).toBe(
          true,
        );
        expect(showFrame(), `choice-exit-held-frame-${exitKind}-${trigger}`).toBe(4);
        if (trigger === 'shift') {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(showFrame(), `choice-exit-shift-frame-${exitKind}`).toBe(4);
        } else {
          doc.hitTarget = childCover;
        }
        runtimeInput.placement.flush();
        expect(runtimeInput.placement.active, `choice-exit-flushed-${exitKind}-${trigger}`).toBe(
          false,
        );
        doc.hitTarget = canvas;
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
        expect(runtime.editor!.revision, `choice-exit-rev-${exitKind}-${trigger}`).toBe(0);
      }
    }

    // Nested flush() inside onPreview during a rejected release() must not resync onto a free
    // slot and commit host.move(), and detach() must emit a final preview when target changes
    // even if reason stays 'unavailable'.
    for (const dropKind of ['covered', 'outside'] as const) {
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
      expect(showFrame(), `release-flush-${dropKind}`).toBe(8);
      let releasePreviewFlushed = false;
      onPreviewHook = (value) => {
        if (
          !releasePreviewFlushed &&
          value?.reason === (dropKind === 'covered' ? 'unavailable' : 'outside')
        ) {
          releasePreviewFlushed = true;
          onPreviewHook = undefined;
          doc.hitTarget = canvas;
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          showFrame();
          runtimeInput.placement.flush();
          showFrame();
        }
      };
      if (dropKind === 'covered') {
        doc.hitTarget = childCover;
        dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
      } else {
        surface.getBoundingClientRect = () =>
          ({ left: 0, top: 380, right: 600, bottom: 980, width: 600, height: 600 }) as DOMRect;
        dispatch('pointerup', freePt.x + 1, freePt.y, id, { capture: true });
      }
      onPreviewHook = undefined;
      doc.hitTarget = canvas;
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      showFrame();
      runtimeInput.placement.flush();
      expect(releasePreviewFlushed, `release-flush-${dropKind}`).toBe(true);
      expect(runtimeInput.placement.active, `release-flush-${dropKind}`).toBe(false);
      expect(runtime.editor!.revision, `release-flush-${dropKind}`).toBe(0);
    }
    // Same-reason ('unavailable') release where target changes from free slot to null must still report target: null.
    {
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
      expect(showFrame(4), 'detach-same-reason-target-change').toBe(0);
      runtimeInput.placement.flush();
      expect(previews.at(-1), 'detach-same-reason-before').toMatchObject({
        reason: 'unavailable',
        target: { explicitContainerId: 'root', localU: 1, localV: 3 },
      });
      doc.hitTarget = childCover;
      dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
      doc.hitTarget = canvas;
      expect(previews.at(-2), 'detach-same-reason-final').toMatchObject({
        reason: 'unavailable',
        target: null,
      });
      expect(previews.at(-1), 'detach-same-reason-clear').toBeNull();
      showFrame();
    }

    // Nested frame inside canSwap during press() or travel() that changes available budget
    // (15 -> 16 or 16 -> 15) must synchronize onPreview with the new budget before release.
    for (const dir of ['grow', 'shrink'] as const) {
      for (const trigger of ['press', 'travel'] as const) {
        const id = shiftId++;
        const firstBudget = dir === 'grow' ? 15 : 16;
        const secondBudget = dir === 'grow' ? 16 : 15;
        if (trigger === 'press') {
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
        } else {
          dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true });
        }
        expect(showFrame(firstBudget), `budget-sync-before-${dir}-${trigger}`).toBe(
          firstBudget === 16 ? 16 : 0,
        );
        runtimeInput.placement.flush();
        expect(previews.at(-1)?.reason, `budget-sync-initial-${dir}-${trigger}`).toBe(
          dir === 'grow' ? 'unavailable' : null,
        );
        let framed = false;
        onCanSwap = () => {
          if (!framed) {
            framed = true;
            showFrame(secondBudget);
            runtimeInput.placement.flush();
          }
        };
        if (trigger === 'press') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        } else {
          dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true });
        }
        onCanSwap = undefined;
        expect(framed, `budget-sync-ran-${dir}-${trigger}`).toBe(true);
        expect(previews.at(-1)?.reason, `budget-sync-after-${dir}-${trigger}`).toBe(
          dir === 'grow' ? null : 'unavailable',
        );
        expect(
          previews.at(-1)?.swap?.[1].nodeId ?? null,
          `budget-sync-swap-${dir}-${trigger}`,
        ).toBe(dir === 'grow' ? 'n0' : null);
        dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
        showFrame();
      }
    }

    // Nested pointermove inside first drag canMove(nodeId) -> false must not bypass checkMove
    // or emit an unauthorized free-slot preview.
    {
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      const beforeDragCheck = previews.length;
      let nestedMoved = false;
      onCanMove = () => {
        if (!nestedMoved) {
          nestedMoved = true;
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
          return false;
        }
        return false;
      };
      dispatch('pointermove', p1.x + 10, p1.y, id, { capture: true });
      onCanMove = undefined;
      expect(nestedMoved, 'nested-move-in-first-canMove').toBe(true);
      expect(
        previews.slice(beforeDragCheck).some((item) => item && item.target && !item.reason),
        'nested-move-in-first-canMove-no-unauth-preview',
      ).toBe(false);
      expect(runtimeInput.placement.active, 'nested-move-in-first-canMove-inactive').toBe(false);
      dispatch('pointercancel', p1.x + 10, p1.y, id, { capture: true });
    }

    // Nested pointerup inside original-hit sampling (before checkMove) when the surface shifts
    // n1 off the press point must not bypass original visibility or checkMove.
    for (const allowMove of [true, false] as const) {
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      const beforeOrig = previews.length;
      const origRect = surface.getBoundingClientRect.bind(surface);
      let rectCalls = 0;
      let nestedUp = false;
      onCanMove = () => allowMove;
      surface.getBoundingClientRect = () => {
        rectCalls++;
        if (rectCalls === 2 && !nestedUp) {
          nestedUp = true;
          const shifted = {
            left: 0,
            top: 60,
            right: 600,
            bottom: 660,
            width: 600,
            height: 600,
          } as DOMRect;
          surface.getBoundingClientRect = () => shifted;
          dispatch('pointerup', freePt.x, freePt.y + 60, id, { capture: true });
          return shifted;
        }
        return origRect();
      };
      dispatch('pointermove', p1.x + 10, p1.y, id, { capture: true });
      onCanMove = undefined;
      expect(nestedUp, `nested-up-in-original-ran-${allowMove}`).toBe(true);
      expect(
        previews.slice(beforeOrig).some((item) => item && item.target && !item.reason),
        `nested-up-in-original-no-unauth-preview-${allowMove}`,
      ).toBe(false);
      expect(runtimeInput.placement.active, `nested-up-in-original-inactive-${allowMove}`).toBe(
        false,
      );
      expect(showFrame(), `nested-up-in-original-markers-${allowMove}`).toBe(0);
      runtimeInput.placement.flush();
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      expect(runtime.editor!.revision, `nested-up-in-original-rev-${allowMove}`).toBe(0);
    }

    // Nested pointerup inside first drag canMove(nodeId) -> false must neither emit an
    // unauthorized free-slot preview nor distort 'denied' into 'unavailable' if a frame renders.
    {
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      const beforeDenyUp = previews.length;
      let nestedUp = false;
      onCanMove = () => {
        if (!nestedUp) {
          nestedUp = true;
          dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
          return false;
        }
        return false;
      };
      dispatch('pointermove', p1.x + 10, p1.y, id, { capture: true });
      onCanMove = undefined;
      expect(nestedUp, 'nested-up-in-deny-canMove-ran').toBe(true);
      expect(
        previews.slice(beforeDenyUp).some((item) => item && item.target && !item.reason),
        'nested-up-in-deny-canMove-no-unauth-preview',
      ).toBe(false);
      expect(previews.at(-2)?.reason, 'nested-up-in-deny-canMove-reason').toBe('denied');
      expect(runtimeInput.placement.active, 'nested-up-in-deny-canMove-inactive').toBe(false);
      expect(runtime.editor!.revision, 'nested-up-in-deny-canMove-rev').toBe(0);
    }

    // Nested pointerup over an occupied node during first drag canMove(nodeId) -> true must
    // capture the initial physical target and cancel if the surface shifts onto a free slot
    // before checkMove returns (whether shifted in canMove or in onHoverChange).
    for (const shiftIn of ['canMove', 'hover'] as const) {
      const id = shiftId++;
      const dragStart = shiftIn === 'canMove' ? p1 : p0;
      const occupiedDrop = shiftIn === 'canMove' ? p0 : p2;
      dispatch('pointerdown', dragStart.x, dragStart.y, id, { capture: true });
      const beforeDeferred = previews.length;
      let nestedUp = false;
      let shifted = false;
      const unsubscribeHover =
        shiftIn === 'hover'
          ? controller.subscribe(() => {
              if (nestedUp && !shifted && controller.hoveredId === 'n2') {
                shifted = true;
                surface.getBoundingClientRect = () =>
                  ({
                    left: 120,
                    top: 0,
                    right: 720,
                    bottom: 600,
                    width: 600,
                    height: 600,
                  }) as DOMRect;
              }
            })
          : undefined;
      onCanMove = () => {
        if (!nestedUp) {
          nestedUp = true;
          dispatch('pointerup', occupiedDrop.x, occupiedDrop.y, id, { capture: true });
          if (shiftIn === 'canMove') {
            shifted = true;
            surface.getBoundingClientRect = () =>
              ({
                left: 0,
                top: -120,
                right: 600,
                bottom: 480,
                width: 600,
                height: 600,
              }) as DOMRect;
          }
        }
        return true;
      };
      dispatch('pointermove', dragStart.x + 10, dragStart.y, id, { capture: true });
      onCanMove = undefined;
      unsubscribeHover?.();
      expect(nestedUp, `deferred-release-shift-up-${shiftIn}`).toBe(true);
      expect(shifted, `deferred-release-shift-ran-${shiftIn}`).toBe(true);
      expect(
        previews.slice(beforeDeferred).some((item) => item && item.target && !item.reason),
        `deferred-release-shift-no-free-preview-${shiftIn}`,
      ).toBe(false);
      expect(runtimeInput.placement.active, `deferred-release-shift-inactive-${shiftIn}`).toBe(
        false,
      );
      expect(showFrame(), `deferred-release-shift-markers-${shiftIn}`).toBe(0);
      runtimeInput.placement.flush();
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      expect(runtime.editor!.revision, `deferred-release-shift-rev-${shiftIn}`).toBe(0);
    }

    // Surface shifts or DOM cover removals inside pointerup (in a later window capture listener,
    // composedPath, or releasePointerCapture) must not let an off-target or covered release commit
    // a swap or convert an occupied-node drop into a free-slot move.
    {
      let n1Right = Math.floor(p1.x);
      while (n1Right < p1.x + 80) {
        dispatch('pointermove', n1Right + 1, p1.y, 1300, { buttons: 0 });
        if (controller.hoveredId !== 'n1') {
          break;
        }
        n1Right++;
      }
      const insideN1 = n1Right - 1;
      const aisleRight = n1Right + 2;

      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const shiftAt of ['capture', 'releaseCapture'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `up-shift-swap-frame-${gestureKind}-${shiftAt}`).toBe(16);
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), `up-shift-swap-frame-${gestureKind}-${shiftAt}`).toBe(16);
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          let shifted = false;
          const shiftRight = () => {
            shifted = true;
            surface.getBoundingClientRect = () =>
              ({
                left: 3,
                top: 0,
                right: 603,
                bottom: 600,
                width: 600,
                height: 600,
              }) as DOMRect;
          };
          const origReleaseCapture = surface.releasePointerCapture.bind(surface);
          const onCaptureUp = () => {
            win.removeEventListener('pointerup', onCaptureUp);
            shiftRight();
          };
          if (shiftAt === 'capture') {
            win.addEventListener('pointerup', onCaptureUp, { capture: true });
          } else {
            surface.releasePointerCapture = (pid: number) => {
              origReleaseCapture(pid);
              shiftRight();
            };
          }
          dispatch('pointerup', aisleRight, p1.y, id, { capture: true });
          win.removeEventListener('pointerup', onCaptureUp);
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(shifted, `up-shift-swap-ran-${gestureKind}-${shiftAt}`).toBe(true);
          expect(
            runtimeInput.placement.active,
            `up-shift-swap-inactive-${gestureKind}-${shiftAt}`,
          ).toBe(false);
          expect(runtime.editor!.revision, `up-shift-swap-rev-${gestureKind}-${shiftAt}`).toBe(0);
        }
      }

      // Disappearing DOM cover inside releasePointerCapture must still reject the swap.
      {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'up-uncover-swap-frame').toBe(16);
        doc.hitTarget = childCover;
        let uncovered = false;
        const origReleaseCapture = surface.releasePointerCapture.bind(surface);
        surface.releasePointerCapture = (pid: number) => {
          origReleaseCapture(pid);
          uncovered = true;
          doc.hitTarget = canvas;
        };
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        doc.hitTarget = canvas;
        expect(uncovered, 'up-uncover-swap-ran').toBe(true);
        expect(runtimeInput.placement.active, 'up-uncover-swap-inactive').toBe(false);
        expect(runtime.editor!.revision, 'up-uncover-swap-rev').toBe(0);
      }

      // Occupied drop shifted onto a free slot inside composedPath or releasePointerCapture
      // (both regular drag and deferred nested pointerup in canMove) must cancel without move.
      for (const mode of ['dragPath', 'dragReleaseCapture', 'deferredReleaseCapture'] as const) {
        const id = shiftId++;
        dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
        if (mode !== 'deferredReleaseCapture') {
          dispatch('pointermove', p1.x + 10, p1.y, id, { capture: true });
        }
        const beforeOcc = previews.length;
        let shifted = false;
        const shiftUp = () => {
          shifted = true;
          surface.getBoundingClientRect = () =>
            ({
              left: 0,
              top: -120,
              right: 600,
              bottom: 480,
              width: 600,
              height: 600,
            }) as DOMRect;
        };
        const origReleaseCapture = surface.releasePointerCapture.bind(surface);
        if (mode !== 'dragPath') {
          surface.releasePointerCapture = (pid: number) => {
            origReleaseCapture(pid);
            shiftUp();
          };
        }
        if (mode === 'deferredReleaseCapture') {
          let nestedUp = false;
          onCanMove = () => {
            if (!nestedUp) {
              nestedUp = true;
              dispatch('pointerup', p0.x, p0.y, id, { capture: true });
            }
            return true;
          };
          dispatch('pointermove', p1.x + 10, p1.y, id, { capture: true });
          onCanMove = undefined;
          expect(nestedUp, 'up-shift-deferred-nested-ran').toBe(true);
        } else {
          dispatch('pointerup', p0.x, p0.y, id, {
            capture: true,
            ...(mode === 'dragPath'
              ? {
                  onPath: () => {
                    if (!shifted) {
                      shiftUp();
                    }
                  },
                }
              : {}),
          });
        }
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        expect(shifted, `up-shift-occ-ran-${mode}`).toBe(true);
        expect(
          previews.slice(beforeOcc).some((item) => item && item.target && !item.reason),
          `up-shift-occ-no-free-preview-${mode}`,
        ).toBe(false);
        expect(runtimeInput.placement.active, `up-shift-occ-inactive-${mode}`).toBe(false);
        expect(showFrame(), `up-shift-occ-markers-${mode}`).toBe(0);
        runtimeInput.placement.flush();
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtime.editor!.revision, `up-shift-occ-rev-${mode}`).toBe(0);
      }

      // Surface shifts in a later window capture pointermove listener must not hide leaving
      // a shown swap (final or coalesced sample) in drag, armed, or choice mode.
      for (const gestureKind of ['drag', 'armed', 'choice'] as const) {
        for (const sampleKind of ['final', 'coalesced'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `move-shift-frame-${gestureKind}-${sampleKind}`).toBe(16);
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), `move-shift-frame-${gestureKind}-${sampleKind}`).toBe(16);
            if (gestureKind === 'choice') {
              dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
            }
          }
          let shifted = false;
          const onCaptureMove = () => {
            win.removeEventListener('pointermove', onCaptureMove);
            shifted = true;
            surface.getBoundingClientRect = () =>
              ({
                left: 3,
                top: 0,
                right: 603,
                bottom: 600,
                width: 600,
                height: 600,
              }) as DOMRect;
          };
          win.addEventListener('pointermove', onCaptureMove, { capture: true });
          const finalX = sampleKind === 'final' ? aisleRight : insideN1;
          dispatch('pointermove', finalX, p1.y, id, {
            capture: true,
            buttons: gestureKind === 'armed' ? 0 : 1,
            ...(sampleKind === 'coalesced'
              ? {
                  coalesced: [
                    { x: aisleRight, y: p1.y },
                    { x: insideN1, y: p1.y },
                  ],
                }
              : {}),
          });
          win.removeEventListener('pointermove', onCaptureMove);
          expect(shifted, `move-shift-ran-${gestureKind}-${sampleKind}`).toBe(true);
          if (gestureKind === 'choice') {
            expect(runtimeInput.placement.active, `move-shift-choice-cancelled-${sampleKind}`).toBe(
              false,
            );
            dispatch('pointerup', finalX, p1.y, id, { capture: true });
          } else {
            if (gestureKind === 'armed') {
              dispatch('pointerdown', finalX, p1.y, id, { capture: true });
            }
            dispatch('pointerup', finalX, p1.y, id, { capture: true });
          }
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(
            runtimeInput.placement.active,
            `move-shift-inactive-${gestureKind}-${sampleKind}`,
          ).toBe(false);
          expect(runtime.editor!.revision, `move-shift-rev-${gestureKind}-${sampleKind}`).toBe(0);
        }
      }

      // Surface shifts in a later window capture pointerdown listener during armed mode must
      // not let an aisle press start a swap or an occupied press anchor a free slot.
      for (const scenario of ['aisleToSwap', 'nodeToFree', 'stableSwap'] as const) {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        if (scenario !== 'nodeToFree') {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `down-shift-frame-${scenario}`).toBe(16);
        }
        let shifted = false;
        const onCaptureDown = () => {
          win.removeEventListener('pointerdown', onCaptureDown);
          shifted = true;
          surface.getBoundingClientRect = () =>
            (scenario === 'aisleToSwap'
              ? { left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }
              : {
                  left: 0,
                  top: -120,
                  right: 600,
                  bottom: 480,
                  width: 600,
                  height: 600,
                }) as DOMRect;
        };
        if (scenario !== 'stableSwap') {
          win.addEventListener('pointerdown', onCaptureDown, { capture: true });
        }
        const pressX =
          scenario === 'aisleToSwap' ? aisleRight : scenario === 'nodeToFree' ? p0.x : insideN1;
        const pressY = scenario === 'nodeToFree' ? p0.y : p1.y;
        dispatch('pointerdown', pressX, pressY, id, { capture: true });
        win.removeEventListener('pointerdown', onCaptureDown);
        if (scenario === 'stableSwap') {
          expect(runtimeInput.placement.active, 'down-shift-stable-active').toBe(true);
          expect(previews.at(-1)?.swap?.[1].nodeId, 'down-shift-stable-swap').toBe('n1');
          expect(runtime.editor!.cancel(), 'down-shift-stable-cancel').toBe(true);
        } else {
          expect(shifted, `down-shift-ran-${scenario}`).toBe(true);
          expect(runtimeInput.placement.active, `down-shift-cancelled-${scenario}`).toBe(false);
          dispatch('pointerup', pressX, pressY, id, { capture: true });
          expect(runtime.editor!.revision, `down-shift-rev-${scenario}`).toBe(0);
        }
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
      }

      // Single-jump pointerdown -> pointerup (no intermediate pointermove) with a DOM cover
      // over the destination must reject the move before invoking canMove even if
      // releasePointerCapture removes the cover.
      for (const uncoverIn of ['releaseCapture', 'canMove'] as const) {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        let covered = true;
        let uncovered = false;
        const origElementFromPoint = doc.elementFromPoint.bind(doc);
        doc.elementFromPoint = (x?: number, y?: number) =>
          covered &&
          x !== undefined &&
          y !== undefined &&
          Math.hypot(x - freePt.x, y - freePt.y) < 10
            ? childCover
            : origElementFromPoint(x, y);
        const origReleaseCapture = surface.releasePointerCapture.bind(surface);
        if (uncoverIn === 'releaseCapture') {
          surface.releasePointerCapture = (pid: number) => {
            origReleaseCapture(pid);
            uncovered = true;
            covered = false;
          };
        } else {
          onCanMove = () => {
            uncovered = true;
            covered = false;
            return true;
          };
        }
        dispatch('pointerup', freePt.x, freePt.y, id, {
          capture: uncoverIn === 'releaseCapture',
        });
        onCanMove = undefined;
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        Reflect.deleteProperty(doc, 'elementFromPoint');
        expect(uncovered, `single-jump-uncover-ran-${uncoverIn}`).toBe(
          uncoverIn === 'releaseCapture',
        );
        expect(runtimeInput.placement.active, `single-jump-uncover-inactive-${uncoverIn}`).toBe(
          false,
        );
        expect(showFrame(), `single-jump-uncover-markers-${uncoverIn}`).toBe(0);
        runtimeInput.placement.flush();
        expect(runtime.editor!.revision, `single-jump-uncover-rev-${uncoverIn}`).toBe(0);
      }

      // Window-capture pointermove, pointerup, and pointercancel arriving while startingId is
      // active must interrupt the in-flight press (even if stopped before surface) and protect
      // setHover, editor.begin, and a reused-pointerId contact created in onPreview(null).
      for (const interruptType of ['pointermove', 'pointerup', 'pointercancel'] as const) {
        for (const mode of ['stopped', 'setHover', 'beginArmed', 'reusedContact'] as const) {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `start-int-frame-${interruptType}-${mode}`).toBe(16);
          let nestedFired = false;
          let reacted = false;
          const origRect = surface.getBoundingClientRect.bind(surface);
          let rectCalls = 0;
          surface.getBoundingClientRect = () => {
            rectCalls++;
            // The first call belongs to window-capture capturePress; the second call runs inside
            // surface down()'s watchFocus while startingId === id.
            if (rectCalls === 2 && !nestedFired) {
              nestedFired = true;
              Reflect.deleteProperty(surface, 'getBoundingClientRect');
              if (mode === 'stopped') {
                const stopNested = (event: Event) => {
                  win.removeEventListener(interruptType, stopNested);
                  event.stopPropagation();
                };
                win.addEventListener(interruptType, stopNested, { capture: true });
              } else {
                onPreviewHook = (value) => {
                  if (value === null && !reacted) {
                    reacted = true;
                    onPreviewHook = undefined;
                    if (mode === 'setHover') {
                      controller.setHover('n2', 'programmatic');
                    } else if (mode === 'beginArmed') {
                      expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
                    } else {
                      expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
                      dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
                    }
                  }
                };
              }
              dispatch(interruptType, insideN1, p1.y, id, { capture: true, buttons: 0 });
            }
            return origRect();
          };
          dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          onPreviewHook = undefined;
          const label = `start-int-${interruptType}-${mode}`;
          expect(nestedFired, label).toBe(true);
          if (mode === 'stopped') {
            expect(runtimeInput.placement.active, `${label}-inactive`).toBe(false);
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            expect(runtimeInput.placement.active, `${label}-no-zombie`).toBe(true);
            expect(runtime.editor!.cancel(), `${label}-cleanup`).toBe(true);
          } else if (mode === 'setHover') {
            expect(reacted, `${label}-ran`).toBe(true);
            expect(controller.hoveredId, `${label}-hover`).toBe('n2');
            expect(runtimeInput.placement.active, `${label}-inactive`).toBe(false);
          } else {
            expect(reacted, `${label}-ran`).toBe(true);
            expect(runtimeInput.placement.active, `${label}-active`).toBe(true);
            if (mode === 'beginArmed') {
              expect(previews.at(-1), `${label}-preview`).toMatchObject({
                nodeId: 'n2',
                target: null,
                reason: 'outside',
                swap: null,
              });
            }
            expect(runtime.editor!.cancel(), `${label}-cancel`).toBe(true);
          }
          expect(runtime.editor!.revision, `${label}-rev`).toBe(0);
        }
      }

      // A surface shift inside hasPointerCapture during pending-capture verification must not
      // hide leaving a choice target (final or coalesced sample).
      for (const sampleKind of ['final', 'coalesced'] as const) {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), `pending-shift-frame-${sampleKind}`).toBe(16);
        dispatch('pointerdown', insideN1, p1.y, id, { capture: true, trusted: true });
        let shifted = false;
        const origHasCapture = surface.hasPointerCapture.bind(surface);
        surface.hasPointerCapture = (pid: number) => {
          Reflect.deleteProperty(surface, 'hasPointerCapture');
          shifted = true;
          surface.getBoundingClientRect = () =>
            ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
          return origHasCapture(pid);
        };
        const finalX = sampleKind === 'final' ? aisleRight : insideN1;
        dispatch('pointermove', finalX, p1.y, id, {
          capture: true,
          trusted: true,
          ...(sampleKind === 'coalesced'
            ? {
                coalesced: [
                  { x: aisleRight, y: p1.y },
                  { x: insideN1, y: p1.y },
                ],
              }
            : {}),
        });
        Reflect.deleteProperty(surface, 'hasPointerCapture');
        expect(shifted, `pending-shift-ran-${sampleKind}`).toBe(true);
        expect(runtimeInput.placement.active, `pending-shift-cancelled-${sampleKind}`).toBe(false);
        dispatch('pointerup', finalX, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtime.editor!.revision, `pending-shift-rev-${sampleKind}`).toBe(0);
      }

      // Surface shift inside the first elementFromPoint or getBoundingClientRect of armed
      // pointerdown must not convert an aisle press into a swap or a source press into a free move.
      for (const hook of ['elementFromPoint', 'rect'] as const) {
        for (const scenario of ['aisleToSwap', 'nodeToFree'] as const) {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          if (scenario === 'aisleToSwap') {
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), `press-first-frame-${hook}-${scenario}`).toBe(16);
          }
          let shifted = false;
          const applyShift = () => {
            shifted = true;
            surface.getBoundingClientRect = () =>
              (scenario === 'aisleToSwap'
                ? { left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }
                : {
                    left: 0,
                    top: -120,
                    right: 600,
                    bottom: 480,
                    width: 600,
                    height: 600,
                  }) as DOMRect;
          };
          const origRect = surface.getBoundingClientRect.bind(surface);
          const origHit = doc.elementFromPoint.bind(doc);
          if (hook === 'elementFromPoint') {
            doc.elementFromPoint = (x?: number, y?: number) => {
              Reflect.deleteProperty(doc, 'elementFromPoint');
              applyShift();
              return origHit(x, y);
            };
          } else {
            surface.getBoundingClientRect = () => {
              const first = origRect();
              applyShift();
              return first;
            };
          }
          const pressX = scenario === 'aisleToSwap' ? aisleRight : p0.x;
          const pressY = scenario === 'aisleToSwap' ? p1.y : p0.y;
          dispatch('pointerdown', pressX, pressY, id, { capture: true });
          Reflect.deleteProperty(doc, 'elementFromPoint');
          expect(shifted, `press-first-ran-${hook}-${scenario}`).toBe(true);
          expect(runtimeInput.placement.active, `press-first-inactive-${hook}-${scenario}`).toBe(
            false,
          );
          dispatch('pointerup', pressX, pressY, id, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.revision, `press-first-rev-${hook}-${scenario}`).toBe(0);
        }
      }

      // Direct drag pointerdown over an aisle shifted onto n0 in a later window capture listener
      // must keep normal camera panning instead of starting a placement swap.
      {
        const id = shiftId++;
        const n0Right = Math.floor(
          camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
        );
        const aisleNearN0 = n0Right + 2;
        const beforeCenterU = camera.centerU;
        let shifted = false;
        const shiftDown = () => {
          win.removeEventListener('pointerdown', shiftDown);
          shifted = true;
          surface.getBoundingClientRect = () =>
            ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
        };
        win.addEventListener('pointerdown', shiftDown, { capture: true });
        dispatch('pointerdown', aisleNearN0, p0.y, id, { capture: true });
        win.removeEventListener('pointerdown', shiftDown);
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(shifted, 'direct-aisle-shift-ran').toBe(true);
        expect(runtime.editor!.revision, 'direct-aisle-shift-rev').toBe(0);
        expect(camera.centerU, 'direct-aisle-shift-panned').not.toBe(beforeCenterU);
        camera.panBy((camera.centerU - beforeCenterU) * camera.zoom, 0);
      }

      // Programmatic setHover during armed pointerdown (in capturePress elementFromPoint or a
      // later window capture listener) must be preserved without overwriting hoveredId to n1.
      for (const where of ['elementFromPoint', 'capture'] as const) {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), `press-hover-frame-${where}`).toBe(16);
        let setRan = false;
        const origHit = doc.elementFromPoint.bind(doc);
        const setInCapture = () => {
          win.removeEventListener('pointerdown', setInCapture);
          setRan = true;
          controller.setHover('n2', 'programmatic');
        };
        if (where === 'elementFromPoint') {
          doc.elementFromPoint = (x?: number, y?: number) => {
            Reflect.deleteProperty(doc, 'elementFromPoint');
            setRan = true;
            controller.setHover('n2', 'programmatic');
            return origHit(x, y);
          };
        } else {
          win.addEventListener('pointerdown', setInCapture, { capture: true });
        }
        dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
        win.removeEventListener('pointerdown', setInCapture);
        Reflect.deleteProperty(doc, 'elementFromPoint');
        expect(setRan, `press-hover-ran-${where}`).toBe(true);
        expect(controller.hoveredId, `press-hover-kept-${where}`).toBe('n2');
        expect(runtimeInput.placement.active, `press-hover-active-${where}`).toBe(true);
        expect(runtime.editor!.cancel(), `press-hover-cancel-${where}`).toBe(true);
      }

      // Nested pointermove in captureMove (drag/armed/choice) with a later capture preventDefault
      // must clear hover without resurrecting it on prepareHover; without preventDefault, armed
      // updates hover synchronously.
      for (const mode of ['dragPrevented', 'armedPrevented', 'armedHover'] as const) {
        const id = shiftId++;
        const armedMode = mode !== 'dragPrevented';
        if (armedMode) {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `nested-cap-frame-${mode}`).toBe(16);
        } else {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `nested-cap-frame-${mode}`).toBe(16);
        }
        let nestedRan = false;
        const preventNested = (event: Event) => {
          win.removeEventListener('pointermove', preventNested);
          event.preventDefault();
        };
        const outerEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: armedMode ? 0 : 1,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
          getCoalescedEvents: () => {
            if (!nestedRan) {
              nestedRan = true;
              if (mode !== 'armedHover') {
                win.addEventListener('pointermove', preventNested, { capture: true });
              }
              dispatch('pointermove', p2.x, p2.y, id, {
                capture: true,
                buttons: armedMode ? 0 : 1,
              });
              win.removeEventListener('pointermove', preventNested);
            }
            return [];
          },
        });
        win.dispatchEvent(outerEvent, true);
        surface.dispatchEvent(outerEvent);
        expect(nestedRan, `nested-cap-ran-${mode}`).toBe(true);
        expect(runtimeInput.placement.active, `nested-cap-inactive-${mode}`).toBe(false);
        if (mode === 'armedHover') {
          expect(controller.hoveredId, 'nested-cap-armed-sync-hover').toBe('n2');
        } else {
          expect(controller.hoveredId, `nested-cap-cleared-${mode}`).toBeNull();
          expect(
            runtimeInput.prepareHover(camera, 'full', true),
            `nested-cap-no-resurrect-${mode}`,
          ).toBeUndefined();
        }
      }

      // Later window-capture cancel + preventDefault on held drag must clear hover (no prepareHover
      // resurrection), and cancel + editor.begin('n2') with buttons=0 must not feed stale move.
      for (const variant of ['preventedDrag', 'beginArmedZeroButtons'] as const) {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), `late-cancel-frame-${variant}`).toBe(16);
        const onLateMove = (event: Event) => {
          win.removeEventListener('pointermove', onLateMove);
          runtime.editor!.cancel();
          if (variant === 'preventedDrag') {
            event.preventDefault();
          } else {
            expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
          }
        };
        win.addEventListener('pointermove', onLateMove, { capture: true });
        dispatch('pointermove', p2.x, p2.y, id, {
          capture: true,
          buttons: variant === 'preventedDrag' ? 1 : 0,
        });
        win.removeEventListener('pointermove', onLateMove);
        if (variant === 'preventedDrag') {
          expect(controller.hoveredId, 'late-cancel-prevented-hover').toBeNull();
          expect(
            runtimeInput.prepareHover(camera, 'full', true),
            'late-cancel-prevented-no-resurrect',
          ).toBeUndefined();
        } else {
          expect(runtimeInput.placement.active, 'late-cancel-begin-active').toBe(true);
          expect(previews.at(-1), 'late-cancel-begin-preview').toMatchObject({
            nodeId: 'n2',
            target: null,
            reason: 'outside',
            swap: null,
          });
          expect(runtime.editor!.cancel(), 'late-cancel-begin-cancel').toBe(true);
        }
      }

      // Rejected pointerup calling editor.begin('n2') in onPreview(null) must not feed the old
      // release coordinates into the new armed gesture.
      for (const gestureKind of ['drag', 'choice'] as const) {
        const id = shiftId++;
        if (gestureKind === 'drag') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        } else {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
        }
        let begun = false;
        onPreviewHook = (value) => {
          if (value === null && !begun) {
            begun = true;
            onPreviewHook = undefined;
            expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
          }
        };
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        onPreviewHook = undefined;
        expect(begun, `rejected-up-begin-ran-${gestureKind}`).toBe(true);
        expect(runtimeInput.placement.active, `rejected-up-begin-active-${gestureKind}`).toBe(true);
        expect(previews.at(-1), `rejected-up-begin-preview-${gestureKind}`).toMatchObject({
          nodeId: 'n2',
          target: null,
          reason: 'outside',
          swap: null,
        });
        expect(showFrame(), `rejected-up-begin-markers-${gestureKind}`).toBe(4);
        expect(runtime.editor!.cancel(), `rejected-up-begin-cancel-${gestureKind}`).toBe(true);
        expect(runtime.editor!.revision, `rejected-up-begin-rev-${gestureKind}`).toBe(0);
      }

      // Idle capture-phase source probe must unwind on nested pointercancel, external focus
      // transfer, and late capture-phase editor.begin().
      {
        // (a) Nested pointercancel inside the first elementFromPoint of direct pointerdown.
        const id = shiftId++;
        let cancelled = false;
        const origHit = doc.elementFromPoint.bind(doc);
        doc.elementFromPoint = (x?: number, y?: number) => {
          Reflect.deleteProperty(doc, 'elementFromPoint');
          cancelled = true;
          dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
          return origHit(x, y);
        };
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        Reflect.deleteProperty(doc, 'elementFromPoint');
        expect(cancelled, 'direct-start-cancel-ran').toBe(true);
        expect(runtimeInput.placement.active, 'direct-start-cancel-inactive').toBe(false);
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'direct-start-cancel-markers').toBe(0);
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, 'direct-start-cancel-rev').toBe(0);
        // Reusing the same pointerId proves no zombie contact remained.
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        expect(runtimeInput.placement.active, 'direct-start-cancel-no-zombie').toBe(true);
        expect(runtime.editor!.cancel(), 'direct-start-cancel-cleanup').toBe(true);
      }
      {
        // (b) External focus transfer inside the first elementFromPoint of direct pointerdown.
        const id = shiftId++;
        const externalButton = new MiniElement();
        externalButton.ownerDocument = doc;
        doc.activeElement = null;
        let focusedExternal = false;
        const origHit = doc.elementFromPoint.bind(doc);
        doc.elementFromPoint = (x?: number, y?: number) => {
          Reflect.deleteProperty(doc, 'elementFromPoint');
          focusedExternal = true;
          doc.activeElement = externalButton;
          doc.dispatchEvent(new Event('focusin'), true);
          return origHit(x, y);
        };
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        Reflect.deleteProperty(doc, 'elementFromPoint');
        expect(focusedExternal, 'direct-start-focus-ran').toBe(true);
        expect(doc.activeElement, 'direct-start-focus-kept').toBe(externalButton);
        expect(surface.captured.has(id), 'direct-start-focus-no-capture').toBe(false);
        expect(runtimeInput.placement.active, 'direct-start-focus-inactive').toBe(false);
        doc.activeElement = surface;
      }
      {
        // (d) Late capture-phase editor.begin() after idle captureSource must not hijack the
        // idle pointerdown into a choice press for the new armed gesture.
        const id = shiftId++;
        let begunLate = false;
        const beginLate = () => {
          win.removeEventListener('pointerdown', beginLate);
          begunLate = true;
          surface.getBoundingClientRect = () =>
            ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        };
        win.addEventListener('pointerdown', beginLate, { capture: true });
        dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
        win.removeEventListener('pointerdown', beginLate);
        expect(begunLate, 'direct-late-begin-ran').toBe(true);
        expect(runtimeInput.placement.active, 'direct-late-begin-active').toBe(true);
        expect(surface.captured.has(id), 'direct-late-begin-no-capture').toBe(false);
        expect(showFrame(), 'direct-late-begin-markers').toBe(4);
        dispatch('pointerup', aisleRight, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtime.editor!.revision, 'direct-late-begin-rev').toBe(0);
        expect(runtime.editor!.cancel(), 'direct-late-begin-cancel').toBe(true);
      }

      // Captured source hit mismatch must reject false tap selection (while still allowing a
      // normal click on an unshifted locked node).
      {
        const n0Right = Math.floor(
          camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
        );
        const aisleNearN0 = n0Right + 2;
        for (const variant of ['aisleToNode', 'nodeToNode'] as const) {
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          const pressX = variant === 'aisleToNode' ? aisleNearN0 : p0.x;
          const pressY = p0.y;
          const shiftX = variant === 'aisleToNode' ? 3 : -120;
          let shifted = false;
          const origHit = doc.elementFromPoint.bind(doc);
          doc.elementFromPoint = (x?: number, y?: number) => {
            Reflect.deleteProperty(doc, 'elementFromPoint');
            shifted = true;
            surface.getBoundingClientRect = () =>
              ({
                left: shiftX,
                top: 0,
                right: 600 + shiftX,
                bottom: 600,
                width: 600,
                height: 600,
              }) as DOMRect;
            return origHit(x, y);
          };
          dispatch('pointerdown', pressX, pressY, id, { capture: true });
          Reflect.deleteProperty(doc, 'elementFromPoint');
          dispatch('pointerup', pressX, pressY, id, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(shifted, `shift-tap-ran-${variant}`).toBe(true);
          expect(controller.selection, `shift-tap-selection-${variant}`).toEqual(['n2']);
        }
        // Positive control: clicking a stationary locked node still selects it.
        const lockedId = shiftId++;
        onCanMove = () => false;
        dispatch('pointerdown', p0.x, p0.y, lockedId, { capture: true });
        dispatch('pointerup', p0.x, p0.y, lockedId, { capture: true });
        onCanMove = undefined;
        expect(controller.selection, 'locked-node-tap-selects').toEqual(['n0']);
        controller.clearSelection('programmatic');
      }

      // Direct pointerdown over an occluded pixel (contains=false, exposedPixel=null) shifted
      // onto an open pixel of the same node in a later window capture listener must pan instead
      // of starting a swap.
      {
        const id = shiftId++;
        const beforeU = camera.centerU;
        hidePixelNear = { x: p0.x, y: p0.y, radius: 4 };
        let shifted = false;
        const shiftOccluded = () => {
          win.removeEventListener('pointerdown', shiftOccluded);
          shifted = true;
          surface.getBoundingClientRect = () =>
            ({ left: -8, top: 0, right: 592, bottom: 600, width: 600, height: 600 }) as DOMRect;
        };
        win.addEventListener('pointerdown', shiftOccluded, { capture: true });
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        win.removeEventListener('pointerdown', shiftOccluded);
        dispatch('pointermove', insideN1 - 8, p1.y, id, { capture: true });
        expect(showFrame(), 'occluded-source-shift-markers').toBe(0);
        dispatch('pointerup', insideN1 - 8, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        hidePixelNear = undefined;
        expect(shifted, 'occluded-source-shift-ran').toBe(true);
        expect(runtime.editor!.revision, 'occluded-source-shift-rev').toBe(0);
        expect(camera.centerU, 'occluded-source-shift-panned').not.toBe(beforeU);
        camera.panBy((camera.centerU - beforeU) * camera.zoom, 0);
      }

      // Armed pointerdown must reuse the measured rect through startTap -> press (eliminating
      // redundant getBoundingClientRect calls in press's first locate) and avoid duplicate
      // elementFromPoint probes on the same preferred target pixel in pairVisible.
      {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), 'down-reuse-frame').toBe(16);
        const origRect = surface.getBoundingClientRect.bind(surface);
        const origHit = doc.elementFromPoint.bind(doc);
        let rectCalls = 0;
        let hitCalls = 0;
        let targetPixelHits = 0;
        let policySawRect = -1;
        let policySawHit = -1;
        let policySawTargetPixelHits = -1;
        surface.getBoundingClientRect = () => {
          rectCalls++;
          return origRect();
        };
        doc.elementFromPoint = (x?: number, y?: number) => {
          hitCalls++;
          if (x === p1.x && y === p1.y) {
            targetPixelHits++;
          }
          return origHit(x, y);
        };
        onCanMove = () => {
          if (policySawRect < 0) {
            policySawRect = rectCalls;
            policySawHit = hitCalls;
            policySawTargetPixelHits = targetPixelHits;
          }
          return true;
        };
        dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
        onCanMove = undefined;
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        Reflect.deleteProperty(doc, 'elementFromPoint');
        // 1 in capturePress + 1 in surface down() + 1 in pre-policy owns() (0 inside press locate).
        expect(policySawRect, 'armed-down-rect-before-policy').toBe(3);
        // 1 capturePress allowsPoint + 10 locate + 1 down allowsPoint + 10 locate + 1 pre-policy owns.
        expect(policySawHit, 'armed-down-hit-before-policy').toBe(23);
        // Exactly 5 target-pixel probes (capturePress allowsPoint + pairVisible, down allowsPoint +
        // pairVisible, pre-policy owns): participantVisible reuses pairVisible's verified pixel.
        expect(policySawTargetPixelHits, 'armed-down-target-pixel-hits').toBe(5);
        // Total across the full press: 3 pre-policy + 3 post-policy owns() + 1 post-policy
        // resample + 1 final hover refresh (down from 19 before reusing downRect).
        expect(rectCalls, 'armed-down-rect-total').toBe(8);
        expect(runtime.editor!.cancel(), 'armed-down-reuse-cancel').toBe(true);
      }

      // Direct pointerdown where a late window-capture listener calls setHover() must preserve
      // the programmatic hover without leaving hoverPending=true and still record the press
      // coordinates for subsequent prepareHover() checks.
      for (const priorState of ['blurred', 'hoveredN1'] as const) {
        const id = shiftId++;
        if (priorState === 'blurred') {
          surface.dispatchEvent(new Event('blur'));
        } else {
          dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
          expect(controller.hoveredId, 'direct-hover-prior-n1').toBe('n1');
        }
        const setLateHover = () => {
          win.removeEventListener('pointerdown', setLateHover);
          controller.setHover('n2', 'programmatic');
        };
        win.addEventListener('pointerdown', setLateHover, { capture: true });
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        win.removeEventListener('pointerdown', setLateHover);
        expect(controller.hoveredId, `direct-keepHover-id-${priorState}`).toBe('n2');
        expect(runtimeInput.hoverPending, `direct-keepHover-pending-${priorState}`).toBe(false);
        expect(runtime.editor!.cancel(), `direct-keepHover-cancel-${priorState}`).toBe(true);
        const repicked = runtimeInput.prepareHover(camera, 'full', true);
        expect(
          repicked && 'id' in repicked ? repicked.id : null,
          `direct-keepHover-repick-${priorState}`,
        ).toBe('n0');
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
      }

      // Second contact arriving during an active drag with a shown swap must interrupt
      // immediately without calling getBoundingClientRect() first (preventing a nested
      // pointerup inside getBoundingClientRect() from committing the swap).
      {
        const id1 = shiftId++;
        const id2 = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id1, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id1, { capture: true });
        expect(showFrame(), 'second-contact-drag-frame').toBe(16);
        let rectReadsOnSecondDown = 0;
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          rectReadsOnSecondDown++;
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          dispatch('pointerup', insideN1, p1.y, id1, { capture: true });
          return origRect();
        };
        const secondDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
          pointerId: id2,
          pointerType: 'touch',
          isPrimary: false,
          button: 0,
          buttons: 1,
          clientX: aisleRight,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        win.dispatchEvent(secondDown, true);
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(rectReadsOnSecondDown, 'second-contact-no-capture-rect').toBe(0);
        expect(runtimeInput.placement.active, 'second-contact-interrupted').toBe(false);
        surface.dispatchEvent(secondDown);
        dispatch('pointerup', insideN1, p1.y, id1, { capture: true });
        dispatch('pointerup', aisleRight, p1.y, id2, { capture: true });
        expect(runtime.editor!.revision, 'second-contact-drag-rev').toBe(0);
      }

      // Stopping propagation on lostpointercapture or firing nested pointerup inside a later
      // capture listener on pointercancel must immediately revoke an active drag/choice swap.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const variant of ['stoppedLostCapture', 'nestedUpOnCancel'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          expect(showFrame(), `capture-cancel-frame-${gestureKind}-${variant}`).toBe(16);
          surface.captured.delete(id);
          const cancelType =
            variant === 'stoppedLostCapture' ? 'lostpointercapture' : 'pointercancel';
          const cancelEv = Object.assign(new Event(cancelType, { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: insideN1,
            clientY: p1.y,
            composedPath: () => [doc.hitTarget, surface],
          });
          let nestedRan = false;
          const afterCancel = () => {
            win.removeEventListener(cancelType, afterCancel);
            nestedRan = true;
            if (variant === 'nestedUpOnCancel') {
              dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            }
          };
          win.addEventListener(cancelType, afterCancel, { capture: true });
          // Deliver only to window capture (simulating stopPropagation before surface).
          win.dispatchEvent(cancelEv, true);
          win.removeEventListener(cancelType, afterCancel);
          expect(nestedRan, `capture-cancel-hook-${gestureKind}-${variant}`).toBe(true);
          expect(
            runtimeInput.placement.active,
            `capture-cancel-revoked-${gestureKind}-${variant}`,
          ).toBe(false);
          if (variant === 'stoppedLostCapture') {
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          }
          expect(runtime.editor!.revision, `capture-cancel-rev-${gestureKind}-${variant}`).toBe(0);
        }
      }

      // Direct-frame snapshot purity:
      // (a) Preview mask removal advancing frameId inside getBoundingClientRect() must not admit
      //     the newly exposed node as drag source or armed choice target.
      for (const gestureKind of ['drag', 'choice'] as const) {
        const beforeU = camera.centerU;
        const beforeV = camera.centerV;
        const id = shiftId++;
        const covered = gestureKind === 'drag' ? p0 : { x: insideN1, y: p1.y };
        hidePixelNear = { x: covered.x, y: covered.y, radius: 40 };
        if (gestureKind === 'choice') {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        }
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          hidePixelNear = undefined;
          directFrameId++;
          return origRect();
        };
        dispatch('pointerdown', covered.x, covered.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        hidePixelNear = undefined;
        if (gestureKind === 'drag') {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        }
        expect(showFrame(), `direct-frame-mask-markers-${gestureKind}`).toBe(0);
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, `direct-frame-mask-rev-${gestureKind}`).toBe(0);
        camera.panBy(
          (camera.centerU - beforeU) * camera.zoom,
          (camera.centerV - beforeV) * camera.zoom,
        );
      }

      // (b) Unshown presentation (presentedView === null) committing inside getBoundingClientRect()
      //     must not admit drag or tap selection on mouse, Shift+mouse, touch, or pen.
      for (const variant of ['drag', 'mouseTap', 'shiftMouse', 'touch', 'pen'] as const) {
        const beforeU = camera.centerU;
        const beforeV = camera.centerV;
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        directPresentedVisible = false;
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          directPresentedVisible = true;
          directFrameId++;
          return origRect();
        };
        const pointerType = variant === 'touch' || variant === 'pen' ? variant : 'mouse';
        const shiftKey = variant === 'shiftMouse';
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType, shiftKey });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        directPresentedVisible = true;
        if (variant === 'drag') {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'direct-unshown-drag-markers').toBe(0);
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          expect(runtime.editor!.revision, 'direct-unshown-drag-rev').toBe(0);
        } else {
          dispatch('pointerup', p0.x, p0.y, id, { capture: true, pointerType, shiftKey });
          expect(controller.selection, `direct-unshown-tap-sel-${variant}`).toEqual(['n2']);
        }
        camera.panBy(
          (camera.centerU - beforeU) * camera.zoom,
          (camera.centerV - beforeV) * camera.zoom,
        );
        controller.clearSelection('programmatic');
      }

      // (b) Explicit pointercancel during surface.releasePointerCapture() aborts drag, choice,
      //     and tap, while normal lostpointercapture during releasePointerCapture() still commits.
      for (const gestureKind of ['drag', 'choice', 'penTap'] as const) {
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        if (gestureKind === 'drag') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `release-capture-cancel-frame-${gestureKind}`).toBe(16);
        } else if (gestureKind === 'choice') {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `release-capture-cancel-frame-${gestureKind}`).toBe(16);
        } else {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType: 'pen' });
        }
        const origRelease = surface.releasePointerCapture.bind(surface);
        let cancelDuringRelease = false;
        surface.releasePointerCapture = (pid: number) => {
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          origRelease(pid);
          cancelDuringRelease = true;
          dispatch('pointercancel', insideN1, p1.y, pid, {
            capture: true,
            pointerType: gestureKind === 'penTap' ? 'pen' : 'mouse',
          });
        };
        dispatch('pointerup', gestureKind === 'penTap' ? p0.x : insideN1, p1.y, id, {
          capture: true,
          pointerType: gestureKind === 'penTap' ? 'pen' : 'mouse',
        });
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        expect(cancelDuringRelease, `release-capture-cancel-ran-${gestureKind}`).toBe(true);
        expect(runtime.editor!.revision, `release-capture-cancel-rev-${gestureKind}`).toBe(0);
        expect(
          runtimeInput.placement.active,
          `release-capture-cancel-inactive-${gestureKind}`,
        ).toBe(false);
        expect(controller.selection, `release-capture-cancel-sel-${gestureKind}`).toEqual(['n2']);
        controller.clearSelection('programmatic');
      }

      // (c) Stopped lostpointercapture on non-action taps (Shift+mouse, touch, pen) ends the
      //     contact immediately so a later pointerup does not select the node.
      for (const variant of ['shiftMouse', 'touch', 'pen'] as const) {
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        const pointerType = variant === 'shiftMouse' ? 'mouse' : variant;
        const shiftKey = variant === 'shiftMouse';
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType, shiftKey });
        surface.captured.delete(id);
        const lostEv = Object.assign(new Event('lostpointercapture', { cancelable: true }), {
          pointerId: id,
          pointerType,
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
          composedPath: () => [doc.hitTarget, surface],
        });
        // Deliver window capture only (simulating stopPropagation before surface).
        win.dispatchEvent(lostEv, true);
        dispatch('pointerup', p0.x, p0.y, id, { capture: true, pointerType, shiftKey });
        expect(controller.selection, `stopped-lostcapture-tap-sel-${variant}`).toEqual(['n2']);
        expect(runtime.editor!.begin('n0'), `stopped-lostcapture-unblocked-${variant}`).toEqual({
          ok: true,
        });
        expect(runtime.editor!.cancel(), `stopped-lostcapture-cleanup-${variant}`).toBe(true);
        controller.clearSelection('programmatic');
      }

      // (f) Zero Set allocations during active pan moves and zero WeakMap.set writes during idle
      //     window pointerup events.
      {
        const beforeU = camera.centerU;
        const beforeV = camera.centerV;
        const id = shiftId++;
        const OrigSet = globalThis.Set;
        let setCount = 0;
        class CountingSet<T> extends OrigSet<T> {
          constructor(values?: readonly T[] | Iterable<T> | null) {
            super(values);
            setCount++;
          }
        }
        try {
          dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
          globalThis.Set = CountingSet;
          for (let i = 0; i < 20; i++) {
            dispatch('pointermove', aisleRight + i, p1.y, id, { capture: true });
          }
          globalThis.Set = OrigSet;
          dispatch('pointerup', aisleRight + 20, p1.y, id, { capture: true });
          const wmDesc = Object.getOwnPropertyDescriptor(WeakMap.prototype, 'set')!;
          const origWmSet = wmDesc.value as (
            this: WeakMap<WeakKey, unknown>,
            key: WeakKey,
            value: unknown,
          ) => WeakMap<WeakKey, unknown>;
          let weakMapTotal = 0;
          let deferredIdleWrites = 0;
          const idleUps: WeakKey[] = [];
          Object.defineProperty(WeakMap.prototype, 'set', {
            ...wmDesc,
            value(this: WeakMap<WeakKey, unknown>, key: WeakKey, value: unknown) {
              weakMapTotal++;
              if (idleUps.includes(key)) {
                deferredIdleWrites++;
              }
              return origWmSet.call(this, key, value);
            },
          });
          try {
            for (const evType of ['pointermove', 'pointerup', 'pointercancel'] as const) {
              for (let i = 0; i < 20; i++) {
                const idleEv = Object.assign(new Event(evType, { cancelable: true }), {
                  pointerId: shiftId++,
                  pointerType: 'mouse',
                  isPrimary: true,
                  button: 0,
                  buttons: 0,
                  clientX: aisleRight,
                  clientY: p1.y,
                  altKey: false,
                  ctrlKey: false,
                  metaKey: false,
                  shiftKey: false,
                  composedPath: () => [doc.hitTarget, surface],
                });
                idleUps.push(idleEv);
                win.dispatchEvent(idleEv, true);
                surface.dispatchEvent(idleEv);
              }
            }
            expect(weakMapTotal, 'idle-pointer-zero-weakmap-writes').toBe(0);
            // Subsequent pointerdown after completed idle events must not incur deferred
            // WeakMap writes for those prior events.
            dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
            expect(deferredIdleWrites, 'post-idle-down-zero-deferred-writes').toBe(0);
            dispatch('pointerup', aisleRight, p1.y, id, { capture: true });
          } finally {
            Object.defineProperty(WeakMap.prototype, 'set', wmDesc);
          }
        } finally {
          globalThis.Set = OrigSet;
        }
        expect(setCount, 'pan-move-zero-set-allocations').toBe(0);
        camera.panBy(
          (camera.centerU - beforeU) * camera.zoom,
          (camera.centerV - beforeV) * camera.zoom,
        );
      }

      // (k) detach() synchronously aborts pendingCapture listeners before the returned release
      //     thunk runs, and throwing releasePointerCapture on contact 1 still releases contact 2.
      {
        const id = shiftId++;
        const baseListeners = [
          win.listenerCount('pointermove'),
          win.listenerCount('pointerup'),
          win.listenerCount('pointercancel'),
        ];
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), 'detach-pending-abort-frame').toBe(16);
        dispatch('pointerdown', insideN1, p1.y, id, { capture: true, trusted: true });
        expect(
          [
            win.listenerCount('pointermove'),
            win.listenerCount('pointerup'),
            win.listenerCount('pointercancel'),
          ],
          'detach-pending-registered',
        ).toEqual(baseListeners.map((n) => n + 1));
        const deferredRelease: (() => void)[] = [];
        runtimeInput.detach(true, deferredRelease);
        expect(
          [
            win.listenerCount('pointermove'),
            win.listenerCount('pointerup'),
            win.listenerCount('pointercancel'),
          ],
          'detach-pending-listeners-removed-synchronously',
        ).toEqual(baseListeners);
        let hasCaptureCalls = 0;
        const origHasCapture = surface.hasPointerCapture.bind(surface);
        surface.hasPointerCapture = (pid: number) => {
          hasCaptureCalls++;
          return origHasCapture(pid);
        };
        dispatch('pointermove', aisleRight, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'hasPointerCapture');
        expect(hasCaptureCalls, 'detach-pending-aborted-synchronously').toBe(0);
        for (const fn of deferredRelease) {
          fn();
        }
        expect(surface.captured.has(id), 'detach-pending-released').toBe(false);
      }
      {
        const id1 = shiftId++;
        const id2 = shiftId++;
        dispatch('pointerdown', aisleRight, p1.y, id1, { capture: true, pointerType: 'touch' });
        dispatch('pointerdown', p0.x, p0.y, id2, { capture: true, pointerType: 'touch' });
        expect(surface.captured.has(id1), 'detach-multi-cap1').toBe(true);
        expect(surface.captured.has(id2), 'detach-multi-cap2').toBe(true);
        const origRelease = surface.releasePointerCapture.bind(surface);
        surface.releasePointerCapture = (pid: number) => {
          if (pid === id1) {
            throw new Error('release contact 1 failure');
          }
          origRelease(pid);
        };
        const deferredRelease: (() => void)[] = [];
        runtimeInput.detach(true, deferredRelease);
        expect(() => {
          for (const fn of deferredRelease) {
            fn();
          }
        }, 'detach-multi-rethrows-first').toThrow('release contact 1 failure');
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        expect(surface.captured.has(id2), 'detach-multi-released-contact2').toBe(false);
        surface.captured.delete(id1);
      }

      // (n) A stopped drag pointermove revokes the prior swap pair across the next frame
      //     rather than re-showing the stale pair from previous coordinates.
      {
        const id = shiftId++;
        const p2 = pt('n2');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'stopped-drag-initial-frame').toBe(16);
        expect(runtimeInput.placement.snapshotRelease()?.shown, 'stopped-drag-initial-shown').toBe(
          true,
        );
        const stopNext = (ev: Event) => {
          win.removeEventListener('pointermove', stopNext);
          ev.stopPropagation();
        };
        win.addEventListener('pointermove', stopNext, { capture: true });
        dispatch('pointermove', p2.x, p2.y, id, { capture: true });
        win.removeEventListener('pointermove', stopNext);
        expect(runtimeInput.placement.snapshotRelease()?.shown, 'stopped-drag-revoked').toBe(false);
        expect(showFrame(), 'stopped-drag-next-frame-source-only').toBe(4);
        expect(
          runtimeInput.placement.snapshotRelease()?.shown,
          'stopped-drag-still-unshown-before-flush',
        ).toBe(false);
        runtimeInput.placement.flush();
        expect(previews.at(-1)?.swap ?? null, 'stopped-drag-preview-cleared').toBeNull();
        expect(runtimeInput.placement.snapshotRelease()?.shown, 'stopped-drag-still-unshown').toBe(
          false,
        );
        dispatch('pointerup', p2.x, p2.y, id, { capture: true });
        expect(runtime.editor!.revision, 'stopped-drag-no-commit').toBe(0);
      }

      // (q) Revoked swap invariants: intermediate frame keeps intentPair so release on an
      //     empty slot cannot turn a revoked swap into a free move (positive explicit-move
      //     control runs with the committing controls below), stopped moves before the first
      //     frame revoke unshown swap intents in drag and armed modes, and returning to the
      //     same swap between prepare/commit and flush re-invalidates so the swap redraws.
      {
        const emptySlot = camera.project(1.5, 3.5, 0, { x: 0, y: 0 });
        expect(
          pickScene(scene, camera, emptySlot.x, emptySlot.y, 'full')?.kind,
          'revoked-move-slot-open',
        ).toBe('container');
        const p2 = pt('n2');
        {
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'revoked-move-frame-false').toBe(16);
          const stopNext = (ev: Event) => {
            win.removeEventListener('pointermove', stopNext);
            ev.stopPropagation();
          };
          win.addEventListener('pointermove', stopNext, { capture: true });
          dispatch('pointermove', p2.x, p2.y, id, { capture: true });
          win.removeEventListener('pointermove', stopNext);
          expect(showFrame(), 'revoked-move-source-only-false').toBe(4);
          runtimeInput.placement.flush();
          dispatch('pointerup', emptySlot.x, emptySlot.y, id, { capture: true });
          expect(showFrame(), 'revoked-move-blocked-frame').toBe(0);
          runtimeInput.placement.flush();
          expect(runtime.editor!.revision, 'revoked-move-blocked-rev').toBe(0);
        }
        for (const mode of ['drag', 'armed'] as const) {
          const id = shiftId++;
          if (mode === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          }
          expect(previews.at(-1)?.swap?.[1]?.nodeId, `unshown-revoke-intent-${mode}`).toBe('n1');
          const stopNext = (ev: Event) => {
            win.removeEventListener('pointermove', stopNext);
            ev.stopPropagation();
          };
          win.addEventListener('pointermove', stopNext, { capture: true });
          dispatch('pointermove', p2.x, p2.y, id, {
            capture: true,
            buttons: mode === 'drag' ? 1 : 0,
          });
          win.removeEventListener('pointermove', stopNext);
          expect(showFrame(), `unshown-revoke-frame-${mode}`).toBe(4);
          runtimeInput.placement.flush();
          expect(previews.at(-1)?.swap ?? null, `unshown-revoke-preview-${mode}`).toBeNull();
          expect(
            runtimeInput.placement.snapshotRelease()?.shown,
            `unshown-revoke-shown-${mode}`,
          ).toBe(false);
          if (mode === 'drag') {
            dispatch('pointerup', p2.x, p2.y, id, { capture: true });
          } else {
            expect(runtime.editor!.cancel(), 'unshown-revoke-armed-cleanup').toBe(true);
          }
          expect(runtime.editor!.revision, `unshown-revoke-rev-${mode}`).toBe(0);
        }
        // Returning onto the same swap target after prepare+commit (before flush) must re-invalidate.
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'revoked-return-frame1').toBe(16);
          const stopNext = (ev: Event) => {
            win.removeEventListener('pointermove', stopNext);
            ev.stopPropagation();
          };
          win.addEventListener('pointermove', stopNext, { capture: true });
          dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', stopNext);
          expect(showFrame(), 'revoked-return-frame2').toBe(4);
          const beforeRev = runtimeInput.placement.snapshotRelease()!.revision;
          const beforeInvalidates = invalidate.mock.calls.length;
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(
            runtimeInput.placement.snapshotRelease()!.revision,
            'revoked-return-invalidated',
          ).toBeGreaterThan(beforeRev);
          expect(invalidate.mock.calls.length, 'revoked-return-host-invalidated').toBeGreaterThan(
            beforeInvalidates,
          );
          runtimeInput.placement.flush();
          expect(showFrame(), 'revoked-return-frame3').toBe(16);
          expect(runtimeInput.placement.snapshotRelease()?.shown, 'revoked-return-reshown').toBe(
            true,
          );
          expect(runtime.editor!.cancel(), 'revoked-return-cleanup').toBe(true);
        }
      }

      // (r) Capture-to-surface ownership, revocation, focus, and idle hover regressions:
      {
        const emptySlot = camera.project(1.5, 3.5, 0, { x: 0, y: 0 });
        const p2 = pt('n2');

        // 1. Unmatched armed/active pointerup & pointercancel must not terminate or commit a
        //    contact created later in capture with the same pointerId, nor feed a new begin().
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', emptySlot.x, emptySlot.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'armed-unmatched-up-frame').toBe(8);
          let spawned = false;
          const spawnDown = () => {
            win.removeEventListener('pointerup', spawnDown);
            spawned = true;
            dispatch('pointerdown', emptySlot.x, emptySlot.y, id, { capture: true });
          };
          win.addEventListener('pointerup', spawnDown, { capture: true });
          dispatch('pointerup', emptySlot.x, emptySlot.y, id, { capture: true });
          win.removeEventListener('pointerup', spawnDown);
          expect(spawned, 'armed-unmatched-up-spawned').toBe(true);
          expect(showFrame(), 'armed-unmatched-up-still-shown').toBe(8);
          runtimeInput.placement.flush();
          expect(runtime.editor!.revision, 'armed-unmatched-up-no-commit').toBe(0);
          expect(runtimeInput.placement.active, 'armed-unmatched-up-active').toBe(true);
          expect(surface.captured.has(id), 'armed-unmatched-up-captured').toBe(true);
          expect(runtime.editor!.cancel(), 'armed-unmatched-up-cleanup').toBe(true);
        }
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'armed-up-rebegin-frame').toBe(16);
          const rebegin = () => {
            win.removeEventListener('pointerup', rebegin);
            expect(runtime.editor!.cancel()).toBe(true);
            expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
          };
          win.addEventListener('pointerup', rebegin, { capture: true });
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          win.removeEventListener('pointerup', rebegin);
          expect(showFrame(), 'armed-up-rebegin-source-only').toBe(4);
          expect(runtime.editor!.cancel(), 'armed-up-rebegin-cleanup').toBe(true);
        }
        {
          const id1 = shiftId++;
          const id2 = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id1, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id1, { capture: true });
          expect(showFrame(), 'active-unmatched-up-frame').toBe(16);
          const swapContact = () => {
            win.removeEventListener('pointerup', swapContact);
            expect(runtime.editor!.cancel()).toBe(true);
            dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
          };
          win.addEventListener('pointerup', swapContact, { capture: true });
          dispatch('pointerup', emptySlot.x, emptySlot.y, id2, { capture: true });
          win.removeEventListener('pointerup', swapContact);
          expect(showFrame(), 'active-unmatched-up-no-free').toBe(0);
          runtimeInput.placement.flush();
          expect(runtime.editor!.revision, 'active-unmatched-up-rev').toBe(0);
          expect(surface.captured.has(id2), 'active-unmatched-up-id2-alive').toBe(true);
          expect(runtime.editor!.cancel(), 'active-unmatched-up-cleanup').toBe(true);
        }
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          const spawnOnCancel = () => {
            win.removeEventListener('pointercancel', spawnOnCancel);
            dispatch('pointerdown', emptySlot.x, emptySlot.y, id, { capture: true });
          };
          win.addEventListener('pointercancel', spawnOnCancel, { capture: true });
          dispatch('pointercancel', emptySlot.x, emptySlot.y, id, { capture: true });
          win.removeEventListener('pointercancel', spawnOnCancel);
          expect(runtimeInput.placement.active, 'armed-unmatched-cancel-alive').toBe(true);
          expect(surface.captured.has(id), 'armed-unmatched-cancel-captured').toBe(true);
          expect(runtime.editor!.cancel(), 'armed-unmatched-cancel-cleanup').toBe(true);
        }

        // 2. Capture-to-surface pointerdown invalidation on pointercancel / blur+refocus,
        //    second-contact cancellation, and usable(rect) throwing onPreview.
        for (const mode of ['direct', 'armed'] as const) {
          for (const cause of ['cancel', 'blurRefocus'] as const) {
            const id = shiftId++;
            controller.select('n2', 'replace', 'programmatic');
            if (mode === 'armed') {
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              expect(showFrame(), `pending-down-frame-${mode}-${cause}`).toBe(16);
            }
            const interruptBetween = () => {
              win.removeEventListener('pointerdown', interruptBetween);
              if (cause === 'cancel') {
                dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
              } else {
                surface.dispatchEvent(new Event('blur'));
                doc.activeElement = surface;
              }
            };
            win.addEventListener('pointerdown', interruptBetween, { capture: true });
            dispatch('pointerdown', mode === 'armed' ? insideN1 : p0.x, p0.y, id, {
              capture: true,
            });
            win.removeEventListener('pointerdown', interruptBetween);
            expect(runtimeInput.placement.active, `pending-down-inactive-${mode}-${cause}`).toBe(
              false,
            );
            expect(surface.captured.has(id), `pending-down-no-capture-${mode}-${cause}`).toBe(
              false,
            );
            dispatch('pointerup', mode === 'armed' ? insideN1 : p0.x, p0.y, id, { capture: true });
            expect(runtime.editor!.revision, `pending-down-rev-${mode}-${cause}`).toBe(0);
            expect(controller.selection, `pending-down-sel-${mode}-${cause}`).toEqual(['n2']);
            controller.clearSelection('programmatic');
          }
        }
        for (const variant of ['cancelShift', 'blurBegin'] as const) {
          const touchId = shiftId++;
          const mouseId = shiftId++;
          dispatch('pointerdown', aisleRight, p1.y, touchId, {
            capture: true,
            pointerType: 'touch',
          });
          const midCapture = () => {
            win.removeEventListener('pointerdown', midCapture);
            if (variant === 'cancelShift') {
              dispatch('pointercancel', aisleRight, p1.y, touchId, {
                capture: true,
                pointerType: 'touch',
              });
              surface.getBoundingClientRect = () =>
                ({ left: 60, top: 0, right: 660, bottom: 600, width: 600, height: 600 }) as DOMRect;
            } else {
              surface.dispatchEvent(new Event('blur'));
              doc.activeElement = surface;
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            }
          };
          win.addEventListener('pointerdown', midCapture, { capture: true });
          controller.select('n2', 'replace', 'programmatic');
          dispatch('pointerdown', variant === 'cancelShift' ? p0.x + 60 : insideN1, p1.y, mouseId, {
            capture: true,
          });
          win.removeEventListener('pointerdown', midCapture);
          if (variant === 'cancelShift') {
            expect(runtimeInput.placement.active, 'multi-contact-cancel-inactive').toBe(false);
            expect(runtimeInput.trackingPress, 'multi-contact-cancel-no-tap').toBe(false);
            dispatch('pointerup', p0.x + 60, p1.y, mouseId, { capture: true });
            expect(controller.selection, 'multi-contact-cancel-keeps-selection').toEqual(['n2']);
          } else {
            expect(showFrame(), 'multi-contact-blur-source-only').toBe(4);
            dispatch('pointerup', insideN1, p1.y, mouseId, { capture: true });
            expect(runtime.editor!.cancel(), 'multi-contact-blur-cleanup').toBe(true);
          }
          controller.clearSelection('programmatic');
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.revision, `multi-contact-rev-${variant}`).toBe(0);
        }
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'usable-throw-frame').toBe(16);
          const collapseBetween = () => {
            win.removeEventListener('pointerdown', collapseBetween);
            surface.getBoundingClientRect = () =>
              ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
          };
          onPreviewHook = (value) => {
            if (value?.reason === 'cancelled') {
              onPreviewHook = undefined;
              throw new Error('collapsed preview failure');
            }
          };
          win.addEventListener('pointerdown', collapseBetween, { capture: true });
          const ev = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(ev, true);
          win.removeEventListener('pointerdown', collapseBetween);
          expect(() => surface.dispatchEvent(ev), 'usable-throw-propagates').toThrow(
            'collapsed preview failure',
          );
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          onPreviewHook = undefined;
          // startingId must be unwound so begin() and the next click succeed.
          expect(runtime.editor!.begin('n0'), 'usable-throw-begin-recovers').toEqual({ ok: true });
          expect(runtime.editor!.cancel(), 'usable-throw-cleanup').toBe(true);
        }

        // 3. Stationary pointerdown after revokeSwap + flush + surface shift onto free slot,
        //    and stopped pointermove inside first canSwap.
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'stationary-revoked-frame1').toBe(16);
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
          const stopMove = (ev: Event) => {
            win.removeEventListener('pointermove', stopMove);
            ev.stopPropagation();
          };
          win.addEventListener('pointermove', stopMove, { capture: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', stopMove);
          expect(showFrame(), 'stationary-revoked-frame2').toBe(4);
          runtimeInput.placement.flush();
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          expect(showFrame(), 'stationary-revoked-cancelled').toBe(0);
          runtimeInput.placement.flush();
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.revision, 'stationary-revoked-rev').toBe(0);
        }
        for (const mode of ['drag', 'armed'] as const) {
          const id = shiftId++;
          if (mode === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          }
          let nestedSent = false;
          onCanSwap = () => {
            if (!nestedSent) {
              nestedSent = true;
              onCanSwap = undefined;
              const stopNested = (ev: Event) => {
                win.removeEventListener('pointermove', stopNested);
                ev.stopPropagation();
              };
              win.addEventListener('pointermove', stopNested, { capture: true });
              dispatch('pointermove', p2.x, p2.y, id, {
                capture: true,
                buttons: mode === 'drag' ? 1 : 0,
              });
              win.removeEventListener('pointermove', stopNested);
            }
          };
          dispatch('pointermove', insideN1, p1.y, id, {
            capture: true,
            buttons: mode === 'drag' ? 1 : 0,
          });
          onCanSwap = undefined;
          expect(nestedSent, `stopped-in-canswap-ran-${mode}`).toBe(true);
          expect(showFrame(), `stopped-in-canswap-no-arrows-${mode}`).toBe(0);
          if (mode === 'drag') {
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          }
          expect(runtime.editor!.revision, `stopped-in-canswap-rev-${mode}`).toBe(0);
        }

        // 4. Late capture setHover() on idle pointermove/pointerup, idle move superseded by
        //    capture begin()+move, stopped nested armed move (armedSeq), and cancelled armed
        //    setHover silent coordinate tracking.
        for (const evType of ['pointermove', 'pointerup'] as const) {
          const id = shiftId++;
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          expect(controller.hoveredId, `idle-setHover-start-${evType}`).toBe('n0');
          const setInCapture = () => {
            win.removeEventListener(evType, setInCapture);
            controller.setHover('n2', 'programmatic');
          };
          win.addEventListener(evType, setInCapture, { capture: true });
          dispatch(evType, insideN1, p1.y, id, { capture: true, buttons: 0 });
          win.removeEventListener(evType, setInCapture);
          expect(controller.hoveredId, `idle-setHover-kept-${evType}`).toBe('n2');
          expect(
            runtimeInput.prepareHover(camera, 'full', true),
            `idle-setHover-phys-${evType}`,
          ).toMatchObject({ kind: 'node', id: 'n1' });
        }
        {
          const id = shiftId++;
          const beginAndMove = () => {
            win.removeEventListener('pointermove', beginAndMove);
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          };
          win.addEventListener('pointermove', beginAndMove, { capture: true });
          dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', beginAndMove);
          expect(previews.at(-1)?.swap?.[1]?.nodeId, 'idle-superseded-keeps-n1').toBe('n1');
          expect(showFrame(), 'idle-superseded-frame').toBe(16);
          expect(runtime.editor!.cancel(), 'idle-superseded-cleanup').toBe(true);
        }
        {
          // Armed supersession: stopped nested armed move inside capture of first armed move
          // must leave showFrame() === 4 (discriminates monotonic ++armedSeq).
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          let nestedStopped = false;
          const nestArmed = () => {
            win.removeEventListener('pointermove', nestArmed);
            nestedStopped = true;
            const stopInner = (ev: Event) => {
              win.removeEventListener('pointermove', stopInner);
              ev.stopPropagation();
            };
            win.addEventListener('pointermove', stopInner, { capture: true });
            dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
            win.removeEventListener('pointermove', stopInner);
          };
          win.addEventListener('pointermove', nestArmed, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', nestArmed);
          expect(nestedStopped, 'armed-nested-stopped-ran').toBe(true);
          expect(showFrame(), 'armed-nested-stopped-source-only').toBe(4);
          expect(runtime.editor!.cancel(), 'armed-nested-stopped-cleanup').toBe(true);
        }
        {
          // Cancelled armed move with programmatic setHover updates physical coords silently.
          const id = shiftId++;
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          const cancelAndHover = () => {
            win.removeEventListener('pointermove', cancelAndHover);
            expect(runtime.editor!.cancel()).toBe(true);
            controller.setHover('n2', 'programmatic');
          };
          win.addEventListener('pointermove', cancelAndHover, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', cancelAndHover);
          expect(controller.hoveredId, 'cancelled-armed-setHover-kept').toBe('n2');
          expect(
            runtimeInput.prepareHover(camera, 'full', true),
            'cancelled-armed-setHover-phys',
          ).toMatchObject({ kind: 'node', id: 'n1' });
        }

        // 5. Nav contact pointermove replaced in capture by new drag contact with same pointerId
        //    must not drag the new contact onto n1.
        {
          const id = shiftId++;
          dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
          const replaceNav = () => {
            win.removeEventListener('pointermove', replaceNav);
            dispatch('pointercancel', aisleRight, p1.y, id, { capture: true });
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          };
          win.addEventListener('pointermove', replaceNav, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          win.removeEventListener('pointermove', replaceNav);
          expect(showFrame(), 'nav-replaced-no-drag-markers').toBe(0);
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          expect(runtime.editor!.revision, 'nav-replaced-no-swap').toBe(0);
        }

        // 6. Focus loss with stopped blur (in canSwap or capture pointerup) must reject commit.
        for (const where of ['canSwap', 'captureUp'] as const) {
          const id = shiftId++;
          const externalButton = new MiniElement();
          externalButton.ownerDocument = doc;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `stopped-blur-frame-${where}`).toBe(16);
          if (where === 'canSwap') {
            onCanSwap = () => {
              onCanSwap = undefined;
              doc.activeElement = externalButton;
            };
          } else {
            const stealFocus = () => {
              win.removeEventListener('pointerup', stealFocus);
              doc.activeElement = externalButton;
            };
            win.addEventListener('pointerup', stealFocus, { capture: true });
          }
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          onCanSwap = undefined;
          doc.activeElement = surface;
          expect(runtime.editor!.revision, `stopped-blur-rev-${where}`).toBe(0);
          expect(runtimeInput.placement.active, `stopped-blur-inactive-${where}`).toBe(false);
        }

        // 7. Surface shift between capture and surface during pressed tap must cancel tap.
        for (const evType of ['pointermove', 'pointerup'] as const) {
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          const n0Right = Math.floor(
            camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
          );
          dispatch('pointerdown', n0Right - 2, p0.y, id, { capture: true });
          surface.getBoundingClientRect = () =>
            ({ left: -3, top: 0, right: 597, bottom: 600, width: 600, height: 600 }) as DOMRect;
          const restoreRect = () => {
            win.removeEventListener(evType, restoreRect);
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
          };
          win.addEventListener(evType, restoreRect, { capture: true });
          dispatch(evType, n0Right - 1, p0.y, id, { capture: true });
          win.removeEventListener(evType, restoreRect);
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          if (evType === 'pointermove') {
            dispatch('pointerup', n0Right - 1, p0.y, id, { capture: true });
          }
          expect(controller.selection, `tap-shift-capture-cancelled-${evType}`).toEqual(['n2']);
          controller.clearSelection('programmatic');
        }

        // (s) Additional capture-ownership, focus, idle/hover, revoked-pair, and tap regressions:
        // s1. View-only pointerdown promoted to editable placement in capture (with or without
        //     reset/begin) must not start a drag or choice swap.
        for (const variant of ['drag', 'armedChoice'] as const) {
          const id = shiftId++;
          const beforeU = camera.centerU;
          const beforeV = camera.centerV;
          directEditable = false;
          const enableInCapture = () => {
            win.removeEventListener('pointerdown', enableInCapture);
            runtimeInput.reset();
            directEditable = true;
            if (variant === 'armedChoice') {
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            }
          };
          win.addEventListener('pointerdown', enableInCapture, { capture: true });
          dispatch('pointerdown', variant === 'drag' ? p0.x : insideN1, p1.y, id, {
            capture: true,
          });
          win.removeEventListener('pointerdown', enableInCapture);
          directEditable = true;
          if (variant === 'drag') {
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), 'view-to-edit-drag-no-markers').toBe(0);
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            camera.panBy(
              (camera.centerU - beforeU) * camera.zoom,
              (camera.centerV - beforeV) * camera.zoom,
            );
          } else {
            expect(showFrame(), 'view-to-edit-armed-source-only').toBe(4);
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            expect(runtime.editor!.cancel(), 'view-to-edit-armed-cleanup').toBe(true);
          }
          expect(runtime.editor!.revision, `view-to-edit-rev-${variant}`).toBe(0);
        }

        // s2. Nested edit or nav move inside an outer nav move, and unmatched capture move while
        //     another contact is active, must not drag a replacement placement contact.
        for (const variant of ['nestedEdit', 'nestedNav', 'unmatchedMove'] as const) {
          const id = shiftId++;
          const otherId = shiftId++;
          dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
          const hijackInCapture = () => {
            win.removeEventListener('pointermove', hijackInCapture);
            if (variant === 'nestedNav') {
              dispatch('pointermove', aisleRight + 1, p1.y, id, { capture: true });
              dispatch('pointercancel', aisleRight, p1.y, id, { capture: true });
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            } else if (variant === 'nestedEdit') {
              dispatch('pointercancel', aisleRight, p1.y, id, { capture: true });
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true });
            } else {
              dispatch('pointercancel', aisleRight, p1.y, id, { capture: true });
              dispatch('pointerdown', p0.x, p0.y, otherId, { capture: true });
            }
          };
          win.addEventListener('pointermove', hijackInCapture, { capture: true });
          dispatch('pointermove', insideN1, p1.y, variant === 'unmatchedMove' ? otherId : id, {
            capture: true,
          });
          win.removeEventListener('pointermove', hijackInCapture);
          expect(showFrame(), `nested-move-hijack-no-markers-${variant}`).toBe(0);
          dispatch('pointerup', insideN1, p1.y, variant === 'unmatchedMove' ? otherId : id, {
            capture: true,
          });
          expect(runtime.editor!.revision, `nested-move-hijack-rev-${variant}`).toBe(0);
        }

        // s3. Armed focus loss (before pointerdown or inside choice canSwap with stopped blur),
        //     temporary focusin round-trip during pendingDown, and stopped blur on locked tap.
        for (const where of ['beforeArmedDown', 'insideChoiceCanSwap'] as const) {
          const id = shiftId++;
          const externalButton = new MiniElement();
          externalButton.ownerDocument = doc;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `armed-focus-loss-frame-${where}`).toBe(16);
          if (where === 'beforeArmedDown') {
            doc.activeElement = externalButton;
          } else {
            onCanSwap = () => {
              onCanSwap = undefined;
              doc.activeElement = externalButton;
            };
          }
          dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          onCanSwap = undefined;
          doc.activeElement = surface;
          expect(runtime.editor!.revision, `armed-focus-loss-rev-${where}`).toBe(0);
          expect(runtimeInput.placement.active, `armed-focus-loss-inactive-${where}`).toBe(false);
        }
        {
          // Temporary focus bounce to an external button and back during pendingDown.
          const id = shiftId++;
          const externalButton = new MiniElement();
          externalButton.ownerDocument = doc;
          const bounceFocus = () => {
            win.removeEventListener('pointerdown', bounceFocus);
            doc.activeElement = externalButton;
            doc.dispatchEvent(new Event('focusin'), true);
            doc.activeElement = surface;
            doc.dispatchEvent(new Event('focusin'), true);
          };
          win.addEventListener('pointerdown', bounceFocus, { capture: true });
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          win.removeEventListener('pointerdown', bounceFocus);
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'pending-down-focus-bounce-no-markers').toBe(0);
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          expect(runtime.editor!.revision, 'pending-down-focus-bounce-rev').toBe(0);
        }
        {
          // Stopped blur with external focus remaining active must also cancel a locked tap.
          const id = shiftId++;
          const externalButton = new MiniElement();
          externalButton.ownerDocument = doc;
          controller.select('n2', 'replace', 'programmatic');
          onCanMove = () => false;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          doc.activeElement = externalButton;
          dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          onCanMove = undefined;
          doc.activeElement = surface;
          expect(controller.selection, 'locked-tap-stopped-blur-cancelled').toEqual(['n2']);
          controller.clearSelection('programmatic');
        }

        // s4. settleCaptureHover blocked/prevented/touch invariants, cancelled armed/contact
        //     pointerup with programmatic setHover, nested idle pointermove, armed pen hover,
        //     and navigation contact setHover preservation.
        {
          // Armed swap + prevented unmatched mouse pointerup preserves stationary pair and
          // clears stale armed preview when host also calls setHover; blocked touch pointerup
          // leaves armed swap preview intact.
          const id = shiftId++;
          const touchId = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'armed-unmatched-touch-before').toBe(16);
          dispatch('pointerup', insideN1, p1.y, touchId, {
            capture: true,
            pointerType: 'touch',
            prevented: true,
          });
          expect(showFrame(), 'armed-unmatched-touch-keeps-swap').toBe(16);
          const setAndPrevent = (ev: Event) => {
            win.removeEventListener('pointerup', setAndPrevent);
            controller.setHover('n2', 'programmatic');
            ev.preventDefault();
          };
          win.addEventListener('pointerup', setAndPrevent, { capture: true });
          dispatch('pointerup', insideN1, p1.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointerup', setAndPrevent);
          expect(controller.hoveredId, 'armed-prevented-up-keeps-setHover').toBe('n2');
          expect(showFrame(), 'armed-prevented-up-clears-stale-arrows').toBe(4);
          expect(runtime.editor!.cancel(), 'armed-prevented-up-cleanup').toBe(true);
        }
        for (const variant of ['armedUp', 'contactUp'] as const) {
          for (const prevented of [false, true] as const) {
            const id = shiftId++;
            dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            if (variant === 'contactUp') {
              dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              expect(showFrame(), `cancelled-up-frame-${variant}-${prevented}`).toBe(16);
              dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
            }
            const cancelAndSet = (ev: Event) => {
              win.removeEventListener('pointerup', cancelAndSet);
              expect(runtime.editor!.cancel()).toBe(true);
              controller.setHover('n2', 'programmatic');
              if (prevented) {
                ev.preventDefault();
              }
            };
            win.addEventListener('pointerup', cancelAndSet, { capture: true });
            dispatch(
              'pointerup',
              variant === 'contactUp' ? p0.x : insideN1,
              variant === 'contactUp' ? p0.y : p1.y,
              id,
              { capture: true, buttons: 0 },
            );
            win.removeEventListener('pointerup', cancelAndSet);
            expect(controller.hoveredId, `cancelled-up-hover-${variant}-${prevented}`).toBe('n2');
            if (prevented) {
              expect(
                runtimeInput.prepareHover(camera, 'full', true),
                `cancelled-up-prevented-phys-${variant}`,
              ).toBeUndefined();
            } else {
              expect(
                runtimeInput.prepareHover(camera, 'full', true),
                `cancelled-up-phys-${variant}`,
              ).toMatchObject({ kind: 'node', id: variant === 'contactUp' ? 'n0' : 'n1' });
            }
          }
        }
        for (const outerType of ['pointermove', 'pointerup'] as const) {
          const id = shiftId++;
          const nestIdle = () => {
            win.removeEventListener(outerType, nestIdle);
            dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
            controller.setHover('n2', 'programmatic');
          };
          win.addEventListener(outerType, nestIdle, { capture: true });
          dispatch(outerType, insideN1, p1.y, id, { capture: true, buttons: 0 });
          win.removeEventListener(outerType, nestIdle);
          expect(controller.hoveredId, `nested-idle-keeps-setHover-${outerType}`).toBe('n2');
          expect(
            runtimeInput.prepareHover(camera, 'full', true),
            `nested-idle-keeps-inner-phys-${outerType}`,
          ).toMatchObject({ kind: 'node', id: 'n0' });
        }
        {
          // Armed pen hover after a prior off-surface mouse move updates hover cleanly.
          const id = shiftId++;
          const offSurfaceEv = Object.assign(new Event('pointermove', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: aisleRight,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(offSurfaceEv, true);
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, {
            capture: true,
            pointerType: 'pen',
            buttons: 0,
          });
          expect(controller.hoveredId, 'armed-pen-hover-updates').toBe('n1');
          expect(runtime.editor!.cancel(), 'armed-pen-hover-cleanup').toBe(true);
        }
        {
          // Navigation contact (canMove=false) preserves capture setHover on sub-radius move.
          const id = shiftId++;
          onCanMove = () => false;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const setOnNavMove = () => {
            win.removeEventListener('pointermove', setOnNavMove);
            controller.setHover('n2', 'programmatic');
          };
          win.addEventListener('pointermove', setOnNavMove, { capture: true });
          dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true });
          win.removeEventListener('pointermove', setOnNavMove);
          expect(controller.hoveredId, 'nav-contact-keeps-capture-setHover').toBe('n2');
          dispatch('pointerup', p0.x + 1, p0.y, id, { capture: true });
          onCanMove = undefined;
        }

        // s5. Stationary pointermove after revokeSwap + flush preserves intentPair, B->C->B with
        //     intervening step() recovers swap cleanly, and stopped move inside first canMove
        //     cancels without drawing arrows.
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'stationary-outside-move-frame1').toBe(16);
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -60, right: 600, bottom: 540, width: 600, height: 600 }) as DOMRect;
          const stopOnce = (ev: Event) => {
            win.removeEventListener('pointermove', stopOnce);
            ev.stopPropagation();
          };
          win.addEventListener('pointermove', stopOnce, { capture: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', stopOnce);
          expect(showFrame(), 'stationary-outside-move-frame2').toBe(4);
          runtimeInput.placement.flush();
          // Stationary move still over OUTSIDE must keep intentPair.
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          expect(showFrame(), 'stationary-outside-move-cancelled').toBe(0);
          runtimeInput.placement.flush();
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.revision, 'stationary-outside-move-rev').toBe(0);
        }
        {
          // B -> C -> B coalesced trip with a frame flush between capture and surface must
          // re-propose B cleanly instead of cancelling via stationaryPair.
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'bcb-step-frame1').toBe(16);
          const flushMidCapture = () => {
            win.removeEventListener('pointermove', flushMidCapture);
            expect(showFrame(), 'bcb-step-mid-source-only').toBe(4);
            runtimeInput.placement.flush();
          };
          win.addEventListener('pointermove', flushMidCapture, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, {
            capture: true,
            buttons: 0,
            coalesced: [
              { x: p2.x, y: p2.y },
              { x: insideN1, y: p1.y },
            ],
          });
          win.removeEventListener('pointermove', flushMidCapture);
          expect(showFrame(), 'bcb-step-restored-swap').toBe(16);
          expect(runtime.editor!.cancel(), 'bcb-step-cleanup').toBe(true);
        }
        {
          // Stopped pointermove inside the first drag canMove(source) must cancel without arrows.
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          let stoppedInCanMove = false;
          onCanMove = () => {
            if (!stoppedInCanMove) {
              stoppedInCanMove = true;
              onCanMove = undefined;
              const stopInner = (ev: Event) => {
                win.removeEventListener('pointermove', stopInner);
                ev.stopPropagation();
              };
              win.addEventListener('pointermove', stopInner, { capture: true });
              dispatch('pointermove', p2.x, p2.y, id, { capture: true });
              win.removeEventListener('pointermove', stopInner);
            }
            return true;
          };
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          onCanMove = undefined;
          expect(stoppedInCanMove, 'stopped-in-canMove-ran').toBe(true);
          expect(showFrame(), 'stopped-in-canMove-no-arrows').toBe(0);
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          expect(runtime.editor!.revision, 'stopped-in-canMove-rev').toBe(0);
        }

        // s6. Late capture DOM cover without rect change (deferred tap, lostpointercapture clear,
        //     and press-origin cover), capture coalesced silhouette exit, and CSS scale(2) tap.
        for (const variant of ['deferredCover', 'captureClearCover', 'originCover'] as const) {
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          if (variant === 'deferredCover') {
            onCanMove = () => false;
            allowPick = false;
          }
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const origElementFromPoint = doc.elementFromPoint.bind(doc);
          const coverInCapture = () => {
            win.removeEventListener('pointerup', coverInCapture);
            if (variant === 'originCover') {
              doc.elementFromPoint = (x: number) => (x < p0.x + 1 ? childCover : doc.hitTarget);
            } else {
              doc.hitTarget = childCover;
            }
          };
          const origRelease = surface.releasePointerCapture.bind(surface);
          if (variant === 'captureClearCover') {
            surface.releasePointerCapture = (pid: number) => {
              doc.hitTarget = canvas;
              origRelease(pid);
            };
          }
          win.addEventListener('pointerup', coverInCapture, { capture: true });
          dispatch('pointerup', variant === 'originCover' ? p0.x + 3 : p0.x, p0.y, id, {
            capture: true,
          });
          win.removeEventListener('pointerup', coverInCapture);
          doc.elementFromPoint = origElementFromPoint;
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          doc.hitTarget = canvas;
          onCanMove = undefined;
          allowPick = true;
          runtimeInput.placement.flush();
          runtimeInput.commit();
          runtimeInput.flush();
          expect(runtimeInput.trackingPress, `capture-release-dom-cover-tap-${variant}`).toBe(
            false,
          );
          expect(controller.selection, `capture-release-dom-cover-${variant}`).toEqual(['n2']);
          controller.clearSelection('programmatic');
        }
        {
          // Coalesced silhouette exit at capture entry with rect restored before surface.
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          const n0Right = Math.floor(
            camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
          );
          dispatch('pointerdown', n0Right - 4, p0.y, id, { capture: true });
          surface.getBoundingClientRect = () =>
            ({ left: -2, top: 0, right: 598, bottom: 600, width: 600, height: 600 }) as DOMRect;
          const restoreRect = () => {
            win.removeEventListener('pointermove', restoreRect);
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
          };
          win.addEventListener('pointermove', restoreRect, { capture: true });
          dispatch('pointermove', n0Right - 3, p0.y, id, {
            capture: true,
            coalesced: [
              { x: n0Right - 1, y: p0.y },
              { x: n0Right - 3, y: p0.y },
            ],
          });
          win.removeEventListener('pointermove', restoreRect);
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          dispatch('pointerup', n0Right - 3, p0.y, id, { capture: true });
          expect(controller.selection, 'capture-coalesced-exit-cancelled').toEqual(['n2']);
          controller.clearSelection('programmatic');
        }
        {
          // CSS scale(2): 6 screen px equals 3 local CSS px; capture must update scale first.
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          directScale = 0.5;
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: 0, right: 1200, bottom: 1200, width: 1200, height: 1200 }) as DOMRect;
          const n0Right = Math.floor(
            camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
          );
          dispatch('pointerdown', (n0Right - 4) * 2, p0.y * 2, id, { capture: true });
          surface.getBoundingClientRect = () =>
            ({ left: -4, top: 0, right: 1196, bottom: 1200, width: 1200, height: 1200 }) as DOMRect;
          const restoreScaled = () => {
            win.removeEventListener('pointerup', restoreScaled);
            surface.getBoundingClientRect = () =>
              ({
                left: 0,
                top: 0,
                right: 1200,
                bottom: 1200,
                width: 1200,
                height: 1200,
              }) as DOMRect;
          };
          win.addEventListener('pointerup', restoreScaled, { capture: true });
          dispatch('pointerup', (n0Right - 1) * 2, p0.y * 2, id, { capture: true });
          win.removeEventListener('pointerup', restoreScaled);
          directScale = 1;
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(controller.selection, 'capture-scaled-tap-cancelled').toEqual(['n2']);
          controller.clearSelection('programmatic');
        }

        // t1. Open Shadow DOM retargeting preserves idle capture hover, armed begin(), and
        //     post-pan hover updates without matching sibling shadow elements.
        {
          class MiniNode {}
          class MiniShadowRoot extends MiniTarget {
            mode: 'open' | 'closed';
            host: MiniNode;
            activeElement: MiniElement | null = null;
            constructor(mode: 'open' | 'closed', host: MiniNode) {
              super();
              this.mode = mode;
              this.host = host;
            }
            elementFromPoint() {
              return shadowCanvas;
            }
          }
          class ShadowHost extends MiniNode {
            contains(other: unknown) {
              return other === this;
            }
            getRootNode() {
              return shadowDoc;
            }
          }
          class ShadowEl extends MiniElement {
            root!: MiniShadowRoot;
            contains(other: unknown) {
              return other === this || other === shadowCanvas;
            }
            override getRootNode() {
              return this.root as unknown as MiniDoc;
            }
          }
          const shadowWin = Object.assign(new MiniWin(), {
            Node: MiniNode,
            ShadowRoot: MiniShadowRoot,
          });
          const shadowDoc = new MiniDoc();
          shadowDoc.defaultView = shadowWin;
          const hostEl = new ShadowHost();
          const shadowRoot = new MiniShadowRoot('open', hostEl);
          const shadowSurface = new ShadowEl();
          const shadowCanvas = new ShadowEl();
          const siblingBtn = new ShadowEl();
          shadowSurface.root = shadowCanvas.root = siblingBtn.root = shadowRoot;
          shadowSurface.ownerDocument =
            shadowCanvas.ownerDocument =
            siblingBtn.ownerDocument =
              shadowDoc;
          shadowCanvas.parentNode = shadowSurface;
          shadowRoot.activeElement = shadowSurface;
          shadowDoc.hitTarget = shadowCanvas;
          const shadowInput = attachRuntimeInput(
            shadowSurface as unknown as HTMLElement,
            camera,
            {
              canvas: shadowCanvas as unknown as HTMLCanvasElement,
              controller,
              placement: {
                scene: () => scene,
                regions: () => undefined,
                directDetail: () => 'full',
                previewsReady: () => true,
                checkMove: runtime.checkMove,
                preview: { revision: 0 },
                checkSwap: runtime.checkSwap,
                swap: runtime.swap,
                move: runtime.move,
                invalidate,
              },
              size: () => ({ width: 600, height: 600 }),
              scale: () => ({ x: 1, y: 1 }),
              zoomAt() {},
              view: () => camera,
              presentedView: () => camera,
              frameId: () => directFrameId,
              shapeRevision: () => 1,
              canResolve: () => true,
              canPick: () => true,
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
          try {
            const sendShadow = (
              type: string,
              x: number,
              y: number,
              pid: number,
              buttons: number,
              hitSurface = true,
            ) => {
              const ev = Object.assign(new Event(type, { cancelable: true }), {
                pointerId: pid,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons,
                clientX: x,
                clientY: y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () =>
                  hitSurface
                    ? [shadowCanvas, shadowSurface, shadowRoot, hostEl, shadowWin]
                    : [siblingBtn, shadowRoot, hostEl, shadowWin],
              });
              Object.defineProperty(ev, 'target', { value: hostEl, configurable: true });
              shadowWin.dispatchEvent(ev, true);
              if (hitSurface) {
                Object.defineProperty(ev, 'target', { value: shadowSurface, configurable: true });
                shadowSurface.dispatchEvent(ev);
              }
            };
            const sid = shiftId++;
            // Programmatic setHover in open Shadow DOM capture must survive idle move/up.
            for (const evType of ['pointermove', 'pointerup'] as const) {
              const setInCap = () => {
                shadowWin.removeEventListener(evType, setInCap);
                controller.setHover('n2', 'programmatic');
              };
              shadowWin.addEventListener(evType, setInCap, { capture: true });
              sendShadow(evType, insideN1, p1.y, sid, 0);
              shadowWin.removeEventListener(evType, setInCap);
              expect(controller.hoveredId, `open-shadow-setHover-${evType}`).toBe('n2');
            }
            // Sibling hit inside open Shadow DOM must not evict surface idle hover.
            sendShadow('pointermove', p0.x, p0.y, sid, 0, false);
            sendShadow('pointermove', insideN1, p1.y, sid, 0, true);
            expect(controller.hoveredId, 'open-shadow-after-sibling').toBe('n1');
            // 1px nav contact in open Shadow DOM must not freeze subsequent idle hover.
            onCanMove = () => false;
            sendShadow('pointerdown', p0.x, p0.y, sid, 1);
            sendShadow('pointermove', p0.x + 1, p0.y, sid, 1);
            sendShadow('pointerup', p0.x + 1, p0.y, sid, 0);
            onCanMove = undefined;
            sendShadow('pointermove', insideN1, p1.y, sid, 0);
            expect(controller.hoveredId, 'open-shadow-post-pan-n1').toBe('n1');
            sendShadow('pointermove', p2.x, p2.y, sid, 0);
            expect(controller.hoveredId, 'open-shadow-post-pan-n2').toBe('n2');
          } finally {
            shadowInput.dispose();
          }
          controller.setHover(null, 'programmatic');
        }

        // t2. Stopped window-capture blur with immediate surface.focus() cancels armed choice,
        //     drag swap, and locked tap (including inside synchronous lostpointercapture).
        {
          const blurAndRefocus = () => {
            doc.activeElement = null;
            const blurEv = new Event('blur');
            Object.defineProperty(blurEv, 'target', { value: surface, configurable: true });
            win.dispatchEvent(blurEv, true);
            doc.activeElement = surface;
            const focusEv = new Event('focusin');
            Object.defineProperty(focusEv, 'target', { value: surface, configurable: true });
            win.dispatchEvent(focusEv, true);
          };
          const stopBlur = (ev: Event) => {
            ev.stopPropagation();
          };
          win.addEventListener('blur', stopBlur, { capture: true });
          try {
            // (a) Brief blur+refocus inside late capture pointerup on shown choice swap.
            const idChoice = shiftId++;
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, idChoice, { capture: true, buttons: 0 });
            expect(showFrame(), 'brief-blur-choice-frame').toBe(16);
            dispatch('pointerdown', insideN1, p1.y, idChoice, { capture: true });
            const blurOnUp = () => {
              win.removeEventListener('pointerup', blurOnUp);
              blurAndRefocus();
            };
            win.addEventListener('pointerup', blurOnUp, { capture: true });
            dispatch('pointerup', insideN1, p1.y, idChoice, { capture: true });
            win.removeEventListener('pointerup', blurOnUp);
            expect(runtime.editor!.revision, 'brief-blur-choice-rev').toBe(0);
            expect(runtimeInput.placement.active, 'brief-blur-choice-inactive').toBe(false);

            // (b) Brief blur+refocus inside canSwap during choice pointerdown.
            const idCanSwap = shiftId++;
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, idCanSwap, { capture: true, buttons: 0 });
            expect(showFrame(), 'brief-blur-canswap-frame').toBe(16);
            let blurredInCanSwap = false;
            onCanSwap = () => {
              if (!blurredInCanSwap) {
                blurredInCanSwap = true;
                blurAndRefocus();
              }
              return true;
            };
            dispatch('pointerdown', insideN1, p1.y, idCanSwap, { capture: true });
            onCanSwap = undefined;
            dispatch('pointerup', insideN1, p1.y, idCanSwap, { capture: true });
            expect(blurredInCanSwap, 'brief-blur-canswap-ran').toBe(true);
            expect(runtime.editor!.revision, 'brief-blur-canswap-rev').toBe(0);

            // (c) Brief blur+refocus inside synchronous lostpointercapture on locked tap.
            const idTap = shiftId++;
            onCanMove = () => false;
            controller.select('n2', 'replace', 'programmatic');
            dispatch('pointerdown', p0.x, p0.y, idTap, { capture: true });
            const origRelease = surface.releasePointerCapture.bind(surface);
            surface.releasePointerCapture = (pid: number) => {
              origRelease(pid);
              blurAndRefocus();
            };
            dispatch('pointerup', p0.x, p0.y, idTap, { capture: true });
            Reflect.deleteProperty(surface, 'releasePointerCapture');
            onCanMove = undefined;
            expect(controller.selection, 'brief-blur-lostcapture-tap-cancelled').toEqual(['n2']);
            controller.clearSelection('programmatic');
          } finally {
            win.removeEventListener('blur', stopBlur);
          }
        }

        // t3. CSS scale(2) change between capture and surface must not revive an exceeded
        //     choice excursion (move, coalesced, release) or locked tap release.
        for (const variant of ['move', 'coalesced', 'up', 'lockedTapUp'] as const) {
          const id = shiftId++;
          if (variant === 'lockedTapUp') {
            onCanMove = () => false;
            controller.select('n2', 'replace', 'programmatic');
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            const scaleInUp = () => {
              win.removeEventListener('pointerup', scaleInUp);
              directScale = 0.5;
            };
            win.addEventListener('pointerup', scaleInUp, { capture: true });
            dispatch('pointerup', p0.x + 6, p0.y, id, { capture: true });
            win.removeEventListener('pointerup', scaleInUp);
            directScale = 1;
            onCanMove = undefined;
            expect(controller.selection, 'scale-change-locked-tap-cancelled').toEqual(['n2']);
            controller.clearSelection('programmatic');
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), `scale-choice-frame-${variant}`).toBe(16);
            dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
            if (variant === 'up') {
              const scaleInUp = () => {
                win.removeEventListener('pointerup', scaleInUp);
                directScale = 0.5;
              };
              win.addEventListener('pointerup', scaleInUp, { capture: true });
              dispatch('pointerup', p1.x + 6, p1.y, id, { capture: true });
              win.removeEventListener('pointerup', scaleInUp);
            } else {
              const scaleInMove = () => {
                win.removeEventListener('pointermove', scaleInMove);
                directScale = 0.5;
              };
              win.addEventListener('pointermove', scaleInMove, { capture: true });
              if (variant === 'move') {
                dispatch('pointermove', p1.x + 6, p1.y, id, { capture: true });
              } else {
                dispatch('pointermove', p1.x, p1.y, id, {
                  capture: true,
                  coalesced: [
                    { x: p1.x + 6, y: p1.y },
                    { x: p1.x, y: p1.y },
                  ],
                });
              }
              win.removeEventListener('pointermove', scaleInMove);
              directScale = 1;
              dispatch('pointerup', p1.x, p1.y, id, { capture: true });
            }
            directScale = 1;
            expect(runtime.editor!.revision, `scale-choice-rev-${variant}`).toBe(0);
            expect(runtimeInput.placement.active, `scale-choice-inactive-${variant}`).toBe(false);
          }
        }

        // t4. Prevented pen hover during armed mouse swap must not clear mouse coordinates or
        //     allow a surface shift to turn the shown swap into a free move.
        for (const withSetHover of [false, true] as const) {
          const mouseId = shiftId++;
          const penId = shiftId++;
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', p0.x, p0.y, mouseId, { capture: true, buttons: 0 });
          expect(showFrame(), `pen-prevented-frame-${withSetHover}`).toBe(16);
          const preventPen = (ev: Event) => {
            win.removeEventListener('pointermove', preventPen);
            if (withSetHover) {
              controller.setHover('n2', 'programmatic');
            }
            ev.preventDefault();
          };
          win.addEventListener('pointermove', preventPen, { capture: true });
          dispatch('pointermove', p2.x, p2.y, penId, {
            capture: true,
            buttons: 0,
            pointerType: 'pen',
          });
          win.removeEventListener('pointermove', preventPen);
          surface.getBoundingClientRect = () =>
            ({ left: 0, top: -120, right: 600, bottom: 480, width: 600, height: 600 }) as DOMRect;
          dispatch('pointerdown', p0.x, p0.y, mouseId, { capture: true });
          dispatch('pointerup', p0.x, p0.y, mouseId, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          runtimeInput.placement.flush();
          expect(runtime.editor!.revision, `pen-prevented-rev-${withSetHover}`).toBe(0);
          expect(runtimeInput.placement.active, `pen-prevented-inactive-${withSetHover}`).toBe(
            false,
          );
        }

        // t5. DOM cover or surface shift between capture pointerup and releasePointerCapture
        //     (removed in synchronous lostpointercapture) rejects swap; start-point DOM cover
        //     in synchronous lostpointercapture cancels tap.
        for (const mode of ['dragCover', 'choiceCover', 'dragShift'] as const) {
          const id = shiftId++;
          if (mode === 'choiceCover') {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), `pre-end-frame-${mode}`).toBe(16);
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          } else {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `pre-end-frame-${mode}`).toBe(16);
          }
          const origRelease = surface.releasePointerCapture.bind(surface);
          const obstructInCap = () => {
            win.removeEventListener('pointerup', obstructInCap);
            if (mode === 'dragShift') {
              surface.getBoundingClientRect = () =>
                ({
                  left: 0,
                  top: -120,
                  right: 600,
                  bottom: 480,
                  width: 600,
                  height: 600,
                }) as DOMRect;
            } else {
              doc.hitTarget = childCover;
            }
          };
          surface.releasePointerCapture = (pid: number) => {
            if (mode === 'dragShift') {
              Reflect.deleteProperty(surface, 'getBoundingClientRect');
            } else {
              doc.hitTarget = canvas;
            }
            origRelease(pid);
          };
          win.addEventListener('pointerup', obstructInCap, { capture: true });
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          win.removeEventListener('pointerup', obstructInCap);
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          doc.hitTarget = canvas;
          expect(runtime.editor!.revision, `pre-end-rev-${mode}`).toBe(0);
          expect(runtimeInput.placement.active, `pre-end-inactive-${mode}`).toBe(false);
        }
        {
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const origElementFromPoint = doc.elementFromPoint.bind(doc);
          const origRelease = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (pid: number) => {
            doc.elementFromPoint = (x: number) => (x < p0.x + 1 ? childCover : doc.hitTarget);
            origRelease(pid);
          };
          dispatch('pointerup', p0.x + 3, p0.y, id, { capture: true });
          doc.elementFromPoint = origElementFromPoint;
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          expect(controller.selection, 'post-end-origin-cover-tap-cancelled').toEqual(['n2']);
          controller.clearSelection('programmatic');
        }

        // t6. Nested navigation move cannot let outer move pan a replacement contact; stopped
        //     nested idle move cannot overwrite capture setHover; capture setHover on normal
        //     release updates physical coordinates; probe() avoids eager rect reads.
        {
          const id = shiftId++;
          const beforeU = camera.centerU;
          onCanMove = () => false;
          controller.select('n2', 'replace', 'programmatic');
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const replaceInMove = () => {
            win.removeEventListener('pointermove', replaceInMove);
            dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true });
          };
          win.addEventListener('pointermove', replaceInMove, { capture: true });
          dispatch('pointermove', p1.x, p1.y, id, { capture: true });
          win.removeEventListener('pointermove', replaceInMove);
          expect(camera.centerU, 'nested-nav-move-no-pan').toBe(beforeU);
          dispatch('pointerup', p0.x + 1, p0.y, id, { capture: true });
          onCanMove = undefined;
          expect(controller.selection, 'nested-nav-move-keeps-tap').toEqual(['n0']);
          controller.clearSelection('programmatic');
        }
        {
          const id = shiftId++;
          const nestStopped = () => {
            win.removeEventListener('pointermove', nestStopped);
            controller.setHover('n2', 'programmatic');
            const stopInner = (ev: Event) => {
              win.removeEventListener('pointermove', stopInner);
              ev.stopPropagation();
            };
            win.addEventListener('pointermove', stopInner, { capture: true });
            dispatch('pointermove', p0.x, p0.y, id + 1, { capture: true, buttons: 0 });
            win.removeEventListener('pointermove', stopInner);
          };
          win.addEventListener('pointermove', nestStopped, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          win.removeEventListener('pointermove', nestStopped);
          expect(controller.hoveredId, 'stopped-nested-idle-keeps-setHover').toBe('n2');
          controller.setHover(null, 'programmatic');
        }
        for (const locked of [false, true] as const) {
          const id = shiftId++;
          if (locked) {
            onCanMove = () => false;
          }
          let edgeX = Math.floor(p0.x);
          while (edgeX < p0.x + 80) {
            dispatch('pointermove', edgeX + 1, p0.y, id, { capture: true, buttons: 0 });
            if (controller.hoveredId !== 'n0') {
              break;
            }
            edgeX++;
          }
          dispatch('pointerdown', edgeX - 1, p0.y, id, { capture: true });
          const setOnUp = () => {
            win.removeEventListener('pointerup', setOnUp);
            controller.setHover('n2', 'programmatic');
          };
          win.addEventListener('pointerup', setOnUp, { capture: true });
          dispatch('pointerup', edgeX + 2, p0.y, id, { capture: true });
          win.removeEventListener('pointerup', setOnUp);
          onCanMove = undefined;
          expect(controller.hoveredId, `release-setHover-keeps-n2-${locked}`).toBe('n2');
          const nextHit = runtimeInput.prepareHover(camera, 'full', true);
          expect(
            nextHit && 'id' in nextHit ? nextHit.id : null,
            `release-setHover-remembers-pos-${locked}`,
          ).toBe('root');
        }
        {
          // probe() must not perform extra rect reads when coalesced is empty or final-only.
          const counts: number[] = [];
          for (const mode of ['absent', 'empty', 'finalOnly'] as const) {
            const id = shiftId++;
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `probe-lazy-frame-${mode}`).toBe(16);
            const rectSpy = vi.spyOn(surface, 'getBoundingClientRect');
            dispatch(
              'pointermove',
              insideN1 + 1,
              p1.y,
              id,
              mode === 'absent'
                ? { capture: true }
                : {
                    capture: true,
                    coalesced: mode === 'empty' ? [] : [{ x: insideN1 + 1, y: p1.y }],
                  },
            );
            counts.push(rectSpy.mock.calls.length);
            rectSpy.mockRestore();
            dispatch('pointercancel', insideN1 + 1, p1.y, id, { capture: true });
          }
          expect(counts[1], 'probe-lazy-empty-matches-absent').toBe(counts[0]);
          expect(counts[2], 'probe-lazy-final-matches-absent').toBe(counts[0]);
        }

        // u1. Pre-end(live) release verification catches source / arrow-tip DOM occlusion
        //     (for drag and choice) and free-drag occlusion / occupied-shift removed in
        //     synchronous lostpointercapture.
        for (const gesture of ['drag', 'choice'] as const) {
          for (const coverKind of ['source', 'sourceArrow', 'destArrow'] as const) {
            const id = shiftId++;
            if (gesture === 'choice') {
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              expect(showFrame(), `pre-end-local-frame-${gesture}-${coverKind}`).toBe(16);
              dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
            } else {
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              dispatch('pointermove', insideN1, p1.y, id, { capture: true });
              expect(showFrame(), `pre-end-local-frame-${gesture}-${coverKind}`).toBe(16);
            }
            const origElementFromPoint = doc.elementFromPoint.bind(doc);
            const origRelease = surface.releasePointerCapture.bind(surface);
            const coverLocal = () => {
              win.removeEventListener('pointerup', coverLocal);
              doc.elementFromPoint = (x: number, y: number) => {
                if (coverKind === 'source' && Math.hypot(x - p0.x, y - p0.y) < 35) {
                  return childCover;
                }
                if (coverKind === 'sourceArrow' && Math.hypot(x - (p0.x - 7), y - p0.y) <= 4) {
                  return childCover;
                }
                if (coverKind === 'destArrow' && Math.hypot(x - (p1.x + 7), y - p1.y) <= 4) {
                  return childCover;
                }
                return doc.hitTarget;
              };
            };
            surface.releasePointerCapture = (pid: number) => {
              doc.elementFromPoint = origElementFromPoint;
              origRelease(pid);
            };
            win.addEventListener('pointerup', coverLocal, { capture: true });
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            win.removeEventListener('pointerup', coverLocal);
            doc.elementFromPoint = origElementFromPoint;
            Reflect.deleteProperty(surface, 'releasePointerCapture');
            expect(runtime.editor!.revision, `pre-end-local-rev-${gesture}-${coverKind}`).toBe(0);
            expect(
              runtimeInput.placement.active,
              `pre-end-local-inactive-${gesture}-${coverKind}`,
            ).toBe(false);
          }
        }
        for (const freeKind of ['cover', 'shiftToOccupied'] as const) {
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
          expect(showFrame(), `pre-end-free-frame-${freeKind}`).toBe(8);
          const origRelease = surface.releasePointerCapture.bind(surface);
          const obstructFree = () => {
            win.removeEventListener('pointerup', obstructFree);
            if (freeKind === 'cover') {
              doc.hitTarget = childCover;
            } else {
              surface.getBoundingClientRect = () =>
                ({
                  left: -120,
                  top: 0,
                  right: 480,
                  bottom: 600,
                  width: 600,
                  height: 600,
                }) as DOMRect;
            }
          };
          surface.releasePointerCapture = (pid: number) => {
            if (freeKind === 'cover') {
              doc.hitTarget = canvas;
            } else {
              Reflect.deleteProperty(surface, 'getBoundingClientRect');
            }
            origRelease(pid);
          };
          win.addEventListener('pointerup', obstructFree, { capture: true });
          dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
          win.removeEventListener('pointerup', obstructFree);
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          doc.hitTarget = canvas;
          expect(runtime.editor!.revision, `pre-end-free-rev-${freeKind}`).toBe(0);
          expect(runtimeInput.placement.active, `pre-end-free-inactive-${freeKind}`).toBe(false);
        }

        // u2. Capture-phase Escape and visibilitychange cancel active edits even when a
        //     post-mount document/window capture listener stops propagation.
        {
          const a11ySurface = Object.assign(new MiniElement(), {
            style: {},
            attributes: new Map<string, string>(),
            children: [] as unknown[],
            setAttribute(name: string, value: string) {
              this.attributes.set(name, value);
            },
            getAttribute(name: string) {
              return this.attributes.get(name) ?? null;
            },
            hasAttribute(name: string) {
              return this.attributes.has(name);
            },
            removeAttribute(name: string) {
              this.attributes.delete(name);
            },
            append(child: unknown) {
              this.children.push(child);
              return child;
            },
            remove() {},
            matches(query: string) {
              return query === ':focus' && doc.activeElement === (this as unknown as MiniElement);
            },
          });
          a11ySurface.ownerDocument = doc;
          const makeDomEl = () => {
            const el = {
              style: { cssText: '' },
              attributes: new Map<string, string>(),
              children: [] as unknown[],
              textContent: '',
              id: '',
              setAttribute(name: string, value: string) {
                el.attributes.set(name, value);
              },
              getAttribute(name: string) {
                return el.attributes.get(name) ?? null;
              },
              hasAttribute(name: string) {
                return el.attributes.has(name);
              },
              removeAttribute(name: string) {
                el.attributes.delete(name);
              },
              append(child: unknown) {
                el.children.push(child);
                return child;
              },
              appendChild(child: unknown) {
                el.children.push(child);
                return child;
              },
              remove() {},
            };
            return el;
          };
          const origCreateEl = (doc as unknown as { createElement?: () => unknown }).createElement;
          const origGetById = (doc as unknown as { getElementById?: () => unknown }).getElementById;
          (doc as unknown as { createElement: () => unknown }).createElement = makeDomEl;
          (doc as unknown as { getElementById: () => null }).getElementById = () => null;
          const a11y = attachRuntimeAccessibility(
            a11ySurface as unknown as HTMLElement,
            { controller, camera },
            createSurfaceKeys(() => true),
            undefined,
            undefined,
            undefined,
            () => runtime.editor!.cancel(),
          );
          try {
            const stopEsc = (ev: Event) => {
              if ((ev as KeyboardEvent).key === 'Escape') {
                ev.stopPropagation();
              }
            };
            doc.addEventListener('keydown', stopEsc, { capture: true });
            try {
              for (const mode of ['drag', 'choice'] as const) {
                const id = shiftId++;
                doc.activeElement = surface;
                controller.select('n2', 'replace', 'programmatic');
                if (mode === 'choice') {
                  expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
                  dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
                  expect(showFrame(), `stopped-esc-frame-${mode}`).toBe(16);
                  dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
                } else {
                  dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
                  dispatch('pointermove', insideN1, p1.y, id, { capture: true });
                  expect(showFrame(), `stopped-esc-frame-${mode}`).toBe(16);
                }
                doc.activeElement = a11ySurface;
                const escEv = Object.assign(new Event('keydown', { cancelable: true }), {
                  key: 'Escape',
                  code: 'Escape',
                  shiftKey: false,
                  ctrlKey: false,
                  altKey: false,
                  metaKey: false,
                  repeat: false,
                  isComposing: false,
                  composedPath: () => [a11ySurface, doc, win],
                });
                win.dispatchEvent(escEv, true);
                expect(escEv.defaultPrevented, `stopped-esc-prevented-${mode}`).toBe(true);
                expect(runtimeInput.placement.active, `stopped-esc-inactive-${mode}`).toBe(false);
                // Repeat Escape after placement cancellation must not clear selection.
                const repEv = Object.assign(new Event('keydown', { cancelable: true }), {
                  key: 'Escape',
                  code: 'Escape',
                  shiftKey: false,
                  ctrlKey: false,
                  altKey: false,
                  metaKey: false,
                  repeat: true,
                  isComposing: false,
                  composedPath: () => [a11ySurface, doc, win],
                });
                win.dispatchEvent(repEv, true);
                expect(repEv.defaultPrevented, `stopped-esc-repeat-prevented-${mode}`).toBe(true);
                expect(controller.selection, `stopped-esc-keeps-selection-${mode}`).toEqual(['n2']);
                doc.activeElement = surface;
                dispatch('pointerup', insideN1, p1.y, id, { capture: true });
                expect(runtime.editor!.revision, `stopped-esc-rev-${mode}`).toBe(0);
                controller.clearSelection('programmatic');
              }
            } finally {
              doc.removeEventListener('keydown', stopEsc);
              doc.activeElement = surface;
            }
          } finally {
            a11y.dispose();
            if (origCreateEl) {
              (doc as unknown as { createElement: () => unknown }).createElement = origCreateEl;
            } else {
              Reflect.deleteProperty(doc, 'createElement');
            }
            if (origGetById) {
              (doc as unknown as { getElementById: () => unknown }).getElementById = origGetById;
            } else {
              Reflect.deleteProperty(doc, 'getElementById');
            }
          }
          // Stopped window-capture visibilitychange must still cancel active armed edit.
          const stopVis = (ev: Event) => {
            ev.stopPropagation();
          };
          win.addEventListener('visibilitychange', stopVis, { capture: true });
          try {
            const id = shiftId++;
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), 'stopped-vis-frame').toBe(16);
            doc.hidden = true;
            win.dispatchEvent(new Event('visibilitychange'), true);
            doc.hidden = false;
            expect(runtimeInput.placement.active, 'stopped-vis-inactive').toBe(false);
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            expect(runtime.editor!.revision, 'stopped-vis-rev').toBe(0);
          } finally {
            doc.hidden = false;
            win.removeEventListener('visibilitychange', stopVis);
          }
        }

        // u3. Stopped + prevented armed pointerdown cancels on subsequent up/cancel, and
        //     preventDefault() called inside final canMove / canSwap rejects commit.
        for (const endType of ['pointerup', 'pointercancel'] as const) {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `stopped-armed-down-frame-${endType}`).toBe(16);
          const blockDown = (ev: Event) => {
            win.removeEventListener('pointerdown', blockDown);
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', blockDown, { capture: true });
          const downEv = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(downEv, true);
          win.removeEventListener('pointerdown', blockDown);
          dispatch(endType, insideN1, p1.y, id, { capture: true });
          expect(runtimeInput.placement.active, `stopped-armed-down-inactive-${endType}`).toBe(
            false,
          );
          const clickId = shiftId++;
          dispatch('pointerdown', insideN1, p1.y, clickId, { capture: true });
          dispatch('pointerup', insideN1, p1.y, clickId, { capture: true });
          expect(runtime.editor!.revision, `stopped-armed-down-rev-${endType}`).toBe(0);
          expect(controller.selection, `stopped-armed-down-sel-${endType}`).toEqual(['n1']);
          controller.clearSelection('programmatic');
        }
        for (const hook of ['canMove', 'canSwap'] as const) {
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `policy-prevent-frame-${hook}`).toBe(16);
          let currentUp: Event | undefined;
          const captureUpRef = (ev: Event) => {
            win.removeEventListener('pointerup', captureUpRef);
            currentUp = ev;
          };
          win.addEventListener('pointerup', captureUpRef, { capture: true });
          if (hook === 'canMove') {
            onCanMove = () => {
              currentUp?.preventDefault();
              return true;
            };
          } else {
            onCanSwap = () => {
              currentUp?.preventDefault();
              return true;
            };
          }
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          win.removeEventListener('pointerup', captureUpRef);
          onCanMove = undefined;
          onCanSwap = undefined;
          expect(currentUp?.defaultPrevented, `policy-prevent-flag-${hook}`).toBe(true);
          expect(runtime.editor!.revision, `policy-prevent-rev-${hook}`).toBe(0);
        }

        // u4. Post-end(live) CSS scale(0.5) cancels 3 px choice and tap, post-end(live) rect
        //     shift cancels non-stationary tap when press origin leaves target, and CSS scale(2)
        //     in late capture preserves exceeded drag/pan transition.
        for (const kind of ['choice', 'lockedTap'] as const) {
          const id = shiftId++;
          const origRelease = surface.releasePointerCapture.bind(surface);
          if (kind === 'choice') {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), 'post-end-scale-choice-frame').toBe(16);
            dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          } else {
            onCanMove = () => false;
            controller.select('n2', 'replace', 'programmatic');
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          }
          surface.releasePointerCapture = (pid: number) => {
            origRelease(pid);
            directScale = 2;
          };
          dispatch('pointerup', (kind === 'choice' ? p1.x : p0.x) + 3, p1.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          directScale = 1;
          onCanMove = undefined;
          if (kind === 'choice') {
            expect(runtime.editor!.revision, 'post-end-scale-choice-rev').toBe(0);
            expect(runtimeInput.placement.active, 'post-end-scale-choice-inactive').toBe(false);
          } else {
            expect(controller.selection, 'post-end-scale-tap-cancelled').toEqual(['n2']);
            controller.clearSelection('programmatic');
          }
        }
        for (const locked of [false, true] as const) {
          const id = shiftId++;
          if (locked) {
            onCanMove = () => false;
          }
          controller.select('n2', 'replace', 'programmatic');
          let leftEdgeX = Math.ceil(p0.x);
          while (leftEdgeX > p0.x - 80) {
            dispatch('pointermove', leftEdgeX - 1, p0.y, id, { capture: true, buttons: 0 });
            if (controller.hoveredId !== 'n0') {
              break;
            }
            leftEdgeX--;
          }
          const origRelease = surface.releasePointerCapture.bind(surface);
          dispatch('pointerdown', leftEdgeX + 1, p0.y, id, { capture: true });
          surface.releasePointerCapture = (pid: number) => {
            origRelease(pid);
            surface.getBoundingClientRect = () =>
              ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
          };
          dispatch('pointerup', leftEdgeX + 4, p0.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          onCanMove = undefined;
          expect(controller.selection, `post-end-shift-tap-cancelled-${locked}`).toEqual(['n2']);
          controller.clearSelection('programmatic');
        }
        {
          // CSS scale(2) in late capture on a +6 px first move must keep dragging active.
          const id = shiftId++;
          const beforeU = camera.centerU;
          onCanMove = () => false;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const scaleOnMove = () => {
            win.removeEventListener('pointermove', scaleOnMove);
            directScale = 0.5;
          };
          win.addEventListener('pointermove', scaleOnMove, { capture: true });
          dispatch('pointermove', p0.x + 6, p0.y, id, { capture: true });
          win.removeEventListener('pointermove', scaleOnMove);
          dispatch('pointerup', p0.x + 6, p0.y, id, { capture: true });
          directScale = 1;
          onCanMove = undefined;
          expect(camera.centerU, 'scale-change-keeps-pan-dragging').not.toBe(beforeU);
          camera.flyTo({ centerU: beforeU, centerV: camera.centerV, zoom: camera.zoom }, 0);
        }

        // u5. Closed Shadow DOM down() focus redirect does not poison surfaceFocused; nested
        //     blur deduplicates via WeakSet; ending events check endingToken; setHover inside
        //     onSelectionChange on movable pressed click updates physical release coordinates.
        {
          class ClosedNode {}
          class ClosedShadowRoot extends MiniTarget {
            mode = 'closed' as const;
            host: ClosedNode;
            activeElement: MiniElement | null = null;
            constructor(host: ClosedNode) {
              super();
              this.host = host;
            }
            elementFromPoint() {
              return cCanvas;
            }
          }
          class ClosedHost extends ClosedNode {
            contains(other: unknown) {
              return other === this;
            }
            getRootNode() {
              return cDoc;
            }
          }
          class ClosedEl extends MiniElement {
            root!: ClosedShadowRoot;
            contains(other: unknown) {
              return other === this || other === cCanvas;
            }
            override getRootNode() {
              return this.root as unknown as MiniDoc;
            }
            override focus() {
              this.root.activeElement = this;
              this.dispatchEvent(new Event('focus'));
            }
          }
          const cWin = Object.assign(new MiniWin(), {
            Node: ClosedNode,
            ShadowRoot: ClosedShadowRoot,
          });
          const cDoc = new MiniDoc();
          cDoc.defaultView = cWin;
          const cHost = new ClosedHost();
          const cRoot = new ClosedShadowRoot(cHost);
          const cSurface = new ClosedEl();
          const cCanvas = new ClosedEl();
          const cOther = new ClosedEl();
          cSurface.root = cCanvas.root = cOther.root = cRoot;
          cSurface.ownerDocument = cCanvas.ownerDocument = cOther.ownerDocument = cDoc;
          cCanvas.parentNode = cSurface;
          cRoot.activeElement = cOther;
          cDoc.hitTarget = cCanvas;
          const cInput = attachRuntimeInput(
            cSurface as unknown as HTMLElement,
            camera,
            {
              canvas: cCanvas as unknown as HTMLCanvasElement,
              controller,
              placement: {
                scene: () => scene,
                regions: () => undefined,
                directDetail: () => 'full',
                previewsReady: () => true,
                checkMove: runtime.checkMove,
                preview: { revision: 0 },
                checkSwap: runtime.checkSwap,
                swap: runtime.swap,
                move: runtime.move,
                invalidate,
              },
              size: () => ({ width: 600, height: 600 }),
              scale: () => ({ x: 1, y: 1 }),
              zoomAt() {},
              view: () => camera,
              presentedView: () => camera,
              frameId: () => directFrameId,
              shapeRevision: () => 1,
              canResolve: () => true,
              canPick: () => true,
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
          try {
            const redirectFocus = () => {
              cSurface.removeEventListener('focus', redirectFocus);
              cRoot.activeElement = cOther;
              const blurEv = new Event('blur');
              Object.defineProperty(blurEv, 'target', { value: cSurface, configurable: true });
              cRoot.dispatchEvent(blurEv, true);
              const focusIn = new Event('focusin');
              Object.defineProperty(focusIn, 'target', { value: cOther, configurable: true });
              cRoot.dispatchEvent(focusIn, true);
            };
            cSurface.addEventListener('focus', redirectFocus);
            const cid = shiftId++;
            const downEv = Object.assign(new Event('pointerdown', { cancelable: true }), {
              pointerId: cid,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons: 1,
              clientX: p0.x,
              clientY: p0.y,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [cCanvas, cSurface, cRoot, cHost, cWin],
            });
            Object.defineProperty(downEv, 'target', { value: cHost, configurable: true });
            cWin.dispatchEvent(downEv, true);
            Object.defineProperty(downEv, 'target', { value: cSurface, configurable: true });
            cSurface.dispatchEvent(downEv);
            // Hover n0 while cOther holds focus, then blur cOther (retargeted to cHost).
            const hoverEv = Object.assign(new Event('pointermove', { cancelable: true }), {
              pointerId: cid,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons: 0,
              clientX: p0.x,
              clientY: p0.y,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [cCanvas, cSurface, cRoot, cHost, cWin],
            });
            Object.defineProperty(hoverEv, 'target', { value: cHost, configurable: true });
            cWin.dispatchEvent(hoverEv, true);
            Object.defineProperty(hoverEv, 'target', { value: cSurface, configurable: true });
            cSurface.dispatchEvent(hoverEv);
            expect(controller.hoveredId, 'closed-shadow-hover-set').toBe('n0');
            cRoot.activeElement = null;
            const siblingBlur = new Event('blur');
            Object.defineProperty(siblingBlur, 'target', { value: cHost, configurable: true });
            cWin.dispatchEvent(siblingBlur, true);
            expect(controller.hoveredId, 'closed-shadow-sibling-blur-preserves-hover').toBe('n0');
          } finally {
            cInput.dispose();
          }
          controller.setHover(null, 'programmatic');
        }
        {
          // Nested blur inside outer blur capture must not re-fire outer blur on document/surface.
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'nested-blur-frame').toBe(16);
          const nestBlur = () => {
            win.removeEventListener('blur', nestBlur);
            doc.activeElement = surface;
            const innerBlur = new Event('blur');
            Object.defineProperty(innerBlur, 'target', { value: surface, configurable: true });
            doc.activeElement = null;
            win.dispatchEvent(innerBlur, true);
            doc.dispatchEvent(innerBlur, true);
            surface.dispatchEvent(innerBlur);
            doc.activeElement = surface;
            expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
          };
          win.addEventListener('blur', nestBlur, { capture: true });
          const outerBlur = new Event('blur');
          Object.defineProperty(outerBlur, 'target', { value: surface, configurable: true });
          doc.activeElement = null;
          win.dispatchEvent(outerBlur, true);
          doc.dispatchEvent(outerBlur, true);
          surface.dispatchEvent(outerBlur);
          win.removeEventListener('blur', nestBlur);
          doc.activeElement = surface;
          expect(runtimeInput.placement.active, 'nested-blur-keeps-new-begin').toBe(true);
          expect(runtime.editor!.cancel(), 'nested-blur-cleanup').toBe(true);
        }
        for (const evType of ['pointermove', 'pointercancel'] as const) {
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `ending-token-frame-${evType}`).toBe(16);
          const origRelease = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (pid: number) => {
            origRelease(pid);
            if (evType === 'pointermove') {
              const replaceOnMove = () => {
                win.removeEventListener('pointermove', replaceOnMove);
                expect(runtime.editor!.cancel()).toBe(true);
                expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              };
              win.addEventListener('pointermove', replaceOnMove, { capture: true });
              dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
              win.removeEventListener('pointermove', replaceOnMove);
            } else {
              expect(runtime.editor!.cancel()).toBe(true);
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              dispatch('pointercancel', p2.x, p2.y, id, { capture: true });
            }
          };
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          expect(runtimeInput.placement.active, `ending-token-active-${evType}`).toBe(true);
          expect(showFrame(), `ending-token-source-only-${evType}`).toBe(4);
          expect(runtime.editor!.cancel(), `ending-token-cleanup-${evType}`).toBe(true);
        }
        {
          // setHover() inside onSelectionChange during movable pressed click remembers release coords.
          const id = shiftId++;
          let rightEdgeX = Math.floor(p0.x);
          while (rightEdgeX < p0.x + 80) {
            dispatch('pointermove', rightEdgeX + 1, p0.y, id, { capture: true, buttons: 0 });
            if (controller.hoveredId !== 'n0') {
              break;
            }
            rightEdgeX++;
          }
          let selUpdated = false;
          const unsubSel = controller.subscribe(() => {
            if (!selUpdated && controller.selection.includes('n0')) {
              selUpdated = true;
              controller.setHover('n2', 'programmatic');
            }
          });
          const beforeU = camera.centerU;
          try {
            dispatch('pointerdown', rightEdgeX - 4, p0.y, id, { capture: true });
            dispatch('pointerup', rightEdgeX - 1, p0.y, id, { capture: true });
          } finally {
            unsubSel();
          }
          expect(controller.hoveredId, 'sel-change-setHover-keeps-n2').toBe('n2');
          camera.panBy(-3, 0);
          const nextHit = runtimeInput.prepareHover(camera, 'full', false);
          expect(nextHit && 'id' in nextHit ? nextHit.id : null, 'sel-change-remembers-up').toBe(
            'root',
          );
          camera.flyTo({ centerU: beforeU, centerV: camera.centerV, zoom: camera.zoom }, 0);
          controller.clearSelection('programmatic');
        }

        // u6. Pending capture watch cleans up locked nav contacts; standalone attachNavigation
        //     guards replacement moves and stopped blur; view-only pointerdown shift rejects tap.
        {
          const id = shiftId++;
          const beforeU = camera.centerU;
          onCanMove = () => false;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true, trusted: true });
          // Simulate parent stealing pending capture before next move/up outside surface.
          surface.captured.delete(id);
          const outUp = Object.assign(new Event('pointerup', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: 700,
            clientY: 700,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [win],
          });
          win.dispatchEvent(outUp, true);
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          onCanMove = undefined;
          expect(camera.centerU, 'locked-pending-capture-no-stuck-pan').toBe(beforeU);
        }
        {
          const sWin = new MiniWin();
          const sDoc = new MiniDoc();
          sDoc.defaultView = sWin;
          const sSurface = new MiniElement();
          sSurface.ownerDocument = sDoc;
          sDoc.activeElement = sSurface;
          const sCam = createViewportCamera({
            mode: 'plan',
            centerU: 0,
            centerV: 0,
            zoom: 60,
            widthCss: 600,
            heightCss: 600,
          });
          const sNav = attachNavigation(
            sSurface as unknown as HTMLElement,
            sCam,
            sWin as unknown as Window & typeof globalThis,
          );
          try {
            const sendS = (
              type: string,
              x: number,
              y: number,
              pid: number,
              buttons = 1,
              stopAtWin = false,
            ) => {
              const ev = Object.assign(new Event(type, { cancelable: true }), {
                pointerId: pid,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons,
                clientX: x,
                clientY: y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [sSurface, sDoc, sWin],
              });
              sWin.dispatchEvent(ev, true);
              if (!stopAtWin) {
                sSurface.dispatchEvent(ev);
              }
            };
            // Positive control: normal standalone pan actually moves the camera.
            sendS('pointerdown', 270, 270, 10, 1);
            sendS('pointermove', 390, 270, 10, 1);
            expect(sCam.centerU, 'standalone-pan-control').toBe(-2);
            sendS('pointerup', 390, 270, 10, 0);
            sCam.flyTo({ centerU: 0, centerV: 0, zoom: 60 }, 0);
            // Stopped coalesced or direct move crossing 4 px in standalone navigation still
            // starts panning on subsequent allowed motion.
            for (const kind of ['direct', 'coalesced'] as const) {
              const pid = kind === 'direct' ? 15 : 16;
              sendS('pointerdown', 270, 270, pid, 1);
              sendS('pointermove', 272, 270, pid, 1);
              const stoppedEv = Object.assign(new Event('pointermove', { cancelable: true }), {
                pointerId: pid,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons: 1,
                clientX: kind === 'direct' ? 276 : 272,
                clientY: 270,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [sSurface, sDoc, sWin],
                ...(kind === 'coalesced'
                  ? {
                      getCoalescedEvents: () => [
                        { clientX: 276, clientY: 270 } as PointerEvent,
                        { clientX: 272, clientY: 270 } as PointerEvent,
                      ],
                    }
                  : {}),
              });
              sWin.dispatchEvent(stoppedEv, true);
              sendS('pointermove', 273, 270, pid, 1);
              sendS('pointerup', 273, 270, pid, 0);
              expect(sCam.centerU, `standalone-stopped-threshold-${kind}`).toBeCloseTo(-0.05, 6);
              sCam.flyTo({ centerU: 0, centerV: 0, zoom: 60 }, 0);
            }
            // Nested replacement contact on standalone move must not apply old delta.
            sendS('pointerdown', 270, 270, 1, 1);
            const swapContact = () => {
              sWin.removeEventListener('pointermove', swapContact);
              sendS('pointercancel', 270, 270, 1, 0);
              sendS('pointerdown', 270, 270, 1, 1);
              sendS('pointermove', 271, 270, 1, 1);
            };
            sWin.addEventListener('pointermove', swapContact, { capture: true });
            sendS('pointermove', 390, 270, 1, 1);
            sWin.removeEventListener('pointermove', swapContact);
            expect(sCam.centerU, 'standalone-nested-move-no-hijack').toBe(0);
            sendS('pointerup', 271, 270, 1, 0);
            // Nested replacement contact on standalone pointerup/pointercancel/lostpointercapture
            // must not hijack or end the replacement contact.
            for (const endType of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
              sendS('pointerdown', 270, 270, 11, 1);
              const swapEnd = () => {
                sWin.removeEventListener(endType, swapEnd);
                sendS('pointercancel', 270, 270, 11, 0);
                sendS('pointerdown', 270, 270, 11, 1);
                sendS('pointermove', 271, 270, 11, 1);
              };
              sWin.addEventListener(endType, swapEnd, { capture: true });
              sendS(endType, 390, 270, 11, 0);
              sWin.removeEventListener(endType, swapEnd);
              expect(sCam.centerU, `standalone-nested-${endType}-no-hijack`).toBe(0);
              // Replacement contact must still pan cleanly.
              sendS('pointermove', 330, 270, 11, 1);
              expect(sCam.centerU, `standalone-nested-${endType}-keeps-new`).toBe(-1);
              sendS('pointerup', 330, 270, 11, 0);
              sCam.flyTo({ centerU: 0, centerV: 0, zoom: 60 }, 0);
            }
            // Stopped lostpointercapture on standalone must end the contact so later hover moves do not pan.
            sendS('pointerdown', 270, 270, 12, 1);
            sendS('pointermove', 300, 270, 12, 1);
            expect(sCam.centerU, 'standalone-lpc-pan-started').toBe(-0.5);
            sendS('lostpointercapture', 300, 270, 12, 0, true);
            sendS('pointermove', 390, 270, 12, 0);
            expect(sCam.centerU, 'standalone-stopped-lpc-stops-pan').toBe(-0.5);
            sCam.flyTo({ centerU: 0, centerV: 0, zoom: 60 }, 0);
            // Stopped blur + immediate refocus on standalone cancels active pan contact.
            const stopSBlur = (ev: Event) => {
              ev.stopPropagation();
            };
            sWin.addEventListener('blur', stopSBlur, { capture: true });
            sendS('pointerdown', 270, 270, 2, 1);
            sDoc.activeElement = null;
            const blurEv = new Event('blur');
            Object.defineProperty(blurEv, 'target', { value: sSurface, configurable: true });
            sWin.dispatchEvent(blurEv, true);
            sDoc.activeElement = sSurface;
            sendS('pointermove', 390, 270, 2, 1);
            sWin.removeEventListener('blur', stopSBlur);
            expect(sCam.centerU, 'standalone-stopped-blur-cancels-pan').toBe(0);
          } finally {
            sNav.dispose();
          }
          // Standalone closed Shadow DOM first focus + stopped blur cancels active pan.
          class ScNode {}
          class ScRoot extends MiniTarget {
            mode = 'closed' as const;
            host: ScNode;
            activeElement: MiniElement | null = null;
            constructor(host: ScNode) {
              super();
              this.host = host;
            }
          }
          class ScHost extends ScNode {
            contains(other: unknown) {
              return other === this;
            }
            getRootNode() {
              return scDoc;
            }
          }
          class ScSurface extends MiniElement {
            root!: ScRoot;
            override getRootNode() {
              return this.root as unknown as MiniDoc;
            }
            override focus() {
              this.root.activeElement = this;
            }
          }
          const scWin = Object.assign(new MiniWin(), { Node: ScNode, ShadowRoot: ScRoot });
          const scDoc = new MiniDoc();
          scDoc.defaultView = scWin;
          const scHost = new ScHost();
          const scRoot = new ScRoot(scHost);
          const scSurface = new ScSurface();
          scSurface.root = scRoot;
          scSurface.ownerDocument = scDoc;
          const scCam = createViewportCamera({
            mode: 'plan',
            centerU: 0,
            centerV: 0,
            zoom: 60,
            widthCss: 600,
            heightCss: 600,
          });
          const scNav = attachNavigation(
            scSurface as unknown as HTMLElement,
            scCam,
            scWin as unknown as Window & typeof globalThis,
          );
          try {
            const sendSc = (type: string, x: number, y: number, pid: number, buttons = 1) => {
              const ev = Object.assign(new Event(type, { cancelable: true }), {
                pointerId: pid,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons,
                clientX: x,
                clientY: y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [scSurface, scRoot, scHost, scDoc, scWin],
              });
              scWin.dispatchEvent(ev, true);
              scSurface.dispatchEvent(ev);
            };
            sendSc('pointerdown', 270, 270, 1, 1);
            sendSc('pointermove', 300, 270, 1, 1);
            expect(scCam.centerU, 'standalone-closed-shadow-pan-started').toBe(-0.5);
            const stopScBlur = (ev: Event) => {
              ev.stopPropagation();
            };
            scWin.addEventListener('blur', stopScBlur, { capture: true });
            scRoot.activeElement = null;
            const scBlur = new Event('blur');
            Object.defineProperty(scBlur, 'target', { value: scHost, configurable: true });
            scWin.dispatchEvent(scBlur, true);
            scWin.removeEventListener('blur', stopScBlur);
            sendSc('pointermove', 390, 270, 1, 1);
            expect(scCam.centerU, 'standalone-closed-shadow-stopped-blur').toBe(-0.5);
          } finally {
            scNav.dispose();
          }
        }
        {
          // View-only (!canEdit) surface shift during pointerdown capture rejects tap.
          const id = shiftId++;
          directEditable = false;
          controller.select('n2', 'replace', 'programmatic');
          const shiftOnDown = () => {
            win.removeEventListener('pointerdown', shiftOnDown);
            surface.getBoundingClientRect = () =>
              ({ left: -120, top: 0, right: 480, bottom: 600, width: 600, height: 600 }) as DOMRect;
          };
          win.addEventListener('pointerdown', shiftOnDown, { capture: true });
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          win.removeEventListener('pointerdown', shiftOnDown);
          dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          directEditable = true;
          expect(controller.selection, 'view-only-down-shift-rejects-tap').toEqual(['n2']);
          controller.clearSelection('programmatic');
        }

        // u7. Zero Set allocations on pan in a docked scene with production highlight updates,
        //     including cold background start and coincident unary-wrapper containers.
        {
          const dockedLayout = layoutGraph(
            {
              containers: [
                { id: 'droot', parentId: null },
                { id: 'wrap', parentId: 'droot' },
                { id: 'c0', parentId: 'wrap' },
                { id: 'c1', parentId: 'droot' },
              ],
              nodes: [
                { id: 'd0', containerId: 'c0' },
                { id: 'd1', containerId: 'c1' },
              ],
              landmarks: [],
              edges: [],
            },
            { placementMode: () => 'docked' },
          );
          const dockedScene = prepareScene(packScene(dockedLayout), world, 'docked-pan-test');
          expect(dockedScene.docked?.get('c0'), 'docked-pan-has-coincident-group').toBeDefined();
          const dockedCam = createViewportCamera({
            mode: 'plan',
            centerU: 2,
            centerV: 2,
            zoom: 60,
            widthCss: 600,
            heightCss: 600,
          });
          const dockedWin = new MiniWin();
          const dockedDoc = new MiniDoc();
          dockedDoc.defaultView = dockedWin;
          const dockedSurface = new MiniElement();
          const dockedCanvas = new MiniElement();
          dockedCanvas.parentNode = dockedSurface;
          dockedSurface.ownerDocument = dockedCanvas.ownerDocument = dockedDoc;
          dockedDoc.activeElement = dockedSurface;
          dockedDoc.hitTarget = dockedCanvas;
          const dInputRef: { current?: ReturnType<typeof attachRuntimeInput> } = {};
          const { controller: dCtrl } = createInteractionControllerWithLifetime(
            {
              interaction: undefined,
              snapshot: dockedScene.snapshot,
              validatedTargets: dockedScene.targets,
              invalidate() {},
            },
            () => true,
            () => true,
            (hid, settle, hidden) => dInputRef.current?.recordHover(hid, settle, hidden),
          );
          const capturedDockedLines: PolylineBatch[] = [];
          const dHighlights = createHighlights(
            {
              setChunk(_id, chunk) {
                if (chunk?.polylines) {
                  capturedDockedLines.push(...chunk.polylines);
                }
              },
              setOverlay(_id, overlay) {
                if (overlay) {
                  capturedDockedLines.push(...overlay.polylines);
                }
              },
            },
            dockedScene.snapshot,
            world,
            'docked-pan-test',
            {
              editable: true,
              docked:
                dockedScene.docked ??
                new Map([
                  ['c0', ['c0', 'c1']],
                  ['c1', ['c0', 'c1']],
                ]),
            },
          );
          let hlApplyCount = 0;
          const unsubHl = subscribeHighlightChanges(dCtrl, (changes) => {
            if (changes) {
              hlApplyCount++;
              dHighlights.apply(changes);
            }
          });
          const dockedPresentedCam = createViewportCamera({
            mode: 'plan',
            centerU: 2,
            centerV: 2,
            zoom: 60,
            widthCss: 600,
            heightCss: 600,
          });
          dInputRef.current = attachRuntimeInput(
            dockedSurface as unknown as HTMLElement,
            dockedCam,
            {
              canvas: dockedCanvas as unknown as HTMLCanvasElement,
              controller: dCtrl,
              placement: {
                scene: () => undefined,
                regions: () => undefined,
                directDetail: () => 'full',
                previewsReady: () => true,
                checkMove: () => undefined,
                preview: { revision: 0 },
                checkSwap: () => undefined,
                swap: () => ({ ok: false, reason: 'unavailable' }),
                move: () => ({ ok: false, reason: 'unavailable' }),
                invalidate() {},
              },
              size: () => ({ width: 600, height: 600 }),
              scale: () => ({ x: 1, y: 1 }),
              zoomAt() {},
              view: () => dockedCam,
              presentedView: () => dockedPresentedCam,
              frameId: () => 1,
              shapeRevision: () => 1,
              canResolve: () => true,
              canPick: () => true,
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
              resolve(source, x, y, needsHit) {
                return pickScene(
                  dockedScene,
                  source === 'displayed' ? dockedPresentedCam : dockedCam,
                  x,
                  y,
                  'full',
                  needsHit,
                );
              },
            },
            createSurfaceKeys(() => true),
          );
          try {
            const d0Bounds = dCtrl.getTarget('d0')!.bounds;
            const d0Pt = dockedCam.project(
              (d0Bounds.minU + d0Bounds.maxU) / 2,
              (d0Bounds.minV + d0Bounds.maxV) / 2,
              0,
              { x: 0, y: 0 },
            );
            const sendD = (type: string, x: number, y: number, pid: number, buttons: number) => {
              const ev = Object.assign(new Event(type, { cancelable: true }), {
                pointerId: pid,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons,
                clientX: x,
                clientY: y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [dockedCanvas, dockedSurface],
              });
              dockedWin.dispatchEvent(ev, true);
              dockedSurface.dispatchEvent(ev);
            };
            const c0Bounds = dCtrl.getTarget('c0')!.bounds;
            const c0Pt = dockedCam.project(c0Bounds.maxU - 0.1, c0Bounds.maxV - 0.1, 0, {
              x: 0,
              y: 0,
            });
            // Run cold background start first on the fresh highlight instance, followed by
            // none/selected/focused node->container pans and selected/focused docked-wrapper->node pans.
            for (const mode of [
              'background',
              'none',
              'selected',
              'focused',
              'wrapperSelected',
              'wrapperFocused',
              'wrapperSelectedDirect',
              'wrapperFocusedDirect',
            ] as const) {
              dockedCam.flyTo({ centerU: 2, centerV: 2, zoom: 60 }, 0);
              dCtrl.clearSelection('programmatic');
              dCtrl.setFocus(null, 'programmatic');
              dCtrl.setHover(null, 'programmatic');
              if (mode === 'selected') {
                dCtrl.select('d0', 'replace', 'programmatic');
              } else if (mode === 'focused') {
                dCtrl.setFocus('d0', 'programmatic');
              } else if (mode === 'wrapperSelected' || mode === 'wrapperSelectedDirect') {
                dCtrl.select('c0', 'replace', 'programmatic');
              } else if (mode === 'wrapperFocused' || mode === 'wrapperFocusedDirect') {
                dCtrl.setFocus('c0', 'programmatic');
              }
              const directRelease =
                mode === 'wrapperSelectedDirect' || mode === 'wrapperFocusedDirect';
              const toNode =
                mode === 'wrapperSelected' ||
                mode === 'wrapperFocused' ||
                mode === 'wrapperSelectedDirect' ||
                mode === 'wrapperFocusedDirect';
              const startX = mode === 'background' ? 10 : toNode ? c0Pt.x : d0Pt.x;
              const startY = mode === 'background' ? 10 : toNode ? c0Pt.y : d0Pt.y;
              const endX = toNode ? d0Pt.x : c0Pt.x;
              const endY = toNode ? d0Pt.y : c0Pt.y;
              if (mode !== 'background') {
                sendD('pointermove', startX, startY, 1, 0);
                expect(dCtrl.hoveredId, `docked-pan-initial-hover-${mode}`).toBe(
                  toNode ? 'c0' : 'd0',
                );
              }
              const applyBeforePan = hlApplyCount;
              const startCenterU = dockedCam.centerU;
              sendD('pointerdown', startX, startY, 1, 1);
              const OrigSet = globalThis.Set;
              let dockedSetCount = 0;
              class CountingDockedSet<T> extends OrigSet<T> {
                constructor(values?: readonly T[] | Iterable<T> | null) {
                  super(values);
                  dockedSetCount++;
                }
              }
              try {
                globalThis.Set = CountingDockedSet;
                if (!directRelease) {
                  for (let i = 1; i <= 10; i++) {
                    const t = i / 10;
                    sendD(
                      'pointermove',
                      startX + (endX - startX) * t,
                      startY + (endY - startY) * t,
                      1,
                      1,
                    );
                  }
                }
                // Release before the next presented frame so pointerup itself restores hover.
                sendD('pointerup', endX, endY, 1, 0);
              } finally {
                globalThis.Set = OrigSet;
              }
              expect(dockedCam.centerU, `docked-pan-moved-camera-${mode}`).not.toBe(startCenterU);
              expect(dCtrl.hoveredId, `docked-pan-restored-${mode}`).toBe(toNode ? 'd0' : 'c0');
              expect(hlApplyCount, `docked-pan-applied-highlight-${mode}`).toBeGreaterThan(
                applyBeforePan,
              );
              expect(dockedSetCount, `docked-pan-zero-set-allocations-${mode}`).toBe(0);
            }
            dCtrl.clearSelection('programmatic');
            dCtrl.setFocus(null, 'programmatic');
            // Idle hover transitions onto a docked container must perform zero WeakSet.add writes
            // and emit the internal wall contour symbol rather than a public wall property.
            dockedCam.flyTo({ centerU: 2, centerV: 2, zoom: 60 }, 0);
            const wsDesc = Object.getOwnPropertyDescriptor(WeakSet.prototype, 'add')!;
            const origWsAdd = wsDesc.value as <T extends WeakKey>(
              this: WeakSet<T>,
              value: T,
            ) => WeakSet<T>;
            let dockedWsAdds = 0;
            Object.defineProperty(WeakSet.prototype, 'add', {
              ...wsDesc,
              value<T extends WeakKey>(this: WeakSet<T>, value: T) {
                dockedWsAdds++;
                return origWsAdd.call(this, value);
              },
            });
            try {
              const outIds: string[] = [];
              for (let i = 0; i < 6; i++) {
                sendD('pointermove', c0Pt.x, c0Pt.y, 2, 0);
                dHighlights.prepareDirect([0], dockedCam, 0, () => 0);
                dHighlights.append(0, 'plan', 'full', outIds, 0, true);
                sendD('pointermove', d0Pt.x, d0Pt.y, 2, 0);
                dHighlights.prepareDirect([0], dockedCam, 0, () => 0);
                dHighlights.append(0, 'plan', 'full', outIds, 0, true);
              }
            } finally {
              Object.defineProperty(WeakSet.prototype, 'add', wsDesc);
            }
            expect(dockedWsAdds, 'docked-idle-hover-zero-weakset-adds').toBe(0);
            const wallBatch = capturedDockedLines.find(
              (batch) => (batch as WallPolylineBatch)[WALL_CONTOUR] === true,
            );
            expect(wallBatch, 'docked-overlay-uses-internal-wall-symbol').toBeDefined();
            expect('wall' in (wallBatch as object), 'docked-overlay-no-public-wall').toBe(false);
          } finally {
            unsubHl();
            dHighlights.dispose();
            dInputRef.current?.dispose();
          }
        }

        // v1. Free-slot choice and capture-phase source occlusion reject move with 'unavailable',
        //     and finishRelease checks releaseFailed before invoking travel()/canMove/onPreview.
        for (const gesture of ['drag', 'choice'] as const) {
          for (const stage of ['capture', 'lpc'] as const) {
            const id = shiftId++;
            if (gesture === 'choice') {
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
              expect(showFrame(), `free-src-${gesture}-${stage}-frame`).toBe(8);
              dispatch('pointerdown', freePt.x, freePt.y, id, { capture: true });
            } else {
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
              expect(showFrame(), `free-src-${gesture}-${stage}-frame`).toBe(8);
            }
            const origHit = doc.elementFromPoint.bind(doc);
            const origRelease = surface.releasePointerCapture.bind(surface);
            let coverSource = stage === 'capture';
            doc.elementFromPoint = (qx?: number, qy?: number) => {
              if (
                coverSource &&
                qx !== undefined &&
                qy !== undefined &&
                Math.hypot(qx - p0.x, qy - p0.y) < 30
              ) {
                return childCover;
              }
              return origHit(qx, qy);
            };
            const onCapUp = () => {
              win.removeEventListener('pointerup', onCapUp);
              coverSource = stage === 'lpc';
            };
            if (stage === 'lpc') {
              surface.releasePointerCapture = (pid: number) => {
                coverSource = false;
                origRelease(pid);
              };
            }
            win.addEventListener('pointerup', onCapUp, { capture: true });
            dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
            win.removeEventListener('pointerup', onCapUp);
            doc.elementFromPoint = origHit;
            Reflect.deleteProperty(surface, 'releasePointerCapture');
            expect(runtime.editor!.revision, `free-src-${gesture}-${stage}-rev`).toBe(0);
            expect(previews.at(-2)?.reason, `free-src-${gesture}-${stage}-reason`).toBe(
              'unavailable',
            );
          }
        }
        {
          // Pre-end releaseFailed on a crossed pressed release skips travel()/canMove/onPreview(null-reason).
          const id = shiftId++;
          let canMoveCalls = 0;
          onCanMove = () => {
            canMoveCalls++;
            return true;
          };
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const callsBeforeUp = canMoveCalls;
          const previewsBeforeUp = previews.length;
          const origRelease = surface.releasePointerCapture.bind(surface);
          doc.hitTarget = childCover;
          surface.releasePointerCapture = (pid: number) => {
            doc.hitTarget = canvas;
            origRelease(pid);
          };
          dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          doc.hitTarget = canvas;
          onCanMove = undefined;
          expect(canMoveCalls, 'failed-pressed-no-extra-canMove').toBe(callsBeforeUp);
          expect(
            previews.slice(previewsBeforeUp).some((p) => p !== null && p.reason === null),
            'failed-pressed-no-allowing-preview',
          ).toBe(false);
          expect(runtime.editor!.revision, 'failed-pressed-rev').toBe(0);
        }

        // v2. Reentrant contact started in onPreview(null) during invalidated armed pointerup
        //     cannot be committed by the old pointerup; second pointerdown cancels armed;
        //     subsequent idle pointerup/pointermove keep hover and idleToken/idleGen in sync.
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'reentrant-armed-inv-frame').toBe(16);
          const stopDown = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopDown, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopDown);
          let startedNested = false;
          onPreviewHook = (val) => {
            if (val === null && !startedNested) {
              startedNested = true;
              onPreviewHook = undefined;
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              dispatch('pointermove', insideN1, p1.y, id, { capture: true });
              showFrame();
            }
          };
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          onPreviewHook = undefined;
          expect(startedNested, 'reentrant-armed-inv-nested-ran').toBe(true);
          expect(runtime.editor!.revision, 'reentrant-armed-inv-no-commit').toBe(0);
          expect(runtimeInput.placement.active, 'reentrant-armed-inv-keeps-new').toBe(true);
          dispatch('pointercancel', insideN1, p1.y, id, { capture: true });
        }
        {
          // Second pointerdown after a stopped armed pointerdown cancels the armed gesture.
          const id1 = shiftId++;
          const id2 = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id1, { capture: true, buttons: 0 });
          expect(showFrame(), 'second-down-armed-frame').toBe(16);
          const stopDown = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopDown, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopDown);
          dispatch('pointerdown', insideN1, p1.y, id2, { capture: true });
          dispatch('pointerup', insideN1, p1.y, id2, { capture: true });
          expect(runtime.editor!.revision, 'second-down-armed-no-swap').toBe(0);
        }
        {
          // After a stopped armed pointerdown, pointerup over n0 refreshes hover via fresh idleToken.
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(controller.hoveredId, 'armed-idle-token-before').toBe('n1');
          const stopDown = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopDown, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopDown);
          dispatch('pointerup', p0.x, p0.y, id, { capture: true, buttons: 0 });
          expect(controller.hoveredId, 'armed-idle-token-updates-hover').toBe('n0');
        }

        // v3. CSS scale(0.5) inside final canSwap/canMove rejects choice exceeding 4 px,
        //     and post-end scale(0.5) cancels a pressed click instead of promoting to drag.
        for (const kind of ['swap', 'move'] as const) {
          const id = shiftId++;
          const destPt = kind === 'swap' ? p1 : freePt;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', destPt.x, destPt.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `policy-scale-choice-${kind}-frame`).toBe(kind === 'swap' ? 16 : 8);
          dispatch('pointerdown', destPt.x - 3, destPt.y, id, { capture: true });
          dispatch('pointermove', destPt.x, destPt.y, id, { capture: true });
          if (kind === 'swap') {
            onCanSwap = () => {
              directScale = 2;
              return true;
            };
          } else {
            onCanMove = () => {
              directScale = 2;
              return true;
            };
          }
          dispatch('pointerup', destPt.x, destPt.y, id, { capture: true });
          onCanSwap = undefined;
          onCanMove = undefined;
          directScale = 1;
          expect(runtime.editor!.revision, `policy-scale-choice-${kind}-rejected`).toBe(0);
        }
        {
          const id = shiftId++;
          let canMoveDuringUp = 0;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          onCanMove = () => {
            canMoveDuringUp++;
            return true;
          };
          const previewsBefore = previews.length;
          const origRelease = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (pid: number) => {
            directScale = 2;
            origRelease(pid);
          };
          dispatch('pointerup', p0.x + 3, p0.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          directScale = 1;
          onCanMove = undefined;
          expect(canMoveDuringUp, 'post-end-scale-pressed-no-drag-canMove').toBe(0);
          expect(previews.length, 'post-end-scale-pressed-no-preview').toBe(previewsBefore);
          expect(runtime.editor!.revision, 'post-end-scale-pressed-no-commit').toBe(0);
        }

        // v4. Exiting a silhouette (clearing press) then crossing 4 px before late-capture
        //     scale(2) must still start pan on both move and release.
        for (const phase of ['move', 'up'] as const) {
          const id = shiftId++;
          const beforeU = camera.centerU;
          onCanMove = () => false;
          let rightEdgeX = Math.floor(p0.x);
          while (rightEdgeX < p0.x + 80) {
            const probe = pickScene(scene, camera, rightEdgeX + 1, p0.y, 'full');
            if (!probe || probe.kind !== 'node' || probe.id !== 'n0') {
              break;
            }
            rightEdgeX++;
          }
          dispatch('pointerdown', rightEdgeX, p0.y, id, { capture: true });
          dispatch('pointermove', rightEdgeX + 2, p0.y, id, { capture: true });
          expect(runtimeInput.trackingPress, `post-exit-pan-${phase}-press-cleared`).toBe(false);
          const scaleOnNext = () => {
            win.removeEventListener(phase === 'move' ? 'pointermove' : 'pointerup', scaleOnNext);
            directScale = 0.5;
          };
          win.addEventListener(phase === 'move' ? 'pointermove' : 'pointerup', scaleOnNext, {
            capture: true,
          });
          if (phase === 'move') {
            dispatch('pointermove', rightEdgeX + 6, p0.y, id, { capture: true });
            dispatch('pointerup', rightEdgeX + 6, p0.y, id, { capture: true });
          } else {
            dispatch('pointerup', rightEdgeX + 6, p0.y, id, { capture: true });
          }
          win.removeEventListener(phase === 'move' ? 'pointermove' : 'pointerup', scaleOnNext);
          directScale = 1;
          onCanMove = undefined;
          expect(camera.centerU, `post-exit-pan-${phase}-panned`).not.toBe(beforeU);
          camera.flyTo({ centerU: beforeU, centerV: camera.centerV, zoom: camera.zoom }, 0);
        }

        // v5. View-only pointerdown records negative hit when frame is unpresented without calling
        //     canResolve/view, and honors focus transfer in capture without stealing focus or selecting.
        {
          const id = shiftId++;
          directEditable = false;
          directPresentedVisible = false;
          controller.select('n2', 'replace', 'programmatic');
          const viewBeforeCap = directViewCalls;
          const canResolveBeforeCap = directCanResolveCalls;
          let viewAfterCap = 0;
          let canResolveAfterCap = 0;
          const revealOnDown = () => {
            win.removeEventListener('pointerdown', revealOnDown);
            viewAfterCap = directViewCalls;
            canResolveAfterCap = directCanResolveCalls;
            directPresentedVisible = true;
          };
          win.addEventListener('pointerdown', revealOnDown, { capture: true });
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          win.removeEventListener('pointerdown', revealOnDown);
          dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          directPresentedVisible = true;
          directEditable = true;
          expect(viewAfterCap - viewBeforeCap, 'view-only-unpresented-zero-view-calls').toBe(0);
          expect(
            canResolveAfterCap - canResolveBeforeCap,
            'view-only-unpresented-zero-canResolve-calls',
          ).toBe(0);
          expect(controller.selection, 'view-only-unpresented-down-no-select').toEqual(['n2']);
          controller.clearSelection('programmatic');
        }
        {
          const id = shiftId++;
          const btnA = new MiniElement();
          const btnB = new MiniElement();
          btnA.ownerDocument = btnB.ownerDocument = doc;
          doc.activeElement = btnA;
          directEditable = false;
          controller.select('n2', 'replace', 'programmatic');
          const focusBtnB = () => {
            win.removeEventListener('pointerdown', focusBtnB);
            doc.activeElement = btnB;
          };
          win.addEventListener('pointerdown', focusBtnB, { capture: true });
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          win.removeEventListener('pointerdown', focusBtnB);
          dispatch('pointerup', p0.x, p0.y, id, { capture: true });
          directEditable = true;
          expect(doc.activeElement, 'view-only-focus-transfer-kept').toBe(btnB);
          expect(controller.selection, 'view-only-focus-transfer-no-select').toEqual(['n2']);
          doc.activeElement = surface;
          controller.clearSelection('programmatic');
        }

        // v6. Lost pending capture + stopped pointerup (including touch) cleans up locked contact.
        for (const pType of ['mouse', 'touch'] as const) {
          const id = shiftId++;
          onCanMove = () => false;
          dispatch('pointerdown', p0.x, p0.y, id, {
            capture: true,
            trusted: true,
            pointerType: pType,
          });
          surface.captured.delete(id);
          const stoppedUp = Object.assign(new Event('pointerup', { cancelable: true }), {
            pointerId: id,
            pointerType: pType,
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: p0.x,
            clientY: p0.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(stoppedUp, true);
          onCanMove = undefined;
          expect(runtimeInput.trackingPress, `lost-pending-stopped-up-${pType}`).toBe(false);
          expect(runtime.editor!.begin('n0'), `lost-pending-begin-${pType}`).toEqual({ ok: true });
          expect(runtime.editor!.cancel()).toBe(true);
        }

        // v7. A single visibilitychange dispatched to window then document does not cancel a
        //     reentrant begin() started inside onPreview(null).
        {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'vis-dedup-frame').toBe(16);
          let restarted = false;
          onPreviewHook = (val) => {
            if (val === null && !restarted) {
              restarted = true;
              onPreviewHook = undefined;
              expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
            }
          };
          doc.hidden = true;
          const visEv = new Event('visibilitychange');
          win.dispatchEvent(visEv, true);
          doc.dispatchEvent(visEv, true);
          doc.hidden = false;
          onPreviewHook = undefined;
          expect(restarted, 'vis-dedup-restarted').toBe(true);
          expect(runtimeInput.placement.active, 'vis-dedup-keeps-reentrant-begin').toBe(true);
          expect(runtime.editor!.cancel()).toBe(true);
        }

        // v8. Throwing onSelectionChange after setHover on locked/view-only click keeps release coords.
        for (const mode of ['locked', 'viewOnly'] as const) {
          const id = shiftId++;
          if (mode === 'locked') {
            onCanMove = () => false;
          } else {
            directEditable = false;
          }
          let edgeX = Math.floor(p0.x);
          while (edgeX < p0.x + 80) {
            const probe = pickScene(scene, camera, edgeX + 1, p0.y, 'full');
            if (!probe || probe.kind !== 'node' || probe.id !== 'n0') {
              break;
            }
            edgeX++;
          }
          const preDownHit = pickScene(scene, camera, edgeX - 2, p0.y, 'full');
          const preUpHit = pickScene(scene, camera, edgeX, p0.y, 'full');
          expect(
            preDownHit && 'id' in preDownHit ? preDownHit.id : null,
            `v8-ctrl-down-${mode}`,
          ).toBe('n0');
          expect(preUpHit && 'id' in preUpHit ? preUpHit.id : null, `v8-ctrl-up-${mode}`).toBe(
            'n0',
          );
          dispatch('pointerdown', edgeX - 2, p0.y, id, { capture: true });
          let threw = false;
          let selThrew = false;
          const unsubSel = controller.subscribe(() => {
            if (!selThrew && controller.selection.includes('n0')) {
              selThrew = true;
              controller.setHover('n2', 'programmatic');
              throw new Error('selection-boom');
            }
          });
          try {
            dispatch('pointerup', edgeX, p0.y, id, { capture: true });
          } catch (error) {
            threw = error instanceof Error && error.message === 'selection-boom';
          } finally {
            unsubSel();
            onCanMove = undefined;
            directEditable = true;
          }
          expect(threw, `throw-sel-coords-${mode}-threw`).toBe(true);
          camera.panBy(-1, 0);
          const ctrlShiftedDown = pickScene(scene, camera, edgeX - 2, p0.y, 'full');
          const ctrlShiftedUp = pickScene(scene, camera, edgeX, p0.y, 'full');
          expect(
            ctrlShiftedDown && 'id' in ctrlShiftedDown ? ctrlShiftedDown.id : null,
            `v8-ctrl-shifted-down-${mode}`,
          ).toBe('n0');
          expect(
            ctrlShiftedUp && 'id' in ctrlShiftedUp ? ctrlShiftedUp.id : null,
            `v8-ctrl-shifted-up-${mode}`,
          ).toBe('root');
          const nextHit = runtimeInput.prepareHover(camera, 'full', true);
          camera.panBy(1, 0);
          expect(
            nextHit && 'id' in nextHit ? nextHit.id : null,
            `throw-sel-coords-${mode}-pos`,
          ).toBe('root');
          controller.clearSelection('programmatic');
        }

        // w1. Deferred free-slot choice (accepted on flush() after frame commit) re-checks the
        //     4 px choice radius when final canMove shrinks CSS scale via scale() or rect width
        //     (centered on freePt so input.owns() passes and only withinRadius() rejects 3 -> 6 px),
        //     while a 2 -> 4 px control under the same shrunk rect commits cleanly.
        for (const shrinkVia of ['scale', 'rect'] as const) {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          // Do not call showFrame() before pointerdown/pointerup so accept() defers to flush().
          dispatch('pointerdown', freePt.x - 3, freePt.y, id, { capture: true });
          dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
          let deferredCanMoveRan = false;
          onCanMove = () => {
            deferredCanMoveRan = true;
            if (shrinkVia === 'scale') {
              directScale = 2;
            } else {
              const left = freePt.x / 2;
              const top = freePt.y / 2;
              surface.getBoundingClientRect = () =>
                ({
                  left,
                  top,
                  right: left + 300,
                  bottom: top + 300,
                  width: 300,
                  height: 300,
                }) as DOMRect;
            }
            return true;
          };
          dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
          expect(deferredCanMoveRan, `deferred-choice-scale-${shrinkVia}-waits`).toBe(false);
          expect(showFrame(), `deferred-choice-scale-${shrinkVia}-frame`).toBe(8);
          runtimeInput.placement.flush();
          onCanMove = undefined;
          directScale = 1;
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(deferredCanMoveRan, `deferred-choice-scale-${shrinkVia}-ran`).toBe(true);
          expect(runtime.editor!.revision, `deferred-choice-scale-${shrinkVia}-rejected`).toBe(0);
          expect(previews.at(-2)?.reason, `deferred-choice-scale-${shrinkVia}-reason`).toBe(
            'unavailable',
          );
        }
        {
          // Positive control: 2 px travel under the exact same 0.5x rect shrink around freePt
          // stays at 4 px (within TAP_RADIUS_CSS) and commits cleanly on deferred flush().
          const ctrlWin = new MiniWin();
          const ctrlDoc = new MiniDoc();
          ctrlDoc.defaultView = ctrlWin;
          const ctrlSurface = new MiniElement();
          const ctrlCanvas = new MiniElement();
          ctrlCanvas.parentNode = ctrlSurface;
          ctrlSurface.ownerDocument = ctrlCanvas.ownerDocument = ctrlDoc;
          ctrlDoc.activeElement = ctrlSurface;
          ctrlDoc.hitTarget = ctrlCanvas;
          let ctrlShrink = false;
          const ctrlScene = prepareScene(packScene(layout), world, 'deferred-rect-ctrl', {
            placement: {
              baseKey: 'deferred-rect-ctrl',
              canMove: () => {
                if (ctrlShrink) {
                  const left = freePt.x / 2;
                  const top = freePt.y / 2;
                  ctrlSurface.getBoundingClientRect = () =>
                    ({
                      left,
                      top,
                      right: left + 300,
                      bottom: top + 300,
                      width: 300,
                      height: 300,
                    }) as DOMRect;
                }
                return true;
              },
            },
          });
          const ctrlInputRef: { current?: ReturnType<typeof attachRuntimeInput> } = {};
          const { controller: ctrlCtrl } = createInteractionControllerWithLifetime(
            {
              interaction: undefined,
              snapshot: ctrlScene.snapshot,
              validatedTargets: ctrlScene.targets,
              invalidate() {},
            },
            () => true,
            () => true,
            (hid, settle, hidden) => ctrlInputRef.current?.recordHover(hid, settle, hidden),
          );
          const ctrlRt = createPlacementRuntime({
            scene: () => ctrlScene,
            ready: () => true,
            active: () => ctrlInputRef.current?.placement.active ?? false,
            begin: (nid) =>
              ctrlInputRef.current ? ctrlInputRef.current.placement.begin(nid) : 'unavailable',
            cancel: () => ctrlInputRef.current?.placement.cancel() ?? false,
            publish(_binding, draft, accepted) {
              const preparedMove = ctrlScene.prepareMove(draft);
              draft.commit();
              preparedMove.commit({ installSceneChunk() {}, setChunk() {} });
              accepted();
            },
          });
          ctrlRt.install();
          ctrlInputRef.current = attachRuntimeInput(
            ctrlSurface as unknown as HTMLElement,
            camera,
            {
              canvas: ctrlCanvas as unknown as HTMLCanvasElement,
              controller: ctrlCtrl,
              placement: {
                scene: () => ctrlScene,
                regions: () => undefined,
                directDetail: () => 'full',
                previewsReady: () => true,
                checkMove: ctrlRt.checkMove,
                preview: { revision: 0 },
                checkSwap: ctrlRt.checkSwap,
                swap: ctrlRt.swap,
                move: ctrlRt.move,
                invalidate() {},
              },
              size: () => ({ width: 600, height: 600 }),
              scale: () => ({ x: 1, y: 1 }),
              zoomAt() {},
              view: () => camera,
              presentedView: () => camera,
              frameId: () => 1,
              shapeRevision: () => 1,
              canResolve: () => true,
              canPick: () => true,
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
                return pickScene(ctrlScene, camera, x, y, 'full', needsHit);
              },
            },
            createSurfaceKeys(() => true),
          );
          try {
            const sendCtrl = (type: string, x: number, y: number, buttons: number) => {
              const ev = Object.assign(new Event(type, { cancelable: true }), {
                pointerId: 88,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons,
                clientX: x,
                clientY: y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [ctrlCanvas, ctrlSurface],
              });
              ctrlWin.dispatchEvent(ev, true);
              ctrlSurface.dispatchEvent(ev);
            };
            expect(ctrlRt.editor!.begin('n0'), 'deferred-choice-ctrl-begin').toEqual({ ok: true });
            sendCtrl('pointerdown', freePt.x - 2, freePt.y, 1);
            sendCtrl('pointermove', freePt.x, freePt.y, 1);
            ctrlShrink = true;
            sendCtrl('pointerup', freePt.x, freePt.y, 0);
            ctrlInputRef.current.placement.prepare(
              { setChunk() {}, setOverlay() {} },
              camera,
              undefined,
              100,
              'full',
            );
            ctrlInputRef.current.placement.commit();
            ctrlInputRef.current.placement.flush();
            expect(ctrlRt.editor!.revision, 'deferred-choice-ctrl-2px-commits').toBe(1);
          } finally {
            ctrlInputRef.current.dispose();
          }
        }

        // w2. Second contact pointerdown after a stopped armed pointerdown cancels the armed edit
        //     without starting a tap/selection or cancelling a reentrant begin(), and dispose()
        //     inside onPreview(null) during invalidatePendingDown halts capture probes cleanly.
        for (const pType of ['mouse', 'touch'] as const) {
          const id1 = shiftId++;
          const id2 = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id1, { capture: true, buttons: 0 });
          expect(showFrame(), `second-contact-stopped-${pType}-frame`).toBe(16);
          const stopDown = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopDown, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopDown);
          dispatch('pointerdown', insideN1, p1.y, id2, { capture: true, pointerType: pType });
          dispatch('pointerup', insideN1, p1.y, id2, { capture: true, pointerType: pType });
          expect(controller.selection, `second-contact-stopped-${pType}-no-select`).toEqual(['n2']);
          expect(runtime.editor!.revision, `second-contact-stopped-${pType}-no-swap`).toBe(0);
          controller.clearSelection('programmatic');
        }
        {
          // Reentrant begin() inside onPreview(null) triggered by second pointerdown survives.
          const id1 = shiftId++;
          const id2 = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id1, { capture: true, buttons: 0 });
          expect(showFrame(), 'second-down-reentrant-begin-frame').toBe(16);
          const stopDown = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopDown, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopDown);
          let restarted = false;
          onPreviewHook = (val) => {
            if (val === null && !restarted) {
              restarted = true;
              onPreviewHook = undefined;
              expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
            }
          };
          dispatch('pointerdown', insideN1, p1.y, id2, { capture: true });
          onPreviewHook = undefined;
          expect(restarted, 'second-down-reentrant-begin-ran').toBe(true);
          expect(runtimeInput.placement.active, 'second-down-reentrant-begin-kept').toBe(true);
          expect(runtime.editor!.cancel()).toBe(true);
        }
        for (const evType of [
          'pointerdown',
          'pointermove',
          'pointerup',
          'pointercancel',
          'pointerleave',
        ] as const) {
          const dispWin = new MiniWin();
          const dispDoc = new MiniDoc();
          dispDoc.defaultView = dispWin;
          const dispSurface = new MiniElement();
          const dispCanvas = new MiniElement();
          dispCanvas.parentNode = dispSurface;
          dispSurface.ownerDocument = dispCanvas.ownerDocument = dispDoc;
          dispDoc.activeElement = dispSurface;
          dispDoc.hitTarget = dispCanvas;
          const dispInputRef: { current?: ReturnType<typeof attachRuntimeInput> } = {};
          let armDispose = false;
          let disposedFlag = false;
          const dispScene = prepareScene(packScene(layout), world, `disp-inv-${evType}`, {
            placement: {
              baseKey: `disp-inv-${evType}`,
              canMove: () => true,
              onPreview(val) {
                if (armDispose && val === null && !disposedFlag) {
                  disposedFlag = true;
                  dispInputRef.current?.dispose();
                }
              },
            },
          });
          const { controller: dispCtrl } = createInteractionControllerWithLifetime(
            {
              interaction: undefined,
              snapshot: dispScene.snapshot,
              validatedTargets: dispScene.targets,
              invalidate() {},
            },
            () => true,
            () => true,
            (hid, settle, hidden) => dispInputRef.current?.recordHover(hid, settle, hidden),
          );
          const dispRt = createPlacementRuntime({
            scene: () => dispScene,
            ready: () => true,
            active: () => dispInputRef.current?.placement.active ?? false,
            begin: (nid) =>
              dispInputRef.current ? dispInputRef.current.placement.begin(nid) : 'unavailable',
            cancel: () => dispInputRef.current?.placement.cancel() ?? false,
            publish(_binding, _draft, accepted) {
              accepted();
            },
          });
          dispRt.install();
          dispInputRef.current = attachRuntimeInput(
            dispSurface as unknown as HTMLElement,
            camera,
            {
              canvas: dispCanvas as unknown as HTMLCanvasElement,
              controller: dispCtrl,
              placement: {
                scene: () => dispScene,
                regions: () => undefined,
                directDetail: () => 'full',
                previewsReady: () => true,
                checkMove: dispRt.checkMove,
                preview: { revision: 0 },
                checkSwap: dispRt.checkSwap,
                swap: dispRt.swap,
                move: dispRt.move,
                invalidate() {},
              },
              size: () => ({ width: 600, height: 600 }),
              scale: () => ({ x: 1, y: 1 }),
              zoomAt() {},
              view: () => camera,
              presentedView: () => camera,
              frameId: () => 1,
              shapeRevision: () => 1,
              canResolve: () => true,
              canPick: () => true,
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
                return pickScene(dispScene, camera, x, y, 'full', needsHit);
              },
            },
            createSurfaceKeys(() => true),
          );
          let postDisposeRectReads = 0;
          let postDisposeWeakRefs = 0;
          const origRect = dispSurface.getBoundingClientRect.bind(dispSurface);
          dispSurface.getBoundingClientRect = () => {
            if (disposedFlag) {
              postDisposeRectReads++;
            }
            return origRect();
          };
          const OrigWeakRef = globalThis.WeakRef;
          class CountingWeakRef<T extends WeakKey> extends OrigWeakRef<T> {
            constructor(target: T) {
              super(target);
              if (disposedFlag) {
                postDisposeWeakRefs++;
              }
            }
          }
          expect(dispRt.editor!.begin('n0'), `dispose-in-invalidate-${evType}-begin`).toEqual({
            ok: true,
          });
          const stopDisp = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          dispWin.addEventListener('pointerdown', stopDisp, { capture: true });
          const firstDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: 77,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [dispCanvas, dispSurface],
          });
          dispWin.dispatchEvent(firstDown, true);
          dispWin.removeEventListener('pointerdown', stopDisp);
          armDispose = true;
          const followEv = Object.assign(new Event(evType, { cancelable: true }), {
            pointerId: 77,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: evType === 'pointerdown' ? 1 : 0,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [dispCanvas, dispSurface],
          });
          try {
            globalThis.WeakRef = CountingWeakRef;
            if (evType !== 'pointerleave') {
              dispWin.dispatchEvent(followEv, true);
            }
            dispSurface.dispatchEvent(followEv);
          } finally {
            globalThis.WeakRef = OrigWeakRef;
          }
          expect(disposedFlag, `dispose-in-invalidate-${evType}-disposed`).toBe(true);
          expect(postDisposeRectReads, `dispose-in-invalidate-${evType}-no-rect-reads`).toBe(0);
          expect(postDisposeWeakRefs, `dispose-in-invalidate-${evType}-no-weakrefs`).toBe(0);
        }
        // pointerleave after a stopped armed pointerdown preserves programmatic setHover and
        // reentrant begin() from onPreview(null), and still clears hover if onPreview(null) throws.
        for (const variant of ['setHover', 'reentrantBegin', 'throw'] as const) {
          const id = shiftId++;
          expect(runtime.editor!.begin('n0'), `leave-armed-${variant}-begin`).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `leave-armed-${variant}-frame`).toBe(16);
          expect(controller.hoveredId, `leave-armed-${variant}-hover-before`).toBe('n1');
          const stopDown = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopDown, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopDown);
          let hookRan = false;
          onPreviewHook = (val) => {
            if (val === null && !hookRan) {
              hookRan = true;
              onPreviewHook = undefined;
              if (variant === 'setHover') {
                controller.setHover('n2', 'programmatic');
              } else if (variant === 'reentrantBegin') {
                expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
                dispatch('pointermove', insideN1, p1.y, id + 100, { capture: true, buttons: 0 });
              } else {
                throw new Error('leave-boom');
              }
            }
          };
          let threw = false;
          try {
            surface.dispatchEvent(
              Object.assign(new Event('pointerleave', { cancelable: false }), {
                pointerId: id,
                pointerType: 'mouse',
                clientX: 601,
                clientY: p1.y,
              }),
            );
          } catch (error) {
            threw = error instanceof Error && error.message === 'leave-boom';
          } finally {
            onPreviewHook = undefined;
          }
          expect(hookRan, `leave-armed-${variant}-hook-ran`).toBe(true);
          if (variant === 'setHover') {
            expect(controller.hoveredId, 'leave-armed-setHover-preserved').toBe('n2');
            controller.setHover(null, 'programmatic');
          } else if (variant === 'reentrantBegin') {
            expect(runtimeInput.placement.active, 'leave-armed-reentrant-active').toBe(true);
            expect(previews.at(-1)?.swap?.[1].nodeId, 'leave-armed-reentrant-swap').toBe('n1');
            expect(runtime.editor!.cancel()).toBe(true);
          } else {
            expect(threw, 'leave-armed-throw-propagated').toBe(true);
            expect(controller.hoveredId, 'leave-armed-throw-cleared-hover').toBeNull();
            expect(
              runtimeInput.prepareHover(camera, 'full', true),
              'leave-armed-throw-no-restore',
            ).toBeUndefined();
          }
        }

        // w3. Post-silhouette-exit coalesced pointermove crossing 4 px before late-capture
        //     scale(2) or stopPropagation() still starts pan on subsequent allowed motion.
        for (const mode of ['scale', 'stopped'] as const) {
          const id = shiftId++;
          const beforeU = camera.centerU;
          onCanMove = () => false;
          let rightEdgeX = Math.floor(p0.x);
          while (rightEdgeX < p0.x + 80) {
            const probe = pickScene(scene, camera, rightEdgeX + 1, p0.y, 'full');
            if (!probe || probe.kind !== 'node' || probe.id !== 'n0') {
              break;
            }
            rightEdgeX++;
          }
          dispatch('pointerdown', rightEdgeX, p0.y, id, { capture: true });
          dispatch('pointermove', rightEdgeX + 2, p0.y, id, { capture: true });
          expect(runtimeInput.trackingPress, `post-exit-coalesced-${mode}-press-cleared`).toBe(
            false,
          );
          const interceptMove = (ev: Event) => {
            win.removeEventListener('pointermove', interceptMove);
            if (mode === 'scale') {
              directScale = 0.5;
            } else {
              ev.stopPropagation();
            }
          };
          win.addEventListener('pointermove', interceptMove, { capture: true });
          dispatch('pointermove', mode === 'scale' ? rightEdgeX + 3 : rightEdgeX + 2, p0.y, id, {
            capture: true,
            coalesced: [
              { x: rightEdgeX + 6, y: p0.y },
              { x: mode === 'scale' ? rightEdgeX + 3 : rightEdgeX + 2, y: p0.y },
            ],
          });
          win.removeEventListener('pointermove', interceptMove);
          if (mode === 'stopped') {
            dispatch('pointermove', rightEdgeX + 3, p0.y, id, { capture: true });
          }
          dispatch('pointerup', rightEdgeX + 3, p0.y, id, { capture: true });
          directScale = 1;
          onCanMove = undefined;
          expect(camera.centerU, `post-exit-coalesced-${mode}-panned`).not.toBe(beforeU);
          camera.flyTo({ centerU: beforeU, centerV: camera.centerV, zoom: camera.zoom }, 0);
        }

        // w4. Releasing a drag over an already-shown denied pair preserves denied(target) without
        //     emitting unavailable(null), and a direct crossed pressed release onto an unshown
        //     neighbor emits unavailable(target) -> null when no shift occurs.
        {
          const id = shiftId++;
          allowSwap = false;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'denied-drag-release-frame').toBe(10);
          expect(previews.at(-1)?.reason, 'denied-drag-release-shown').toBe('denied');
          const beforeUp = previews.length;
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          allowSwap = true;
          const afterUp = previews.slice(beforeUp);
          expect(afterUp, 'denied-drag-release-only-null').toEqual([null]);
          expect(runtime.editor!.revision, 'denied-drag-release-rev').toBe(0);
        }
        {
          const id = shiftId++;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const beforeUp = previews.length;
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          const afterUp = previews.slice(beforeUp);
          expect(afterUp.length, 'direct-pressed-swap-count').toBe(2);
          expect(afterUp[0]?.reason, 'direct-pressed-swap-reason').toBe('unavailable');
          expect(afterUp[0]?.target, 'direct-pressed-swap-target').toEqual(
            scene.placement!.get('n1')!.slot,
          );
          expect(afterUp[1], 'direct-pressed-swap-cleared').toBeNull();
          expect(runtime.editor!.revision, 'direct-pressed-swap-rev').toBe(0);
        }

        // w5. View-only second contact pointerdown while first contact is active records
        //     multiContact and clears first-contact press regardless of pointerType.
        for (const variant of ['cancelFirst', 'liftFirstOnNode', 'stopSecondMouse'] as const) {
          const id1 = shiftId++;
          const id2 = shiftId++;
          directEditable = false;
          controller.select('n2', 'replace', 'programmatic');
          if (variant === 'cancelFirst') {
            dispatch('pointerdown', 10, 10, id1, { capture: true });
            const liftFirst = () => {
              win.removeEventListener('pointerdown', liftFirst);
              dispatch('pointercancel', 10, 10, id1, { capture: true });
            };
            win.addEventListener('pointerdown', liftFirst, { capture: true });
            dispatch('pointerdown', p1.x, p1.y, id2, { capture: true });
            win.removeEventListener('pointerdown', liftFirst);
            dispatch('pointerup', p1.x, p1.y, id2, { capture: true });
          } else if (variant === 'liftFirstOnNode') {
            dispatch('pointerdown', p0.x, p0.y, id1, { capture: true, pointerType: 'touch' });
            const liftFirst = () => {
              win.removeEventListener('pointerdown', liftFirst);
              dispatch('pointerup', p0.x, p0.y, id1, { capture: true, pointerType: 'touch' });
            };
            win.addEventListener('pointerdown', liftFirst, { capture: true });
            dispatch('pointerdown', p1.x, p1.y, id2, { capture: true, pointerType: 'mouse' });
            win.removeEventListener('pointerdown', liftFirst);
            dispatch('pointerup', p1.x, p1.y, id2, { capture: true, pointerType: 'mouse' });
          } else {
            dispatch('pointerdown', p0.x, p0.y, id1, { capture: true, pointerType: 'touch' });
            const stopSecond = (ev: Event) => {
              win.removeEventListener('pointerdown', stopSecond);
              ev.preventDefault();
              ev.stopPropagation();
            };
            win.addEventListener('pointerdown', stopSecond, { capture: true });
            dispatch('pointerdown', p1.x, p1.y, id2, { capture: true, pointerType: 'mouse' });
            win.removeEventListener('pointerdown', stopSecond);
            dispatch('pointerup', p1.x, p1.y, id2, { capture: true, pointerType: 'mouse' });
            dispatch('pointerup', p0.x, p0.y, id1, { capture: true, pointerType: 'touch' });
          }
          directEditable = true;
          expect(controller.selection, `view-only-multicontact-no-tap-${variant}`).toEqual(['n2']);
          controller.clearSelection('programmatic');
        }

        // w6. readPolylines preserves internal WALL_CONTOUR strictly and ignores public wall keys.
        {
          const segs = new Float64Array(SEGMENT_STRIDE);
          const [plainOut, spoofOut, wallOut] = readPolylines([
            { segments: segs, width: 1, widthUnit: 'css', color: [1, 1, 1, 1] },
            {
              segments: segs,
              width: 1,
              widthUnit: 'css',
              color: [1, 1, 1, 1],
              wall: 'false',
            } as unknown as WallPolylineBatch,
            {
              segments: segs,
              width: 1,
              widthUnit: 'css',
              color: [1, 1, 1, 1],
              [WALL_CONTOUR]: true,
            } as WallPolylineBatch,
          ]);
          expect(
            (plainOut as WallPolylineBatch)[WALL_CONTOUR],
            'plain-no-wall-sym',
          ).toBeUndefined();
          expect(
            (spoofOut as WallPolylineBatch)[WALL_CONTOUR],
            'spoof-no-wall-sym',
          ).toBeUndefined();
          expect('wall' in (spoofOut as object), 'spoof-stripped-public-wall').toBe(false);
          expect((wallOut as WallPolylineBatch)[WALL_CONTOUR], 'wall-sym-preserved').toBe(true);
        }

        // w7. Stopped + defaultPrevented navigation move excludes its delta on subsequent up/move;
        //     setPointerCapture acquiring capture then throwing still releases DOM capture;
        //     throwing onPreview(null) in capture pointerup/pointermove still settles hover;
        //     closed Shadow DOM sibling control second contact does not cancel first-contact tap.
        for (const variant of ['releaseSame', 'moveOne', 'coalescedPrevented'] as const) {
          const id = shiftId++;
          const beforeU = camera.centerU;
          directEditable = false;
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          const preventStop = (ev: Event) => {
            win.removeEventListener('pointermove', preventStop);
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointermove', preventStop, { capture: true });
          if (variant === 'coalescedPrevented') {
            dispatch('pointermove', p0.x + 2, p0.y, id, {
              capture: true,
              coalesced: [
                { x: p0.x + 6, y: p0.y },
                { x: p0.x + 2, y: p0.y },
              ],
            });
            win.removeEventListener('pointermove', preventStop);
            dispatch('pointermove', p0.x + 3, p0.y, id, { capture: true });
            dispatch('pointerup', p0.x + 3, p0.y, id, { capture: true });
          } else {
            dispatch('pointermove', p0.x + 24, p0.y, id, { capture: true });
            win.removeEventListener('pointermove', preventStop);
            if (variant === 'moveOne') {
              dispatch('pointermove', p0.x + 25, p0.y, id, { capture: true });
              dispatch('pointerup', p0.x + 25, p0.y, id, { capture: true });
            } else {
              dispatch('pointerup', p0.x + 24, p0.y, id, { capture: true });
            }
          }
          directEditable = true;
          const expectedDeltaU = variant === 'releaseSame' ? 0 : -1 / camera.zoom;
          expect(camera.centerU - beforeU, `stopped-prevented-pan-${variant}`).toBeCloseTo(
            expectedDeltaU,
            6,
          );
          camera.flyTo({ centerU: beforeU, centerV: camera.centerV, zoom: camera.zoom }, 0);
        }
        {
          // setPointerCapture acquiring capture before throwing must release capture cleanly.
          const id = shiftId++;
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'throw-after-capture-frame').toBe(16);
          const origSetCap = surface.setPointerCapture.bind(surface);
          surface.setPointerCapture = (pid: number) => {
            origSetCap(pid);
            throw new Error('post-acquire-capture-boom');
          };
          let threw = false;
          try {
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          } catch (error) {
            threw = error instanceof Error && error.message === 'post-acquire-capture-boom';
          } finally {
            Reflect.deleteProperty(surface, 'setPointerCapture');
          }
          expect(threw, 'throw-after-capture-propagated').toBe(true);
          expect(surface.hasPointerCapture(id), 'throw-after-capture-released').toBe(false);
          expect(runtimeInput.placement.active, 'throw-after-capture-inactive').toBe(false);
        }
        for (const evType of ['pointerup', 'pointermove'] as const) {
          // Throwing onPreview(null) in invalidatePendingDown during capture pointerup/pointermove
          // must still allow the surface handler to settle hover onto the current target.
          const id = shiftId++;
          expect(runtime.editor!.begin('n0'), `throw-inv-hover-${evType}-begin`).toEqual({
            ok: true,
          });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), `throw-inv-hover-${evType}-frame`).toBe(16);
          expect(controller.hoveredId, `throw-inv-hover-${evType}-before`).toBe('n1');
          const stopBoth = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          win.addEventListener('pointerdown', stopBoth, { capture: true });
          const blockedDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: p0.x,
            clientY: p0.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          win.dispatchEvent(blockedDown, true);
          win.removeEventListener('pointerdown', stopBoth);
          let threwHook = false;
          onPreviewHook = (val) => {
            if (val === null && !threwHook) {
              threwHook = true;
              onPreviewHook = undefined;
              throw new Error('invalidate-hover-boom');
            }
          };
          const followEv = Object.assign(new Event(evType, { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: p0.x,
            clientY: p0.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [canvas, surface],
          });
          let capThrew = false;
          try {
            win.dispatchEvent(followEv, true);
          } catch (error) {
            capThrew = error instanceof Error && error.message === 'invalidate-hover-boom';
          } finally {
            onPreviewHook = undefined;
          }
          surface.dispatchEvent(followEv);
          expect(capThrew, `throw-inv-hover-${evType}-threw`).toBe(true);
          expect(controller.hoveredId, `throw-inv-hover-${evType}-settled`).toBe('n0');
        }
        {
          // Closed Shadow DOM sibling control second contact must not cancel a first-contact tap.
          const csWin = new MiniWin();
          class ClosedRoot {
            mode = 'closed' as const;
            host: MiniElement;
            activeElement: MiniElement | null = null;
            hitTarget!: MiniElement;
            constructor(host: MiniElement) {
              this.host = host;
            }
            addEventListener() {}
            removeEventListener() {}
            elementFromPoint() {
              return this.hitTarget;
            }
          }
          csWin.ShadowRoot = ClosedRoot as unknown as typeof csWin.ShadowRoot;
          const csDoc = new MiniDoc();
          csDoc.defaultView = csWin;
          const csHost = new MiniElement();
          csHost.ownerDocument = csDoc;
          const csRoot = new ClosedRoot(csHost);
          const csSurface = new MiniElement();
          const csCanvas = new MiniElement();
          const csButton = new MiniElement();
          csCanvas.parentNode = csSurface;
          csSurface.ownerDocument = csCanvas.ownerDocument = csButton.ownerDocument = csDoc;
          csSurface.getRootNode = () => csRoot as unknown as MiniDoc;
          csRoot.activeElement = csSurface;
          csRoot.hitTarget = csCanvas;
          const csInputRef: { current?: ReturnType<typeof attachRuntimeInput> } = {};
          const { controller: csCtrl } = createInteractionControllerWithLifetime(
            {
              interaction: undefined,
              snapshot: scene.snapshot,
              validatedTargets: scene.targets,
              invalidate() {},
            },
            () => true,
            () => true,
            (hid, settle, hidden) => csInputRef.current?.recordHover(hid, settle, hidden),
          );
          csInputRef.current = attachRuntimeInput(
            csSurface as unknown as HTMLElement,
            camera,
            {
              canvas: csCanvas as unknown as HTMLCanvasElement,
              controller: csCtrl,
              placement: {
                scene: () => undefined,
                regions: () => undefined,
                directDetail: () => 'full',
                previewsReady: () => true,
                checkMove: () => undefined,
                preview: { revision: 0 },
                checkSwap: () => undefined,
                swap: () => ({ ok: false, reason: 'unavailable' }),
                move: () => ({ ok: false, reason: 'unavailable' }),
                invalidate() {},
              },
              size: () => ({ width: 600, height: 600 }),
              scale: () => ({ x: 1, y: 1 }),
              zoomAt() {},
              view: () => camera,
              presentedView: () => camera,
              frameId: () => 1,
              shapeRevision: () => 1,
              canResolve: () => true,
              canPick: () => true,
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
          try {
            csCtrl.select('n2', 'replace', 'programmatic');
            const down1 = Object.assign(new Event('pointerdown', { cancelable: true }), {
              pointerId: 501,
              pointerType: 'touch',
              isPrimary: true,
              button: 0,
              buttons: 1,
              clientX: p0.x,
              clientY: p0.y,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [csHost, csDoc, csWin],
            });
            csWin.dispatchEvent(down1, true);
            csSurface.dispatchEvent(down1);
            // Second contact clicks sibling control inside closed shadow root (stopped in capture).
            csRoot.hitTarget = csButton;
            const down2 = Object.assign(new Event('pointerdown', { cancelable: true }), {
              pointerId: 502,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons: 1,
              clientX: 16,
              clientY: 16,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [csHost, csDoc, csWin],
            });
            csWin.dispatchEvent(down2, true);
            csRoot.hitTarget = csCanvas;
            const up1 = Object.assign(new Event('pointerup', { cancelable: true }), {
              pointerId: 501,
              pointerType: 'touch',
              isPrimary: true,
              button: 0,
              buttons: 0,
              clientX: p0.x,
              clientY: p0.y,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [csHost, csDoc, csWin],
            });
            csWin.dispatchEvent(up1, true);
            csSurface.dispatchEvent(up1);
            expect(csCtrl.selection, 'closed-shadow-sibling-control-keeps-tap').toEqual(['n0']);
          } finally {
            csInputRef.current.dispose();
          }
        }
      }

      // Stable click on a locked node while canPick() is temporarily false (e.g. during resize
      // with canResolve() still true) must still queue the deferred tap and select after flush().
      {
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        onCanMove = () => false;
        allowPick = false;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
        expect(runtimeInput.trackingPress, 'resize-deferred-tap-queued').toBe(true);
        expect(controller.selection, 'resize-deferred-tap-waits').toEqual(['n2']);
        allowPick = true;
        runtimeInput.commit();
        runtimeInput.flush();
        onCanMove = undefined;
        expect(controller.selection, 'resize-deferred-tap-selects').toEqual(['n0']);
        controller.clearSelection('programmatic');
      }
    }

    // Nested flush() inside canMove during free-slot accept() when canMove denies must report
    // 'denied' rather than 'unavailable' from a reentrant accept().
    {
      const revBeforeAccept = runtime.editor!.revision;
      const id = shiftId++;
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
      expect(showFrame(), 'accept-flush-deny-frame').toBe(8);
      let acceptFlushed = false;
      onCanMove = () => {
        if (!acceptFlushed) {
          acceptFlushed = true;
          runtimeInput.placement.flush();
          return false;
        }
        return true;
      };
      dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
      onCanMove = undefined;
      expect(acceptFlushed, 'accept-flush-deny-ran').toBe(true);
      expect(previews.at(-2)?.reason, 'accept-flush-deny-reason').toBe('denied');
      expect(runtime.editor!.revision, 'accept-flush-deny-rev').toBe(revBeforeAccept);
    }

    // Nested flush() inside canMove/canSwap during travel() or press() must neither cancel a
    // valid transition from freePt -> n0 nor emit spurious/unauthorized previews from OUTSIDE.
    for (const mode of ['drag', 'armed', 'press'] as const) {
      const id = shiftId++;
      if (mode === 'drag') {
        dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
        dispatch('pointermove', freePt.x, freePt.y, id, { capture: true });
      } else {
        expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
        dispatch('pointermove', freePt.x, freePt.y, id, { capture: true, buttons: 0 });
      }
      expect(showFrame(), `flush-canSwap-allow-${mode}`).toBe(8);
      let swapFlushed = false;
      onCanSwap = () => {
        if (!swapFlushed) {
          swapFlushed = true;
          runtimeInput.placement.flush();
        }
      };
      if (mode === 'press') {
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
      } else {
        dispatch('pointermove', p0.x, p0.y, id, {
          capture: true,
          buttons: mode === 'drag' ? 1 : 0,
        });
      }
      onCanSwap = undefined;
      expect(swapFlushed, `flush-canSwap-allow-${mode}`).toBe(true);
      expect(runtimeInput.placement.active, `flush-canSwap-allow-${mode}`).toBe(true);
      expect(previews.at(-1)?.swap?.[1].nodeId, `flush-canSwap-allow-${mode}`).toBe('n0');
      if (mode === 'armed') {
        expect(runtime.editor!.cancel()).toBe(true);
      } else {
        dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
      }
    }
    for (const mode of ['drag', 'armed'] as const) {
      for (const variant of ['allowNoShift', 'denyShiftFree'] as const) {
        const id = shiftId++;
        if (mode === 'drag') {
          dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          dispatch('pointermove', 10, 10, id, { capture: true });
        } else {
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', 10, 10, id, { capture: true, buttons: 0 });
        }
        expect(showFrame(), `flush-outside-${mode}-${variant}`).toBe(4);
        const beforeCount = previews.length;
        let moveFlushed = false;
        onCanMove = () => {
          if (!moveFlushed) {
            moveFlushed = true;
            if (variant === 'denyShiftFree') {
              const left = 10 - freePt.x;
              const top = 10 - freePt.y;
              surface.getBoundingClientRect = () =>
                ({
                  left,
                  top,
                  right: left + 600,
                  bottom: top + 600,
                  width: 600,
                  height: 600,
                }) as DOMRect;
            }
            runtimeInput.placement.flush();
            return variant === 'allowNoShift';
          }
          return true;
        };
        dispatch('pointermove', p0.x, p0.y, id, {
          capture: true,
          buttons: mode === 'drag' ? 1 : 0,
        });
        onCanMove = undefined;
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(moveFlushed, `flush-outside-${mode}-${variant}`).toBe(true);
        const emitted = previews.slice(beforeCount);
        if (variant === 'allowNoShift') {
          expect(
            emitted.some((item) => item?.reason === 'unavailable'),
            `flush-outside-no-spurious-${mode}`,
          ).toBe(false);
          expect(previews.at(-1)?.swap?.[1].nodeId, `flush-outside-swap-${mode}`).toBe('n0');
        } else {
          expect(
            emitted.some((item) => item && item.target && !item.reason && !item.swap),
            `flush-outside-no-unauth-free-${mode}`,
          ).toBe(false);
        }
        if (runtimeInput.placement.active) {
          if (mode === 'armed') {
            runtime.editor!.cancel();
          } else {
            dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
          }
        }
      }
    }

    // Nested flush() inside press() (from onPreview or canMove) must not resync a pressed
    // choice onto a shifted destination or emit an unauthorized preview before canMove returns.
    for (const shiftKind of ['free', 'swap'] as const) {
      const id = shiftId++;
      expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
      let nestedPressFlush = false;
      onPreviewHook = (value) => {
        if (!nestedPressFlush && value?.reason === 'same') {
          nestedPressFlush = true;
          onPreviewHook = undefined;
          const target = shiftKind === 'free' ? freePt : p2;
          const left = p1.x - target.x;
          const top = p1.y - target.y;
          surface.getBoundingClientRect = () =>
            ({
              left,
              top,
              right: left + 600,
              bottom: top + 600,
              width: 600,
              height: 600,
            }) as DOMRect;
          showFrame();
          runtimeInput.placement.flush();
        }
      };
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      onPreviewHook = undefined;
      expect(nestedPressFlush, `press-flush-preview-${shiftKind}`).toBe(true);
      expect(runtimeInput.placement.active, `press-flush-preview-${shiftKind}`).toBe(false);
      showFrame();
      dispatch('pointerup', p1.x, p1.y, id, { capture: true });
      showFrame();
      runtimeInput.placement.flush();
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      expect(runtime.editor!.revision, `press-flush-preview-${shiftKind}`).toBe(0);
    }
    const canMoveId = shiftId++;
    expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
    dispatch('pointermove', 10, 10, canMoveId, { capture: true, buttons: 0 });
    expect(showFrame(), 'press-flush-canMove-outside').toBe(4);
    const previewsBeforeCanMove = previews.length;
    let canMoveFlushed = false;
    onCanMove = () => {
      if (!canMoveFlushed) {
        canMoveFlushed = true;
        runtimeInput.placement.flush();
        return false;
      }
      return true;
    };
    dispatch('pointerdown', freePt.x, freePt.y, canMoveId, { capture: true });
    onCanMove = undefined;
    expect(canMoveFlushed, 'press-flush-canMove').toBe(true);
    expect(runtimeInput.placement.active, 'press-flush-canMove').toBe(false);
    expect(
      previews.slice(previewsBeforeCanMove).some((item) => item && item.target && !item.reason),
      'press-flush-canMove-no-unauthorized-preview',
    ).toBe(false);
    dispatch('pointerup', freePt.x, freePt.y, canMoveId, { capture: true });
    expect(runtime.editor!.revision, 'press-flush-canMove').toBe(0);

    // A stationary pointermove arriving after a flush() resync to UNAVAILABLE (target: null),
    // to an occluded different node n2, or after a nested flush() inside onPreview must not
    // clear s.resynced or let readyRecovery() substitute n2 without pointer travel.
    for (const gestureKind of ['drag', 'armed'] as const) {
      for (const variant of ['targetless', 'occludedOther', 'nestedOnPreview'] as const) {
        const id = shiftId++;
        allowSwap = variant !== 'targetless';
        hideArrowNear = variant !== 'targetless' ? p0 : undefined;
        if (variant === 'nestedOnPreview') {
          let nestedFlushed = false;
          onPreviewHook = (value) => {
            if (!nestedFlushed && value?.reason === 'unavailable' && value.target) {
              nestedFlushed = true;
              onPreviewHook = undefined;
              surface.getBoundingClientRect = () =>
                ({
                  left: -120,
                  top: -120,
                  right: 480,
                  bottom: 480,
                  width: 600,
                  height: 600,
                }) as DOMRect;
              hideArrowNear = p2;
              showFrame();
              runtimeInput.placement.flush();
            }
          };
        }
        if (gestureKind === 'drag') {
          dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true });
        } else {
          expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
          dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
        }
        onPreviewHook = undefined;
        if (variant === 'nestedOnPreview') {
          dispatch('pointermove', p0.x, p0.y, id, {
            capture: true,
            buttons: gestureKind === 'drag' ? 1 : 0,
          });
          hideArrowNear = undefined;
        } else {
          expect(showFrame(), `resync-other-${gestureKind}-${variant}`).toBe(10);
          if (variant === 'targetless') {
            doc.hitTarget = childCover;
            runtimeInput.placement.flush();
            // Stationary move while still covered must not clear s.resynced.
            dispatch('pointermove', p0.x, p0.y, id, {
              capture: true,
              buttons: gestureKind === 'drag' ? 1 : 0,
            });
            doc.hitTarget = canvas;
            allowSwap = true;
            surface.getBoundingClientRect = () =>
              ({
                left: -120,
                top: -120,
                right: 480,
                bottom: 480,
                width: 600,
                height: 600,
              }) as DOMRect;
          } else {
            surface.getBoundingClientRect = () =>
              ({
                left: -120,
                top: -120,
                right: 480,
                bottom: 480,
                width: 600,
                height: 600,
              }) as DOMRect;
            hideArrowNear = p2;
            runtimeInput.placement.flush();
            dispatch('pointermove', p0.x, p0.y, id, {
              capture: true,
              buttons: gestureKind === 'drag' ? 1 : 0,
            });
            hideArrowNear = undefined;
          }
        }
        if (gestureKind === 'armed') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        } else {
          dispatch('pointermove', p0.x, p0.y, id, { capture: true });
        }
        expect(runtimeInput.placement.active, `resync-other-${gestureKind}-${variant}`).toBe(false);
        showFrame();
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        doc.hitTarget = canvas;
        allowSwap = true;
        hideArrowNear = undefined;
        expect(runtime.editor!.revision, `resync-other-${gestureKind}-${variant}`).toBe(0);
      }
    }
    const runCapturedMove = (
      type: 'choice' | 'drag',
      pointerId: number,
      mode: 'nestedStopped' | 'duringRelease',
    ) => {
      if (type === 'choice') {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', p1.x, p1.y, pointerId, { capture: true, buttons: 0 });
        expect(showFrame(), `${type}/${mode}`).toBe(16);
        expect(previews.at(-1)?.swap, `${type}/${mode}`).not.toBeNull();
        dispatch('pointerdown', p1.x, p1.y, pointerId, { capture: true });
      } else {
        dispatch('pointerdown', p0.x, p0.y, pointerId, { capture: true });
        dispatch('pointermove', p1.x, p1.y, pointerId, { capture: true });
        expect(showFrame(), `${type}/${mode}`).toBe(16);
        expect(previews.at(-1)?.swap, `${type}/${mode}`).not.toBeNull();
      }
      if (mode === 'nestedStopped') {
        let nestedFired = false;
        const onOuter = (event: Event) => {
          win.removeEventListener('pointermove', onOuter);
          if (!nestedFired) {
            nestedFired = true;
            const stopNested = (nested: Event) => {
              win.removeEventListener('pointermove', stopNested);
              nested.stopPropagation();
            };
            win.addEventListener('pointermove', stopNested, { capture: true });
            dispatch('pointermove', p2.x, p2.y, pointerId, { capture: true });
          }
          expect(event.type).toBe('pointermove');
        };
        win.addEventListener('pointermove', onOuter, { capture: true });
        dispatch('pointermove', p1.x + 1, p1.y, pointerId, { capture: true });
        expect(nestedFired).toBe(true);
      } else {
        let movedDuringRelease = false;
        surface.releasePointerCapture = (id: number) => {
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          surface.captured.delete(id);
          movedDuringRelease = true;
          dispatch('pointermove', p2.x, p2.y, id, { capture: true });
        };
        dispatch('pointerup', p1.x, p1.y, pointerId, { capture: true });
        expect(movedDuringRelease).toBe(true);
        expect(runtime.editor!.revision).toBe(0);
        return;
      }
      dispatch('pointerup', p1.x, p1.y, pointerId, { capture: true });
      expect(runtime.editor!.revision).toBe(0);
    };

    // Nested stopped move behind an outer pendingMove and a move dispatched inside
    // releasePointerCapture must both reject choice and drag swaps.
    runCapturedMove('choice', 40, 'nestedStopped');
    runCapturedMove('drag', 41, 'nestedStopped');
    runCapturedMove('choice', 42, 'duringRelease');
    runCapturedMove('drag', 43, 'duringRelease');

    // A move dispatched inside releasePointerCapture also suppresses an ordinary tap.
    controller.clearSelection('programmatic');
    dispatch('pointerdown', p0.x, p0.y, 44, { capture: true });
    surface.releasePointerCapture = (id: number) => {
      Reflect.deleteProperty(surface, 'releasePointerCapture');
      surface.captured.delete(id);
      const stopMove = (event: Event) => {
        win.removeEventListener('pointermove', stopMove);
        event.stopPropagation();
      };
      win.addEventListener('pointermove', stopMove, { capture: true });
      dispatch('pointermove', p1.x, p1.y, id, { capture: true });
    };
    dispatch('pointerup', p0.x, p0.y, 44, { capture: true });
    expect([...controller.selection]).toEqual([]);
    // Positive control: normal click without nested move selects n0.
    dispatch('pointerdown', p0.x, p0.y, 45, { capture: true });
    dispatch('pointerup', p0.x, p0.y, 45, { capture: true });
    expect([...controller.selection]).toEqual(['n0']);
    controller.clearSelection('programmatic');

    // A stopped move during armed choice revokes the prior swap frame until redrawn,
    // both with a return pointermove and on direct pointerdown without return motion.
    for (const [idx, returnMove] of ([true, false] as const).entries()) {
      const id = 46 + idx;
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
      expect(showFrame(), `armed-${returnMove}`).toBe(16);
      expect(previews.at(-1)?.swap, `armed-${returnMove}`).not.toBeNull();
      const stopArmed = (event: Event) => {
        win.removeEventListener('pointermove', stopArmed);
        event.stopPropagation();
      };
      win.addEventListener('pointermove', stopArmed, { capture: true });
      dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
      if (returnMove) {
        dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
      }
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
      dispatch('pointerup', p1.x, p1.y, id, { capture: true });
      expect(runtime.editor!.revision, `armed-${returnMove}`).toBe(0);
      expect(runtimeInput.placement.active, `armed-${returnMove}`).toBe(false);
    }

    // Lost pending capture on pointerup or first pointermove (with window capture registered
    // BEFORE pointerdown OR inside hasPointerCapture), intact capture with early window capture
    // setHover, and lostpointercapture must preserve a newer host setHover('n2') across the
    // next frame, while clearing hover when untouched.
    for (const [idx, kind] of (
      [
        'pointerup-before',
        'pointermove-before',
        'pointermove-intact-before',
        'pointerup-hasCapture',
        'pointermove-hasCapture',
        'lostpointercapture',
        'untouched',
      ] as const
    ).entries()) {
      const id = 50 + idx;
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
      expect(showFrame(), kind).toBe(16);
      if (
        kind === 'pointerup-before' ||
        kind === 'pointermove-before' ||
        kind === 'pointermove-intact-before'
      ) {
        const eventType = kind.startsWith('pointermove') ? 'pointermove' : 'pointerup';
        const setHover = () => {
          win.removeEventListener(eventType, setHover);
          controller.setHover('n2', 'programmatic');
        };
        win.addEventListener(eventType, setHover, { capture: true });
      }
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true, trusted: true });
      if (kind === 'lostpointercapture') {
        const setHover = () => {
          win.removeEventListener('lostpointercapture', setHover);
          controller.setHover('n2', 'programmatic');
        };
        win.addEventListener('lostpointercapture', setHover, { capture: true });
        dispatch('lostpointercapture', p1.x, p1.y, id, { capture: true, trusted: true });
        expect(controller.hoveredId, kind).toBe('n2');
        expect(runtimeInput.hoverPending, kind).toBe(false);
        expect(runtimeInput.placement.active, kind).toBe(false);
        continue;
      }
      if (kind !== 'pointermove-intact-before') {
        surface.captured.delete(id);
      }
      if (kind === 'pointerup-hasCapture' || kind === 'pointermove-hasCapture') {
        surface.hasPointerCapture = (capturedId: number) => {
          Reflect.deleteProperty(surface, 'hasPointerCapture');
          controller.setHover('n2', 'programmatic');
          return surface.captured.has(capturedId);
        };
      }
      const eventType = kind.startsWith('pointermove') ? 'pointermove' : 'pointerup';
      dispatch(eventType, p1.x, p1.y, id, {
        capture: true,
        trusted: true,
      });
      Reflect.deleteProperty(surface, 'hasPointerCapture');
      expect(runtimeInput.placement.active, kind).toBe(kind === 'pointermove-intact-before');
      expect(controller.hoveredId, kind).toBe(kind === 'untouched' ? null : 'n2');
      if (kind !== 'untouched') {
        expect(runtimeInput.hoverPending, kind).toBe(false);
      }
      if (kind === 'pointermove-intact-before') {
        expect(runtime.editor!.cancel()).toBe(true);
      }
    }

    // An early window-capture setHover during an intact drag from n0 to n1 must preserve
    // n2 on the unchanged frame while still updating physical pointer coordinates to n1,
    // even after a prior stopped move, without resurrecting stale coordinates on reentrancy.
    for (const [idx, priorStopped] of ([false, true] as const).entries()) {
      const id = 130 + idx;
      dispatch('pointerdown', p0.x, p0.y, id, { capture: true, trusted: true });
      if (priorStopped) {
        const stopFirst = (event: Event) => {
          win.removeEventListener('pointermove', stopFirst);
          event.stopPropagation();
        };
        win.addEventListener('pointermove', stopFirst, { capture: true });
        dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true, trusted: true });
      }
      const setEarlyDragHover = () => {
        win.removeEventListener('pointermove', setEarlyDragHover);
        controller.setHover('n2', 'programmatic');
      };
      win.addEventListener('pointermove', setEarlyDragHover, { capture: true });
      dispatch('pointermove', p1.x, p1.y, id, { capture: true, trusted: true });
      expect(controller.hoveredId, `early-drag-${priorStopped}`).toBe('n2');
      expect(runtimeInput.hoverPending, `early-drag-${priorStopped}`).toBe(false);
      const repicked = runtimeInput.prepareHover(camera, 'full', false);
      expect(repicked && 'id' in repicked ? repicked.id : null, `early-drag-${priorStopped}`).toBe(
        'n1',
      );
      expect(runtime.editor!.cancel()).toBe(true);
    }

    // Reentrancy inside acceptsSurfacePointer (composedPath) during early capture setHover must
    // neither resurrect pointerKnown after blur nor let a superseded outer move overwrite a newer
    // nested move (above or below the 4 px drag threshold), in both listener registration orders.
    for (const [idx, caseSpec] of (
      [
        { hook: 'blur', beforeDown: true },
        { hook: 'nestedMove', beforeDown: true },
        { hook: 'nestedMove', beforeDown: false },
        { hook: 'subThresholdNested', beforeDown: true },
      ] as const
    ).entries()) {
      const id = 132 + idx;
      const setEarlyHover = () => {
        win.removeEventListener('pointermove', setEarlyHover);
        controller.setHover('n2', 'programmatic');
      };
      if (caseSpec.beforeDown) {
        win.addEventListener('pointermove', setEarlyHover, { capture: true });
      }
      dispatch('pointerdown', p0.x, p0.y, id, { capture: true, trusted: true });
      if (!caseSpec.beforeDown) {
        win.addEventListener('pointermove', setEarlyHover, { capture: true });
      }
      const previewCount = previews.length;
      let fired = false;
      dispatch('pointermove', p1.x, p1.y, id, {
        capture: true,
        trusted: true,
        onPath: () => {
          if (fired) {
            return;
          }
          fired = true;
          if (caseSpec.hook === 'blur') {
            surface.dispatchEvent(new Event('blur'));
          } else if (caseSpec.hook === 'subThresholdNested') {
            dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true, trusted: true });
          } else {
            dispatch('pointermove', p2.x, p2.y, id, { capture: true, trusted: true });
          }
        },
      });
      const label = `early-reentrant-${caseSpec.hook}-${caseSpec.beforeDown}`;
      expect(fired, label).toBe(true);
      const repicked = runtimeInput.prepareHover(camera, 'full', true);
      if (caseSpec.hook === 'blur') {
        expect(repicked, label).toBeUndefined();
      } else if (caseSpec.hook === 'subThresholdNested') {
        expect(repicked && 'id' in repicked ? repicked.id : null, label).toBe('n0');
        expect(previews.length, label).toBe(previewCount);
        expect(runtime.editor!.cancel()).toBe(true);
      } else {
        expect(repicked && 'id' in repicked ? repicked.id : null, label).toBe('n2');
        expect(previews.at(-1)?.swap?.[1].nodeId, label).toBe('n2');
        expect(runtime.editor!.cancel()).toBe(true);
      }
    }

    // A delivered nested pointermove inside window capture (in active drag after capture settles,
    // during pending capture with synthetic nested move, in armed mode, transitioning armed ->
    // choice via nested pointerdown, leaving via nested pointerleave, or cancelling via prevented
    // pointerdown + pointerup) must not overwrite newer coordinates, preview, or hover; a stopped
    // armed nested move revokes swap immediately before down.
    for (const [idx, mode] of (
      [
        'settledDrag',
        'pendingSynthetic',
        'armed',
        'armedStopped',
        'armedToChoice',
        'armedLeave',
        'armedPreventedDownUp',
        'armedUnrelatedUp',
        'armedPenMove',
        'armedPenUp',
        'armedPenLeave',
      ] as const
    ).entries()) {
      const id = 220 + idx;
      const armedMode =
        mode === 'armed' ||
        mode === 'armedStopped' ||
        mode === 'armedToChoice' ||
        mode === 'armedLeave' ||
        mode === 'armedPreventedDownUp' ||
        mode === 'armedUnrelatedUp' ||
        mode === 'armedPenMove' ||
        mode === 'armedPenUp' ||
        mode === 'armedPenLeave';
      if (armedMode) {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        if (
          mode === 'armedStopped' ||
          mode === 'armedPenMove' ||
          mode === 'armedPenUp' ||
          mode === 'armedPenLeave'
        ) {
          dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame()).toBe(16);
        } else if (mode === 'armedLeave') {
          dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
          expect(showFrame()).toBe(16);
        }
      } else if (mode === 'settledDrag') {
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true, trusted: true });
        // First trusted sub-threshold move retires watchPendingCapture so surface remember runs.
        dispatch('pointermove', p0.x + 1, p0.y, id, { capture: true, trusted: true });
      }
      let nestedDelivered = false;
      const nestInCapture = () => {
        win.removeEventListener('pointermove', nestInCapture);
        if (!nestedDelivered) {
          nestedDelivered = true;
          if (mode === 'armedLeave') {
            dispatch('pointerleave', 620, p1.y, id, { buttons: 0 });
            return;
          }
          if (mode === 'armedPreventedDownUp') {
            dispatch('pointerdown', p2.x, p2.y, id, { capture: true, prevented: true });
            dispatch('pointerup', p2.x, p2.y, id, { capture: true });
            return;
          }
          if (mode === 'armedUnrelatedUp') {
            dispatch('pointerup', p2.x, p2.y, id + 50, { capture: true, buttons: 0 });
            return;
          }
          if (mode === 'armedPenMove') {
            dispatch('pointermove', p2.x, p2.y, id + 60, {
              capture: true,
              buttons: 0,
              pointerType: 'pen',
            });
            return;
          }
          if (mode === 'armedPenUp') {
            dispatch('pointerup', p2.x, p2.y, id + 60, {
              capture: true,
              buttons: 0,
              pointerType: 'pen',
            });
            return;
          }
          if (mode === 'armedPenLeave') {
            dispatch('pointerleave', p2.x, p2.y, id + 60, {
              buttons: 0,
              pointerType: 'pen',
            });
            return;
          }
          if (mode === 'armedStopped') {
            const stopInner = (event: Event) => {
              win.removeEventListener('pointermove', stopInner);
              event.stopPropagation();
            };
            win.addEventListener('pointermove', stopInner, { capture: true });
          }
          dispatch('pointermove', p2.x, p2.y, id, {
            capture: true,
            trusted: mode === 'settledDrag',
            buttons: armedMode ? 0 : 1,
          });
          if (mode === 'armedToChoice') {
            dispatch('pointerdown', p2.x, p2.y, id, { capture: true });
          }
        }
      };
      if (mode === 'pendingSynthetic') {
        win.addEventListener('pointermove', nestInCapture, { capture: true });
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true, trusted: true });
      } else {
        win.addEventListener('pointermove', nestInCapture, { capture: true });
      }
      const invalidatesBefore = invalidate.mock.calls.length;
      dispatch('pointermove', p1.x, p1.y, id, {
        capture: true,
        trusted: !armedMode,
        buttons: armedMode ? 0 : 1,
      });
      expect(nestedDelivered, `nest-${mode}`).toBe(true);
      if (mode === 'armedStopped') {
        expect(invalidate.mock.calls.length, 'nest-armedStopped-invalidate').toBeGreaterThan(
          invalidatesBefore,
        );
        dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
        dispatch('pointerup', p1.x, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, `nest-${mode}`).toBe(0);
        expect(runtimeInput.placement.active, `nest-${mode}`).toBe(false);
      } else if (mode === 'armedLeave') {
        expect(controller.hoveredId, 'nest-armedLeave-hover').toBeNull();
        expect(
          runtimeInput.prepareHover(camera, 'full', true),
          'nest-armedLeave-pick',
        ).toBeUndefined();
        expect(previews.at(-1)?.reason, 'nest-armedLeave-preview').toBe('outside');
        expect(showFrame(), 'nest-armedLeave-frame').toBe(4);
        expect(runtime.editor!.cancel(), 'nest-armedLeave-cancel').toBe(true);
      } else if (mode === 'armedPenMove' || mode === 'armedPenUp' || mode === 'armedPenLeave') {
        expect(controller.hoveredId, `nest-${mode}-hover`).toBe(
          mode === 'armedPenLeave' ? null : 'n2',
        );
        dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
        dispatch('pointerup', p1.x, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, `nest-${mode}-rev`).toBe(0);
        expect(runtimeInput.placement.active, `nest-${mode}-inactive`).toBe(false);
      } else if (mode === 'armedPreventedDownUp') {
        expect(runtimeInput.placement.active, 'nest-armedPreventedDownUp-active').toBe(false);
        expect(controller.hoveredId, 'nest-armedPreventedDownUp-hover').toBe('n2');
        const keptHit = runtimeInput.prepareHover(camera, 'full', true);
        expect(
          keptHit && 'id' in keptHit ? keptHit.id : null,
          'nest-armedPreventedDownUp-pick',
        ).toBe('n2');
      } else {
        expect(runtimeInput.placement.active, `nest-${mode}`).toBe(true);
        expect(previews.at(-1)?.swap?.[1].nodeId, `nest-${mode}`).toBe('n2');
        const nestedHit = runtimeInput.prepareHover(camera, 'full', true);
        expect(nestedHit && 'id' in nestedHit ? nestedHit.id : null, `nest-${mode}`).toBe('n2');
        if (mode === 'armedToChoice') {
          expect(showFrame(), 'nest-armedToChoice-frame').toBe(16);
          dispatch('pointercancel', p2.x, p2.y, id, { capture: true });
        } else {
          expect(runtime.editor!.cancel(), `nest-${mode}`).toBe(true);
        }
      }
    }

    // Nested pointermove inside getBoundingClientRect returning to p0 must preserve tap at 4 px,
    // reject tap at 5 px and 120 px (both for final coordinates and coalesced excursions, as
    // well as a sub-threshold coalesced exit off the node silhouette), and cancel choice if stopped.
    for (const [idx, dx] of ([4, 5, 120] as const).entries()) {
      for (const [kindIdx, coalescedOnly] of ([false, true] as const).entries()) {
        const id = 142 + idx * 2 + kindIdx;
        controller.clearSelection('programmatic');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        const origRect = surface.getBoundingClientRect.bind(surface);
        let returned = false;
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          if (!returned) {
            returned = true;
            dispatch('pointermove', p0.x, p0.y, id, { capture: true });
          }
          return origRect();
        };
        dispatch('pointermove', p0.x + (coalescedOnly ? 1 : dx), p0.y, id, {
          capture: true,
          ...(coalescedOnly
            ? {
                coalesced: [
                  { x: p0.x + dx, y: p0.y },
                  { x: p0.x + 1, y: p0.y },
                ],
              }
            : {}),
        });
        const label = `rect-return-${coalescedOnly ? 'coalesced-' : ''}${dx}`;
        expect(returned, label).toBe(true);
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
        expect([...controller.selection], label).toEqual(dx <= 4 ? ['n0'] : []);
      }
    }
    const n0Bounds = controller.getTarget('n0')!.bounds;
    const n0Edge = camera.project(n0Bounds.maxU, (n0Bounds.minV + n0Bounds.maxV) / 2, 0, {
      x: 0,
      y: 0,
    });
    controller.clearSelection('programmatic');
    dispatch('pointerdown', n0Edge.x - 1, n0Edge.y, 148, { capture: true });
    const origEdgeRect = surface.getBoundingClientRect.bind(surface);
    surface.getBoundingClientRect = () => {
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      dispatch('pointermove', n0Edge.x - 1, n0Edge.y, 148, { capture: true });
      return origEdgeRect();
    };
    dispatch('pointermove', n0Edge.x - 1, n0Edge.y, 148, {
      capture: true,
      coalesced: [
        { x: n0Edge.x + 2, y: n0Edge.y },
        { x: n0Edge.x - 1, y: n0Edge.y },
      ],
    });
    dispatch('pointerup', n0Edge.x - 1, n0Edge.y, 148, { capture: true });
    expect([...controller.selection], 'rect-return-coalesced-edge').toEqual([]);
    controller.clearSelection('programmatic');
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    dispatch('pointermove', p1.x, p1.y, 149, { capture: true, buttons: 0 });
    expect(showFrame()).toBe(16);
    dispatch('pointerdown', p1.x, p1.y, 149, { capture: true });
    const origChoiceRect = surface.getBoundingClientRect.bind(surface);
    surface.getBoundingClientRect = () => {
      Reflect.deleteProperty(surface, 'getBoundingClientRect');
      const stopRectNested = (event: Event) => {
        win.removeEventListener('pointermove', stopRectNested);
        event.stopPropagation();
      };
      win.addEventListener('pointermove', stopRectNested, { capture: true });
      dispatch('pointermove', p2.x, p2.y, 149, { capture: true });
      return origChoiceRect();
    };
    dispatch('pointermove', p1.x + 1, p1.y, 149, { capture: true });
    expect(runtimeInput.placement.active, 'rect-stopped-choice').toBe(false);
    dispatch('pointerup', p1.x, p1.y, 149, { capture: true });
    expect(runtime.editor!.revision, 'rect-stopped-choice').toBe(0);

    // pointerup where releasePointerCapture, capture-phase listener, or getBoundingClientRect
    // calls only editor.cancel() clears hover on prevented release and refreshes hover otherwise.
    controller.setHover('n1', 'programmatic');
    dispatch('pointerdown', p0.x, p0.y, 60, { capture: true });
    surface.releasePointerCapture = () => {
      Reflect.deleteProperty(surface, 'releasePointerCapture');
      runtime.editor!.cancel();
    };
    dispatch('pointerup', p0.x, p0.y, 60, { capture: true, prevented: true });
    expect(controller.hoveredId).toBeNull();

    for (const [hookIdx, hook] of (['capture', 'rect'] as const).entries()) {
      for (const [prevIdx, prevented] of ([true, false] as const).entries()) {
        const id = 70 + hookIdx * 2 + prevIdx;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame()).toBe(16);
        dispatch('pointerdown', p1.x, p1.y, id, { capture: true });
        if (hook === 'capture') {
          const cancelUp = () => {
            win.removeEventListener('pointerup', cancelUp);
            runtime.editor!.cancel();
          };
          win.addEventListener('pointerup', cancelUp, { capture: true });
        } else {
          const origRect = surface.getBoundingClientRect.bind(surface);
          surface.getBoundingClientRect = () => {
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
            runtime.editor!.cancel();
            return origRect();
          };
        }
        dispatch('pointerup', p2.x, p2.y, id, { capture: true, prevented });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(controller.hoveredId, `${hook}-${prevented}`).toBe(prevented ? null : 'n2');
      }
    }

    // Capture-phase pointercancel calling editor.cancel() clears stale hover and does not
    // cancel a newly started contact that reuses the same pointerId (even after lost pending capture).
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    dispatch('pointermove', p1.x, p1.y, 64, { capture: true, buttons: 0 });
    expect(showFrame()).toBe(16);
    dispatch('pointerdown', p1.x, p1.y, 64, { capture: true });
    const cancelOnly = () => {
      win.removeEventListener('pointercancel', cancelOnly);
      runtime.editor!.cancel();
    };
    win.addEventListener('pointercancel', cancelOnly, { capture: true });
    dispatch('pointercancel', p1.x, p1.y, 64, { capture: true });
    expect(controller.hoveredId).toBeNull();

    for (const [idx, lostPending] of ([false, true] as const).entries()) {
      const id = 65 + idx;
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      dispatch('pointermove', p1.x, p1.y, id, { capture: true, buttons: 0 });
      expect(showFrame()).toBe(16);
      dispatch('pointerdown', p1.x, p1.y, id, { capture: true, trusted: lostPending });
      if (lostPending) {
        surface.captured.delete(id);
        onPreviewHook = (value) => {
          if (value === null) {
            onPreviewHook = undefined;
            expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          }
        };
      } else {
        const restartInCancel = () => {
          win.removeEventListener('pointercancel', restartInCancel);
          runtime.editor!.cancel();
          expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        };
        win.addEventListener('pointercancel', restartInCancel, { capture: true });
      }
      dispatch('pointercancel', p1.x, p1.y, id, { capture: true, trusted: lostPending });
      onPreviewHook = undefined;
      expect(runtimeInput.placement.active, `restart-${lostPending}`).toBe(true);
      expect(runtime.editor!.cancel()).toBe(true);
    }

    // With intact capture, an old pointermove whose window-capture listener cancels and
    // restarts a new contact reusing the same pointerId must not cancel the new contact.
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    dispatch('pointermove', p1.x, p1.y, 67, { capture: true, buttons: 0 });
    expect(showFrame()).toBe(16);
    dispatch('pointerdown', p1.x, p1.y, 67, { capture: true, trusted: true });
    onPreviewHook = (value) => {
      if (value === null) {
        onPreviewHook = undefined;
        expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
        dispatch('pointerdown', p0.x, p0.y, 67, { capture: true });
      }
    };
    const cancelInMove = () => {
      win.removeEventListener('pointermove', cancelInMove);
      runtime.editor!.cancel();
    };
    win.addEventListener('pointermove', cancelInMove, { capture: true });
    dispatch('pointermove', p1.x + 1, p1.y, 67, { capture: true, trusted: true });
    onPreviewHook = undefined;
    expect(runtimeInput.placement.active).toBe(true);
    expect(showFrame()).toBe(16);
    expect(runtime.editor!.cancel()).toBe(true);

    // After blur clears pointerKnown, an accepted choice with host setHover in pointerup capture
    // still records the physical release point so prepareHover resolves the swapped node.
    surface.dispatchEvent(new Event('blur'));
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    dispatch('pointermove', p1.x, p1.y, 68, { capture: true, buttons: 0 });
    expect(showFrame()).toBe(16);
    surface.dispatchEvent(new Event('blur'));
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    onCanSwap = () => controller.setHover('n2', 'programmatic');
    dispatch('pointerdown', p1.x, p1.y, 68, { capture: true });
    onCanSwap = undefined;
    expect(showFrame()).toBe(16);
    const setThirdHover = () => {
      win.removeEventListener('pointerup', setThirdHover);
      controller.setHover('n2', 'programmatic');
    };
    win.addEventListener('pointerup', setThirdHover, { capture: true });
    dispatch('pointerup', p1.x, p1.y, 68, { capture: true });
    expect(runtime.editor!.revision).toBe(1);
    const prepared = runtimeInput.prepareHover(camera, 'full', false);
    expect(prepared && 'id' in prepared ? prepared.id : null).toBe('n0');

    // Positive control for armed choice: without a stopped move, clicking n0 (now at p1) accepts without a second frame.
    expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
    dispatch('pointermove', p1.x, p1.y, 69, { capture: true, buttons: 0 });
    expect(showFrame()).toBe(16);
    dispatch('pointerdown', p1.x, p1.y, 69, { capture: true });
    dispatch('pointerup', p1.x, p1.y, 69, { capture: true });
    expect(runtime.editor!.revision).toBe(2);

    // Explicit pointer travel from a flush-resynced outside point onto a different outside point
    // clears inherited intentPair so releasing directly onto free slot (1, 3) succeeds.
    allowSwap = false;
    dispatch('pointerdown', p1.x, p1.y, 140, { capture: true });
    dispatch('pointermove', p0.x, p0.y, 140, { capture: true });
    expect(showFrame()).toBe(10);
    surface.getBoundingClientRect = () =>
      ({ left: 0, top: -60, right: 600, bottom: 540, width: 600, height: 600 }) as DOMRect;
    runtimeInput.placement.flush();
    expect(showFrame()).toBe(4);
    runtimeInput.placement.flush();
    Reflect.deleteProperty(surface, 'getBoundingClientRect');
    dispatch('pointermove', p0.x, p0.y + 60, 140, { capture: true });
    dispatch('pointerup', p0.x, p0.y + 120, 140, { capture: true });
    showFrame();
    runtimeInput.placement.flush();
    allowSwap = true;
    expect(runtime.editor!.revision).toBe(3);

    // Nested flush() inside canMove during free-slot accept() must not abort a valid move.
    const n1Now = pt('n1');
    dispatch('pointerdown', n1Now.x, n1Now.y, 141, { capture: true });
    dispatch('pointermove', p1.x, p1.y, 141, { capture: true });
    expect(showFrame(), 'accept-flush-allow-frame').toBe(8);
    let acceptAllowFlushed = false;
    onCanMove = () => {
      if (!acceptAllowFlushed) {
        acceptAllowFlushed = true;
        runtimeInput.placement.flush();
      }
      return true;
    };
    dispatch('pointerup', p1.x, p1.y, 141, { capture: true });
    onCanMove = undefined;
    expect(acceptAllowFlushed, 'accept-flush-allow-ran').toBe(true);
    expect(runtime.editor!.revision, 'accept-flush-allow-rev').toBe(4);

    // Non-nested pen pointermove/pointerup in armed mode must keep an already-shown mouse swap
    // intact (no missMove when no mouse pointermove is in flight).
    {
      const id = 1420;
      const n0Now = pt('n0');
      const n1AtP1 = pt('n1');
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      dispatch('pointermove', n1AtP1.x, n1AtP1.y, id, { capture: true, buttons: 0 });
      expect(showFrame(), 'pen-non-nested-before').toBe(16);
      dispatch('pointermove', n0Now.x, n0Now.y, id + 1, {
        capture: true,
        buttons: 0,
        pointerType: 'pen',
      });
      dispatch('pointerup', n0Now.x, n0Now.y, id + 1, {
        capture: true,
        buttons: 0,
        pointerType: 'pen',
      });
      dispatch('pointerdown', n1AtP1.x, n1AtP1.y, id, { capture: true });
      dispatch('pointerup', n1AtP1.x, n1AtP1.y, id, { capture: true });
      expect(runtime.editor!.revision, 'pen-non-nested-keeps-swap').toBe(5);
    }

    // Nested pointerup inside first drag canMove(nodeId) -> true must defer preview/accept until
    // checkMove returns (checking === false), so rendering a frame inside onPreview still commits.
    {
      const id = 1421;
      const n1Cur = pt('n1');
      dispatch('pointerdown', n1Cur.x, n1Cur.y, id, { capture: true });
      let nestedAllowUp = false;
      let previewFramed = false;
      onCanMove = () => {
        if (!nestedAllowUp) {
          nestedAllowUp = true;
          dispatch('pointerup', freePt.x, freePt.y, id, { capture: true });
        }
        return true;
      };
      onPreviewHook = (value) => {
        if (!previewFramed && value?.target && !value.reason) {
          previewFramed = true;
          onPreviewHook = undefined;
          showFrame();
          runtimeInput.placement.flush();
        }
      };
      dispatch('pointermove', n1Cur.x + 10, n1Cur.y, id, { capture: true });
      onCanMove = undefined;
      onPreviewHook = undefined;
      expect(nestedAllowUp, 'nested-up-allow-ran').toBe(true);
      expect(previewFramed, 'nested-up-allow-framed').toBe(true);
      expect(runtime.editor!.revision, 'nested-up-allow-rev').toBe(6);
      expect(runtimeInput.placement.active, 'nested-up-allow-inactive').toBe(false);
    }

    // Committing controls:
    // (a) Normal synchronous lostpointercapture firing inside releasePointerCapture() still commits.
    {
      const revBefore = runtime.editor!.revision;
      const id = 1500;
      const n0Cur = pt('n0');
      const n1Cur = pt('n1');
      dispatch('pointerdown', n0Cur.x, n0Cur.y, id, { capture: true });
      dispatch('pointermove', n1Cur.x, n1Cur.y, id, { capture: true });
      expect(showFrame(), 'commit-control-frame-lostCaptureDuringRelease').toBe(16);
      let lostFired = false;
      const origRelease = surface.releasePointerCapture.bind(surface);
      surface.releasePointerCapture = (pid: number) => {
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        origRelease(pid);
        lostFired = true;
        dispatch('lostpointercapture', n1Cur.x, n1Cur.y, pid, { capture: true });
      };
      dispatch('pointerup', n1Cur.x, n1Cur.y, id, { capture: true });
      Reflect.deleteProperty(surface, 'releasePointerCapture');
      expect(lostFired, 'commit-control-lost-fired').toBe(true);
      expect(runtime.editor!.revision, 'commit-control-swapped-lostCaptureDuringRelease').toBe(
        revBefore + 1,
      );
    }
    // Positive control for (q): after a revoked swap + intermediate frame + flush, an explicit
    // completed pointermove onto a free slot clears intentPair and commits the move.
    {
      const revBefore = runtime.editor!.revision;
      const id = shiftId++;
      const n0Cur = pt('n0');
      const n1Cur = pt('n1');
      const n2Cur = pt('n2');
      const emptySlot = [p0, p1, pt('n2'), camera.project(1.5, 3.5, 0, { x: 0, y: 0 })].find(
        (candidate) =>
          pickScene(scene, camera, candidate.x, candidate.y, 'full')?.kind === 'container',
      )!;
      expect(emptySlot, 'revoked-move-explicit-open-slot').toBeDefined();
      dispatch('pointerdown', n0Cur.x, n0Cur.y, id, { capture: true });
      dispatch('pointermove', n1Cur.x, n1Cur.y, id, { capture: true });
      expect(showFrame(), 'revoked-move-explicit-frame1').toBe(16);
      const stopNext = (ev: Event) => {
        win.removeEventListener('pointermove', stopNext);
        ev.stopPropagation();
      };
      win.addEventListener('pointermove', stopNext, { capture: true });
      dispatch('pointermove', n2Cur.x, n2Cur.y, id, { capture: true });
      win.removeEventListener('pointermove', stopNext);
      expect(showFrame(), 'revoked-move-explicit-source-only').toBe(4);
      runtimeInput.placement.flush();
      dispatch('pointermove', emptySlot.x, emptySlot.y, id, { capture: true });
      expect(showFrame(), 'revoked-move-explicit-preview-frame').toBe(8);
      dispatch('pointerup', emptySlot.x, emptySlot.y, id, { capture: true });
      expect(runtimeInput.placement.active, 'revoked-move-explicit-inactive').toBe(false);
      expect(showFrame(), 'revoked-move-explicit-post-frame').toBe(0);
      runtimeInput.placement.flush();
      expect(runtime.editor!.revision, 'revoked-move-explicit-committed').toBe(revBefore + 1);
    }
  } finally {
    runtimeInput.dispose();
  }
});

it('keeps first programmatic hover on keepHover and keeps panning when a SUMMARY press shifts onto COARSE', () => {
  const graph = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: 400 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 1 },
  );
  const scene = prepareScene(packScene(graph), world, 'test', {
    lod: { maxInstances: 330 },
    placement: { baseKey: 'fixture', canMove: () => true, canSwap: () => true },
  });
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 21,
    centerV: 21,
    widthCss: 600,
    heightCss: 600,
    zoom: 9,
  });
  const overview = scene.overview!;
  const index = buildTargetIndex(scene.snapshot, scene.targets);
  const selector = createSelector(index, overview.model);
  const regionView = createRegionView(index, overview);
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
  const slice = selector.select(camera, 330, { id: null, revision: 0 }, prices);
  const regions = regionView.prepare(camera, slice);
  let activeRegions: RegionView | undefined;

  class MiniTarget {
    private map = new Map<string, Set<{ fn: (e: Event) => void; capture: boolean }>>();
    addEventListener(
      type: string,
      listener: (e: Event) => void,
      opts?: boolean | AddEventListenerOptions,
    ) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      let set = this.map.get(type);
      if (!set) {
        set = new Set();
        this.map.set(type, set);
      }
      const entry = { fn: listener, capture };
      set.add(entry);
      if (typeof opts === 'object' && opts?.signal) {
        opts.signal.addEventListener('abort', () => set.delete(entry), { once: true });
      }
    }
    removeEventListener(type: string, listener: (e: Event) => void) {
      const set = this.map.get(type);
      if (!set) {
        return;
      }
      for (const entry of set) {
        if (entry.fn === listener) {
          set.delete(entry);
        }
      }
    }
    listenerCount(type: string) {
      return this.map.get(type)?.size ?? 0;
    }
    dispatchEvent(event: Event, captureOnly?: boolean) {
      for (const entry of [...(this.map.get(event.type) ?? [])]) {
        if (captureOnly !== undefined && entry.capture !== captureOnly) {
          continue;
        }
        Object.defineProperty(event, 'currentTarget', { value: this, configurable: true });
        entry.fn(event);
      }
      return !event.defaultPrevented;
    }
  }
  class MiniElement extends MiniTarget {
    ownerDocument!: MiniDoc;
    parentNode: MiniElement | null = null;
    assignedSlot = null;
    shadowRoot = null;
    isContentEditable = false;
    offsetWidth = 600;
    offsetHeight = 600;
    captured = new Set<number>();
    getRootNode() {
      return this.ownerDocument;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
    }
    matches() {
      return false;
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    setPointerCapture(id: number) {
      this.captured.add(id);
    }
    hasPointerCapture(id: number) {
      return this.captured.has(id);
    }
    releasePointerCapture(id: number) {
      this.captured.delete(id);
    }
  }
  class MiniDoc extends MiniTarget {
    defaultView!: MiniWin;
    hidden = false;
    activeElement: MiniElement | null = null;
    hitTarget!: MiniElement;
    elementFromPoint() {
      return this.hitTarget;
    }
  }
  class MiniWin extends MiniTarget {
    Document = MiniDoc;
    ShadowRoot = class {};
    Element = MiniElement;
    HTMLElement = MiniElement;
    HTMLLabelElement = class {};
    HTMLDetailsElement = class {};
    AbortController = globalThis.AbortController;
    devicePixelRatio = 1;
    getComputedStyle() {
      return { width: '600px', height: '600px', boxSizing: 'border-box' };
    }
  }

  const doc = new MiniDoc();
  const win = new MiniWin();
  const surface = new MiniElement();
  const canvas = new MiniElement();
  canvas.parentNode = surface;
  surface.ownerDocument = canvas.ownerDocument = doc;
  doc.defaultView = win;
  doc.activeElement = surface;
  doc.hitTarget = canvas;

  const { controller } = createInteractionControllerWithLifetime(
    {
      interaction: undefined,
      snapshot: scene.snapshot,
      validatedTargets: scene.targets,
      invalidate() {},
    },
    () => true,
    () => true,
    (id, settle, hidden) => runtimeInput.recordHover(id, settle, hidden),
  );
  const runtime = createPlacementRuntime({
    scene: () => scene,
    ready: () => true,
    active: () => runtimeInput.placement.active,
    begin: (id) => runtimeInput.placement.begin(id),
    cancel: () => runtimeInput.placement.cancel(),
    publish(_binding, draft, accepted) {
      const preparedMove = scene.prepareMove(draft);
      draft.commit();
      preparedMove.commit({ installSceneChunk() {}, setChunk() {} });
      accepted();
    },
  });
  runtime.install();
  let onCanPickHook: (() => void) | undefined;
  let onViewHook: (() => void) | undefined;
  const runtimeInput = attachRuntimeInput(
    surface as unknown as HTMLElement,
    camera,
    {
      canvas: canvas as unknown as HTMLCanvasElement,
      controller,
      placement: {
        scene: () => scene,
        regions: () => activeRegions,
        directDetail: () => 'full',
        previewsReady: () => true,
        checkMove: runtime.checkMove,
        preview: { revision: 0 },
        checkSwap: runtime.checkSwap,
        swap: runtime.swap,
        move: runtime.move,
        invalidate() {},
      },
      size: () => ({ width: 600, height: 600 }),
      scale: () => ({ x: 1, y: 1 }),
      zoomAt() {},
      view: () => {
        onViewHook?.();
        return camera;
      },
      presentedView: () => camera,
      frameId: () => 1,
      shapeRevision: () => 1,
      canResolve: () => true,
      canPick: () => {
        onCanPickHook?.();
        return true;
      },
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
        return pickScene(scene, camera, x, y, 'full', needsHit, activeRegions);
      },
    },
    createSurfaceKeys(() => true),
  );

  const pt = (id: string) => {
    const bounds = controller.getTarget(id)!.bounds;
    return camera.project((bounds.minU + bounds.maxU) / 2, (bounds.minV + bounds.maxV) / 2, 0, {
      x: 0,
      y: 0,
    });
  };
  const dispatch = (type: string, x: number, y: number, pointerId: number, buttons = 1) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerId,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons,
      clientX: x,
      clientY: y,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      composedPath: () => [doc.hitTarget, surface],
    });
    win.dispatchEvent(event, true);
    surface.dispatchEvent(event);
  };

  try {
    // Part A: First armed pointermove with no prior hover preserves programmatic
    // setHover without leaving hoverPending=true for the preview frame.
    const n1Pt = pt('n1');
    expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
    const setFirstHover = () => {
      win.removeEventListener('pointermove', setFirstHover);
      controller.setHover('n2', 'programmatic');
    };
    win.addEventListener('pointermove', setFirstHover, { capture: true });
    dispatch('pointermove', n1Pt.x, n1Pt.y, 1, 0);
    win.removeEventListener('pointermove', setFirstHover);
    expect(controller.hoveredId, 'first-keepHover-id').toBe('n2');
    expect(runtimeInput.hoverPending, 'first-keepHover-not-pending').toBe(false);
    const rechecked = runtimeInput.prepareHover(camera, 'full', true);
    expect(rechecked && 'id' in rechecked ? rechecked.id : null, 'first-keepHover-repick').toBe(
      'n1',
    );
    expect(runtime.editor!.cancel()).toBe(true);

    // Part B: Direct pointerdown on a promoted SUMMARY peak shifted onto a COARSE
    // node in a later window capture listener must pan instead of starting a swap.
    activeRegions = regions;
    let summaryPeakId: string | undefined;
    let coarseNodeId: string | undefined;
    let coarseNeighborId: string | undefined;
    for (let i = 0; i < 400; i++) {
      const id = 'n' + i;
      const rank = scene.targets.slots.get(id)! - scene.targets.containerCount;
      const owner = regions.ownerAt(rank);
      const lvl = owner >= 0 ? regions.level[owner] : HIDDEN;
      const pos = pt(id);
      const hit = pickScene(scene, camera, pos.x, pos.y, 'full', undefined, regions);
      if (lvl === SUMMARY && hit?.kind === 'node' && hit.id === id && !summaryPeakId) {
        summaryPeakId = id;
      } else if (lvl === COARSE && hit?.kind === 'node' && hit.id === id) {
        if (!coarseNodeId) {
          coarseNodeId = id;
        } else if (!coarseNeighborId) {
          coarseNeighborId = id;
        }
      }
    }
    expect(summaryPeakId, 'found-summary-peak').toBeDefined();
    expect(coarseNodeId, 'found-coarse-node').toBeDefined();
    expect(coarseNeighborId, 'found-coarse-neighbor').toBeDefined();
    const peakPt = pt(summaryPeakId!);
    const coarsePt = pt(coarseNodeId!);
    const neighborPt = pt(coarseNeighborId!);
    const dx = peakPt.x - coarsePt.x;
    const dy = peakPt.y - coarsePt.y;
    const beforeU = camera.centerU;
    const beforeV = camera.centerV;
    let shifted = false;
    const shiftSummaryToCoarse = () => {
      win.removeEventListener('pointerdown', shiftSummaryToCoarse);
      shifted = true;
      surface.getBoundingClientRect = () =>
        ({
          left: dx,
          top: dy,
          right: 600 + dx,
          bottom: 600 + dy,
          width: 600,
          height: 600,
        }) as DOMRect;
    };
    win.addEventListener('pointerdown', shiftSummaryToCoarse, { capture: true });
    dispatch('pointerdown', peakPt.x, peakPt.y, 2, 1);
    win.removeEventListener('pointerdown', shiftSummaryToCoarse);
    dispatch('pointermove', neighborPt.x + dx, neighborPt.y + dy, 2, 1);
    dispatch('pointerup', neighborPt.x + dx, neighborPt.y + dy, 2, 0);
    Reflect.deleteProperty(surface, 'getBoundingClientRect');
    expect(shifted, 'summary-to-coarse-shifted').toBe(true);
    expect(runtime.editor!.revision, 'summary-to-coarse-no-swap').toBe(0);
    expect(
      camera.centerU !== beforeU || camera.centerV !== beforeV,
      'summary-to-coarse-panned',
    ).toBe(true);
    camera.panBy(
      (camera.centerU - beforeU) * camera.zoom,
      (camera.centerV - beforeV) * camera.zoom,
    );

    // Part C: Stable SUMMARY peak click must still select the peak (without starting a drag),
    // while same-ID SUMMARY -> COARSE promotion in a later window capture listener must keep
    // panning even after a full preview frame.
    {
      controller.clearSelection('programmatic');
      dispatch('pointerdown', peakPt.x, peakPt.y, 3, 1);
      dispatch('pointerup', peakPt.x, peakPt.y, 3, 0);
      expect(controller.selection, 'summary-peak-stable-tap').toEqual([summaryPeakId!]);

      const focusedSelector = createSelector(index, overview.model);
      const focusedRegionView = createRegionView(index, overview);
      const focusedSlice = focusedSelector.select(
        camera,
        330,
        { id: summaryPeakId!, revision: 1 },
        prices,
      );
      const focusedRegions = focusedRegionView.prepare(camera, focusedSlice);
      const peakRank = scene.targets.slots.get(summaryPeakId!)! - scene.targets.containerCount;
      expect(regions.level[regions.ownerAt(peakRank)], 'peak-still-summary-before').toBe(SUMMARY);
      expect(focusedRegions.level[focusedRegions.ownerAt(peakRank)], 'peak-promoted-coarse').toBe(
        COARSE,
      );
      let focusedNeighborId: string | undefined;
      for (let i = 0; i < 400; i++) {
        const id = 'n' + i;
        if (id === summaryPeakId) {
          continue;
        }
        const rank = scene.targets.slots.get(id)! - scene.targets.containerCount;
        const owner = focusedRegions.ownerAt(rank);
        const lvl = owner >= 0 ? focusedRegions.level[owner] : HIDDEN;
        const pos = pt(id);
        const hit = pickScene(scene, camera, pos.x, pos.y, 'full', undefined, focusedRegions);
        if ((lvl === COARSE || lvl === FULL) && hit?.kind === 'node' && hit.id === id) {
          focusedNeighborId = id;
          break;
        }
      }
      expect(focusedNeighborId, 'found-focused-neighbor').toBeDefined();
      const focusedNeighborPt = pt(focusedNeighborId!);
      const beforeSameIdU = camera.centerU;
      const beforeSameIdV = camera.centerV;
      let promoted = false;
      const promoteSameId = () => {
        win.removeEventListener('pointerdown', promoteSameId);
        promoted = true;
        activeRegions = focusedRegions;
      };
      win.addEventListener('pointerdown', promoteSameId, { capture: true });
      dispatch('pointerdown', peakPt.x, peakPt.y, 4, 1);
      win.removeEventListener('pointerdown', promoteSameId);
      dispatch('pointermove', focusedNeighborPt.x, focusedNeighborPt.y, 4, 1);
      const renderer = { setChunk() {}, setOverlay() {} };
      const overlay = runtimeInput.placement.prepare(renderer, camera, activeRegions, 100, 'full');
      runtimeInput.placement.commit();
      expect(overlay?.cost ?? 0, 'same-id-summary-promote-markers').toBe(0);
      dispatch('pointerup', focusedNeighborPt.x, focusedNeighborPt.y, 4, 0);
      expect(promoted, 'same-id-summary-promoted').toBe(true);
      expect(runtime.editor!.revision, 'same-id-summary-promote-no-swap').toBe(0);
      expect(
        camera.centerU !== beforeSameIdU || camera.centerV !== beforeSameIdV,
        'same-id-summary-promote-panned',
      ).toBe(true);
      camera.panBy(
        (camera.centerU - beforeSameIdU) * camera.zoom,
        (camera.centerV - beforeSameIdV) * camera.zoom,
      );

      // Part D: Submitting a new LOD cut inside the first elementFromPoint() of captureSource
      // (promoting summaryPeakId from SUMMARY to COARSE mid-probe) must keep panning instead
      // of starting a swap on the newly promoted node.
      activeRegions = regionView.prepare(camera, slice);
      expect(activeRegions.level[activeRegions.ownerAt(peakRank)], 'part-d-starts-summary').toBe(
        SUMMARY,
      );
      const beforeMidU = camera.centerU;
      const beforeMidV = camera.centerV;
      let promotedMidProbe = false;
      const origHit = doc.elementFromPoint.bind(doc);
      doc.elementFromPoint = () => {
        Reflect.deleteProperty(doc, 'elementFromPoint');
        promotedMidProbe = true;
        activeRegions = regionView.prepare(camera, focusedSlice, activeRegions);
        return origHit();
      };
      dispatch('pointerdown', peakPt.x, peakPt.y, 5, 1);
      Reflect.deleteProperty(doc, 'elementFromPoint');
      expect(activeRegions.level[activeRegions.ownerAt(peakRank)], 'part-d-promoted-coarse').toBe(
        COARSE,
      );
      dispatch('pointermove', focusedNeighborPt.x, focusedNeighborPt.y, 5, 1);
      const midOverlay = runtimeInput.placement.prepare(
        renderer,
        camera,
        activeRegions,
        100,
        'full',
      );
      runtimeInput.placement.commit();
      expect(midOverlay?.cost ?? 0, 'mid-probe-lod-promote-markers').toBe(0);
      dispatch('pointerup', focusedNeighborPt.x, focusedNeighborPt.y, 5, 0);
      expect(promotedMidProbe, 'mid-probe-lod-promoted').toBe(true);
      expect(runtime.editor!.revision, 'mid-probe-lod-no-swap').toBe(0);
      expect(
        camera.centerU !== beforeMidU || camera.centerV !== beforeMidV,
        'mid-probe-lod-panned',
      ).toBe(true);
      camera.panBy(
        (camera.centerU - beforeMidU) * camera.zoom,
        (camera.centerV - beforeMidV) * camera.zoom,
      );

      // Part E: Promoting summaryPeakId from SUMMARY to COARSE earlier in window-capture
      // pointerdown (inside getBoundingClientRect, first canPick, double-buffer reuse inside
      // later canPick), or shifting the surface inside first canPick()/view() must keep panning
      // instead of starting a swap.
      let earlyPointerId = 6;
      for (const hook of [
        'rect',
        'canPick',
        'laterCanPickDoublePrepare',
        'canPickSurfaceShift',
        'viewSurfaceShift',
      ] as const) {
        activeRegions = regionView.prepare(camera, slice);
        expect(
          activeRegions.level[activeRegions.ownerAt(peakRank)],
          `early-lod-starts-summary-${hook}`,
        ).toBe(SUMMARY);
        const pid = earlyPointerId++;
        const beforeEarlyU = camera.centerU;
        const beforeEarlyV = camera.centerV;
        let promotedEarly = false;
        const promote = () => {
          if (!promotedEarly) {
            promotedEarly = true;
            activeRegions = regionView.prepare(camera, focusedSlice, activeRegions);
          }
        };
        if (hook === 'rect') {
          const origRect = surface.getBoundingClientRect.bind(surface);
          surface.getBoundingClientRect = () => {
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
            promote();
            return origRect();
          };
          dispatch('pointerdown', peakPt.x, peakPt.y, pid, 1);
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
        } else if (hook === 'canPick') {
          onCanPickHook = () => {
            onCanPickHook = undefined;
            promote();
          };
          dispatch('pointerdown', peakPt.x, peakPt.y, pid, 1);
          onCanPickHook = undefined;
        } else if (hook === 'laterCanPickDoublePrepare') {
          let canPickCalls = 0;
          onCanPickHook = () => {
            canPickCalls++;
            if (canPickCalls === 2) {
              onCanPickHook = undefined;
              promotedEarly = true;
              // Two back-to-back prepares reuse the original RegionView buffer in-place.
              activeRegions = regionView.prepare(camera, focusedSlice, activeRegions);
              activeRegions = regionView.prepare(camera, focusedSlice, activeRegions);
            }
          };
          dispatch('pointerdown', peakPt.x, peakPt.y, pid, 1);
          onCanPickHook = undefined;
        } else if (hook === 'canPickSurfaceShift' || hook === 'viewSurfaceShift') {
          // Shifting surface inside first canPick() or view() must not let initialRect land on a
          // COARSE node.
          const dxShift = peakPt.x - neighborPt.x;
          const dyShift = peakPt.y - neighborPt.y;
          const shiftOnce = () => {
            onCanPickHook = undefined;
            onViewHook = undefined;
            promotedEarly = true;
            surface.getBoundingClientRect = () =>
              ({
                left: dxShift,
                top: dyShift,
                right: 600 + dxShift,
                bottom: 600 + dyShift,
                width: 600,
                height: 600,
              }) as DOMRect;
          };
          if (hook === 'canPickSurfaceShift') {
            onCanPickHook = shiftOnce;
          } else {
            onViewHook = shiftOnce;
          }
          dispatch('pointerdown', peakPt.x, peakPt.y, pid, 1);
          onCanPickHook = undefined;
          onViewHook = undefined;
        }
        if (hook !== 'canPickSurfaceShift' && hook !== 'viewSurfaceShift') {
          expect(
            activeRegions.level[activeRegions.ownerAt(peakRank)],
            `early-lod-ended-coarse-${hook}`,
          ).toBe(COARSE);
        }
        dispatch('pointermove', focusedNeighborPt.x, focusedNeighborPt.y, pid, 1);
        const earlyOverlay = runtimeInput.placement.prepare(
          renderer,
          camera,
          activeRegions,
          100,
          'full',
        );
        runtimeInput.placement.commit();
        expect(earlyOverlay?.cost ?? 0, `early-lod-promote-markers-${hook}`).toBe(0);
        dispatch('pointerup', focusedNeighborPt.x, focusedNeighborPt.y, pid, 0);
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(promotedEarly, `early-lod-promoted-${hook}`).toBe(true);
        expect(runtime.editor!.revision, `early-lod-no-swap-${hook}`).toBe(0);
        expect(
          camera.centerU !== beforeEarlyU || camera.centerV !== beforeEarlyV,
          `early-lod-panned-${hook}`,
        ).toBe(true);
        camera.panBy(
          (camera.centerU - beforeEarlyU) * camera.zoom,
          (camera.centerV - beforeEarlyV) * camera.zoom,
        );
      }

      // Part F: Armed pointerdown must also reject choosing a target promoted from SUMMARY to
      // COARSE inside getBoundingClientRect(), and Shift+mouse / touch / pen taps must not select
      // a hidden node promoted by a later capture listener.
      {
        const bothExpandedSlice = focusedSelector.select(
          camera,
          500,
          { id: summaryPeakId!, revision: 2 },
          prices,
        );
        const bothExpandedRegions = createRegionView(index, overview).prepare(
          camera,
          bothExpandedSlice,
        );
        activeRegions = regionView.prepare(camera, slice);
        expect(activeRegions.level[activeRegions.ownerAt(peakRank)]).toBe(SUMMARY);
        let bothConcreteId: string | undefined;
        let newlyRevealedId: string | undefined;
        for (let i = 0; i < 400; i++) {
          const id = 'n' + i;
          const rank = scene.targets.slots.get(id)! - scene.targets.containerCount;
          const lvlBefore =
            activeRegions.ownerAt(rank) >= 0
              ? activeRegions.level[activeRegions.ownerAt(rank)]
              : HIDDEN;
          const lvlAfter =
            bothExpandedRegions.ownerAt(rank) >= 0
              ? bothExpandedRegions.level[bothExpandedRegions.ownerAt(rank)]
              : HIDDEN;
          const pos = pt(id);
          if (
            !bothConcreteId &&
            (lvlBefore === COARSE || lvlBefore === FULL) &&
            (lvlAfter === COARSE || lvlAfter === FULL)
          ) {
            bothConcreteId = id;
          }
          const afterHit = pickScene(
            scene,
            camera,
            pos.x,
            pos.y,
            'full',
            undefined,
            bothExpandedRegions,
          );
          if (
            !newlyRevealedId &&
            lvlBefore !== COARSE &&
            lvlBefore !== FULL &&
            (lvlAfter === COARSE || lvlAfter === FULL) &&
            pickScene(scene, camera, pos.x, pos.y, 'full', undefined, activeRegions)?.kind !==
              'node' &&
            afterHit?.kind === 'node' &&
            afterHit.id === id
          ) {
            newlyRevealedId = id;
          }
        }
        expect(bothConcreteId, 'part-f-both-concrete').toBeDefined();
        expect(newlyRevealedId, 'part-f-newly-revealed').toBeDefined();
        const revealedPt = pt(newlyRevealedId!);

        // (a) Armed pointerdown over newlyRevealedId promoted inside getBoundingClientRect().
        expect(runtime.editor!.begin(bothConcreteId!), 'part-f-armed-begin').toEqual({ ok: true });
        const pidArmed = earlyPointerId++;
        let armedPromoted = false;
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          armedPromoted = true;
          activeRegions = regionView.prepare(camera, bothExpandedSlice, activeRegions);
          return origRect();
        };
        dispatch('pointerdown', revealedPt.x, revealedPt.y, pidArmed, 1);
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(armedPromoted, 'part-f-armed-promoted').toBe(true);
        const armedOverlay = runtimeInput.placement.prepare(
          renderer,
          camera,
          activeRegions,
          100,
          'full',
        );
        runtimeInput.placement.commit();
        expect(armedOverlay?.cost ?? 0, 'part-f-armed-no-markers').toBe(0);
        dispatch('pointerup', revealedPt.x, revealedPt.y, pidArmed, 0);
        expect(runtime.editor!.revision, 'part-f-armed-no-swap').toBe(0);
        expect(runtimeInput.placement.active, 'part-f-armed-cancelled').toBe(false);

        // (b) Shift+mouse, touch, and pen over hidden node promoted by a later capture listener.
        for (const variant of ['shiftMouse', 'touch', 'pen'] as const) {
          activeRegions = regionView.prepare(camera, slice);
          controller.select(bothConcreteId!, 'replace', 'programmatic');
          const pid = earlyPointerId++;
          let promoted = false;
          const latePromote = () => {
            win.removeEventListener('pointerdown', latePromote);
            promoted = true;
            activeRegions = bothExpandedRegions;
          };
          win.addEventListener('pointerdown', latePromote, { capture: true });
          const downEv = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: pid,
            pointerType: variant === 'shiftMouse' ? 'mouse' : variant,
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: revealedPt.x,
            clientY: revealedPt.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: variant === 'shiftMouse',
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(downEv, true);
          surface.dispatchEvent(downEv);
          win.removeEventListener('pointerdown', latePromote);
          const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
            pointerId: pid,
            pointerType: variant === 'shiftMouse' ? 'mouse' : variant,
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: revealedPt.x,
            clientY: revealedPt.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: variant === 'shiftMouse',
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(upEv, true);
          surface.dispatchEvent(upEv);
          expect(promoted, `part-f-nondrag-promoted-${variant}`).toBe(true);
          expect(controller.selection, `part-f-nondrag-no-select-${variant}`).toEqual([
            bothConcreteId!,
          ]);
        }

        // (c) Recreating the input adapter mid-pointerdown capture (simulating setScene(null)
        //     -> setScene(scene2) + begin() when SUMMARY promotes to COARSE) must not let the
        //     fresh adapter accept the prior adapter's pointerdown as a choice or drag source.
        {
          activeRegions = regionView.prepare(camera, slice);
          const pidReopen = earlyPointerId++;
          let reopenedInput: ReturnType<typeof attachRuntimeInput> | undefined;
          let reopened = false;
          const reopenInCapture = () => {
            win.removeEventListener('pointerdown', reopenInCapture);
            reopened = true;
            runtimeInput.dispose();
            activeRegions = regionView.prepare(camera, focusedSlice, activeRegions);
            reopenedInput = attachRuntimeInput(
              surface as unknown as HTMLElement,
              camera,
              {
                canvas: canvas as unknown as HTMLCanvasElement,
                controller,
                placement: {
                  scene: () => scene,
                  regions: () => activeRegions,
                  directDetail: () => 'full',
                  previewsReady: () => true,
                  checkMove: runtime.checkMove,
                  preview: { revision: 0 },
                  checkSwap: runtime.checkSwap,
                  swap: runtime.swap,
                  move: runtime.move,
                  invalidate() {},
                },
                size: () => ({ width: 600, height: 600 }),
                scale: () => ({ x: 1, y: 1 }),
                zoomAt() {},
                view: () => camera,
                presentedView: () => camera,
                frameId: () => 1,
                shapeRevision: () => 1,
                canResolve: () => true,
                canPick: () => true,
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
                  return pickScene(scene, camera, x, y, 'full', needsHit, activeRegions);
                },
              },
              createSurfaceKeys(() => true),
            );
            expect(reopenedInput.placement.begin(bothConcreteId!)).toBeNull();
          };
          win.addEventListener('pointerdown', reopenInCapture, { capture: true });
          const downEv = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: pidReopen,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: peakPt.x,
            clientY: peakPt.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(downEv, true);
          surface.dispatchEvent(downEv);
          win.removeEventListener('pointerdown', reopenInCapture);
          expect(reopened, 'part-f-reopen-ran').toBe(true);
          expect(reopenedInput, 'part-f-reopen-created').toBeDefined();
          const reopenOverlay = reopenedInput!.placement.prepare(
            renderer,
            camera,
            activeRegions,
            100,
            'full',
          );
          reopenedInput!.placement.commit();
          // Source-only (4) — never choice swap (16) from the prior adapter's SUMMARY press!
          expect(reopenOverlay?.cost ?? 0, 'part-f-reopen-no-choice-swap').toBe(4);
          reopenedInput!.dispose();

          // (d) Recreating the adapter during capture of an active pointerup, pointercancel, or
          //     lostpointercapture must not let the prior event act on a fresh contact or armed
          //     gesture opened on the new adapter.
          const makeAdapter = () =>
            attachRuntimeInput(
              surface as unknown as HTMLElement,
              camera,
              {
                canvas: canvas as unknown as HTMLCanvasElement,
                controller,
                placement: {
                  scene: () => scene,
                  regions: () => activeRegions,
                  directDetail: () => 'full',
                  previewsReady: () => true,
                  checkMove: runtime.checkMove,
                  preview: { revision: 0 },
                  checkSwap: runtime.checkSwap,
                  swap: runtime.swap,
                  move: runtime.move,
                  invalidate() {},
                },
                size: () => ({ width: 600, height: 600 }),
                scale: () => ({ x: 1, y: 1 }),
                zoomAt() {},
                view: () => camera,
                presentedView: () => camera,
                frameId: () => 1,
                shapeRevision: () => 1,
                canResolve: () => true,
                canPick: () => true,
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
                  return pickScene(scene, camera, x, y, 'full', needsHit, activeRegions);
                },
              },
              createSurfaceKeys(() => true),
            );
          const concretePt = pt(bothConcreteId!);
          const mkEv = (pid: number, type: string, x: number, y: number, buttons: number) =>
            Object.assign(new Event(type, { cancelable: true }), {
              pointerId: pid,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons,
              clientX: x,
              clientY: y,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [doc.hitTarget, surface],
            });
          for (const evType of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
            const pidReopen = earlyPointerId++;
            const firstAdapter = makeAdapter();
            let secondAdapter: ReturnType<typeof attachRuntimeInput> | undefined;
            const firstDown = mkEv(pidReopen, 'pointerdown', concretePt.x, concretePt.y, 1);
            win.dispatchEvent(firstDown, true);
            surface.dispatchEvent(firstDown);
            expect(firstAdapter.placement.active, `part-f-${evType}-reopen-first-active`).toBe(
              true,
            );
            const reopenOnEv = () => {
              win.removeEventListener(evType, reopenOnEv);
              firstAdapter.dispose();
              secondAdapter = makeAdapter();
              const secondDown = mkEv(pidReopen, 'pointerdown', concretePt.x, concretePt.y, 1);
              win.dispatchEvent(secondDown, true);
              surface.dispatchEvent(secondDown);
            };
            win.addEventListener(evType, reopenOnEv, { capture: true });
            const oldEv = mkEv(pidReopen, evType, peakPt.x, peakPt.y, 0);
            win.dispatchEvent(oldEv, true);
            surface.dispatchEvent(oldEv);
            win.removeEventListener(evType, reopenOnEv);
            expect(secondAdapter, `part-f-${evType}-reopen-second-created`).toBeDefined();
            expect(secondAdapter!.placement.active, `part-f-${evType}-reopen-second-intact`).toBe(
              true,
            );
            expect(
              surface.hasPointerCapture(pidReopen),
              `part-f-${evType}-reopen-capture-intact`,
            ).toBe(true);
            secondAdapter!.dispose();
          }

          // (e) Recreating the adapter during capture of an active pointerup or pointermove must
          //     not assign a target to a newly armed gesture with no active contact (index < 0).
          for (const evType of ['pointerup', 'pointermove'] as const) {
            const pidArmed = earlyPointerId++;
            const firstAdapter = makeAdapter();
            let secondAdapter: ReturnType<typeof attachRuntimeInput> | undefined;
            const firstDown = mkEv(pidArmed, 'pointerdown', concretePt.x, concretePt.y, 1);
            win.dispatchEvent(firstDown, true);
            surface.dispatchEvent(firstDown);
            const reopenArmed = () => {
              win.removeEventListener(evType, reopenArmed);
              firstAdapter.dispose();
              secondAdapter = makeAdapter();
              controller.setHover(bothConcreteId!, 'programmatic');
              expect(secondAdapter.placement.begin(bothConcreteId!)).toBeNull();
            };
            win.addEventListener(evType, reopenArmed, { capture: true });
            const oldEv = mkEv(pidArmed, evType, peakPt.x, peakPt.y, 0);
            win.dispatchEvent(oldEv, true);
            surface.dispatchEvent(oldEv);
            win.removeEventListener(evType, reopenArmed);
            const armedOverlay = secondAdapter!.placement.prepare(
              renderer,
              camera,
              activeRegions,
              100,
              'full',
            );
            secondAdapter!.placement.commit();
            expect(armedOverlay?.cost ?? 0, `part-f-${evType}-armed-no-target`).toBe(4);
            expect(controller.hoveredId, `part-f-${evType}-armed-keeps-hover`).toBe(
              bothConcreteId!,
            );
            secondAdapter!.dispose();
          }
        }
      }
    }
  } finally {
    runtimeInput.dispose();
  }
});

it('handles stopped pinch, off-surface pan, stopped drag threshold, stopped leave, release throw hover, capture handoff, and replaced scenes', async () => {
  v8.setFlagsFromString('--expose_gc');
  const runGc = vm.runInNewContext('gc') as () => void;

  class Target {
    private readonly map = new Map<string, Set<{ fn: (event: Event) => void; capture: boolean }>>();
    addEventListener(
      type: string,
      fn: (event: Event) => void,
      opts?: boolean | { capture?: boolean; signal?: AbortSignal },
    ) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const signal = typeof opts === 'object' ? opts?.signal : undefined;
      if (signal?.aborted) {
        return;
      }
      const entry = { fn, capture };
      let set = this.map.get(type);
      if (!set) {
        set = new Set();
        this.map.set(type, set);
      }
      set.add(entry);
      signal?.addEventListener('abort', () => set.delete(entry), { once: true });
    }
    removeEventListener(
      type: string,
      fn: (event: Event) => void,
      opts?: boolean | { capture?: boolean },
    ) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const set = this.map.get(type);
      if (!set) {
        return;
      }
      for (const entry of set) {
        if (entry.fn === fn && entry.capture === capture) {
          set.delete(entry);
        }
      }
    }
    dispatch(event: Event, captureOnly?: boolean) {
      for (const entry of [...(this.map.get(event.type) ?? [])]) {
        if (captureOnly !== undefined && entry.capture !== captureOnly) {
          continue;
        }
        entry.fn(event);
      }
    }
  }

  class MockShadowRoot extends Target {
    readonly mode: 'open' | 'closed';
    activeElement: MockEl | null = null;
    host: MockEl;
    hitTarget: MockEl | null = null;
    constructor(host: MockEl, mode: 'open' | 'closed' = 'closed') {
      super();
      this.host = host;
      this.mode = mode;
    }
    elementFromPoint() {
      return this.hitTarget;
    }
    getElementById() {
      return null;
    }
  }

  class MockEl extends Target {
    readonly style = {};
    offsetWidth = 600;
    offsetHeight = 600;
    ownerDocument!: MockDoc;
    parentNode: MockEl | null = null;
    assignedSlot = null;
    shadowRoot = null;
    isContentEditable = false;
    isConnected = true;
    captured = new Set<number>();
    rect: DOMRect = {
      left: 0,
      top: 0,
      right: 600,
      bottom: 600,
      width: 600,
      height: 600,
    } as DOMRect;
    rootOverride: MockShadowRoot | null = null;
    onSetCapture?: ((id: number) => void) | undefined;
    onReleaseCapture?: ((id: number) => void) | undefined;
    getRootNode() {
      return this.rootOverride ?? this.ownerDocument;
    }
    getBoundingClientRect() {
      return this.rect;
    }
    matches() {
      return false;
    }
    focus() {
      const scope = this.rootOverride ?? this.ownerDocument;
      scope.activeElement = this;
    }
    setPointerCapture(id: number) {
      this.captured.add(id);
      this.onSetCapture?.(id);
    }
    hasPointerCapture(id: number) {
      return this.captured.has(id);
    }
    releasePointerCapture(id: number) {
      this.onReleaseCapture?.(id);
      this.captured.delete(id);
    }
  }

  class MockDoc extends Target {
    defaultView!: MockWin;
    hidden = false;
    activeElement: MockEl | null = null;
    hitTarget: MockEl | null = null;
    elementFromPoint() {
      return this.hitTarget;
    }
  }

  class MockWin extends Target {
    readonly HTMLElement = MockEl;
    readonly Element = MockEl;
    readonly HTMLLabelElement = class {};
    readonly HTMLDetailsElement = class {};
    readonly ShadowRoot = MockShadowRoot;
    readonly DocumentFragment = MockShadowRoot;
    readonly Document = MockDoc;
    readonly AbortController = AbortController;
    readonly AbortSignal = AbortSignal;
    readonly ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    readonly MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    readonly setTimeout = setTimeout;
    readonly clearTimeout = clearTimeout;
    styleScale = 'none';
    matchMedia() {
      return Object.assign(new EventTarget(), { matches: false });
    }
    getComputedStyle() {
      return {
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: this.styleScale,
        width: '600px',
        height: '600px',
      };
    }
  }

  function makeEnv() {
    const win = new MockWin();
    const doc = new MockDoc();
    doc.defaultView = win;
    const surface = new MockEl();
    surface.ownerDocument = doc;
    const canvas = new MockEl();
    canvas.ownerDocument = doc;
    canvas.parentNode = surface;
    doc.hitTarget = canvas;
    return { win, doc, surface, canvas };
  }

  function makePtrEvent(
    type: string,
    x: number,
    y: number,
    id: number,
    target: MockEl,
    extra: {
      pointerType?: string;
      buttons?: number;
      button?: number;
      ctrlKey?: boolean;
      isTrusted?: boolean;
      coalesced?: readonly { clientX: number; clientY: number }[];
    } = {},
  ) {
    let stopped = false;
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerId: id,
      pointerType: extra.pointerType ?? 'mouse',
      isPrimary: extra.pointerType === 'touch' ? id === 1 : true,
      button: extra.button ?? 0,
      buttons: extra.buttons ?? (type === 'pointerup' ? 0 : 1),
      clientX: x,
      clientY: y,
      altKey: false,
      ctrlKey: extra.ctrlKey ?? false,
      metaKey: false,
      shiftKey: false,
      composedPath: () => [target],
      getCoalescedEvents: () =>
        extra.coalesced
          ? (extra.coalesced as unknown as PointerEvent[])
          : ([{ clientX: x, clientY: y }] as unknown as PointerEvent[]),
    });
    Object.defineProperty(event, 'target', { value: target, configurable: true });
    if (extra.isTrusted !== undefined) {
      Object.defineProperty(event, 'isTrusted', { value: extra.isTrusted, configurable: true });
    }
    const origStop = event.stopPropagation.bind(event);
    event.stopPropagation = () => {
      stopped = true;
      origStop();
    };
    return {
      event: event as unknown as PointerEvent,
      wasStopped: () => stopped,
    };
  }

  function sendFull(
    win: MockWin,
    doc: MockDoc,
    surface: MockEl,
    type: string,
    x: number,
    y: number,
    id: number,
    extra: Parameters<typeof makePtrEvent>[5] & {
      target?: MockEl | undefined;
      root?: MockShadowRoot | undefined;
    } = {},
  ) {
    const target = extra.target ?? surface;
    const { event, wasStopped } = makePtrEvent(type, x, y, id, target, extra);
    const composed = type !== 'pointerleave';
    if (!extra.root || composed) {
      if (extra.root) {
        // Composed events from a closed ShadowRoot retarget composedPath to [host] at window/document.
        const origPath = event.composedPath.bind(event);
        const host = extra.root.host;
        event.composedPath = () => [host as unknown as EventTarget];
        win.dispatch(event, true);
        if (!wasStopped()) {
          doc.dispatch(event, true);
        }
        event.composedPath = origPath;
      } else {
        win.dispatch(event, true);
        if (!wasStopped()) {
          doc.dispatch(event, true);
        }
      }
    }
    if (extra.root && !wasStopped()) {
      extra.root.dispatch(event, true);
    }
    if (!wasStopped()) {
      surface.dispatch(event);
    }
    return event;
  }

  // (1) Stopped pinch moves (with and without preventDefault) must preserve the fixed point, scale, and 2->1 lift.
  {
    const { win, doc, surface } = makeEnv();
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
    });
    const nav = attachViewportNavigation(surface as unknown as HTMLElement, cam);
    try {
      let blockMode: 'none' | 'stopOnly' | 'stopAndPrevent' = 'none';
      const blocker = (e: Event) => {
        if (blockMode === 'stopAndPrevent') {
          e.preventDefault();
          e.stopPropagation();
        } else if (blockMode === 'stopOnly') {
          e.stopPropagation();
        }
      };
      win.addEventListener('pointermove', blocker, { capture: true });
      sendFull(win, doc, surface, 'pointerdown', 40, 200, 1, { pointerType: 'touch' });
      sendFull(win, doc, surface, 'pointerdown', 100, 200, 2, { pointerType: 'touch' });
      sendFull(win, doc, surface, 'pointermove', 120, 200, 2, { pointerType: 'touch' });
      expect(cam.zoom).toBeCloseTo(32 * (80 / 60), 4);
      const anchorWorld = cam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      // (a) Stopped WITHOUT preventDefault: next allowed move must preserve stationary finger fixed point at x=40.
      blockMode = 'stopOnly';
      sendFull(win, doc, surface, 'pointermove', 140, 200, 2, { pointerType: 'touch' });
      blockMode = 'none';
      sendFull(win, doc, surface, 'pointermove', 141, 200, 2, { pointerType: 'touch' });
      expect(cam.zoom).toBeCloseTo(32 * (101 / 60), 4);
      expect(cam.project(anchorWorld.u, anchorWorld.v, 0, { x: 0, y: 0 }).x).toBeCloseTo(40, 4);

      // (b) Stopped WITH preventDefault: next allowed move must exclude canceled delta and keep fixed point at x=40.
      const zoomBeforeCancel = cam.zoom;
      blockMode = 'stopAndPrevent';
      sendFull(win, doc, surface, 'pointermove', 161, 200, 2, { pointerType: 'touch' });
      blockMode = 'none';
      expect(cam.zoom).toBeCloseTo(zoomBeforeCancel, 4);
      sendFull(win, doc, surface, 'pointermove', 162, 200, 2, { pointerType: 'touch' });
      expect(cam.zoom).toBeCloseTo(zoomBeforeCancel * (122 / 121), 4);
      expect(cam.project(anchorWorld.u, anchorWorld.v, 0, { x: 0, y: 0 }).x).toBeCloseTo(40, 4);

      // (c) Verify 2->1 transition after a stopped+prevented move on the remaining contact.
      blockMode = 'stopAndPrevent';
      sendFull(win, doc, surface, 'pointermove', 182, 200, 2, { pointerType: 'touch' });
      blockMode = 'none';
      const centerBeforeLift = cam.centerU;
      sendFull(win, doc, surface, 'pointerup', 40, 200, 1, { pointerType: 'touch', buttons: 0 });
      sendFull(win, doc, surface, 'pointerup', 182, 200, 2, { pointerType: 'touch', buttons: 0 });
      expect(cam.centerU).toBeCloseTo(centerBeforeLift, 6);

      // (d) Alternating contact moves after an unprevented stopped pinch move must preserve the stationary
      //     finger fixed point across continued pinch, avoid jumping on 2->1 release, and pan by 1 px.
      for (const followWithMove of [false, true]) {
        const subCam = createViewportCamera({
          mode: 'plan',
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv = makeEnv();
        const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
        let subStop = false;
        const subBlocker = (e: Event) => {
          if (subStop) {
            e.stopPropagation();
          }
        };
        subEnv.win.addEventListener('pointermove', subBlocker, { capture: true });
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          const initialMidWorld = subCam.unproject(70, 200, 0, { u: 0, v: 0, z: 0 });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
            pointerType: 'touch',
          });
          const anchorB = subCam.unproject(120, 200, 0, { u: 0, v: 0, z: 0 });
          subStop = true;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
            pointerType: 'touch',
          });
          subStop = false;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 35, 200, 1, {
            pointerType: 'touch',
          });
          expect(subCam.zoom, 'alternating-pinch-zoom-1').toBeCloseTo(32 * (105 / 60), 4);
          expect(
            subCam.project(initialMidWorld.u, initialMidWorld.v, 0, { x: 0, y: 0 }).x,
            'alternating-pinch-mid-1',
          ).toBeCloseTo(87.5, 4);
          expect(
            subCam.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
            'alternating-pinch-anchor-b-1',
          ).toBeCloseTo(140, 4);
          // Second move of finger 1 while finger 2 stays physically stationary at x=140.
          const refWorld = subCam.unproject(140, 200, 0, { u: 0, v: 0, z: 0 });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 15, 200, 1, {
            pointerType: 'touch',
          });
          expect(subCam.zoom, 'alternating-pinch-zoom-2').toBeCloseTo(32 * (125 / 60), 4);
          expect(
            subCam.project(refWorld.u, refWorld.v, 0, { x: 0, y: 0 }).x,
            'alternating-pinch-anchor-b-2',
          ).toBeCloseTo(140, 4);
          const beforeCenterU = subCam.centerU;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 15, 200, 1, {
            pointerType: 'touch',
            buttons: 0,
          });
          if (followWithMove) {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 141, 200, 2, {
              pointerType: 'touch',
            });
            expect(
              subCam.project(refWorld.u, refWorld.v, 0, { x: 0, y: 0 }).x,
              'alternating-pinch-1px-pan',
            ).toBeCloseTo(141, 4);
            const afterMoveCenterU = subCam.centerU;
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 141, 200, 2, {
              pointerType: 'touch',
              buttons: 0,
            });
            expect(subCam.centerU, 'alternating-pinch-up-after-move').toBeCloseTo(
              afterMoveCenterU,
              6,
            );
          } else {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 140, 200, 2, {
              pointerType: 'touch',
              buttons: 0,
            });
            expect(subCam.centerU, 'alternating-pinch-stationary-up').toBeCloseTo(beforeCenterU, 6);
            expect(
              subCam.project(refWorld.u, refWorld.v, 0, { x: 0, y: 0 }).x,
              'alternating-pinch-stationary-proj',
            ).toBeCloseTo(140, 4);
          }
        } finally {
          subEnv.win.removeEventListener('pointermove', subBlocker, { capture: true });
          subNav.dispose();
        }
      }

      // (e) Prevented and zero-delta moves on the other contact must drop any retained stopped PointerEvent.
      for (const mode of ['prevented', 'zeroDelta'] as const) {
        const subCam = createViewportCamera({
          mode: 'plan',
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv = makeEnv();
        const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
        let stoppedRef!: WeakRef<Event>;
        let stopNext = false;
        let preventNext = false;
        const listener = (e: Event) => {
          if (stopNext) {
            stopNext = false;
            stoppedRef = new WeakRef(e);
            e.stopPropagation();
          } else if (preventNext) {
            e.preventDefault();
          }
        };
        subEnv.win.addEventListener('pointermove', listener, { capture: true });
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
            pointerType: 'touch',
          });
          (() => {
            stopNext = true;
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
              pointerType: 'touch',
            });
          })();
          if (mode === 'prevented') {
            preventNext = true;
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 38, 200, 1, {
              pointerType: 'touch',
            });
            preventNext = false;
          } else {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 40, 200, 1, {
              pointerType: 'touch',
            });
          }
          for (let i = 0; i < 4; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            runGc();
          }
          expect(stoppedRef.deref(), `stopped-pinch-event-gc-${mode}`).toBeUndefined();
        } finally {
          subEnv.win.removeEventListener('pointermove', listener, { capture: true });
          subNav.dispose();
        }
      }

      // (f) A prevented (delivered or stopped) move on the same contact or the other contact after an
      //     unprevented stopped pinch move must preserve the prior unprevented travel without zoom jumps.
      for (const preventMode of ['preventOnly', 'stopAndPrevent'] as const) {
        // Same-contact prevented move (pressure-only or 1 px) after unprevented stopped move.
        const subCam = createViewportCamera({
          mode: 'plan',
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv = makeEnv();
        const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
        let mode: 'none' | 'stopOnly' | 'preventOnly' | 'stopAndPrevent' = 'none';
        const handler = (e: Event) => {
          if (mode === 'stopOnly') {
            e.stopPropagation();
          } else if (mode === 'preventOnly') {
            e.preventDefault();
          } else if (mode === 'stopAndPrevent') {
            e.preventDefault();
            e.stopPropagation();
          }
        };
        subEnv.win.addEventListener('pointermove', handler, { capture: true });
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          const initialMidWorld = subCam.unproject(70, 200, 0, { u: 0, v: 0, z: 0 });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
            pointerType: 'touch',
          });
          const anchorB = subCam.unproject(120, 200, 0, { u: 0, v: 0, z: 0 });
          mode = 'stopOnly';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
            pointerType: 'touch',
          });
          mode = preventMode;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
            pointerType: 'touch',
          });
          mode = 'none';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 35, 200, 1, {
            pointerType: 'touch',
          });
          expect(subCam.zoom, `same-contact-prevent-zoom-${preventMode}`).toBeCloseTo(56, 4);
          expect(
            subCam.project(initialMidWorld.u, initialMidWorld.v, 0, { x: 0, y: 0 }).x,
            `same-contact-prevent-mid-${preventMode}`,
          ).toBeCloseTo(87.5, 4);
          expect(
            subCam.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
            `same-contact-prevent-anchor-b-${preventMode}`,
          ).toBeCloseTo(140, 4);
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 15, 200, 1, {
            pointerType: 'touch',
          });
          expect(
            subCam.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
            `same-contact-prevent-anchor-b-2-${preventMode}`,
          ).toBeCloseTo(140, 4);
        } finally {
          subEnv.win.removeEventListener('pointermove', handler, { capture: true });
          subNav.dispose();
        }
      }
      for (const preventMode of ['preventOnly', 'stopAndPrevent'] as const) {
        for (const nextFinger of ['A', 'B'] as const) {
          // Other-contact large prevented move after unprevented stopped move must not mix timestamps.
          const subCam = createViewportCamera({
            mode: 'plan',
            centerU: 0,
            centerV: 0,
            widthCss: 600,
            heightCss: 600,
            zoom: 32,
          });
          const subEnv = makeEnv();
          const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
          let mode: 'none' | 'stopOnly' | 'preventOnly' | 'stopAndPrevent' = 'none';
          const handler = (e: Event) => {
            if (mode === 'stopOnly') {
              e.stopPropagation();
            } else if (mode === 'preventOnly') {
              e.preventDefault();
            } else if (mode === 'stopAndPrevent') {
              e.preventDefault();
              e.stopPropagation();
            }
          };
          subEnv.win.addEventListener('pointermove', handler, { capture: true });
          try {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
              pointerType: 'touch',
            });
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
              pointerType: 'touch',
            });
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
              pointerType: 'touch',
            });
            mode = 'stopOnly';
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 160, 200, 2, {
              pointerType: 'touch',
            });
            mode = preventMode;
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 119, 200, 1, {
              pointerType: 'touch',
            });
            mode = 'none';
            if (nextFinger === 'A') {
              sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 118, 200, 1, {
                pointerType: 'touch',
              });
              expect(
                subCam.zoom,
                `other-contact-prevent-zoom-${preventMode}-${nextFinger}`,
              ).toBeCloseTo(64 * (42 / 41), 4);
            } else {
              sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 170, 200, 2, {
                pointerType: 'touch',
              });
              expect(
                subCam.zoom,
                `other-contact-prevent-zoom-${preventMode}-${nextFinger}`,
              ).toBeCloseTo(64 * (51 / 41), 4);
            }
          } finally {
            subEnv.win.removeEventListener('pointermove', handler, { capture: true });
            subNav.dispose();
          }
        }
      }
      // (g) Multiple stopped moves surrounding a stopped+prevented move on the other contact must
      //     keep exact causal arrival order in both finger directions, and reentrant dispose/throw
      //     during settlePendingMove must never throw TypeError or leak listeners/capture.
      {
        // Direction 1: B->160 stop -> A->119 stop+prevent -> B->165 stop -> B->170 delivered.
        const subCam = createViewportCamera({
          mode: 'plan',
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv = makeEnv();
        const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
        let mode: 'none' | 'stopOnly' | 'stopAndPrevent' = 'none';
        const handler = (e: Event) => {
          if (mode === 'stopOnly') {
            e.stopPropagation();
          } else if (mode === 'stopAndPrevent') {
            e.preventDefault();
            e.stopPropagation();
          }
        };
        subEnv.win.addEventListener('pointermove', handler, { capture: true });
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
            pointerType: 'touch',
          });
          mode = 'stopOnly';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 160, 200, 2, {
            pointerType: 'touch',
          });
          mode = 'stopAndPrevent';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 119, 200, 1, {
            pointerType: 'touch',
          });
          mode = 'stopOnly';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 165, 200, 2, {
            pointerType: 'touch',
          });
          mode = 'none';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 170, 200, 2, {
            pointerType: 'touch',
          });
          expect(subCam.zoom, 'chained-stopped-pinch-B-zoom').toBeCloseTo(64 * (51 / 41), 4);
        } finally {
          subEnv.win.removeEventListener('pointermove', handler, { capture: true });
          subNav.dispose();
        }
      }
      {
        // Direction 2: A->100 stop -> B->180 stop+prevent -> A->90 stop -> A->80 delivered.
        const subCam = createViewportCamera({
          mode: 'plan',
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv = makeEnv();
        const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
        let mode: 'none' | 'stopOnly' | 'stopAndPrevent' = 'none';
        const handler = (e: Event) => {
          if (mode === 'stopOnly') {
            e.stopPropagation();
          } else if (mode === 'stopAndPrevent') {
            e.preventDefault();
            e.stopPropagation();
          }
        };
        subEnv.win.addEventListener('pointermove', handler, { capture: true });
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
            pointerType: 'touch',
          });
          mode = 'stopOnly';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 100, 200, 1, {
            pointerType: 'touch',
          });
          mode = 'stopAndPrevent';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 180, 200, 2, {
            pointerType: 'touch',
          });
          mode = 'stopOnly';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 90, 200, 1, {
            pointerType: 'touch',
          });
          mode = 'none';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 80, 200, 1, {
            pointerType: 'touch',
          });
          expect(subCam.zoom, 'chained-stopped-pinch-A-zoom').toBeCloseTo(40 / 3, 4);
        } finally {
          subEnv.win.removeEventListener('pointermove', handler, { capture: true });
          subNav.dispose();
        }
      }
      for (const trigger of ['up-dispose', 'up-throw', 'down3-dispose', 'down3-throw'] as const) {
        let onInv: (() => void) | undefined;
        const subCam = createViewportCamera({
          mode: 'plan',
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
          invalidate() {
            onInv?.();
          },
        });
        const subEnv = makeEnv();
        const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
        let stopNext = false;
        const stopper = (e: Event) => {
          if (stopNext) {
            e.stopPropagation();
          }
        };
        subEnv.win.addEventListener('pointermove', stopper, { capture: true });
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
          const anchorB = subCam.unproject(100, 200, 0, { u: 0, v: 0, z: 0 });
          stopNext = true;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
            pointerType: 'touch',
          });
          stopNext = false;
          let fired = false;
          onInv = () => {
            if (!fired) {
              fired = true;
              if (trigger.endsWith('dispose')) {
                subNav.dispose();
              } else {
                throw new Error('invalidate-boom');
              }
            }
          };
          if (trigger === 'up-dispose') {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 40, 200, 1, {
              pointerType: 'touch',
              buttons: 0,
            });
          } else if (trigger === 'up-throw') {
            expect(() =>
              sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 40, 200, 1, {
                pointerType: 'touch',
                buttons: 0,
              }),
            ).toThrow('invalidate-boom');
            expect(subEnv.surface.hasPointerCapture(1), 'up-throw-released-capture').toBe(false);
            expect(subCam.zoom, 'up-throw-zoom').toBeCloseTo(160 / 3, 4);
            expect(
              subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
              'up-throw-anchorA',
            ).toBeCloseTo(40, 4);
            expect(
              subCam.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
              'up-throw-anchorB',
            ).toBeCloseTo(140, 4);
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 141, 200, 2, {
              pointerType: 'touch',
            });
            expect(
              subCam.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
              'up-throw-next-pan',
            ).toBeCloseTo(141, 4);
          } else if (trigger === 'down3-dispose') {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 200, 200, 3, {
              pointerType: 'touch',
              isTrusted: true,
            });
            expect(subEnv.surface.hasPointerCapture(3), 'down3-dispose-no-capture').toBe(false);
          } else {
            expect(() =>
              sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 200, 200, 3, {
                pointerType: 'touch',
                isTrusted: true,
              }),
            ).toThrow('invalidate-boom');
            expect(subEnv.surface.hasPointerCapture(3), 'down3-throw-no-capture').toBe(false);
          }
          expect(fired, `settle-reentry-fired-${trigger}`).toBe(true);
        } finally {
          onInv = undefined;
          subEnv.win.removeEventListener('pointermove', stopper, { capture: true });
          subNav.dispose();
        }
      }
      win.removeEventListener('pointermove', blocker, { capture: true });
    } finally {
      nav.dispose();
    }
  }

  // (2) A host-stopped pointermove that crossed the 4 px drag threshold must still pan on an off-surface pointerup.
  for (const preventStopped of [false, true]) {
    const { win, doc, surface } = makeEnv();
    win.styleScale = '4 4';
    surface.offsetWidth = 80;
    surface.offsetHeight = 80;
    surface.rect = {
      left: 30,
      top: 30,
      right: 350,
      bottom: 350,
      width: 320,
      height: 320,
    } as DOMRect;
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 80,
      heightCss: 80,
      zoom: 1,
    });
    const nav = attachViewportNavigation(surface as unknown as HTMLElement, cam);
    try {
      const stopper = (e: Event) => {
        if (preventStopped) {
          e.preventDefault();
        }
        e.stopPropagation();
      };
      win.addEventListener('pointermove', stopper, { capture: true });
      sendFull(win, doc, surface, 'pointerdown', 318, 100, 1);
      sendFull(win, doc, surface, 'pointermove', 338, 100, 1);
      sendFull(win, doc, surface, 'pointerup', 358, 100, 1, { buttons: 0 });
      const expectedCss = preventStopped ? 5 : 10;
      expect(cam.centerU, `stopped-move-offsurface-up-${preventStopped}`).toBeCloseTo(
        -expectedCss,
        4,
      );
      win.removeEventListener('pointermove', stopper, { capture: true });
    } finally {
      nav.dispose();
    }
  }

  function makeHarness(
    env: ReturnType<typeof makeEnv>,
    sceneRef: () => ReturnType<typeof prepareScene>,
    cam: ReturnType<typeof createViewportCamera>,
    interaction?: Parameters<typeof createInteractionControllerWithLifetime>[0]['interaction'],
    canPick: () => boolean = () => true,
  ) {
    const initial = sceneRef();
    const { controller: ctrl, presentation } = createInteractionControllerWithLifetime(
      {
        interaction,
        snapshot: initial.snapshot,
        validatedTargets: initial.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapter.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: sceneRef,
      ready: () => true,
      active: () => adapter.placement.active,
      begin: (id) => adapter.placement.begin(id),
      cancel: () => adapter.placement.cancel(),
      publish(_b, draft, accepted) {
        const preparedMove = sceneRef().prepareMove(draft);
        draft.commit();
        preparedMove.commit({ installSceneChunk() {}, setChunk() {} });
        adapter.commitMove(accepted);
      },
    });
    const adapter: ReturnType<typeof attachRuntimeInput> = attachRuntimeInput(
      env.surface as unknown as HTMLElement,
      cam,
      {
        canvas: env.canvas as unknown as HTMLCanvasElement,
        controller: ctrl,
        placement: {
          scene: sceneRef,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: env.surface.rect.width, height: env.surface.rect.height }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt(x, y, factor) {
          cam.zoomAt(x, y, factor);
        },
        view: () => cam,
        presentedView: () => cam,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(sceneRef(), cam, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    runtime.install();
    const slotCenter = (id: string) => {
      const s = sceneRef().placement!;
      const w = s.world(s.slotFor(id)!);
      return cam.project(w.u, w.v, 0, { x: 0, y: 0 });
    };
    return { ctrl, presentation, runtime, adapter, slotCenter };
  }

  const noopRenderer = { setChunk() {}, setOverlay() {} };

  // (3) Stopped direct & coalesced drag-threshold crossing on an editable node must transition to drag on next allowed move.
  for (const coalesced of [false, true]) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'drag-stop', {
      placement: { baseKey: 'drag-stop', canMove: () => true, canSwap: () => true },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      let stopMove = false;
      const stopper = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      win.addEventListener('pointermove', stopper, { capture: true });
      sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 1);
      stopMove = true;
      if (coalesced) {
        sendFull(win, doc, surface, 'pointermove', p0.x + 2, p0.y, 1, {
          coalesced: [
            { clientX: p0.x + 10, clientY: p0.y },
            { clientX: p0.x + 2, clientY: p0.y },
          ],
        });
      } else {
        sendFull(win, doc, surface, 'pointermove', p0.x + 10, p0.y, 1);
      }
      stopMove = false;
      // Next allowed move stays within 4 px of start — drag must already be active (cost 10 overlay, not undefined).
      sendFull(win, doc, surface, 'pointermove', p0.x + 2, p0.y, 1);
      const midOverlay = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      expect(midOverlay?.cost, `stopped-drag-active-${coalesced}`).toBe(10);
      sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1);
      const swapOverlay = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      adapter.placement.flush();
      expect(swapOverlay?.cost, `stopped-drag-swap-cost-${coalesced}`).toBe(16);
      sendFull(win, doc, surface, 'pointerup', p1.x, p1.y, 1, { buttons: 0 });
      expect(runtime.editor!.revision, `stopped-drag-committed-${coalesced}`).toBe(1);
      win.removeEventListener('pointermove', stopper, { capture: true });
    } finally {
      adapter.dispose();
    }
  }

  // (4) Stopped pointerleave on surface (light DOM and closed ShadowRoot) must clear hover and revoke shown swap,
  //     while an identical sequence without surface leave commits the swap (positive control).
  for (const closedShadow of [false, true]) {
    for (const emitSurfaceLeave of [false, true]) {
      const env = makeEnv();
      const { win, doc, surface, canvas } = env;
      let shadow: MockShadowRoot | undefined;
      if (closedShadow) {
        const hostEl = new MockEl();
        hostEl.ownerDocument = doc;
        shadow = new MockShadowRoot(hostEl);
        shadow.hitTarget = canvas;
        surface.rootOverride = shadow;
        canvas.rootOverride = shadow;
      }
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, 'leave-stop', {
        placement: { baseKey: 'leave-stop', canMove: () => true, canSwap: () => true },
      });
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const { ctrl, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
      try {
        const p1 = slotCenter('n1');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0, root: shadow });
        const shown = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        expect(shown?.cost).toBe(16);
        const stopLeave = (e: Event) => e.stopPropagation();
        (shadow ?? win).addEventListener('pointerleave', stopLeave, { capture: true });
        // Child pointerleave must be ignored.
        sendFull(win, doc, surface, 'pointerleave', p1.x, p1.y, 1, {
          buttons: 0,
          target: canvas,
          root: shadow,
        });
        expect(ctrl.hoveredId, `child-leave-ignored-${closedShadow}-${emitSurfaceLeave}`).toBe(
          'n1',
        );
        if (emitSurfaceLeave) {
          // Stopped surface pointerleave must clear hover and revoke shown swap.
          sendFull(win, doc, surface, 'pointerleave', p1.x, p1.y, 1, {
            buttons: 0,
            target: surface,
            root: shadow,
          });
          expect(ctrl.hoveredId, `stopped-leave-clears-hover-${closedShadow}`).toBeNull();
        }
        sendFull(win, doc, surface, 'pointerdown', p1.x, p1.y, 1, { root: shadow });
        sendFull(win, doc, surface, 'pointerup', p1.x, p1.y, 1, { buttons: 0, root: shadow });
        expect(
          runtime.editor!.revision,
          `stopped-leave-result-${closedShadow}-${emitSurfaceLeave}`,
        ).toBe(emitSurfaceLeave ? 0 : 1);
        (shadow ?? win).removeEventListener('pointerleave', stopLeave, { capture: true });
      } finally {
        adapter.dispose();
      }
    }
  }

  // (5) Throwing onPreview(null) or releasePointerCapture() on changed target must settle hover to new node
  //     for both drag (release/end) and choice (checkRelease); programmatic setHover, reentrant swap,
  //     reentrant scene replacement, document-capture cancel+swap/setScene, and late preventDefault() inside
  //     final canSwap must keep hover coordinates consistent.
  for (const gestureKind of ['drag', 'choice'] as const) {
    for (const throwMode of [
      'onPreview',
      'releaseCapture',
      'programmaticHover',
      'reentrantSwap',
      'reentrantSetScene',
      'captureCancelSwap',
      'captureCancelSetScene',
      'capturePreventCancelSwap',
      'capturePreventCancelSwapSetHover',
      'capturePreventCancelBegin',
      'captureCancelUnpreventedBegin',
      'earlyPreventHoverBegin',
      'earlyPreventHoverSwap',
      'releaseCaptureNotFoundBegin',
      'releaseCaptureNotFoundHoverBegin',
      'checkReleasePreventSwap',
      'onChangePreventThrow',
      'onChangePreventBeginThrow',
      'latePreventHover',
      'latePreventBegin',
      'latePreventThrow',
    ] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      let previewNullAction:
        | 'none'
        | 'throw'
        | 'setHover'
        | 'setHoverAndBegin'
        | 'beginOnly'
        | 'beginN3'
        | 'preventAndSwapN1N3'
        | 'swap'
        | 'swapN1N3'
        | 'swapN1N3AndSetHover'
        | 'setScene' = 'none';
      let currentUpEvent: Event | null = null;
      let preventOnCanSwap = false;
      let onChangeAction: 'none' | 'preventThrow' | 'preventBeginThrow' = 'none';
      const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
      let activeScene = prepareScene(
        packScene(graph),
        world,
        `throw-hover-${gestureKind}-${throwMode}`,
        {
          placement: {
            baseKey: `throw-hover-${gestureKind}-${throwMode}`,
            canMove: () => true,
            canSwap() {
              if (preventOnCanSwap && currentUpEvent) {
                preventOnCanSwap = false;
                currentUpEvent.preventDefault();
              }
              return true;
            },
            onChange() {
              if (onChangeAction !== 'none' && currentUpEvent) {
                const act = onChangeAction;
                onChangeAction = 'none';
                currentUpEvent.preventDefault();
                if (act === 'preventBeginThrow') {
                  expect(harnessBox.current?.runtime.editor?.begin('n2')).toEqual({ ok: true });
                }
                throw new Error('onchange-boom');
              }
            },
            onPreview(p) {
              if (p === null && previewNullAction !== 'none') {
                const mode = previewNullAction;
                previewNullAction = 'none';
                if (mode === 'throw') {
                  throw new Error('preview-null-boom');
                }
                if (mode === 'setHover') {
                  harnessBox.current?.ctrl.setHover('n0', 'programmatic');
                } else if (mode === 'setHoverAndBegin') {
                  harnessBox.current?.ctrl.setHover('n0', 'programmatic');
                  expect(harnessBox.current?.runtime.editor?.begin('n2')).toEqual({ ok: true });
                } else if (mode === 'beginOnly') {
                  expect(harnessBox.current?.runtime.editor?.begin('n2')).toEqual({ ok: true });
                } else if (mode === 'beginN3') {
                  expect(harnessBox.current?.runtime.editor?.begin('n3')).toEqual({ ok: true });
                } else if (mode === 'preventAndSwapN1N3') {
                  currentUpEvent?.preventDefault();
                  const res = harnessBox.current?.runtime.editor?.swap('n1', 'n3', 0);
                  expect(res?.ok).toBe(true);
                } else if (mode === 'swap') {
                  const res = harnessBox.current?.runtime.editor?.swap('n2', 'n3', 0);
                  expect(res?.ok).toBe(true);
                  expect(res?.ok ? res.transaction.revision : -1).toBe(1);
                } else if (mode === 'swapN1N3' || mode === 'swapN1N3AndSetHover') {
                  const res = harnessBox.current?.runtime.editor?.swap('n1', 'n3', 0);
                  expect(res?.ok).toBe(true);
                  expect(res?.ok ? res.transaction.revision : -1).toBe(1);
                  if (mode === 'swapN1N3AndSetHover') {
                    harnessBox.current?.ctrl.setHover('n0', 'programmatic');
                  }
                } else if (mode === 'setScene') {
                  const replacement = prepareScene(
                    packScene(graph),
                    world,
                    `throw-hover-next-${gestureKind}`,
                    {
                      placement: {
                        baseKey: `throw-hover-next-${gestureKind}`,
                        canMove: () => true,
                        canSwap: () => true,
                      },
                    },
                  );
                  const draft = replacement.placement!.swap('n2', 'n3', 0);
                  if (typeof draft === 'string') {
                    throw new Error('unexpected swap refusal');
                  }
                  const prep = replacement.prepareMove(draft);
                  draft.commit();
                  prep.commit({ installSceneChunk() {}, setChunk() {} });
                  activeScene = replacement;
                  const pending: Array<() => void> = [];
                  harnessBox.current?.adapter.detach(true, pending);
                  harnessBox.current?.adapter.reset(false);
                  for (const fn of pending) {
                    fn();
                  }
                }
              }
            },
          },
        },
      );
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harness = makeHarness(env, () => activeScene, cam);
      const { ctrl, runtime, adapter, slotCenter } = harness;
      harnessBox.current = harness;
      const captureCancelListener = (e: Event) => {
        if (
          throwMode === 'captureCancelSwap' ||
          throwMode === 'captureCancelSetScene' ||
          throwMode === 'captureCancelUnpreventedBegin'
        ) {
          runtime.editor!.cancel();
        } else if (
          throwMode === 'capturePreventCancelSwap' ||
          throwMode === 'capturePreventCancelSwapSetHover' ||
          throwMode === 'capturePreventCancelBegin'
        ) {
          e.preventDefault();
          runtime.editor!.cancel();
        } else if (
          throwMode === 'earlyPreventHoverBegin' ||
          throwMode === 'earlyPreventHoverSwap' ||
          throwMode === 'releaseCaptureNotFoundHoverBegin'
        ) {
          e.preventDefault();
          ctrl.setHover('n0', 'programmatic');
        } else if (throwMode === 'releaseCaptureNotFoundBegin') {
          e.preventDefault();
        } else if (
          throwMode === 'latePreventHover' ||
          throwMode === 'latePreventBegin' ||
          throwMode === 'latePreventThrow' ||
          throwMode === 'checkReleasePreventSwap' ||
          throwMode === 'onChangePreventThrow' ||
          throwMode === 'onChangePreventBeginThrow'
        ) {
          currentUpEvent = e;
        }
      };
      doc.addEventListener('pointerup', captureCancelListener, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p1 = slotCenter('n1');
        const p1Near = { x: p1.x + 2, y: p1.y };
        const p2 = slotCenter('n2');
        const p2Mid = { x: p2.x + 10, y: p2.y + 10 };
        if (gestureKind === 'drag') {
          sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 1);
          sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1);
        } else {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0 });
        }
        const preHover = adapter.prepareHover(cam, 'full', true);
        if (preHover) {
          ctrl.applyHoverHit(preHover);
        }
        adapter.commitHover();
        const shown = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        expect(shown?.cost).toBe(16);
        expect(ctrl.hoveredId).toBe('n1');
        if (gestureKind === 'choice') {
          sendFull(win, doc, surface, 'pointerdown', p1.x, p1.y, 1);
        }
        if (throwMode === 'onPreview') {
          previewNullAction = 'throw';
        } else if (throwMode === 'programmaticHover') {
          previewNullAction = 'setHover';
        } else if (throwMode === 'reentrantSwap' || throwMode === 'captureCancelSwap') {
          previewNullAction = 'swap';
        } else if (throwMode === 'capturePreventCancelSwap') {
          previewNullAction = 'swapN1N3';
        } else if (throwMode === 'capturePreventCancelSwapSetHover') {
          previewNullAction = 'swapN1N3AndSetHover';
        } else if (
          throwMode === 'capturePreventCancelBegin' ||
          throwMode === 'earlyPreventHoverBegin'
        ) {
          previewNullAction = 'beginOnly';
        } else if (throwMode === 'captureCancelUnpreventedBegin') {
          previewNullAction = 'beginN3';
        } else if (
          throwMode === 'releaseCaptureNotFoundBegin' ||
          throwMode === 'releaseCaptureNotFoundHoverBegin'
        ) {
          previewNullAction = 'beginOnly';
          surface.onReleaseCapture = () => {
            surface.onReleaseCapture = undefined;
            throw new DOMException('not found', 'NotFoundError');
          };
        } else if (throwMode === 'checkReleasePreventSwap') {
          previewNullAction = 'preventAndSwapN1N3';
        } else if (throwMode === 'onChangePreventThrow') {
          onChangeAction = 'preventThrow';
        } else if (throwMode === 'onChangePreventBeginThrow') {
          onChangeAction = 'preventBeginThrow';
        } else if (throwMode === 'earlyPreventHoverSwap') {
          previewNullAction = 'swapN1N3';
        } else if (throwMode === 'reentrantSetScene' || throwMode === 'captureCancelSetScene') {
          previewNullAction = 'setScene';
        } else if (throwMode === 'latePreventHover') {
          preventOnCanSwap = true;
          previewNullAction = 'setHover';
        } else if (throwMode === 'latePreventBegin') {
          preventOnCanSwap = true;
          previewNullAction = 'setHoverAndBegin';
        } else if (throwMode === 'latePreventThrow') {
          preventOnCanSwap = true;
          previewNullAction = 'throw';
        } else {
          surface.onReleaseCapture = () => {
            surface.onReleaseCapture = undefined;
            throw new Error('release-capture-boom');
          };
        }
        if (throwMode === 'programmaticHover') {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          expect(ctrl.hoveredId, `programmatic-hover-preserved-${gestureKind}`).toBe('n0');
          // A 1 px camera shift without new pointer movement must repick at the release coordinates (n2), not stale n1.
          cam.panBy(1, 0);
          const shiftedHit = adapter.prepareHover(cam, 'full', false);
          expect(shiftedHit, `programmatic-hover-shifted-hit-${gestureKind}`).toBeDefined();
          if (shiftedHit) {
            ctrl.applyHoverHit(shiftedHit);
          }
          adapter.commitHover();
          expect(ctrl.hoveredId, `programmatic-hover-settled-n2-${gestureKind}`).toBe('n2');
        } else if (
          throwMode === 'reentrantSwap' ||
          throwMode === 'reentrantSetScene' ||
          throwMode === 'captureCancelSwap' ||
          throwMode === 'captureCancelSetScene'
        ) {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          // Next rendered frame flushes hover at the release coordinates (now occupied by n3), not stale n1.
          adapter.flush(true);
          expect(ctrl.hoveredId, `${throwMode}-hover-settled-n3-${gestureKind}`).toBe('n3');
        } else if (throwMode === 'capturePreventCancelSwap') {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          adapter.flush(true);
          expect(ctrl.hoveredId, `capture-prevent-cancel-swap-cleared-${gestureKind}`).toBeNull();
        } else if (throwMode === 'capturePreventCancelSwapSetHover') {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          adapter.flush(true);
          expect(ctrl.hoveredId, `capture-prevent-cancel-swap-kept-n0-${gestureKind}`).toBe('n0');
        } else if (throwMode === 'capturePreventCancelBegin') {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          const nextOverlay = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
          adapter.placement.commit();
          adapter.placement.flush();
          expect(nextOverlay?.cost, `capture-prevent-begin-cost-${gestureKind}`).toBe(4);
          expect(ctrl.hoveredId, `capture-prevent-begin-hover-cleared-${gestureKind}`).toBeNull();
          expect(runtime.editor!.cancel()).toBe(true);
          cam.panBy(2, 0);
          adapter.flush(true);
          expect(
            ctrl.hoveredId,
            `capture-prevent-begin-hover-stays-null-${gestureKind}`,
          ).toBeNull();
        } else if (throwMode === 'captureCancelUnpreventedBegin') {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          const nextOverlay = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
          adapter.placement.commit();
          adapter.placement.flush();
          expect(nextOverlay?.cost, `capture-unprevented-begin-cost-${gestureKind}`).toBe(4);
          expect(ctrl.hoveredId, `capture-unprevented-begin-hover-n2-${gestureKind}`).toBe('n2');
          expect(runtime.editor!.cancel()).toBe(true);
          cam.panBy(0, 1);
          const afterHit = adapter.prepareHover(cam, 'full', false);
          if (afterHit !== undefined) {
            if (afterHit) {
              ctrl.applyHoverHit(afterHit);
            } else {
              ctrl.setHover(null, 'pointer');
            }
          }
          adapter.commitHover();
          expect(ctrl.hoveredId, `capture-unprevented-begin-stays-n2-${gestureKind}`).toBe('n2');
        } else if (
          throwMode === 'releaseCaptureNotFoundBegin' ||
          throwMode === 'releaseCaptureNotFoundHoverBegin'
        ) {
          expect(() =>
            sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 }),
          ).toThrow('not found');
          const expectedHover = throwMode === 'releaseCaptureNotFoundHoverBegin' ? 'n0' : null;
          expect(adapter.placement.active, `${throwMode}-active-${gestureKind}`).toBe(true);
          expect(ctrl.hoveredId, `${throwMode}-hover-${gestureKind}`).toBe(expectedHover);
          expect(runtime.editor!.cancel()).toBe(true);
          cam.panBy(-2, -2);
          expect(
            adapter.prepareHover(cam, 'full', false),
            `${throwMode}-no-resurrect-${gestureKind}`,
          ).toBeUndefined();
          adapter.flush(true);
          expect(ctrl.hoveredId, `${throwMode}-hover-after-pan-${gestureKind}`).toBe(expectedHover);
        } else if (throwMode === 'checkReleasePreventSwap') {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          expect(runtime.editor!.revision, `check-release-prevent-swap-rev-${gestureKind}`).toBe(1);
          adapter.flush(true);
          expect(
            ctrl.hoveredId,
            `check-release-prevent-swap-hover-cleared-${gestureKind}`,
          ).toBeNull();
          cam.panBy(2, 0);
          adapter.flush(true);
          expect(
            ctrl.hoveredId,
            `check-release-prevent-swap-hover-stays-null-${gestureKind}`,
          ).toBeNull();
        } else if (
          throwMode === 'onChangePreventThrow' ||
          throwMode === 'onChangePreventBeginThrow'
        ) {
          expect(() =>
            sendFull(win, doc, surface, 'pointerup', p1Near.x, p1Near.y, 1, { buttons: 0 }),
          ).toThrow('onchange-boom');
          expect(runtime.editor!.revision, `${throwMode}-rev-${gestureKind}`).toBe(1);
          expect(adapter.placement.active, `${throwMode}-active-${gestureKind}`).toBe(
            throwMode === 'onChangePreventBeginThrow',
          );
          expect(ctrl.hoveredId, `${throwMode}-hover-cleared-${gestureKind}`).toBeNull();
          if (throwMode === 'onChangePreventBeginThrow') {
            expect(runtime.editor!.cancel()).toBe(true);
          }
          cam.panBy(2, 0);
          adapter.flush(true);
          expect(ctrl.hoveredId, `${throwMode}-hover-stays-null-${gestureKind}`).toBeNull();
        } else if (
          throwMode === 'earlyPreventHoverBegin' ||
          throwMode === 'earlyPreventHoverSwap'
        ) {
          sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
          expect(ctrl.hoveredId, `${throwMode}-kept-n0-${gestureKind}`).toBe('n0');
          if (throwMode === 'earlyPreventHoverBegin') {
            expect(adapter.placement.active, `${throwMode}-begin-active-${gestureKind}`).toBe(true);
            expect(runtime.editor!.cancel()).toBe(true);
          }
          cam.panBy(2, 0);
          expect(
            adapter.prepareHover(cam, 'full', false),
            `${throwMode}-no-resurrect-${gestureKind}`,
          ).toBeUndefined();
          adapter.flush(true);
          expect(ctrl.hoveredId, `${throwMode}-stays-n0-${gestureKind}`).toBe('n0');
        } else if (throwMode === 'latePreventHover' || throwMode === 'latePreventBegin') {
          sendFull(win, doc, surface, 'pointerup', p1Near.x, p1Near.y, 1, { buttons: 0 });
          expect(preventOnCanSwap, `${throwMode}-canswap-ran-${gestureKind}`).toBe(false);
          expect(ctrl.hoveredId, `${throwMode}-preserved-${gestureKind}`).toBe('n0');
          if (throwMode === 'latePreventBegin') {
            expect(adapter.placement.active, `late-prevent-new-begin-active-${gestureKind}`).toBe(
              true,
            );
            expect(runtime.editor!.cancel()).toBe(true);
          }
          // Panning must NOT resurrect the prevented release coordinates onto n1.
          cam.panBy(2, 0);
          adapter.flush(true);
          expect(ctrl.hoveredId, `${throwMode}-not-resurrected-${gestureKind}`).toBe('n0');
        } else if (throwMode === 'latePreventThrow') {
          expect(() =>
            sendFull(win, doc, surface, 'pointerup', p1Near.x, p1Near.y, 1, { buttons: 0 }),
          ).toThrow('preview-null-boom');
          expect(preventOnCanSwap, `late-prevent-throw-canswap-ran-${gestureKind}`).toBe(false);
          // Prevented release must clear hover to null rather than keeping n1.
          adapter.flush(true);
          expect(ctrl.hoveredId, `late-prevent-throw-cleared-${gestureKind}`).toBeNull();
          expect(adapter.hoverPending, `late-prevent-throw-not-pending-${gestureKind}`).toBe(false);
        } else {
          expect(() =>
            sendFull(win, doc, surface, 'pointerup', p2Mid.x, p2Mid.y, 1, { buttons: 0 }),
          ).toThrow(throwMode === 'onPreview' ? 'preview-null-boom' : 'release-capture-boom');
          // Next hover frame must settle hover to n2 rather than staying stuck on n1.
          const hoverHit = adapter.prepareHover(cam, 'full', true);
          expect(hoverHit).not.toBeNull();
          expect(hoverHit).toBeDefined();
          ctrl.applyHoverHit(hoverHit!);
          adapter.commitHover();
          expect(ctrl.hoveredId, `throw-hover-settled-${gestureKind}-${throwMode}`).toBe('n2');
        }
      } finally {
        doc.removeEventListener('pointerup', captureCancelListener, { capture: true });
        adapter.dispose();
      }
    }
  }

  // (6) Failing setPointerCapture that triggers adapter replacement inside onPreview(null) must not release the new adapter's capture.
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    let onPreviewNullHook: (() => void) | undefined;
    const makePair = (key: string) => {
      const scene = prepareScene(packScene(graph), world, key, {
        placement: {
          baseKey: key,
          canMove: () => true,
          canSwap: () => true,
          onPreview(p) {
            if (p === null) {
              const hook = onPreviewNullHook;
              onPreviewNullHook = undefined;
              hook?.();
            }
          },
        },
      });
      return makeHarness(env, () => scene, cam);
    };
    const firstPair = makePair('handoff-1');
    let secondPair: ReturnType<typeof makePair> | undefined;
    try {
      const p1 = firstPair.slotCenter('n1');
      expect(firstPair.runtime.editor!.begin('n0')).toEqual({ ok: true });
      sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 77, { buttons: 0 });
      firstPair.adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      firstPair.adapter.placement.commit();
      firstPair.adapter.placement.flush();
      onPreviewNullHook = () => {
        firstPair.adapter.dispose();
        secondPair = makePair('handoff-2');
        sendFull(win, doc, surface, 'pointerdown', p1.x, p1.y, 77);
      };
      surface.onSetCapture = () => {
        surface.onSetCapture = undefined;
        throw new Error('capture-after-acquire');
      };
      expect(() => sendFull(win, doc, surface, 'pointerdown', p1.x, p1.y, 77)).toThrow(
        'capture-after-acquire',
      );
      expect(secondPair).toBeDefined();
      expect(secondPair!.adapter.placement.active).toBe(true);
      expect(surface.hasPointerCapture(77)).toBe(true);
    } finally {
      firstPair.adapter.dispose();
      secondPair?.adapter.dispose();
    }
  }

  // (7) Host-retained prevented/stopped pointer events (pointerdown, pointermove, pointerup, pointercancel)
  //     must not retain replaced scenes or removed activeElement controls.
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const makeScene = (key: string) =>
      prepareScene(
        packScene(
          layoutGraph(
            {
              containers: [{ id: 'root', parentId: null }],
              nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
              landmarks: [],
              edges: [],
            },
            { minFreeSlots: 1 },
          ),
        ),
        world,
        key,
        { placement: { baseKey: key, canMove: () => true, canSwap: () => true } },
      );
    let currentScene = makeScene('gc-scene-init');
    const { adapter, slotCenter } = makeHarness(env, () => currentScene, cam);
    const retainedEvents: PointerEvent[] = [];
    const oldSceneRefs: WeakRef<object>[] = [];
    const oldControlRefs: WeakRef<object>[] = [];
    let stopType: string | null = null;
    const stopAndLog = (e: Event) => {
      if (e.type === stopType) {
        if (stopType === 'pointerdown') {
          e.preventDefault();
        }
        e.stopPropagation();
        retainedEvents.push(e as PointerEvent);
      }
    };
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) {
      win.addEventListener(t, stopAndLog, { capture: true });
    }
    try {
      const types = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const;
      for (const [idx, kind] of types.entries()) {
        currentScene = makeScene(`gc-scene-${kind}`);
        adapter.reset();
        const p0 = slotCenter('n0');
        const p1 = slotCenter('n1');
        const pid = 10 + idx;
        if (kind === 'pointerdown') {
          (() => {
            const external = new MockEl();
            external.ownerDocument = doc;
            doc.activeElement = external;
            oldControlRefs.push(new WeakRef(external));
            stopType = 'pointerdown';
            sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, pid);
            stopType = null;
            doc.activeElement = null;
          })();
        } else {
          sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, pid);
          stopType = kind;
          sendFull(win, doc, surface, kind, p1.x, p1.y, pid, {
            buttons: kind === 'pointermove' ? 1 : 0,
          });
          stopType = null;
          sendFull(win, doc, surface, 'pointercancel', p1.x, p1.y, pid, { buttons: 0 });
        }
        oldSceneRefs.push(new WeakRef(currentScene));
      }
      currentScene = makeScene('gc-scene-final');
      adapter.reset();
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        runGc();
      }
      expect(retainedEvents).toHaveLength(4);
      for (const [idx, ref] of oldSceneRefs.entries()) {
        expect(ref.deref(), `replaced-scene-gc-${idx}`).toBeUndefined();
      }
      for (const [idx, ref] of oldControlRefs.entries()) {
        expect(ref.deref(), `removed-active-element-gc-${idx}`).toBeUndefined();
      }
    } finally {
      for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) {
        win.removeEventListener(t, stopAndLog, { capture: true });
      }
      adapter.dispose();
    }
  }

  // (8) Reparenting a mounted runtime surface (input + accessibility) out of a closed ShadowRoot
  //     must remove all shadow listeners and allow the detached ShadowRoot and host to GC before dispose().
  {
    const env = makeEnv();
    const { doc, surface } = env;
    const makeDomEl = () => {
      const attrs = new Map<string, string>();
      const el = {
        style: { cssText: '' },
        children: [] as unknown[],
        textContent: '',
        id: '',
        setAttribute(name: string, value: string) {
          attrs.set(name, value);
        },
        getAttribute(name: string) {
          return attrs.get(name) ?? null;
        },
        hasAttribute(name: string) {
          return attrs.has(name);
        },
        removeAttribute(name: string) {
          attrs.delete(name);
        },
        append(child: unknown) {
          el.children.push(child);
          return child;
        },
        appendChild(child: unknown) {
          el.children.push(child);
          return child;
        },
        remove() {},
      };
      return el;
    };
    const surfAttrs = new Map<string, string>();
    Object.assign(surface, {
      setAttribute(name: string, value: string) {
        surfAttrs.set(name, value);
      },
      getAttribute(name: string) {
        return surfAttrs.get(name) ?? null;
      },
      hasAttribute(name: string) {
        return surfAttrs.has(name);
      },
      removeAttribute(name: string) {
        surfAttrs.delete(name);
      },
      append() {},
    });
    Object.assign(doc, {
      createElement: makeDomEl,
      getElementById: () => null,
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const makeShadowScene = (key: string) =>
      prepareScene(
        packScene(
          layoutGraph(
            {
              containers: [{ id: 'root', parentId: null }],
              nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
              landmarks: [],
              edges: [],
            },
            { minFreeSlots: 1 },
          ),
        ),
        world,
        key,
        { placement: { baseKey: key, canMove: () => true, canSwap: () => true } },
      );
    // (8a) Reparenting out of a closed ShadowRoot WITHOUT blur, detach, setScene, or dispose
    //      (even after programmatic begin/cancel) must allow the detached ShadowRoot and host to GC.
    for (const withProgrammaticEdit of [false, true]) {
      const currentScene = makeShadowScene(`shadow-reparent-idle-${withProgrammaticEdit}`);
      let shadowRef!: WeakRef<object>;
      let hostRef!: WeakRef<object>;
      let adapter!: ReturnType<typeof makeHarness>['adapter'];
      let a11y!: ReturnType<typeof attachRuntimeAccessibility>;
      (() => {
        const hostEl = new MockEl();
        hostEl.ownerDocument = doc;
        const shadow = new MockShadowRoot(hostEl);
        shadow.hitTarget = env.canvas;
        surface.rootOverride = shadow;
        surface.parentNode = shadow as unknown as MockEl;
        shadowRef = new WeakRef(shadow);
        hostRef = new WeakRef(hostEl);
        const harness = makeHarness(env, () => currentScene, cam);
        adapter = harness.adapter;
        a11y = attachRuntimeAccessibility(
          surface as unknown as HTMLElement,
          { controller: harness.ctrl, camera: cam },
          createSurfaceKeys(() => true),
          undefined,
          undefined,
          undefined,
          () => harness.runtime.editor?.cancel() ?? false,
        );
        // Reparent surface back into document with NO blur, NO detach, NO setScene, NO refreshSize.
        surface.rootOverride = null;
        surface.parentNode = null;
        if (withProgrammaticEdit) {
          expect(harness.runtime.editor!.begin('n0')).toEqual({ ok: true });
          expect(harness.runtime.editor!.cancel()).toBe(true);
        }
      })();
      try {
        for (let i = 0; i < 4; i++) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          runGc();
        }
        expect(
          shadowRef.deref(),
          `reparented-shadow-idle-gc-${withProgrammaticEdit}`,
        ).toBeUndefined();
        expect(hostRef.deref(), `reparented-host-idle-gc-${withProgrammaticEdit}`).toBeUndefined();
      } finally {
        a11y.dispose();
        adapter.dispose();
      }
    }

    // (8b) When the old ShadowRoot stays referenced, detach + blur must explicitly remove all shadow listeners.
    {
      let currentScene = makeShadowScene('shadow-reparent-live');
      const hostEl = new MockEl();
      hostEl.ownerDocument = doc;
      const shadow = new MockShadowRoot(hostEl);
      shadow.hitTarget = env.canvas;
      surface.rootOverride = shadow;
      surface.parentNode = shadow as unknown as MockEl;
      const harness = makeHarness(env, () => currentScene, cam);
      const a11y = attachRuntimeAccessibility(
        surface as unknown as HTMLElement,
        { controller: harness.ctrl, camera: cam },
        createSurfaceKeys(() => true),
        undefined,
        undefined,
        undefined,
        () => harness.runtime.editor?.cancel() ?? false,
      );
      try {
        const countListeners = (t: Target) => {
          let total = 0;
          for (const set of (t as unknown as { map: Map<string, Set<unknown>> }).map.values()) {
            total += set.size;
          }
          return total;
        };
        expect(countListeners(shadow)).toBe(8);
        surface.rootOverride = null;
        surface.parentNode = null;
        currentScene = makeShadowScene('shadow-reparent-live-2');
        const pending: Array<() => void> = [];
        harness.adapter.detach(true, pending);
        for (const fn of pending) {
          fn();
        }
        surface.dispatch(new Event('blur'));
        expect(countListeners(shadow)).toBe(0);
      } finally {
        a11y.dispose();
        harness.adapter.dispose();
      }
    }
  }

  // (9) A prevented touch pointerup, pointercancel, or lostpointercapture must not clear independent mouse hover.
  for (const touchEnd of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `touch-prevent-hover-${touchEnd}`, {
      placement: {
        baseKey: `touch-prevent-hover-${touchEnd}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const preventTouchUp = (e: Event) => {
      if ((e as PointerEvent).pointerType === 'touch') {
        e.preventDefault();
      }
    };
    doc.addEventListener('pointerup', preventTouchUp, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0 });
      const hoverHit = adapter.prepareHover(cam, 'full', true);
      if (hoverHit) {
        ctrl.applyHoverHit(hoverHit);
      }
      adapter.commitHover();
      expect(ctrl.hoveredId).toBe('n1');
      sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 2, { pointerType: 'touch' });
      // A prevented sub-threshold touch pointermove + programmatic setHover must not clear mouse pointerKnown.
      const preventTouchMove = (e: Event) => {
        if ((e as PointerEvent).pointerType === 'touch') {
          e.preventDefault();
          ctrl.setHover('n1', 'programmatic');
        }
      };
      doc.addEventListener('pointermove', preventTouchMove, { capture: true });
      try {
        sendFull(win, doc, surface, 'pointermove', p0.x + 1, p0.y, 2, {
          pointerType: 'touch',
          buttons: 1,
        });
      } finally {
        doc.removeEventListener('pointermove', preventTouchMove, { capture: true });
      }
      sendFull(win, doc, surface, touchEnd, p0.x + 1, p0.y, 2, {
        pointerType: 'touch',
        buttons: 0,
      });
      expect(ctrl.hoveredId, `touch-${touchEnd}-preserves-mouse-hover`).toBe('n1');
      const swapped = runtime.editor!.swap('n1', 'n3', 0);
      expect(swapped.ok).toBe(true);
      const afterSwap = adapter.prepareHover(cam, 'full', true);
      expect(
        afterSwap && afterSwap.kind === 'node' ? afterSwap.id : null,
        `touch-${touchEnd}-keeps-mouse-coords`,
      ).toBe('n3');
    } finally {
      doc.removeEventListener('pointerup', preventTouchUp, { capture: true });
      adapter.dispose();
    }
  }

  // (9b) An independent mouse pointerleave during an active single touch contact must clear mouse hover.
  for (const stopLeave of [false, true]) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `mouse-leave-during-touch-${stopLeave}`, {
      placement: {
        baseKey: `mouse-leave-during-touch-${stopLeave}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const stopper = (e: Event) => {
      if (stopLeave) {
        e.stopPropagation();
      }
    };
    doc.addEventListener('pointerleave', stopper, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 7, { buttons: 0 });
      const hoverHit = adapter.prepareHover(cam, 'full', true);
      if (hoverHit) {
        ctrl.applyHoverHit(hoverHit);
      }
      adapter.commitHover();
      expect(ctrl.hoveredId).toBe('n1');
      sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 1, { pointerType: 'touch' });
      sendFull(win, doc, surface, 'pointerleave', 602, p1.y, 7, {
        pointerType: 'mouse',
        buttons: 0,
      });
      sendFull(win, doc, surface, 'pointercancel', p0.x, p0.y, 1, {
        pointerType: 'touch',
        buttons: 0,
      });
      expect(ctrl.hoveredId, `mouse-leave-during-touch-cleared-${stopLeave}`).toBeNull();
      expect(runtime.editor!.swap('n1', 'n3', 0).ok).toBe(true);
      expect(
        adapter.prepareHover(cam, 'full', true),
        `mouse-leave-during-touch-no-resurrect-${stopLeave}`,
      ).toBeUndefined();
    } finally {
      doc.removeEventListener('pointerleave', stopper, { capture: true });
      adapter.dispose();
    }
  }

  // (10) Calling event.preventDefault() on pointermove inside canMove, canSwap, or onPreview (including
  //      throwing drag/armed onPreview, nested frames, and capture cancel + reentrant begin) must reject
  //      the move/swap without resurrecting hover.
  for (const withSetHover of [false, true]) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let beginOnNull = false;
    const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
    const scene = prepareScene(
      packScene(graph),
      world,
      `move-prevent-cancel-begin-${withSetHover}`,
      {
        placement: {
          baseKey: `move-prevent-cancel-begin-${withSetHover}`,
          canMove: () => true,
          canSwap: () => true,
          onPreview(p) {
            if (p === null && beginOnNull) {
              beginOnNull = false;
              if (withSetHover) {
                harnessBox.current?.ctrl.setHover('n0', 'programmatic');
              }
              expect(harnessBox.current?.runtime.editor?.begin('n2')).toEqual({ ok: true });
            }
          },
        },
      },
    );
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    harnessBox.current = harness;
    const { ctrl, runtime, adapter, slotCenter } = harness;
    let interceptMove = false;
    const captureCancelMove = (e: Event) => {
      if (interceptMove) {
        interceptMove = false;
        e.preventDefault();
        runtime.editor!.cancel();
      }
    };
    doc.addEventListener('pointermove', captureCancelMove, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p3 = slotCenter('n3');
      sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 1);
      sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1);
      const preHit = adapter.prepareHover(cam, 'full', true);
      if (preHit) {
        ctrl.applyHoverHit(preHit);
      }
      adapter.commitHover();
      const shown = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      adapter.placement.flush();
      expect(shown?.cost).toBe(16);
      beginOnNull = true;
      interceptMove = true;
      sendFull(win, doc, surface, 'pointermove', p3.x, p3.y, 1, { buttons: 1 });
      const nextOverlay = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      adapter.placement.flush();
      expect(nextOverlay?.cost, `move-prevent-cancel-begin-cost-${withSetHover}`).toBe(4);
      const expectedHover = withSetHover ? 'n0' : null;
      expect(
        adapter.prepareHover(cam, 'full', false),
        `move-prevent-cancel-begin-no-resurrect-${withSetHover}`,
      ).toBeUndefined();
      expect(ctrl.hoveredId, `move-prevent-cancel-begin-hover-${withSetHover}`).toBe(expectedHover);
      expect(runtime.editor!.cancel()).toBe(true);
      cam.panBy(2, 0);
      expect(
        adapter.prepareHover(cam, 'full', false),
        `move-prevent-cancel-begin-pan-no-resurrect-${withSetHover}`,
      ).toBeUndefined();
      adapter.flush(true);
      expect(ctrl.hoveredId, `move-prevent-cancel-begin-hover-after-pan-${withSetHover}`).toBe(
        expectedHover,
      );
    } finally {
      doc.removeEventListener('pointermove', captureCancelMove, { capture: true });
      adapter.dispose();
    }
  }
  // Drag onPreview calling preventDefault() + nested hover frame + throw must clear the rejected hover.
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let currentMoveEvent: Event | null = null;
    let threw = false;
    const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
    const scene = prepareScene(packScene(graph), world, 'drag-prevent-frame-throw', {
      placement: {
        baseKey: 'drag-prevent-frame-throw',
        canMove: () => true,
        canSwap: () => true,
        onPreview(p) {
          if (p?.swap && currentMoveEvent && !threw) {
            threw = true;
            currentMoveEvent.preventDefault();
            const h = harnessBox.current!;
            const hit = h.adapter.prepareHover(cam, 'full', true);
            if (hit !== undefined) {
              h.presentation.prepare(undefined, hit);
              h.presentation.commit();
            }
            h.adapter.commitHover();
            throw new Error('drag-preview-boom');
          }
        },
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    harnessBox.current = harness;
    const { ctrl, runtime, adapter, slotCenter } = harness;
    const captureMove = (e: Event) => {
      currentMoveEvent = e;
    };
    doc.addEventListener('pointermove', captureMove, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 1);
      expect(() => sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1)).toThrow(
        'drag-preview-boom',
      );
      expect(threw).toBe(true);
      expect(adapter.placement.active).toBe(false);
      expect(ctrl.hoveredId, 'drag-prevent-frame-throw-cleared').toBeNull();
      cam.panBy(2, 0);
      expect(adapter.prepareHover(cam, 'full', false)).toBeUndefined();
      adapter.flush(true);
      expect(ctrl.hoveredId, 'drag-prevent-frame-throw-stays-null').toBeNull();
      expect(runtime.editor!.revision).toBe(0);
    } finally {
      doc.removeEventListener('pointermove', captureMove, { capture: true });
      adapter.dispose();
    }
  }
  for (const gestureKind of ['drag', 'armed'] as const) {
    const phases =
      gestureKind === 'drag'
        ? (['canMove', 'canSwap', 'onPreview'] as const)
        : ([
            'canSwap',
            'onPreview',
            'onPreviewThrow',
            'onPreviewSetHoverThrow',
            'canSwapNullThrow',
          ] as const);
    for (const preventPhase of phases) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      let currentMoveEvent: Event | null = null;
      let preventedInCallback = false;
      let lastPreview: PlacementPreview | null = null;
      const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
      const scene = prepareScene(
        packScene(graph),
        world,
        `late-prevent-move-${gestureKind}-${preventPhase}`,
        {
          placement: {
            baseKey: `late-prevent-move-${gestureKind}-${preventPhase}`,
            canMove() {
              if (preventPhase === 'canMove' && currentMoveEvent && !preventedInCallback) {
                preventedInCallback = true;
                currentMoveEvent.preventDefault();
              }
              return true;
            },
            canSwap() {
              if (
                (preventPhase === 'canSwap' || preventPhase === 'canSwapNullThrow') &&
                currentMoveEvent &&
                !preventedInCallback
              ) {
                preventedInCallback = true;
                currentMoveEvent.preventDefault();
              }
              return true;
            },
            onPreview(p) {
              lastPreview = p;
              if (preventPhase === 'canSwapNullThrow' && p === null && preventedInCallback) {
                throw new Error('armed-null-boom');
              }
              if (
                (preventPhase === 'onPreview' ||
                  preventPhase === 'onPreviewThrow' ||
                  preventPhase === 'onPreviewSetHoverThrow') &&
                p?.swap &&
                currentMoveEvent &&
                !preventedInCallback
              ) {
                preventedInCallback = true;
                currentMoveEvent.preventDefault();
                if (preventPhase === 'onPreviewSetHoverThrow') {
                  harnessBox.current?.ctrl.setHover('n0', 'programmatic');
                }
                if (
                  preventPhase === 'onPreviewThrow' ||
                  preventPhase === 'onPreviewSetHoverThrow'
                ) {
                  throw new Error('armed-preview-boom');
                }
              }
            },
          },
        },
      );
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harness = makeHarness(env, () => scene, cam);
      harnessBox.current = harness;
      const { ctrl, runtime, adapter, slotCenter } = harness;
      const captureMove = (e: Event) => {
        currentMoveEvent = e;
      };
      doc.addEventListener('pointermove', captureMove, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p1 = slotCenter('n1');
        const isThrowing =
          preventPhase === 'onPreviewThrow' ||
          preventPhase === 'onPreviewSetHoverThrow' ||
          preventPhase === 'canSwapNullThrow';
        if (gestureKind === 'drag') {
          sendFull(win, doc, surface, 'pointerdown', p0.x, p0.y, 1);
          sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1);
        } else {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          if (isThrowing) {
            expect(() =>
              sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0 }),
            ).toThrow(
              preventPhase === 'canSwapNullThrow' ? 'armed-null-boom' : 'armed-preview-boom',
            );
          } else {
            sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0 });
          }
        }
        expect(preventedInCallback, `late-prevent-move-ran-${gestureKind}-${preventPhase}`).toBe(
          true,
        );
        const shown = adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        if (!isThrowing) {
          expect(
            (lastPreview as PlacementPreview | null)?.swap ?? null,
            `late-prevent-move-no-swap-${gestureKind}-${preventPhase}`,
          ).toBeNull();
        }
        expect(shown?.cost ?? 0, `late-prevent-move-cost-${gestureKind}-${preventPhase}`).toBe(
          gestureKind === 'armed' && preventPhase === 'onPreview' ? 4 : 0,
        );
        if (gestureKind === 'drag') {
          expect(
            adapter.placement.active,
            `late-prevent-move-inactive-${gestureKind}-${preventPhase}`,
          ).toBe(false);
        } else {
          const expectedHover = preventPhase === 'onPreviewSetHoverThrow' ? 'n0' : null;
          expect(ctrl.hoveredId, `late-prevent-move-hover-${gestureKind}-${preventPhase}`).toBe(
            expectedHover,
          );
          if (preventPhase === 'onPreviewSetHoverThrow') {
            cam.panBy(2, 0);
          }
          expect(
            adapter.prepareHover(cam, 'full', false),
            `late-prevent-move-no-resurrect-${gestureKind}-${preventPhase}`,
          ).toBeUndefined();
          adapter.flush(true);
          expect(
            ctrl.hoveredId,
            `late-prevent-move-hover-after-flush-${gestureKind}-${preventPhase}`,
          ).toBe(expectedHover);
          if (!isThrowing) {
            sendFull(win, doc, surface, 'pointerdown', p1.x, p1.y, 1);
          }
        }
        if (!isThrowing) {
          sendFull(win, doc, surface, 'pointerup', p1.x, p1.y, 1, { buttons: 0 });
        }
        expect(
          runtime.editor!.revision,
          `late-prevent-move-rev-${gestureKind}-${preventPhase}`,
        ).toBe(0);
      } finally {
        doc.removeEventListener('pointermove', captureMove, { capture: true });
        adapter.dispose();
      }
    }
  }

  // (13) Throwing from camera.invalidate() during single-contact pan must not double-apply
  //      the delta on release, and throwing while settling a prior pinch move in capture must
  //      still record the incoming move so its defaultPrevented veto is respected.
  {
    for (const stoppedCrossing of [false, true]) {
      let throwOnce = false;
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
        invalidate() {
          if (throwOnce) {
            throwOnce = false;
            throw new Error('pan-inv-boom');
          }
        },
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      let stopNext = false;
      const stopper = (e: Event) => {
        if (stopNext) {
          e.stopPropagation();
        }
      };
      subEnv.win.addEventListener('pointermove', stopper, { capture: true });
      try {
        const anchor = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        if (stoppedCrossing) {
          stopNext = true;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 80, 200, 1, {
            pointerType: 'touch',
          });
          stopNext = false;
          throwOnce = true;
          expect(() =>
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 43, 200, 1, {
              pointerType: 'touch',
            }),
          ).toThrow('pan-inv-boom');
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 43, 200, 1, {
            pointerType: 'touch',
            buttons: 0,
          });
          expect(
            subCam.project(anchor.u, anchor.v, 0, { x: 0, y: 0 }).x,
            'pan-throw-stopped-crossing-x',
          ).toBeCloseTo(43, 4);
        } else {
          throwOnce = true;
          expect(() =>
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
              pointerType: 'touch',
            }),
          ).toThrow('pan-inv-boom');
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 60, 200, 1, {
            pointerType: 'touch',
            buttons: 0,
          });
          expect(subCam.centerU, 'pan-throw-no-double-apply').toBeCloseTo(-0.625, 4);
        }
      } finally {
        subEnv.win.removeEventListener('pointermove', stopper, { capture: true });
        subNav.dispose();
      }
    }

    for (const stopVetoed of [false, true]) {
      let invCount = 0;
      let throwAt = 0;
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
        invalidate() {
          invCount++;
          if (throwAt !== 0 && invCount === throwAt) {
            throw new Error('record-pinch-boom');
          }
        },
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      let stopMove = false;
      const winStopper = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      let preventDoc = false;
      const docPreventer = (e: Event) => {
        if (preventDoc) {
          e.preventDefault();
          if (stopVetoed) {
            e.stopPropagation();
          }
        }
      };
      subEnv.win.addEventListener('pointermove', winStopper, { capture: true });
      subEnv.doc.addEventListener('pointermove', docPreventer, { capture: true });
      try {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
          pointerType: 'touch',
        });
        stopMove = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
          pointerType: 'touch',
        });
        stopMove = false;
        invCount = 0;
        throwAt = 1;
        preventDoc = true;
        const { event: vetoEv } = makePtrEvent('pointermove', 240, 200, 2, subEnv.surface, {
          pointerType: 'touch',
        });
        expect(() => subEnv.win.dispatch(vetoEv, true)).toThrow('record-pinch-boom');
        throwAt = 0;
        subEnv.doc.dispatch(vetoEv, true);
        if (!stopVetoed) {
          subEnv.surface.dispatch(vetoEv);
        }
        preventDoc = false;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 241, 200, 2, {
          pointerType: 'touch',
        });
        expect(subCam.zoom, `record-throw-preserves-veto-${stopVetoed}`).toBeCloseTo(53.6, 3);
      } finally {
        subEnv.win.removeEventListener('pointermove', winStopper, { capture: true });
        subEnv.doc.removeEventListener('pointermove', docPreventer, { capture: true });
        subNav.dispose();
      }
    }
  }

  // (14) 1->2 contact transition must settle any unprevented stopped single-finger pan delta
  //      before establishing the pinch pair, without panning sub-threshold or prevented moves.
  for (const mode of ['dragged', 'firstCross', 'subThreshold', 'prevented'] as const) {
    const subCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    let stopNext = false;
    let preventNext = false;
    const stopper = (e: Event) => {
      if (preventNext) {
        e.preventDefault();
      }
      if (stopNext) {
        e.stopPropagation();
      }
    };
    subEnv.win.addEventListener('pointermove', stopper, { capture: true });
    try {
      const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
      });
      if (mode === 'dragged' || mode === 'prevented') {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
          pointerType: 'touch',
        });
      }
      stopNext = true;
      preventNext = mode === 'prevented';
      const targetX = mode === 'subThreshold' ? 42 : 60;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', targetX, 200, 1, {
        pointerType: 'touch',
      });
      stopNext = false;
      preventNext = false;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
        pointerType: 'touch',
      });
      const expectedAfterDown2 =
        mode === 'dragged' || mode === 'firstCross' ? 60 : mode === 'prevented' ? 50 : 40;
      expect(
        subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
        `one-to-two-after-down2-${mode}`,
      ).toBeCloseTo(expectedAfterDown2, 4);
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
        pointerType: 'touch',
      });
      if (mode === 'dragged' || mode === 'firstCross') {
        expect(subCam.zoom, `one-to-two-zoom-${mode}`).toBeCloseTo(48, 4);
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          `one-to-two-after-pinch-${mode}`,
        ).toBeCloseTo(60, 4);
      }
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 120, 200, 2, {
        pointerType: 'touch',
        buttons: 0,
      });
      if (mode === 'dragged' || mode === 'firstCross') {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 61, 200, 1, {
          pointerType: 'touch',
        });
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          `one-to-two-after-up2-pan-${mode}`,
        ).toBeCloseTo(61, 4);
      }
    } finally {
      subEnv.win.removeEventListener('pointermove', stopper, { capture: true });
      subNav.dispose();
    }
  }

  // (15) Stopped pointerup -> lostpointercapture must settle the releasing contact's prior
  //      unprevented pinch/pan step, prevented pointerup must keep prior unprevented pan, and
  //      a stopped pointermove across a collapsed 0x0 surface must rebase instead of jumping.
  {
    for (const kind of ['pinchStoppedUp', 'panStoppedUp', 'panPreventedUp'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      let stopMove = false;
      const moveStopper = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      let docUpAction: 'none' | 'stop' | 'prevent' = 'none';
      const upInterceptor = (e: Event) => {
        if (docUpAction === 'stop') {
          e.stopPropagation();
        } else if (docUpAction === 'prevent') {
          e.preventDefault();
        }
      };
      subEnv.win.addEventListener('pointermove', moveStopper, { capture: true });
      subEnv.doc.addEventListener('pointerup', upInterceptor, { capture: true });
      try {
        const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        if (kind === 'pinchStoppedUp') {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
            pointerType: 'touch',
          });
          stopMove = true;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
            pointerType: 'touch',
          });
          stopMove = false;
          docUpAction = 'stop';
          const { event: upEv } = makePtrEvent('pointerup', 140, 200, 2, subEnv.surface, {
            pointerType: 'touch',
            buttons: 0,
          });
          subEnv.win.dispatch(upEv, true);
          subEnv.doc.dispatch(upEv, true);
          docUpAction = 'none';
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'lostpointercapture', 140, 200, 2, {
            pointerType: 'touch',
            buttons: 0,
          });
          expect(subCam.zoom, 'stopped-up-lostcapture-pinch-zoom').toBeCloseTo(160 / 3, 4);
          expect(
            subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
            'stopped-up-lostcapture-pinch-anchorA',
          ).toBeCloseTo(40, 4);
          expect(subEnv.surface.hasPointerCapture(2), 'stopped-up-lostcapture-released').toBe(
            false,
          );
        } else {
          if (kind === 'panStoppedUp') {
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
              pointerType: 'touch',
            });
          }
          stopMove = true;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
            pointerType: 'touch',
          });
          stopMove = false;
          if (kind === 'panStoppedUp') {
            docUpAction = 'stop';
            const { event: upEv } = makePtrEvent('pointerup', 60, 200, 1, subEnv.surface, {
              pointerType: 'touch',
              buttons: 0,
            });
            subEnv.win.dispatch(upEv, true);
            subEnv.doc.dispatch(upEv, true);
            docUpAction = 'none';
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'lostpointercapture', 60, 200, 1, {
              pointerType: 'touch',
              buttons: 0,
            });
          } else {
            docUpAction = 'prevent';
            sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 70, 200, 1, {
              pointerType: 'touch',
              buttons: 0,
            });
            docUpAction = 'none';
          }
          expect(
            subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
            `stopped-pan-release-${kind}`,
          ).toBeCloseTo(60, 4);
        }
      } finally {
        subEnv.win.removeEventListener('pointermove', moveStopper, { capture: true });
        subEnv.doc.removeEventListener('pointerup', upInterceptor, { capture: true });
        subNav.dispose();
      }
    }

    for (const collapseMode of ['preDrag', 'preDragPrevented', 'dragging', 'pinch'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      let stopMove = false;
      let preventMove = false;
      const moveStopper = (e: Event) => {
        if (preventMove) {
          e.preventDefault();
        }
        if (stopMove) {
          e.stopPropagation();
        }
      };
      subEnv.win.addEventListener('pointermove', moveStopper, { capture: true });
      try {
        const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        if (collapseMode === 'dragging') {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
            pointerType: 'touch',
          });
        } else if (collapseMode === 'pinch') {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
        }
        const savedRect = subEnv.surface.rect;
        subEnv.surface.rect = {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect;
        stopMove = true;
        preventMove = collapseMode === 'preDragPrevented';
        sendFull(
          subEnv.win,
          subEnv.doc,
          subEnv.surface,
          'pointermove',
          200,
          200,
          collapseMode === 'pinch' ? 2 : 1,
          { pointerType: 'touch' },
        );
        stopMove = false;
        preventMove = false;
        subEnv.surface.rect = savedRect;
        sendFull(
          subEnv.win,
          subEnv.doc,
          subEnv.surface,
          'pointermove',
          collapseMode === 'pinch' ? 110 : 70,
          200,
          collapseMode === 'pinch' ? 2 : 1,
          { pointerType: 'touch' },
        );
        const expectedX = collapseMode === 'dragging' ? 50 : 40;
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          `zero-rect-stopped-rebase-${collapseMode}`,
        ).toBeCloseTo(expectedX, 4);
        if (collapseMode === 'pinch') {
          expect(subCam.zoom, 'zero-rect-stopped-rebase-pinch-zoom').toBeCloseTo(32, 4);
          // Pinch must resume immediately when only the active finger moves while the first stays stationary.
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 130, 200, 2, {
            pointerType: 'touch',
          });
          expect(subCam.zoom, 'zero-rect-stopped-rebase-pinch-resume-zoom').toBeCloseTo(
            (32 * 90) / 70,
            4,
          );
          expect(
            subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
            'zero-rect-stopped-rebase-pinch-resume-anchorA',
          ).toBeCloseTo(40, 4);
        }
      } finally {
        subEnv.win.removeEventListener('pointermove', moveStopper, { capture: true });
        subNav.dispose();
      }
    }
  }

  // (16) Cancelling an armed gesture in document capture alongside swap() or a new begin()
  //      must settle the physical pointermove coordinates without resurrecting stale hover or
  //      leaking the move into the replacement gesture.
  for (const variant of [
    'preventCancel',
    'preventCancelSwap',
    'preventCancelSetHoverSwap',
    'cancelSwap',
    'cancelSetHoverSwap',
    'cancelBegin',
    'cancelSetHoverBegin',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let swapPreviewSeen = false;
    let swapOnNullPreview = false;
    const runtimeBox: { current?: ReturnType<typeof makeHarness>['runtime'] } = {};
    const scene = prepareScene(packScene(graph), world, `armed-capture-${variant}`, {
      placement: {
        baseKey: `armed-capture-${variant}`,
        canMove: () => true,
        canSwap: () => true,
        onPreview(p) {
          if (p === null && swapOnNullPreview) {
            swapOnNullPreview = false;
            expect(runtimeBox.current!.editor!.swap('n1', 'n2', 0).ok).toBe(true);
          } else if (p?.swap) {
            swapPreviewSeen = true;
          }
        },
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, presentation, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    runtimeBox.current = runtime;
    const stepFrame = () => {
      const hit = adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    const p1 = slotCenter('n1');
    const p3 = slotCenter('n3');
    const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
    const p3Mid = { x: p3.x + 10, y: p3.y + 10 };
    let intercept = false;
    const docCapture = (e: Event) => {
      if (!intercept) {
        return;
      }
      intercept = false;
      if (variant.startsWith('prevent')) {
        e.preventDefault();
      }
      if (variant.includes('SetHover')) {
        ctrl.setHover('n0', 'programmatic');
      }
      if (variant.endsWith('Swap')) {
        swapOnNullPreview = true;
      }
      runtime.editor!.cancel();
      if (variant.endsWith('Begin')) {
        swapPreviewSeen = false;
        expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
      }
    };
    doc.addEventListener('pointermove', docCapture, { capture: true });
    try {
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      stepFrame();
      expect(ctrl.hoveredId, `armed-capture-initial-${variant}`).toBe('n1');
      intercept = true;
      sendFull(win, doc, surface, 'pointermove', p3Mid.x, p3Mid.y, 1, { buttons: 0 });
      if (variant.includes('SetHover')) {
        expect(ctrl.hoveredId, `armed-capture-sync-hover-${variant}`).toBe('n0');
        expect(adapter.hoverPending, `armed-capture-sync-settled-${variant}`).toBe(false);
      }
      if (adapter.hoverPending || variant.startsWith('prevent')) {
        stepFrame();
      }
      const expectedHover = variant.includes('SetHover')
        ? 'n0'
        : variant.startsWith('prevent')
          ? null
          : 'n3';
      expect(ctrl.hoveredId, `armed-capture-hover-${variant}`).toBe(expectedHover);
      if (variant.startsWith('prevent')) {
        cam.panBy(1, 0);
        expect(
          adapter.prepareHover(cam, 'full', true),
          `armed-capture-no-resurrect-${variant}`,
        ).toBeUndefined();
      } else if (variant.endsWith('Begin')) {
        expect(swapPreviewSeen, `armed-capture-no-leak-preview-${variant}`).toBe(false);
        expect(adapter.placement.active, `armed-capture-still-active-${variant}`).toBe(true);
      }
      if (variant.includes('SetHover') && !variant.startsWith('prevent')) {
        cam.panBy(1, 0);
        const reHit = adapter.prepareHover(cam, 'full', true);
        expect(reHit && 'id' in reHit ? reHit.id : null, `armed-capture-coords-${variant}`).toBe(
          'n3',
        );
      }
    } finally {
      doc.removeEventListener('pointermove', docCapture, { capture: true });
      adapter.dispose();
    }
  }

  // (17) Late preventDefault() in armed onPreview combined with a nested frame and swap() must
  //      clear the published hover (or preserve an explicit setHover) both on return and throw.
  for (const mode of [
    'stepThenPreventSwap',
    'stepThenPreventSwapThrow',
    'preventThenStepSwap',
    'stepThenPreventSetHoverSwap',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3', 'n4'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let currentEv: Event | null = null;
    let triggered = false;
    const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
    const stepNested = (visibilityChanged = false) => {
      const h = harnessBox.current!;
      const hit = h.adapter.prepareHover(cam, 'full', visibilityChanged);
      if (hit !== undefined) {
        h.presentation.prepare(undefined, hit);
        h.presentation.commit();
      }
      h.adapter.commitHover();
    };
    const scene = prepareScene(packScene(graph), world, `late-nested-swap-${mode}`, {
      placement: {
        baseKey: `late-nested-swap-${mode}`,
        canMove: () => true,
        canSwap: () => true,
        onPreview(p) {
          if (p?.swap?.[1].nodeId === 'n2' && currentEv && !triggered) {
            triggered = true;
            if (mode === 'preventThenStepSwap') {
              currentEv.preventDefault();
              stepNested(true);
            } else {
              stepNested(false);
              currentEv.preventDefault();
            }
            if (mode === 'stepThenPreventSetHoverSwap') {
              harnessBox.current!.ctrl.setHover('n0', 'programmatic');
            }
            harnessBox.current!.runtime.editor!.cancel();
            expect(harnessBox.current!.runtime.editor!.swap('n3', 'n4', 0).ok).toBe(true);
            if (mode === 'stepThenPreventSwapThrow') {
              throw new Error('nested-swap-boom');
            }
          }
        },
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    harnessBox.current = harness;
    const { ctrl, runtime, adapter, slotCenter } = harness;
    const captureEv = (e: Event) => {
      currentEv = e;
    };
    doc.addEventListener('pointermove', captureEv, { capture: true });
    try {
      const p1 = slotCenter('n1');
      const p2 = slotCenter('n2');
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      const p2Mid = { x: p2.x + 10, y: p2.y + 10 };
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      stepNested(false);
      if (mode === 'stepThenPreventSwapThrow') {
        expect(() =>
          sendFull(win, doc, surface, 'pointermove', p2Mid.x, p2Mid.y, 1, { buttons: 0 }),
        ).toThrow('nested-swap-boom');
      } else {
        sendFull(win, doc, surface, 'pointermove', p2Mid.x, p2Mid.y, 1, { buttons: 0 });
      }
      expect(triggered, `late-nested-swap-triggered-${mode}`).toBe(true);
      const expected = mode === 'stepThenPreventSetHoverSwap' ? 'n0' : null;
      expect(ctrl.hoveredId, `late-nested-swap-hover-${mode}`).toBe(expected);
      cam.panBy(2, 0);
      stepNested(true);
      expect(ctrl.hoveredId, `late-nested-swap-after-pan-${mode}`).toBe(expected);
    } finally {
      doc.removeEventListener('pointermove', captureEv, { capture: true });
      adapter.dispose();
    }
  }

  // (18) A nested hover frame triggered during onPreview or release canSwap after late
  //      preventDefault() + setHover() must not overwrite the programmatic hover with the
  //      vetoed pointer target.
  for (const kind of [
    'dragReturn',
    'dragThrow',
    'armedReturn',
    'armedThrow',
    'releaseCanSwap',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let activeEv: Event | null = null;
    let vetoed = false;
    let inRelease = false;
    const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
    const stepNested = (visibilityChanged: boolean) => {
      const h = harnessBox.current!;
      const hit = h.adapter.prepareHover(cam, 'full', visibilityChanged);
      if (hit !== undefined) {
        h.presentation.prepare(undefined, hit);
        h.presentation.commit();
      }
      h.adapter.commitHover();
    };
    const scene = prepareScene(packScene(graph), world, `nested-veto-keep-hover-${kind}`, {
      placement: {
        baseKey: `nested-veto-keep-hover-${kind}`,
        canMove: () => true,
        canSwap() {
          if (kind === 'releaseCanSwap' && inRelease && activeEv && !vetoed) {
            vetoed = true;
            activeEv.preventDefault();
            harnessBox.current!.ctrl.setHover('n2', 'programmatic');
            stepNested(true);
          }
          return true;
        },
        onPreview(p) {
          if (kind !== 'releaseCanSwap' && p?.swap?.[1].nodeId === 'n1' && activeEv && !vetoed) {
            vetoed = true;
            activeEv.preventDefault();
            harnessBox.current!.ctrl.setHover('n2', 'programmatic');
            stepNested(true);
            if (kind.endsWith('Throw')) {
              throw new Error('nested-veto-boom');
            }
          }
        },
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    harnessBox.current = harness;
    const { ctrl, runtime, adapter, slotCenter } = harness;
    const trackEv = (e: Event) => {
      activeEv = e;
    };
    doc.addEventListener('pointermove', trackEv, { capture: true });
    doc.addEventListener('pointerup', trackEv, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      if (kind === 'releaseCanSwap') {
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1);
        adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        inRelease = true;
        sendFull(win, doc, surface, 'pointerup', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      } else if (kind.startsWith('drag')) {
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        if (kind === 'dragThrow') {
          expect(() => sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1)).toThrow(
            'nested-veto-boom',
          );
        } else {
          sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1);
        }
      } else {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        if (kind === 'armedThrow') {
          expect(() =>
            sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 }),
          ).toThrow('nested-veto-boom');
        } else {
          sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        }
      }
      expect(vetoed, `nested-veto-ran-${kind}`).toBe(true);
      expect(ctrl.hoveredId, `nested-veto-keeps-n2-${kind}`).toBe('n2');
      stepNested(true);
      expect(ctrl.hoveredId, `nested-veto-next-frame-keeps-n2-${kind}`).toBe('n2');
      expect(runtime.editor!.revision, `nested-veto-no-swap-${kind}`).toBe(0);
    } finally {
      doc.removeEventListener('pointermove', trackEv, { capture: true });
      doc.removeEventListener('pointerup', trackEv, { capture: true });
      adapter.dispose();
    }
  }

  // (19) Stopped last pointermove during mouse pan must restore hover on normal pointerup,
  //      and throwing from camera.invalidate() during single-contact pointerup must apply
  //      the full combined stopped-move + release pan delta in one step.
  {
    for (const priorDelivered of [false, true]) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(
        packScene(graph),
        world,
        `stopped-pan-up-hover-${priorDelivered}`,
        {
          placement: {
            baseKey: `stopped-pan-up-hover-${priorDelivered}`,
            canMove: () => false,
          },
        },
      );
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const { ctrl, adapter, slotCenter } = makeHarness(env, () => scene, cam);
      let stopMove = false;
      const docStopper = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      doc.addEventListener('pointermove', docStopper, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `stopped-pan-up-initial-hover-${priorDelivered}`).toBe('n0');
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        if (priorDelivered) {
          sendFull(win, doc, surface, 'pointermove', p0Mid.x + 6, p0Mid.y, 1);
        }
        stopMove = true;
        sendFull(win, doc, surface, 'pointermove', p0Mid.x + 12, p0Mid.y, 1);
        stopMove = false;
        sendFull(win, doc, surface, 'pointerup', p0Mid.x + 12, p0Mid.y, 1, { buttons: 0 });
        expect(cam.centerU, `stopped-pan-up-camera-${priorDelivered}`).toBeCloseTo(2.8, 4);
        expect(ctrl.hoveredId, `stopped-pan-up-restored-hover-${priorDelivered}`).toBe('n0');
      } finally {
        doc.removeEventListener('pointermove', docStopper, { capture: true });
        adapter.dispose();
      }
    }

    let throwOnUp = false;
    const subCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
      invalidate() {
        if (throwOnUp) {
          throwOnUp = false;
          throw new Error('combined-up-boom');
        }
      },
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    let stopMove = false;
    const stopper = (e: Event) => {
      if (stopMove) {
        e.stopPropagation();
      }
    };
    subEnv.win.addEventListener('pointermove', stopper, { capture: true });
    try {
      const anchor = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
      });
      stopMove = true;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
        pointerType: 'touch',
      });
      stopMove = false;
      throwOnUp = true;
      expect(() =>
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 80, 200, 1, {
          pointerType: 'touch',
          buttons: 0,
        }),
      ).toThrow('combined-up-boom');
      expect(subEnv.surface.hasPointerCapture(1), 'combined-up-throw-released').toBe(false);
      expect(
        subCam.project(anchor.u, anchor.v, 0, { x: 0, y: 0 }).x,
        'combined-up-throw-full-delta',
      ).toBeCloseTo(80, 4);
    } finally {
      subEnv.win.removeEventListener('pointermove', stopper, { capture: true });
      subNav.dispose();
    }
  }

  // (20) Atomic pinch updates keep midpoint and zoom consistent across reentrant pointerup,
  //      pointercancel, pointermove, and external camera.zoomAt() inside camera.invalidate().
  for (const mode of ['reenterUp', 'reenterCancel', 'reenterMove', 'reenterZoom'] as const) {
    let onInv: (() => void) | undefined;
    const subCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
      invalidate() {
        onInv?.();
      },
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    try {
      const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
      });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
        pointerType: 'touch',
      });
      let fired = false;
      onInv = () => {
        if (fired) {
          return;
        }
        fired = true;
        if (mode === 'reenterUp') {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 140, 200, 2, {
            pointerType: 'touch',
            buttons: 0,
          });
        } else if (mode === 'reenterCancel') {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointercancel', 140, 200, 2, {
            pointerType: 'touch',
            buttons: 0,
          });
        } else if (mode === 'reenterMove') {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 160, 200, 2, {
            pointerType: 'touch',
          });
        } else {
          subCam.zoomAt(70, 200, 2);
        }
      };
      sendFull(
        subEnv.win,
        subEnv.doc,
        subEnv.surface,
        'pointermove',
        mode === 'reenterZoom' ? 130 : 140,
        200,
        2,
        { pointerType: 'touch' },
      );
      expect(fired, `pinch-reenter-fired-${mode}`).toBe(true);
      if (mode === 'reenterUp' || mode === 'reenterCancel') {
        expect(subCam.zoom, `pinch-reenter-zoom-${mode}`).toBeCloseTo(160 / 3, 4);
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          `pinch-reenter-anchorA-${mode}`,
        ).toBeCloseTo(40, 4);
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 41, 200, 1, {
          pointerType: 'touch',
        });
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          `pinch-reenter-next-pan-${mode}`,
        ).toBeCloseTo(41, 4);
      } else if (mode === 'reenterMove') {
        expect(subCam.zoom, 'pinch-reenter-move-zoom').toBeCloseTo(64, 4);
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          'pinch-reenter-move-anchorA',
        ).toBeCloseTo(40, 4);
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 180, 200, 2, {
          pointerType: 'touch',
        });
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          'pinch-reenter-move-follow-anchorA',
        ).toBeCloseTo(40, 4);
      } else {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 131, 200, 2, {
          pointerType: 'touch',
        });
        expect(subCam.zoom, 'pinch-reenter-external-zoom-preserved').toBeCloseTo((96 * 91) / 90, 4);
      }
    } finally {
      onInv = undefined;
      subNav.dispose();
    }
  }

  // (21) Stopped first move after 0x0 recovery must rebase pan and pinch cleanly, and runtime
  //      navigation with a positive scale must still detect 0x0 layout collapse via size().
  {
    for (const firstPrevented of [false, true]) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      let stopMove = false;
      let preventMove = false;
      const docTrap = (e: Event) => {
        if (preventMove) {
          e.preventDefault();
        }
        if (stopMove) {
          e.stopPropagation();
        }
      };
      subEnv.doc.addEventListener('pointermove', docTrap, { capture: true });
      try {
        const anchor = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
          pointerType: 'touch',
        });
        const savedRect = subEnv.surface.rect;
        subEnv.surface.rect = {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect;
        stopMove = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 200, 200, 1, {
          pointerType: 'touch',
        });
        subEnv.surface.rect = savedRect;
        preventMove = firstPrevented;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 70, 200, 1, {
          pointerType: 'touch',
        });
        stopMove = false;
        preventMove = false;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 80, 200, 1, {
          pointerType: 'touch',
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 80, 200, 1, {
          pointerType: 'touch',
          buttons: 0,
        });
        expect(
          subCam.project(anchor.u, anchor.v, 0, { x: 0, y: 0 }).x,
          `stopped-first-after-restore-pan-${firstPrevented}`,
        ).toBeCloseTo(60, 4);
      } finally {
        subEnv.doc.removeEventListener('pointermove', docTrap, { capture: true });
        subNav.dispose();
      }
    }

    {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      let stopMove = false;
      const docTrap = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      subEnv.doc.addEventListener('pointermove', docTrap, { capture: true });
      try {
        const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
          pointerType: 'touch',
        });
        const savedRect = subEnv.surface.rect;
        subEnv.surface.rect = {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 200, 200, 2, {
          pointerType: 'touch',
        });
        subEnv.surface.rect = savedRect;
        stopMove = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 110, 200, 2, {
          pointerType: 'touch',
        });
        stopMove = false;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 130, 200, 2, {
          pointerType: 'touch',
        });
        expect(subCam.zoom, 'stopped-first-after-restore-pinch-zoom').toBeCloseTo(
          (32 * 90) / 70,
          4,
        );
        expect(
          subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          'stopped-first-after-restore-pinch-anchorA',
        ).toBeCloseTo(40, 4);
      } finally {
        subEnv.doc.removeEventListener('pointermove', docTrap, { capture: true });
        subNav.dispose();
      }
    }

    for (const mode of ['preDrag', 'preDragPrevented', 'dragging', 'pinch'] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `runtime-zero-rect-${mode}`);
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const { adapter } = makeHarness(env, () => scene, cam);
      let stopMove = false;
      let preventMove = false;
      const docTrap = (e: Event) => {
        if (preventMove) {
          e.preventDefault();
        }
        if (stopMove) {
          e.stopPropagation();
        }
      };
      doc.addEventListener('pointermove', docTrap, { capture: true });
      try {
        const anchorA = cam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(win, doc, surface, 'pointerdown', 40, 200, 1, { pointerType: 'touch' });
        if (mode === 'dragging') {
          sendFull(win, doc, surface, 'pointermove', 50, 200, 1, { pointerType: 'touch' });
        } else if (mode === 'pinch') {
          sendFull(win, doc, surface, 'pointerdown', 100, 200, 2, { pointerType: 'touch' });
        }
        const savedRect = surface.rect;
        surface.rect = {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect;
        stopMove = true;
        preventMove = mode === 'preDragPrevented';
        sendFull(win, doc, surface, 'pointermove', 200, 200, mode === 'pinch' ? 2 : 1, {
          pointerType: 'touch',
        });
        stopMove = false;
        preventMove = false;
        surface.rect = savedRect;
        sendFull(
          win,
          doc,
          surface,
          'pointermove',
          mode === 'pinch' ? 110 : 70,
          200,
          mode === 'pinch' ? 2 : 1,
          { pointerType: 'touch' },
        );
        const expectedX = mode === 'dragging' ? 50 : 40;
        expect(
          cam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
          `runtime-zero-rect-x-${mode}`,
        ).toBeCloseTo(expectedX, 4);
        if (mode === 'pinch') {
          expect(cam.zoom, 'runtime-zero-rect-pinch-zoom').toBeCloseTo(32, 4);
        }
      } finally {
        doc.removeEventListener('pointermove', docTrap, { capture: true });
        adapter.dispose();
      }
    }
  }

  // (22) Stopped pointerup -> lostpointercapture must apply the final pan delta of the release
  //      itself (unless prevented or cancelled via pointercancel), without double-applying.
  for (const kind of [
    'fromSubThreshold',
    'fromDragging',
    'combinedStoppedMoveAndUp',
    'stoppedMovePreventedUp',
    'explicitCancelAfterStoppedUp',
  ] as const) {
    const subCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    let stopMove = false;
    const moveTrap = (e: Event) => {
      if (stopMove) {
        e.stopPropagation();
      }
    };
    let upMode: 'none' | 'stop' | 'stopPrevent' = 'none';
    const upTrap = (e: Event) => {
      if (upMode === 'stopPrevent') {
        e.preventDefault();
      }
      if (upMode !== 'none') {
        e.stopPropagation();
      }
    };
    subEnv.doc.addEventListener('pointermove', moveTrap, { capture: true });
    subEnv.doc.addEventListener('pointerup', upTrap, { capture: true });
    try {
      const anchor = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
      });
      if (kind === 'fromSubThreshold') {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 43, 200, 1, {
          pointerType: 'touch',
        });
      } else if (kind === 'fromDragging' || kind === 'explicitCancelAfterStoppedUp') {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
          pointerType: 'touch',
        });
      } else {
        stopMove = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
          pointerType: 'touch',
        });
        stopMove = false;
      }
      upMode = kind === 'stoppedMovePreventedUp' ? 'stopPrevent' : 'stop';
      const { event: upEv } = makePtrEvent('pointerup', 70, 200, 1, subEnv.surface, {
        pointerType: 'touch',
        buttons: 0,
      });
      subEnv.win.dispatch(upEv, true);
      subEnv.doc.dispatch(upEv, true);
      upMode = 'none';
      sendFull(
        subEnv.win,
        subEnv.doc,
        subEnv.surface,
        kind === 'explicitCancelAfterStoppedUp' ? 'pointercancel' : 'lostpointercapture',
        70,
        200,
        1,
        { pointerType: 'touch', buttons: 0 },
      );
      const expectedX =
        kind === 'stoppedMovePreventedUp' || kind === 'explicitCancelAfterStoppedUp' ? 60 : 70;
      expect(
        subCam.project(anchor.u, anchor.v, 0, { x: 0, y: 0 }).x,
        `stopped-up-final-pan-${kind}`,
      ).toBeCloseTo(expectedX, 4);
    } finally {
      subEnv.doc.removeEventListener('pointermove', moveTrap, { capture: true });
      subEnv.doc.removeEventListener('pointerup', upTrap, { capture: true });
      subNav.dispose();
    }
  }

  // (23) Nested hover frames inside choice checkRelease() cancellation or between window-capture
  //      and surface (armed/drag document-capture preventDefault() + setHover() + step()) must
  //      observe the vetoed event and keep the explicit programmatic hover intact.
  for (const kind of [
    'choiceCheckReleaseReturn',
    'choiceCheckReleaseThrow',
    'armedCaptureCancelSwapStep',
    'dragCaptureCancelSwapStep',
    'dragCaptureNoCancelStep',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let activeEv: Event | null = null;
    let triggerCheckRelease = false;
    let triggerCaptureNull = false;
    let ran = false;
    const harnessBox: { current?: ReturnType<typeof makeHarness> } = {};
    const stepNested = (visibilityChanged: boolean) => {
      const h = harnessBox.current!;
      const hit = h.adapter.prepareHover(cam, 'full', visibilityChanged);
      if (hit !== undefined) {
        h.presentation.prepare(undefined, hit);
        h.presentation.commit();
      }
      h.adapter.commitHover();
    };
    const scene = prepareScene(packScene(graph), world, `interphase-veto-${kind}`, {
      placement: {
        baseKey: `interphase-veto-${kind}`,
        canMove: () => true,
        canSwap: () => true,
        onPreview(p) {
          if (p === null && triggerCheckRelease && activeEv) {
            triggerCheckRelease = false;
            ran = true;
            activeEv.preventDefault();
            harnessBox.current!.ctrl.setHover('n2', 'programmatic');
            cam.panBy(1, 0);
            stepNested(true);
            if (kind === 'choiceCheckReleaseThrow') {
              throw new Error('check-release-boom');
            }
          } else if (p === null && triggerCaptureNull) {
            triggerCaptureNull = false;
            ran = true;
            harnessBox.current!.ctrl.setHover('n0', 'programmatic');
            expect(harnessBox.current!.runtime.editor!.swap('n1', 'n2', 0).ok).toBe(true);
            stepNested(true);
          }
        },
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    harnessBox.current = harness;
    const { ctrl, runtime, adapter, slotCenter } = harness;
    let interceptDoc = false;
    const docCaptureMove = (e: Event) => {
      activeEv = e;
      if (!interceptDoc) {
        return;
      }
      interceptDoc = false;
      e.preventDefault();
      if (kind === 'dragCaptureNoCancelStep') {
        ran = true;
        ctrl.setHover('n2', 'programmatic');
        stepNested(true);
      } else {
        triggerCaptureNull = true;
        runtime.editor!.cancel();
      }
    };
    const docCaptureUp = (e: Event) => {
      activeEv = e;
      if (kind.startsWith('choiceCheckRelease')) {
        triggerCheckRelease = true;
      }
    };
    doc.addEventListener('pointermove', docCaptureMove, { capture: true });
    doc.addEventListener('pointerup', docCaptureUp, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p3 = slotCenter('n3');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      const p3Mid = { x: p3.x + 10, y: p3.y + 10 };
      if (kind.startsWith('choiceCheckRelease')) {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        sendFull(win, doc, surface, 'pointerdown', p1Mid.x, p1Mid.y, 1);
        if (kind === 'choiceCheckReleaseThrow') {
          expect(() =>
            sendFull(win, doc, surface, 'pointerup', p3Mid.x, p3Mid.y, 1, { buttons: 0 }),
          ).toThrow('check-release-boom');
        } else {
          sendFull(win, doc, surface, 'pointerup', p3Mid.x, p3Mid.y, 1, { buttons: 0 });
        }
      } else if (kind === 'armedCaptureCancelSwapStep') {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        stepNested(false);
        interceptDoc = true;
        sendFull(win, doc, surface, 'pointermove', p3Mid.x, p3Mid.y, 1, { buttons: 0 });
      } else {
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1);
        adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        interceptDoc = true;
        sendFull(win, doc, surface, 'pointermove', p3Mid.x, p3Mid.y, 1);
      }
      expect(ran, `interphase-veto-ran-${kind}`).toBe(true);
      const expectedHover =
        kind === 'armedCaptureCancelSwapStep' || kind === 'dragCaptureCancelSwapStep' ? 'n0' : 'n2';
      expect(ctrl.hoveredId, `interphase-veto-hover-${kind}`).toBe(expectedHover);
      cam.panBy(1, 0);
      stepNested(true);
      expect(ctrl.hoveredId, `interphase-veto-after-pan-${kind}`).toBe(expectedHover);
    } finally {
      doc.removeEventListener('pointermove', docCaptureMove, { capture: true });
      doc.removeEventListener('pointerup', docCaptureUp, { capture: true });
      adapter.dispose();
    }
  }

  // (24) Losing pending capture before pointerup must cancel without applying releaseUp pan,
  //      and a 0x0 collapse after a stopped pointerup must clear stale releaseUp state.
  {
    for (const mode of ['standalone', 'runtime'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `lost-pending-capture-${mode}`);
      const subHandle =
        mode === 'standalone'
          ? attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam)
          : makeHarness(subEnv, () => scene, subCam).adapter;
      let preventDocUp = false;
      const docUp = (e: Event) => {
        if (preventDocUp) {
          e.preventDefault();
        }
      };
      subEnv.doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          isTrusted: true,
        });
        // Parent releases pending capture in bubble phase before gotpointercapture.
        subEnv.surface.releasePointerCapture(1);
        preventDocUp = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 70, 200, 1, {
          isTrusted: true,
          buttons: 0,
        });
        expect(subCam.centerU, `lost-pending-capture-no-pan-${mode}`).toBe(0);
      } finally {
        subEnv.doc.removeEventListener('pointerup', docUp, { capture: true });
        subHandle.dispose();
      }
    }

    const subCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    const stopUp = (e: Event) => {
      e.stopPropagation();
    };
    subEnv.doc.addEventListener('pointerup', stopUp, { capture: true });
    try {
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
      });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
        pointerType: 'touch',
      });
      const { event: upEv } = makePtrEvent('pointerup', 80, 200, 1, subEnv.surface, {
        pointerType: 'touch',
        buttons: 0,
      });
      subEnv.win.dispatch(upEv, true);
      subEnv.doc.dispatch(upEv, true);
      const savedRect = subEnv.surface.rect;
      subEnv.surface.rect = {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      } as DOMRect;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 200, 200, 1, {
        pointerType: 'touch',
      });
      subEnv.surface.rect = savedRect;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 1, {
        pointerType: 'touch',
      });
      const beforeLossU = subCam.centerU;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'lostpointercapture', 120, 200, 1, {
        pointerType: 'touch',
        buttons: 0,
      });
      expect(subCam.centerU, 'zero-collapse-clears-stale-releaseUp').toBeCloseTo(beforeLossU, 4);
    } finally {
      subEnv.doc.removeEventListener('pointerup', stopUp, { capture: true });
      subNav.dispose();
    }
  }

  // (25) Stopped pointerup -> lostpointercapture must match delivered pointerup for modifiers,
  //      surface shifts between capture and loss, and mouse hover restoration.
  {
    for (const kind of ['ctrlDragging', 'ctrlSubThreshold', 'shiftIn', 'shiftOut'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
      const docUp = (e: Event) => {
        if (kind === 'shiftIn') {
          subEnv.surface.rect = {
            left: 10,
            top: 0,
            right: 610,
            bottom: 600,
            width: 600,
            height: 600,
          } as DOMRect;
        } else if (kind === 'shiftOut') {
          subEnv.surface.rect = {
            left: -10,
            top: 0,
            right: 590,
            bottom: 600,
            width: 600,
            height: 600,
          } as DOMRect;
        }
        e.stopPropagation();
      };
      subEnv.doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        const startX = kind.startsWith('shift') ? 590 : 40;
        const anchor = subCam.unproject(startX, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', startX, 200, 1);
        const moveX = kind === 'ctrlDragging' ? 60 : kind === 'ctrlSubThreshold' ? 43 : 592;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', moveX, 200, 1);
        const upX = kind === 'shiftIn' ? 605 : kind === 'shiftOut' ? 595 : 70;
        const { event: upEv } = makePtrEvent('pointerup', upX, 200, 1, subEnv.surface, {
          buttons: 0,
          ctrlKey: kind.startsWith('ctrl'),
        });
        subEnv.win.dispatch(upEv, true);
        subEnv.doc.dispatch(upEv, true);
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'lostpointercapture', upX, 200, 1, {
          buttons: 0,
        });
        const expectedX = kind === 'shiftOut' ? 590 : upX;
        expect(
          subCam.project(anchor.u, anchor.v, 0, { x: 0, y: 0 }).x,
          `stopped-up-parity-${kind}`,
        ).toBeCloseTo(expectedX, 4);
      } finally {
        subEnv.doc.removeEventListener('pointerup', docUp, { capture: true });
        subNav.dispose();
      }
    }

    for (const variant of ['deliveredMove', 'stoppedMove', 'preventedUp'] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `stopped-up-hover-${variant}`, {
        placement: {
          baseKey: `stopped-up-hover-${variant}`,
          canMove: () => false,
        },
      });
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const { ctrl, adapter, slotCenter } = makeHarness(env, () => scene, cam);
      let stopMove = false;
      const docMove = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      const docUp = (e: Event) => {
        if (variant === 'preventedUp') {
          e.preventDefault();
        }
        e.stopPropagation();
      };
      doc.addEventListener('pointermove', docMove, { capture: true });
      doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `stopped-up-hover-init-${variant}`).toBe('n0');
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        stopMove = variant === 'stoppedMove';
        sendFull(win, doc, surface, 'pointermove', p0Mid.x + 8, p0Mid.y, 1);
        stopMove = false;
        const { event: upEv } = makePtrEvent('pointerup', p0Mid.x + 12, p0Mid.y, 1, surface, {
          buttons: 0,
        });
        win.dispatch(upEv, true);
        doc.dispatch(upEv, true);
        sendFull(win, doc, surface, 'lostpointercapture', p0Mid.x + 12, p0Mid.y, 1, {
          buttons: 0,
        });
        expect(ctrl.hoveredId, `stopped-up-hover-after-${variant}`).toBe(
          variant === 'preventedUp' ? null : 'n0',
        );
      } finally {
        doc.removeEventListener('pointermove', docMove, { capture: true });
        doc.removeEventListener('pointerup', docUp, { capture: true });
        adapter.dispose();
      }
    }

    for (const mode of ['allowed', 'preventDoc', 'preventBeforeCapture', 'collapsed'] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `stopped-up-prog-hover-${mode}`, {
        placement: {
          baseKey: `stopped-up-prog-hover-${mode}`,
          canMove: () => false,
        },
      });
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const { ctrl, presentation, adapter, slotCenter } = makeHarness(env, () => scene, cam);
      const stepFrame = () => {
        const hit = adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          presentation.prepare(undefined, hit);
          presentation.commit();
        }
        adapter.commitHover();
      };
      const docUp = (e: Event) => {
        ctrl.setHover('n2', 'programmatic');
        if (mode === 'preventDoc') {
          e.preventDefault();
        }
        e.stopPropagation();
      };
      doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `stopped-up-prog-init-${mode}`).toBe('n0');
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        sendFull(win, doc, surface, 'pointermove', p0Mid.x + 8, p0Mid.y, 1);
        if (mode === 'collapsed') {
          const savedRect = surface.rect;
          surface.rect = {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            width: 0,
            height: 0,
          } as DOMRect;
          sendFull(win, doc, surface, 'pointermove', p0Mid.x + 10, p0Mid.y, 1);
          surface.rect = savedRect;
        }
        const beforeReleaseU = cam.centerU;
        const { event: upEv } = makePtrEvent('pointerup', p0Mid.x + 12, p0Mid.y, 1, surface, {
          buttons: 0,
        });
        if (mode === 'preventBeforeCapture') {
          upEv.preventDefault();
        }
        win.dispatch(upEv, true);
        doc.dispatch(upEv, true);
        sendFull(win, doc, surface, 'lostpointercapture', p0Mid.x + 12, p0Mid.y, 1, {
          buttons: 0,
        });
        if (mode === 'collapsed') {
          expect(cam.centerU, 'stopped-up-prog-collapsed-no-pan').toBeCloseTo(beforeReleaseU, 4);
        }
        expect(ctrl.hoveredId, `stopped-up-prog-after-loss-${mode}`).toBe('n2');
        cam.panBy(1, 0);
        stepFrame();
        expect(ctrl.hoveredId, `stopped-up-prog-after-pan-${mode}`).toBe(
          mode === 'allowed' || mode === 'collapsed' ? 'n0' : 'n2',
        );
      } finally {
        doc.removeEventListener('pointerup', docUp, { capture: true });
        adapter.dispose();
      }
    }
  }

  // (26) Pinch must recover on 1->2 immediately after 0x0 restore without moving finger 1,
  //      and a stopped move before 0x0 must preserve its viewport position across recovery.
  {
    const subCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    try {
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 30, 200, 1, {
        pointerType: 'touch',
      });
      const savedRect = subEnv.surface.rect;
      subEnv.surface.rect = {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      } as DOMRect;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 40, 200, 1, {
        pointerType: 'touch',
      });
      subEnv.surface.rect = savedRect;
      const anchorA = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
        pointerType: 'touch',
      });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 130, 200, 2, {
        pointerType: 'touch',
      });
      expect(subCam.zoom, 'one-to-two-after-zero-zoom').toBeCloseTo(48, 4);
      expect(
        subCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
        'one-to-two-after-zero-anchorA',
      ).toBeCloseTo(40, 4);
    } finally {
      subNav.dispose();
    }

    for (const follow of ['pinch', 'release'] as const) {
      const subCam2 = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv2 = makeEnv();
      const subNav2 = attachViewportNavigation(subEnv2.surface as unknown as HTMLElement, subCam2);
      let stopMove = false;
      const docMove = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      subEnv2.doc.addEventListener('pointermove', docMove, { capture: true });
      try {
        sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
        });
        sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointerdown', 100, 200, 2, {
          pointerType: 'touch',
        });
        stopMove = true;
        sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointermove', 140, 200, 2, {
          pointerType: 'touch',
        });
        stopMove = false;
        const savedRect = subEnv2.surface.rect;
        subEnv2.surface.rect = {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect;
        sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointermove', 45, 200, 1, {
          pointerType: 'touch',
        });
        subEnv2.surface.rect = savedRect;
        sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointermove', 50, 200, 1, {
          pointerType: 'touch',
        });
        const anchorB = subCam2.unproject(140, 200, 0, { u: 0, v: 0, z: 0 });
        if (follow === 'pinch') {
          const zBefore = subCam2.zoom;
          sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointermove', 60, 200, 1, {
            pointerType: 'touch',
          });
          expect(subCam2.zoom / zBefore, 'stopped-pre-zero-pinch-ratio').toBeCloseTo(80 / 90, 4);
          expect(
            subCam2.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
            'stopped-pre-zero-pinch-anchorB',
          ).toBeCloseTo(140, 4);
        } else {
          sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointerup', 50, 200, 1, {
            pointerType: 'touch',
            buttons: 0,
          });
          sendFull(subEnv2.win, subEnv2.doc, subEnv2.surface, 'pointerup', 140, 200, 2, {
            pointerType: 'touch',
            buttons: 0,
          });
          expect(
            subCam2.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
            'stopped-pre-zero-release-no-jump',
          ).toBeCloseTo(140, 4);
        }
      } finally {
        subEnv2.doc.removeEventListener('pointermove', docMove, { capture: true });
        subNav2.dispose();
      }
    }

    for (const viewMode of ['plan', 'isometric'] as const) {
      for (const preventMove of [false, true]) {
        const subCam3 = createViewportCamera({
          mode: viewMode,
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv3 = makeEnv();
        const subNav3 = attachViewportNavigation(
          subEnv3.surface as unknown as HTMLElement,
          subCam3,
        );
        let stopMove = false;
        const docMove = (e: Event) => {
          if (stopMove) {
            if (preventMove) {
              e.preventDefault();
            }
            e.stopPropagation();
          }
        };
        subEnv3.doc.addEventListener('pointermove', docMove, { capture: true });
        try {
          sendFull(subEnv3.win, subEnv3.doc, subEnv3.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv3.win, subEnv3.doc, subEnv3.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          stopMove = true;
          sendFull(subEnv3.win, subEnv3.doc, subEnv3.surface, 'pointermove', 140, 200, 2, {
            pointerType: 'touch',
          });
          stopMove = false;
          const savedRect = subEnv3.surface.rect;
          subEnv3.surface.rect = {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            width: 0,
            height: 0,
          } as DOMRect;
          sendFull(subEnv3.win, subEnv3.doc, subEnv3.surface, 'pointerup', 40, 200, 1, {
            pointerType: 'touch',
            buttons: 0,
          });
          subEnv3.surface.rect = savedRect;
          const anchorB = subCam3.unproject(140, 200, 0, { u: 0, v: 0, z: 0 });
          const zBefore = subCam3.zoom;
          sendFull(subEnv3.win, subEnv3.doc, subEnv3.surface, 'pointerdown', 50, 200, 3, {
            pointerType: 'touch',
          });
          sendFull(subEnv3.win, subEnv3.doc, subEnv3.surface, 'pointermove', 60, 200, 3, {
            pointerType: 'touch',
          });
          expect(
            subCam3.zoom / zBefore,
            `zero-up-preserves-stationary-${viewMode}-${preventMove}-zoom`,
          ).toBeCloseTo(80 / 90, 4);
          expect(
            subCam3.project(anchorB.u, anchorB.v, 0, { x: 0, y: 0 }).x,
            `zero-up-preserves-stationary-${viewMode}-${preventMove}-anchorB`,
          ).toBeCloseTo(140, 4);
        } finally {
          subEnv3.doc.removeEventListener('pointermove', docMove, { capture: true });
          subNav3.dispose();
        }
      }
    }

    for (const viewMode of ['plan', 'isometric'] as const) {
      for (const endType of ['stoppedUp', 'cancel', 'loss'] as const) {
        const subCam4 = createViewportCamera({
          mode: viewMode,
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 60,
        });
        const subEnv4 = makeEnv();
        const subNav4 = attachViewportNavigation(
          subEnv4.surface as unknown as HTMLElement,
          subCam4,
        );
        const savedRect = subEnv4.surface.rect;
        const zeroRect = {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect;
        const docUp = (e: Event) => {
          if (endType === 'stoppedUp') {
            subEnv4.surface.rect = zeroRect;
            e.stopPropagation();
          }
        };
        subEnv4.doc.addEventListener('pointerup', docUp, { capture: true });
        try {
          sendFull(subEnv4.win, subEnv4.doc, subEnv4.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
          });
          sendFull(subEnv4.win, subEnv4.doc, subEnv4.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
          });
          const anchor1 = subCam4.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
          if (endType === 'stoppedUp') {
            const { event: upEv } = makePtrEvent('pointerup', 100, 200, 2, subEnv4.surface, {
              pointerType: 'touch',
              buttons: 0,
            });
            subEnv4.win.dispatch(upEv, true);
            subEnv4.doc.dispatch(upEv, true);
            sendFull(subEnv4.win, subEnv4.doc, subEnv4.surface, 'lostpointercapture', 100, 200, 2, {
              pointerType: 'touch',
              buttons: 0,
            });
          } else {
            subEnv4.surface.rect = zeroRect;
            sendFull(
              subEnv4.win,
              subEnv4.doc,
              subEnv4.surface,
              endType === 'cancel' ? 'pointercancel' : 'lostpointercapture',
              100,
              200,
              2,
              { pointerType: 'touch', buttons: 0 },
            );
          }
          subEnv4.surface.rect = savedRect;
          sendFull(subEnv4.win, subEnv4.doc, subEnv4.surface, 'pointermove', 80, 200, 1, {
            pointerType: 'touch',
          });
          expect(
            subCam4.project(anchor1.u, anchor1.v, 0, { x: 0, y: 0 }).x,
            `two-to-one-zero-rebases-first-move-${viewMode}-${endType}`,
          ).toBeCloseTo(40, 4);
          sendFull(subEnv4.win, subEnv4.doc, subEnv4.surface, 'pointermove', 90, 200, 1, {
            pointerType: 'touch',
          });
          expect(
            subCam4.project(anchor1.u, anchor1.v, 0, { x: 0, y: 0 }).x,
            `two-to-one-zero-pans-only-second-step-${viewMode}-${endType}`,
          ).toBeCloseTo(50, 4);
        } finally {
          subEnv4.doc.removeEventListener('pointerup', docUp, { capture: true });
          subNav4.dispose();
        }
      }
    }
  }

  // (27) Explicit scene replacement (input.reset(false)) between capture and surface must
  //      preserve WeakRef event veto tracking so nested hover frames keep programmatic setHover().
  for (const kind of [
    'dragMove',
    'armedMove',
    'choiceUp',
    'armedUp',
    'lockedMove',
    'lockedUp',
    'idleMove',
    'idleUp',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const editable = !kind.startsWith('locked');
    const scene = prepareScene(packScene(graph), world, `reset-false-veto-${kind}`, {
      placement: {
        baseKey: `reset-false-veto-${kind}`,
        canMove: () => editable,
        canSwap: () => editable,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, presentation, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const stepNested = (visibilityChanged: boolean) => {
      const hit = adapter.prepareHover(cam, 'full', visibilityChanged);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    let intercept = false;
    let ran = false;
    const onDoc = (e: Event) => {
      if (!intercept) {
        return;
      }
      intercept = false;
      ran = true;
      e.preventDefault();
      adapter.reset(false);
      ctrl.setHover('n2', 'programmatic');
      stepNested(true);
    };
    const isUp =
      kind === 'choiceUp' || kind === 'armedUp' || kind === 'lockedUp' || kind === 'idleUp';
    doc.addEventListener(isUp ? 'pointerup' : 'pointermove', onDoc, {
      capture: true,
    });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p3 = slotCenter('n3');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      const p3Mid = { x: p3.x + 10, y: p3.y + 10 };
      if (kind === 'dragMove') {
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1);
        adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        intercept = true;
        sendFull(win, doc, surface, 'pointermove', p3Mid.x, p3Mid.y, 1);
      } else if (kind === 'armedMove') {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        stepNested(false);
        intercept = true;
        sendFull(win, doc, surface, 'pointermove', p3Mid.x, p3Mid.y, 1, { buttons: 0 });
      } else if (kind === 'choiceUp') {
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
        adapter.placement.commit();
        adapter.placement.flush();
        sendFull(win, doc, surface, 'pointerdown', p1Mid.x, p1Mid.y, 1);
        intercept = true;
        sendFull(win, doc, surface, 'pointerup', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      } else if (kind === 'armedUp') {
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `reset-false-veto-init-${kind}`).toBe('n1');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        intercept = true;
        const { event: ev } = makePtrEvent('pointerup', p1Mid.x + 1, p1Mid.y, 1, surface, {
          buttons: 0,
        });
        Object.defineProperty(ev, 'eventPhase', { value: 1, configurable: true });
        win.dispatch(ev, true);
        doc.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 2, configurable: true });
        surface.dispatch(ev, false);
      } else if (kind === 'idleMove' || kind === 'idleUp') {
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `reset-false-veto-init-${kind}`).toBe('n1');
        intercept = true;
        const { event: ev } = makePtrEvent(
          kind === 'idleMove' ? 'pointermove' : 'pointerup',
          p1Mid.x + 1,
          p1Mid.y,
          1,
          surface,
          { buttons: 0 },
        );
        Object.defineProperty(ev, 'eventPhase', { value: 1, configurable: true });
        win.dispatch(ev, true);
        doc.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 2, configurable: true });
        surface.dispatch(ev, false);
      } else {
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `reset-false-veto-init-${kind}`).toBe('n1');
        sendFull(win, doc, surface, 'pointerdown', p1Mid.x, p1Mid.y, 1);
        intercept = true;
        if (kind === 'lockedMove') {
          sendFull(win, doc, surface, 'pointermove', p1Mid.x + 1, p1Mid.y, 1);
        } else {
          sendFull(win, doc, surface, 'pointerup', p1Mid.x + 1, p1Mid.y, 1, { buttons: 0 });
        }
      }
      expect(ran, `reset-false-veto-ran-${kind}`).toBe(true);
      expect(ctrl.hoveredId, `reset-false-veto-hover-${kind}`).toBe('n2');
      cam.panBy(1, 0);
      stepNested(true);
      expect(ctrl.hoveredId, `reset-false-veto-after-pan-${kind}`).toBe('n2');
    } finally {
      doc.removeEventListener(isUp ? 'pointerup' : 'pointermove', onDoc, {
        capture: true,
      });
      adapter.dispose();
    }
  }

  // Deferred first frame after GC must keep programmatic hover on prevented idle move/up after reset(false).
  for (const kind of ['idleMove', 'idleUp'] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `reset-false-gc-veto-${kind}`, {
      placement: {
        baseKey: `reset-false-gc-veto-${kind}`,
        canMove: () => false,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, presentation, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const stepFrame = () => {
      const hit = adapter.prepareHover(cam, 'full', true);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    let intercept = false;
    const onDoc = (e: Event) => {
      if (!intercept) {
        return;
      }
      intercept = false;
      e.preventDefault();
      adapter.reset(false);
      ctrl.setHover('n2', 'programmatic');
    };
    const evType = kind === 'idleMove' ? 'pointermove' : 'pointerup';
    doc.addEventListener(evType, onDoc, { capture: true });
    try {
      const p1 = slotCenter('n1');
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      expect(ctrl.hoveredId, `reset-false-gc-init-${kind}`).toBe('n1');
      const dispatchAndRelease = () => {
        intercept = true;
        const { event: ev } = makePtrEvent(evType, p1Mid.x + 1, p1Mid.y, 1, surface, {
          buttons: 0,
        });
        const ref = new WeakRef(ev);
        Object.defineProperty(ev, 'eventPhase', { value: 1, configurable: true });
        win.dispatch(ev, true);
        doc.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 2, configurable: true });
        surface.dispatch(ev, false);
        return ref;
      };
      const evRef = dispatchAndRelease();
      for (let i = 0; i < 4 && evRef.deref() !== undefined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        runGc();
      }
      expect(evRef.deref(), `reset-false-gc-collected-${kind}`).toBeUndefined();
      stepFrame();
      expect(ctrl.hoveredId, `reset-false-gc-after-frame-${kind}`).toBe('n2');
      cam.panBy(1, 0);
      stepFrame();
      expect(ctrl.hoveredId, `reset-false-gc-after-pan-${kind}`).toBe('n2');
    } finally {
      doc.removeEventListener(evType, onDoc, { capture: true });
      adapter.dispose();
    }
  }

  // (28) Transparent Proxy and Object.create camera wrappers preserve atomic pinch behavior.
  for (const wrapper of ['proxy', 'proto'] as const) {
    const navBox: { current?: ReturnType<typeof attachViewportNavigation> } = {};
    let disposeNext = false;
    const baseCam = createViewportCamera({
      mode: 'plan',
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 32,
      invalidate() {
        if (disposeNext) {
          disposeNext = false;
          navBox.current?.dispose();
        }
      },
    });
    const wrappedCam =
      wrapper === 'proxy' ? new Proxy(baseCam, {}) : (Object.create(baseCam) as typeof baseCam);
    const subEnv = makeEnv();
    navBox.current = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, wrappedCam);
    try {
      const anchorA = baseCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
      });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
        pointerType: 'touch',
      });
      disposeNext = true;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 140, 200, 2, {
        pointerType: 'touch',
      });
      expect(baseCam.zoom, `wrapped-camera-pinch-zoom-${wrapper}`).toBeCloseTo(160 / 3, 4);
      expect(
        baseCam.project(anchorA.u, anchorA.v, 0, { x: 0, y: 0 }).x,
        `wrapped-camera-pinch-anchorA-${wrapper}`,
      ).toBeCloseTo(40, 4);
    } finally {
      navBox.current.dispose();
    }
  }

  // (29) A previous prevented silent move must not block hover re-hit-test on a later allowed silent move.
  for (const follow of ['move', 'down'] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `stale-prevented-silent-${follow}`, {
      placement: {
        baseKey: `stale-prevented-silent-${follow}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, presentation, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const stepFrame = () => {
      const hit = adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    let phase: 'none' | 'prevent' | 'allow' = 'none';
    const docMove = (e: Event) => {
      if (phase === 'prevent') {
        e.preventDefault();
        ctrl.setHover('n2', 'programmatic');
        if (follow === 'down') {
          e.stopPropagation();
        }
      } else if (phase === 'allow' && follow === 'move') {
        ctrl.setHover('n3', 'programmatic');
      }
    };
    const docDown = () => {
      if (phase === 'allow' && follow === 'down') {
        ctrl.setHover('n3', 'programmatic');
      }
    };
    doc.addEventListener('pointermove', docMove, { capture: true });
    doc.addEventListener('pointerdown', docDown, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      phase = 'prevent';
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      phase = 'none';
      expect(ctrl.hoveredId, `stale-silent-after-prevent-${follow}`).toBe('n2');
      runtime.editor!.cancel();
      phase = 'allow';
      if (follow === 'move') {
        sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
      } else {
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
      }
      phase = 'none';
      expect(ctrl.hoveredId, `stale-silent-after-allow-${follow}`).toBe('n3');
      cam.panBy(1, 0);
      stepFrame();
      expect(ctrl.hoveredId, `stale-silent-rehit-after-pan-${follow}`).toBe('n0');
      if (follow === 'down') {
        sendFull(win, doc, surface, 'pointercancel', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
      }
    } finally {
      doc.removeEventListener('pointermove', docMove, { capture: true });
      doc.removeEventListener('pointerdown', docDown, { capture: true });
      adapter.dispose();
    }
  }

  // (30) Revoked pending capture on a stationary second contact must not pinch when the first contact moves or releases.
  for (const mode of ['standalone', 'runtime'] as const) {
    for (const variant of ['move', 'stoppedMove', 'stoppedUp'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 32,
      });
      const subEnv = makeEnv();
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `revoked-second-${mode}-${variant}`, {
        placement: {
          baseKey: `revoked-second-${mode}-${variant}`,
          canMove: () => false,
        },
      });
      const subHandle =
        mode === 'standalone'
          ? attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam)
          : makeHarness(subEnv, () => scene, subCam).adapter;
      let stopFirst = false;
      const docStop = (e: Event) => {
        if (stopFirst) {
          e.stopPropagation();
        }
      };
      subEnv.doc.addEventListener('pointermove', docStop, { capture: true });
      subEnv.doc.addEventListener('pointerup', docStop, { capture: true });
      try {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 30, 200, 1, {
          pointerType: 'touch',
          isTrusted: true,
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 40, 200, 1, {
          pointerType: 'touch',
          isTrusted: true,
        });
        const anchor1 = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
        });
        // Parent releases pending capture of the second contact before gotpointercapture.
        subEnv.surface.releasePointerCapture(2);
        if (variant === 'stoppedMove') {
          stopFirst = true;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
            pointerType: 'touch',
            isTrusted: true,
          });
          stopFirst = false;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
            pointerType: 'touch',
            isTrusted: true,
          });
        } else if (variant === 'stoppedUp') {
          stopFirst = true;
          const { event: upEv } = makePtrEvent('pointerup', 60, 200, 1, subEnv.surface, {
            pointerType: 'touch',
            isTrusted: true,
            buttons: 0,
          });
          subEnv.win.dispatch(upEv, true);
          subEnv.doc.dispatch(upEv, true);
          stopFirst = false;
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'lostpointercapture', 60, 200, 1, {
            pointerType: 'touch',
            isTrusted: true,
            buttons: 0,
          });
        } else {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 60, 200, 1, {
            pointerType: 'touch',
            isTrusted: true,
          });
        }
        expect(subCam.zoom, `revoked-second-zoom-${mode}-${variant}`).toBeCloseTo(32, 4);
        expect(
          subCam.project(anchor1.u, anchor1.v, 0, { x: 0, y: 0 }).x,
          `revoked-second-pan-${mode}-${variant}`,
        ).toBeCloseTo(60, 4);
      } finally {
        subEnv.doc.removeEventListener('pointermove', docStop, { capture: true });
        subEnv.doc.removeEventListener('pointerup', docStop, { capture: true });
        subHandle.dispose();
      }
    }
  }

  // (31) Normal read-only pan pointermove reads pointer.size() and pointer.scale() once per phase.
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'pan-size-scale-budget', {
      placement: {
        baseKey: 'pan-size-scale-budget',
        canMove: () => false,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { controller: ctrl } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapter.recordHover(id, settle, hidden),
    );
    let sizeCalls = 0;
    let scaleCalls = 0;
    const adapter: ReturnType<typeof attachRuntimeInput> = attachRuntimeInput(
      surface as unknown as HTMLElement,
      cam,
      {
        canvas: env.canvas as unknown as HTMLCanvasElement,
        controller: ctrl,
        placement: {
          scene: () => scene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: () => 'denied',
          preview: { revision: 0 },
          checkSwap: () => 'denied',
          swap: () => ({ ok: false, reason: 'denied', revision: 0 }),
          move: () => ({ ok: false, reason: 'denied', revision: 0 }),
          invalidate() {},
        },
        size: () => {
          sizeCalls++;
          return { width: surface.rect.width, height: surface.rect.height };
        },
        scale: () => {
          scaleCalls++;
          return { x: 1, y: 1 };
        },
        zoomAt(x, y, factor) {
          cam.zoomAt(x, y, factor);
        },
        view: () => cam,
        presentedView: () => cam,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick: () => true,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(scene, cam, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    try {
      sendFull(win, doc, surface, 'pointerdown', 40, 200, 1);
      sizeCalls = 0;
      scaleCalls = 0;
      sendFull(win, doc, surface, 'pointermove', 52, 200, 1);
      expect(sizeCalls, 'pan-move-size-calls').toBe(2);
      expect(scaleCalls, 'pan-move-scale-calls').toBe(2);
    } finally {
      adapter.dispose();
    }
  }

  // (32) Revoking contacts[0] pending capture between capture and surface pointerup of contacts[1]
  //      must keep both final pan and mouse hover settlement, and down() must prune lost pending contacts.
  {
    for (const mode of ['standalone', 'runtime'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const subEnv = makeEnv();
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `mid-up-prune-first-${mode}`, {
        placement: {
          baseKey: `mid-up-prune-first-${mode}`,
          canMove: () => false,
        },
      });
      const subHandle =
        mode === 'standalone'
          ? attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam)
          : makeHarness(subEnv, () => scene, subCam).adapter;
      let stopMove = false;
      let releaseFirstOnUp = false;
      const docMove = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      const docUp = () => {
        if (releaseFirstOnUp) {
          releaseFirstOnUp = false;
          subEnv.surface.releasePointerCapture(1);
        }
      };
      subEnv.doc.addEventListener('pointermove', docMove, { capture: true });
      subEnv.doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
          isTrusted: true,
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
        });
        const anchor2 = subCam.unproject(100, 200, 0, { u: 0, v: 0, z: 0 });
        stopMove = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
        });
        stopMove = false;
        releaseFirstOnUp = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerup', 120, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
          buttons: 0,
        });
        expect(
          subCam.project(anchor2.u, anchor2.v, 0, { x: 0, y: 0 }).x,
          `mid-up-prune-first-pan-${mode}`,
        ).toBeCloseTo(120, 4);
      } finally {
        subEnv.doc.removeEventListener('pointermove', docMove, { capture: true });
        subEnv.doc.removeEventListener('pointerup', docUp, { capture: true });
        subHandle.dispose();
      }
    }

    // Mouse variant: revoking contacts[0] between capture and surface pointerup restores hover.
    {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, 'mid-up-prune-mouse-hover', {
        placement: {
          baseKey: 'mid-up-prune-mouse-hover',
          canMove: () => false,
        },
      });
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const { ctrl, adapter, slotCenter } = makeHarness(env, () => scene, cam);
      const docUp = () => {
        surface.releasePointerCapture(1);
      };
      doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        sendFull(win, doc, surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
          isTrusted: true,
        });
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 2, {
          pointerType: 'mouse',
          isTrusted: true,
        });
        expect(ctrl.hoveredId, 'mid-up-prune-mouse-cleared').toBeNull();
        sendFull(win, doc, surface, 'pointerup', p0Mid.x, p0Mid.y, 2, {
          pointerType: 'mouse',
          isTrusted: true,
          buttons: 0,
        });
        expect(ctrl.hoveredId, 'mid-up-prune-mouse-restored').toBe('n0');
      } finally {
        doc.removeEventListener('pointerup', docUp, { capture: true });
        adapter.dispose();
      }
    }

    // Revoked pending capture on finger 2 must be pruned on finger 3 down() so [1, 3] pinch cleanly.
    for (const viewMode of ['plan', 'isometric'] as const) {
      for (const mode of ['standalone', 'runtime'] as const) {
        const subCam = createViewportCamera({
          mode: viewMode,
          centerU: 0,
          centerV: 0,
          widthCss: 600,
          heightCss: 600,
          zoom: 32,
        });
        const subEnv = makeEnv();
        const graph = layoutGraph(
          {
            containers: [{ id: 'root', parentId: null }],
            nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
            landmarks: [],
            edges: [],
          },
          { minFreeSlots: 1 },
        );
        const scene = prepareScene(
          packScene(graph),
          world,
          `down-prunes-lost-${viewMode}-${mode}`,
          {
            placement: {
              baseKey: `down-prunes-lost-${viewMode}-${mode}`,
              canMove: () => false,
            },
          },
        );
        const subHandle =
          mode === 'standalone'
            ? attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam)
            : makeHarness(subEnv, () => scene, subCam).adapter;
        try {
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
            pointerType: 'touch',
            isTrusted: true,
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
            pointerType: 'touch',
            isTrusted: true,
          });
          subEnv.surface.releasePointerCapture(2);
          const anchor3 = subCam.unproject(140, 200, 0, { u: 0, v: 0, z: 0 });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 140, 200, 3, {
            pointerType: 'touch',
            isTrusted: true,
          });
          sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 190, 200, 3, {
            pointerType: 'touch',
            isTrusted: true,
          });
          expect(subCam.zoom, `down-prunes-lost-zoom-${viewMode}-${mode}`).toBeCloseTo(48, 4);
          expect(
            subCam.project(anchor3.u, anchor3.v, 0, { x: 0, y: 0 }).x,
            `down-prunes-lost-anchor3-${viewMode}-${mode}`,
          ).toBeCloseTo(190, 4);
        } finally {
          subHandle.dispose();
        }
      }
    }
  }

  // (33) Programmatic swap between capture and surface of an idle pointermove must keep the new coordinates.
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'idle-move-programmatic-swap', {
      placement: {
        baseKey: 'idle-move-programmatic-swap',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, presentation, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const stepFrame = () => {
      const hit = adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    let triggerSwap = false;
    const docMove = () => {
      if (triggerSwap) {
        triggerSwap = false;
        expect(runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      }
    };
    doc.addEventListener('pointermove', docMove, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
      expect(ctrl.hoveredId, 'idle-move-swap-init').toBe('n0');
      triggerSwap = true;
      const { event: ev } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, surface, {
        buttons: 0,
      });
      Object.defineProperty(ev, 'eventPhase', { value: 1, configurable: true });
      win.dispatch(ev, true);
      doc.dispatch(ev, true);
      Object.defineProperty(ev, 'eventPhase', { value: 2, configurable: true });
      surface.dispatch(ev, false);
      stepFrame();
      expect(ctrl.hoveredId, 'idle-move-swap-after-move').toBe('n0');
      cam.panBy(1, 0);
      stepFrame();
      expect(ctrl.hoveredId, 'idle-move-swap-after-pan').toBe('n0');
    } finally {
      doc.removeEventListener('pointermove', docMove, { capture: true });
      adapter.dispose();
    }
  }

  // (34) A prevented idle move or up on a sibling surface in a shared closed ShadowRoot must not clear hover on surface A.
  for (const evType of ['pointermove', 'pointerup'] as const) {
    const envA = makeEnv();
    const { win, doc, surface: surfaceA, canvas: canvasA } = envA;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost);
    const surfaceB = new ShadowNode();
    surfaceB.ownerDocument = doc;
    surfaceB.rect = {
      left: 600,
      top: 0,
      right: 1200,
      bottom: 600,
      width: 600,
      height: 600,
    } as DOMRect;
    const canvasB = new ShadowNode();
    canvasB.ownerDocument = doc;
    canvasB.parentNode = surfaceB;
    Object.setPrototypeOf(surfaceA, ShadowNode.prototype);
    Object.setPrototypeOf(canvasA, ShadowNode.prototype);
    surfaceA.rootOverride = closedRoot;
    canvasA.rootOverride = closedRoot;
    surfaceB.rootOverride = closedRoot;
    canvasB.rootOverride = closedRoot;
    closedRoot.elementFromPoint = ((x: number) =>
      x < 600 ? canvasA : canvasB) as unknown as () => MockEl | null;
    closedRoot.hitTarget = canvasA;

    const graphA = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const sceneA = prepareScene(packScene(graphA), world, `closed-shadow-a-${evType}`, {
      placement: {
        baseKey: `closed-shadow-a-${evType}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const camA = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harnessA = makeHarness(envA, () => sceneA, camA);
    const envB = { win: winWithNode, doc, surface: surfaceB, canvas: canvasB };
    const camB = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const sceneB = prepareScene(packScene(graphA), world, `closed-shadow-b-${evType}`, {
      placement: { baseKey: `closed-shadow-b-${evType}`, canMove: () => false },
    });
    const harnessB = makeHarness(envB, () => sceneB, camB);
    const stepFrameA = () => {
      const hit = harnessA.adapter.prepareHover(camA, 'full', false);
      if (hit !== undefined) {
        harnessA.presentation.prepare(undefined, hit);
        harnessA.presentation.commit();
      }
      harnessA.adapter.commitHover();
    };
    const preventB = (e: Event) => {
      e.preventDefault();
    };
    surfaceB.addEventListener(evType, preventB, { capture: true });
    try {
      const p0 = harnessA.slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      sendFull(winWithNode, doc, surfaceA, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harnessA.ctrl.hoveredId, `closed-shadow-init-${evType}`).toBe('n0');
      const { event: evB } = makePtrEvent(evType, 750, 200, 2, surfaceB, {
        pointerType: 'pen',
        buttons: 0,
      });
      // At window/document capture, closed ShadowRoot retargets target to the shared shadow host.
      Object.defineProperty(evB, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(evB, true);
      doc.dispatch(evB, true);
      Object.defineProperty(evB, 'target', { value: surfaceB, configurable: true });
      surfaceB.dispatch(evB, true);
      surfaceB.dispatch(evB, false);
      expect(harnessA.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      stepFrameA();
      expect(harnessA.ctrl.hoveredId, `closed-shadow-after-swap-${evType}`).toBe('n1');
    } finally {
      surfaceB.removeEventListener(evType, preventB, { capture: true });
      harnessA.adapter.dispose();
      harnessB.adapter.dispose();
    }
  }

  // Captured pointerup on sibling surface B (or non-StrateGL sibling element) physically over A in a closed ShadowRoot.
  for (const siblingKind of ['surface', 'element'] as const) {
    const envA = makeEnv();
    const { win, doc, surface: surfaceA, canvas: canvasA } = envA;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost);
    const surfaceB = new ShadowNode();
    surfaceB.ownerDocument = doc;
    surfaceB.rect = {
      left: 600,
      top: 0,
      right: 1200,
      bottom: 600,
      width: 600,
      height: 600,
    } as DOMRect;
    const canvasB = new ShadowNode();
    canvasB.ownerDocument = doc;
    canvasB.parentNode = surfaceB;
    Object.setPrototypeOf(surfaceA, ShadowNode.prototype);
    Object.setPrototypeOf(canvasA, ShadowNode.prototype);
    surfaceA.rootOverride = closedRoot;
    canvasA.rootOverride = closedRoot;
    surfaceB.rootOverride = closedRoot;
    canvasB.rootOverride = closedRoot;
    closedRoot.elementFromPoint = ((x: number) =>
      x < 600 ? canvasA : canvasB) as unknown as () => MockEl | null;
    closedRoot.hitTarget = canvasA;

    const graphA = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const sceneA = prepareScene(packScene(graphA), world, `closed-captured-a-${siblingKind}`, {
      placement: {
        baseKey: `closed-captured-a-${siblingKind}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const camA = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harnessA = makeHarness(envA, () => sceneA, camA);
    const camB = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const sceneB = prepareScene(packScene(graphA), world, `closed-captured-b-${siblingKind}`, {
      placement: { baseKey: `closed-captured-b-${siblingKind}`, canMove: () => false },
    });
    const harnessB =
      siblingKind === 'surface'
        ? makeHarness(
            { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
            () => sceneB,
            camB,
          )
        : undefined;
    const stepFrameA = () => {
      const hit = harnessA.adapter.prepareHover(camA, 'full', false);
      if (hit !== undefined) {
        harnessA.presentation.prepare(undefined, hit);
        harnessA.presentation.commit();
      }
      harnessA.adapter.commitHover();
    };
    const preventB = (e: Event) => {
      e.preventDefault();
    };
    surfaceB.addEventListener('pointerup', preventB, { capture: true });
    try {
      const p0 = harnessA.slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      if (siblingKind === 'surface') {
        const { event: downB } = makePtrEvent('pointerdown', 750, 200, 2, surfaceB, {
          pointerType: 'pen',
        });
        Object.defineProperty(downB, 'target', { value: shadowHost, configurable: true });
        winWithNode.dispatch(downB, true);
        doc.dispatch(downB, true);
        Object.defineProperty(downB, 'target', { value: surfaceB, configurable: true });
        surfaceB.dispatch(downB, true);
        surfaceB.dispatch(downB, false);
        expect(surfaceB.hasPointerCapture(2)).toBe(true);
      } else {
        surfaceB.setPointerCapture(2);
      }
      sendFull(winWithNode, doc, surfaceA, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harnessA.ctrl.hoveredId, `closed-captured-init-${siblingKind}`).toBe('n0');
      // Captured pen lifts physically over A (x=330), still targeted to B.
      const { event: upB } = makePtrEvent('pointerup', 330, 200, 2, surfaceB, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(upB, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upB, true);
      doc.dispatch(upB, true);
      Object.defineProperty(upB, 'target', { value: surfaceB, configurable: true });
      if (siblingKind === 'element') {
        closedRoot.dispatch(upB, true);
      }
      surfaceB.dispatch(upB, true);
      surfaceB.dispatch(upB, false);
      expect(harnessA.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      stepFrameA();
      expect(harnessA.ctrl.hoveredId, `closed-captured-after-swap-${siblingKind}`).toBe('n1');
    } finally {
      surfaceB.removeEventListener('pointerup', preventB, { capture: true });
      harnessA.adapter.dispose();
      harnessB?.adapter.dispose();
    }
  }

  // (35) Calling editor.begin() between capture and surface of an allowed idle pointermove keeps the new coordinates.
  for (const viewMode of ['plan', 'isometric'] as const) {
    for (const withHostHover of [false, true]) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(
        packScene(graph),
        world,
        `idle-move-begin-${viewMode}-${withHostHover}`,
        {
          placement: {
            baseKey: `idle-move-begin-${viewMode}-${withHostHover}`,
            canMove: () => true,
            canSwap: () => true,
          },
        },
      );
      const cam = createViewportCamera({
        mode: viewMode,
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const { ctrl, presentation, runtime, adapter, slotCenter } = makeHarness(
        env,
        () => scene,
        cam,
      );
      const stepFrame = () => {
        const hit = adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          presentation.prepare(undefined, hit);
          presentation.commit();
        }
        adapter.commitHover();
      };
      let triggerBegin = false;
      const docMove = () => {
        if (triggerBegin) {
          triggerBegin = false;
          if (withHostHover) {
            ctrl.setHover('n3', 'programmatic');
          }
          expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
        }
      };
      doc.addEventListener('pointermove', docMove, { capture: true });
      try {
        const p0 = slotCenter('n0');
        const p1 = slotCenter('n1');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
        sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
        expect(ctrl.hoveredId, `idle-begin-init-${viewMode}-${withHostHover}`).toBe('n0');
        triggerBegin = true;
        const { event: ev } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, surface, {
          buttons: 0,
        });
        Object.defineProperty(ev, 'eventPhase', { value: 1, configurable: true });
        win.dispatch(ev, true);
        doc.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 2, configurable: true });
        surface.dispatch(ev, false);
        if (withHostHover) {
          expect(ctrl.hoveredId, `idle-begin-kept-host-${viewMode}`).toBe('n3');
        }
        runtime.editor!.cancel();
        expect(runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        stepFrame();
        expect(ctrl.hoveredId, `idle-begin-after-swap-${viewMode}-${withHostHover}`).toBe('n0');
        cam.panBy(1, 0);
        stepFrame();
        expect(ctrl.hoveredId, `idle-begin-after-pan-${viewMode}-${withHostHover}`).toBe('n0');
      } finally {
        doc.removeEventListener('pointermove', docMove, { capture: true });
        adapter.dispose();
      }
    }
  }

  // (36) A prevented mouse pointermove on a sibling engine in the same window must not revoke hover on an armed engine.
  {
    const envA = makeEnv();
    const { win, doc, surface: surfaceA, canvas: canvasA } = envA;
    class DomNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const surfaceB = new DomNode();
    surfaceB.ownerDocument = doc;
    const canvasB = new DomNode();
    canvasB.ownerDocument = doc;
    canvasB.parentNode = surfaceB;
    Object.setPrototypeOf(surfaceA, DomNode.prototype);
    Object.setPrototypeOf(canvasA, DomNode.prototype);
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const sceneA = prepareScene(packScene(graph), world, 'armed-sibling-a', {
      placement: { baseKey: 'armed-sibling-a', canMove: () => true, canSwap: () => true },
    });
    const sceneB = prepareScene(packScene(graph), world, 'armed-sibling-b', {
      placement: { baseKey: 'armed-sibling-b', canMove: () => false },
    });
    const camA = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const camB = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harnessA = makeHarness(envA, () => sceneA, camA);
    const harnessB = makeHarness(
      { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
      () => sceneB,
      camB,
    );
    const stepFrameA = () => {
      const hit = harnessA.adapter.prepareHover(camA, 'full', false);
      if (hit !== undefined) {
        harnessA.presentation.prepare(undefined, hit);
        harnessA.presentation.commit();
      }
      harnessA.adapter.commitHover();
    };
    const preventB = (e: Event) => {
      e.preventDefault();
    };
    surfaceB.addEventListener('pointermove', preventB, { capture: true });
    try {
      const p0 = harnessA.slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      expect(harnessA.runtime.editor!.begin('n2')).toEqual({ ok: true });
      sendFull(winWithNode, doc, surfaceA, 'pointermove', p0Mid.x, p0Mid.y, 2, {
        pointerType: 'pen',
        buttons: 0,
      });
      expect(harnessA.ctrl.hoveredId, 'armed-sibling-init').toBe('n0');
      const { event: moveB } = makePtrEvent('pointermove', 120, 120, 1, surfaceB, {
        pointerType: 'mouse',
        buttons: 0,
      });
      winWithNode.dispatch(moveB, true);
      doc.dispatch(moveB, true);
      surfaceB.dispatch(moveB, true);
      surfaceB.dispatch(moveB, false);
      harnessA.runtime.editor!.cancel();
      expect(harnessA.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      stepFrameA();
      expect(harnessA.ctrl.hoveredId, 'armed-sibling-after-swap').toBe('n1');
    } finally {
      surfaceB.removeEventListener('pointermove', preventB, { capture: true });
      harnessA.adapter.dispose();
      harnessB.adapter.dispose();
    }
  }

  // (37) Revoked pending capture on finger 2 plus a prevented stopped move of finger 1 must still rebase at 0x0 on cancel.
  for (const viewMode of ['plan', 'isometric'] as const) {
    const subCam = createViewportCamera({
      mode: viewMode,
      centerU: 0,
      centerV: 0,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const subEnv = makeEnv();
    const subNav = attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam);
    const savedRect = subEnv.surface.rect;
    let intercept = false;
    const docMove = (e: Event) => {
      if (intercept) {
        intercept = false;
        e.preventDefault();
        e.stopPropagation();
      }
    };
    subEnv.doc.addEventListener('pointermove', docMove, { capture: true });
    try {
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
        pointerType: 'touch',
        isTrusted: true,
      });
      subEnv.surface.releasePointerCapture(2);
      const anchor1 = subCam.unproject(40, 200, 0, { u: 0, v: 0, z: 0 });
      intercept = true;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 50, 200, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      subEnv.surface.rect = {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      } as DOMRect;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointercancel', 100, 200, 2, {
        pointerType: 'touch',
        isTrusted: true,
        buttons: 0,
      });
      subEnv.surface.rect = savedRect;
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 80, 200, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      expect(
        subCam.project(anchor1.u, anchor1.v, 0, { x: 0, y: 0 }).x,
        `revoked-prevented-zero-rebase-${viewMode}`,
      ).toBeCloseTo(40, 4);
      sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 90, 200, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      expect(
        subCam.project(anchor1.u, anchor1.v, 0, { x: 0, y: 0 }).x,
        `revoked-prevented-zero-pan-${viewMode}`,
      ).toBeCloseTo(50, 4);
    } finally {
      subEnv.doc.removeEventListener('pointermove', docMove, { capture: true });
      subNav.dispose();
    }
  }

  // (38) Stopped pointerup when contacts[0] loses pending capture in doc-capture must still prune, pan, restore hover, and allow begin().
  {
    for (const mode of ['standalone', 'runtime'] as const) {
      const subCam = createViewportCamera({
        mode: 'plan',
        centerU: 0,
        centerV: 0,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const subEnv = makeEnv();
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `stopped-up-prune-first-${mode}`, {
        placement: { baseKey: `stopped-up-prune-first-${mode}`, canMove: () => false },
      });
      const subHandle =
        mode === 'standalone'
          ? attachViewportNavigation(subEnv.surface as unknown as HTMLElement, subCam)
          : makeHarness(subEnv, () => scene, subCam).adapter;
      let stopMove = false;
      let stopUp = false;
      const docMove = (e: Event) => {
        if (stopMove) {
          e.stopPropagation();
        }
      };
      const docUp = (e: Event) => {
        if (stopUp) {
          stopUp = false;
          subEnv.surface.releasePointerCapture(1);
          e.stopPropagation();
        }
      };
      subEnv.doc.addEventListener('pointermove', docMove, { capture: true });
      subEnv.doc.addEventListener('pointerup', docUp, { capture: true });
      try {
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 40, 200, 1, {
          pointerType: 'touch',
          isTrusted: true,
        });
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointerdown', 100, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
        });
        const anchor2 = subCam.unproject(100, 200, 0, { u: 0, v: 0, z: 0 });
        stopMove = true;
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'pointermove', 120, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
        });
        stopMove = false;
        stopUp = true;
        const { event: upEv } = makePtrEvent('pointerup', 140, 200, 2, subEnv.surface, {
          pointerType: 'touch',
          isTrusted: true,
          buttons: 0,
        });
        subEnv.win.dispatch(upEv, true);
        subEnv.doc.dispatch(upEv, true);
        sendFull(subEnv.win, subEnv.doc, subEnv.surface, 'lostpointercapture', 140, 200, 2, {
          pointerType: 'touch',
          isTrusted: true,
          buttons: 0,
        });
        expect(
          subCam.project(anchor2.u, anchor2.v, 0, { x: 0, y: 0 }).x,
          `stopped-up-prune-first-pan-${mode}`,
        ).toBeCloseTo(140, 4);
      } finally {
        subEnv.doc.removeEventListener('pointermove', docMove, { capture: true });
        subEnv.doc.removeEventListener('pointerup', docUp, { capture: true });
        subHandle.dispose();
      }
    }

    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'stopped-up-prune-mouse-begin', {
      placement: {
        baseKey: 'stopped-up-prune-mouse-begin',
        canMove: (id) => id === 'n2',
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const docUp = (e: Event) => {
      surface.releasePointerCapture(1);
      e.stopPropagation();
    };
    doc.addEventListener('pointerup', docUp, { capture: true });
    try {
      const p0 = slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      sendFull(win, doc, surface, 'pointerdown', 40, 200, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
      });
      const { event: upEv } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 2, surface, {
        pointerType: 'mouse',
        isTrusted: true,
        buttons: 0,
      });
      win.dispatch(upEv, true);
      doc.dispatch(upEv, true);
      sendFull(win, doc, surface, 'lostpointercapture', p0Mid.x, p0Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
        buttons: 0,
      });
      expect(ctrl.hoveredId, 'stopped-up-prune-mouse-hover').toBe('n0');
      expect(runtime.editor!.begin('n2'), 'stopped-up-prune-begin').toEqual({ ok: true });
    } finally {
      doc.removeEventListener('pointerup', docUp, { capture: true });
      adapter.dispose();
    }
  }

  // (39) Prevented pan past threshold and late preventDefault inside tap() must persist after GC.
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'prevented-pan-gc', {
      placement: { baseKey: 'prevented-pan-gc', canMove: () => false },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, presentation, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    const stepFrame = () => {
      const hit = adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    let preventMove = false;
    const docMove = (e: Event) => {
      if (preventMove) {
        preventMove = false;
        e.preventDefault();
        ctrl.setHover('n2', 'programmatic');
      }
    };
    doc.addEventListener('pointermove', docMove, { capture: true });
    try {
      const p1 = slotCenter('n1');
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      expect(ctrl.hoveredId, 'prevented-pan-gc-init').toBe('n1');
      sendFull(win, doc, surface, 'pointerdown', p1Mid.x, p1Mid.y, 1);
      const dispatchAndRelease = () => {
        preventMove = true;
        const { event: ev } = makePtrEvent('pointermove', p1Mid.x + 12, p1Mid.y, 1, surface);
        const ref = new WeakRef(ev);
        win.dispatch(ev, true);
        doc.dispatch(ev, true);
        surface.dispatch(ev, false);
        return ref;
      };
      const evRef = dispatchAndRelease();
      for (let i = 0; i < 4 && evRef.deref() !== undefined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        runGc();
      }
      expect(evRef.deref(), 'prevented-pan-gc-collected').toBeUndefined();
      cam.panBy(1, 0);
      stepFrame();
      expect(ctrl.hoveredId, 'prevented-pan-gc-kept').toBe('n2');
      sendFull(win, doc, surface, 'pointercancel', p1Mid.x + 12, p1Mid.y, 1, { buttons: 0 });
    } finally {
      doc.removeEventListener('pointermove', docMove, { capture: true });
      adapter.dispose();
    }

    for (const throwInSub of [false, true]) {
      const env2 = makeEnv();
      const { win: w2, doc: d2, surface: s2 } = env2;
      const scene2 = prepareScene(packScene(graph), world, `tap-late-prevent-gc-${throwInSub}`, {
        placement: { baseKey: `tap-late-prevent-gc-${throwInSub}`, canMove: () => false },
      });
      const cam2 = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const {
        ctrl: ctrl2,
        presentation: pres2,
        adapter: ad2,
        slotCenter: sc2,
      } = makeHarness(env2, () => scene2, cam2);
      const stepFrame2 = () => {
        const hit = ad2.prepareHover(cam2, 'full', false);
        if (hit !== undefined) {
          pres2.prepare(undefined, hit);
          pres2.commit();
        }
        ad2.commitHover();
      };
      let currentUp: Event | undefined;
      const captureUp = (e: Event) => {
        currentUp = e;
      };
      d2.addEventListener('pointerup', captureUp, { capture: true });
      const unsub = ctrl2.subscribe(() => {
        if (currentUp) {
          const ev = currentUp;
          currentUp = undefined;
          ev.preventDefault();
          ctrl2.setHover('n2', 'programmatic');
          if (throwInSub) {
            throw new Error('tap-sub-boom');
          }
        }
      });
      try {
        const p0 = sc2('n0');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        sendFull(w2, d2, s2, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
        sendFull(w2, d2, s2, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        const dispatchTap = () => {
          const { event: ev } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 1, s2, { buttons: 0 });
          const ref = new WeakRef(ev);
          w2.dispatch(ev, true);
          d2.dispatch(ev, true);
          if (throwInSub) {
            expect(() => s2.dispatch(ev, false)).toThrow('tap-sub-boom');
          } else {
            s2.dispatch(ev, false);
          }
          currentUp = undefined;
          return ref;
        };
        const evRef = dispatchTap();
        for (let i = 0; i < 4 && evRef.deref() !== undefined; i++) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          runGc();
        }
        expect(evRef.deref(), `tap-late-prevent-gc-collected-${throwInSub}`).toBeUndefined();
        cam2.panBy(1, 0);
        stepFrame2();
        expect(ctrl2.hoveredId, `tap-late-prevent-gc-kept-${throwInSub}`).toBe('n2');
      } finally {
        unsub();
        d2.removeEventListener('pointerup', captureUp, { capture: true });
        ad2.dispose();
      }
    }
  }

  // (40) Revoked pending capture on contact 1 must not block 1->1 click, drag/swap, same-pointerId re-press, or begin().
  {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'revoked-single-down-focus', {
      placement: {
        baseKey: 'revoked-single-down-focus',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { ctrl, runtime, adapter, slotCenter } = makeHarness(env, () => scene, cam);
    try {
      const p0 = slotCenter('n0');
      const p1 = slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      // 1) Revoked touch 1 must not block editor.begin().
      sendFull(win, doc, surface, 'pointerdown', 20, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      surface.releasePointerCapture(1);
      expect(runtime.editor!.begin('n0'), 'revoked-single-allows-begin').toEqual({ ok: true });
      runtime.editor!.cancel();

      // 2) Revoked touch 1 must not block mouse 2 click selection on n0.
      sendFull(win, doc, surface, 'pointerdown', 20, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      surface.releasePointerCapture(1);
      sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
      });
      sendFull(win, doc, surface, 'pointerup', p0Mid.x, p0Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
        buttons: 0,
      });
      expect(ctrl.selection, 'revoked-single-allows-click').toEqual(['n0']);

      // 3) Revoked touch 1 must not block mouse 2 drag/swap n0<->n1.
      sendFull(win, doc, surface, 'pointerdown', 20, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      surface.releasePointerCapture(1);
      const beforeDragU = cam.centerU;
      sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
      });
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
      });
      adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      adapter.placement.flush();
      sendFull(win, doc, surface, 'pointerup', p1Mid.x, p1Mid.y, 2, {
        pointerType: 'mouse',
        isTrusted: true,
        buttons: 0,
      });
      expect(cam.centerU, 'revoked-single-drag-no-pan').toBeCloseTo(beforeDragU, 4);
      expect(scene.placement!.revision, 'revoked-single-drag-swapped').toBe(1);

      // 4) Revoked touch 1 must not block re-pressing with the same pointerId 1.
      sendFull(win, doc, surface, 'pointerdown', 20, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      surface.releasePointerCapture(1);
      const beforeSameIdU = cam.centerU;
      sendFull(win, doc, surface, 'pointerdown', 30, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      sendFull(win, doc, surface, 'pointermove', 50, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
      });
      expect(cam.centerU, 'revoked-single-repress-same-id-pans').not.toBeCloseTo(beforeSameIdU, 4);
      sendFull(win, doc, surface, 'pointerup', 50, 20, 1, {
        pointerType: 'touch',
        isTrusted: true,
        buttons: 0,
      });
    } finally {
      adapter.dispose();
    }
  }

  // (41) Sibling surface in a shared closed ShadowRoot must never call holder.hasPointerCapture()
  //      before the owning surface's snapshotRelease(), regardless of mount order,
  //      and must still handle idle hover on surface A when surface B's pending capture was silently revoked.
  for (const mountOrder of ['A-then-B', 'B-then-A'] as const) {
    for (const gesture of ['drag', 'choice'] as const) {
      for (const preConfirm of [false, true]) {
        const envA = makeEnv();
        const { win, doc, surface: surfaceA, canvas: canvasA } = envA;
        class ShadowNode extends MockEl {
          contains(other: unknown) {
            let cur = other as MockEl | null;
            while (cur) {
              if (cur === this) {
                return true;
              }
              cur = cur.parentNode;
            }
            return false;
          }
        }
        const winWithNode = Object.assign(win, { Node: MockEl });
        const shadowHost = new ShadowNode();
        shadowHost.ownerDocument = doc;
        const closedRoot = new MockShadowRoot(shadowHost);
        const surfaceB = new ShadowNode();
        surfaceB.ownerDocument = doc;
        surfaceB.rect = {
          left: 600,
          top: 0,
          right: 1200,
          bottom: 600,
          width: 600,
          height: 600,
        } as DOMRect;
        const canvasB = new ShadowNode();
        canvasB.ownerDocument = doc;
        canvasB.parentNode = surfaceB;
        Object.setPrototypeOf(surfaceA, ShadowNode.prototype);
        Object.setPrototypeOf(canvasA, ShadowNode.prototype);
        surfaceA.rootOverride = closedRoot;
        canvasA.rootOverride = closedRoot;
        surfaceB.rootOverride = closedRoot;
        canvasB.rootOverride = closedRoot;
        closedRoot.elementFromPoint = ((x: number) =>
          x < 600 ? canvasA : canvasB) as unknown as () => MockEl | null;
        closedRoot.hitTarget = canvasB;

        const graphA = layoutGraph(
          {
            containers: [{ id: 'root', parentId: null }],
            nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
            landmarks: [],
            edges: [],
          },
          { minFreeSlots: 1 },
        );
        const graphB = layoutGraph(
          {
            containers: [{ id: 'root', parentId: null }],
            nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
            landmarks: [],
            edges: [],
          },
          { minFreeSlots: 1 },
        );
        const sceneA = prepareScene(packScene(graphA), world, `closed-order-a-${mountOrder}`, {
          placement: {
            baseKey: `closed-order-a-${mountOrder}`,
            canMove: () => true,
            canSwap: () => true,
          },
        });
        const sceneB = prepareScene(
          packScene(graphB),
          world,
          `closed-order-b-${mountOrder}-${gesture}-${preConfirm}`,
          {
            placement: {
              baseKey: `closed-order-b-${mountOrder}-${gesture}-${preConfirm}`,
              canMove: () => true,
              canSwap: () => true,
            },
          },
        );
        const camA = createViewportCamera({
          mode: 'plan',
          centerU: 3,
          centerV: 3,
          widthCss: 600,
          heightCss: 600,
          zoom: 60,
        });
        const camB = createViewportCamera({
          mode: 'plan',
          centerU: 3,
          centerV: 3,
          widthCss: 600,
          heightCss: 600,
          zoom: 60,
        });
        let harnessA: ReturnType<typeof makeHarness>;
        let harnessB: ReturnType<typeof makeHarness>;
        if (mountOrder === 'A-then-B') {
          harnessA = makeHarness(envA, () => sceneA, camA);
          harnessB = makeHarness(
            { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
            () => sceneB,
            camB,
          );
        } else {
          harnessB = makeHarness(
            { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
            () => sceneB,
            camB,
          );
          harnessA = makeHarness(envA, () => sceneA, camA);
        }
        const stepB = () => {
          harnessB.adapter.placement.prepare(noopRenderer, camB, undefined, 100, 'full');
          harnessB.adapter.placement.commit();
          harnessB.adapter.placement.flush();
          const hit = harnessB.adapter.prepareHover(camB, 'full', false);
          if (hit !== undefined) {
            harnessB.presentation.prepare(undefined, hit);
            harnessB.presentation.commit();
          }
          harnessB.adapter.commitHover();
        };
        const dispatchClosed = (
          target: MockEl,
          type: string,
          x: number,
          y: number,
          id: number,
          extra: Parameters<typeof makePtrEvent>[5] = {},
        ) => {
          const { event, wasStopped } = makePtrEvent(type, x, y, id, target, extra);
          const origPath = event.composedPath.bind(event);
          Object.defineProperty(event, 'target', { value: shadowHost, configurable: true });
          event.composedPath = () => [shadowHost as unknown as EventTarget];
          winWithNode.dispatch(event, true);
          if (!wasStopped()) {
            doc.dispatch(event, true);
          }
          Object.defineProperty(event, 'target', { value: target, configurable: true });
          event.composedPath = origPath;
          if (!wasStopped()) {
            closedRoot.dispatch(event, true);
          }
          if (!wasStopped()) {
            target.dispatch(event);
          }
          return event;
        };
        const origHasCapture = surfaceB.hasPointerCapture.bind(surfaceB);
        const origRectA = surfaceA.getBoundingClientRect.bind(surfaceA);
        let oneShotStep = false;
        let hasCaptureCallsBeforeSnapshot = 0;
        let rectACallsDuringUp = 0;
        try {
          const p0B = harnessB.slotCenter('n0');
          const p1B = harnessB.slotCenter('n1');
          const b0 = { x: p0B.x + 600, y: p0B.y };
          const b1 = { x: p1B.x + 600, y: p1B.y };
          if (gesture === 'drag') {
            dispatchClosed(surfaceB, 'pointerdown', b0.x, b0.y, 1, { isTrusted: true });
            dispatchClosed(surfaceB, 'pointermove', b1.x, b1.y, 1, { isTrusted: true });
          } else {
            expect(harnessB.runtime.editor!.begin('n0')).toMatchObject({ ok: true });
            stepB();
            dispatchClosed(surfaceB, 'pointermove', b1.x, b1.y, 1, {
              buttons: 0,
              isTrusted: true,
            });
            dispatchClosed(surfaceB, 'pointerdown', b1.x, b1.y, 1, { isTrusted: true });
          }
          if (preConfirm) {
            stepB();
          }
          surfaceA.getBoundingClientRect = () => {
            rectACallsDuringUp++;
            if (oneShotStep) {
              oneShotStep = false;
              stepB();
            }
            return origRectA();
          };
          surfaceB.hasPointerCapture = (pid: number) => {
            if (oneShotStep) {
              oneShotStep = false;
              hasCaptureCallsBeforeSnapshot++;
              stepB();
            }
            return origHasCapture(pid);
          };
          oneShotStep = true;
          dispatchClosed(surfaceB, 'pointerup', b1.x, b1.y, 1, {
            buttons: 0,
            isTrusted: true,
          });
          expect(
            rectACallsDuringUp,
            `closed-sibling-no-rect-read-on-a-${mountOrder}-${gesture}-preConfirm-${preConfirm}`,
          ).toBe(0);
          expect(
            sceneB.placement!.revision,
            `closed-sibling-order-${mountOrder}-${gesture}-preConfirm-${preConfirm}`,
          ).toBe(preConfirm ? 1 : 0);
          expect(hasCaptureCallsBeforeSnapshot).toBeGreaterThanOrEqual(1);
          // Also verify revoked pending capture on B still lets idle move on A update hover.
          if (mountOrder === 'A-then-B' && gesture === 'drag' && !preConfirm) {
            surfaceA.getBoundingClientRect = origRectA;
            surfaceB.hasPointerCapture = origHasCapture;
            dispatchClosed(surfaceB, 'pointerdown', b0.x, b0.y, 2, {
              pointerType: 'pen',
              isTrusted: true,
            });
            surfaceB.releasePointerCapture(2);
            const p0A = harnessA.slotCenter('n0');
            dispatchClosed(surfaceA, 'pointermove', p0A.x, p0A.y, 2, {
              pointerType: 'pen',
              buttons: 0,
              isTrusted: true,
            });
            expect(harnessA.ctrl.hoveredId, 'revoked-pending-sibling-allows-hover-on-a').toBe('n0');
          }
        } finally {
          surfaceA.getBoundingClientRect = origRectA;
          surfaceB.hasPointerCapture = origHasCapture;
          harnessA.adapter.dispose();
          harnessB.adapter.dispose();
        }
      }
    }
  }

  // (42) Nested Shadow DOM: closed->open, closed->closed preserve idle hover and sibling isolation;
  //      open->closed rejects foreign sibling events in open outer root via composedPath.
  for (const topology of ['closed-open', 'closed-closed', 'open-closed'] as const) {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const outerHost = new ShadowNode();
    outerHost.ownerDocument = doc;
    const outerRoot = new MockShadowRoot(outerHost, topology === 'open-closed' ? 'open' : 'closed');
    const innerHost = new ShadowNode();
    innerHost.ownerDocument = doc;
    innerHost.rootOverride = outerRoot;
    const innerRoot = new MockShadowRoot(innerHost, topology === 'closed-open' ? 'open' : 'closed');
    const outerSibling = new ShadowNode();
    outerSibling.ownerDocument = doc;
    outerSibling.rootOverride = outerRoot;
    const innerSibling = new ShadowNode();
    innerSibling.ownerDocument = doc;
    innerSibling.rootOverride = innerRoot;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = innerRoot;
    canvas.rootOverride = innerRoot;
    innerRoot.elementFromPoint = () => canvas;
    innerRoot.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `nested-shadow-${topology}`, {
      placement: {
        baseKey: `nested-shadow-${topology}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    const step = () => {
      const hit = harness.adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        harness.presentation.prepare(undefined, hit);
        harness.presentation.commit();
      }
      harness.adapter.commitHover();
    };
    const dispatchNested = (
      target: MockEl,
      inOuterOnly: boolean,
      type: string,
      x: number,
      y: number,
      id: number,
      extra: Parameters<typeof makePtrEvent>[5] = {},
    ) => {
      const { event, wasStopped } = makePtrEvent(type, x, y, id, target, extra);
      const outerPath =
        topology === 'open-closed'
          ? inOuterOnly
            ? [outerSibling, outerRoot, outerHost, doc, winWithNode]
            : [innerHost, outerRoot, outerHost, doc, winWithNode]
          : [outerHost, doc, winWithNode];
      Object.defineProperty(event, 'target', { value: outerHost, configurable: true });
      event.composedPath = () => outerPath as unknown as EventTarget[];
      winWithNode.dispatch(event, true);
      if (!wasStopped()) {
        doc.dispatch(event, true);
      }
      if (!wasStopped()) {
        Object.defineProperty(event, 'target', {
          value: inOuterOnly ? target : innerHost,
          configurable: true,
        });
        event.composedPath = () =>
          (inOuterOnly
            ? [target, outerRoot, outerHost]
            : topology === 'closed-open'
              ? target === canvas
                ? [target, surface, innerRoot, innerHost, outerRoot, outerHost]
                : [target, innerRoot, innerHost, outerRoot, outerHost]
              : [innerHost, outerRoot, outerHost]) as unknown as EventTarget[];
        outerRoot.dispatch(event, true);
      }
      if (!inOuterOnly && !wasStopped()) {
        Object.defineProperty(event, 'target', { value: target, configurable: true });
        event.composedPath = () =>
          (target === canvas
            ? [target, surface, innerRoot]
            : [target, innerRoot]) as unknown as EventTarget[];
        innerRoot.dispatch(event, true);
      }
      if (!wasStopped()) {
        Object.defineProperty(event, 'target', { value: target, configurable: true });
        Object.defineProperty(event, 'eventPhase', { value: 2, configurable: true });
        try {
          if (target === canvas) {
            surface.dispatch(event);
          } else {
            target.dispatch(event);
          }
        } finally {
          Object.defineProperty(event, 'eventPhase', { value: 0, configurable: true });
        }
      }
      return event;
    };
    try {
      const p0 = harness.slotCenter('n0');
      const p1 = harness.slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      // 1) Normal idle pointermove and pointerup must update hover across all nested topologies.
      dispatchNested(canvas, false, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
      expect(harness.ctrl.hoveredId, `nested-hover-n0-${topology}`).toBe('n0');
      dispatchNested(canvas, false, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      expect(harness.ctrl.hoveredId, `nested-hover-n1-${topology}`).toBe('n1');
      dispatchNested(canvas, false, 'pointerup', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
      expect(harness.ctrl.hoveredId, `nested-idle-up-n0-${topology}`).toBe('n0');

      // 2) Foreign sibling in outer root with prevented pointerup must independently preserve hover.
      const preventForeign = (e: Event) => e.preventDefault();
      outerSibling.addEventListener('pointerup', preventForeign);
      innerSibling.addEventListener('pointerup', preventForeign);
      try {
        outerSibling.setPointerCapture(2);
        dispatchNested(outerSibling, true, 'pointerup', p0Mid.x, p0Mid.y, 2, {
          pointerType: 'pen',
          buttons: 0,
        });
        expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        step();
        expect(harness.ctrl.hoveredId, `nested-after-outer-sibling-swap-${topology}`).toBe('n1');

        // 3) Foreign sibling in inner root with prevented pointerup must independently preserve hover.
        innerSibling.setPointerCapture(3);
        dispatchNested(innerSibling, false, 'pointerup', p0Mid.x, p0Mid.y, 3, {
          pointerType: 'pen',
          buttons: 0,
        });
        expect(harness.runtime.editor!.swap('n0', 'n1', 1)).toMatchObject({ ok: true });
        step();
        expect(harness.ctrl.hoveredId, `nested-after-inner-sibling-swap-${topology}`).toBe('n0');
      } finally {
        outerSibling.removeEventListener('pointerup', preventForeign);
        innerSibling.removeEventListener('pointerup', preventForeign);
      }
      // Next idle pointermove onto n1 (at p1Mid) must not be dropped by stale idleEvicted.
      dispatchNested(canvas, false, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      expect(harness.ctrl.hoveredId, `nested-next-idle-move-${topology}`).toBe('n1');
    } finally {
      harness.adapter.dispose();
    }
  }

  // (43) Prevented + stopped pan pointermove (canMove: () => false) must still allow a subsequent
  //      allowed pointerup (and stopped pointerup -> lostpointercapture) to restore hover.
  for (const viewMode of ['plan', 'isometric'] as const) {
    for (const releaseMode of ['up', 'stopped-up-lostcapture'] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(
        packScene(graph),
        world,
        `stopped-pan-${viewMode}-${releaseMode}`,
        {
          placement: {
            baseKey: `stopped-pan-${viewMode}-${releaseMode}`,
            canMove: () => false,
          },
        },
      );
      const cam = createViewportCamera({
        mode: viewMode,
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harness = makeHarness(env, () => scene, cam);
      const step = () => {
        const hit = harness.adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          harness.presentation.prepare(undefined, hit);
          harness.presentation.commit();
        }
        harness.adapter.commitHover();
      };
      let blockMove = false;
      let stopUp = false;
      const onDocMove = (e: Event) => {
        if (blockMove) {
          e.preventDefault();
          e.stopPropagation();
        }
      };
      const onDocUp = (e: Event) => {
        if (stopUp) {
          e.stopPropagation();
        }
      };
      doc.addEventListener('pointermove', onDocMove, { capture: true });
      doc.addEventListener('pointerup', onDocUp, { capture: true });
      try {
        const p0 = harness.slotCenter('n0');
        const p1 = harness.slotCenter('n1');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
        sendFull(win, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, { buttons: 0 });
        expect(harness.ctrl.hoveredId).toBe('n0');
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 1);
        const beforeU = cam.centerU;
        blockMove = true;
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1);
        blockMove = false;
        expect(cam.centerU).toBeCloseTo(beforeU, 4);
        if (releaseMode === 'up') {
          sendFull(win, doc, surface, 'pointerup', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        } else {
          stopUp = true;
          sendFull(win, doc, surface, 'pointerup', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
          stopUp = false;
          sendFull(win, doc, surface, 'lostpointercapture', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        }
        expect(
          harness.ctrl.hoveredId,
          `stopped-prevented-pan-restores-hover-${viewMode}-${releaseMode}`,
        ).toBe('n1');
        cam.panBy(1, 0);
        step();
        expect(
          harness.ctrl.hoveredId,
          `stopped-prevented-pan-keeps-hover-after-pan-${viewMode}-${releaseMode}`,
        ).toBe('n1');
      } finally {
        doc.removeEventListener('pointermove', onDocMove, { capture: true });
        doc.removeEventListener('pointerup', onDocUp, { capture: true });
        harness.adapter.dispose();
      }
    }
  }

  // (44) Foreign non-StrateGL sibling or shadowHost capture in a closed ShadowRoot must not
  //      revoke surface A's pointerKnown even when document capture runs preventDefault() + step()
  //      before closedRoot capture, or when shadowHost itself holds capture.
  for (const mode of [
    'sibling-doc-step',
    'sibling-gotcapture-stopped',
    'shadowhost-capture',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost);
    const sibling = new ShadowNode();
    sibling.ownerDocument = doc;
    sibling.rootOverride = closedRoot;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = closedRoot;
    canvas.rootOverride = closedRoot;
    closedRoot.elementFromPoint = () => canvas;
    closedRoot.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `foreign-cap-${mode}`, {
      placement: { baseKey: `foreign-cap-${mode}`, canMove: () => true, canSwap: () => true },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    const step = () => {
      const hit = harness.adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        harness.presentation.prepare(undefined, hit);
        harness.presentation.commit();
      }
      harness.adapter.commitHover();
    };
    const onDocUp = (e: Event) => {
      if ((e as PointerEvent).pointerId !== 2) {
        return;
      }
      e.preventDefault();
      if (mode === 'sibling-doc-step') {
        expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        step();
      } else if (mode === 'sibling-gotcapture-stopped') {
        e.stopPropagation();
      }
    };
    const onHostUp = (e: Event) => {
      if ((e as PointerEvent).pointerId === 2) {
        e.preventDefault();
      }
    };
    doc.addEventListener('pointerup', onDocUp, { capture: true });
    shadowHost.addEventListener('pointerup', onHostUp);
    try {
      const p0 = harness.slotCenter('n0');
      sendFull(winWithNode, doc, surface, 'pointermove', p0.x, p0.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harness.ctrl.hoveredId, `foreign-cap-init-${mode}`).toBe('n0');

      if (mode === 'shadowhost-capture') {
        shadowHost.setPointerCapture(2);
        const { event: upHost } = makePtrEvent('pointerup', p0.x, p0.y, 2, shadowHost, {
          pointerType: 'pen',
          buttons: 0,
        });
        Object.defineProperty(upHost, 'target', { value: shadowHost, configurable: true });
        winWithNode.dispatch(upHost, true);
        doc.dispatch(upHost, true);
        shadowHost.dispatch(upHost);
        expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        step();
        expect(harness.ctrl.hoveredId, 'shadowhost-capture-keeps-hover').toBe('n1');
      } else {
        sibling.setPointerCapture(2);
        if (mode === 'sibling-gotcapture-stopped') {
          const { event: got } = makePtrEvent('gotpointercapture', p0.x, p0.y, 2, sibling, {
            pointerType: 'pen',
          });
          Object.defineProperty(got, 'target', { value: sibling, configurable: true });
          closedRoot.dispatch(got, true);
        }
        const { event: upSib, wasStopped } = makePtrEvent('pointerup', p0.x, p0.y, 2, sibling, {
          pointerType: 'pen',
          buttons: 0,
        });
        Object.defineProperty(upSib, 'target', { value: shadowHost, configurable: true });
        winWithNode.dispatch(upSib, true);
        if (!wasStopped()) {
          doc.dispatch(upSib, true);
        }
        if (!wasStopped()) {
          Object.defineProperty(upSib, 'target', { value: sibling, configurable: true });
          closedRoot.dispatch(upSib, true);
          sibling.dispatch(upSib);
        }
        if (mode === 'sibling-gotcapture-stopped') {
          expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        }
        step();
        expect(harness.ctrl.hoveredId, `foreign-cap-after-swap-${mode}`).toBe('n1');
        if (mode === 'sibling-gotcapture-stopped') {
          const { event: lost } = makePtrEvent('lostpointercapture', p0.x, p0.y, 2, sibling, {
            pointerType: 'pen',
          });
          Object.defineProperty(lost, 'target', { value: sibling, configurable: true });
          closedRoot.dispatch(lost, true);
        }
      }
    } finally {
      doc.removeEventListener('pointerup', onDocUp, { capture: true });
      shadowHost.removeEventListener('pointerup', onHostUp);
      harness.adapter.dispose();
    }
  }

  // (45) Late preventDefault() inside onHoverChange or interaction.subscribe() during an armed
  //      pointermove must revoke the swap proposal (cost 4, revision 0 on click), preserve
  //      newer programmatic setHover(), and preserve thrown errors while still cancelling the proposal.
  for (const viewMode of ['plan', 'isometric'] as const) {
    for (const hook of [
      'onHoverChange',
      'subscribe',
      'onHoverChange-setHover',
      'onHoverChange-throw',
    ] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `late-hover-veto-${viewMode}-${hook}`, {
        placement: {
          baseKey: `late-hover-veto-${viewMode}-${hook}`,
          canMove: () => true,
          canSwap: () => true,
        },
      });
      const cam = createViewportCamera({
        mode: viewMode,
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      let currentMove: PointerEvent | undefined;
      let vetoed = false;
      const ctrlHolder: { ctrl?: ReturnType<typeof makeHarness>['ctrl'] } = {};
      const vetoError = new Error('hover-veto-boom');
      const onDocMove = (e: Event) => {
        currentMove = e as PointerEvent;
      };
      doc.addEventListener('pointermove', onDocMove, { capture: true });
      const harness = makeHarness(
        env,
        () => scene,
        cam,
        hook !== 'subscribe'
          ? {
              onHoverChange(e) {
                if (e.next?.id === 'n1' && currentMove && !vetoed) {
                  vetoed = true;
                  currentMove.preventDefault();
                  if (hook === 'onHoverChange-setHover') {
                    ctrlHolder.ctrl?.setHover('n2');
                  } else if (hook === 'onHoverChange-throw') {
                    throw vetoError;
                  }
                }
              },
            }
          : undefined,
      );
      ctrlHolder.ctrl = harness.ctrl;
      const unsub =
        hook === 'subscribe'
          ? harness.ctrl.subscribe(() => {
              if (harness.ctrl.hoveredId === 'n1' && currentMove && !vetoed) {
                vetoed = true;
                currentMove.preventDefault();
              }
            })
          : undefined;
      const step = () => {
        const overlay = harness.adapter.placement.prepare(
          noopRenderer,
          cam,
          undefined,
          100,
          'full',
        );
        harness.adapter.placement.commit();
        harness.adapter.placement.flush();
        const hit = harness.adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          harness.presentation.prepare(undefined, hit);
          harness.presentation.commit();
        }
        harness.adapter.commitHover();
        return overlay;
      };
      try {
        const p1 = harness.slotCenter('n1');
        expect(harness.runtime.editor!.begin('n0')).toMatchObject({ ok: true });
        step();
        if (hook === 'onHoverChange-throw') {
          expect(() =>
            sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0 }),
          ).toThrow(vetoError);
        } else {
          sendFull(win, doc, surface, 'pointermove', p1.x, p1.y, 1, { buttons: 0 });
        }
        expect(currentMove?.defaultPrevented, `late-veto-prevented-${viewMode}-${hook}`).toBe(true);
        expect(harness.ctrl.hoveredId, `late-veto-hover-${viewMode}-${hook}`).toBe(
          hook === 'onHoverChange-setHover' ? 'n2' : null,
        );
        const overlay = step();
        expect(overlay?.cost, `late-veto-cost-${viewMode}-${hook}`).toBe(
          hook === 'onHoverChange-throw' ? undefined : 4,
        );
        if (hook === 'onHoverChange-throw') {
          expect(harness.adapter.placement.active, `late-veto-inactive-${viewMode}`).toBe(false);
        }
        sendFull(win, doc, surface, 'pointerdown', p1.x, p1.y, 1);
        sendFull(win, doc, surface, 'pointerup', p1.x, p1.y, 1, { buttons: 0 });
        expect(scene.placement!.revision, `late-veto-no-commit-${viewMode}-${hook}`).toBe(0);
      } finally {
        unsub?.();
        doc.removeEventListener('pointermove', onDocMove, { capture: true });
        harness.adapter.dispose();
      }
    }
  }

  // (46) Prevented pan moves/releases across 0x0 collapse, rebase, and reset/detach must remain
  //      GC-independent after restore and camera pan (confirmed via runGc() and WeakRef === undefined).
  for (const collapseMode of [
    'delivered-at-zero',
    'stopped-then-zero',
    'stopped-already-zero',
    'stopped-first-after-restore',
    'stopped-move-then-reset',
    'stopped-up-then-zero',
    'stopped-up-then-reset',
  ] as const) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `zero-collapse-${collapseMode}`, {
      placement: { baseKey: `zero-collapse-${collapseMode}`, canMove: () => false },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    const step = () => {
      const hit = harness.adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        harness.presentation.prepare(undefined, hit);
        harness.presentation.commit();
      }
      harness.adapter.commitHover();
    };
    const origRect = surface.rect;
    const zeroRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
    let vetoNext = false;
    const isUpMode =
      collapseMode === 'stopped-up-then-zero' || collapseMode === 'stopped-up-then-reset';
    const onDocEvent = (e: Event) => {
      if (!vetoNext) {
        return;
      }
      vetoNext = false;
      e.preventDefault();
      harness.ctrl.setHover('n2');
      if (collapseMode === 'delivered-at-zero') {
        surface.rect = zeroRect;
      } else {
        e.stopPropagation();
      }
    };
    doc.addEventListener(isUpMode ? 'pointerup' : 'pointermove', onDocEvent, { capture: true });
    try {
      const p1 = harness.slotCenter('n1');
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      expect(harness.ctrl.hoveredId).toBe('n1');
      sendFull(win, doc, surface, 'pointerdown', p1Mid.x, p1Mid.y, 1);
      if (collapseMode === 'stopped-already-zero') {
        surface.rect = zeroRect;
      } else if (collapseMode === 'stopped-first-after-restore') {
        surface.rect = zeroRect;
        sendFull(win, doc, surface, 'pointermove', p1Mid.x + 6, p1Mid.y, 1);
        surface.rect = origRect;
      }
      const dispatchAndTrack = () => {
        vetoNext = true;
        const type = isUpMode ? 'pointerup' : 'pointermove';
        const { event: ev, wasStopped } = makePtrEvent(
          type,
          p1Mid.x + 12,
          p1Mid.y,
          1,
          surface,
          isUpMode ? { buttons: 0 } : {},
        );
        const ref = new WeakRef(ev);
        win.dispatch(ev, true);
        if (!wasStopped()) {
          doc.dispatch(ev, true);
        }
        if (!wasStopped()) {
          surface.dispatch(ev, false);
        }
        return ref;
      };
      const evRef = dispatchAndTrack();
      if (collapseMode === 'stopped-then-zero' || collapseMode === 'stopped-up-then-zero') {
        surface.rect = zeroRect;
        sendFull(win, doc, surface, 'pointermove', p1Mid.x + 14, p1Mid.y, 1);
      } else if (
        collapseMode === 'stopped-move-then-reset' ||
        collapseMode === 'stopped-up-then-reset'
      ) {
        harness.adapter.reset(false);
      }
      surface.rect = origRect;
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        runGc();
        if (evRef.deref() === undefined) {
          break;
        }
      }
      expect(evRef.deref(), `zero-collapse-gc-collected-${collapseMode}`).toBeUndefined();
      cam.panBy(1, 0);
      step();
      expect(harness.ctrl.hoveredId, `zero-collapse-gc-keeps-n2-${collapseMode}`).toBe('n2');
    } finally {
      surface.rect = origRect;
      doc.removeEventListener(isUpMode ? 'pointerup' : 'pointermove', onDocEvent, {
        capture: true,
      });
      harness.adapter.dispose();
    }
  }

  // (47) Slotted light-DOM button inside a closed ShadowRoot (assignedSlot === null) must clear
  //      hover and keep it cleared across swap, and a transient overlay removed before delivery
  //      must not drop the delivered hover move.
  for (const viewMode of ['plan', 'isometric'] as const) {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      tagName = 'DIV';
      matches(selector?: string) {
        return this.tagName === 'BUTTON' && Boolean(selector?.includes('button'));
      }
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost, 'closed');
    const slotEl = new ShadowNode();
    slotEl.ownerDocument = doc;
    slotEl.parentNode = surface;
    slotEl.rootOverride = closedRoot;
    const button = new ShadowNode();
    button.tagName = 'BUTTON';
    button.ownerDocument = doc;
    button.parentNode = shadowHost;
    // Closed ShadowRoot hides assignedSlot on light-DOM slotted nodes.
    button.assignedSlot = null;
    const overlayEl = new ShadowNode();
    overlayEl.ownerDocument = doc;
    overlayEl.rootOverride = closedRoot;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = closedRoot;
    canvas.rootOverride = closedRoot;
    let transientOverlay = false;
    closedRoot.elementFromPoint = () => (transientOverlay ? overlayEl : canvas);
    closedRoot.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `closed-slotted-button-${viewMode}`, {
      placement: {
        baseKey: `closed-slotted-button-${viewMode}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: viewMode,
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    const step = () => {
      const hit = harness.adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        harness.presentation.prepare(undefined, hit);
        harness.presentation.commit();
      }
      harness.adapter.commitHover();
    };
    const clearOverlayOnDoc = () => {
      transientOverlay = false;
    };
    doc.addEventListener('pointermove', clearOverlayOnDoc, { capture: true });
    try {
      const p0 = harness.slotCenter('n0');
      const p1 = harness.slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harness.ctrl.hoveredId, `closed-slotted-init-${viewMode}`).toBe('n0');

      // Move onto slotted light-DOM button inside closed surface: composedPath includes surface inside root.
      const { event: btnMove } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, button, {
        buttons: 0,
      });
      Object.defineProperty(btnMove, 'target', { value: button, configurable: true });
      btnMove.composedPath = () =>
        [button, shadowHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(btnMove, true);
      doc.dispatch(btnMove, true);
      btnMove.composedPath = () =>
        [
          button,
          slotEl,
          surface,
          closedRoot,
          shadowHost,
          doc,
          winWithNode,
        ] as unknown as EventTarget[];
      closedRoot.dispatch(btnMove, true);
      Object.defineProperty(btnMove, 'eventPhase', { value: 3, configurable: true });
      try {
        surface.dispatch(btnMove);
      } finally {
        Object.defineProperty(btnMove, 'eventPhase', { value: 0, configurable: true });
      }
      expect(harness.ctrl.hoveredId, `closed-slotted-clears-hover-${viewMode}`).toBeNull();
      expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, `closed-slotted-stays-null-after-swap-${viewMode}`).toBeNull();

      // Transient overlay present during window capture but removed in doc capture before surface delivery.
      transientOverlay = true;
      const { event: recoveredMove } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, canvas, {
        buttons: 0,
      });
      Object.defineProperty(recoveredMove, 'target', { value: shadowHost, configurable: true });
      recoveredMove.composedPath = () => [shadowHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(recoveredMove, true);
      doc.dispatch(recoveredMove, true);
      Object.defineProperty(recoveredMove, 'target', { value: canvas, configurable: true });
      recoveredMove.composedPath = () =>
        [canvas, surface, closedRoot, shadowHost, doc, winWithNode] as unknown as EventTarget[];
      closedRoot.dispatch(recoveredMove, true);
      Object.defineProperty(recoveredMove, 'eventPhase', { value: 3, configurable: true });
      try {
        surface.dispatch(recoveredMove);
      } finally {
        Object.defineProperty(recoveredMove, 'eventPhase', { value: 0, configurable: true });
      }
      expect(harness.ctrl.hoveredId, `closed-transient-overlay-recovers-${viewMode}`).toBe('n0');
    } finally {
      doc.removeEventListener('pointermove', clearOverlayOnDoc, { capture: true });
      harness.adapter.dispose();
    }
  }

  // (48) Closed-ShadowRoot foreign capture edge cases:
  //      (a) nested foreign component host (hasPointerCapture() === false) stays isolated until lostpointercapture;
  //      (b) untrackEvent() does not overwrite newer programmatic setHover('n2');
  //      (c) prepareHover() on tentativeBlocked with hover.pending emits no spurious onHoverChange(null);
  //      (d) early shadowHost.releasePointerCapture() before window capture stays isolated via gotpointercapture / bubble;
  //      (e) reparenting surfaceA to another closed ShadowRoot prunes stale foreignShadowCaptures.
  {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost, 'closed');
    const compHost = new ShadowNode();
    compHost.ownerDocument = doc;
    compHost.rootOverride = closedRoot;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = closedRoot;
    canvas.rootOverride = closedRoot;
    closedRoot.elementFromPoint = () => canvas;
    closedRoot.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'closed-foreign-edges', {
      placement: { baseKey: 'closed-foreign-edges', canMove: () => true, canSwap: () => true },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    let pickReady = true;
    const hoverLog: Array<string | null> = [];
    const harness = makeHarness(
      env,
      () => scene,
      cam,
      {
        onHoverChange(e) {
          hoverLog.push(e.next?.id ?? null);
        },
      },
      () => pickReady,
    );
    const step = () => {
      const hit = harness.adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        harness.presentation.prepare(undefined, hit);
        harness.presentation.commit();
      }
      harness.adapter.commitHover();
    };
    let docAction: 'stop-nested' | 'set-hover-n2' | 'spurious-null' | 'early-release' | 'none' =
      'none';
    const onDocUp = (e: Event) => {
      const ptr = e as PointerEvent;
      if (docAction === 'stop-nested' && ptr.pointerId === 2) {
        ptr.preventDefault();
        ptr.stopPropagation();
      } else if (docAction === 'set-hover-n2' && ptr.pointerId === 3) {
        ptr.preventDefault();
        expect(harness.runtime.editor!.swap('n0', 'n1', 1)).toMatchObject({ ok: true });
        step();
        harness.ctrl.setHover('n2');
      } else if (docAction === 'spurious-null' && ptr.pointerId === 4) {
        ptr.preventDefault();
        step();
      } else if (docAction === 'early-release' && ptr.pointerId === 5) {
        ptr.preventDefault();
        ptr.stopPropagation();
      }
    };
    doc.addEventListener('pointerup', onDocUp, { capture: true });
    try {
      const p0 = harness.slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harness.ctrl.hoveredId).toBe('n0');

      // (a) Nested foreign component: gotpointercapture retargets to compHost whose hasPointerCapture(2) is false.
      const { event: gotComp } = makePtrEvent('gotpointercapture', p0Mid.x, p0Mid.y, 2, compHost, {
        pointerType: 'pen',
      });
      Object.defineProperty(gotComp, 'target', { value: compHost, configurable: true });
      closedRoot.dispatch(gotComp, true);
      expect(compHost.hasPointerCapture(2)).toBe(false);
      docAction = 'stop-nested';
      const { event: upComp, wasStopped } = makePtrEvent(
        'pointerup',
        p0Mid.x,
        p0Mid.y,
        2,
        compHost,
        {
          pointerType: 'pen',
          buttons: 0,
        },
      );
      Object.defineProperty(upComp, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upComp, true);
      if (!wasStopped()) {
        doc.dispatch(upComp, true);
      }
      const { event: lostComp } = makePtrEvent(
        'lostpointercapture',
        p0Mid.x,
        p0Mid.y,
        2,
        compHost,
        {
          pointerType: 'pen',
        },
      );
      Object.defineProperty(lostComp, 'target', { value: compHost, configurable: true });
      closedRoot.dispatch(lostComp, true);
      expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, 'nested-foreign-component-isolated').toBe('n1');

      // (b) untrackEvent() must not overwrite newer programmatic setHover('n2').
      docAction = 'set-hover-n2';
      const { event: upSib3 } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 3, compHost, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(upSib3, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upSib3, true);
      doc.dispatch(upSib3, true);
      Object.defineProperty(upSib3, 'target', { value: compHost, configurable: true });
      closedRoot.dispatch(upSib3, true);
      expect(harness.ctrl.hoveredId, 'untrack-preserves-programmatic-n2').toBe('n2');

      // (c) prepareHover() on tentativeBlocked with real pending hoverSample must not emit spurious null.
      sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harness.ctrl.hoveredId).toBe('n0');
      hoverLog.length = 0;
      pickReady = false;
      sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x + 1, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      pickReady = true;
      expect(harness.adapter.hoverPending, 'real-pending-sample-armed').toBe(true);
      docAction = 'spurious-null';
      const { event: upSib4 } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 4, compHost, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(upSib4, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upSib4, true);
      doc.dispatch(upSib4, true);
      Object.defineProperty(upSib4, 'target', { value: compHost, configurable: true });
      closedRoot.dispatch(upSib4, true);
      expect(hoverLog, 'tentative-blocked-no-spurious-null').not.toContain(null);

      // (d) shadowHost acquires and releases capture before window capture, staying isolated even if stopped before bubble.
      shadowHost.setPointerCapture(5);
      const { event: gotHost } = makePtrEvent(
        'gotpointercapture',
        p0Mid.x,
        p0Mid.y,
        5,
        shadowHost,
        {
          pointerType: 'pen',
        },
      );
      Object.defineProperty(gotHost, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(gotHost, false);
      shadowHost.releasePointerCapture(5);
      expect(shadowHost.hasPointerCapture(5)).toBe(false);
      docAction = 'early-release';
      const { event: upHost5, wasStopped: upHost5Stopped } = makePtrEvent(
        'pointerup',
        p0Mid.x,
        p0Mid.y,
        5,
        shadowHost,
        {
          pointerType: 'pen',
          buttons: 0,
        },
      );
      Object.defineProperty(upHost5, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upHost5, true);
      if (!upHost5Stopped()) {
        doc.dispatch(upHost5, true);
      }
      // Verify isolation before any window bubble runs.
      expect(harness.runtime.editor!.swap('n0', 'n1', 2)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, 'shadowhost-early-release-isolated').toBe('n1');
      const { event: lostHost } = makePtrEvent(
        'lostpointercapture',
        p0Mid.x,
        p0Mid.y,
        5,
        shadowHost,
        {
          pointerType: 'pen',
        },
      );
      Object.defineProperty(lostHost, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(lostHost, false);

      // Also verify shadowHost without prior gotpointercapture is cleaned up on window bubble.
      docAction = 'none';
      const { event: upHost6 } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 6, shadowHost, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(upHost6, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upHost6, true);
      upHost6.preventDefault();
      winWithNode.dispatch(upHost6, false);
      expect(harness.runtime.editor!.swap('n0', 'n1', 3)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, 'shadowhost-bubble-untracks-tentative').toBe('n0');

      // (e) Reparenting surface to a new closed ShadowRoot prunes stale foreignShadowCaptures from old root
      //     (exercised with realistic retargeted target=shadowHost2 at window/doc and non-zero eventPhase at surface).
      const { event: gotStale } = makePtrEvent('gotpointercapture', p0Mid.x, p0Mid.y, 1, compHost, {
        pointerType: 'mouse',
      });
      Object.defineProperty(gotStale, 'target', { value: compHost, configurable: true });
      closedRoot.dispatch(gotStale, true);
      const shadowHost2 = new ShadowNode();
      shadowHost2.ownerDocument = doc;
      const closedRoot2 = new MockShadowRoot(shadowHost2, 'closed');
      closedRoot2.elementFromPoint = () => canvas;
      closedRoot2.hitTarget = canvas;
      surface.rootOverride = closedRoot2;
      canvas.rootOverride = closedRoot2;
      surface.dispatch(new Event('blur'));
      const p1 = harness.slotCenter('n1');
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      const { event: reparentMove } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, canvas, {
        buttons: 0,
      });
      Object.defineProperty(reparentMove, 'target', { value: shadowHost2, configurable: true });
      reparentMove.composedPath = () => [shadowHost2, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(reparentMove, true);
      doc.dispatch(reparentMove, true);
      Object.defineProperty(reparentMove, 'target', { value: canvas, configurable: true });
      reparentMove.composedPath = () =>
        [canvas, surface, closedRoot2, shadowHost2, doc, winWithNode] as unknown as EventTarget[];
      closedRoot2.dispatch(reparentMove, true);
      Object.defineProperty(reparentMove, 'eventPhase', { value: 3, configurable: true });
      try {
        surface.dispatch(reparentMove);
      } finally {
        Object.defineProperty(reparentMove, 'eventPhase', { value: 0, configurable: true });
      }
      expect(harness.ctrl.hoveredId, 'reparent-prunes-stale-foreign-capture').toBe('n1');
    } finally {
      doc.removeEventListener('pointerup', onDocUp, { capture: true });
      harness.adapter.dispose();
    }
  }

  // (49) Revoked pending capture on sibling surface B in a shared closed ShadowRoot must not
  //      allow a nested frame inside document-capture preventDefault() to overwrite setHover('n1').
  for (const mountOrder of ['A-then-B', 'B-then-A'] as const) {
    const envA = makeEnv();
    const { win, doc, surface: surfaceA, canvas: canvasA } = envA;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost, 'closed');
    const surfaceB = new ShadowNode();
    surfaceB.ownerDocument = doc;
    surfaceB.rect = {
      left: 600,
      top: 0,
      right: 1200,
      bottom: 600,
      width: 600,
      height: 600,
    } as DOMRect;
    const canvasB = new ShadowNode();
    canvasB.ownerDocument = doc;
    canvasB.parentNode = surfaceB;
    Object.setPrototypeOf(surfaceA, ShadowNode.prototype);
    Object.setPrototypeOf(canvasA, ShadowNode.prototype);
    surfaceA.rootOverride = closedRoot;
    canvasA.rootOverride = closedRoot;
    surfaceB.rootOverride = closedRoot;
    canvasB.rootOverride = closedRoot;
    closedRoot.elementFromPoint = ((x: number) =>
      x < 600 ? canvasA : canvasB) as unknown as () => MockEl | null;
    closedRoot.hitTarget = canvasA;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const sceneA = prepareScene(packScene(graph), world, `revoked-defer-a-${mountOrder}`, {
      placement: {
        baseKey: `revoked-defer-a-${mountOrder}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const sceneB = prepareScene(packScene(graph), world, `revoked-defer-b-${mountOrder}`, {
      placement: { baseKey: `revoked-defer-b-${mountOrder}`, canMove: () => false },
    });
    const camA = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const camB = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    let harnessA: ReturnType<typeof makeHarness>;
    let harnessB: ReturnType<typeof makeHarness>;
    if (mountOrder === 'A-then-B') {
      harnessA = makeHarness(envA, () => sceneA, camA);
      harnessB = makeHarness(
        { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
        () => sceneB,
        camB,
      );
    } else {
      harnessB = makeHarness(
        { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
        () => sceneB,
        camB,
      );
      harnessA = makeHarness(envA, () => sceneA, camA);
    }
    const stepA = () => {
      const hit = harnessA.adapter.prepareHover(camA, 'full', false);
      if (hit !== undefined) {
        harnessA.presentation.prepare(undefined, hit);
        harnessA.presentation.commit();
      }
      harnessA.adapter.commitHover();
    };
    let sawNestedHover: string | null = null;
    const onDocUp = (e: Event) => {
      if ((e as PointerEvent).pointerId !== 2) {
        return;
      }
      e.preventDefault();
      harnessA.ctrl.setHover('n1');
      camA.panBy(1, 0);
      stepA();
      sawNestedHover = harnessA.ctrl.hoveredId;
    };
    doc.addEventListener('pointerup', onDocUp, { capture: true });
    try {
      const p0 = harnessA.slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      sendFull(winWithNode, doc, surfaceA, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harnessA.ctrl.hoveredId).toBe('n0');
      // Trusted pointerdown on B followed by parent revoking B's pending capture.
      const { event: downB } = makePtrEvent('pointerdown', 750, 200, 2, surfaceB, {
        pointerType: 'pen',
        isTrusted: true,
      });
      Object.defineProperty(downB, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(downB, true);
      doc.dispatch(downB, true);
      Object.defineProperty(downB, 'target', { value: surfaceB, configurable: true });
      closedRoot.dispatch(downB, true);
      surfaceB.dispatch(downB);
      surfaceB.releasePointerCapture(2);
      // Pen pointerup now targets A; doc capture vetoes, sets hover n1, pans and steps.
      const { event: upA } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 2, canvasA, {
        pointerType: 'pen',
        buttons: 0,
        isTrusted: true,
      });
      Object.defineProperty(upA, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(upA, true);
      doc.dispatch(upA, true);
      Object.defineProperty(upA, 'target', { value: canvasA, configurable: true });
      closedRoot.dispatch(upA, true);
      surfaceA.dispatch(upA);
      expect(sawNestedHover, `revoked-defer-nested-step-${mountOrder}`).toBe('n1');
      expect(harnessA.ctrl.hoveredId, `revoked-defer-final-${mountOrder}`).toBe('n1');
      stepA();
      expect(harnessA.ctrl.hoveredId, `revoked-defer-next-frame-${mountOrder}`).toBe('n1');
    } finally {
      doc.removeEventListener('pointerup', onDocUp, { capture: true });
      harnessA.adapter.dispose();
      harnessB.adapter.dispose();
    }
  }

  // (50) Late preventDefault() + synchronous scene replacement inside onHoverChange / subscribe
  //      must clear the rejected hover on the new scene's first frame while preserving explicit setHover.
  for (const explicitOverride of [false, true]) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let activeScene = prepareScene(
      packScene(graph),
      world,
      `late-veto-scene-1-${explicitOverride}`,
      {
        placement: {
          baseKey: `late-veto-scene-1-${explicitOverride}`,
          canMove: () => true,
          canSwap: () => true,
        },
      },
    );
    const nextScene = prepareScene(
      packScene(graph),
      world,
      `late-veto-scene-2-${explicitOverride}`,
      {
        placement: {
          baseKey: `late-veto-scene-2-${explicitOverride}`,
          canMove: () => true,
          canSwap: () => true,
        },
      },
    );
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    let presented = true;
    let currentMove: PointerEvent | undefined;
    let replaced = false;
    const onDocMove = (e: Event) => {
      currentMove = e as PointerEvent;
    };
    doc.addEventListener('pointermove', onDocMove, { capture: true });
    const adapterHolder: { current?: ReturnType<typeof attachRuntimeInput> } = {};
    const { controller: ctrl, presentation } = createInteractionControllerWithLifetime(
      {
        interaction: {
          onHoverChange(e) {
            if (e.next?.id === 'n1' && currentMove && !replaced) {
              replaced = true;
              currentMove.preventDefault();
              activeScene = nextScene;
              presented = false;
              adapterHolder.current?.reset(false);
              if (explicitOverride) {
                ctrl.setHover('n2');
              }
            }
          },
        },
        snapshot: activeScene.snapshot,
        validatedTargets: activeScene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapterHolder.current?.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: () => activeScene,
      ready: () => true,
      active: () => adapterHolder.current?.placement.active ?? false,
      begin: (id) => adapterHolder.current!.placement.begin(id),
      cancel: () => adapterHolder.current!.placement.cancel(),
      publish(_b, draft, accepted) {
        const preparedMove = activeScene.prepareMove(draft);
        draft.commit();
        preparedMove.commit({ installSceneChunk() {}, setChunk() {} });
        adapterHolder.current!.commitMove(accepted);
      },
    });
    const adapter = attachRuntimeInput(
      surface as unknown as HTMLElement,
      cam,
      {
        canvas: env.canvas as unknown as HTMLCanvasElement,
        controller: ctrl,
        placement: {
          scene: () => activeScene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: surface.rect.width, height: surface.rect.height }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt(x, y, factor) {
          cam.zoomAt(x, y, factor);
        },
        view: () => (presented ? cam : null),
        presentedView: () => (presented ? cam : null),
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => presented,
        canPick: () => presented,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(activeScene, cam, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    adapterHolder.current = adapter;
    runtime.install();
    const step = () => {
      presented = true;
      adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      adapter.placement.flush();
      const hit = adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    try {
      const s = activeScene.placement!;
      const w1 = s.world(s.slotFor('n1')!);
      const p1 = cam.project(w1.u, w1.v, 0, { x: 0, y: 0 });
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      expect(runtime.editor!.begin('n0')).toMatchObject({ ok: true });
      step();
      sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
      step();
      expect(ctrl.hoveredId, `late-veto-setScene-frame1-${explicitOverride}`).toBe(
        explicitOverride ? 'n2' : null,
      );
      cam.panBy(150, 0);
      step();
      expect(ctrl.hoveredId, `late-veto-setScene-after-pan-${explicitOverride}`).toBe(
        explicitOverride ? 'n2' : null,
      );
    } finally {
      doc.removeEventListener('pointermove', onDocMove, { capture: true });
      adapter.dispose();
    }
  }

  // (51) Transient 0x0 surface collapse during a single touch contact's pointermove or pointerup
  //      must not wipe independent mouse hover coordinates.
  for (const collapseEvent of ['pointermove', 'pointerup'] as const) {
    for (const preventTouch of [false, true] as const) {
      const env = makeEnv();
      const { win, doc, surface } = env;
      const origRect = surface.rect;
      const zeroRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(
        packScene(graph),
        world,
        `touch-zero-collapse-${collapseEvent}-${preventTouch}`,
        {
          placement: {
            baseKey: `touch-zero-collapse-${collapseEvent}-${preventTouch}`,
            canMove: () => true,
            canSwap: () => true,
          },
        },
      );
      const cam = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harness = makeHarness(env, () => scene, cam);
      const step = () => {
        const hit = harness.adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          harness.presentation.prepare(undefined, hit);
          harness.presentation.commit();
        }
        harness.adapter.commitHover();
      };
      let armCollapse = false;
      const onDocTouch = (e: Event) => {
        const ptr = e as PointerEvent;
        if (armCollapse && ptr.pointerType === 'touch') {
          armCollapse = false;
          if (preventTouch) {
            ptr.preventDefault();
          }
          surface.rect = zeroRect;
        }
      };
      doc.addEventListener(collapseEvent, onDocTouch, { capture: true });
      try {
        const p0 = harness.slotCenter('n0');
        const p1 = harness.slotCenter('n1');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 });
        expect(harness.ctrl.hoveredId).toBe('n1');
        sendFull(win, doc, surface, 'pointerdown', p0Mid.x, p0Mid.y, 2, {
          pointerType: 'touch',
          buttons: 1,
        });
        armCollapse = true;
        if (collapseEvent === 'pointermove') {
          sendFull(win, doc, surface, 'pointermove', p0Mid.x + 1, p0Mid.y, 2, {
            pointerType: 'touch',
            buttons: 1,
          });
          surface.rect = origRect;
          sendFull(win, doc, surface, 'pointercancel', p0Mid.x + 1, p0Mid.y, 2, {
            pointerType: 'touch',
            buttons: 0,
          });
        } else {
          sendFull(win, doc, surface, 'pointerup', p0Mid.x, p0Mid.y, 2, {
            pointerType: 'touch',
            buttons: 0,
          });
          surface.rect = origRect;
        }
        expect(harness.runtime.editor!.swap('n1', 'n3', 0)).toMatchObject({ ok: true });
        step();
        expect(
          harness.ctrl.hoveredId,
          `touch-zero-preserves-mouse-${collapseEvent}-${preventTouch}`,
        ).toBe('n3');
      } finally {
        surface.rect = origRect;
        doc.removeEventListener(collapseEvent, onDocTouch, { capture: true });
        harness.adapter.dispose();
      }
    }
  }

  // (52) Deferred closed-ShadowRoot events (slotted light-DOM button & transient overlay removed in doc capture)
  //      must honor document-capture preventDefault() during a nested frame and preserve explicit setHover('n2').
  for (const viewMode of ['plan', 'isometric'] as const) {
    for (const kind of ['slotted-button', 'transient-overlay'] as const) {
      const env = makeEnv();
      const { win, doc, surface, canvas } = env;
      class ShadowNode extends MockEl {
        tagName = 'DIV';
        matches(selector?: string) {
          return this.tagName === 'BUTTON' && Boolean(selector?.includes('button'));
        }
        contains(other: unknown) {
          let cur = other as MockEl | null;
          while (cur) {
            if (cur === this) {
              return true;
            }
            cur = cur.parentNode;
          }
          return false;
        }
      }
      const winWithNode = Object.assign(win, { Node: MockEl });
      const shadowHost = new ShadowNode();
      shadowHost.ownerDocument = doc;
      const closedRoot = new MockShadowRoot(shadowHost, 'closed');
      const slotEl = new ShadowNode();
      slotEl.ownerDocument = doc;
      slotEl.parentNode = surface;
      slotEl.rootOverride = closedRoot;
      const button = new ShadowNode();
      button.tagName = 'BUTTON';
      button.ownerDocument = doc;
      button.parentNode = shadowHost;
      button.assignedSlot = null;
      const overlayEl = new ShadowNode();
      overlayEl.ownerDocument = doc;
      overlayEl.rootOverride = closedRoot;
      Object.setPrototypeOf(surface, ShadowNode.prototype);
      Object.setPrototypeOf(canvas, ShadowNode.prototype);
      surface.rootOverride = closedRoot;
      canvas.rootOverride = closedRoot;
      let overlayActive = kind === 'transient-overlay';
      closedRoot.elementFromPoint = () => (overlayActive ? overlayEl : canvas);
      closedRoot.hitTarget = canvas;

      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(packScene(graph), world, `defer-doc-veto-${viewMode}-${kind}`, {
        placement: {
          baseKey: `defer-doc-veto-${viewMode}-${kind}`,
          canMove: () => true,
          canSwap: () => true,
        },
      });
      const cam = createViewportCamera({
        mode: viewMode,
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harness = makeHarness(env, () => scene, cam);
      const step = () => {
        const hit = harness.adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          harness.presentation.prepare(undefined, hit);
          harness.presentation.commit();
        }
        harness.adapter.commitHover();
      };
      let armDoc = false;
      const onDocMove = (e: Event) => {
        if (!armDoc) {
          return;
        }
        armDoc = false;
        overlayActive = false;
        e.preventDefault();
        harness.ctrl.setHover('n2');
        cam.panBy(1, 0);
        step();
      };
      doc.addEventListener('pointermove', onDocMove, { capture: true });
      try {
        const p0 = harness.slotCenter('n0');
        const p1 = harness.slotCenter('n1');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
        overlayActive = false;
        sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, {
          buttons: 0,
          root: closedRoot,
        });
        expect(harness.ctrl.hoveredId).toBe('n0');

        overlayActive = kind === 'transient-overlay';
        armDoc = true;
        const innerTarget = kind === 'slotted-button' ? button : canvas;
        const outerTarget = kind === 'slotted-button' ? button : shadowHost;
        const { event: ev } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, innerTarget, {
          buttons: 0,
        });
        Object.defineProperty(ev, 'target', { value: outerTarget, configurable: true });
        ev.composedPath = () =>
          (kind === 'slotted-button'
            ? [button, shadowHost, doc, winWithNode]
            : [shadowHost, doc, winWithNode]) as unknown as EventTarget[];
        winWithNode.dispatch(ev, true);
        doc.dispatch(ev, true);
        expect(harness.ctrl.hoveredId, `defer-doc-nested-${viewMode}-${kind}`).toBe('n2');
        Object.defineProperty(ev, 'target', { value: innerTarget, configurable: true });
        ev.composedPath = () =>
          (kind === 'slotted-button'
            ? [button, slotEl, surface, closedRoot, shadowHost, doc, winWithNode]
            : [
                canvas,
                surface,
                closedRoot,
                shadowHost,
                doc,
                winWithNode,
              ]) as unknown as EventTarget[];
        closedRoot.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 3, configurable: true });
        try {
          surface.dispatch(ev);
        } finally {
          Object.defineProperty(ev, 'eventPhase', { value: 0, configurable: true });
        }
        expect(harness.ctrl.hoveredId, `defer-after-delivery-${viewMode}-${kind}`).toBe('n2');
        cam.panBy(1, 0);
        step();
        expect(harness.ctrl.hoveredId, `defer-after-pan-${viewMode}-${kind}`).toBe('n2');
      } finally {
        doc.removeEventListener('pointermove', onDocMove, { capture: true });
        harness.adapter.dispose();
      }
    }
  }

  // (53) Nested closed -> closed Shadow DOM: slotted light-DOM button child of innerHost clears hover,
  //      while sibling button slotted outside surface and outer sibling remain isolated.
  {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      tagName = 'DIV';
      matches(selector?: string) {
        return this.tagName === 'BUTTON' && Boolean(selector?.includes('button'));
      }
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const outerHost = new ShadowNode();
    outerHost.ownerDocument = doc;
    const outerClosed = new MockShadowRoot(outerHost, 'closed');
    const innerHost = new ShadowNode();
    innerHost.ownerDocument = doc;
    innerHost.rootOverride = outerClosed;
    const innerClosed = new MockShadowRoot(innerHost, 'closed');
    const slotInSurface = new ShadowNode();
    slotInSurface.ownerDocument = doc;
    slotInSurface.parentNode = surface;
    slotInSurface.rootOverride = innerClosed;
    const headerDiv = new ShadowNode();
    headerDiv.ownerDocument = doc;
    headerDiv.rootOverride = innerClosed;
    const slotInHeader = new ShadowNode();
    slotInHeader.ownerDocument = doc;
    slotInHeader.parentNode = headerDiv;
    slotInHeader.rootOverride = innerClosed;
    const slottedBtn = new ShadowNode();
    slottedBtn.tagName = 'BUTTON';
    slottedBtn.ownerDocument = doc;
    slottedBtn.parentNode = innerHost;
    slottedBtn.rootOverride = outerClosed;
    slottedBtn.assignedSlot = null;
    const headerBtn = new ShadowNode();
    headerBtn.tagName = 'BUTTON';
    headerBtn.ownerDocument = doc;
    headerBtn.parentNode = innerHost;
    headerBtn.rootOverride = outerClosed;
    headerBtn.assignedSlot = null;
    const outerSibling = new ShadowNode();
    outerSibling.ownerDocument = doc;
    outerSibling.rootOverride = outerClosed;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = innerClosed;
    canvas.rootOverride = innerClosed;
    innerClosed.elementFromPoint = () => canvas;
    innerClosed.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'nested-closed-slot', {
      placement: { baseKey: 'nested-closed-slot', canMove: () => true, canSwap: () => true },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    const step = () => {
      const hit = harness.adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        harness.presentation.prepare(undefined, hit);
        harness.presentation.commit();
      }
      harness.adapter.commitHover();
    };
    try {
      const p0 = harness.slotCenter('n0');
      const p1 = harness.slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      const dispatchOnCanvas = (x: number, y: number) => {
        const { event: ev } = makePtrEvent('pointermove', x, y, 1, canvas, { buttons: 0 });
        Object.defineProperty(ev, 'target', { value: outerHost, configurable: true });
        ev.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
        winWithNode.dispatch(ev, true);
        doc.dispatch(ev, true);
        Object.defineProperty(ev, 'target', { value: innerHost, configurable: true });
        ev.composedPath = () =>
          [innerHost, outerClosed, outerHost, doc, winWithNode] as unknown as EventTarget[];
        outerClosed.dispatch(ev, true);
        Object.defineProperty(ev, 'target', { value: canvas, configurable: true });
        ev.composedPath = () =>
          [
            canvas,
            surface,
            innerClosed,
            innerHost,
            outerClosed,
            outerHost,
            doc,
            winWithNode,
          ] as unknown as EventTarget[];
        innerClosed.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 3, configurable: true });
        try {
          surface.dispatch(ev);
        } finally {
          Object.defineProperty(ev, 'eventPhase', { value: 0, configurable: true });
        }
      };

      dispatchOnCanvas(p0Mid.x, p0Mid.y);
      expect(harness.ctrl.hoveredId).toBe('n0');

      // Slotted light-DOM button child of innerHost inside surface clears hover and keeps it cleared across swap.
      const { event: btnEv } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, slottedBtn, {
        buttons: 0,
      });
      Object.defineProperty(btnEv, 'target', { value: outerHost, configurable: true });
      btnEv.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(btnEv, true);
      doc.dispatch(btnEv, true);
      Object.defineProperty(btnEv, 'target', { value: slottedBtn, configurable: true });
      btnEv.composedPath = () =>
        [
          slottedBtn,
          innerHost,
          outerClosed,
          outerHost,
          doc,
          winWithNode,
        ] as unknown as EventTarget[];
      outerClosed.dispatch(btnEv, true);
      btnEv.composedPath = () =>
        [
          slottedBtn,
          slotInSurface,
          surface,
          innerClosed,
          innerHost,
          outerClosed,
          outerHost,
          doc,
          winWithNode,
        ] as unknown as EventTarget[];
      innerClosed.dispatch(btnEv, true);
      Object.defineProperty(btnEv, 'eventPhase', { value: 3, configurable: true });
      try {
        surface.dispatch(btnEv);
      } finally {
        Object.defineProperty(btnEv, 'eventPhase', { value: 0, configurable: true });
      }
      expect(harness.ctrl.hoveredId, 'nested-closed-slotted-clears').toBeNull();
      expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, 'nested-closed-slotted-stays-null').toBeNull();

      // Re-establish hover on n1 (now at p0Mid), then dispatch prevented foreign headerBtn & outerSibling events.
      dispatchOnCanvas(p0Mid.x, p0Mid.y);
      expect(harness.ctrl.hoveredId).toBe('n1');

      const { event: hdrEv } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 2, headerBtn, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(hdrEv, 'target', { value: outerHost, configurable: true });
      hdrEv.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(hdrEv, true);
      hdrEv.preventDefault();
      Object.defineProperty(hdrEv, 'target', { value: headerBtn, configurable: true });
      hdrEv.composedPath = () =>
        [
          headerBtn,
          innerHost,
          outerClosed,
          outerHost,
          doc,
          winWithNode,
        ] as unknown as EventTarget[];
      outerClosed.dispatch(hdrEv, true);
      hdrEv.composedPath = () =>
        [
          headerBtn,
          slotInHeader,
          headerDiv,
          innerClosed,
          innerHost,
          outerClosed,
          outerHost,
          doc,
          winWithNode,
        ] as unknown as EventTarget[];
      innerClosed.dispatch(hdrEv, true);
      expect(harness.runtime.editor!.swap('n0', 'n1', 1)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, 'nested-closed-header-btn-foreign').toBe('n0');

      const { event: outEv } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 3, outerSibling, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(outEv, 'target', { value: outerHost, configurable: true });
      outEv.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(outEv, true);
      outEv.preventDefault();
      Object.defineProperty(outEv, 'target', { value: outerSibling, configurable: true });
      outEv.composedPath = () =>
        [outerSibling, outerClosed, outerHost, doc, winWithNode] as unknown as EventTarget[];
      outerClosed.dispatch(outEv, true);
      expect(harness.runtime.editor!.swap('n0', 'n1', 2)).toMatchObject({ ok: true });
      step();
      expect(harness.ctrl.hoveredId, 'nested-closed-outer-sibling-foreign').toBe('n1');
    } finally {
      harness.adapter.dispose();
    }
  }

  // (54) Foreign shadow capture clears when (a) a removed inner capturer fires lostpointercapture on document,
  //      and (b) surfaceA reparents from inner closed S up to outer closed R while B stays captured in S.
  {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const outerHost = new ShadowNode();
    outerHost.ownerDocument = doc;
    const outerR = new MockShadowRoot(outerHost, 'closed');
    const innerHost = new ShadowNode();
    innerHost.ownerDocument = doc;
    innerHost.rootOverride = outerR;
    const innerS = new MockShadowRoot(innerHost, 'closed');
    const compHost = new ShadowNode();
    compHost.ownerDocument = doc;
    compHost.rootOverride = innerS;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = innerS;
    canvas.rootOverride = innerS;
    innerS.elementFromPoint = () => canvas;
    innerS.hitTarget = canvas;
    outerR.elementFromPoint = () => canvas;
    outerR.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, 'foreign-capture-doc-and-reparent', {
      placement: {
        baseKey: 'foreign-capture-doc-and-reparent',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const harness = makeHarness(env, () => scene, cam);
    try {
      const p0 = harness.slotCenter('n0');
      const p1 = harness.slotCenter('n1');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };

      // (a) Capturer inside compHost is removed; browser fires lostpointercapture on ownerDocument.
      const { event: got1 } = makePtrEvent('gotpointercapture', p0Mid.x, p0Mid.y, 1, compHost, {
        pointerType: 'mouse',
      });
      Object.defineProperty(got1, 'target', { value: compHost, configurable: true });
      innerS.dispatch(got1, true);
      const { event: lostDoc } = makePtrEvent('lostpointercapture', p0Mid.x, p0Mid.y, 1, compHost, {
        pointerType: 'mouse',
      });
      Object.defineProperty(lostDoc, 'target', { value: doc, configurable: true });
      winWithNode.dispatch(lostDoc, true);
      winWithNode.dispatch(lostDoc, false);

      const { event: move0 } = makePtrEvent('pointermove', p0Mid.x, p0Mid.y, 1, canvas, {
        buttons: 0,
      });
      Object.defineProperty(move0, 'target', { value: outerHost, configurable: true });
      move0.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(move0, true);
      doc.dispatch(move0, true);
      Object.defineProperty(move0, 'target', { value: innerHost, configurable: true });
      outerR.dispatch(move0, true);
      Object.defineProperty(move0, 'target', { value: canvas, configurable: true });
      move0.composedPath = () =>
        [
          canvas,
          surface,
          innerS,
          innerHost,
          outerR,
          outerHost,
          doc,
          winWithNode,
        ] as unknown as EventTarget[];
      innerS.dispatch(move0, true);
      Object.defineProperty(move0, 'eventPhase', { value: 3, configurable: true });
      try {
        surface.dispatch(move0);
      } finally {
        Object.defineProperty(move0, 'eventPhase', { value: 0, configurable: true });
      }
      expect(harness.ctrl.hoveredId, 'doc-lostpointercapture-restores-hover').toBe('n0');

      // (b) compHost captures pointerId=1 in innerS; surface reparents up to outerR (without blur/resize).
      const { event: got2 } = makePtrEvent('gotpointercapture', p1Mid.x, p1Mid.y, 1, compHost, {
        pointerType: 'mouse',
      });
      Object.defineProperty(got2, 'target', { value: compHost, configurable: true });
      innerS.dispatch(got2, true);
      surface.rootOverride = outerR;
      canvas.rootOverride = outerR;
      const { event: move1 } = makePtrEvent('pointermove', p1Mid.x, p1Mid.y, 1, canvas, {
        buttons: 0,
      });
      Object.defineProperty(move1, 'target', { value: outerHost, configurable: true });
      move1.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
      winWithNode.dispatch(move1, true);
      doc.dispatch(move1, true);
      Object.defineProperty(move1, 'target', { value: canvas, configurable: true });
      move1.composedPath = () =>
        [canvas, surface, outerR, outerHost, doc, winWithNode] as unknown as EventTarget[];
      outerR.dispatch(move1, true);
      Object.defineProperty(move1, 'eventPhase', { value: 3, configurable: true });
      try {
        surface.dispatch(move1);
      } finally {
        Object.defineProperty(move1, 'eventPhase', { value: 0, configurable: true });
      }
      expect(harness.ctrl.hoveredId, 'reparent-inner-to-outer-prunes-capture').toBe('n1');
    } finally {
      harness.adapter.dispose();
    }
  }

  // (55) Explicit setHover(id, 'pointer') called after preventDefault() in document capture on a
  //      foreign tentative closed-ShadowRoot event must not be overwritten by untrackEvent().
  for (const targetHover of ['n2', null] as const) {
    const env = makeEnv();
    const { win, doc, surface, canvas } = env;
    class ShadowNode extends MockEl {
      contains(other: unknown) {
        let cur = other as MockEl | null;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
    }
    const winWithNode = Object.assign(win, { Node: MockEl });
    const shadowHost = new ShadowNode();
    shadowHost.ownerDocument = doc;
    const closedRoot = new MockShadowRoot(shadowHost, 'closed');
    const sibling = new ShadowNode();
    sibling.ownerDocument = doc;
    sibling.rootOverride = closedRoot;
    Object.setPrototypeOf(surface, ShadowNode.prototype);
    Object.setPrototypeOf(canvas, ShadowNode.prototype);
    surface.rootOverride = closedRoot;
    canvas.rootOverride = closedRoot;
    closedRoot.elementFromPoint = () => canvas;
    closedRoot.hitTarget = canvas;

    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const scene = prepareScene(packScene(graph), world, `untrack-pointer-source-${targetHover}`, {
      placement: {
        baseKey: `untrack-pointer-source-${targetHover}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const hoverLog: Array<string | null> = [];
    const harness = makeHarness(env, () => scene, cam, {
      onHoverChange(e) {
        hoverLog.push(e.next?.id ?? null);
      },
    });
    const onDocUp = (e: Event) => {
      const ptr = e as PointerEvent;
      if (ptr.pointerId === 2) {
        ptr.preventDefault();
        harness.ctrl.setHover(targetHover, 'pointer');
      }
    };
    doc.addEventListener('pointerup', onDocUp, { capture: true });
    try {
      const p0 = harness.slotCenter('n0');
      const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
      sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, {
        buttons: 0,
        root: closedRoot,
      });
      expect(harness.ctrl.hoveredId).toBe('n0');
      hoverLog.length = 0;

      const { event: sibUp } = makePtrEvent('pointerup', p0Mid.x, p0Mid.y, 2, sibling, {
        pointerType: 'pen',
        buttons: 0,
      });
      Object.defineProperty(sibUp, 'target', { value: shadowHost, configurable: true });
      winWithNode.dispatch(sibUp, true);
      doc.dispatch(sibUp, true);
      Object.defineProperty(sibUp, 'target', { value: sibling, configurable: true });
      closedRoot.dispatch(sibUp, true);
      expect(harness.ctrl.hoveredId, `untrack-keeps-explicit-${targetHover}`).toBe(targetHover);
      expect(hoverLog, `untrack-log-no-bounce-${targetHover}`).toEqual([targetHover]);
    } finally {
      doc.removeEventListener('pointerup', onDocUp, { capture: true });
      harness.adapter.dispose();
    }
  }

  // (56) Throwing from onPreview after a nested step(), preventDefault(), and synchronous setScene()
  //      must still clear rejected hover on frame 1 of the new scene while preserving explicit setHover('n2').
  for (const explicitOverride of [false, true]) {
    const env = makeEnv();
    const { win, doc, surface } = env;
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    const cam = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    let presented = true;
    let currentMove: PointerEvent | undefined;
    let triggered = false;
    const onDocMove = (e: Event) => {
      currentMove = e as PointerEvent;
    };
    doc.addEventListener('pointermove', onDocMove, { capture: true });
    const adapterHolder: { current?: ReturnType<typeof attachRuntimeInput> } = {};
    const stepHolder: { current?: () => void } = {};
    const nextScene = prepareScene(
      packScene(graph),
      world,
      `onpreview-throw-scene-2-${explicitOverride}`,
      {
        placement: {
          baseKey: `onpreview-throw-scene-2-${explicitOverride}`,
          canMove: () => true,
          canSwap: () => true,
        },
      },
    );
    let activeScene = prepareScene(
      packScene(graph),
      world,
      `onpreview-throw-scene-1-${explicitOverride}`,
      {
        placement: {
          baseKey: `onpreview-throw-scene-1-${explicitOverride}`,
          canMove: () => true,
          canSwap: () => true,
          onPreview(p) {
            if (p?.swap && p.reason === null && currentMove && !triggered) {
              triggered = true;
              stepHolder.current?.();
              currentMove.preventDefault();
              activeScene = nextScene;
              presented = false;
              adapterHolder.current?.reset(false);
              if (explicitOverride) {
                ctrl.setHover('n2');
              }
              throw new Error('preview-boom');
            }
          },
        },
      },
    );
    const { controller: ctrl, presentation } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: activeScene.snapshot,
        validatedTargets: activeScene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapterHolder.current?.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: () => activeScene,
      ready: () => true,
      active: () => adapterHolder.current?.placement.active ?? false,
      begin: (id) => adapterHolder.current!.placement.begin(id),
      cancel: () => adapterHolder.current!.placement.cancel(),
      publish(_b, draft, accepted) {
        const preparedMove = activeScene.prepareMove(draft);
        draft.commit();
        preparedMove.commit({ installSceneChunk() {}, setChunk() {} });
        adapterHolder.current!.commitMove(accepted);
      },
    });
    const adapter = attachRuntimeInput(
      surface as unknown as HTMLElement,
      cam,
      {
        canvas: env.canvas as unknown as HTMLCanvasElement,
        controller: ctrl,
        placement: {
          scene: () => activeScene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: surface.rect.width, height: surface.rect.height }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt(x, y, factor) {
          cam.zoomAt(x, y, factor);
        },
        view: () => (presented ? cam : null),
        presentedView: () => (presented ? cam : null),
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => presented,
        canPick: () => presented,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(activeScene, cam, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    adapterHolder.current = adapter;
    runtime.install();
    const step = () => {
      presented = true;
      adapter.placement.prepare(noopRenderer, cam, undefined, 100, 'full');
      adapter.placement.commit();
      adapter.placement.flush();
      const hit = adapter.prepareHover(cam, 'full', false);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    stepHolder.current = step;
    try {
      const s = activeScene.placement!;
      const w1 = s.world(s.slotFor('n1')!);
      const p1 = cam.project(w1.u, w1.v, 0, { x: 0, y: 0 });
      const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
      expect(runtime.editor!.begin('n0')).toMatchObject({ ok: true });
      step();
      expect(() =>
        sendFull(win, doc, surface, 'pointermove', p1Mid.x, p1Mid.y, 1, { buttons: 0 }),
      ).toThrow('preview-boom');
      step();
      expect(ctrl.hoveredId, `onpreview-throw-setScene-frame1-${explicitOverride}`).toBe(
        explicitOverride ? 'n2' : null,
      );
      cam.panBy(150, 0);
      step();
      expect(ctrl.hoveredId, `onpreview-throw-setScene-after-pan-${explicitOverride}`).toBe(
        explicitOverride ? 'n2' : null,
      );
    } finally {
      doc.removeEventListener('pointermove', onDocMove, { capture: true });
      adapter.dispose();
    }
  }

  // (57) Layout shift before engine window-capture (including shifting a sibling mounted surface B under the point),
  //      child-control capture released over a sibling mounted surface B, and state-preserving B->A moveBefore or
  //      slot reassignment in a closed ShadowRoot must preserve explicit setHover('n2') (and own captures block
  //      premature swap hover before delivery).
  for (const viewMode of ['plan', 'isometric'] as const) {
    for (const variant of [
      'layout-shift',
      'layout-shift-sibling',
      'child-capture-outside',
      'move-before-b-to-a',
      'slot-reassign-b-to-a-real',
      'slot-reassign-b-to-a-mock',
      'nested-outer-to-inner-slot-real',
      'nested-outer-to-inner-slot-mock',
      'nested-wrapped-slot-static-own',
      'nested-wrapped-slot-b-to-a',
      'nested-mixed-open-wrapped-slot-b-to-a',
    ] as const) {
      const env = makeEnv();
      const { win, doc, surface, canvas } = env;
      class ShadowNode extends MockEl {
        tagName = 'DIV';
        slot = '';
        name = '';
        assignedList: MockEl[] = [];
        matches(selector?: string) {
          return this.tagName === 'BUTTON' && Boolean(selector?.includes('button'));
        }
        contains(other: unknown) {
          let cur = other as MockEl | null;
          while (cur) {
            if (cur === this) {
              return true;
            }
            cur = cur.parentNode;
          }
          return false;
        }
        assignedNodes() {
          return this.assignedList;
        }
      }
      const winWithNode = Object.assign(win, { Node: MockEl });
      const isNestedWrapped =
        variant === 'nested-wrapped-slot-static-own' ||
        variant === 'nested-wrapped-slot-b-to-a' ||
        variant === 'nested-mixed-open-wrapped-slot-b-to-a';
      const isMixedOpenWrapped = variant === 'nested-mixed-open-wrapped-slot-b-to-a';
      const isNestedOuterSlot =
        variant === 'nested-outer-to-inner-slot-real' ||
        variant === 'nested-outer-to-inner-slot-mock';
      const outerHost = new ShadowNode();
      outerHost.ownerDocument = doc;
      const outerClosed = new MockShadowRoot(outerHost, 'closed');
      const midHost = new ShadowNode();
      midHost.ownerDocument = doc;
      midHost.rootOverride = outerClosed;
      const midOpen = new MockShadowRoot(midHost, 'open');
      const outerPanel = new ShadowNode();
      outerPanel.ownerDocument = doc;
      outerPanel.rootOverride = outerClosed;
      const shadowHost = new ShadowNode();
      shadowHost.ownerDocument = doc;
      if (isMixedOpenWrapped) {
        shadowHost.rootOverride = midOpen;
      } else if (isNestedOuterSlot || isNestedWrapped) {
        shadowHost.rootOverride = outerClosed;
      }
      const closedRoot = new MockShadowRoot(shadowHost, 'closed');
      const surfaceB = new ShadowNode();
      surfaceB.ownerDocument = doc;
      const origRectB = {
        left: 600,
        top: 0,
        right: 1200,
        bottom: 600,
        width: 600,
        height: 600,
      } as DOMRect;
      surfaceB.rect = origRectB;
      const canvasB = new ShadowNode();
      canvasB.ownerDocument = doc;
      canvasB.parentNode = surfaceB;
      const childBtn = new ShadowNode();
      childBtn.tagName = 'BUTTON';
      childBtn.ownerDocument = doc;
      childBtn.parentNode = variant === 'move-before-b-to-a' ? surfaceB : surface;
      childBtn.rootOverride = closedRoot;
      const slotA = new ShadowNode();
      slotA.tagName = 'SLOT';
      slotA.name = 'a';
      slotA.ownerDocument = doc;
      slotA.parentNode = surface;
      slotA.rootOverride = closedRoot;
      const slotB = new ShadowNode();
      slotB.tagName = 'SLOT';
      slotB.name = 'b';
      slotB.ownerDocument = doc;
      slotB.parentNode = surfaceB;
      slotB.rootOverride = closedRoot;
      const outerSlot = new ShadowNode();
      outerSlot.tagName = 'SLOT';
      outerSlot.name = 'm';
      outerSlot.ownerDocument = doc;
      outerSlot.rootOverride = outerClosed;
      const midSlot = new ShadowNode();
      midSlot.tagName = 'SLOT';
      midSlot.name = 'p';
      midSlot.ownerDocument = doc;
      midSlot.rootOverride = midOpen;
      const outerWrap = new ShadowNode();
      outerWrap.ownerDocument = doc;
      outerWrap.rootOverride = outerClosed;
      const innerWrap = new ShadowNode();
      innerWrap.ownerDocument = doc;
      innerWrap.rootOverride = isMixedOpenWrapped ? midOpen : outerClosed;
      innerWrap.slot = variant === 'nested-wrapped-slot-static-own' ? 'a' : 'b';
      innerWrap.parentNode = shadowHost;
      if (isMixedOpenWrapped) {
        outerWrap.slot = 'p';
        outerWrap.parentNode = midHost;
        Object.assign(outerWrap, { assignedSlot: midSlot });
        outerSlot.parentNode = outerWrap;
        midSlot.parentNode = innerWrap;
      } else if (isNestedWrapped) {
        outerSlot.parentNode = innerWrap;
      }
      const slottedBtn = new ShadowNode();
      slottedBtn.tagName = 'BUTTON';
      slottedBtn.slot = isNestedWrapped ? 'm' : isNestedOuterSlot ? '' : 'b';
      slottedBtn.ownerDocument = doc;
      slottedBtn.parentNode = isNestedWrapped
        ? outerHost
        : isNestedOuterSlot
          ? outerPanel
          : shadowHost;
      if (isNestedOuterSlot) {
        slottedBtn.rootOverride = outerClosed;
      }
      slottedBtn.assignedSlot = null;
      if (isNestedWrapped) {
        outerSlot.assignedList = [slottedBtn];
        midSlot.assignedList = [outerWrap];
        if (variant === 'nested-wrapped-slot-static-own') {
          slotA.assignedList = [innerWrap];
          slotB.assignedList = [];
        } else {
          slotA.assignedList = [];
          slotB.assignedList = [innerWrap];
        }
        Object.assign(outerClosed, {
          querySelectorAll(selector: string) {
            return selector === 'slot' ? [outerSlot] : [];
          },
        });
        Object.assign(midOpen, {
          querySelectorAll(selector: string) {
            return selector === 'slot' ? [midSlot] : [];
          },
        });
        Object.assign(closedRoot, {
          querySelectorAll(selector: string) {
            return selector === 'slot' ? [slotA, slotB] : [];
          },
        });
      } else {
        slotB.assignedList = isNestedOuterSlot ? [] : [slottedBtn];
        if (
          variant === 'slot-reassign-b-to-a-real' ||
          variant === 'nested-outer-to-inner-slot-real'
        ) {
          Object.assign(closedRoot, {
            querySelectorAll(selector: string) {
              return selector === 'slot' ? [slotA, slotB] : [];
            },
          });
        }
      }
      Object.setPrototypeOf(surface, ShadowNode.prototype);
      Object.setPrototypeOf(canvas, ShadowNode.prototype);
      surface.rootOverride = closedRoot;
      canvas.rootOverride = closedRoot;
      surfaceB.rootOverride = closedRoot;
      canvasB.rootOverride = closedRoot;
      const origRect = surface.rect;
      const hasSiblingB = variant !== 'layout-shift';
      const isCaptureVariant = variant !== 'layout-shift' && variant !== 'layout-shift-sibling';
      const isSlottedVariant =
        variant === 'slot-reassign-b-to-a-real' ||
        variant === 'slot-reassign-b-to-a-mock' ||
        isNestedOuterSlot ||
        isNestedWrapped;
      const expectsMode1 =
        variant === 'child-capture-outside' ||
        variant === 'move-before-b-to-a' ||
        variant === 'slot-reassign-b-to-a-real' ||
        variant === 'nested-outer-to-inner-slot-real' ||
        isNestedWrapped;
      closedRoot.elementFromPoint = ((x: number, y: number) => {
        if (
          x >= surface.rect.left &&
          x < surface.rect.right &&
          y >= surface.rect.top &&
          y < surface.rect.bottom
        ) {
          return canvas;
        }
        if (
          hasSiblingB &&
          x >= surfaceB.rect.left &&
          x < surfaceB.rect.right &&
          y >= surfaceB.rect.top &&
          y < surfaceB.rect.bottom
        ) {
          return canvasB;
        }
        return null;
      }) as unknown as () => MockEl | null;
      closedRoot.hitTarget = canvas;

      const evType = isCaptureVariant ? 'pointerup' : 'pointermove';
      let shiftArmed = false;
      const onEarlyWin = () => {
        if (!shiftArmed) {
          return;
        }
        shiftArmed = false;
        surface.rect = {
          left: -300,
          top: 0,
          right: 300,
          bottom: 600,
          width: 600,
          height: 600,
        } as DOMRect;
        if (variant === 'layout-shift-sibling') {
          surfaceB.rect = {
            left: 300,
            top: 0,
            right: 900,
            bottom: 600,
            width: 600,
            height: 600,
          } as DOMRect;
        }
      };
      // Register before mount so this listener runs before engine's window-capture listener.
      winWithNode.addEventListener(evType, onEarlyWin, { capture: true });

      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const scene = prepareScene(
        packScene(graph),
        world,
        `closed-outside-veto-${viewMode}-${variant}`,
        {
          placement: {
            baseKey: `closed-outside-veto-${viewMode}-${variant}`,
            canMove: () => true,
            canSwap: () => true,
          },
        },
      );
      const cam = createViewportCamera({
        mode: viewMode,
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harness = makeHarness(env, () => scene, cam);
      const harnessB = hasSiblingB
        ? makeHarness(
            { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
            () =>
              prepareScene(packScene(graph), world, `closed-outside-b-${viewMode}-${variant}`, {
                placement: {
                  baseKey: `closed-outside-b-${viewMode}-${variant}`,
                  canMove: () => false,
                },
              }),
            createViewportCamera({
              mode: viewMode,
              centerU: 3,
              centerV: 3,
              widthCss: 600,
              heightCss: 600,
              zoom: 60,
            }),
          )
        : undefined;
      const step = () => {
        const hit = harness.adapter.prepareHover(cam, 'full', false);
        if (hit !== undefined) {
          harness.presentation.prepare(undefined, hit);
          harness.presentation.commit();
        }
        harness.adapter.commitHover();
      };
      let docArmed = false;
      let docHoverBeforeExplicit: string | null | undefined;
      const onDoc = (e: Event) => {
        if (!docArmed) {
          return;
        }
        docArmed = false;
        surface.rect = origRect;
        surfaceB.rect = origRectB;
        e.preventDefault();
        if (expectsMode1) {
          expect(harness.runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
          step();
          docHoverBeforeExplicit = harness.ctrl.hoveredId;
        }
        harness.ctrl.setHover('n2', 'pointer');
        cam.panBy(1, 0);
        step();
      };
      doc.addEventListener(evType, onDoc, { capture: true });
      try {
        const p0 = harness.slotCenter('n0');
        const p1 = harness.slotCenter('n1');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        const p1Mid = { x: p1.x + 10, y: p1.y + 10 };
        if (isNestedOuterSlot || isNestedWrapped) {
          const { event: initMove } = makePtrEvent('pointermove', p0Mid.x, p0Mid.y, 1, canvas, {
            buttons: 0,
          });
          Object.defineProperty(initMove, 'target', { value: outerHost, configurable: true });
          initMove.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
          winWithNode.dispatch(initMove, true);
          doc.dispatch(initMove, true);
          Object.defineProperty(initMove, 'target', {
            value: isMixedOpenWrapped ? midHost : shadowHost,
            configurable: true,
          });
          outerClosed.dispatch(initMove, true);
          if (isMixedOpenWrapped) {
            Object.defineProperty(initMove, 'target', { value: shadowHost, configurable: true });
            midOpen.dispatch(initMove, true);
          }
          Object.defineProperty(initMove, 'target', { value: canvas, configurable: true });
          initMove.composedPath = () =>
            (isMixedOpenWrapped
              ? [
                  canvas,
                  surface,
                  closedRoot,
                  shadowHost,
                  midOpen,
                  midHost,
                  outerClosed,
                  outerHost,
                  doc,
                  winWithNode,
                ]
              : [
                  canvas,
                  surface,
                  closedRoot,
                  shadowHost,
                  outerClosed,
                  outerHost,
                  doc,
                  winWithNode,
                ]) as unknown as EventTarget[];
          closedRoot.dispatch(initMove, true);
          Object.defineProperty(initMove, 'eventPhase', { value: 3, configurable: true });
          try {
            surface.dispatch(initMove);
          } finally {
            Object.defineProperty(initMove, 'eventPhase', { value: 0, configurable: true });
          }
        } else {
          sendFull(winWithNode, doc, surface, 'pointermove', p0Mid.x, p0Mid.y, 1, {
            buttons: 0,
            root: closedRoot,
          });
        }
        expect(harness.ctrl.hoveredId).toBe('n0');

        if (isCaptureVariant) {
          const capturer = isSlottedVariant ? slottedBtn : childBtn;
          const { event: gotCap } = makePtrEvent(
            'gotpointercapture',
            p0Mid.x,
            p0Mid.y,
            2,
            capturer,
            { pointerType: 'pen' },
          );
          Object.defineProperty(gotCap, 'target', { value: capturer, configurable: true });
          gotCap.composedPath = () =>
            (isMixedOpenWrapped
              ? [
                  slottedBtn,
                  outerSlot,
                  outerWrap,
                  midSlot,
                  innerWrap,
                  slotB,
                  surfaceB,
                  closedRoot,
                  shadowHost,
                  midOpen,
                  midHost,
                  outerClosed,
                  outerHost,
                  doc,
                  winWithNode,
                ]
              : isNestedWrapped
                ? [
                    slottedBtn,
                    outerSlot,
                    innerWrap,
                    variant === 'nested-wrapped-slot-static-own' ? slotA : slotB,
                    variant === 'nested-wrapped-slot-static-own' ? surface : surfaceB,
                    closedRoot,
                    shadowHost,
                    outerClosed,
                    outerHost,
                    doc,
                    winWithNode,
                  ]
                : isNestedOuterSlot
                  ? [slottedBtn, outerPanel, outerClosed, outerHost, doc, winWithNode]
                  : isSlottedVariant
                    ? [slottedBtn, slotB, surfaceB, closedRoot, shadowHost, doc, winWithNode]
                    : [
                        childBtn,
                        variant === 'move-before-b-to-a' ? surfaceB : surface,
                        closedRoot,
                        shadowHost,
                        doc,
                        winWithNode,
                      ]) as unknown as EventTarget[];
          if (isNestedWrapped) {
            outerClosed.dispatch(gotCap, true);
            if (isMixedOpenWrapped) {
              midOpen.dispatch(gotCap, true);
            }
            closedRoot.dispatch(gotCap, true);
          } else if (isNestedOuterSlot) {
            // Capture originates outside innerHost, so only outerClosed sees gotpointercapture.
            outerClosed.dispatch(gotCap, true);
          } else {
            closedRoot.dispatch(gotCap, true);
          }
          if (variant === 'move-before-b-to-a') {
            // State-preserving move from B into A without losing capture.
            childBtn.parentNode = surface;
          } else if (isNestedWrapped && variant !== 'nested-wrapped-slot-static-own') {
            // State-preserving reassignment of the intermediate wrapper from B into A.
            innerWrap.slot = 'a';
            slotB.assignedList = [];
            slotA.assignedList = [innerWrap];
          } else if (isSlottedVariant && !isNestedWrapped) {
            // State-preserving move/slot reassignment into surface A without losing capture.
            if (isNestedOuterSlot) {
              slottedBtn.parentNode = shadowHost;
            }
            slottedBtn.slot = 'a';
            slotB.assignedList = [];
            slotA.assignedList = [slottedBtn];
          }
        } else {
          shiftArmed = true;
        }
        docArmed = true;
        const innerTarget = isSlottedVariant ? slottedBtn : isCaptureVariant ? childBtn : canvas;
        const outerTarget = isNestedWrapped
          ? slottedBtn
          : isNestedOuterSlot
            ? outerHost
            : isSlottedVariant
              ? slottedBtn
              : shadowHost;
        const x = isCaptureVariant ? 650 : Math.max(p1Mid.x, 320);
        const { event: ev } = makePtrEvent(
          evType,
          x,
          p1Mid.y,
          isCaptureVariant ? 2 : 1,
          innerTarget,
          {
            pointerType: isCaptureVariant ? 'pen' : 'mouse',
            buttons: 0,
          },
        );
        Object.defineProperty(ev, 'target', { value: outerTarget, configurable: true });
        ev.composedPath = () =>
          (isNestedWrapped
            ? [slottedBtn, outerHost, doc, winWithNode]
            : outerTarget === slottedBtn
              ? [slottedBtn, shadowHost, doc, winWithNode]
              : [outerTarget, doc, winWithNode]) as unknown as EventTarget[];
        winWithNode.dispatch(ev, true);
        doc.dispatch(ev, true);
        if (expectsMode1) {
          expect(docHoverBeforeExplicit, `own-capture-mode1-blocks-${viewMode}-${variant}`).toBe(
            'n0',
          );
        }
        expect(harness.ctrl.hoveredId, `outside-veto-nested-${viewMode}-${variant}`).toBe('n2');
        Object.defineProperty(ev, 'target', { value: innerTarget, configurable: true });
        ev.composedPath = () =>
          (isMixedOpenWrapped
            ? [
                slottedBtn,
                outerSlot,
                outerWrap,
                midSlot,
                innerWrap,
                slotA,
                surface,
                closedRoot,
                shadowHost,
                midOpen,
                midHost,
                outerClosed,
                outerHost,
                doc,
                winWithNode,
              ]
            : isNestedWrapped
              ? [
                  slottedBtn,
                  outerSlot,
                  innerWrap,
                  slotA,
                  surface,
                  closedRoot,
                  shadowHost,
                  outerClosed,
                  outerHost,
                  doc,
                  winWithNode,
                ]
              : isNestedOuterSlot
                ? [
                    slottedBtn,
                    slotA,
                    surface,
                    closedRoot,
                    shadowHost,
                    outerClosed,
                    outerHost,
                    doc,
                    winWithNode,
                  ]
                : isSlottedVariant
                  ? [slottedBtn, slotA, surface, closedRoot, shadowHost, doc, winWithNode]
                  : [
                      innerTarget,
                      surface,
                      closedRoot,
                      shadowHost,
                      doc,
                      winWithNode,
                    ]) as unknown as EventTarget[];
        if (isNestedOuterSlot || isNestedWrapped) {
          outerClosed.dispatch(ev, true);
          if (isMixedOpenWrapped) {
            midOpen.dispatch(ev, true);
          }
        }
        closedRoot.dispatch(ev, true);
        Object.defineProperty(ev, 'eventPhase', { value: 3, configurable: true });
        try {
          surface.dispatch(ev);
        } finally {
          Object.defineProperty(ev, 'eventPhase', { value: 0, configurable: true });
        }
        if (isCaptureVariant) {
          const { event: lostChild } = makePtrEvent(
            'lostpointercapture',
            x,
            p1Mid.y,
            2,
            innerTarget,
            { pointerType: 'pen' },
          );
          Object.defineProperty(lostChild, 'target', { value: outerTarget, configurable: true });
          winWithNode.dispatch(lostChild, true);
        }
        expect(harness.ctrl.hoveredId, `outside-veto-delivered-${viewMode}-${variant}`).toBe('n2');
        cam.panBy(1, 0);
        step();
        expect(harness.ctrl.hoveredId, `outside-veto-after-pan-${viewMode}-${variant}`).toBe('n2');
      } finally {
        surface.rect = origRect;
        surfaceB.rect = origRectB;
        winWithNode.removeEventListener(evType, onEarlyWin, { capture: true });
        doc.removeEventListener(evType, onDoc, { capture: true });
        harnessB?.adapter.dispose();
        harness.adapter.dispose();
      }
    }
  }

  // (58) Foreign closed-ShadowRoot idle and captured events (light-DOM slotted button in B,
  //      nested closed-root sibling B, ordinary sibling button, slotted button capture released over
  //      canvas A including from an outer closed ShadowRoot, state-preserving child move out of A,
  //      and state-preserving A->B slot reassignment) must not block frame-1 hover updates on A.
  for (const evType of ['pointermove', 'pointerup'] as const) {
    for (const foreignKind of [
      'slotted-button-b',
      'nested-closed-b',
      'sibling-button',
      'slotted-capture-over-a',
      'outer-closed-slotted-capture-over-a',
      'nested-inner-slot-to-outer-sibling',
      'reparented-child-capture',
      'slot-reassign-a-to-b-real',
      'slot-reassign-a-to-b-mock',
      'nested-wrapped-slot-reassign-a-to-b',
      'nested-wrapped-slot-outer-panel',
    ] as const) {
      const envA = makeEnv();
      const { win, doc, surface: surfaceA, canvas: canvasA } = envA;
      class ShadowNode extends MockEl {
        tagName = 'DIV';
        slot = '';
        name = '';
        assignedList: MockEl[] = [];
        matches(selector?: string) {
          return this.tagName === 'BUTTON' && Boolean(selector?.includes('button'));
        }
        contains(other: unknown) {
          let cur = other as MockEl | null;
          while (cur) {
            if (cur === this) {
              return true;
            }
            cur = cur.parentNode;
          }
          return false;
        }
        assignedNodes() {
          return this.assignedList;
        }
      }
      const winWithNode = Object.assign(win, { Node: MockEl });
      const isNestedWrappedForeign =
        foreignKind === 'nested-wrapped-slot-reassign-a-to-b' ||
        foreignKind === 'nested-wrapped-slot-outer-panel';
      const isOuterNested =
        foreignKind === 'outer-closed-slotted-capture-over-a' ||
        foreignKind === 'nested-inner-slot-to-outer-sibling' ||
        isNestedWrappedForeign;
      const outerHost = new ShadowNode();
      outerHost.ownerDocument = doc;
      const outerClosed = new MockShadowRoot(outerHost, 'closed');
      const outerPanel = new ShadowNode();
      outerPanel.ownerDocument = doc;
      outerPanel.rootOverride = outerClosed;
      const shadowHost = new ShadowNode();
      shadowHost.ownerDocument = doc;
      if (isOuterNested) {
        shadowHost.rootOverride = outerClosed;
      }
      const closedRoot = new MockShadowRoot(shadowHost, 'closed');
      const surfaceB = new ShadowNode();
      surfaceB.ownerDocument = doc;
      surfaceB.rect = {
        left: 600,
        top: 0,
        right: 1200,
        bottom: 600,
        width: 600,
        height: 600,
      } as DOMRect;
      const canvasB = new ShadowNode();
      canvasB.ownerDocument = doc;
      canvasB.parentNode = surfaceB;
      const slotA = new ShadowNode();
      slotA.tagName = 'SLOT';
      slotA.name = 'a';
      slotA.ownerDocument = doc;
      slotA.parentNode = surfaceA;
      slotA.rootOverride = closedRoot;
      const slotB = new ShadowNode();
      slotB.tagName = 'SLOT';
      slotB.name = 'b';
      slotB.ownerDocument = doc;
      slotB.parentNode = surfaceB;
      slotB.rootOverride = closedRoot;
      const outerSlot = new ShadowNode();
      outerSlot.tagName = 'SLOT';
      outerSlot.name = 'm';
      outerSlot.ownerDocument = doc;
      outerSlot.rootOverride = outerClosed;
      const innerWrap = new ShadowNode();
      innerWrap.slot = 'a';
      innerWrap.ownerDocument = doc;
      innerWrap.parentNode = shadowHost;
      innerWrap.rootOverride = outerClosed;
      outerSlot.parentNode =
        foreignKind === 'nested-wrapped-slot-outer-panel' ? outerPanel : innerWrap;
      const buttonB = new ShadowNode();
      buttonB.tagName = 'BUTTON';
      buttonB.slot = isNestedWrappedForeign
        ? 'm'
        : foreignKind === 'slot-reassign-a-to-b-real' ||
            foreignKind === 'slot-reassign-a-to-b-mock' ||
            foreignKind === 'nested-inner-slot-to-outer-sibling'
          ? 'a'
          : 'b';
      buttonB.ownerDocument = doc;
      buttonB.parentNode = isNestedWrappedForeign ? outerHost : shadowHost;
      if (isOuterNested && !isNestedWrappedForeign) {
        buttonB.rootOverride = outerClosed;
      }
      buttonB.assignedSlot = null;
      if (isNestedWrappedForeign) {
        outerSlot.assignedList = [buttonB];
        slotA.assignedList =
          foreignKind === 'nested-wrapped-slot-reassign-a-to-b' ? [innerWrap] : [];
        Object.assign(outerClosed, {
          querySelectorAll(selector: string) {
            return selector === 'slot' ? [outerSlot] : [];
          },
        });
        Object.assign(closedRoot, {
          querySelectorAll(selector: string) {
            return selector === 'slot' ? [slotA, slotB] : [];
          },
        });
      } else if (foreignKind === 'slot-reassign-a-to-b-real') {
        slotA.assignedList = [buttonB];
        Object.assign(closedRoot, {
          querySelectorAll(selector: string) {
            return selector === 'slot' ? [slotA, slotB] : [];
          },
        });
      }
      const nestedHost = new ShadowNode();
      nestedHost.ownerDocument = doc;
      nestedHost.rootOverride = closedRoot;
      const nestedClosed = new MockShadowRoot(nestedHost, 'closed');
      const siblingBtn = new ShadowNode();
      siblingBtn.tagName = 'BUTTON';
      siblingBtn.ownerDocument = doc;
      siblingBtn.rootOverride = closedRoot;
      const siblingPanel = new ShadowNode();
      siblingPanel.ownerDocument = doc;
      siblingPanel.rootOverride = closedRoot;
      const movableChild = new ShadowNode();
      movableChild.tagName = 'BUTTON';
      movableChild.ownerDocument = doc;
      movableChild.parentNode = surfaceA;
      movableChild.rootOverride = closedRoot;
      Object.setPrototypeOf(surfaceA, ShadowNode.prototype);
      Object.setPrototypeOf(canvasA, ShadowNode.prototype);
      surfaceA.rootOverride = closedRoot;
      canvasA.rootOverride = closedRoot;
      if (foreignKind === 'nested-closed-b') {
        surfaceB.rootOverride = nestedClosed;
        canvasB.rootOverride = nestedClosed;
        nestedClosed.elementFromPoint = () => canvasB;
        nestedClosed.hitTarget = canvasB;
      } else {
        surfaceB.rootOverride = closedRoot;
        canvasB.rootOverride = closedRoot;
      }
      closedRoot.elementFromPoint = ((x: number) => {
        if (x < 600) {
          return canvasA;
        }
        if (foreignKind === 'slotted-button-b') {
          return buttonB;
        }
        if (foreignKind === 'nested-closed-b') {
          return nestedHost;
        }
        if (foreignKind === 'sibling-button') {
          return siblingBtn;
        }
        return siblingPanel;
      }) as unknown as () => MockEl | null;
      closedRoot.hitTarget = canvasA;

      const graph = layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 1 },
      );
      const sceneA = prepareScene(
        packScene(graph),
        world,
        `foreign-f1-a-${evType}-${foreignKind}`,
        {
          placement: {
            baseKey: `foreign-f1-a-${evType}-${foreignKind}`,
            canMove: () => true,
            canSwap: () => true,
          },
        },
      );
      const sceneB = prepareScene(
        packScene(graph),
        world,
        `foreign-f1-b-${evType}-${foreignKind}`,
        {
          placement: { baseKey: `foreign-f1-b-${evType}-${foreignKind}`, canMove: () => false },
        },
      );
      const camA = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const camB = createViewportCamera({
        mode: 'plan',
        centerU: 3,
        centerV: 3,
        widthCss: 600,
        heightCss: 600,
        zoom: 60,
      });
      const harnessA = makeHarness(envA, () => sceneA, camA);
      const harnessB = makeHarness(
        { win: winWithNode, doc, surface: surfaceB, canvas: canvasB },
        () => sceneB,
        camB,
      );
      const stepA = () => {
        const hit = harnessA.adapter.prepareHover(camA, 'full', false);
        if (hit !== undefined) {
          harnessA.presentation.prepare(undefined, hit);
          harnessA.presentation.commit();
        }
        harnessA.adapter.commitHover();
      };
      let armed = false;
      let swapRev = 0;
      let hoverDuringDoc: string | null | undefined;
      const onDoc = (e: Event) => {
        if (!armed) {
          return;
        }
        armed = false;
        e.preventDefault();
        expect(harnessA.runtime.editor!.swap('n0', 'n1', swapRev++)).toMatchObject({ ok: true });
        stepA();
        hoverDuringDoc = harnessA.ctrl.hoveredId;
      };
      doc.addEventListener(evType, onDoc, { capture: true });
      try {
        const p0 = harnessA.slotCenter('n0');
        const p0Mid = { x: p0.x + 10, y: p0.y + 10 };
        if (isOuterNested) {
          const { event: initMove } = makePtrEvent('pointermove', p0Mid.x, p0Mid.y, 1, canvasA, {
            buttons: 0,
          });
          Object.defineProperty(initMove, 'target', { value: outerHost, configurable: true });
          initMove.composedPath = () => [outerHost, doc, winWithNode] as unknown as EventTarget[];
          winWithNode.dispatch(initMove, true);
          doc.dispatch(initMove, true);
          Object.defineProperty(initMove, 'target', { value: shadowHost, configurable: true });
          outerClosed.dispatch(initMove, true);
          Object.defineProperty(initMove, 'target', { value: canvasA, configurable: true });
          initMove.composedPath = () =>
            [
              canvasA,
              surfaceA,
              closedRoot,
              shadowHost,
              outerClosed,
              outerHost,
              doc,
              winWithNode,
            ] as unknown as EventTarget[];
          closedRoot.dispatch(initMove, true);
          Object.defineProperty(initMove, 'eventPhase', { value: 3, configurable: true });
          try {
            surfaceA.dispatch(initMove);
          } finally {
            Object.defineProperty(initMove, 'eventPhase', { value: 0, configurable: true });
          }
        } else {
          sendFull(winWithNode, doc, surfaceA, 'pointermove', p0Mid.x, p0Mid.y, 1, {
            buttons: 0,
            root: closedRoot,
          });
        }
        expect(harnessA.ctrl.hoveredId).toBe('n0');

        if (
          foreignKind === 'slotted-capture-over-a' ||
          foreignKind === 'outer-closed-slotted-capture-over-a'
        ) {
          const { event: gotB } = makePtrEvent('gotpointercapture', 750, 200, 2, buttonB, {
            pointerType: 'pen',
          });
          Object.defineProperty(gotB, 'target', { value: buttonB, configurable: true });
          gotB.composedPath = () =>
            (foreignKind === 'outer-closed-slotted-capture-over-a'
              ? [
                  buttonB,
                  slotB,
                  surfaceB,
                  closedRoot,
                  shadowHost,
                  outerClosed,
                  outerHost,
                  doc,
                  winWithNode,
                ]
              : [
                  buttonB,
                  slotB,
                  surfaceB,
                  closedRoot,
                  shadowHost,
                  doc,
                  winWithNode,
                ]) as unknown as EventTarget[];
          if (foreignKind === 'outer-closed-slotted-capture-over-a') {
            outerClosed.dispatch(gotB, true);
          }
          closedRoot.dispatch(gotB, true);
        } else if (foreignKind === 'nested-inner-slot-to-outer-sibling') {
          const { event: gotA } = makePtrEvent('gotpointercapture', p0Mid.x, p0Mid.y, 2, buttonB, {
            pointerType: 'pen',
          });
          Object.defineProperty(gotA, 'target', { value: buttonB, configurable: true });
          gotA.composedPath = () =>
            [
              buttonB,
              slotA,
              surfaceA,
              closedRoot,
              shadowHost,
              outerClosed,
              outerHost,
              doc,
              winWithNode,
            ] as unknown as EventTarget[];
          outerClosed.dispatch(gotA, true);
          closedRoot.dispatch(gotA, true);
          // State-preserving move out of shadowHost into outerPanel inside outerClosed.
          buttonB.parentNode = outerPanel;
        } else if (isNestedWrappedForeign) {
          const { event: gotWrapped } = makePtrEvent(
            'gotpointercapture',
            p0Mid.x,
            p0Mid.y,
            2,
            buttonB,
            {
              pointerType: 'pen',
            },
          );
          Object.defineProperty(gotWrapped, 'target', { value: buttonB, configurable: true });
          gotWrapped.composedPath = () =>
            (foreignKind === 'nested-wrapped-slot-outer-panel'
              ? [buttonB, outerSlot, outerPanel, outerClosed, outerHost, doc, winWithNode]
              : [
                  buttonB,
                  outerSlot,
                  innerWrap,
                  slotA,
                  surfaceA,
                  closedRoot,
                  shadowHost,
                  outerClosed,
                  outerHost,
                  doc,
                  winWithNode,
                ]) as unknown as EventTarget[];
          outerClosed.dispatch(gotWrapped, true);
          if (foreignKind === 'nested-wrapped-slot-reassign-a-to-b') {
            closedRoot.dispatch(gotWrapped, true);
            innerWrap.slot = 'b';
            slotA.assignedList = [];
            slotB.assignedList = [innerWrap];
          }
        } else if (
          foreignKind === 'slot-reassign-a-to-b-real' ||
          foreignKind === 'slot-reassign-a-to-b-mock'
        ) {
          const { event: gotA } = makePtrEvent('gotpointercapture', p0Mid.x, p0Mid.y, 2, buttonB, {
            pointerType: 'pen',
          });
          Object.defineProperty(gotA, 'target', { value: buttonB, configurable: true });
          gotA.composedPath = () =>
            [
              buttonB,
              slotA,
              surfaceA,
              closedRoot,
              shadowHost,
              doc,
              winWithNode,
            ] as unknown as EventTarget[];
          closedRoot.dispatch(gotA, true);
          // State-preserving slot reassignment from A to B without losing capture.
          buttonB.slot = 'b';
          slotA.assignedList = [];
          slotB.assignedList = [buttonB];
        } else if (foreignKind === 'reparented-child-capture') {
          const { event: gotChild } = makePtrEvent(
            'gotpointercapture',
            p0Mid.x,
            p0Mid.y,
            2,
            movableChild,
            { pointerType: 'pen' },
          );
          Object.defineProperty(gotChild, 'target', { value: movableChild, configurable: true });
          gotChild.composedPath = () =>
            [
              movableChild,
              surfaceA,
              closedRoot,
              shadowHost,
              doc,
              winWithNode,
            ] as unknown as EventTarget[];
          closedRoot.dispatch(gotChild, true);
          // State-preserving move out of surfaceA into siblingPanel (no lostpointercapture).
          movableChild.parentNode = siblingPanel;
        }

        const overA =
          foreignKind === 'slotted-capture-over-a' ||
          foreignKind === 'outer-closed-slotted-capture-over-a' ||
          foreignKind === 'nested-inner-slot-to-outer-sibling' ||
          foreignKind === 'slot-reassign-a-to-b-real' ||
          foreignKind === 'slot-reassign-a-to-b-mock' ||
          isNestedWrappedForeign;
        const x = overA ? p0Mid.x : 750;
        const y = overA ? p0Mid.y : 200;
        const isSlottedB =
          foreignKind === 'slotted-button-b' ||
          foreignKind === 'slotted-capture-over-a' ||
          foreignKind === 'outer-closed-slotted-capture-over-a' ||
          foreignKind === 'nested-inner-slot-to-outer-sibling' ||
          foreignKind === 'slot-reassign-a-to-b-real' ||
          foreignKind === 'slot-reassign-a-to-b-mock' ||
          isNestedWrappedForeign;
        const innerTarget = isSlottedB
          ? buttonB
          : foreignKind === 'nested-closed-b'
            ? nestedHost
            : foreignKind === 'sibling-button'
              ? siblingBtn
              : movableChild;
        const outerTarget = isNestedWrappedForeign
          ? buttonB
          : isOuterNested
            ? outerHost
            : isSlottedB
              ? buttonB
              : shadowHost;
        const rounds =
          foreignKind === 'nested-inner-slot-to-outer-sibling' || isNestedWrappedForeign ? 2 : 1;
        for (let r = 0; r < rounds; r++) {
          const expectedHover = r === 0 ? 'n1' : 'n0';
          armed = true;
          const { event: evB } = makePtrEvent(evType, x, y, 2, innerTarget, {
            pointerType: 'pen',
            buttons: 0,
          });
          Object.defineProperty(evB, 'target', { value: outerTarget, configurable: true });
          evB.composedPath = () =>
            (isNestedWrappedForeign
              ? [buttonB, outerHost, doc, winWithNode]
              : outerTarget === buttonB
                ? [buttonB, shadowHost, doc, winWithNode]
                : [outerTarget, doc, winWithNode]) as unknown as EventTarget[];
          winWithNode.dispatch(evB, true);
          doc.dispatch(evB, true);
          expect(hoverDuringDoc, `foreign-frame1-in-doc-${evType}-${foreignKind}-${r}`).toBe(
            expectedHover,
          );
          Object.defineProperty(evB, 'target', { value: innerTarget, configurable: true });
          evB.composedPath = () =>
            (foreignKind === 'nested-wrapped-slot-outer-panel'
              ? [buttonB, outerSlot, outerPanel, outerClosed, outerHost, doc, winWithNode]
              : foreignKind === 'nested-wrapped-slot-reassign-a-to-b'
                ? [
                    buttonB,
                    outerSlot,
                    innerWrap,
                    slotB,
                    surfaceB,
                    closedRoot,
                    shadowHost,
                    outerClosed,
                    outerHost,
                    doc,
                    winWithNode,
                  ]
                : foreignKind === 'nested-inner-slot-to-outer-sibling'
                  ? [buttonB, outerPanel, outerClosed, outerHost, doc, winWithNode]
                  : isSlottedB
                    ? foreignKind === 'outer-closed-slotted-capture-over-a'
                      ? [
                          buttonB,
                          slotB,
                          surfaceB,
                          closedRoot,
                          shadowHost,
                          outerClosed,
                          outerHost,
                          doc,
                          winWithNode,
                        ]
                      : [buttonB, slotB, surfaceB, closedRoot, shadowHost, doc, winWithNode]
                    : [
                        innerTarget,
                        closedRoot,
                        shadowHost,
                        doc,
                        winWithNode,
                      ]) as unknown as EventTarget[];
          if (isOuterNested) {
            outerClosed.dispatch(evB, true);
          }
          if (
            foreignKind !== 'nested-inner-slot-to-outer-sibling' &&
            foreignKind !== 'nested-wrapped-slot-outer-panel'
          ) {
            closedRoot.dispatch(evB, true);
          }
          expect(harnessA.ctrl.hoveredId, `foreign-after-root-${evType}-${foreignKind}-${r}`).toBe(
            expectedHover,
          );
        }
      } finally {
        doc.removeEventListener(evType, onDoc, { capture: true });
        harnessA.adapter.dispose();
        harnessB.adapter.dispose();
      }
    }
  }
});

it('cancels swap preview when a host policy flushes a frame that demotes the target to SUMMARY while allowing a frame that keeps it concrete', () => {
  const graph = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: 400 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 1 },
  );
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 21,
    centerV: 21,
    widthCss: 600,
    heightCss: 600,
    zoom: 9,
  });

  for (const demoteOnFlush of [true, false]) {
    let frameId = 1;
    const canMoveCalls: string[] = [];
    let canSwapCalls = 0;
    const previews: Array<PlacementPreview | null> = [];
    let onFirstCanMove: (() => void) | undefined;

    const scene = prepareScene(packScene(graph), world, `lod-reenter-${demoteOnFlush}`, {
      lod: { maxInstances: 440 },
      placement: {
        baseKey: `lod-reenter-${demoteOnFlush}`,
        canMove(id) {
          canMoveCalls.push(id);
          const hook = onFirstCanMove;
          if (hook) {
            onFirstCanMove = undefined;
            hook();
          }
          return true;
        },
        canSwap() {
          canSwapCalls++;
          return true;
        },
        onPreview(p) {
          previews.push(p);
        },
      },
    });
    const overview = scene.overview!;
    const index = buildTargetIndex(scene.snapshot, scene.targets);
    const selector = createSelector(index, overview.model);
    const regionView = createRegionView(index, overview);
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
    const coarseSlice = selector.select(camera, 600, { id: null, revision: 0 }, prices);
    const coarseRegions = regionView.prepare(camera, coarseSlice);
    const mixedSlice = createSelector(index, overview.model).select(
      camera,
      330,
      { id: null, revision: 0 },
      prices,
    );
    const mixedRegions = createRegionView(index, overview).prepare(camera, mixedSlice);

    const { slots, containerCount } = scene.targets;
    const ownerLevel = (rv: RegionView, id: string) =>
      rv.level[rv.ownerAt(slots.get(id)! - containerCount)];
    let activeRegions: RegionView = coarseRegions;
    const doc = Object.assign(new EventTarget(), {
      defaultView: null as EventTarget | null,
      hidden: false,
      activeElement: null as EventTarget | null,
      elementFromPoint: () => canvas,
    });
    class MiniEl extends EventTarget {
      readonly style = {};
      offsetWidth = 600;
      offsetHeight = 600;
      parentNode: unknown = null;
      assignedSlot = null;
      shadowRoot = null;
      isContentEditable = false;
      ownerDocument = doc;
      getRootNode() {
        return doc;
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
      }
      matches() {
        return false;
      }
      focus() {
        doc.activeElement = this;
      }
      setPointerCapture() {}
      hasPointerCapture() {
        return false;
      }
      releasePointerCapture() {}
    }
    const surface = new MiniEl();
    const canvas = new MiniEl();
    canvas.parentNode = surface;
    doc.activeElement = surface;
    const win = Object.assign(new EventTarget(), {
      Document: doc.constructor,
      ShadowRoot: class {},
      Element: MiniEl,
      HTMLElement: MiniEl,
      HTMLLabelElement: class {},
      HTMLDetailsElement: class {},
      AbortController,
      devicePixelRatio: 1,
      getComputedStyle: () => ({ width: '600px', height: '600px', boxSizing: 'border-box' }),
    });
    doc.defaultView = win;

    const { controller } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => input.recordHover(id, settle, hidden),
    );
    // Find a target node that is COARSE in coarseRegions and becomes a promoted SUMMARY peak in mixedRegions.
    let targetId: string | undefined;
    let targetScreen = { x: 0, y: 0 };
    for (let i = 1; i < 400; i++) {
      const id = 'n' + i;
      if (ownerLevel(coarseRegions, id) !== COARSE || ownerLevel(mixedRegions, id) !== SUMMARY) {
        continue;
      }
      const bounds = controller.getTarget(id)!.bounds;
      const pt = camera.project(
        (bounds.minU + bounds.maxU) / 2,
        (bounds.minV + bounds.maxV) / 2,
        0,
        { x: 0, y: 0 },
      );
      if (pt.x < 10 || pt.x > 590 || pt.y < 10 || pt.y > 590) {
        continue;
      }
      const hitCoarse = pickScene(scene, camera, pt.x, pt.y, 'full', undefined, coarseRegions);
      const hitMixed = pickScene(scene, camera, pt.x, pt.y, 'full', undefined, mixedRegions);
      if (
        hitCoarse?.kind === 'node' &&
        hitCoarse.id === id &&
        hitMixed?.kind === 'node' &&
        hitMixed.id === id
      ) {
        targetId = id;
        targetScreen = pt;
        break;
      }
    }
    expect(targetId).toBeDefined();
    expect(ownerLevel(coarseRegions, 'n0')).toBe(COARSE);
    expect(ownerLevel(mixedRegions, 'n0')).toBe(COARSE);
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => input.placement.active,
      begin: (id) => input.placement.begin(id),
      cancel: () => input.placement.cancel(),
      publish(_b, draft, accepted) {
        draft.commit();
        input.commitMove(accepted);
      },
    });
    runtime.install();
    const input = attachRuntimeInput(
      surface as unknown as HTMLElement,
      camera,
      {
        canvas: canvas as unknown as HTMLCanvasElement,
        controller,
        placement: {
          scene: () => scene,
          regions: () => activeRegions,
          directDetail: () => 'coarse',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        presentedView: () => camera,
        frameId: () => frameId,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick: () => true,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(scene, camera, x, y, 'coarse', needsHit, activeRegions);
        },
      },
      createSurfaceKeys(() => true),
    );
    try {
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      canMoveCalls.length = 0;
      previews.length = 0;
      onFirstCanMove = () => {
        frameId++;
        if (demoteOnFlush) {
          activeRegions = mixedRegions;
        }
        input.flush(false);
      };
      const moveEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX: targetScreen.x,
        clientY: targetScreen.y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => [surface],
        getCoalescedEvents: () => [],
      });
      Object.defineProperty(moveEvent, 'target', { value: surface, configurable: true });
      win.dispatchEvent(moveEvent);
      surface.dispatchEvent(moveEvent);

      if (demoteOnFlush) {
        expect(canMoveCalls).toEqual(['n0']);
        expect(canSwapCalls).toBe(0);
        expect(previews.some((p) => p?.swap !== null && p?.reason === null)).toBe(false);
        expect(input.placement.active).toBe(false);
      } else {
        expect(canMoveCalls).toEqual(['n0', targetId]);
        expect(canSwapCalls).toBe(1);
        expect(previews.some((p) => p?.swap?.[1].nodeId === targetId && p?.reason === null)).toBe(
          true,
        );
        expect(input.placement.active).toBe(true);
      }
    } finally {
      input.dispose();
    }
  }
});

it('cancels swap proposals and begin when a DOM cover hides the source or target marker inside a policy or focus without changing the frame', () => {
  const graph = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 1 },
  );
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 3,
    centerV: 3,
    widthCss: 600,
    heightCss: 600,
    zoom: 60,
  });

  for (const scenario of [
    'coverSourceInCanMove',
    'coverArrowOnShownPair',
    'coverSourceOnFocus',
  ] as const) {
    let coverRect: { left: number; top: number; right: number; bottom: number } | null = null;
    let canSwapCalls = 0;
    const previews: Array<PlacementPreview | null> = [];
    let armCoverOnSecondCanMove = false;
    let coverBox!: { left: number; top: number; right: number; bottom: number };

    const scene = prepareScene(packScene(graph), world, `dom-cover-policy-${scenario}`, {
      placement: {
        baseKey: `dom-cover-policy-${scenario}`,
        canMove(id) {
          if (armCoverOnSecondCanMove && id === 'n1') {
            armCoverOnSecondCanMove = false;
            coverRect = coverBox;
          }
          return true;
        },
        canSwap() {
          canSwapCalls++;
          return true;
        },
        onPreview(p) {
          previews.push(p);
        },
      },
    });
    const overlayPanel = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      defaultView: null as EventTarget | null,
      hidden: false,
      activeElement: null as EventTarget | null,
      elementFromPoint(x: number, y: number) {
        if (
          coverRect &&
          x >= coverRect.left &&
          x <= coverRect.right &&
          y >= coverRect.top &&
          y <= coverRect.bottom
        ) {
          return overlayPanel;
        }
        return canvas;
      },
    });
    class CoverEl extends EventTarget {
      readonly style = {};
      offsetWidth = 600;
      offsetHeight = 600;
      parentNode: unknown = null;
      assignedSlot = null;
      shadowRoot = null;
      isContentEditable = false;
      ownerDocument = doc;
      getRootNode() {
        return doc;
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
      }
      matches() {
        return false;
      }
      focus() {
        doc.activeElement = this;
        if (scenario === 'coverSourceOnFocus') {
          coverRect = coverBox;
        }
      }
      setPointerCapture() {}
      hasPointerCapture() {
        return false;
      }
      releasePointerCapture() {}
    }
    const surface = new CoverEl();
    const canvas = new CoverEl();
    canvas.parentNode = surface;
    const win = Object.assign(new EventTarget(), {
      Document: doc.constructor,
      ShadowRoot: class {},
      Element: CoverEl,
      HTMLElement: CoverEl,
      HTMLLabelElement: class {},
      HTMLDetailsElement: class {},
      AbortController,
      devicePixelRatio: 1,
      getComputedStyle: () => ({ width: '600px', height: '600px', boxSizing: 'border-box' }),
    });
    doc.defaultView = win;

    const { controller } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => input.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => input.placement.active,
      begin: (id) => input.placement.begin(id),
      cancel: () => input.placement.cancel(),
      publish(_b, draft, accepted) {
        draft.commit();
        input.commitMove(accepted);
      },
    });
    runtime.install();
    const input = attachRuntimeInput(
      surface as unknown as HTMLElement,
      camera,
      {
        canvas: canvas as unknown as HTMLCanvasElement,
        controller,
        placement: {
          scene: () => scene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        presentedView: () => camera,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick: () => true,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(scene, camera, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    const centerOf = (id: string) => {
      const b = controller.getTarget(id)!.bounds;
      return camera.project((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, 0, { x: 0, y: 0 });
    };
    const sendMove = (x: number, y: number) => {
      const ev = Object.assign(new Event('pointermove', { cancelable: true }), {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX: x,
        clientY: y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => [surface],
        getCoalescedEvents: () => [],
      });
      Object.defineProperty(ev, 'target', { value: surface, configurable: true });
      win.dispatchEvent(ev);
      surface.dispatchEvent(ev);
    };
    try {
      const p0 = centerOf('n0');
      const p1 = centerOf('n1');
      if (scenario === 'coverSourceOnFocus') {
        coverBox = { left: p0.x - 40, top: p0.y - 40, right: p0.x + 40, bottom: p0.y + 40 };
        expect(runtime.editor!.begin('n0')).toEqual({ ok: false, reason: 'unavailable' });
        expect(input.placement.active).toBe(false);
      } else if (scenario === 'coverSourceInCanMove') {
        doc.activeElement = surface;
        coverBox = { left: p0.x - 40, top: p0.y - 40, right: p0.x + 40, bottom: p0.y + 40 };
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        previews.length = 0;
        armCoverOnSecondCanMove = true;
        sendMove(p1.x, p1.y);
        expect(canSwapCalls).toBe(0);
        expect(previews.some((p) => p?.swap !== null && p?.reason === null)).toBe(false);
        expect(input.placement.active).toBe(false);
      } else {
        doc.activeElement = surface;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        sendMove(p1.x, p1.y);
        const noop = { setChunk() {}, setOverlay() {} };
        const shown = input.placement.prepare(noop, camera, undefined, 100, 'full');
        input.placement.commit();
        input.placement.flush();
        expect(shown?.cost).toBe(16);
        canSwapCalls = 0;
        previews.length = 0;
        // Cover the entire target marker around n1's arrow tip while keeping the 1 px shifted pointer uncovered.
        const arrowX = p1.x + (p1.x > p0.x ? 7 : -7);
        coverBox = { left: arrowX - 2, top: p1.y - 2, right: arrowX + 2, bottom: p1.y + 2 };
        armCoverOnSecondCanMove = true;
        sendMove(p1.x - 1, p1.y);
        expect(canSwapCalls).toBe(0);
        expect(input.placement.active).toBe(false);
      }
    } finally {
      input.dispose();
    }
  }
});

it('classifies non-captured slotted children and open-to-closed shadow captures without stalling hover or dropping events', () => {
  const graph = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 1 },
  );
  class SlotMockTarget {
    private readonly listeners = new Map<
      string,
      Set<{ fn: (e: Event) => void; capture: boolean }>
    >();
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions | boolean,
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const fn = typeof listener === 'function' ? listener : (e: Event) => listener.handleEvent(e);
      const entry = { fn, capture };
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(entry);
      if (typeof options === 'object' && options?.signal) {
        const current = set;
        options.signal.addEventListener('abort', () => current.delete(entry), { once: true });
      }
    }
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener !== 'function') {
        return;
      }
      const set = this.listeners.get(type);
      if (!set) {
        return;
      }
      for (const entry of set) {
        if (entry.fn === listener) {
          set.delete(entry);
        }
      }
    }
    dispatch(event: Event, captureOnly?: boolean) {
      for (const entry of [...(this.listeners.get(event.type) ?? [])]) {
        if (captureOnly !== undefined && entry.capture !== captureOnly) {
          continue;
        }
        Object.defineProperty(event, 'currentTarget', { value: this, configurable: true });
        entry.fn(event);
      }
      return !event.defaultPrevented;
    }
    dispatchEvent(event: Event) {
      return this.dispatch(event);
    }
  }
  class SlotMockRoot extends SlotMockTarget {
    readonly mode: 'open' | 'closed';
    readonly host: SlotMockEl;
    activeElement: SlotMockEl | null = null;
    hitTarget: SlotMockEl | null = null;
    slots: SlotMockEl[] = [];
    constructor(host: SlotMockEl, mode: 'open' | 'closed') {
      super();
      this.host = host;
      this.mode = mode;
    }
    elementFromPoint() {
      return this.hitTarget;
    }
    querySelectorAll(selector: string) {
      return selector === 'slot' ? this.slots : [];
    }
  }
  class SlotMockEl extends SlotMockTarget {
    readonly style = {};
    tagName = 'DIV';
    slot = '';
    name = '';
    isConnected = true;
    isContentEditable = false;
    offsetWidth = 600;
    offsetHeight = 600;
    parentNode: SlotMockEl | null = null;
    assignedSlot: SlotMockEl | null = null;
    shadowRoot: SlotMockRoot | null = null;
    rootOverride: SlotMockRoot | null = null;
    ownerDocument!: SlotMockDoc;
    assignedList: SlotMockEl[] = [];
    captured = new Set<number>();
    getRootNode(): SlotMockRoot | SlotMockDoc {
      return this.rootOverride ?? this.ownerDocument;
    }
    getBoundingClientRect(): DOMRect {
      return { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
    }
    contains(other: unknown): boolean {
      let cur = other as SlotMockEl | null;
      while (cur) {
        if (cur === this) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    }
    matches(selector?: string) {
      return this.tagName === 'BUTTON' && Boolean(selector?.includes('button'));
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    assignedNodes() {
      return this.assignedList;
    }
    setPointerCapture(id: number) {
      this.captured.add(id);
    }
    hasPointerCapture(id: number) {
      return this.captured.has(id);
    }
    releasePointerCapture(id: number) {
      this.captured.delete(id);
    }
  }
  class SlotMockDoc extends SlotMockTarget {
    defaultView!: SlotMockWin;
    hidden = false;
    activeElement: SlotMockEl | null = null;
    hitTarget: SlotMockEl | null = null;
    elementFromPoint() {
      return this.hitTarget;
    }
  }
  class SlotMockWin extends SlotMockTarget {
    Document = SlotMockDoc;
    ShadowRoot = SlotMockRoot;
    Node = SlotMockEl;
    Element = SlotMockEl;
    HTMLElement = SlotMockEl;
    HTMLLabelElement = class {};
    HTMLDetailsElement = class {};
    AbortController = globalThis.AbortController;
    devicePixelRatio = 1;
    getComputedStyle() {
      return { width: '600px', height: '600px', boxSizing: 'border-box' };
    }
  }

  for (const topology of ['single-closed', 'outer-open-inner-closed'] as const) {
    const doc = new SlotMockDoc();
    const win = new SlotMockWin();
    doc.defaultView = win;
    const outerHost = new SlotMockEl();
    outerHost.ownerDocument = doc;
    const outerOpen = new SlotMockRoot(outerHost, 'open');
    outerHost.shadowRoot = outerOpen;
    const innerHost = new SlotMockEl();
    innerHost.ownerDocument = doc;
    if (topology === 'outer-open-inner-closed') {
      innerHost.rootOverride = outerOpen;
    }
    const innerClosed = new SlotMockRoot(innerHost, 'closed');
    const surfaceA = new SlotMockEl();
    surfaceA.ownerDocument = doc;
    surfaceA.rootOverride = innerClosed;
    const canvasA = new SlotMockEl();
    canvasA.ownerDocument = doc;
    canvasA.parentNode = surfaceA;
    canvasA.rootOverride = innerClosed;
    const surfaceB = new SlotMockEl();
    surfaceB.ownerDocument = doc;
    surfaceB.rootOverride = innerClosed;
    const slotA = new SlotMockEl();
    slotA.tagName = 'SLOT';
    slotA.name = 'a';
    slotA.ownerDocument = doc;
    slotA.parentNode = surfaceA;
    slotA.rootOverride = innerClosed;
    const slotB = new SlotMockEl();
    slotB.tagName = 'SLOT';
    slotB.name = 'b';
    slotB.ownerDocument = doc;
    slotB.parentNode = surfaceB;
    slotB.rootOverride = innerClosed;
    innerClosed.slots = [slotA, slotB];
    innerClosed.hitTarget = canvasA;
    const hudA = new SlotMockEl();
    hudA.slot = 'a';
    hudA.ownerDocument = doc;
    hudA.parentNode = innerHost;
    if (topology === 'outer-open-inner-closed') {
      hudA.rootOverride = outerOpen;
    }
    const btnB = new SlotMockEl();
    btnB.tagName = 'BUTTON';
    btnB.slot = 'b';
    btnB.ownerDocument = doc;
    btnB.parentNode = innerHost;
    if (topology === 'outer-open-inner-closed') {
      btnB.rootOverride = outerOpen;
    }
    const unslotted = new SlotMockEl();
    unslotted.tagName = 'BUTTON';
    unslotted.ownerDocument = doc;
    unslotted.parentNode = innerHost;
    if (topology === 'outer-open-inner-closed') {
      unslotted.rootOverride = outerOpen;
    }
    const outerSibling = new SlotMockEl();
    outerSibling.tagName = 'BUTTON';
    outerSibling.ownerDocument = doc;
    outerSibling.rootOverride = outerOpen;
    const foreignShadowBtn = new SlotMockEl();
    foreignShadowBtn.tagName = 'BUTTON';
    foreignShadowBtn.ownerDocument = doc;
    foreignShadowBtn.rootOverride = innerClosed;
    slotA.assignedList = [hudA];
    slotB.assignedList = [btnB];

    const scene = prepareScene(packScene(graph), world, `noncap-slotted-${topology}`, {
      placement: {
        baseKey: `noncap-slotted-${topology}`,
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { controller, presentation } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapter.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => adapter.placement.active,
      begin: (id) => adapter.placement.begin(id),
      cancel: () => adapter.placement.cancel(),
      publish(_b, draft, accepted) {
        const staged = scene.prepareMove(draft);
        staged.commit({ installSceneChunk() {}, setChunk() {}, setOverlay() {} } as never);
        presentation.prepareMove(staged.geometry)();
        draft.commit();
        adapter.commitMove(accepted);
      },
    });
    runtime.install();
    const adapter = attachRuntimeInput(
      surfaceA as unknown as HTMLElement,
      camera,
      {
        canvas: canvasA as unknown as HTMLCanvasElement,
        controller,
        placement: {
          scene: () => scene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        presentedView: () => camera,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick: () => true,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(scene, camera, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    const step = (visibilityChanged = false) => {
      const hit = adapter.prepareHover(camera, 'full', visibilityChanged);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    const centerOf = (id: string) => {
      const b = controller.getTarget(id)!.bounds;
      return camera.project((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, 0, { x: 0, y: 0 });
    };
    const makeEv = (
      type: string,
      x: number,
      y: number,
      pointerId: number,
      target: SlotMockEl,
      path: EventTarget[],
    ) => {
      const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
        pointerId,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX: x,
        clientY: y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => path,
        getCoalescedEvents: () => [],
      });
      Object.defineProperty(ev, 'target', { value: target, configurable: true });
      return ev;
    };
    try {
      const p0 = centerOf('n0');
      const p1 = centerOf('n1');
      // 1. Prime hover on n0 via canvasA.
      const initOuterTarget = topology === 'outer-open-inner-closed' ? outerHost : innerHost;
      const initOuterPath =
        topology === 'outer-open-inner-closed'
          ? [innerHost, outerOpen, outerHost, doc, win]
          : [innerHost, doc, win];
      const initEv = makeEv('pointermove', p0.x, p0.y, 1, initOuterTarget, initOuterPath);
      win.dispatch(initEv, true);
      doc.dispatch(initEv, true);
      Object.defineProperty(initEv, 'target', { value: canvasA, configurable: true });
      initEv.composedPath = () =>
        topology === 'outer-open-inner-closed'
          ? [canvasA, surfaceA, innerClosed, innerHost, outerOpen, outerHost, doc, win]
          : [canvasA, surfaceA, innerClosed, innerHost, doc, win];
      innerClosed.dispatch(initEv, true);
      Object.defineProperty(initEv, 'eventPhase', { value: 3, configurable: true });
      surfaceA.dispatch(initEv);
      expect(controller.hoveredId).toBe('n0');

      // 2. Non-captured OWN slotted hudA: prevented move + swap + step must keep n0 on Frame 1 (mode 1).
      let swapRev = 0;
      let ownHoverInDoc: string | null | undefined;
      const onOwnDoc = (e: Event) => {
        e.preventDefault();
        expect(runtime.editor!.swap('n0', 'n1', swapRev++)).toMatchObject({ ok: true });
        step();
        ownHoverInDoc = controller.hoveredId;
      };
      doc.addEventListener('pointermove', onOwnDoc, { capture: true });
      const ownTarget = topology === 'outer-open-inner-closed' ? outerHost : hudA;
      const ownPath =
        topology === 'outer-open-inner-closed'
          ? [hudA, innerHost, outerOpen, outerHost, doc, win]
          : [hudA, innerHost, doc, win];
      const ownEv = makeEv('pointermove', p0.x, p0.y, 1, ownTarget, ownPath);
      innerClosed.hitTarget = hudA;
      win.dispatch(ownEv, true);
      doc.dispatch(ownEv, true);
      doc.removeEventListener('pointermove', onOwnDoc);
      expect(ownHoverInDoc, `own-noncap-mode1-${topology}`).toBe('n0');
      Object.defineProperty(ownEv, 'target', { value: hudA, configurable: true });
      ownEv.composedPath = () =>
        topology === 'outer-open-inner-closed'
          ? [hudA, slotA, surfaceA, innerClosed, innerHost, outerOpen, outerHost, doc, win]
          : [hudA, slotA, surfaceA, innerClosed, innerHost, doc, win];
      innerClosed.dispatch(ownEv, true);
      Object.defineProperty(ownEv, 'eventPhase', { value: 3, configurable: true });
      surfaceA.dispatch(ownEv);

      // 3. Non-captured FOREIGN slotted btnB & unslotted child with stopPropagation():
      //    must return 'miss' immediately and never stall subsequent surfaceA hover updates.
      for (const foreignEl of [btnB, unslotted]) {
        // Re-prime hover on canvasA so surfaceA has a live hover point to refresh across panBy.
        innerClosed.hitTarget = canvasA;
        const reprimeEv = makeEv('pointermove', p0.x, p0.y, 1, initOuterTarget, initOuterPath);
        win.dispatch(reprimeEv, true);
        doc.dispatch(reprimeEv, true);
        Object.defineProperty(reprimeEv, 'target', { value: canvasA, configurable: true });
        reprimeEv.composedPath = () =>
          topology === 'outer-open-inner-closed'
            ? [canvasA, surfaceA, innerClosed, innerHost, outerOpen, outerHost, doc, win]
            : [canvasA, surfaceA, innerClosed, innerHost, doc, win];
        innerClosed.dispatch(reprimeEv, true);
        Object.defineProperty(reprimeEv, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(reprimeEv);
        expect(controller.hoveredId).toBe('n1');

        const onForeignDoc = (e: Event) => {
          e.preventDefault();
          e.stopPropagation();
          controller.setHover('n2', 'pointer');
          camera.panBy(1, 0);
          step();
        };
        doc.addEventListener('pointermove', onForeignDoc, { capture: true });
        const foreignTarget = topology === 'outer-open-inner-closed' ? outerHost : foreignEl;
        const foreignPath =
          topology === 'outer-open-inner-closed'
            ? [foreignEl, innerHost, outerOpen, outerHost, doc, win]
            : [foreignEl, innerHost, doc, win];
        const foreignEv = makeEv('pointermove', p1.x, p1.y, 1, foreignTarget, foreignPath);
        innerClosed.hitTarget = foreignEl;
        win.dispatch(foreignEv, true);
        doc.dispatch(foreignEv, true);
        doc.removeEventListener('pointermove', onForeignDoc);
        // Hover must NOT be stalled after the stopped foreign event: panning back over p0 restores n1.
        camera.panBy(-1, 0);
        innerClosed.hitTarget = canvasA;
        step();
        expect(controller.hoveredId, `foreign-noncap-no-stall-${topology}`).toBe('n1');
      }

      // 4. outerOpen -> innerClosed: outerSibling gotpointercapture must not poison outerHost
      //    in foreignHostCaptures, and reparenting into slotA preserves delivery.
      if (topology === 'outer-open-inner-closed') {
        const gotSib = makeEv('gotpointercapture', p0.x, p0.y, 7, outerHost, [
          outerSibling,
          outerOpen,
          outerHost,
          doc,
          win,
        ]);
        win.dispatch(gotSib, false);
        outerSibling.parentNode = innerHost;
        outerSibling.slot = 'a';
        slotA.assignedList = [hudA, outerSibling];
        let sibDocHover: string | null | undefined;
        const onSibDoc = (e: Event) => {
          e.preventDefault();
          controller.setHover('n2', 'pointer');
          camera.panBy(1, 0);
          step();
          sibDocHover = controller.hoveredId;
        };
        doc.addEventListener('pointermove', onSibDoc, { capture: true });
        const sibMove = makeEv('pointermove', p0.x, p0.y, 7, outerHost, [
          outerSibling,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ]);
        win.dispatch(sibMove, true);
        doc.dispatch(sibMove, true);
        doc.removeEventListener('pointermove', onSibDoc);
        expect(sibDocHover).toBe('n2');
        // Complete propagation & re-prime hover on canvasA so Section 5 tests without leaked tentativeBlocked.
        Object.defineProperty(sibMove, 'target', { value: outerSibling, configurable: true });
        sibMove.composedPath = () => [
          outerSibling,
          slotA,
          surfaceA,
          innerClosed,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ];
        innerClosed.dispatch(sibMove, true);
        Object.defineProperty(sibMove, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(sibMove);
        camera.panBy(-1, 0);
        innerClosed.hitTarget = canvasA;
        const resetEv = makeEv('pointermove', p0.x, p0.y, 1, initOuterTarget, initOuterPath);
        win.dispatch(resetEv, true);
        doc.dispatch(resetEv, true);
        Object.defineProperty(resetEv, 'target', { value: canvasA, configurable: true });
        resetEv.composedPath = () => [
          canvasA,
          surfaceA,
          innerClosed,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ];
        innerClosed.dispatch(resetEv, true);
        Object.defineProperty(resetEv, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(resetEv);
        expect(controller.hoveredId).toBe('n1');
      }

      // 5. Foreign shadow capture clears stale foreignHostCaptures so post-detach canvasA works.
      const hostGot = makeEv('gotpointercapture', p0.x, p0.y, 9, initOuterTarget, [
        initOuterTarget,
        doc,
        win,
      ]);
      win.dispatch(hostGot, false);
      const foreignGot = makeEv('gotpointercapture', p0.x, p0.y, 9, foreignShadowBtn, [
        foreignShadowBtn,
        innerClosed,
        innerHost,
        doc,
        win,
      ]);
      innerClosed.dispatch(foreignGot, true);
      foreignShadowBtn.isConnected = false;
      innerClosed.hitTarget = canvasA;
      let postDetachDocHover: string | null | undefined;
      const onPostDetach = (e: Event) => {
        e.preventDefault();
        controller.setHover('n2', 'pointer');
        camera.panBy(1, 0);
        step();
        postDetachDocHover = controller.hoveredId;
      };
      doc.addEventListener('pointermove', onPostDetach, { capture: true });
      const postDetachEv = makeEv('pointermove', p0.x, p0.y, 9, initOuterTarget, initOuterPath);
      win.dispatch(postDetachEv, true);
      doc.dispatch(postDetachEv, true);
      doc.removeEventListener('pointermove', onPostDetach);
      expect(postDetachDocHover, `post-detach-not-dropped-${topology}`).toBe('n2');
      // Finish postDetachEv & restore camera/hover cleanly before Section 6.
      Object.defineProperty(postDetachEv, 'target', { value: canvasA, configurable: true });
      postDetachEv.composedPath = () =>
        topology === 'outer-open-inner-closed'
          ? [canvasA, surfaceA, innerClosed, innerHost, outerOpen, outerHost, doc, win]
          : [canvasA, surfaceA, innerClosed, innerHost, doc, win];
      innerClosed.dispatch(postDetachEv, true);
      Object.defineProperty(postDetachEv, 'eventPhase', { value: 3, configurable: true });
      surfaceA.dispatch(postDetachEv);
      camera.panBy(-1, 0);

      // 6. Custom element with its own open shadow root inside outerOpen -> innerClosed:
      //    unwinds non-ancestor widgetOpen to widgetHost so slot="a" is mode-1 own and slot="b" is 'miss'.
      if (topology === 'outer-open-inner-closed') {
        const widgetOwn = new SlotMockEl();
        widgetOwn.slot = 'a';
        widgetOwn.ownerDocument = doc;
        widgetOwn.parentNode = innerHost;
        widgetOwn.rootOverride = outerOpen;
        const widgetOwnOpen = new SlotMockRoot(widgetOwn, 'open');
        widgetOwn.shadowRoot = widgetOwnOpen;
        const widgetOwnInner = new SlotMockEl();
        widgetOwnInner.ownerDocument = doc;
        widgetOwnInner.rootOverride = widgetOwnOpen;
        slotA.assignedList = [hudA, outerSibling, widgetOwn];

        const widgetForeign = new SlotMockEl();
        widgetForeign.slot = 'b';
        widgetForeign.ownerDocument = doc;
        widgetForeign.parentNode = innerHost;
        widgetForeign.rootOverride = outerOpen;
        const widgetForeignOpen = new SlotMockRoot(widgetForeign, 'open');
        widgetForeign.shadowRoot = widgetForeignOpen;
        const widgetForeignInner = new SlotMockEl();
        widgetForeignInner.ownerDocument = doc;
        widgetForeignInner.rootOverride = widgetForeignOpen;
        slotB.assignedList = [btnB, widgetForeign];

        // Prime hover on n1 at p0.
        innerClosed.hitTarget = canvasA;
        const primeW = makeEv('pointermove', p0.x, p0.y, 1, initOuterTarget, initOuterPath);
        win.dispatch(primeW, true);
        doc.dispatch(primeW, true);
        Object.defineProperty(primeW, 'target', { value: canvasA, configurable: true });
        primeW.composedPath = () => [
          canvasA,
          surfaceA,
          innerClosed,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ];
        innerClosed.dispatch(primeW, true);
        Object.defineProperty(primeW, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(primeW);
        expect(controller.hoveredId).toBe('n1');

        // Own slotted widget with open shadow root -> mode 1 blocks premature swap hover.
        let widgetOwnHover: string | null | undefined;
        const onWidgetOwn = (e: Event) => {
          e.preventDefault();
          expect(runtime.editor!.swap('n0', 'n1', swapRev++)).toMatchObject({ ok: true });
          step();
          widgetOwnHover = controller.hoveredId;
        };
        doc.addEventListener('pointermove', onWidgetOwn, { capture: true });
        const widgetOwnEv = makeEv('pointermove', p0.x, p0.y, 1, outerHost, [
          widgetOwnInner,
          widgetOwnOpen,
          widgetOwn,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ]);
        win.dispatch(widgetOwnEv, true);
        doc.dispatch(widgetOwnEv, true);
        doc.removeEventListener('pointermove', onWidgetOwn);
        expect(widgetOwnHover).toBe('n1');
        Object.defineProperty(widgetOwnEv, 'target', { value: widgetOwnInner, configurable: true });
        widgetOwnEv.composedPath = () => [
          widgetOwnInner,
          widgetOwnOpen,
          widgetOwn,
          slotA,
          surfaceA,
          innerClosed,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ];
        innerClosed.dispatch(widgetOwnEv, true);
        Object.defineProperty(widgetOwnEv, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(widgetOwnEv);

        // Foreign slotted widget with open shadow root + stopPropagation() -> 'miss', no hover stall.
        innerClosed.hitTarget = canvasA;
        const primeWF = makeEv('pointermove', p0.x, p0.y, 1, initOuterTarget, initOuterPath);
        win.dispatch(primeWF, true);
        doc.dispatch(primeWF, true);
        Object.defineProperty(primeWF, 'target', { value: canvasA, configurable: true });
        primeWF.composedPath = () => [
          canvasA,
          surfaceA,
          innerClosed,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ];
        innerClosed.dispatch(primeWF, true);
        Object.defineProperty(primeWF, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(primeWF);
        expect(controller.hoveredId).toBe('n0');

        const onWidgetForeign = (e: Event) => {
          e.preventDefault();
          e.stopPropagation();
          controller.setHover('n2', 'pointer');
          camera.panBy(1, 0);
          step();
        };
        doc.addEventListener('pointermove', onWidgetForeign, { capture: true });
        const widgetForeignEv = makeEv('pointermove', p1.x, p1.y, 1, outerHost, [
          widgetForeignInner,
          widgetForeignOpen,
          widgetForeign,
          innerHost,
          outerOpen,
          outerHost,
          doc,
          win,
        ]);
        win.dispatch(widgetForeignEv, true);
        doc.dispatch(widgetForeignEv, true);
        doc.removeEventListener('pointermove', onWidgetForeign);
        camera.panBy(-1, 0);
        innerClosed.hitTarget = canvasA;
        step();
        expect(controller.hoveredId).toBe('n0');
      }

      // 7. Non-host window-bubble gotpointercapture clears stale foreignHostCaptures, nested
      //    gotpointercapture inside innerClosed does not clobber WeakSet tracking, and missing
      //    view.Node does not throw.
      {
        const lightBtn = new SlotMockEl();
        lightBtn.ownerDocument = doc;
        // Re-prime hover on canvasA.
        innerClosed.hitTarget = canvasA;
        const prime7 = makeEv('pointermove', p0.x, p0.y, 1, initOuterTarget, initOuterPath);
        win.dispatch(prime7, true);
        doc.dispatch(prime7, true);
        Object.defineProperty(prime7, 'target', { value: canvasA, configurable: true });
        prime7.composedPath = () =>
          topology === 'outer-open-inner-closed'
            ? [canvasA, surfaceA, innerClosed, innerHost, outerOpen, outerHost, doc, win]
            : [canvasA, surfaceA, innerClosed, innerHost, doc, win];
        innerClosed.dispatch(prime7, true);
        Object.defineProperty(prime7, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(prime7);

        // (a) Host acquires pointer 11, then non-host lightBtn acquires pointer 11 at window bubble.
        win.dispatch(
          makeEv('gotpointercapture', p0.x, p0.y, 11, initOuterTarget, [initOuterTarget, doc, win]),
          false,
        );
        win.dispatch(
          makeEv('gotpointercapture', p0.x, p0.y, 11, lightBtn, [lightBtn, doc, win]),
          false,
        );
        let nonHostHover: string | null | undefined;
        const onNonHost = (e: Event) => {
          e.preventDefault();
          controller.setHover('n2', 'pointer');
          camera.panBy(1, 0);
          step();
          nonHostHover = controller.hoveredId;
        };
        doc.addEventListener('pointermove', onNonHost, { capture: true });
        const ev11 = makeEv('pointermove', p0.x, p0.y, 11, initOuterTarget, initOuterPath);
        win.dispatch(ev11, true);
        doc.dispatch(ev11, true);
        doc.removeEventListener('pointermove', onNonHost);
        expect(nonHostHover, `non-host-clears-host-cap-${topology}`).toBe('n2');
        Object.defineProperty(ev11, 'target', { value: canvasA, configurable: true });
        ev11.composedPath = () =>
          topology === 'outer-open-inner-closed'
            ? [canvasA, surfaceA, innerClosed, innerHost, outerOpen, outerHost, doc, win]
            : [canvasA, surfaceA, innerClosed, innerHost, doc, win];
        innerClosed.dispatch(ev11, true);
        Object.defineProperty(ev11, 'eventPhase', { value: 3, configurable: true });
        surfaceA.dispatch(ev11);
        camera.panBy(-1, 0);

        // (b) Nested gotpointercapture inside innerClosed: ev2 runs and bubbles before ev1 bubbles.
        const evGot1 = makeEv('gotpointercapture', p0.x, p0.y, 12, canvasA, [
          canvasA,
          surfaceA,
          innerClosed,
          innerHost,
          doc,
          win,
        ]);
        const evGot2 = makeEv('gotpointercapture', p0.x, p0.y, 13, canvasA, [
          canvasA,
          surfaceA,
          innerClosed,
          innerHost,
          doc,
          win,
        ]);
        innerClosed.dispatch(evGot1, true);
        innerClosed.dispatch(evGot2, true);
        Object.defineProperty(evGot2, 'target', { value: initOuterTarget, configurable: true });
        evGot2.composedPath = () => initOuterPath;
        win.dispatch(evGot2, false);
        Object.defineProperty(evGot1, 'target', { value: initOuterTarget, configurable: true });
        evGot1.composedPath = () => initOuterPath;
        win.dispatch(evGot1, false);
        // Pointer 12 must NOT have poisoned foreignHostCaptures with initOuterTarget.
        let nestedCapHover: string | null | undefined;
        const onNestedCap = (e: Event) => {
          e.preventDefault();
          controller.setHover('n2', 'pointer');
          camera.panBy(1, 0);
          step();
          nestedCapHover = controller.hoveredId;
        };
        doc.addEventListener('pointermove', onNestedCap, { capture: true });
        const ev12 = makeEv('pointermove', p0.x, p0.y, 12, initOuterTarget, initOuterPath);
        win.dispatch(ev12, true);
        doc.dispatch(ev12, true);
        doc.removeEventListener('pointermove', onNestedCap);
        expect(nestedCapHover, `nested-gotcap-weakset-${topology}`).toBe('n2');

        // (c) Synthetic defaultView without Node constructor must not throw on gotpointercapture.
        const savedNode = win.Node;
        (win as unknown as { Node?: unknown }).Node = undefined;
        try {
          expect(() =>
            win.dispatch(
              makeEv('gotpointercapture', p0.x, p0.y, 14, lightBtn, [lightBtn, doc, win]),
              false,
            ),
          ).not.toThrow();
        } finally {
          win.Node = savedNode;
        }
      }
    } finally {
      adapter.dispose();
    }
  }

  // 8. outerClosed -> innerClosed: elementFromPoint returning an own slotted hudA (assignedSlot === null)
  //    must still classify as mode-1 'tentative' so prevented swap preserves Frame 1 hover.
  {
    const doc = new SlotMockDoc();
    const win = new SlotMockWin();
    doc.defaultView = win;
    const outerHost = new SlotMockEl();
    outerHost.ownerDocument = doc;
    const outerClosed = new SlotMockRoot(outerHost, 'closed');
    const innerHost = new SlotMockEl();
    innerHost.ownerDocument = doc;
    innerHost.rootOverride = outerClosed;
    const innerClosed = new SlotMockRoot(innerHost, 'closed');
    const surfaceA = new SlotMockEl();
    surfaceA.ownerDocument = doc;
    surfaceA.rootOverride = innerClosed;
    const canvasA = new SlotMockEl();
    canvasA.ownerDocument = doc;
    canvasA.parentNode = surfaceA;
    canvasA.rootOverride = innerClosed;
    const slotA = new SlotMockEl();
    slotA.tagName = 'SLOT';
    slotA.name = 'a';
    slotA.ownerDocument = doc;
    slotA.parentNode = surfaceA;
    slotA.rootOverride = innerClosed;
    innerClosed.slots = [slotA];
    const hudA = new SlotMockEl();
    hudA.slot = 'a';
    hudA.ownerDocument = doc;
    hudA.parentNode = innerHost;
    hudA.rootOverride = outerClosed;
    slotA.assignedList = [hudA];

    const scene = prepareScene(packScene(graph), world, 'outer-closed-efp-slotted-own', {
      placement: {
        baseKey: 'outer-closed-efp-slotted-own',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: 3,
      centerV: 3,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const { controller, presentation } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapter.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => adapter.placement.active,
      begin: (id) => adapter.placement.begin(id),
      cancel: () => adapter.placement.cancel(),
      publish(_b, draft, accepted) {
        const staged = scene.prepareMove(draft);
        staged.commit({ installSceneChunk() {}, setChunk() {}, setOverlay() {} } as never);
        presentation.prepareMove(staged.geometry)();
        draft.commit();
        adapter.commitMove(accepted);
      },
    });
    runtime.install();
    const adapter = attachRuntimeInput(
      surfaceA as unknown as HTMLElement,
      camera,
      {
        canvas: canvasA as unknown as HTMLCanvasElement,
        controller,
        placement: {
          scene: () => scene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        presentedView: () => camera,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick: () => true,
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
        resolve(_s, x, y, needsHit) {
          return pickScene(scene, camera, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    const step = (visibilityChanged = false) => {
      const hit = adapter.prepareHover(camera, 'full', visibilityChanged);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    const b0 = controller.getTarget('n0')!.bounds;
    const p0 = camera.project((b0.minU + b0.maxU) / 2, (b0.minV + b0.maxV) / 2, 0, { x: 0, y: 0 });
    const makeEv = (x: number, y: number, target: SlotMockEl, path: EventTarget[]) => {
      const ev = Object.assign(new Event('pointermove', { cancelable: true, bubbles: true }), {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX: x,
        clientY: y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => path,
        getCoalescedEvents: () => [],
      });
      Object.defineProperty(ev, 'target', { value: target, configurable: true });
      return ev;
    };
    try {
      innerClosed.hitTarget = canvasA;
      const initEv = makeEv(p0.x, p0.y, outerHost, [outerHost, doc, win]);
      win.dispatch(initEv, true);
      doc.dispatch(initEv, true);
      Object.defineProperty(initEv, 'target', { value: canvasA, configurable: true });
      initEv.composedPath = () => [
        canvasA,
        surfaceA,
        innerClosed,
        innerHost,
        outerClosed,
        outerHost,
        doc,
        win,
      ];
      outerClosed.dispatch(initEv, true);
      innerClosed.dispatch(initEv, true);
      Object.defineProperty(initEv, 'eventPhase', { value: 3, configurable: true });
      surfaceA.dispatch(initEv);
      expect(controller.hoveredId).toBe('n0');

      // Now elementFromPoint returns slotted own hudA while window sees outerHost (isHost === true).
      innerClosed.hitTarget = hudA;
      let docHover: string | null | undefined;
      const onDoc = (e: Event) => {
        e.preventDefault();
        expect(runtime.editor!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        step();
        docHover = controller.hoveredId;
      };
      doc.addEventListener('pointermove', onDoc, { capture: true });
      const ev = makeEv(p0.x, p0.y, outerHost, [outerHost, doc, win]);
      win.dispatch(ev, true);
      doc.dispatch(ev, true);
      doc.removeEventListener('pointermove', onDoc);
      expect(docHover).toBe('n0');
    } finally {
      adapter.dispose();
    }
  }
});

it('honors pointerup defaultPrevented and choiceRadius across DeferredRelease, direct/deferred release, flush, and travel sample', () => {
  for (const mode of [
    'deferred-release',
    'direct-drag-release',
    'deferred-next-frame-release',
    'deferred-next-frame-late-prevent',
    'travel-sample-prevented',
    'drag-release-sample-prevented',
    'deferred-choice-scale-invalidated',
    'deferred-choice-late-scale-flush',
    'choice-release-sample-scale-invalidated',
    'choice-release-within-radius-invalidates',
    'choice-release-accept-within-radius-invalidates',
    'choice-release-within-radius-throws',
    'deferred-choice-prepare-within-radius-throws',
  ] as const) {
    const { host, press, captureRelease, editor, input, frame, events, renderer, camera, chunks } =
      exchangeInput();
    let prevented = false;
    let canMoveCalls = 0;
    let onCanMove: (() => void) | undefined;
    host.canMove = () => {
      canMoveCalls++;
      onCanMove?.();
      return true;
    };

    if (
      mode === 'deferred-choice-scale-invalidated' ||
      mode === 'deferred-choice-late-scale-flush' ||
      mode === 'choice-release-sample-scale-invalidated' ||
      mode === 'choice-release-within-radius-invalidates' ||
      mode === 'choice-release-accept-within-radius-invalidates' ||
      mode === 'choice-release-within-radius-throws' ||
      mode === 'deferred-choice-prepare-within-radius-throws'
    ) {
      const choiceRadius = { dx: 3, dy: 0, width: 600, height: 600, scaleX: 1, scaleY: 1 };
      if (
        mode === 'deferred-choice-late-scale-flush' ||
        mode === 'choice-release-sample-scale-invalidated'
      ) {
        frame(0);
      }
      expect(editor.begin('n0')).toEqual({ ok: true });
      if (mode === 'deferred-choice-prepare-within-radius-throws') {
        expect(frame()).toBe(4);
        expect(chunks.size).toBe(1);
      }
      const c = press(330, 330)!;
      expect(input.active).toBe(true);
      let scaled = false;
      let withinRadiusCalls = 0;
      host.withinRadius = () => {
        withinRadiusCalls++;
        return !scaled;
      };
      if (mode === 'choice-release-sample-scale-invalidated') {
        input.prepare(renderer, camera, undefined, Infinity, 'full');
        input.commit();
        events.length = 0;
        const adm = captureRelease(c, 333, 330);
        let onSampleCalls = 0;
        host.onSample = () => {
          onSampleCalls++;
          scaled = true;
        };
        expect(scaled).toBe(false);
        expect(onSampleCalls).toBe(0);
        c.release(333, 330, false, adm, 'remember', false, undefined, choiceRadius);
        expect(onSampleCalls).toBe(1);
        expect(withinRadiusCalls).toBe(2);
      } else if (mode === 'deferred-choice-prepare-within-radius-throws') {
        const adm = captureRelease(c, 333, 330);
        c.release(333, 330, false, adm, 'remember', false, undefined, choiceRadius);
        expect(input.active).toBe(true);
        expect(chunks.size).toBe(1);
        events.length = 0;
        host.withinRadius = () => {
          throw new Error('prepare scale failed');
        };
        expect(() => input.prepare(renderer, camera, undefined, Infinity, 'full')).toThrow(
          'prepare scale failed',
        );
        expect(editor.revision).toBe(0);
        expect(input.active).toBe(false);
        expect(chunks.size).toBe(0);
        expect(events.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
        expect(events.at(-1)).toBeNull();
        expect(editor.begin('n0')).toEqual({ ok: true });
        expect(editor.cancel()).toBe(true);
        continue;
      } else if (mode === 'choice-release-within-radius-throws') {
        events.length = 0;
        host.withinRadius = () => {
          throw new Error('scale read failed');
        };
        expect(() =>
          c.release(
            333,
            330,
            false,
            captureRelease(c, 333, 330),
            'remember',
            false,
            undefined,
            choiceRadius,
          ),
        ).toThrow('scale read failed');
        expect(editor.revision).toBe(0);
        expect(input.active).toBe(false);
        expect(editor.begin('n0')).toEqual({ ok: true });
        expect(editor.cancel()).toBe(true);
        continue;
      } else {
        c.release(
          333,
          330,
          false,
          captureRelease(c, 333, 330),
          'remember',
          false,
          undefined,
          choiceRadius,
        );
        expect(input.active).toBe(true);
        events.length = 0;
        if (mode === 'deferred-choice-scale-invalidated') {
          scaled = true;
          expect(frame()).toBe(0);
        } else {
          input.prepare(renderer, camera, undefined, Infinity, 'full');
          input.commit();
          if (mode === 'choice-release-within-radius-invalidates') {
            host.withinRadius = () => {
              host.shapeRevision++;
              return true;
            };
          } else if (mode === 'choice-release-accept-within-radius-invalidates') {
            let calls = 0;
            host.withinRadius = () => {
              if (++calls === 2) {
                host.shapeRevision++;
              }
              return true;
            };
          } else {
            scaled = true;
          }
          input.flush();
          if (
            mode === 'choice-release-within-radius-invalidates' ||
            mode === 'choice-release-accept-within-radius-invalidates'
          ) {
            expect(events.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
          }
        }
      }
      expect(editor.revision).toBe(0);
      expect(input.active).toBe(false);
      expect(events.some((e) => e !== null && e !== 'change' && e.reason === null)).toBe(false);
      continue;
    }

    if (mode === 'deferred-next-frame-late-prevent') {
      frame(0);
    }
    const p = press(210, 210)!;
    expect(input.active).toBe(true);
    events.length = 0;
    canMoveCalls = 0;

    if (mode === 'deferred-release') {
      onCanMove = () => {
        onCanMove = undefined;
        // Reentrant pointerup arrives over a free slot while authorizing pointermove,
        // then becomes defaultPrevented before canMove returns.
        p.release(330, 330, true, captureRelease(p, 330, 330), 'remember', false, () => !prevented);
        prevented = true;
      };
      p.move(260, 210, true);
    } else if (mode === 'direct-drag-release') {
      onCanMove = () => {
        onCanMove = undefined;
        prevented = true;
      };
      p.release(330, 330, true, captureRelease(p, 330, 330), 'remember', false, () => !prevented);
    } else if (mode === 'deferred-next-frame-release') {
      // Free-slot release before any preview frame enters s.phase = 'released';
      // late preventDefault() before the next frame must suppress the marker and cancel without commit.
      p.release(330, 330, true, captureRelease(p, 330, 330), 'remember', false, () => !prevented);
      expect(input.active).toBe(true);
      events.length = 0;
      prevented = true;
      expect(frame()).toBe(0);
    } else if (mode === 'deferred-next-frame-late-prevent') {
      // Budget recovers from 0 to Infinity on the deferred frame, then late preventDefault() runs
      // between commit() and flush(): flush() must cancel without emitting a valid preview.
      p.release(330, 330, true, captureRelease(p, 330, 330), 'remember', false, () => !prevented);
      expect(input.active).toBe(true);
      events.length = 0;
      input.prepare(renderer, camera, undefined, Infinity, 'full');
      input.commit();
      prevented = true;
      input.flush();
    } else if (mode === 'drag-release-sample-prevented') {
      p.move(260, 210, true);
      events.length = 0;
      const adm = captureRelease(p, 330, 330);
      host.onSample = () => {
        prevented = true;
      };
      p.release(330, 330, true, adm, 'remember', false, () => !prevented);
    } else {
      const adm = captureRelease(p, 330, 330);
      host.onSample = () => {
        prevented = true;
      };
      p.release(330, 330, true, adm, 'remember', false, () => !prevented);
      expect(canMoveCalls).toBe(0);
    }

    expect(editor.revision).toBe(0);
    expect(input.active).toBe(false);
    expect(events.some((e) => e !== null && e !== 'change' && e.reason === null)).toBe(false);
  }
});

it('vetoes non-editable pointerdown when window-capture captureTap throws', () => {
  const graph = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'root' }],
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 1 },
  );
  const scene = prepareScene(packScene(graph), world, 'capture-tap-throw');
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 2,
    centerV: 2,
    widthCss: 600,
    heightCss: 600,
    zoom: 60,
  });
  const rect = { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
  const setCapture = vi.fn();
  class SimpleTarget extends EventTarget {
    private capture = new Map<string, Set<EventListenerOrEventListenerObject>>();
    private bubble = new Map<string, Set<EventListenerOrEventListenerObject>>();
    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void {
      if (!listener) {
        return;
      }
      const cap = typeof options === 'boolean' ? options : !!options?.capture;
      const map = cap ? this.capture : this.bubble;
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(listener);
      if (typeof options === 'object' && options?.signal) {
        options.signal.addEventListener('abort', () => set.delete(listener), { once: true });
      }
    }
    override removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ): void {
      if (!listener) {
        return;
      }
      const cap = typeof options === 'boolean' ? options : !!options?.capture;
      (cap ? this.capture : this.bubble).get(type)?.delete(listener);
    }
    dispatchPhase(ev: Event, capture: boolean): void {
      for (const listener of [...((capture ? this.capture : this.bubble).get(ev.type) ?? [])]) {
        if (typeof listener === 'function') {
          listener.call(this, ev);
        } else {
          listener.handleEvent(ev);
        }
      }
    }
  }
  class SimpleEl extends SimpleTarget {
    ownerDocument: unknown = null;
    parentNode: SimpleTarget | null = null;
    isConnected = true;
    tabIndex = 0;
    style: Record<string, string> = {};
    getBoundingClientRect = () => rect;
    getRootNode = () => this.ownerDocument;
    contains = (node: unknown) => node === this;
    matches = (query: string) =>
      query === ':focus' && (this.ownerDocument as SimpleDoc | null)?.activeElement === this;
    focus = () => {
      if (this.ownerDocument) {
        (this.ownerDocument as SimpleDoc).activeElement = this;
      }
    };
    captured = new Set<number>();
    setPointerCapture = (id: number) => {
      setCapture(id);
      this.captured.add(id);
    };
    releasePointerCapture = (id: number) => {
      this.captured.delete(id);
    };
    hasPointerCapture = (id: number) => this.captured.has(id);
  }
  class SimpleDoc extends SimpleTarget {
    defaultView: unknown = null;
    activeElement: unknown = null;
    visibilityState = 'visible';
    hit: unknown = null;
    elementFromPoint = () => this.hit;
    contains = () => true;
  }
  const win = Object.assign(new SimpleTarget(), {
    Document: SimpleDoc,
    DocumentFragment: class {},
    ShadowRoot: class {},
    HTMLElement: SimpleEl,
    Element: SimpleEl,
    Node: SimpleTarget,
    HTMLDetailsElement: class {},
    HTMLLabelElement: class {},
    AbortController,
    devicePixelRatio: 1,
    getComputedStyle: () => ({
      touchAction: 'none',
      direction: 'ltr',
      writingMode: 'horizontal-tb',
      display: 'block',
      transform: 'none',
      scale: 'none',
      width: '600px',
      height: '600px',
    }),
  });
  const doc = new SimpleDoc();
  doc.defaultView = win;
  const surface = new SimpleEl();
  surface.ownerDocument = doc;
  surface.parentNode = doc;
  doc.hit = surface;

  const { controller } = createInteractionControllerWithLifetime(
    {
      interaction: undefined,
      snapshot: scene.snapshot,
      validatedTargets: scene.targets,
      invalidate() {},
    },
    () => true,
    () => true,
    (id, settle, hidden) => adapter.recordHover(id, settle, hidden),
  );
  expect(scene.placement).toBeUndefined();
  let failResolve = true;
  const adapter = attachRuntimeInput(
    surface as unknown as HTMLElement,
    camera,
    {
      controller,
      placement: {
        scene: () => scene,
        regions: () => undefined,
        directDetail: () => 'full',
        previewsReady: () => true,
        checkMove: () => undefined,
        preview: { revision: 0 },
        checkSwap: () => undefined,
        swap: () => ({ ok: false, reason: 'unavailable' }),
        move: () => ({ ok: false, reason: 'unavailable' }),
        invalidate() {},
      },
      size: () => ({ width: 600, height: 600 }),
      scale: () => ({ x: 1, y: 1 }),
      zoomAt() {},
      view: () => camera,
      presentedView: () => camera,
      frameId: () => 1,
      shapeRevision: () => 1,
      canResolve: () => true,
      canPick: () => true,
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
      resolve(_s, x, y, needsHit) {
        if (failResolve) {
          failResolve = false;
          throw new Error('captureTap failed');
        }
        return pickScene(scene, camera, x, y, 'full', needsHit);
      },
    },
    createSurfaceKeys(() => true),
  );
  const b0 = controller.getTarget('n0')!.bounds;
  const p0 = camera.project((b0.minU + b0.maxU) / 2, (b0.minV + b0.maxV) / 2, 0, { x: 0, y: 0 });
  const makePointer = (type: string, pointerId: number) => {
    const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
      pointerId,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: type === 'pointerdown' ? 1 : 0,
      clientX: p0.x,
      clientY: p0.y,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      composedPath: () => [surface, doc, win],
      getCoalescedEvents: () => [],
    });
    Object.defineProperty(ev, 'target', { value: surface, configurable: true });
    return ev;
  };
  try {
    const downEv = makePointer('pointerdown', 1);
    expect(() => win.dispatchPhase(downEv, true)).toThrow('captureTap failed');
    // DOM dispatch continues to target after a capture-listener exception; secondaryDown must veto.
    surface.dispatchPhase(downEv, false);
    const upEv = makePointer('pointerup', 1);
    win.dispatchPhase(upEv, true);
    surface.dispatchPhase(upEv, false);
    adapter.commit();
    adapter.flush();
    expect(setCapture).not.toHaveBeenCalled();
    expect(controller.selection).toEqual([]);

    // Subsequent normal click must still work cleanly (no dangling pendingDown).
    const okDown = makePointer('pointerdown', 2);
    win.dispatchPhase(okDown, true);
    surface.dispatchPhase(okDown, false);
    const okUp = makePointer('pointerup', 2);
    win.dispatchPhase(okUp, true);
    surface.dispatchPhase(okUp, false);
    adapter.commit();
    adapter.flush();
    expect(setCapture).toHaveBeenCalledWith(2);
    expect(controller.selection).toEqual(['n0']);
  } finally {
    adapter.dispose();
  }
});

it('unwinds placement on flush resync, armed pointerup hover, and choice press throws, and re-tracks closed-shadow idleEventRef', () => {
  // 1. Stationary resync inside flush() unwinds gesture and abandons pointer when sample/propose throws.
  {
    const { host, press, editor, input, frame, events, abandon } = exchangeInput();
    const p = press(210, 210)!;
    p.move(260, 210, true);
    host.visible = false;
    p.move(330, 210, true);
    expect(input.active).toBe(true);
    events.length = 0;
    abandon.mockClear();
    host.visible = true;
    host.onSample = () => {
      throw new Error('flush resync sample');
    };
    expect(() => frame()).toThrow('flush resync sample');
    host.onSample = undefined;
    expect(input.active).toBe(false);
    expect(abandon).toHaveBeenCalledWith(7);
    expect(events.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
    expect(events.at(-1)).toBeNull();
    expect(editor.begin('n0')).toEqual({ ok: true });
    expect(editor.cancel()).toBe(true);
  }

  // 2. Armed-to-choice press() unwinds gesture and abandons pointer when sample/locate throws.
  {
    const { host, press, editor, input, events, abandon } = exchangeInput();
    expect(editor.begin('n0')).toEqual({ ok: true });
    events.length = 0;
    abandon.mockClear();
    host.onSample = () => {
      throw new Error('choice press sample');
    };
    expect(() => press(330, 210)).toThrow('choice press sample');
    host.onSample = undefined;
    expect(input.active).toBe(false);
    expect(abandon).toHaveBeenCalledWith(7);
    expect(events.at(-2)).toMatchObject({ reason: 'cancelled', swap: null });
    expect(events.at(-1)).toBeNull();
    expect(editor.begin('n0')).toEqual({ ok: true });
    expect(editor.cancel()).toBe(true);
  }

  // 3. Armed non-contact mouse pointerup -> settleCaptureHover -> placement.hover unwinds on throw,
  //    and closed-shadow handleShadowPointer re-tracks idleEventRef after nested defer sibling event.
  {
    const graph = layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: [
          { id: 'n0', containerId: 'root' },
          { id: 'n1', containerId: 'root' },
        ],
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 1 },
    );
    let throwResolve = false;
    const scene = prepareScene(packScene(graph), world, 'armed-up-shadow-idle', {
      placement: {
        baseKey: 'armed-up-shadow-idle',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: 2,
      centerV: 2,
      widthCss: 600,
      heightCss: 600,
      zoom: 60,
    });
    const rect = { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600 } as DOMRect;
    class PhaseTarget extends EventTarget {
      private cap = new Map<string, Set<EventListenerOrEventListenerObject>>();
      private bub = new Map<string, Set<EventListenerOrEventListenerObject>>();
      override addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void {
        if (!listener) {
          return;
        }
        const isCap = typeof options === 'boolean' ? options : !!options?.capture;
        const map = isCap ? this.cap : this.bub;
        let set = map.get(type);
        if (!set) {
          set = new Set();
          map.set(type, set);
        }
        set.add(listener);
        if (typeof options === 'object' && options?.signal) {
          options.signal.addEventListener('abort', () => set.delete(listener), { once: true });
        }
      }
      override removeEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void {
        if (!listener) {
          return;
        }
        const isCap = typeof options === 'boolean' ? options : !!options?.capture;
        (isCap ? this.cap : this.bub).get(type)?.delete(listener);
      }
      dispatchPhase(ev: Event, capture: boolean): void {
        for (const listener of [...((capture ? this.cap : this.bub).get(ev.type) ?? [])]) {
          if (typeof listener === 'function') {
            listener.call(this, ev);
          } else {
            listener.handleEvent(ev);
          }
        }
      }
    }
    class MockEl extends PhaseTarget {
      ownerDocument: unknown = null;
      parentNode: PhaseTarget | null = null;
      root: PhaseTarget | null = null;
      isConnected = true;
      tabIndex = 0;
      style: Record<string, string> = {};
      getBoundingClientRect = () => rect;
      getRootNode = () => this.root ?? this.ownerDocument;
      contains = (node: unknown) => node === this;
      matches = (query: string) =>
        query === ':focus' && (this.ownerDocument as MockDoc | null)?.activeElement === this;
      focus = () => {
        if (this.ownerDocument) {
          (this.ownerDocument as MockDoc).activeElement = this;
        }
      };
      setPointerCapture = () => {};
      releasePointerCapture = () => {};
      hasPointerCapture = () => false;
    }
    class MockClosedShadow extends PhaseTarget {
      readonly mode = 'closed';
      readonly host: MockEl;
      activeElement: unknown = null;
      hit: unknown = null;
      constructor(host: MockEl) {
        super();
        this.host = host;
      }
      elementFromPoint = () => this.hit;
      contains = (node: unknown) => node === this.hit;
    }
    class MockDoc extends PhaseTarget {
      defaultView: unknown = null;
      activeElement: unknown = null;
      visibilityState = 'visible';
      hit: unknown = null;
      elementFromPoint = () => this.hit;
      contains = () => true;
    }
    const win = Object.assign(new PhaseTarget(), {
      Document: MockDoc,
      DocumentFragment: class {},
      ShadowRoot: MockClosedShadow,
      HTMLElement: MockEl,
      Element: MockEl,
      Node: PhaseTarget,
      HTMLDetailsElement: class {},
      HTMLLabelElement: class {},
      AbortController,
      devicePixelRatio: 1,
      getComputedStyle: () => ({
        touchAction: 'none',
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: 'none',
        width: '600px',
        height: '600px',
      }),
    });
    const doc = new MockDoc();
    doc.defaultView = win;
    const hostEl = new MockEl();
    hostEl.ownerDocument = doc;
    hostEl.parentNode = doc;
    hostEl.root = doc;
    const shadow = new MockClosedShadow(hostEl);
    const surface = new MockEl();
    surface.ownerDocument = doc;
    surface.parentNode = shadow;
    surface.root = shadow;
    const sibling = new MockEl();
    sibling.ownerDocument = doc;
    sibling.parentNode = shadow;
    sibling.root = shadow;
    doc.hit = hostEl;
    shadow.hit = surface;

    const { controller, presentation } = createInteractionControllerWithLifetime(
      {
        interaction: undefined,
        snapshot: scene.snapshot,
        validatedTargets: scene.targets,
        invalidate() {},
      },
      () => true,
      () => true,
      (id, settle, hidden) => adapter.recordHover(id, settle, hidden),
    );
    const runtime = createPlacementRuntime({
      scene: () => scene,
      ready: () => true,
      active: () => adapter.placement.active,
      begin: (id) => adapter.placement.begin(id),
      cancel: () => adapter.placement.cancel(),
      publish(_b, draft, accepted) {
        draft.commit();
        adapter.commitMove(accepted);
      },
    });
    runtime.install();
    const adapter = attachRuntimeInput(
      surface as unknown as HTMLElement,
      camera,
      {
        controller,
        placement: {
          scene: () => scene,
          regions: () => undefined,
          directDetail: () => 'full',
          previewsReady: () => true,
          checkMove: runtime.checkMove,
          preview: { revision: 0 },
          checkSwap: runtime.checkSwap,
          swap: runtime.swap,
          move: runtime.move,
          invalidate() {},
        },
        size: () => ({ width: 600, height: 600 }),
        scale: () => ({ x: 1, y: 1 }),
        zoomAt() {},
        view: () => camera,
        presentedView: () => camera,
        frameId: () => 1,
        shapeRevision: () => 1,
        canResolve: () => true,
        canPick: () => true,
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
        resolve(_s, x, y, needsHit) {
          if (throwResolve) {
            throw new Error('armed pointerup sample');
          }
          return pickScene(scene, camera, x, y, 'full', needsHit);
        },
      },
      createSurfaceKeys(() => true),
    );
    const step = (visibilityChanged = false) => {
      const hit = adapter.prepareHover(camera, 'full', visibilityChanged);
      if (hit !== undefined) {
        presentation.prepare(undefined, hit);
        presentation.commit();
      }
      adapter.commitHover();
    };
    const b0 = controller.getTarget('n0')!.bounds;
    const b1 = controller.getTarget('n1')!.bounds;
    const p0 = camera.project((b0.minU + b0.maxU) / 2, (b0.minV + b0.maxV) / 2, 0, { x: 0, y: 0 });
    const p1 = camera.project((b1.minU + b1.maxU) / 2, (b1.minV + b1.maxV) / 2, 0, { x: 0, y: 0 });
    const makeEv = (
      type: string,
      x: number,
      y: number,
      target: PhaseTarget,
      path: EventTarget[],
    ) => {
      const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
        pointerId: 9,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX: x,
        clientY: y,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        composedPath: () => path,
        getCoalescedEvents: () => [],
      });
      Object.defineProperty(ev, 'target', { value: target, configurable: true });
      return ev;
    };
    try {
      // 3a. Non-contact mouse pointerup over swap target while armed unwinds when sample throws.
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      throwResolve = true;
      const upEv = makeEv('pointerup', p1.x, p1.y, hostEl, [hostEl, doc, win]);
      win.dispatchPhase(upEv, true);
      Object.defineProperty(upEv, 'target', { value: surface, configurable: true });
      upEv.composedPath = () => [surface, shadow, hostEl, doc, win];
      shadow.dispatchPhase(upEv, true);
      expect(() => surface.dispatchPhase(upEv, false)).toThrow('armed pointerup sample');
      expect(adapter.placement.active).toBe(false);
      throwResolve = false;
      expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
      expect(runtime.editor!.cancel()).toBe(true);

      // 3b. Closed-shadow idleEventRef re-tracking preserves defaultPrevented hover veto after
      //     a nested deferred sibling event clears sampleEventRef.
      const initEv = makeEv('pointermove', p0.x, p0.y, hostEl, [hostEl, doc, win]);
      win.dispatchPhase(initEv, true);
      Object.defineProperty(initEv, 'target', { value: surface, configurable: true });
      initEv.composedPath = () => [surface, shadow, hostEl, doc, win];
      shadow.dispatchPhase(initEv, true);
      surface.dispatchPhase(initEv, false);
      expect(controller.hoveredId).toBe('n0');

      const e1 = makeEv('pointermove', p0.x, p0.y, hostEl, [hostEl, doc, win]);
      const onDoc = (ev: Event) => {
        // Synchronously dispatch a sibling event classified 'defer' (elementFromPoint -> sibling).
        shadow.hit = sibling;
        const e2 = makeEv('pointermove', p0.x, p0.y, hostEl, [hostEl, doc, win]);
        win.dispatchPhase(e2, true);
        Object.defineProperty(e2, 'target', { value: sibling, configurable: true });
        e2.composedPath = () => [sibling, shadow, hostEl, doc, win];
        shadow.dispatchPhase(e2, true);
        shadow.hit = surface;
        ev.preventDefault();
      };
      doc.addEventListener('pointermove', onDoc, { capture: true });
      win.dispatchPhase(e1, true);
      doc.dispatchPhase(e1, true);
      doc.removeEventListener('pointermove', onDoc, { capture: true });
      Object.defineProperty(e1, 'target', { value: surface, configurable: true });
      e1.composedPath = () => [surface, shadow, hostEl, doc, win];
      shadow.dispatchPhase(e1, true);
      controller.setHover(null);
      step(true);
      expect(controller.hoveredId).toBeNull();
    } finally {
      adapter.dispose();
    }
  }
});
