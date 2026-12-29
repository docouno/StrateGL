import {
  acceptsSurfaceKey,
  acceptsSurfacePointer,
  pathHasControl,
  type Surface,
  type SurfaceKeys,
} from './surface-events.js';
import { observeSurfaceSize } from './surface-size.js';
import type { ViewportCamera } from './camera.js';

interface Contact {
  id: number;
  x: number;
  y: number;
  valid: boolean;
  readonly action: PointerAction | undefined;
  pendingCapture: AbortController | undefined;
  pendingMove: PointerEvent | null | undefined;
  lastMove: PointerEvent | undefined;
  releasing?: boolean;
  cancelling?: boolean;
}

export interface ReleaseSnapshot {
  readonly token: number;
  readonly step: number;
  readonly revision: number;
  readonly shown: boolean;
}

export interface MousePress {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  readonly shiftKey: boolean;
  readonly clientX: number;
  readonly clientY: number;
}

export interface SourceSnapshot {
  readonly scene: unknown;
  readonly regions: unknown;
  readonly regionRevision: number;
  readonly frameId: number;
  readonly shapeRevision: number;
  readonly mode: string;
  readonly zoom: number;
  readonly centerU: number;
  readonly centerV: number;
  readonly widthCss: number;
  readonly heightCss: number;
}

/** A surface action may claim the whole contact or just its drag.
 * The tap can expire over a different face before travel reaches the threshold. */
export type ReleaseHoverMode = 'remember' | 'position' | 'skip';

export interface PointerAction {
  readonly blocksTap: boolean;
  move(x: number, y: number, dragging: boolean, samples?: readonly PointerEvent[]): void;
  missMove(): boolean;
  captureRelease(
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    snapshot: ReleaseSnapshot | null,
    rect: DOMRectReadOnly,
  ): ReleaseSnapshot;
  release(
    x: number,
    y: number,
    dragging: boolean,
    admission?: ReleaseSnapshot,
    hoverMode?: ReleaseHoverMode,
    unclassified?: boolean,
  ): number | undefined;
}

export type PointerMotion = (event: PointerEvent) => void;

interface PointerNavigation<Press> {
  guardMotion(
    handle: PointerMotion,
    remember?: (event: PointerEvent) => ReleaseHoverMode,
    onRemember?: (event: PointerEvent, sample: number) => void,
  ): PointerMotion;
  /** Shared with host hover commands, pointer exits and scene resets. */
  readonly hoverRevision: number;
  readonly hoverToken: number;
  readonly hoverSample: number;
  readonly motionSeq: number;
  readonly active: boolean;
  readonly canEdit: boolean;
  readonly tracksMove: boolean;
  readonly gestureToken: number;
  readonly keys: SurfaceKeys;
  canNavigate(): boolean;
  size(): { readonly width: number; readonly height: number };
  scale(): { readonly x: number; readonly y: number } | null;
  zoomAt(xCss: number, yCss: number, factor: number): void;
  allowsPoint(x: number, y: number, rect: DOMRectReadOnly): boolean;
  /** A null press still allows a drag. */
  startTap(
    event: PointerEvent,
    details: MousePress,
    rect: DOMRectReadOnly,
    expectedToken?: number,
    hoverRevision?: number,
    hoverSample?: number,
  ): Press | null;
  interrupt(): void;
  missMove(): void;
  snapshotRelease(): ReleaseSnapshot | null;
  snapshotFrame(): SourceSnapshot | null;
  capturePress(event: PointerEvent, rect: DOMRectReadOnly, before: SourceSnapshot | null): boolean;
  captureSource(
    event: PointerEvent,
    rect: DOMRectReadOnly,
    before: SourceSnapshot | null,
    allowDrag: boolean,
  ): void;
  captureMove(
    event: PointerEvent,
    pointerId: number,
    pointerType: string,
    remember?: (event: PointerEvent) => ReleaseHoverMode,
    beforeProbe?: () => boolean,
    onRemember?: (sample: number) => void,
    rect?: DOMRectReadOnly,
  ): void;
  checkTap(press: Press, x: number, y: number, rect: DOMRectReadOnly): boolean;
  tap(press: Press, x: number, y: number, toggle: boolean): void;
  hover(event: PointerEvent, held?: boolean, keepHover?: boolean): void;
  rememberPosition(x: number, y: number): void;
  rejectMotion(): number;
  clearPointer(): void;
  clearHover(x?: number, y?: number, notifyPlacement?: boolean): void;
}

interface Pinch {
  distance: number;
  zoom: number;
  appliedZoom: number;
  sx: number;
  sy: number;
}

export interface ViewportNavigationHandle {
  refreshSize(): void;
  dispose(): void;
}

const TAP_RADIUS_CSS = 4;
// Used CSS dimensions are serialized with limited precision.
const CSS_SIZE_ROUNDOFF = 5e-6;

function gestureSpan(resolved: number, observed: number, rounded: number): number {
  if (Math.round(resolved) === rounded) {
    // Keep the full ResizeObserver precision when the live CSS value agrees.
    return Math.abs(resolved - observed) <= Math.max(1, observed) * CSS_SIZE_ROUNDOFF
      ? observed
      : resolved;
  }
  return Math.round(observed) === rounded ? observed : rounded;
}

export function attachNavigation<Press extends { readonly action: PointerAction | undefined }>(
  surface: HTMLElement,
  camera: Pick<ViewportCamera, 'widthCss' | 'heightCss' | 'zoom' | 'panBy' | 'zoomAt'>,
  view: Window & typeof globalThis,
  pointer?: PointerNavigation<Press>,
): {
  readonly trackingPress: boolean;
  starting(id: number): boolean;
  detachContacts(): (() => void) | undefined;
  reset(): void;
  focus(): boolean;
  abandon(id: number): void;
  recheck(): void;
  dispose(): void;
} {
  let disposed = false;
  const contacts: Contact[] = [];
  const style = view.getComputedStyle(surface);
  let startX = 0;
  let startY = 0;
  let scaleX = 1;
  let scaleY = 1;
  let approximateX = false;
  let approximateY = false;
  let panX = 0;
  let panY = 0;
  let dragging = false;
  let startingId: number | undefined;
  let secondaryDown: WeakSet<PointerEvent> | undefined;
  type DownCaptureRecord = {
    readonly token: number;
    readonly hoverRevision: number;
    readonly hoverSample: number;
    readonly activeElement: Element | null;
  };
  let downCapture: WeakMap<PointerEvent, DownCaptureRecord> | undefined;
  type ReleaseRecord = {
    contact: Contact | undefined;
    readonly id: number;
    admission: ReleaseSnapshot | undefined;
    hoverRevision: number;
    hoverSample: number;
    readonly motionSeq: number;
  };
  let releases: WeakMap<PointerEvent, ReleaseRecord> | undefined;
  type CancelHoverRecord = {
    readonly contact: Contact | undefined;
    readonly id: number;
    readonly hoverRevision: number;
    hoverSample: number;
    motionSeq: number;
  };
  let cancelHover: WeakMap<PointerEvent, CancelHoverRecord> | undefined;
  let ending: Contact | undefined;
  let armedToken: number | undefined;
  let armedPendingSeq = 0;
  let armedLastSeq = 0;
  let armedSeq = 0;
  type ArmedMoveRecord = {
    readonly token: number;
    readonly seq: number;
    readonly hoverRevision: number;
    hoverSample: number;
    motionSeq: number;
  };
  let armedMoves: WeakMap<PointerEvent, ArmedMoveRecord> | undefined;
  let press: Press | null = null;
  let checkingTravel: Press | null = null;
  let pinch: Pinch | null = null;
  const abort = new view.AbortController();
  const options = { signal: abort.signal };

  function currentHover(
    intent: number | undefined,
    sample: number | undefined,
    motion?: number,
  ): boolean {
    return (
      !disposed &&
      pointer?.hoverRevision === intent &&
      pointer?.hoverSample === sample &&
      (motion === undefined || pointer?.motionSeq === motion)
    );
  }

  function resetBaselines(): void {
    pinch = null;
    press = null;
    dragging = contacts.length > 0;
    for (const contact of contacts) {
      contact.valid = false;
    }
    pointer?.interrupt();
  }

  function usable(rect: DOMRect): boolean {
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      camera.widthCss > 0 &&
      camera.heightCss > 0 &&
      (!pointer || pointer.canNavigate())
    ) {
      return true;
    }
    resetBaselines();
    return false;
  }

  function contactIndex(id: number): number {
    for (let i = 0; i < contacts.length; i++) {
      if (contacts[i]!.id === id) {
        return i;
      }
    }
    return -1;
  }

  function interruptStart(id: number): void {
    // A nested move, exit or release precedes capture and supersedes
    // the in-flight hit at the original position.
    if (startingId === id) {
      startingId = undefined;
      pointer?.interrupt();
    }
  }

  function containsPoint(x: number, y: number, rect: DOMRectReadOnly): boolean {
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  }

  function allowsPoint(x: number, y: number, rect: DOMRectReadOnly): boolean {
    return containsPoint(x, y, rect) && (pointer?.allowsPoint(x, y, rect) ?? true);
  }

  function surfacePathTargets(event: PointerEvent): boolean {
    const path = event.composedPath();
    if (path.includes(surface)) {
      return !pathHasControl(path, view);
    }
    // At window capture, a closed shadow ancestor hides the surface and
    // its siblings alike. Check the actual hit from inside the tree.
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot) {
      if (node.mode === 'closed' && path.includes(node.host)) {
        return true;
      }
      node = node.host.getRootNode();
    }
    return false;
  }

  function updateScale(rect: DOMRectReadOnly): void {
    if (pointer) {
      const scale = pointer.scale();
      if (scale) {
        scaleX = scale.x;
        scaleY = scale.y;
      } else {
        const { width, height } = pointer.size();
        scaleX = width / rect.width;
        scaleY = height / rect.height;
      }
      return;
    }
    let width = Number.parseFloat(style.width);
    let height = Number.parseFloat(style.height);
    if (style.boxSizing !== 'border-box') {
      width +=
        Number.parseFloat(style.paddingLeft) +
        Number.parseFloat(style.paddingRight) +
        Number.parseFloat(style.borderLeftWidth) +
        Number.parseFloat(style.borderRightWidth);
      height +=
        Number.parseFloat(style.paddingTop) +
        Number.parseFloat(style.paddingBottom) +
        Number.parseFloat(style.borderTopWidth) +
        Number.parseFloat(style.borderBottomWidth);
    }
    const spanX = gestureSpan(width, camera.widthCss, surface.offsetWidth);
    const spanY = gestureSpan(height, camera.heightCss, surface.offsetHeight);
    scaleX = spanX / rect.width;
    scaleY = spanY / rect.height;
    approximateX = spanX !== camera.widthCss;
    approximateY = spanY !== camera.heightCss;
  }

  function focusScope(): Document | ShadowRoot {
    // Focus changes within a shadow tree can be invisible to the document.
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot && !node.activeElement) {
      node = node.host.getRootNode();
    }
    let root = node instanceof view.ShadowRoot ? node : surface.ownerDocument;
    while (root.activeElement?.shadowRoot?.activeElement) {
      root = root.activeElement.shadowRoot;
    }
    return root;
  }

  function interruptOnFocusChange(): void {
    if (startingId !== undefined && focusScope().activeElement !== surface) {
      blur();
    }
  }

  function watchFocus<T>(fn: (previous: Element | null) => T): T {
    const root = focusScope();
    const previous = root.activeElement;
    if (previous === surface) {
      return fn(previous);
    }
    // Before the first surface focus there is no surface blur. Catch even
    // a temporary transfer, then check for blur without a new focus target.
    root.addEventListener('focusin', interruptOnFocusChange, true);
    try {
      const result = fn(previous);
      if (root.activeElement !== previous) {
        interruptOnFocusChange();
      }
      return result;
    } finally {
      root.removeEventListener('focusin', interruptOnFocusChange, true);
    }
  }

  function startTap(
    event: PointerEvent,
    details: MousePress,
    rect: DOMRectReadOnly,
    expectedToken?: number,
    hoverRevision?: number,
    hoverSample?: number,
  ): Press | null {
    const tap = watchFocus(() =>
      pointer!.startTap(event, details, rect, expectedToken, hoverRevision, hoverSample),
    );
    return startingId === details.pointerId ? tap : null;
  }

  // A release can reenter before we know the distance or the targets
  // visited by this move. Never turn that unfinished trip into a tap.
  function guardMotion(
    handle: PointerMotion,
    remember?: (event: PointerEvent) => ReleaseHoverMode,
    onRemember?: (event: PointerEvent, sample: number) => void,
  ): PointerMotion {
    if (!pointer) {
      return handle;
    }
    const receive = pointer.guardMotion(handle, remember, onRemember);
    return (event) => {
      if (press === null || contacts[0]?.id !== event.pointerId) {
        return receive(event);
      }
      const previous = checkingTravel;
      checkingTravel = press;
      try {
        receive(event);
      } finally {
        checkingTravel = previous;
      }
    };
  }

  function verifyPending(contact: Contact, event: PointerEvent): boolean {
    if (!contact.pendingCapture) {
      return true;
    }
    const fallbackIntent = pointer?.hoverRevision;
    const fallbackSample = pointer?.hoverSample;
    const hasCapture = surface.hasPointerCapture(contact.id);
    if (contacts[contactIndex(contact.id)] !== contact) {
      return false;
    }
    if (!hasCapture) {
      cancel(event, fallbackIntent, fallbackSample);
      return false;
    }
    if (event.isTrusted) {
      contact.pendingCapture?.abort();
      contact.pendingCapture = undefined;
    }
    return true;
  }

  // A parent can release or take the pending capture later in pointerdown.
  // Then no lostpointercapture fires and the next event may bypass this surface.
  function watchPendingCapture(contact: Contact): AbortController {
    const pending = new view.AbortController();
    const watch = { signal: pending.signal, capture: true, passive: true };
    function verify(event: PointerEvent): void {
      if (event.pointerId !== contact.id) {
        return;
      }
      const releaseRecord = releases?.get(event);
      const owner = pointer?.gestureToken;
      try {
        verifyPending(contact, event);
      } catch (error) {
        if (releaseRecord && releaseRecord.contact === contact) {
          releaseRecord.admission = undefined;
        }
        const liveIndex = contacts.indexOf(contact);
        try {
          if (liveIndex >= 0) {
            runBoth(
              () => end(liveIndex),
              () => {
                if (!disposed && contact.action && owner && owner === pointer?.gestureToken) {
                  pointer.interrupt();
                }
              },
            );
          } else if (!disposed && contact.action && owner && owner === pointer?.gestureToken) {
            pointer.interrupt();
          }
        } catch {
          // Preserve the original failure from pending capture verification.
        }
        throw error;
      }
    }
    const guardedVerify = guardMotion(
      verify,
      (event) => {
        const prior = cancelHover?.get(event);
        if (!prior) {
          return 'remember';
        }
        return prior.contact &&
          prior.contact === contacts[contactIndex(prior.id)] &&
          prior.contact.lastMove === event &&
          prior.hoverRevision === pointer?.hoverRevision
          ? 'remember'
          : 'skip';
      },
      (event, sample) => {
        const prior = cancelHover?.get(event);
        if (prior && prior.contact === contact) {
          prior.hoverSample = sample;
          prior.motionSeq = pointer!.motionSeq;
        }
      },
    );
    view.addEventListener('pointermove', guardedVerify, watch);
    view.addEventListener('pointerup', verify, watch);
    view.addEventListener('pointercancel', verify, watch);
    return pending;
  }

  function down(event: PointerEvent): void {
    const capturedDown = downCapture?.get(event);
    if (capturedDown) {
      downCapture!.delete(event);
    }
    const expectedToken = capturedDown?.token;
    const id = event.pointerId;
    if (contactIndex(id) >= 0) {
      return;
    }
    if (
      event.button !== 0 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !acceptsSurfacePointer(event, view)
    ) {
      if (expectedToken && pointer?.gestureToken === expectedToken) {
        pointer.interrupt();
      }
      return;
    }
    const { clientX: x, clientY: y, pointerType, isPrimary, shiftKey, isTrusted } = event;
    const currentActive = capturedDown !== undefined ? focusScope().activeElement : null;
    const focusChanged =
      capturedDown !== undefined &&
      currentActive !== capturedDown.activeElement &&
      currentActive !== surface;
    if (
      secondaryDown?.has(event) ||
      focusChanged ||
      (expectedToken !== undefined && pointer?.gestureToken !== expectedToken)
    ) {
      if (expectedToken && pointer?.gestureToken === expectedToken) {
        pointer.interrupt();
      }
      // Capture or an earlier listener already interrupted the gesture.
      // This contact cannot start a new tap on the object underneath it.
      event.preventDefault();
      return;
    }
    if (startingId !== undefined) {
      interruptStart(startingId);
      if (disposed) {
        return;
      }
    }
    startingId = id;
    const downRect = watchFocus(() => {
      const rect = surface.getBoundingClientRect();
      return startingId === id && usable(rect) && allowsPoint(x, y, rect) ? rect : null;
    });
    const gestureChanged = expectedToken !== undefined && pointer?.gestureToken !== expectedToken;
    if (!downRect || event.defaultPrevented || startingId !== id || gestureChanged) {
      const sameStart = startingId === id;
      if (sameStart) {
        startingId = undefined;
      }
      if (expectedToken && pointer?.gestureToken === expectedToken) {
        pointer.interrupt();
      }
      if (!sameStart || gestureChanged) {
        // An interruption, focus transfer or cancelled gesture ended this press before capture.
        event.preventDefault();
      }
      return;
    }
    // Suppress native focus even if a hit getter hands focus to a control.
    event.preventDefault();
    if (contacts.length === 0) {
      flushArmedMove();
    }
    const intent = capturedDown ? capturedDown.hoverRevision : pointer?.hoverRevision;
    const initialSample = capturedDown ? capturedDown.hoverSample : pointer?.hoverSample;
    const pressDetails: MousePress = {
      pointerId: id,
      pointerType,
      isPrimary,
      shiftKey,
      clientX: x,
      clientY: y,
    };
    let tap: Press | null;
    try {
      tap =
        pointer && contacts.length === 0 && (pointerType !== 'touch' || isPrimary)
          ? startTap(event, pressDetails, downRect, expectedToken, intent, initialSample)
          : null;
    } catch (error) {
      try {
        interruptStart(id);
      } catch {
        // Preserve the original failure from startTap.
      }
      throw error;
    }
    if (startingId !== id) {
      return;
    }
    if (
      expectedToken !== undefined &&
      (expectedToken
        ? !tap?.action || pointer?.gestureToken !== expectedToken
        : !tap?.action && pointer?.active)
    ) {
      if ((expectedToken && pointer?.gestureToken === expectedToken) || tap?.action) {
        interruptStart(id);
      } else {
        startingId = undefined;
      }
      return;
    }
    try {
      surface.setPointerCapture(id);
    } catch (error) {
      try {
        interruptStart(id);
      } catch {
        // Preserve the original capture failure.
      }
      throw error;
    }
    // The host can withdraw a press even while granting capture.
    if (startingId !== id) {
      if (contactIndex(id) < 0) {
        release(id);
      }
      return;
    }
    startingId = undefined;
    const sample = pointer?.hoverSample;
    const contact: Contact = {
      id,
      x,
      y,
      valid: true,
      action: tap?.action,
      pendingCapture: undefined,
      pendingMove: undefined,
      lastMove: undefined,
    };
    if (contact.action && isTrusted) {
      contact.pendingCapture = watchPendingCapture(contact);
    }
    contacts.push(contact);
    dragging = contacts.length > 1;
    press = contact.action?.blocksTap ? null : tap;
    if (!dragging) {
      startX = panX = x;
      startY = panY = y;
    }
    // Focus handlers may synchronously redirect focus or dispose the adapter.
    surface.focus({ preventScroll: true });
    if (pointer && contacts.includes(contact) && focusScope().activeElement !== surface) {
      // A blur handler on the previous control can prevent surface focus entirely.
      blur();
      return;
    }
    if (!currentHover(intent, sample)) {
      if (
        !disposed &&
        contacts[0] === contact &&
        !dragging &&
        pointerType !== 'touch' &&
        pointer &&
        pointer.hoverSample === (contact.action?.blocksTap ? sample : initialSample)
      ) {
        pointer.rememberPosition(x, y);
      }
      return;
    }
    if (contacts.length === 2) {
      pointer?.clearHover();
    } else if (contacts[0] === contact && !dragging && pointerType !== 'touch') {
      // The mouse can press without moving after blur cleared its position.
      pointer?.hover(event);
    }
  }

  function reportHover(
    event: PointerEvent,
    held = false,
    keepHover = false,
    expectedIntent?: number,
    expectedSample?: number,
    expectedMotion?: number,
  ): void {
    if (disposed || !pointer || (!held && contacts.length > 0)) {
      return;
    }
    if ((!held && event.buttons !== 0) || event.pointerType === 'touch') {
      return;
    }
    const beforeIntent = expectedIntent ?? pointer.hoverRevision;
    const beforeSample = expectedSample ?? pointer.hoverSample;
    const beforeMotion = expectedMotion ?? pointer.motionSeq;
    if (pointer.hoverSample !== beforeSample || pointer.motionSeq !== beforeMotion) {
      return;
    }
    const preserveHover = keepHover || pointer.hoverRevision !== beforeIntent;
    pointer.hover(event, held, preserveHover);
  }

  function exceedsRadius(x: number, y: number): boolean {
    const dx = (x - startX) * scaleX * (approximateX ? 1 - CSS_SIZE_ROUNDOFF : 1);
    const dy = (y - startY) * scaleY * (approximateY ? 1 - CSS_SIZE_ROUNDOFF : 1);
    // Treat a single binary64 rounding step in a diagonal length as a tie.
    return Math.hypot(dx, dy) - TAP_RADIUS_CSS > TAP_RADIUS_CSS * Number.EPSILON;
  }

  function checkTap(x: number, y: number, rect: DOMRectReadOnly): void {
    const current = press;
    if (current !== null && !pointer!.checkTap(current, x, y, rect) && press === current) {
      press = null;
    }
  }

  function trackTravel(x: number, y: number, rect: DOMRectReadOnly): void {
    if (exceedsRadius(x, y)) {
      press = null;
      dragging = true;
    } else {
      checkTap(x, y, rect);
    }
  }

  function flushPendingMove(c: Contact): void {
    if (c.pendingMove !== undefined) {
      c.pendingMove = undefined;
      press = null;
      c.action?.missMove();
    }
  }

  function flushArmedMove(seq?: number): void {
    if (!pointer?.active || armedToken !== pointer.gestureToken) {
      armedPendingSeq = 0;
      armedLastSeq = 0;
      armedToken = undefined;
      return;
    }
    if (seq !== undefined && armedPendingSeq === seq) {
      armedPendingSeq = 0;
      return;
    }
    if (armedPendingSeq !== 0 || armedLastSeq !== 0) {
      armedSeq++;
    }
    armedLastSeq = 0;
    if (armedPendingSeq !== 0) {
      armedPendingSeq = 0;
      pointer.missMove();
    }
  }

  function move(event: PointerEvent): void {
    const prior = cancelHover?.get(event);
    if (prior) {
      cancelHover!.delete(event);
    }
    const intent = prior ? prior.hoverRevision : pointer?.hoverRevision;
    const preSample = prior ? prior.hoverSample : pointer?.hoverSample;
    const preMotion = prior ? prior.motionSeq : pointer?.motionSeq;
    const id = prior ? prior.id : event.pointerId;
    interruptStart(id);
    let index = contactIndex(id);
    const sample = index < 0 ? preSample : pointer?.hoverSample;
    const armedPrior = armedMoves?.get(event);
    if (armedPrior !== undefined) {
      armedMoves!.delete(event);
      if (
        index >= 0 ||
        armedLastSeq !== armedPrior.seq ||
        armedPrior.token !== pointer?.gestureToken
      ) {
        if (index < 0 && pointer?.active && armedPrior.token === pointer.gestureToken) {
          flushArmedMove();
        } else if (index < 0 && armedLastSeq === armedPrior.seq) {
          if (
            !pointer?.active &&
            currentHover(armedPrior.hoverRevision, armedPrior.hoverSample, armedPrior.motionSeq)
          ) {
            if (event.defaultPrevented) {
              pointer?.clearHover();
            } else {
              reportHover(
                event,
                false,
                false,
                armedPrior.hoverRevision,
                armedPrior.hoverSample,
                armedPrior.motionSeq,
              );
            }
          } else if (
            event.defaultPrevented &&
            pointer &&
            pointer.hoverSample === armedPrior.hoverSample &&
            pointer.motionSeq === armedPrior.motionSeq
          ) {
            pointer.rejectMotion();
          }
        }
        return;
      }
    }
    if (index < 0) {
      if (prior) {
        if (!pointer?.active && currentHover(intent, sample, preMotion)) {
          if (event.defaultPrevented) {
            pointer?.clearHover();
          } else {
            reportHover(event, false, false, intent, sample, preMotion);
          }
        } else if (
          event.defaultPrevented &&
          pointer &&
          pointer.hoverSample === sample &&
          pointer.motionSeq === preMotion
        ) {
          pointer.rejectMotion();
        }
        return;
      }
      if (contacts.length === 0 && event.pointerType !== 'touch') {
        flushArmedMove(armedPrior?.seq);
      }
      if (
        armedPrior !== undefined &&
        pointer &&
        armedPrior.hoverSample === pointer.hoverSample &&
        armedPrior.motionSeq === pointer.motionSeq &&
        armedPrior.hoverRevision !== pointer.hoverRevision
      ) {
        reportHover(event, false, true, undefined, armedPrior.hoverSample, armedPrior.motionSeq);
      } else if (
        currentHover(
          armedPrior ? armedPrior.hoverRevision : intent,
          armedPrior ? armedPrior.hoverSample : sample,
          armedPrior ? armedPrior.motionSeq : preMotion,
        )
      ) {
        reportHover(
          event,
          false,
          false,
          armedPrior ? armedPrior.hoverRevision : intent,
          armedPrior ? armedPrior.hoverSample : sample,
          armedPrior ? armedPrior.motionSeq : preMotion,
        );
      }
      return;
    }
    const c = contacts[index]!;
    if (prior) {
      if (prior.contact !== c) {
        return;
      }
      if (c.lastMove !== event) {
        flushPendingMove(c);
        return;
      }
    }
    if (c.pendingMove === event) {
      c.pendingMove = undefined;
    } else if (c.pendingMove !== undefined) {
      // A capture-phase move never reached the surface before this event.
      c.pendingMove = undefined;
      press = null;
      if (c.action && !c.action.missMove()) {
        return;
      }
      index = contacts.indexOf(c);
      if (index < 0) {
        return;
      }
    }
    const rect = surface.getBoundingClientRect();
    const valid = usable(rect);
    index = contacts.indexOf(c);
    if (index < 0) {
      return;
    }
    let superseded = prior !== undefined && c.lastMove !== event;
    const oldX = c.x,
      oldY = c.y,
      hadBase = c.valid;
    const { clientX: ex, clientY: ey } = event;
    if (!superseded) {
      c.x = ex;
      c.y = ey;
      c.valid = valid;
    }
    if (!valid || !hadBase || index > 1) {
      if (!superseded && contacts.length === 1) {
        panX = c.x;
        panY = c.y;
      }
      if (superseded) {
        flushPendingMove(c);
      }
      return;
    }
    updateScale(rect);
    index = contacts.indexOf(c);
    if (index < 0 || index > 1) {
      return;
    }
    superseded ||= prior !== undefined && c.lastMove !== event;
    const sx = scaleX,
      sy = scaleY;
    if (contacts.length === 1) {
      const samples =
        (!superseded && c.action) || (!dragging && !c.action?.blocksTap && !exceedsRadius(ex, ey))
          ? event.getCoalescedEvents?.()
          : undefined;
      if (contacts.length !== 1 || contacts[0] !== c) {
        return;
      }
      const movedNested =
        superseded || c.x !== ex || c.y !== ey || (prior !== undefined && c.lastMove !== event);
      if (!dragging) {
        // A short trip across a target boundary and back still cancels a tap,
        // even when a nested move already replaced the latest position.
        if (!c.action) {
          trackTravel(ex, ey, rect);
        }
        if (samples && !dragging && contacts[0] === c) {
          for (const { clientX, clientY } of samples) {
            if (clientX !== ex || clientY !== ey) {
              trackTravel(clientX, clientY, rect);
              if (dragging || contacts[0] !== c) {
                break;
              }
            }
          }
        }
        if (c.action && !dragging && contacts[0] === c) {
          trackTravel(ex, ey, rect);
        }
        if (movedNested || contacts.length !== 1 || contacts[0] !== c || c.x !== ex || c.y !== ey) {
          if (movedNested && contacts[0] === c) {
            flushPendingMove(c);
          }
          if (!movedNested && contacts[0] === undefined && currentHover(intent, sample)) {
            reportHover(event, true, false, intent, sample);
          }
          return;
        }
      } else if (movedNested) {
        flushPendingMove(c);
        return;
      }
      // A consumed move also retires the captured location below
      // the drag threshold, even if a newer host hover skips reporting.
      const rejectedToken =
        c.action && event.defaultPrevented ? pointer!.rejectMotion() : undefined;
      if (c.action && (dragging || c.action.blocksTap)) {
        if (rejectedToken !== undefined) {
          interruptAndExit(rejectedToken, pointer!.hoverSample);
        } else {
          c.action.move(c.x, c.y, dragging, samples);
        }
        return;
      }
      if (event.defaultPrevented) {
        // A consumed move still counts as travel for tap classification.
        // Exclude its delta from the pending camera motion.
        panX += c.x - oldX;
        panY += c.y - oldY;
      } else if (dragging && (c.x !== panX || c.y !== panY)) {
        camera.panBy((c.x - panX) * sx, (c.y - panY) * sy);
        panX = c.x;
        panY = c.y;
        if (currentHover(intent, sample)) {
          pointer?.clearHover();
        }
      }
      if (!dragging && currentHover(intent, sample)) {
        reportHover(event, true, false, intent, sample);
      }
      return;
    }
    if (superseded) {
      flushPendingMove(c);
      return;
    }
    if (event.defaultPrevented) {
      pinch = null;
      return;
    }
    const dx = (c.x - oldX) * sx,
      dy = (c.y - oldY) * sy;
    if (dx === 0 && dy === 0) {
      return;
    }
    const other = contacts[1 - index]!;
    if (!other.valid) {
      return;
    }
    const after = Math.hypot((c.x - other.x) * sx, (c.y - other.y) * sy);
    if (!pinch || pinch.sx !== sx || pinch.sy !== sy || pinch.appliedZoom !== camera.zoom) {
      const before = Math.hypot((oldX - other.x) * sx, (oldY - other.y) * sy);
      pinch = { distance: before || after, zoom: camera.zoom, appliedZoom: camera.zoom, sx, sy };
    }
    const midX = (oldX - rect.left + (other.x - rect.left)) / 2;
    const midY = (oldY - rect.top + (other.y - rect.top)) / 2;
    // Pointer moves for the two contacts arrive separately. An intermediate
    // clamp or coincidence must not change the pair's reference scale.
    if (after > 0 && pinch.distance > 0) {
      const active = pinch;
      const factor = (pinch.zoom / camera.zoom) * (after / pinch.distance);
      if (pointer) {
        pointer.zoomAt(midX * sx, midY * sy, factor);
      } else {
        camera.zoomAt(midX * sx, midY * sy, factor);
      }
      if (pinch !== active) {
        return;
      }
      pinch.appliedZoom = camera.zoom;
    }
    camera.panBy(dx / 2, dy / 2);
  }

  function release(id: number, pendingCapture?: AbortController): void {
    pendingCapture?.abort();
    if (surface.hasPointerCapture(id)) {
      surface.releasePointerCapture(id);
    }
  }

  function end(index: number): void {
    const contact = contacts[index]!;
    contacts.splice(index, 1);
    press = null;
    dragging = contacts.length > 0;
    if (contacts.length === 1) {
      panX = contacts[0]!.x;
      panY = contacts[0]!.y;
    }
    if (index < 2) {
      pinch = null;
    }
    const previous = ending;
    ending = contact;
    const pendingCapture = contact.pendingCapture;
    contact.pendingCapture = undefined;
    try {
      release(contact.id, pendingCapture);
    } finally {
      ending = previous;
    }
  }

  function settleReleaseHover(
    event: PointerEvent,
    intent: number | undefined,
    sample: number | undefined,
    blocked: boolean,
  ): void {
    if (
      !disposed &&
      !pointer?.active &&
      contacts[0] === undefined &&
      currentHover(intent, sample)
    ) {
      if (blocked || event.defaultPrevented) {
        pointer?.clearHover();
      } else {
        reportHover(event, false, false, intent, sample);
      }
    }
  }

  function up(event: PointerEvent): void {
    const captured = releases?.get(event);
    if (captured) {
      releases!.delete(event);
    }
    const intent = captured ? captured.hoverRevision : pointer?.hoverRevision;
    let sample = captured ? captured.hoverSample : pointer?.hoverSample;
    const preMotion = captured ? captured.motionSeq : pointer?.motionSeq;
    const id = captured ? captured.id : event.pointerId;
    interruptStart(id);
    const index = contactIndex(id);
    if (index < 0) {
      if (captured) {
        if (currentHover(intent, sample, preMotion)) {
          settleReleaseHover(event, intent, sample, !acceptsSurfacePointer(event, view));
        }
      } else {
        if (contacts.length === 0 && event.pointerType !== 'touch') {
          flushArmedMove();
        }
        reportHover(event, false, false, intent, sample, preMotion);
      }
      return;
    }
    const contact = contacts[index]!;
    let unclassified = contact.pendingMove !== undefined;
    if (captured) {
      if (captured.contact !== contact) {
        return;
      }
      if (contact.cancelling) {
        const owner = pointer?.gestureToken;
        runBoth(
          () => end(index),
          () => {
            if (!disposed && contact.action && owner === pointer?.gestureToken) {
              pointer!.interrupt();
            }
            settleReleaseHover(event, intent, sample, true);
          },
        );
        return;
      }
      if (contact.action && !captured.admission) {
        const owner = pointer?.gestureToken;
        runBoth(
          () => end(index),
          () => {
            if (!disposed && owner === pointer?.gestureToken) {
              pointer!.interrupt();
            }
          },
        );
        return;
      }
    } else if (contact.releasing || contact.cancelling) {
      // Only the first up owns this contact, even if a nested move has
      // already replaced the original destination with a free slot.
      if (contact.action) {
        pointer!.interrupt();
      } else {
        end(index);
      }
      return;
    }
    const rect = surface.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    const usablePoint = usable(rect);
    if (usablePoint) {
      updateScale(rect);
    }
    const crossed = usablePoint && !dragging && exceedsRadius(x, y);
    // A nested drag during the hit test owns its own camera delta.
    const pan =
      !contact.action &&
      usablePoint &&
      contacts.length === 1 &&
      contact.valid &&
      (dragging || (crossed && containsPoint(x, y, rect)));
    const accepted =
      usablePoint && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey;
    unclassified ||= contact.pendingMove !== undefined;
    const tapCandidate =
      press !== null && press !== checkingTravel && !unclassified && !crossed && accepted
        ? press
        : null;
    const blocked =
      (!!contact.action || tapCandidate !== null) && !acceptsSurfacePointer(event, view);
    const tap =
      tapCandidate !== null &&
      !blocked &&
      press === tapCandidate &&
      !dragging &&
      pointer!.checkTap(tapCandidate, x, y, rect) &&
      press === tapCandidate &&
      !dragging &&
      contact.pendingMove === undefined
        ? tapCandidate
        : null;
    unclassified ||= contact.pendingMove !== undefined;
    const live = contacts.indexOf(contact);
    if (live < 0) {
      settleReleaseHover(event, intent, sample, blocked);
      return;
    }
    // Releasing capture can start a different edit, even in a new scene.
    // The old release must not select, publish or cancel on its behalf.
    const owner = pointer?.gestureToken;
    const panDx = (x - panX) * scaleX;
    const panDy = (y - panY) * scaleY;
    const travel = dragging || crossed;
    try {
      end(live);
    } catch (error) {
      if (!disposed && contact.action && owner === pointer?.gestureToken) {
        try {
          pointer!.interrupt();
        } catch {
          // Preserve the original failure from capture release.
        }
      }
      throw error;
    }
    unclassified ||= contact.pendingMove !== undefined;
    if (disposed) {
      return;
    }
    if (contact.cancelling) {
      if (contact.action && owner === pointer?.gestureToken) {
        pointer!.interrupt();
      }
      settleReleaseHover(event, intent, sample, true);
      return;
    }
    if (owner !== pointer?.gestureToken) {
      settleReleaseHover(event, intent, sample, blocked);
      return;
    }
    if (live !== index) {
      if (contact.action) {
        pointer!.interrupt();
      }
      return;
    }
    if (contact.action) {
      const rejectHover = blocked || event.defaultPrevented;
      const cancelAction =
        !accepted || rejectHover || ((travel || contact.action.blocksTap) && event.shiftKey);
      if (cancelAction) {
        if (rejectHover && contacts[0] === undefined && currentHover(intent, sample)) {
          const hoverToken = pointer!.hoverToken;
          pointer!.clearPointer();
          interruptAndExit(hoverToken, pointer!.hoverSample);
          return;
        }
        pointer!.interrupt();
      } else {
        const hoverMode: ReleaseHoverMode = currentHover(intent, sample)
          ? 'remember'
          : pointer?.hoverSample === sample
            ? 'position'
            : 'skip';
        const releasedSample = contact.action.release(
          x,
          y,
          travel,
          captured?.admission,
          hoverMode,
          unclassified,
        );
        if (releasedSample !== undefined) {
          sample = releasedSample;
        }
      }
    }
    if (pan && (panDx || panDy) && !event.defaultPrevented) {
      camera.panBy(panDx, panDy);
    }
    if (tap !== null && !unclassified && !event.defaultPrevented) {
      pointer!.tap(tap, x, y, event.shiftKey);
    }
    // A hit getter or selection callback may already have moved the
    // pointer, redirected focus, started a new edit or replaced the scene.
    if (currentHover(intent, sample) && (!pointer?.active || owner === pointer.gestureToken)) {
      reportHover(event, false, false, intent, sample);
    }
  }

  function runBoth(first: () => void, second: () => void): void {
    let failed = false;
    let primary: unknown;
    try {
      first();
    } catch (error) {
      failed = true;
      primary = error;
    }
    try {
      second();
    } catch (error) {
      if (!failed) {
        failed = true;
        primary = error;
      }
    }
    if (failed) {
      throw primary;
    }
  }

  function interruptAndExit(hoverToken: number, hoverSample: number): void {
    runBoth(
      () => pointer!.interrupt(),
      () => {
        if (!pointer!.active && contacts[0] === undefined) {
          clearIfCurrent(hoverToken, hoverSample);
        }
      },
    );
  }

  function clearIfCurrent(
    hoverToken: number | undefined,
    hoverSample: number | undefined,
    x?: number,
    y?: number,
    notifyPlacement = true,
  ): void {
    if (
      !disposed &&
      pointer &&
      hoverToken !== undefined &&
      pointer.hoverToken === hoverToken &&
      pointer.hoverSample === hoverSample
    ) {
      pointer.clearHover(x, y, notifyPlacement);
    }
  }

  function cancel(event: PointerEvent, fallbackIntent?: number, fallbackSample?: number): void {
    const releasePrior = releases?.get(event);
    const cancelPrior = releasePrior ? undefined : cancelHover?.get(event);
    if (cancelPrior && fallbackIntent === undefined) {
      cancelHover!.delete(event);
    }
    const prior = releasePrior ?? cancelPrior;
    const id = prior ? prior.id : event.pointerId;
    interruptStart(id);
    const index = contactIndex(id);
    if (index >= 0) {
      const contact = contacts[index]!;
      if (prior && prior.contact !== contact) {
        return;
      }
      const action = contact.action;
      const owner = pointer?.gestureToken;
      const intent = prior ? prior.hoverRevision : (fallbackIntent ?? pointer?.hoverRevision);
      const sample = prior ? prior.hoverSample : (fallbackSample ?? pointer?.hoverSample);
      runBoth(
        () => end(index),
        () => {
          if (disposed) {
            return;
          }
          if (owner !== pointer?.gestureToken) {
            if (!pointer?.active && contacts[0] === undefined && currentHover(intent, sample)) {
              pointer?.clearHover();
            }
            return;
          }
          if (action) {
            if (currentHover(intent, sample)) {
              const hoverToken = pointer!.hoverToken;
              pointer!.clearPointer();
              interruptAndExit(hoverToken, pointer!.hoverSample);
            } else {
              pointer!.interrupt();
            }
          } else if (currentHover(intent, sample)) {
            pointer?.clearHover();
          }
        },
      );
    } else if (prior && !pointer?.active && contacts[0] === undefined) {
      if (currentHover(prior.hoverRevision, prior.hoverSample)) {
        pointer?.clearHover();
      }
    }
  }

  // A scene change can retire input before it is safe to call DOM capture
  // methods. Only release the contacts that belonged to the old scene.
  function detachContacts(): (() => void) | undefined {
    startingId = undefined;
    armedPendingSeq = 0;
    armedLastSeq = 0;
    armedToken = undefined;
    pinch = null;
    press = null;
    dragging = false;
    if (contacts.length) {
      const previous = contacts.splice(0);
      for (const contact of previous) {
        contact.pendingCapture?.abort();
        contact.pendingCapture = undefined;
      }
      return () => {
        let failed = false;
        let primary: unknown;
        for (const contact of previous) {
          try {
            release(contact.id);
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
      };
    }
  }

  function reset(): void {
    const owner = pointer?.gestureToken;
    pointer?.keys.reset();
    const releaseContacts = detachContacts();
    runBoth(
      () => releaseContacts?.(),
      () => {
        if (!disposed && owner === pointer?.gestureToken) {
          pointer?.interrupt();
        }
      },
    );
  }

  function blur(): void {
    const hoverToken = pointer?.hoverToken;
    pointer?.clearPointer();
    const hoverSample = pointer?.hoverSample;
    runBoth(reset, () => clearIfCurrent(hoverToken, hoverSample));
  }

  function wheel(event: WheelEvent): void {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey ||
      pathHasControl(event.composedPath(), view)
    ) {
      return;
    }
    const rect = surface.getBoundingClientRect();
    if (!usable(rect) || !allowsPoint(event.clientX, event.clientY, rect)) {
      return;
    }
    if (!Number.isFinite(event.deltaY) || event.deltaY === 0) {
      return;
    }
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const unit =
      event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? (pointer?.size().height ?? camera.heightCss)
          : 1;
    const exponent = Math.max(-700, Math.min(700, -event.deltaY * unit * 0.002));
    const factor = Math.exp(exponent);
    if (pointer) {
      updateScale(rect);
      pointer.zoomAt(x * scaleX, y * scaleY, factor);
    } else {
      camera.zoomAt(
        (x * camera.widthCss) / rect.width,
        (y * camera.heightCss) / rect.height,
        factor,
      );
    }
    event.preventDefault();
  }

  function key(event: KeyboardEvent): void {
    if (
      !acceptsSurfaceKey(event, surface, view, pointer?.keys) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.shiftKey && event.key !== '+') ||
      (pointer && !pointer.canNavigate())
    ) {
      return;
    }
    switch (event.key) {
      case 'ArrowRight':
        camera.panBy(-48, 0);
        break;
      case 'ArrowLeft':
        camera.panBy(48, 0);
        break;
      case 'ArrowUp':
        camera.panBy(0, 48);
        break;
      case 'ArrowDown':
        camera.panBy(0, -48);
        break;
      case '+':
      case '=':
        camera.zoomAt(camera.widthCss / 2, camera.heightCss / 2, 1.25);
        break;
      case '-':
        camera.zoomAt(camera.widthCss / 2, camera.heightCss / 2, 1 / 1.25);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  surface.addEventListener('pointerdown', down, options);
  const guardedMove = guardMotion(move, (event) => {
    const armedPrior = armedMoves?.get(event);
    if (
      armedPrior !== undefined &&
      (contacts.length > 0 ||
        armedLastSeq !== armedPrior.seq ||
        armedPrior.token !== pointer?.gestureToken)
    ) {
      return 'skip';
    }
    const prior = cancelHover?.get(event);
    if (!prior) {
      return 'remember';
    }
    if (
      !prior.contact ||
      prior.contact !== contacts[contactIndex(prior.id)] ||
      prior.contact.lastMove !== event
    ) {
      return 'skip';
    }
    if (prior.hoverRevision === pointer?.hoverRevision) {
      return 'remember';
    }
    if (event.defaultPrevented) {
      return 'skip';
    }
    const sample = pointer?.hoverSample;
    return acceptsSurfacePointer(event, view) &&
      !event.defaultPrevented &&
      prior.contact === contacts[contactIndex(prior.id)] &&
      prior.contact.lastMove === event &&
      pointer?.hoverSample === sample
      ? 'position'
      : 'skip';
  });
  surface.addEventListener('pointermove', guardedMove, options);
  surface.addEventListener('pointerup', up, options);
  surface.addEventListener('pointercancel', cancel, options);
  surface.addEventListener('lostpointercapture', cancel, options);
  surface.addEventListener(
    'pointerleave',
    (event) => {
      const id = event.pointerId;
      const pointerType = event.pointerType;
      if (contacts.length === 0 && pointerType !== 'touch') {
        flushArmedMove();
      }
      const hoverToken = pointer?.hoverToken;
      if (contacts.length === 0 && pointerType !== 'touch') {
        pointer?.clearPointer();
      }
      const hoverSample = pointer?.hoverSample;
      runBoth(
        () => interruptStart(id),
        () => {
          if (contacts.length === 0 && pointerType !== 'touch') {
            const mouse = pointerType === 'mouse';
            if (mouse && pointer?.active) {
              clearIfCurrent(hoverToken, hoverSample, event.clientX, event.clientY, true);
            } else {
              clearIfCurrent(hoverToken, hoverSample, undefined, undefined, mouse);
            }
          }
        },
      );
    },
    options,
  );
  surface.addEventListener('wheel', wheel, { ...options, passive: false });
  surface.addEventListener('keydown', key, options);
  surface.addEventListener('blur', blur, options);
  view.addEventListener('blur', blur, options);
  if (pointer) {
    surface.ownerDocument.addEventListener(
      'visibilitychange',
      () => {
        if (surface.ownerDocument.hidden && pointer.active) {
          pointer.interrupt();
        }
      },
      options,
    );
    surface.addEventListener('keyup', pointer.keys.release, { ...options, capture: true });
    // Track any capture-phase move on an active edit contact so a parent
    // listener cannot swallow an off-target trip before it reaches surface.
    view.addEventListener(
      'pointermove',
      (event) => {
        const id = event.pointerId;
        const pointerType = event.pointerType;
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        if (startingId === id) {
          (cancelHover ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            hoverRevision,
            hoverSample,
            motionSeq,
          });
          interruptStart(id);
          return;
        }
        const contact = contacts[contactIndex(id)] ?? (ending?.id === id ? ending : undefined);
        if (contact) {
          if (contact.action || press !== null || contact === ending) {
            contact.pendingMove = contact.pendingMove === undefined ? event : null;
          }
          if (contact.action && contact !== ending) {
            const initialRect = pointer.tracksMove ? surface.getBoundingClientRect() : undefined;
            if (!contacts.includes(contact)) {
              return;
            }
            contact.lastMove = event;
            const record: CancelHoverRecord = {
              contact,
              id,
              hoverRevision,
              hoverSample,
              motionSeq,
            };
            (cancelHover ??= new WeakMap()).set(event, record);
            pointer.captureMove(
              event,
              id,
              pointerType,
              () =>
                contact === contacts[contactIndex(id)] &&
                contact.lastMove === event &&
                hoverRevision === pointer.hoverRevision
                  ? 'remember'
                  : 'skip',
              () => verifyPending(contact, event),
              (sample) => {
                record.hoverSample = sample;
                record.motionSeq = pointer.motionSeq;
              },
              initialRect,
            );
          }
        } else if (contacts.length === 0 && !ending && pointer.active && pointerType === 'mouse') {
          const token = pointer.gestureToken;
          const initialRect = pointer.tracksMove ? surface.getBoundingClientRect() : undefined;
          if (contacts.length > 0 || ending || !pointer.active || pointer.gestureToken !== token) {
            return;
          }
          if (armedToken !== token) {
            armedToken = token;
            armedPendingSeq = 0;
            armedLastSeq = 0;
          }
          const seq = ++armedSeq;
          armedPendingSeq = armedPendingSeq === 0 ? seq : -1;
          armedLastSeq = seq;
          const record: ArmedMoveRecord = {
            token,
            seq,
            hoverRevision,
            hoverSample,
            motionSeq,
          };
          (armedMoves ??= new WeakMap()).set(event, record);
          pointer.captureMove(
            event,
            id,
            pointerType,
            undefined,
            undefined,
            (sample) => {
              record.hoverSample = sample;
              record.motionSeq = pointer.motionSeq;
            },
            initialRect,
          );
        }
      },
      { ...options, capture: true, passive: true },
    );
    // Record a negative result too. Even the pending-capture check can run
    // host code and submit a new frame before the surface receives this up.
    view.addEventListener(
      'pointerup',
      (event) => {
        const id = event.pointerId;
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        if (startingId === id) {
          (releases ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            admission: undefined,
            hoverRevision,
            hoverSample,
            motionSeq,
          });
          interruptStart(id);
          return;
        }
        const contact = contacts[contactIndex(id)];
        if (!contact) {
          return;
        }
        const pre = contact.action && !contact.releasing ? pointer.snapshotRelease() : null;
        const record: ReleaseRecord = {
          contact,
          id,
          admission: undefined,
          hoverRevision,
          hoverSample,
          motionSeq,
        };
        (releases ??= new WeakMap()).set(event, record);
        if (contact.action && pre && !contact.cancelling) {
          contact.releasing = true;
          try {
            const initialRect = surface.getBoundingClientRect();
            if (pointer.gestureToken === pre.token && contacts.includes(contact)) {
              record.admission = contact.action.captureRelease(event, pre, initialRect);
            }
          } catch (error) {
            if (pointer.gestureToken === pre.token && contacts.includes(contact)) {
              try {
                pointer.interrupt();
              } catch {
                // Preserve the original failure from the capture release probe.
              }
            }
            throw error;
          }
        }
      },
      { ...options, capture: true, passive: true },
    );
    const makeCaptureCancel =
      (explicitCancel: boolean) =>
      (event: PointerEvent): void => {
        const id = event.pointerId;
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        if (startingId === id) {
          (cancelHover ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            hoverRevision,
            hoverSample,
            motionSeq,
          });
          interruptStart(id);
          return;
        }
        const liveIndex = contactIndex(id);
        const liveContact = liveIndex >= 0 ? contacts[liveIndex] : undefined;
        const matchedEnding =
          !liveContact && explicitCancel && ending?.id === id ? ending : undefined;
        const contact = liveContact ?? matchedEnding;
        if (!contact) {
          return;
        }
        if (contact.action) {
          const cancelToken = pointer.gestureToken;
          contact.cancelling = true;
          (cancelHover ??= new WeakMap()).set(event, {
            contact,
            id,
            hoverRevision,
            hoverSample,
            motionSeq,
          });
          if (cancelToken && pointer.gestureToken === cancelToken) {
            if (currentHover(hoverRevision, hoverSample)) {
              const hoverToken = pointer.hoverToken;
              pointer.clearPointer();
              interruptAndExit(hoverToken, pointer.hoverSample);
            } else {
              pointer.interrupt();
            }
          }
          return;
        }
        if (contact === matchedEnding) {
          contact.cancelling = true;
          return;
        }
        (cancelHover ??= new WeakMap()).set(event, {
          contact,
          id,
          hoverRevision,
          hoverSample,
          motionSeq,
        });
        runBoth(
          () => {
            const currentIdx = contacts.indexOf(contact);
            if (currentIdx >= 0) {
              end(currentIdx);
            }
          },
          () => {
            if (
              !disposed &&
              !pointer.active &&
              contacts[0] === undefined &&
              currentHover(hoverRevision, hoverSample)
            ) {
              pointer.clearHover();
            }
          },
        );
      };
    view.addEventListener('pointercancel', makeCaptureCancel(true), {
      ...options,
      capture: true,
      passive: true,
    });
    view.addEventListener('lostpointercapture', makeCaptureCancel(false), {
      ...options,
      capture: true,
      passive: true,
    });
    view.addEventListener(
      'pointerdown',
      (event) => {
        const id = event.pointerId;
        const pointerType = event.pointerType;
        const isPrimary = event.isPrimary;
        if (startingId !== undefined) {
          (secondaryDown ??= new WeakSet()).add(event);
          interruptStart(startingId);
        } else if (pointer.active) {
          if (contacts.length > 0 || pointerType !== 'mouse' || !isPrimary || event.shiftKey) {
            (secondaryDown ??= new WeakSet()).add(event);
            pointer.interrupt();
          } else if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          ) {
            pointer.interrupt();
          } else {
            const token = pointer.gestureToken;
            const hoverRevision = pointer.hoverRevision;
            const hoverSample = pointer.hoverSample;
            const frameBefore = pointer.snapshotFrame();
            const initialRect = surface.getBoundingClientRect();
            let activeElement: Element | null = null;
            startingId = id;
            let hit: boolean;
            try {
              hit = watchFocus((previous) => {
                activeElement = previous;
                return (
                  startingId === id &&
                  pointer.gestureToken === token &&
                  surfacePathTargets(event) &&
                  pointer.capturePress(event, initialRect, frameBefore)
                );
              });
            } catch (error) {
              (secondaryDown ??= new WeakSet()).add(event);
              if (startingId === id) {
                startingId = undefined;
              }
              if (pointer.gestureToken === token) {
                try {
                  pointer.interrupt();
                } catch {
                  // Preserve the original failure from the capture probe.
                }
              }
              throw error;
            }
            const intact = startingId === id && pointer.gestureToken === token;
            if (startingId === id) {
              startingId = undefined;
            }
            if (!intact || !hit) {
              (secondaryDown ??= new WeakSet()).add(event);
              if (pointer.gestureToken === token) {
                pointer.interrupt();
              }
            } else {
              (downCapture ??= new WeakMap()).set(event, {
                token,
                hoverRevision,
                hoverSample,
                activeElement,
              });
            }
          }
        } else if (pointer.canEdit && contacts.length === 0) {
          if (
            (pointerType !== 'touch' || isPrimary) &&
            !event.defaultPrevented &&
            event.button === 0 &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            const allowDrag = pointerType === 'mouse' && isPrimary && !event.shiftKey;
            const hoverRevision = pointer.hoverRevision;
            const hoverSample = pointer.hoverSample;
            const frameBefore = pointer.snapshotFrame();
            const initialRect = surface.getBoundingClientRect();
            let activeElement: Element | null = null;
            startingId = id;
            let hit: boolean;
            try {
              hit = watchFocus((previous) => {
                activeElement = previous;
                if (startingId !== id || pointer.active || !surfacePathTargets(event)) {
                  return false;
                }
                pointer.captureSource(event, initialRect, frameBefore, allowDrag);
                return true;
              });
            } catch (error) {
              (secondaryDown ??= new WeakSet()).add(event);
              if (startingId === id) {
                startingId = undefined;
              }
              throw error;
            }
            const intact = startingId === id && !pointer.active;
            if (startingId === id) {
              startingId = undefined;
            }
            if (!intact) {
              (secondaryDown ??= new WeakSet()).add(event);
            } else if (hit) {
              (downCapture ??= new WeakMap()).set(event, {
                token: 0,
                hoverRevision,
                hoverSample,
                activeElement,
              });
            }
          }
        }
        if (press !== null && pointerType === 'touch' && contacts[0]?.id !== id) {
          press = null;
        }
      },
      { ...options, capture: true, passive: true },
    );
  }
  return {
    get trackingPress() {
      return press !== null;
    },
    starting(id: number) {
      return startingId === id;
    },
    detachContacts,
    reset,
    focus() {
      if (disposed || contacts.length || startingId !== undefined) {
        return false;
      }
      surface.focus({ preventScroll: true });
      return (
        !disposed &&
        !contacts.length &&
        startingId === undefined &&
        focusScope().activeElement === surface
      );
    },
    abandon(id: number) {
      if (startingId === id) {
        startingId = undefined;
      }
      const index = contactIndex(id);
      if (index >= 0) {
        end(index);
      }
    },
    recheck() {
      if (press !== null) {
        const contact = contacts[0]!;
        checkTap(contact.x, contact.y, surface.getBoundingClientRect());
      }
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      abort.abort();
      reset();
    },
  };
}

export function attachViewportNavigation(
  surface: Surface,
  camera: ViewportCamera,
): ViewportNavigationHandle {
  const view = surface.ownerDocument.defaultView;
  if (!view) {
    throw new Error('Viewport requires a document with a window');
  }
  const media = view.matchMedia('(prefers-reduced-motion: reduce)');
  const abort = new view.AbortController();
  function updateMotion(): void {
    camera.setReducedMotion(media.matches);
  }
  const navigation = attachNavigation(surface, camera, view);
  try {
    updateMotion();
    const { refreshSize } = observeSurfaceSize(surface, view, abort.signal, (width, height) => {
      if (!width || !height) {
        navigation.reset();
      }
      camera.resize(width, height);
    });
    refreshSize();
    media.addEventListener('change', updateMotion, { signal: abort.signal });
    return {
      refreshSize,
      dispose() {
        abort.abort();
        navigation.dispose();
      },
    };
  } catch (error) {
    abort.abort();
    navigation.dispose();
    throw error;
  }
}
