import type { TargetIndex } from '../interaction/target-index.js';
import type { ObjectColumns } from '../layout/columns.js';
import type { Bounds, Chunk } from '../layout/snapshot.js';
import type { CameraView } from '../viewport/camera.js';
import { intersectsFrustum, ISO_HEIGHT, upper } from '../viewport/geometry.js';

export function reserveMargin(camera: CameraView): number {
  return 1 + 0.011 * Math.max(camera.widthCss, camera.heightCss);
}

// The general camera query deliberately widens world coordinates. For the
// grid, subtract the camera first so the same SAT widens only local values.
function intersectsLocal(
  camera: CameraView,
  margin: number,
  u0: number,
  v0: number,
  z0: number,
  u1: number,
  v1: number,
  z1: number,
): boolean {
  const { mode, zoom, widthCss, heightCss } = camera;
  if (
    widthCss === 0 ||
    heightCss === 0 ||
    widthCss / 2 + margin < 0 ||
    heightCss / 2 + margin < 0
  ) {
    return false;
  }
  const scale = mode === 'plan' ? zoom : zoom / 2;
  const x = upper((widthCss / 2 + margin) / scale);
  const y = upper((heightCss / 2 + margin) / scale);
  return intersectsFrustum(mode, 0, 0, x, y, y + x / 2, u0, v0, z0, u1, v1, z1);
}

export function intersects(camera: CameraView, bounds: Bounds, marginCss = 0): boolean {
  const { centerU, centerV } = camera;
  return intersectsLocal(
    camera,
    marginCss,
    bounds.minU - centerU,
    bounds.minV - centerV,
    bounds.minZ,
    bounds.maxU - centerU,
    bounds.maxV - centerV,
    bounds.maxHeightZ,
  );
}

/** Fast path for a subtree whose projected envelope fits entirely in the view. */
export function contains(camera: CameraView, bounds: Bounds, marginCss = 0): boolean {
  const { mode, zoom, centerU, centerV } = camera;
  const scale = mode === 'plan' ? zoom : zoom / 2;
  const x = (camera.widthCss / 2 + marginCss) / scale;
  const y = (camera.heightCss / 2 + marginCss) / scale;
  const u0 = bounds.minU - centerU;
  const u1 = bounds.maxU - centerU;
  const v0 = bounds.minV - centerV;
  const v1 = bounds.maxV - centerV;
  if (mode === 'plan') {
    return u0 >= -x && u1 <= x && v0 >= -y && v1 <= y;
  }
  return (
    u0 - v1 >= -x &&
    u1 - v0 <= x &&
    u0 / 2 + v0 / 2 - ISO_HEIGHT * bounds.maxHeightZ >= -y &&
    u1 / 2 + v1 / 2 - ISO_HEIGHT * bounds.minZ <= y
  );
}

export function rowVisible(
  camera: CameraView,
  chunk: Chunk,
  columns: ObjectColumns,
  row: number,
  marginCss = 0,
): boolean {
  // Both grid endpoints are validated safe integers. Subtract the center
  // once per endpoint, exactly as for page bounds. Adding local offsets to
  // a rounded camera delta can otherwise lose a contact near world zero.
  const { centerU, centerV } = camera;
  const u = chunk.origin[0]! + columns.u[row]!;
  const v = chunk.origin[1]! + columns.v[row]!;
  const z = columns.baseZ[row]!;
  return intersectsLocal(
    camera,
    marginCss,
    u - centerU,
    v - centerV,
    z,
    u + columns.spanU[row]! - centerU,
    v + columns.spanV[row]! - centerV,
    z + columns.heightEnvelope[row]!,
  );
}

// Preserve the low bits of a fractional port at a large grid origin.
function portDelta(base: number, offset: number, center: number): number {
  const end = base + offset;
  const added = end - base;
  const error = base - (end - added) + (offset - added);
  return end - center + error;
}

export function visibleRank(
  index: TargetIndex,
  camera: CameraView,
  rank: number,
  margin = 0,
): boolean {
  const peak = index.peak;
  if (peak) {
    const { centerU, centerV } = camera;
    return (
      rank === peak.rank &&
      intersectsLocal(
        camera,
        margin,
        peak.u - centerU,
        peak.v - centerV,
        0,
        peak.u + peak.spanU - centerU,
        peak.v + peak.spanV - centerV,
        peak.heightEnvelope,
      )
    );
  }
  const chunk = index.snapshot.chunks[index.entityChunks[rank]!]!;
  const columns = rank < index.nodeCount ? chunk.nodes : chunk.landmarks;
  return rowVisible(camera, chunk, columns, index.entityRows[rank]!, margin);
}

/** A port keeps its authored height even when the packed envelope rounded down.
 * It can justify detail without making the object itself a presented target. */
export function visibleContent(
  index: TargetIndex,
  camera: CameraView,
  rank: number,
  margin: number,
): boolean {
  if (visibleRank(index, camera, rank, margin)) {
    return true;
  }
  if (camera.mode === 'plan') {
    return false;
  }
  const { snapshot, nodeCount } = index;
  const entity = rank < nodeCount ? snapshot.nodes[rank]! : snapshot.landmarks[rank - nodeCount]!;
  for (const port of entity.ports) {
    const chunk = snapshot.chunks[index.entityChunks[rank]!]!;
    const columns = rank < nodeCount ? chunk.nodes : chunk.landmarks;
    const row = index.entityRows[rank]!;
    if (port.z > columns.heightEnvelope[row]!) {
      const u = portDelta(chunk.origin[0]! + columns.u[row]!, port.u, camera.centerU);
      const v = portDelta(chunk.origin[1]! + columns.v[row]!, port.v, camera.centerV);
      const z = columns.baseZ[row]! + port.z;
      if (intersectsLocal(camera, margin, u, v, z, u, v, z)) {
        return true;
      }
    }
  }
  return false;
}
