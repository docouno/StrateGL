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
  targetRevision: number;
  settled?: Promise<void>;
  revealed: boolean;
}

interface MatchAttempt extends FocusAttempt {
  readonly kind: 'match';
  settledPose?: CameraView;
  item?: HTMLElement;
}

interface ContainerAttempt extends FocusAttempt {
  readonly kind: 'container';
  readonly label: string;
  readonly initiatedFromBadge: boolean;
}

type Attempt = MatchAttempt | ContainerAttempt;

interface Command {
  prepare(): boolean;
  start(): void;
}

interface QueuedReveal {
  command: Command | null;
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

  // Only a successful navigation owns a focus change. A direct setFocus
  // on the same ID can cancel a reveal, or move away and back afterwards.
  function ownsFocus(attempt: Attempt) {
    const { focusedId, focusRevision } = engine.interaction;
    return attempt.revealed && focusedId === attempt.id && focusRevision === attempt.targetRevision;
  }

  function rollback(attempt: Attempt | null) {
    if (
      attempt &&
      attempt.epoch === session.hostEpoch &&
      visit.ownsScene() &&
      attempt.previousFocus !== attempt.id &&
      ownsFocus(attempt)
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

  function enqueue(command: Command | null) {
    const initiator = document.activeElement;
    const revision = engine.interaction.focusRevision;
    const previous = pending;
    const request: QueuedReveal = { command, previous: previous ?? queued?.previous ?? null };
    pending = shown = null;
    queued = request;
    if (previous) {
      releaseAttempt(previous);
    }

    function run() {
      if (queued !== request) {
        return;
      }
      const interrupted = request.previous;
      request.previous = null;
      const expected = rollback(interrupted) ? revision + 1 : revision;
      // The rollback itself may issue a new command, cancel or change
      // the question. Keep ownership through the final validation.
      const ready = queued === request && request.command?.prepare();
      if (queued !== request) {
        return;
      }
      queued = null;
      if (!request.command || !visit.ownsScene()) {
        return;
      }
      if (
        !ready ||
        document.activeElement !== initiator ||
        engine.interaction.focusRevision !== expected
      ) {
        notify('Focus cancelled.');
        return;
      }
      request.command.start();
    }

    // Focus is published before reveal() settles. Aborting finishes the
    // navigation immediately, even when the data source is still pending.
    if (request.previous?.settled) {
      void request.previous.settled.then(run, run);
    } else {
      queueMicrotask(run);
    }
  }

  function cancel(announce = true) {
    if (queued?.command) {
      queued.command = null;
    } else if (pending) {
      enqueue(null);
    } else {
      return false;
    }
    if (announce && !queued?.command && visit.ownsScene()) {
      notify('Focus cancelled.');
    }
    return true;
  }

  function failMatch(attempt: MatchAttempt) {
    abandon(attempt, 'Cannot focus ' + attempt.id + ' here.');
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
    if (!ownsFocus(attempt)) {
      return cancel();
    }
    if (
      document.activeElement === attempt.initiator ||
      (attempt.initiatedFromBadge &&
        document.activeElement === document.body &&
        !attempt.initiator?.isConnected)
    ) {
      revealMap();
      if (!isLive(attempt) || !ownsFocus(attempt)) {
        return abandon(attempt, 'Focus cancelled.');
      }
      if (
        attempt.initiator instanceof HTMLElement &&
        attempt.initiator !== surface &&
        attempt.initiator !== document.body &&
        document.activeElement === attempt.initiator
      ) {
        attempt.initiator.blur();
      }
      if (!isLive(attempt) || !ownsFocus(attempt)) {
        return abandon(attempt, 'Focus cancelled.');
      }
      if (document.activeElement === document.body || document.activeElement === surface) {
        surface.focus({ preventScroll: true });
      }
    }
    if (!isLive(attempt) || !ownsFocus(attempt)) {
      return abandon(attempt, 'Focus cancelled.');
    }
    pending = null;
    releaseAttempt(attempt);
    onContainerOpened(attempt.id);
    notify('Opened ' + attempt.label + '.');
  }

  function advanceMatch(attempt: MatchAttempt) {
    if (!isLive(attempt) || !attempt.revealed) {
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
      ownsFocus(attempt);

    if (!attempt.item) {
      // Until this attempt starts the DOM focus transfer, any unexpected focus move cancels it.
      if (document.activeElement !== initiator || !ownsFocus(attempt)) {
        return cancel();
      }
      // Reject obstructions that closing the drawer cannot remove before
      // mutating map focus or blurring the initiating control.
      if (!view.exposed(frame, point, true)) {
        return failMatch(attempt);
      }
      try {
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

  function reveal(
    id: string,
    goal: { kind: 'match' } | { kind: 'container'; label: string; initiatedFromBadge: boolean },
  ) {
    const nav = engine.pyramid;
    if (!visit.ownsScene() || !nav) {
      return;
    }
    const controller = new AbortController();
    const { focusedId, focusRevision } = engine.interaction;
    const attempt: Attempt = {
      ...goal,
      id,
      epoch: visit.hostEpoch,
      initiator: document.activeElement,
      previousFocus: focusedId,
      targetRevision: focusRevision + Number(focusedId !== id),
      controller,
      unlinkAbort: linkVisitAbort(controller),
      revealed: false,
    };
    pending = attempt;
    const isRegion = goal.kind === 'container';
    const unavailable = isRegion ? 'Region unavailable.' : 'Target unavailable.';
    notify(isRegion ? 'Opening ' + goal.label + '…' : 'Finding ' + id + '…');
    // Only retry an existing failure once the reveal establishes new demand.
    const map = engine.getStats().pyramid;
    const retry = isRegion && map?.state === 'ready' && map.detail.failed > 0;
    attempt.settled = nav.reveal(id, { signal: controller.signal }).then(
      (result) => {
        // Even a superseded attempt needs its actual result for rollback.
        attempt.revealed = result === 'focused';
        if (!isLive(attempt)) {
          return;
        }
        if (!attempt.revealed) {
          return abandon(
            attempt,
            result === 'budget'
              ? 'Budget limit reached.'
              : result === 'cancelled'
                ? 'Focus cancelled.'
                : unavailable,
          );
        }
        if (!ownsFocus(attempt)) {
          return abandon(attempt, 'Focus cancelled.');
        }
        // Reduced motion may produce no further frame.
        if (attempt.kind === 'match') {
          advanceMatch(attempt);
        } else {
          if (retry) {
            nav.retry();
          }
          advanceContainer(attempt);
        }
      },
      () => abandon(attempt, unavailable),
    );
  }

  return {
    cancel,
    request(prepare: () => boolean, start: () => void) {
      enqueue({ prepare, start });
    },
    revealContainer(containerId: string, label: string) {
      const initiator = document.activeElement;
      const initiatedFromBadge =
        initiator instanceof HTMLButtonElement &&
        initiator.classList.contains('question-region-badge') &&
        initiator.dataset.containerId === containerId;
      reveal(containerId, { kind: 'container', label, initiatedFromBadge });
    },
    revealMatch(id: string) {
      reveal(id, { kind: 'match' });
    },
    focusChanged(this: void, { source, next }: FocusChangeEvent) {
      // The camera can temporarily replace the old focus with an ancestor
      // while the requested path opens. The reveal still owes one move.
      if (
        pending &&
        !pending.revealed &&
        source === 'scene' &&
        next?.id !== pending.id &&
        engine.interaction.focusRevision === pending.targetRevision
      ) {
        pending.targetRevision++;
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
