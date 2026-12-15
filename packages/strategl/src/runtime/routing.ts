import { check } from '../guards.js';
import { assertObjectAttached } from '../interaction/target-index.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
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
  admit(camera: CameraView, available: number, view?: RegionView): EdgeHighlight['status'];
  append(out: string[]): void;
}

// Containers are flat ground surfaces at z = 0 across picking, highlights and routes.
function endpointBounds(routing: RouteIndex, index: ValidatedTargetData, id: string): Bounds {
  const { u, v, spanU, spanV, container } = routing.ends.get(id)!;
  let maxHeightZ = 0;
  if (!container) {
    const slot = index.slots.get(id)!;
    assertObjectAttached(index, slot);
    const rank = slot - index.containerCount;
    const ci = index.entityChunks[rank]!;
    const columns = (rank < index.nodeCount ? index.chunkNodes : index.chunkLandmarks)[ci]!;
    const heightEnvelope = columns.heightEnvelope[index.entityRows[rank]!];
    check(heightEnvelope !== undefined, 'Interaction snapshot has detached geometry');
    maxHeightZ = heightEnvelope;
  }
  return { minU: u, minV: v, minZ: 0, maxU: u + spanU, maxV: v + spanV, maxHeightZ };
}

function revealed(id: string, index: ValidatedTargetData, view: RegionView): boolean {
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
  index: ValidatedTargetData,
  edgeId: string,
  budget: number,
): RequestedEdge {
  const { edgeId: resolvedId, sourceId, targetId, route } = routeEdgePath(routing, edgeId);
  const blocked = !route;
  const source = endpointBounds(routing, index, sourceId);
  const target = endpointBounds(routing, index, targetId);
  const sliced = route ? routeSections(route, routing.origin, budget) : undefined;
  const cost = sliced?.cost ?? 0;
  let pending: Map<string, RouteCell> | undefined = sliced?.cells;
  const pages: string[] = [];

  return {
    edgeId: resolvedId,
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
    admit(camera, available, view) {
      if (blocked) {
        return 'blocked';
      }
      const visible =
        intersects(camera, source) &&
        intersects(camera, target) &&
        (!view ||
          (!view.targets.unsupported &&
            revealed(sourceId, index, view) &&
            revealed(targetId, index, view)));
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
