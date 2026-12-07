import type { ViewportCamera } from './camera.js';

// Resolve the host type in the consumer's environment, including ES-only projects.
type Surface = typeof globalThis extends { HTMLElement: { prototype: infer E } } ? E : never;

interface Contact {
  id: number;
  x: number;
  y: number;
  valid: boolean;
}

interface Pinch {
  distance: number;
  zoom: number;
  appliedZoom: number;
  sx: number;
  sy: number;
}

const controls =
  'input, textarea, select, button, a[href], [contenteditable]:not([contenteditable="false"])';

export function attachViewportNavigation(
  surface: Surface,
  camera: ViewportCamera,
): { dispose(): void } {
  const view = surface.ownerDocument.defaultView;
  if (!view) {
    throw new Error('Viewport requires a document with a window');
  }
  let disposed = false;
  const contacts: Contact[] = [];
  let pinch: Pinch | null = null;
  const media = view.matchMedia('(prefers-reduced-motion: reduce)');
  const abort = new view.AbortController();
  const options = { signal: abort.signal };

  function resizeInitial(): void {
    if (!surface.getClientRects().length) {
      camera.resize(0, 0);
      return;
    }
    const style = view!.getComputedStyle(surface);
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
    camera.resize(
      surface.offsetWidth + (w - Math.round(w)),
      surface.offsetHeight + (h - Math.round(h)),
    );
  }

  function updateMotion(): void {
    if (!disposed) {
      camera.setReducedMotion(media.matches);
    }
  }

  function resetBaselines(): void {
    pinch = null;
    for (const contact of contacts) {
      contact.valid = false;
    }
  }

  function usable(rect: DOMRect): boolean {
    if (rect.width > 0 && rect.height > 0 && camera.widthCss > 0 && camera.heightCss > 0) {
      return true;
    }
    resetBaselines();
    return false;
  }

  function isControl(event: Event): boolean {
    for (const target of event.composedPath()) {
      if (target instanceof view!.Element && target.matches(controls)) {
        return true;
      }
    }
    return false;
  }

  function contactIndex(id: number): number {
    for (let i = 0; i < contacts.length; i++) {
      if (contacts[i]!.id === id) {
        return i;
      }
    }
    return -1;
  }

  function down(event: PointerEvent): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      isControl(event)
    ) {
      return;
    }
    if (contactIndex(event.pointerId) >= 0 || !usable(surface.getBoundingClientRect())) {
      return;
    }
    surface.setPointerCapture(event.pointerId);
    contacts.push({ id: event.pointerId, x: event.clientX, y: event.clientY, valid: true });
    // Focus handlers may synchronously redirect focus or dispose the adapter.
    surface.focus({ preventScroll: true });
    if (contacts.length === 1) {
      camera.panBy(0, 0);
    }
  }

  function move(event: PointerEvent): void {
    const index = contactIndex(event.pointerId);
    if (index < 0) {
      return;
    }
    const c = contacts[index]!;
    const rect = surface.getBoundingClientRect();
    const valid = usable(rect);
    const oldX = c.x,
      oldY = c.y,
      hadBase = c.valid;
    c.x = event.clientX;
    c.y = event.clientY;
    c.valid = valid;
    if (!valid || !hadBase || index > 1 || event.defaultPrevented) {
      return;
    }
    const sx = camera.widthCss / rect.width,
      sy = camera.heightCss / rect.height;
    const dx = (c.x - oldX) * sx,
      dy = (c.y - oldY) * sy;
    if (dx === 0 && dy === 0) {
      return;
    }
    if (contacts.length === 1) {
      camera.panBy(dx, dy);
      return;
    }
    const other = contacts[1 - index]!;
    if (!other.valid) {
      return;
    }
    const after = Math.hypot((c.x - other.x) * sx, (c.y - other.y) * sy);
    if (!pinch || pinch.sx !== sx || pinch.sy !== sy || pinch.appliedZoom !== camera.zoom) {
      const before = Math.hypot((oldX - other.x) * sx, (oldY - other.y) * sy);
      pinch = { distance: before || after, zoom: camera.zoom, appliedZoom: camera.zoom, sx, sy };
    }
    const midX = ((oldX - rect.left + (other.x - rect.left)) * sx) / 2;
    const midY = ((oldY - rect.top + (other.y - rect.top)) * sy) / 2;
    // Pointer moves for the two contacts arrive separately. An intermediate
    // clamp or coincidence must not change the pair's reference scale.
    if (after > 0 && pinch.distance > 0) {
      const active = pinch;
      camera.zoomAt(midX, midY, (pinch.zoom / camera.zoom) * (after / pinch.distance));
      if (pinch !== active) {
        return;
      }
      pinch.appliedZoom = camera.zoom;
    }
    camera.panBy(dx / 2, dy / 2);
  }

  function release(id: number): void {
    if (surface.hasPointerCapture(id)) {
      surface.releasePointerCapture(id);
    }
  }

  function end(event: PointerEvent): void {
    const index = contactIndex(event.pointerId);
    if (index < 0) {
      return;
    }
    contacts.splice(index, 1);
    if (index < 2) {
      pinch = null;
    }
    release(event.pointerId);
  }

  function clearContacts(): void {
    pinch = null;
    while (contacts.length) {
      release(contacts.pop()!.id);
    }
  }

  function wheel(event: WheelEvent): void {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey ||
      isControl(event)
    ) {
      return;
    }
    const rect = surface.getBoundingClientRect();
    if (!usable(rect)) {
      return;
    }
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? camera.heightCss : 1;
    if (!Number.isFinite(event.deltaY) || event.deltaY === 0) {
      return;
    }
    const exponent = Math.max(-700, Math.min(700, -event.deltaY * unit * 0.002));
    camera.zoomAt(
      ((event.clientX - rect.left) * camera.widthCss) / rect.width,
      ((event.clientY - rect.top) * camera.heightCss) / rect.height,
      Math.exp(exponent),
    );
    event.preventDefault();
  }

  function key(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.composedPath()[0] !== surface ||
      !surface.matches(':focus') ||
      isControl(event) ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.shiftKey && event.key !== '+')
    ) {
      return;
    }
    switch (event.key) {
      case 'ArrowRight':
        camera.panBy(-48, 0);
        break;
      case 'ArrowLeft':
        camera.panBy(48, 0);
        break;
      case 'ArrowUp':
        camera.panBy(0, 48);
        break;
      case 'ArrowDown':
        camera.panBy(0, -48);
        break;
      case '+':
      case '=':
        camera.zoomAt(camera.widthCss / 2, camera.heightCss / 2, 1.25);
        break;
      case '-':
        camera.zoomAt(camera.widthCss / 2, camera.heightCss / 2, 1 / 1.25);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  const observer = new view.ResizeObserver((entries) => {
    const size = entries[0]?.borderBoxSize[0];
    if (disposed || !size) {
      return;
    }
    const horizontal = view.getComputedStyle(surface).writingMode.startsWith('horizontal');
    const w = horizontal ? size.inlineSize : size.blockSize;
    const h = horizontal ? size.blockSize : size.inlineSize;
    if (!w || !h) {
      resetBaselines();
    }
    camera.resize(w, h);
  });

  resizeInitial();
  updateMotion();
  observer.observe(surface, { box: 'border-box' });
  media.addEventListener('change', updateMotion, options);
  surface.addEventListener('pointerdown', down, options);
  surface.addEventListener('pointermove', move, options);
  surface.addEventListener('pointerup', end, options);
  surface.addEventListener('pointercancel', end, options);
  surface.addEventListener('lostpointercapture', end, options);
  surface.addEventListener('wheel', wheel, { ...options, passive: false });
  surface.addEventListener('keydown', key, options);
  surface.addEventListener('blur', clearContacts, options);
  view.addEventListener('blur', clearContacts, options);
  return {
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      observer.disconnect();
      abort.abort();
      clearContacts();
    },
  };
}
