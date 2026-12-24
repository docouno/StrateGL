import type { Platform } from './mount-host.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SENSOR_SCALE = 64;
const layoutVisibility = { contentVisibilityAuto: true };

interface SurfaceSize {
  width: number;
  height: number;
}

function inheritedZoom(surface: HTMLElement, view: Window & typeof globalThis): number {
  let zoom = 1;
  let element: Element | null = surface;
  while (element) {
    zoom *= Math.fround(Number.parseFloat(view.getComputedStyle(element).zoom) || 1);
    const parent: Node | null = element.assignedSlot ?? element.parentNode;
    element =
      parent instanceof view.ShadowRoot
        ? parent.host
        : parent instanceof view.Element
          ? parent
          : null;
  }
  return Math.fround(zoom);
}

function layoutAxis(measured: number, units: number): number {
  // Recover the physical layout coordinate from the Float32 SVG length.
  const measuredUnits = measured * units;
  const nearest = Math.round(measuredUnits);
  // A collapsed SVG viewport can report a tiny positive length.
  const tolerance = Math.max(1, measuredUnits) * 2 ** -22;
  return Math.abs(nearest - measuredUnits) <= tolerance ? nearest : measuredUnits;
}

/** Measure the engine-owned drawing area in local CSS pixels. */
export function observeRuntimeSurface(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number) => void,
  platform: Platform,
): {
  readSize(this: void): Readonly<SurfaceSize>;
  readInputScale(this: void): Readonly<{ x: number; y: number }> | null;
  sizeIsCurrent(this: void): boolean;
  writeBackingSize(this: void, dpr: number, out: SurfaceSize): void;
} {
  const document = surface.ownerDocument;
  const sensor = document.createElementNS(SVG_NS, 'svg');
  const reference = document.createElementNS(SVG_NS, 'svg');
  const unit = document.createElementNS(SVG_NS, 'rect');
  const size: SurfaceSize = { width: 0, height: 0 };
  const layout = { width: 0, height: 0, unitsPerCssPixel: 1 };
  const publishedLayout = { ...layout };
  const inputScale = { x: 1, y: 1 };
  let measuredWidth = 0;
  let measuredHeight = 0;
  let measuredZoom = 0;
  let units = 0;
  let width = 0;
  let height = 0;
  let hasLayout = false;
  let observedNonempty = false;
  let awaitingObservation = true;
  let task: number | null = null;

  // Magnifying the observer's CSS coordinates exposes fractional changes that
  // would otherwise remain in one delivery bucket. Cache the SVGLength handles
  // so a stable frame reads scalar dimensions without allocating a DOM matrix.
  // Keep the entire measuring subtree laid out, including the unit inside
  // the nested viewport. Page styles for decorative SVG can hide either
  // the boxes themselves or their contents while the canvas is visible.
  sensor.style.cssText =
    'all:initial;position:absolute;inset:0;width:100%;height:100%;visibility:hidden;' +
    'pointer-events:none;display:block!important;content-visibility:visible!important';
  sensor.style.zoom = String(1 / SENSOR_SCALE);
  sensor.setAttribute('width', '100%');
  sensor.setAttribute('height', '100%');
  sensor.setAttribute('aria-hidden', 'true');
  sensor.setAttribute('focusable', 'false');
  reference.style.cssText =
    'all:initial;width:1px;height:1px;visibility:hidden;' +
    'display:inline!important;content-visibility:visible!important';
  reference.setAttribute('viewBox', '0 0 1 1');
  reference.setAttribute('width', '1');
  reference.setAttribute('height', '1');
  unit.style.setProperty('display', 'inline', 'important');
  unit.setAttribute('width', '100%');
  // The final visibility check must observe any layout changes made by
  // the surface and sensor hooks without calling another instance hook.
  const unitHasLayout = platform.checkVisibility.bind(unit, layoutVisibility);
  const resolveLayout = platform.offsetWidth.bind(surface);
  const zoomOfSurface = platform.readZoom?.bind(surface);
  const localWidth = platform.readLength.bind(sensor.width.baseVal);
  const localHeight = platform.readLength.bind(sensor.height.baseVal);
  // A percentage of a unit viewport exposes the coordinate basis, including
  // engines that return SVG lengths in zoomed units.
  const basis = platform.readLength.bind(unit.width.baseVal);
  reference.append(unit);
  sensor.append(reference);
  surface.append(sensor);

  function readSize(): Readonly<SurfaceSize> {
    if (signal.aborted) {
      return size;
    }
    const visible =
      sensor.checkVisibility(layoutVisibility) && surface.checkVisibility(layoutVisibility);
    const attached = sensor.isConnected && !signal.aborted;
    // WebKit refreshes live SVG lengths on HTML layout. Resolve it after
    // the visibility queries, which can change either dimension.
    resolveLayout();
    // A skipped subtree can retain its last lengths. Conversely Chromium
    // can report a revealed subtree as skipped until layout is resolved.
    hasLayout =
      attached &&
      unitHasLayout() &&
      (visible || platform.checkVisibility.call(surface, layoutVisibility));
    if (!hasLayout) {
      measuredWidth = measuredHeight = measuredZoom = 0;
      size.width = size.height = 0;
      layout.width = layout.height = 0;
      return size;
    }
    const currentZoom = zoomOfSurface?.() ?? 0;
    if (!units) {
      // Gecko resolves SVG percentage lengths in physical coordinates. Blink
      // and WebKit return zoomed local coordinates. Disambiguate coincident
      // bases by changing only the unit reference's zoom.
      if (currentZoom === SENSOR_SCALE && basis() === 1) {
        reference.style.zoom = '0.5';
        resolveLayout();
      }
      units = basis() === 1 ? 64 : 60;
    }
    const x = localWidth();
    const y = localHeight();
    if (x !== measuredWidth || y !== measuredHeight || currentZoom !== measuredZoom) {
      measuredWidth = x;
      measuredHeight = y;
      measuredZoom = currentZoom;
      const zoom = currentZoom || inheritedZoom(surface, view);
      const physicalScale = units === 60 ? 1 : zoom / SENSOR_SCALE;
      layout.width = layoutAxis(x * physicalScale, units);
      layout.height = layoutAxis(y * physicalScale, units);
      layout.unitsPerCssPixel = units * zoom;
      size.width = layout.width / layout.unitsPerCssPixel;
      size.height = layout.height / layout.unitsPerCssPixel;
    }
    return size;
  }

  function readInputScale(): Readonly<{ x: number; y: number }> | null {
    const matrix = sensor.getScreenCTM();
    if (!matrix || !(matrix.a > 0) || !(matrix.d > 0)) {
      return null;
    }
    const multiplier = units === 60 ? (zoomOfSurface?.() ?? 1) : SENSOR_SCALE;
    inputScale.x = 1 / (matrix.a * multiplier);
    inputScale.y = 1 / (matrix.d * multiplier);
    return inputScale;
  }

  function publish(): void {
    task = null;
    if (signal.aborted || (awaitingObservation && sensor.checkVisibility(layoutVisibility))) {
      return;
    }
    const measured = readSize();
    if (!signal.aborted && !hasLayout && !awaitingObservation && observedNonempty) {
      // The last delivery was visible. A reveal at that same size must be
      // observable again even if the browser skipped the intervening layout.
      observe();
    }
    if (signal.aborted) {
      return;
    }
    Object.assign(publishedLayout, layout);
    width = measured.width;
    height = measured.height;
    resize(width, height);
  }

  const observer = new view.ResizeObserver(([entry]) => {
    if (signal.aborted) {
      return;
    }
    const box = entry?.borderBoxSize[0];
    observedNonempty = box !== undefined && box.inlineSize > 0 && box.blockSize > 0;
    awaitingObservation = false;
    // Peers may still change layout during delivery. Read the live size once
    // the browser leaves the observer loop, before committing camera and GPU.
    task ??= view.setTimeout(publish, 0);
  });

  function observe(): void {
    awaitingObservation = true;
    observer.unobserve(sensor);
    if (signal.aborted) {
      return;
    }
    observer.observe(sensor, { box: 'border-box' });
    if (signal.aborted) {
      observer.disconnect();
    }
  }

  function sizeIsCurrent(): boolean {
    if (task !== null || signal.aborted) {
      return false;
    }
    if (awaitingObservation) {
      task = view.setTimeout(publish, 0);
      return false;
    }
    const measured = readSize();
    // A nested measurement can already have requested a new observation.
    if (signal.aborted || task !== null || awaitingObservation) {
      return false;
    }
    if (measured.width === width && measured.height === height) {
      return true;
    }
    observe();
    // A later RAF can hide the surface before the rearmed observer delivers.
    // The task publishes zero for skipped layout and otherwise waits for RO.
    if (!signal.aborted) {
      task = view.setTimeout(publish, 0);
    }
    return false;
  }

  function writeBackingSize(dpr: number, out: SurfaceSize): void {
    const { width, height, unitsPerCssPixel } = publishedLayout;
    out.width = Math.max(1, Math.round((width * dpr) / unitsPerCssPixel));
    out.height = Math.max(1, Math.round((height * dpr) / unitsPerCssPixel));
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
  return { readSize, readInputScale, sizeIsCurrent, writeBackingSize };
}
