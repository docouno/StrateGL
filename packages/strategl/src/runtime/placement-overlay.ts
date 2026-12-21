import type { Point } from '../layout/model.js';
import type { RenderBackend } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import { addPolyline, footprintPath } from './lines.js';

type Marker = 'source' | 'free' | 'blocked';
export type MarkerBackend = Pick<RenderBackend, 'setChunk' | 'setOverlay'>;

export interface PlacementOverlay {
  readonly cost: number;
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
            width: 3,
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
  from?: Point,
  to?: Point,
  blocked?: boolean,
) => PlacementOverlay | undefined {
  const sourceId = 'placement:source';
  const targetId = 'placement:target';
  const source = markerPage(sourceId);
  const target = markerPage(targetId);
  let showTarget = false;
  const hint = {
    cost: 0,
    append(out: string[]) {
      out.push(sourceId);
      if (showTarget) {
        out.push(targetId);
      }
    },
  };
  return (renderer, from, to, blocked) => {
    showTarget = !!to;
    hint.cost = source(renderer, from, 'source');
    // Crossing a lane hides the target but keeps its line buffer for the next slot.
    if (!from || to) {
      hint.cost += target(renderer, to, blocked ? 'blocked' : 'free');
    }
    return from ? hint : undefined;
  };
}
