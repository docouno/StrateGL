const SVG_NS = 'http://www.w3.org/2000/svg';
const SENSOR_SCALE = 64;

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

function layoutAxis(measured: number, zoom: number): number {
  // SVG lengths are Float32. Recover the nearest physical layout unit before
  // removing CSS zoom. Blink and WebKit use 1/64 px and Gecko uses 1/60 px.
  const sixtyFourths = Math.round(measured * 64) / 64;
  const sixtieths = Math.round(measured * 60) / 60;
  const nearest =
    Math.abs(sixtyFourths - measured) <= Math.abs(sixtieths - measured) ? sixtyFourths : sixtieths;
  return (Math.abs(nearest - measured) <= measured * 2 ** -22 ? nearest : measured) / zoom;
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
  const reference = document.createElementNS(SVG_NS, 'svg');
  const unit = document.createElementNS(SVG_NS, 'rect');
  const size: SurfaceSize = { width: 0, height: 0 };
  let measuredWidth = 0;
  let measuredHeight = 0;
  let measuredZoom = 0;
  let measuredBasis = 0;
  let width = 0;
  let height = 0;
  let awaitingObservation = true;
  let task: number | null = null;

  // Magnifying the observer's CSS coordinates exposes fractional changes that
  // would otherwise remain in one delivery bucket. Cache the SVGLength handles
  // so a stable frame reads scalar dimensions without allocating a DOM matrix.
  sensor.style.cssText =
    'all:initial;position:absolute;inset:0;display:block;width:100%;height:100%;' +
    'visibility:hidden;pointer-events:none';
  sensor.style.zoom = String(1 / SENSOR_SCALE);
  sensor.setAttribute('width', '100%');
  sensor.setAttribute('height', '100%');
  sensor.setAttribute('aria-hidden', 'true');
  sensor.setAttribute('focusable', 'false');
  reference.style.cssText = 'all:initial;width:1px;height:1px;visibility:hidden';
  reference.setAttribute('viewBox', '0 0 1 1');
  reference.setAttribute('width', '1');
  reference.setAttribute('height', '1');
  unit.setAttribute('width', '100%');
  reference.append(unit);
  sensor.append(reference);
  surface.append(sensor);

  const localWidth = sensor.width.baseVal;
  const localHeight = sensor.height.baseVal;
  // A percentage of a unit viewport exposes the coordinate basis, including
  // engines that return SVG lengths in zoomed units.
  const basis = unit.width.baseVal;

  function readSize(): Readonly<SurfaceSize> {
    // WebKit refreshes live SVG lengths when HTML layout is resolved.
    void surface.offsetWidth;
    if (!sensor.checkVisibility()) {
      measuredWidth = measuredHeight = measuredZoom = measuredBasis = 0;
      size.width = size.height = 0;
      return size;
    }
    const x = localWidth.value;
    const y = localHeight.value;
    const unitScale = basis.value;
    const currentZoom = surface.currentCSSZoom ?? 0;
    if (
      x !== measuredWidth ||
      y !== measuredHeight ||
      currentZoom !== measuredZoom ||
      unitScale !== measuredBasis
    ) {
      measuredWidth = x;
      measuredHeight = y;
      measuredZoom = currentZoom;
      measuredBasis = unitScale;
      const zoom = currentZoom || inheritedZoom(surface, view);
      const physicalScale = zoom / (unitScale * SENSOR_SCALE);
      size.width = layoutAxis(x * physicalScale, zoom);
      size.height = layoutAxis(y * physicalScale, zoom);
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
    if (!measured.width || !measured.height) {
      // A skipped subtree can suppress observer delivery until it is visible.
      task ??= view.setTimeout(publish, 0);
    }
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
