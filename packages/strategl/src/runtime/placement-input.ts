import { coversPixel, type PickResult } from '../interaction/pick.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import type { Point } from '../layout/model.js';
import {
  sameSlot,
  type NodePlace,
  type NodeSlot,
  type PlacementModel,
  type PlacementReason,
} from '../layout/placement.js';
import { placementRegion } from '../layout/summary.js';
import { unprojectView, type CameraView } from '../viewport/camera.js';
import type { ScreenPoint } from '../viewport/geometry.js';
import type { PointerAction } from '../viewport/navigation.js';
import type { AssemblyDetail } from '../world/types.js';
import type { PlacementCommands, PlacementPreview } from './placement.js';
import {
  createPlacementOverlay,
  markerCost,
  visibleMarker,
  type MarkerBackend,
  type PlacementOverlay,
} from './placement-overlay.js';
import type { ExposedPixel } from './previews.js';
import type { RegionView } from './region-view.js';
import type { ExplicitSceneBinding } from './scene.js';
import { visibleNode } from './visibility.js';

type Notice = (() => void) | undefined;

export interface PlacementHost extends PlacementCommands {
  scene(): ExplicitSceneBinding | undefined;
  regions(): RegionView | undefined;
  directDetail(): AssemblyDetail;
  previewsReady(): boolean;
  invalidate(): void;
}

interface SurfaceSample {
  readonly x: number;
  readonly y: number;
  readonly hit: PickResult;
  readonly rect?: DOMRectReadOnly;
}

interface SurfaceInput {
  view(): CameraView | null;
  canPick(): boolean;
  shapeRevision(): number;
  exposed(
    camera: CameraView,
    x: number,
    y: number,
    candidate: boolean,
    rect?: DOMRectReadOnly,
  ): ExposedPixel | null;
  sample(x: number, y: number): SurfaceSample | null;
  owns(x: number, y: number, sample: SurfaceSample): boolean;
  remember(x: number, y: number): void;
  needsHover(hit: PickResult | null): boolean;
  focus(): boolean;
  abandon(pointer: number): void;
}

type MousePress = Pick<
  PointerEvent,
  'clientX' | 'clientY' | 'pointerId' | 'pointerType' | 'isPrimary' | 'shiftKey'
>;

interface PlacementInput {
  readonly active: boolean;
  readonly revision: number;
  begin(nodeId: string): PlacementReason | null;
  press(event: MousePress, hit: PickResult, x: number, y: number): PointerAction | undefined;
  cancel(this: void): boolean;
  detach(): Notice;
  release(renderer: MarkerBackend): void;
  hover(x: number, y: number, allowed: boolean): PickResult | undefined;
  prepare(
    renderer: MarkerBackend,
    camera: CameraView,
    view: RegionView | undefined,
    budget: number,
    detail: AssemblyDetail,
  ): PlacementOverlay | undefined;
  commit(): void;
  flush(): void;
}

interface Destination {
  readonly target: NodeSlot | null;
  readonly reason: PlacementReason | null;
}

interface Gesture {
  readonly scene: ExplicitSceneBinding;
  readonly model: PlacementModel;
  readonly shape: number;
  readonly camera: CameraView;
  readonly nodeId: string;
  readonly from: NodePlace;
  readonly origin: Point;
  readonly rank: number;
  readonly fragment: number;
  readonly pressPoint: ScreenPoint | undefined;
  phase: 'pressed' | 'drag' | 'armed' | 'choice' | 'released';
  pointer: number | undefined;
  x?: number;
  y?: number;
  choice?: Destination;
  intent?: PlacementPreview;
  reported?: PlacementPreview;
  shown: PlacementPreview | undefined;
}

function sameDestination(a: Destination | undefined, b: Destination): boolean {
  return (
    a?.reason === b.reason &&
    (a.target === b.target || !!(a.target && b.target && sameSlot(a.target, b.target)))
  );
}

function sameCamera(a: CameraView, b: CameraView): boolean {
  return (
    a.mode === b.mode &&
    a.zoom === b.zoom &&
    a.centerU === b.centerU &&
    a.centerV === b.centerV &&
    a.widthCss === b.widthCss &&
    a.heightCss === b.heightCss
  );
}

function concrete(view: RegionView, rank: number): boolean {
  const part = view.ownerAt(rank);
  return part >= 0 && (view.level[part] === COARSE || view.level[part] === FULL);
}

function sourceVisible(
  input: SurfaceInput,
  s: Gesture,
  camera: CameraView,
  view: RegionView | undefined,
  directDetail: AssemblyDetail,
  candidate = false,
): boolean {
  if (!sameCamera(s.camera, camera)) {
    return false;
  }
  if (view && (view.targets.unsupported || !concrete(view, s.rank))) {
    return false;
  }
  const detail = view?.detailAt(s.rank) ?? directDetail;
  function exposed(x: number, y: number): ExposedPixel | null {
    const pixel = input.exposed(camera, x, y, candidate);
    if (!pixel || camera.mode === 'plan') {
      return pixel;
    }
    return coversPixel(s.scene, camera, detail, view, pixel, s.rank) ? pixel : null;
  }
  const { snapshot, targets } = s.scene;
  const chunk = snapshot.chunks[targets.entityChunks[s.rank]!]!;
  return visibleNode(
    camera,
    chunk,
    targets.entityRows[s.rank]!,
    s.scene.objectById(s.nodeId)!,
    detail,
    exposed,
    s.pressPoint,
  );
}

/** Empty terminals need no object page, but the field must be open all the
 * way down to the requested slot. A promoted peak alone never opens it. */
function openSlot(s: Gesture, target: NodeSlot, view?: RegionView): boolean {
  if (!view) {
    return true;
  }
  if (view.targets.unsupported || !view.targets.visible(target.explicitContainerId)) {
    return false;
  }
  const { u, v } = s.model.world(target);
  let region = placementRegion(view.model, s.fragment, u, v);
  if (region < 0) {
    return false;
  }
  for (; region >= 0; region = view.model.regions[region]!.parent) {
    if (view.level[region] === SUMMARY && view.model.regions[region]!.count) {
      return false;
    }
  }
  return true;
}

const UNAVAILABLE: Destination = { target: null, reason: 'unavailable' };
const OUTSIDE: Destination = { target: null, reason: 'outside' };

export function createPlacementInput(host: PlacementHost, input: SurfaceInput): PlacementInput {
  let gesture: Gesture | undefined;
  let revision = 0;
  let overlay: ReturnType<typeof createPlacementOverlay> | undefined;
  let available = Infinity;
  let preparedBudget = Infinity;
  let prepared: Gesture | undefined;
  let preparedIntent: PlacementPreview | undefined;
  let invalid: Gesture | undefined;
  const point = { u: 0, v: 0, z: 0 };

  function targetVisible(
    s: Gesture,
    target: NodeSlot,
    candidate = false,
    rect?: DOMRectReadOnly,
  ): boolean {
    return visibleMarker(
      s.camera,
      s.model.world(target),
      (x, y) => input.exposed(s.camera, x, y, candidate, rect) !== null,
    );
  }

  function current(s: Gesture): boolean {
    return (
      gesture === s &&
      s !== invalid &&
      s.scene === host.scene() &&
      s.shape === input.shapeRevision()
    );
  }

  function sample(s: Gesture, x: number, y: number): SurfaceSample | null {
    if (!input.canPick() || !current(s)) {
      return null;
    }
    const result = input.sample(x, y);
    return current(s) ? result : null;
  }

  function locate(s: Gesture, sample: SurfaceSample | null): Destination {
    if (!sample) {
      return UNAVAILABLE;
    }
    const { hit } = sample;
    const { model, nodeId, origin } = s;
    const view = host.regions();
    if (hit.kind === 'node' || hit.kind === 'landmark') {
      // The visible face wins even when its roof projects over a free slot.
      const target = model.slotFor(hit.id);
      if (!target || target.explicitContainerId !== s.from.slot.explicitContainerId) {
        unprojectView(s.camera, sample.x, sample.y, 0, point, origin.u, origin.v);
        const under = model.slotAt(
          nodeId,
          origin.u + Math.floor(point.u),
          origin.v + Math.floor(point.v),
        );
        return under ? UNAVAILABLE : OUTSIDE;
      }
      const { slots, containerCount } = s.scene.targets;
      if (view && !concrete(view, slots.get(hit.id)! - containerCount)) {
        return UNAVAILABLE;
      }
      return { target, reason: model.check(nodeId, target) };
    }
    unprojectView(s.camera, sample.x, sample.y, 0, point, origin.u, origin.v);
    // Subtract the origin before flooring, so half-open slots still work
    // when an absolute coordinate no longer has fractional bits.
    const target = model.slotAt(
      nodeId,
      origin.u + Math.floor(point.u),
      origin.v + Math.floor(point.v),
    );
    if (!target) {
      return OUTSIDE;
    }
    if (
      hit.kind !== 'container' ||
      hit.id !== target.explicitContainerId ||
      hit.worldPoint.z !== 0 ||
      !openSlot(s, target, view)
    ) {
      return UNAVAILABLE;
    }
    const reason = model.check(nodeId, target);
    return {
      target,
      reason: reason ?? (targetVisible(s, target, false, sample.rect) ? null : 'unavailable'),
    };
  }

  function covers(intent: PlacementPreview, budget: number): boolean {
    return markerCost(!!intent.target, !!intent.reason) <= budget;
  }

  function report(s: Gesture): boolean {
    const intent = s.intent!;
    const next = covers(intent, available)
      ? intent
      : Object.freeze({ ...intent, reason: 'unavailable' as const });
    if (sameDestination(s.reported, next)) {
      return false;
    }
    s.reported = next;
    const notify = s.scene.placementOptions!.onPreview;
    if (!notify) {
      return false;
    }
    try {
      notify(next);
    } catch (error) {
      if (gesture === s) {
        const cleanup = detach();
        host.invalidate();
        try {
          cleanup?.();
        } catch {
          // Keep the original callback error.
        }
      }
      throw error;
    }
    return true;
  }

  function show(s: Gesture, next: Destination, over?: SurfaceSample | null): boolean {
    if (!current(s)) {
      return false;
    }
    if (sameDestination(s.intent, next)) {
      // Captured moves bypass normal hover handling. Different objects can
      // produce the same refusal and thus no new preview to draw.
      if (over !== undefined && s.phase !== 'armed' && input.needsHover(over?.hit ?? null)) {
        host.invalidate();
      }
      return false;
    }
    s.intent = Object.freeze({
      nodeId: s.nodeId,
      from: s.from,
      target: next.target,
      reason: next.reason,
    });
    s.shown = undefined;
    revision++;
    host.invalidate();
    return current(s) ? report(s) : false;
  }

  // The host can replace a scene in a callback. Retire this gesture before
  // delivering its final status, and never route notices to the new policy.
  function detach(reason?: PlacementReason): Notice {
    const s = gesture;
    if (!s) {
      return;
    }
    gesture = prepared = invalid = undefined;
    preparedIntent = undefined;
    const token = s.intent ? ++revision : revision;
    if (s.pointer !== undefined) {
      input.abandon(s.pointer);
    }
    const notify = s.scene.placementOptions!.onPreview;
    if (!s.intent || !notify) {
      return;
    }
    const final =
      reason && reason !== s.reported?.reason ? Object.freeze({ ...s.intent, reason }) : undefined;
    return () => {
      if (token !== revision) {
        return;
      }
      let failed = false;
      let primary: unknown;
      try {
        if (final) {
          notify(final);
        }
      } catch (error) {
        failed = true;
        primary = error;
      }
      if (token === revision) {
        try {
          notify(null);
        } catch (error) {
          if (!failed) {
            throw error;
          }
        }
      }
      if (failed) {
        throw primary;
      }
    };
  }

  function finish(s: Gesture, reason: PlacementReason): void {
    if (gesture !== s) {
      return;
    }
    const notify = detach(reason);
    if (s.intent) {
      host.invalidate();
    }
    notify?.();
  }

  function cancel(): boolean {
    if (!gesture) {
      return false;
    }
    finish(gesture, 'cancelled');
    return true;
  }

  function start(
    nodeId: string,
    press?: MousePress,
    pressPoint?: ScreenPoint,
  ): Gesture | PlacementReason {
    const scene = host.scene();
    const model = scene?.placement;
    if (gesture || !scene || !model) {
      return 'unavailable';
    }
    const reason = model.source(nodeId);
    if (reason) {
      return reason;
    }
    const camera = input.view();
    if (!camera || !input.canPick() || scene !== host.scene() || gesture) {
      return 'unavailable';
    }
    const from = model.get(nodeId)!;
    const { slots, containerCount, primaryFragments } = scene.targets;
    const s: Gesture = {
      scene,
      model,
      nodeId,
      from,
      shape: input.shapeRevision(),
      camera: { ...camera },
      origin: model.world(from.slot),
      rank: slots.get(nodeId)! - containerCount,
      fragment: primaryFragments[slots.get(from.slot.explicitContainerId)!]!,
      pressPoint,
      phase: press ? 'pressed' : 'armed',
      pointer: press?.pointerId,
      shown: undefined,
    };
    if (!sourceVisible(input, s, camera, host.regions(), host.directDetail())) {
      return 'unavailable';
    }
    if (press) {
      s.x = press.clientX;
      s.y = press.clientY;
    }
    gesture = s;
    const allowed = host.allow(nodeId);
    if (!current(s)) {
      finish(s, 'cancelled');
      return 'cancelled';
    }
    if (!allowed) {
      // A denied source remains a normal click or camera drag.
      gesture = undefined;
      return 'denied';
    }
    return s;
  }

  function begin(nodeId: string): PlacementReason | null {
    const s = start(nodeId);
    if (typeof s === 'string') {
      return s;
    }
    if (!input.focus() || !current(s)) {
      finish(s, 'cancelled');
      return 'unavailable';
    }
    show(s, OUTSIDE);
    return current(s) ? null : 'cancelled';
  }

  function accept(s: Gesture, fresh?: SurfaceSample | null): void {
    const intent = s.intent!;
    const target = intent.target;
    if (s.shown !== intent || s.phase !== 'released' || !target || !host.previewsReady()) {
      return;
    }
    if (!covers(intent, available)) {
      finish(s, 'unavailable');
      return;
    }
    // A control may have covered the destination after the button went up.
    const release = fresh !== undefined ? fresh : sample(s, s.x!, s.y!);
    const hit = fresh !== undefined ? intent : locate(s, release);
    if (!release || !current(s) || !sameDestination(intent, hit)) {
      finish(s, hit.reason ?? 'cancelled');
      return;
    }
    try {
      const result = host.move(s.nodeId, target, {
        // A policy callback can cover either end of the move.
        current: (final) =>
          gesture === s &&
          (!final ||
            (input.owns(s.x!, s.y!, release) &&
              sourceVisible(input, s, s.camera, host.regions(), host.directDetail()) &&
              targetVisible(s, target) &&
              host.previewsReady())) &&
          current(s) &&
          s.shown === intent,
        accepted: () => detach(),
      });
      if (!result.ok) {
        finish(s, result.reason);
      }
    } catch (error) {
      finish(s, 'cancelled');
      throw error;
    }
  }

  function travel(
    s: Gesture,
    x: number,
    y: number,
    dragging: boolean,
    releasing = false,
  ): { readonly over: SurfaceSample | null; readonly notified: boolean } | undefined {
    if (!current(s)) {
      return;
    }
    input.remember(x, y);
    let initial: Destination | undefined;
    if (s.phase === 'pressed') {
      const original = sample(s, s.x!, s.y!);
      if (
        !current(s) ||
        original?.hit.kind !== 'node' ||
        original.hit.id !== s.nodeId ||
        !sourceVisible(input, s, s.camera, host.regions(), host.directDetail())
      ) {
        finish(s, 'cancelled');
        return;
      }
      if (releasing) {
        initial = locate(s, sample(s, x, y));
        if (!current(s)) {
          return;
        }
      }
      s.phase = 'drag';
      if (!host.allow(s.nodeId)) {
        show(s, { target: null, reason: 'denied' });
        finish(s, 'denied');
        return;
      }
    } else if (s.phase === 'choice' && dragging) {
      finish(s, 'cancelled');
      return;
    }
    if (!current(s)) {
      return;
    }
    s.x = x;
    s.y = y;
    const over = sample(s, x, y);
    const next = locate(s, over);
    if (
      (s.choice && !sameDestination(s.choice, next)) ||
      (initial && !sameDestination(initial, next))
    ) {
      finish(s, 'cancelled');
      return;
    }
    const notified = show(s, next, over);
    return { over, notified };
  }

  function press(
    event: MousePress,
    hit: PickResult,
    x: number,
    y: number,
  ): PointerAction | undefined {
    if (event.pointerType !== 'mouse' || !event.isPrimary || event.shiftKey) {
      cancel();
      return;
    }
    let s: Gesture;
    if (gesture) {
      if (gesture.phase !== 'armed') {
        input.abandon(event.pointerId);
        cancel();
        return;
      }
      s = gesture;
      s.phase = 'choice';
      s.pointer = event.pointerId;
      const initial = locate(s, { x, y, hit });
      if (!current(s)) {
        return;
      }
      if (!host.allow(s.nodeId)) {
        finish(s, 'denied');
        return;
      }
      if (!current(s)) {
        return;
      }
      input.remember(event.clientX, event.clientY);
      s.x = event.clientX;
      s.y = event.clientY;
      const over = sample(s, event.clientX, event.clientY);
      if (!current(s)) {
        return;
      }
      const next = locate(s, over);
      if (!sameDestination(next, initial)) {
        finish(s, 'cancelled');
        return;
      }
      show(s, next, over);
      if (!current(s)) {
        return;
      }
      s.choice = s.intent!;
    } else {
      if (hit.kind !== 'node' || !host.scene()?.placement) {
        return;
      }
      const started = start(hit.id, event, { x, y });
      if (typeof started === 'string') {
        return;
      }
      s = started;
    }
    return {
      blocksTap: s.phase === 'choice',
      move(x, y, dragging) {
        travel(s, x, y, dragging);
      },
      release(x, y, dragging) {
        if (!current(s)) {
          return;
        }
        s.pointer = undefined;
        if (s.phase === 'pressed' && !dragging) {
          detach();
          return;
        }
        const sampled = travel(s, x, y, dragging, true);
        if (!current(s)) {
          return;
        }
        if (s.intent!.reason) {
          finish(s, s.intent!.reason);
          return;
        }
        s.phase = 'released';
        accept(s, sampled && !sampled.notified ? sampled.over : undefined);
      },
    };
  }

  return {
    get active() {
      return !!gesture;
    },
    get revision() {
      return revision;
    },
    begin,
    press,
    cancel,
    detach: () => detach('cancelled'),
    release(renderer: MarkerBackend) {
      overlay?.(renderer);
      overlay = undefined;
    },
    hover(x: number, y: number, allowed: boolean) {
      const s = gesture;
      if (s?.phase === 'armed') {
        if (allowed) {
          const sampled = travel(s, x, y, false);
          if (sampled?.over && !sampled.notified && current(s)) {
            return sampled.over.hit;
          }
        } else {
          show(s, OUTSIDE);
        }
      }
      return undefined;
    },
    prepare(
      renderer: MarkerBackend,
      camera: CameraView,
      view: RegionView | undefined,
      budget: number,
      detail: AssemblyDetail,
    ): PlacementOverlay | undefined {
      preparedBudget = budget;
      const s = gesture;
      prepared = undefined;
      preparedIntent = undefined;
      if (
        s &&
        current(s) &&
        sourceVisible(input, s, camera, view, detail, true) &&
        gesture === s &&
        current(s)
      ) {
        const intent = s.intent;
        if (
          !intent?.target ||
          intent.reason ||
          (openSlot(s, intent.target, view) &&
            targetVisible(s, intent.target, true) &&
            gesture === s &&
            current(s) &&
            s.intent === intent)
        ) {
          prepared = s;
          preparedIntent = intent;
          if (intent && covers(intent, budget)) {
            const to = intent.target ? s.model.world(intent.target) : undefined;
            overlay ??= createPlacementOverlay();
            return overlay(renderer, camera, s.origin, to, !!intent.reason);
          }
        }
      }
      if (!gesture || gesture === s) {
        overlay?.(renderer);
      }
      return;
    },
    commit() {
      available = preparedBudget;
      if (gesture) {
        if (prepared !== gesture) {
          invalid = gesture;
        } else if (preparedIntent) {
          gesture.shown = preparedIntent;
        }
      }
      prepared = preparedIntent = undefined;
    },
    flush() {
      const s = gesture;
      if (!s) {
        return;
      }
      if (!current(s)) {
        finish(s, 'cancelled');
      } else if (s.shown === s.intent && s.intent) {
        // A later detail cut or a control can hide the stationary target
        // without pointer travel. Losing it ends this attempt for good.
        const intent = s.intent;
        if (!intent.reason && s.phase !== 'released') {
          const hit = locate(s, sample(s, s.x!, s.y!));
          if (!current(s) || intent !== s.intent) {
            return;
          }
          if (!sameDestination(intent, hit)) {
            finish(s, 'cancelled');
            return;
          }
        }
        report(s);
        if (current(s)) {
          accept(s);
        }
      }
    },
  };
}
