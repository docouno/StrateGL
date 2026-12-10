const SVG_NS = 'http://www.w3.org/2000/svg';
const SENSOR_SCALE = 64;

interface SurfaceSize {
  width: number;
  height: number;
}

function layoutAxis(measured: number, css: string): number {
  const resolved = Number.parseFloat(css);
  // Some view matrices round one Float32 step away from an exact CSS length.
  // Preserve that length at rounding boundaries without using rounded CSSOM values.
  if (
    css.endsWith('px') &&
    Math.fround(resolved) === resolved &&
    Math.abs(measured - resolved) <= measured * 2 ** -23
  ) {
    return resolved;
  }
  return measured;
}

/** Measure the engine-owned drawing area in local CSS pixels. */
export function observeRuntimeSurface(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number) => void,
): { readSize(this: void): Readonly<SurfaceSize>; sizeIsCurrent(this: void): boolean } {
  const document = surface.ownerDocument;
  const sensor = document.createElementNS(SVG_NS, 'svg');
  const local = document.createElementNS(SVG_NS, 'g');
  const style = view.getComputedStyle(surface);
  const size: SurfaceSize = { width: 0, height: 0 };
  let measuredWidth = 0;
  let measuredHeight = 0;
  let width = 0;
  let height = 0;
  let awaitingObservation = true;
  let task: number | null = null;

  // A smaller CSS zoom lets the observer see fractional changes that would
  // otherwise leave its reported box unchanged. The SVG viewBox cancels the
  // zoom in the local coordinate matrix, without using viewport transforms.
  sensor.style.cssText =
    'all:initial;position:absolute;inset:0;display:block;width:100%;height:100%;' +
    'visibility:hidden;pointer-events:none';
  local.style.cssText = 'all:initial;visibility:hidden;pointer-events:none';
  sensor.style.zoom = String(1 / SENSOR_SCALE);
  sensor.setAttribute('viewBox', `0 0 ${SENSOR_SCALE} ${SENSOR_SCALE}`);
  sensor.setAttribute('preserveAspectRatio', 'none');
  sensor.setAttribute('aria-hidden', 'true');
  sensor.setAttribute('focusable', 'false');
  sensor.append(local);
  surface.append(sensor);

  function readSize(): Readonly<SurfaceSize> {
    if (!surface.checkVisibility()) {
      measuredWidth = measuredHeight = 0;
      size.width = size.height = 0;
      return size;
    }
    const matrix = local.getCTM();
    const x = matrix?.a ?? 0;
    const y = matrix?.d ?? 0;
    if (x !== measuredWidth || y !== measuredHeight || (x === 1 && y === 1)) {
      measuredWidth = x;
      measuredHeight = y;
      // A zero-size SVG viewport can expose an identity transform.
      if (x === 1 && y === 1) {
        size.width = Number.parseFloat(style.width);
        size.height = Number.parseFloat(style.height);
      } else {
        size.width = layoutAxis(x, style.width);
        size.height = layoutAxis(y, style.height);
      }
    }
    return size;
  }

  function publish(): void {
    task = null;
    const measured = readSize();
    width = measured.width;
    height = measured.height;
    resize(width, height);
  }

  const observer = new view.ResizeObserver(() => {
    if (signal.aborted) {
      return;
    }
    awaitingObservation = false;
    // Peers may still change layout during delivery. Read the live size once
    // the browser leaves the observer loop, before committing camera and GPU.
    task ??= view.setTimeout(publish, 0);
  });

  function observe(): void {
    awaitingObservation = true;
    observer.unobserve(sensor);
    observer.observe(sensor, { box: 'border-box' });
  }

  function sizeIsCurrent(): boolean {
    if (awaitingObservation || task !== null || signal.aborted) {
      return false;
    }
    const measured = readSize();
    if (measured.width === width && measured.height === height) {
      return true;
    }
    observe();
    return false;
  }

  signal.addEventListener(
    'abort',
    () => {
      observer.disconnect();
      if (task !== null) {
        view.clearTimeout(task);
      }
    },
    { once: true },
  );
  observe();
  return { readSize, sizeIsCurrent };
}
