import { createViewportCamera, type CameraView, type ScreenPoint } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { inside, type Frame } from './anchors.js';
import type { Question } from './state.js';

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

  function clipToMap(widthCss: number, assets: HTMLElement | null) {
    // Specimens use transparent windows onto the same canvas. Leave
    // the whole strip clear, including the space between its previews.
    if (!assets) {
      layer.style.clipPath = '';
      return widthCss;
    }
    const rect = surface.getBoundingClientRect();
    const edge = assets.getBoundingClientRect().left - rect.left;
    const visible = rect.width ? Math.max(0, Math.min(1, edge / rect.width)) : 0;
    layer.style.clipPath = 'inset(0 ' + (100 - 100 * visible) + '% 0 0)';
    return widthCss * visible;
  }

  function positionCard(
    { camera }: Frame,
    { placement, column, orientation }: Question,
    drag: ScreenPoint | null,
    right: number,
  ) {
    // The marker rotates around this point. Use it for both DOM and SVG,
    // even while a CSS transform collapses the host to zero visual size.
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
      if (origin.x < 0 && origin.x >= -error) {
        origin.x = 0;
      }
      if (origin.y < 0 && origin.y >= -error) {
        origin.y = 0;
      }
    } else {
      origin.x = 54;
      origin.y = Math.min(column ? 148 : 100, Math.max(66, heightCss - 88));
    }
    const { x, y } = origin;
    pin.hidden = !drag && (!inside(camera, origin) || x >= right);
    if (pin.hidden) {
      return;
    }

    // Turn the action into the available space. The equal and opposite
    // translation of the handle keeps its center on the same ground point.
    const width = card.offsetWidth;
    // Clip paths do not remove the action from the tab order. Withdraw
    // the whole pin if the exposed strip cannot accommodate the card.
    if (!drag && right < widthCss && right < width) {
      pin.hidden = true;
      return;
    }
    const half = card.offsetHeight / 2;
    const left = x > right / 2 && x + width > right;
    const up = y > heightCss / 2 && y + half + width / 2 > heightCss;
    const shift = Math.max(half + 4 - y, 0) - Math.max(y + half + 4 - heightCss, 0);
    // A vertical move in screen space follows a 1:2 slope inside a tilted card.
    const across = orientation === 'isometric' ? (left ? -0.5 : 0.5) * Math.abs(shift) : 0;
    pin.style.left = (x * 100) / widthCss + '%';
    pin.style.top = (y * 100) / heightCss + '%';
    pin.toggleAttribute('data-lower', y > heightCss / 2);
    pin.toggleAttribute('data-left', left);
    pin.toggleAttribute('data-reverse', left !== up);
    pin.style.setProperty('--shift-x', across + 'px');
    pin.style.setProperty('--shift-y', shift + 'px');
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
    positionCard(frame, question, drag, clipToMap(camera.widthCss, assets));
    if (focused && !pin.hidden) {
      const rect = surface.getBoundingClientRect();
      const x = rect.left + (focused.x * rect.width) / camera.widthCss;
      const y = rect.top + (focused.y * rect.height) / camera.heightCss;
      const covers = (bounds: DOMRect) =>
        x >= bounds.left - 8 &&
        x <= bounds.right + 8 &&
        y >= bounds.top - 8 &&
        y <= bounds.bottom + 8;
      if (
        covers(card.getBoundingClientRect()) ||
        (question.column && covers(columnPanel.getBoundingClientRect()))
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
    svg.style.visibility = inside(camera, origin) ? '' : 'hidden';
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
