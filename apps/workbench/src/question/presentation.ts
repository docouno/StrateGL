import { createViewportCamera, type CameraView, type ScreenPoint } from 'strategl';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { projectionError, within, type Area, type Frame } from './anchors.js';
import type { Question } from './state.js';

type VisibleMap = Area & { scaleX: number; scaleY: number };

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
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
    const compact = room < 400 || short;
    pin.toggleAttribute('data-compact', compact);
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
    const reach = span - inset;
    // Keep the tilted card in contact on both axes. The upright card
    // has a short stem if the grip sits beside the tabs or HUD.
    const padding = 4;
    const maxX = handle - padding;
    const maxY = tilted || drag ? cardHeight - padding : height;
    const collapsed = !panel.classList.contains('open');
    if (automatic) {
      origin.x = Math.min(origin.x, right - reach * scaleX);
      if (!short) {
        // Keep a taller, wrapped caption below the brand or column title.
        origin.y = Math.max(origin.y, top + ((column ? 108 : 60) + near) * scaleY);
      } else if (diagonal && !collapsed) {
        origin.y = top + near * scaleY;
      }
    }

    // Work in screen pixels relative to the visible corner of the map.
    const acrossMap = (origin.x - start) / scaleX;
    const above = (origin.y - top) / scaleY;
    const below = height - above;
    let up = above > below + 0.5 && far > below;
    let left =
      (!automatic && acrossMap > room - acrossMap + 0.5 && acrossMap + reach > room) ||
      (tilted && up && acrossMap >= reach);
    let shift = clamp(0, (up ? far : near) - above, below - (up ? near : far));

    // Expanded controls own their space. Closed tabs and the HUD leave
    // opposite corners free, sometimes only along the 2:1 diagonal.
    if (
      size === 'card' &&
      !drag &&
      (!automatic || short) &&
      collapsed &&
      !hud.querySelector('.perf-hud-metrics')
    ) {
      const tabs = panel.getBoundingClientRect();
      const stats = hud.getBoundingClientRect();
      const corner = client(frame, { x: start, y: top });
      const caption = action.lastElementChild as HTMLElement;
      const half = caption.offsetHeight / 2;
      const from = handle / 2 - extra;
      const to = from + (compact ? caption.offsetWidth : width - handle);
      const head = from * sin - half * cos;
      const foot = to * sin + half * cos;
      const first = from * cos - half * sin;
      const last = to * cos + half * sin;
      const travel = Math.min(maxY / cos, maxX / sin);
      let overlap = Infinity;

      function fit(x: number, turn: boolean, lift: boolean) {
        if (!overlap) {
          return;
        }
        // Leave an uninterrupted side for the message on narrow screens.
        if (automatic) {
          const edge = turn ? reach : inset;
          const margin = corner.x + x - edge;
          if (Math.max(margin, window.innerWidth - margin - span) < handle + padding) {
            x = edge;
          }
        }
        // Account for the upright card sliding in at the map edge.
        const px = corner.x + (tilted ? x : clamp(x, inset, room - inset));
        const x1 = px + (turn ? -last : first);
        const x2 = px + (turn ? -first : last);
        // Vertical clearance at the closest corner of each tool. The
        // projected text cannot extend beyond its own first or last line.
        const slope = (turn === lift ? sin : -sin) / cos;
        const topEdge = Math.max(
          lift ? -foot : head,
          ((slope < 0 ? tabs.right : tabs.left) - px) * slope - half / cos,
        );
        const bottomEdge = Math.min(
          lift ? -head : foot,
          ((slope < 0 ? stats.left : stats.right) - px) * slope + half / cos,
        );
        // The map and the fixed grip set hard limits. Prefer keeping
        // the caption between the tools whenever the interval allows.
        const low = Math.max(lift ? far : near, automatic ? 0 : above - travel);
        const high = Math.min(height - (lift ? near : far), automatic ? height : above + travel);
        const min = Math.max(
          low,
          x1 < tabs.right && x2 > tabs.left ? tabs.bottom - corner.y - topEdge : -Infinity,
          automatic && px > tabs.left ? tabs.bottom - corner.y + 1 : -Infinity,
        );
        const max = Math.min(
          high,
          x1 < stats.right && x2 > stats.left ? stats.top - corner.y - bottomEdge : Infinity,
          automatic && px < stats.right ? stats.top - corner.y - 1 : Infinity,
        );
        // If a downward tilt runs into the HUD even at the top of
        // the map, put the handle at the lower end of that diagonal.
        if (high < low || (automatic && !turn && tilted && max < low)) {
          return;
        }
        // If neither side clears both tools, split the available travel.
        // An unreachable edge should not push the caption past the other.
        const y =
          min > max ? (Math.min(min, high) + Math.max(max, low)) / 2 : clamp(above, min, max);
        const loss = Math.max(0, min - y, y - max);
        if (loss >= overlap) {
          return;
        }
        overlap = loss;
        left = turn;
        up = lift;
        if (automatic) {
          origin.x = start + x * scaleX;
          origin.y = top + y * scaleY;
          shift = 0;
        } else {
          shift = y - above;
        }
      }

      if (automatic) {
        const end = room - reach;
        const x = tilted ? Math.min(inset + handle / 2, end) : acrossMap;
        fit(x, false, false);
        fit(inset, false, false);
        fit(clamp(stats.right - corner.x + inset, inset, end), false, false);
        fit(room - inset, true, true);
      } else {
        // A placed grip cannot move. Try the other side only if it fits.
        const turn = left;
        const lift = up;
        fit(acrossMap, turn, lift);
        if (tilted) {
          fit(acrossMap, turn, !lift);
        }
        if ((turn ? room - acrossMap : acrossMap) >= reach) {
          fit(acrossMap, !turn, lift);
          if (tilted) {
            fit(acrossMap, !turn, !lift);
          }
        }
      }
    }
    const { x, y } = origin;
    // Express the vertical move in the rotated axes of the caption.
    const reverse = left !== up;
    const along = (up ? -shift : shift) * sin - extra;
    const vertical = shift * cos;
    // A tilted link can slide over the handle. Leave its center free
    // and pull the caption in at a window edge. Compensate on the
    // other axis so a sideways adjustment preserves the screen height.
    const edge = inset - (left ? room - acrossMap : acrossMap);
    const clearance = Math.abs(vertical) < cardHeight / 2 + 1 ? padding - handle / 2 - along : 0;
    const slide = Math.min(maxX - along, handle / 2, Math.max(0, edge * cos, clearance));
    const across = (left ? -1 : 1) * (along + slide);
    const down = clamp(vertical + ((up ? slide : -slide) * sin) / cos, -maxY, maxY);
    pin.style.left = (x * 100) / widthCss + '%';
    pin.style.top = (y * 100) / heightCss + '%';
    pin.toggleAttribute('data-left', left);
    pin.toggleAttribute('data-reverse', reverse);
    pin.style.setProperty('--shift-x', across + 'px');
    pin.style.setProperty('--shift-y', down + 'px');
    // Keep the action below the tools even on keyboard focus. A modal
    // dialog can temporarily own the hit, so compare the actual rectangles.
    const rect = action.getBoundingClientRect();
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const bounds = card.getBoundingClientRect();
    const grip = across || down ? marker.getBoundingClientRect() : null;
    action.inert = !!drag || covered(center);
    if (!grip) {
      return bounds;
    }
    // The grip counteracts the card's translation. Reserve both parts
    // when keeping feedback and the focused point clear.
    return {
      left: Math.min(bounds.left, grip.left),
      top: Math.min(bounds.top, grip.top),
      right: Math.max(bounds.right, grip.right),
      bottom: Math.max(bounds.bottom, grip.bottom),
    };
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
