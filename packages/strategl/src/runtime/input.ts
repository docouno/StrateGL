import type { InteractionController } from '../interaction/controller.js';
import type { PickResult } from '../interaction/pick.js';
import type { CameraView, ViewportCamera } from '../viewport/camera.js';
import { attachNavigation } from '../viewport/navigation.js';
import { pathHasControl } from '../viewport/surface-events.js';

interface RuntimeInputOptions {
  readonly controller: InteractionController;
  size(this: void): { readonly width: number; readonly height: number };
  scale(this: void): { readonly x: number; readonly y: number } | null;
  zoomAt(this: void, xCss: number, yCss: number, factor: number): void;
  view(): CameraView | null;
  canPick(sizeConfirmed?: boolean): boolean;
  blocked(xCss: number, yCss: number): boolean;
  resolve(xCss: number, yCss: number): PickResult;
  resolveHover(
    xCss: number,
    yCss: number,
    needsHit: (id: string | null) => boolean,
  ): PickResult | null;
}

interface Tap {
  readonly x: number;
  readonly y: number;
  readonly toggle: boolean;
}

export function attachRuntimeInput(
  surface: HTMLElement,
  camera: Pick<ViewportCamera, 'widthCss' | 'heightCss' | 'zoom' | 'panBy' | 'zoomAt'>,
  options: RuntimeInputOptions,
): { presented(changed?: boolean, sizeConfirmed?: boolean): void; reset(): void; dispose(): void } {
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
  let draining = false;
  let pointerKnown = false;
  let pointerX = 0;
  let pointerY = 0;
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

  function allowsPoint(x: number, y: number, rect: DOMRectReadOnly): boolean {
    const displayed = options.view();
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
      !options.blocked(local.x, local.y) &&
      surfaceOwnsPoint(x, y)
    );
  }

  function needsHover(id: string | null): boolean {
    return proposed !== id || (!controller.hoverControlled && controller.hoveredId !== id);
  }

  function publishHover(hit: PickResult | null): void {
    const id = hit && hit.kind !== 'background' ? hit.id : null;
    if (!needsHover(id)) {
      return;
    }
    proposed = id;
    if (hit === null) {
      controller.setHover(null, 'pointer');
    } else {
      controller.applyHoverHit(hit);
    }
  }

  function refreshHover(sizeConfirmed = false): void {
    if (disposed || !pointerKnown || !options.view()) {
      return;
    }
    if (!allowsPoint(pointerX, pointerY, surface.getBoundingClientRect())) {
      publishHover(null);
    } else if (options.canPick(sizeConfirmed)) {
      const hit = options.resolveHover(local.x, local.y, needsHover);
      if (hit) {
        publishHover(hit);
      }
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
        const { x, y, toggle } = taps.shift()!;
        if (allowsPoint(x, y, surface.getBoundingClientRect())) {
          const hit = options.resolve(local.x, local.y);
          try {
            controller.applyClickHit(hit, toggle ? 'toggle' : 'replace');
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

  const navigation = attachNavigation(surface, camera, view, {
    size: options.size,
    scale: options.scale,
    zoomAt: options.zoomAt,
    allowsPoint,
    tap(x, y, toggle) {
      taps.push({ x, y, toggle });
      drain();
    },
    hover(x, y, accepted) {
      pointerKnown = true;
      pointerX = x;
      pointerY = y;
      if (accepted) {
        refreshHover();
      } else {
        publishHover(null);
      }
    },
    clearHover() {
      pointerKnown = false;
      publishHover(null);
    },
  });

  return {
    presented(changed = true, sizeConfirmed = false) {
      if (!disposed) {
        const canReuseSize = sizeConfirmed && taps.length === 0;
        navigation.recheck();
        try {
          drain();
        } finally {
          if (changed) {
            refreshHover(canReuseSize);
          }
        }
      }
    },
    reset() {
      taps.length = 0;
      proposed = undefined;
      navigation.reset();
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        taps.length = 0;
        navigation.dispose();
      }
    },
  };
}
