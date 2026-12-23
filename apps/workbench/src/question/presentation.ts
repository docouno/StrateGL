import { createViewportCamera, type CameraView, type ScreenPoint } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import type { Frame } from './anchors.js';
import type { Question } from './state.js';

type Area = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

export function within({ left, top, right, bottom }: Area, { x, y }: ScreenPoint) {
  return x >= left && y >= top && x < right && y < bottom;
}

function overlaps(a: Area, b: Area) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function samePose(a: CameraView, b: CameraView) {
  return (
    a.mode === b.mode &&
    a.zoom === b.zoom &&
    a.centerU === b.centerU &&
    a.centerV === b.centerV &&
    a.widthCss === b.widthCss &&
    a.heightCss === b.heightCss
  );
}

export function presentation(session: WorkbenchSession, visit: QuestionVisit, layer: HTMLElement) {
  const { engine, surface } = session;
  const root = session.host.parentElement!;
  const panel = root.querySelector<HTMLElement>('.panel')!;
  const hud = root.querySelector<HTMLElement>('.perf-hud')!;
  const brand = root.querySelector<HTMLElement>('.brand')!;
  const pin = layer.querySelector<HTMLElement>('.question-pin')!;
  const card = layer.querySelector<HTMLElement>('.question-card')!;
  const columnPanel = layer.querySelector<HTMLElement>('.question-column')!;
  const marker = layer.querySelector<HTMLElement>('.question-marker')!;
  const field = layer.querySelector<HTMLElement>('.question-field')!;
  const box = layer.querySelector<HTMLElement>('.question-box')!;
  const svg = layer.querySelector('svg')!;
  const lines = new Map<string, SVGLineElement>();
  const ends = new Map<string, ScreenPoint>();
  const origin = { x: 0, y: 0 };
  let linkedFrame: Frame | undefined;
  let linkedTargets: readonly string[] | undefined;
  let last: Frame | undefined;
  let alive = true;

  function read(): Frame | null {
    if (!alive) {
      return null;
    }
    const view = engine.getPresentedCamera();
    if (!alive || !view || view.frameId <= session.sceneFrameId || !visit.ownsScene()) {
      return null;
    }
    if (last?.id !== view.frameId) {
      const camera = last && samePose(last.camera, view) ? last.camera : createViewportCamera(view);
      last = { engine, camera, id: view.frameId };
    }
    return last;
  }

  function local(frame: Frame, clientX: number, clientY: number) {
    const rect = surface.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) * frame.camera.widthCss) / rect.width,
      y: ((clientY - rect.top) * frame.camera.heightCss) / rect.height,
    };
  }

  function client({ camera }: Frame, point: ScreenPoint) {
    const rect = surface.getBoundingClientRect();
    return {
      x: rect.left + (point.x * rect.width) / camera.widthCss,
      y: rect.top + (point.y * rect.height) / camera.heightCss,
    };
  }

  function covered(point: ScreenPoint) {
    return (
      within(panel.getBoundingClientRect(), point) || within(hud.getBoundingClientRect(), point)
    );
  }

  function alignFeedback({ x, y }: ScreenPoint) {
    pin.toggleAttribute('data-right', x > window.innerWidth / 2);
    pin.toggleAttribute('data-lower', y > window.innerHeight / 2);
  }

  // A camera command can precede its submission. Compare its basis, but
  // always use the presented camera itself to place the question.
  function unchanged({ camera }: Frame) {
    const { centerU, centerV } = camera;
    for (const u of [centerU, centerU + 1]) {
      const current = engine.project(u, centerV, 0, { x: 0, y: 0 });
      const shown = camera.project(u, centerV, 0, { x: 0, y: 0 });
      if (current.x !== shown.x || current.y !== shown.y) {
        return false;
      }
    }
    return true;
  }

  // Express the portion of the map exposed in the window in the same
  // local CSS coordinates as the camera. Assets shares the canvas.
  function area({ camera, id }: Frame, assets?: HTMLElement | null): Area {
    const rect = surface.getBoundingClientRect();
    if (
      !rect.width ||
      !rect.height ||
      !surface.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ) {
      return { left: 0, top: 0, right: 0, bottom: 0 };
    }
    const edge = Math.min(window.innerWidth, assets?.getBoundingClientRect().left ?? Infinity);
    const { widthCss, heightCss } = camera;
    return {
      left: Math.max(0, (-rect.left * widthCss) / rect.width),
      top: Math.max(0, (-rect.top * heightCss) / rect.height),
      right: Math.min(
        widthCss,
        session.previewEdge(id),
        ((edge - rect.left) * widthCss) / rect.width,
      ),
      bottom: Math.min(heightCss, ((window.innerHeight - rect.top) * heightCss) / rect.height),
    };
  }

  function positionCard(
    { camera }: Frame,
    { placement, column, orientation, size }: Question,
    drag: ScreenPoint | null,
    visible: Area,
  ) {
    // The marker rotates around this point. Use it for both DOM and SVG.
    const { widthCss, heightCss } = camera;
    if (drag) {
      origin.x = drag.x;
      origin.y = drag.y;
    } else if (!column && placement.kind === 'map') {
      camera.project(placement.u, placement.v, 0, origin);
      // Adding the ground offset to a distant center loses precision.
      // Bound the round trip in CSS pixels, for the saved marker only.
      const error = Math.min(
        1 / 64,
        4 *
          Number.EPSILON *
          (widthCss +
            heightCss +
            camera.zoom * (Math.abs(camera.centerU) + Math.abs(camera.centerV))),
      );
      if (origin.x < visible.left && origin.x >= visible.left - error) {
        origin.x = visible.left;
      }
      if (origin.y < visible.top && origin.y >= visible.top - error) {
        origin.y = visible.top;
      }
    } else if (orientation === 'isometric' && size === 'card' && heightCss < 236) {
      // Let the caption run between the bottom-left HUD and top-right drawer.
      origin.x = 88;
      origin.y = heightCss / 2 - 24;
    } else {
      origin.x = 54;
      origin.y = Math.min(column ? 148 : 100, Math.max(66, heightCss - 88));
    }
    const { x, y } = origin;
    pin.hidden = !drag && !within(visible, origin);
    if (pin.hidden) {
      return;
    }

    // Turn the action into the available space. The equal and opposite
    // translation of the handle keeps its center on the same ground point.
    const width = card.offsetWidth;
    // Clip paths do not remove the action from the tab order. Withdraw
    // the whole pin if the exposed strip cannot accommodate the card.
    const { right, bottom } = visible;
    const half = card.offsetHeight / 2;
    if (!drag && (right - visible.left < width || bottom - visible.top < half * 2)) {
      pin.hidden = true;
      return;
    }
    const left = x - visible.left > right - x && x + width > right;
    const up = y - visible.top > bottom - y && y + half + width / 2 > bottom;
    const shift = Math.max(visible.top + half + 4 - y, 0) - Math.max(y + half + 4 - bottom, 0);
    // A vertical move in screen space follows a 1:2 slope inside a tilted card.
    const across = orientation === 'isometric' ? (left ? -0.5 : 0.5) * Math.abs(shift) : 0;
    pin.style.left = (x * 100) / widthCss + '%';
    pin.style.top = (y * 100) / heightCss + '%';
    pin.toggleAttribute('data-left', left);
    pin.toggleAttribute('data-reverse', left !== up);
    pin.style.setProperty('--shift-x', across + 'px');
    pin.style.setProperty('--shift-y', shift + 'px');
    // Keep the action below the tools even on keyboard focus. A modal
    // dialog can temporarily own the hit, so compare the actual rectangles.
    const action = card.lastElementChild as HTMLElement;
    const rect = action.getBoundingClientRect();
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const bounds = card.getBoundingClientRect();
    const overTitle = overlaps(bounds, brand.getBoundingClientRect());
    action.inert = !!drag || covered(center);
    pin.toggleAttribute('data-over-title', overTitle);
    alignFeedback(center);
    return bounds;
  }

  function draw(
    frame: Frame,
    question: Question,
    showLines: boolean,
    drag: ScreenPoint | null,
    focused: ScreenPoint | null,
    assets: HTMLElement | null,
  ) {
    const { camera } = frame;
    layer.hidden = false;
    layer.style.visibility = '';
    const visible = area(frame, assets);
    layer.style.clipPath =
      visible.right < camera.widthCss
        ? 'inset(0 ' + (100 - (100 * Math.max(0, visible.right)) / camera.widthCss) + '% 0 0)'
        : '';
    const bounds = positionCard(frame, question, drag, visible);
    columnPanel.hidden = !question.column || pin.hidden;
    if (focused) {
      const { x, y } = client(frame, focused);
      const target = { left: x - 8, right: x + 8, top: y - 8, bottom: y + 8 };
      const message = root.querySelector(':scope > .question-message');
      if (message && overlaps(target, message.getBoundingClientRect())) {
        alignFeedback({ x, y });
        if (bounds && overlaps(bounds, message.getBoundingClientRect())) {
          layer.style.visibility = 'hidden';
        }
      }
      if (
        (bounds && overlaps(target, bounds)) ||
        (!columnPanel.hidden && overlaps(target, columnPanel.getBoundingClientRect()))
      ) {
        layer.style.visibility = 'hidden';
      }
    }
    if (!showLines || pin.hidden || !question.targets.length) {
      if (lines.size) {
        svg.replaceChildren();
        lines.clear();
      }
      return true;
    }
    svg.style.visibility = within(visible, origin) ? '' : 'hidden';
    // Dragging or changing the card on a stationary map only moves the origins.
    if (linkedFrame !== frame || linkedTargets !== question.targets) {
      ends.clear();
      for (const id of question.targets) {
        const to = visit.anchors.exact(frame, id);
        if (to) {
          ends.set(id, to);
        }
      }
      if (read() !== frame) {
        return false;
      }
      linkedFrame = frame;
      linkedTargets = question.targets;
    }
    svg.setAttribute('viewBox', '0 0 ' + camera.widthCss + ' ' + camera.heightCss);
    for (const [id, line] of lines) {
      if (!ends.has(id)) {
        line.remove();
        lines.delete(id);
      }
    }
    for (const [id, to] of ends) {
      let line = lines.get(id);
      // The window can move relative to either end on the same frame.
      if (!within(visible, to)) {
        line?.remove();
        lines.delete(id);
        continue;
      }
      if (!line) {
        line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.dataset.target = id;
        svg.append(line);
        lines.set(id, line);
      }
      line.x1.baseVal.value = origin.x;
      line.y1.baseVal.value = origin.y;
      line.x2.baseVal.value = to.x;
      line.y2.baseVal.value = to.y;
    }
    return true;
  }

  function outline({ camera }: Frame, a: ScreenPoint, b: ScreenPoint) {
    box.hidden = false;
    box.style.left = (Math.min(a.x, b.x) * 100) / camera.widthCss + '%';
    box.style.top = (Math.min(a.y, b.y) * 100) / camera.heightCss + '%';
    box.style.width = (Math.abs(a.x - b.x) * 100) / camera.widthCss + '%';
    box.style.height = (Math.abs(a.y - b.y) * 100) / camera.heightCss + '%';
  }

  return {
    read,
    area,
    panel,
    hud,
    exposed(frame: Frame, point: ScreenPoint) {
      const at = client(frame, point);
      return !covered(at) && !within(brand.getBoundingClientRect(), at);
    },
    unchanged,
    local,
    origin,
    draw,
    outline,
    card,
    marker,
    field,
    box,
    hide() {
      layer.hidden = true;
      svg.replaceChildren();
      lines.clear();
      ends.clear();
      linkedFrame = linkedTargets = undefined;
    },
    dispose() {
      alive = false;
    },
  };
}

export type Presentation = ReturnType<typeof presentation>;
