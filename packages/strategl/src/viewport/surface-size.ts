function matchesObservedSize(measured: number, observed: number): boolean {
  // CSSOM rounds transform coefficients. Ignore that roundoff below a layout step.
  return Math.abs(measured - observed) <= Math.min(1 / 128, observed * 1e-5);
}

/** Observe the physical CSS border box, independently of visual transforms. */
export function observeSurfaceSize(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number, confirmed: boolean) => void,
): () => void {
  let horizontal = true;
  let observedWidth = 0;
  let observedHeight = 0;
  let awaitingObservation = false;
  const path: Node[] = [];

  function observeBox(): void {
    awaitingObservation = true;
    boxes.unobserve(surface);
    boxes.observe(surface, { box: 'border-box' });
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
    horizontal = view.getComputedStyle(surface).writingMode.startsWith('horizontal');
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
    const matches =
      matchesObservedSize(width, observedWidth) && matchesObservedSize(height, observedHeight);
    if (!matches && !awaitingObservation) {
      // The box can revert to its last reported size before the next layout.
      // Observe it again so that return is delivered after this synchronous update.
      observeBox();
    }
    resize(
      matches ? observedWidth : width,
      matches ? observedHeight : height,
      !awaitingObservation,
    );
  }

  const boxes = new view.ResizeObserver((entries) => {
    const size = entries[0]?.borderBoxSize[0];
    if (signal.aborted || !size) {
      return;
    }
    awaitingObservation = false;
    syncPath();
    horizontal = view.getComputedStyle(surface).writingMode.startsWith('horizontal');
    observedWidth = horizontal ? size.inlineSize : size.blockSize;
    observedHeight = horizontal ? size.blockSize : size.inlineSize;
    resize(observedWidth, observedHeight, !awaitingObservation);
  });

  // ResizeObserver compares logical sizes. A writing-mode change can swap
  // physical axes without generating a resize entry.
  function checkAxes(): void {
    if (signal.aborted) {
      return;
    }
    syncPath();
    if (view.getComputedStyle(surface).writingMode.startsWith('horizontal') !== horizontal) {
      refreshSize();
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
    },
    { once: true },
  );
  observeBox();
  refreshSize();
  return refreshSize;
}
