function matchesLayoutSize(
  cssSize: string,
  observed: number,
  offset: number,
  tolerance: number,
): boolean {
  if (observed === 0 && offset === 0) {
    return true;
  }
  return cssSize.endsWith('px') && Math.abs(Number.parseFloat(cssSize) - observed) <= tolerance;
}

function layoutTolerance(size: number, zoom: number): number {
  // CSSOM serialization and the observer's unzoomed layout use different rounding.
  return Math.max(1, size) * 5e-6 + (zoom === 1 ? 0 : 1 / (32 * Math.min(1, zoom)));
}

function ambiguousDevicePixels(cssSize: string, tolerance: number, dpr: number): boolean {
  const size = Number.parseFloat(cssSize);
  return Math.round((size - tolerance) * dpr) !== Math.round((size + tolerance) * dpr);
}

export type SurfaceSizeUse = 'draw' | 'fit' | 'pick';

/** Observe the physical CSS border box, independently of visual transforms. */
export function observeSurfaceSize(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number) => void,
): { refreshSize(this: void): void; sizeIsCurrent(this: void, use?: SurfaceSizeUse): boolean } {
  let horizontal = true;
  let awaitingObservation = false;
  const style = view.getComputedStyle(surface);
  let observedWidth = '';
  let observedHeight = '';
  let observedBoxWidth = 0;
  let observedBoxHeight = 0;
  let observedOffsetWidth = 0;
  let observedOffsetHeight = 0;
  let publishedBoxWidth = 0;
  let publishedBoxHeight = 0;
  let publishedWidth = '';
  let publishedHeight = '';
  let confirmingWidth: number | null = null;
  let confirmingHeight: number | null = null;
  let observationMatchesLayout = false;
  let observedDpr = 1;
  let observedZoom = 1;
  let needsFreshFitSize = false;
  let backingSizeAmbiguous = false;
  let offsetsMatchBacking = false;
  let measurementTask: number | null = null;
  let publishingSize = false;
  const path: Node[] = [];

  function observeBox(): void {
    awaitingObservation = true;
    boxes.unobserve(surface);
    boxes.observe(surface, { box: 'border-box' });
  }

  function matchesOffsets(): boolean {
    return (
      surface.offsetWidth === observedOffsetWidth && surface.offsetHeight === observedOffsetHeight
    );
  }

  function matchesStyleSize(): boolean {
    return style.width === observedWidth && style.height === observedHeight;
  }

  function sizeIsCurrent(use: SurfaceSizeUse = 'draw'): boolean {
    if (awaitingObservation || measurementTask !== null || signal.aborted) {
      return false;
    }
    if (
      observationMatchesLayout &&
      matchesStyleSize() &&
      (view.devicePixelRatio || 1) === observedDpr &&
      (surface.currentCSSZoom ?? 1) === observedZoom &&
      (use !== 'fit' || !needsFreshFitSize) &&
      (use !== 'draw' ||
        !backingSizeAmbiguous ||
        publishingSize ||
        (offsetsMatchBacking && matchesOffsets()))
    ) {
      return true;
    }
    observeBox();
    return false;
  }

  function publishSize(): void {
    measurementTask = null;
    if (signal.aborted || awaitingObservation) {
      return;
    }
    if (!matchesStyleSize() || !matchesOffsets()) {
      observeBox();
      return;
    }
    // Two fractional layout sizes can serialize to the same CSS value. A
    // second delivery distinguishes a lasting change from a transient entry.
    const aliasedWidth = observedWidth === publishedWidth && observedBoxWidth !== publishedBoxWidth;
    const aliasedHeight =
      observedHeight === publishedHeight && observedBoxHeight !== publishedBoxHeight;
    if (
      (aliasedWidth && observedBoxWidth !== confirmingWidth) ||
      (aliasedHeight && observedBoxHeight !== confirmingHeight)
    ) {
      confirmingWidth = aliasedWidth ? observedBoxWidth : null;
      confirmingHeight = aliasedHeight ? observedBoxHeight : null;
      observeBox();
      return;
    }
    confirmingWidth = confirmingHeight = null;
    publishedBoxWidth = observedBoxWidth;
    publishedBoxHeight = observedBoxHeight;
    publishedWidth = observedWidth;
    publishedHeight = observedHeight;
    publishingSize = true;
    try {
      resize(observedBoxWidth, observedBoxHeight);
    } finally {
      publishingSize = false;
    }
  }

  function parent(node: Node): Node | null {
    if (node instanceof view.Element && node.assignedSlot) {
      return node.assignedSlot;
    }
    return node instanceof view.ShadowRoot ? node.host : node.parentNode;
  }

  // Follow the mounted element when it moves. Observe only its own ancestor
  // chain, so updates inside unrelated subtrees do not wake the viewport.
  function syncPath(): void {
    let el: Node | null = surface;
    let index = 0;
    while (el && el === path[index]) {
      el = parent(el);
      index++;
    }
    if (!el && index === path.length) {
      return;
    }
    styles.disconnect();
    path.length = index;
    while (el) {
      path.push(el);
      el = parent(el);
    }
    for (const ancestor of path) {
      styles.observe(ancestor, {
        attributes: ancestor instanceof view.Element,
        childList: ancestor !== surface,
      });
    }
    if (!surface.isConnected) {
      // Reinsertion can happen before the browser ever reports a zero size.
      // Start a new observation so an unchanged logical size is delivered too.
      observeBox();
    }
  }

  function refreshSize(): void {
    if (signal.aborted) {
      return;
    }
    syncPath();
    horizontal = style.writingMode.startsWith('horizontal');
    const rect = surface.getBoundingClientRect();
    let sx = surface.currentCSSZoom ?? 1;
    let sy = sx;
    // The visual border box includes the browser's actual padding, borders
    // and scrollbar gutters. Undo the positive axis scales supported by input.
    for (const el of path) {
      if (!(el instanceof view.Element)) {
        continue;
      }
      const style = view.getComputedStyle(el);
      if (
        style.display === 'contents' ||
        (el !== surface && el instanceof view.HTMLElement && style.display === 'inline')
      ) {
        continue;
      }
      if (style.transform !== 'none') {
        const matrix = new view.DOMMatrixReadOnly(style.transform);
        sx *= matrix.a;
        sy *= matrix.d;
      }
      if (style.scale && style.scale !== 'none') {
        const [x, y = x] = style.scale.split(' ');
        sx *= Number(x);
        sy *= Number(y);
      }
      // A top-layer box is rendered outside its ancestors' transform chain.
      if (el.matches(':is(:modal, :popover-open, :fullscreen)')) {
        break;
      }
    }
    const width = sx > 0 ? rect.width / sx : surface.offsetWidth;
    const height = sy > 0 ? rect.height / sy : surface.offsetHeight;
    if (!awaitingObservation && (width !== observedBoxWidth || height !== observedBoxHeight)) {
      observeBox();
    }
    resize(width, height);
  }

  const boxes = new view.ResizeObserver((entries) => {
    const size = entries[0]?.borderBoxSize[0];
    if (signal.aborted || !size) {
      return;
    }
    awaitingObservation = false;
    syncPath();
    horizontal = style.writingMode.startsWith('horizontal');
    observedBoxWidth = horizontal ? size.inlineSize : size.blockSize;
    observedBoxHeight = horizontal ? size.blockSize : size.inlineSize;
    observedWidth = style.width;
    observedHeight = style.height;
    observedOffsetWidth = surface.offsetWidth;
    observedOffsetHeight = surface.offsetHeight;
    observedDpr = view.devicePixelRatio || 1;
    observedZoom = surface.currentCSSZoom ?? 1;
    const widthTolerance = layoutTolerance(observedBoxWidth, observedZoom);
    const heightTolerance = layoutTolerance(observedBoxHeight, observedZoom);
    observationMatchesLayout =
      matchesLayoutSize(observedWidth, observedBoxWidth, observedOffsetWidth, widthTolerance) &&
      matchesLayoutSize(observedHeight, observedBoxHeight, observedOffsetHeight, heightTolerance);
    needsFreshFitSize =
      Math.max(observedBoxWidth, observedBoxHeight) >= 10_000 || observedZoom !== 1;
    backingSizeAmbiguous =
      needsFreshFitSize &&
      (ambiguousDevicePixels(observedWidth, widthTolerance, observedDpr) ||
        ambiguousDevicePixels(observedHeight, heightTolerance, observedDpr));
    offsetsMatchBacking =
      observedDpr === 1 &&
      observedOffsetWidth === Math.round(observedBoxWidth) &&
      observedOffsetHeight === Math.round(observedBoxHeight);
    // Another observer may change layout during this delivery. Publish the last
    // entry after the group completes, outside the browser's observer loop.
    measurementTask ??= view.setTimeout(publishSize, 0);
  });

  // ResizeObserver compares logical sizes. A writing-mode change can swap
  // physical axes without generating a resize entry.
  function checkAxes(): void {
    if (signal.aborted) {
      return;
    }
    syncPath();
    if (!awaitingObservation && style.writingMode.startsWith('horizontal') !== horizontal) {
      observeBox();
    }
  }
  const styles = new view.MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes' || record.removedNodes.length) {
        checkAxes();
        return;
      }
    }
  });
  view.addEventListener('resize', checkAxes, { signal });
  signal.addEventListener(
    'abort',
    () => {
      boxes.disconnect();
      styles.disconnect();
      if (measurementTask !== null) {
        view.clearTimeout(measurementTask);
        measurementTask = null;
      }
    },
    { once: true },
  );
  observeBox();
  return { refreshSize, sizeIsCurrent };
}
