import {
  createViewportCamera,
  type CameraView,
  type PresentedCamera,
  type ScreenPoint,
  type ViewportCamera,
} from 'strategl';
import type { ContainerCount } from '../overlay-regions/host.js';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import {
  containerBadgeAnchor,
  exactObjectAnchor,
  projectionError,
  within,
  type Area,
  type Frame,
} from './anchors.js';
import type { Question } from './state.js';

type VisibleMap = Area & { scaleX: number; scaleY: number };

export interface PresentedFrame extends Frame {
  readonly view: PresentedCamera;
}

export interface DrawOverlayState {
  readonly question: Question;
  readonly showLines: boolean;
  readonly authorizedIds: readonly string[];
  readonly focusedMatchId: string | null;
  readonly containerCounts: ReadonlyMap<string, ContainerCount>;
  readonly containerLabels: Readonly<Record<string, string>>;
  readonly overviewMode: boolean;
}

interface ComputedBadge {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly count: number;
  readonly completeness: 'complete' | 'partial';
  readonly text: string;
  readonly ariaLabel: string;
}

const ISO_SIN = 1 / Math.sqrt(5);
const ISO_COS = 2 * ISO_SIN;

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

function cardScreenGeometry(
  pinX: number,
  pinY: number,
  width: number,
  height: number,
  handle: number,
  left: boolean,
  tilted: boolean,
  reverse: boolean,
): { bounds: Area; actionCenter: ScreenPoint } {
  const cos = tilted ? ISO_COS : 1;
  const sin = tilted ? (reverse ? -ISO_SIN : ISO_SIN) : 0;
  const x0 = left ? -(width - handle / 2) : -handle / 2;
  const x1 = left ? handle / 2 : width - handle / 2;
  const y0 = -height / 2;
  const y1 = height / 2;
  const sx00 = pinX + x0 * cos - y0 * sin;
  const sy00 = pinY + x0 * sin + y0 * cos;
  const sx01 = pinX + x0 * cos - y1 * sin;
  const sy01 = pinY + x0 * sin + y1 * cos;
  const sx10 = pinX + x1 * cos - y0 * sin;
  const sy10 = pinY + x1 * sin + y0 * cos;
  const sx11 = pinX + x1 * cos - y1 * sin;
  const sy11 = pinY + x1 * sin + y1 * cos;
  const minX = Math.min(sx00, sx01, sx10, sx11);
  const maxX = Math.max(sx00, sx01, sx10, sx11);
  const minY = Math.min(sy00, sy01, sy10, sy11);
  const maxY = Math.max(sy00, sy01, sy10, sy11);
  const actionOffset = left ? -width / 2 : width / 2;
  return {
    bounds: { left: minX, top: minY, right: maxX, bottom: maxY },
    actionCenter: { x: pinX + actionOffset * cos, y: pinY + actionOffset * sin },
  };
}

export function presentation(
  session: WorkbenchSession,
  visit: QuestionVisit,
  layer: HTMLElement,
  onContainerClick: (containerId: string) => void,
) {
  const { engine, surface } = session;
  const root = session.host.parentElement!;
  const panel = root.querySelector<HTMLElement>('.panel')!;
  const panelNav = panel.querySelector<HTMLElement>('nav')!;
  const hud = root.querySelector<HTMLElement>('.perf-hud')!;
  const brand = root.querySelector<HTMLElement>('.brand')!;
  const pin = layer.querySelector<HTMLElement>('.question-pin')!;
  const card = layer.querySelector<HTMLElement>('.question-card')!;
  const columnPanel = layer.querySelector<HTMLElement>('.question-column')!;
  const marker = layer.querySelector<HTMLElement>('.question-marker')!;
  const field = layer.querySelector<HTMLElement>('.question-field')!;
  const box = layer.querySelector<HTMLElement>('.question-box')!;
  const regions = layer.querySelector<HTMLElement>('.question-regions')!;
  const svg = layer.querySelector('svg')!;
  const lines = new Map<string, SVGLineElement>();
  const ends = new Map<string, ScreenPoint>();
  const badges = new Map<string, HTMLButtonElement>();
  const origin = { x: 0, y: 0 };
  const scratchCurrent = { x: 0, y: 0 };
  const scratchShown = { x: 0, y: 0 };
  let reusableCamera: ViewportCamera | null = null;
  let lastView: PresentedCamera | null = null;
  let last: PresentedFrame | undefined;
  let linkedFrame: PresentedFrame | undefined;
  let linkedKey = '';
  let cardMetrics = { width: 0, height: 0, handle: 36, key: '' };
  let cardMetricsDirty = true;
  let lastViewBox = '';
  let lastClipPath = '';
  let lastPinScale = '';
  let lastPinLeft = '';
  let lastPinTop = '';
  let lastColScale = '';
  let lastColLeft = '';
  let lastColTop = '';
  let lastColWidth = '';
  let lastColHeight = '';
  let alive = true;

  function handleRegionClick(event: MouseEvent) {
    const button =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>('.question-region-badge')
        : null;
    if (!button || !regions.contains(button)) {
      return;
    }
    if (!visit.ownsScene()) {
      event.preventDefault();
      event.stopPropagation();
      queueMicrotask(() => session.verifyVisit(visit));
      return;
    }
    const containerId = button.dataset.containerId;
    if (containerId) {
      onContainerClick(containerId);
    }
  }
  regions.addEventListener('click', handleRegionClick);

  function syncCamera(view: PresentedCamera): ViewportCamera {
    if (!reusableCamera) {
      reusableCamera = createViewportCamera(view);
      reusableCamera.setReducedMotion(true);
      return reusableCamera;
    }
    if (reusableCamera.mode !== view.mode) {
      reusableCamera.setViewMode(view.mode);
    }
    if (reusableCamera.widthCss !== view.widthCss || reusableCamera.heightCss !== view.heightCss) {
      reusableCamera.resize(view.widthCss, view.heightCss);
    }
    if (
      reusableCamera.centerU !== view.centerU ||
      reusableCamera.centerV !== view.centerV ||
      reusableCamera.zoom !== view.zoom
    ) {
      reusableCamera.flyTo(view, 0);
    }
    return reusableCamera;
  }

  function read(): PresentedFrame | null {
    if (!alive) {
      return null;
    }
    if (!visit.ownsScene()) {
      queueMicrotask(() => session.verifyVisit(visit));
      return null;
    }
    const view = engine.getPresentedCamera();
    if (!alive || !view || view.frameId <= session.sceneFrameId) {
      return null;
    }
    if (lastView !== view || !last) {
      const camera = syncCamera(view);
      lastView = view;
      last = { engine, camera, view, id: view.frameId };
    }
    return last;
  }

  function local(frame: PresentedFrame, clientX: number, clientY: number) {
    const rect = surface.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) * frame.view.widthCss) / rect.width,
      y: ((clientY - rect.top) * frame.view.heightCss) / rect.height,
    };
  }

  function clientAt(
    { view }: PresentedFrame,
    rect: DOMRectReadOnly,
    point: ScreenPoint,
  ): ScreenPoint {
    return {
      x: rect.left + (point.x * rect.width) / view.widthCss,
      y: rect.top + (point.y * rect.height) / view.heightCss,
    };
  }

  function client(frame: PresentedFrame, point: ScreenPoint): ScreenPoint {
    return clientAt(frame, surface.getBoundingClientRect(), point);
  }

  function areaFromRect(
    { view, id }: PresentedFrame,
    rect: DOMRectReadOnly,
    surfaceVisible: boolean,
    assetsRect: DOMRectReadOnly | null,
  ): VisibleMap {
    if (!rect.width || !rect.height || !surfaceVisible) {
      return { left: 0, top: 0, right: 0, bottom: 0, scaleX: 1, scaleY: 1 };
    }
    const edge = Math.min(window.innerWidth, assetsRect?.left ?? Infinity);
    const { widthCss, heightCss } = view;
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

  function area(frame: PresentedFrame, assets?: HTMLElement | null): VisibleMap {
    const rect = surface.getBoundingClientRect();
    const visible =
      rect.width > 0 &&
      rect.height > 0 &&
      surface.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    return areaFromRect(frame, rect, visible, assets?.getBoundingClientRect() ?? null);
  }

  // A camera command can precede its submission. Compare its basis, but
  // always use the presented camera itself to place the question.
  function unchanged({ camera, view }: PresentedFrame) {
    const { centerU, centerV } = view;
    for (let i = 0; i < 2; i++) {
      const u = centerU + i;
      engine.project(u, centerV, 0, scratchCurrent);
      camera.project(u, centerV, 0, scratchShown);
      if (scratchCurrent.x !== scratchShown.x || scratchCurrent.y !== scratchShown.y) {
        return false;
      }
    }
    return true;
  }

  function floatingMessageBounds() {
    return (
      root
        .querySelector<HTMLElement>(':scope > .question-message:not(:empty)')
        ?.getBoundingClientRect() ?? null
    );
  }

  function coveredByChrome(
    point: ScreenPoint,
    panelRect: DOMRectReadOnly,
    hudRect: DOMRectReadOnly,
    noticeRect: DOMRectReadOnly | null,
    messageRect: DOMRectReadOnly | null,
    brandRect?: DOMRectReadOnly,
  ) {
    return (
      within(panelRect, point) ||
      within(hudRect, point) ||
      (noticeRect !== null && within(noticeRect, point)) ||
      (messageRect !== null && within(messageRect, point)) ||
      (brandRect !== undefined && within(brandRect, point))
    );
  }

  function clearLines() {
    if (lines.size) {
      svg.replaceChildren();
      lines.clear();
    }
  }

  const keepBadgeIds = new Set<string>();

  function clearBadges() {
    if (badges.size) {
      regions.replaceChildren();
      badges.clear();
    }
    regions.hidden = true;
  }

  function draw(
    frame: PresentedFrame,
    overlay: DrawOverlayState,
    drag: ScreenPoint | null,
    focused: ScreenPoint | null,
    assets: HTMLElement | null,
    armed = false,
    keepBox = false,
  ) {
    const {
      question,
      showLines,
      authorizedIds,
      focusedMatchId,
      containerCounts,
      containerLabels,
      overviewMode,
    } = overlay;

    // Phase 1: READ all layout geometry on a clean DOM before any writes.
    const surfaceRect = surface.getBoundingClientRect();
    const surfaceVisible =
      surfaceRect.width > 0 &&
      surfaceRect.height > 0 &&
      surface.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const panelRect = panel.getBoundingClientRect();
    const hudRect = hud.getBoundingClientRect();
    const brandRect = brand.getBoundingClientRect();
    const assetsRect = assets?.getBoundingClientRect() ?? null;
    const notice = root.querySelector<HTMLElement>(':scope > .workbench-error');
    const noticeRect = notice?.getBoundingClientRect() ?? null;
    const messageRect = floatingMessageBounds();
    const metricsKey =
      question.size +
      ':' +
      (question.column ? '1' : '0') +
      ':' +
      authorizedIds.length +
      ':' +
      question.action;
    const needsCardMeasure =
      !layer.hidden && (cardMetricsDirty || cardMetrics.key !== metricsKey || !cardMetrics.width);
    if (needsCardMeasure) {
      const w = card.offsetWidth;
      const h = card.offsetHeight;
      const handle = marker.offsetWidth || 36;
      if (w > 0 && h > 0) {
        cardMetrics = { width: w, height: h, handle, key: metricsKey };
        cardMetricsDirty = false;
      }
    }

    // Phase 2: COMPUTE geometry purely in JS (including read-only engine queries before DOM writes).
    const { camera, view } = frame;
    const { widthCss, heightCss } = view;
    const visible = areaFromRect(frame, surfaceRect, surfaceVisible, assetsRect);
    const { left: start, top, right, bottom, scaleX, scaleY } = visible;
    const room = (right - start) / scaleX;
    const height = (bottom - top) / scaleY;
    const tilted = question.orientation === 'isometric';
    const automatic = !drag && (question.column || question.placement.kind === 'auto');

    const sizeMatches = cardMetrics.key.startsWith(question.size + ':');
    const width = (sizeMatches ? cardMetrics.width : 0) || (question.size === 'icon' ? 76 : 196);
    const cardHeight = (sizeMatches ? cardMetrics.height : 0) || 46;
    const handle = cardMetrics.handle || 36;
    const cos = tilted ? ISO_COS : 1;
    const sin = tilted ? ISO_SIN : 0;
    const reach = (width - handle / 2) * cos + (cardHeight / 2) * sin;
    const rise = (width - handle / 2) * sin + (cardHeight / 2) * cos;

    if (drag) {
      origin.x = drag.x;
      origin.y = drag.y;
    } else if (!question.column && question.placement.kind === 'map') {
      camera.project(question.placement.u, question.placement.v, 0, origin);
      // Bound Float64 round-trip precision at the included top-left edges.
      const error = projectionError(view, 4);
      if (origin.x < visible.left && origin.x >= visible.left - error) {
        origin.x = visible.left;
      }
      if (origin.y < visible.top && origin.y >= visible.top - error) {
        origin.y = visible.top;
      }
    } else {
      const clampedX = clamp(54, handle / 2, Math.max(handle / 2, room - reach));
      const baseY = question.column ? 148 : 100;
      const minY = Math.min(height / 2, rise + 8);
      const maxY = Math.max(minY, height - rise - 8);
      origin.x = start + clampedX * scaleX;
      origin.y = top + clamp(baseY, minY, maxY) * scaleY;
    }

    const pinInArea = drag !== null || within(visible, origin);

    const acrossMap = (origin.x - start) / scaleX;
    const above = (origin.y - top) / scaleY;
    const below = height - above;
    const left = !automatic && acrossMap + reach > room && acrossMap > room / 2;
    const up = tilted && below < rise && above > below;
    const reverse = left !== up;

    const pinScreen = clientAt(frame, surfaceRect, origin);
    const { bounds: cardBounds, actionCenter } = cardScreenGeometry(
      pinScreen.x,
      pinScreen.y,
      width,
      cardHeight,
      handle,
      left,
      tilted,
      reverse,
    );
    const visMin = clientAt(frame, surfaceRect, { x: start, y: top });
    const visMax = clientAt(frame, surfaceRect, { x: right, y: bottom });
    const visibleScreen: Area = {
      left: visMin.x,
      top: visMin.y,
      right: visMax.x,
      bottom: visMax.y,
    };
    const actionInert =
      drag !== null ||
      !within(visibleScreen, actionCenter) ||
      coveredByChrome(actionCenter, panelRect, hudRect, noticeRect, messageRect);

    const colLeft = start + 16 * scaleX;
    const colTop = top + 70 * scaleY;
    const colWidth = Math.min(255, Math.max(0, room - 32));
    const colHeight = Math.max(0, height - 140);
    const showColumn = question.column && pinInArea && colWidth > 0 && colHeight > 0;
    let colScreenRect: Area | null = null;
    if (showColumn) {
      const colScreen = clientAt(frame, surfaceRect, { x: colLeft, y: colTop });
      colScreenRect = {
        left: colScreen.x,
        top: colScreen.y,
        right: colScreen.x + Math.max(34, colWidth),
        bottom: colScreen.y + Math.max(34, colHeight),
      };
    }

    let hideForFocus = false;
    if (focused) {
      const { x, y } = clientAt(frame, surfaceRect, focused);
      const target: Area = { left: x - 8, right: x + 8, top: y - 8, bottom: y + 8 };
      hideForFocus = pinInArea && overlaps(target, cardBounds);
      if (!hideForFocus && colScreenRect) {
        hideForFocus = overlaps(target, colScreenRect);
      }
    }

    // Determine exact line targets: <= 6 targets draw all visible exact lines; > 6 targets draw at most 1 line to focusedMatchId.
    let activeEnds: Map<string, ScreenPoint> | null = null;
    if (showLines && pinInArea && !hideForFocus && authorizedIds.length > 0) {
      const lineTargets = !overviewMode ? authorizedIds : focusedMatchId ? [focusedMatchId] : [];
      if (lineTargets.length > 0) {
        const key = (overviewMode ? '1:' : '0:') + lineTargets.join('\0');
        if (linkedFrame !== frame || linkedKey !== key) {
          ends.clear();
          for (const id of lineTargets) {
            const to = exactObjectAnchor(frame, id);
            if (to) {
              ends.set(id, to);
            }
          }
          if (read() !== frame) {
            ends.clear();
            linkedFrame = undefined;
            linkedKey = '';
            clearLines();
            clearBadges();
            return false;
          }
          linkedFrame = frame;
          linkedKey = key;
        }
        activeEnds = ends;
      }
    }

    // Compute visible summary container badges for overview mode (> 6 authorized targets).
    const activeBadges: ComputedBadge[] = [];
    if (overviewMode && !hideForFocus && containerCounts.size > 0) {
      const containers = engine.getPresentedContainers(frame.id);
      if (read() !== frame) {
        clearLines();
        clearBadges();
        return false;
      }
      if (containers) {
        for (const container of containers) {
          if (container.state !== 'summary') {
            continue;
          }
          if (container.parentId === null && containers.length > 1) {
            continue;
          }
          const rc = containerCounts.get(container.id);
          if (!rc || rc.count <= 0) {
            continue;
          }
          const pt = containerBadgeAnchor(frame, container, visible);
          if (!pt) {
            continue;
          }
          const screenPt = clientAt(frame, surfaceRect, pt);
          if (
            coveredByChrome(screenPt, panelRect, hudRect, noticeRect, messageRect, brandRect) ||
            (pinInArea && within(cardBounds, screenPt)) ||
            (colScreenRect !== null && within(colScreenRect, screenPt))
          ) {
            continue;
          }
          // Keep the first unobstructed anchor. All regions remain
          // available in Controls even when their projected centers coincide.
          // Reserve the largest count pill plus space for its focus outline.
          if (
            activeBadges.some(
              (other) =>
                Math.abs(other.x - pt.x) < 52 * scaleX && Math.abs(other.y - pt.y) < 32 * scaleY,
            )
          ) {
            continue;
          }
          const label = containerLabels[container.id] ?? container.id;
          const text = rc.completeness === 'partial' ? `${rc.count}+` : String(rc.count);
          const ariaLabel =
            rc.completeness === 'partial'
              ? `${label}: at least ${rc.count} matches (partial count), open region`
              : `${label}: ${rc.count} ${rc.count === 1 ? 'match' : 'matches'}, open region`;
          activeBadges.push({
            id: container.id,
            x: pt.x,
            y: pt.y,
            count: rc.count,
            completeness: rc.completeness,
            text,
            ariaLabel,
          });
        }
      }
    }

    // Phase 3: WRITE batched DOM updates, skipping unchanged values.
    if (layer.hidden) {
      layer.hidden = false;
      cardMetricsDirty = true;
    }
    if (field.hidden !== !armed) {
      field.hidden = !armed;
    }
    if (!keepBox && !box.hidden) {
      box.hidden = true;
    }
    if (card.inert !== armed) {
      card.inert = armed;
    }
    const nextVisibility = hideForFocus ? 'hidden' : '';
    if (layer.style.visibility !== nextVisibility) {
      layer.style.visibility = nextVisibility;
    }
    const nextClip =
      visible.right < widthCss
        ? 'inset(0 ' + (100 - (100 * Math.max(0, visible.right)) / widthCss) + '% 0 0)'
        : '';
    if (nextClip !== lastClipPath) {
      layer.style.clipPath = nextClip;
      lastClipPath = nextClip;
    }
    const nextScale = scaleX === 1 && scaleY === 1 ? '' : scaleX + ' ' + scaleY;
    // Keep the measured box when the pin crosses the viewport edge.
    // Removing it from layout would trigger a second draw on every crossing.
    const pinVisibility = pinInArea ? '' : 'hidden';
    if (pin.style.visibility !== pinVisibility) {
      pin.style.visibility = pinVisibility;
    }
    if (pinInArea) {
      if (nextScale !== lastPinScale) {
        pin.style.scale = nextScale;
        lastPinScale = nextScale;
      }
      const nextLeft = (origin.x * 100) / widthCss + '%';
      const nextTop = (origin.y * 100) / heightCss + '%';
      if (nextLeft !== lastPinLeft) {
        pin.style.left = nextLeft;
        lastPinLeft = nextLeft;
      }
      if (nextTop !== lastPinTop) {
        pin.style.top = nextTop;
        lastPinTop = nextTop;
      }
      pin.toggleAttribute('data-left', left);
      pin.toggleAttribute('data-reverse', reverse);
      const action = card.lastElementChild as HTMLElement;
      action.inert = actionInert;
    }
    columnPanel.hidden = !showColumn;
    if (showColumn) {
      const nextColLeft = colLeft + 'px';
      const nextColTop = colTop + 'px';
      const nextColWidth = colWidth + 'px';
      const nextColHeight = colHeight + 'px';
      if (nextScale !== lastColScale) {
        columnPanel.style.scale = nextScale;
        lastColScale = nextScale;
      }
      if (nextColLeft !== lastColLeft) {
        columnPanel.style.left = nextColLeft;
        lastColLeft = nextColLeft;
      }
      if (nextColTop !== lastColTop) {
        columnPanel.style.top = nextColTop;
        lastColTop = nextColTop;
      }
      if (nextColWidth !== lastColWidth) {
        columnPanel.style.width = nextColWidth;
        lastColWidth = nextColWidth;
      }
      if (nextColHeight !== lastColHeight) {
        columnPanel.style.height = nextColHeight;
        lastColHeight = nextColHeight;
      }
    }

    // Write region badge pool in % + scale (invariant to CSS scale()).
    if (activeBadges.length === 0) {
      clearBadges();
      regions.inert = false;
    } else {
      if (regions.hidden) {
        regions.hidden = false;
      }
      regions.inert = drag !== null || armed;
      keepBadgeIds.clear();
      for (let i = 0; i < activeBadges.length; i++) {
        keepBadgeIds.add(activeBadges[i]!.id);
      }
      for (const [id, button] of badges) {
        if (!keepBadgeIds.has(id)) {
          button.remove();
          badges.delete(id);
        }
      }
      for (const item of activeBadges) {
        let button = badges.get(item.id);
        if (!button) {
          button = document.createElement('button');
          button.type = 'button';
          button.className = 'question-region-badge';
          button.dataset.containerId = item.id;
          regions.append(button);
          badges.set(item.id, button);
        }
        const leftCss = (item.x * 100) / widthCss + '%';
        const topCss = (item.y * 100) / heightCss + '%';
        if (button.style.left !== leftCss) {
          button.style.left = leftCss;
        }
        if (button.style.top !== topCss) {
          button.style.top = topCss;
        }
        if (button.style.scale !== nextScale) {
          button.style.scale = nextScale;
        }
        const countStr = String(item.count);
        if (button.dataset.count !== countStr) {
          button.dataset.count = countStr;
        }
        if (button.dataset.completeness !== item.completeness) {
          button.dataset.completeness = item.completeness;
        }
        const isPartial = item.completeness === 'partial';
        if (button.classList.contains('is-partial') !== isPartial) {
          button.classList.toggle('is-partial', isPartial);
        }
        if (button.getAttribute('aria-label') !== item.ariaLabel) {
          button.setAttribute('aria-label', item.ariaLabel);
        }
        if (button.textContent !== item.text) {
          button.textContent = item.text;
        }
      }
    }

    if (!activeEnds) {
      clearLines();
    } else {
      const originVisible = within(visible, origin);
      const svgVis = originVisible ? '' : 'hidden';
      if (svg.style.visibility !== svgVis) {
        svg.style.visibility = svgVis;
      }
      const nextViewBox = '0 0 ' + widthCss + ' ' + heightCss;
      if (nextViewBox !== lastViewBox) {
        svg.setAttribute('viewBox', nextViewBox);
        lastViewBox = nextViewBox;
      }
      for (const [id, line] of lines) {
        if (!activeEnds.has(id)) {
          line.remove();
          lines.delete(id);
        }
      }
      for (const [id, to] of activeEnds) {
        let line = lines.get(id);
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
    }

    return true;
  }

  function outline({ view }: PresentedFrame, a: ScreenPoint, b: ScreenPoint) {
    box.hidden = false;
    box.style.left = (Math.min(a.x, b.x) * 100) / view.widthCss + '%';
    box.style.top = (Math.min(a.y, b.y) * 100) / view.heightCss + '%';
    box.style.width = (Math.abs(a.x - b.x) * 100) / view.widthCss + '%';
    box.style.height = (Math.abs(a.y - b.y) * 100) / view.heightCss + '%';
  }

  return {
    read,
    area,
    client,
    panel,
    hud,
    invalidateCardMetrics() {
      cardMetricsDirty = true;
    },
    exposed(frame: PresentedFrame, point: ScreenPoint, ignoreOpenDrawer = false) {
      const at = client(frame, point);
      const panelRect = panel.getBoundingClientRect();
      const hudRect = hud.getBoundingClientRect();
      const notice = root.querySelector<HTMLElement>(':scope > .workbench-error');
      const noticeRect = notice?.getBoundingClientRect() ?? null;
      const messageRect = floatingMessageBounds();
      const openDrawer = panel.classList.contains('open');
      if (
        (noticeRect !== null && within(noticeRect, at)) ||
        (messageRect !== null && within(messageRect, at)) ||
        within(brand.getBoundingClientRect(), at) ||
        !session.canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      ) {
        return false;
      }
      if (!ignoreOpenDrawer) {
        if (within(panelRect, at) || within(hudRect, at)) {
          return false;
        }
        const hit = document.elementFromPoint(at.x, at.y);
        return hit === session.canvas || layer.contains(hit);
      }
      // Pre-reveal check: only reject permanent chrome that closing the
      // drawer and collapsing .perf-hud-metrics cannot uncover.
      if (!openDrawer) {
        if (within(panelRect, at)) {
          return false;
        }
      } else {
        const navRect = panelNav.getBoundingClientRect();
        const firstTab = panelNav.children[0]?.getBoundingClientRect();
        const secondTab = panelNav.children[1]?.getBoundingClientRect();
        let collapsedNav: Area = navRect;
        if (firstTab && secondTab) {
          const tabsWidth =
            Math.max(firstTab.right, secondTab.right) - Math.min(firstTab.left, secondTab.left);
          const pad = Math.max(
            0,
            firstTab.left > secondTab.left
              ? panelRect.right - firstTab.right
              : firstTab.left - panelRect.left,
          );
          collapsedNav = {
            left: panelRect.right - (tabsWidth + 2 * pad),
            top: panelRect.top,
            right: panelRect.right,
            bottom: navRect.bottom,
          };
        }
        if (within(collapsedNav, at)) {
          return false;
        }
      }
      let underCollapsibleMetrics = false;
      if (within(hudRect, at)) {
        let hasMetrics = false;
        for (const child of hud.children) {
          if (child.classList.contains('perf-hud-metrics')) {
            hasMetrics = true;
            continue;
          }
          if (within(child.getBoundingClientRect(), at)) {
            return false;
          }
        }
        underCollapsibleMetrics = hasMetrics;
      }
      if ((openDrawer && within(panelRect, at)) || underCollapsibleMetrics) {
        return true;
      }
      const hit = document.elementFromPoint(at.x, at.y);
      return hit === session.canvas || layer.contains(hit);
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
      field.hidden = true;
      box.hidden = true;
      card.inert = false;
      regions.inert = false;
      clearLines();
      clearBadges();
      ends.clear();
      linkedFrame = undefined;
      linkedKey = '';
    },
    dispose() {
      alive = false;
      regions.removeEventListener('click', handleRegionClick);
      field.hidden = true;
      box.hidden = true;
      card.inert = false;
      regions.inert = false;
      clearLines();
      clearBadges();
      ends.clear();
      linkedFrame = undefined;
      linkedKey = '';
      lastView = null;
      last = undefined;
      reusableCamera = null;
      layer.style.visibility = '';
      layer.style.clipPath = '';
      pin.style.visibility = '';
      pin.style.scale = '';
      pin.style.left = '';
      pin.style.top = '';
      columnPanel.style.scale = '';
      columnPanel.style.left = '';
      columnPanel.style.top = '';
      columnPanel.style.width = '';
      columnPanel.style.height = '';
      svg.style.visibility = '';
      svg.removeAttribute('viewBox');
    },
  };
}

export type Presentation = ReturnType<typeof presentation>;
