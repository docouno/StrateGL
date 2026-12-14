import { assertSlotAttached, type TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../layout/detail.js';
import { routeEdgePath } from '../layout/edge-router.js';
import type { RouteIndex } from '../layout/route-index.js';
import type { Bounds } from '../layout/snapshot.js';
import type { RenderBackend } from '../render/backend.js';
import type { CameraView } from '../viewport/camera.js';
import { routeSections, type RouteCell } from './ground.js';
import type { RegionView } from './region-view.js';
import { intersects } from './visibility.js';

export type RouteBackend = Pick<RenderBackend, 'setChunk' | 'setOverlay'>;

export interface EdgeHighlight {
  readonly edgeId: string;
  readonly status: 'shown' | 'hidden' | 'budget' | 'blocked';
}

export interface RequestedEdge {
  readonly edgeId: string;
  readonly cost: number;
  install(backend: RouteBackend): void;
  release(backend: RouteBackend): void;
  admit(
    camera: CameraView,
    available: number,
    index?: TargetIndex,
    view?: RegionView,
  ): EdgeHighlight['status'];
  append(out: string[]): void;
}

// Containers are flat ground surfaces at z = 0 across picking, highlights and routes.
function endpointBounds(routing: RouteIndex, index: TargetIndex, id: string): Bounds {
  const { u, v, spanU, spanV, container } = routing.ends.get(id)!;
  let maxHeightZ = 0;
  if (!container) {
    const slot = index.slots.get(id)!;
    assertSlotAttached(index, slot);
    const rank = slot - index.containerCount;
    const chunk = index.snapshot.chunks[index.entityChunks[rank]!]!;
    const columns = rank < index.nodeCount ? chunk.nodes : chunk.landmarks;
    maxHeightZ = columns.heightEnvelope[index.entityRows[rank]!]!;
  }
  return { minU: u, minV: v, minZ: 0, maxU: u + spanU, maxV: v + spanV, maxHeightZ };
}

function revealed(id: string, index: TargetIndex, view: RegionView): boolean {
  const slot = index.slots.get(id)!;
  const rank = slot - index.containerCount;
  if (rank >= 0) {
    const part = view.ownerAt(rank);
    return part >= 0 && (view.level[part] === COARSE || view.level[part] === FULL);
  }
  const fragment = index.primaryFragments[slot]!;
  const part = view.model.regionByFragment[fragment]!;
  const region = view.model.regions[part]!;
  const level = view.level[part];
  return (
    view.targets.visible(id) &&
    (level === OPEN ||
      level === COARSE ||
      level === FULL ||
      (level === SUMMARY && !region.children.length && !region.rows.length))
  );
}

/** The request outlives a frame. Only its admission depends on the active cut. */
export function prepareHighlight(
  routing: RouteIndex,
  index: TargetIndex,
  edgeId: string,
  budget: number,
): RequestedEdge {
  const traced = routeEdgePath(routing, edgeId);
  const source = endpointBounds(routing, index, traced.sourceId);
  const target = endpointBounds(routing, index, traced.targetId);
  const sliced = traced.route ? routeSections(traced.route, routing.origin, budget) : undefined;
  const cost = sliced?.cost ?? 0;
  let pending: Map<string, RouteCell> | undefined = sliced?.cells;
  const pages: string[] = [];

  return {
    edgeId: traced.edgeId,
    cost,
    install(backend) {
      if (!pending) {
        return;
      }
      for (const [key, { originU, originV, rows }] of pending) {
        const id = 'route:' + key;
        backend.setChunk(id, { originU, originV, geometryRevision: 0 });
        backend.setOverlay(id, {
          revision: 0,
          polylines: [
            { segments: new Float64Array(rows), color: 'accent', widthUnit: 'css', width: 3 },
          ],
        });
        pages.push(id);
      }
      pending = undefined;
    },
    release(backend) {
      for (let i = 0; i < pages.length; i++) {
        backend.setChunk(pages[i]!, null);
      }
    },
    admit(camera, available, targetIndex, view) {
      if (!sliced) {
        return 'blocked';
      }
      const visible =
        intersects(camera, source) &&
        intersects(camera, target) &&
        (!view ||
          (!view.targets.unsupported &&
            revealed(traced.sourceId, targetIndex!, view) &&
            revealed(traced.targetId, targetIndex!, view)));
      if (!visible) {
        return 'hidden';
      }
      return cost > available ? 'budget' : 'shown';
    },
    append(out) {
      for (let i = 0; i < pages.length; i++) {
        out.push(pages[i]!);
      }
    },
  };
}
