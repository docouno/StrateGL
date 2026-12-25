import {
  createViewportCamera,
  type CameraView,
  type FocusChangeEvent,
  type ScreenPoint,
} from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { within } from './anchors.js';
import { samePose, type Presentation } from './presentation.js';

interface Destination {
  id: string;
  destination: CameraView;
}

interface Attempt {
  initiator: Element | null;
  waiting?: { from: string | null; movedTo?: string | null };
  goal?: Destination;
  item?: HTMLElement;
}

export function targetFocus(
  session: WorkbenchSession,
  visit: QuestionVisit,
  view: Presentation,
  revealMap: (point?: ScreenPoint) => void,
  notify: (text: string) => void,
  onPresentedFocus: () => void,
) {
  const { engine, surface } = session;
  const { interaction } = engine;
  let pending: Attempt | null = null;
  let flying = false;
  let shown: Destination | null = null;

  function cancel(announce = true) {
    const hadItem = pending?.item !== undefined;
    const interrupted = pending !== null;
    pending = null;
    if (announce && hadItem) {
      onPresentedFocus();
    }
    if (announce && interrupted) {
      notify('Focus cancelled.');
    }
    return interrupted;
  }

  function fail(attempt: Attempt) {
    if (pending === attempt) {
      const hadItem = attempt.item !== undefined;
      pending = shown = null;
      if (hadItem) {
        onPresentedFocus();
      }
      notify(attempt.goal ? 'Cannot focus ' + attempt.goal.id + ' here.' : 'Target unavailable.');
    }
  }

  function waitingHere({ initiator, waiting }: Attempt) {
    return (
      document.activeElement === initiator &&
      waiting !== undefined &&
      waiting.movedTo === undefined &&
      engine.interaction.focusedId === waiting.from
    );
  }

  function visible() {
    const rect = surface.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      surface.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    );
  }

  function activeItem() {
    const activeId = surface.getAttribute('aria-activedescendant');
    const item = activeId ? document.getElementById(activeId) : null;
    return item !== null && surface.contains(item) ? item : null;
  }

  function advance(attempt: Attempt) {
    if (pending !== attempt || !attempt.goal) {
      return;
    }
    const frame = view.read();
    if (!frame) {
      return fail(attempt);
    }
    const stats = engine.getStats();
    if (!stats.idle || stats.detailTransition) {
      return;
    }
    const { id, destination } = attempt.goal;
    const { initiator } = attempt;
    const point = visit.anchors.exact(frame, id);
    if (
      !point ||
      !visible() ||
      !samePose(frame.view, destination) ||
      !within(view.area(frame), point)
    ) {
      return fail(attempt);
    }
    if (view.read() !== frame || pending !== attempt) {
      return fail(attempt);
    }
    const current = () =>
      view.read() === frame &&
      view.unchanged(frame) &&
      within(view.area(frame), point) &&
      (!attempt.item || (view.exposed(frame, point) && activeItem() === attempt.item)) &&
      pending === attempt &&
      engine.interaction.focusedId === id;

    if (!attempt.item) {
      // Until this attempt starts the transfer, even a move to the map
      // belongs to a later action.
      if (!waitingHere(attempt)) {
        return cancel();
      }
      // Reject obstructions that closing the drawer cannot remove before
      // mutating map focus or blurring the initiating control.
      if (!view.exposed(frame, point, true)) {
        return fail(attempt);
      }
      const previousFocus = attempt.waiting!.from;
      delete attempt.waiting;
      try {
        engine.interaction.setFocus(id);
        const item = activeItem();
        if (!item || !current() || document.activeElement !== initiator) {
          return fail(attempt);
        }
        attempt.item = item;
        revealMap(view.client(frame, point));
        // If a collapsed drawer or chrome still covers the target, restore
        // the prior map focus without dropping keyboard focus from the button.
        if (!current()) {
          if (pending === attempt && engine.interaction.focusedId === id) {
            engine.interaction.setFocus(previousFocus);
          }
          return fail(attempt);
        }
        // A wide drawer stays open. Finish the button's blur before the
        // last check so a listener can veto the transfer in either layout.
        if (
          pending === attempt &&
          initiator instanceof HTMLElement &&
          initiator !== surface &&
          initiator !== document.body &&
          document.activeElement === initiator
        ) {
          initiator.blur();
        }
        if (
          !current() ||
          (document.activeElement !== document.body && document.activeElement !== surface)
        ) {
          return fail(attempt);
        }
        surface.focus({ preventScroll: true });
      } catch {
        return fail(attempt);
      }
    }
    const { idle } = engine.getStats();
    if (!current() || document.activeElement !== surface) {
      return fail(attempt);
    }
    if (!idle) {
      return;
    }
    pending = null;
    shown = attempt.goal;
    onPresentedFocus();
    notify('Focused ' + id + '.');
  }

  function start(attempt: Attempt, id: string) {
    if (pending !== attempt) {
      return;
    }
    const frame = view.read();
    const target = engine.interaction.getTarget(id);
    if (!frame || target?.kind !== 'node' || !visit.anchors.has(id)) {
      return fail(attempt);
    }
    const paddingCss = Math.min(64, Math.min(frame.view.widthCss, frame.view.heightCss) / 4);
    const options = { paddingCss, durationMs: 0 };
    const destination = createViewportCamera(frame.view);
    destination.fitBounds(target.bounds, options);
    // Finish reading the target before committing to this visit and request.
    if (!visible() || view.read() !== frame || pending !== attempt) {
      return fail(attempt);
    }
    if (!waitingHere(attempt)) {
      return cancel();
    }
    attempt.goal = { id, destination };
    notify('Finding ' + id + '…');
    flying = true;
    try {
      if (!engine.flyToEntity(id, options)) {
        return fail(attempt);
      }
    } catch {
      return fail(attempt);
    } finally {
      flying = false;
    }
    // A repeated command at the same pose may produce no new frame.
    advance(attempt);
  }

  return {
    cancel,
    request(id: string) {
      const attempt: Attempt = {
        initiator: document.activeElement,
        waiting: { from: interaction.focusedId },
      };
      pending = attempt;
      shown = null;
      // The current flyToEntity can still move the camera after resolving
      // its target. Let it return before issuing the newest request.
      if (flying) {
        queueMicrotask(() => start(attempt, id));
      } else {
        start(attempt, id);
      }
    },
    interaction() {
      const waiting = pending?.waiting;
      if (!waiting) {
        return;
      }
      const { focusedId } = interaction;
      if (waiting.movedTo !== undefined) {
        if (focusedId !== waiting.movedTo) {
          cancel();
        }
      } else if (focusedId !== waiting.from) {
        waiting.movedTo = focusedId;
      }
    },
    focusChanged(this: void, { source, previous, next }: FocusChangeEvent) {
      const waiting = pending?.waiting;
      if (!waiting || waiting.from !== (previous?.id ?? null)) {
        return;
      }
      const to = next?.id ?? null;
      if (source !== 'scene' && to !== waiting.from) {
        cancel();
      } else if (waiting.movedTo === to) {
        pending!.waiting = { from: to };
      }
    },
    presented() {
      const current = pending;
      // EngineStats.idle is false throughout onFrame, even on the last submission.
      if (current) {
        queueMicrotask(() => advance(current));
      }
    },
    releaseMarker() {
      // The map keeps focus, but the user now controls what the card covers.
      shown = null;
    },
    marker(frame: CameraView) {
      const target = shown ?? (pending?.item ? pending.goal : null);
      if (
        target &&
        document.activeElement === surface &&
        engine.interaction.focusedId === target.id &&
        samePose(frame, target.destination)
      ) {
        return target.id;
      }
      shown = null;
      return null;
    },
  };
}
