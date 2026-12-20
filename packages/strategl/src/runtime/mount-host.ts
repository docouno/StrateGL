import { check } from '../guards.js';
import type { Surface } from '../viewport/surface-events.js';

// A pending import and a live engine compete for the same host.
export const mounted: WeakSet<object> = new WeakSet();

export function mountView(container: Surface): Window & typeof globalThis {
  const view = container?.ownerDocument?.defaultView;
  check(
    view !== null && view !== undefined && container instanceof view.HTMLElement,
    'Expected an HTML mount container',
  );
  check(!mounted.has(container), 'Container already has a mounted engine');
  return view;
}
