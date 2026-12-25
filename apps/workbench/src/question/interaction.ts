import type { CameraView, ScreenPoint } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { ground, within, type Frame } from './anchors.js';
import { targetFocus } from './focus.js';
import { presentation, samePose } from './presentation.js';
import type { Question } from './state.js';

type Mode = 'box' | 'place';
export interface Availability {
  ready: boolean;
  add: string | null;
  mode: Mode | null;
}

interface Gesture {
  kind: Mode | 'drag';
  pose: CameraView;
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
  {
    read,
    save,
  }: { read: () => Question; save: (before: Question, patch: Partial<Question>) => boolean },
  revealMap: () => void,
  setAvailable: (state: Availability) => void,
  notify: (message: string) => void,
) {
  const { engine, surface, pointers } = session;
  const { anchors } = visit;
  const view = presentation(session, visit, layer);
  const focus = targetFocus(session, visit, view, revealMap, notify);
  const { field, marker, box } = view;
  const abort = new AbortController();
  const options = { signal: abort.signal, capture: true };
  // Draw what React has committed. Commands read the latest accepted edit,
  // even if the previous buttons are still mounted.
  let question: Question;
  let lines = false;
  let assets: HTMLElement | null = null;
  let available: Availability | undefined;
  let gesture: Gesture | null = null;
  let pointer: number | undefined;
  let hover = engine.interaction.hoveredId;
  let clearedHover = false;

  let candidate: { frame: Frame; id: string; point: ScreenPoint | null } | undefined;

  function selectedId() {
    const ids = engine.interaction.selection;
    return ids.length === 1 ? ids[0] : null;
  }

  function selected(frame: Frame, verify = false) {
    const id = selectedId();
    if (!id) {
      return null;
    }
    // Resizing the caption can trigger an observation on every drag step.
    // Recheck the visible area, but reuse the hit until the frame or ID changes.
    if (verify || candidate?.frame !== frame || candidate.id !== id) {
      const point = anchors.exact(frame, id);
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
    field.hidden = box.hidden = true;
    view.card.inert = false;
    if (held !== undefined && capture?.hasPointerCapture(held)) {
      capture.releasePointerCapture(held);
    }
  }

  function draw(frame: Frame) {
    const id = focus.marker(frame.camera);
    const target = id && anchors.exact(frame, id);
    return view.draw(frame, question, lines, gesture?.drag ?? null, target || null, assets);
  }

  function canEdit(kind: Gesture['kind']) {
    const current = read();
    return current.enabled && (kind === 'box' || !current.column);
  }

  function matches(frame: Frame, action: Gesture) {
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
      samePose(frame.camera, action.pose) &&
      !engine.getStats().detailTransition &&
      view.unchanged(frame)
    );
  }

  function mapChanged() {
    end();
    notify('Map changed. Try again.');
  }

  function refresh() {
    if (abort.signal.aborted || !question) {
      return;
    }
    const frame = transforming ? null : view.read();
    const selection = frame && selected(frame);
    if (abort.signal.aborted) {
      return;
    }
    if (gesture && frame && !matches(frame, gesture)) {
      mapChanged();
    }
    const ready = !!frame && draw(frame);
    if (abort.signal.aborted) {
      return;
    }
    if (!ready) {
      if (gesture) {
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
      setAvailable(available);
    }
  }

  function cancel() {
    focus.cancel();
    if (gesture || pointer !== undefined) {
      end();
      notify('Cancelled.');
    }
    refresh();
  }

  function stable() {
    const action = gesture;
    const held = pointer;
    const frame = view.read();
    const stats = engine.getStats();
    if (held !== pointer || action !== gesture) {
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
      notify('Wait for a stable map.');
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
      notify('Cancelled.');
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
    const drag = target === marker && !question.column;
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
      ? { kind: 'drag', pose: frame.camera, bounds: surface.getBoundingClientRect() }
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
    gesture = action;
    gesture.contact = {
      start,
      capture,
      offset: { x: anchor.x - start.x, y: anchor.y - start.y },
    };
    capture.setPointerCapture(pointerId);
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

  function finish(frame: Frame, kind: Gesture['kind'], write: () => void) {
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
        pose: frame.camera,
        bounds: surface.getBoundingClientRect(),
        pending: write,
      };
      notify('Wait for a stable map.');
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
    const targets = kind === 'box' ? anchors.inBox(frame, start, at, area) : null;
    if (!accepted || contactFrame(action) !== frame) {
      if (action === gesture) {
        cancel();
      }
      return;
    }
    finish(frame, kind, () => {
      if (targets) {
        if (!targets.length) {
          notify('No visible centers.');
        } else if (save(before, { targets })) {
          notify(
            targets.length === 1 ? 'Linked one target.' : 'Linked ' + targets.length + ' targets.',
          );
        }
      } else {
        // A release can be the first event at the new point.
        if (save(before, { placement: ground(frame.camera, anchor) })) {
          focus.releaseMarker();
          notify('Placed on the map.');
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
  const observer = new ResizeObserver(() => {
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
  // A translation or scale can move the host relative to Assets without
  // changing any layout size or submitting a new frame.
  const host = session.host;
  const root = host.parentElement!;
  const geometrySources = [host, root];
  // An inherited value can move the host for the duration of a transition
  // on its parent. Only wait for motion that sends CSS end or cancel events.
  function moving(element: HTMLElement) {
    return element.getAnimations().some((animation) => {
      if (animation.playState !== 'running') {
        return false;
      }
      return (
        animation instanceof CSSTransition ||
        (animation instanceof CSSAnimation && animation.effect?.getTiming().iterations !== Infinity)
      );
    });
  }
  let transforming = geometrySources.some(moving);
  function geometryChanged() {
    transforming = geometrySources.some(moving);
    refresh();
  }
  const transform = new MutationObserver(geometryChanged);
  for (const element of geometrySources) {
    // Attribute selectors can move the host just like a class or inline style.
    transform.observe(element, { attributes: true });
  }
  function motionChanged(event: Event) {
    if (event.target === host || event.target === root) {
      geometryChanged();
    }
  }
  for (const event of [
    'transitionrun',
    'transitionend',
    'transitioncancel',
    'animationstart',
    'animationend',
    'animationcancel',
  ]) {
    root.addEventListener(event, motionChanged, options);
  }
  window.addEventListener('resize', geometryChanged, options);
  const stop = session.watchPresentation(visit, {
    frame() {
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
      if (hover !== current) {
        clearedHover = current === null;
        hover = current;
      }
      refresh();
    },
    focusChanged: focus.focusChanged,
  });
  return {
    display(next: Question, showLines: boolean, panel: HTMLElement | null) {
      question = next;
      lines = showLines;
      assets = panel;
      view.watchMessages(observer);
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
      const { targets } = before;
      if (targets.includes(id) || save(before, { targets: [...targets, id].sort() })) {
        notify('Linked ' + id + '.');
      }
    },
    arm(next: Mode) {
      const close = gesture?.kind === next && !gesture.pending;
      const before = read();
      cancel();
      const frame = stable();
      if (close || pointers.count || !frame || read() !== before || !canEdit(next)) {
        return;
      }
      gesture = { kind: next, pose: frame.camera, bounds: surface.getBoundingClientRect() };
      view.card.inert = true;
      field.hidden = false;
      notify(
        next === 'box'
          ? 'Drag a box around node centers. Esc cancels.'
          : 'Choose a point on the map. Esc cancels.',
      );
      revealMap();
      refresh();
    },
    center() {
      const before = read();
      cancel();
      const frame = stable();
      if (!frame || pointers.count || !canEdit('place')) {
        return;
      }
      const { centerU: u, centerV: v, widthCss, heightCss } = frame.camera;
      const center = { x: widthCss / 2, y: heightCss / 2 };
      if (
        !within(view.area(frame, assets), center) ||
        !engine.pickPresented(frame.id, center.x, center.y)
      ) {
        notify('Center unavailable.');
        return;
      }
      if (view.read() !== frame || read() !== before || gesture) {
        return;
      }
      finish(frame, 'place', () => {
        if (save(before, { placement: { kind: 'map', u, v } })) {
          notify('Placed at the center.');
        }
      });
    },
    focus(id: string) {
      const current = read();
      if (!current.enabled || !current.targets.includes(id)) {
        return;
      }
      if (gesture || pointer !== undefined) {
        end();
      }
      focus.request(id);
      refresh();
    },
    dispose(this: void) {
      abort.abort();
      focus.cancel(false);
      view.dispose();
      stop();
      observer.disconnect();
      transform.disconnect();
      window.clearTimeout(afterResize);
      end();
    },
  };
}
