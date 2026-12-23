import { createViewportCamera, type CameraView } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { samePose, type Presentation } from './presentation.js';

interface Destination {
  id: string;
  destination: CameraView;
}

interface Attempt extends Destination {
  initiator: Element | null;
  item?: HTMLElement;
}

export function targetFocus(
  { engine, surface }: WorkbenchSession,
  visit: QuestionVisit,
  view: Presentation,
  revealMap: () => void,
  notify: (text: string) => void,
) {
  let pending: Attempt | null = null;
  let shown: Destination | null = null;

  function cancel(announce = true) {
    if (announce && pending) {
      notify('Focus cancelled.');
    }
    pending = shown = null;
  }

  function fail(attempt: Attempt) {
    if (pending === attempt) {
      pending = shown = null;
      notify('Cannot focus ' + attempt.id + ' in this view.');
    }
  }

  function activeItem() {
    const item = document.getElementById(surface.getAttribute('aria-activedescendant') ?? '');
    return item &&
      surface.contains(item) &&
      item.getAttribute('role') === 'treeitem' &&
      !item.closest('[aria-hidden="true"], [hidden], [inert]') &&
      item.checkVisibility({ visibilityProperty: true })
      ? item
      : null;
  }

  function advance(attempt: Attempt) {
    if (pending !== attempt) {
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
    const { id, destination } = attempt;
    if (!samePose(frame.camera, destination) || !visit.anchors.exact(frame, id)) {
      return fail(attempt);
    }
    if (view.read() !== frame || pending !== attempt) {
      return fail(attempt);
    }
    const current = () =>
      view.read() === frame &&
      pending === attempt &&
      engine.interaction.focusedId === id &&
      view.unchanged(frame);
    if (!attempt.item) {
      // Another command can start in a blur listener while focus is
      // already on its way to the map.
      const left = () =>
        document.activeElement !== attempt.initiator && document.activeElement !== surface;
      if (left()) {
        return cancel();
      }
      try {
        engine.interaction.setFocus(id);
        const item = activeItem();
        if (!item || !current() || left()) {
          return fail(attempt);
        }
        // Closing the drawer blurs the initiating button. Either that blur
        // or a focus listener on the map can change the active descendant.
        attempt.item = item;
        revealMap();
        if (activeItem() !== item || !current()) {
          return fail(attempt);
        }
        surface.focus({ preventScroll: true });
      } catch {
        return fail(attempt);
      }
      if (document.activeElement !== surface || !current()) {
        return fail(attempt);
      }
      if (!engine.getStats().idle) {
        return;
      }
    }
    if (activeItem() !== attempt.item || document.activeElement !== surface || !current()) {
      return fail(attempt);
    }
    pending = null;
    shown = { id, destination };
    notify('Focused ' + id + '.');
  }

  return {
    cancel,
    request(id: string) {
      cancel();
      const frame = view.read();
      const target = engine.interaction.getTarget(id);
      if (!frame || target?.kind !== 'node' || !visit.anchors.has(id)) {
        notify('Target unavailable.');
        return;
      }
      const paddingCss = Math.min(64, Math.min(frame.camera.widthCss, frame.camera.heightCss) / 4);
      const options = { paddingCss, durationMs: 0 };
      const destination = createViewportCamera(frame.camera);
      destination.fitBounds(target.bounds, options);
      const attempt: Attempt = { id, destination, initiator: document.activeElement };
      pending = attempt;
      notify('Finding ' + id + '…');
      try {
        if (!engine.flyToEntity(id, options)) {
          return fail(attempt);
        }
      } catch {
        return fail(attempt);
      }
      // A repeated command at the same pose may produce no new frame.
      advance(attempt);
    },
    presented() {
      const current = pending;
      // EngineStats.idle is false throughout onFrame, even on the last submission.
      if (current) {
        queueMicrotask(() => advance(current));
      }
    },
    marker(frame: CameraView) {
      const target = shown ?? (pending?.item ? pending : null);
      return target &&
        document.activeElement === surface &&
        engine.interaction.focusedId === target.id &&
        samePose(frame, target.destination)
        ? target.id
        : null;
    },
  };
}
