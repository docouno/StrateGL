import type { Point } from '../layout/model.js';
import type { PolylineBatch, RenderBackend } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import type { AssemblyPoint } from '../world/types.js';
import type { CameraView } from '../viewport/camera.js';
import { addPolyline, footprintPath } from './lines.js';
import type { PreviewMask } from './previews.js';

type Marker = 'source' | 'free' | 'blocked' | 'swap';
const WIDTH_CSS = 3;
export type MarkerBackend = Pick<RenderBackend, 'setChunk' | 'setOverlay'>;

export interface PlacementOverlay {
  readonly cost: number;
  readonly masks: readonly PreviewMask[];
  readonly maskCount: number;
  append(out: string[]): void;
}

function arrowRadius(camera: CameraView): number {
  return Math.min(7, camera.zoom * (camera.mode === 'isometric' ? 0.15 : 0.3));
}

// Keep the gap between the arms open even in coarse detail.
function arrowWidth(camera: CameraView): number {
  return Math.min(WIDTH_CSS, (arrowRadius(camera) * 2) / 3);
}

// Build the same chevron in projected CSS pixels in either view. Its tip
// points into this destination from the other node. The line page itself
// stays local to the destination even when the two chunks are far apart.
function arrow(camera: CameraView, point: Point, other: Point) {
  const iso = camera.mode === 'isometric';
  const u = point.u - other.u;
  const v = point.v - other.v;
  const x = iso ? (u - v) / 2 : u;
  const y = iso ? (u + v) / 4 : v;
  const scale = arrowRadius(camera) / Math.hypot(x, y);
  const dx = x * scale;
  const dy = y * scale;
  return [
    { x: -dx - dy, y: -dy + dx },
    { x: dx, y: dy },
    { x: -dx + dy, y: -dy - dx },
  ] as const;
}

function direction(camera: CameraView, point: Point, other: Point) {
  const vertices = arrow(camera, point, other).map(({ x, y }): AssemblyPoint => {
    const u = camera.mode === 'isometric' ? x + 2 * y : x;
    const v = camera.mode === 'isometric' ? 2 * y - x : y;
    return [0.5 + u / camera.zoom, 0.5 + v / camera.zoom, 0];
  });
  const rows: number[] = [];
  addPolyline(rows, vertices);
  return new Float64Array(rows);
}

function outline(marker: Marker) {
  const rows: number[] = [];
  addPolyline(rows, footprintPath(0, 0, 0, 1, 1), true, 'plan');
  if (marker === 'blocked') {
    addPolyline(rows, [
      [0, 0, 0],
      [1, 1, 0],
    ]);
    addPolyline(rows, [
      [1, 0, 0],
      [0, 1, 0],
    ]);
  }
  return new Float64Array(rows);
}

/** Each unit outline has its own double-precision origin. Moving the pointer
 * between free cells only changes that origin, leaving the line buffer intact. */
function markerPage(id: string) {
  let serial = 0;
  let anchor: Point | undefined;
  let kind: Marker | undefined;
  let count = 0;
  let opposite: Point | undefined;
  let mode: CameraView['mode'] | undefined;
  let zoom = 0;
  return (
    renderer: MarkerBackend,
    camera?: CameraView,
    next?: Point,
    marker?: Marker,
    other?: Point,
  ) => {
    if (!next || !marker || !camera) {
      if (anchor) {
        anchor = kind = undefined;
        count = 0;
        renderer.setChunk(id, null);
      }
      return 0;
    }
    const moved = !anchor || anchor.u !== next.u || anchor.v !== next.v;
    if (moved) {
      renderer.setChunk(id, { originU: next.u, originV: next.v, geometryRevision: ++serial });
      anchor = next;
    }
    if (
      kind !== marker ||
      (other &&
        (moved ||
          opposite?.u !== other.u ||
          opposite.v !== other.v ||
          mode !== camera.mode ||
          zoom !== camera.zoom))
    ) {
      mode = camera.mode;
      zoom = camera.zoom;
      opposite = other;
      const segments = outline(marker);
      const width = other ? arrowWidth(camera) : WIDTH_CSS;
      const style = { width, widthUnit: 'css' } as const;
      const lines: PolylineBatch[] = [
        {
          ...style,
          segments,
          color: marker === 'blocked' || (other && camera.mode === 'plan') ? 'outline' : 'accent',
          ...(marker === 'source' && { dash: { onCss: 6, offCss: 3 } }),
        },
      ];
      count = segments.length / SEGMENT_STRIDE;
      if (other) {
        // The middle of a footprint can show a roof, a side or bare
        // ground. Give the direction its own contrast on any material.
        const chevron = direction(camera, next, other);
        lines.push(
          { ...style, segments: chevron, width: width + 2, color: [1, 1, 1, 1] },
          { ...style, segments: chevron, color: [0.06, 0.08, 0.11, 1] },
        );
        count += (2 * chevron.length) / SEGMENT_STRIDE;
      }
      renderer.setOverlay(id, { revision: ++serial, polylines: lines });
      kind = marker;
    }
    return count;
  };
}

export function markerCost(target: boolean, blocked: boolean, swap: boolean): number {
  if (swap) {
    return 16;
  }
  return 4 + (target ? (blocked ? 6 : 4) : 0);
}

function tile() {
  return { left: 0, top: 0, right: 0, bottom: 0 };
}

function projectTile(camera: CameraView, point: Point, box: ReturnType<typeof tile>, pad = 0) {
  const { centerU, centerV, widthCss, heightCss, mode, zoom } = camera;
  const iso = mode === 'isometric';
  const u = point.u - centerU + 0.5;
  const v = point.v - centerV + 0.5;
  const x = widthCss / 2 + (iso ? (u - v) / 2 : u) * zoom;
  const y = heightCss / 2 + (iso ? (u + v) / 4 : v) * zoom;
  const dx = zoom / 2 + pad;
  const dy = (iso ? zoom / 4 : zoom / 2) + pad;
  box.left = x - dx;
  box.right = x + dx;
  box.top = y - dy;
  box.bottom = y + dy;
  return box;
}

const projected = tile();

/** Clip each side before probing it. A pointer can reach the ground even
 * when the entire perimeter lies offscreen or behind specimen windows. */
export function visibleMarker(
  camera: CameraView,
  point: Point,
  exposed: (x: number, y: number, strokeCss?: number) => boolean,
  other?: Point,
): boolean {
  const { left, right, top, bottom } = projectTile(camera, point, projected);
  const { widthCss, heightCss, zoom } = camera;

  if (other) {
    // Subpixel strokes can collapse both arms into a single dot.
    const width = arrowWidth(camera);
    if (width < 1) {
      return false;
    }
    const [a, tip, b] = arrow(camera, point, other);
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    if (
      !exposed(x + tip.x, y + tip.y, width) ||
      !exposed(x + (a.x + tip.x) / 2, y + (a.y + tip.y) / 2) ||
      !exposed(x + (b.x + tip.x) / 2, y + (b.y + tip.y) / 2)
    ) {
      return false;
    }
  }

  function edge(x: number, y: number, dx: number, dy: number): boolean {
    if ((!dx && (x < 0 || x >= widthCss)) || (!dy && (y < 0 || y >= heightCss))) {
      return false;
    }
    // Enumerate sides from left to right, or from top to bottom if vertical.
    const lo = Math.max(0, dx ? -x / dx : 0, dy ? (dy < 0 ? heightCss - y : -y) / dy : 0);
    const hi = Math.min(
      1,
      dx ? (widthCss - x) / dx : 1,
      dy ? (dy < 0 ? -y : heightCss - y) / dy : 1,
    );
    if (lo >= hi) {
      return false;
    }
    const middle = (lo + hi) / 2;
    const inset = 0.5 / Math.max(dx, Math.abs(dy));
    return (
      exposed(x + middle * dx, y + middle * dy) ||
      (lo + inset < middle &&
        (exposed(x + (lo + inset) * dx, y + (lo + inset) * dy) ||
          exposed(x + (hi - inset) * dx, y + (hi - inset) * dy)))
    );
  }

  if (camera.mode === 'plan') {
    return (
      edge(left, top, zoom, 0) ||
      edge(left, bottom, zoom, 0) ||
      edge(left, top, 0, zoom) ||
      edge(right, top, 0, zoom)
    );
  }
  const dx = zoom / 2;
  const dy = zoom / 4;
  return (
    edge(left, top + dy, dx, -dy) ||
    edge(left + dx, top, dx, dy) ||
    edge(left, top + dy, dx, dy) ||
    edge(left + dx, bottom, dx, -dy)
  );
}

export function createPlacementOverlay(): (
  renderer: MarkerBackend,
  camera?: CameraView,
  from?: Point,
  to?: Point,
  blocked?: boolean,
  swap?: boolean,
) => PlacementOverlay | undefined {
  const sourceId = 'placement:source';
  const targetId = 'placement:target';
  const source = markerPage(sourceId);
  const target = markerPage(targetId);
  const masks = [tile(), tile()];
  // Reserve the projected tile and its antialiased stroke for text only.
  // The destination still participates in normal surface hit testing.
  function reserve(index: number, camera: CameraView, point: Point): void {
    projectTile(camera, point, masks[index]!, WIDTH_CSS / 2 + 1);
  }
  const hint = {
    cost: 0,
    masks,
    maskCount: 0,
    append(out: string[]) {
      out.push(sourceId);
      if (hint.maskCount === 2) {
        out.push(targetId);
      }
    },
  };
  return (renderer, camera, from, to, blocked, swap) => {
    hint.maskCount = 0;
    if (from && camera) {
      reserve(hint.maskCount++, camera, from);
      if (to) {
        reserve(hint.maskCount++, camera, to);
      }
    }
    hint.cost = source(renderer, camera, from, swap ? 'swap' : 'source', swap ? to : undefined);
    // Crossing a lane hides the target but keeps its line buffer for the next slot.
    if (!from || to) {
      hint.cost += target(
        renderer,
        camera,
        to,
        swap ? 'swap' : blocked ? 'blocked' : 'free',
        swap ? from : undefined,
      );
    }
    return from ? hint : undefined;
  };
}
