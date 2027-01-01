import { coversPixel, type PickResult } from '../interaction/pick.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import type { Point } from '../layout/model.js';
import { samePlace, sameSlot, type NodePlace, type NodeSlot } from '../layout/placement-state.js';
import type { PlacementModel, PlacementReason } from '../layout/placement.js';
import { SLOT_PITCH } from '../layout/summary-partition.js';
import { placementRegion } from '../layout/summary.js';
import { cellPitch, unprojectView, type CameraView } from '../viewport/camera.js';
import type { ScreenPoint } from '../viewport/geometry.js';
import type {
  ChoiceRadius,
  MousePress,
  PointerAction,
  PointerMotion,
  ReleaseHoverMode,
  ReleaseSnapshot,
  SourceSnapshot,
} from '../viewport/navigation.js';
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
  readonly preview: { revision: number };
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
  presented(): CameraView | null;
  frameId(): number;
  canPick(): boolean;
  shapeRevision(): number;
  rect(): DOMRectReadOnly;
  exposed(
    camera: CameraView,
    x: number,
    y: number,
    candidate: boolean,
    rect?: DOMRectReadOnly,
    strokeCss?: number,
  ): ExposedPixel | null;
  sample(
    x: number,
    y: number,
    candidate?: CameraView,
    detail?: AssemblyDetail,
    measured?: DOMRectReadOnly,
  ): SurfaceSample | null;
  owns(x: number, y: number, sample: SurfaceSample, measured?: DOMRectReadOnly): boolean;
  remember(
    x: number,
    y: number,
    event?: PointerEvent,
    silent?: boolean,
    onSample?: (sample: number) => void,
    trackedEvent?: PointerEvent,
  ): number;
  preview(deliver: () => void): void;
  needsHover(hit: PickResult | null): boolean;
  focus(): boolean;
  focused(): boolean;
  withinRadius?(span: ChoiceRadius): boolean;
  abandon(pointer: number): void;
}

interface PlacementInput {
  guardMotion(
    this: void,
    handle: PointerMotion,
    remember?: (event: PointerEvent) => ReleaseHoverMode,
    onRemember?: (event: PointerEvent, sample: number) => void,
  ): PointerMotion;
  readonly active: boolean;
  readonly canEdit: boolean;
  readonly tracksMove: boolean;
  readonly token: number;
  begin(nodeId: string): PlacementReason | null;
  press(
    event: object,
    details: MousePress,
    hit: PickResult,
    x: number,
    y: number,
    rect: DOMRectReadOnly,
    keepHover?: () => boolean,
  ): PointerAction | undefined;
  cancel(this: void): boolean;
  missMove(this: void): void;
  snapshotRelease(this: void): ReleaseSnapshot | null;
  snapshotFrame(this: void): SourceSnapshot | null;
  capturePress(
    this: void,
    event: MousePress,
    rect: DOMRectReadOnly,
    before: SourceSnapshot | null,
  ): boolean;
  captureSource(
    this: void,
    event: MousePress,
    rect: DOMRectReadOnly,
    before: SourceSnapshot | null,
    allowDrag: boolean,
  ): void;
  matchesCapturedHit(this: void, event: object, hit: PickResult): boolean;
  captureMove(
    this: void,
    event: PointerEvent,
    pointerId: number,
    pointerType: string,
    remember?: (event: PointerEvent) => ReleaseHoverMode,
    beforeProbe?: () => boolean,
    onRemember?: (sample: number) => void,
    rect?: DOMRectReadOnly,
  ): void;
  detach(): Notice;
  release(renderer: MarkerBackend): void;
  hover(
    x: number,
    y: number,
    allowed: boolean,
    samples?: readonly PointerEvent[],
    eventActive?: () => boolean,
  ): PickResult | undefined;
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
  readonly swap?: PlacementPreview['swap'];
  readonly pair?: boolean;
  readonly target: NodeSlot | null;
  readonly reason: PlacementReason | null;
}

type ReleaseAdmission = Parameters<PointerAction['release']>[3];

interface DeferredRelease {
  readonly gesture: Gesture;
  readonly x: number;
  readonly y: number;
  readonly dragging: boolean;
  readonly admission: ReleaseAdmission;
  readonly unclassified: boolean;
  readonly initial: Destination;
  readonly eventActive: (() => boolean) | undefined;
}

interface Gesture {
  readonly token: number;
  readonly scene: ExplicitSceneBinding;
  readonly model: PlacementModel;
  readonly revision: number;
  readonly shape: number;
  readonly camera: CameraView;
  readonly nodeId: string;
  readonly from: NodePlace;
  readonly origin: Point;
  readonly fragment: number;
  readonly pressPoint: ScreenPoint | undefined;
  phase: 'pressed' | 'drag' | 'armed' | 'choice' | 'released';
  step: number;
  pointer: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  moved?: boolean;
  resynced?: boolean;
  exited?: boolean;
  choice?: Destination;
  choiceSwap?: PlacementPreview['swap'] | undefined;
  intent?: PlacementPreview;
  intentPair?: boolean;
  reported?: PlacementPreview;
  shown: PlacementPreview | undefined;
  evaluated?: PlacementPreview | undefined;
  revoked?: boolean;
  releaseFailed?: { readonly reason: PlacementReason; readonly target: NodeSlot | null };
  releaseInitial?: Destination;
  releaseEventActive?: (() => boolean) | undefined;
  choiceRadius?: ChoiceRadius;
  revokedX?: number | undefined;
  revokedY?: number | undefined;
}

function sameDestination(a: Destination | undefined, b: Destination): boolean {
  if (
    !a ||
    a.reason !== b.reason ||
    !(a.target === b.target || (a.target && b.target && sameSlot(a.target, b.target)))
  ) {
    return false;
  }
  if (!a.swap || !b.swap) {
    return !a.swap && !b.swap;
  }
  for (let i = 0; i < a.swap.length; i++) {
    const left = a.swap[i]!;
    const right = b.swap[i]!;
    if (
      left.nodeId !== right.nodeId ||
      !samePlace(left.from, right.from) ||
      !samePlace(left.to, right.to)
    ) {
      return false;
    }
  }
  return true;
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

function participantVisible(
  input: SurfaceInput,
  s: Gesture,
  camera: CameraView,
  view: RegionView | undefined,
  directDetail: AssemblyDetail,
  stillCurrent: () => boolean,
  candidate = false,
  nodeId = s.nodeId,
  preferred = nodeId === s.nodeId ? s.pressPoint : undefined,
  rect?: DOMRectReadOnly,
  verifiedPreferred?: ExposedPixel,
): boolean {
  if (!stillCurrent() || !sameCamera(s.camera, camera)) {
    return false;
  }
  const rank = s.scene.targets.slots.get(nodeId)! - s.scene.targets.containerCount;
  if (view && (view.targets.unsupported || !concrete(view, rank))) {
    return false;
  }
  const detail = view?.detailAt(rank) ?? directDetail;
  let aborted = false;
  let preferredFresh = verifiedPreferred !== undefined;
  function exposed(x: number, y: number): ExposedPixel | null {
    if (aborted) {
      return null;
    }
    const useVerified = preferredFresh && !!preferred && x === preferred.x && y === preferred.y;
    preferredFresh = false;
    const pixel = useVerified ? verifiedPreferred! : input.exposed(camera, x, y, candidate, rect);
    if (!stillCurrent()) {
      aborted = true;
      return null;
    }
    if (!pixel || camera.mode === 'plan') {
      return pixel;
    }
    return coversPixel(s.scene, camera, detail, view, pixel, rank) ? pixel : null;
  }
  const { snapshot, targets } = s.scene;
  const chunk = snapshot.chunks[targets.entityChunks[rank]!]!;
  return (
    visibleNode(
      camera,
      chunk,
      targets.entityRows[rank]!,
      s.scene.objectById(nodeId)!,
      detail,
      exposed,
      preferred,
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
  let moving: Gesture | undefined;
  let resolving: Gesture | undefined;
  let authorizing: Gesture | undefined;
  let proposingSwap: Gesture | undefined;
  let pendingRelease: DeferredRelease | undefined;
  let capturedInitial:
    | { readonly admission: NonNullable<ReleaseAdmission>; readonly initial: Destination }
    | undefined;
  let capturedPresses:
    | WeakMap<
        object,
        { readonly token: number; readonly step: number; readonly initial: Destination }
      >
    | undefined;
  const sceneIds = new WeakMap<ExplicitSceneBinding, number>();
  let nextSceneId = 0;
  function sceneIdOf(scene: ExplicitSceneBinding | undefined): number {
    if (!scene) {
      return 0;
    }
    let id = sceneIds.get(scene);
    if (id === undefined) {
      id = ++nextSceneId;
      sceneIds.set(scene, id);
    }
    return id;
  }
  let capturedSources:
    | WeakMap<
        object,
        {
          readonly sceneId: number;
          readonly hitKind: PickResult['kind'] | null;
          readonly hitId: string | null;
          readonly sourceId: string | null;
        }
      >
    | undefined;
  let attempt = 0;
  const { preview } = host;
  let overlay: ReturnType<typeof createPlacementOverlay> | undefined;
  let available = Infinity;
  let preparedBudget = Infinity;
  let prepared: Gesture | undefined;
  let preparedIntent: PlacementPreview | undefined;
  let drewHint = false;
  let invalid: Gesture | undefined;
  const point = { u: 0, v: 0, z: 0 };

  function targetVisible(
    s: Gesture,
    target: NodeSlot,
    stillCurrent: () => boolean,
    candidate = false,
    rect?: DOMRectReadOnly,
    other?: Point,
  ): boolean {
    if (!stillCurrent()) {
      return false;
    }
    let aborted = false;
    return (
      visibleMarker(
        s.camera,
        s.model.world(target),
        (x, y, strokeCss) => {
          if (aborted) {
            return false;
          }
          const ok = input.exposed(s.camera, x, y, candidate, rect, strokeCss) !== null;
          if (!stillCurrent()) {
            aborted = true;
            return false;
          }
          return ok;
        },
        other,
      ) && stillCurrent()
    );
  }

  function pairVisible(
    s: Gesture,
    pair: NonNullable<PlacementPreview['swap']>,
    stillCurrent: () => boolean,
    view: RegionView | undefined,
    detail: AssemblyDetail,
    candidate = false,
    over?: SurfaceSample,
  ): boolean {
    // A specimen or a new detail cut may cover the pointer while leaving
    // both silhouettes and their direction marks otherwise visible.
    if (candidate) {
      over = input.sample(s.x!, s.y!, s.camera, detail) ?? undefined;
    }
    const target = pair[1].from.slot;
    const overPixel =
      over?.hit.kind === 'node' && over.hit.id === pair[1].nodeId
        ? input.exposed(s.camera, over.x, over.y, candidate, over.rect)
        : null;
    return (
      overPixel !== null &&
      stillCurrent() &&
      participantVisible(
        input,
        s,
        s.camera,
        view,
        detail,
        stillCurrent,
        candidate,
        pair[1].nodeId,
        over,
        over!.rect,
        overPixel,
      ) &&
      targetVisible(s, target, stillCurrent, candidate, over!.rect, s.origin) &&
      targetVisible(s, s.from.slot, stillCurrent, candidate, over!.rect, s.model.world(target))
    );
  }

  function current(s: Gesture): boolean {
    return (
      gesture === s &&
      s !== invalid &&
      s.scene === host.scene() &&
      s.revision === s.model.revision &&
      s.shape === input.shapeRevision()
    );
  }

  function currentStep(s: Gesture, step: number): boolean {
    return current(s) && s.step === step && s.phase !== 'released';
  }

  function sample(
    s: Gesture,
    x: number,
    y: number,
    measured?: DOMRectReadOnly,
  ): SurfaceSample | null {
    if (!input.canPick() || !current(s)) {
      return null;
    }
    const result = input.sample(x, y, undefined, undefined, measured);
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
      if (hit.kind === 'node' && hit.id !== nodeId) {
        const swap =
          s.intent?.swap?.[1].nodeId === hit.id
            ? s.intent.swap
            : s.shown?.swap?.[1].nodeId === hit.id
              ? s.shown.swap
              : s.choiceSwap?.[1].nodeId === hit.id
                ? s.choiceSwap
                : model.exchange(nodeId, hit.id);
        if (typeof swap === 'string') {
          return { target, reason: swap };
        }
        if (s.phase === 'choice' && !s.choice) {
          s.choiceSwap = swap;
        }
        const detail = host.directDetail();
        if (
          !participantVisible(
            input,
            s,
            s.camera,
            view,
            detail,
            stillCurrent,
            false,
            s.nodeId,
            s.pressPoint,
            sample.rect,
          ) ||
          !pairVisible(s, swap, stillCurrent, view, detail, false, sample)
        ) {
          return { target, reason: 'unavailable', pair: true };
        }
        return { target, reason: null, swap };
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

  // Physical checks are repeated for stationary pointers and on release.
  // Ask the host only for new input and at the final publication barrier.
  function propose(
    s: Gesture,
    x: number,
    y: number,
    next: Destination,
    over: SurfaceSample | null,
    stillCurrent: () => boolean,
    eventActive?: () => boolean,
  ): Destination {
    if (!next.swap) {
      return next;
    }
    // A policy can move the host, cover the pointer, source, or markers, or
    // flush a different detail cut without changing the installation. Do not
    // ask the next policy about a stale hit or publish a hidden or summary pair.
    const previous = resolving;
    const previousProposing = proposingSwap;
    resolving = s;
    proposingSwap = s;
    let checked = 0;
    let lost = false;
    let reason: PlacementReason | undefined;
    try {
      reason = host.checkSwap(next.swap, () => {
        if (!stillCurrent()) {
          return false;
        }
        const postPolicy = checked++ > 0;
        const liveRect = postPolicy ? input.rect() : undefined;
        if (!stillCurrent()) {
          return false;
        }
        if (
          (eventActive && !eventActive()) ||
          !input.owns(x, y, over!, liveRect) ||
          !host.previewsReady()
        ) {
          lost = true;
          return false;
        }
        if (postPolicy) {
          const refreshed = locate(s, sample(s, x, y, liveRect), stillCurrent);
          if (!stillCurrent()) {
            return false;
          }
          if (!sameDestination(next, refreshed)) {
            lost = true;
            return false;
          }
        }
        return stillCurrent();
      });
    } finally {
      proposingSwap = previousProposing;
      resolving = previous;
    }
    if ((lost || (eventActive && !eventActive())) && stillCurrent()) {
      finish(s, 'cancelled');
    }
    return reason ? { target: next.target, reason, pair: true } : next;
  }

  function matches(intent: Destination, hit: Destination) {
    return (
      sameDestination(intent, hit) ||
      (intent.reason === 'denied' &&
        !!hit.swap &&
        !!intent.target &&
        !!hit.target &&
        sameSlot(intent.target, hit.target))
    );
  }

  function covers(intent: PlacementPreview, budget: number): boolean {
    return markerCost(!!intent.target, !!intent.reason, !!intent.swap) <= budget;
  }

  function emitPreview(
    notify: (preview: PlacementPreview | null) => void,
    next: PlacementPreview,
  ): void {
    input.preview(() => notify(next));
  }

  function report(s: Gesture): boolean {
    const intent = s.intent!;
    const fit = covers(intent, available);
    if (
      fit
        ? sameDestination(s.reported, intent)
        : s.reported?.reason === 'unavailable' &&
          !s.reported.swap &&
          (s.reported.target === intent.target ||
            (!!s.reported.target && !!intent.target && sameSlot(s.reported.target, intent.target)))
    ) {
      return false;
    }
    const next = fit
      ? intent
      : Object.freeze({ ...intent, reason: 'unavailable' as const, swap: null });
    s.reported = next;
    const notify = s.scene.placementOptions!.onPreview;
    if (!notify) {
      return false;
    }
    try {
      emitPreview(notify, next);
    } catch (error) {
      if (gesture === s) {
        let cleanup: Notice;
        try {
          cleanup = detach();
        } catch {
          // detach already invalidated and delivered cleanup; keep the primary callback error.
        }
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

  function show(
    s: Gesture,
    next: Destination,
    over?: SurfaceSample | null,
    keepPair = Boolean(s.resynced),
  ): boolean {
    if (!current(s)) {
      return false;
    }
    const wasRevoked = Boolean(s.revoked);
    s.revoked = false;
    if (sameDestination(s.intent, next)) {
      s.intentPair = Boolean(next.swap || next.pair || (keepPair && s.intentPair));
      if (wasRevoked) {
        preview.revision++;
        host.invalidate();
      } else if (over !== undefined && s.phase !== 'armed' && input.needsHover(over?.hit ?? null)) {
        // Captured moves bypass normal hover handling. Different objects can
        // produce the same refusal and thus no new preview to draw.
        host.invalidate();
      }
      return current(s) ? report(s) : false;
    }
    s.intent = Object.freeze({
      nodeId: s.nodeId,
      from: s.from,
      target: next.target,
      swap: next.swap ?? null,
      reason: next.reason,
    });
    s.intentPair = Boolean(next.swap || next.pair || (keepPair && s.intentPair));
    s.shown = undefined;
    preview.revision++;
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
    capturedInitial = undefined;
    capturedPresses = undefined;
    if (pendingRelease?.gesture === s) {
      pendingRelease = undefined;
    }
    const token = s.intent ? ++preview.revision : preview.revision;
    const notify = s.scene.placementOptions!.onPreview;
    const finalIntent =
      s.intent && notify && reason ? Object.freeze({ ...s.intent, reason, swap: null }) : undefined;
    const final =
      finalIntent && !sameDestination(s.reported, finalIntent) ? finalIntent : undefined;
    const deliver: Notice =
      s.intent && notify
        ? () => {
            if (token !== preview.revision) {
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
            if (token === preview.revision) {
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
          }
        : undefined;
    if (s.pointer !== undefined) {
      try {
        input.abandon(s.pointer);
      } catch (error) {
        if (s.intent || s.moved) {
          host.invalidate();
        }
        try {
          deliver?.();
        } catch {
          // Preserve the primary failure from capture release.
        }
        throw error;
      }
    }
    return deliver;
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

  function fail(s: Gesture, error: unknown): never {
    if (gesture === s) {
      try {
        finish(s, 'cancelled');
      } catch {
        // Preserve the failure that interrupted the gesture.
      }
    }
    throw error;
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
    rect?: DOMRectReadOnly,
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
    const { slots, primaryFragments } = scene.targets;
    const s: Gesture = {
      token: startAttempt,
      scene,
      model,
      nodeId,
      from,
      shape: input.shapeRevision(),
      camera: { ...camera },
      origin: model.world(from.slot),
      revision: model.revision,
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
      s.revision === s.model.revision &&
      s.shape === input.shapeRevision();
    const pressPixel = pressPoint
      ? input.exposed(camera, pressPoint.x, pressPoint.y, false, rect)
      : undefined;
    if (
      pressPixel === null ||
      !canStart() ||
      !participantVisible(
        input,
        s,
        camera,
        host.regions(),
        host.directDetail(),
        canStart,
        false,
        s.nodeId,
        s.pressPoint,
        rect,
        pressPixel,
      ) ||
      !input.canPick() ||
      !canStart()
    ) {
      return 'unavailable';
    }
    if (press) {
      s.x = press.clientX;
      s.y = press.clientY;
    }
    const blocked = host.checkMove(nodeId);
    if (!canStart()) {
      return 'cancelled';
    }
    if (blocked) {
      // A blocked source remains a normal click or camera drag.
      return blocked;
    }
    if ((!press && !input.focus()) || !canStart() || !input.canPick() || !canStart()) {
      return 'unavailable';
    }
    if (
      !participantVisible(
        input,
        s,
        camera,
        host.regions(),
        host.directDetail(),
        canStart,
        false,
        s.nodeId,
        s.pressPoint,
      )
    ) {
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

  function releaseValid(s: Gesture, eventActive?: () => boolean): boolean {
    return (
      (!eventActive || eventActive()) &&
      (!s.choiceRadius || !input.withinRadius || input.withinRadius(s.choiceRadius))
    );
  }

  function checkRelease(s: Gesture, eventActive?: () => boolean): boolean {
    try {
      return releaseValid(s, eventActive) && current(s);
    } catch (error) {
      fail(s, error);
    }
  }

  function isReleased(s: Gesture): boolean {
    return s.phase === 'released';
  }

  function accept(
    s: Gesture,
    fresh?: SurfaceSample | null,
    eventActive = s.releaseEventActive,
  ): void {
    const intent = s.intent!;
    const target = intent.target;
    if (s.phase !== 'released' || !target) {
      return;
    }
    if (!checkRelease(s, eventActive)) {
      finish(s, 'cancelled');
      return;
    }
    if (s.shown !== intent || !host.previewsReady()) {
      if (intent.swap || (s.evaluated === intent && !covers(intent, available))) {
        finish(s, 'unavailable');
      }
      return;
    }
    const step = s.step;
    const stillShown = () =>
      current(s) && s.step === step && s.shown === intent && s.intent === intent;
    const previous = resolving;
    resolving = s;
    try {
      // A control may have covered the destination after the button went up.
      const release = fresh !== undefined ? fresh : sample(s, s.x!, s.y!);
      const hit = fresh !== undefined ? intent : locate(s, release, stillShown);
      if (!release || !stillShown() || !sameDestination(intent, hit)) {
        finish(s, hit.reason ?? 'cancelled');
        return;
      }
      let checked = 0;
      const drop = {
        current(final: boolean) {
          if (!releaseValid(s, eventActive)) {
            return false;
          }
          if (!final && !intent.swap) {
            return stillShown() && input.focused();
          }
          const postPolicy = checked++ > 1 || final;
          const liveRect = postPolicy ? input.rect() : undefined;
          if (!stillShown() || !input.focused() || !input.owns(s.x!, s.y!, release, liveRect)) {
            return false;
          }
          if (!postPolicy) {
            return host.previewsReady() && releaseValid(s, eventActive) && stillShown();
          }
          const visible = intent.swap
            ? sameDestination(intent, locate(s, sample(s, s.x!, s.y!, liveRect), stillShown))
            : participantVisible(
                input,
                s,
                s.camera,
                host.regions(),
                host.directDetail(),
                stillShown,
                false,
                s.nodeId,
                s.pressPoint,
                liveRect,
              ) && targetVisible(s, target, stillShown, false, liveRect);
          return visible && host.previewsReady() && releaseValid(s, eventActive) && stillShown();
        },
        accepted: () => detach(),
      };
      const result = intent.swap
        ? host.swap(s.nodeId, intent.swap[1].nodeId, s.revision, drop)
        : host.move(s.nodeId, target, drop);
      if (!result.ok) {
        finish(s, result.reason);
      }
    } catch (error) {
      fail(s, error);
    } finally {
      resolving = previous;
    }
  }

  function sameCoords(s: Gesture, x: number, y: number): boolean {
    return (s.x === x && s.y === y) || (s.x === undefined && s.revokedX === x && s.revokedY === y);
  }

  // A new hit at the same pointer position can come from the host moving
  // its surface. Never replace a displayed destination or refused pair without
  // pointer travel, except when an unrendered unavailable frame becomes ready
  // on the same pair.
  function stationaryPair(s: Gesture, x: number, y: number) {
    if (!sameCoords(s, x, y)) {
      return undefined;
    }
    if (s.shown?.swap || s.shown?.reason === 'denied') {
      return s.shown;
    }
    return s.intent && (s.intentPair || s.exited || (s.intent.target && !s.intent.reason))
      ? s.intent
      : undefined;
  }

  function readyRecovery(
    stationary: PlacementPreview,
    next: Destination,
    unrendered: boolean,
  ): boolean {
    return Boolean(
      unrendered &&
      stationary.reason === 'unavailable' &&
      next.swap &&
      stationary.target &&
      next.target &&
      sameSlot(stationary.target, next.target),
    );
  }

  function sourceHidden(
    s: Gesture,
    hit: Destination,
    stillStep: () => boolean,
    rect?: DOMRectReadOnly,
  ): boolean {
    return (
      !hit.reason &&
      !hit.swap &&
      !participantVisible(
        input,
        s,
        s.camera,
        host.regions(),
        host.directDetail(),
        stillStep,
        false,
        s.nodeId,
        s.pressPoint,
        rect,
      ) &&
      stillStep()
    );
  }

  function finishRelease(
    s: Gesture,
    x: number,
    y: number,
    dragging: boolean,
    admission: ReleaseAdmission,
    unclassified: boolean,
    initial?: Destination,
    eventActive?: () => boolean,
  ): void {
    if (!checkRelease(s, eventActive)) {
      finish(s, 'cancelled');
      return;
    }
    if (isReleased(s)) {
      return;
    }
    if (s.releaseFailed) {
      const failed = s.releaseFailed;
      if (s.intent && failed.reason !== 'cancelled') {
        s.intent = Object.freeze({
          nodeId: s.nodeId,
          from: s.from,
          target: failed.target,
          swap: null,
          reason: failed.reason,
        });
      }
      finish(
        s,
        !s.intent || failed.reason === 'cancelled' || covers(s.intent, available)
          ? failed.reason
          : 'unavailable',
      );
      return;
    }
    const before = s.intent;
    let sampled: ReturnType<typeof travel>;
    try {
      sampled = travel(s, x, y, dragging, true, initial, eventActive);
    } catch (error) {
      fail(s, error);
    }
    if (!sampled || !currentStep(s, sampled.step)) {
      return;
    }
    if (!checkRelease(s, eventActive)) {
      finish(s, 'cancelled');
      return;
    }
    if (!currentStep(s, sampled.step) || isReleased(s)) {
      return;
    }
    if (s.intent!.reason) {
      finish(s, covers(s.intent!, available) ? s.intent!.reason : 'unavailable');
      return;
    }
    if (
      s.intent!.swap &&
      (unclassified ||
        !admission?.shown ||
        before !== s.intent ||
        admission.revision !== preview.revision ||
        s.shown !== before)
    ) {
      finish(s, 'unavailable');
      return;
    }
    s.phase = 'released';
    s.releaseEventActive = eventActive;
    accept(s, !sampled.notified ? sampled.over : undefined, eventActive);
  }

  function travel(
    s: Gesture,
    x: number,
    y: number,
    dragging: boolean,
    releasing = false,
    initial?: Destination,
    eventActive?: () => boolean,
  ):
    | { readonly over: SurfaceSample | null; readonly notified: boolean; readonly step: number }
    | undefined {
    if (!current(s) || s.phase === 'released') {
      return;
    }
    const step = ++s.step;
    const stillStep = () => currentStep(s, step);
    const previousResolving = resolving;
    resolving = s;
    let samePoint = false;
    let over: SurfaceSample | null = null;
    let proposed: Destination = OUTSIDE;
    let deferred: DeferredRelease | undefined;
    try {
      if (s.phase === 'pressed') {
        const original = sample(s, s.x!, s.y!);
        if (!stillStep()) {
          return;
        }
        if (
          original?.hit.kind !== 'node' ||
          original.hit.id !== s.nodeId ||
          input.exposed(s.camera, original.x, original.y, false, original.rect) === null ||
          !stillStep() ||
          !participantVisible(input, s, s.camera, host.regions(), host.directDetail(), stillStep)
        ) {
          if (stillStep()) {
            finish(s, 'cancelled');
          }
          return;
        }
        if (releasing && !initial) {
          initial = locate(s, sample(s, x, y), stillStep);
          if (!stillStep()) {
            return;
          }
        }
        const validBeforeAuth = releasing
          ? releaseValid(s, eventActive)
          : !eventActive || eventActive();
        if (!validBeforeAuth || !current(s)) {
          finish(s, 'cancelled');
          return;
        }
        if (!stillStep()) {
          return;
        }
        const previousAuthorizing = authorizing;
        authorizing = releasing ? undefined : s;
        let blocked: PlacementReason | undefined;
        let pending: DeferredRelease | undefined;
        try {
          blocked = host.checkMove(s.nodeId);
        } finally {
          authorizing = previousAuthorizing;
          if (pendingRelease?.gesture === s) {
            pending = pendingRelease;
            pendingRelease = undefined;
          }
        }
        const validAfterAuth = releasing
          ? releaseValid(s, eventActive)
          : !eventActive || eventActive();
        if (!validAfterAuth || !current(s)) {
          finish(s, 'cancelled');
          return;
        }
        if (blocked) {
          if (current(s)) {
            s.intent = Object.freeze({
              nodeId: s.nodeId,
              from: s.from,
              target: null,
              reason: blocked,
              swap: null,
            });
            finish(s, blocked);
          }
          return;
        }
        if (!stillStep()) {
          return;
        }
        s.phase = 'drag';
        if (pending) {
          deferred = pending;
        }
      } else if (s.phase === 'choice' && dragging) {
        finish(s, 'cancelled');
        return;
      }
      if (!deferred) {
        if (!stillStep()) {
          return;
        }
        samePoint = sameCoords(s, x, y);
        const stationary = stationaryPair(s, x, y);
        const unrendered = !s.shown && s.evaluated !== s.intent && !s.resynced;
        over = sample(s, x, y);
        if (!stillStep()) {
          return;
        }
        const next = locate(s, over, stillStep);
        if (!stillStep()) {
          return;
        }
        const valid = releasing ? releaseValid(s, eventActive) : !eventActive || eventActive();
        if (!valid || !current(s)) {
          finish(s, 'cancelled');
          return;
        }
        if (!stillStep()) {
          return;
        }
        if (
          (s.choice && !matches(s.choice, next)) ||
          (stationary &&
            !matches(stationary, next) &&
            !readyRecovery(stationary, next, unrendered) &&
            !(
              releasing &&
              !stationary.swap &&
              !stationary.reason &&
              next.reason === 'unavailable' &&
              (!next.target || sameSlot(stationary.target!, next.target))
            )) ||
          (initial && !sameDestination(initial, next))
        ) {
          finish(s, 'cancelled');
          return;
        }
        if (
          releasing &&
          (s.intent?.swap || s.intentPair || s.intent?.reason === 'denied' || next.swap)
        ) {
          // Neither a new exchange nor a free move may replace the displayed
          // exchange during release. Preserve the refusal if permission was denied.
          if (!s.intent || !matches(s.intent, next)) {
            if (!s.intent) {
              s.intent = Object.freeze({
                nodeId: s.nodeId,
                from: s.from,
                target: next.target,
                swap: null,
                reason: 'unavailable',
              });
            }
            finish(s, next.reason ?? 'unavailable');
            return;
          }
          s.x = x;
          s.y = y;
          s.revokedX = s.revokedY = undefined;
          if (!samePoint) {
            s.resynced = false;
            s.exited = false;
          }
          return { over, notified: false, step };
        }
        proposed = propose(s, x, y, next, over, stillStep, eventActive);
        if (!stillStep()) {
          return;
        }
        if (releasing && (!releaseValid(s, eventActive) || !current(s))) {
          finish(s, 'cancelled');
          return;
        }
        if (!stillStep()) {
          return;
        }
      }
    } finally {
      resolving = previousResolving;
    }
    if (deferred) {
      finishRelease(
        s,
        deferred.x,
        deferred.y,
        deferred.dragging,
        deferred.admission,
        deferred.unclassified,
        deferred.initial,
        deferred.eventActive,
      );
      return;
    }
    s.x = x;
    s.y = y;
    s.revokedX = s.revokedY = undefined;
    if (!samePoint) {
      s.resynced = false;
      s.exited = false;
    }
    if (releasing && proposed.reason) {
      s.intent = Object.freeze({
        nodeId: s.nodeId,
        from: s.from,
        target: proposed.target,
        swap: null,
        reason: proposed.reason,
      });
      finish(s, covers(s.intent, available) ? proposed.reason : 'unavailable');
      return;
    }
    if (s.resynced && !sameDestination(s.intent, proposed)) {
      s.resynced = false;
    }
    const notified = show(s, proposed, over, samePoint);
    return stillStep() ? { over, notified, step } : undefined;
  }

  function motion(
    s: Gesture,
    x: number,
    y: number,
    dragging: boolean,
    samples?: readonly PointerEvent[],
    eventActive?: () => boolean,
  ) {
    if (!current(s) || s.phase === 'released') {
      return;
    }
    try {
      return probe(s, samples, x, y)
        ? travel(s, x, y, dragging, false, undefined, eventActive)
        : undefined;
    } catch (error) {
      fail(s, error);
    }
  }

  function activeSwap(s: Gesture): PlacementPreview | undefined {
    return s.shown?.swap ? s.shown : !s.revoked && s.intent?.swap ? s.intent : undefined;
  }

  function revokeSwap(s: Gesture, moved = false): void {
    if (moved) {
      s.x = s.y = undefined;
      s.revokedX = s.revokedY = undefined;
    }
    if (s.shown?.swap || (s.intent?.swap && !s.revoked)) {
      s.shown = s.evaluated = undefined;
      s.revoked = true;
      preview.revision++;
      host.invalidate();
    }
  }

  function departed(
    s: Gesture,
    samples: readonly PointerEvent[] | undefined,
    x: number,
    y: number,
    includeFinal: boolean,
    stillStep: () => boolean,
    measured?: DOMRectReadOnly,
  ): 'cancel' | 'revoke' | 'revokeMoved' | null {
    if (!s.choice && !activeSwap(s)) {
      return null;
    }
    let rect = measured;
    const checkPoint = (cx: number, cy: number): 'cancel' | 'revoke' | 'revokeMoved' | null => {
      if (rect === undefined) {
        rect = input.rect();
        if (!stillStep()) {
          return null;
        }
      }
      const hit = locate(s, sample(s, cx, cy, rect), stillStep);
      if (!stillStep()) {
        return null;
      }
      if (s.choice && !matches(s.choice, hit)) {
        return 'cancel';
      }
      const swap = activeSwap(s);
      if (swap && !sameDestination(swap, hit)) {
        return s.x !== cx || s.y !== cy ? 'revokeMoved' : 'revoke';
      }
      return null;
    };
    if (samples) {
      for (const { clientX, clientY } of samples) {
        if (clientX === x && clientY === y) {
          continue;
        }
        const out = checkPoint(clientX, clientY);
        if (out || !stillStep()) {
          return out;
        }
      }
    }
    return includeFinal && (s.choice || activeSwap(s)) ? checkPoint(x, y) : null;
  }

  function probe(
    s: Gesture,
    samples: readonly PointerEvent[] | undefined,
    x: number,
    y: number,
  ): boolean {
    if (!samples || (!s.choice && !s.shown?.swap)) {
      return true;
    }
    const step = s.step;
    const stillStep = () => currentStep(s, step);
    const out = departed(s, samples, x, y, false, stillStep);
    if (!stillStep()) {
      return false;
    }
    if (out === 'cancel') {
      finish(s, 'cancelled');
      return false;
    }
    if (out === 'revoke' || out === 'revokeMoved') {
      revokeSwap(s, out === 'revokeMoved');
      return stillStep();
    }
    return true;
  }

  function press(
    event: object,
    details: MousePress,
    hit: PickResult,
    x: number,
    y: number,
    rect: DOMRectReadOnly,
    keepHover?: () => boolean,
  ): PointerAction | undefined {
    if (details.pointerType !== 'mouse' || !details.isPrimary || details.shiftKey) {
      if (gesture) {
        input.abandon(details.pointerId);
      }
      cancel();
      return;
    }
    let s: Gesture;
    if (gesture) {
      const pre = capturedPresses?.get(event);
      if (pre) {
        capturedPresses!.delete(event);
      }
      if (
        gesture.phase !== 'armed' ||
        (moving === gesture && gesture.intent?.swap) ||
        (pre && (pre.token !== gesture.token || pre.step !== gesture.step))
      ) {
        input.abandon(details.pointerId);
        cancel();
        return;
      }
      s = gesture;
      s.phase = 'choice';
      s.pointer = details.pointerId;
      const step = ++s.step;
      const stillStep = () => currentStep(s, step);
      const previousResolving = resolving;
      resolving = s;
      let samePoint: boolean;
      let proposed: Destination;
      let over: SurfaceSample | null;
      try {
        try {
          const pressed = { x, y, hit, rect };
          const initial = locate(s, pressed, stillStep);
          if (!stillStep()) {
            return;
          }
          if (pre && !sameDestination(pre.initial, initial)) {
            finish(s, 'cancelled');
            return;
          }
          samePoint = sameCoords(s, details.clientX, details.clientY);
          const stationary = stationaryPair(s, details.clientX, details.clientY);
          const unrendered = !s.shown && s.evaluated !== s.intent && !s.resynced;
          if (
            stationary &&
            !matches(stationary, initial) &&
            !readyRecovery(stationary, initial, unrendered)
          ) {
            finish(s, 'cancelled');
            return;
          }
          // Authorize the pair once, then resample after every host callback
          // has returned. A free or blocked slot still checks just the source.
          proposed = propose(s, details.clientX, details.clientY, initial, pressed, stillStep);
          if (!stillStep()) {
            return;
          }
          const blocked = initial.swap ? undefined : host.checkMove(s.nodeId);
          if (blocked) {
            if (current(s)) {
              finish(s, blocked);
            }
            return;
          }
          if (!stillStep()) {
            return;
          }
          if (!keepHover || keepHover()) {
            input.remember(details.clientX, details.clientY);
          } else {
            input.remember(details.clientX, details.clientY, undefined, true);
          }
          over = sample(s, details.clientX, details.clientY);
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
        } finally {
          resolving = previousResolving;
        }
        s.x = details.clientX;
        s.y = details.clientY;
        s.revokedX = s.revokedY = undefined;
        if (!samePoint) {
          s.resynced = false;
        }
        s.exited = false;
        show(s, proposed, over, samePoint);
      } catch (error) {
        fail(s, error);
      }
      if (!stillStep()) {
        return;
      }
      s.choice = s.intent!;
    } else {
      const expected = capturedSources?.get(event);
      if (expected !== undefined) {
        capturedSources!.delete(event);
        if (
          hit.kind !== 'node' ||
          expected.sceneId !== sceneIdOf(host.scene()) ||
          expected.sourceId !== hit.id
        ) {
          return;
        }
      }
      if (hit.kind !== 'node' || !host.scene()?.placement) {
        return;
      }
      const started = start(hit.id, details, { x, y }, rect);
      if (typeof started === 'string') {
        return;
      }
      s = started;
    }
    return {
      blocksTap: s.phase === 'choice',
      move(x, y, dragging, samples, eventActive) {
        motion(s, x, y, dragging, samples, eventActive);
      },
      missMove() {
        if (!current(s) || s.phase === 'released') {
          return false;
        }
        if (s.phase === 'choice') {
          finish(s, 'cancelled');
          return false;
        }
        revokeSwap(s);
        return current(s);
      },
      captureRelease(event, snapshot, rect) {
        const admission =
          snapshot && snapshot.token === s.token
            ? snapshot
            : { token: 0, step: -1, revision: -1, shown: false };
        if (current(s) && s.phase !== 'released' && admission.token === s.token) {
          const step = s.step;
          const stillStep = () => currentStep(s, step);
          const previousResolving = resolving;
          resolving = s;
          try {
            try {
              const { clientX: x, clientY: y } = event;
              let initial: Destination | undefined;
              if (s.phase !== 'pressed' || authorizing === s || s.x !== x || s.y !== y) {
                initial = locate(s, sample(s, x, y, rect), stillStep);
              }
              if (initial && stillStep()) {
                const hidden = !s.releaseFailed && sourceHidden(s, initial, stillStep, rect);
                if (stillStep()) {
                  capturedInitial = { admission, initial };
                  if (hidden) {
                    s.releaseFailed = { reason: 'unavailable', target: initial.target };
                  }
                }
              }
            } finally {
              resolving = previousResolving;
            }
          } catch (error) {
            fail(s, error);
          }
        }
        return admission;
      },
      checkRelease(x, y, rect) {
        if (!current(s) || s.phase === 'released') {
          return;
        }
        const step = s.step;
        const stillStep = () => currentStep(s, step);
        const previousResolving = resolving;
        resolving = s;
        try {
          try {
            if (s.choice || activeSwap(s)) {
              const out = departed(s, undefined, x, y, true, stillStep, rect);
              if (!stillStep()) {
                return;
              }
              if (out === 'cancel') {
                finish(s, 'cancelled');
              } else if (out === 'revoke' || out === 'revokeMoved') {
                revokeSwap(s, out === 'revokeMoved');
              } else if (
                s.choice &&
                !s.choice.swap &&
                !s.choice.reason &&
                !s.releaseFailed &&
                sourceHidden(s, s.choice, stillStep, rect)
              ) {
                s.releaseFailed = { reason: 'unavailable', target: s.choice.target };
              }
              return;
            }
            if ((s.phase === 'drag' || s.phase === 'pressed') && !s.releaseFailed) {
              const hit = locate(s, sample(s, x, y, rect), stillStep);
              if (!stillStep()) {
                return;
              }
              const stationary = stationaryPair(s, x, y);
              if (
                (stationary &&
                  !matches(stationary, hit) &&
                  !(
                    !stationary.swap &&
                    !stationary.reason &&
                    hit.reason === 'unavailable' &&
                    (!hit.target || sameSlot(stationary.target!, hit.target))
                  )) ||
                (capturedInitial && !sameDestination(capturedInitial.initial, hit))
              ) {
                s.releaseFailed = { reason: 'cancelled', target: null };
              } else if (hit.reason) {
                s.releaseFailed = { reason: hit.reason, target: hit.target };
              } else if (hit.swap) {
                s.releaseInitial = hit;
              } else if (sourceHidden(s, hit, stillStep, rect)) {
                s.releaseFailed = { reason: 'unavailable', target: hit.target };
              }
            }
          } finally {
            resolving = previousResolving;
          }
        } catch (error) {
          fail(s, error);
        }
      },
      release(
        x,
        y,
        dragging,
        admission,
        hoverMode = 'remember',
        unclassified = false,
        eventActive,
        choiceRadius,
        onRemember,
      ) {
        if (gesture !== s || s.phase === 'released') {
          return undefined;
        }
        s.pointer = undefined;
        if (!current(s)) {
          finish(s, 'cancelled');
          return undefined;
        }
        if (choiceRadius) {
          s.choiceRadius = choiceRadius;
        }
        // A pressed choice must stay on the same target throughout the
        // trip, including when its destination is free.
        if (
          (s.phase === 'choice' && (moving === s || unclassified)) ||
          (admission &&
            (admission.token !== s.token ||
              admission.step !== s.step ||
              admission.revision !== preview.revision))
        ) {
          finish(s, 'cancelled');
          return;
        }
        if (s.phase === 'pressed' && !dragging) {
          const remembered =
            hoverMode !== 'skip' ? input.remember(x, y, undefined, true) : undefined;
          if (hoverMode !== 'skip') {
            onRemember?.(undefined);
          }
          detach();
          return hoverMode === 'remember' ? remembered : undefined;
        }
        s.moved = true;
        let remembered: number | undefined;
        if (hoverMode === 'remember') {
          remembered = input.remember(x, y);
          onRemember?.(remembered);
        } else if (hoverMode === 'position') {
          input.remember(x, y, undefined, true);
          onRemember?.(undefined);
        }
        let initial: Destination | undefined;
        if (admission && capturedInitial?.admission === admission) {
          initial = capturedInitial.initial;
          capturedInitial = undefined;
        } else if (s.releaseInitial) {
          initial = s.releaseInitial;
        }
        if (authorizing === s) {
          if (pendingRelease?.gesture !== s) {
            if (!initial) {
              const step = s.step;
              const stillStep = () => currentStep(s, step);
              try {
                initial = locate(s, sample(s, x, y), stillStep);
              } catch (error) {
                fail(s, error);
              }
              if (!stillStep() || pendingRelease?.gesture === s) {
                return remembered;
              }
            }
            if (!checkRelease(s, eventActive)) {
              finish(s, 'cancelled');
              return remembered;
            }
            if (isReleased(s) || pendingRelease?.gesture === s) {
              return remembered;
            }
            pendingRelease = {
              gesture: s,
              x,
              y,
              dragging,
              admission,
              unclassified,
              initial,
              eventActive,
            };
          }
          return remembered;
        }
        finishRelease(s, x, y, dragging, admission, unclassified, initial, eventActive);
        return remembered;
      },
    };
  }

  function runMotion(
    s: Gesture,
    event: PointerEvent,
    remember: ((event: PointerEvent) => ReleaseHoverMode) | undefined,
    body: (initialRect?: DOMRectReadOnly) => void,
    onRemember?: (sample: number) => void,
    includeResolving = false,
    measured?: DOMRectReadOnly,
    pointerId?: number,
    pointerType?: string,
  ): void {
    const previousMoving = moving;
    const nested =
      proposingSwap === s ||
      authorizing === s ||
      (previousMoving === s && (s.phase === 'choice' || !!s.intent?.swap));
    moving = s;
    const previousResolving = resolving;
    if (includeResolving) {
      resolving = s;
    }
    try {
      const step = s.step;
      const initialRect = includeResolving && !nested ? (measured ?? input.rect()) : undefined;
      if (includeResolving && !currentStep(s, step)) {
        return;
      }
      // Register the physical sample before capture, geometry or
      // coalesced reads can deliver a newer hover or end the gesture.
      const type = pointerType ?? event.pointerType;
      const id = pointerId ?? event.pointerId;
      if (type === 'mouse' && (id === s.pointer || (nested && s.phase === 'armed'))) {
        const mode = remember ? remember(event) : 'remember';
        if (!currentStep(s, step)) {
          return;
        }
        if (mode !== 'skip') {
          s.moved = true;
          const x = event.clientX;
          const y = event.clientY;
          if (mode === 'position') {
            input.remember(x, y, undefined, true, undefined, event);
          } else {
            input.remember(x, y, event, false, onRemember);
          }
          if (!currentStep(s, step)) {
            return;
          }
        }
      }
      if (nested) {
        finish(s, 'cancelled');
        return;
      }
      body(initialRect);
    } catch (error) {
      fail(s, error);
    } finally {
      if (includeResolving) {
        resolving = previousResolving;
      }
      moving = previousMoving;
    }
  }

  function sameFrame(before: SourceSnapshot | null, scene: ExplicitSceneBinding): boolean {
    if (
      !before ||
      before.scene !== scene ||
      before.frameId !== input.frameId() ||
      before.shapeRevision !== input.shapeRevision()
    ) {
      return false;
    }
    const regions = host.regions();
    if (before.regions !== regions || (regions?.revision ?? -1) !== before.regionRevision) {
      return false;
    }
    const camera = input.presented();
    return (
      camera !== null &&
      camera.mode === before.mode &&
      camera.zoom === before.zoom &&
      camera.centerU === before.centerU &&
      camera.centerV === before.centerV &&
      camera.widthCss === before.widthCss &&
      camera.heightCss === before.heightCss
    );
  }

  return {
    // Capture checks, layout and coalesced events can all dispatch another
    // input before we know whether this trip left the displayed pair.
    guardMotion(handle, remember, onRemember) {
      return (event) => {
        const s = gesture;
        if (!s) {
          return handle(event);
        }
        runMotion(
          s,
          event,
          remember,
          () => handle(event),
          onRemember ? (sample) => onRemember(event, sample) : undefined,
        );
      };
    },
    get active() {
      return !!gesture;
    },
    get canEdit() {
      return !!host.scene()?.placement;
    },
    get tracksMove() {
      return (
        !!gesture &&
        (!!gesture.choice ||
          !!activeSwap(gesture) ||
          proposingSwap === gesture ||
          authorizing === gesture)
      );
    },
    get token() {
      return gesture ? gesture.token : 0;
    },
    begin,
    press,
    cancel,
    missMove() {
      if (gesture && gesture.phase === 'armed' && current(gesture)) {
        revokeSwap(gesture);
      }
    },
    snapshotRelease() {
      const s = gesture;
      return s
        ? {
            token: s.token,
            step: s.step,
            revision: preview.revision,
            shown: moving !== s && !!s.intent?.swap && s.shown === s.intent,
          }
        : null;
    },
    snapshotFrame() {
      const scene = host.scene();
      if (!scene?.placement) {
        return null;
      }
      const camera = input.presented();
      if (!camera) {
        return null;
      }
      const regions = host.regions();
      return {
        scene,
        regions,
        regionRevision: regions?.revision ?? -1,
        frameId: input.frameId(),
        shapeRevision: input.shapeRevision(),
        mode: camera.mode,
        zoom: camera.zoom,
        centerU: camera.centerU,
        centerV: camera.centerV,
        widthCss: camera.widthCss,
        heightCss: camera.heightCss,
      };
    },
    capturePress(event, measured, before) {
      const s = gesture;
      if (!s || s.phase !== 'armed' || !current(s)) {
        return false;
      }
      const step = s.step;
      const stillStep = () => currentStep(s, step);
      const previousResolving = resolving;
      resolving = s;
      let initial: Destination | undefined;
      try {
        if (!sameFrame(before, s.scene) || !stillStep()) {
          return false;
        }
        const over = sample(s, event.clientX, event.clientY, measured);
        if (!over || !stillStep() || !sameFrame(before, s.scene) || !stillStep()) {
          return false;
        }
        initial = locate(s, over, stillStep);
        if (!stillStep() || !sameFrame(before, s.scene) || !stillStep()) {
          return false;
        }
      } finally {
        resolving = previousResolving;
      }
      if (!stillStep()) {
        return false;
      }
      (capturedPresses ??= new WeakMap()).set(event, { token: s.token, step, initial });
      return true;
    },
    captureSource(event, measured, before, allowDrag) {
      if (gesture) {
        return;
      }
      const scene = host.scene();
      if (!scene?.placement) {
        return;
      }
      const sceneId = sceneIdOf(scene);
      const sources = (capturedSources ??= new WeakMap());
      sources.set(event, { sceneId, hitKind: null, hitId: null, sourceId: null });
      if (!sameFrame(before, scene)) {
        return;
      }
      const canDrag = allowDrag && input.canPick();
      if (gesture || scene !== host.scene() || !scene.placement || !sameFrame(before, scene)) {
        return;
      }
      const over = input.sample(event.clientX, event.clientY, undefined, undefined, measured);
      if (
        gesture ||
        !over ||
        scene !== host.scene() ||
        !scene.placement ||
        !sameFrame(before, scene)
      ) {
        return;
      }
      const hitKind = over.hit.kind;
      const hitId = over.hit.kind !== 'background' ? over.hit.id : null;
      let sourceId: string | null = null;
      if (canDrag && over.hit.kind === 'node') {
        const afterCamera = input.view();
        if (
          afterCamera &&
          input.canPick() &&
          input.exposed(afterCamera, over.x, over.y, false, over.rect) !== null &&
          !gesture &&
          scene === host.scene() &&
          scene.placement &&
          sameFrame(before, scene)
        ) {
          const afterRegions = host.regions();
          const rank = scene.targets.slots.get(over.hit.id)! - scene.targets.containerCount;
          if (
            !afterRegions ||
            (!afterRegions.targets.unsupported && concrete(afterRegions, rank))
          ) {
            sourceId = over.hit.id;
          }
        }
      }
      if (!gesture && scene === host.scene() && scene.placement && sameFrame(before, scene)) {
        sources.set(event, { sceneId, hitKind, hitId, sourceId });
      }
    },
    matchesCapturedHit(event, hit) {
      const expected = capturedSources?.get(event);
      if (expected === undefined) {
        return true;
      }
      const ok =
        expected.sceneId === sceneIdOf(host.scene()) &&
        expected.hitKind === hit.kind &&
        expected.hitId === (hit.kind !== 'background' ? hit.id : null);
      if (!ok) {
        capturedSources!.delete(event);
      }
      return ok;
    },
    captureMove(event, pointerId, pointerType, remember, beforeProbe, onRemember, measured) {
      const s = gesture;
      if (
        !s ||
        !current(s) ||
        s.phase === 'released' ||
        pointerType !== 'mouse' ||
        (s.phase !== 'armed' && pointerId !== s.pointer)
      ) {
        return;
      }
      const nested =
        proposingSwap === s ||
        authorizing === s ||
        (moving === s && (s.phase === 'choice' || !!s.intent?.swap));
      if (
        !nested &&
        ((!s.choice && !activeSwap(s)) || (s.phase === 'armed' && event.buttons !== 0))
      ) {
        return;
      }
      runMotion(
        s,
        event,
        remember,
        (initialRect) => {
          const step = s.step;
          const stillStep = () => currentStep(s, step);
          if (s.phase === 'armed' && event.buttons !== 0) {
            return;
          }
          if (!stillStep()) {
            return;
          }
          const { clientX: x, clientY: y } = event;
          const samples = event.getCoalescedEvents?.();
          if (!stillStep()) {
            return;
          }
          const out = departed(s, samples, x, y, true, stillStep, initialRect);
          if (!stillStep() || (beforeProbe && !beforeProbe()) || !stillStep()) {
            return;
          }
          if (out === 'cancel') {
            finish(s, 'cancelled');
          } else if (out === 'revoke' || out === 'revokeMoved') {
            revokeSwap(s, out === 'revokeMoved');
          }
        },
        onRemember,
        true,
        measured,
        pointerId,
        pointerType,
      );
    },
    detach: () => detach('cancelled'),
    release(renderer: MarkerBackend) {
      overlay?.(renderer);
      overlay = undefined;
    },
    hover(x, y, allowed, samples, eventActive) {
      const s = gesture;
      if (s?.phase === 'armed') {
        if (allowed) {
          const sampled = motion(s, x, y, false, samples, eventActive);
          if (sampled?.over && !sampled.notified && current(s)) {
            return sampled.over.hit;
          }
        } else {
          s.step++;
          const samePoint =
            Boolean(s.intentPair || s.exited || (s.intent?.target && !s.intent.reason)) &&
            sameCoords(s, x, y);
          if (!samePoint) {
            s.x = s.y = undefined;
            s.revokedX = s.revokedY = undefined;
          }
          s.exited = samePoint;
          s.resynced = false;
          show(s, OUTSIDE, undefined, samePoint);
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
      drewHint = false;
      const s = gesture;
      prepared = undefined;
      preparedIntent = undefined;
      if (s && current(s)) {
        try {
          if (
            (s.phase !== 'released' || (releaseValid(s, s.releaseEventActive) && current(s))) &&
            participantVisible(input, s, camera, view, detail, () => current(s), true)
          ) {
            if (s.revoked) {
              prepared = s;
              if (markerCost(false, true, false) <= budget) {
                overlay ??= createPlacementOverlay();
                const hint = overlay(renderer, camera, s.origin, undefined, true, false);
                drewHint = !!hint;
                return hint;
              }
            } else {
              const intent = s.intent;
              if (
                !intent?.target ||
                intent.reason ||
                (openSlot(s, intent.target, view) &&
                  (intent.swap
                    ? pairVisible(
                        s,
                        intent.swap,
                        () => current(s) && s.intent === intent,
                        view,
                        detail,
                        true,
                      )
                    : targetVisible(
                        s,
                        intent.target,
                        () => current(s) && s.intent === intent,
                        true,
                      )))
              ) {
                prepared = s;
                preparedIntent = intent;
                const to =
                  intent?.target && (!intent.reason || openSlot(s, intent.target, view))
                    ? s.model.world(intent.target)
                    : undefined;
                if (intent && markerCost(!!to, !!intent.reason, !!intent.swap) <= budget) {
                  overlay ??= createPlacementOverlay();
                  const hint = overlay(
                    renderer,
                    camera,
                    s.origin,
                    to,
                    !!intent.reason,
                    !!intent.swap,
                  );
                  drewHint = !!hint;
                  return hint;
                }
              }
            }
          }
        } catch (error) {
          prepared = undefined;
          preparedIntent = undefined;
          drewHint = false;
          try {
            if (!gesture || gesture === s) {
              overlay?.(renderer);
            }
          } catch {
            // Preserve the original failure.
          }
          fail(s, error);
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
          gesture.shown = undefined;
          gesture.evaluated = undefined;
        } else if (preparedIntent) {
          gesture.evaluated = preparedIntent;
          gesture.shown = drewHint ? preparedIntent : undefined;
        }
      }
      prepared = preparedIntent = undefined;
    },
    flush() {
      const s = gesture;
      if (!s) {
        return;
      }
      if (
        !current(s) ||
        (s.phase === 'released' && resolving !== s && !checkRelease(s, s.releaseEventActive))
      ) {
        finish(s, 'cancelled');
      } else if (s.revoked && resolving !== s) {
        s.revokedX = s.x;
        s.revokedY = s.y;
        s.x = s.y = undefined;
        s.revoked = false;
        s.intent = Object.freeze({
          nodeId: s.nodeId,
          from: s.from,
          target: null,
          swap: null,
          reason: 'outside',
        });
        s.intentPair = true;
        s.evaluated = s.intent;
        s.shown = covers(s.intent, available) ? s.intent : undefined;
        preview.revision++;
        report(s);
      } else if (s.evaluated === s.intent && s.intent && resolving !== s) {
        // A later detail cut or a control can hide the stationary target
        // without pointer travel. Losing a valid target ends this attempt,
        // while a blocked or outside preview resyncs to what is visible now.
        const intent = s.intent;
        if (s.phase !== 'released' && !s.exited && s.x !== undefined && s.y !== undefined) {
          try {
            const step = s.step;
            const over = sample(s, s.x, s.y);
            const hit = locate(s, over, () => currentStep(s, step) && s.intent === intent);
            if (!current(s) || intent !== s.intent) {
              return;
            }
            if (currentStep(s, step)) {
              if (!matches(intent, hit)) {
                if (
                  !intent.reason ||
                  (s.intentPair && !hit.reason) ||
                  s.phase === 'choice' ||
                  s.resynced
                ) {
                  finish(s, 'cancelled');
                } else {
                  s.resynced = true;
                  const proposed = propose(
                    s,
                    s.x,
                    s.y,
                    hit,
                    over,
                    () => currentStep(s, step) && s.intent === intent,
                  );
                  if (currentStep(s, step)) {
                    show(s, proposed);
                  }
                }
                return;
              }
              s.resynced = false;
            }
          } catch (error) {
            fail(s, error);
          }
        }
        report(s);
        if (current(s) && !intent.swap) {
          accept(s);
        }
      }
    },
  };
}
