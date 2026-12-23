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
  let linkedFrame: Frame | undefined;
  let linkedTargets: readonly string[] | undefined;
  let last: Frame | undefined;
  let alive = true;

  function read(): Frame | null {
    if (!alive) {
      return null;
    }
    const view = engine.getPresentedCamera();
    if (!alive || !view || !visit.current(view.frameId)) {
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

  function origin(frame: Frame) {
    const rect = marker.getBoundingClientRect();
    return local(frame, rect.left + rect.width / 2, rect.top + rect.height / 2);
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

  function draw(
    frame: Frame,
    question: Question,
    showLines: boolean,
    drag: ScreenPoint | null,
    focused: ScreenPoint | null,
  ) {
    const { camera } = frame;
    const rect = surface.getBoundingClientRect();
    const parent = layer.parentElement!.getBoundingClientRect();
    if (!rect.width || !rect.height || !parent.width || !parent.height) {
      layer.hidden = true;
      return;
    }
    layer.hidden = false;
    // The overlay and canvas are siblings. Keep all geometry in the surface's
    // CSS space even when the host offsets or scales its drawing area.
    layer.style.left = ((rect.left - parent.left) * 100) / parent.width + '%';
    layer.style.top = ((rect.top - parent.top) * 100) / parent.height + '%';
    layer.style.width = (rect.width * 100) / parent.width + '%';
    layer.style.height = (rect.height * 100) / parent.height + '%';
    const { placement, column } = question;
    const point =
      drag ??
      (!column && placement.kind === 'map'
        ? camera.project(placement.u, placement.v, 0, { x: 0, y: 0 })
        : null);
    pin.hidden = !!point && !drag && !inside(camera, point);
    layer.style.visibility = '';
    if (!pin.hidden) {
      pin.style.left = point ? (point.x * 100) / camera.widthCss + '%' : '54px';
      pin.style.top = point ? (point.y * 100) / camera.heightCss + '%' : column ? '148px' : '100px';
      if (focused) {
        const x = rect.left + (focused.x * rect.width) / camera.widthCss;
        const y = rect.top + (focused.y * rect.height) / camera.heightCss;
        const covers = (bounds: DOMRect) =>
          x >= bounds.left - 8 &&
          x <= bounds.right + 8 &&
          y >= bounds.top - 8 &&
          y <= bounds.bottom + 8;
        if (
          covers(card.getBoundingClientRect()) ||
          (column && covers(columnPanel.getBoundingClientRect()))
        ) {
          layer.style.visibility = 'hidden';
        }
      }
    }
    if (!showLines || pin.hidden || !question.targets.length) {
      if (lines.size) {
        svg.replaceChildren();
        lines.clear();
      }
      return;
    }
    const from = origin(frame);
    svg.style.visibility = inside(camera, from) ? '' : 'hidden';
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
        return;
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
      line.x1.baseVal.value = from.x;
      line.y1.baseVal.value = from.y;
      line.x2.baseVal.value = to.x;
      line.y2.baseVal.value = to.y;
    }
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
    marker,
    field,
    box,
    hide() {
      layer.hidden = true;
      svg.replaceChildren();
      lines.clear();
    },
    dispose() {
      alive = false;
    },
  };
}

export type Presentation = ReturnType<typeof presentation>;
