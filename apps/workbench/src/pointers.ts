function questionControl({ target }: MouseEvent) {
  const control =
    target instanceof Element
      ? target.closest('.question-layer :is(button, a), .question-tools :is(button, input, label)')
      : null;
  // The label forwards the same press to its checkbox as a second click.
  return control instanceof HTMLLabelElement ? control.control : control;
}

// A gesture or its controls can disappear before the browser delivers
// the corresponding click. Never retain a detached control or its visit.
export function observePointers() {
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  const active = new Set<number>();
  const presses = new Map<number, WeakRef<Element> | null>();

  function down(event: PointerEvent) {
    const { pointerId } = event;
    // A release need not produce a click. Retire it on the next press.
    for (const id of presses.keys()) {
      if (id === pointerId || !active.has(id)) {
        presses.delete(id);
      } else {
        presses.set(id, null);
      }
    }
    const control = questionControl(event);
    if (control) {
      presses.set(pointerId, active.size ? null : new WeakRef(control));
    }
    active.add(pointerId);
  }

  function release({ pointerId, type }: PointerEvent) {
    active.delete(pointerId);
    if (type === 'pointercancel' && presses.has(pointerId)) {
      presses.set(pointerId, null);
    }
  }

  function click(event: MouseEvent) {
    // Capture can move, and a chord can generate several clicks with
    // just one pointerdown. Keyboard activation has no pointer contact.
    if (!(event instanceof PointerEvent) || event.pointerId < 0) {
      return;
    }
    const press = presses.get(event.pointerId);
    const control = questionControl(event);
    if (press === null || (control && press?.deref() !== control)) {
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
      presses.set(event.pointerId, null);
    },
    dispose() {
      abort.abort();
    },
  };
}
