import type { PresentedCamera, ScreenPoint } from 'strategl';
import type { ContainerCount } from '../overlay-regions/host.js';
import type { PointerObserver } from '../pointers.js';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { exactObjectAnchor, ground, objectsInBox, within } from './anchors.js';
import { targetFocus } from './focus.js';
import {
  presentation,
  samePose,
  type DrawOverlayState,
  type PresentedFrame,
} from './presentation.js';
import type { Question } from './state.js';

type Mode = 'box' | 'place';
export interface Availability {
  readonly ready: boolean;
  readonly add: string | null;
  readonly mode: Mode | null;
}

export interface OverlayDisplay {
  readonly question: Question;
  readonly showLines: boolean;
  readonly authorizedIds: readonly string[];
  readonly focusedMatchId: string | null;
  readonly containerCounts: ReadonlyMap<string, ContainerCount>;
  readonly containerLabels: Readonly<Record<string, string>>;
  readonly overviewMode: boolean;
  readonly assetsOpen: boolean;
}

interface Gesture {
  kind: Mode | 'drag';
  pose: PresentedCamera;
  bounds: DOMRect;
  contact?: Contact;
  drag?: ScreenPoint;
  pending?: () => void;
}

interface Contact {
  start: ScreenPoint;
  offset: ScreenPoint;
  capture: HTMLElement;
}

export function connectQuestion(
  session: WorkbenchSession,
  visit: QuestionVisit,
  layer: HTMLElement,
  pointers: PointerObserver,
  {
    read,
    save,
  }: {
    read: () => Question;
    save: (before: Question, patch: Partial<Question>, confirm?: () => boolean) => boolean;
  },
  callbacks: {
    revealMap: (point?: ScreenPoint) => void;
    setAvailable: (state: Availability) => void;
    notify: (message: string) => void;
    onFocusMatch: (id: string) => void;
    onClearFocusedMatch: () => void;
    onContainerOpened: (containerId: string) => void;
  },
) {
  const { engine, surface } = session;
  const abort = new AbortController();
  const options = { signal: abort.signal, capture: true };
  const announce = (text: string) => {
    if (!abort.signal.aborted && visit.ownsScene()) {
      callbacks.notify(text);
    }
  };

  let overlay: OverlayDisplay | undefined;
  let assets: HTMLElement | null = null;
  let available: Availability | undefined;
  let gesture: Gesture | null = null;
  let pointer: number | undefined;
  let hover = engine.interaction.hoveredId;
  let clearedHover = false;
  let lastFrameId = engine.getStats().frameId;
  let lastFocused = engine.interaction.focusedId;
  let lastSelected = selectedId();
  let refreshing = false;
  let candidate: { frame: PresentedFrame; id: string; point: ScreenPoint | null } | undefined;

  const view = presentation(session, visit, layer, (containerId) => {
    openRegion(containerId);
  });
  const focus = targetFocus(
    session,
    visit,
    view,
    callbacks.revealMap,
    announce,
    () => {
      if (!refreshing) {
        refresh();
      }
    },
    (containerId) => {
      if (!abort.signal.aborted && visit.ownsScene()) {
        callbacks.onContainerOpened(containerId);
      }
    },
    (id) => {
      if (!abort.signal.aborted && visit.ownsScene()) {
        callbacks.onFocusMatch(id);
      }
    },
  );
  const { field, marker, box } = view;

  function selectedId() {
    const ids = engine.interaction.selection;
    return ids.length === 1 ? ids[0] : null;
  }

  function selected(frame: PresentedFrame, verify = false) {
    const id = selectedId();
    if (!id) {
      return null;
    }
    if (verify || candidate?.frame !== frame || candidate.id !== id) {
      const point = exactObjectAnchor(frame, id);
      if (!point && view.read() !== frame) {
        return null;
      }
      candidate = { frame, id, point };
    }
    const { point } = candidate;
    return point && within(view.area(frame, assets), point) ? id : null;
  }

  function end() {
    const capture = gesture?.contact?.capture;
    const held = pointer;
    pointer = undefined;
    gesture = null;
    if (held !== undefined && capture?.hasPointerCapture(held)) {
      capture.releasePointerCapture(held);
    }
  }

  function draw(frame: PresentedFrame) {
    if (!overlay) {
      return false;
    }
    const id = focus.marker(frame.view);
    const target = id ? exactObjectAnchor(frame, id) : null;
    if (id && !target && view.read() !== frame) {
      return false;
    }
    const drawState: DrawOverlayState = {
      question: overlay.question,
      showLines: overlay.showLines,
      authorizedIds: overlay.authorizedIds,
      focusedMatchId: overlay.focusedMatchId,
      containerCounts: overlay.containerCounts,
      containerLabels: overlay.containerLabels,
      overviewMode: overlay.overviewMode,
    };
    const armed = gesture !== null && !gesture.pending && gesture.kind !== 'drag';
    const keepBox = armed && gesture!.kind === 'box' && !!gesture!.contact;
    return view.draw(frame, drawState, gesture?.drag ?? null, target, assets, armed, keepBox);
  }

  function canEdit(kind: Gesture['kind']) {
    const current = read();
    return current.enabled && (kind === 'box' || !current.column);
  }

  function matches(frame: PresentedFrame, action: Gesture) {
    const rect = surface.getBoundingClientRect();
    const { bounds, contact } = action;
    return (
      canEdit(action.kind) &&
      (!contact || (pointer !== undefined && contact.capture.hasPointerCapture(pointer))) &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.x === bounds.x &&
      rect.y === bounds.y &&
      rect.width === bounds.width &&
      rect.height === bounds.height &&
      samePose(frame.view, action.pose) &&
      !engine.getStats().detailTransition &&
      view.unchanged(frame)
    );
  }

  function mapChanged() {
    end();
    announce('Map changed. Try again.');
  }

  function refresh() {
    if (abort.signal.aborted || !overlay) {
      return;
    }
    const wasRefreshing = refreshing;
    refreshing = true;
    try {
      const frame = view.read();
      const selection = frame && selected(frame);
      if (abort.signal.aborted) {
        return;
      }
      const intact = frame && view.read() === frame;
      if (gesture && intact && !matches(frame, gesture)) {
        mapChanged();
      }
      const ready = !!intact && draw(frame);
      if (abort.signal.aborted) {
        return;
      }
      if (!ready) {
        if (gesture || pointer !== undefined) {
          mapChanged();
        }
        focus.cancel();
        view.hide();
        // A hit can invalidate the size and restore it in the same task.
        // Ask for one new measurement on the transition to unavailable.
        if (available?.ready) {
          observer.unobserve(surface);
          observer.observe(surface);
        }
      }
      const add = ready ? selection : null;
      const mode = gesture && !gesture.pending && gesture.kind !== 'drag' ? gesture.kind : null;
      if (
        !available ||
        available.ready !== ready ||
        available.add !== add ||
        available.mode !== mode
      ) {
        available = { ready, add, mode };
        callbacks.setAvailable(available);
      }
    } finally {
      refreshing = wasRefreshing;
    }
  }

  function cancel() {
    focus.cancel();
    if (gesture || pointer !== undefined) {
      end();
      announce('Cancelled.');
    }
    refresh();
  }

  function openRegion(containerId: string) {
    const current = read();
    if (
      !current.enabled ||
      overlay?.question !== current ||
      !Object.hasOwn(overlay.containerLabels, containerId)
    ) {
      return;
    }
    const hadGesture = gesture !== null || pointer !== undefined;
    if (hadGesture) {
      end();
    }
    if (!view.read() || read() !== current) {
      refresh();
      return;
    }
    const label = overlay.containerLabels[containerId]!;
    focus.revealContainer(containerId, label);
    if (hadGesture) {
      refresh();
    }
  }

  function stable() {
    if (abort.signal.aborted) {
      return null;
    }
    const action = gesture;
    const held = pointer;
    const frame = view.read();
    const stats = engine.getStats();
    if (abort.signal.aborted || held !== pointer || action !== gesture) {
      return null;
    }
    if (
      !frame ||
      stats.detailTransition ||
      (!stats.idle && !(clearedHover && view.unchanged(frame)))
    ) {
      if (gesture || pointer !== undefined) {
        cancel();
      }
      announce('Wait for a stable map.');
      return null;
    }
    return frame;
  }

  function down(event: PointerEvent) {
    const { pointerId, target } = event;
    focus.cancel();
    if (gesture?.pending) {
      // Retire the last release without reading the map before this press.
      end();
      announce('Cancelled.');
    }
    const busy = pointers.count > 1;
    if (
      pointer !== undefined ||
      (busy && target instanceof Element && target.closest('.question-layer, .question-tools'))
    ) {
      pointers.consume(event);
      event.stopPropagation();
      cancel();
      return;
    }
    const drag = target === marker && !overlay?.question.column;
    if (!drag && target !== field && target !== box) {
      return;
    }
    // Capture can move to another control before the synthesized click.
    pointers.consume(event);
    if (busy || !event.isPrimary || event.button !== 0) {
      return;
    }
    // The press owns this contact before resolving the frame. A blur or
    // another pointer during that read must be able to cancel it.
    pointer = pointerId;
    const frame = stable();
    if (!frame) {
      return;
    }
    const action: Gesture | null = drag
      ? { kind: 'drag', pose: frame.view, bounds: surface.getBoundingClientRect() }
      : gesture;
    const capture = drag ? marker : field;
    const start = view.local(frame, event.clientX, event.clientY);
    const anchor = drag ? view.origin : start;
    const valid = action && matches(frame, action);
    if (pointer !== pointerId) {
      return;
    }
    if (!valid) {
      return cancel();
    }
    try {
      capture.setPointerCapture(pointerId);
    } catch {
      return cancel();
    }
    gesture = action;
    gesture.contact = {
      start,
      capture,
      offset: { x: anchor.x - start.x, y: anchor.y - start.y },
    };
  }

  function contactFrame(action: Gesture) {
    const frame = view.read();
    const valid = frame && matches(frame, action);
    // Resolving the frame can start a different action, even on release.
    if (action !== gesture) {
      return null;
    }
    if (!valid) {
      cancel();
      return null;
    }
    return frame;
  }

  function move(event: PointerEvent) {
    const action = gesture;
    if (pointer !== event.pointerId || !action?.contact) {
      return;
    }
    const frame = contactFrame(action);
    if (!frame) {
      return;
    }
    const at = view.local(frame, event.clientX, event.clientY);
    const { start, offset } = action.contact;
    if (action.kind === 'box') {
      view.outline(frame, start, at);
    } else if (action.kind === 'drag') {
      if (!action.drag && start.x === at.x && start.y === at.y) {
        return;
      }
      focus.releaseMarker();
      action.drag = { x: at.x + offset.x, y: at.y + offset.y };
      if (!draw(frame)) {
        cancel();
      }
    }
  }

  function finish(frame: PresentedFrame, kind: Gesture['kind'], write: () => void) {
    // Both callers confirmed the frame before ending the gesture.
    end();
    if (!canEdit(kind)) {
      return refresh();
    }
    if (engine.getStats().idle) {
      write();
    } else if (clearedHover) {
      // Clearing hover can share its frame with a flight whose first pose
      // is still the old one. Keep the release result until that submission.
      gesture = {
        kind,
        pose: frame.view,
        bounds: surface.getBoundingClientRect(),
        pending: write,
      };
      announce('Wait for a stable map.');
    } else {
      mapChanged();
    }
    refresh();
  }

  function confirm(write: () => void) {
    const action = gesture;
    if (action?.pending !== write) {
      return;
    }
    const frame = view.read();
    const ready = frame && matches(frame, action) && engine.getStats().idle;
    if (action !== gesture) {
      return;
    }
    if (ready) {
      end();
      write();
    } else {
      mapChanged();
    }
    refresh();
  }

  function up(event: PointerEvent) {
    const action = gesture;
    if (pointer !== event.pointerId) {
      return;
    }
    if (!action?.contact) {
      return cancel();
    }
    const before = read();
    const frame = contactFrame(action);
    if (!frame) {
      return;
    }
    const at = view.local(frame, event.clientX, event.clientY);
    const area = view.area(frame, assets);
    if (!within(area, at)) {
      return cancel();
    }
    const { kind } = action;
    const { start, offset } = action.contact;
    if (kind === 'drag' && start.x === at.x && start.y === at.y) {
      end();
      return refresh();
    }
    const anchor = { x: at.x + offset.x, y: at.y + offset.y };
    if (!within(area, anchor) || (kind === 'box' && !within(area, start))) {
      return cancel();
    }
    // Both the contact and the handle must land on the map. A preview
    // has no hit, whereas empty ground is a valid background hit.
    const accepted =
      kind === 'box' ||
      (engine.pickPresented(frame.id, at.x, at.y) &&
        ((!offset.x && !offset.y) || engine.pickPresented(frame.id, anchor.x, anchor.y)));
    const targets = kind === 'box' ? objectsInBox(frame, start, at, area) : null;
    if (!accepted || contactFrame(action) !== frame) {
      if (action === gesture) {
        cancel();
      }
      return;
    }
    finish(frame, kind, () => {
      if (targets) {
        if (!targets.length) {
          announce('No visible centers.');
        } else if (
          save(before, { source: { kind: 'fixed' }, fixedTargets: targets }, () => gesture === null)
        ) {
          callbacks.onClearFocusedMatch();
          announce(
            targets.length === 1 ? 'Linked one target.' : 'Linked ' + targets.length + ' targets.',
          );
        }
      } else {
        // A release can be the first event at the new point.
        if (save(before, { placement: ground(frame.camera, anchor) }, () => gesture === null)) {
          focus.releaseMarker();
          announce('Placed on the map.');
        }
      }
    });
  }

  window.addEventListener('pointerdown', down, options);
  window.addEventListener('popstate', cancel, options);
  window.addEventListener('pointermove', move, options);
  window.addEventListener('pointerup', up, options);
  window.addEventListener(
    'pointercancel',
    (event) => {
      if (pointer === event.pointerId) {
        cancel();
      }
    },
    options,
  );
  window.addEventListener(
    'lostpointercapture',
    (event) => {
      if (pointer === event.pointerId && gesture?.contact?.capture === event.target) {
        cancel();
      }
    },
    options,
  );
  window.addEventListener('blur', cancel, { signal: abort.signal });
  window.addEventListener(
    'keydown',
    (event) => {
      // A modifier alone does not interrupt the handoff to the map.
      if (event.getModifierState(event.key)) {
        return;
      }
      const interrupted = focus.cancel();
      if (event.key === 'Escape' && (gesture || pointer !== undefined || interrupted)) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    },
    options,
  );
  window.addEventListener('wheel', () => focus.cancel(), { ...options, passive: true });
  surface.addEventListener('blur', refresh, options);
  window.addEventListener(
    'focusin',
    (event) => {
      if (event.target !== surface) {
        focus.cancel();
      }
    },
    options,
  );
  let afterResize: number | undefined;
  const observer = new ResizeObserver((entries) => {
    if (entries.some((entry) => entry.target === view.card)) {
      view.invalidateCardMetrics();
    }
    refresh();
    // The engine confirms the live size after observer delivery. A resize
    // withdrawn in the same task can leave the original frame valid without
    // a new submission. Recheck once after that measurement.
    if (!available?.ready && !abort.signal.aborted) {
      window.clearTimeout(afterResize);
      afterResize = window.setTimeout(refresh, 0);
    }
  });
  observer.observe(surface);
  observer.observe(layer);
  observer.observe(view.card);
  observer.observe(view.panel);
  observer.observe(view.hud);
  window.addEventListener('resize', refresh, options);
  const stop = session.watchPresentation(visit, {
    frame() {
      lastFrameId = engine.getStats().frameId;
      lastFocused = engine.interaction.focusedId;
      lastSelected = selectedId();
      clearedHover = false;
      refresh();
      // The engine reports idle only after all frame listeners return.
      const write = gesture?.pending;
      if (write) {
        queueMicrotask(() => confirm(write));
      }
      focus.presented();
    },
    interaction() {
      focus.interaction();
      const current = engine.interaction.hoveredId;
      const hoverChanged = hover !== current;
      if (hoverChanged) {
        clearedHover = current === null;
        hover = current;
      }
      const currentFocused = engine.interaction.focusedId;
      const currentSelected = selectedId();
      const selectionOrFocusChanged =
        currentFocused !== lastFocused || currentSelected !== lastSelected;
      lastFocused = currentFocused;
      lastSelected = currentSelected;
      // During frame publication, interaction flushes right before onFrame;
      // let frame() perform the single Read-Compute-Write pass without reflow.
      // A pure hover change also leaves the overlay unaffected and schedules
      // a WebGL frame of its own, so avoid redundant outside-RAF draws.
      if (engine.getStats().frameId === lastFrameId && (!hoverChanged || selectionOrFocusChanged)) {
        refresh();
      }
    },
    focusChanged: focus.focusChanged,
  });
  return {
    refresh,
    display(next: OverlayDisplay) {
      overlay = next;
      assets = next.assetsOpen ? view.panel : null;
      view.invalidateCardMetrics();
      if (assets && gesture && !gesture.contact && !gesture.pending) {
        return cancel();
      }
      refresh();
    },
    cancel,
    add(id: string | null) {
      const before = read();
      cancel();
      const frame = view.read();
      // The mounted button names the requested target. A subscriber may
      // change the selection before React commits or during the hit check.
      if (
        !id ||
        !frame ||
        selected(frame, true) !== id ||
        view.read() !== frame ||
        selectedId() !== id
      ) {
        return;
      }
      if (!before.enabled || read() !== before) {
        return;
      }
      const { fixedTargets, source } = before;
      const nextTargets = fixedTargets.includes(id) ? fixedTargets : [...fixedTargets, id].sort();
      const switched = source.kind !== 'fixed';
      if (
        (!switched && nextTargets === fixedTargets) ||
        save(
          before,
          { source: { kind: 'fixed' }, fixedTargets: nextTargets },
          () => selectedId() === id,
        )
      ) {
        callbacks.onClearFocusedMatch();
        announce('Linked ' + id + '.');
      }
    },
    arm(next: Mode) {
      const close = gesture?.kind === next && !gesture.pending;
      const before = read();
      cancel();
      if (close) {
        return;
      }
      const frame = stable();
      if (pointers.count || !frame || read() !== before || !canEdit(next)) {
        return;
      }
      gesture = { kind: next, pose: frame.view, bounds: surface.getBoundingClientRect() };
      announce(
        next === 'box'
          ? 'Drag a box around node centers. Esc cancels.'
          : 'Choose a point on the map. Esc cancels.',
      );
      callbacks.revealMap();
      refresh();
    },
    center() {
      const before = read();
      cancel();
      const frame = stable();
      if (!frame || pointers.count || !canEdit('place')) {
        return;
      }
      const { centerU: u, centerV: v, widthCss, heightCss } = frame.view;
      const center = { x: widthCss / 2, y: heightCss / 2 };
      if (
        !within(view.area(frame, assets), center) ||
        !engine.pickPresented(frame.id, center.x, center.y)
      ) {
        announce('Center unavailable.');
        return;
      }
      if (view.read() !== frame || read() !== before || gesture) {
        return;
      }
      finish(frame, 'place', () => {
        if (save(before, { placement: { kind: 'map', u, v } }, () => gesture === null)) {
          announce('Placed at the center.');
        }
      });
    },
    focus(id: string) {
      const current = read();
      // The store commits synchronously. React can still expose a button
      // from the previous target set until the end of the current event.
      if (
        !current.enabled ||
        overlay?.question !== current ||
        !overlay.authorizedIds.includes(id)
      ) {
        return;
      }
      const hadGesture = gesture !== null || pointer !== undefined;
      if (hadGesture) {
        end();
      }
      if (!view.read() || read() !== current) {
        refresh();
        return;
      }
      focus.revealMatch(id);
      if (hadGesture) {
        refresh();
      }
    },
    openRegion,
    dispose(this: void) {
      abort.abort();
      focus.cancel(false);
      end();
      view.dispose();
      stop();
      observer.disconnect();
      window.clearTimeout(afterResize);
    },
  };
}
