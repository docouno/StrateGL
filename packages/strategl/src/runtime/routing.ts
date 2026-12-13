import { check, typedArrayLength } from '../guards.js';
import type { TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN } from '../layout/detail.js';
import { routeEdge } from '../layout/edge-router.js';
import type { EdgeEnd, Port } from '../layout/model.js';
import type { RouteIndex } from '../layout/route-index.js';
import { forEachRow, type SceneIndex } from '../layout/validation.js';
import { coversPrimary, readValidBounds } from '../layout/validate-snapshot.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import { routeSections } from './ground.js';
import type { PreparedRow } from './instances.js';
import type { RegionView } from './region-view.js';
import { intersects } from './visibility.js';

const mismatch = 'Routing layout does not match the scene';

function sameEnd(a: EdgeEnd, b: EdgeEnd) {
  return a.entityId === b.entityId && a.portId === b.portId;
}

export interface SceneRouting extends RouteIndex {
  readonly containerHeights: ReadonlyMap<string, number>;
}

/** Match the actual addresses and physical rows. Revisions and IDs
 * alone cannot distinguish two placements of the same graph. */
export function checkRouting(
  snapshot: SceneSnapshot,
  scene: SceneIndex,
  index: RouteIndex,
): SceneRouting {
  // Read edge metadata before validating any geometry it could affect.
  const { edges } = snapshot;
  check(index.edges.size === edges.length, mismatch);
  const seen = new Set<string>();
  forEachRow(edges, 'edges', (edge) => {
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
  const { u, v } = snapshot.origin;
  check(
    index.origin.u === u &&
      index.origin.v === v &&
      !typedArrayLength(snapshot.edgeSpans.startU) &&
      !snapshot.corridorIds.length &&
      scene.containers.length === snapshot.containers.length &&
      scene.nodes.length === snapshot.nodes.length &&
      scene.landmarks.length === snapshot.landmarks.length,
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
  const containerHeights = new Map<string, number>();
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
    check(coversPrimary(box, box.bounds), mismatch);
    let height = 0;
    for (const port of box.ports) {
      height = Math.max(height, port.z);
    }
    containerHeights.set(f.logicalContainerId, height);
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
      const height = scene.placements.get(n.id)!.heightEnvelope;
      containerHeights.set(
        owner.containerId,
        Math.max(containerHeights.get(owner.containerId)!, height, Math.fround(height)),
      );
    });
  }
  // Culling bounds may include slack. Fold the actual vertical envelopes once
  // so widening an ancestor's bounds cannot reveal an offscreen endpoint.
  for (let i = scene.parentFirst.length - 1; i >= 0; i--) {
    const id = scene.parentFirst[i]!;
    const box = scene.fragments[scene.primary.get(id)!]!;
    const height = containerHeights.get(id)!;
    check(box.bounds.maxHeightZ >= height, mismatch);
    const parent = parents.get(id)!;
    if (parent !== null) {
      containerHeights.set(parent, Math.max(containerHeights.get(parent)!, height));
    }
  }
  forEachRow(snapshot.chunks, 'chunks', ({ nodes, landmarks }) => {
    check(
      nodes.entityIndex.length === typedArrayLength(nodes.entityIndex) &&
        landmarks.entityIndex.length === typedArrayLength(landmarks.entityIndex),
      mismatch,
    );
  });
  return { ...index, containerHeights };
}

/** Compare the rows used to build the actual volumes, after reading host metadata. */
export function checkRoutingRows(
  index: RouteIndex,
  chunk: Chunk,
  rows: readonly PreparedRow[],
): void {
  for (const { record, request, u, v, z } of rows) {
    const box = index.ends.get(record.id)!;
    const { footprint, heightEnvelope } = request.source;
    check(
      box.u - chunk.origin[0]! === u &&
        box.v - chunk.origin[1]! === v &&
        box.spanU === footprint[0] &&
        box.spanV === footprint[1] &&
        z === 0 &&
        box.heightEnvelope === heightEnvelope,
      mismatch,
    );
  }
}

// Use the primary rectangle itself even if its packed bounds are conservative.
function endpointBounds(routing: SceneRouting, id: string): Bounds {
  const { u, v, spanU, spanV, container, heightEnvelope } = routing.ends.get(id)!;
  return {
    minU: u,
    minV: v,
    minZ: 0,
    maxU: u + spanU,
    maxV: v + spanV,
    maxHeightZ: container ? routing.containerHeights.get(id)! : heightEnvelope,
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
      const visible =
        intersects(camera, source) &&
        intersects(camera, target) &&
        (!view ||
          (!view.targets.unsupported &&
            revealed(edge.source.entityId, index, view) &&
            revealed(edge.target.entityId, index, view)));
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
