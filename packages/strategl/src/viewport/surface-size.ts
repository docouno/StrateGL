/** Observe the physical CSS border box, independently of visual transforms. */
export function observeSurfaceSize(
  surface: HTMLElement,
  view: Window & typeof globalThis,
  signal: AbortSignal,
  resize: (width: number, height: number) => void,
): () => void {
  let horizontal = true;

  function refreshSize(): void {
    if (signal.aborted) {
      return;
    }
    if (!surface.getClientRects().length) {
      resize(0, 0);
      return;
    }
    const style = view.getComputedStyle(surface);
    horizontal = style.writingMode.startsWith('horizontal');
    const extra = style.boxSizing !== 'border-box';
    const px = (value: string) => Number.parseFloat(value) || 0;
    const w =
      px(style.width) +
      (extra
        ? px(style.paddingLeft) +
          px(style.paddingRight) +
          px(style.borderLeftWidth) +
          px(style.borderRightWidth)
        : 0);
    const h =
      px(style.height) +
      (extra
        ? px(style.paddingTop) +
          px(style.paddingBottom) +
          px(style.borderTopWidth) +
          px(style.borderBottomWidth)
        : 0);
    // Resolved content sizes can exclude scrollbar gutters. The untransformed
    // offset sizes include them but round to integer pixels. Keep the fraction.
    resize(surface.offsetWidth + (w - Math.round(w)), surface.offsetHeight + (h - Math.round(h)));
  }

  const boxes = new view.ResizeObserver((entries) => {
    const size = entries[0]?.borderBoxSize[0];
    if (signal.aborted || !size) {
      return;
    }
    horizontal = view.getComputedStyle(surface).writingMode.startsWith('horizontal');
    resize(
      horizontal ? size.inlineSize : size.blockSize,
      horizontal ? size.blockSize : size.inlineSize,
    );
  });

  // ResizeObserver compares logical sizes. A writing-mode change can swap
  // physical axes without generating a resize entry.
  function checkAxes(): void {
    if (
      !signal.aborted &&
      view.getComputedStyle(surface).writingMode.startsWith('horizontal') !== horizontal
    ) {
      refreshSize();
    }
  }
  const styles = new view.MutationObserver(checkAxes);
  refreshSize();
  for (let el: Element | null = surface; el;) {
    styles.observe(el, { attributes: true });
    const root = el.getRootNode();
    el =
      el.assignedSlot ?? el.parentElement ?? (root instanceof view.ShadowRoot ? root.host : null);
  }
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
