import type { CameraView, FocusChangeEvent, ScreenPoint } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { exactObjectAnchor, within } from './anchors.js';
import { samePose, type Presentation } from './presentation.js';

interface Destination {
  readonly id: string;
  readonly destination: CameraView;
}

interface FocusAttempt {
  readonly id: string;
  readonly epoch: number;
  readonly initiator: Element | null;
  readonly previousFocus: string | null;
  readonly controller: AbortController;
  readonly unlinkAbort: () => void;
  revealed: boolean;
}

interface MatchAttempt extends FocusAttempt {
  readonly kind: 'match';
  waiting?: { from: string | null; movedTo?: string | null };
  revealing: boolean;
  settledPose?: CameraView;
  item?: HTMLElement;
}

interface ContainerAttempt extends FocusAttempt {
  readonly kind: 'container';
  readonly label: string;
  readonly initiatedFromBadge: boolean;
}

type Attempt = MatchAttempt | ContainerAttempt;

interface QueuedReveal {
  readonly revision: number;
  previous: Attempt | null;
}

export function targetFocus(
  session: WorkbenchSession,
  visit: QuestionVisit,
  view: Presentation,
  revealMap: (point?: ScreenPoint) => void,
  notify: (text: string) => void,
  onPresentedFocus: () => void,
  onContainerOpened: (containerId: string) => void,
  onMatchFocused: (id: string) => void,
) {
  const { engine, surface } = session;
  let queued: QueuedReveal | null = null;
  let pending: Attempt | null = null;
  let shown: Destination | null = null;

  function linkVisitAbort(controller: AbortController): () => void {
    if (visit.signal.aborted) {
      controller.abort();
      return () => {};
    }
    const onAbort = () => controller.abort();
    visit.signal.addEventListener('abort', onAbort, { once: true });
    return () => visit.signal.removeEventListener('abort', onAbort);
  }

  function isLive(attempt: Attempt): boolean {
    return (
      pending === attempt &&
      attempt.epoch === session.hostEpoch &&
      !attempt.controller.signal.aborted &&
      visit.ownsScene()
    );
  }

  function releaseAttempt(attempt: Attempt) {
    attempt.unlinkAbort();
    attempt.controller.abort();
  }

  function restorePreviousFocus(previousFocus: string | null) {
    if (previousFocus !== null && engine.interaction.getTarget(previousFocus)) {
      const { focusRevision } = engine.interaction;
      try {
        engine.interaction.setFocus(previousFocus);
        return;
      } catch {
        // A subscriber can throw after committing a newer focus.
        if (!visit.ownsScene() || engine.interaction.focusRevision !== focusRevision) {
          return;
        }
        // Previous target may be off-screen or summarized after reveal framed another target.
      }
    }
    try {
      engine.interaction.setFocus(null);
    } catch {
      // Scene or backend may have changed during rollback.
    }
  }

  // Reveal can publish focus before the promise resolves. Only undo
  // the change while this visit still owns the target.
  function rollback(attempt: Attempt | null) {
    if (
      attempt &&
      attempt.epoch === session.hostEpoch &&
      visit.ownsScene() &&
      attempt.previousFocus !== attempt.id &&
      engine.interaction.focusedId === attempt.id
    ) {
      restorePreviousFocus(attempt.previousFocus);
      return true;
    }
    return false;
  }

  function abandon(attempt: Attempt, message?: string) {
    if (pending !== attempt) {
      return;
    }
    const live = isLive(attempt);
    pending = shown = null;
    releaseAttempt(attempt);
    if (!live || queued || pending) {
      return;
    }
    rollback(attempt);
    if (message && !queued && !pending && visit.ownsScene()) {
      if (attempt.kind === 'match' && attempt.item) {
        onPresentedFocus();
      }
      notify(message);
    }
  }

  function cancel(announce = true) {
    if (queued) {
      const { previous, revision } = queued;
      queued = null;
      if (engine.interaction.focusRevision === revision) {
        rollback(previous);
      }
      if (announce && !queued && visit.ownsScene()) {
        notify('Focus cancelled.');
      }
      return true;
    }
    if (!pending) {
      return false;
    }
    abandon(pending, announce ? 'Focus cancelled.' : undefined);
    return true;
  }

  function failMatch(attempt: MatchAttempt, message?: string) {
    abandon(attempt, message ?? 'Cannot focus ' + attempt.id + ' here.');
  }

  function waitingHere({ initiator, waiting }: MatchAttempt) {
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

  function advanceContainer(attempt: ContainerAttempt) {
    if (!isLive(attempt) || !attempt.revealed) {
      return;
    }
    const frame = view.read();
    if (!frame) {
      return;
    }
    const stats = engine.getStats();
    if (!stats.idle || stats.detailTransition) {
      return;
    }
    const target = engine.getPresentedTarget(frame.id, attempt.id);
    const pendingDetails = stats.pyramid?.state === 'ready' ? stats.pyramid.detail.pending : 0;
    const opened = target?.kind === 'container' && target.state === 'open';
    if (!opened && pendingDetails > 0) {
      return;
    }
    if (!isLive(attempt)) {
      return;
    }
    if (!opened || !visible()) {
      return abandon(attempt, 'Cannot open ' + attempt.label + ' here.');
    }
    pending = null;
    releaseAttempt(attempt);
    if (
      document.activeElement === attempt.initiator ||
      (attempt.initiatedFromBadge &&
        document.activeElement === document.body &&
        !attempt.initiator?.isConnected)
    ) {
      revealMap();
      if (attempt.epoch !== session.hostEpoch || !visit.ownsScene()) {
        return;
      }
      if (
        attempt.initiator instanceof HTMLElement &&
        attempt.initiator !== surface &&
        attempt.initiator !== document.body &&
        document.activeElement === attempt.initiator
      ) {
        attempt.initiator.blur();
      }
      if (document.activeElement === document.body || document.activeElement === surface) {
        surface.focus({ preventScroll: true });
      }
    }
    if (attempt.epoch === session.hostEpoch && visit.ownsScene()) {
      onContainerOpened(attempt.id);
      notify('Opened ' + attempt.label + '.');
    }
  }

  function advanceMatch(attempt: MatchAttempt) {
    if (!isLive(attempt) || attempt.revealing || !attempt.revealed) {
      return;
    }
    const frame = view.read();
    if (!frame) {
      return failMatch(attempt);
    }
    const stats = engine.getStats();
    if (!stats.idle || stats.detailTransition) {
      return;
    }
    const settledPose = (attempt.settledPose ??= frame.view);
    const { id, initiator } = attempt;
    const point = exactObjectAnchor(frame, id);
    if (
      !point ||
      !visible() ||
      !samePose(frame.view, settledPose) ||
      !within(view.area(frame), point)
    ) {
      return failMatch(attempt);
    }
    if (view.read() !== frame || !isLive(attempt)) {
      return failMatch(attempt);
    }
    const current = () =>
      isLive(attempt) &&
      view.read() === frame &&
      view.unchanged(frame) &&
      within(view.area(frame), point) &&
      (!attempt.item || (view.exposed(frame, point) && activeItem() === attempt.item)) &&
      engine.interaction.focusedId === id;

    if (!attempt.item) {
      // Until this attempt starts the DOM focus transfer, any unexpected focus move cancels it.
      if (!waitingHere(attempt)) {
        return cancel();
      }
      // Reject obstructions that closing the drawer cannot remove before
      // mutating map focus or blurring the initiating control.
      if (!view.exposed(frame, point, true)) {
        return failMatch(attempt);
      }
      delete attempt.waiting;
      try {
        if (engine.interaction.focusedId !== id) {
          engine.interaction.setFocus(id);
        }
        const item = activeItem();
        if (!item || !current() || document.activeElement !== initiator) {
          return failMatch(attempt);
        }
        attempt.item = item;
        revealMap(view.client(frame, point));
        if (!current()) {
          return failMatch(attempt);
        }
        if (
          isLive(attempt) &&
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
          return failMatch(attempt);
        }
        surface.focus({ preventScroll: true });
      } catch {
        return failMatch(attempt);
      }
    }
    const { idle } = engine.getStats();
    if (!current() || document.activeElement !== surface) {
      return failMatch(attempt);
    }
    if (!idle) {
      return;
    }
    pending = null;
    releaseAttempt(attempt);
    shown = { id, destination: settledPose };
    onMatchFocused(id);
    onPresentedFocus();
    notify('Focused ' + id + '.');
  }

  return {
    cancel,
    request(prepare: () => boolean, start: () => void) {
      // Subscribers see committed focus before the corresponding events.
      // Compare revisions so an intervening move and return still count.
      const initiator = document.activeElement;
      const previous = pending;
      const revision = engine.interaction.focusRevision;
      const request: QueuedReveal = {
        revision,
        previous: previous ?? (queued?.revision === revision ? queued.previous : null),
      };
      pending = shown = null;
      queued = request;
      if (previous) {
        releaseAttempt(previous);
      }
      queueMicrotask(() => {
        if (queued !== request) {
          return;
        }
        if (engine.interaction.focusRevision !== revision) {
          cancel();
          return;
        }
        // Keep ownership through rollback. Only the restoration itself
        // may move focus before the new command starts.
        const interrupted = request.previous;
        request.previous = null;
        const expected = rollback(interrupted) ? revision + 1 : revision;
        const ready = queued === request && prepare();
        if (queued !== request) {
          return;
        }
        if (
          !ready ||
          document.activeElement !== initiator ||
          engine.interaction.focusRevision !== expected
        ) {
          cancel();
          return;
        }
        queued = null;
        if (visit.ownsScene()) {
          start();
        }
      });
    },
    revealContainer(containerId: string, label: string) {
      const nav = engine.pyramid;
      if (!visit.ownsScene() || !nav) {
        return;
      }
      const initiator = document.activeElement;
      const initiatedFromBadge =
        initiator instanceof HTMLButtonElement &&
        initiator.classList.contains('question-region-badge') &&
        initiator.dataset.containerId === containerId;
      const controller = new AbortController();
      const unlinkAbort = linkVisitAbort(controller);
      const attempt: ContainerAttempt = {
        kind: 'container',
        id: containerId,
        label,
        epoch: visit.hostEpoch,
        initiator,
        previousFocus: engine.interaction.focusedId,
        initiatedFromBadge,
        controller,
        unlinkAbort,
        revealed: false,
      };
      pending = attempt;
      notify('Opening ' + label + '…');
      // Only retry a pre-existing failure, once the reveal establishes
      // the new demand. A wheel gesture can load detail without focus.
      const map = engine.getStats().pyramid;
      const retry = map?.state === 'ready' && map.detail.failed > 0;
      void nav.reveal(containerId, { signal: controller.signal }).then(
        (result) => {
          if (!isLive(attempt)) {
            return;
          }
          if (result !== 'focused') {
            return abandon(
              attempt,
              result === 'budget'
                ? 'Budget limit reached.'
                : result === 'cancelled'
                  ? 'Focus cancelled.'
                  : 'Region unavailable.',
            );
          }
          attempt.revealed = true;
          if (retry) {
            nav.retry();
            if (!isLive(attempt)) {
              return;
            }
          }
          advanceContainer(attempt);
        },
        () => abandon(attempt, 'Region unavailable.'),
      );
    },
    revealMatch(id: string) {
      const nav = engine.pyramid;
      if (!visit.ownsScene() || !nav) {
        return;
      }
      const controller = new AbortController();
      const unlinkAbort = linkVisitAbort(controller);
      const previousFocus = engine.interaction.focusedId;
      const attempt: MatchAttempt = {
        kind: 'match',
        id,
        epoch: visit.hostEpoch,
        initiator: document.activeElement,
        previousFocus,
        controller,
        unlinkAbort,
        waiting: { from: previousFocus },
        revealing: true,
        revealed: false,
      };
      pending = attempt;
      notify('Finding ' + id + '…');
      void nav.reveal(id, { signal: controller.signal }).then(
        (result) => {
          if (!isLive(attempt)) {
            return;
          }
          attempt.revealing = false;
          if (result !== 'focused') {
            failMatch(
              attempt,
              result === 'budget'
                ? 'Budget limit reached.'
                : result === 'cancelled'
                  ? 'Focus cancelled.'
                  : 'Target unavailable.',
            );
            return;
          }
          attempt.revealed = true;
          // Immediate advance is required when reducedMotion = true produces no extra frame.
          advanceMatch(attempt);
        },
        () => {
          if (!isLive(attempt)) {
            return;
          }
          attempt.revealing = false;
          failMatch(attempt, 'Target unavailable.');
        },
      );
    },
    interaction() {
      if (pending?.kind !== 'match' || !pending.waiting) {
        return;
      }
      const { waiting } = pending;
      const { focusedId } = engine.interaction;
      if (waiting.movedTo !== undefined) {
        if (focusedId !== waiting.movedTo) {
          cancel();
        }
      } else if (focusedId !== waiting.from) {
        waiting.movedTo = focusedId;
      }
    },
    focusChanged(this: void, { source, previous, next }: FocusChangeEvent) {
      if (pending?.kind !== 'match' || !pending.waiting) {
        return;
      }
      const { waiting } = pending;
      if (waiting.from !== (previous?.id ?? null)) {
        return;
      }
      const to = next?.id ?? null;
      // Pyramid reveal sets programmatic focus on the target id before resolving.
      // Clear waiting.movedTo and record revealed=true instead of early-returning.
      if (pending.revealing && source === 'programmatic' && to === pending.id) {
        pending.waiting = { from: to };
        pending.revealed = true;
        return;
      }
      if (source !== 'scene' && to !== waiting.from) {
        cancel();
      } else if (waiting.movedTo === to) {
        pending.waiting = { from: to };
      }
    },
    presented() {
      const current = pending;
      // EngineStats.idle is false throughout onFrame, even on the last submission.
      if (current) {
        queueMicrotask(() => {
          if (!isLive(current)) {
            return;
          }
          if (current.kind === 'match') {
            advanceMatch(current);
          } else {
            advanceContainer(current);
          }
        });
      }
    },
    releaseMarker() {
      // The map keeps focus, but the user now controls what the card covers.
      shown = null;
    },
    marker(frame: CameraView) {
      const target =
        shown ??
        (pending?.kind === 'match' && pending.item && pending.settledPose
          ? { id: pending.id, destination: pending.settledPose }
          : null);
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
