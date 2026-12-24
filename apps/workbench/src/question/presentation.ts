import { createViewportCamera, type CameraView, type ScreenPoint } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { projectionError, within, type Area, type Frame } from './anchors.js';
import type { Question } from './state.js';

type VisibleMap = Area & { scaleX: number; scaleY: number };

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
  let feedback: HTMLElement | null = null;
  let notice: HTMLElement | null = null;
  let linkedFrame: Frame | undefined;
  let linkedTargets: readonly string[] | undefined;
  let last: Frame | undefined;
  let alive = true;

  function read(): Frame | null {
    // Resolving the fragment can change the surface or close the question.
    if (!alive || !visit.ownsScene()) {
      return null;
    }
    const view = engine.getPresentedCamera();
    if (!alive || !view || view.frameId <= session.sceneFrameId) {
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
      within(panel.getBoundingClientRect(), point) ||
      within(hud.getBoundingClientRect(), point) ||
      (!!notice && within(notice.getBoundingClientRect(), point))
    );
  }

  function alignFeedback(bounds: Area | undefined, target: Area | undefined) {
    if (!feedback?.childElementCount) {
      return;
    }
    // The map can be scaled independently of the feedback. Check both
    // extents in window coordinates before exposing a click-through status.
    const element = feedback;
    const gap = window.innerHeight < 480 || window.innerWidth < 300 ? 4 : 16;
    const tools = panel.getBoundingClientRect();
    const stats = hud.getBoundingClientRect();
    const error = notice?.getBoundingClientRect();
    function place(card: Area | undefined, limit = '') {
      element.style.maxWidth = limit;
      const { width, height } = element.getBoundingClientRect();
      const right = window.innerWidth - width - gap;
      const bottom = window.innerHeight - height;
      const middle = bottom / 2;
      function fit(left: number, top: number) {
        const box = { left, top, right: left + width, bottom: top + height };
        if (
          top < 0 ||
          box.bottom > window.innerHeight ||
          overlaps(box, tools) ||
          overlaps(box, stats) ||
          (error && overlaps(box, error)) ||
          (target && overlaps(box, target)) ||
          (card && overlaps(box, card))
        ) {
          return;
        }
        return box;
      }
      const slot =
        fit(right, bottom - gap) ??
        fit(gap, middle) ??
        fit(right, middle) ??
        fit(right, tools.bottom + gap) ??
        fit(gap, gap) ??
        fit(right, bottom);
      if (slot || !card || !field.hidden) {
        element.style.left = (slot?.left ?? right) + 'px';
        element.style.top =
          (slot?.top ?? (target && target.bottom > bottom ? middle : bottom)) + 'px';
      }
      return slot;
    }
    const slot = place(bounds);
    if (slot || !bounds || !field.hidden) {
      return slot;
    }
    // A wrapped status can fit beside a tilted card. Its height changes
    // with its width, so check the same clearances again after wrapping.
    const natural = element.offsetWidth;
    const side = Math.max(bounds.left, window.innerWidth - bounds.right);
    for (const edge of [tools.left, side]) {
      const width = Math.floor(edge - gap);
      if (width > 0 && width < natural) {
        const wrapped = place(bounds, width + 'px');
        if (wrapped) {
          return wrapped;
        }
      }
    }
    // The confirmed target and feedback have priority over the card.
    layer.style.visibility = 'hidden';
    return place(undefined);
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
  function area({ camera, id }: Frame, assets?: HTMLElement | null): VisibleMap {
    const rect = surface.getBoundingClientRect();
    if (
      !rect.width ||
      !rect.height ||
      !surface.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ) {
      return { left: 0, top: 0, right: 0, bottom: 0, scaleX: 1, scaleY: 1 };
    }
    const edge = Math.min(window.innerWidth, assets?.getBoundingClientRect().left ?? Infinity);
    const { widthCss, heightCss } = camera;
    // Match the operation order in local() so clicks on included edges
    // round to the same coordinates as the edges themselves.
    return {
      scaleX: widthCss / rect.width,
      scaleY: heightCss / rect.height,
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
    frame: Frame,
    { placement, column, orientation, size }: Question,
    drag: ScreenPoint | null,
    visible: VisibleMap,
  ) {
    // The marker rotates around this point. Use it for both DOM and SVG.
    const { camera } = frame;
    const { widthCss, heightCss } = camera;
    const { left: start, top, right, bottom, scaleX, scaleY } = visible;
    const room = (right - start) / scaleX;
    const height = (bottom - top) / scaleY;
    const tilted = orientation === 'isometric';
    const columnY = 148;
    const short = height < 2 * columnY;
    const diagonal = tilted && size === 'card' && short;
    layer.toggleAttribute('data-short', short);
    if (drag) {
      origin.x = drag.x;
      origin.y = drag.y;
    } else if (!column && placement.kind === 'map') {
      camera.project(placement.u, placement.v, 0, origin);
      // Adding the ground offset to a distant center loses precision.
      // Bound the round trip in CSS pixels, for the saved marker only.
      const error = projectionError(camera, 4);
      if (origin.x < visible.left && origin.x >= visible.left - error) {
        origin.x = visible.left;
      }
      if (origin.y < visible.top && origin.y >= visible.top - error) {
        origin.y = visible.top;
      }
    } else {
      // Automatic placement is relative to the visible corner of the map.
      // On short maps the drawer and HUD leave a diagonal gap in the middle.
      const offset = Math.min(column ? columnY : 100, height / 2);
      origin.x = start + 54 * scaleX;
      origin.y = top + (diagonal ? height / 2 : offset) * scaleY;
    }
    pin.hidden = !drag && !within(visible, origin);
    if (pin.hidden) {
      return;
    }

    // Keep the action and handle in screen pixels. Only their origin
    // and the line endpoints follow a transform of the drawing area.
    pin.style.scale = scaleX === 1 && scaleY === 1 ? '' : scaleX + ' ' + scaleY;
    if (column) {
      const gap = short ? 50 : 70;
      columnPanel.style.scale = pin.style.scale;
      columnPanel.style.left = start + 16 * scaleX + 'px';
      columnPanel.style.top = top + gap * scaleY + 'px';
      columnPanel.style.width = Math.max(0, room - 32) + 'px';
      columnPanel.style.height = Math.max(0, height - 2 * gap) + 'px';
    }
    pin.toggleAttribute('data-compact', room < 400 || short);
    const automatic = !drag && (column || placement.kind === 'auto');
    const handle = marker.offsetWidth;
    const action = card.lastElementChild as HTMLElement;
    // A placed handle cannot move to make room for the label.
    const space = automatic
      ? room - handle
      : Math.max(origin.x - start, right - origin.x) / scaleX - handle / 2;
    action.style.maxWidth = size === 'card' ? Math.max(0, space) + 'px' : '';
    const width = card.offsetWidth;
    const cardHeight = card.offsetHeight;
    // Let an unbreakable word borrow space from the grip. The grip's
    // center must still be a drag target.
    const extra = Math.max(0, width - handle - Math.ceil(space));
    // At a 2:1 tilt, a local (x, y) contributes (2x - y) / sqrt(5)
    // across the map. Include both corners when fitting the whole card.
    const sin = tilted ? 1 / Math.sqrt(5) : 0;
    const cos = tilted ? 2 * sin : 1;
    const span = Math.ceil(width * cos + cardHeight * sin);
    const rise = Math.ceil(width * sin + cardHeight * cos);
    // Keep measuring the card while it cannot fit. A smaller font can
    // restore it without any change to the map, the drawer or the window.
    pin.toggleAttribute('inert', !drag && (room < span || height < rise || extra >= handle / 2));
    if (pin.inert) {
      return;
    }
    const inset = (handle * cos + cardHeight * sin) / 2;
    const near = (handle * sin + cardHeight * cos) / 2;
    const far = rise - near;
    const extent = (span - inset) * scaleX;
    // Measure the caption itself only when it can meet the closed tools.
    // Expanded controls own their space and can cover a placed card.
    const fitText =
      size === 'card' &&
      !drag &&
      (automatic ? short : tilted) &&
      !panel.classList.contains('open') &&
      !hud.querySelector('.perf-hud-metrics');
    const text = action.lastElementChild as HTMLElement;
    const half = fitText ? text.offsetHeight / 2 : 0;
    const foot = fitText ? (handle / 2 - extra + text.offsetWidth) * sin + half * cos : 0;
    let fromRight = false;
    // Only an automatic position can move to make room for the caption.
    if (automatic) {
      origin.x = Math.min(origin.x, right - extent);
      if (!short) {
        // Keep a taller, wrapped caption below the brand or column title.
        origin.y = Math.max(origin.y, top + ((column ? 108 : 60) + near) * scaleY);
      } else if (diagonal && panel.classList.contains('open')) {
        // Beside the drawer the top of the strip is free of tabs.
        origin.y = top + near * scaleY;
      } else if (fitText) {
        const corner = client(frame, { x: start, y: top });
        const stats = hud.getBoundingClientRect();
        const floor = stats.top - corner.y;
        if (tilted) {
          // Prefer the left margin, keeping a handle's width on one
          // side of the window for feedback on very narrow screens.
          const end = room - span + inset;
          let x = Math.min(handle / 2 + inset, end);
          const margin = corner.x + x - inset;
          // At the right edge of the HUD, the bottom of the caption is
          // on the 2:1 diagonal or already past its lowest corner.
          const edge = stats.right - corner.x;
          const limit = (x: number) =>
            x >= edge + inset ? height : floor - Math.min(foot, (edge - x) / 2 + half / cos);
          if (limit(x) < near || Math.max(margin, window.innerWidth - margin - span) < handle) {
            // Move beside the HUD or put the grip at the far end to
            // keep the text higher on the same diagonal.
            x = Math.min(end, Math.max(x, edge + inset));
            fromRight = limit(x) < near;
          }
          origin.x = start + (fromRight ? room - inset : x) * scaleX;
          origin.y =
            top + (fromRight ? far : Math.min(height / 2, height - far, limit(x))) * scaleY;
        } else {
          const tabs = panel.getBoundingClientRect();
          const y = Math.max((origin.y - top) / scaleY, tabs.bottom - corner.y + half);
          origin.y = top + Math.max(near, Math.min(height - far, y, floor - half)) * scaleY;
        }
      }
    }

    // Turn the action into the available space. The equal and opposite
    // translation of the handle keeps its center on the same ground point.
    const { x, y } = origin;
    const above = (y - top) / scaleY;
    const below = (bottom - y) / scaleY;
    // Keep the preferred direction on a subpixel tie at the map center.
    let up = fromRight || (above > below + 0.5 && far > below);
    // Prefer the diagonal away from the drawer and HUD when it fits.
    const left =
      fromRight ||
      (!automatic && x - start > right - x + 0.5 * scaleX && x + extent > right) ||
      (tilted && up && x - start >= extent);
    let shift = 0;
    if (!automatic && fitText) {
      const point = client(frame, origin);
      const stats = hud.getBoundingClientRect();
      const tabs = panel.getBoundingClientRect();
      const head = (handle / 2 - extra) * sin - half * cos;
      // Keep a left turn from running into the HUD below the grip.
      if (left && point.y + foot > stats.top && point.x - (span - inset) < stats.right) {
        up = true;
      }
      // Check each edge at the closest corner of the tools. Limit
      // movement so the caption stays attached to the handle.
      const high = left === up ? tabs.left - point.x : point.x - tabs.right;
      const low = left === up ? stats.right - point.x : point.x - stats.left;
      const leading = Math.max(up ? -foot : head, high / 2 - half / cos);
      const trailing = Math.min(up ? -head : foot, low / 2 + half / cos);
      const min = tabs.bottom - point.y - leading;
      const max = stats.top - point.y - trailing;
      shift = min > max ? (min + max) / 2 : Math.max(min, Math.min(0, max));
      shift = Math.max(-near, Math.min(near, shift));
    }
    shift = Math.max((up ? far : near) - above, Math.min(shift, below - (up ? near : far)));
    // Express the vertical move in the rotated axes of the caption.
    const reverse = left !== up;
    const across = (reverse ? -shift : shift) * sin;
    pin.style.left = (x * 100) / widthCss + '%';
    pin.style.top = (y * 100) / heightCss + '%';
    pin.toggleAttribute('data-left', left);
    pin.toggleAttribute('data-reverse', reverse);
    pin.style.setProperty('--shift-x', across + (left ? extra : -extra) + 'px');
    pin.style.setProperty('--shift-y', shift * cos + 'px');
    // Keep the action below the tools even on keyboard focus. A modal
    // dialog can temporarily own the hit, so compare the actual rectangles.
    const rect = action.getBoundingClientRect();
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const bounds = card.getBoundingClientRect();
    action.inert = !!drag || covered(center);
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
    // Moving the status out of the drawer must not paint it over a
    // specimen still on the canvas. Keep the live region available.
    layer.toggleAttribute('data-preview', session.previewEdge(frame.id) !== Infinity);
    const visible = area(frame, assets);
    layer.style.clipPath =
      visible.right < camera.widthCss
        ? 'inset(0 ' + (100 - (100 * Math.max(0, visible.right)) / camera.widthCss) + '% 0 0)'
        : '';
    const bounds = positionCard(frame, question, drag, visible);
    columnPanel.hidden = !question.column || !bounds;
    let target: Area | undefined;
    if (focused) {
      const { x, y } = client(frame, focused);
      target = { left: x - 8, right: x + 8, top: y - 8, bottom: y + 8 };
      if (
        (bounds && overlaps(target, bounds)) ||
        (!columnPanel.hidden && overlaps(target, columnPanel.getBoundingClientRect()))
      ) {
        layer.style.visibility = 'hidden';
      }
    }
    const title = brand.getBoundingClientRect();
    const message = alignFeedback(bounds, target);
    layer.toggleAttribute(
      'data-over-title',
      (!!bounds && overlaps(bounds, title)) || (!!message && overlaps(message, title)),
    );
    if (!showLines || !bounds || !question.targets.length) {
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
    // Messages move between the drawer and the map on a React commit.
    // Their sizes can also change later, independently of camera frames.
    watchMessages(observer: ResizeObserver) {
      function current(previous: HTMLElement | null, selector: string) {
        const next = root.querySelector<HTMLElement>(selector);
        if (previous !== next) {
          if (previous) {
            observer.unobserve(previous);
          }
          if (next) {
            observer.observe(next);
          }
        }
        return next;
      }
      feedback = current(feedback, ':scope > .question-message');
      notice = current(notice, ':scope > .workbench-error');
    },
    exposed(frame: Frame, point: ScreenPoint) {
      const at = client(frame, point);
      const hit = document.elementFromPoint(at.x, at.y);
      return (
        !covered(at) &&
        !within(brand.getBoundingClientRect(), at) &&
        session.canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        (hit === session.canvas || layer.contains(hit))
      );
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
