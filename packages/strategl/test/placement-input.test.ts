import { expect, it, vi } from 'vitest';
import {
  createInteractionControllerWithLifetime,
  getNativeInput,
} from '../src/interaction/controller.js';
import { pickScene } from '../src/interaction/pick.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { layoutGraph, packScene, type GraphLayout, type PlacementState } from '../src/layout.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { placementRegion } from '../src/layout/summary.js';
import type { RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { INSTANCE_STRIDE, SEGMENT_STRIDE } from '../src/render/descriptors.js';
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
      remember: () => 0,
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
      return { width: '600px', height: '600px' };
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
  const runtimeInput = attachRuntimeInput(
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
        invalidate,
      },
      size: () => ({ width: 600, height: 600 }),
      scale: () => ({ x: 1, y: 1 }),
      zoomAt() {},
      view: () => camera,
      presentedView: () => (directPresentedVisible ? camera : null),
      frameId: () => directFrameId,
      shapeRevision: () => 1,
      canResolve: () => true,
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
    // getCoalescedEvents() and per-sample DOM hit-tests on intermediate points.
    const rootPt = camera.project(0.5, 0.5, 0, { x: 0, y: 0 });
    dispatch('pointerdown', rootPt.x, rootPt.y, 32, { capture: true });
    const hitSpy = vi.spyOn(doc, 'elementFromPoint');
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
    surface.dispatchEvent(fastPan);
    expect(coalescedSpy).not.toHaveBeenCalled();
    expect(hitSpy).not.toHaveBeenCalled();
    expect(camera.centerU).not.toBe(panBeforeCoalesced);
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

      // Single-jump pointerdown -> pointerup (no intermediate pointermove) with a disappearing
      // DOM cover over the destination in releasePointerCapture or canMove must reject the move.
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
        expect(uncovered, `single-jump-uncover-ran-${uncoverIn}`).toBe(true);
        expect(runtimeInput.placement.active, `single-jump-uncover-inactive-${uncoverIn}`).toBe(
          false,
        );
        expect(showFrame(), `single-jump-uncover-markers-${uncoverIn}`).toBe(0);
        runtimeInput.placement.flush();
        expect(runtime.editor!.revision, `single-jump-uncover-rev-${uncoverIn}`).toBe(0);
      }

      // Throwing inside captureRelease (rect getter or clientX getter) while pointerup continues
      // to surface must protect setHover, editor.begin, and a reused-pointerId contact, and must
      // never leave a zombie contact behind.
      for (const reaction of ['setHover', 'beginArmed', 'reusedContact', 'clientXThrow'] as const) {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), `throw-up-frame-${reaction}`).toBe(16);
        let reacted = false;
        if (reaction !== 'clientXThrow') {
          onPreviewHook = (value) => {
            if (value === null && !reacted) {
              reacted = true;
              onPreviewHook = undefined;
              if (reaction === 'setHover') {
                controller.setHover('n2', 'programmatic');
              } else if (reaction === 'beginArmed') {
                expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
              } else {
                expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
                dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              }
            }
          };
          surface.getBoundingClientRect = () => {
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
            throw new Error('captureRelease rect failure');
          };
        }
        const upEvent = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        if (reaction === 'clientXThrow') {
          let thrownOnce = false;
          Object.defineProperty(upEvent, 'clientX', {
            get() {
              if (!thrownOnce) {
                thrownOnce = true;
                throw new Error('clientX failure');
              }
              return insideN1;
            },
          });
          Object.defineProperty(upEvent, 'clientY', { value: p1.y });
        } else {
          Object.defineProperty(upEvent, 'clientX', { value: insideN1 });
          Object.defineProperty(upEvent, 'clientY', { value: p1.y });
        }
        expect(() => win.dispatchEvent(upEvent, true), `throw-up-cap-${reaction}`).toThrow();
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        surface.dispatchEvent(upEvent);
        onPreviewHook = undefined;
        if (reaction === 'setHover') {
          expect(reacted, 'throw-up-hover-ran').toBe(true);
          expect(controller.hoveredId, 'throw-up-hover-kept').toBe('n2');
        } else if (reaction === 'beginArmed' || reaction === 'reusedContact') {
          expect(reacted, `throw-up-${reaction}-ran`).toBe(true);
          expect(runtimeInput.placement.active, `throw-up-${reaction}-active`).toBe(true);
          if (reaction === 'beginArmed') {
            expect(previews.at(-1), 'throw-up-beginArmed-preview').toMatchObject({
              nodeId: 'n2',
              target: null,
              reason: 'outside',
              swap: null,
            });
          }
          expect(runtime.editor!.cancel(), `throw-up-${reaction}-cancel`).toBe(true);
        } else {
          expect(runtimeInput.placement.active, 'throw-up-clientX-inactive').toBe(false);
          // Reusing the same pointerId proves no zombie contact remained.
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          expect(runtimeInput.placement.active, 'throw-up-clientX-no-zombie').toBe(true);
          expect(runtime.editor!.cancel(), 'throw-up-clientX-cleanup').toBe(true);
        }
        expect(runtime.editor!.revision, `throw-up-rev-${reaction}`).toBe(0);
      }

      // Throwing inside captureMove (drag, armed, choice) while pointermove continues to surface
      // must protect setHover, editor.begin, and a reused-pointerId contact created in onPreview(null).
      for (const gestureKind of ['drag', 'armed', 'choice'] as const) {
        for (const reaction of ['setHover', 'beginArmed', 'reusedContact'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `throw-move-frame-${gestureKind}-${reaction}`).toBe(16);
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
            expect(showFrame(), `throw-move-frame-${gestureKind}-${reaction}`).toBe(16);
            if (gestureKind === 'choice') {
              dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
            }
          }
          let reacted = false;
          onPreviewHook = (value) => {
            if (value === null && !reacted) {
              reacted = true;
              onPreviewHook = undefined;
              if (reaction === 'setHover') {
                controller.setHover('n2', 'programmatic');
              } else if (reaction === 'beginArmed') {
                expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
              } else {
                expect(runtime.editor!.begin('n2')).toEqual({ ok: true });
                dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              }
            }
          };
          surface.getBoundingClientRect = () => {
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
            throw new Error('captureMove rect failure');
          };
          const moveEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: gestureKind === 'armed' ? 0 : 1,
            clientX: insideN1,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          const label = `throw-move-${gestureKind}-${reaction}`;
          expect(() => win.dispatchEvent(moveEvent, true), `${label}-cap`).toThrow();
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          surface.dispatchEvent(moveEvent);
          onPreviewHook = undefined;
          expect(reacted, `${label}-ran`).toBe(true);
          if (reaction === 'setHover') {
            expect(controller.hoveredId, `${label}-hover`).toBe('n2');
            expect(runtimeInput.placement.active, `${label}-inactive`).toBe(false);
          } else {
            expect(runtimeInput.placement.active, `${label}-active`).toBe(true);
            if (reaction === 'beginArmed') {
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

      // First frame rendered inside pointerup clientX/clientY getter must not authorize an
      // unshown swap in either drag or choice mode.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const axis of ['clientX', 'clientY'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          let framed = false;
          const upEvent = Object.assign(new Event('pointerup', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          Object.defineProperty(upEvent, 'clientX', {
            get() {
              if (axis === 'clientX' && !framed) {
                framed = true;
                expect(showFrame(), `getter-frame-${gestureKind}-${axis}`).toBe(16);
                runtimeInput.placement.flush();
              }
              return insideN1;
            },
          });
          Object.defineProperty(upEvent, 'clientY', {
            get() {
              if (axis === 'clientY' && !framed) {
                framed = true;
                expect(showFrame(), `getter-frame-${gestureKind}-${axis}`).toBe(16);
                runtimeInput.placement.flush();
              }
              return p1.y;
            },
          });
          win.dispatchEvent(upEvent, true);
          surface.dispatchEvent(upEvent);
          expect(framed, `getter-frame-ran-${gestureKind}-${axis}`).toBe(true);
          expect(
            runtimeInput.placement.active,
            `getter-frame-inactive-${gestureKind}-${axis}`,
          ).toBe(false);
          expect(runtime.editor!.revision, `getter-frame-rev-${gestureKind}-${axis}`).toBe(0);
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

      // Throwing inside capturePress must unwind watchFocus and clear startingId before running
      // onPreview(null), so editor.begin('n2') succeeds inside onPreview(null).
      {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), 'throw-press-frame').toBe(16);
        let begun = false;
        onPreviewHook = (value) => {
          if (value === null && !begun) {
            begun = true;
            onPreviewHook = undefined;
            expect(runtime.editor!.begin('n2'), 'throw-press-begin').toEqual({ ok: true });
          }
        };
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          throw new Error('capturePress rect failure');
        };
        const downEvent = Object.assign(new Event('pointerdown', { cancelable: true }), {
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
        expect(() => win.dispatchEvent(downEvent, true), 'throw-press-cap').toThrow();
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        surface.dispatchEvent(downEvent);
        onPreviewHook = undefined;
        expect(begun, 'throw-press-begun').toBe(true);
        expect(runtimeInput.placement.active, 'throw-press-active').toBe(true);
        expect(previews.at(-1), 'throw-press-preview').toMatchObject({
          nodeId: 'n2',
          target: null,
          reason: 'outside',
          swap: null,
        });
        expect(runtime.editor!.cancel(), 'throw-press-cancel').toBe(true);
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
      // transfer, throwing probe with editor.begin(), and late capture-phase editor.begin().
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

        // Nested pointercancel inside the first getBoundingClientRect() of pointerdown (while
        // probing before pointerId is read) must also abort the press cleanly.
        for (const mode of ['direct', 'armed'] as const) {
          const probeId = shiftId++;
          if (mode === 'armed') {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, probeId, { capture: true, buttons: 0 });
            expect(showFrame(), 'probe-cancel-armed-frame').toBe(16);
          }
          let probeCancelled = false;
          const origRect = surface.getBoundingClientRect.bind(surface);
          surface.getBoundingClientRect = () => {
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
            probeCancelled = true;
            dispatch('pointercancel', p0.x, p0.y, probeId, { capture: true });
            return origRect();
          };
          dispatch('pointerdown', mode === 'armed' ? insideN1 : p0.x, p0.y, probeId, {
            capture: true,
          });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(probeCancelled, `probe-cancel-ran-${mode}`).toBe(true);
          expect(runtimeInput.placement.active, `probe-cancel-inactive-${mode}`).toBe(false);
          expect(surface.captured.has(probeId), `probe-cancel-no-capture-${mode}`).toBe(false);
        }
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
        // (c) Throwing in captureSource must unwind startingId and block the failed press, so
        // editor.begin('n2') succeeds afterward and surface down() does not hijack it.
        const id = shiftId++;
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          throw new Error('direct capture rect failure');
        };
        const downEvent = Object.assign(new Event('pointerdown', { cancelable: true }), {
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
          composedPath: () => [doc.hitTarget, surface],
        });
        expect(() => win.dispatchEvent(downEvent, true), 'direct-throw-cap').toThrow(
          'direct capture rect failure',
        );
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtime.editor!.begin('n2'), 'direct-throw-begin-after').toEqual({ ok: true });
        surface.dispatchEvent(downEvent);
        expect(runtimeInput.placement.active, 'direct-throw-begin-preserved').toBe(true);
        expect(previews.at(-1), 'direct-throw-begin-preview').toMatchObject({
          nodeId: 'n2',
          target: null,
          reason: 'outside',
          swap: null,
        });
        expect(surface.captured.has(id), 'direct-throw-no-capture').toBe(false);
        expect(runtime.editor!.cancel(), 'direct-throw-cancel').toBe(true);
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

      // First frame submitted inside pointerup's pointerId getter must not turn an unshown
      // drag or choice preview into an accepted swap.
      for (const gestureKind of ['drag', 'choice'] as const) {
        const id = shiftId++;
        if (gestureKind === 'drag') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        } else {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
        }
        let fired = false;
        const upEvent = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(upEvent, 'pointerId', {
          get() {
            if (!fired) {
              fired = true;
              expect(showFrame(), `pid-getter-frame-${gestureKind}`).toBe(16);
              runtimeInput.placement.flush();
            }
            return id;
          },
        });
        win.dispatchEvent(upEvent, true);
        surface.dispatchEvent(upEvent);
        expect(fired, `pid-getter-ran-${gestureKind}`).toBe(true);
        expect(runtime.editor!.revision, `pid-getter-rev-${gestureKind}`).toBe(0);

        // Surface shift inside pointerup's pointerId getter must not pull an aisle release back
        // onto the shown target.
        const shiftPid = shiftId++;
        if (gestureKind === 'drag') {
          dispatch('pointerdown', p0.x, p0.y, shiftPid, { capture: true });
          dispatch('pointermove', insideN1, p1.y, shiftPid, { capture: true });
        } else {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointerdown', insideN1, p1.y, shiftPid, { capture: true });
        }
        expect(showFrame(), `pid-shift-frame-${gestureKind}`).toBe(16);
        let shiftedOnUp = false;
        const shiftUpEvent = Object.assign(new Event('pointerup', { cancelable: true }), {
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
        Object.defineProperty(shiftUpEvent, 'pointerId', {
          get() {
            if (!shiftedOnUp) {
              shiftedOnUp = true;
              surface.getBoundingClientRect = () =>
                ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
            }
            return shiftPid;
          },
        });
        win.dispatchEvent(shiftUpEvent, true);
        surface.dispatchEvent(shiftUpEvent);
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(shiftedOnUp, `pid-shift-ran-${gestureKind}`).toBe(true);
        expect(runtime.editor!.revision, `pid-shift-rev-${gestureKind}`).toBe(0);
      }

      // Surface shift inside composedPath() during pointermove (final or coalesced) or between
      // coalesced rect reads must still revoke drag or cancel choice on departure.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const variant of ['pathFinal', 'pathCoalesced', 'rectBetweenCoalesced'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          expect(showFrame(), `move-shift-frame-${gestureKind}-${variant}`).toBe(16);
          let shifted = false;
          const applyShift = () => {
            shifted = true;
            surface.getBoundingClientRect = () =>
              ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
          };
          if (variant === 'rectBetweenCoalesced') {
            const origRect = surface.getBoundingClientRect.bind(surface);
            surface.getBoundingClientRect = () => {
              const first = origRect();
              applyShift();
              return first;
            };
          }
          dispatch('pointermove', variant === 'pathFinal' ? aisleRight : insideN1, p1.y, id, {
            capture: true,
            ...(variant !== 'rectBetweenCoalesced'
              ? {
                  onPath: () => {
                    if (!shifted) {
                      applyShift();
                    }
                  },
                }
              : {}),
            ...(variant !== 'pathFinal'
              ? {
                  coalesced: [
                    { x: insideN1 - 1, y: p1.y },
                    { x: aisleRight, y: p1.y },
                    { x: insideN1, y: p1.y },
                  ],
                }
              : {}),
          });
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(shifted, `move-shift-ran-${gestureKind}-${variant}`).toBe(true);
          expect(runtime.editor!.revision, `move-shift-rev-${gestureKind}-${variant}`).toBe(0);
        }
      }

      // Surface shift inside composedPath() during pointerdown (armed and direct drag) must not
      // convert an aisle press into a swap.
      for (const mode of ['armed', 'direct'] as const) {
        const id = shiftId++;
        const n0Right = Math.floor(
          camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
        );
        const pressX = mode === 'armed' ? aisleRight : n0Right + 2;
        const pressY = mode === 'armed' ? p1.y : p0.y;
        const beforeU = camera.centerU;
        if (mode === 'armed') {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'down-path-armed-frame').toBe(16);
        }
        let shifted = false;
        dispatch('pointerdown', pressX, pressY, id, {
          capture: true,
          onPath: () => {
            if (!shifted) {
              shifted = true;
              surface.getBoundingClientRect = () =>
                ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
            }
          },
        });
        if (mode === 'direct') {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'down-path-direct-markers').toBe(0);
        }
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(shifted, `down-path-shift-ran-${mode}`).toBe(true);
        expect(runtime.editor!.revision, `down-path-shift-rev-${mode}`).toBe(0);
        if (mode === 'direct') {
          expect(camera.centerU, 'down-path-direct-panned').not.toBe(beforeU);
          camera.panBy((camera.centerU - beforeU) * camera.zoom, 0);
        }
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

      // Nested pointerup + showFrame() inside window-capture pointerup's first
      // getBoundingClientRect() or pointerId getter must not publish an unshown swap.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const hook of ['rect', 'pointerId'] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          let nestedSent = false;
          const origRect = surface.getBoundingClientRect.bind(surface);
          const sendNestedUp = () => {
            nestedSent = true;
            expect(showFrame(), `nested-up-frame-${gestureKind}-${hook}`).toBe(16);
            runtimeInput.placement.flush();
            dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          };
          if (hook === 'rect') {
            surface.getBoundingClientRect = () => {
              Reflect.deleteProperty(surface, 'getBoundingClientRect');
              if (!nestedSent) {
                sendNestedUp();
              }
              return origRect();
            };
          }
          const outerUp = Object.assign(new Event('pointerup', { cancelable: true }), {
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
          Object.defineProperty(outerUp, 'pointerId', {
            get() {
              if (hook === 'pointerId' && !nestedSent) {
                sendNestedUp();
              }
              return id;
            },
          });
          win.dispatchEvent(outerUp, true);
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          surface.dispatchEvent(outerUp);
          expect(nestedSent, `nested-up-ran-${gestureKind}-${hook}`).toBe(true);
          expect(runtime.editor!.revision, `nested-up-rev-${gestureKind}-${hook}`).toBe(0);
          expect(runtimeInput.placement.active, `nested-up-inactive-${gestureKind}-${hook}`).toBe(
            false,
          );
        }
      }

      // Throwing after placement.press() inside startTap on an idle editable pointerdown
      // (expectedToken === 0) must interrupt the newly created pressed gesture instead of
      // orphaning placement.active=true with no contact.
      {
        const id = shiftId++;
        const prevActive = doc.activeElement;
        doc.activeElement = null;
        let threwPostPress = false;
        Object.defineProperty(doc, 'activeElement', {
          configurable: true,
          get() {
            if (!threwPostPress && runtimeInput.placement.active) {
              threwPostPress = true;
              throw new Error('post-press activeElement failure');
            }
            return null;
          },
          set(value: MiniElement | null) {
            Object.defineProperty(doc, 'activeElement', {
              value,
              writable: true,
              configurable: true,
            });
          },
        });
        expect(
          () => dispatch('pointerdown', p0.x, p0.y, id, { capture: true }),
          'post-press-throw',
        ).toThrow('post-press activeElement failure');
        Object.defineProperty(doc, 'activeElement', {
          value: prevActive,
          writable: true,
          configurable: true,
        });
        expect(threwPostPress, 'post-press-threw-while-active').toBe(true);
        expect(runtimeInput.placement.active, 'post-press-no-orphan').toBe(false);
        expect(runtime.editor!.begin('n2'), 'post-press-begin-unblocked').toEqual({ ok: true });
        expect(runtime.editor!.cancel(), 'post-press-begin-cancel').toBe(true);
      }

      // Interruption between window-capture pointerdown and surface down() — including inside
      // acceptsSurfacePointer, down() clientX/clientY/isPrimary/activeElement getters,
      // window activeElement getter, or pointerleave during probingDown — must invalidate the
      // press without stealing focus, orphaning a gesture, or starting a drag.
      for (const interrupt of [
        'lateCancel',
        'lateBlur',
        'lateExternalFocus',
        'pathCancel',
        'clientXCancel',
        'clientYCancel',
        'isPrimaryCancel',
        'activeElementCancel',
        'windowActiveCancel',
        'probeLeave',
      ] as const) {
        for (const mode of ['direct', 'armed'] as const) {
          if (
            mode === 'armed' &&
            (interrupt === 'lateCancel' ||
              interrupt === 'lateBlur' ||
              interrupt === 'lateExternalFocus' ||
              interrupt === 'pathCancel')
          ) {
            continue;
          }
          const id = shiftId++;
          const externalButton = new MiniElement();
          externalButton.ownerDocument = doc;
          doc.activeElement = interrupt === 'lateExternalFocus' ? null : surface;
          if (mode === 'armed') {
            expect(runtime.editor!.begin('n0'), `between-begin-${mode}-${interrupt}`).toEqual({
              ok: true,
            });
          }
          const pressX = mode === 'armed' ? insideN1 : p0.x;
          const pressY = mode === 'armed' ? p1.y : p0.y;
          let injected = false;
          const onLateDown = (ev: Event) => {
            win.removeEventListener('pointerdown', onLateDown);
            if (
              interrupt === 'clientXCancel' ||
              interrupt === 'clientYCancel' ||
              interrupt === 'isPrimaryCancel'
            ) {
              const prop =
                interrupt === 'clientXCancel'
                  ? 'clientX'
                  : interrupt === 'clientYCancel'
                    ? 'clientY'
                    : 'isPrimary';
              const origValue = prop === 'clientX' ? pressX : prop === 'clientY' ? pressY : true;
              Object.defineProperty(ev, prop, {
                configurable: true,
                get() {
                  if (!injected) {
                    injected = true;
                    dispatch('pointercancel', pressX, pressY, id, { capture: true });
                    doc.activeElement = externalButton;
                  }
                  return origValue;
                },
              });
              return;
            }
            if (interrupt === 'activeElementCancel') {
              let activeAccess = 0;
              Object.defineProperty(doc, 'activeElement', {
                configurable: true,
                get() {
                  activeAccess++;
                  if (activeAccess === 1 && !injected) {
                    injected = true;
                    dispatch('pointercancel', pressX, pressY, id, { capture: true });
                  }
                  return surface;
                },
                set(value: MiniElement | null) {
                  Object.defineProperty(doc, 'activeElement', {
                    value,
                    writable: true,
                    configurable: true,
                  });
                },
              });
              return;
            }
            injected = true;
            if (interrupt === 'lateCancel') {
              dispatch('pointercancel', pressX, pressY, id, { capture: true });
            } else if (interrupt === 'lateBlur') {
              doc.activeElement = externalButton;
              surface.dispatchEvent(new Event('blur'));
            } else if (interrupt === 'lateExternalFocus') {
              doc.activeElement = externalButton;
            }
          };
          if (
            interrupt !== 'pathCancel' &&
            interrupt !== 'windowActiveCancel' &&
            interrupt !== 'probeLeave'
          ) {
            win.addEventListener('pointerdown', onLateDown, { capture: true });
          }
          if (interrupt === 'windowActiveCancel') {
            Object.defineProperty(doc, 'activeElement', {
              configurable: true,
              get() {
                if (!injected) {
                  injected = true;
                  Object.defineProperty(doc, 'activeElement', {
                    value: externalButton,
                    writable: true,
                    configurable: true,
                  });
                  dispatch('pointercancel', pressX, pressY, id, { capture: true });
                  return externalButton;
                }
                return externalButton;
              },
              set(value: MiniElement | null) {
                Object.defineProperty(doc, 'activeElement', {
                  value,
                  writable: true,
                  configurable: true,
                });
              },
            });
          }
          if (interrupt === 'probeLeave') {
            const origRect = surface.getBoundingClientRect.bind(surface);
            surface.getBoundingClientRect = () => {
              Reflect.deleteProperty(surface, 'getBoundingClientRect');
              injected = true;
              const leave = Object.assign(new Event('pointerleave'), {
                pointerId: id,
                pointerType: 'mouse',
                clientX: pressX,
                clientY: pressY,
              });
              surface.dispatchEvent(leave);
              return origRect();
            };
          }
          let pathCalls = 0;
          dispatch('pointerdown', pressX, pressY, id, {
            capture: true,
            ...(interrupt === 'pathCancel'
              ? {
                  onPath: () => {
                    pathCalls++;
                    if (pathCalls === 2 && !injected) {
                      injected = true;
                      dispatch('pointercancel', pressX, pressY, id, { capture: true });
                    }
                  },
                }
              : {}),
          });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          win.removeEventListener('pointerdown', onLateDown);
          expect(injected, `between-phases-ran-${mode}-${interrupt}`).toBe(true);
          expect(
            runtimeInput.placement.active,
            `between-phases-inactive-${mode}-${interrupt}`,
          ).toBe(false);
          expect(surface.captured.has(id), `between-phases-no-capture-${mode}-${interrupt}`).toBe(
            false,
          );
          if (
            interrupt === 'lateBlur' ||
            interrupt === 'lateExternalFocus' ||
            interrupt === 'clientXCancel' ||
            interrupt === 'clientYCancel' ||
            interrupt === 'isPrimaryCancel' ||
            interrupt === 'windowActiveCancel'
          ) {
            expect(doc.activeElement, `between-phases-focus-kept-${mode}-${interrupt}`).toBe(
              externalButton,
            );
          }
          if (interrupt === 'activeElementCancel' || interrupt === 'windowActiveCancel') {
            Object.defineProperty(doc, 'activeElement', {
              value: surface,
              writable: true,
              configurable: true,
            });
          }
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), `between-phases-markers-${mode}-${interrupt}`).toBe(0);
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          expect(runtime.editor!.revision, `between-phases-rev-${mode}-${interrupt}`).toBe(0);
          doc.activeElement = surface;
        }
      }

      // Surface shift inside window-capture pointerdown's activeElement getter must not hide
      // the pre-shift surface rect when testing an aisle press.
      {
        const id = shiftId++;
        const n0Right = Math.floor(
          camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
        );
        const beforeU = camera.centerU;
        let shifted = false;
        Object.defineProperty(doc, 'activeElement', {
          configurable: true,
          get() {
            if (!shifted) {
              shifted = true;
              surface.getBoundingClientRect = () =>
                ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
            }
            return surface;
          },
          set(value: MiniElement | null) {
            Object.defineProperty(doc, 'activeElement', {
              value,
              writable: true,
              configurable: true,
            });
          },
        });
        dispatch('pointerdown', n0Right + 2, p0.y, id, { capture: true });
        Object.defineProperty(doc, 'activeElement', {
          value: surface,
          writable: true,
          configurable: true,
        });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'window-active-shift-markers').toBe(0);
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(shifted, 'window-active-shift-ran').toBe(true);
        expect(runtime.editor!.revision, 'window-active-shift-rev').toBe(0);
        expect(camera.centerU, 'window-active-shift-panned').not.toBe(beforeU);
        camera.panBy((camera.centerU - beforeU) * camera.zoom, 0);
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

      // Mouse pointerdown arriving while a touch pan contact is held on an editable scene
      // must record token 0 + multiContact so neither a late capture editor.begin() nor a late
      // touch cancel + surface shift can start an unverified drag/tap, and re-entrant cancel
      // inside event.pointerId is rejected.
      {
        const touchId = shiftId++;
        const mouseId = shiftId++;
        dispatch('pointerdown', aisleRight, p1.y, touchId, {
          capture: true,
          pointerType: 'touch',
        });
        let hijackedAttempt = false;
        const cancelTouchAndBegin = () => {
          win.removeEventListener('pointerdown', cancelTouchAndBegin);
          hijackedAttempt = true;
          dispatch('pointercancel', aisleRight, p1.y, touchId, {
            capture: true,
            pointerType: 'touch',
          });
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        };
        win.addEventListener('pointerdown', cancelTouchAndBegin, { capture: true });
        dispatch('pointerdown', insideN1, p1.y, mouseId, { capture: true });
        win.removeEventListener('pointerdown', cancelTouchAndBegin);
        expect(hijackedAttempt, 'multi-contact-begin-ran').toBe(true);
        expect(surface.captured.has(mouseId), 'multi-contact-no-hijack-capture').toBe(false);
        expect(showFrame(), 'multi-contact-stays-armed').toBe(4);
        dispatch('pointerup', insideN1, p1.y, mouseId, { capture: true });
        expect(runtime.editor!.revision, 'multi-contact-rev').toBe(0);
        expect(runtime.editor!.cancel(), 'multi-contact-cancel').toBe(true);
      }
      {
        // Re-entrant pointercancel inside event.pointerId of idle editable multi-contact down.
        const touchId = shiftId++;
        const mouseId = shiftId++;
        dispatch('pointerdown', aisleRight, p1.y, touchId, {
          capture: true,
          pointerType: 'touch',
        });
        let cancelledDuringMultiProbe = false;
        const multiDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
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
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(multiDown, 'pointerId', {
          get() {
            if (!cancelledDuringMultiProbe) {
              cancelledDuringMultiProbe = true;
              dispatch('pointercancel', p0.x, p0.y, mouseId, { capture: true });
            }
            return mouseId;
          },
        });
        win.dispatchEvent(multiDown, true);
        surface.dispatchEvent(multiDown);
        expect(cancelledDuringMultiProbe, 'multi-contact-probe-cancel-ran').toBe(true);
        expect(surface.captured.has(mouseId), 'multi-contact-probe-cancel-no-capture').toBe(false);
        dispatch('pointercancel', aisleRight, p1.y, touchId, {
          capture: true,
          pointerType: 'touch',
        });
      }

      // Nested pointerup inside event.pointerId of a departing pointermove must withhold
      // swap/choice commit (final or coalesced) and withhold tap on a pressed contact;
      // throwing inside event.pointerId during a shown swap must fail closed; and replacing an
      // armed gesture mid-move must not drop the new gesture's move.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const coalesced of [false, true] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          expect(showFrame(), `pid-nested-up-frame-${gestureKind}-${coalesced}`).toBe(16);
          let nestedUpRan = false;
          const moveEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: coalesced ? insideN1 : aisleRight,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
            ...(coalesced
              ? {
                  getCoalescedEvents: () =>
                    [
                      { clientX: insideN1 - 1, clientY: p1.y },
                      { clientX: aisleRight, clientY: p1.y },
                      { clientX: insideN1, clientY: p1.y },
                    ] as PointerEvent[],
                }
              : {}),
          });
          Object.defineProperty(moveEvent, 'pointerId', {
            get() {
              if (!nestedUpRan) {
                nestedUpRan = true;
                dispatch('pointerup', insideN1, p1.y, id, { capture: true });
              }
              return id;
            },
          });
          win.dispatchEvent(moveEvent, true);
          surface.dispatchEvent(moveEvent);
          expect(nestedUpRan, `pid-nested-up-ran-${gestureKind}-${coalesced}`).toBe(true);
          expect(runtime.editor!.revision, `pid-nested-up-rev-${gestureKind}-${coalesced}`).toBe(0);
          expect(
            runtimeInput.placement.active,
            `pid-nested-up-inactive-${gestureKind}-${coalesced}`,
          ).toBe(false);
        }
      }
      {
        // Pressed (non-drag) contact: nested pointerup inside pointermove.pointerId must not tap.
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        let nestedUpRan = false;
        const moveEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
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
        Object.defineProperty(moveEvent, 'pointerId', {
          get() {
            if (!nestedUpRan) {
              nestedUpRan = true;
              dispatch('pointerup', p0.x, p0.y, id, { capture: true });
            }
            return id;
          },
        });
        win.dispatchEvent(moveEvent, true);
        surface.dispatchEvent(moveEvent);
        expect(nestedUpRan, 'pid-pressed-nested-up-ran').toBe(true);
        expect(controller.selection, 'pid-pressed-nested-up-no-tap').toEqual(['n2']);
        controller.clearSelection('programmatic');
      }
      {
        // Throwing pointerId on pointermove during a shown swap must fail closed.
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'pid-move-throw-frame').toBe(16);
        const badMove = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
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
        Object.defineProperty(badMove, 'pointerId', {
          get() {
            throw new Error('move pointerId failure');
          },
        });
        expect(() => win.dispatchEvent(badMove, true), 'pid-move-throw-raises').toThrow(
          'move pointerId failure',
        );
        expect(runtimeInput.placement.active, 'pid-move-throw-interrupted').toBe(false);
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, 'pid-move-throw-rev').toBe(0);
      }
      {
        // Replacing an armed gesture inside pointermove.pointerId must not drop the move for g2.
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), 'armed-move-replace-g1-frame').toBe(16);
        let replacedArmed = false;
        const p2 = pt('n2');
        const moveEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(moveEvent, 'pointerId', {
          get() {
            if (!replacedArmed) {
              replacedArmed = true;
              expect(runtime.editor!.cancel()).toBe(true);
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            }
            return id;
          },
        });
        win.dispatchEvent(moveEvent, true);
        surface.dispatchEvent(moveEvent);
        expect(replacedArmed, 'armed-move-replace-ran').toBe(true);
        expect(showFrame(), 'armed-move-replace-g2-preview').toBe(16);
        expect(runtime.editor!.cancel(), 'armed-move-replace-cancel').toBe(true);
      }

      // Transferring focus to an external control (with focusin) inside the first
      // getBoundingClientRect() of pointerdown on an unfocused surface must cancel the press
      // without stealing focus back to the surface.
      for (const mode of ['direct', 'armed'] as const) {
        const id = shiftId++;
        const externalButton = new MiniElement();
        externalButton.ownerDocument = doc;
        doc.activeElement = null;
        if (mode === 'armed') {
          expect(runtime.editor!.begin('n0'), `unfocused-rect-begin-${mode}`).toEqual({ ok: true });
        }
        const pressX = mode === 'armed' ? insideN1 : p0.x;
        const pressY = mode === 'armed' ? p1.y : p0.y;
        let focusedExternal = false;
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          focusedExternal = true;
          doc.activeElement = externalButton;
          doc.dispatchEvent(new Event('focusin'), true);
          return origRect();
        };
        dispatch('pointerdown', pressX, pressY, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(focusedExternal, `unfocused-rect-focusin-ran-${mode}`).toBe(true);
        expect(doc.activeElement, `unfocused-rect-focusin-kept-${mode}`).toBe(externalButton);
        expect(surface.captured.has(id), `unfocused-rect-focusin-no-capture-${mode}`).toBe(false);
        expect(runtimeInput.placement.active, `unfocused-rect-focusin-inactive-${mode}`).toBe(
          false,
        );
        doc.activeElement = surface;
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

      // Replacing a gesture inside pointercancel's event.pointerId (throwing or not) or inside a
      // later capture listener on idle pointercancel must leave the new contact alive.
      for (const variant of ['replaceNoThrow', 'replaceThrow', 'lateCapture'] as const) {
        const id1 = shiftId++;
        const id2 = shiftId++;
        if (variant !== 'lateCapture') {
          dispatch('pointerdown', p0.x, p0.y, id1, { capture: true });
        }
        let replaced = false;
        const cancelEv = Object.assign(new Event('pointercancel', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
          composedPath: () => [doc.hitTarget, surface],
        });
        if (variant === 'lateCapture') {
          Object.assign(cancelEv, { pointerId: id2 });
          const lateStart = () => {
            win.removeEventListener('pointercancel', lateStart);
            replaced = true;
            dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
          };
          win.addEventListener('pointercancel', lateStart, { capture: true });
          win.dispatchEvent(cancelEv, true);
          win.removeEventListener('pointercancel', lateStart);
        } else {
          let reads = 0;
          Object.defineProperty(cancelEv, 'pointerId', {
            get() {
              reads++;
              if (reads === 1) {
                replaced = true;
                expect(runtime.editor!.cancel()).toBe(true);
                dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
                if (variant === 'replaceThrow') {
                  throw new Error('cancel pointerId throw');
                }
              }
              return id2;
            },
          });
          if (variant === 'replaceThrow') {
            expect(() => win.dispatchEvent(cancelEv, true)).toThrow('cancel pointerId throw');
          } else {
            win.dispatchEvent(cancelEv, true);
          }
        }
        surface.dispatchEvent(cancelEv);
        expect(replaced, `cancel-replace-ran-${variant}`).toBe(true);
        expect(runtimeInput.placement.active, `cancel-replace-alive-${variant}`).toBe(true);
        expect(surface.captured.has(id2), `cancel-replace-captured-${variant}`).toBe(true);
        expect(runtime.editor!.cancel(), `cancel-replace-cleanup-${variant}`).toBe(true);
      }

      // A later window-capture listener on an unmatched or idle pointerup creating a new contact
      // must not let the earlier pointerup end, tap, or commit a free move on that new contact.
      for (const variant of ['fromIdle', 'fromMismatchedActive'] as const) {
        const id1 = shiftId++;
        const id2 = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        if (variant === 'fromMismatchedActive') {
          dispatch('pointerdown', p0.x, p0.y, id1, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id1, { capture: true });
          expect(showFrame(), `late-up-frame-${variant}`).toBe(16);
        }
        const freeSlot = camera.project(1.5, 3.5, 0, { x: 0, y: 0 });
        let startedLate = false;
        const lateStart = () => {
          win.removeEventListener('pointerup', lateStart);
          startedLate = true;
          if (variant === 'fromMismatchedActive') {
            expect(runtime.editor!.cancel()).toBe(true);
          }
          dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
        };
        win.addEventListener('pointerup', lateStart, { capture: true });
        dispatch('pointerup', freeSlot.x, freeSlot.y, id2, { capture: true });
        win.removeEventListener('pointerup', lateStart);
        expect(startedLate, `late-up-ran-${variant}`).toBe(true);
        expect(runtimeInput.placement.active, `late-up-g2-alive-${variant}`).toBe(true);
        expect(surface.captured.has(id2), `late-up-g2-captured-${variant}`).toBe(true);
        expect(showFrame(), `late-up-no-free-preview-${variant}`).toBe(0);
        runtimeInput.placement.flush();
        expect(runtime.editor!.revision, `late-up-rev-${variant}`).toBe(0);
        expect(controller.selection, `late-up-sel-${variant}`).toEqual(['n2']);
        expect(runtime.editor!.cancel(), `late-up-cleanup-${variant}`).toBe(true);
        controller.clearSelection('programmatic');
      }

      // Throwing inside surface up()'s getBoundingClientRect() after window-capture pointerup
      // must still release capture, remove the contact, and cancel the active gesture.
      {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'surface-up-throw-frame').toBe(16);
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        win.dispatchEvent(upEv, true);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          throw new Error('surface up rect failure');
        };
        expect(() => surface.dispatchEvent(upEv), 'surface-up-throw-raises').toThrow(
          'surface up rect failure',
        );
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(runtimeInput.placement.active, 'surface-up-throw-inactive').toBe(false);
        expect(surface.captured.has(id), 'surface-up-throw-released').toBe(false);
        expect(runtime.editor!.begin('n2'), 'surface-up-throw-begin-unblocked').toEqual({
          ok: true,
        });
        expect(runtime.editor!.cancel(), 'surface-up-throw-cleanup').toBe(true);
      }

      // Capture-move cleanup & fail-closed regressions:
      // (a) Cancelling an armed gesture inside captureMoveRect() without replacement still settles
      //     hover onto n2 when pointermove reaches surface.
      {
        const id = shiftId++;
        const p2 = pt('n2');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), 'armed-cancel-hover-frame').toBe(16);
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.cancel()).toBe(true);
          return origRect();
        };
        dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(controller.hoveredId, 'armed-cancel-hover-settled').toBe('n2');
      }
      // (b) Throwing inside captureMoveRect() after replacing g1 with a new pressed contact g2
      //     must not wipe g2's tap press.
      {
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'move-throw-new-press-frame').toBe(16);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(runtime.editor!.cancel()).toBe(true);
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          throw new Error('move rect after replace');
        };
        const moveEv = Object.assign(new Event('pointermove', { cancelable: true }), {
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
        expect(() => win.dispatchEvent(moveEv, true)).toThrow('move rect after replace');
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        surface.dispatchEvent(moveEv);
        expect(runtimeInput.trackingPress, 'move-throw-new-press-kept').toBe(true);
        dispatch('pointerup', p0.x, p0.y, id, { capture: true });
        expect(controller.selection, 'move-throw-new-press-selects').toEqual(['n0']);
        controller.clearSelection('programmatic');
      }
      // (c) Nested complete pointermove back to n1 inside pointerId of a move to n2 must keep
      //     the newer n1 destination instead of overwriting contact.lastMove with the older n2 move.
      {
        const id = shiftId++;
        const p2 = pt('n2');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'nested-newer-move-frame1').toBe(16);
        let nestedMoved = false;
        const outerMove = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 1,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(outerMove, 'pointerId', {
          get() {
            if (!nestedMoved) {
              nestedMoved = true;
              dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            }
            return id;
          },
        });
        win.dispatchEvent(outerMove, true);
        surface.dispatchEvent(outerMove);
        expect(nestedMoved, 'nested-newer-move-ran').toBe(true);
        expect(showFrame(), 'nested-newer-move-frame2').toBe(16);
        expect(previews.at(-1)?.swap?.[1]?.nodeId, 'nested-newer-move-keeps-n1').toBe('n1');
        expect(runtime.editor!.cancel(), 'nested-newer-move-cancel').toBe(true);
      }
      // (d) Throwing pointermove dispatched during releasePointerCapture (ending contact) must
      //     keep ending.pendingMove set so up() withholds a false tap for both mouse and pen.
      for (const pointerType of ['mouse', 'pen'] as const) {
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType });
        const origRelease = surface.releasePointerCapture.bind(surface);
        let firedDuringRelease = false;
        surface.releasePointerCapture = (pid: number) => {
          Reflect.deleteProperty(surface, 'releasePointerCapture');
          origRelease(pid);
          firedDuringRelease = true;
          const badMove = Object.assign(new Event('pointermove', { cancelable: true }), {
            pointerType,
            isPrimary: true,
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
          Object.defineProperty(badMove, 'pointerId', {
            get() {
              throw new Error('ending move throw');
            },
          });
          try {
            win.dispatchEvent(badMove, true);
          } catch {
            // Standard DOM dispatchEvent isolates listener exceptions from releasePointerCapture.
          }
        };
        dispatch('pointerup', p0.x, p0.y, id, { capture: true, pointerType });
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        expect(firedDuringRelease, `ending-move-throw-ran-${pointerType}`).toBe(true);
        expect(controller.selection, `ending-move-throw-no-tap-${pointerType}`).toEqual(['n2']);
        controller.clearSelection('programmatic');
      }
      // (e) Armed gesture with unshown swap (!tracksMove): throwing pointermove whose pointerId
      //     presents the swap frame before throwing must still fail closed and interrupt.
      {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        const badMove = Object.assign(new Event('pointermove', { cancelable: true }), {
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
        Object.defineProperty(badMove, 'pointerId', {
          get() {
            expect(showFrame(), 'armed-unshown-throw-frame').toBe(16);
            throw new Error('armed unshown move throw');
          },
        });
        expect(() => win.dispatchEvent(badMove, true)).toThrow('armed unshown move throw');
        expect(runtimeInput.placement.active, 'armed-unshown-throw-interrupted').toBe(false);
        dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, 'armed-unshown-throw-rev').toBe(0);
      }
      // (f) Mutating c1.pendingMove via nested move and replacing c1 with c2 inside pointerId
      //     must reset reservedPending so c2 is neither poisoned nor falsely cancelled.
      {
        const id1 = shiftId++;
        const id2 = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id1, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id1, { capture: true });
        expect(showFrame(), 'rollback-reserved-frame').toBe(16);
        let replaced = false;
        const moveEv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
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
        Object.defineProperty(moveEv, 'pointerId', {
          get() {
            if (!replaced) {
              replaced = true;
              dispatch('pointermove', insideN1, p1.y, id1, { capture: true });
              expect(runtime.editor!.cancel()).toBe(true);
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              dispatch('pointerdown', insideN1, p1.y, id2, { capture: true });
            }
            return id2;
          },
        });
        win.dispatchEvent(moveEv, true);
        surface.dispatchEvent(moveEv);
        expect(replaced, 'rollback-reserved-ran').toBe(true);
        expect(runtimeInput.placement.active, 'rollback-reserved-c2-alive').toBe(true);
        expect(surface.captured.has(id2), 'rollback-reserved-c2-captured').toBe(true);
        expect(runtime.editor!.cancel(), 'rollback-reserved-cleanup').toBe(true);
      }
      // (g) Throwing pointerId on a nested pointercancel/pointermove/pointerup/pointerleave
      //     during probingDown must fail closed and reject the in-flight press.
      for (const nestedType of [
        'pointermove',
        'pointerup',
        'pointercancel',
        'pointerleave',
      ] as const) {
        const id = shiftId++;
        let threwNested = false;
        const origRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          const nested = Object.assign(new Event(nestedType, { cancelable: true }), {
            pointerType: 'mouse',
            isPrimary: true,
            clientX: p0.x,
            clientY: p0.y,
            composedPath: () => [doc.hitTarget, surface],
          });
          Object.defineProperty(nested, 'pointerId', {
            get() {
              threwNested = true;
              throw new Error('nested probe throw');
            },
          });
          try {
            if (nestedType === 'pointerleave') {
              surface.dispatchEvent(nested);
            } else {
              win.dispatchEvent(nested, true);
            }
          } catch {
            // Listener error isolated by DOM dispatchEvent.
          }
          return origRect();
        };
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(threwNested, `probe-throw-ran-${nestedType}`).toBe(true);
        expect(runtimeInput.placement.active, `probe-throw-inactive-${nestedType}`).toBe(false);
        expect(surface.captured.has(id), `probe-throw-no-capture-${nestedType}`).toBe(false);
      }
      // (h) Departing pointermove whose pointerType getter throws on first or second read (or
      //     whose pointerId getter throws on a repeat read) must read each once and fail closed.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const variant of [
          'pointerTypeFirst',
          'pointerTypeSecond',
          'pointerIdSecond',
        ] as const) {
          const prop = variant === 'pointerIdSecond' ? 'pointerId' : 'pointerType';
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          expect(showFrame(), `capture-move-reread-frame-${gestureKind}-${variant}`).toBe(16);
          let reads = 0;
          const moveEv = Object.assign(new Event('pointermove', { cancelable: true }), {
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: aisleRight,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
            ...(prop === 'pointerType' ? { pointerId: id } : { pointerType: 'mouse' }),
          });
          Object.defineProperty(moveEv, prop, {
            get() {
              reads++;
              if (
                (variant === 'pointerTypeFirst' && reads === 1) ||
                (variant !== 'pointerTypeFirst' && reads === 2)
              ) {
                throw new Error(`move ${prop} read ${reads}`);
              }
              return prop === 'pointerType' ? 'mouse' : id;
            },
          });
          if (variant === 'pointerTypeFirst') {
            expect(() => win.dispatchEvent(moveEv, true)).toThrow(`move ${prop} read 1`);
          } else {
            win.dispatchEvent(moveEv, true);
            expect(reads, `capture-move-single-read-${gestureKind}-${variant}`).toBe(1);
          }
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          expect(
            runtime.editor!.revision,
            `capture-move-reread-rev-${gestureKind}-${variant}`,
          ).toBe(0);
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

      // (c) Overriding surface.getRootNode() after mount must not run before the first
      //     getBoundingClientRect() or shift an aisle press onto a node.
      for (const gestureKind of ['drag', 'choice'] as const) {
        const beforeU = camera.centerU;
        const beforeV = camera.centerV;
        const id = shiftId++;
        if (gestureKind === 'choice') {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        }
        const origRootNode = surface.getRootNode.bind(surface);
        const origRect = surface.getBoundingClientRect.bind(surface);
        const targetPt = gestureKind === 'drag' ? p0 : { x: insideN1, y: p1.y };
        const dx = aisleRight - targetPt.x;
        let sawRectBeforeRoot = false;
        let rectCalled = false;
        surface.getBoundingClientRect = () => {
          rectCalled = true;
          return origRect();
        };
        surface.getRootNode = () => {
          Reflect.deleteProperty(surface, 'getRootNode');
          sawRectBeforeRoot = rectCalled;
          surface.getBoundingClientRect = () =>
            ({
              left: dx,
              top: 0,
              right: 600 + dx,
              bottom: 600,
              width: 600,
              height: 600,
            }) as DOMRect;
          return origRootNode();
        };
        dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getRootNode');
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        if (gestureKind === 'drag') {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        }
        expect(sawRectBeforeRoot, `getRootNode-after-rect-${gestureKind}`).toBe(true);
        expect(showFrame(), `getRootNode-shift-markers-${gestureKind}`).toBe(0);
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        expect(runtime.editor!.revision, `getRootNode-shift-rev-${gestureKind}`).toBe(0);
        camera.panBy(
          (camera.centerU - beforeU) * camera.zoom,
          (camera.centerV - beforeV) * camera.zoom,
        );
      }

      // Cancel hardening:
      // (a) Nested pointerup dispatched inside captureCancel's first event.pointerId read must
      //     fail closed for drag, choice, and non-action taps across both cancel event types.
      for (const cancelType of ['pointercancel', 'lostpointercapture'] as const) {
        for (const gestureKind of ['drag', 'choice', 'penTap'] as const) {
          const id = shiftId++;
          controller.select('n2', 'replace', 'programmatic');
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `cancel-pid-up-frame-${cancelType}-${gestureKind}`).toBe(16);
          } else if (gestureKind === 'choice') {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `cancel-pid-up-frame-${cancelType}-${gestureKind}`).toBe(16);
          } else {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType: 'pen' });
          }
          surface.captured.delete(id);
          let nestedUpRan = false;
          const cancelEv = Object.assign(new Event(cancelType, { cancelable: true }), {
            pointerType: gestureKind === 'penTap' ? 'pen' : 'mouse',
            isPrimary: true,
            clientX: gestureKind === 'penTap' ? p0.x : insideN1,
            clientY: p1.y,
            composedPath: () => [doc.hitTarget, surface],
          });
          Object.defineProperty(cancelEv, 'pointerId', {
            get() {
              if (!nestedUpRan) {
                nestedUpRan = true;
                dispatch('pointerup', gestureKind === 'penTap' ? p0.x : insideN1, p1.y, id, {
                  capture: true,
                  pointerType: gestureKind === 'penTap' ? 'pen' : 'mouse',
                });
              }
              return id;
            },
          });
          win.dispatchEvent(cancelEv, true);
          surface.dispatchEvent(cancelEv);
          expect(nestedUpRan, `cancel-pid-up-ran-${cancelType}-${gestureKind}`).toBe(true);
          expect(runtime.editor!.revision, `cancel-pid-up-rev-${cancelType}-${gestureKind}`).toBe(
            0,
          );
          expect(
            runtimeInput.placement.active,
            `cancel-pid-up-inactive-${cancelType}-${gestureKind}`,
          ).toBe(false);
          expect(controller.selection, `cancel-pid-up-sel-${cancelType}-${gestureKind}`).toEqual([
            'n2',
          ]);
          controller.clearSelection('programmatic');
        }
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

      // Event-cutoff ownership & zero-allocation regressions:
      // (a) Idle pointerup / pointercancel / pointermove throwing on first pointerId read before
      //     a later window-capture listener creates a new contact must not affect the new contact.
      for (const evType of ['pointerup', 'pointercancel', 'pointermove'] as const) {
        const id2 = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        const freeSlot = camera.project(1.5, 3.5, 0, { x: 0, y: 0 });
        let reads = 0;
        const staleEv = Object.assign(new Event(evType, { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: evType === 'pointermove' ? aisleRight : freeSlot.x,
          clientY: evType === 'pointermove' ? p1.y : freeSlot.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(staleEv, 'pointerId', {
          get() {
            reads++;
            if (reads === 1) {
              throw new Error(`idle ${evType} throw`);
            }
            return id2;
          },
        });
        expect(() => win.dispatchEvent(staleEv, true), `idle-throw-raises-${evType}`).toThrow(
          `idle ${evType} throw`,
        );
        // Simulate standard DOM isolating listener exception and running a later capture listener.
        dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
        surface.dispatchEvent(staleEv);
        expect(runtimeInput.placement.active, `idle-throw-c2-alive-${evType}`).toBe(true);
        expect(surface.captured.has(id2), `idle-throw-c2-captured-${evType}`).toBe(true);
        expect(showFrame(), `idle-throw-c2-no-preview-${evType}`).toBe(0);
        runtimeInput.placement.flush();
        expect(runtime.editor!.revision, `idle-throw-c2-rev-${evType}`).toBe(0);
        expect(controller.selection, `idle-throw-c2-sel-${evType}`).toEqual(['n2']);
        expect(runtime.editor!.cancel(), `idle-throw-c2-cleanup-${evType}`).toBe(true);
        controller.clearSelection('programmatic');
      }

      // (b) Non-throwing idle or unmatched pointermove followed by a later capture listener that
      //     creates a new drag or choice contact must not hijack or cancel the new contact.
      for (const variant of ['fromIdleDrag', 'fromIdleChoice', 'fromUnmatchedDrag'] as const) {
        const id1 = shiftId++;
        const id2 = shiftId++;
        const p2 = pt('n2');
        if (variant === 'fromUnmatchedDrag') {
          dispatch('pointerdown', p0.x, p0.y, id1, { capture: true });
          dispatch('pointermove', insideN1, p1.y, id1, { capture: true });
          expect(showFrame(), 'late-move-unmatched-frame').toBe(16);
        }
        let createdLate = false;
        const lateStart = () => {
          win.removeEventListener('pointermove', lateStart);
          createdLate = true;
          if (variant === 'fromUnmatchedDrag') {
            expect(runtime.editor!.cancel()).toBe(true);
          }
          if (variant === 'fromIdleChoice') {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id2, { capture: true });
          } else {
            dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
            dispatch('pointermove', p2.x, p2.y, id2, { capture: true });
          }
        };
        win.addEventListener('pointermove', lateStart, { capture: true });
        dispatch('pointermove', variant === 'fromIdleChoice' ? aisleRight : insideN1, p1.y, id2, {
          capture: true,
          buttons: 0,
        });
        win.removeEventListener('pointermove', lateStart);
        expect(createdLate, `late-move-ran-${variant}`).toBe(true);
        expect(runtimeInput.placement.active, `late-move-alive-${variant}`).toBe(true);
        expect(showFrame(), `late-move-frame-${variant}`).toBe(16);
        expect(previews.at(-1)?.swap?.[1]?.nodeId, `late-move-keeps-target-${variant}`).toBe(
          variant === 'fromIdleChoice' ? 'n1' : 'n2',
        );
        expect(runtime.editor!.cancel(), `late-move-cleanup-${variant}`).toBe(true);
      }

      // (c) Surface up() must interrupt an active gesture if post-end() shiftKey or
      //     defaultPrevented throws (without cancelling a replacement gesture).
      for (const variant of [
        'shiftKeyThrow',
        'defaultPreventedThrow',
        'shiftKeyReplace',
      ] as const) {
        const id = shiftId++;
        const id2 = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), `up-post-guard-frame-${variant}`).toBe(16);
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        let propRan = false;
        if (variant === 'defaultPreventedThrow') {
          Object.assign(upEv, { shiftKey: false });
          win.dispatchEvent(upEv, true);
          Object.defineProperty(upEv, 'defaultPrevented', {
            get() {
              if (!surface.captured.has(id)) {
                propRan = true;
                throw new Error('up defaultPrevented throw');
              }
              return false;
            },
          });
        } else {
          Object.defineProperty(upEv, 'shiftKey', {
            get() {
              propRan = true;
              if (variant === 'shiftKeyThrow') {
                throw new Error('up shiftKey throw');
              }
              expect(runtime.editor!.cancel()).toBe(true);
              dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
              return true;
            },
          });
          win.dispatchEvent(upEv, true);
        }
        if (variant === 'shiftKeyReplace') {
          surface.dispatchEvent(upEv);
          expect(propRan, 'up-shiftKey-replace-ran').toBe(true);
          expect(runtimeInput.placement.active, 'up-shiftKey-replace-g2-alive').toBe(true);
          expect(surface.captured.has(id2), 'up-shiftKey-replace-g2-captured').toBe(true);
          expect(runtime.editor!.cancel(), 'up-shiftKey-replace-cleanup').toBe(true);
        } else {
          const msg =
            variant === 'shiftKeyThrow' ? 'up shiftKey throw' : 'up defaultPrevented throw';
          expect(() => surface.dispatchEvent(upEv), `up-post-throws-${variant}`).toThrow(msg);
          expect(propRan, `up-post-ran-${variant}`).toBe(true);
          expect(runtimeInput.placement.active, `up-post-inactive-${variant}`).toBe(false);
          expect(surface.captured.has(id), `up-post-released-${variant}`).toBe(false);
          expect(runtime.editor!.begin('n2'), `up-post-unblocked-${variant}`).toEqual({
            ok: true,
          });
          expect(runtime.editor!.cancel(), `up-post-cleanup-${variant}`).toBe(true);
        }
      }

      // (d) Nested pointerup / pointercancel / lostpointercapture / pointermove for a pre-existing
      //     non-action contact during a second pointerdown's probingDown must not orphan the
      //     contact or leak pointer capture.
      for (const nestedType of [
        'pointerup',
        'pointercancel',
        'lostpointercapture',
        'pointermove',
      ] as const) {
        const id1 = shiftId++;
        const id2 = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        dispatch('pointerdown', p0.x, p0.y, id1, { capture: true, pointerType: 'pen' });
        expect(surface.captured.has(id1), `probing-preexisting-captured-${nestedType}`).toBe(true);
        const origActive = Object.getOwnPropertyDescriptor(doc, 'activeElement');
        let nestedFired = false;
        Object.defineProperty(doc, 'activeElement', {
          configurable: true,
          get() {
            if (!nestedFired) {
              nestedFired = true;
              if (nestedType === 'lostpointercapture') {
                surface.captured.delete(id1);
              }
              dispatch(nestedType, nestedType === 'pointermove' ? aisleRight : p0.x, p0.y, id1, {
                capture: true,
                pointerType: 'pen',
              });
            }
            return surface;
          },
        });
        dispatch('pointerdown', insideN1, p1.y, id2, { capture: true, pointerType: 'pen' });
        if (origActive) {
          Object.defineProperty(doc, 'activeElement', origActive);
        } else {
          doc.activeElement = surface;
        }
        expect(nestedFired, `probing-preexisting-ran-${nestedType}`).toBe(true);
        if (nestedType === 'pointermove') {
          // Move must have tracked travel across aisleRight and invalidated tap press.
          dispatch('pointerup', p0.x, p0.y, id1, { capture: true, pointerType: 'pen' });
          expect(controller.selection, 'probing-preexisting-move-cancelled-tap').toEqual(['n2']);
        }
        expect(surface.captured.has(id1), `probing-preexisting-released-${nestedType}`).toBe(false);
        expect(runtime.editor!.begin('n2'), `probing-preexisting-unblocked-${nestedType}`).toEqual({
          ok: true,
        });
        expect(runtime.editor!.cancel(), `probing-preexisting-cleanup-${nestedType}`).toBe(true);
        controller.clearSelection('programmatic');
      }

      // (e) Armed pointermove before first shown frame (!tracksMove) must not let an outer stale
      //     move overwrite a newer nested armed move or resurrect a preview after pointerleave.
      for (const nestedKind of ['innerMove', 'pointerleave'] as const) {
        const id = shiftId++;
        const p2 = pt('n2');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let nestedRan = false;
        const outerMove = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(outerMove, 'pointerId', {
          get() {
            if (!nestedRan) {
              nestedRan = true;
              if (nestedKind === 'innerMove') {
                dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              } else {
                const leaveEv = Object.assign(new Event('pointerleave', { cancelable: true }), {
                  pointerId: id,
                  pointerType: 'mouse',
                  isPrimary: true,
                  clientX: aisleRight,
                  clientY: p1.y,
                });
                surface.dispatchEvent(leaveEv);
              }
            }
            return id;
          },
        });
        win.dispatchEvent(outerMove, true);
        surface.dispatchEvent(outerMove);
        expect(nestedRan, `armed-unshown-superseded-ran-${nestedKind}`).toBe(true);
        if (nestedKind === 'innerMove') {
          expect(showFrame(), 'armed-unshown-superseded-frame').toBe(16);
          expect(controller.hoveredId, 'armed-unshown-superseded-hover').toBe('n1');
          expect(previews.at(-1)?.swap?.[1]?.nodeId, 'armed-unshown-superseded-preview').toBe('n1');
        } else {
          expect(showFrame(), 'armed-unshown-leave-source-only').toBe(4);
          expect(controller.hoveredId, 'armed-unshown-leave-hover').toBeNull();
          expect(previews.at(-1)?.reason, 'armed-unshown-leave-outside').toBe('outside');
          expect(previews.at(-1)?.swap ?? null, 'armed-unshown-leave-no-swap').toBeNull();
        }
        expect(runtime.editor!.cancel(), `armed-unshown-superseded-cleanup-${nestedKind}`).toBe(
          true,
        );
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
            for (let i = 0; i < 20; i++) {
              const idleUp = Object.assign(new Event('pointerup', { cancelable: true }), {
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
              idleUps.push(idleUp);
              win.dispatchEvent(idleUp, true);
              win.dispatchEvent(idleUp, false);
            }
            expect(weakMapTotal, 'idle-pointerup-zero-weakmap-writes').toBe(0);
            // Subsequent pointerdown after bubble-completed off-surface pointerups must not incur
            // deferred eventCutoff WeakMap writes for those finished events.
            dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
            expect(deferredIdleWrites, 'post-idle-down-zero-deferred-cutoff-writes').toBe(0);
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

      // (g) Lossless event-cutoff stack across 15, 16, and 32 nested moves inside a later capture
      //     listener on idle pointerup and idle pointermove.
      for (const nestedCount of [15, 16, 32] as const) {
        const id = shiftId++;
        controller.select('n2', 'replace', 'programmatic');
        const freeSlot = camera.project(1.5, 3.5, 0, { x: 0, y: 0 });
        let startedLate = false;
        const lateNestedUp = () => {
          win.removeEventListener('pointerup', lateNestedUp);
          startedLate = true;
          for (let i = 0; i < nestedCount; i++) {
            dispatch('pointermove', aisleRight, p1.y, id, { capture: true, buttons: 0 });
          }
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        };
        win.addEventListener('pointerup', lateNestedUp, { capture: true });
        dispatch('pointerup', freeSlot.x, freeSlot.y, id, { capture: true });
        win.removeEventListener('pointerup', lateNestedUp);
        expect(startedLate, `nested-cutoff-up-ran-${nestedCount}`).toBe(true);
        expect(surface.captured.has(id), `nested-cutoff-up-captured-${nestedCount}`).toBe(true);
        expect(showFrame(), `nested-cutoff-up-no-preview-${nestedCount}`).toBe(0);
        runtimeInput.placement.flush();
        expect(runtime.editor!.revision, `nested-cutoff-up-rev-${nestedCount}`).toBe(0);
        expect(runtime.editor!.cancel(), `nested-cutoff-up-cleanup-${nestedCount}`).toBe(true);
        controller.clearSelection('programmatic');
      }

      // (h) captureCancel must not read event.type before marking the tracked contact cancelling,
      //     and watchPendingCapture.verify must reuse capture pointerId and revoke admission on
      //     hasPointerCapture failure.
      {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true });
        expect(showFrame(), 'cancel-type-getter-frame').toBe(16);
        let typeGetterRan = false;
        const cancelEv = Object.assign(new Event('pointercancel', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: insideN1,
          clientY: p1.y,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(cancelEv, 'type', {
          get() {
            if (!typeGetterRan) {
              typeGetterRan = true;
              dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            }
            return 'pointercancel';
          },
        });
        const map = (
          win as unknown as {
            map: Map<string, Set<{ fn: (e: Event) => void; capture: boolean }>>;
          }
        ).map;
        for (const entry of [...(map.get('pointercancel') ?? [])]) {
          if (entry.capture) {
            entry.fn(cancelEv);
          }
        }
        expect(typeGetterRan, 'cancel-type-getter-not-read').toBe(false);
        expect(runtime.editor!.revision, 'cancel-type-getter-rev').toBe(0);
        expect(runtimeInput.placement.active, 'cancel-type-getter-inactive').toBe(false);
      }
      for (const mode of ['pidReread', 'hasCaptureThrow'] as const) {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        expect(showFrame(), `verify-pending-frame-${mode}`).toBe(16);
        dispatch('pointerdown', insideN1, p1.y, id, { capture: true, trusted: true });
        surface.captured.delete(id);
        let pidReads = 0;
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        if (mode === 'pidReread') {
          Object.defineProperty(upEv, 'pointerId', {
            get() {
              pidReads++;
              if (pidReads === 2) {
                throw new Error('verify pointerId reread');
              }
              return id;
            },
          });
          win.dispatchEvent(upEv, true);
          surface.dispatchEvent(upEv);
          expect(pidReads, 'verify-pending-single-pid-read').toBe(1);
        } else {
          Object.assign(upEv, { pointerId: id });
          surface.hasPointerCapture = () => {
            Reflect.deleteProperty(surface, 'hasPointerCapture');
            throw new Error('hasPointerCapture failure');
          };
          expect(() => win.dispatchEvent(upEv, true), 'verify-pending-hasCapture-throws').toThrow(
            'hasPointerCapture failure',
          );
          Reflect.deleteProperty(surface, 'hasPointerCapture');
          expect(
            runtimeInput.placement.active,
            'verify-pending-hasCapture-inactive-before-surface',
          ).toBe(false);
          surface.dispatchEvent(upEv);
        }
        expect(runtime.editor!.revision, `verify-pending-no-swap-${mode}`).toBe(0);
        expect(runtimeInput.placement.active, `verify-pending-inactive-${mode}`).toBe(false);
      }

      // (i) Live non-action contacts and armed idle pointerup preserve capture pointerId and
      //     hoverRevision/hoverSample so up() neither orphans on reread nor clobbers newer hover.
      {
        const id = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType: 'pen' });
        let pidReads = 0;
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerType: 'pen',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p0.x,
          clientY: p0.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(upEv, 'pointerId', {
          get() {
            pidReads++;
            if (pidReads === 2) {
              throw new Error('non-action up pointerId reread');
            }
            return id;
          },
        });
        const lateSetHover = () => {
          win.removeEventListener('pointerup', lateSetHover);
          controller.setHover('n2', 'programmatic');
        };
        win.addEventListener('pointerup', lateSetHover, { capture: true });
        win.dispatchEvent(upEv, true);
        win.removeEventListener('pointerup', lateSetHover);
        surface.dispatchEvent(upEv);
        expect(pidReads, 'non-action-up-single-pid-read').toBe(1);
        expect(surface.captured.has(id), 'non-action-up-released').toBe(false);
        expect(controller.hoveredId, 'non-action-up-preserves-setHover').toBe('n2');
        controller.clearSelection('programmatic');
      }
      {
        const id = shiftId++;
        const p2 = pt('n2');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        const lateMove = () => {
          win.removeEventListener('pointerup', lateMove);
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        };
        win.addEventListener('pointerup', lateMove, { capture: true });
        dispatch('pointerup', p2.x, p2.y, id, { capture: true, buttons: 0 });
        win.removeEventListener('pointerup', lateMove);
        expect(controller.hoveredId, 'armed-idle-up-keeps-newer-hover').toBe('n1');
        expect(previews.at(-1)?.swap?.[1]?.nodeId, 'armed-idle-up-keeps-newer-preview').toBe('n1');
        expect(runtime.editor!.cancel(), 'armed-idle-up-cleanup').toBe(true);
      }

      // (j) Armed supersession survives flushArmedMove() resetting armedLastSeq alongside
      //     keepHover, and re-entrant buttons getter dispatching pointerleave/pointermove does not
      //     resurrect a stale armed preview.
      {
        const id = shiftId++;
        const p2 = pt('n2');
        dispatch('pointerup', aisleRight, p1.y, id, { capture: true, buttons: 0 });
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let nestedRan = false;
        const m1 = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(m1, 'pointerId', {
          get() {
            if (!nestedRan) {
              nestedRan = true;
              const stopped = Object.assign(new Event('pointermove', { cancelable: true }), {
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
              win.dispatchEvent(stopped, true);
              const setHov = () => {
                win.removeEventListener('pointermove', setHov);
                controller.setHover('n0', 'programmatic');
              };
              win.addEventListener('pointermove', setHov, { capture: true });
              dispatch('pointermove', p2.x, p2.y, id, { capture: true, buttons: 0 });
              win.removeEventListener('pointermove', setHov);
            }
            return id;
          },
        });
        win.dispatchEvent(m1, true);
        surface.dispatchEvent(m1);
        expect(nestedRan, 'armed-seq-flush-ran').toBe(true);
        expect(previews.at(-1)?.swap?.[1]?.nodeId, 'armed-seq-keeps-n2').toBe('n2');
        expect(runtime.editor!.cancel(), 'armed-seq-cleanup').toBe(true);
      }
      {
        // A single stopped nested armed move (without changing motionSeq) still supersedes
        // the outer armed move via armedSeq so the outer move cannot show n0 <-> n1.
        const id = shiftId++;
        dispatch('pointerup', aisleRight, p1.y, id, { capture: true, buttons: 0 });
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let stoppedNested = false;
        const outerM = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(outerM, 'pointerId', {
          get() {
            if (!stoppedNested) {
              stoppedNested = true;
              const inner = Object.assign(new Event('pointermove', { cancelable: true }), {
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
              win.dispatchEvent(inner, true);
            }
            return id;
          },
        });
        win.dispatchEvent(outerM, true);
        surface.dispatchEvent(outerM);
        expect(stoppedNested, 'armed-seq-stopped-ran').toBe(true);
        expect(showFrame(), 'armed-seq-stopped-source-only').toBe(4);
        expect(runtime.editor!.cancel(), 'armed-seq-stopped-cleanup').toBe(true);
      }
      for (const nestedKind of ['pointerleave', 'pointermove'] as const) {
        const id = shiftId++;
        const p2 = pt('n2');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let buttonsRan = false;
        const outerEv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(outerEv, 'buttons', {
          get() {
            if (!buttonsRan) {
              buttonsRan = true;
              if (nestedKind === 'pointerleave') {
                const leaveEv = Object.assign(new Event('pointerleave', { cancelable: true }), {
                  pointerId: id,
                  pointerType: 'mouse',
                  isPrimary: true,
                  clientX: aisleRight,
                  clientY: p1.y,
                });
                surface.dispatchEvent(leaveEv);
              } else {
                dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              }
            }
            return 0;
          },
        });
        win.dispatchEvent(outerEv, true);
        surface.dispatchEvent(outerEv);
        expect(buttonsRan, `buttons-reenter-ran-${nestedKind}`).toBe(true);
        if (nestedKind === 'pointerleave') {
          expect(showFrame(), 'buttons-reenter-leave-source-only').toBe(4);
          expect(controller.hoveredId, 'buttons-reenter-leave-hover').toBeNull();
          expect(previews.at(-1)?.swap ?? null, 'buttons-reenter-leave-no-swap').toBeNull();
        } else {
          expect(showFrame(), 'buttons-reenter-move-frame').toBe(16);
          expect(controller.hoveredId, 'buttons-reenter-move-hover').toBe('n1');
          expect(previews.at(-1)?.swap?.[1]?.nodeId, 'buttons-reenter-move-preview').toBe('n1');
        }
        expect(runtime.editor!.cancel(), `buttons-reenter-cleanup-${nestedKind}`).toBe(true);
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

      // (l) Cutoff settlement runs only after capture admission/cancellation/move locks so
      //     event.target and document.contains cannot admit an unshown or cancelled swap,
      //     pan moves perform zero Array.splice and zero document.contains calls, and
      //     detached surface children keep their cutoff.
      {
        const winAny = win as unknown as Record<string, unknown>;
        const docAny = doc as unknown as Record<string, unknown>;
        const surfaceAny = surface as unknown as Record<string, unknown>;
        let docContainsCalls = 0;
        let onContains: (() => void) | undefined;
        winAny.Node = MiniElement;
        surfaceAny.contains = (node: unknown) => {
          onContains?.();
          return node === surface || node === canvas || node === childCover;
        };
        docAny.contains = (node: unknown) => {
          docContainsCalls++;
          onContains?.();
          return node === surface || node === canvas || node === childCover;
        };
        try {
          // 1. Unshown drag/choice: showFrame() inside pointerup.target or contains()
          //    must not commit an unshown swap.
          for (const kind of ['drag', 'choice'] as const) {
            for (const hook of ['target', 'contains'] as const) {
              const id = shiftId++;
              if (kind === 'drag') {
                dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
                dispatch('pointermove', insideN1, p1.y, id, { capture: true });
              } else {
                expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
                dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
                dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
              }
              let ran = false;
              const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
                pointerId: id,
                pointerType: 'mouse',
                isPrimary: true,
                button: 0,
                buttons: 0,
                clientX: insideN1,
                clientY: p1.y,
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                shiftKey: false,
                composedPath: () => [doc.hitTarget, surface],
              });
              if (hook === 'target') {
                Object.defineProperty(upEv, 'target', {
                  get() {
                    if (!ran) {
                      ran = true;
                      showFrame();
                    }
                    return canvas;
                  },
                });
              } else {
                Object.defineProperty(upEv, 'target', { value: canvas, configurable: true });
                onContains = () => {
                  if (!ran) {
                    ran = true;
                    showFrame();
                  }
                };
              }
              win.dispatchEvent(upEv, true);
              onContains = undefined;
              surface.dispatchEvent(upEv);
              expect(ran, `cutoff-lock-up-${kind}-${hook}-ran`).toBe(true);
              expect(runtime.editor!.revision, `cutoff-lock-up-${kind}-${hook}-rev`).toBe(0);
              expect(runtimeInput.placement.active, `cutoff-lock-up-${kind}-${hook}-idle`).toBe(
                false,
              );
            }
          }

          // 2. Shown drag: nested pointerup inside pointercancel.target, lostpointercapture.target,
          //    or departing pointermove.target must not commit a swap.
          for (const evType of ['pointercancel', 'lostpointercapture', 'pointermove'] as const) {
            const id = shiftId++;
            const p2 = pt('n2');
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
            expect(showFrame(), `cutoff-lock-${evType}-frame`).toBe(16);
            let ran = false;
            const ev = Object.assign(new Event(evType, { cancelable: true }), {
              pointerId: id,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons: 1,
              clientX: evType === 'pointermove' ? p2.x : insideN1,
              clientY: evType === 'pointermove' ? p2.y : p1.y,
              altKey: false,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
              composedPath: () => [doc.hitTarget, surface],
            });
            Object.defineProperty(ev, 'target', {
              get() {
                if (!ran) {
                  ran = true;
                  dispatch('pointerup', insideN1, p1.y, id, { capture: true });
                }
                return canvas;
              },
            });
            win.dispatchEvent(ev, true);
            surface.dispatchEvent(ev);
            if (runtimeInput.placement.active) {
              dispatch('pointerup', insideN1, p1.y, id, { capture: true });
            }
            expect(ran, `cutoff-lock-${evType}-ran`).toBe(true);
            expect(runtime.editor!.revision, `cutoff-lock-${evType}-rev`).toBe(0);
          }

          // 3. Hot-path pan with target === surface performs 0 Array.splice and 0 document.contains.
          {
            const id = shiftId++;
            const beforePanU = camera.centerU;
            const beforePanV = camera.centerV;
            dispatch('pointerdown', aisleRight, p1.y, id, { capture: true });
            docContainsCalls = 0;
            let spliceCalls = 0;
            const origSplice = Array.prototype.splice;
            Array.prototype.splice = function <T>(this: T[], ...args: unknown[]): T[] {
              spliceCalls++;
              return Reflect.apply(origSplice, this, args) as T[];
            } as typeof Array.prototype.splice;
            try {
              for (let i = 1; i <= 20; i++) {
                const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
                  pointerId: id,
                  pointerType: 'mouse',
                  isPrimary: true,
                  button: 0,
                  buttons: 1,
                  clientX: aisleRight + i,
                  clientY: p1.y,
                  altKey: false,
                  ctrlKey: false,
                  metaKey: false,
                  shiftKey: false,
                  composedPath: () => [surface],
                });
                Object.defineProperty(mv, 'target', { value: surface, configurable: true });
                win.dispatchEvent(mv, true);
                surface.dispatchEvent(mv);
              }
            } finally {
              Array.prototype.splice = origSplice;
            }
            expect(spliceCalls, 'pan-move-zero-splice').toBe(0);
            expect(docContainsCalls, 'pan-move-zero-doc-contains').toBe(0);
            dispatch('pointerup', aisleRight + 20, p1.y, id, { capture: true });
            camera.panBy(
              (camera.centerU - beforePanU) * camera.zoom,
              (camera.centerV - beforePanV) * camera.zoom,
            );
          }

          // 4. Detached child of surface keeps its cutoff when surface is in composedPath.
          {
            const id = shiftId++;
            const detachedChild = new MiniElement();
            detachedChild.ownerDocument = doc;
            const staleUp = Object.assign(new Event('pointerup', { cancelable: true }), {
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
              composedPath: () => [detachedChild, surface],
            });
            Object.defineProperty(staleUp, 'target', { value: detachedChild, configurable: true });
            const createLater = () => {
              win.removeEventListener('pointerup', createLater);
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            };
            win.addEventListener('pointerup', createLater, { capture: true });
            win.dispatchEvent(staleUp, true);
            win.removeEventListener('pointerup', createLater);
            surface.dispatchEvent(staleUp);
            expect(surface.captured.has(id), 'detached-child-cutoff-preserved').toBe(true);
            dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
          }
        } finally {
          delete winAny.Node;
          delete surfaceAny.contains;
          delete docAny.contains;
        }
      }

      // (m) Re-entrant programmatic setHover inside clientX/clientY/buttons preserves
      //     programmatic hover while updating the armed swap preview; nested keepHover=true
      //     armed move inside clientX/buttons and touch pointerdown inside buttons do not
      //     let a stale outer move clobber the newer target.
      for (const prop of ['clientX', 'clientY', 'buttons'] as const) {
        const id = shiftId++;
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let injected = false;
        const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        const value = prop === 'clientX' ? insideN1 : prop === 'clientY' ? p1.y : 0;
        let sawSurface = false;
        const markSurface = () => {
          sawSurface = true;
        };
        win.addEventListener('pointermove', markSurface, { capture: true });
        Object.defineProperty(mv, prop, {
          get() {
            if (sawSurface && !injected) {
              injected = true;
              controller.setHover('n2', 'programmatic');
            }
            return value;
          },
        });
        win.dispatchEvent(mv, true);
        win.removeEventListener('pointermove', markSurface);
        surface.dispatchEvent(mv);
        expect(injected, `setHover-in-${prop}-ran`).toBe(true);
        expect(controller.hoveredId, `setHover-in-${prop}-preserved`).toBe('n2');
        expect(showFrame(), `setHover-in-${prop}-preview-frame`).toBe(16);
        expect(previews.at(-1)?.swap?.[1]?.nodeId, `setHover-in-${prop}-preview-n1`).toBe('n1');
        expect(runtime.editor!.cancel(), `setHover-in-${prop}-cleanup`).toBe(true);
      }
      for (const prop of ['clientX', 'buttons'] as const) {
        const id = shiftId++;
        const p2 = pt('n2');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let injected = false;
        let sawCapture = false;
        const markCapture = () => {
          sawCapture = true;
        };
        win.addEventListener('pointermove', markCapture, { capture: true });
        const outerMv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        const value = prop === 'clientX' ? p2.x : 0;
        Object.defineProperty(outerMv, prop, {
          get() {
            if (sawCapture && !injected) {
              injected = true;
              const setHov = () => {
                win.removeEventListener('pointermove', setHov);
                controller.setHover('n0', 'programmatic');
              };
              win.addEventListener('pointermove', setHov, { capture: true });
              dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              win.removeEventListener('pointermove', setHov);
            }
            return value;
          },
        });
        win.dispatchEvent(outerMv, true);
        win.removeEventListener('pointermove', markCapture);
        surface.dispatchEvent(outerMv);
        expect(injected, `keepHover-nested-${prop}-ran`).toBe(true);
        expect(controller.hoveredId, `keepHover-nested-${prop}-hover`).toBe('n0');
        expect(previews.at(-1)?.swap?.[1]?.nodeId, `keepHover-nested-${prop}-keeps-n1`).toBe('n1');
        expect(runtime.editor!.cancel(), `keepHover-nested-${prop}-cleanup`).toBe(true);
      }
      {
        const id = shiftId++;
        const touchId = shiftId++;
        controller.setHover('n2', 'programmatic');
        let injected = false;
        const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(mv, 'buttons', {
          get() {
            if (!injected) {
              injected = true;
              dispatch('pointerdown', aisleRight, p1.y, touchId, {
                capture: true,
                pointerType: 'touch',
              });
            }
            return 0;
          },
        });
        win.dispatchEvent(mv, true);
        surface.dispatchEvent(mv);
        expect(injected, 'buttons-touch-down-ran').toBe(true);
        expect(controller.hoveredId, 'buttons-touch-down-keeps-hover').toBe('n2');
        dispatch('pointercancel', aisleRight, p1.y, touchId, {
          capture: true,
          pointerType: 'touch',
        });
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

      // (o) Stale idle pointerup/pointermove cannot overwrite a newly started armed gesture
      //     (with or without an intervening click), and capture pointerup preserves hover when
      //     pen contact or armed mode ends inside event.pointerId.
      for (const staleType of ['pointerup', 'pointermove'] as const) {
        for (const withClick of [false, true] as const) {
          const id = shiftId++;
          const p2 = pt('n2');
          const staleEv = Object.assign(new Event(staleType, { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: p2.x,
            clientY: p2.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          const startLater = () => {
            win.removeEventListener(staleType, startLater);
            if (withClick) {
              dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
              dispatch('pointerup', p0.x, p0.y, id, { capture: true });
            }
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          };
          win.addEventListener(staleType, startLater, { capture: true });
          win.dispatchEvent(staleEv, true);
          win.removeEventListener(staleType, startLater);
          surface.dispatchEvent(staleEv);
          expect(controller.hoveredId, `stale-idle-${staleType}-${withClick}-hover`).toBe('n1');
          expect(
            previews.at(-1)?.swap?.[1]?.nodeId,
            `stale-idle-${staleType}-${withClick}-preview`,
          ).toBe('n1');
          expect(runtime.editor!.cancel(), `stale-idle-${staleType}-${withClick}-cleanup`).toBe(
            true,
          );
          controller.clearSelection('programmatic');
        }
      }
      for (const variant of ['penCancelInPid', 'armedCancelInPid'] as const) {
        const id = shiftId++;
        if (variant === 'penCancelInPid') {
          dispatch('pointerdown', p0.x, p0.y, id, { capture: true, pointerType: 'pen' });
        } else {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        }
        let pidReads = 0;
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerType: variant === 'penCancelInPid' ? 'pen' : 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p0.x,
          clientY: p0.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(upEv, 'pointerId', {
          get() {
            pidReads++;
            if (pidReads === 1) {
              if (variant === 'penCancelInPid') {
                dispatch('pointercancel', p0.x, p0.y, id, { capture: true, pointerType: 'pen' });
              } else {
                expect(runtime.editor!.cancel()).toBe(true);
              }
              controller.setHover('n2', 'programmatic');
            }
            return id;
          },
        });
        win.dispatchEvent(upEv, true);
        surface.dispatchEvent(upEv);
        expect(pidReads, `up-pid-transition-${variant}-single-read`).toBe(1);
        expect(controller.hoveredId, `up-pid-transition-${variant}-keeps-n2`).toBe('n2');
        controller.clearSelection('programmatic');
      }

      // (p) guardMotion pointerId throw after replacing the contact must not cancel the new edit.
      {
        const id1 = shiftId++;
        const id2 = shiftId++;
        dispatch('pointerdown', p0.x, p0.y, id1, { capture: true, shiftKey: true });
        const badMove = Object.assign(new Event('pointermove', { cancelable: true }), {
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
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(badMove, 'pointerId', {
          get() {
            dispatch('pointercancel', p0.x, p0.y, id1, { capture: true });
            dispatch('pointerdown', p0.x, p0.y, id2, { capture: true });
            throw new Error('guardMotion pointerId failure');
          },
        });
        expect(() => surface.dispatchEvent(badMove), 'guardMotion-pid-throws').toThrow(
          'guardMotion pointerId failure',
        );
        expect(runtimeInput.placement.active, 'guardMotion-keeps-new-edit').toBe(true);
        expect(surface.captured.has(id2), 'guardMotion-keeps-new-capture').toBe(true);
        controller.clearSelection('programmatic');
        dispatch('pointerup', p0.x, p0.y, id2, { capture: true });
        expect([...controller.selection], 'guardMotion-keeps-new-tap').toEqual(['n0']);
        controller.clearSelection('programmatic');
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
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(
            runtimeInput.placement.snapshotRelease()!.revision,
            'revoked-return-invalidated',
          ).toBeGreaterThan(beforeRev);
          runtimeInput.placement.flush();
          expect(showFrame(), 'revoked-return-frame3').toBe(16);
          expect(runtimeInput.placement.snapshotRelease()?.shown, 'revoked-return-reshown').toBe(
            true,
          );
          expect(runtime.editor!.cancel(), 'revoked-return-cleanup').toBe(true);
        }
      }

      // (r) Reparented surface child keeps its cutoff when surface remains in composedPath;
      //     drag clientX setHover stays programmatic without setting hover.pending;
      //     preventDefault() + getCoalescedEvents nested silent move keeps pointer position;
      //     reportHover/updateHover guard generation, gestureToken, hasContacts, idle keepHover,
      //     and armed-idle pointerup cutoff across touch tap.
      {
        const winAny = win as unknown as Record<string, unknown>;
        const docAny = doc as unknown as Record<string, unknown>;
        const surfaceAny = surface as unknown as Record<string, unknown>;
        const reparented = new MiniElement();
        reparented.ownerDocument = doc;
        winAny.Node = MiniElement;
        surfaceAny.contains = (node: unknown) =>
          node === surface || node === canvas || node === childCover;
        docAny.contains = (node: unknown) =>
          node === surface || node === canvas || node === childCover || node === reparented;
        try {
          const id = shiftId++;
          const staleUp = Object.assign(new Event('pointerup', { cancelable: true }), {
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
            composedPath: () => [reparented, surface],
          });
          Object.defineProperty(staleUp, 'target', { value: reparented, configurable: true });
          const createLater = () => {
            win.removeEventListener('pointerup', createLater);
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
          };
          win.addEventListener('pointerup', createLater, { capture: true });
          win.dispatchEvent(staleUp, true);
          win.removeEventListener('pointerup', createLater);
          surface.dispatchEvent(staleUp);
          expect(surface.captured.has(id), 'reparented-child-cutoff-preserved').toBe(true);
          dispatch('pointercancel', p0.x, p0.y, id, { capture: true });
        } finally {
          delete winAny.Node;
          delete surfaceAny.contains;
          delete docAny.contains;
        }
      }
      for (const preShown of [false, true] as const) {
        const id = shiftId++;
        const p2 = pt('n2');
        dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
        if (preShown) {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'drag-clientX-setHover-shown-init').toBe(16);
        } else {
          expect(showFrame(), 'drag-clientX-setHover-init').toBe(0);
        }
        const destX = preShown ? p2.x : insideN1;
        const destY = preShown ? p2.y : p1.y;
        const hostTarget = preShown ? 'n0' : 'n2';
        let injected = false;
        const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 1,
          clientY: destY,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(mv, 'clientX', {
          get() {
            if (!injected) {
              injected = true;
              controller.setHover(hostTarget, 'programmatic');
            }
            return destX;
          },
        });
        win.dispatchEvent(mv, true);
        surface.dispatchEvent(mv);
        expect(injected, `drag-clientX-setHover-ran-${preShown}`).toBe(true);
        expect(controller.hoveredId, `drag-clientX-setHover-kept-${preShown}`).toBe(hostTarget);
        expect(runtimeInput.hoverPending, `drag-clientX-setHover-not-pending-${preShown}`).toBe(
          false,
        );
        expect(
          runtimeInput.prepareHover(camera, 'full', true),
          `drag-clientX-kept-pos-${preShown}`,
        ).toMatchObject({ kind: 'node', id: preShown ? 'n2' : 'n1' });
        dispatch('pointercancel', destX, destY, id, { capture: true });
      }
      for (const prop of ['clientX', 'clientY'] as const) {
        const id = shiftId++;
        const touchId = shiftId++;
        controller.setHover('n2', 'programmatic');
        let injected = false;
        const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: insideN1,
          clientY: p1.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        const value = prop === 'clientX' ? insideN1 : p1.y;
        Object.defineProperty(mv, prop, {
          get() {
            if (!injected) {
              injected = true;
              dispatch('pointerdown', aisleRight, p1.y, touchId, {
                capture: true,
                pointerType: 'touch',
              });
            }
            return value;
          },
        });
        win.dispatchEvent(mv, true);
        surface.dispatchEvent(mv);
        expect(injected, `coord-touch-down-${prop}-ran`).toBe(true);
        expect(controller.hoveredId, `coord-touch-down-${prop}-keeps-hover`).toBe('n2');
        dispatch('pointercancel', aisleRight, p1.y, touchId, {
          capture: true,
          pointerType: 'touch',
        });
      }
      {
        // Replacement armed gesture inside buttons or clientX must not be driven by old move.
        for (const prop of ['buttons', 'clientX'] as const) {
          const id = shiftId++;
          const p2 = pt('n2');
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          let swappedGesture = false;
          let sawCapture = false;
          const markCap = () => {
            sawCapture = true;
          };
          win.addEventListener('pointermove', markCap, { capture: true });
          const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
            pointerId: id,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: p2.x,
            clientY: p2.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          const value = prop === 'buttons' ? 0 : p2.x;
          Object.defineProperty(mv, prop, {
            get() {
              if (sawCapture && !swappedGesture) {
                swappedGesture = true;
                expect(runtime.editor!.cancel()).toBe(true);
                expect(runtime.editor!.begin('n1')).toEqual({ ok: true });
              }
              return value;
            },
          });
          win.dispatchEvent(mv, true);
          win.removeEventListener('pointermove', markCap);
          surface.dispatchEvent(mv);
          expect(swappedGesture, `gesture-token-${prop}-ran`).toBe(true);
          expect(showFrame(), `gesture-token-${prop}-source-only`).toBe(4);
          expect(runtime.editor!.cancel(), `gesture-token-${prop}-cleanup`).toBe(true);
        }
      }
      {
        // Armed-idle pointerup must not overwrite a new armed gesture after an intervening touch tap.
        const id = shiftId++;
        const touchId = shiftId++;
        const p2 = pt('n2');
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        const onCap = () => {
          win.removeEventListener('pointerup', onCap);
          expect(runtime.editor!.cancel()).toBe(true);
          dispatch('pointerdown', aisleRight, p1.y, touchId, {
            capture: true,
            pointerType: 'touch',
          });
          dispatch('pointerup', aisleRight, p1.y, touchId, { capture: true, pointerType: 'touch' });
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        };
        win.addEventListener('pointerup', onCap, { capture: true });
        win.dispatchEvent(upEv, true);
        win.removeEventListener('pointerup', onCap);
        surface.dispatchEvent(upEv);
        expect(showFrame(), 'armed-idle-touch-cutoff-source-only').toBe(4);
        expect(runtime.editor!.cancel(), 'armed-idle-touch-cutoff-cleanup').toBe(true);
      }
      {
        // Idle move with programmatic setHover in capture still records the new physical position
        // silently, and prevented outer move with nested silent move in getCoalescedEvents keeps
        // the newer silent position instead of clearing pointerKnown.
        const id = shiftId++;
        const p2 = pt('n2');
        dispatch('pointermove', p0.x, p0.y, id, { capture: true, buttons: 0 });
        expect(controller.hoveredId, 'idle-keepHover-start').toBe('n0');
        const setInCap = () => {
          win.removeEventListener('pointermove', setInCap);
          controller.setHover('n2', 'programmatic');
        };
        win.addEventListener('pointermove', setInCap, { capture: true });
        dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
        win.removeEventListener('pointermove', setInCap);
        expect(controller.hoveredId, 'idle-keepHover-preserves-n2').toBe('n2');
        expect(
          runtimeInput.prepareHover(camera, 'full', true),
          'idle-keepHover-moved-pos',
        ).toMatchObject({ kind: 'node', id: 'n1' });
        // Now test prevented outer move + nested silent move inside getCoalescedEvents.
        expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
        let coalescedRan = false;
        const outerPrev = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: p2.x,
          clientY: p2.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
          getCoalescedEvents() {
            if (!coalescedRan) {
              coalescedRan = true;
              const setH = () => {
                win.removeEventListener('pointermove', setH);
                controller.setHover('n0', 'programmatic');
              };
              win.addEventListener('pointermove', setH, { capture: true });
              dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
              win.removeEventListener('pointermove', setH);
              outerPrev.preventDefault();
            }
            return [];
          },
        });
        win.dispatchEvent(outerPrev, true);
        surface.dispatchEvent(outerPrev);
        expect(coalescedRan, 'prevented-coalesced-ran').toBe(true);
        expect(runtime.editor!.cancel(), 'prevented-coalesced-cleanup').toBe(true);
        expect(
          runtimeInput.prepareHover(camera, 'full', true),
          'prevented-coalesced-kept-n1-pos',
        ).toMatchObject({ kind: 'node', id: 'n1' });
      }

      // Surface shift inside event.pointerId getter during pointermove (final or coalesced)
      // or pointerdown (armed or direct) must not mask departure or turn an aisle into a swap.
      for (const gestureKind of ['drag', 'choice'] as const) {
        for (const coalesced of [false, true] as const) {
          const id = shiftId++;
          if (gestureKind === 'drag') {
            dispatch('pointerdown', p0.x, p0.y, id, { capture: true });
            dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          } else {
            expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
            dispatch('pointerdown', insideN1, p1.y, id, { capture: true });
          }
          expect(showFrame(), `pid-move-frame-${gestureKind}-${coalesced}`).toBe(16);
          let shifted = false;
          const moveEvent = Object.assign(new Event('pointermove', { cancelable: true }), {
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: coalesced ? insideN1 : aisleRight,
            clientY: p1.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
            ...(coalesced
              ? {
                  getCoalescedEvents: () =>
                    [
                      { clientX: insideN1 - 1, clientY: p1.y },
                      { clientX: aisleRight, clientY: p1.y },
                      { clientX: insideN1, clientY: p1.y },
                    ] as PointerEvent[],
                }
              : {}),
          });
          Object.defineProperty(moveEvent, 'pointerId', {
            get() {
              if (!shifted) {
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
              }
              return id;
            },
          });
          win.dispatchEvent(moveEvent, true);
          surface.dispatchEvent(moveEvent);
          dispatch('pointerup', insideN1, p1.y, id, { capture: true });
          Reflect.deleteProperty(surface, 'getBoundingClientRect');
          expect(shifted, `pid-move-ran-${gestureKind}-${coalesced}`).toBe(true);
          expect(runtime.editor!.revision, `pid-move-rev-${gestureKind}-${coalesced}`).toBe(0);
        }
      }
      for (const mode of ['armed', 'direct'] as const) {
        const id = shiftId++;
        const n0Right = Math.floor(
          camera.project(controller.getTarget('n0')!.bounds.maxU, 1.5, 0, { x: 0, y: 0 }).x,
        );
        const pressX = mode === 'armed' ? aisleRight : n0Right + 2;
        const pressY = mode === 'armed' ? p1.y : p0.y;
        const beforeU = camera.centerU;
        if (mode === 'armed') {
          expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
          dispatch('pointermove', insideN1, p1.y, id, { capture: true, buttons: 0 });
          expect(showFrame(), 'pid-down-armed-frame').toBe(16);
        }
        let shifted = false;
        const downEvent = Object.assign(new Event('pointerdown', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 1,
          clientX: pressX,
          clientY: pressY,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(downEvent, 'pointerId', {
          get() {
            if (!shifted) {
              shifted = true;
              surface.getBoundingClientRect = () =>
                ({ left: 3, top: 0, right: 603, bottom: 600, width: 600, height: 600 }) as DOMRect;
            }
            return id;
          },
        });
        win.dispatchEvent(downEvent, true);
        surface.dispatchEvent(downEvent);
        if (mode === 'direct') {
          dispatch('pointermove', insideN1, p1.y, id, { capture: true });
          expect(showFrame(), 'pid-down-direct-markers').toBe(0);
        }
        dispatch('pointerup', insideN1, p1.y, id, { capture: true });
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        expect(shifted, `pid-down-ran-${mode}`).toBe(true);
        expect(runtime.editor!.revision, `pid-down-rev-${mode}`).toBe(0);
        if (mode === 'direct') {
          expect(camera.centerU, 'pid-down-direct-panned').not.toBe(beforeU);
          camera.panBy((camera.centerU - beforeU) * camera.zoom, 0);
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

    // Replacing the gesture inside pointerup's getBoundingClientRect() or event.pointerId
    // (with or without throwing, same or different pointerId, over a swap or free slot)
    // must neither poison, terminate, nor commit the replacement contact.
    {
      let replaceId = 1500;
      const freeSlotPt = camera.project(1.5, 3.5, 0, { x: 0, y: 0 });
      for (const variant of [
        'sameIdNoThrow',
        'sameIdThrow',
        'otherIdThrow',
        'otherIdNoThrow',
        'idleThrow',
      ] as const) {
        const revBefore = runtime.editor!.revision;
        const n0Cur = pt('n0');
        const n2Cur = pt('n2');
        const id1 = replaceId++;
        const id2 = variant === 'sameIdNoThrow' || variant === 'sameIdThrow' ? id1 : replaceId++;
        const upId = variant === 'otherIdNoThrow' || variant === 'idleThrow' ? id2 : id1;
        if (variant !== 'idleThrow') {
          dispatch('pointerdown', n0Cur.x, n0Cur.y, id1, { capture: true });
          dispatch('pointermove', n2Cur.x, n2Cur.y, id1, { capture: true });
          expect(showFrame(), `up-replace-frame1-${variant}`).toBe(16);
        }
        let replaced = false;
        const origRect = surface.getBoundingClientRect.bind(surface);
        if (variant !== 'idleThrow') {
          surface.getBoundingClientRect = () => {
            Reflect.deleteProperty(surface, 'getBoundingClientRect');
            replaced = true;
            expect(runtime.editor!.cancel(), `up-replace-cancel1-${variant}`).toBe(true);
            dispatch('pointerdown', n0Cur.x, n0Cur.y, id2, { capture: true });
            if (variant === 'otherIdThrow' || variant === 'sameIdThrow') {
              throw new Error('replace before throw');
            }
            return origRect();
          };
        }
        const up1 = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX:
            variant === 'sameIdThrow' || variant === 'otherIdNoThrow' ? freeSlotPt.x : n2Cur.x,
          clientY:
            variant === 'sameIdThrow' || variant === 'otherIdNoThrow' ? freeSlotPt.y : n2Cur.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        if (variant === 'idleThrow') {
          let readCount = 0;
          Object.defineProperty(up1, 'pointerId', {
            get() {
              readCount++;
              if (readCount === 1) {
                replaced = true;
                dispatch('pointerdown', n0Cur.x, n0Cur.y, id2, { capture: true });
                throw new Error('replace before throw');
              }
              return upId;
            },
          });
        } else {
          Object.assign(up1, { pointerId: upId });
        }
        if (variant === 'otherIdThrow' || variant === 'sameIdThrow' || variant === 'idleThrow') {
          expect(() => win.dispatchEvent(up1, true), `up-replace-throws-${variant}`).toThrow(
            'replace before throw',
          );
        } else {
          win.dispatchEvent(up1, true);
        }
        Reflect.deleteProperty(surface, 'getBoundingClientRect');
        surface.dispatchEvent(up1);
        expect(replaced, `up-replace-ran-${variant}`).toBe(true);
        expect(runtimeInput.placement.active, `up-replace-g2-alive-${variant}`).toBe(true);
        expect(surface.captured.has(id2), `up-replace-g2-captured-${variant}`).toBe(true);
        expect(runtime.editor!.revision, `up-replace-no-spurious-commit-${variant}`).toBe(
          revBefore,
        );
        dispatch('pointermove', n2Cur.x, n2Cur.y, id2, { capture: true });
        expect(showFrame(), `up-replace-frame2-${variant}`).toBe(16);
        dispatch('pointerup', n2Cur.x, n2Cur.y, id2, { capture: true });
        expect(runtime.editor!.revision, `up-replace-g2-swapped-${variant}`).toBe(revBefore + 1);
      }

      // Committing controls:
      // (a) Surface up() reuses the capture-phase pointerId (never re-reading pointerId) and
      //     still commits when normal lostpointercapture fires inside releasePointerCapture().
      for (const control of ['singlePointerIdRead', 'lostCaptureDuringRelease'] as const) {
        const revBefore = runtime.editor!.revision;
        const id = replaceId++;
        const n0Cur = pt('n0');
        const n1Cur = pt('n1');
        dispatch('pointerdown', n0Cur.x, n0Cur.y, id, { capture: true });
        dispatch('pointermove', n1Cur.x, n1Cur.y, id, { capture: true });
        expect(showFrame(), `commit-control-frame-${control}`).toBe(16);
        let pidReads = 0;
        let lostFired = false;
        if (control === 'lostCaptureDuringRelease') {
          const origRelease = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (pid: number) => {
            Reflect.deleteProperty(surface, 'releasePointerCapture');
            origRelease(pid);
            lostFired = true;
            dispatch('lostpointercapture', n1Cur.x, n1Cur.y, pid, { capture: true });
          };
        }
        const upEv = Object.assign(new Event('pointerup', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: n1Cur.x,
          clientY: n1Cur.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        if (control === 'singlePointerIdRead') {
          Object.defineProperty(upEv, 'pointerId', {
            get() {
              pidReads++;
              if (pidReads === 2) {
                throw new Error('unexpected second pointerId read in up');
              }
              return id;
            },
          });
        } else {
          Object.assign(upEv, { pointerId: id });
        }
        win.dispatchEvent(upEv, true);
        surface.dispatchEvent(upEv);
        Reflect.deleteProperty(surface, 'releasePointerCapture');
        if (control === 'singlePointerIdRead') {
          expect(pidReads, 'commit-control-single-pid-read').toBe(1);
        } else {
          expect(lostFired, 'commit-control-lost-fired').toBe(true);
        }
        expect(runtime.editor!.revision, `commit-control-swapped-${control}`).toBe(revBefore + 1);
      }

      // (b) Replacement contact created inside an outer departing pointermove's pointerId getter
      //     must remain unpoisoned and still commit its own swap on release.
      {
        const revBefore = runtime.editor!.revision;
        const id1 = replaceId++;
        const id2 = replaceId++;
        const n0Cur = pt('n0');
        const n1Cur = pt('n1');
        dispatch('pointerdown', n0Cur.x, n0Cur.y, id1, { capture: true });
        dispatch('pointermove', n1Cur.x, n1Cur.y, id1, { capture: true });
        expect(showFrame(), 'rollback-reserved-commit-frame1').toBe(16);
        let replaced = false;
        const moveEv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 1,
          clientX: (n0Cur.x + n1Cur.x) / 2,
          clientY: n1Cur.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(moveEv, 'pointerId', {
          get() {
            if (!replaced) {
              replaced = true;
              dispatch('pointermove', n1Cur.x, n1Cur.y, id1, { capture: true });
              expect(runtime.editor!.cancel()).toBe(true);
              expect(runtime.editor!.begin('n0')).toEqual({ ok: true });
              dispatch('pointerdown', n1Cur.x, n1Cur.y, id2, { capture: true });
            }
            return id2;
          },
        });
        win.dispatchEvent(moveEv, true);
        surface.dispatchEvent(moveEv);
        expect(replaced, 'rollback-reserved-commit-ran').toBe(true);
        expect(showFrame(), 'rollback-reserved-commit-frame2').toBe(16);
        dispatch('pointerup', n1Cur.x, n1Cur.y, id2, { capture: true });
        expect(runtime.editor!.revision, 'rollback-reserved-commit-swapped').toBe(revBefore + 1);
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
      // Generation guard in reportHover(): editor.swap() inside event.buttons must abort
      // rather than silently overwriting pointer coordinates with the stale event location.
      {
        const id = shiftId++;
        const n0Cur = pt('n0');
        const n1Cur = pt('n1');
        const n2Cur = pt('n2');
        dispatch('pointermove', n0Cur.x, n0Cur.y, id, { capture: true, buttons: 0 });
        expect(controller.hoveredId, 'buttons-gen-start').toBe('n0');
        let swapped = false;
        const mv = Object.assign(new Event('pointermove', { cancelable: true }), {
          pointerId: id,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          clientX: n2Cur.x,
          clientY: n2Cur.y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          composedPath: () => [doc.hitTarget, surface],
        });
        Object.defineProperty(mv, 'buttons', {
          get() {
            if (!swapped) {
              swapped = true;
              const rev = runtime.editor!.revision;
              expect(runtime.editor!.swap('n0', 'n1', rev)).toMatchObject({ ok: true });
              runtimeInput.commitMove(() => {});
            }
            return 0;
          },
        });
        win.dispatchEvent(mv, true);
        surface.dispatchEvent(mv);
        expect(swapped, 'buttons-gen-swapped').toBe(true);
        expect(
          runtimeInput.prepareHover(camera, 'full', true),
          'buttons-gen-keeps-pos',
        ).toMatchObject({ kind: 'node', id: 'n1' });
        void n1Cur;
      }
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
      return { width: '600px', height: '600px' };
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
      // pointerdown (inside getBoundingClientRect, event.pointerId, first canPick, double-buffer
      // reuse inside later canPick), dropping a held touch contact before surface down(), or
      // shifting the surface inside first canPick() must keep panning instead of starting a swap.
      let earlyPointerId = 6;
      for (const hook of [
        'rect',
        'pointerId',
        'canPick',
        'laterCanPickDoublePrepare',
        'canPickSurfaceShift',
        'viewSurfaceShift',
        'multiContactDrain',
      ] as const) {
        activeRegions = regionView.prepare(camera, slice);
        expect(
          activeRegions.level[activeRegions.ownerAt(peakRank)],
          `early-lod-starts-summary-${hook}`,
        ).toBe(SUMMARY);
        const pid = earlyPointerId++;
        const touchId = earlyPointerId++;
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
        } else if (hook === 'pointerId') {
          const downEv = Object.assign(new Event('pointerdown', { cancelable: true }), {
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
          Object.defineProperty(downEv, 'pointerId', {
            get() {
              promote();
              return pid;
            },
          });
          win.dispatchEvent(downEv, true);
          surface.dispatchEvent(downEv);
        } else {
          const touchDown = Object.assign(new Event('pointerdown', { cancelable: true }), {
            pointerId: touchId,
            pointerType: 'touch',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: focusedNeighborPt.x,
            clientY: focusedNeighborPt.y,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            composedPath: () => [doc.hitTarget, surface],
          });
          win.dispatchEvent(touchDown, true);
          surface.dispatchEvent(touchDown);
          const drainAndPromote = () => {
            win.removeEventListener('pointerdown', drainAndPromote);
            const touchCancel = Object.assign(new Event('pointercancel'), {
              pointerId: touchId,
              pointerType: 'touch',
              isPrimary: true,
              clientX: focusedNeighborPt.x,
              clientY: focusedNeighborPt.y,
            });
            win.dispatchEvent(touchCancel, true);
            surface.dispatchEvent(touchCancel);
            promote();
          };
          win.addEventListener('pointerdown', drainAndPromote, { capture: true });
          dispatch('pointerdown', peakPt.x, peakPt.y, pid, 1);
          win.removeEventListener('pointerdown', drainAndPromote);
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
      }
    }
  } finally {
    runtimeInput.dispose();
  }
});
