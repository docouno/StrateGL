import { check, typedArrayLength } from '../guards.js';
import type { TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN } from '../layout/detail.js';
import { routeEdge } from '../layout/edge-router.js';
import type { EdgeEnd, Port } from '../layout/model.js';
import type { RouteIndex } from '../layout/route-index.js';
import { forEachRow, type SceneIndex } from '../layout/validation.js';
import { readValidBounds } from '../layout/validate-snapshot.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import { routeSections } from './ground.js';
import type { RegionView } from './region-view.js';
import { intersects } from './visibility.js';

function sameEnd(a: EdgeEnd, b: EdgeEnd) {
  return a.entityId === b.entityId && a.portId === b.portId;
}

export interface SceneRouting extends RouteIndex {
  readonly containerBounds: ReadonlyMap<string, Bounds>;
}

/** Match the actual addresses and physical rows. Revisions and IDs
 * alone cannot distinguish two placements of the same graph. */
export function checkRouting(
  snapshot: SceneSnapshot,
  scene: SceneIndex,
  index: RouteIndex,
): SceneRouting {
  const mismatch = 'Routing layout does not match the scene';
  check(
    index.origin.u === snapshot.origin.u &&
      index.origin.v === snapshot.origin.v &&
      !typedArrayLength(snapshot.edgeSpans.startU) &&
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
    forEachRow(ports, 'ports', (port) => {
      const p = expected?.get(port.id);
      check(
        !!p && p.u === port.u && p.v === port.v && p.z === port.z && p.side === port.side,
        mismatch,
      );
    });
  }
  const parents = new Map(scene.containers.map((c) => [c.id, c.parentId]));
  forEachRow(snapshot.containers, 'containers', ({ id, parentId }) => {
    check(parents.get(id) === parentId, mismatch);
  });
  const containerBounds = new Map<string, Bounds>();
  forEachRow(snapshot.fragments, 'fragments', (f) => {
    const box = scene.fragments[scene.primary.get(f.logicalContainerId)!];
    check(
      !!box &&
        box.fragmentId === f.fragmentId &&
        box.spatialHostId === f.spatialHostId &&
        box.u === f.u &&
        box.v === f.v &&
        box.spanU === f.spanU &&
        box.spanV === f.spanV,
      mismatch,
    );
    checkPorts(f.logicalContainerId, f.ports ?? []);
    readValidBounds(f.bounds, box.bounds, mismatch);
    containerBounds.set(f.logicalContainerId, box.bounds);
  });
  for (const kind of ['nodes', 'landmarks'] as const) {
    const owners = new Map(scene[kind].map((n) => [n.id, n]));
    forEachRow(snapshot[kind], kind, (n) => {
      const owner = owners.get(n.id);
      check(
        !!owner &&
          n.containerId === owner.containerId &&
          (kind === 'nodes' || ('kind' in n && 'kind' in owner && n.kind === owner.kind)),
        mismatch,
      );
      checkPorts(n.id, n.ports);
    });
    forEachRow(snapshot.chunks, 'chunks', (chunk) => {
      const columns = chunk[kind];
      const count = typedArrayLength(columns.entityIndex);
      check(columns.entityIndex.length === count, mismatch);
      for (let i = 0; i < count; i++) {
        const { id } = snapshot[kind][columns.entityIndex[i]!]!;
        const box = index.ends.get(id)!;
        check(
          box.u - chunk.origin[0]! === columns.u[i] &&
            box.v - chunk.origin[1]! === columns.v[i] &&
            box.spanU === columns.spanU[i] &&
            box.spanV === columns.spanV[i] &&
            columns.baseZ[i] === 0 &&
            box.heightEnvelope === columns.heightEnvelope[i],
          mismatch,
        );
      }
    });
  }
  const seen = new Set<string>();
  forEachRow(snapshot.edges, 'edges', (edge) => {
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
  });
  return { ...index, containerBounds };
}

// A direct view uses the full fragment envelope or the packed object box.
// Resolve the requested pair once, without reopening snapshot rows on pan.
function endpointBounds(routing: SceneRouting, id: string): Bounds {
  const owner = routing.ends.get(id)!;
  if (owner.container) {
    return routing.containerBounds.get(id)!;
  }
  const { u, v, spanU, spanV, heightEnvelope } = owner;
  return {
    minU: u,
    minV: v,
    minZ: 0,
    maxU: u + spanU,
    maxV: v + spanV,
    maxHeightZ: heightEnvelope,
  };
}

function revealed(id: string, index: TargetIndex, view: RegionView) {
  const slot = index.slots.get(id)!;
  const rank = slot - index.containerCount;
  if (rank >= 0) {
    const part = view.ownerAt(rank);
    return part >= 0 && (view.level[part] === COARSE || view.level[part] === FULL);
  }
  const fragment = index.primaryFragments[slot]!;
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
  admit(index: TargetIndex, camera: CameraView, available: number, view?: RegionView): number;
  append(out: string[]): void;
}

/** The request outlives a frame. Only its admission depends on the active cut. */
export function prepareHighlight(
  routing: SceneRouting,
  edgeId: string,
  budget: number,
): RequestedEdge {
  const result = routeEdge(routing, edgeId);
  const { edge } = result;
  const source = endpointBounds(routing, edge.source.entityId);
  const target = endpointBounds(routing, edge.target.entityId);
  const path =
    result.status === 'routed' ? routeSections(result.route, routing.origin, budget) : undefined;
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
    admit(index, camera, available, view) {
      if (!path) {
        return 0;
      }
      const visible = view
        ? !view.targets.unsupported &&
          revealed(edge.source.entityId, index, view) &&
          revealed(edge.target.entityId, index, view)
        : intersects(camera, source) && intersects(camera, target);
      if (!visible) {
        candidate.status = 'hidden';
      } else if (path.cost > available) {
        candidate.status = 'budget';
      } else {
        candidate.status = 'shown';
        return path.cost;
      }
      return 0;
    },
    append(out) {
      if (candidate.status === 'shown') {
        for (const id of pages) {
          out.push(id);
        }
      }
    },
  };
}
