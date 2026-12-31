/** Observe the physical CSS border box, independently of visual transforms. */
export function observeSurfaceSize(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number) => void,
  onPathChange?: () => void,
): { refreshSize(this: void): void } {
  let horizontal = true;
  let awaitingObservation = false;
  const style = view.getComputedStyle(surface);
  let observedWidth = '';
  let observedHeight = '';
  let observedBoxWidth = 0;
  let observedBoxHeight = 0;
  let observedOffsetWidth = 0;
  let observedOffsetHeight = 0;
  let measurementTask: number | null = null;
  const path: WeakRef<Node>[] = [];

  function observeBox(): void {
    awaitingObservation = true;
    boxes.unobserve(surface);
    boxes.observe(surface, { box: 'border-box' });
  }

  function publishSize(): void {
    measurementTask = null;
    if (signal.aborted || awaitingObservation) {
      return;
    }
    if (
      style.width === observedWidth &&
      style.height === observedHeight &&
      surface.offsetWidth === observedOffsetWidth &&
      surface.offsetHeight === observedOffsetHeight
    ) {
      resize(observedBoxWidth, observedBoxHeight);
    } else {
      observeBox();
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
    while (el && el === path[index]?.deref()) {
      el = parent(el);
      index++;
    }
    if (!el && index === path.length) {
      return;
    }
    styles.disconnect();
    path.length = index;
    while (el) {
      path.push(new WeakRef(el));
      el = parent(el);
    }
    for (const ref of path) {
      const ancestor = ref.deref();
      if (ancestor) {
        styles.observe(ancestor, {
          attributes: ancestor instanceof view.Element,
          childList: ancestor !== surface,
        });
      }
    }
    onPathChange?.();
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
    for (const ref of path) {
      const el = ref.deref();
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
    // Keep callbacks outside the observer delivery loop.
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
  return { refreshSize };
}
