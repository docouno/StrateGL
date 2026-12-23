import { createViewportCamera, type CameraView } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { samePose, type Presentation } from './presentation.js';

interface Attempt {
  id: string;
  destination: CameraView;
  focusing: boolean;
}

export function targetFocus(
  { engine, surface }: WorkbenchSession,
  visit: QuestionVisit,
  view: Presentation,
  revealMap: () => void,
  notify: (text: string) => void,
) {
  let pending: Attempt | null = null;
  let shown: Attempt | null = null;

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
    if (!attempt.focusing) {
      attempt.focusing = true;
      try {
        engine.interaction.setFocus(id);
        if (
          pending !== attempt ||
          view.read() !== frame ||
          engine.interaction.focusedId !== id ||
          !view.unchanged(frame)
        ) {
          return fail(attempt);
        }
        revealMap();
        if (pending !== attempt || view.read() !== frame || !view.unchanged(frame)) {
          return fail(attempt);
        }
        surface.focus({ preventScroll: true });
      } catch {
        return fail(attempt);
      }
      if (
        pending !== attempt ||
        view.read() !== frame ||
        engine.interaction.focusedId !== id ||
        document.activeElement !== surface
      ) {
        return fail(attempt);
      }
      if (!engine.getStats().idle) {
        return;
      }
    }
    const active = document.getElementById(surface.getAttribute('aria-activedescendant') ?? '');
    if (
      document.activeElement !== surface ||
      engine.interaction.focusedId !== id ||
      !active ||
      !surface.contains(active) ||
      active.getAttribute('role') !== 'treeitem' ||
      active.closest('[aria-hidden="true"]')
    ) {
      return fail(attempt);
    }
    pending = null;
    shown = attempt;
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
      const attempt: Attempt = { id, destination, focusing: false };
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
      const target = shown ?? (pending?.focusing ? pending : null);
      return target &&
        document.activeElement === surface &&
        engine.interaction.focusedId === target.id &&
        samePose(frame, target.destination)
        ? target.id
        : null;
    },
  };
}
