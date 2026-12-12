import { check } from '../guards.js';
import type { TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN } from '../layout/detail.js';
import type { EdgeRouteResult } from '../layout/edge-router.js';
import type { EdgeEnd, GraphLayout, Port } from '../layout/model.js';
import type { RouteIndex } from '../layout/route-index.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import { routeSections } from './ground.js';
import type { RegionView } from './region-view.js';
import { intersects, visibleRank } from './visibility.js';

function sameEnd(a: EdgeEnd, b: EdgeEnd) {
  return a.entityId === b.entityId && a.portId === b.portId;
}

/** Match the actual addresses and physical rows. Revisions and IDs
 * alone cannot distinguish two placements of the same graph. */
export function checkRouting(
  snapshot: SceneSnapshot,
  { scene }: GraphLayout,
  index: RouteIndex,
): void {
  const mismatch = 'Routing layout does not match the scene';
  check(
    index.origin.u === snapshot.origin.u &&
      index.origin.v === snapshot.origin.v &&
      !snapshot.edgeSpans.startU.length &&
      !snapshot.corridorIds.length &&
      scene.containers.length === snapshot.containers.length &&
      scene.nodes.length === snapshot.nodes.length &&
      scene.landmarks.length === snapshot.landmarks.length &&
      index.edges.size === snapshot.edges.length,
    mismatch,
  );
  function checkPorts(id: string, ports: readonly Port[]) {
    const expected = index.ends.get(id)?.ports;
    check((expected?.size ?? 0) === ports.length, mismatch);
    for (const port of ports) {
      const p = expected?.get(port.id);
      check(
        !!p && p.u === port.u && p.v === port.v && p.z === port.z && p.side === port.side,
        mismatch,
      );
    }
  }
  const parents = new Map(scene.containers.map((c) => [c.id, c.parentId]));
  for (const { id, parentId } of snapshot.containers) {
    check(parents.get(id) === parentId, mismatch);
  }
  const fragments = new Map(scene.fragments.map((f) => [f.fragmentId, f]));
  for (const f of snapshot.fragments) {
    const box = fragments.get(f.fragmentId);
    check(
      !!box &&
        box.logicalContainerId === f.logicalContainerId &&
        box.spatialHostId === f.spatialHostId &&
        box.u === f.u &&
        box.v === f.v &&
        box.spanU === f.spanU &&
        box.spanV === f.spanV,
      mismatch,
    );
    checkPorts(f.logicalContainerId, f.ports ?? []);
  }
  const heights = new Map(scene.placements.map((p) => [p.entityId, Math.fround(p.heightEnvelope)]));
  for (const kind of ['nodes', 'landmarks'] as const) {
    const owners = new Map(scene[kind].map((n) => [n.id, n]));
    for (const n of snapshot[kind]) {
      const owner = owners.get(n.id);
      check(
        !!owner &&
          n.containerId === owner.containerId &&
          (kind === 'nodes' || ('kind' in n && 'kind' in owner && n.kind === owner.kind)),
        mismatch,
      );
      checkPorts(n.id, n.ports);
    }
    for (const chunk of snapshot.chunks) {
      const columns = chunk[kind];
      for (let i = 0; i < columns.entityIndex.length; i++) {
        const { id } = snapshot[kind][columns.entityIndex[i]!]!;
        const box = index.ends.get(id)!;
        check(
          box.u - chunk.origin[0]! === columns.u[i] &&
            box.v - chunk.origin[1]! === columns.v[i] &&
            box.spanU === columns.spanU[i] &&
            box.spanV === columns.spanV[i] &&
            columns.baseZ[i] === 0 &&
            heights.get(id) === columns.heightEnvelope[i],
          mismatch,
        );
      }
    }
  }
  const seen = new Set<string>();
  for (const edge of snapshot.edges) {
    check(!seen.has(edge.id), mismatch);
    seen.add(edge.id);
    const other = index.edges.get(edge.id);
    check(
      !!other &&
        edge.directed === other.directed &&
        sameEnd(edge.source, other.source) &&
        sameEnd(edge.target, other.target),
      mismatch,
    );
  }
}

function revealed(id: string, index: TargetIndex, camera: CameraView, view?: RegionView) {
  const slot = index.slots.get(id)!;
  const rank = slot - index.containerCount;
  if (rank >= 0) {
    if (!view) {
      return visibleRank(index, camera, rank);
    }
    const part = view.ownerAt(rank);
    return part >= 0 && (view.level[part] === COARSE || view.level[part] === FULL);
  }
  const fragment = index.primaryFragments[slot]!;
  if (!view) {
    return intersects(camera, index.snapshot.fragments[fragment]!.bounds);
  }
  const level = view.level[view.model.regionByFragment[fragment]!];
  return view.targets.visible(id) && (level === OPEN || level === COARSE || level === FULL);
}

export interface EdgeHighlight {
  readonly edgeId: string;
  readonly status: 'shown' | 'hidden' | 'budget' | 'blocked';
}

export interface RequestedEdge {
  readonly candidate: EdgeHighlight;
  install(backend: OwnedWebGL2Backend): void;
  release(backend: OwnedWebGL2Backend): void;
  append(
    index: TargetIndex,
    camera: CameraView,
    out: string[],
    available: number,
    view?: RegionView,
  ): number;
}

/** The request outlives a frame. Only its admission depends on the active cut. */
export function prepareHighlight(
  result: EdgeRouteResult,
  snapshot: SceneSnapshot,
  budget: number,
): RequestedEdge {
  const { edge } = result;
  const path =
    result.status === 'routed' ? routeSections(result.route, snapshot.origin, budget) : undefined;
  const pages: string[] = [];
  const candidate = { edgeId: edge.id, status: 'blocked' } as {
    edgeId: string;
    status: EdgeHighlight['status'];
  };
  return {
    candidate,
    install(backend: OwnedWebGL2Backend) {
      if (!path) {
        return;
      }
      for (const [key, { origin, rows }] of path.cells) {
        const id = 'route:' + key;
        backend.setChunk(id, { originU: origin[0]!, originV: origin[1]!, geometryRevision: 0 });
        backend.setOverlay(id, {
          revision: 0,
          polylines: [
            { segments: new Float64Array(rows), color: 'accent', widthUnit: 'css', width: 3 },
          ],
        });
        pages.push(id);
      }
      path.cells.clear();
    },
    release(backend: OwnedWebGL2Backend) {
      for (const id of pages) {
        backend.setChunk(id, null);
      }
    },
    append(
      index: TargetIndex,
      camera: CameraView,
      out: string[],
      available: number,
      view?: RegionView,
    ) {
      if (!path) {
        return 0;
      }
      if (
        view?.targets.unsupported ||
        !revealed(edge.source.entityId, index, camera, view) ||
        !revealed(edge.target.entityId, index, camera, view)
      ) {
        candidate.status = 'hidden';
      } else if (path.cost > available) {
        candidate.status = 'budget';
      } else {
        candidate.status = 'shown';
        for (const id of pages) {
          out.push(id);
        }
        return path.cost;
      }
      return 0;
    },
  };
}
