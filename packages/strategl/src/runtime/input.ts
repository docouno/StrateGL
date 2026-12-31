import {
  dispatchInput,
  getNativeInput,
  type ActiveController,
  type HoverSettle,
} from '../interaction/controller.js';
import type { PickResult } from '../interaction/pick.js';
import { getControllerTargetIndex, isResident } from '../interaction/target-index.js';
import type { CameraView, ViewportCamera } from '../viewport/camera.js';
import {
  attachNavigation,
  TAP_RADIUS_CSS,
  type ChoiceRadius,
  type MousePress,
  type PointerAction,
} from '../viewport/navigation.js';
import {
  acceptsSurfacePointer,
  pathHasControl,
  type SurfaceKeys,
} from '../viewport/surface-events.js';
import type { AssemblyDetail } from '../world/types.js';
import { createPlacementInput, type PlacementHost } from './placement-input.js';
import type { Previews } from './previews.js';

type HitSource = 'displayed' | 'pressed' | 'candidate';

interface RuntimeInputOptions {
  readonly canvas?: HTMLCanvasElement;
  readonly controller: ActiveController;
  readonly placement: PlacementHost;
  size(this: void): { readonly width: number; readonly height: number };
  scale(this: void): { readonly x: number; readonly y: number } | null;
  zoomAt(this: void, xCss: number, yCss: number, factor: number): void;
  pinchAt?(
    this: void,
    xCss: number,
    yCss: number,
    factor: number,
    dxCss: number,
    dyCss: number,
    beforeInvalidate?: (zoom: number) => void,
  ): void;
  view(this: void): CameraView | null;
  displayedView?(this: void): CameraView | null;
  presentedView(this: void): CameraView | null;
  frameId(this: void): number;
  shapeRevision(this: void): number;
  canResolve(): boolean;
  canPick(this: void): boolean;
  readonly previews: Pick<Previews, 'contains' | 'exposedPixel'>;
  resolve(
    source: HitSource,
    xCss: number,
    yCss: number,
    needsHit?: (id: string | null) => boolean,
    detail?: AssemblyDetail,
  ): PickResult | null;
}

interface Press {
  readonly x: number;
  readonly y: number;
  readonly generation: number;
  readonly kind: PickResult['kind'];
  readonly changed: (id: string | null) => boolean;
  readonly action: PointerAction | undefined;
}

interface Tap {
  readonly press: Press;
  readonly x: number;
  readonly y: number;
  readonly toggle: boolean;
}

type Hover = PickResult | null | undefined;

interface RuntimeInput {
  readonly placement: ReturnType<typeof createPlacementInput>;
  readonly trackingPress: boolean;
  readonly hoverPending: boolean;
  readonly hoverPreparedIntact: boolean;
  recordHover(id: string | null | undefined, settle?: HoverSettle, hidden?: boolean): void;
  prepareHover(candidate: CameraView, detail: AssemblyDetail, visibilityChanged: boolean): Hover;
  commitHover(): void;
  discardHover(): void;
  commit(): void;
  commitMove(notify: () => void): void;
  detach(resetPress: boolean, pending: (() => void)[]): void;
  flush(refresh?: boolean): void;
  reset(clearPointer?: boolean): void;
  dispose(): void;
}

function targetId(hit: PickResult | null): string | null {
  return hit && hit.kind !== 'background' ? hit.id : null;
}

export function attachRuntimeInput(
  surface: HTMLElement,
  camera: Pick<ViewportCamera, 'widthCss' | 'heightCss' | 'zoom' | 'panBy' | 'zoomAt'>,
  options: RuntimeInputOptions,
  keys: SurfaceKeys,
): RuntimeInput {
  const hostWindow = surface.ownerDocument.defaultView;
  if (!hostWindow) {
    throw new Error('Viewport requires a document with a window');
  }
  const view = hostWindow;
  const { controller } = options;
  const taps: Tap[] = [];
  const local = { x: 0, y: 0 };
  const pixel = { x: 0, y: 0, marginX: 0, marginY: 0 };
  const elements: EventTarget[] = [];
  let disposed = false;
  let generation = 0;
  let draining = false;
  let pointerKnown = false;
  let captureMoves: WeakSet<PointerEvent> | undefined;
  let capturedTapHits:
    | WeakMap<
        PointerEvent,
        {
          readonly generation: number;
          readonly kind: PickResult['kind'] | null;
          readonly id: string | null;
        }
      >
    | undefined;
  let motionToken = -1;
  let pointerX = 0;
  let pointerY = 0;
  const native = getNativeInput(controller);
  const { hover } = native;
  let proposed: string | null | undefined;
  let hoverSample = 0;
  let motionSeq = 0;
  let settledHoverSample = 0;
  let preparedHoverRevision = -1;
  let preparedHoverSample = -1;
  let preparedHoverMotion = -1;
  // 0: none, 1: exitSettled, 2: revokedExit, 3: liveExit, 4: hit, 5: restore, 6: sameHit
  let preparedHoverKind: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 0;
  let preparedHoverRevoked = false;
  let publishingSample = -1;
  let proposalSample = -1;
  let proposalTarget: string | null | undefined;
  let proposalPreserved = false;
  let previewSample = -1;
  let activeEvent: PointerEvent | undefined;
  let activeEventSample = -1;
  let activeEventToken: number | undefined;
  let sampleEventRef: WeakRef<PointerEvent> | undefined;
  let sampleEventId = -1;
  let sampleEventMode: 0 | 1 | 2 = 0;
  let sampleEventToken = -1;
  let tentativeBlocked = false;

  function clearPreparedHover(): void {
    preparedHoverRevision = -1;
    preparedHoverSample = -1;
    preparedHoverMotion = -1;
    preparedHoverKind = 0;
    preparedHoverRevoked = false;
  }

  function isActiveEventBlocking(): boolean {
    return Boolean(
      !disposed && activeEvent && activeEventSample === hoverSample && activeEvent.defaultPrevented,
    );
  }

  function peekHoverBlock(): 0 | 1 | 2 | 3 | 4 {
    if (isActiveEventBlocking()) {
      return 1;
    }
    if (!pointerKnown) {
      return hover.pending ? 2 : 3;
    }
    if (tentativeBlocked && sampleEventId === hoverSample) {
      return 4;
    }
    if (
      sampleEventId === hoverSample &&
      sampleEventMode === 0 &&
      sampleEventRef?.deref()?.defaultPrevented
    ) {
      const owned = hover.revision - generation === sampleEventToken;
      const pending = owned ? needsHover(null) : settledHoverSample !== hoverSample;
      return pending ? 2 : 3;
    }
    return 0;
  }

  function armBlockedExit(): boolean {
    if (needsHover(null)) {
      settledHoverSample = -1;
      hover.pending = true;
      if (proposalSample !== -1) {
        if (proposalTarget !== null) {
          proposalPreserved = true;
        } else {
          clearProposal();
        }
      }
      return true;
    }
    if (
      preparedHoverRevision === hover.revision &&
      preparedHoverSample === hoverSample &&
      preparedHoverMotion === motionSeq &&
      preparedHoverKind >= 4
    ) {
      preparedHoverRevoked = true;
    }
    settledHoverSample = hoverSample;
    syncProposal(hoverSample);
    hover.pending = false;
    return false;
  }

  function revokeBlockedPointer(owned: boolean, armOwned: boolean): boolean {
    pointerKnown = false;
    tentativeBlocked = false;
    if (owned) {
      if (armOwned) {
        return armBlockedExit();
      }
    } else {
      hover.pending = settledHoverSample !== hoverSample;
    }
    return false;
  }

  function wakeBlockedHover(): void {
    if (!disposed && !pointerKnown && hover.pending && needsHover(null)) {
      options.placement.invalidate();
    }
  }

  function trackEvent(
    event: PointerEvent,
    sample: number,
    mode: 0 | 1 | 2 = 0,
    token?: number,
  ): void {
    if (disposed || event.type === 'pointerdown' || sample !== hoverSample) {
      return;
    }
    const prev = sampleEventRef?.deref();
    let armed = false;
    let rearmTentative = false;
    if (prev !== event) {
      rearmTentative =
        sampleEventId === hoverSample &&
        tentativeBlocked &&
        pointerKnown &&
        (hover.revision - generation === sampleEventToken ||
          hover.pending ||
          settledHoverSample !== hoverSample);
      if (sampleEventId === hoverSample && sampleEventMode === 0 && prev?.defaultPrevented) {
        const owned = hover.revision - generation === sampleEventToken;
        armed =
          revokeBlockedPointer(owned, pointerKnown) ||
          (!isActiveEventBlocking() && !pointerKnown && hover.pending);
      }
      tentativeBlocked = false;
      sampleEventToken = token ?? hover.revision - generation;
    } else if (mode === 0) {
      tentativeBlocked = false;
    }
    sampleEventRef = new WeakRef(event);
    sampleEventId = sample;
    sampleEventMode = mode;
    if (mode === 0 && event.defaultPrevented) {
      const owned = hover.revision - generation === sampleEventToken;
      armed =
        revokeBlockedPointer(owned, pointerKnown) ||
        (!isActiveEventBlocking() && !pointerKnown && hover.pending) ||
        armed;
    }
    if (armed) {
      wakeBlockedHover();
    } else if (rearmTentative && pointerKnown) {
      hover.pending = true;
      options.placement.invalidate();
    }
  }

  function clearTrackedEvent(): void {
    sampleEventRef = undefined;
    sampleEventId = -1;
    sampleEventMode = 0;
    sampleEventToken = -1;
    tentativeBlocked = false;
  }

  function confirmEvent(event: PointerEvent): boolean {
    if (sampleEventRef?.deref() === event) {
      sampleEventMode = 0;
      if (sampleEventId === hoverSample && (tentativeBlocked || event.defaultPrevented)) {
        const owned = hover.revision - generation === sampleEventToken;
        const armed = revokeBlockedPointer(owned, pointerKnown && event.defaultPrevented);
        clearTrackedEvent();
        return (
          armed ||
          (!isActiveEventBlocking() && !pointerKnown && hover.pending && event.defaultPrevented)
        );
      }
      tentativeBlocked = false;
    }
    return false;
  }

  function untrackEvent(event: PointerEvent): void {
    if (sampleEventRef?.deref() === event) {
      const wasBlocked = tentativeBlocked && sampleEventId === hoverSample;
      const eventToken = sampleEventToken;
      clearTrackedEvent();
      if (
        wasBlocked &&
        !disposed &&
        pointerKnown &&
        (hover.revision - generation === eventToken ||
          hover.pending ||
          settledHoverSample !== hoverSample)
      ) {
        hover.pending = true;
        refreshHover();
        if (!disposed && hover.pending) {
          options.placement.invalidate();
        }
      }
    }
  }

  function untrackTentative(event: PointerEvent): boolean {
    if (sampleEventMode !== 0 && sampleEventRef?.deref() === event) {
      untrackEvent(event);
      return true;
    }
    return false;
  }

  function watchEvent<T>(
    event: PointerEvent,
    sample: number,
    run: () => T,
    token?: number | null,
  ): T {
    const prevEvent = activeEvent;
    const prevSample = activeEventSample;
    const prevToken = activeEventToken;
    activeEvent = event;
    activeEventSample = sample;
    activeEventToken =
      token === null || event.type === 'pointerdown' || event.pointerType === 'touch'
        ? undefined
        : token !== undefined
          ? token
          : sampleEventRef?.deref() === event && sampleEventId === sample
            ? sampleEventToken
            : undefined;
    try {
      return run();
    } finally {
      activeEvent = prevEvent;
      activeEventSample = prevSample;
      activeEventToken = prevToken;
    }
  }

  function syncActiveEvent(): boolean {
    if (disposed) {
      return false;
    }
    if (isActiveEventBlocking()) {
      const tracked = sampleEventRef?.deref();
      if (tracked === activeEvent && sampleEventId === hoverSample && sampleEventMode === 0) {
        revokeBlockedPointer(hover.revision - generation === sampleEventToken, pointerKnown);
      } else if (activeEventToken !== undefined) {
        revokeBlockedPointer(hover.revision - generation === activeEventToken, pointerKnown);
      } else {
        pointerKnown = false;
        tentativeBlocked = false;
      }
      return true;
    }
    if (tentativeBlocked && sampleEventId === hoverSample) {
      const tracked = sampleEventRef?.deref();
      if (tracked && navigation.isForeignEvent(tracked)) {
        clearTrackedEvent();
        return false;
      }
      return true;
    }
    if (sampleEventRef && sampleEventId === hoverSample) {
      const tracked = sampleEventRef.deref();
      if (tracked && sampleEventMode !== 0 && navigation.isForeignEvent(tracked)) {
        clearTrackedEvent();
        return false;
      }
      if (tracked?.defaultPrevented) {
        if (sampleEventMode === 0) {
          revokeBlockedPointer(hover.revision - generation === sampleEventToken, pointerKnown);
          return true;
        }
        if (sampleEventMode === 1 || hover.revision - generation !== sampleEventToken) {
          tentativeBlocked = true;
          return true;
        }
      }
    }
    return false;
  }

  function resolve(
    source: HitSource,
    x: number,
    y: number,
    needsHit?: (id: string | null) => boolean,
    detail?: AssemblyDetail,
  ): PickResult | null {
    return options.resolve(source, x, y, needsHit, detail);
  }

  function surfaceOwnsPoint(x: number, y: number): boolean {
    // Pointer capture hides the real event target. This also handles a DOM
    // control or opaque child that appeared over the canvas between frames.
    const root = surface.getRootNode();
    if (!(root instanceof view.Document || root instanceof view.ShadowRoot)) {
      return false;
    }
    let node = root.elementFromPoint(x, y);
    while (node?.shadowRoot) {
      const inner = node.shadowRoot.elementFromPoint(x, y);
      if (inner === null || inner === node) {
        break;
      }
      node = inner;
    }
    const owner = options.canvas ?? surface;
    if (!node || node !== owner) {
      return false;
    }
    elements.length = 0;
    let ancestor: Node | null = node;
    while (ancestor) {
      elements.push(ancestor);
      if (ancestor instanceof view.Element && ancestor.assignedSlot) {
        ancestor = ancestor.assignedSlot;
      } else {
        ancestor = ancestor instanceof view.ShadowRoot ? ancestor.host : ancestor.parentNode;
      }
    }
    const accepted = !pathHasControl(elements, view);
    elements.length = 0;
    return accepted;
  }

  function ownsPoint(clientX: number, clientY: number, rect: DOMRectReadOnly): boolean {
    const displayed = (options.displayedView ?? options.presentedView)();
    if (
      !displayed ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      clientX < rect.left ||
      clientX >= rect.right ||
      clientY < rect.top ||
      clientY >= rect.bottom
    ) {
      return false;
    }
    const { widthCss, heightCss } = displayed;
    const localX = ((clientX - rect.left) * widthCss) / rect.width;
    const localY = ((clientY - rect.top) * heightCss) / rect.height;
    return (
      localX >= 0 &&
      localY >= 0 &&
      localX < widthCss &&
      localY < heightCss &&
      !options.previews.contains(localX, localY, false) &&
      surfaceOwnsPoint(clientX, clientY)
    );
  }

  function allowsPoint(
    x: number,
    y: number,
    rect: DOMRectReadOnly,
    candidate?: CameraView,
    live = candidate !== undefined,
  ): boolean {
    const displayed = candidate ?? options.view();
    if (
      !displayed ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      x < rect.left ||
      x >= rect.right ||
      y < rect.top ||
      y >= rect.bottom
    ) {
      return false;
    }
    const { widthCss, heightCss } = displayed;
    const localX = ((x - rect.left) * widthCss) / rect.width;
    const localY = ((y - rect.top) * heightCss) / rect.height;
    if (
      localX < 0 ||
      localY < 0 ||
      localX >= widthCss ||
      localY >= heightCss ||
      options.previews.contains(localX, localY, live) ||
      !surfaceOwnsPoint(x, y)
    ) {
      return false;
    }
    local.x = localX;
    local.y = localY;
    return true;
  }

  function needsHover(id: string | null): boolean {
    return proposed !== id || (!controller.hoverControlled && controller.hoveredId !== id);
  }

  function clearProposal(): void {
    proposalSample = -1;
    proposalTarget = undefined;
    proposalPreserved = false;
  }

  function preserveProposal(id: string | null): boolean {
    if (
      controller.hoverControlled &&
      proposalSample !== -1 &&
      id === controller.hoveredId &&
      proposalTarget !== id
    ) {
      proposalPreserved = true;
      return true;
    }
    return false;
  }

  function syncProposal(sample: number): void {
    if (!controller.hoverControlled || proposalSample === -1) {
      clearProposal();
    } else if (proposed !== controller.hoveredId) {
      proposalSample = sample;
      proposalTarget = proposed;
      proposalPreserved = false;
    } else if (proposalTarget === controller.hoveredId) {
      clearProposal();
    } else {
      proposalPreserved = true;
    }
  }

  function publishHover(hit: PickResult | null, sample: number): void {
    const id = targetId(hit);
    if (!needsHover(id)) {
      settledHoverSample = sample;
      syncProposal(sample);
      hover.pending = settledHoverSample !== hoverSample;
      return;
    }
    // Keep an explicit exit pending until recordHover confirms publication.
    // The controller can abandon a speculative patch while reading bounds.
    hover.pending = true;
    const owner = generation;
    const previousSample = publishingSample;
    publishingSample = sample;
    try {
      dispatchInput(controller, (input) => {
        if (hit === null) {
          input.setHover(null, 'pointer');
        } else {
          input.applyHoverHit(hit);
        }
      });
    } finally {
      publishingSample = owner === generation ? previousSample : -1;
    }
  }

  function isHoverStale(owner: number, intent: number, sample: number): boolean {
    return disposed || owner !== generation || intent !== hover.revision || sample !== hoverSample;
  }

  function trackedOwnsHover(): boolean {
    return (
      !isActiveEventBlocking() &&
      !pointerKnown &&
      sampleEventId === hoverSample &&
      sampleEventMode === 0 &&
      hover.revision - generation === sampleEventToken
    );
  }

  function finishBlockedRefresh(owner: number, intent: number, sample: number): void {
    if (isHoverStale(owner, intent, sample)) {
      return;
    }
    if (trackedOwnsHover()) {
      if (options.view() && !isHoverStale(owner, intent, sample) && trackedOwnsHover()) {
        publishHover(null, sample);
      }
      return;
    }
    hover.pending = settledHoverSample !== hoverSample;
  }

  function refreshHover(): void {
    if (disposed) {
      return;
    }
    const wasKnown = pointerKnown;
    const blocked = syncActiveEvent();
    const intent = hover.revision;
    const owner = generation;
    const sample = hoverSample;
    if (disposed) {
      return;
    }
    if (blocked) {
      if (wasKnown || hover.pending) {
        finishBlockedRefresh(owner, intent, sample);
      }
      return;
    }
    if (!pointerKnown || !options.view() || isHoverStale(owner, intent, sample)) {
      return;
    }
    hover.pending = true;
    if (syncActiveEvent()) {
      finishBlockedRefresh(owner, intent, sample);
      return;
    }
    if (!allowsPoint(pointerX, pointerY, surface.getBoundingClientRect())) {
      if (syncActiveEvent()) {
        finishBlockedRefresh(owner, intent, sample);
        return;
      }
      if (!isHoverStale(owner, intent, sample)) {
        const currentView = options.view();
        if (syncActiveEvent()) {
          finishBlockedRefresh(owner, intent, sample);
          return;
        }
        if (currentView && !isHoverStale(owner, intent, sample)) {
          publishHover(null, sample);
        }
      }
      return;
    }
    const { x, y } = local;
    if (syncActiveEvent()) {
      finishBlockedRefresh(owner, intent, sample);
      return;
    }
    if (isHoverStale(owner, intent, sample)) {
      return;
    }
    const pickable = options.canPick();
    if (syncActiveEvent()) {
      finishBlockedRefresh(owner, intent, sample);
      return;
    }
    if (!pickable || isHoverStale(owner, intent, sample)) {
      // Keep the last proposal so a transient resize stays silent.
      return;
    }
    const hit = resolve('displayed', x, y, needsHover);
    if (isHoverStale(owner, intent, sample)) {
      return;
    }
    const resolvable = options.canResolve();
    if (syncActiveEvent()) {
      finishBlockedRefresh(owner, intent, sample);
      return;
    }
    if (!resolvable || isHoverStale(owner, intent, sample)) {
      return;
    }
    if (hit) {
      publishHover(hit, sample);
    } else {
      settledHoverSample = sample;
      syncProposal(sample);
      hover.pending = settledHoverSample !== hoverSample;
    }
  }

  function acceptsHover(
    event: PointerEvent,
    sample: number,
    motion = motionSeq,
    ownerGeneration = generation,
  ): boolean {
    // Navigation has already admitted the press and prevented native focus.
    const accepted = event.type === 'pointerdown' || acceptsSurfacePointer(event, view);
    if (
      !accepted &&
      !disposed &&
      generation === ownerGeneration &&
      isCurrentPointer(sample) &&
      motionSeq === motion
    ) {
      pointerKnown = false;
      if (sampleEventRef?.deref() === event) {
        clearTrackedEvent();
      }
    }
    return accepted;
  }

  function remember(
    x: number,
    y: number,
    event?: PointerEvent,
    silent = false,
    onSample?: (sample: number) => void,
    trackedEvent?: PointerEvent,
  ): number {
    if (disposed) {
      return hoverSample;
    }
    // The pending-capture check and the surface can see the same move.
    // A host hover set between them already owns this sample.
    if (event) {
      if (event.currentTarget === view) {
        (captureMoves ??= new WeakSet()).add(event);
      } else if (captureMoves?.delete(event)) {
        return hoverSample;
      }
      motionToken = hover.revision - generation;
    }
    // A new graph starts without a pointer. Explicit scenes retain the
    // pointer across replacements, including a move or exit before draw.
    const index = getControllerTargetIndex(controller);
    if (index?.view === null && !isResident(index.snapshot)) {
      return hoverSample;
    }
    if (silent) {
      if (
        !pointerKnown &&
        proposed === undefined &&
        settledHoverSample === hoverSample &&
        !hover.pending
      ) {
        proposed = controller.hoveredId;
      }
      motionSeq++;
      pointerKnown = true;
      pointerX = x;
      pointerY = y;
      const currentEvent = trackedEvent ?? activeEvent;
      if (sampleEventRef && (!currentEvent || sampleEventRef.deref() !== currentEvent)) {
        clearTrackedEvent();
      }
      return hoverSample;
    }
    hoverSample++;
    motionSeq++;
    pointerKnown = true;
    pointerX = x;
    pointerY = y;
    hover.pending = true;
    const sample = hoverSample;
    const motion = motionSeq;
    const ownerGeneration = generation;
    onSample?.(sample);
    if (event) {
      trackEvent(event, sample);
    } else {
      clearTrackedEvent();
    }
    if (event) {
      acceptsHover(event, sample, motion, ownerGeneration);
    }
    return sample;
  }

  function keepHoverAt(revision: number, sample: number): () => boolean {
    return () => hover.revision === revision && hoverSample === sample;
  }

  function startTap(
    event: PointerEvent,
    details: MousePress,
    rect: DOMRectReadOnly,
    expectedToken?: number,
    hoverRevision = hover.revision,
    sample = hoverSample,
  ): Press | null {
    const { x, y } = local;
    if (
      !options.canResolve() ||
      getControllerTargetIndex(controller)?.view?.unsupported ||
      (expectedToken !== undefined && placement.token !== expectedToken)
    ) {
      return null;
    }
    // Navigation drops a replaced scene's contact. A shape edit alone
    // still permits panning but leaves no reliable tap target.
    const owner = generation;
    const hit = resolve('displayed', x, y);
    if (
      !hit ||
      owner !== generation ||
      !options.canResolve() ||
      !navigation.starting(details.pointerId) ||
      (expectedToken !== undefined && placement.token !== expectedToken) ||
      (!placement.active && !placement.matchesCapturedHit(event, hit))
    ) {
      return null;
    }
    const capturedTap = capturedTapHits?.get(event);
    if (capturedTap) {
      capturedTapHits!.delete(event);
    }
    const target = targetId(hit);
    if (
      capturedTap &&
      (capturedTap.generation !== owner ||
        capturedTap.kind !== hit.kind ||
        capturedTap.id !== target)
    ) {
      return null;
    }
    const action = placement.press(
      event,
      details,
      hit,
      x,
      y,
      rect,
      placement.active ? keepHoverAt(hoverRevision, sample) : undefined,
    );
    // IDs are unique across kinds in one scene. Reuse this predicate to skip
    // materializing hits while the same target stays under a held pointer.
    return {
      generation: owner,
      x: details.clientX,
      y: details.clientY,
      kind: hit.kind,
      changed: (next) => next !== target,
      action,
    };
  }

  function checkTap(press: Press, x: number, y: number, rect: DOMRectReadOnly): boolean {
    if (
      press.generation !== generation ||
      getControllerTargetIndex(controller)?.view?.unsupported
    ) {
      return false;
    }
    // A small move can leave the pointer on its original target even as
    // the next frame changes what is under the point where it went down.
    return matches(x, y) && ((x === press.x && y === press.y) || matches(press.x, press.y));

    function matches(clientX: number, clientY: number): boolean {
      if (!allowsPoint(clientX, clientY, rect)) {
        return false;
      }
      const { x, y } = local;
      if (press.generation !== generation || !options.view()) {
        return false;
      }
      // An edit during resolution saves the displayed shape for this press.
      // Retry once against it, even if an earlier edit was already pending.
      for (let attempt = 0; attempt < 2; attempt++) {
        const revision = options.shapeRevision();
        const hit = resolve('pressed', x, y, press.changed);
        if (press.generation !== generation || !options.view()) {
          return false;
        }
        if (revision === options.shapeRevision()) {
          return hit === null;
        }
      }
      return false;
    }
  }

  function drain(): void {
    if (draining || !taps.length) {
      return;
    }
    draining = true;
    let failed = false;
    let firstError: unknown;
    try {
      while (!disposed && taps.length && options.canPick()) {
        // canPick() can measure layout and synchronously clear the queue.
        const tap = taps.shift();
        if (!tap) {
          break;
        }
        const { press, x, y, toggle } = tap;
        if (press.generation !== generation) {
          continue;
        }
        const rect = surface.getBoundingClientRect();
        if (press.generation !== generation) {
          continue;
        }
        let startOk = true;
        if (x !== press.x || y !== press.y) {
          if (!allowsPoint(press.x, press.y, rect) || press.generation !== generation) {
            startOk = false;
          } else {
            const startX = local.x;
            const startY = local.y;
            if (!options.canPick()) {
              if (press.generation === generation) {
                taps.unshift(tap);
                break;
              }
              continue;
            }
            if (press.generation !== generation) {
              continue;
            }
            const startHit = resolve('displayed', startX, startY);
            startOk =
              startHit !== null &&
              press.generation === generation &&
              startHit.kind === press.kind &&
              !press.changed(targetId(startHit));
          }
        }
        if (startOk && allowsPoint(x, y, rect) && press.generation === generation) {
          const { x: localX, y: localY } = local;
          if (!options.canPick()) {
            if (press.generation === generation) {
              taps.unshift(tap);
              break;
            }
            continue;
          }
          if (press.generation !== generation) {
            continue;
          }
          const hit = resolve('displayed', localX, localY);
          if (!hit || press.generation !== generation) {
            continue;
          }
          const deferred = !options.canResolve();
          if (!deferred && hit.kind === press.kind && !press.changed(targetId(hit))) {
            try {
              dispatchInput(controller, (input) =>
                input.applyClickHit(hit, toggle ? 'toggle' : 'replace'),
              );
            } catch (error) {
              if (!failed) {
                failed = true;
                firstError = error;
              }
            }
          }
          // A pick or a later target read can invalidate the hit. Only retry
          // uncommitted input still owned by this presentation.
          if (deferred && press.generation === generation) {
            taps.unshift(tap);
            break;
          }
        }
      }
    } finally {
      draining = false;
    }
    if (failed) {
      throw firstError;
    }
  }

  function clearPress(): void {
    generation++;
    hover.revision++;
    publishingSample = -1;
    taps.length = 0;
  }

  function clearPointerLocation(): void {
    hoverSample++;
    motionSeq++;
    pointerKnown = false;
    clearTrackedEvent();
    const index = getControllerTargetIndex(controller);
    if (index?.view === null && !isResident(index.snapshot)) {
      settledHoverSample = hoverSample;
    } else {
      hover.pending = true;
    }
  }

  function isCurrentPointer(sample: number): boolean {
    return !disposed && sample === hoverSample;
  }

  function isCurrentHoverIntent(hoverToken: number, sample: number): boolean {
    return isCurrentPointer(sample) && hoverToken === hover.revision - generation;
  }

  function exitHover(
    notifyPlacement: boolean,
    hoverToken: number,
    sample: number,
    x: number,
    y: number,
  ): void {
    if (isCurrentHoverIntent(hoverToken, sample)) {
      hover.pending = true;
    }
    let failed = false;
    let primary: unknown;
    if (notifyPlacement) {
      try {
        placement.hover(x, y, false);
      } catch (error) {
        failed = true;
        primary = error;
      }
    }
    if (
      isCurrentHoverIntent(hoverToken, sample) &&
      (!notifyPlacement || (options.view() && isCurrentHoverIntent(hoverToken, sample)))
    ) {
      try {
        publishHover(null, sample);
      } catch (error) {
        if (!failed) {
          failed = true;
          primary = error;
        }
      }
    }
    if (failed) {
      throw primary;
    }
  }

  const placement = createPlacementInput(options.placement, {
    view: options.view,
    presented: options.presentedView,
    frameId: options.frameId,
    canPick: options.canPick,
    shapeRevision: options.shapeRevision,
    rect: () => surface.getBoundingClientRect(),
    exposed(camera, x, y, candidate, measured, strokeCss) {
      const { widthCss, heightCss } = camera;
      if (
        x < 0 ||
        y < 0 ||
        x >= widthCss ||
        y >= heightCss ||
        !options.previews.exposedPixel(x, y, candidate, pixel, strokeCss)
      ) {
        return null;
      }
      const { x: px, y: py, marginX, marginY } = pixel;
      const { left, top, width, height } = measured ?? surface.getBoundingClientRect();
      if (strokeCss !== undefined) {
        // CSS can shrink the rendered canvas along either axis without
        // changing the camera or the drawing buffer.
        const displayed = strokeCss * Math.min(width / widthCss, height / heightCss);
        if (displayed < 1 || displayed * view.devicePixelRatio < 1) {
          return null;
        }
      }
      if (
        width <= 0 ||
        height <= 0 ||
        !surfaceOwnsPoint(left + (px * width) / widthCss, top + (py * height) / heightCss)
      ) {
        return null;
      }
      pixel.x = px;
      pixel.y = py;
      pixel.marginX = marginX;
      pixel.marginY = marginY;
      return pixel;
    },
    sample(clientX, clientY, candidate, detail, measured) {
      const owner = generation;
      const rect = measured ?? surface.getBoundingClientRect();
      if (!allowsPoint(clientX, clientY, rect, candidate)) {
        return null;
      }
      const { x, y } = local;
      if (owner !== generation || (!candidate && !options.canResolve())) {
        return null;
      }
      const hit = resolve(candidate ? 'candidate' : 'displayed', x, y, undefined, detail);
      return hit && owner === generation ? { x, y, hit, rect } : null;
    },
    owns(x, y, sample, measured) {
      // A centered resize can leave the local point unchanged. The layout
      // size must still match the frame that supplied the hit.
      return (
        options.canPick() &&
        allowsPoint(x, y, measured ?? surface.getBoundingClientRect()) &&
        local.x === sample.x &&
        local.y === sample.y
      );
    },
    remember,
    preview(deliver) {
      const previous = previewSample;
      previewSample = hoverSample;
      try {
        deliver();
      } finally {
        previewSample = previous;
      }
    },
    needsHover: (hit) => needsHover(targetId(hit)),
    focus: () => navigation.focus(),
    focused: () => navigation.focused(),
    withinRadius(span: ChoiceRadius) {
      const liveRect = surface.getBoundingClientRect();
      const size = options.size();
      if (
        liveRect.width <= 0 ||
        liveRect.height <= 0 ||
        size.width <= 0 ||
        size.height <= 0 ||
        !options.canPick()
      ) {
        return false;
      }
      const scale = options.scale();
      let sx = scale ? scale.x : size.width / liveRect.width;
      let sy = scale ? scale.y : size.height / liveRect.height;
      if (sx === span.scaleX && liveRect.width !== span.width) {
        sx = size.width / liveRect.width;
      }
      if (sy === span.scaleY && liveRect.height !== span.height) {
        sy = size.height / liveRect.height;
      }
      const dx = span.dx * sx;
      const dy = span.dy * sy;
      return !(Math.hypot(dx, dy) - TAP_RADIUS_CSS > TAP_RADIUS_CSS * Number.EPSILON);
    },
    abandon: (id) => navigation.abandon(id),
  });

  function updateHover(
    event?: PointerEvent,
    held = false,
    leaveX = NaN,
    leaveY = NaN,
    notifyPlacement = true,
    keepHover = false,
  ): void {
    if (disposed) {
      return;
    }
    // A held edit below the drag threshold already has a sample. Its
    // capture check may have settled hover before navigation even ran.
    const captured = held && placement.active;
    if (captured && motionToken !== hover.revision - generation) {
      return;
    }
    const beforeGeneration = generation;
    const x = event?.clientX ?? 0;
    const y = event?.clientY ?? 0;
    const hoverToken = keepHover ? hover.revision - generation : ++hover.revision - generation;
    if (!event) {
      clearPointerLocation();
    } else if (!captured) {
      remember(x, y, undefined, keepHover, undefined, event);
    }
    const sample = hoverSample;
    const afterMotion = motionSeq;
    // The host can set its own highlight while we read the view.
    // Only a newer pointer sample or gesture supersedes the trip.
    const gesture =
      notifyPlacement && (!event || event.pointerType === 'mouse') ? placement.token : 0;
    const watchPrevent = Boolean(event && event.type !== 'pointerdown');
    let accepted: boolean;
    let hasView = false;
    let failed = false;
    const prevEvent = activeEvent;
    const prevSample = activeEventSample;
    const prevToken = activeEventToken;
    if (watchPrevent && event) {
      activeEvent = event;
      activeEventSample = sample;
      activeEventToken = keepHover ? undefined : hoverToken;
    }
    try {
      accepted = Boolean(event && acceptsHover(event, sample, afterMotion, beforeGeneration));
      hasView =
        !disposed &&
        generation === beforeGeneration &&
        isCurrentPointer(sample) &&
        motionSeq === afterMotion &&
        Boolean(options.view()) &&
        !disposed &&
        generation === beforeGeneration &&
        isCurrentPointer(sample) &&
        motionSeq === afterMotion;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (watchPrevent && event) {
        activeEvent = prevEvent;
        activeEventSample = prevSample;
        activeEventToken = prevToken;
        if (
          event.defaultPrevented &&
          !disposed &&
          sample === hoverSample &&
          motionSeq === afterMotion
        ) {
          const owned = !keepHover && isCurrentHoverIntent(hoverToken, sample);
          revokeBlockedPointer(owned, !hasView);
          clearTrackedEvent();
          if (failed && !isActiveEventBlocking()) {
            try {
              wakeBlockedHover();
            } catch {
              // Preserve the original failure from hover probes.
            }
          }
        }
      }
    }
    const prevented = Boolean(watchPrevent && event?.defaultPrevented);
    if (!accepted && !disposed && sample === hoverSample && motionSeq === afterMotion) {
      if (keepHover || !isCurrentHoverIntent(hoverToken, sample)) {
        hover.pending = settledHoverSample !== hoverSample;
      } else if (!hasView && captured) {
        armBlockedExit();
      }
    }
    if (
      !hasView ||
      disposed ||
      generation !== beforeGeneration ||
      !isCurrentPointer(sample) ||
      motionSeq !== afterMotion
    ) {
      if (prevented && !isActiveEventBlocking()) {
        wakeBlockedHover();
      }
      return;
    }
    const active = gesture !== 0 && gesture === placement.token;
    if (!accepted || prevented) {
      if (keepHover || !isCurrentHoverIntent(hoverToken, sample)) {
        if (active) {
          placement.hover(event ? x : leaveX, event ? y : leaveY, false);
        }
        if (prevented && !isActiveEventBlocking()) {
          wakeBlockedHover();
        }
        return;
      }
      exitHover(active, hoverToken, sample, event ? x : leaveX, event ? y : leaveY);
      return;
    }
    const afterView = hover.revision;
    const settleLatePrevent = (suppressError: boolean, cancelPlacement = true): void => {
      const currentSample = sample === hoverSample && afterMotion === motionSeq;
      if (currentSample) {
        pointerKnown = false;
        clearTrackedEvent();
      }
      if (disposed || !currentSample) {
        return;
      }
      const stillActive = (): boolean =>
        !disposed && cancelPlacement && active && gesture === placement.token;
      const cleanup = (): void => {
        if (keepHover || !isCurrentHoverIntent(hoverToken, sample)) {
          hover.pending = settledHoverSample !== hoverSample;
          if (stillActive()) {
            placement.hover(x, y, false);
          }
          if (!isActiveEventBlocking()) {
            wakeBlockedHover();
          }
          return;
        }
        const liveView = options.view();
        if (disposed || sample !== hoverSample || afterMotion !== motionSeq) {
          return;
        }
        if (keepHover || !isCurrentHoverIntent(hoverToken, sample)) {
          hover.pending = settledHoverSample !== hoverSample;
          if (stillActive()) {
            placement.hover(x, y, false);
          }
          if (!isActiveEventBlocking()) {
            wakeBlockedHover();
          }
        } else if (!liveView) {
          armBlockedExit();
          if (stillActive()) {
            placement.hover(x, y, false);
          }
          if (!isActiveEventBlocking()) {
            wakeBlockedHover();
          }
        } else {
          exitHover(stillActive(), hoverToken, sample, x, y);
        }
      };
      if (suppressError) {
        try {
          cleanup();
        } catch {
          // Preserve the original failure from hover callbacks.
        }
      } else {
        cleanup();
      }
    };
    let sampled: PickResult | undefined;
    let enteredHover = false;
    let coalescedStale = false;
    try {
      if (active) {
        if (watchPrevent && event) {
          sampled = watchEvent(
            event,
            sample,
            () => {
              const samples =
                !held && event.type === 'pointermove' ? event.getCoalescedEvents?.() : undefined;
              if (
                disposed ||
                generation !== beforeGeneration ||
                !isCurrentPointer(sample) ||
                motionSeq !== afterMotion ||
                !options.view() ||
                disposed ||
                generation !== beforeGeneration ||
                !isCurrentPointer(sample) ||
                motionSeq !== afterMotion
              ) {
                coalescedStale = true;
                return undefined;
              }
              if (gesture !== placement.token || event.defaultPrevented) {
                return undefined;
              }
              enteredHover = true;
              return placement.hover(x, y, true, samples, () => !event.defaultPrevented);
            },
            keepHover ? null : hoverToken,
          );
        } else {
          enteredHover = true;
          sampled = placement.hover(x, y, true, undefined);
        }
      }
    } catch (error) {
      if (watchPrevent && event?.defaultPrevented) {
        settleLatePrevent(true, !enteredHover);
      }
      throw error;
    }
    if (watchPrevent && event?.defaultPrevented) {
      settleLatePrevent(false);
      return;
    }
    if (coalescedStale) {
      return;
    }
    if (keepHover || !isCurrentHoverIntent(hoverToken, sample) || afterView !== hover.revision) {
      return;
    }
    const runPublish = (): void => {
      if (sampled !== undefined) {
        if (
          options.canResolve() &&
          !disposed &&
          !(watchPrevent && event?.defaultPrevented) &&
          afterView === hover.revision &&
          sample === hoverSample &&
          afterMotion === motionSeq
        ) {
          publishHover(sampled, sample);
        }
      } else {
        refreshHover();
      }
    };
    if (watchPrevent && event) {
      try {
        watchEvent(event, sample, runPublish, hoverToken);
      } catch (error) {
        if (event.defaultPrevented) {
          settleLatePrevent(true);
        }
        throw error;
      }
      if (event.defaultPrevented) {
        settleLatePrevent(false);
      }
    } else {
      runPublish();
    }
  }

  const navigation = attachNavigation<Press>(surface, camera, view, {
    get hoverRevision() {
      return hover.revision;
    },
    get hoverToken() {
      return hover.revision - generation;
    },
    get hoverSample() {
      return hoverSample;
    },
    get motionSeq() {
      return motionSeq;
    },
    keys,
    canNavigate: () => !disposed && options.view() !== null,
    size: options.size,
    scale: options.scale,
    zoomAt: options.zoomAt,
    ...(options.pinchAt ? { pinchAt: options.pinchAt } : {}),
    allowsPoint,
    startTap,
    interrupt: () => {
      if (!disposed) {
        placement.cancel();
      }
    },
    missMove: () => {
      if (!disposed) {
        placement.missMove();
      }
    },
    snapshotRelease: () => (disposed ? null : placement.snapshotRelease()),
    snapshotFrame: () => (disposed ? null : placement.snapshotFrame()),
    capturePress: (...args) => !disposed && placement.capturePress(...args),
    captureSource: (...args) => {
      if (!disposed) {
        placement.captureSource(...args);
      }
    },
    captureTap(event, rect) {
      if (disposed) {
        return;
      }
      const owner = generation;
      const hits = (capturedTapHits ??= new WeakMap());
      const displayed = options.presentedView();
      if (
        !displayed ||
        getControllerTargetIndex(controller)?.view?.unsupported ||
        !allowsPoint(event.clientX, event.clientY, rect, displayed, false) ||
        owner !== generation
      ) {
        hits.set(event, { generation: owner, kind: null, id: null });
        return;
      }
      const hit = resolve('displayed', local.x, local.y);
      if (owner !== generation) {
        return;
      }
      hits.set(event, {
        generation: owner,
        kind: hit ? hit.kind : null,
        id: targetId(hit),
      });
    },
    captureMove: (...args) => {
      if (!disposed) {
        placement.captureMove(...args);
      }
    },
    guardMotion(handle, rememberMode, onRemember) {
      const guarded = placement.guardMotion(handle, rememberMode, onRemember);
      return (event) => {
        if (!disposed) {
          guarded(event);
        }
      };
    },
    get active() {
      return placement.active;
    },
    get canEdit() {
      return placement.canEdit;
    },
    get tracksMove() {
      return placement.tracksMove;
    },
    get gestureToken() {
      return placement.token;
    },
    rejectMotion(x?: number, y?: number) {
      if (disposed) {
        return motionToken;
      }
      // Consumption revokes the location. Only the original hover
      // intent can still publish an exit for this sample.
      pointerKnown = false;
      hover.pending = settledHoverSample !== hoverSample;
      clearTrackedEvent();
      if (x !== undefined && y !== undefined && placement.active) {
        placement.hover(x, y, false);
      }
      return motionToken;
    },
    clearPointer() {
      if (!disposed) {
        clearPointerLocation();
      }
    },
    checkTap,
    ownsTap(press, x, y, rect) {
      return (
        press.generation === generation &&
        ownsPoint(x, y, rect) &&
        ((x === press.x && y === press.y) || ownsPoint(press.x, press.y, rect))
      );
    },
    tap(press, x, y, toggle) {
      if (disposed) {
        return;
      }
      const entry: Tap = { press, x, y, toggle };
      taps.push(entry);
      drain();
      if (!disposed && taps.includes(entry)) {
        const rect = surface.getBoundingClientRect();
        if (
          disposed ||
          press.generation !== generation ||
          !ownsPoint(x, y, rect) ||
          ((x !== press.x || y !== press.y) && !ownsPoint(press.x, press.y, rect))
        ) {
          const idx = taps.indexOf(entry);
          if (idx >= 0) {
            taps.splice(idx, 1);
          }
        }
      }
    },
    hover: (event, held = false, keepHover = false, notifyPlacement = true) =>
      updateHover(event, held, NaN, NaN, notifyPlacement, keepHover),
    trackEvent,
    confirmEvent,
    wakeBlockedHover,
    untrackEvent,
    untrackTentative,
    watchEvent<T>(event: PointerEvent, sample: number, run: () => T, token?: number | null): T {
      let failed = false;
      let watchedSample = sample;
      let watchedToken: number | undefined;
      try {
        return watchEvent(
          event,
          sample,
          () => {
            try {
              return run();
            } finally {
              watchedSample = activeEventSample;
              watchedToken = activeEventToken;
            }
          },
          token,
        );
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (!disposed && !isActiveEventBlocking() && event.defaultPrevented) {
          let wake = false;
          if (
            sampleEventRef?.deref() === event &&
            sampleEventId === hoverSample &&
            sampleEventMode === 0
          ) {
            const owned = hover.revision - generation === sampleEventToken;
            if (pointerKnown) {
              revokeBlockedPointer(owned, true);
            }
            wake = owned || (!pointerKnown && hover.pending);
          } else if (watchedToken !== undefined && watchedSample === hoverSample) {
            const owned = hover.revision - generation === watchedToken;
            if (pointerKnown) {
              revokeBlockedPointer(owned, true);
            }
            wake = owned || (!pointerKnown && hover.pending);
          } else if (!pointerKnown && hover.pending) {
            wake = true;
          }
          if (wake) {
            if (failed) {
              try {
                wakeBlockedHover();
              } catch {
                // Preserve the original failure from the watched callback.
              }
            } else {
              wakeBlockedHover();
            }
          }
        }
      }
    },
    watchEventSample(sample: number) {
      if (activeEvent) {
        activeEventSample = sample;
        if (activeEvent.type !== 'pointerdown' && activeEvent.pointerType !== 'touch') {
          activeEventToken = hover.revision - generation;
          trackEvent(activeEvent, sample, 0, activeEventToken);
        }
      }
    },
    rememberPosition(x, y, event) {
      if (!disposed) {
        remember(x, y, undefined, true, undefined, event);
      }
    },
    clearHover(x?: number, y?: number, notifyPlacement = true) {
      updateHover(undefined, false, x, y, notifyPlacement);
    },
  });

  function lateBlockedPrepare(owner: number, visibilityChanged: boolean): null | undefined {
    if (tentativeBlocked && sampleEventId === hoverSample) {
      clearPreparedHover();
      return undefined;
    }
    return lateRevokedPrepare(owner, visibilityChanged);
  }

  function lateRevokedPrepare(owner: number, visibilityChanged: boolean): null | undefined {
    if (isActiveEventBlocking()) {
      clearPreparedHover();
      return undefined;
    }
    if (
      owner === generation &&
      preparedHoverRevision === hover.revision &&
      preparedHoverSample === hoverSample &&
      preparedHoverMotion === motionSeq &&
      hover.pending &&
      (visibilityChanged || needsHover(null))
    ) {
      preparedHoverKind = 2;
      return null;
    }
    preparedHoverKind = 1;
    return undefined;
  }

  return {
    placement,
    get trackingPress() {
      return navigation.trackingPress || taps.length > 0;
    },
    get hoverPending() {
      return (
        hover.pending ||
        settledHoverSample !== hoverSample ||
        (pointerKnown &&
          !(tentativeBlocked && sampleEventId === hoverSample) &&
          (proposed === undefined ||
            (!isActiveEventBlocking() &&
              sampleEventId === hoverSample &&
              sampleEventMode === 0 &&
              hover.revision - generation === sampleEventToken &&
              Boolean(sampleEventRef?.deref()?.defaultPrevented) &&
              needsHover(null))))
      );
    },
    get hoverPreparedIntact() {
      if (disposed || preparedHoverRevision === -1) {
        return true;
      }
      const staged = preparedHoverKind >= 2;
      if (preparedHoverRevision !== hover.revision) {
        return !staged;
      }
      const block = peekHoverBlock();
      if (block === 0) {
        return true;
      }
      if (block === 1 || preparedHoverSample !== hoverSample || preparedHoverMotion !== motionSeq) {
        return !staged && !preparedHoverRevoked && (preparedHoverKind === 1 || !hover.pending);
      }
      if (block === 4) {
        return preparedHoverKind <= 2;
      }
      if (preparedHoverKind === 1 || preparedHoverKind === 2) {
        return true;
      }
      if (preparedHoverKind === 3) {
        return block === 2;
      }
      if (block === 2) {
        return false;
      }
      if (preparedHoverKind === 4 || preparedHoverKind === 5 || preparedHoverRevoked) {
        return false;
      }
      if (
        pointerKnown &&
        sampleEventId === hoverSample &&
        sampleEventMode === 0 &&
        hover.revision - generation === sampleEventToken &&
        sampleEventRef?.deref()?.defaultPrevented
      ) {
        return preparedHoverKind === 0;
      }
      return true;
    },
    recordHover(id, settle, hidden) {
      // Frames, native events and callbacks share the last proposal.
      // Undefined requests a fresh hit on the next pointer check.
      if (settle === 'ack') {
        if (!proposalPreserved && proposalSample === hoverSample) {
          clearProposal();
        }
        if (id === undefined) {
          return;
        }
      } else if (id === undefined) {
        clearProposal();
      } else if (settle === 'frame-propose') {
        const stalePrepared =
          preparedHoverKind >= 2 &&
          (preparedHoverRevision !== hover.revision ||
            preparedHoverSample !== hoverSample ||
            preparedHoverMotion !== motionSeq);
        proposalSample = preparedHoverSample !== -1 ? preparedHoverSample : hoverSample;
        proposalTarget = id;
        proposalPreserved = false;
        if (stalePrepared && (pointerKnown || id !== null)) {
          settledHoverSample = -1;
        }
      } else if (settle === 'frame') {
        const stalePrepared =
          preparedHoverKind >= 2 &&
          (preparedHoverRevision !== hover.revision ||
            preparedHoverSample !== hoverSample ||
            preparedHoverMotion !== motionSeq);
        if (!preserveProposal(id)) {
          clearProposal();
        }
        if (stalePrepared && (pointerKnown || id !== null)) {
          settledHoverSample = -1;
        }
      } else if (settle === 'propose') {
        if (publishingSample !== -1) {
          settledHoverSample = publishingSample;
          proposalSample = publishingSample;
        } else {
          proposalSample = hoverSample;
        }
        proposalTarget = id;
        proposalPreserved = false;
      } else if (settle === 'always') {
        if (sampleEventMode === 0 && syncActiveEvent() && !pointerKnown) {
          clearTrackedEvent();
        }
        settledHoverSample = hoverSample;
        clearProposal();
      } else if (settle === 'sync') {
        if (
          proposalSample === -1 ||
          (!proposalPreserved && proposalSample === hoverSample) ||
          previewSample === hoverSample ||
          (proposalPreserved && id !== proposalTarget)
        ) {
          settledHoverSample = hoverSample;
        } else if (settledHoverSample === hoverSample && id === proposalTarget) {
          settledHoverSample = -1;
        }
        clearProposal();
      } else if (publishingSample !== -1) {
        settledHoverSample = publishingSample;
        if (!preserveProposal(id)) {
          clearProposal();
        }
      }
      proposed = hidden ? undefined : id;
      hover.pending = settledHoverSample !== hoverSample;
    },
    prepareHover(candidate, detail, visibilityChanged) {
      clearPreparedHover();
      if (disposed) {
        return undefined;
      }
      const blocked = syncActiveEvent();
      if (!pointerKnown) {
        if (isActiveEventBlocking()) {
          return undefined;
        }
        preparedHoverRevision = hover.revision;
        preparedHoverSample = hoverSample;
        preparedHoverMotion = motionSeq;
        if (hover.pending && (visibilityChanged || needsHover(null))) {
          preparedHoverKind = 2;
          return null;
        }
        preparedHoverKind = 1;
        return undefined;
      }
      if (blocked) {
        return undefined;
      }
      preparedHoverRevision = hover.revision;
      preparedHoverSample = hoverSample;
      preparedHoverMotion = motionSeq;
      const owner = generation;
      if (!allowsPoint(pointerX, pointerY, surface.getBoundingClientRect(), candidate)) {
        if (syncActiveEvent()) {
          return lateBlockedPrepare(owner, visibilityChanged);
        }
        if (!pointerKnown) {
          return lateRevokedPrepare(owner, visibilityChanged);
        }
        if (
          owner === generation &&
          preparedHoverRevision === hover.revision &&
          preparedHoverSample === hoverSample &&
          preparedHoverMotion === motionSeq &&
          (visibilityChanged || needsHover(null))
        ) {
          preparedHoverKind = 3;
          return null;
        }
        preparedHoverKind = 1;
        return undefined;
      }
      const { x, y } = local;
      if (syncActiveEvent()) {
        return lateBlockedPrepare(owner, visibilityChanged);
      }
      if (!pointerKnown) {
        return lateRevokedPrepare(owner, visibilityChanged);
      }
      if (
        owner !== generation ||
        preparedHoverRevision !== hover.revision ||
        preparedHoverSample !== hoverSample ||
        preparedHoverMotion !== motionSeq
      ) {
        return undefined;
      }
      // Recheck the pointer when the controlled target becomes hidden or returns,
      // even if the host declined the last proposal at this point.
      const needsHit = visibilityChanged ? undefined : needsHover;
      const hit = resolve('candidate', x, y, needsHit, detail);
      if (syncActiveEvent()) {
        return lateBlockedPrepare(owner, visibilityChanged);
      }
      if (!pointerKnown) {
        return lateRevokedPrepare(owner, visibilityChanged);
      }
      if (
        owner === generation &&
        preparedHoverRevision === hover.revision &&
        preparedHoverSample === hoverSample &&
        preparedHoverMotion === motionSeq &&
        hit
      ) {
        if (hit.kind === 'background') {
          preparedHoverKind = 3;
        } else if (hit.id !== controller.hoveredId) {
          preparedHoverKind = 4;
        } else if (native.displayedHover() !== hit.id) {
          preparedHoverKind = 5;
        } else {
          preparedHoverKind = 6;
        }
        return hit;
      }
      return undefined;
    },
    commitHover(): void {
      if (preparedHoverRevision !== -1) {
        const revision = preparedHoverRevision;
        const sample = preparedHoverSample;
        const motion = preparedHoverMotion;
        const kind = preparedHoverKind;
        const sameFrame =
          revision === hover.revision && sample === hoverSample && motion === motionSeq;
        if (!disposed && sameFrame) {
          syncActiveEvent();
        }
        const revoked = preparedHoverRevoked;
        clearPreparedHover();
        if (disposed) {
          return;
        }
        const exit = kind >= 1 && kind <= 3;
        const hitStaged = kind === 4;
        if (
          sameFrame &&
          revision === hover.revision &&
          sample === hoverSample &&
          motion === motionSeq
        ) {
          if (isActiveEventBlocking() || (tentativeBlocked && sampleEventId === hoverSample)) {
            return;
          }
          if (!exit && !pointerKnown && (hover.pending || hitStaged || revoked)) {
            if (armBlockedExit()) {
              wakeBlockedHover();
            }
          } else {
            settledHoverSample = hoverSample;
            hover.pending = false;
            if (proposalSample !== sample) {
              syncProposal(sample);
            }
          }
        } else if (
          revision === hover.revision &&
          !exit &&
          !pointerKnown &&
          (hover.pending || hitStaged || revoked)
        ) {
          if (armBlockedExit()) {
            wakeBlockedHover();
          }
        } else if (
          settledHoverSample !== hoverSample &&
          (pointerKnown || (sample !== hoverSample && hover.pending))
        ) {
          hover.pending = true;
          options.placement.invalidate();
        } else if (!pointerKnown && hover.pending) {
          wakeBlockedHover();
        }
      }
    },
    discardHover(): void {
      clearPreparedHover();
    },
    commit(): void {
      navigation.recheck();
      if (taps.length) {
        const wasDraining = draining;
        draining = true;
        try {
          const rect = surface.getBoundingClientRect();
          let kept = 0;
          for (const tap of taps) {
            if (checkTap(tap.press, tap.x, tap.y, rect)) {
              taps[kept++] = tap;
            } else if (tap.press.generation !== generation) {
              // A reset already emptied the queue, including earlier kept taps.
              return;
            }
          }
          taps.length = kept;
        } finally {
          draining = wasDraining;
        }
      }
    },
    commitMove(notify) {
      // The next hit decides whether to repeat a hover proposal. Retire
      // obsolete taps now, but let the host save before releasing capture.
      const interrupt = !placement.active;
      clearPress();
      const owner = generation;
      try {
        notify();
      } finally {
        if (interrupt && owner === generation) {
          navigation.reset();
        }
      }
    },
    detach(resetPress, pending) {
      // Changing only the pack or camera preserves an ordinary pan.
      const release = resetPress || placement.active ? navigation.detachContacts() : undefined;
      const notify = placement.detach();
      if (release) {
        pending.push(release);
      }
      if (notify) {
        pending.push(notify);
      }
    },
    flush(refresh = false): void {
      try {
        placement.flush();
        drain();
      } finally {
        if (refresh) {
          refreshHover();
        }
      }
    },
    reset(clearPointer = false) {
      clearPress();
      proposed = undefined;
      clearPreparedHover();
      publishingSample = -1;
      clearProposal();
      previewSample = -1;
      if (clearPointer) {
        clearTrackedEvent();
        hoverSample++;
        motionSeq++;
        pointerKnown = false;
        settledHoverSample = hoverSample;
        hover.pending = false;
      } else if (syncActiveEvent() && !pointerKnown) {
        clearTrackedEvent();
      }
      navigation.reset();
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        generation++;
        clearPreparedHover();
        publishingSample = -1;
        clearProposal();
        clearTrackedEvent();
        taps.length = 0;
        navigation.dispose();
      }
    },
  };
}
