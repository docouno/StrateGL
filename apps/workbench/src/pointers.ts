// A gesture or its controls can disappear before the browser delivers
// the corresponding click. Keep only the contact IDs for the session.
export function observePointers() {
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  const active = new Set<number>();
  const consumed = new Set<number>();

  function down({ pointerId }: PointerEvent) {
    // A release need not produce a click. Retire it on the next press.
    for (const id of consumed) {
      if (id === pointerId || !active.has(id)) {
        consumed.delete(id);
      }
    }
    active.add(pointerId);
  }

  function release({ pointerId, type }: PointerEvent) {
    active.delete(pointerId);
    if (type === 'pointercancel') {
      consumed.delete(pointerId);
    }
  }

  function click(event: MouseEvent) {
    // A chord can produce multiple clicks before the last button is up.
    if (event instanceof PointerEvent && consumed.has(event.pointerId)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  window.addEventListener('pointerdown', down, options);
  window.addEventListener('pointerup', release, options);
  window.addEventListener('pointercancel', release, options);
  window.addEventListener('click', click, options);
  window.addEventListener('auxclick', click, options);
  window.addEventListener('blur', () => active.clear(), { signal: abort.signal });
  return {
    get count() {
      return active.size;
    },
    consume(event: PointerEvent) {
      event.preventDefault();
      consumed.add(event.pointerId);
    },
    dispose() {
      abort.abort();
    },
  };
}
