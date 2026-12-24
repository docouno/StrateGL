import { check } from '../guards.js';
import type { PendingSurface } from '../render/webgl-surface.js';
import type { Surface } from '../viewport/surface-events.js';

// A pending import and a live engine compete for the same host.
export const mounted: WeakMap<object, object> = new WeakMap();

export interface Platform {
  readonly checkVisibility: Element['checkVisibility'];
  readonly offsetWidth: (this: HTMLElement) => number;
  readonly readZoom: ((this: Element) => number) | undefined;
  readonly readLength: (this: SVGLength) => number;
  readonly isContextLost: WebGL2RenderingContext['isContextLost'] | undefined;
}

// Mount can yield before the drawing area or device exists. Take the
// final layout and device queries from the host realm at entry, before
// temporary instrumentation can interleave them or outlive startup.
export function capturePlatform(view: Window & typeof globalThis): Platform {
  function numericGetter<T extends object>(prototype: T, key: keyof T) {
    const descriptor: { get?: (this: T) => number } | undefined = Object.getOwnPropertyDescriptor(
      prototype,
      key,
    );
    return descriptor?.get;
  }
  const element = view.Element.prototype;
  const gl = view.WebGL2RenderingContext?.prototype;
  return {
    checkVisibility: Reflect.get(element, 'checkVisibility'),
    offsetWidth: numericGetter(view.HTMLElement.prototype, 'offsetWidth')!,
    readZoom: numericGetter(element, 'currentCSSZoom'),
    readLength: numericGetter(view.SVGLength.prototype, 'value')!,
    isContextLost: gl && Reflect.get(gl, 'isContextLost'),
  };
}

export interface MountRequest {
  readonly platform: Platform;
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
