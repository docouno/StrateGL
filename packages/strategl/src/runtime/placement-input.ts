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
import { SLOT_PITCH } from '../layout/summary-partition.js';
import { placementRegion } from '../layout/summary.js';
import { cellPitch, unprojectView, type CameraView } from '../viewport/camera.js';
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
import { OPEN_PITCH, reaches, visibleExtent } from './selector.js';
import { visibleNode, visibleSummaryBlocks } from './visibility.js';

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
  remember(x: number, y: number): number;
  preview(deliver: () => void): void;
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
  readonly token: number;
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
  readonly token: number;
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
  step: number;
  pointer: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  moved?: boolean;
  resynced?: boolean;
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
  stillCurrent: () => boolean,
  candidate = false,
): boolean {
  if (!stillCurrent() || !sameCamera(s.camera, camera)) {
    return false;
  }
  if (view && (view.targets.unsupported || !concrete(view, s.rank))) {
    return false;
  }
  const detail = view?.detailAt(s.rank) ?? directDetail;
  let aborted = false;
  function exposed(x: number, y: number): ExposedPixel | null {
    if (aborted) {
      return null;
    }
    const pixel = input.exposed(camera, x, y, candidate);
    if (!stillCurrent()) {
      aborted = true;
      return null;
    }
    if (!pixel || camera.mode === 'plan') {
      return pixel;
    }
    return coversPixel(s.scene, camera, detail, view, pixel, s.rank) ? pixel : null;
  }
  const { snapshot, targets } = s.scene;
  const chunk = snapshot.chunks[targets.entityChunks[s.rank]!]!;
  return (
    visibleNode(
      camera,
      chunk,
      targets.entityRows[s.rank]!,
      s.scene.objectById(s.nodeId)!,
      detail,
      exposed,
      s.pressPoint,
    ) && stillCurrent()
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
  let slotOpen: boolean | undefined;
  for (; region >= 0; region = view.model.regions[region]!.parent) {
    if (view.level[region] === SUMMARY) {
      const part = view.model.regions[region]!;
      if (
        part.kind !== 'direct' ||
        !(slotOpen ??= reaches(cellPitch(s.camera, SLOT_PITCH), OPEN_PITCH)) ||
        (part.count &&
          (visibleSummaryBlocks(s.camera, part) ||
            visibleExtent(view.targetIndex, view.model, region, s.camera) > 0))
      ) {
        return false;
      }
    }
  }
  return true;
}

const UNAVAILABLE: Destination = { target: null, reason: 'unavailable' };
const OUTSIDE: Destination = { target: null, reason: 'outside' };

export function createPlacementInput(host: PlacementHost, input: SurfaceInput): PlacementInput {
  let gesture: Gesture | undefined;
  let attempt = 0;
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
    stillCurrent: () => boolean,
    candidate = false,
    rect?: DOMRectReadOnly,
  ): boolean {
    if (!stillCurrent()) {
      return false;
    }
    let aborted = false;
    return (
      visibleMarker(s.camera, s.model.world(target), (x, y) => {
        if (aborted) {
          return false;
        }
        const ok = input.exposed(s.camera, x, y, candidate, rect) !== null;
        if (!stillCurrent()) {
          aborted = true;
          return false;
        }
        return ok;
      }) && stillCurrent()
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

  function currentStep(s: Gesture, step: number): boolean {
    return current(s) && s.step === step && s.phase !== 'released';
  }

  function sample(s: Gesture, x: number, y: number): SurfaceSample | null {
    if (!input.canPick() || !current(s)) {
      return null;
    }
    const result = input.sample(x, y);
    return current(s) ? result : null;
  }

  function locate(
    s: Gesture,
    sample: SurfaceSample | null,
    stillCurrent: () => boolean,
  ): Destination {
    if (!sample || !stillCurrent()) {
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
      reason:
        reason ??
        (targetVisible(s, target, stillCurrent, false, sample.rect) ? null : 'unavailable'),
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
      input.preview(() => notify(next));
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
      swap: null,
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
    attempt++;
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
          input.preview(() => notify(final));
        }
      } catch (error) {
        failed = true;
        primary = error;
      }
      if (token === revision) {
        try {
          input.preview(() => notify(null));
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
    if (s.intent || s.moved) {
      host.invalidate();
    }
    notify?.();
  }

  function cancel(): boolean {
    attempt++;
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
    const startAttempt = ++attempt;
    const camera = input.view();
    if (
      attempt !== startAttempt ||
      !camera ||
      !input.canPick() ||
      attempt !== startAttempt ||
      scene !== host.scene() ||
      gesture
    ) {
      return 'unavailable';
    }
    const from = model.get(nodeId)!;
    const { slots, containerCount, primaryFragments } = scene.targets;
    const s: Gesture = {
      token: startAttempt,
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
      step: 0,
      pointer: press?.pointerId,
      shown: undefined,
    };
    const canStart = () =>
      attempt === startAttempt &&
      !gesture &&
      s.scene === host.scene() &&
      s.shape === input.shapeRevision();
    if (
      !sourceVisible(input, s, camera, host.regions(), host.directDetail(), canStart) ||
      !input.canPick() ||
      !canStart()
    ) {
      return 'unavailable';
    }
    if (press) {
      s.x = press.clientX;
      s.y = press.clientY;
    }
    const allowed = host.allow(nodeId);
    if (!canStart()) {
      return 'cancelled';
    }
    if (!allowed) {
      // A denied source remains a normal click or camera drag.
      return 'denied';
    }
    if ((!press && !input.focus()) || !canStart() || !input.canPick() || !canStart()) {
      return 'unavailable';
    }
    gesture = s;
    return s;
  }

  function begin(nodeId: string): PlacementReason | null {
    const s = start(nodeId);
    if (typeof s === 'string') {
      return s;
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
    const stillShown = () => current(s) && s.shown === intent;
    try {
      // A control may have covered the destination after the button went up.
      const release = fresh !== undefined ? fresh : sample(s, s.x!, s.y!);
      const hit = fresh !== undefined ? intent : locate(s, release, stillShown);
      if (!release || !stillShown() || !sameDestination(intent, hit)) {
        finish(s, hit.reason ?? 'cancelled');
        return;
      }
      const result = host.move(s.nodeId, target, {
        // A policy callback can cover either end of the move.
        current: (final) =>
          gesture === s &&
          (!final ||
            (input.owns(s.x!, s.y!, release) &&
              sourceVisible(input, s, s.camera, host.regions(), host.directDetail(), stillShown) &&
              targetVisible(s, target, stillShown) &&
              host.previewsReady())) &&
          stillShown(),
        accepted: () => detach(),
      });
      if (!result.ok) {
        finish(s, result.reason);
      }
    } catch (error) {
      if (current(s)) {
        try {
          finish(s, 'cancelled');
        } catch {
          // Preserve the original failure that interrupted acceptance.
        }
      }
      throw error;
    }
  }

  function travel(
    s: Gesture,
    x: number,
    y: number,
    dragging: boolean,
    releasing = false,
    remember = true,
  ):
    | { readonly over: SurfaceSample | null; readonly notified: boolean; readonly step: number }
    | undefined {
    if (!current(s) || s.phase === 'released') {
      return;
    }
    const step = ++s.step;
    const stillStep = () => currentStep(s, step);
    if (remember) {
      s.moved = true;
      input.remember(x, y);
    }
    let initial: Destination | undefined;
    if (s.phase === 'pressed') {
      const original = sample(s, s.x!, s.y!);
      if (!stillStep()) {
        return;
      }
      if (
        original?.hit.kind !== 'node' ||
        original.hit.id !== s.nodeId ||
        !sourceVisible(input, s, s.camera, host.regions(), host.directDetail(), stillStep)
      ) {
        if (stillStep()) {
          finish(s, 'cancelled');
        }
        return;
      }
      if (releasing) {
        initial = locate(s, sample(s, x, y), stillStep);
        if (!stillStep()) {
          return;
        }
      }
      s.phase = 'drag';
      if (!host.allow(s.nodeId)) {
        if (current(s)) {
          s.intent = Object.freeze({
            nodeId: s.nodeId,
            from: s.from,
            target: null,
            reason: 'denied',
            swap: null,
          });
          finish(s, 'denied');
        }
        return;
      }
    } else if (s.phase === 'choice' && dragging) {
      finish(s, 'cancelled');
      return;
    }
    if (!stillStep()) {
      return;
    }
    s.x = x;
    s.y = y;
    s.resynced = false;
    const over = sample(s, x, y);
    if (!stillStep()) {
      return;
    }
    const next = locate(s, over, stillStep);
    if (!stillStep()) {
      return;
    }
    if (
      (s.choice && !sameDestination(s.choice, next)) ||
      (initial && !sameDestination(initial, next))
    ) {
      finish(s, 'cancelled');
      return;
    }
    const notified = show(s, next, over);
    return stillStep() ? { over, notified, step } : undefined;
  }

  function press(
    event: MousePress,
    hit: PickResult,
    x: number,
    y: number,
  ): PointerAction | undefined {
    if (event.pointerType !== 'mouse' || !event.isPrimary || event.shiftKey) {
      if (gesture) {
        input.abandon(event.pointerId);
      }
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
      const step = ++s.step;
      const stillStep = () => currentStep(s, step);
      const initial = locate(s, { x, y, hit }, stillStep);
      if (!stillStep()) {
        return;
      }
      if (!host.allow(s.nodeId)) {
        if (current(s)) {
          finish(s, 'denied');
        }
        return;
      }
      if (!stillStep()) {
        return;
      }
      input.remember(event.clientX, event.clientY);
      s.x = event.clientX;
      s.y = event.clientY;
      const over = sample(s, event.clientX, event.clientY);
      if (!stillStep()) {
        return;
      }
      const next = locate(s, over, stillStep);
      if (!stillStep()) {
        return;
      }
      if (!sameDestination(next, initial)) {
        finish(s, 'cancelled');
        return;
      }
      show(s, next, over);
      if (!stillStep()) {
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
      move(x, y, dragging, remember = true) {
        travel(s, x, y, dragging, false, remember);
      },
      release(x, y, dragging) {
        if (!current(s) || s.phase === 'released') {
          return undefined;
        }
        s.pointer = undefined;
        if (s.phase === 'pressed' && !dragging) {
          detach();
          return undefined;
        }
        s.moved = true;
        const remembered = input.remember(x, y);
        let sampled: ReturnType<typeof travel>;
        try {
          sampled = travel(s, x, y, dragging, true, false);
        } catch (error) {
          if (current(s)) {
            try {
              finish(s, 'cancelled');
            } catch {
              // Preserve the original failure that interrupted release.
            }
          }
          throw error;
        }
        if (!sampled || !currentStep(s, sampled.step)) {
          return remembered;
        }
        if (s.intent!.reason) {
          finish(s, covers(s.intent!, available) ? s.intent!.reason : 'unavailable');
          return remembered;
        }
        s.phase = 'released';
        accept(s, !sampled.notified ? sampled.over : undefined);
        return remembered;
      },
    };
  }

  return {
    get active() {
      return !!gesture;
    },
    get token() {
      return gesture ? gesture.token : 0;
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
          const sampled = travel(s, x, y, false, false, false);
          if (sampled?.over && !sampled.notified && current(s)) {
            return sampled.over.hit;
          }
        } else {
          s.step++;
          s.x = s.y = undefined;
          s.resynced = false;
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
        sourceVisible(input, s, camera, view, detail, () => current(s), true)
      ) {
        const intent = s.intent;
        if (
          !intent?.target ||
          intent.reason ||
          (openSlot(s, intent.target, view) &&
            targetVisible(s, intent.target, () => current(s) && s.intent === intent, true))
        ) {
          prepared = s;
          preparedIntent = intent;
          const to =
            intent?.target && (!intent.reason || openSlot(s, intent.target, view))
              ? s.model.world(intent.target)
              : undefined;
          if (intent && markerCost(!!to, !!intent.reason) <= budget) {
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
        // without pointer travel. Losing a valid target ends this attempt,
        // while a blocked or outside preview resyncs to what is visible now.
        const intent = s.intent;
        if (s.phase !== 'released' && s.x !== undefined && s.y !== undefined) {
          const step = s.step;
          const hit = locate(
            s,
            sample(s, s.x, s.y),
            () => currentStep(s, step) && s.intent === intent,
          );
          if (!current(s) || intent !== s.intent) {
            return;
          }
          if (currentStep(s, step)) {
            if (!sameDestination(intent, hit)) {
              if (!intent.reason || s.choice || s.resynced) {
                finish(s, 'cancelled');
              } else {
                s.resynced = true;
                show(s, hit);
              }
              return;
            }
            s.resynced = false;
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
