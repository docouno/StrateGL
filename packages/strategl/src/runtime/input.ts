import { InteractionSuperseded, type InteractionController } from '../interaction/controller.js';
import type { PickResult } from '../interaction/pick.js';
import { getControllerTargetIndex, isResident } from '../interaction/target-index.js';
import type { CameraView, ViewportCamera } from '../viewport/camera.js';
import { attachNavigation } from '../viewport/navigation.js';
import { pathHasControl } from '../viewport/surface-events.js';
import type { AssemblyDetail } from '../world/types.js';

interface RuntimeInputOptions {
  readonly controller: InteractionController;
  size(this: void): { readonly width: number; readonly height: number };
  scale(this: void): { readonly x: number; readonly y: number } | null;
  zoomAt(this: void, xCss: number, yCss: number, factor: number): void;
  view(): CameraView | null;
  canResolve(): boolean;
  canPick(): boolean;
  blocked(xCss: number, yCss: number, candidate: boolean): boolean;
  resolve(xCss: number, yCss: number, needsHit?: (id: string | null) => boolean): PickResult | null;
  resolvePress(
    xCss: number,
    yCss: number,
    needsHit: (id: string | null) => boolean,
  ): PickResult | null;
  resolveCandidate(
    xCss: number,
    yCss: number,
    detail: AssemblyDetail,
    needsHit?: (id: string | null) => boolean,
  ): PickResult | null;
}

interface Press {
  readonly x: number;
  readonly y: number;
  readonly generation: number;
  readonly kind: PickResult['kind'];
  readonly changed: (id: string | null) => boolean;
}

interface Tap {
  readonly press: Press;
  readonly x: number;
  readonly y: number;
  readonly toggle: boolean;
}

type Hover = PickResult | null | undefined;

interface RuntimeInput {
  readonly trackingPress: boolean;
  readonly hoverPending: boolean;
  recordHover(id: string | null | undefined): void;
  prepareHover(candidate: CameraView, detail: AssemblyDetail, visibilityChanged: boolean): Hover;
  commit(): void;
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
): RuntimeInput {
  const hostWindow = surface.ownerDocument.defaultView;
  if (!hostWindow) {
    throw new Error('Viewport requires a document with a window');
  }
  const view = hostWindow;
  const { controller } = options;
  const taps: Tap[] = [];
  const local = { x: 0, y: 0 };
  const elements: EventTarget[] = [];
  let disposed = false;
  let generation = 0;
  let draining = false;
  let pointerKnown = false;
  let pointerX = 0;
  let pointerY = 0;
  let hoverDeferred = false;
  let proposed: string | null | undefined;

  function surfaceOwnsPoint(x: number, y: number): boolean {
    // Pointer capture hides the real event target. This also handles a DOM
    // control that appeared under a stationary pointer between frames.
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
    let withinSurface = false;
    elements.length = 0;
    let ancestor: Node | null = node;
    while (ancestor) {
      elements.push(ancestor);
      withinSurface ||= ancestor === surface;
      if (ancestor instanceof view.Element && ancestor.assignedSlot) {
        ancestor = ancestor.assignedSlot;
      } else {
        ancestor = ancestor instanceof view.ShadowRoot ? ancestor.host : ancestor.parentNode;
      }
    }
    const accepted = withinSurface && !pathHasControl(elements, view);
    elements.length = 0;
    return accepted;
  }

  function allowsPoint(
    x: number,
    y: number,
    rect: DOMRectReadOnly,
    candidate?: CameraView,
  ): boolean {
    const displayed = candidate ?? options.view();
    if (!displayed || rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    const { widthCss, heightCss } = displayed;
    local.x = ((x - rect.left) * widthCss) / rect.width;
    local.y = ((y - rect.top) * heightCss) / rect.height;
    return (
      local.x >= 0 &&
      local.y >= 0 &&
      local.x < widthCss &&
      local.y < heightCss &&
      !options.blocked(local.x, local.y, candidate !== undefined) &&
      surfaceOwnsPoint(x, y)
    );
  }

  function needsHover(id: string | null): boolean {
    return proposed !== id || (!controller.hoverControlled && controller.hoveredId !== id);
  }

  function applyHit(hit: PickResult, click?: 'toggle' | 'replace'): void {
    const owner = generation;
    try {
      if (click) {
        controller.applyClickHit(hit, click);
      } else {
        controller.applyHoverHit(hit);
      }
    } catch (error) {
      // Only the native command for this particular pick can be abandoned.
      if (
        owner === generation ||
        !(error instanceof InteractionSuperseded && error.cause === hit)
      ) {
        throw error;
      }
    }
  }

  function publishHover(hit: PickResult | null): void {
    const id = targetId(hit);
    if (!needsHover(id)) {
      return;
    }
    if (hit === null) {
      controller.setHover(null, 'pointer');
    } else {
      applyHit(hit);
    }
  }

  function refreshHover(): void {
    if (disposed || !pointerKnown || !options.view()) {
      return;
    }
    hoverDeferred = false;
    if (!allowsPoint(pointerX, pointerY, surface.getBoundingClientRect())) {
      publishHover(null);
    } else if (options.canPick()) {
      const owner = generation;
      const hit = options.resolve(local.x, local.y, needsHover);
      if (owner === generation && hit) {
        publishHover(hit);
      }
    } else {
      // The surface can return to its original size before the next frame.
      // Keep the last proposal so a stable controlled hit stays silent.
      hoverDeferred = true;
    }
  }

  function deferHover(known: boolean, x = 0, y = 0): void {
    // A new graph starts without a pointer. Explicit scenes retain the
    // pointer across replacements, including a move or exit before draw.
    const index = getControllerTargetIndex(controller);
    if (index?.view === null && !isResident(index.snapshot)) {
      return;
    }
    pointerKnown = known;
    pointerX = x;
    pointerY = y;
    hoverDeferred = true;
  }

  function startTap(x: number, y: number): Press | null | undefined {
    if (!options.canResolve() || getControllerTargetIndex(controller)?.view?.unsupported) {
      return null;
    }
    // Reading a scene record during a pick can synchronously replace the scene.
    const owner = generation;
    const hit = options.resolve(local.x, local.y)!;
    if (owner !== generation) {
      return undefined;
    }
    const id = targetId(hit);
    // IDs are unique across kinds in one scene. Reuse this predicate to skip
    // materializing hits while the same target stays under a held pointer.
    return { generation, x, y, kind: hit.kind, changed: (next) => next !== id };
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
      return (
        allowsPoint(clientX, clientY, rect) &&
        options.resolvePress(local.x, local.y, press.changed) === null &&
        press.generation === generation
      );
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
        // Remove the release before invoking a callback with reentrant input.
        const { press, x, y, toggle } = taps.shift()!;
        if (press.generation === generation && allowsPoint(x, y, surface.getBoundingClientRect())) {
          const hit = options.resolve(local.x, local.y)!;
          if (
            press.generation !== generation ||
            hit.kind !== press.kind ||
            press.changed(targetId(hit))
          ) {
            continue;
          }
          try {
            applyHit(hit, toggle ? 'toggle' : 'replace');
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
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

  const navigation = attachNavigation<Press>(surface, camera, view, {
    canNavigate: () => options.view() !== null,
    size: options.size,
    scale: options.scale,
    zoomAt: options.zoomAt,
    allowsPoint,
    startTap,
    checkTap,
    tap(press, x, y, toggle) {
      taps.push({ press, x, y, toggle });
      drain();
    },
    hover(x, y, accepted) {
      if (!options.view()) {
        deferHover(accepted, x, y);
        return;
      }
      pointerKnown = true;
      pointerX = x;
      pointerY = y;
      if (accepted) {
        refreshHover();
      } else {
        hoverDeferred = false;
        publishHover(null);
      }
    },
    clearHover() {
      if (!options.view()) {
        deferHover(false);
        return;
      }
      pointerKnown = false;
      hoverDeferred = false;
      publishHover(null);
    },
  });

  return {
    get trackingPress() {
      return navigation.trackingPress;
    },
    get hoverPending() {
      return hoverDeferred || (pointerKnown && proposed === undefined);
    },
    recordHover(id) {
      // Frames, native events and callbacks share the last proposal.
      // Undefined requests a fresh hit on the next pointer check.
      proposed = id;
    },
    prepareHover(candidate, detail, visibilityChanged) {
      if (!pointerKnown) {
        return hoverDeferred ? null : undefined;
      }
      if (!allowsPoint(pointerX, pointerY, surface.getBoundingClientRect(), candidate)) {
        return visibilityChanged || needsHover(null) ? null : undefined;
      }
      // Recheck the pointer when the controlled target becomes hidden or returns,
      // even if the host declined the last proposal at this point.
      const needsHit = visibilityChanged ? undefined : needsHover;
      const owner = generation;
      const hit = options.resolveCandidate(local.x, local.y, detail, needsHit);
      return owner === generation && hit ? hit : undefined;
    },
    commit(): void {
      hoverDeferred = false;
      navigation.recheck();
      if (taps.length) {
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
      }
    },
    flush(refresh = false): void {
      try {
        drain();
      } finally {
        if (refresh) {
          refreshHover();
        }
      }
    },
    reset(clearPointer = false) {
      generation++;
      if (clearPointer) {
        pointerKnown = false;
        hoverDeferred = false;
      }
      taps.length = 0;
      proposed = undefined;
      navigation.reset();
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        generation++;
        taps.length = 0;
        navigation.dispose();
      }
    },
  };
}
