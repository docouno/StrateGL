// Resolve the browser type in the consumer's environment, including ES-only imports.
export type Surface = typeof globalThis extends { HTMLElement: { prototype: infer E } } ? E : never;

type BrowserWindow = NonNullable<Document['defaultView']>;

/** A mounted surface keeps DOM focus across installations. Share one set
 * between graph and camera navigation, even if Shift changes mid-press. */
export function createSurfaceKeys(ready: () => boolean): SurfaceKeys {
  const held = new Set<string>();
  return {
    accepts(event: KeyboardEvent): boolean {
      if (!ready()) {
        return false;
      }
      const key = event.code || event.key;
      if (event.repeat) {
        return held.has(key);
      }
      held.add(key);
      return true;
    },
    release(this: void, event: KeyboardEvent): void {
      held.delete(event.code || event.key);
    },
    reset(): void {
      held.clear();
    },
  };
}

export interface SurfaceKeys {
  accepts(event: KeyboardEvent): boolean;
  release(this: void, event: KeyboardEvent): void;
  reset(): void;
}

const controls =
  'input, textarea, select, button, :any-link, details > summary:first-of-type, audio[controls], video[controls]';

export function pathHasControl(path: EventTarget[], view: BrowserWindow): boolean {
  let origin: HTMLElement | undefined;
  for (const target of path) {
    if (target instanceof view.Element && target.matches(controls)) {
      return true;
    }
    if (target instanceof view.HTMLLabelElement && target.control) {
      return true;
    }
    if (!origin && target instanceof view.HTMLElement) {
      origin = target;
    }
  }
  // Clicks on a browser-generated summary are retargeted to the details element.
  return origin?.isContentEditable === true || origin instanceof view.HTMLDetailsElement;
}

/** Inspect the event path before trusting the host's final decision.
 * Even a control's DOM accessors may cancel the current event. */
export function acceptsSurfacePointer(event: PointerEvent, view: BrowserWindow): boolean {
  if (event.defaultPrevented) {
    return false;
  }
  return !pathHasControl(event.composedPath(), view) && !event.defaultPrevented;
}

export function acceptsSurfaceKey(
  event: KeyboardEvent,
  surface: HTMLElement,
  view: BrowserWindow,
  keys?: SurfaceKeys,
): boolean {
  if (event.defaultPrevented || event.isComposing || !surface.matches(':focus')) {
    return false;
  }
  const path = event.composedPath();
  return path[0] === surface && !pathHasControl(path, view) && (keys?.accepts(event) ?? true);
}
