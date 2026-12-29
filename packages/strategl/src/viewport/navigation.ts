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
  readonly seq: number;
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
  captureMoveRect(): DOMRectReadOnly | undefined;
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
  readonly hasContacts: boolean;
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
  let nextContactSeq = 0;
  type CutoffRecord = {
    readonly seq: number;
    readonly hoverRevision: number;
    readonly hoverSample: number;
    readonly motionSeq: number;
    readonly generation: number;
  };
  let eventCutoff: WeakMap<PointerEvent, CutoffRecord> | undefined;
  const activeEvents: PointerEvent[] = [];
  const activeSeqs: number[] = [];
  const activePhased: boolean[] = [];
  const activeHoverRevs: number[] = [];
  const activeHoverSamples: number[] = [];
  const activeMotionSeqs: number[] = [];
  const activeGenerations: number[] = [];
  let takenCutoffSeq = 0;
  let takenCutoffHoverRev = 0;
  let takenCutoffHoverSample = 0;
  let takenCutoffMotionSeq = 0;
  let takenCutoffGen = 0;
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
  let probingDown = false;
  let secondaryDown: WeakSet<PointerEvent> | undefined;
  type DownCaptureRecord = {
    readonly id: number;
    readonly token: number;
    readonly hoverRevision: number;
    readonly hoverSample: number;
    readonly activeElement: Element | null;
    readonly multiContact: boolean;
    valid: boolean;
  };
  let downCapture: WeakMap<PointerEvent, DownCaptureRecord> | undefined;
  let pendingDown: DownCaptureRecord | undefined;
  let releases:
    | WeakMap<
        PointerEvent,
        {
          contact: Contact | undefined;
          readonly id: number;
          admission: ReleaseSnapshot | undefined;
          hoverRevision: number;
          hoverSample: number;
          readonly motionSeq: number;
          readonly generation: number;
          hadContact: boolean;
        }
      >
    | undefined;
  let cancelHover:
    | WeakMap<
        PointerEvent,
        {
          readonly contact: Contact | undefined;
          readonly id: number;
          readonly hoverRevision: number;
          hoverSample: number;
          motionSeq: number;
        }
      >
    | undefined;
  let ending: Contact | undefined;
  let armedToken: number | undefined;
  let armedPendingSeq = 0;
  let armedLastSeq = 0;
  let armedSeq = 0;
  let armedMoves:
    | WeakMap<
        PointerEvent,
        {
          readonly token: number;
          readonly seq: number;
          readonly hoverRevision: number;
          hoverSample: number;
          motionSeq: number;
        }
      >
    | undefined;
  let press: Press | null = null;
  let checkingTravel: Press | null = null;
  let pinch: Pinch | null = null;
  const abort = new view.AbortController();
  const options = { signal: abort.signal };

  function clearActiveCutoffs(): void {
    activeEvents.length = 0;
    activeSeqs.length = 0;
    activePhased.length = 0;
    activeHoverRevs.length = 0;
    activeHoverSamples.length = 0;
    activeMotionSeqs.length = 0;
    activeGenerations.length = 0;
  }

  function removeActiveAt(index: number): void {
    const last = activeEvents.length - 1;
    if (index !== last) {
      for (let i = index; i < last; i++) {
        activeEvents[i] = activeEvents[i + 1]!;
        activeSeqs[i] = activeSeqs[i + 1]!;
        activePhased[i] = activePhased[i + 1]!;
        activeHoverRevs[i] = activeHoverRevs[i + 1]!;
        activeHoverSamples[i] = activeHoverSamples[i + 1]!;
        activeMotionSeqs[i] = activeMotionSeqs[i + 1]!;
        activeGenerations[i] = activeGenerations[i + 1]!;
      }
    }
    activeEvents.pop();
    activeSeqs.pop();
    activePhased.pop();
    activeHoverRevs.pop();
    activeHoverSamples.pop();
    activeMotionSeqs.pop();
    activeGenerations.pop();
  }

  function isFinishedEvent(ev: PointerEvent, phased: boolean): boolean {
    return phased && ev.eventPhase === 0;
  }

  function pruneFinishedEvents(): void {
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      if (isFinishedEvent(activeEvents[i]!, activePhased[i]!)) {
        removeActiveAt(i);
      }
    }
  }

  function offSurfaceTarget(event: PointerEvent): boolean {
    const target = event.target;
    if (target === null || target === surface) {
      return false;
    }
    if (
      typeof view.Node === 'function' &&
      target instanceof view.Node &&
      typeof surface.contains === 'function' &&
      surface.contains(target)
    ) {
      return false;
    }
    if (typeof event.composedPath !== 'function') {
      return false;
    }
    const path = event.composedPath();
    if (path.length === 0 || path.includes(surface)) {
      return false;
    }
    if (typeof surface.getRootNode === 'function' && typeof view.ShadowRoot === 'function') {
      let anchor: Node = surface;
      let root = anchor.getRootNode();
      let closedHost: Node | undefined;
      while (root instanceof view.ShadowRoot) {
        anchor = root.host;
        if (root.mode === 'closed') {
          closedHost = anchor;
        }
        root = typeof anchor.getRootNode === 'function' ? anchor.getRootNode() : root;
      }
      if (closedHost !== undefined && (target === closedHost || path[0] === closedHost)) {
        return false;
      }
    }
    return true;
  }

  function registerCutoff(
    event: PointerEvent,
    beforeSeq: number,
    hoverRevision: number,
    hoverSample: number,
    motionSeq: number,
    generation: number,
  ): void {
    eventCutoff?.delete(event);
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      if (activeEvents[i] === event) {
        activeSeqs[i] = beforeSeq;
        activePhased[i] = false;
        activeHoverRevs[i] = hoverRevision;
        activeHoverSamples[i] = hoverSample;
        activeMotionSeqs[i] = motionSeq;
        activeGenerations[i] = generation;
        return;
      }
    }
    activeEvents.push(event);
    activeSeqs.push(beforeSeq);
    activePhased.push(false);
    activeHoverRevs.push(hoverRevision);
    activeHoverSamples.push(hoverSample);
    activeMotionSeqs.push(motionSeq);
    activeGenerations.push(generation);
  }

  function settleCutoff(event: PointerEvent, suppressError = false): void {
    try {
      let present = false;
      for (let i = activeEvents.length - 1; i >= 0; i--) {
        if (activeEvents[i] === event) {
          present = true;
          break;
        }
      }
      if (present) {
        const offSurface = offSurfaceTarget(event);
        const phased = !offSurface && event.eventPhase !== 0;
        for (let i = activeEvents.length - 1; i >= 0; i--) {
          if (activeEvents[i] === event) {
            if (offSurface) {
              removeActiveAt(i);
            } else {
              activePhased[i] = phased;
            }
            break;
          }
        }
      }
      pruneFinishedEvents();
    } catch (error) {
      if (!suppressError) {
        throw error;
      }
    }
  }

  function releaseCutoff(event: PointerEvent): void {
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      if (activeEvents[i] === event) {
        removeActiveAt(i);
        return;
      }
    }
  }

  function freezePendingCutoffs(): void {
    for (let i = 0; i < activeEvents.length; i++) {
      const ev = activeEvents[i]!;
      if (isFinishedEvent(ev, activePhased[i]!)) {
        continue;
      }
      (eventCutoff ??= new WeakMap()).set(ev, {
        seq: activeSeqs[i]!,
        hoverRevision: activeHoverRevs[i]!,
        hoverSample: activeHoverSamples[i]!,
        motionSeq: activeMotionSeqs[i]!,
        generation: activeGenerations[i]!,
      });
    }
    clearActiveCutoffs();
  }

  function peekEventCutoff(event: PointerEvent): number | undefined {
    const saved = eventCutoff?.get(event);
    if (saved !== undefined) {
      takenCutoffSeq = saved.seq;
      takenCutoffHoverRev = saved.hoverRevision;
      takenCutoffHoverSample = saved.hoverSample;
      takenCutoffMotionSeq = saved.motionSeq;
      takenCutoffGen = saved.generation;
      return saved.seq;
    }
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      if (activeEvents[i] === event) {
        takenCutoffSeq = activeSeqs[i]!;
        takenCutoffHoverRev = activeHoverRevs[i]!;
        takenCutoffHoverSample = activeHoverSamples[i]!;
        takenCutoffMotionSeq = activeMotionSeqs[i]!;
        takenCutoffGen = activeGenerations[i]!;
        return takenCutoffSeq;
      }
    }
    return undefined;
  }

  function takeEventCutoff(event: PointerEvent): boolean {
    const saved = eventCutoff?.get(event);
    if (saved !== undefined) {
      eventCutoff!.delete(event);
      takenCutoffSeq = saved.seq;
      takenCutoffHoverRev = saved.hoverRevision;
      takenCutoffHoverSample = saved.hoverSample;
      takenCutoffMotionSeq = saved.motionSeq;
      takenCutoffGen = saved.generation;
      return true;
    }
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      if (activeEvents[i] === event) {
        takenCutoffSeq = activeSeqs[i]!;
        takenCutoffHoverRev = activeHoverRevs[i]!;
        takenCutoffHoverSample = activeHoverSamples[i]!;
        takenCutoffMotionSeq = activeMotionSeqs[i]!;
        takenCutoffGen = activeGenerations[i]!;
        removeActiveAt(i);
        return true;
      }
    }
    return false;
  }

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

  function invalidatePendingDown(id?: number): void {
    if (pendingDown && (id === undefined || pendingDown.id === id)) {
      pendingDown.valid = false;
      pendingDown = undefined;
    }
  }

  function interruptProbe(): boolean {
    if (!probingDown) {
      return false;
    }
    probingDown = false;
    pointer?.interrupt();
    return true;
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
    if ((startingId !== undefined || probingDown) && focusScope().activeElement !== surface) {
      blur();
    }
  }

  function staticFocusRoots(): (Document | ShadowRoot)[] {
    const roots: (Document | ShadowRoot)[] = [];
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot) {
      roots.push(node);
      node = node.host.getRootNode();
    }
    if (!roots.includes(surface.ownerDocument)) {
      roots.push(surface.ownerDocument);
    }
    return roots;
  }

  const focusRoots: (Document | ShadowRoot)[] = pointer ? staticFocusRoots() : [];

  function watchFocus<T>(fn: (previous: Element | null) => T): T {
    const root = focusScope();
    const previous = root.activeElement;
    if (previous === surface) {
      return fn(previous);
    }
    // Before the first surface focus there is no surface blur. Catch even
    // a temporary transfer, then check for blur without a new focus target.
    const alreadyObserved = focusRoots.includes(root);
    if (!alreadyObserved) {
      root.addEventListener('focusin', interruptOnFocusChange, true);
    }
    try {
      const result = fn(previous);
      if (root.activeElement !== previous) {
        interruptOnFocusChange();
      }
      return result;
    } finally {
      if (!alreadyObserved) {
        root.removeEventListener('focusin', interruptOnFocusChange, true);
      }
    }
  }

  function watchFocusProbe<T>(
    measure: () => DOMRect,
    stillActive: () => boolean,
    fn: (previous: Element | null, rect: DOMRect) => T,
    fallback: T,
  ): T {
    // Persistent capture focusin listeners on static focus roots already observe
    // focus transfers during measure(), keeping getBoundingClientRect() as the
    // very first DOM read after snapshotFrame().
    let scopeRoot: Document | ShadowRoot | undefined;
    try {
      const rect = measure();
      if (!stillActive()) {
        return fallback;
      }
      const root = focusScope();
      const previous = root.activeElement;
      if (!stillActive()) {
        return fallback;
      }
      if (previous !== surface && !focusRoots.includes(root)) {
        scopeRoot = root;
        scopeRoot.addEventListener('focusin', interruptOnFocusChange, true);
      }
      const result = fn(previous, rect);
      if (previous !== surface && root.activeElement !== previous) {
        interruptOnFocusChange();
      }
      return result;
    } finally {
      if (scopeRoot) {
        scopeRoot.removeEventListener('focusin', interruptOnFocusChange, true);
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
      if (press === null) {
        return receive(event);
      }
      const initialPress = press;
      const initialContact = contacts[0];
      const owner = pointer.gestureToken;
      const prior = cancelHover?.get(event);
      let id: number;
      try {
        id = prior ? prior.id : event.pointerId;
      } catch (error) {
        if (press === initialPress) {
          press = null;
        }
        if (!disposed && initialContact?.action && owner && owner === pointer.gestureToken) {
          try {
            pointer.interrupt();
          } catch {
            // Preserve the original failure from reading event.pointerId.
          }
        }
        throw error;
      }
      if (contacts[0]?.id !== id) {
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
      const cutoff = peekEventCutoff(event);
      if (cutoff !== undefined && contact.seq > cutoff) {
        return;
      }
      const releaseRecord = releases?.get(event);
      const priorId = releaseRecord?.id ?? cancelHover?.get(event)?.id;
      const owner = pointer?.gestureToken;
      try {
        const id = priorId !== undefined ? priorId : event.pointerId;
        if (id !== contact.id) {
          return;
        }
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
    view.addEventListener(
      'pointermove',
      (event) => {
        const cutoff = peekEventCutoff(event);
        if (cutoff !== undefined && contact.seq > cutoff) {
          return;
        }
        guardedVerify(event);
      },
      watch,
    );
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
    const clearPendingDown = (): void => {
      if (capturedDown && pendingDown === capturedDown) {
        pendingDown = undefined;
      }
    };
    let id: number;
    let x: number;
    let y: number;
    let pointerType: string;
    let isPrimary: boolean;
    let shiftKey: boolean;
    let isTrusted: boolean;
    let downInvalid: boolean;
    try {
      id = event.pointerId;
      if (contactIndex(id) >= 0) {
        clearPendingDown();
        return;
      }
      if (
        event.button !== 0 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !acceptsSurfacePointer(event, view)
      ) {
        clearPendingDown();
        if (expectedToken && pointer?.gestureToken === expectedToken) {
          pointer.interrupt();
        }
        return;
      }
      x = event.clientX;
      y = event.clientY;
      pointerType = event.pointerType;
      isPrimary = event.isPrimary;
      shiftKey = event.shiftKey;
      isTrusted = event.isTrusted;
      // Keep pendingDown registered through all event and focus reads so any
      // re-entrant cancel, blur or focus transfer invalidates this press before
      // handing ownership directly to startingId.
      const currentActive = capturedDown !== undefined ? focusScope().activeElement : null;
      downInvalid =
        capturedDown !== undefined &&
        (!capturedDown.valid ||
          (currentActive !== capturedDown.activeElement && currentActive !== surface));
    } catch (error) {
      clearPendingDown();
      if (expectedToken && pointer?.gestureToken === expectedToken) {
        try {
          pointer.interrupt();
        } catch {
          // Preserve the original failure from the press probe.
        }
      }
      throw error;
    }
    clearPendingDown();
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
    // A hit getter can end the gesture before capture. A host hover
    // command supersedes only the hover report, not the press or pan.
    let tap: Press | null;
    try {
      tap =
        pointer &&
        contacts.length === 0 &&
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
    const seq = ++nextContactSeq;
    freezePendingCutoffs();
    const contact: Contact = {
      seq,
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
    expectedGeneration?: number,
    expectedToken?: number,
  ): void {
    if (disposed || !pointer) {
      return;
    }
    const beforeIntent = expectedIntent ?? pointer.hoverRevision;
    const beforeSample = expectedSample ?? pointer.hoverSample;
    const beforeMotion = expectedMotion ?? pointer.motionSeq;
    const beforeGeneration = expectedGeneration ?? pointer.hoverRevision - pointer.hoverToken;
    const beforeToken = expectedToken ?? pointer.gestureToken;
    const beforeArmed = armedSeq;
    if (!held && contacts.length > 0) {
      return;
    }
    const idle = held || event.buttons === 0;
    const type = event.pointerType;
    if (
      disposed ||
      !idle ||
      (!held && contacts.length > 0) ||
      type === 'touch' ||
      pointer.hoverSample !== beforeSample ||
      pointer.motionSeq !== beforeMotion ||
      pointer.hoverRevision - pointer.hoverToken !== beforeGeneration ||
      pointer.gestureToken !== beforeToken ||
      armedSeq !== beforeArmed
    ) {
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
    const hasCutoff = takeEventCutoff(event);
    const cutoff = hasCutoff ? takenCutoffSeq : undefined;
    const cutoffHoverRev = hasCutoff ? takenCutoffHoverRev : undefined;
    const cutoffHoverSample = hasCutoff ? takenCutoffHoverSample : undefined;
    const cutoffMotionSeq = hasCutoff ? takenCutoffMotionSeq : undefined;
    const cutoffGen = hasCutoff ? takenCutoffGen : undefined;
    const intent = prior ? prior.hoverRevision : (cutoffHoverRev ?? pointer?.hoverRevision);
    const preSample = prior ? prior.hoverSample : (cutoffHoverSample ?? pointer?.hoverSample);
    const preMotion = prior ? prior.motionSeq : (cutoffMotionSeq ?? pointer?.motionSeq);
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
      if (!armedPrior && cutoff !== undefined && nextContactSeq > cutoff) {
        return;
      }
      const beforeGeneration = pointer ? pointer.hoverRevision - pointer.hoverToken : undefined;
      const beforeToken = pointer?.gestureToken;
      const sameGeneration = cutoffGen === undefined || beforeGeneration === cutoffGen;
      const hoverIntent = armedPrior ? armedPrior.hoverRevision : intent;
      const hoverSampleVal = armedPrior ? armedPrior.hoverSample : sample;
      const hoverMotionVal = armedPrior ? armedPrior.motionSeq : preMotion;
      if (
        pointer &&
        sameGeneration &&
        hoverSampleVal === pointer.hoverSample &&
        hoverMotionVal === pointer.motionSeq &&
        hoverIntent !== pointer.hoverRevision
      ) {
        if (contacts.length === 0 && event.pointerType !== 'touch') {
          flushArmedMove(armedPrior?.seq);
        }
        reportHover(
          event,
          false,
          true,
          undefined,
          hoverSampleVal,
          hoverMotionVal,
          beforeGeneration,
          beforeToken,
        );
      } else if (sameGeneration && currentHover(hoverIntent, hoverSampleVal, hoverMotionVal)) {
        if (contacts.length === 0 && event.pointerType !== 'touch') {
          flushArmedMove(armedPrior?.seq);
        }
        reportHover(
          event,
          false,
          false,
          hoverIntent,
          hoverSampleVal,
          hoverMotionVal,
          beforeGeneration,
          beforeToken,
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
    } else if (cutoff !== undefined && c.seq > cutoff) {
      return;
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
    if (!superseded) {
      c.x = event.clientX;
      c.y = event.clientY;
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
        (!superseded && c.action) ||
        (!dragging && !c.action?.blocksTap && !exceedsRadius(event.clientX, event.clientY))
          ? event.getCoalescedEvents?.()
          : undefined;
      if (contacts.length !== 1 || contacts[0] !== c) {
        return;
      }
      const movedNested =
        superseded ||
        c.x !== event.clientX ||
        c.y !== event.clientY ||
        (prior !== undefined && c.lastMove !== event);
      if (!dragging) {
        // A short trip across a target boundary and back still cancels a tap,
        // even when a nested move already replaced the latest position.
        if (!c.action) {
          trackTravel(event.clientX, event.clientY, rect);
        }
        if (samples && !dragging && contacts[0] === c) {
          for (const { clientX, clientY } of samples) {
            if (clientX !== event.clientX || clientY !== event.clientY) {
              trackTravel(clientX, clientY, rect);
              if (dragging || contacts[0] !== c) {
                break;
              }
            }
          }
        }
        if (c.action && !dragging && contacts[0] === c) {
          trackTravel(event.clientX, event.clientY, rect);
        }
        if (
          movedNested ||
          contacts.length !== 1 ||
          contacts[0] !== c ||
          c.x !== event.clientX ||
          c.y !== event.clientY
        ) {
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
    const hasCutoff = takeEventCutoff(event);
    const cutoff = hasCutoff ? takenCutoffSeq : undefined;
    const cutoffHoverRev = hasCutoff ? takenCutoffHoverRev : undefined;
    const cutoffHoverSample = hasCutoff ? takenCutoffHoverSample : undefined;
    const cutoffMotionSeq = hasCutoff ? takenCutoffMotionSeq : undefined;
    const cutoffGen = hasCutoff ? takenCutoffGen : undefined;
    if (
      !captured &&
      cutoff !== undefined &&
      contacts.length > 0 &&
      !contacts.some((c) => c.seq <= cutoff)
    ) {
      return;
    }
    const intent = captured ? captured.hoverRevision : (cutoffHoverRev ?? pointer?.hoverRevision);
    let sample = captured ? captured.hoverSample : (cutoffHoverSample ?? pointer?.hoverSample);
    const preMotion = captured ? captured.motionSeq : (cutoffMotionSeq ?? pointer?.motionSeq);
    const id = captured ? captured.id : event.pointerId;
    interruptStart(id);
    const index = contactIndex(id);
    if (index < 0) {
      if (!captured?.hadContact && cutoff !== undefined && nextContactSeq > cutoff) {
        return;
      }
      if (captured?.hadContact) {
        if (currentHover(intent, sample, preMotion)) {
          settleReleaseHover(event, intent, sample, !acceptsSurfacePointer(event, view));
        }
      } else {
        const beforeGeneration = pointer ? pointer.hoverRevision - pointer.hoverToken : undefined;
        const beforeToken = pointer?.gestureToken;
        const expectedGen = captured ? captured.generation : cutoffGen;
        const sameGeneration = expectedGen === undefined || beforeGeneration === expectedGen;
        if (
          pointer &&
          sameGeneration &&
          sample === pointer.hoverSample &&
          preMotion === pointer.motionSeq &&
          intent !== pointer.hoverRevision
        ) {
          if (contacts.length === 0 && event.pointerType !== 'touch') {
            flushArmedMove();
          }
          reportHover(
            event,
            false,
            true,
            undefined,
            sample,
            preMotion,
            beforeGeneration,
            beforeToken,
          );
        } else if (sameGeneration && currentHover(intent, sample, preMotion)) {
          if (contacts.length === 0 && event.pointerType !== 'touch') {
            flushArmedMove();
          }
          reportHover(
            event,
            false,
            false,
            intent,
            sample,
            preMotion,
            beforeGeneration,
            beforeToken,
          );
        }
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
    } else if (cutoff !== undefined && contact.seq > cutoff) {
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
    const probeOwner = pointer?.gestureToken;
    let x: number;
    let y: number;
    let crossed: boolean;
    let pan: boolean;
    let accepted: boolean;
    let blocked: boolean;
    let tap: Press | null;
    try {
      const rect = surface.getBoundingClientRect();
      x = event.clientX;
      y = event.clientY;
      const usablePoint = usable(rect);
      if (usablePoint) {
        updateScale(rect);
      }
      crossed = usablePoint && !dragging && exceedsRadius(x, y);
      // A nested drag during the hit test owns its own camera delta.
      pan =
        !contact.action &&
        usablePoint &&
        contacts.length === 1 &&
        contact.valid &&
        (dragging || (crossed && containsPoint(x, y, rect)));
      accepted =
        usablePoint && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey;
      unclassified ||= contact.pendingMove !== undefined;
      const tapCandidate =
        press !== null && press !== checkingTravel && !unclassified && !crossed && accepted
          ? press
          : null;
      blocked = (!!contact.action || tapCandidate !== null) && !acceptsSurfacePointer(event, view);
      tap =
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
    } catch (error) {
      const stillLive = contacts.indexOf(contact);
      const interruptAction = () => {
        if (!disposed && contact.action && probeOwner === pointer?.gestureToken) {
          pointer!.interrupt();
        }
      };
      try {
        if (stillLive >= 0) {
          runBoth(() => end(stillLive), interruptAction);
        } else {
          interruptAction();
        }
      } catch {
        // Preserve the original failure from the release probe.
      }
      throw error;
    }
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
      let rejectHover: boolean;
      let cancelAction: boolean;
      try {
        rejectHover = blocked || event.defaultPrevented;
        cancelAction =
          !accepted || rejectHover || ((travel || contact.action.blocksTap) && event.shiftKey);
      } catch (error) {
        if (!disposed && owner === pointer?.gestureToken) {
          try {
            pointer!.interrupt();
          } catch {
            // Preserve the original failure from the release probe.
          }
        }
        throw error;
      }
      if (disposed || owner !== pointer?.gestureToken) {
        settleReleaseHover(event, intent, sample, rejectHover);
        return;
      }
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
    const cutoff =
      fallbackIntent === undefined
        ? takeEventCutoff(event)
          ? takenCutoffSeq
          : undefined
        : peekEventCutoff(event);
    if (
      !prior &&
      cutoff !== undefined &&
      contacts.length > 0 &&
      !contacts.some((c) => c.seq <= cutoff)
    ) {
      return;
    }
    const id = prior ? prior.id : event.pointerId;
    interruptStart(id);
    const index = contactIndex(id);
    if (index >= 0) {
      const contact = contacts[index]!;
      if (prior ? prior.contact !== contact : cutoff !== undefined && contact.seq > cutoff) {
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
    } else if (
      (releasePrior ? releasePrior.hadContact : Boolean(cancelPrior)) &&
      !pointer?.active &&
      contacts[0] === undefined
    ) {
      if (currentHover(prior!.hoverRevision, prior!.hoverSample)) {
        pointer?.clearHover();
      }
    }
  }

  // A scene change can retire input before it is safe to call DOM capture
  // methods. Only release the contacts that belonged to the old scene.
  function detachContacts(): (() => void) | undefined {
    startingId = undefined;
    probingDown = false;
    invalidatePendingDown();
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
      const cutoff = peekEventCutoff(event);
      if (cutoff !== undefined) {
        if (
          !armedPrior &&
          (nextContactSeq > cutoff ||
            (pointer &&
              (pointer.hoverSample !== takenCutoffHoverSample ||
                pointer.motionSeq !== takenCutoffMotionSeq)))
        ) {
          return 'skip';
        }
        const current = contacts[contactIndex(event.pointerId)];
        if (current && current.seq > cutoff) {
          return 'skip';
        }
      }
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
  surface.addEventListener(
    'pointermove',
    (event) => {
      const cutoff = peekEventCutoff(event);
      if (cutoff !== undefined && contacts.length > 0 && !contacts.some((c) => c.seq <= cutoff)) {
        takeEventCutoff(event);
        cancelHover?.delete(event);
        armedMoves?.delete(event);
        return;
      }
      guardedMove(event);
    },
    options,
  );
  surface.addEventListener('pointerup', up, options);
  surface.addEventListener('pointercancel', cancel, options);
  surface.addEventListener('lostpointercapture', cancel, options);
  function interruptInFlightPress(): void {
    invalidatePendingDown();
    if (probingDown) {
      try {
        interruptProbe();
      } catch {
        // Preserve the original failure from the capture handler.
      }
    }
    if (startingId !== undefined) {
      try {
        interruptStart(startingId);
      } catch {
        // Preserve the original failure from the capture handler.
      }
    }
  }

  surface.addEventListener(
    'pointerleave',
    (event) => {
      let id: number;
      let pointerType: string;
      try {
        id = event.pointerId;
        pointerType = event.pointerType;
      } catch (error) {
        interruptInFlightPress();
        throw error;
      }
      invalidatePendingDown(id);
      if (contacts.length === 0 && pointerType !== 'touch') {
        flushArmedMove();
      }
      const hoverToken = pointer?.hoverToken;
      if (contacts.length === 0 && pointerType !== 'touch') {
        pointer?.clearPointer();
      }
      const hoverSample = pointer?.hoverSample;
      runBoth(
        () => {
          if (startingId === id) {
            interruptStart(id);
          } else {
            interruptProbe();
          }
        },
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
    for (const root of focusRoots) {
      root.addEventListener('focusin', interruptOnFocusChange, { ...options, capture: true });
    }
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
        const beforeSeq = nextContactSeq;
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        const generation = hoverRevision - pointer.hoverToken;
        const moveToken = pointer.gestureToken;
        const initialPress = press;
        const activeContact = contacts.find((entry) => entry.action && entry !== ending);
        const trackedContact =
          activeContact ?? (press !== null ? contacts[0] : undefined) ?? ending;
        let initialRect: DOMRectReadOnly | undefined;
        let reservedPending = false;
        let moveRecord:
          | {
              readonly contact: Contact | undefined;
              readonly id: number;
              readonly hoverRevision: number;
              hoverSample: number;
              motionSeq: number;
            }
          | undefined;
        let prevLastMove: PointerEvent | undefined = activeContact?.lastMove;
        let armedRecord:
          | {
              readonly token: number;
              readonly seq: number;
              readonly hoverRevision: number;
              hoverSample: number;
              motionSeq: number;
            }
          | undefined;
        const prevArmedToken = armedToken;
        const prevArmedPendingSeq = armedPendingSeq;
        const prevArmedLastSeq = armedLastSeq;
        const prevArmedSeq = armedSeq;
        const rollbackMove = (deleteMap = true): void => {
          if (moveRecord) {
            if (deleteMap) {
              cancelHover!.delete(event);
            }
            if (activeContact!.lastMove === event) {
              activeContact!.lastMove = prevLastMove;
            }
            moveRecord = undefined;
          }
          if (reservedPending) {
            if (deleteMap && trackedContact!.pendingMove === event) {
              trackedContact!.pendingMove = undefined;
            }
            reservedPending = false;
          }
        };
        const rollbackArmed = (deleteMap = true): void => {
          if (armedRecord) {
            if (deleteMap) {
              armedMoves!.delete(event);
              if (armedLastSeq === armedRecord.seq) {
                armedToken = prevArmedToken;
                armedPendingSeq = prevArmedPendingSeq;
                armedLastSeq = prevArmedLastSeq;
                armedSeq = prevArmedSeq;
              }
            }
            armedRecord = undefined;
          }
        };
        if (trackedContact && trackedContact.pendingMove === undefined) {
          trackedContact.pendingMove = event;
          reservedPending = true;
        }
        if (pointer.tracksMove) {
          if (activeContact) {
            prevLastMove = activeContact.lastMove;
            activeContact.lastMove = event;
            moveRecord = {
              contact: activeContact,
              id: activeContact.id,
              hoverRevision,
              hoverSample,
              motionSeq,
            };
            (cancelHover ??= new WeakMap()).set(event, moveRecord);
          } else if (contacts.length === 0 && !ending) {
            if (armedToken !== moveToken) {
              armedToken = moveToken;
              armedPendingSeq = 0;
              armedLastSeq = 0;
            }
            const seq = ++armedSeq;
            armedPendingSeq = armedPendingSeq === 0 ? seq : -1;
            armedLastSeq = seq;
            armedRecord = {
              token: moveToken,
              seq,
              hoverRevision,
              hoverSample,
              motionSeq,
            };
            (armedMoves ??= new WeakMap()).set(event, armedRecord);
          }
        }
        registerCutoff(event, beforeSeq, hoverRevision, hoverSample, motionSeq, generation);
        let primaryFailed = false;
        try {
          let id: number;
          let pointerType: string;
          let contact: Contact | undefined;
          let isMouse: boolean;
          try {
            if (pointer.tracksMove) {
              initialRect = pointer.captureMoveRect();
              if (pointer.gestureToken !== moveToken) {
                rollbackMove(false);
                rollbackArmed(false);
                return;
              }
            }
            id = event.pointerId;
            pointerType = event.pointerType;
            invalidatePendingDown(id);
            if (startingId === id) {
              rollbackMove();
              rollbackArmed();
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
            const interruptedProbe = probingDown && interruptProbe();
            contact = contacts[contactIndex(id)] ?? (ending?.id === id ? ending : undefined);
            if (interruptedProbe && (!contact || contact.seq > beforeSeq)) {
              rollbackMove();
              rollbackArmed();
              (cancelHover ??= new WeakMap()).set(event, {
                contact: undefined,
                id,
                hoverRevision,
                hoverSample,
                motionSeq,
              });
              return;
            }
            if (contact && contact.seq > beforeSeq) {
              // A contact created inside event.pointerId or event.pointerType
              // cannot inherit this earlier pointermove.
              rollbackMove(false);
              rollbackArmed(false);
              return;
            }
            if (contact !== trackedContact) {
              rollbackMove();
            }
            isMouse =
              !contact &&
              contacts.length === 0 &&
              !ending &&
              pointer.active &&
              pointerType === 'mouse';
            if (armedRecord && (!isMouse || pointer.gestureToken !== moveToken)) {
              rollbackArmed();
            }
          } catch (error) {
            rollbackMove(false);
            rollbackArmed(false);
            if (initialPress !== null && press === initialPress) {
              press = null;
            }
            interruptInFlightPress();
            if (moveToken && pointer.gestureToken === moveToken) {
              try {
                pointer.interrupt();
              } catch {
                // Preserve the original failure from the capture move probe.
              }
            }
            throw error;
          }
          if (contact) {
            if (
              contact === activeContact &&
              (moveRecord ? contact.lastMove !== event : contact.lastMove !== prevLastMove)
            ) {
              // A nested pointermove on this contact already superseded this event.
              if (!moveRecord) {
                (cancelHover ??= new WeakMap()).set(event, {
                  contact,
                  id: contact.id,
                  hoverRevision,
                  hoverSample,
                  motionSeq,
                });
              }
              return;
            }
            if (contact.action || press !== null || contact === ending) {
              if (!reservedPending) {
                contact.pendingMove = contact.pendingMove === undefined ? event : null;
              } else if (contact.pendingMove !== event) {
                contact.pendingMove = null;
              }
            }
            if (contact.action && contact !== ending) {
              contact.lastMove = event;
              const record = moveRecord ?? {
                contact,
                id,
                hoverRevision,
                hoverSample,
                motionSeq,
              };
              if (!moveRecord) {
                (cancelHover ??= new WeakMap()).set(event, record);
              }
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
                pointer.gestureToken === moveToken ? initialRect : undefined,
              );
            }
          } else if (isMouse) {
            const token = pointer.gestureToken;
            let record = armedRecord;
            if (record) {
              if (
                armedToken !== token ||
                armedLastSeq !== record.seq ||
                pointer.hoverSample !== hoverSample ||
                pointer.motionSeq !== motionSeq
              ) {
                return;
              }
            } else {
              if (
                (armedToken === token && armedSeq !== prevArmedSeq) ||
                pointer.hoverSample !== hoverSample ||
                pointer.motionSeq !== motionSeq
              ) {
                (armedMoves ??= new WeakMap()).set(event, {
                  token,
                  seq: -1,
                  hoverRevision,
                  hoverSample,
                  motionSeq,
                });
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
              record = {
                token,
                seq,
                hoverRevision,
                hoverSample,
                motionSeq,
              };
              (armedMoves ??= new WeakMap()).set(event, record);
            }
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
              token === moveToken ? initialRect : undefined,
            );
          }
        } catch (error) {
          primaryFailed = true;
          throw error;
        } finally {
          settleCutoff(event, primaryFailed);
        }
      },
      { ...options, capture: true, passive: true },
    );
    // Record a negative result too. Even the pending-capture check can run
    // host code and submit a new frame before the surface receives this up.
    view.addEventListener(
      'pointerup',
      (event) => {
        const beforeSeq = nextContactSeq;
        const pre = pointer.active ? pointer.snapshotRelease() : null;
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        const generation = hoverRevision - pointer.hoverToken;
        const firstContactId = contacts[0]?.id;
        const secondContactId = contacts[1]?.id;
        const hadMoreContacts = contacts.length > 2;
        const pending = pre
          ? contacts.find((entry) => entry.action && !entry.releasing)
          : undefined;
        if (pending && pre) {
          pending.releasing = true;
        }
        registerCutoff(event, beforeSeq, hoverRevision, hoverSample, motionSeq, generation);
        let primaryFailed = false;
        try {
          let initialRect: DOMRect | undefined;
          let id: number;
          if (pending && pre) {
            try {
              if (!pending.cancelling) {
                initialRect = surface.getBoundingClientRect();
              }
              id = event.pointerId;
            } catch (error) {
              (releases ??= new WeakMap()).set(event, {
                contact: pending,
                id: pending.id,
                admission: undefined,
                hoverRevision,
                hoverSample,
                motionSeq,
                generation,
                hadContact: true,
              });
              interruptInFlightPress();
              if (pointer.gestureToken === pre.token && contacts.includes(pending)) {
                try {
                  pointer.interrupt();
                } catch {
                  // Preserve the original failure from the capture probe.
                }
              }
              throw error;
            }
          } else {
            try {
              id = event.pointerId;
            } catch (error) {
              interruptInFlightPress();
              throw error;
            }
          }
          invalidatePendingDown(id);
          if (pending && pre) {
            if (id === pending.id) {
              if (
                pending.cancelling ||
                !initialRect ||
                pointer.gestureToken !== pre.token ||
                !contacts.includes(pending)
              ) {
                (releases ??= new WeakMap()).set(event, {
                  contact: pending,
                  id: pending.id,
                  admission: undefined,
                  hoverRevision,
                  hoverSample,
                  motionSeq,
                  generation,
                  hadContact: true,
                });
                return;
              }
              const record: {
                contact: Contact | undefined;
                readonly id: number;
                admission: ReleaseSnapshot | undefined;
                hoverRevision: number;
                hoverSample: number;
                readonly motionSeq: number;
                readonly generation: number;
                hadContact: boolean;
              } = {
                contact: pending,
                id: pending.id,
                admission: undefined,
                hoverRevision,
                hoverSample,
                motionSeq,
                generation,
                hadContact: true,
              };
              (releases ??= new WeakMap()).set(event, record);
              record.admission = pending.action!.captureRelease(event, pre, initialRect);
              return;
            }
            if (pointer.gestureToken === pre.token && contacts.includes(pending)) {
              pending.releasing = false;
            }
          }
          if (startingId === id) {
            (releases ??= new WeakMap()).set(event, {
              contact: undefined,
              id,
              admission: undefined,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              hadContact: true,
            });
            interruptStart(id);
            return;
          }
          const interruptedProbe = probingDown && interruptProbe();
          const existing = contacts[contactIndex(id)];
          const preExisting = existing && existing.seq <= beforeSeq ? existing : undefined;
          const matchedInitialContact =
            id === firstContactId || id === secondContactId || hadMoreContacts;
          if (preExisting) {
            (releases ??= new WeakMap()).set(event, {
              contact: preExisting,
              id,
              admission: undefined,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              hadContact: true,
            });
          } else if (interruptedProbe || matchedInitialContact) {
            (releases ??= new WeakMap()).set(event, {
              contact: undefined,
              id,
              admission: undefined,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              hadContact: true,
            });
          } else if (pre || pointer.active) {
            (releases ??= new WeakMap()).set(event, {
              contact: undefined,
              id,
              admission: undefined,
              hoverRevision,
              hoverSample,
              motionSeq,
              generation,
              hadContact: false,
            });
          }
        } catch (error) {
          primaryFailed = true;
          throw error;
        } finally {
          settleCutoff(event, primaryFailed);
        }
      },
      { ...options, capture: true, passive: true },
    );
    const makeCaptureCancel =
      (explicitCancel: boolean) =>
      (event: PointerEvent): void => {
        const beforeSeq = nextContactSeq;
        const activeContact = contacts.find((entry) => entry.action);
        const initialPress = press;
        const trackedCancel = activeContact ?? (initialPress !== null ? contacts[0] : undefined);
        const endingContact = explicitCancel ? ending : undefined;
        const cancelToken = pointer.gestureToken;
        const hoverRevision = pointer.hoverRevision;
        const hoverSample = pointer.hoverSample;
        const motionSeq = pointer.motionSeq;
        const generation = hoverRevision - pointer.hoverToken;
        const wasCancelling = Boolean(trackedCancel?.cancelling);
        if (trackedCancel) {
          trackedCancel.cancelling = true;
        }
        registerCutoff(event, beforeSeq, hoverRevision, hoverSample, motionSeq, generation);
        let primaryFailed = false;
        try {
          let id: number;
          try {
            id = event.pointerId;
          } catch (error) {
            if (trackedCancel && !trackedCancel.action && !wasCancelling) {
              trackedCancel.cancelling = false;
            }
            if (initialPress !== null && press === initialPress) {
              press = null;
            }
            if (endingContact) {
              endingContact.cancelling = true;
            }
            interruptInFlightPress();
            if (
              (activeContact || endingContact?.action) &&
              cancelToken &&
              pointer.gestureToken === cancelToken
            ) {
              try {
                pointer.interrupt();
              } catch {
                // Preserve the original failure from the cancel probe.
              }
            }
            throw error;
          }
          if (trackedCancel && id !== trackedCancel.id && !wasCancelling) {
            trackedCancel.cancelling = false;
          }
          invalidatePendingDown(id);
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
          const interruptedProbe = probingDown && interruptProbe();
          const liveIndex = contactIndex(id);
          const liveContact = liveIndex >= 0 ? contacts[liveIndex] : undefined;
          const matchedEnding =
            !liveContact && endingContact?.id === id ? endingContact : undefined;
          const contact = liveContact ?? matchedEnding;
          if (!contact || contact.seq > beforeSeq) {
            if (interruptedProbe) {
              (cancelHover ??= new WeakMap()).set(event, {
                contact: undefined,
                id,
                hoverRevision,
                hoverSample,
                motionSeq,
              });
            }
            return;
          }
          if (contact.action) {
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
        } catch (error) {
          primaryFailed = true;
          throw error;
        } finally {
          settleCutoff(event, primaryFailed);
        }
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
    for (const type of [
      'pointermove',
      'pointerup',
      'pointercancel',
      'lostpointercapture',
    ] as const) {
      view.addEventListener(type, releaseCutoff, { ...options, passive: true });
    }
    view.addEventListener(
      'pointerdown',
      (event) => {
        invalidatePendingDown();
        if (startingId !== undefined || probingDown) {
          (secondaryDown ??= new WeakSet()).add(event);
          if (startingId !== undefined) {
            interruptStart(startingId);
          } else {
            probingDown = false;
            pointer.interrupt();
          }
        } else if (pointer.active) {
          if (contacts.length > 0) {
            (secondaryDown ??= new WeakSet()).add(event);
            pointer.interrupt();
          } else {
            const token = pointer.gestureToken;
            const hoverRevision = pointer.hoverRevision;
            const hoverSample = pointer.hoverSample;
            let activeElement: Element | null = null;
            let id: number | undefined;
            let hit: boolean;
            let eligible = false;
            let secondary = false;
            probingDown = true;
            try {
              const frameBefore = pointer.snapshotFrame();
              hit = watchFocusProbe(
                () => surface.getBoundingClientRect(),
                () => probingDown && pointer.gestureToken === token,
                (previous, initialRect) => {
                  activeElement = previous;
                  if (
                    contacts.length ||
                    event.pointerType !== 'mouse' ||
                    !event.isPrimary ||
                    event.shiftKey
                  ) {
                    secondary = true;
                    return false;
                  }
                  if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey
                  ) {
                    return false;
                  }
                  eligible = true;
                  id = event.pointerId;
                  if (!probingDown || pointer.gestureToken !== token) {
                    return false;
                  }
                  startingId = id;
                  probingDown = false;
                  return (
                    surfacePathTargets(event) &&
                    startingId === id &&
                    pointer.gestureToken === token &&
                    pointer.capturePress(event, initialRect, frameBefore)
                  );
                },
                false,
              );
            } catch (error) {
              (secondaryDown ??= new WeakSet()).add(event);
              probingDown = false;
              if (id !== undefined && startingId === id) {
                startingId = undefined;
              }
              try {
                if (pointer.gestureToken === token) {
                  pointer.interrupt();
                }
              } catch {
                // Preserve the original failure from the capture probe.
              }
              throw error;
            }
            const intact =
              id !== undefined
                ? startingId === id && pointer.gestureToken === token
                : probingDown && pointer.gestureToken === token;
            probingDown = false;
            if (id !== undefined && startingId === id) {
              startingId = undefined;
            }
            if (!intact || secondary) {
              (secondaryDown ??= new WeakSet()).add(event);
              if (pointer.gestureToken === token) {
                pointer.interrupt();
              }
            } else if (!eligible) {
              pointer.interrupt();
            } else if (!hit) {
              (secondaryDown ??= new WeakSet()).add(event);
              pointer.interrupt();
            } else {
              const record: DownCaptureRecord = {
                id: id!,
                token,
                hoverRevision,
                hoverSample,
                activeElement,
                multiContact: false,
                valid: true,
              };
              (downCapture ??= new WeakMap()).set(event, record);
              pendingDown = record;
            }
          }
        } else if (pointer.canEdit) {
          const hoverRevision = pointer.hoverRevision;
          const hoverSample = pointer.hoverSample;
          if (contacts.length > 0) {
            let activeElement: Element | null = null;
            let id: number | undefined;
            let eligible = false;
            let ok: boolean;
            probingDown = true;
            try {
              ok = watchFocus((previous) => {
                activeElement = previous;
                if (!probingDown || pointer.active) {
                  return false;
                }
                if (
                  (event.pointerType === 'touch' && !event.isPrimary) ||
                  event.defaultPrevented ||
                  event.button !== 0 ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey
                ) {
                  return false;
                }
                eligible = true;
                id = event.pointerId;
                return probingDown && !pointer.active;
              });
            } catch (error) {
              (secondaryDown ??= new WeakSet()).add(event);
              probingDown = false;
              throw error;
            }
            const intact = probingDown && !pointer.active;
            probingDown = false;
            if (!intact) {
              (secondaryDown ??= new WeakSet()).add(event);
            } else if (eligible && ok) {
              const record: DownCaptureRecord = {
                id: id!,
                token: 0,
                hoverRevision,
                hoverSample,
                activeElement,
                multiContact: true,
                valid: true,
              };
              (downCapture ??= new WeakMap()).set(event, record);
              pendingDown = record;
            }
          } else {
            let activeElement: Element | null = null;
            let id: number | undefined;
            let hit: boolean;
            let eligible = false;
            probingDown = true;
            try {
              const frameBefore = pointer.snapshotFrame();
              hit = watchFocusProbe(
                () => surface.getBoundingClientRect(),
                () => probingDown && !pointer.active,
                (previous, initialRect) => {
                  activeElement = previous;
                  const type = event.pointerType;
                  const primary = event.isPrimary;
                  if (
                    (type === 'touch' && !primary) ||
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey
                  ) {
                    return false;
                  }
                  const allowDrag = type === 'mouse' && primary && !event.shiftKey;
                  eligible = true;
                  id = event.pointerId;
                  if (!probingDown || pointer.active) {
                    return false;
                  }
                  startingId = id;
                  probingDown = false;
                  if (!surfacePathTargets(event) || startingId !== id || pointer.active) {
                    return false;
                  }
                  pointer.captureSource(event, initialRect, frameBefore, allowDrag);
                  return true;
                },
                false,
              );
            } catch (error) {
              (secondaryDown ??= new WeakSet()).add(event);
              probingDown = false;
              if (id !== undefined && startingId === id) {
                startingId = undefined;
              }
              throw error;
            }
            const intact =
              id !== undefined
                ? startingId === id && !pointer.active
                : probingDown && !pointer.active;
            probingDown = false;
            if (id !== undefined && startingId === id) {
              startingId = undefined;
            }
            if (!intact) {
              (secondaryDown ??= new WeakSet()).add(event);
            } else if (eligible && hit) {
              const record: DownCaptureRecord = {
                id: id!,
                token: 0,
                hoverRevision,
                hoverSample,
                activeElement,
                multiContact: false,
                valid: true,
              };
              (downCapture ??= new WeakMap()).set(event, record);
              pendingDown = record;
            }
          }
        }
        if (
          press !== null &&
          event.pointerType === 'touch' &&
          contacts[0]?.id !== event.pointerId
        ) {
          press = null;
        }
      },
      { ...options, capture: true, passive: true },
    );
  }
  return {
    get hasContacts() {
      return contacts.length > 0;
    },
    get trackingPress() {
      return press !== null;
    },
    starting(id: number) {
      return startingId === id;
    },
    detachContacts,
    reset,
    focus() {
      if (disposed || contacts.length || startingId !== undefined || probingDown) {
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
      clearActiveCutoffs();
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
