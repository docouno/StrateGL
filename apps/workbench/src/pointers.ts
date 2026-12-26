function questionControl({ target }: MouseEvent) {
  const control =
    target instanceof Element
      ? target.closest(
          '.question-layer :is(button, a), .question-tools :is(button, input, label, select)',
        )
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
  const selectContacts = new Set<number>();
  const presses = new Map<number, WeakRef<Element> | null>();

  function invalidate(pointerId: number) {
    active.delete(pointerId);
    selectContacts.delete(pointerId);
    if (presses.has(pointerId)) {
      presses.set(pointerId, null);
    }
  }

  function down(event: PointerEvent) {
    const { pointerId } = event;
    // A native <select>, context menu or off-window release can skip pointerup.
    // Clear any stale contact for this pointer (or any prior modal <select> contact
    // when a new primary contact starts) before checking for a second one.
    active.delete(pointerId);
    selectContacts.delete(pointerId);
    if (event.isPrimary) {
      clearSelectContacts();
    }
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
    if (event.target instanceof Element && event.target.closest('select')) {
      selectContacts.add(pointerId);
    }
    active.add(pointerId);
  }

  function move(event: PointerEvent) {
    if (event.pointerType !== 'touch' && event.buttons === 0 && active.has(event.pointerId)) {
      invalidate(event.pointerId);
    }
  }

  function release({ pointerId, type }: PointerEvent) {
    selectContacts.delete(pointerId);
    if (type === 'pointercancel') {
      invalidate(pointerId);
    } else {
      active.delete(pointerId);
    }
  }

  function clearSelectContacts() {
    if (!selectContacts.size) {
      return;
    }
    for (const id of selectContacts) {
      active.delete(id);
      if (presses.has(id)) {
        presses.set(id, null);
      }
    }
    selectContacts.clear();
  }

  function clearOnBlur() {
    for (const id of active) {
      if (presses.has(id)) {
        presses.set(id, null);
      }
    }
    active.clear();
    selectContacts.clear();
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
  window.addEventListener('pointermove', move, { ...options, passive: true });
  window.addEventListener('pointerup', release, options);
  window.addEventListener('pointercancel', release, options);
  window.addEventListener('change', clearSelectContacts, options);
  window.addEventListener('blur', clearSelectContacts, options);
  window.addEventListener('keydown', clearSelectContacts, options);
  window.addEventListener('contextmenu', clearOnBlur, options);
  window.addEventListener('click', click, options);
  window.addEventListener('auxclick', click, options);
  window.addEventListener('blur', clearOnBlur, { signal: abort.signal });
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

export type PointerObserver = ReturnType<typeof observePointers>;
