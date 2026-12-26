import { check } from '../guards.js';
import { assertObjectAttached } from '../interaction/target-index.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../layout/detail.js';
import { routeEdgePath } from '../layout/edge-router.js';
import type { LayoutContact, Point } from '../layout/model.js';
import type { RouteIndex } from '../layout/route-index.js';
import type { Bounds } from '../layout/snapshot.js';
import type { RenderBackend } from '../render/backend.js';
import type { CameraView } from '../viewport/camera.js';
import { routeSections, type RouteCell } from './ground.js';
import type { PyramidTrace, RouteAnchors } from './pyramid-route.js';
import type { PyramidView } from './pyramid-view.js';
import type { RegionView } from './region-view.js';
import { intersects } from './visibility.js';

export type RouteBackend = Pick<RenderBackend, 'setChunk' | 'setOverlay'>;

export interface EdgeHighlight {
  readonly edgeId: string;
  readonly status: 'shown' | 'portal' | 'hidden' | 'budget' | 'blocked';
}

export interface RequestedEdge {
  install(backend: RouteBackend, isCurrent: () => boolean): void;
  release(backend: RouteBackend): void;
  readonly edgeId: string;
  readonly cost: number;
  readonly doors?: ReadonlySet<LayoutContact>;
  anchors: RouteAnchors | undefined;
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
  const { edgeId: resolvedId, sourceId, targetId, route, doors } = routeEdgePath(routing, edgeId);
  const blocked = !route;
  const source = endpointBounds(routing, index, sourceId);
  const target = endpointBounds(routing, index, targetId);
  const sliced = route ? routeSections(route, routing.origin, budget) : undefined;
  const cost = sliced?.cost ?? 0;
  return routePages(
    resolvedId,
    sliced,
    (camera, available, view) => {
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
    undefined,
    doors,
  );
}

/** Reprice against the mandatory rows of this specific cut before uploading.
 * Identical portals can share GPU pages across distinct selected rows. */
export function preparePyramidHighlight(
  trace: PyramidTrace,
  snapshot: PyramidView,
  view: RegionView,
  camera: CameraView,
  available: number,
  resident: RequestedEdge | undefined,
): RequestedEdge | 'budget' | 'blocked' | 'hidden' {
  const status = trace.resolve(snapshot, view, camera);
  if (status === 'hidden' || status === 'blocked') {
    return status;
  }
  const { source, target, cost } = trace;
  if (cost === 'blocked') {
    return 'blocked';
  }
  if (cost !== undefined && cost > available) {
    return 'budget';
  }
  if (resident?.anchors?.source === source && resident.anchors.target === target) {
    return resident;
  }
  const route = trace.route();
  if (!route) {
    trace.cost = 'blocked';
    return 'blocked';
  }
  const sliced = routeSections(route, snapshot.part.summary.fragment, available);
  trace.cost = sliced.cost;
  if (sliced.cost > available) {
    return 'budget';
  }
  return routePages(route.edgeId, sliced, status === 'portal' ? portal : shown, { source, target });
}

function portal(): 'portal' {
  return 'portal';
}
function shown(): 'shown' {
  return 'shown';
}

function routePages(
  edgeId: string,
  sliced: ReturnType<typeof routeSections> | undefined,
  admit: RequestedEdge['admit'],
  anchors?: RequestedEdge['anchors'],
  doors?: readonly LayoutContact[],
): RequestedEdge {
  let pending = sliced?.cells;
  const overlay = createRouteOverlay();
  return {
    edgeId,
    cost: sliced?.cost ?? 0,
    admit,
    anchors,
    ...(doors?.length ? { doors: new Set(doors) } : {}),
    install(backend, isCurrent) {
      if (!pending) {
        return;
      }
      for (const [key, cell] of pending) {
        if (!isCurrent()) {
          return;
        }
        overlay.add(backend, isCurrent, key, cell);
      }
      pending = undefined;
    },
    release(backend) {
      pending = undefined;
      this.anchors = undefined;
      overlay.release(backend);
    },
    append(out) {
      for (let i = 0; i < overlay.pages.length; i++) {
        out.push(overlay.pages[i]!);
      }
    },
  };
}

/** Keep only installed page IDs once the backend owns the line data. */
export function createRouteOverlay(): {
  readonly pages: readonly string[];
  add(backend: RouteBackend, isCurrent: () => boolean, key: string, cell: RouteCell): string;
  release(this: void, backend: RouteBackend): void;
} {
  const pages: string[] = [];
  return {
    pages,
    add(backend, isCurrent, key, { originU, originV, rows }) {
      const id = 'route:' + key;
      pages.push(id);
      backend.setChunk(id, { originU, originV, geometryRevision: 0 });
      if (isCurrent()) {
        backend.setOverlay(id, {
          revision: 0,
          polylines: [
            { segments: new Float64Array(rows), color: 'accent', widthUnit: 'css', width: 3 },
          ],
        });
      }
      return id;
    },
    release(backend) {
      while (pages.length) {
        backend.setChunk(pages.pop()!, null);
      }
    },
  };
}

/** This installation owns the resolved endpoint records. All port offsets
 * and physical ancestors stay unchanged within the leaf. */
export function moveRouteEnd(routing: RouteIndex, id: string, { u, v }: Point): void {
  Object.assign(routing.ends.get(id)!, { u, v });
}

/** Trace against the two candidate endpoints before publishing either the
 * new coordinates or a replacement set of sections. */
export function prepareMovedHighlight(
  routing: RouteIndex,
  index: ValidatedTargetData,
  requested: RequestedEdge,
  positions: ReadonlyMap<string, Point>,
  budget: number,
): RequestedEdge {
  const { sourceId, targetId } = routing.edges.get(requested.edgeId)!;
  if (!positions.has(sourceId) && !positions.has(targetId)) {
    return requested;
  }
  const ends = new Map([
    [sourceId, routing.ends.get(sourceId)!],
    [targetId, routing.ends.get(targetId)!],
  ]);
  for (const [id, end] of ends) {
    const point = positions.get(id);
    if (point) {
      ends.set(id, { ...end, u: point.u, v: point.v });
    }
  }
  return prepareHighlight({ ...routing, ends }, index, requested.edgeId, budget);
}
