/** Observe the physical CSS border box, independently of visual transforms. */
export function observeSurfaceSize(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number) => void,
): () => void {
  let horizontal = true;
  const path: Element[] = [];

  function parent(el: Element): Element | null {
    if (el.assignedSlot) {
      return el.assignedSlot;
    }
    if (el.parentElement) {
      return el.parentElement;
    }
    const root = el.getRootNode();
    return root instanceof view.ShadowRoot ? root.host : null;
  }

  // Follow the mounted element when it moves. Observe only its own ancestor
  // chain, so updates inside unrelated subtrees do not wake the viewport.
  function syncPath(): void {
    let el: Element | null = surface;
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
      styles.observe(ancestor, { attributes: true, childList: ancestor !== surface });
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
    }
    resize(
      sx > 0 ? rect.width / sx : surface.offsetWidth,
      sy > 0 ? rect.height / sy : surface.offsetHeight,
    );
  }

  const boxes = new view.ResizeObserver((entries) => {
    const size = entries[0]?.borderBoxSize[0];
    if (signal.aborted || !size) {
      return;
    }
    syncPath();
    horizontal = view.getComputedStyle(surface).writingMode.startsWith('horizontal');
    resize(
      horizontal ? size.inlineSize : size.blockSize,
      horizontal ? size.blockSize : size.inlineSize,
    );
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
  refreshSize();
  view.addEventListener('resize', checkAxes, { signal });
  boxes.observe(surface, { box: 'border-box' });
  signal.addEventListener(
    'abort',
    () => {
      boxes.disconnect();
      styles.disconnect();
    },
    { once: true },
  );
  return refreshSize;
}
