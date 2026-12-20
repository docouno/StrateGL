import { check } from '../guards.js';
import type { PendingSurface } from '../render/webgl-surface.js';
import type { Surface } from '../viewport/surface-events.js';

// A pending import and a live engine compete for the same host.
export const mounted: WeakMap<object, object> = new WeakMap();

export interface MountRequest {
  surface?: PendingSurface;
  validate(): void;
}

export function mountView(container: Surface, request?: MountRequest): Window & typeof globalThis {
  const view = container?.ownerDocument?.defaultView;
  check(
    view !== null && view !== undefined && container instanceof view.HTMLElement,
    'Expected an HTML mount container',
  );
  check(mounted.get(container) === request, 'Container already has a mounted engine');
  return view;
}
