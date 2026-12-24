import { createViewportCamera, type CameraView, type FocusChangeEvent } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { within } from './anchors.js';
import { samePose, type Presentation } from './presentation.js';

interface Destination {
  id: string;
  destination: CameraView;
  label: string;
}

interface Attempt {
  initiator: Element | null;
  waiting?: { from: string | null; frameId: number; movedTo?: string | null };
  goal?: Destination;
  item?: HTMLElement;
}

export function targetFocus(
  session: WorkbenchSession,
  visit: QuestionVisit,
  view: Presentation,
  revealMap: () => void,
  notify: (text: string) => void,
) {
  const { engine, surface } = session;
  const { interaction } = engine;
  let { focusedId, selection, hoveredId } = interaction;
  let pending: Attempt | null = null;
  let shown: Destination | null = null;

  function cancel(announce = true) {
    const interrupted = pending !== null;
    pending = null;
    if (announce && interrupted) {
      notify('Focus cancelled.');
    }
    return interrupted;
  }

  function fail(attempt: Attempt) {
    if (pending === attempt) {
      pending = shown = null;
      notify(attempt.goal ? 'Cannot focus ' + attempt.goal.id + ' here.' : 'Target unavailable.');
    }
  }

  function waitingHere({ initiator, waiting }: Attempt) {
    return (
      document.activeElement === initiator &&
      waiting &&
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

  function activeItem(label: string) {
    const item = document.getElementById(surface.getAttribute('aria-activedescendant') ?? '');
    return item &&
      surface.contains(item.closest('[role="tree"]')) &&
      item.getAttribute('role') === 'treeitem' &&
      item.getAttribute('aria-label') === label &&
      !item.hasAttribute('aria-labelledby') &&
      !item.closest('[aria-hidden="true" i], [hidden], [inert]') &&
      getComputedStyle(item).getPropertyValue('interactivity') !== 'inert' &&
      item.checkVisibility({ visibilityProperty: true })
      ? item
      : null;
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
    const { id, destination, label } = attempt.goal;
    const { initiator } = attempt;
    const point = visit.anchors.exact(frame, id);
    if (
      !point ||
      !visible() ||
      !samePose(frame.camera, destination) ||
      !within(view.area(frame), point)
    ) {
      return fail(attempt);
    }
    if (view.read() !== frame || pending !== attempt) {
      return fail(attempt);
    }
    const current = () =>
      within(view.area(frame), point) &&
      (!attempt.item || view.exposed(frame, point)) &&
      view.read() === frame &&
      pending === attempt &&
      engine.interaction.focusedId === id &&
      view.unchanged(frame);
    if (!attempt.item) {
      // Until this attempt starts the transfer, even a move to the map
      // belongs to a later action.
      if (!waitingHere(attempt)) {
        return cancel();
      }
      delete attempt.waiting;
      try {
        engine.interaction.setFocus(id);
        const item = activeItem(label);
        if (!item || !current() || document.activeElement !== initiator) {
          return fail(attempt);
        }
        attempt.item = item;
        revealMap();
        // A wide drawer stays open. Finish the button's blur before the
        // last check so a listener can veto the transfer in either layout.
        if (
          pending === attempt &&
          initiator instanceof HTMLElement &&
          initiator !== surface &&
          document.activeElement === initiator
        ) {
          initiator.blur();
        }
        if (
          (document.activeElement !== document.body && document.activeElement !== surface) ||
          activeItem(label) !== item ||
          !current()
        ) {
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
    if (activeItem(label) !== attempt.item || document.activeElement !== surface || !current()) {
      return fail(attempt);
    }
    pending = null;
    shown = attempt.goal;
    notify('Focused ' + id + '.');
  }

  return {
    cancel,
    request(id: string) {
      // A host measurement can itself issue a newer command.
      const attempt: Attempt = {
        initiator: document.activeElement,
        waiting: { from: interaction.focusedId, frameId: engine.getStats().frameId },
      };
      pending = attempt;
      shown = null;
      const frame = view.read();
      const target = engine.interaction.getTarget(id);
      if (!frame || !visible() || target?.kind !== 'node' || !visit.anchors.has(id)) {
        return fail(attempt);
      }
      if (pending !== attempt) {
        return;
      }
      if (!waitingHere(attempt)) {
        return cancel();
      }
      const paddingCss = Math.min(64, Math.min(frame.camera.widthCss, frame.camera.heightCss) / 4);
      const options = { paddingCss, durationMs: 0 };
      const destination = createViewportCamera(frame.camera);
      destination.fitBounds(target.bounds, options);
      // Shared corridors uses the default accessible names for unlabelled nodes.
      const label = `Node ${id}, in ${target.containerId}`;
      attempt.goal = { id, destination, label };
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
    // Subscribers see committed focus before the optional focus event.
    // That event can arrive late or be lost if a subscriber throws.
    interaction() {
      const repeated =
        focusedId === interaction.focusedId &&
        selection === interaction.selection &&
        hoveredId === interaction.hoveredId;
      ({ focusedId, selection, hoveredId } = interaction);
      const waiting = pending?.waiting;
      if (waiting) {
        const { frameId } = engine.getStats();
        // A second publication with no net change in one frame can hide
        // a focus reset. Keep the initiator in control in that case.
        if (repeated && frameId === waiting.frameId) {
          return cancel();
        }
        waiting.frameId = frameId;
        if (waiting.movedTo !== undefined) {
          if (focusedId !== waiting.movedTo) {
            cancel();
          }
        } else if (focusedId !== waiting.from) {
          waiting.movedTo = focusedId;
        }
      }
    },
    // Subscribers can see only the final state of a move and a reset.
    // Follow the transition out of our starting point, ignoring a late
    // event for the focus we already had when this command started.
    focusChanged(this: void, { source, previous, next }: FocusChangeEvent) {
      if (pending?.waiting?.from !== (previous?.id ?? null)) {
        return;
      }
      const to = next?.id ?? null;
      if (source !== 'scene' && to !== pending.waiting.from) {
        cancel();
      } else if (pending.waiting.movedTo === to) {
        pending.waiting = { from: to, frameId: pending.waiting.frameId };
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
