import {
  acceptsSurfaceKey,
  acceptsSurfacePointer,
  pathHasControl,
  type Surface,
  type SurfaceKeys,
} from './surface-events.js';
import { observeSurfaceSize } from './surface-size.js';
import { pinchCamera, type ViewportCamera } from './camera.js';

const capturedSurfaces = new WeakMap<object, Map<number, WeakRef<HTMLElement>>>();
const mountedSurfaces = new WeakMap<HTMLElement, number>();
const ownedSurfaceEvents = new WeakMap<PointerEvent, WeakRef<HTMLElement>>();

function registerMountedSurface(surface: HTMLElement): void {
  mountedSurfaces.set(surface, (mountedSurfaces.get(surface) ?? 0) + 1);
}

function unregisterMountedSurface(surface: HTMLElement): void {
  const count = mountedSurfaces.get(surface) ?? 0;
  if (count <= 1) {
    mountedSurfaces.delete(surface);
  } else {
    mountedSurfaces.set(surface, count - 1);
  }
}

function recordSurfaceCapture(view: object, id: number, surface: HTMLElement): void {
  let map = capturedSurfaces.get(view);
  if (!map) {
    map = new Map();
    capturedSurfaces.set(view, map);
  }
  map.set(id, new WeakRef(surface));
}

function clearSurfaceCapture(view: object, id: number, surface: HTMLElement): void {
  const map = capturedSurfaces.get(view);
  if (!map) {
    return;
  }
  const holder = map.get(id)?.deref();
  if (!holder || holder === surface) {
    map.delete(id);
    if (map.size === 0) {
      capturedSurfaces.delete(view);
    }
  }
}

function hasOtherSurfaceCapture(view: object, id: number, surface: HTMLElement): boolean {
  const map = capturedSurfaces.get(view);
  if (!map) {
    return false;
  }
  const holder = map.get(id)?.deref();
  if (!holder || !holder.isConnected) {
    map.delete(id);
    if (map.size === 0) {
      capturedSurfaces.delete(view);
    }
    return false;
  }
  return holder !== surface;
}

interface Contact {
  id: number;
  readonly isTouch: boolean;
  x: number;
  y: number;
  valid: boolean;
  action: PointerAction | undefined;
  pendingCapture: AbortController | undefined;
  pendingMoveSeq: number;
  lastMoveSeq: number;
  exceededRadius?: boolean;
  exceededMoveSeq?: number;
  focusLoss?: number;
  releasing?: boolean;
  released?: boolean;
  releaseUpX?: number;
  releaseUpY?: number;
  releaseUpEvent?: PointerEvent | undefined;
  releaseUpPan?: boolean;
  releaseUpStarted?: boolean;
  releaseUpCrossed?: boolean;
  releaseUpHoverRev?: number;
  releaseUpHoverSample?: number;
  releaseUpMotionSeq?: number;
  releaseUpGen?: number;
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

export interface ChoiceRadius {
  readonly dx: number;
  readonly dy: number;
  readonly width: number;
  readonly height: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface PointerAction {
  readonly blocksTap: boolean;
  move(
    x: number,
    y: number,
    dragging: boolean,
    samples?: readonly PointerEvent[],
    eventActive?: () => boolean,
  ): void;
  missMove(): boolean;
  captureRelease(
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    snapshot: ReleaseSnapshot | null,
    rect: DOMRectReadOnly,
  ): ReleaseSnapshot;
  checkRelease(x: number, y: number, rect: DOMRectReadOnly): void;
  release(
    x: number,
    y: number,
    dragging: boolean,
    admission?: ReleaseSnapshot,
    hoverMode?: ReleaseHoverMode,
    unclassified?: boolean,
    eventActive?: () => boolean,
    choiceRadius?: ChoiceRadius,
    onRemember?: (sample?: number) => void,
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
  pinchAt?(
    xCss: number,
    yCss: number,
    factor: number,
    dxCss: number,
    dyCss: number,
    beforeInvalidate?: (zoom: number) => void,
  ): void;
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
  captureTap(event: PointerEvent, rect: DOMRectReadOnly): void;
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
  ownsTap(press: Press, x: number, y: number, rect: DOMRectReadOnly): boolean;
  tap(press: Press, x: number, y: number, toggle: boolean): void;
  hover(event: PointerEvent, held?: boolean, keepHover?: boolean, notifyPlacement?: boolean): void;
  trackEvent(event: PointerEvent, sample: number, mode?: 0 | 1 | 2, token?: number): void;
  confirmEvent(event: PointerEvent): boolean;
  wakeBlockedHover(): void;
  untrackEvent(event: PointerEvent): void;
  untrackTentative(event: PointerEvent): boolean;
  watchEvent<T>(event: PointerEvent, sample: number, run: () => T, token?: number | null): T;
  watchEventSample(sample: number): void;
  rememberPosition(x: number, y: number, event?: PointerEvent): void;
  rejectMotion(x?: number, y?: number): number;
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

export const TAP_RADIUS_CSS = 4;
// Used CSS dimensions are serialized with limited precision.
const CSS_SIZE_ROUNDOFF = 5e-6;
// Tracks pointerdown events that already passed window-capture on some adapter,
// so an adapter created mid-dispatch cannot inherit a press from a prior scene.
const dispatchedPointerDowns = new WeakSet<PointerEvent>();
// Tracks active-contact / active-gesture pointer events that passed window-capture,
// preventing a recreated adapter or stale navigation move from acting on a new contact.
const dispatchedActiveEvents = new WeakSet<PointerEvent>();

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
  focused(): boolean;
  abandon(id: number): void;
  recheck(): void;
  syncRoots(): void;
  isForeignEvent(event: PointerEvent): boolean;
  dispose(): void;
} {
  let disposed = false;
  registerMountedSurface(surface);
  const contacts: Contact[] = [];
  let seenDown: WeakSet<PointerEvent> | undefined;
  let uneditableDown: WeakSet<PointerEvent> | undefined;
  let nextMoveSeq = 0;
  let idleKind: 0 | 1 | 2 = 0;
  let idleEventRef: WeakRef<PointerEvent> | undefined;
  let idleEvicted = 0;
  let idleRev = 0;
  let idleSample = 0;
  let idleMotion = 0;
  let idleGen = 0;
  let idleToken = 0;
  let deferKind: 0 | 1 | 2 = 0;
  let deferEventRef: WeakRef<PointerEvent> | undefined;
  let deferRev = 0;
  let deferSample = 0;
  let deferMotion = 0;
  let deferGen = 0;
  let deferToken = 0;
  type ShadowCaptureEntry = {
    readonly holder: WeakRef<Node>;
    readonly root: WeakRef<ShadowRoot>;
    readonly own: boolean;
    readonly slotRef: WeakRef<Node> | undefined;
    readonly slotName: string | null;
    readonly holderSlotAttr: string | null;
    readonly holderParent: WeakRef<Node> | undefined;
    readonly hostChild: WeakRef<Node> | undefined;
    readonly hostChildSlotAttr: string | null;
    readonly hostChildParent: WeakRef<Node> | undefined;
  };
  let shadowCaptures: Map<number, ShadowCaptureEntry> | undefined;
  let foreignHostCaptures: Map<number, WeakRef<Node>> | undefined;
  let seenClosedGotCapture: WeakSet<Event> | undefined;
  let seenClearedLostCapture: WeakSet<Event> | undefined;
  let focusLossSeq = 0;
  let handledBlur: WeakSet<Event> | undefined;
  let handledVisibility: WeakSet<Event> | undefined;
  let handledLeave: WeakSet<Event> | undefined;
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
    readonly id: number;
    readonly token: number;
    readonly hoverRevision: number;
    readonly hoverSample: number;
    readonly activeElement: WeakRef<Element> | null;
    readonly focusLoss: number;
    readonly multiContact: boolean;
    valid: boolean;
  };
  let downCapture: WeakMap<PointerEvent, DownCaptureRecord> | undefined;
  let pendingDown: DownCaptureRecord | undefined;
  type ReleaseRecord = {
    contact: Contact | undefined;
    readonly id: number;
    admission: ReleaseSnapshot | undefined;
    hoverRevision: number;
    hoverSample: number;
    readonly motionSeq: number;
    readonly generation: number;
    readonly token: number;
    readonly hadContact: boolean;
    tracked?: boolean;
    exceededRadius?: boolean | undefined;
    tapRect?: DOMRectReadOnly | undefined;
  };
  let releases: WeakMap<PointerEvent, ReleaseRecord> | undefined;
  type CancelHoverRecord = {
    readonly contact: Contact | undefined;
    readonly id: number;
    readonly moveSeq: number;
    readonly pendingSeq?: number;
    readonly exceededRadius?: boolean;
    readonly hoverRevision: number;
    hoverSample: number;
    motionSeq: number;
    readonly generation?: number;
    readonly hadContact: boolean;
    readonly tracked?: boolean;
  };
  let cancelHover: WeakMap<PointerEvent, CancelHoverRecord> | undefined;
  let ending: Contact | undefined;
  let endingToken: number | undefined;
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
    readonly generation: number;
  };
  let armedMoves: WeakMap<PointerEvent, ArmedMoveRecord> | undefined;
  let press: Press | null = null;
  let checkingTravel: Press | null = null;
  let pinch: Pinch | null = null;
  let pendingPanContact: Contact | undefined;
  let pendingPanSeq = 0;
  let pendingPanEvent: PointerEvent | undefined;
  let pendingPanFromX = 0;
  let pendingPanFromY = 0;
  let pendingPanToX = 0;
  let pendingPanToY = 0;
  let pendingPanDrag = false;
  let pendingPanRev: number | undefined;
  let pendingPanSample: number | undefined;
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

  function clearPendingPan(): void {
    pendingPanContact = undefined;
    pendingPanSeq = 0;
    pendingPanEvent = undefined;
    pendingPanDrag = false;
    pendingPanRev = undefined;
    pendingPanSample = undefined;
  }

  function clearReleaseUp(contact: Contact): void {
    contact.released = false;
    contact.releaseUpEvent = undefined;
    contact.releaseUpPan = false;
    contact.releaseUpStarted = false;
    contact.releaseUpCrossed = false;
  }

  function rejectPreventedPendingPan(targetContact?: Contact): void {
    if (
      !disposed &&
      pointer &&
      contacts.length === 1 &&
      pendingPanContact === (targetContact ?? contacts[0]) &&
      pendingPanEvent?.defaultPrevented &&
      pendingPanEvent.pointerType !== 'touch' &&
      pointer.hoverSample === pendingPanSample
    ) {
      pointer.rejectMotion();
    }
  }

  function resetBaselines(): void {
    pinch = null;
    press = null;
    dragging = contacts.length > 0;
    const hadPending = Boolean(pendingPanContact && contacts.includes(pendingPanContact));
    const pendingEv = hadPending ? pendingPanEvent : undefined;
    const pendingRev = pendingPanRev;
    const pendingSample = pendingPanSample;
    const singleContact = contacts.length === 1;
    const singleNonTouch = singleContact && !contacts[0]!.isTouch;
    const releaseEv = singleContact ? contacts[0]!.releaseUpEvent : undefined;
    const releaseRev = singleContact ? contacts[0]!.releaseUpHoverRev : undefined;
    const releaseSample = singleContact ? contacts[0]!.releaseUpHoverSample : undefined;
    if (hadPending) {
      pendingPanContact!.x = pendingPanToX;
      pendingPanContact!.y = pendingPanToY;
    }
    clearPendingPan();
    for (const contact of contacts) {
      contact.valid = false;
      contact.exceededMoveSeq = 0;
      clearReleaseUp(contact);
    }
    runBoth(
      () => {
        if (!disposed) {
          pointer?.interrupt();
        }
      },
      () => {
        if (!disposed && singleContact && pointer) {
          if (
            pendingEv?.defaultPrevented &&
            pendingEv.pointerType !== 'touch' &&
            pointer.hoverSample === pendingSample
          ) {
            if (pointer.hoverRevision !== pendingRev) {
              pointer.rejectMotion();
            } else {
              pointer.clearHover();
            }
          } else if (
            releaseEv?.defaultPrevented &&
            releaseEv.pointerType !== 'touch' &&
            pointer.hoverSample === releaseSample
          ) {
            if (pointer.hoverRevision !== releaseRev) {
              pointer.rejectMotion();
            } else {
              pointer.clearHover();
            }
          } else if (singleNonTouch) {
            pointer.rejectMotion();
          }
        }
      },
    );
  }

  let usableWidth = 0;
  let usableHeight = 0;

  function hasSurfaceSize(): boolean {
    if (!pointer) {
      return true;
    }
    const { width, height } = pointer.size();
    usableWidth = width;
    usableHeight = height;
    return width > 0 && height > 0;
  }

  function rebaseContacts(contact: Contact, x: number, y: number): void {
    for (const item of contacts) {
      item.valid = true;
    }
    contact.x = x;
    contact.y = y;
    pinch = null;
    if (contacts.length === 1) {
      panX = x;
      panY = y;
    }
  }

  function usable(rect: DOMRect): boolean {
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      camera.widthCss > 0 &&
      camera.heightCss > 0 &&
      (!pointer || (pointer.canNavigate() && hasSurfaceSize()))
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

  function invalidatePendingDown(id?: number, cancelArmed = true): boolean {
    if (pendingDown && (id === undefined || pendingDown.id === id)) {
      const record = pendingDown;
      record.valid = false;
      pendingDown = undefined;
      if (cancelArmed && record.token !== 0 && pointer?.gestureToken === record.token) {
        pointer.interrupt();
        return true;
      }
    }
    return false;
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

  function surfaceTargetsPoint(event: PointerEvent): boolean {
    const path = event.composedPath();
    if (path.includes(surface)) {
      return !pathHasControl(path, view);
    }
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot) {
      if (node.mode === 'closed' && path.includes(node.host)) {
        const rect = surface.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && allowsPoint(event.clientX, event.clientY, rect);
      }
      node = node.host.getRootNode();
    }
    return false;
  }

  function activeElementRef(element: Element | null): WeakRef<Element> | null {
    return element ? new WeakRef(element) : null;
  }

  function applyPinch(
    rect: DOMRectReadOnly,
    sx: number,
    sy: number,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    otherFromX: number,
    otherFromY: number,
    otherToX: number,
    otherToY: number,
  ): void {
    const stepDx = (toX - fromX) * sx + (otherToX - otherFromX) * sx;
    const stepDy = (toY - fromY) * sy + (otherToY - otherFromY) * sy;
    const after = Math.hypot((toX - otherToX) * sx, (toY - otherToY) * sy);
    if (!pinch || pinch.sx !== sx || pinch.sy !== sy || pinch.appliedZoom !== camera.zoom) {
      const before = Math.hypot((fromX - otherFromX) * sx, (fromY - otherFromY) * sy);
      pinch = { distance: before || after, zoom: camera.zoom, appliedZoom: camera.zoom, sx, sy };
    }
    const midX = (fromX - rect.left + (otherFromX - rect.left)) / 2;
    const midY = (fromY - rect.top + (otherFromY - rect.top)) / 2;
    // Pointer moves for the two contacts arrive separately. An intermediate
    // clamp or coincidence must not change the pair's reference scale.
    if (after > 0 && pinch.distance > 0) {
      const active = pinch;
      const factor = (pinch.zoom / camera.zoom) * (after / pinch.distance);
      const px = midX * sx;
      const py = midY * sy;
      const dx = stepDx / 2;
      const dy = stepDy / 2;
      const markZoom = (zoom: number): void => {
        if (pinch === active) {
          pinch.appliedZoom = zoom;
        }
      };
      if (pointer?.pinchAt) {
        pointer.pinchAt(px, py, factor, dx, dy, markZoom);
        return;
      }
      if (!pointer && pinchCamera(camera, px, py, factor, dx, dy, markZoom)) {
        return;
      }
      runBoth(
        () => {
          if (pointer) {
            pointer.zoomAt(px, py, factor);
          } else {
            camera.zoomAt(px, py, factor);
          }
        },
        () => {
          if (disposed || pinch !== active) {
            return;
          }
          pinch.appliedZoom = camera.zoom;
          if (dx || dy) {
            camera.panBy(dx, dy);
          }
        },
      );
      return;
    }
    if (stepDx || stepDy) {
      camera.panBy(stepDx / 2, stepDy / 2);
    }
  }

  function settlePendingMove(
    deliveredSeq?: number,
    moveRect?: DOMRectReadOnly,
    deferSinglePan = false,
    clearHover = true,
  ): void {
    const contact = pendingPanContact;
    const seq = pendingPanSeq;
    const pendingEvent = pendingPanEvent;
    const pendingDrag = pendingPanDrag;
    const pendingIntent = pendingPanRev;
    const pendingSample = pendingPanSample;
    if (!contact || !seq) {
      return;
    }
    const fromX = pendingPanFromX;
    const fromY = pendingPanFromY;
    const toX = pendingPanToX;
    const toY = pendingPanToY;
    clearPendingPan();
    if (deliveredSeq !== undefined && seq === deliveredSeq) {
      return;
    }
    if (disposed) {
      return;
    }
    let idx = contacts.indexOf(contact);
    if (idx < 0 || idx > 1) {
      return;
    }
    if (!contact.valid) {
      contact.x = toX;
      contact.y = toY;
      return;
    }
    if (contacts.length > 1) {
      if (!prunePendingSiblings(contact)) {
        return;
      }
      idx = contacts.indexOf(contact);
      if (idx < 0 || idx > 1) {
        return;
      }
    }
    const prevented = Boolean(pendingEvent?.defaultPrevented);
    if (contacts.length === 1) {
      if (prevented) {
        panX += toX - fromX;
        panY += toY - fromY;
        contact.x = toX;
        contact.y = toY;
        if (
          pendingEvent &&
          pendingEvent.pointerType !== 'touch' &&
          pointer &&
          pointer.hoverSample === pendingSample
        ) {
          if (clearHover && pointer.hoverRevision === pendingIntent) {
            pointer.clearHover();
          } else {
            pointer.rejectMotion();
          }
        }
        return;
      }
      contact.x = toX;
      contact.y = toY;
      if (!pendingDrag || contact.action) {
        return;
      }
      press = null;
      dragging = true;
      if (deferSinglePan || (toX === panX && toY === panY)) {
        return;
      }
      const rect = moveRect ?? surface.getBoundingClientRect();
      if (
        !disposed &&
        usable(rect) &&
        contacts.length === 1 &&
        contacts[0] === contact &&
        contact.valid
      ) {
        updateScale(rect, true);
        if (
          !disposed &&
          contacts.length === 1 &&
          contacts[0] === contact &&
          contact.valid &&
          (toX !== panX || toY !== panY)
        ) {
          const dx = (toX - panX) * scaleX;
          const dy = (toY - panY) * scaleY;
          panX = toX;
          panY = toY;
          runBoth(
            () => {
              if (dx || dy) {
                camera.panBy(dx, dy);
              }
            },
            () => {
              if (clearHover && currentHover(pendingIntent, pendingSample)) {
                pointer?.clearHover();
              }
            },
          );
        }
      }
      return;
    }
    if (prevented) {
      pinch = null;
      contact.x = toX;
      contact.y = toY;
      return;
    }
    const other = contacts[1 - idx];
    if (other?.valid && (toX !== contact.x || toY !== contact.y)) {
      const rect = moveRect ?? surface.getBoundingClientRect();
      if (!disposed && usable(rect) && contacts[idx] === contact && contacts[1 - idx] === other) {
        updateScale(rect, true);
        if (!disposed && contacts[idx] === contact && contacts[1 - idx] === other) {
          const oldX = contact.x;
          const oldY = contact.y;
          contact.x = toX;
          contact.y = toY;
          applyPinch(
            rect,
            scaleX,
            scaleY,
            oldX,
            oldY,
            toX,
            toY,
            other.x,
            other.y,
            other.x,
            other.y,
          );
          return;
        }
      }
    }
    if (contacts[idx] === contact) {
      contact.x = toX;
      contact.y = toY;
    }
  }

  function recordPendingMove(
    contact: Contact,
    seq: number,
    event: PointerEvent,
    measuredRect?: DOMRectReadOnly,
    measuredScale = false,
    hoverRev?: number,
    hoverSample?: number,
  ): void {
    if (disposed || contact.action) {
      return;
    }
    const idx = contacts.indexOf(contact);
    if (idx < 0 || idx > 1) {
      return;
    }
    const hadPending = pendingPanContact !== undefined;
    try {
      settlePendingMove();
    } finally {
      if (!disposed && !contact.action && contact.lastMoveSeq === seq && !pendingPanContact) {
        const liveIdx = contacts.indexOf(contact);
        if (liveIdx >= 0 && liveIdx <= 1) {
          const validGeometry =
            (pointer !== undefined &&
              camera.widthCss > 0 &&
              camera.heightCss > 0 &&
              pointer.canNavigate() &&
              ((!hadPending && measuredScale) || updateScale())) ||
            (() => {
              const box =
                (!hadPending ? measuredRect : undefined) ?? surface.getBoundingClientRect();
              return usable(box) && updateScale(box, true);
            })();
          if (!disposed && !contact.action && contacts[liveIdx] === contact) {
            if (!validGeometry) {
              contact.x = event.clientX;
              contact.y = event.clientY;
              if (contacts.length === 1 && event.pointerType !== 'touch') {
                pointer?.rejectMotion();
              }
            } else if (!contact.valid) {
              rebaseContacts(contact, event.clientX, event.clientY);
              if (contacts.length === 1 && event.pointerType !== 'touch') {
                pointer?.rejectMotion();
              }
            } else {
              pendingPanContact = contact;
              pendingPanSeq = seq;
              pendingPanEvent = event;
              pendingPanFromX = contact.x;
              pendingPanFromY = contact.y;
              pendingPanToX = event.clientX;
              pendingPanToY = event.clientY;
              pendingPanDrag = dragging || Boolean(contact.exceededRadius);
              pendingPanRev = hoverRev;
              pendingPanSample = hoverSample;
            }
          }
        }
      }
    }
  }

  let checkedTapRect: DOMRect | undefined;
  let checkedScale = false;
  function checkSingleMoveRadius(contact: Contact, event: PointerEvent): boolean {
    let tapRect: DOMRect | undefined;
    let moveExceeded = false;
    checkedScale = false;
    const previousChecking = checkingTravel;
    checkingTravel = press;
    try {
      const hasScale =
        updateScale() ||
        (() => {
          tapRect = surface.getBoundingClientRect();
          return usable(tapRect) && updateScale(tapRect, true);
        })();
      checkedScale = hasScale;
      if (hasScale && contacts.includes(contact)) {
        if (exceedsRadius(event.clientX, event.clientY)) {
          press = null;
          moveExceeded = true;
          if (!contact.action || contact.action.blocksTap) {
            contact.exceededRadius = true;
          }
        } else {
          const samples = event.getCoalescedEvents?.();
          if (samples && contacts.includes(contact)) {
            for (const { clientX, clientY } of samples) {
              if (clientX === event.clientX && clientY === event.clientY) {
                continue;
              }
              if (exceedsRadius(clientX, clientY)) {
                press = null;
                moveExceeded = true;
                if (!contact.action || contact.action.blocksTap) {
                  contact.exceededRadius = true;
                }
                break;
              }
            }
          }
          if (press !== null && contacts.includes(contact)) {
            tapRect ??= surface.getBoundingClientRect();
            if (tapRect.width > 0 && tapRect.height > 0) {
              if (samples) {
                for (const { clientX, clientY } of samples) {
                  if (press === null || !contacts.includes(contact)) {
                    break;
                  }
                  if (clientX === event.clientX && clientY === event.clientY) {
                    continue;
                  }
                  checkTap(clientX, clientY, tapRect);
                }
              }
              if (press !== null && contacts.includes(contact)) {
                checkTap(event.clientX, event.clientY, tapRect);
              }
            }
          }
        }
      }
    } finally {
      checkingTravel = previousChecking;
    }
    checkedTapRect = tapRect;
    return moveExceeded;
  }

  function updateScale(rect?: DOMRectReadOnly, sizeKnown = false): boolean {
    if (pointer) {
      let width: number;
      let height: number;
      if (sizeKnown) {
        width = usableWidth;
        height = usableHeight;
      } else {
        const size = pointer.size();
        width = size.width;
        height = size.height;
      }
      if (width <= 0 || height <= 0) {
        return false;
      }
      const scale = pointer.scale();
      if (scale) {
        scaleX = scale.x;
        scaleY = scale.y;
        return true;
      }
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return false;
      }
      scaleX = width / rect.width;
      scaleY = height / rect.height;
      return true;
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return false;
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
    return true;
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

  let surfaceFocused = focusScope().activeElement === surface;

  function nodeInSurface(target: Node | null): boolean {
    let current: Node | null = target;
    while (current) {
      if (current === surface) {
        return true;
      }
      if (current instanceof view.Element && current.assignedSlot) {
        current = current.assignedSlot;
      } else {
        current = current instanceof view.ShadowRoot ? current.host : current.parentNode;
      }
    }
    return false;
  }

  function isSurfaceShadowHost(target: Node): boolean {
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot) {
      if (node.host === target) {
        return true;
      }
      node = node.host.getRootNode();
    }
    return false;
  }

  function isAncestorRootOfSurface(root: ShadowRoot): boolean {
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot) {
      if (node === root) {
        return true;
      }
      node = node.host.getRootNode();
    }
    return false;
  }

  function holderInRoot(holder: Node, root: ShadowRoot): boolean {
    let cur = holder.getRootNode();
    while (cur instanceof view.ShadowRoot) {
      if (cur === root) {
        return true;
      }
      cur = cur.host.getRootNode();
    }
    return false;
  }

  function holderAssociatedWithRoot(holder: Node, root: ShadowRoot): boolean {
    let cur: Node = root;
    while (cur instanceof view.ShadowRoot) {
      if (
        holderInRoot(holder, cur) ||
        (typeof cur.host.contains === 'function' && cur.host.contains(holder))
      ) {
        return true;
      }
      cur = cur.host.getRootNode();
    }
    return false;
  }

  function canBeSlottedIntoSurfaceRoot(holder: Node, surfaceRoot: ShadowRoot): boolean {
    let cur: Node = surfaceRoot;
    while (cur instanceof view.ShadowRoot) {
      if (
        cur.host !== holder &&
        typeof cur.host.contains === 'function' &&
        cur.host.contains(holder)
      ) {
        return true;
      }
      cur = cur.host.getRootNode();
    }
    return false;
  }

  function isInSurfaceTree(node: Node): boolean {
    return (
      (typeof surface.contains === 'function' && surface.contains(node)) || nodeInSurface(node)
    );
  }

  function readSlotAttr(node: Node | null): string | null {
    if (!node) {
      return null;
    }
    const el = node as Element & { slot?: string };
    if (typeof el.getAttribute === 'function') {
      const attr = el.getAttribute('slot');
      if (attr !== null && attr !== undefined) {
        return attr;
      }
    }
    return typeof el.slot === 'string' ? el.slot : null;
  }

  function readSlotName(node: Node | null): string | null {
    if (!node) {
      return null;
    }
    const el = node as HTMLSlotElement;
    if (typeof el.getAttribute === 'function') {
      const attr = el.getAttribute('name');
      if (attr !== null && attr !== undefined) {
        return attr;
      }
    }
    return typeof el.name === 'string' ? el.name : null;
  }

  function nodeContainsOrEquals(container: Node, target: Node): boolean {
    return (
      container === target ||
      (typeof (container as Element).contains === 'function' &&
        (container as Element).contains(target))
    );
  }

  function classifySlottedInRoot(
    holder: Node,
    surfaceRoot: ShadowRoot,
  ): 'own' | 'foreign' | 'unverified' {
    const chain: ShadowRoot[] = [];
    let nextRoot: Node = surfaceRoot;
    while (nextRoot instanceof view.ShadowRoot) {
      chain.push(nextRoot);
      if (
        nextRoot.host !== holder &&
        typeof nextRoot.host.contains === 'function' &&
        nextRoot.host.contains(holder)
      ) {
        break;
      }
      nextRoot = nextRoot.host.getRootNode();
    }
    let cur: Node = holder;
    for (let i = chain.length - 1; i >= 0; i--) {
      const sr = chain[i]!;
      if (sr.host === cur || typeof sr.host.contains !== 'function' || !sr.host.contains(cur)) {
        return 'foreign';
      }
      let hostChild: Node | null = cur;
      while (hostChild && hostChild.parentNode !== sr.host) {
        hostChild = hostChild.parentNode;
      }
      if (!hostChild) {
        return 'foreign';
      }
      let matchedSlot: HTMLSlotElement | null = null;
      const directAssigned = hostChild instanceof view.Element ? hostChild.assignedSlot : null;
      if (directAssigned && directAssigned.getRootNode() === sr) {
        matchedSlot = directAssigned;
      } else if (typeof sr.querySelectorAll === 'function') {
        const slots = sr.querySelectorAll('slot');
        if (slots.length === 0) {
          return 'foreign';
        }
        let checked = false;
        for (let j = 0; j < slots.length; j++) {
          const slot = slots[j] as HTMLSlotElement;
          if (typeof slot.assignedNodes !== 'function') {
            continue;
          }
          checked = true;
          const assigned = slot.assignedNodes();
          for (let k = 0; k < assigned.length; k++) {
            const node = assigned[k]!;
            if (node === hostChild || nodeContainsOrEquals(node, cur)) {
              matchedSlot = slot;
              break;
            }
          }
          if (matchedSlot) {
            break;
          }
        }
        if (!matchedSlot) {
          return checked ? 'foreign' : 'unverified';
        }
      } else {
        return 'unverified';
      }
      cur = matchedSlot;
    }
    return isInSurfaceTree(cur) ? 'own' : 'foreign';
  }

  function classifyShadowCapture(
    entry: ShadowCaptureEntry,
  ): 'own' | 'foreign' | 'unknown' | 'dead' {
    const root = entry.root.deref();
    if (!root || !findShadowRoot(root)?.trackPointer || !isAncestorRootOfSurface(root)) {
      return 'dead';
    }
    const holder = entry.holder.deref();
    if (!holder || !(holder as HTMLElement).isConnected) {
      return 'dead';
    }
    if (isInSurfaceTree(holder)) {
      return 'own';
    }
    const surfaceRoot = surface.getRootNode();
    if (surfaceRoot instanceof view.ShadowRoot && holderInRoot(holder, surfaceRoot)) {
      return 'foreign';
    }
    if (!holderAssociatedWithRoot(holder, root)) {
      return 'dead';
    }
    if (
      !(surfaceRoot instanceof view.ShadowRoot) ||
      !canBeSlottedIntoSurfaceRoot(holder, surfaceRoot)
    ) {
      return 'foreign';
    }
    const live = classifySlottedInRoot(holder, surfaceRoot);
    if (live !== 'unverified') {
      return live;
    }
    if (
      readSlotAttr(holder) !== entry.holderSlotAttr ||
      (entry.holderParent
        ? entry.holderParent.deref() !== holder.parentNode
        : holder.parentNode !== null)
    ) {
      return 'unknown';
    }
    if (entry.hostChild) {
      const hostChild = entry.hostChild.deref();
      if (
        !hostChild ||
        !nodeContainsOrEquals(hostChild, holder) ||
        readSlotAttr(hostChild) !== entry.hostChildSlotAttr ||
        (entry.hostChildParent && entry.hostChildParent.deref() !== hostChild.parentNode)
      ) {
        return 'unknown';
      }
    }
    if (entry.slotRef) {
      const slot = entry.slotRef.deref();
      if (!slot || !(slot as HTMLElement).isConnected || readSlotName(slot) !== entry.slotName) {
        return 'unknown';
      }
      return isInSurfaceTree(slot) ? 'own' : 'foreign';
    }
    return entry.own ? 'own' : 'foreign';
  }

  function makeShadowCaptureEntry(
    holder: Node,
    root: ShadowRoot,
    rootRef: WeakRef<ShadowRoot>,
    own: boolean,
    path: EventTarget[] | undefined,
  ): ShadowCaptureEntry {
    const surfaceRoot = surface.getRootNode();
    if (surfaceRoot instanceof view.ShadowRoot && holderInRoot(holder, surfaceRoot)) {
      return {
        holder: new WeakRef(holder),
        root: rootRef,
        own,
        slotRef: undefined,
        slotName: null,
        holderSlotAttr: null,
        holderParent: undefined,
        hostChild: undefined,
        hostChildSlotAttr: null,
        hostChildParent: undefined,
      };
    }
    let slotNode: Node | undefined;
    if (path) {
      const targetRoot = surfaceRoot instanceof view.ShadowRoot ? surfaceRoot : root;
      for (let i = 1; i < path.length; i++) {
        const step = path[i];
        if (step === targetRoot) {
          break;
        }
        if (step instanceof view.Node && step.getRootNode() === targetRoot) {
          slotNode = step;
          break;
        }
      }
    }
    const slotHost = surfaceRoot instanceof view.ShadowRoot ? surfaceRoot.host : root.host;
    let hostChildNode: Node | undefined;
    let cur: Node | null = holder;
    while (cur && cur.parentNode && cur.parentNode !== slotHost && cur.parentNode !== root.host) {
      cur = cur.parentNode;
    }
    if (cur && cur !== holder && (cur.parentNode === slotHost || cur.parentNode === root.host)) {
      hostChildNode = cur;
    }
    return {
      holder: new WeakRef(holder),
      root: rootRef,
      own,
      slotRef: slotNode ? new WeakRef(slotNode) : undefined,
      slotName: slotNode ? readSlotName(slotNode) : null,
      holderSlotAttr: readSlotAttr(holder),
      holderParent: holder.parentNode ? new WeakRef(holder.parentNode) : undefined,
      hostChild: hostChildNode ? new WeakRef(hostChildNode) : undefined,
      hostChildSlotAttr: hostChildNode ? readSlotAttr(hostChildNode) : null,
      hostChildParent: hostChildNode?.parentNode
        ? new WeakRef(hostChildNode.parentNode)
        : undefined,
    };
  }

  function isAncestorShadowHost(target: EventTarget | null, holder: Node): boolean {
    let cur = holder.getRootNode();
    while (cur instanceof view.ShadowRoot) {
      if (cur.host === target) {
        return true;
      }
      cur = cur.host.getRootNode();
    }
    return false;
  }

  function mayEnterDeeperRoot(
    root: ShadowRoot,
    target: Node,
    path: EventTarget[] | undefined,
  ): boolean {
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot && node !== root) {
      if (
        node.host === target ||
        (typeof node.host.contains === 'function' && node.host.contains(target)) ||
        Boolean(path && path.includes(node.host))
      ) {
        return true;
      }
      node = node.host.getRootNode();
    }
    return false;
  }

  function clearForeignCapture(id: number, target: EventTarget | null): void {
    const onDoc = target === surface.ownerDocument;
    const shadowCap = shadowCaptures?.get(id);
    if (shadowCap) {
      const holder = shadowCap.holder.deref();
      if (
        onDoc ||
        !holder ||
        !(holder as HTMLElement).isConnected ||
        holder === target ||
        isAncestorShadowHost(target, holder)
      ) {
        shadowCaptures!.delete(id);
      }
    }
    const hostCap = foreignHostCaptures?.get(id);
    if (hostCap) {
      const holder = hostCap.deref();
      if (
        onDoc ||
        !holder ||
        !(holder as HTMLElement).isConnected ||
        holder === target ||
        isAncestorShadowHost(target, holder)
      ) {
        foreignHostCaptures!.delete(id);
      }
    }
  }

  function pruneForeignCaptures(): void {
    if (shadowCaptures) {
      for (const [pid, entry] of shadowCaptures) {
        if (classifyShadowCapture(entry) === 'dead') {
          shadowCaptures.delete(pid);
        }
      }
    }
    if (foreignHostCaptures) {
      for (const [pid, ref] of foreignHostCaptures) {
        const holder = ref.deref();
        if (!holder || !(holder as HTMLElement).isConnected || !isSurfaceShadowHost(holder)) {
          foreignHostCaptures.delete(pid);
        }
      }
    }
  }

  type SurfaceHit = 'hit' | 'tentative' | 'defer' | 'miss';

  function classifySurfaceEvent(event: PointerEvent): SurfaceHit {
    const target = event.target;
    if (!target || typeof view.Node !== 'function' || !(target instanceof view.Node)) {
      return 'hit';
    }
    if (
      (typeof surface.contains === 'function' && surface.contains(target)) ||
      nodeInSurface(target)
    ) {
      return 'hit';
    }
    let node = surface.getRootNode();
    const surfaceRoot = node;
    let closedHost: Element | undefined;
    while (node instanceof view.ShadowRoot) {
      if (node.mode === 'closed') {
        closedHost = node.host;
      }
      const isHost = target === node.host;
      const inHost =
        isHost || (typeof node.host.contains === 'function' && node.host.contains(target));
      if (inHost) {
        if (!closedHost) {
          const path = typeof event.composedPath === 'function' ? event.composedPath() : undefined;
          return path && path.length > 0
            ? path.includes(surface)
              ? 'hit'
              : 'miss'
            : isHost
              ? 'hit'
              : 'miss';
        }
        let effectiveTarget: Node = target;
        if (node.mode !== 'closed') {
          const path = typeof event.composedPath === 'function' ? event.composedPath() : undefined;
          if (path && path.length > 0) {
            if (!path.includes(closedHost)) {
              return 'miss';
            }
            if (path[0] instanceof view.Node) {
              effectiveTarget = path[0];
              let targetRoot =
                typeof effectiveTarget.getRootNode === 'function'
                  ? effectiveTarget.getRootNode()
                  : null;
              while (
                targetRoot instanceof view.ShadowRoot &&
                !isAncestorRootOfSurface(targetRoot)
              ) {
                effectiveTarget = targetRoot.host;
                targetRoot =
                  typeof effectiveTarget.getRootNode === 'function'
                    ? effectiveTarget.getRootNode()
                    : null;
              }
            }
          }
        }
        if (hasOtherSurfaceCapture(view, event.pointerId, surface)) {
          const existingCap = shadowCaptures?.get(event.pointerId);
          if (existingCap?.own) {
            shadowCaptures!.delete(event.pointerId);
          }
          return 'defer';
        }
        const shadowEntry = shadowCaptures?.get(event.pointerId);
        if (shadowEntry) {
          const status = classifyShadowCapture(shadowEntry);
          if (status === 'dead') {
            shadowCaptures!.delete(event.pointerId);
          } else if (status === 'own') {
            return 'tentative';
          } else if (status === 'unknown') {
            return 'defer';
          } else if (mountedSurfaces.has(shadowEntry.holder.deref() as HTMLElement)) {
            return 'defer';
          } else {
            return 'miss';
          }
        }
        const hostCapRef = foreignHostCaptures?.get(event.pointerId);
        if (hostCapRef) {
          const holder = hostCapRef.deref();
          if (!holder || !(holder as HTMLElement).isConnected || !isSurfaceShadowHost(holder)) {
            foreignHostCaptures!.delete(event.pointerId);
          } else {
            return 'miss';
          }
        }
        let ancestor = surfaceRoot;
        while (ancestor instanceof view.ShadowRoot) {
          const host = ancestor.host as HTMLElement;
          if (
            !mountedSurfaces.has(host) &&
            typeof host.hasPointerCapture === 'function' &&
            host.hasPointerCapture(event.pointerId)
          ) {
            return 'miss';
          }
          if (ancestor === node) {
            break;
          }
          ancestor = host.getRootNode();
        }
        if (!isHost || effectiveTarget !== closedHost) {
          if (
            surfaceRoot instanceof view.ShadowRoot &&
            canBeSlottedIntoSurfaceRoot(effectiveTarget, surfaceRoot)
          ) {
            const live = classifySlottedInRoot(effectiveTarget, surfaceRoot);
            if (live === 'own') {
              return 'tentative';
            }
            if (live === 'foreign') {
              return 'miss';
            }
          }
          return 'defer';
        }
        if (
          surfaceRoot instanceof view.ShadowRoot &&
          typeof surfaceRoot.elementFromPoint === 'function'
        ) {
          const hit = surfaceRoot.elementFromPoint(event.clientX, event.clientY);
          const inside =
            hit !== null &&
            ((typeof surface.contains === 'function' && surface.contains(hit)) ||
              nodeInSurface(hit) ||
              (canBeSlottedIntoSurfaceRoot(hit, surfaceRoot) &&
                classifySlottedInRoot(hit, surfaceRoot) === 'own'));
          return inside ? 'tentative' : 'defer';
        }
        return 'tentative';
      }
      node = node.host.getRootNode();
    }
    return 'miss';
  }

  function recordIdleCapture(
    kind: 1 | 2,
    event: PointerEvent,
    rev: number,
    sample: number,
    motion: number,
    gen: number,
    token: number,
  ): void {
    const hit = classifySurfaceEvent(event);
    if (hit === 'hit' || hit === 'tentative') {
      if (idleKind !== 0) {
        idleEvicted++;
      }
      idleKind = kind;
      idleEventRef = new WeakRef(event);
      idleRev = rev;
      idleSample = sample;
      idleMotion = motion;
      idleGen = gen;
      idleToken = token;
      pointer!.trackEvent(event, sample, hit === 'tentative' ? 1 : 0, rev - gen);
    } else if (hit === 'defer') {
      deferKind = kind;
      deferEventRef = new WeakRef(event);
      deferRev = rev;
      deferSample = sample;
      deferMotion = motion;
      deferGen = gen;
      deferToken = token;
      pointer!.trackEvent(event, sample, 2, rev - gen);
    }
  }

  function blurTargetsSurface(event: Event): boolean {
    const target = event.target;
    if (target === surface || target === view) {
      return true;
    }
    if (target && typeof view.Node === 'function' && target instanceof view.Node) {
      let node = surface.getRootNode();
      let closed = false;
      while (node instanceof view.ShadowRoot) {
        closed ||= node.mode === 'closed';
        if (target === node.host) {
          if (closed) {
            return surfaceFocused && focusScope().activeElement !== surface;
          }
          const path = typeof event.composedPath === 'function' ? event.composedPath() : undefined;
          return path && path.length > 0
            ? path.includes(surface)
            : surfaceFocused && focusScope().activeElement !== surface;
        }
        node = node.host.getRootNode();
      }
    }
    return false;
  }

  function interruptOnFocusChange(): void {
    if (
      (startingId !== undefined ||
        pointer?.active ||
        pendingDown !== undefined ||
        press !== null ||
        ending !== undefined) &&
      focusScope().activeElement !== surface
    ) {
      blur();
    }
  }

  function onFocusIn(): void {
    if (focusScope().activeElement === surface) {
      surfaceFocused = true;
      return;
    }
    surfaceFocused = false;
    if (pointer) {
      focusLossSeq++;
      interruptOnFocusChange();
    }
  }

  function handleSurfaceBlur(event: Event): void {
    if (handledBlur?.has(event)) {
      return;
    }
    (handledBlur ??= new WeakSet()).add(event);
    blur();
  }

  function onCaptureBlur(event: Event): void {
    if (!blurTargetsSurface(event)) {
      return;
    }
    handleSurfaceBlur(event);
  }

  type ShadowPointerHandlers = {
    readonly onPointer: EventListener;
    readonly onGotCapture: EventListener;
  };
  type ShadowRootEntry = {
    readonly ref: WeakRef<ShadowRoot>;
    trackPointer: boolean;
    handlers?: ShadowPointerHandlers | undefined;
  };
  const shadowRoots: ShadowRootEntry[] = [];
  const onCaptureLeave = pointer
    ? (event: Event): void => {
        if (event.target === surface) {
          handleSurfaceLeave(event as PointerEvent);
        }
      }
    : undefined;

  function handleShadowPointer(rootRef: WeakRef<ShadowRoot>, event: Event): void {
    const root = rootRef.deref();
    if (!root || !pointer) {
      return;
    }
    const ptr = event as PointerEvent;
    const target = ptr.target;
    if (!target || typeof view.Node !== 'function' || !(target instanceof view.Node)) {
      return;
    }
    const path = typeof ptr.composedPath === 'function' ? ptr.composedPath() : undefined;
    const inSurface =
      (typeof surface.contains === 'function' && surface.contains(target)) ||
      nodeInSurface(target) ||
      Boolean(path && path.includes(surface));
    if (inSurface) {
      const cap = shadowCaptures?.get(ptr.pointerId);
      if (cap) {
        const holder = cap.holder.deref();
        if (!holder) {
          shadowCaptures!.delete(ptr.pointerId);
        } else if (holder === target) {
          if (target === surface) {
            shadowCaptures!.delete(ptr.pointerId);
          } else if (!cap.own) {
            shadowCaptures!.set(
              ptr.pointerId,
              makeShadowCaptureEntry(target, root, rootRef, true, path),
            );
          }
        } else if (isAncestorShadowHost(target, holder)) {
          shadowCaptures!.delete(ptr.pointerId);
        }
      }
      if (idleEventRef?.deref() === ptr) {
        pointer.trackEvent(ptr, idleSample, 0, idleRev - idleGen);
      } else if (deferEventRef?.deref() === ptr) {
        pointer.trackEvent(ptr, deferSample, 0, deferRev - deferGen);
      } else {
        const armed = armedMoves?.get(ptr);
        if (armed && ptr.buttons === 0) {
          pointer.trackEvent(ptr, armed.hoverSample, 0, armed.hoverRevision - armed.generation);
        } else {
          const prior = cancelHover?.get(ptr);
          if (prior?.tracked) {
            pointer.trackEvent(
              ptr,
              prior.hoverSample,
              0,
              prior.generation !== undefined ? prior.hoverRevision - prior.generation : undefined,
            );
          } else {
            const rel = releases?.get(ptr);
            if (
              rel &&
              (rel.tracked ||
                (!rel.contact &&
                  contacts.length === 0 &&
                  ptr.pointerType !== 'touch' &&
                  ptr.buttons === 0))
            ) {
              pointer.trackEvent(ptr, rel.hoverSample, 0, rel.hoverRevision - rel.generation);
            }
          }
        }
      }
      return;
    }
    if (mayEnterDeeperRoot(root, target, path)) {
      return;
    }
    const cap = shadowCaptures?.get(ptr.pointerId);
    if (cap) {
      const holder = cap.holder.deref();
      if (!holder) {
        shadowCaptures!.delete(ptr.pointerId);
      } else if (holder === target) {
        if (cap.own) {
          shadowCaptures!.set(
            ptr.pointerId,
            makeShadowCaptureEntry(target, root, rootRef, false, path),
          );
        }
      } else if (isAncestorShadowHost(target, holder)) {
        shadowCaptures!.delete(ptr.pointerId);
      }
    }
    if (idleEventRef?.deref() === ptr) {
      idleKind = 0;
      idleEventRef = undefined;
    }
    if (deferEventRef?.deref() === ptr) {
      deferKind = 0;
      deferEventRef = undefined;
    }
    pointer.untrackEvent(ptr);
  }

  function handleShadowGotCapture(rootRef: WeakRef<ShadowRoot>, event: Event): void {
    const root = rootRef.deref();
    if (!root) {
      return;
    }
    (seenClosedGotCapture ??= new WeakSet()).add(event);
    const ptr = event as PointerEvent;
    const target = ptr.target;
    if (!target || typeof view.Node !== 'function' || !(target instanceof view.Node)) {
      return;
    }
    const path = typeof ptr.composedPath === 'function' ? ptr.composedPath() : undefined;
    const inSurface =
      (typeof surface.contains === 'function' && surface.contains(target)) ||
      nodeInSurface(target) ||
      Boolean(path && path.includes(surface));
    foreignHostCaptures?.delete(ptr.pointerId);
    if (inSurface) {
      if (target !== surface) {
        (shadowCaptures ??= new Map()).set(
          ptr.pointerId,
          makeShadowCaptureEntry(target, root, rootRef, true, path),
        );
      } else {
        shadowCaptures?.delete(ptr.pointerId);
      }
      return;
    }
    (shadowCaptures ??= new Map()).set(
      ptr.pointerId,
      makeShadowCaptureEntry(target, root, rootRef, false, path),
    );
  }

  const onShadowLostCapture = pointer
    ? (event: Event): void => {
        const ptr = event as PointerEvent;
        const entry = shadowCaptures?.get(ptr.pointerId);
        if (entry) {
          const holder = entry.holder.deref();
          if (!holder || holder === ptr.target || isAncestorShadowHost(ptr.target, holder)) {
            shadowCaptures!.delete(ptr.pointerId);
          }
        }
      }
    : undefined;

  function findShadowRoot(root: ShadowRoot): ShadowRootEntry | undefined {
    for (const entry of shadowRoots) {
      if (entry.ref.deref() === root) {
        return entry;
      }
    }
    return undefined;
  }

  function hasShadowRoot(root: ShadowRoot): boolean {
    return findShadowRoot(root) !== undefined;
  }

  function bindShadowPointer(entry: ShadowRootEntry, root: ShadowRoot): void {
    if (!pointer) {
      return;
    }
    const rootRef = entry.ref;
    const onPointer: EventListener = (event) => handleShadowPointer(rootRef, event);
    const onGotCapture: EventListener = (event) => handleShadowGotCapture(rootRef, event);
    entry.handlers = { onPointer, onGotCapture };
    root.addEventListener('pointermove', onPointer, {
      capture: true,
      passive: true,
    });
    root.addEventListener('pointerup', onPointer, {
      capture: true,
      passive: true,
    });
    root.addEventListener('gotpointercapture', onGotCapture, {
      capture: true,
      passive: true,
    });
    if (onShadowLostCapture) {
      root.addEventListener('lostpointercapture', onShadowLostCapture, {
        capture: true,
        passive: true,
      });
    }
  }

  function unbindShadowPointer(entry: ShadowRootEntry, root: ShadowRoot): void {
    const handlers = entry.handlers;
    entry.handlers = undefined;
    if (handlers) {
      root.removeEventListener('pointermove', handlers.onPointer, true);
      root.removeEventListener('pointerup', handlers.onPointer, true);
      root.removeEventListener('gotpointercapture', handlers.onGotCapture, true);
    }
    if (onShadowLostCapture) {
      root.removeEventListener('lostpointercapture', onShadowLostCapture, true);
    }
  }

  function unbindShadowRoot(entry: ShadowRootEntry, root: ShadowRoot): void {
    root.removeEventListener('blur', onCaptureBlur, true);
    root.removeEventListener('focusin', onFocusIn, true);
    if (onCaptureLeave) {
      root.removeEventListener('pointerleave', onCaptureLeave, true);
    }
    if (entry.trackPointer) {
      unbindShadowPointer(entry, root);
    }
  }

  function syncShadowRoots(): void {
    if (disposed) {
      return;
    }
    let node = surface.getRootNode();
    if (!(node instanceof view.ShadowRoot)) {
      if (shadowRoots.length > 0) {
        for (const entry of shadowRoots) {
          const root = entry.ref.deref();
          if (root) {
            unbindShadowRoot(entry, root);
          }
        }
        shadowRoots.length = 0;
        shadowCaptures?.clear();
        foreignHostCaptures?.clear();
      }
      return;
    }
    const next: ShadowRoot[] = [];
    let outermostClosed = -1;
    while (node instanceof view.ShadowRoot) {
      if (node.mode === 'closed') {
        outermostClosed = next.length;
      }
      next.push(node);
      node = node.host.getRootNode();
    }
    let rootsChanged = false;
    for (let i = shadowRoots.length - 1; i >= 0; i--) {
      const entry = shadowRoots[i]!;
      const root = entry.ref.deref();
      if (!root) {
        shadowRoots.splice(i, 1);
        rootsChanged = true;
      } else if (!next.includes(root)) {
        unbindShadowRoot(entry, root);
        shadowRoots.splice(i, 1);
        rootsChanged = true;
      }
    }
    if (outermostClosed < 0) {
      shadowCaptures?.clear();
      foreignHostCaptures?.clear();
    }
    for (let i = 0; i < next.length; i++) {
      const root = next[i]!;
      const wantPointer = Boolean(pointer) && i <= outermostClosed;
      const existing = findShadowRoot(root);
      if (existing) {
        if (existing.trackPointer !== wantPointer) {
          if (wantPointer) {
            bindShadowPointer(existing, root);
          } else {
            unbindShadowPointer(existing, root);
            rootsChanged = true;
          }
          existing.trackPointer = wantPointer;
        }
      } else {
        root.addEventListener('blur', onCaptureBlur, true);
        root.addEventListener('focusin', onFocusIn, true);
        if (onCaptureLeave) {
          root.addEventListener('pointerleave', onCaptureLeave, {
            capture: true,
            passive: true,
          });
        }
        const entry: ShadowRootEntry = { ref: new WeakRef(root), trackPointer: wantPointer };
        if (wantPointer) {
          bindShadowPointer(entry, root);
        }
        shadowRoots.push(entry);
      }
    }
    if (rootsChanged && outermostClosed >= 0) {
      pruneForeignCaptures();
    }
  }

  function watchFocus<T>(fn: (previous: Element | null) => T): T {
    syncShadowRoots();
    const root = focusScope();
    const previous = root.activeElement;
    if (previous === surface) {
      surfaceFocused = true;
      const result = fn(previous);
      if (focusScope().activeElement !== surface) {
        interruptOnFocusChange();
      }
      return result;
    }
    // Before the first surface focus there is no surface blur. Catch even
    // a temporary transfer, then check for blur without a new focus target.
    const alreadyObserved =
      root === surface.ownerDocument || (root instanceof view.ShadowRoot && hasShadowRoot(root));
    if (!alreadyObserved) {
      root.addEventListener('focusin', onFocusIn, true);
    }
    try {
      const result = fn(previous);
      if (root.activeElement !== previous) {
        interruptOnFocusChange();
      }
      return result;
    } finally {
      if (!alreadyObserved) {
        root.removeEventListener('focusin', onFocusIn, true);
      }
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
      if (ownedSurfaceEvents.get(event)?.deref() === surface) {
        ownedSurfaceEvents.delete(event);
      }
      return false;
    }
    if (!hasCapture) {
      if (ownedSurfaceEvents.get(event)?.deref() === surface) {
        ownedSurfaceEvents.delete(event);
      }
      clearReleaseUp(contact);
      cancel(event, fallbackIntent, fallbackSample, true);
      return false;
    }
    if (event.isTrusted) {
      contact.pendingCapture?.abort();
      contact.pendingCapture = undefined;
    }
    return true;
  }

  function prunePendingSiblings(active: Contact): boolean {
    let idx = contacts.indexOf(active);
    while (!disposed && idx >= 0 && idx < 2 && contacts.length > 1) {
      const other = contacts[1 - idx]!;
      if (!other.pendingCapture) {
        break;
      }
      const hasCapture = surface.hasPointerCapture(other.id);
      if (disposed || !contacts.includes(active)) {
        return false;
      }
      if (hasCapture) {
        break;
      }
      const otherIdx = contacts.indexOf(other);
      if (otherIdx >= 0) {
        clearReleaseUp(other);
        end(otherIdx, false, false, false);
      }
      idx = contacts.indexOf(active);
    }
    return !disposed && contacts.includes(active);
  }

  function pruneLostPendingContacts(exclude?: Contact): void {
    for (let i = 0; !disposed && i < contacts.length;) {
      const item = contacts[i]!;
      if (item === exclude || !item.pendingCapture || surface.hasPointerCapture(item.id)) {
        i++;
        continue;
      }
      const liveIdx = contacts.indexOf(item);
      if (liveIdx >= 0) {
        clearReleaseUp(item);
        end(liveIdx, false, false, false);
      }
      if (contacts[i] === item) {
        i++;
      }
    }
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
        clearReleaseUp(contact);
        if (releaseRecord && releaseRecord.contact === contact) {
          releaseRecord.admission = undefined;
        }
        const liveIndex = contacts.indexOf(contact);
        const action = contact.action;
        try {
          if (liveIndex >= 0) {
            runBoth(
              () => end(liveIndex),
              () => {
                if (!disposed && action && owner && owner === pointer?.gestureToken) {
                  pointer.interrupt();
                }
              },
            );
          } else if (!disposed && action && owner && owner === pointer?.gestureToken) {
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
          prior.contact.lastMoveSeq === prior.moveSeq &&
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
    syncShadowRoots();
    const capturedDown = downCapture?.get(event);
    if (capturedDown) {
      downCapture!.delete(event);
      if (pendingDown === capturedDown) {
        pendingDown = undefined;
      }
    }
    const expectedToken = capturedDown?.token;
    const id = event.pointerId;
    if (contacts.length > 0 && !pointer?.active) {
      pruneLostPendingContacts();
      if (disposed) {
        return;
      }
      if (pointer?.active) {
        (secondaryDown ??= new WeakSet()).add(event);
      }
    }
    if (pointer?.active && expectedToken === undefined && seenDown?.has(event)) {
      (secondaryDown ??= new WeakSet()).add(event);
    }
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
      if (!disposed && expectedToken && pointer?.gestureToken === expectedToken) {
        pointer.interrupt();
      }
      return;
    }
    const foreignDown =
      pointer !== undefined &&
      ((!seenDown?.has(event) &&
        (dispatchedPointerDowns.has(event) || (event.eventPhase !== 0 && surface.isConnected))) ||
        Boolean(uneditableDown?.has(event) && (pointer.active || pointer.canEdit)));
    if (foreignDown && pointer?.active) {
      event.preventDefault();
      return;
    }
    const { clientX: x, clientY: y, pointerType, isPrimary, shiftKey, isTrusted } = event;
    const currentActive = capturedDown !== undefined ? focusScope().activeElement : null;
    const capturedActive =
      capturedDown !== undefined ? (capturedDown.activeElement?.deref() ?? null) : null;
    const downInvalid =
      capturedDown !== undefined &&
      (!capturedDown.valid ||
        (Boolean(expectedToken) &&
          (currentActive !== surface || focusLossSeq !== capturedDown.focusLoss)) ||
        (capturedActive === surface && focusLossSeq !== capturedDown.focusLoss) ||
        (currentActive !== capturedActive && currentActive !== surface));
    if (
      secondaryDown?.has(event) ||
      downInvalid ||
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
    let downRect: DOMRect | null;
    try {
      downRect = watchFocus(() => {
        const rect = surface.getBoundingClientRect();
        return startingId === id && usable(rect) && allowsPoint(x, y, rect) ? rect : null;
      });
    } catch (error) {
      try {
        interruptStart(id);
      } catch {
        // Preserve the original failure from the press probe.
      }
      throw error;
    }
    const gestureChanged = expectedToken !== undefined && pointer?.gestureToken !== expectedToken;
    if (!downRect || event.defaultPrevented || startingId !== id || gestureChanged) {
      const sameStart = startingId === id;
      if (sameStart) {
        startingId = undefined;
      }
      if (!disposed && expectedToken && pointer?.gestureToken === expectedToken) {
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
    let intent: number | undefined;
    let initialSample: number | undefined;
    let tap: Press | null;
    try {
      if (contacts.length === 0) {
        flushArmedMove();
        if (disposed || startingId !== id) {
          return;
        }
      }
      intent = capturedDown ? capturedDown.hoverRevision : pointer?.hoverRevision;
      initialSample = capturedDown ? capturedDown.hoverSample : pointer?.hoverSample;
      const pressDetails: MousePress = {
        pointerId: id,
        pointerType,
        isPrimary,
        shiftKey,
        clientX: x,
        clientY: y,
      };
      tap =
        pointer &&
        contacts.length === 0 &&
        !foreignDown &&
        !capturedDown?.multiContact &&
        (pointerType !== 'touch' || isPrimary)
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
      if (contacts.length > 0) {
        pruneLostPendingContacts();
        if (disposed || startingId !== id) {
          return;
        }
      }
      settlePendingMove(undefined, downRect);
    } catch (error) {
      try {
        interruptStart(id);
      } catch {
        // Preserve the original failure from starting the contact.
      }
      throw error;
    }
    if (disposed || startingId !== id) {
      return;
    }
    try {
      surface.setPointerCapture(id);
    } catch (error) {
      if (startingId === id && contactIndex(id) < 0) {
        try {
          release(id);
        } catch {
          // Preserve the original capture failure.
        }
      }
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
      isTouch: pointerType === 'touch',
      x,
      y,
      valid: true,
      action: tap?.action,
      pendingCapture: undefined,
      pendingMoveSeq: 0,
      lastMoveSeq: 0,
    };
    if (isTrusted) {
      contact.pendingCapture = watchPendingCapture(contact);
    }
    recordSurfaceCapture(view, id, surface);
    contacts.push(contact);
    dragging = contacts.length > 1;
    if (dragging) {
      for (const item of contacts) {
        item.valid = true;
      }
      pinch = null;
    }
    press = contact.action?.blocksTap ? null : tap;
    if (!dragging) {
      startX = panX = x;
      startY = panY = y;
    }
    // Armed edits require the surface to keep focus throughout choice selection.
    if (expectedToken && focusScope().activeElement !== surface) {
      blur();
      return;
    }
    // Focus handlers may synchronously redirect focus or dispose the adapter.
    surfaceFocused = focusScope().activeElement === surface;
    const beforeFocusLoss = focusLossSeq;
    surface.focus({ preventScroll: true });
    if (
      pointer &&
      contacts.includes(contact) &&
      (focusLossSeq !== beforeFocusLoss || focusScope().activeElement !== surface)
    ) {
      // A blur handler on the previous control can prevent surface focus entirely.
      blur();
      return;
    }
    if (disposed || !contacts.includes(contact)) {
      return;
    }
    surfaceFocused = focusScope().activeElement === surface;
    if (pointer) {
      contact.focusLoss = focusLossSeq;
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

  function captureReleaseTap(
    event: PointerEvent,
    contact: Contact,
    record: ReleaseRecord,
    measured?: DOMRectReadOnly,
  ): void {
    const checkSingle = contacts.length === 1 && contact === contacts[0] && !dragging;
    const checkPress = press !== null && checkSingle;
    if (
      !checkSingle ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const hasScale =
      updateScale(measured) ||
      (() => {
        const rect = surface.getBoundingClientRect();
        measured = rect;
        return updateScale(rect);
      })();
    if (!hasScale || !contacts.includes(contact)) {
      return;
    }
    if (exceedsRadius(event.clientX, event.clientY)) {
      press = null;
      record.exceededRadius = true;
      return;
    }
    if (!checkPress || press === null) {
      return;
    }
    const rect = measured ?? surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || !contacts.includes(contact)) {
      return;
    }
    const checked = press;
    checkTap(event.clientX, event.clientY, rect);
    if (press === checked && !dragging) {
      record.tapRect = rect;
    }
  }

  function recordCaptureReleaseUp(
    event: PointerEvent,
    contact: Contact,
    record: ReleaseRecord,
  ): void {
    contact.released = true;
    const singleOrPendingSibling =
      (contacts.length === 1 && contacts[0] === contact) ||
      (contacts.includes(contact) &&
        contacts.every((item) => item === contact || Boolean(item.pendingCapture)));
    if (contact.action || !singleOrPendingSibling) {
      return;
    }
    contact.releaseUpX = event.clientX;
    contact.releaseUpY = event.clientY;
    contact.releaseUpEvent = event;
    contact.releaseUpStarted =
      dragging || Boolean(contact.exceededRadius || contact.exceededMoveSeq);
    contact.releaseUpCrossed = Boolean(record.exceededRadius);
    contact.releaseUpHoverRev = record.hoverRevision;
    contact.releaseUpHoverSample = record.hoverSample;
    contact.releaseUpMotionSeq = record.motionSeq;
    contact.releaseUpGen = record.generation;
    contact.releaseUpPan = contact.valid && !event.defaultPrevented;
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
    if (c.pendingMoveSeq !== 0) {
      c.pendingMoveSeq = 0;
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

  function settleCaptureHover(
    event: PointerEvent,
    capRev: number,
    capSample: number,
    capMotion: number,
    capGen: number,
    capToken: number,
    blocked: boolean,
  ): void {
    if (
      disposed ||
      !pointer ||
      contacts.length > 0 ||
      event.pointerType === 'touch' ||
      event.buttons !== 0 ||
      pointer.hoverSample !== capSample ||
      pointer.motionSeq !== capMotion
    ) {
      return;
    }
    if (pointer.gestureToken === capToken) {
      flushArmedMove();
      if (
        disposed ||
        contacts.length > 0 ||
        pointer.hoverSample !== capSample ||
        pointer.motionSeq !== capMotion
      ) {
        return;
      }
    }
    const sameGen = pointer.hoverRevision - pointer.hoverToken === capGen;
    const sameIntent = sameGen
      ? pointer.hoverRevision === capRev
      : pointer.hoverToken === capRev - capGen;
    if (pointer.gestureToken !== capToken) {
      if (blocked || event.defaultPrevented) {
        if (sameIntent) {
          pointer.clearHover(undefined, undefined, !pointer.active);
        } else {
          pointer.rejectMotion();
        }
      } else if (pointer.active) {
        if (sameIntent) {
          pointer.hover(event, false, false, false);
        } else {
          pointer.rememberPosition(event.clientX, event.clientY, event);
        }
      } else if (sameIntent) {
        reportHover(event, false, false, pointer.hoverRevision, capSample, capMotion);
      } else {
        reportHover(event, false, true, undefined, capSample, capMotion);
      }
      return;
    }
    const mouse = event.pointerType === 'mouse';
    if (blocked || event.defaultPrevented) {
      if (sameIntent) {
        pointer.clearHover(
          mouse ? event.clientX : undefined,
          mouse ? event.clientY : undefined,
          mouse,
        );
      } else {
        pointer.rejectMotion(mouse ? event.clientX : undefined, mouse ? event.clientY : undefined);
      }
    } else if (sameGen) {
      reportHover(event, false, !sameIntent, capRev, capSample, capMotion);
    } else {
      reportHover(
        event,
        false,
        !sameIntent,
        sameIntent ? pointer.hoverRevision : undefined,
        capSample,
        capMotion,
      );
    }
  }

  function settleEndedMoveHover(
    event: PointerEvent,
    intent: number | undefined,
    sample: number | undefined,
    preMotion: number | undefined,
    preGen: number | undefined,
    allowEnding = false,
    endingContact?: Contact,
    held = false,
  ): void {
    if (
      disposed ||
      !pointer ||
      contacts.length > 0 ||
      event.pointerType === 'touch' ||
      pointer.hoverSample !== sample ||
      (preMotion !== undefined && pointer.motionSeq !== preMotion)
    ) {
      return;
    }
    const rejected = event.defaultPrevented || !acceptsSurfacePointer(event, view);
    if (
      disposed ||
      contacts.length > 0 ||
      pointer.hoverSample !== sample ||
      (preMotion !== undefined && pointer.motionSeq !== preMotion)
    ) {
      return;
    }
    const sameToken =
      preGen !== undefined && intent !== undefined && pointer.hoverToken === intent - preGen;
    const sameIntent = pointer.hoverRevision === intent || sameToken;
    if (rejected) {
      if (sameIntent) {
        pointer.clearHover(undefined, undefined, !pointer.active);
      } else {
        pointer.rejectMotion();
      }
      return;
    }
    if (
      !pointer.active ||
      (allowEnding &&
        ending !== undefined &&
        endingContact === ending &&
        pointer.gestureToken === endingToken)
    ) {
      if (sameIntent) {
        reportHover(event, held, false, pointer.hoverRevision, sample, preMotion);
      } else {
        reportHover(event, held, true, undefined, sample, preMotion);
      }
    } else if (held || event.buttons === 0) {
      if (sameIntent) {
        pointer.hover(event, false, false, false);
      } else {
        pointer.rememberPosition(event.clientX, event.clientY, event);
      }
    }
  }

  function move(event: PointerEvent): void {
    const blockedWake = pointer?.confirmEvent(event);
    let failed = false;
    try {
      handleMove(event);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (failed) {
        try {
          if (blockedWake || pointer?.confirmEvent(event)) {
            pointer?.wakeBlockedHover();
          }
        } catch {
          // Preserve the original failure from move handling.
        }
      } else if (blockedWake || pointer?.confirmEvent(event)) {
        pointer?.wakeBlockedHover();
      }
    }
  }

  function handleMove(event: PointerEvent): void {
    const prior = cancelHover?.get(event);
    if (prior) {
      cancelHover!.delete(event);
    }
    const id = prior ? prior.id : event.pointerId;
    const intent = prior ? prior.hoverRevision : pointer?.hoverRevision;
    const preSample = prior ? prior.hoverSample : pointer?.hoverSample;
    const preMotion = prior ? prior.motionSeq : pointer?.motionSeq;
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
        } else if (
          index < 0 &&
          (armedLastSeq === armedPrior.seq || armedLastSeq === 0) &&
          event.buttons === 0
        ) {
          settleEndedMoveHover(
            event,
            armedPrior.hoverRevision,
            armedPrior.hoverSample,
            armedPrior.motionSeq,
            armedPrior.generation,
          );
        }
        return;
      }
    }
    if (index < 0) {
      if (prior) {
        if (prior.hadContact) {
          settleEndedMoveHover(
            event,
            intent,
            sample,
            preMotion,
            prior.generation,
            true,
            prior.contact,
          );
        }
        return;
      }
      if (armedPrior === undefined && pointer) {
        if (idleKind === 1 && idleEventRef?.deref() === event) {
          if (event.pointerType === 'touch' || event.buttons !== 0) {
            return;
          }
          const capRev = idleRev;
          const capSample = idleSample;
          const capMotion = idleMotion;
          const capGen = idleGen;
          const capToken = idleToken;
          idleKind = 0;
          idleEventRef = undefined;
          settleCaptureHover(
            event,
            capRev,
            capSample,
            capMotion,
            capGen,
            capToken,
            !acceptsSurfacePointer(event, view),
          );
          return;
        }
        if (deferKind === 1 && deferEventRef?.deref() === event) {
          if (event.pointerType === 'touch' || event.buttons !== 0) {
            return;
          }
          const capRev = deferRev;
          const capSample = deferSample;
          const capMotion = deferMotion;
          const capGen = deferGen;
          const capToken = deferToken;
          deferKind = 0;
          deferEventRef = undefined;
          settleCaptureHover(
            event,
            capRev,
            capSample,
            capMotion,
            capGen,
            capToken,
            !acceptsSurfacePointer(event, view),
          );
          return;
        }
        if (idleEvicted > 0 && event.pointerType !== 'touch' && event.buttons === 0) {
          idleEvicted--;
          if (idleKind !== 0 && idleEventRef?.deref() !== event) {
            idleKind = 0;
            idleEventRef = undefined;
          }
          return;
        }
        if (dispatchedActiveEvents.has(event) || (event.eventPhase !== 0 && surface.isConnected)) {
          return;
        }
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
      if (c.lastMoveSeq !== prior.moveSeq) {
        flushPendingMove(c);
        return;
      }
    } else if (
      dispatchedActiveEvents.has(event) ||
      (pointer && event.eventPhase !== 0 && surface.isConnected)
    ) {
      return;
    }
    const moveMotion = prior && prior.hoverSample === sample ? preMotion : pointer?.motionSeq;
    const moveGen =
      prior?.generation ?? (pointer ? pointer.hoverRevision - pointer.hoverToken : undefined);
    const evMoveSeq = prior ? (prior.pendingSeq ?? prior.moveSeq) : 0;
    if (evMoveSeq !== 0 && c.pendingMoveSeq === evMoveSeq) {
      c.pendingMoveSeq = 0;
    } else if (c.pendingMoveSeq !== 0) {
      // A capture-phase move never reached the surface before this event.
      c.pendingMoveSeq = 0;
      press = null;
      if (c.action && !c.action.missMove()) {
        settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
        return;
      }
      index = contacts.indexOf(c);
      if (index < 0) {
        settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
        return;
      }
    }
    const movePress = press;
    const { clientX: ex, clientY: ey } = event;
    let rect: DOMRect;
    let superseded: boolean;
    let oldX: number;
    let oldY: number;
    let sx: number;
    let sy: number;
    let samples: PointerEvent[] | undefined;
    try {
      rect = surface.getBoundingClientRect();
      const valid = usable(rect);
      index = contacts.indexOf(c);
      if (index < 0) {
        settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
        return;
      }
      if (contacts.length > 1) {
        if (!prunePendingSiblings(c)) {
          settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
          return;
        }
        index = contacts.indexOf(c);
        if (index < 0) {
          settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
          return;
        }
      }
      if (prior && c.exceededMoveSeq === prior.moveSeq) {
        c.exceededMoveSeq = 0;
      } else if (c.exceededMoveSeq) {
        c.exceededRadius = true;
        c.exceededMoveSeq = 0;
      }
      settlePendingMove(prior?.moveSeq, rect);
      if (disposed) {
        return;
      }
      index = contacts.indexOf(c);
      if (index < 0) {
        settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
        return;
      }
      superseded = prior !== undefined && c.lastMoveSeq !== prior.moveSeq;
      oldX = c.x;
      oldY = c.y;
      const hadBase = c.valid;
      if (!superseded) {
        if (valid && !hadBase) {
          rebaseContacts(c, ex, ey);
        } else {
          c.x = ex;
          c.y = ey;
          c.valid = valid;
        }
      }
      if (!valid || !hadBase || index > 1) {
        if (!superseded && contacts.length === 1) {
          panX = c.x;
          panY = c.y;
          if (
            event.defaultPrevented &&
            event.pointerType !== 'touch' &&
            pointer &&
            pointer.hoverSample === sample
          ) {
            if (pointer.hoverRevision !== intent) {
              pointer.rejectMotion();
            } else {
              pointer.clearHover();
            }
          }
        }
        if (superseded) {
          flushPendingMove(c);
        }
        return;
      }
      updateScale(rect, true);
      index = contacts.indexOf(c);
      if (index < 0 || index > 1) {
        if (index < 0 && !superseded) {
          settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
        }
        return;
      }
      superseded ||= prior !== undefined && c.lastMoveSeq !== prior.moveSeq;
      sx = scaleX;
      sy = scaleY;
      if (contacts.length === 1) {
        samples =
          (!superseded && c.action) || (!dragging && !c.action?.blocksTap && !exceedsRadius(ex, ey))
            ? event.getCoalescedEvents?.()
            : undefined;
        if (contacts.length !== 1 || contacts[0] !== c) {
          if (!superseded) {
            settleEndedMoveHover(event, intent, sample, moveMotion, moveGen);
          }
          return;
        }
        const movedNested =
          superseded ||
          c.x !== ex ||
          c.y !== ey ||
          (prior !== undefined && c.lastMoveSeq !== prior.moveSeq);
        if ((c.exceededRadius || prior?.exceededRadius) && !dragging) {
          press = null;
          dragging = true;
        }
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
          if (
            movedNested ||
            contacts.length !== 1 ||
            contacts[0] !== c ||
            c.x !== ex ||
            c.y !== ey
          ) {
            if (movedNested && contacts[0] === c) {
              flushPendingMove(c);
            }
            if (!movedNested && contacts[0] === undefined) {
              settleEndedMoveHover(
                event,
                intent,
                sample,
                moveMotion,
                moveGen,
                false,
                undefined,
                true,
              );
            }
            return;
          }
        } else if (movedNested) {
          flushPendingMove(c);
          return;
        }
      }
    } catch (error) {
      if (!disposed && contacts.includes(c)) {
        if (press === movePress) {
          press = null;
        }
        c.pendingMoveSeq = -1;
      }
      if (
        !disposed &&
        event.pointerType !== 'touch' &&
        pointer &&
        pointer.hoverSample === sample &&
        (moveMotion === undefined || pointer.motionSeq === moveMotion)
      ) {
        try {
          const rejected = event.defaultPrevented || !acceptsSurfacePointer(event, view);
          if (
            rejected &&
            !disposed &&
            pointer.hoverSample === sample &&
            (moveMotion === undefined || pointer.motionSeq === moveMotion)
          ) {
            const sameToken =
              moveGen !== undefined &&
              intent !== undefined &&
              pointer.hoverToken === intent - moveGen;
            if (pointer.hoverRevision === intent || sameToken) {
              pointer.clearHover(undefined, undefined, !pointer.active);
            } else {
              pointer.rejectMotion();
            }
          }
        } catch {
          // Preserve the original failure from move probes.
        }
      }
      throw error;
    }
    if (contacts.length === 1) {
      // A consumed move also retires the captured location below
      // the drag threshold, even if a newer host hover skips reporting.
      const rejectedToken =
        c.action && event.defaultPrevented ? pointer!.rejectMotion() : undefined;
      if (c.action && (dragging || c.action.blocksTap)) {
        if (rejectedToken !== undefined) {
          interruptAndExit(rejectedToken, pointer!.hoverSample);
        } else {
          const moveOwner = pointer?.gestureToken;
          const activeAction = c.action;
          try {
            pointer!.watchEvent(
              event,
              sample ?? pointer!.hoverSample,
              () => activeAction.move(c.x, c.y, dragging, samples, () => !event.defaultPrevented),
              intent !== undefined && moveGen !== undefined ? intent - moveGen : null,
            );
          } catch (error) {
            if (
              !disposed &&
              event.defaultPrevented &&
              event.pointerType !== 'touch' &&
              pointer &&
              pointer.hoverSample === sample
            ) {
              const rejected = pointer.rejectMotion();
              try {
                clearIfCurrent(
                  rejected,
                  pointer.hoverSample,
                  undefined,
                  undefined,
                  !pointer.active,
                );
              } catch {
                // Preserve the original failure from move.
              }
            }
            throw error;
          }
          if (!disposed && event.defaultPrevented && pointer) {
            const sameSample = pointer.hoverSample === sample;
            if (moveOwner !== undefined && moveOwner === pointer.gestureToken) {
              if (sameSample && event.pointerType !== 'touch') {
                const rejected = pointer.rejectMotion();
                interruptAndExit(rejected, pointer.hoverSample);
              } else {
                pointer.interrupt();
              }
            } else if (sameSample && event.pointerType !== 'touch') {
              const rejected = pointer.rejectMotion();
              clearIfCurrent(rejected, pointer.hoverSample, undefined, undefined, !pointer.active);
            }
          }
        }
        return;
      }
      if (event.defaultPrevented) {
        // A consumed move still counts as travel for tap classification.
        // Exclude its delta from the pending camera motion.
        panX += c.x - oldX;
        panY += c.y - oldY;
        if (
          dragging &&
          event.pointerType !== 'touch' &&
          pointer &&
          pointer.hoverSample === sample
        ) {
          if (pointer.hoverRevision !== intent) {
            pointer.rejectMotion();
          } else {
            pointer.clearHover();
          }
        }
      } else if (dragging && (c.x !== panX || c.y !== panY)) {
        const dx = (c.x - panX) * sx;
        const dy = (c.y - panY) * sy;
        panX = c.x;
        panY = c.y;
        runBoth(
          () => camera.panBy(dx, dy),
          () => {
            if (currentHover(intent, sample)) {
              pointer?.clearHover();
            }
          },
        );
      }
      if (!dragging && event.pointerType !== 'touch' && pointer && pointer.hoverSample === sample) {
        if (event.defaultPrevented && pointer.hoverRevision !== intent) {
          pointer.rejectMotion();
        } else {
          reportHover(event, true, pointer.hoverRevision !== intent, intent, sample);
        }
      }
      return;
    }
    if (superseded) {
      flushPendingMove(c);
      return;
    }
    const other = contacts[1 - index]!;
    if (event.defaultPrevented) {
      pinch = null;
      return;
    }
    if (!other.valid || (c.x === oldX && c.y === oldY)) {
      return;
    }
    applyPinch(rect, sx, sy, oldX, oldY, c.x, c.y, other.x, other.y, other.x, other.y);
  }

  function release(id: number, pendingCapture?: AbortController): void {
    pendingCapture?.abort();
    clearSurfaceCapture(view, id, surface);
    if (surface.hasPointerCapture(id)) {
      surface.releasePointerCapture(id);
    }
  }

  function end(
    index: number,
    allowReleaseUp = false,
    settlePending = true,
    checkGeometry = true,
  ): void {
    const contact = contacts[index]!;
    const singleRelease = Boolean(
      allowReleaseUp && contacts.length === 1 && contacts[0] === contact,
    );
    const hadReleaseEv = Boolean(singleRelease && contact.releaseUpEvent);
    const releaseUp = Boolean(
      singleRelease &&
      !contact.action &&
      contact.releaseUpPan &&
      !contact.releaseUpEvent?.defaultPrevented,
    );
    const releaseUpX = contact.releaseUpX ?? 0;
    const releaseUpY = contact.releaseUpY ?? 0;
    const releaseUpStarted = Boolean(contact.releaseUpStarted);
    const releaseUpCrossed = Boolean(contact.releaseUpCrossed);
    const wasReleased = Boolean(allowReleaseUp && contact.released);
    const hadOtherValid =
      checkGeometry &&
      contacts.length > 1 &&
      contacts.some((item) => item !== contact && item.valid);
    clearReleaseUp(contact);
    runBoth(
      () => {
        const deferForReleaseUp = releaseUp && contacts.length === 1;
        if (settlePending && pendingPanContact && (pendingPanContact !== contact || wasReleased)) {
          settlePendingMove(undefined, undefined, deferForReleaseUp, !hadReleaseEv);
        }
        if (
          releaseUp &&
          !disposed &&
          contacts.length === 1 &&
          contacts[0] === contact &&
          contact.valid
        ) {
          const rect = surface.getBoundingClientRect();
          if (
            !disposed &&
            usable(rect) &&
            contacts.length === 1 &&
            contacts[0] === contact &&
            contact.valid
          ) {
            updateScale(rect, true);
            if (!disposed && contacts.length === 1 && contacts[0] === contact && contact.valid) {
              const startedDrag =
                releaseUpStarted ||
                dragging ||
                Boolean(contact.exceededRadius || contact.exceededMoveSeq);
              const crossed =
                !startedDrag && (exceedsRadius(releaseUpX, releaseUpY) || releaseUpCrossed);
              if (
                (startedDrag || (crossed && containsPoint(releaseUpX, releaseUpY, rect))) &&
                (releaseUpX !== panX || releaseUpY !== panY)
              ) {
                const dx = (releaseUpX - panX) * scaleX;
                const dy = (releaseUpY - panY) * scaleY;
                panX = releaseUpX;
                panY = releaseUpY;
                if (dx || dy) {
                  camera.panBy(dx, dy);
                }
              }
            }
          }
        } else if (
          hadOtherValid &&
          !disposed &&
          contacts.some((item) => item !== contact && item.valid)
        ) {
          usable(surface.getBoundingClientRect());
        }
      },
      () => {
        if (pendingPanContact === contact) {
          rejectPreventedPendingPan(contact);
          clearPendingPan();
        }
        contact.action = undefined;
        contact.exceededMoveSeq = 0;
        clearReleaseUp(contact);
        const liveIndex = contacts.indexOf(contact);
        if (liveIndex >= 0) {
          contacts.splice(liveIndex, 1);
          press = null;
          dragging = contacts.length > 0;
          if (contacts.length === 1) {
            panX = contacts[0]!.x;
            panY = contacts[0]!.y;
          }
          if (liveIndex < 2) {
            pinch = null;
          }
        }
        const pendingCapture = contact.pendingCapture;
        contact.pendingCapture = undefined;
        if (liveIndex >= 0 || pendingCapture) {
          const previous = ending;
          const previousToken = endingToken;
          ending = contact;
          endingToken = pointer?.gestureToken;
          syncShadowRoots();
          try {
            release(contact.id, pendingCapture);
          } finally {
            ending = previous;
            endingToken = previousToken;
          }
        }
      },
    );
  }

  function settleReleaseHover(
    event: PointerEvent,
    intent: number | undefined,
    sample: number | undefined,
    blocked: boolean,
    preMotion?: number,
    preGen?: number,
    rememberedRelease = false,
    hadContact = false,
    ownerToken?: number,
  ): void {
    if (disposed || !pointer) {
      return;
    }
    const mouseUp = event.pointerType !== 'touch' && event.buttons === 0;
    if (
      !mouseUp ||
      pointer.hoverSample !== sample ||
      (preMotion !== undefined && pointer.motionSeq !== preMotion)
    ) {
      return;
    }
    const notifyOwner = ownerToken !== undefined && pointer.gestureToken === ownerToken;
    if (
      (!pointer.active || notifyOwner) &&
      contacts[0] === undefined &&
      currentHover(intent, sample, preMotion)
    ) {
      if (blocked || event.defaultPrevented) {
        pointer.clearHover();
      } else {
        reportHover(event, false, false, intent, sample, preMotion);
      }
      return;
    }
    const rejected = blocked || event.defaultPrevented || !acceptsSurfacePointer(event, view);
    if (disposed) {
      return;
    }
    const sameToken =
      hadContact &&
      intent !== undefined &&
      preGen !== undefined &&
      pointer.hoverToken === intent - preGen;
    const stillNotifyOwner = ownerToken !== undefined && pointer.gestureToken === ownerToken;
    if ((pointer.active && !stillNotifyOwner) || contacts[0] !== undefined) {
      if (
        pointer.hoverSample === sample &&
        (preMotion === undefined || pointer.motionSeq === preMotion)
      ) {
        if (rejected && (rememberedRelease || hadContact)) {
          if (contacts[0] === undefined && (currentHover(intent, sample, preMotion) || sameToken)) {
            pointer.clearHover(undefined, undefined, false);
          } else {
            pointer.rejectMotion();
          }
        } else if (!rejected && hadContact && contacts[0] === undefined) {
          if (currentHover(intent, sample, preMotion) || sameToken) {
            pointer.hover(event, false, false, false);
          } else {
            pointer.rememberPosition(event.clientX, event.clientY, event);
          }
        }
      }
      return;
    }
    if (currentHover(intent, sample, preMotion)) {
      if (rejected) {
        pointer.clearHover();
      } else {
        reportHover(event, false, false, intent, sample, preMotion);
      }
    } else if (
      pointer.hoverSample === sample &&
      (preMotion === undefined || pointer.motionSeq === preMotion)
    ) {
      const sameGen = preGen !== undefined && pointer.hoverRevision - pointer.hoverToken === preGen;
      if (rejected) {
        if (sameGen || rememberedRelease || hadContact) {
          if (sameToken) {
            pointer.clearHover();
          } else {
            pointer.rejectMotion();
          }
        }
      } else if (sameGen) {
        reportHover(event, false, true, undefined, sample, preMotion);
      } else if (hadContact) {
        if (sameToken) {
          reportHover(event, false, false, pointer.hoverRevision, sample, preMotion);
        } else {
          pointer.rememberPosition(event.clientX, event.clientY, event);
        }
      }
    }
  }

  function up(event: PointerEvent): void {
    const blockedWake = pointer?.confirmEvent(event);
    let failed = false;
    try {
      handleUp(event);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (failed) {
        try {
          if (blockedWake || pointer?.confirmEvent(event)) {
            pointer?.wakeBlockedHover();
          }
        } catch {
          // Preserve the original failure from release handling.
        }
      } else if (blockedWake || pointer?.confirmEvent(event)) {
        pointer?.wakeBlockedHover();
      }
    }
  }

  function handleUp(event: PointerEvent): void {
    const captured = releases?.get(event);
    if (captured) {
      releases!.delete(event);
    }
    const intent = captured ? captured.hoverRevision : pointer?.hoverRevision;
    let sample = captured ? captured.hoverSample : pointer?.hoverSample;
    let preMotion = captured ? captured.motionSeq : pointer?.motionSeq;
    const preGen = captured
      ? captured.generation
      : pointer
        ? pointer.hoverRevision - pointer.hoverToken
        : undefined;
    const id = captured ? captured.id : event.pointerId;
    interruptStart(id);
    let index = contactIndex(id);
    if (index < 0) {
      if (captured) {
        if (captured.hadContact) {
          settleReleaseHover(
            event,
            intent,
            sample,
            !acceptsSurfacePointer(event, view),
            preMotion,
            preGen,
            false,
            true,
          );
        } else if (
          captured.token !== 0 &&
          !pointer?.active &&
          event.pointerType !== 'touch' &&
          event.buttons === 0
        ) {
          settleReleaseHover(
            event,
            intent,
            sample,
            !acceptsSurfacePointer(event, view),
            preMotion,
            preGen,
            false,
            true,
          );
        } else if (intent !== undefined && sample !== undefined && preMotion !== undefined) {
          settleCaptureHover(
            event,
            intent,
            sample,
            preMotion,
            captured.generation,
            captured.token,
            !acceptsSurfacePointer(event, view),
          );
        }
      } else {
        if (idleKind === 2 && idleEventRef?.deref() === event && pointer) {
          const capRev = idleRev;
          const capSample = idleSample;
          const capMotion = idleMotion;
          const capGen = idleGen;
          const capToken = idleToken;
          idleKind = 0;
          idleEventRef = undefined;
          settleCaptureHover(
            event,
            capRev,
            capSample,
            capMotion,
            capGen,
            capToken,
            !acceptsSurfacePointer(event, view),
          );
          return;
        }
        if (deferKind === 2 && deferEventRef?.deref() === event && pointer) {
          const capRev = deferRev;
          const capSample = deferSample;
          const capMotion = deferMotion;
          const capGen = deferGen;
          const capToken = deferToken;
          deferKind = 0;
          deferEventRef = undefined;
          settleCaptureHover(
            event,
            capRev,
            capSample,
            capMotion,
            capGen,
            capToken,
            !acceptsSurfacePointer(event, view),
          );
          return;
        }
        if (idleEvicted > 0 && pointer && event.pointerType !== 'touch' && event.buttons === 0) {
          idleEvicted--;
          if (idleKind !== 0 && idleEventRef?.deref() !== event) {
            idleKind = 0;
            idleEventRef = undefined;
          }
          return;
        }
        if (
          pointer &&
          (dispatchedActiveEvents.has(event) || (event.eventPhase !== 0 && surface.isConnected))
        ) {
          return;
        }
        if (contacts.length === 0 && event.pointerType !== 'touch') {
          flushArmedMove();
        }
        reportHover(event, false, false, intent, sample, preMotion);
      }
      return;
    }
    const contact = contacts[index]!;
    let unclassified = contact.pendingMoveSeq !== 0;
    if (captured) {
      if (captured.contact !== contact) {
        return;
      }
      clearReleaseUp(contact);
      if (contact.cancelling) {
        const owner = pointer?.gestureToken;
        const cancellingAction = contact.action;
        runBoth(
          () => end(index),
          () =>
            runBoth(
              () => {
                if (!disposed && cancellingAction && owner === pointer?.gestureToken) {
                  pointer!.interrupt();
                }
              },
              () => {
                settleReleaseHover(event, intent, sample, true, preMotion, preGen, false, true);
              },
            ),
        );
        return;
      }
      if (contact.action && !captured.admission) {
        const owner = pointer?.gestureToken;
        runBoth(
          () => end(index),
          () =>
            runBoth(
              () => {
                if (!disposed && owner === pointer?.gestureToken) {
                  pointer!.interrupt();
                }
              },
              () => {
                settleReleaseHover(
                  event,
                  intent,
                  sample,
                  Boolean(contact.cancelling),
                  preMotion,
                  preGen,
                  false,
                  true,
                );
              },
            ),
        );
        return;
      }
    } else if (
      dispatchedActiveEvents.has(event) ||
      (pointer && event.eventPhase !== 0 && surface.isConnected)
    ) {
      return;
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
    clearReleaseUp(contact);
    const { clientX: x, clientY: y } = event;
    let preOwner = pointer?.gestureToken;
    let preAction = contact.action;
    let rect: DOMRect;
    let usablePoint: boolean;
    let startedDrag: boolean;
    let crossed: boolean;
    let pan: boolean;
    let accepted: boolean;
    let blocked = true;
    let tap: Press | null;
    let rememberedRelease = false;
    const abortUp = (
      releaseOwner: number | undefined,
      releaseAction: PointerAction | undefined,
      releaseBlocked: boolean,
      releaseRemembered: boolean,
      endContact: boolean,
    ): void => {
      if (endContact) {
        const remaining = contacts.indexOf(contact);
        if (remaining >= 0) {
          try {
            end(remaining);
          } catch {
            // Preserve the original failure.
          }
        }
      }
      if (!disposed && releaseAction && releaseOwner === pointer?.gestureToken && pointer?.active) {
        try {
          pointer.interrupt();
        } catch {
          // Preserve the original failure.
        }
      }
      try {
        settleReleaseHover(
          event,
          intent,
          sample,
          contact.cancelling || releaseBlocked,
          preMotion,
          preGen,
          releaseRemembered,
          true,
        );
      } catch {
        // Preserve the original failure.
      }
    };
    if (contacts.length > 1) {
      let kept: boolean;
      try {
        kept = prunePendingSiblings(contact);
      } catch (error) {
        abortUp(preOwner, preAction, false, false, true);
        throw error;
      }
      if (!kept) {
        settleReleaseHover(
          event,
          intent,
          sample,
          Boolean(contact.cancelling),
          preMotion,
          preGen,
          false,
          true,
        );
        return;
      }
    }
    index = contacts.indexOf(contact);
    if (index < 0) {
      settleReleaseHover(
        event,
        intent,
        sample,
        Boolean(contact.cancelling),
        preMotion,
        preGen,
        false,
        true,
      );
      return;
    }
    preOwner = pointer?.gestureToken;
    preAction = contact.action;
    try {
      rect = surface.getBoundingClientRect();
      usablePoint = usable(rect);
      if (usablePoint) {
        updateScale(rect, true);
      }
      const movedPastRadius = Boolean(contact.exceededRadius || contact.exceededMoveSeq);
      startedDrag = dragging || movedPastRadius;
      crossed =
        !startedDrag && ((usablePoint && exceedsRadius(x, y)) || Boolean(captured?.exceededRadius));
      // A nested drag during the hit test owns its own camera delta.
      pan =
        !contact.action &&
        usablePoint &&
        contacts.length === 1 &&
        contact.valid &&
        (startedDrag || (crossed && containsPoint(x, y, rect)));
      accepted =
        usablePoint && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey;
      unclassified ||= contact.pendingMoveSeq !== 0;
      const tapCandidate =
        press !== null &&
        press !== checkingTravel &&
        !unclassified &&
        !startedDrag &&
        !crossed &&
        accepted
          ? press
          : null;
      blocked = (!!contact.action || tapCandidate !== null) && !acceptsSurfacePointer(event, view);
      const tapChecked =
        captured?.tapRect !== undefined &&
        x === startX &&
        y === startY &&
        captured.tapRect.left === rect.left &&
        captured.tapRect.top === rect.top &&
        captured.tapRect.width === rect.width &&
        captured.tapRect.height === rect.height;
      tap =
        tapCandidate !== null &&
        !blocked &&
        press === tapCandidate &&
        !dragging &&
        (tapChecked
          ? pointer!.ownsTap(tapCandidate, x, y, rect)
          : pointer!.checkTap(tapCandidate, x, y, rect)) &&
        press === tapCandidate &&
        !dragging &&
        contact.pendingMoveSeq === 0
          ? tapCandidate
          : null;
      if (
        contact.action &&
        usablePoint &&
        !blocked &&
        !event.defaultPrevented &&
        contacts.length === 1 &&
        event.pointerType !== 'touch' &&
        event.buttons === 0 &&
        pointer &&
        pointer.hoverSample === sample &&
        (preMotion === undefined || pointer.motionSeq === preMotion) &&
        (preGen === undefined || pointer.hoverRevision - pointer.hoverToken === preGen)
      ) {
        pointer.rememberPosition(x, y, event);
        preMotion = pointer.motionSeq;
        rememberedRelease = true;
      }
    } catch (error) {
      abortUp(preOwner, preAction, blocked, rememberedRelease, true);
      throw error;
    }
    if (
      contact.action &&
      usablePoint &&
      !blocked &&
      contacts.includes(contact) &&
      (contact.action.blocksTap || captured?.admission?.shown || startedDrag || crossed)
    ) {
      const checkOwner = pointer?.gestureToken;
      const checkAction = contact.action;
      try {
        pointer!.watchEvent(
          event,
          sample ?? pointer!.hoverSample,
          () => checkAction.checkRelease(x, y, rect),
          intent !== undefined && preGen !== undefined ? intent - preGen : null,
        );
      } catch (error) {
        abortUp(checkOwner, checkAction, blocked, rememberedRelease, true);
        throw error;
      }
    }
    unclassified ||= contact.pendingMoveSeq !== 0;
    const live = contacts.indexOf(contact);
    if (live < 0) {
      settleReleaseHover(
        event,
        intent,
        sample,
        contact.cancelling || blocked,
        preMotion,
        preGen,
        rememberedRelease,
        true,
      );
      return;
    }
    // Releasing capture can start a different edit, even in a new scene.
    // The old release must not select, publish or cancel on its behalf.
    const owner = pointer?.gestureToken;
    const action = contact.action;
    try {
      settlePendingMove(undefined, rect, pan && !event.defaultPrevented, false);
    } catch (error) {
      abortUp(owner, action, blocked, rememberedRelease, true);
      throw error;
    }
    if (disposed) {
      return;
    }
    const settledLive = contacts.indexOf(contact);
    if (settledLive < 0) {
      settleReleaseHover(
        event,
        intent,
        sample,
        contact.cancelling || blocked,
        preMotion,
        preGen,
        rememberedRelease,
        true,
      );
      return;
    }
    const panDx = (x - panX) * scaleX;
    const panDy = (y - panY) * scaleY;
    const travel = startedDrag || crossed;
    try {
      end(settledLive, false, true, false);
    } catch (error) {
      abortUp(owner, action, contact.cancelling || blocked, rememberedRelease, false);
      throw error;
    }
    unclassified ||= contact.pendingMoveSeq !== 0;
    if (disposed) {
      return;
    }
    if (contact.cancelling) {
      runBoth(
        () => {
          if (!disposed && action && owner === pointer?.gestureToken) {
            pointer!.interrupt();
          }
        },
        () => {
          settleReleaseHover(
            event,
            intent,
            sample,
            true,
            preMotion,
            preGen,
            rememberedRelease,
            true,
          );
        },
      );
      return;
    }
    if (owner !== pointer?.gestureToken) {
      settleReleaseHover(
        event,
        intent,
        sample,
        blocked,
        preMotion,
        preGen,
        rememberedRelease,
        true,
      );
      return;
    }
    if (settledLive !== index) {
      runBoth(
        () => {
          if (!disposed && action && owner === pointer?.gestureToken) {
            pointer!.interrupt();
          }
        },
        () => {
          settleReleaseHover(
            event,
            intent,
            sample,
            blocked,
            preMotion,
            preGen,
            rememberedRelease,
            true,
          );
        },
      );
      return;
    }
    let lostFocus: boolean;
    let postTravel = travel;
    let validTap = tap;
    try {
      lostFocus =
        Boolean(pointer) &&
        ((contact.focusLoss !== undefined && focusLossSeq !== contact.focusLoss) ||
          focusScope().activeElement !== surface);
      if (usablePoint && (!postTravel || validTap !== null)) {
        const postScale =
          updateScale() ||
          (() => {
            const postRect = surface.getBoundingClientRect();
            return updateScale(postRect);
          })();
        if (postScale && exceedsRadius(x, y)) {
          postTravel = true;
          validTap = null;
        }
      }
    } catch (error) {
      abortUp(owner, action, blocked, rememberedRelease, false);
      throw error;
    }
    if (disposed) {
      return;
    }
    if (action) {
      const rejectHover = blocked || event.defaultPrevented;
      const cancelAction =
        !accepted ||
        rejectHover ||
        lostFocus ||
        (!travel && postTravel) ||
        ((postTravel || action.blocksTap) && event.shiftKey);
      if (cancelAction) {
        if (
          rejectHover &&
          contacts[0] === undefined &&
          event.pointerType !== 'touch' &&
          event.buttons === 0 &&
          currentHover(intent, sample)
        ) {
          const hoverToken = pointer!.hoverToken;
          pointer!.clearPointer();
          interruptAndExit(hoverToken, pointer!.hoverSample);
          return;
        }
        try {
          pointer!.interrupt();
        } catch (error) {
          try {
            settleReleaseHover(
              event,
              intent,
              sample,
              rejectHover,
              preMotion,
              preGen,
              rememberedRelease,
              true,
            );
          } catch {
            // Preserve the original failure from cancel.
          }
          throw error;
        }
        settleReleaseHover(
          event,
          intent,
          sample,
          rejectHover,
          preMotion,
          preGen,
          rememberedRelease,
          true,
        );
        return;
      } else {
        const hoverMode: ReleaseHoverMode = currentHover(intent, sample)
          ? 'remember'
          : pointer !== undefined &&
              pointer.hoverSample === sample &&
              (preMotion === undefined || pointer.motionSeq === preMotion) &&
              (preGen === undefined || pointer.hoverRevision - pointer.hoverToken === preGen)
            ? 'position'
            : 'skip';
        const choiceRadius: ChoiceRadius | undefined = action.blocksTap
          ? {
              dx: x - startX,
              dy: y - startY,
              width: rect.width,
              height: rect.height,
              scaleX,
              scaleY,
            }
          : undefined;
        let releasedSample: number | undefined;
        try {
          releasedSample = pointer!.watchEvent(
            event,
            sample ?? pointer!.hoverSample,
            () =>
              action.release(
                x,
                y,
                postTravel,
                captured?.admission,
                hoverMode,
                unclassified,
                () => !event.defaultPrevented,
                choiceRadius,
                (remembered) => {
                  if (remembered !== undefined) {
                    sample = remembered;
                    pointer!.watchEventSample(remembered);
                  }
                  preMotion = pointer!.motionSeq;
                },
              ),
            intent !== undefined && preGen !== undefined ? intent - preGen : null,
          );
        } catch (error) {
          try {
            settleReleaseHover(
              event,
              intent,
              sample,
              blocked,
              preMotion,
              preGen,
              rememberedRelease,
              true,
            );
          } catch {
            // Preserve the original failure from release.
          }
          throw error;
        }
        if (releasedSample !== undefined) {
          sample = releasedSample;
        }
      }
    }
    if (pan && (panDx || panDy) && !event.defaultPrevented) {
      try {
        camera.panBy(panDx, panDy);
      } catch (error) {
        try {
          settleReleaseHover(
            event,
            intent,
            sample,
            blocked,
            preMotion,
            preGen,
            rememberedRelease,
            true,
          );
        } catch {
          // Preserve the original failure from camera invalidation.
        }
        throw error;
      }
    }
    if (validTap !== null && !lostFocus && !unclassified && !event.defaultPrevented) {
      if (
        !action &&
        event.pointerType !== 'touch' &&
        pointer &&
        pointer.hoverSample === sample &&
        (preMotion === undefined || pointer.motionSeq === preMotion) &&
        (preGen === undefined || pointer.hoverRevision - pointer.hoverToken === preGen)
      ) {
        pointer.rememberPosition(x, y, event);
        preMotion = pointer.motionSeq;
        rememberedRelease = true;
      }
      try {
        pointer!.tap(validTap, x, y, event.shiftKey);
      } catch (error) {
        try {
          settleReleaseHover(
            event,
            intent,
            sample,
            blocked,
            preMotion,
            preGen,
            rememberedRelease,
            true,
          );
        } catch {
          // Preserve the original failure from selection callbacks.
        }
        throw error;
      }
    }
    // A hit getter or selection callback may already have moved the
    // pointer, redirected focus, started a new edit or replaced the scene.
    settleReleaseHover(
      event,
      intent,
      sample,
      blocked,
      preMotion,
      preGen,
      rememberedRelease,
      true,
      action ? owner : undefined,
    );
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
        clearIfCurrent(hoverToken, hoverSample, undefined, undefined, !pointer!.active);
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

  function cancel(
    event: PointerEvent,
    fallbackIntent?: number,
    fallbackSample?: number,
    fromPending = false,
  ): void {
    const releasePrior = releases?.get(event);
    const cancelPrior = releasePrior ? undefined : cancelHover?.get(event);
    if (cancelPrior && fallbackIntent === undefined && !fromPending) {
      cancelHover!.delete(event);
    }
    const prior = releasePrior ?? cancelPrior;
    const id = prior ? prior.id : event.pointerId;
    interruptStart(id);
    let index = contactIndex(id);
    if (index >= 0) {
      const contact = contacts[index]!;
      if (prior) {
        if (prior.contact !== contact) {
          return;
        }
      } else if (
        !fromPending &&
        fallbackIntent === undefined &&
        (dispatchedActiveEvents.has(event) ||
          (pointer && event.eventPhase !== 0 && surface.isConnected))
      ) {
        return;
      }
      if (!fromPending && contacts.length > 1) {
        pruneLostPendingContacts(contact);
        index = contacts.indexOf(contact);
        if (disposed || index < 0) {
          return;
        }
      }
      const action = contact.action;
      const owner = pointer?.gestureToken;
      const intent = prior ? prior.hoverRevision : (fallbackIntent ?? pointer?.hoverRevision);
      const sample = prior ? prior.hoverSample : (fallbackSample ?? pointer?.hoverSample);
      const hoverOwner = event.pointerType !== 'touch';
      runBoth(
        () => end(index, !fromPending && event.type === 'lostpointercapture'),
        () => {
          if (disposed) {
            return;
          }
          if (owner !== pointer?.gestureToken) {
            if (
              hoverOwner &&
              !pointer?.active &&
              contacts[0] === undefined &&
              currentHover(intent, sample)
            ) {
              pointer?.clearHover();
            }
            return;
          }
          if (action) {
            if (hoverOwner && currentHover(intent, sample)) {
              const hoverToken = pointer!.hoverToken;
              pointer!.clearPointer();
              interruptAndExit(hoverToken, pointer!.hoverSample);
            } else {
              pointer!.interrupt();
            }
          } else if (hoverOwner && currentHover(intent, sample)) {
            pointer?.clearHover();
          }
        },
      );
    } else if (
      prior?.hadContact &&
      event.pointerType !== 'touch' &&
      !pointer?.active &&
      contacts[0] === undefined
    ) {
      if (currentHover(prior.hoverRevision, prior.hoverSample)) {
        pointer?.clearHover();
      }
    }
  }

  // A scene change can retire input before it is safe to call DOM capture
  // methods. Only release the contacts that belonged to the old scene.
  function detachContacts(): (() => void) | undefined {
    syncShadowRoots();
    startingId = undefined;
    seenDown = undefined;
    uneditableDown = undefined;
    invalidatePendingDown(undefined, false);
    armedPendingSeq = 0;
    armedLastSeq = 0;
    armedToken = undefined;
    pinch = null;
    press = null;
    dragging = false;
    rejectPreventedPendingPan();
    if (!disposed && pointer && contacts.length === 1) {
      const releaseEv = contacts[0]!.releaseUpEvent;
      if (
        releaseEv?.defaultPrevented &&
        releaseEv.pointerType !== 'touch' &&
        pointer.hoverSample === contacts[0]!.releaseUpHoverSample
      ) {
        pointer.rejectMotion();
      }
    }
    clearPendingPan();
    if (contacts.length) {
      const previous = contacts.splice(0);
      for (const contact of previous) {
        contact.action = undefined;
        contact.exceededMoveSeq = 0;
        clearReleaseUp(contact);
        clearSurfaceCapture(view, contact.id, surface);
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
    surfaceFocused = false;
    focusLossSeq++;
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
  const guardedMove = guardMotion(
    move,
    (event) => {
      const armedPrior = armedMoves?.get(event);
      if (
        armedPrior !== undefined &&
        (contacts.length > 0 ||
          armedLastSeq !== armedPrior.seq ||
          armedPrior.token !== pointer?.gestureToken ||
          event.buttons !== 0 ||
          event.defaultPrevented ||
          (pointer !== undefined &&
            pointer.hoverToken !== armedPrior.hoverRevision - armedPrior.generation))
      ) {
        return 'skip';
      }
      const prior = cancelHover?.get(event);
      if (!prior) {
        if (!armedPrior && pointer) {
          if (contacts.length === 0 && event.buttons !== 0) {
            return 'skip';
          }
          if (idleKind === 1 && idleEventRef?.deref() === event) {
            if (
              pointer.gestureToken !== idleToken ||
              pointer.motionSeq !== idleMotion ||
              pointer.hoverSample !== idleSample
            ) {
              return 'skip';
            }
          } else if (
            (idleEvicted > 0 && event.pointerType !== 'touch' && event.buttons === 0) ||
            dispatchedActiveEvents.has(event) ||
            (event.eventPhase !== 0 && surface.isConnected)
          ) {
            return 'skip';
          }
        }
        return 'remember';
      }
      const sameEnding =
        ending !== undefined && prior.contact === ending && pointer?.gestureToken === endingToken;
      if (
        !prior.contact ||
        (prior.contact !== contacts[contactIndex(prior.id)] && !sameEnding) ||
        prior.contact.lastMoveSeq !== prior.moveSeq
      ) {
        return 'skip';
      }
      if (prior.contact.exceededMoveSeq === prior.moveSeq) {
        prior.contact.exceededMoveSeq = 0;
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
        (prior.contact === contacts[contactIndex(prior.id)] || sameEnding) &&
        prior.contact.lastMoveSeq === prior.moveSeq &&
        pointer?.hoverSample === sample
        ? 'position'
        : 'skip';
    },
    (event, sample) => {
      const armedPrior = armedMoves?.get(event);
      if (armedPrior && pointer) {
        armedPrior.hoverSample = sample;
        armedPrior.motionSeq = pointer.motionSeq;
        return;
      }
      const prior = cancelHover?.get(event);
      if (
        prior &&
        ending !== undefined &&
        prior.contact === ending &&
        pointer &&
        pointer.gestureToken === endingToken
      ) {
        prior.hoverSample = sample;
        prior.motionSeq = pointer.motionSeq;
      }
    },
  );
  surface.addEventListener('pointermove', guardedMove, options);
  surface.addEventListener('pointerup', up, options);
  surface.addEventListener('pointercancel', cancel, options);
  surface.addEventListener('lostpointercapture', cancel, options);
  const handleSurfaceLeave = (event: PointerEvent): void => {
    if (handledLeave?.has(event)) {
      return;
    }
    (handledLeave ??= new WeakSet()).add(event);
    const id = event.pointerId;
    const pointerType = event.pointerType;
    const ownsContact = contactIndex(id) >= 0;
    const clearHover = !ownsContact && pointerType !== 'touch';
    const leaveToken = pointer?.gestureToken;
    const hoverToken = pointer?.hoverToken;
    if (clearHover) {
      pointer?.clearPointer();
    }
    const hoverSample = pointer?.hoverSample;
    runBoth(
      () => {
        invalidatePendingDown(id);
        if (!disposed) {
          if (contacts.length === 0 && pointerType !== 'touch') {
            flushArmedMove();
          }
          if (!disposed) {
            interruptStart(id);
          }
        }
      },
      () => {
        if (!disposed && !ownsContact && pointerType !== 'touch') {
          const mouse = pointerType === 'mouse';
          const sameGesture = !pointer?.active || pointer.gestureToken === leaveToken;
          const notifyPlacement = contacts.length === 0 && mouse && sameGesture;
          if (notifyPlacement && pointer?.active) {
            clearIfCurrent(hoverToken, hoverSample, event.clientX, event.clientY, true);
          } else {
            clearIfCurrent(hoverToken, hoverSample, undefined, undefined, notifyPlacement);
          }
        }
      },
    );
  };
  surface.addEventListener('pointerleave', handleSurfaceLeave, options);
  surface.addEventListener('wheel', wheel, { ...options, passive: false });
  surface.addEventListener('keydown', key, options);
  surface.addEventListener('blur', handleSurfaceBlur, options);
  view.addEventListener('blur', handleSurfaceBlur, options);
  view.addEventListener('blur', onCaptureBlur, { ...options, capture: true });
  view.addEventListener('focusin', onFocusIn, { ...options, capture: true });
  function settleCaptureContactMove(
    event: PointerEvent,
    contact: Contact,
    id: number,
    pointerType: string,
    hoverRevision: number,
    hoverSample: number,
    motionSeq: number,
    generation: number,
    exceededRadius: boolean,
  ): void {
    if (disposed || !pointer) {
      return;
    }
    if (contacts.includes(contact)) {
      const mseq = ++nextMoveSeq;
      contact.lastMoveSeq = mseq;
      const tracked = contact !== ending && contacts.length === 1 && pointerType !== 'touch';
      (cancelHover ??= new WeakMap()).set(event, {
        contact,
        id,
        moveSeq: mseq,
        pendingSeq: 0,
        exceededRadius,
        hoverRevision,
        hoverSample,
        motionSeq,
        generation,
        hadContact: true,
        tracked,
      });
      if (tracked) {
        try {
          pointer.trackEvent(event, hoverSample, 0, hoverRevision - generation);
        } catch {
          // Preserve the original failure from the capture move probe.
        }
      }
      return;
    }
    if (pointerType !== 'touch' && contacts.length === 0) {
      (cancelHover ??= new WeakMap()).set(event, {
        contact: undefined,
        id,
        moveSeq: 0,
        hoverRevision,
        hoverSample,
        motionSeq,
        generation,
        hadContact: true,
        tracked: true,
      });
      try {
        pointer.trackEvent(event, hoverSample, 0, hoverRevision - generation);
      } catch {
        // Preserve the original failure from the capture move probe.
      }
    }
  }

  surface.ownerDocument.addEventListener('blur', onCaptureBlur, { ...options, capture: true });
  surface.ownerDocument.addEventListener('focusin', onFocusIn, { ...options, capture: true });
  if (onCaptureLeave) {
    view.addEventListener('pointerleave', onCaptureLeave, {
      ...options,
      capture: true,
      passive: true,
    });
    surface.ownerDocument.addEventListener('pointerleave', onCaptureLeave, {
      ...options,
      capture: true,
      passive: true,
    });
  }
  syncShadowRoots();
  if (pointer) {
    const onVisibilityChange = (event: Event) => {
      if (handledVisibility?.has(event)) {
        return;
      }
      (handledVisibility ??= new WeakSet()).add(event);
      if (surface.ownerDocument.hidden && pointer.active) {
        pointer.interrupt();
      }
    };
    view.addEventListener('visibilitychange', onVisibilityChange, { ...options, capture: true });
    surface.ownerDocument.addEventListener('visibilitychange', onVisibilityChange, {
      ...options,
      capture: true,
    });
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
        const generation = hoverRevision - pointer.hoverToken;
        const entryToken = pointer.gestureToken;
        const hadStart = startingId === id;
        const initialContact = hadStart
          ? undefined
          : (contacts[contactIndex(id)] ??
            (ending?.id === id && pointer.gestureToken === endingToken ? ending : undefined));
        if (
          pointer.active ||
          contacts.length > 0 ||
          ending !== undefined ||
          startingId !== undefined
        ) {
          dispatchedActiveEvents.add(event);
        }
        let invalidationThrew = false;
        try {
          invalidatePendingDown(id);
        } catch (error) {
          invalidationThrew = true;
          throw error;
        } finally {
          if (
            invalidationThrew &&
            !disposed &&
            !hadStart &&
            initialContact === undefined &&
            contacts.length === 0 &&
            !ending &&
            pointerType !== 'touch' &&
            event.buttons === 0 &&
            (!pointer.active || pointer.gestureToken !== entryToken)
          ) {
            try {
              recordIdleCapture(
                1,
                event,
                hoverRevision,
                hoverSample,
                motionSeq,
                generation,
                entryToken,
              );
            } catch {
              // Preserve the original failure from pending-down invalidation.
            }
          }
        }
        if (disposed) {
          return;
        }
        if (hadStart) {
          (cancelHover ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            moveSeq: 0,
            hoverRevision,
            hoverSample,
            motionSeq,
            generation,
            hadContact: true,
          });
          interruptStart(id);
          return;
        }
        const contact =
          initialContact &&
          (contacts.includes(initialContact) ||
            (initialContact === ending && pointer.gestureToken === endingToken))
            ? initialContact
            : undefined;
        if (contact) {
          ownedSurfaceEvents.set(event, new WeakRef(surface));
          const moveToken = pointer.gestureToken;
          const movePress = press;
          let tapRect: DOMRect | undefined;
          let moveExceeded = false;
          let moveScale = false;
          const checkSingleRadius =
            contact !== ending && contacts.length === 1 && contact === contacts[0] && !dragging;
          if (checkSingleRadius) {
            try {
              moveExceeded = checkSingleMoveRadius(contact, event);
            } catch (error) {
              checkedTapRect = undefined;
              checkedScale = false;
              if (!disposed && contact !== ending && contacts.includes(contact)) {
                if (press === movePress) {
                  press = null;
                }
                contact.pendingMoveSeq = -1;
                if (contact.action && pointer.gestureToken === moveToken) {
                  try {
                    pointer.interrupt();
                  } catch {
                    // Preserve the original failure from the capture move probe.
                  }
                }
              }
              settleCaptureContactMove(
                event,
                contact,
                id,
                pointerType,
                hoverRevision,
                hoverSample,
                motionSeq,
                generation,
                false,
              );
              throw error;
            }
            tapRect = checkedTapRect;
            moveScale = checkedScale;
            checkedTapRect = undefined;
            checkedScale = false;
            if (!contacts.includes(contact)) {
              settleCaptureContactMove(
                event,
                contact,
                id,
                pointerType,
                hoverRevision,
                hoverSample,
                motionSeq,
                generation,
                false,
              );
              return;
            }
          }
          const mseq = ++nextMoveSeq;
          if (moveExceeded && contact.action && !contact.action.blocksTap && contact !== ending) {
            contact.exceededMoveSeq = mseq;
          }
          const pendingSeq = contact.action || press !== null || contact === ending ? mseq : 0;
          if (pendingSeq !== 0) {
            contact.pendingMoveSeq = contact.pendingMoveSeq === 0 ? pendingSeq : -1;
          }
          if (contact.action && contact !== ending) {
            let initialRect: DOMRect | undefined;
            if (pointer.tracksMove) {
              try {
                initialRect = tapRect ?? surface.getBoundingClientRect();
              } catch (error) {
                if (!disposed && contacts.includes(contact)) {
                  if (press === movePress) {
                    press = null;
                  }
                  contact.pendingMoveSeq = -1;
                  if (pointer.gestureToken === moveToken) {
                    try {
                      pointer.interrupt();
                    } catch {
                      // Preserve the original failure from the capture move probe.
                    }
                  }
                }
                settleCaptureContactMove(
                  event,
                  contact,
                  id,
                  pointerType,
                  hoverRevision,
                  hoverSample,
                  motionSeq,
                  generation,
                  moveExceeded,
                );
                throw error;
              }
            }
            if (!contacts.includes(contact)) {
              settleCaptureContactMove(
                event,
                contact,
                id,
                pointerType,
                hoverRevision,
                hoverSample,
                motionSeq,
                generation,
                moveExceeded,
              );
              return;
            }
            contact.lastMoveSeq = mseq;
            const record: CancelHoverRecord = {
              contact,
              id,
              moveSeq: mseq,
              pendingSeq,
              exceededRadius: moveExceeded,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              hadContact: true,
              tracked: true,
            };
            (cancelHover ??= new WeakMap()).set(event, record);
            pointer.trackEvent(event, hoverSample, 0, hoverRevision - generation);
            pointer.captureMove(
              event,
              id,
              pointerType,
              () =>
                contact === contacts[contactIndex(id)] &&
                contact.lastMoveSeq === mseq &&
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
          } else {
            contact.lastMoveSeq = mseq;
            const tracked = contact !== ending && contacts.length === 1 && pointerType !== 'touch';
            if (tracked) {
              pointer.trackEvent(event, hoverSample, 0, hoverRevision - generation);
            }
            try {
              if (contact !== ending) {
                recordPendingMove(
                  contact,
                  mseq,
                  event,
                  tapRect,
                  moveScale,
                  hoverRevision,
                  hoverSample,
                );
              }
            } finally {
              if (!disposed) {
                (cancelHover ??= new WeakMap()).set(event, {
                  contact,
                  id,
                  moveSeq: mseq,
                  pendingSeq,
                  exceededRadius: moveExceeded,
                  hoverRevision,
                  hoverSample,
                  motionSeq,
                  generation,
                  hadContact: true,
                  tracked,
                });
              }
            }
          }
        } else if (
          !initialContact &&
          contacts.length === 0 &&
          !ending &&
          pointer.active &&
          pointerType === 'mouse'
        ) {
          if (event.buttons !== 0) {
            pointer.captureMove(event, id, pointerType, () => 'skip');
            return;
          }
          const token = pointer.gestureToken;
          let initialRect: DOMRect | undefined;
          if (pointer.tracksMove) {
            try {
              initialRect = surface.getBoundingClientRect();
            } catch (error) {
              if (!disposed && pointer.gestureToken === token) {
                try {
                  pointer.interrupt();
                } catch {
                  // Preserve the original failure from the capture move probe.
                }
              }
              if (
                !disposed &&
                contacts.length === 0 &&
                !ending &&
                event.buttons === 0 &&
                (!pointer.active || pointer.gestureToken !== token)
              ) {
                try {
                  recordIdleCapture(
                    1,
                    event,
                    hoverRevision,
                    hoverSample,
                    motionSeq,
                    generation,
                    token,
                  );
                } catch {
                  // Preserve the original failure from the capture move probe.
                }
              }
              throw error;
            }
          }
          if (
            disposed ||
            contacts.length > 0 ||
            ending ||
            !pointer.active ||
            pointer.gestureToken !== token
          ) {
            if (
              !disposed &&
              contacts.length === 0 &&
              !ending &&
              event.buttons === 0 &&
              (!pointer.active || pointer.gestureToken !== token)
            ) {
              recordIdleCapture(1, event, hoverRevision, hoverSample, motionSeq, generation, token);
            }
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
            generation,
          };
          (armedMoves ??= new WeakMap()).set(event, record);
          const armedHit = classifySurfaceEvent(event);
          if (armedHit !== 'miss' && event.buttons === 0) {
            pointer.trackEvent(
              event,
              hoverSample,
              armedHit === 'hit' ? 0 : armedHit === 'tentative' ? 1 : 2,
              hoverRevision - generation,
            );
          }
          pointer.captureMove(
            event,
            id,
            pointerType,
            () =>
              armedHit === 'hit' &&
              event.buttons === 0 &&
              !event.defaultPrevented &&
              pointer.hoverToken === hoverRevision - generation
                ? 'remember'
                : 'skip',
            undefined,
            (sample) => {
              record.hoverSample = sample;
              record.motionSeq = pointer.motionSeq;
            },
            initialRect,
          );
        } else if (
          !initialContact &&
          contacts.length === 0 &&
          !ending &&
          pointerType !== 'touch' &&
          event.buttons === 0
        ) {
          recordIdleCapture(
            1,
            event,
            hoverRevision,
            hoverSample,
            motionSeq,
            generation,
            entryToken,
          );
        } else if (
          initialContact !== undefined ||
          pointer.active ||
          contacts.length > 0 ||
          ending !== undefined
        ) {
          (cancelHover ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            moveSeq: 0,
            hoverRevision,
            hoverSample,
            motionSeq,
            generation,
            hadContact: initialContact !== undefined,
          });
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
        const generation = hoverRevision - pointer.hoverToken;
        const token = pointer.gestureToken;
        const hadStart = startingId === id;
        const initialContact = hadStart ? undefined : contacts[contactIndex(id)];
        if (
          pointer.active ||
          contacts.length > 0 ||
          ending !== undefined ||
          startingId !== undefined
        ) {
          dispatchedActiveEvents.add(event);
        }
        let invalidationThrew = false;
        try {
          invalidatePendingDown(id);
        } catch (error) {
          invalidationThrew = true;
          throw error;
        } finally {
          if (
            invalidationThrew &&
            !disposed &&
            !hadStart &&
            initialContact === undefined &&
            contacts.length === 0 &&
            !ending &&
            event.pointerType !== 'touch' &&
            event.buttons === 0 &&
            (!pointer.active || pointer.gestureToken !== token)
          ) {
            try {
              recordIdleCapture(2, event, hoverRevision, hoverSample, motionSeq, generation, token);
            } catch {
              // Preserve the original failure from pending-down invalidation.
            }
          }
        }
        if (disposed) {
          return;
        }
        if (hadStart) {
          (releases ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            admission: undefined,
            hoverRevision,
            hoverSample,
            motionSeq,
            generation,
            token,
            hadContact: true,
          });
          interruptStart(id);
          return;
        }
        const contact =
          initialContact && contacts.includes(initialContact) ? initialContact : undefined;
        if (!contact) {
          if (
            initialContact !== undefined ||
            pointer.active ||
            contacts.length > 0 ||
            ending !== undefined
          ) {
            const record: ReleaseRecord = {
              contact: undefined,
              id,
              admission: undefined,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              token,
              hadContact: initialContact !== undefined,
            };
            (releases ??= new WeakMap()).set(event, record);
            if (contacts.length === 0 && event.pointerType !== 'touch' && event.buttons === 0) {
              const hit = classifySurfaceEvent(event);
              if (hit !== 'miss') {
                record.tracked = true;
                pointer.trackEvent(
                  event,
                  hoverSample,
                  hit === 'hit' ? 0 : hit === 'tentative' ? 1 : 2,
                  hoverRevision - generation,
                );
              }
            }
          } else if (event.pointerType !== 'touch' && event.buttons === 0) {
            recordIdleCapture(
              2,
              event,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              pointer.gestureToken,
            );
          }
          return;
        }
        const pre = contact.action && !contact.releasing ? pointer.snapshotRelease() : null;
        ownedSurfaceEvents.set(event, new WeakRef(surface));
        const record: ReleaseRecord = {
          contact,
          id,
          admission: undefined,
          hoverRevision,
          hoverSample,
          motionSeq,
          generation,
          token,
          hadContact: true,
        };
        (releases ??= new WeakMap()).set(event, record);
        if (contact.action && pre && !contact.cancelling) {
          contact.releasing = true;
          const captureAction = contact.action;
          record.tracked = true;
          pointer.trackEvent(event, hoverSample, 0, hoverRevision - generation);
          try {
            const initialRect = surface.getBoundingClientRect();
            captureReleaseTap(event, contact, record, initialRect);
            if (pointer.gestureToken === pre.token && contacts.includes(contact)) {
              record.admission = pointer.watchEvent(
                event,
                hoverSample,
                () => captureAction.captureRelease(event, pre, initialRect),
                hoverRevision - generation,
              );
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
        } else {
          if (contacts.length > 1) {
            prunePendingSiblings(contact);
          }
          if (contacts.includes(contact)) {
            if (contacts.length === 1 && event.pointerType !== 'touch') {
              record.tracked = true;
              pointer.trackEvent(event, hoverSample, 0, hoverRevision - generation);
            }
            captureReleaseTap(event, contact, record);
            if (contacts.includes(contact)) {
              recordCaptureReleaseUp(event, contact, record);
            }
          }
        }
      },
      { ...options, capture: true, passive: true },
    );
    const makeCaptureCancel =
      (explicitCancel: boolean) =>
      (event: PointerEvent): void => {
        const id = event.pointerId;
        if (!explicitCancel) {
          (seenClearedLostCapture ??= new WeakSet()).add(event);
          clearForeignCapture(id, event.target);
        }
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        const hadStart = startingId === id;
        const initialLive = hadStart ? undefined : contacts[contactIndex(id)];
        const initialEnding =
          !hadStart &&
          !initialLive &&
          explicitCancel &&
          ending?.id === id &&
          pointer.gestureToken === endingToken
            ? ending
            : undefined;
        if (
          pointer.active ||
          contacts.length > 0 ||
          ending !== undefined ||
          startingId !== undefined
        ) {
          dispatchedActiveEvents.add(event);
        }
        invalidatePendingDown(id);
        if (disposed) {
          return;
        }
        if (hadStart) {
          (cancelHover ??= new WeakMap()).set(event, {
            contact: undefined,
            id,
            moveSeq: 0,
            hoverRevision,
            hoverSample,
            motionSeq,
            hadContact: true,
          });
          interruptStart(id);
          return;
        }
        const liveContact = initialLive && contacts.includes(initialLive) ? initialLive : undefined;
        const matchedEnding =
          !liveContact &&
          initialEnding &&
          ending === initialEnding &&
          pointer.gestureToken === endingToken
            ? initialEnding
            : undefined;
        const contact = liveContact ?? matchedEnding;
        if (!contact) {
          if (
            initialLive !== undefined ||
            initialEnding !== undefined ||
            pointer.active ||
            contacts.length > 0 ||
            ending !== undefined
          ) {
            (cancelHover ??= new WeakMap()).set(event, {
              contact: undefined,
              id,
              moveSeq: 0,
              hoverRevision,
              hoverSample,
              motionSeq,
              hadContact: initialLive !== undefined || initialEnding !== undefined,
            });
          }
          return;
        }
        if (contact.action) {
          const cancelToken = pointer.gestureToken;
          contact.cancelling = true;
          (cancelHover ??= new WeakMap()).set(event, {
            contact,
            id,
            moveSeq: 0,
            hoverRevision,
            hoverSample,
            motionSeq,
            hadContact: true,
          });
          if (cancelToken && pointer.gestureToken === cancelToken) {
            if (event.pointerType !== 'touch' && currentHover(hoverRevision, hoverSample)) {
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
        if (contacts.length > 1) {
          pruneLostPendingContacts(contact);
          if (disposed || !contacts.includes(contact)) {
            return;
          }
        }
        const releaseEv =
          !explicitCancel && contacts.length === 1 && contacts[0] === contact
            ? contact.releaseUpEvent
            : undefined;
        const releaseRev = contact.releaseUpHoverRev;
        const releaseSample = contact.releaseUpHoverSample;
        const releaseMotion = contact.releaseUpMotionSeq;
        const releaseGen = contact.releaseUpGen;
        if (explicitCancel) {
          clearReleaseUp(contact);
        }
        (cancelHover ??= new WeakMap()).set(event, {
          contact,
          id,
          moveSeq: 0,
          hoverRevision,
          hoverSample,
          motionSeq,
          hadContact: !releaseEv,
        });
        runBoth(
          () => {
            const currentIdx = contacts.indexOf(contact);
            if (currentIdx >= 0) {
              end(currentIdx, !explicitCancel);
            }
          },
          () => {
            if (releaseEv && !disposed) {
              settleReleaseHover(
                releaseEv,
                releaseRev,
                releaseSample,
                !acceptsSurfacePointer(releaseEv, view),
                releaseMotion,
                releaseGen,
                false,
                true,
              );
            } else if (
              !disposed &&
              !pointer.active &&
              contacts[0] === undefined &&
              event.pointerType !== 'touch' &&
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
        dispatchedPointerDowns.add(event);
        (seenDown ??= new WeakSet()).add(event);
        if (pendingDown?.token && pointer.gestureToken === pendingDown.token) {
          (secondaryDown ??= new WeakSet()).add(event);
        }
        if (invalidatePendingDown() || disposed) {
          return;
        }
        const id = event.pointerId;
        const pointerType = event.pointerType;
        const isPrimary = event.isPrimary;
        if (startingId !== undefined) {
          (secondaryDown ??= new WeakSet()).add(event);
          interruptStart(startingId);
        } else if (pointer.active) {
          if (
            contacts.length > 0 ||
            pointerType !== 'mouse' ||
            !isPrimary ||
            event.shiftKey ||
            focusScope().activeElement !== surface
          ) {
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
            const startFocusLoss = focusLossSeq;
            let activeElement: Element | null = null;
            startingId = id;
            let hit: boolean;
            try {
              const frameBefore = pointer.snapshotFrame();
              const initialRect = surface.getBoundingClientRect();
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
              if (!disposed && pointer.gestureToken === token) {
                try {
                  pointer.interrupt();
                } catch {
                  // Preserve the original failure from the capture probe.
                }
              }
              throw error;
            }
            const intact =
              !disposed &&
              startingId === id &&
              pointer.gestureToken === token &&
              focusLossSeq === startFocusLoss;
            if (startingId === id) {
              startingId = undefined;
            }
            if (!intact || !hit) {
              (secondaryDown ??= new WeakSet()).add(event);
              if (!disposed && pointer.gestureToken === token) {
                pointer.interrupt();
              }
            } else {
              const record: DownCaptureRecord = {
                id,
                token,
                hoverRevision,
                hoverSample,
                activeElement: activeElementRef(activeElement),
                focusLoss: startFocusLoss,
                multiContact: false,
                valid: true,
              };
              (downCapture ??= new WeakMap()).set(event, record);
              pendingDown = record;
            }
          }
        } else if (pointer.canEdit) {
          if (
            (pointerType !== 'touch' || isPrimary) &&
            !event.defaultPrevented &&
            event.button === 0 &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            if (contacts.length > 0) {
              try {
                pruneLostPendingContacts();
              } catch (error) {
                if (!disposed && pointer.active) {
                  (secondaryDown ??= new WeakSet()).add(event);
                }
                throw error;
              }
              if (disposed) {
                return;
              }
              if (pointer.active) {
                (secondaryDown ??= new WeakSet()).add(event);
                return;
              }
            }
            if (contacts.length > 0) {
              const record: DownCaptureRecord = {
                id,
                token: 0,
                hoverRevision: pointer.hoverRevision,
                hoverSample: pointer.hoverSample,
                activeElement: activeElementRef(focusScope().activeElement),
                focusLoss: focusLossSeq,
                multiContact: true,
                valid: true,
              };
              (downCapture ??= new WeakMap()).set(event, record);
              pendingDown = record;
            } else {
              const allowDrag = pointerType === 'mouse' && isPrimary && !event.shiftKey;
              const hoverRevision = pointer.hoverRevision;
              const hoverSample = pointer.hoverSample;
              const startFocusLoss = focusLossSeq;
              let activeElement: Element | null = null;
              startingId = id;
              let hit: boolean;
              try {
                const frameBefore = pointer.snapshotFrame();
                const initialRect = surface.getBoundingClientRect();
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
              const intact =
                startingId === id &&
                !pointer.active &&
                (activeElement !== surface || focusLossSeq === startFocusLoss);
              if (startingId === id) {
                startingId = undefined;
              }
              if (!intact) {
                (secondaryDown ??= new WeakSet()).add(event);
              } else if (hit) {
                const record: DownCaptureRecord = {
                  id,
                  token: 0,
                  hoverRevision,
                  hoverSample,
                  activeElement: activeElementRef(activeElement),
                  focusLoss: startFocusLoss,
                  multiContact: false,
                  valid: true,
                };
                (downCapture ??= new WeakMap()).set(event, record);
                pendingDown = record;
              }
            }
          }
        } else {
          (uneditableDown ??= new WeakSet()).add(event);
          if (
            (pointerType !== 'touch' || isPrimary) &&
            !event.defaultPrevented &&
            event.button === 0 &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            if (contacts.length > 0) {
              try {
                pruneLostPendingContacts();
              } catch (error) {
                if (!disposed && pointer.active) {
                  (secondaryDown ??= new WeakSet()).add(event);
                }
                throw error;
              }
              if (disposed) {
                return;
              }
              if (pointer.active) {
                (secondaryDown ??= new WeakSet()).add(event);
                return;
              }
            }
            if (contacts.length > 0) {
              const record: DownCaptureRecord = {
                id,
                token: 0,
                hoverRevision: pointer.hoverRevision,
                hoverSample: pointer.hoverSample,
                activeElement: activeElementRef(focusScope().activeElement),
                focusLoss: focusLossSeq,
                multiContact: true,
                valid: true,
              };
              (downCapture ??= new WeakMap()).set(event, record);
              pendingDown = record;
            } else {
              const hoverRevision = pointer.hoverRevision;
              const hoverSample = pointer.hoverSample;
              const startFocusLoss = focusLossSeq;
              let activeElement: Element | null = null;
              startingId = id;
              let hit: boolean;
              try {
                const initialRect = surface.getBoundingClientRect();
                hit = watchFocus((previous) => {
                  activeElement = previous;
                  if (
                    startingId !== id ||
                    pointer.active ||
                    pointer.canEdit ||
                    !surfacePathTargets(event)
                  ) {
                    return false;
                  }
                  pointer.captureTap(event, initialRect);
                  return true;
                });
              } catch (error) {
                (secondaryDown ??= new WeakSet()).add(event);
                if (startingId === id) {
                  startingId = undefined;
                }
                throw error;
              }
              const intact =
                startingId === id &&
                !pointer.active &&
                (activeElement !== surface || focusLossSeq === startFocusLoss);
              if (startingId === id) {
                startingId = undefined;
              }
              if (!intact) {
                (secondaryDown ??= new WeakSet()).add(event);
              } else if (hit) {
                const record: DownCaptureRecord = {
                  id,
                  token: 0,
                  hoverRevision,
                  hoverSample,
                  activeElement: activeElementRef(activeElement),
                  focusLoss: startFocusLoss,
                  multiContact: false,
                  valid: true,
                };
                (downCapture ??= new WeakMap()).set(event, record);
                pendingDown = record;
              }
            }
          }
        }
        if (
          press !== null &&
          contacts[0]?.id !== id &&
          (pointerType === 'touch' ||
            (!event.defaultPrevented &&
              event.button === 0 &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              surfaceTargetsPoint(event)))
        ) {
          press = null;
        }
      },
      { ...options, capture: true, passive: true },
    );
    const onViewBubblePointer = (event: PointerEvent): void => {
      if (idleEventRef?.deref() === event) {
        idleKind = 0;
        idleEventRef = undefined;
      }
      if (deferEventRef?.deref() === event) {
        deferKind = 0;
        deferEventRef = undefined;
      }
      if (!pointer.untrackTentative(event) && pointer.confirmEvent(event)) {
        pointer.wakeBlockedHover();
      }
    };
    view.addEventListener('pointermove', onViewBubblePointer, {
      ...options,
      capture: false,
      passive: true,
    });
    view.addEventListener('pointerup', onViewBubblePointer, {
      ...options,
      capture: false,
      passive: true,
    });
    view.addEventListener(
      'gotpointercapture',
      (event) => {
        if (seenClosedGotCapture?.delete(event)) {
          return;
        }
        shadowCaptures?.delete(event.pointerId);
        foreignHostCaptures?.delete(event.pointerId);
        if (typeof view.Node !== 'function') {
          return;
        }
        const path = typeof event.composedPath === 'function' ? event.composedPath() : undefined;
        const target =
          path && path.length > 0 && path[0] instanceof view.Node ? path[0] : event.target;
        if (
          target instanceof view.Node &&
          isSurfaceShadowHost(target) &&
          !mountedSurfaces.has(target as HTMLElement) &&
          contactIndex(event.pointerId) < 0
        ) {
          (foreignHostCaptures ??= new Map()).set(event.pointerId, new WeakRef(target));
        }
      },
      { ...options, capture: false, passive: true },
    );
    view.addEventListener(
      'lostpointercapture',
      (event) => {
        if (seenClearedLostCapture?.delete(event)) {
          return;
        }
        clearForeignCapture(event.pointerId, event.target);
      },
      { ...options, capture: false, passive: true },
    );
  } else {
    view.addEventListener(
      'pointermove',
      (event) => {
        if (contacts.length === 0) {
          return;
        }
        dispatchedActiveEvents.add(event);
        const id = event.pointerId;
        const contact = contacts[contactIndex(id)];
        if (contact) {
          ownedSurfaceEvents.set(event, new WeakRef(surface));
          let tapRect: DOMRect | undefined;
          let moveExceeded = false;
          let moveScale = false;
          if (contacts.length === 1 && contact === contacts[0] && !dragging) {
            moveExceeded = checkSingleMoveRadius(contact, event);
            tapRect = checkedTapRect;
            moveScale = checkedScale;
            checkedTapRect = undefined;
            checkedScale = false;
            if (!contacts.includes(contact)) {
              return;
            }
          }
          const mseq = ++nextMoveSeq;
          contact.lastMoveSeq = mseq;
          try {
            recordPendingMove(contact, mseq, event, tapRect, moveScale);
          } finally {
            if (!disposed) {
              (cancelHover ??= new WeakMap()).set(event, {
                contact,
                id,
                moveSeq: mseq,
                exceededRadius: moveExceeded,
                hoverRevision: 0,
                hoverSample: 0,
                motionSeq: 0,
                hadContact: true,
              });
            }
          }
        }
      },
      { ...options, capture: true, passive: true },
    );
    view.addEventListener(
      'pointerup',
      (event) => {
        if (contacts.length === 0) {
          return;
        }
        dispatchedActiveEvents.add(event);
        const id = event.pointerId;
        const contact = contacts[contactIndex(id)];
        const record: ReleaseRecord = {
          contact,
          id,
          admission: undefined,
          hoverRevision: 0,
          hoverSample: 0,
          motionSeq: 0,
          generation: 0,
          token: 0,
          hadContact: contact !== undefined,
        };
        (releases ??= new WeakMap()).set(event, record);
        if (contact) {
          ownedSurfaceEvents.set(event, new WeakRef(surface));
          if (contacts.length > 1) {
            prunePendingSiblings(contact);
          }
          if (contacts.includes(contact)) {
            captureReleaseTap(event, contact, record);
            if (contacts.includes(contact)) {
              recordCaptureReleaseUp(event, contact, record);
            }
          }
        }
      },
      { ...options, capture: true, passive: true },
    );
    const makeStandaloneCaptureCancel =
      (explicitCancel: boolean) =>
      (event: PointerEvent): void => {
        if (contacts.length === 0) {
          return;
        }
        dispatchedActiveEvents.add(event);
        const id = event.pointerId;
        const index = contactIndex(id);
        const contact = index >= 0 ? contacts[index] : undefined;
        if (contact && explicitCancel) {
          clearReleaseUp(contact);
        }
        if (contact && contacts.length > 1) {
          pruneLostPendingContacts(contact);
        }
        const liveIndex = contact ? contacts.indexOf(contact) : -1;
        const liveContact = liveIndex >= 0 ? contact : undefined;
        (cancelHover ??= new WeakMap()).set(event, {
          contact: liveContact,
          id,
          moveSeq: 0,
          hoverRevision: 0,
          hoverSample: 0,
          motionSeq: 0,
          hadContact: liveContact !== undefined,
        });
        if (liveContact) {
          end(liveIndex, !explicitCancel);
        }
      };
    view.addEventListener('pointercancel', makeStandaloneCaptureCancel(true), {
      ...options,
      capture: true,
      passive: true,
    });
    view.addEventListener('lostpointercapture', makeStandaloneCaptureCancel(false), {
      ...options,
      capture: true,
      passive: true,
    });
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
      syncShadowRoots();
      if (!disposed && contacts.length > 0 && !pointer?.active) {
        pruneLostPendingContacts();
      }
      if (disposed || contacts.length || startingId !== undefined) {
        return false;
      }
      surfaceFocused = focusScope().activeElement === surface;
      surface.focus({ preventScroll: true });
      const focused =
        !disposed &&
        !contacts.length &&
        startingId === undefined &&
        focusScope().activeElement === surface;
      if (focused) {
        surfaceFocused = true;
      }
      return focused;
    },
    focused() {
      return !disposed && focusScope().activeElement === surface;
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
      syncShadowRoots();
      if (press !== null) {
        const contact = contacts[0]!;
        checkTap(contact.x, contact.y, surface.getBoundingClientRect());
      }
    },
    syncRoots() {
      syncShadowRoots();
    },
    isForeignEvent(event: PointerEvent) {
      const owner = ownedSurfaceEvents.get(event)?.deref();
      return owner !== undefined && owner !== surface;
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      unregisterMountedSurface(surface);
      idleKind = 0;
      idleEventRef = undefined;
      idleEvicted = 0;
      deferKind = 0;
      deferEventRef = undefined;
      shadowCaptures?.clear();
      foreignHostCaptures?.clear();
      seenClosedGotCapture = undefined;
      seenClearedLostCapture = undefined;
      abort.abort();
      for (const entry of shadowRoots) {
        const root = entry.ref.deref();
        if (root) {
          unbindShadowRoot(entry, root);
        }
      }
      shadowRoots.length = 0;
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
  let media: MediaQueryList | null = view.matchMedia('(prefers-reduced-motion: reduce)');
  let abort: AbortController | null = new view.AbortController();
  function updateMotion(): void {
    if (media) {
      camera.setReducedMotion(media.matches);
    }
  }
  let navigation: ReturnType<typeof attachNavigation> | null = attachNavigation(
    surface,
    camera,
    view,
  );
  let refresh: (() => void) | null = null;
  try {
    updateMotion();
    const observer = observeSurfaceSize(
      surface,
      view,
      abort.signal,
      (width, height) => {
        if (!width || !height) {
          navigation?.reset();
        }
        camera.resize(width, height);
      },
      () => navigation?.syncRoots(),
    );
    refresh = observer.refreshSize;
    refresh();
    media.addEventListener('change', updateMotion, { signal: abort.signal });
    return {
      refreshSize() {
        navigation?.syncRoots();
        refresh?.();
      },
      dispose() {
        if (!abort) {
          return;
        }
        const currentAbort = abort;
        const currentNavigation = navigation;
        abort = null;
        navigation = null;
        media = null;
        refresh = null;
        currentAbort.abort();
        currentNavigation?.dispose();
      },
    };
  } catch (error) {
    abort.abort();
    navigation.dispose();
    throw error;
  }
}
