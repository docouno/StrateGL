import type { Point } from '../layout/model.js';
import type { RenderBackend } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import type { CameraView } from '../viewport/camera.js';
import { addPolyline, footprintPath } from './lines.js';
import type { PreviewMask } from './previews.js';

type Marker = 'source' | 'free' | 'blocked';
const WIDTH_CSS = 3;
export type MarkerBackend = Pick<RenderBackend, 'setChunk' | 'setOverlay'>;

export interface PlacementOverlay {
  readonly cost: number;
  readonly masks: readonly PreviewMask[];
  readonly maskCount: number;
  append(out: string[]): void;
}

function stroke(marker: Marker) {
  const rows: number[] = [];
  // Every side spans one ground-axis pitch in either projection.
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
  return (renderer: MarkerBackend, next?: Point, marker?: Marker) => {
    if (!next || !marker) {
      if (anchor) {
        anchor = kind = undefined;
        count = 0;
        renderer.setChunk(id, null);
      }
      return 0;
    }
    if (!anchor || anchor.u !== next.u || anchor.v !== next.v) {
      renderer.setChunk(id, { originU: next.u, originV: next.v, geometryRevision: ++serial });
      anchor = next;
    }
    if (kind !== marker) {
      const segments = stroke(marker);
      renderer.setOverlay(id, {
        revision: ++serial,
        polylines: [
          {
            segments,
            width: WIDTH_CSS,
            widthUnit: 'css',
            color: marker === 'blocked' ? 'outline' : 'accent',
            ...(marker === 'source' && { dash: { onCss: 6, offCss: 3 } }),
          },
        ],
      });
      count = segments.length / SEGMENT_STRIDE;
      kind = marker;
    }
    return count;
  };
}

export function markerCost(target: boolean, blocked: boolean): number {
  return 4 + (target ? (blocked ? 6 : 4) : 0);
}

export function createPlacementOverlay(): (
  renderer: MarkerBackend,
  camera?: CameraView,
  from?: Point,
  to?: Point,
  blocked?: boolean,
) => PlacementOverlay | undefined {
  const sourceId = 'placement:source';
  const targetId = 'placement:target';
  const source = markerPage(sourceId);
  const target = markerPage(targetId);
  const masks = [
    { left: 0, top: 0, right: 0, bottom: 0 },
    { left: 0, top: 0, right: 0, bottom: 0 },
  ];
  // Reserve the projected tile and its antialiased stroke for text only.
  // The destination still participates in normal surface hit testing.
  function reserve(index: number, camera: CameraView, point: Point): void {
    const box = masks[index]!;
    const { centerU, centerV, widthCss, heightCss, mode, zoom } = camera;
    const iso = mode === 'isometric';
    const u = point.u - centerU + 0.5;
    const v = point.v - centerV + 0.5;
    const x = widthCss / 2 + (iso ? (u - v) / 2 : u) * zoom;
    const y = heightCss / 2 + (iso ? (u + v) / 4 : v) * zoom;
    const pad = WIDTH_CSS / 2 + 1;
    const dx = zoom / 2 + pad;
    const dy = (iso ? zoom / 4 : zoom / 2) + pad;
    box.left = x - dx;
    box.right = x + dx;
    box.top = y - dy;
    box.bottom = y + dy;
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
  return (renderer, camera, from, to, blocked) => {
    hint.maskCount = 0;
    if (from && camera) {
      reserve(hint.maskCount++, camera, from);
      if (to) {
        reserve(hint.maskCount++, camera, to);
      }
    }
    hint.cost = source(renderer, from, 'source');
    // Crossing a lane hides the target but keeps its line buffer for the next slot.
    if (!from || to) {
      hint.cost += target(renderer, to, blocked ? 'blocked' : 'free');
    }
    return from ? hint : undefined;
  };
}
