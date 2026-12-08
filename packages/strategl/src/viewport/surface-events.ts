// Resolve the browser type in the consumer's environment, including ES-only imports.
export type Surface = typeof globalThis extends { HTMLElement: { prototype: infer E } } ? E : never;

type BrowserWindow = NonNullable<Document['defaultView']>;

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

export function acceptsSurfaceKey(
  event: KeyboardEvent,
  surface: HTMLElement,
  view: BrowserWindow,
): boolean {
  if (event.defaultPrevented || event.isComposing || !surface.matches(':focus')) {
    return false;
  }
  const path = event.composedPath();
  return path[0] === surface && !pathHasControl(path, view);
}
