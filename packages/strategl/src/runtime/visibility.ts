import { check } from '../guards.js';
import type { TargetIndex } from '../interaction/target-index.js';
import type { ObjectColumns } from '../layout/columns.js';
import { COARSE, SUMMARY } from '../layout/detail.js';
import type { Bounds, Chunk } from '../layout/snapshot.js';
import type { SummaryCell, SummaryModel, SummaryRegion } from '../layout/summary.js';
import { RUN_STRIDE } from '../layout/summary-grid.js';
import { INSTANCE_STRIDE } from '../render/descriptors.js';
import type { CameraView } from '../viewport/camera.js';
import { intersectsFrustum, ISO_HEIGHT, upper, type ScreenPoint } from '../viewport/geometry.js';
import type { AssemblyDetail } from '../world/types.js';
import type { ObjectEntry } from './instances.js';
import type { ExposedPixel } from './previews.js';
import type { PyramidView } from './pyramid-view.js';
import type { Selection } from './selector.js';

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

export function intersects(
  camera: CameraView,
  bounds: Bounds,
  marginCss = 0,
  top: number = bounds.maxHeightZ,
): boolean {
  const { centerU, centerV } = camera;
  return intersectsLocal(
    camera,
    marginCss,
    bounds.minU - centerU,
    bounds.minV - centerV,
    bounds.minZ,
    bounds.maxU - centerU,
    bounds.maxV - centerV,
    top,
  );
}

/** Exclude edge-only intersections using half a backing pixel. */
export function pyramidMargin(
  camera: CameraView,
  frame: { widthPx: number; heightPx: number },
): number {
  return -Math.min(
    8,
    camera.widthCss / 4,
    camera.heightCss / 4,
    camera.widthCss / (2 * frame.widthPx),
    camera.heightCss / (2 * frame.heightPx),
  );
}

/** Both cuts share the root's ground. */
export function visibleGround(camera: CameraView, bounds: Bounds, margin: number): boolean {
  const { centerU, centerV } = camera;
  return intersectsLocal(
    camera,
    margin,
    bounds.minU - centerU,
    bounds.minV - centerV,
    0,
    bounds.maxU - centerU,
    bounds.maxV - centerV,
    0,
  );
}

function visiblePyramidObject(
  camera: CameraView,
  snapshot: PyramidView,
  rank: number,
  margin: number,
): boolean {
  const shape = snapshot.silhouettes[rank]!;
  if (shape.type === 'boxes') {
    const row = snapshot.objects[rank]!;
    const { centerU, centerV } = camera;
    for (const { min, max } of shape.boxes) {
      if (
        intersectsLocal(
          camera,
          margin,
          localDelta(row.u, min[0], centerU),
          localDelta(row.v, min[1], centerV),
          min[2],
          localDelta(row.u, max[0], centerU),
          localDelta(row.v, max[1], centerV),
          max[2],
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function visibleCellRuns(
  camera: CameraView,
  originU: number,
  originV: number,
  cell: SummaryCell,
  margin: number,
  useCellHeight = false,
): boolean {
  if (!intersects(camera, cell.bounds, margin)) {
    return false;
  }
  const { centerU, centerV } = camera;
  const { runs, blockHeight, peakOffset } = cell;
  const topZ = useCellHeight ? cell.bounds.maxHeightZ : blockHeight;
  let row = 0;
  for (let i = 0; i < runs.length; i += RUN_STRIDE) {
    const baseV = originV + runs[i + 1]!;
    const spanU = runs[i + 2]!;
    const spanV = runs[i + 3]!;
    const v0 = baseV - centerV;
    const v1 = baseV + spanV - centerV;
    const step = runs[i + 4]!;
    const count = runs[i + 5]!;
    for (let j = 0; j < count; j++, row++) {
      if (row === peakOffset) {
        continue;
      }
      const baseU = originU + (runs[i]! + j * step);
      if (
        intersectsLocal(camera, margin, baseU - centerU, v0, 0, baseU + spanU - centerU, v1, topZ)
      ) {
        return true;
      }
    }
  }
  return false;
}

function visibleSummaryRuns(
  camera: CameraView,
  originU: number,
  originV: number,
  cells: readonly SummaryCell[],
  margin: number,
  useCellHeight = false,
): boolean {
  for (let c = 0; c < cells.length; c++) {
    if (visibleCellRuns(camera, originU, originV, cells[c]!, margin, useCellHeight)) {
      return true;
    }
  }
  return false;
}

export function visibleSummary(
  camera: CameraView,
  region: SummaryRegion,
  raisedPortZ?: (rank: number) => number,
): boolean {
  const { peak, fragment, cells } = region;
  if (peak !== null) {
    const { centerU, centerV } = camera;
    const height = raisedPortZ
      ? Math.max(peak.heightEnvelope, raisedPortZ(peak.rank))
      : peak.heightEnvelope;
    if (
      intersectsLocal(
        camera,
        0,
        peak.u - centerU,
        peak.v - centerV,
        0,
        peak.u + peak.spanU - centerU,
        peak.v + peak.spanV - centerV,
        height,
      )
    ) {
      return true;
    }
  }
  return visibleSummaryRuns(camera, fragment.u, fragment.v, cells, 0, true);
}

/** 0 = nothing visible, 1 = proven member visible, 2 = promoted peak visible.
 * Near runs represent exact object footprints; far cells witness a member only
 * when the whole occupied cell is contained in the viewport (never empty gaps). */
export function visibleFrontier(
  index: TargetIndex,
  region: SummaryRegion,
  camera: CameraView,
): 0 | 1 | 2 {
  if (region.peak !== null && visibleContent(index, camera, region.peak.rank, 0)) {
    return 2;
  }
  const { u, v } = region.fragment;
  const { cells } = region;
  for (let c = 0; c < cells.length; c++) {
    const cell = cells[c]!;
    if (!cell.far) {
      if (visibleCellRuns(camera, u, v, cell, 0, true)) {
        return 1;
      }
    } else if ((cell.count > 0 || cell.blockCount > 0) && contains(camera, cell.bounds)) {
      return 1;
    }
  }
  return 0;
}

/** Above the ground only rendered surfaces count. A port or a tall
 * culling envelope alone is insufficient. */
export function visibleRegionVolume(
  camera: CameraView,
  snapshot: PyramidView,
  region: SummaryRegion,
  level: number,
  margin: number,
): boolean {
  const { rows, peak, fragment, cells } = region;
  if (level === COARSE) {
    for (let r = 0; r < rows.length; r++) {
      if (visiblePyramidObject(camera, snapshot, rows[r]!, margin)) {
        return true;
      }
    }
  }
  return (
    level === SUMMARY &&
    ((peak !== null && visiblePyramidObject(camera, snapshot, peak.rank, margin)) ||
      visibleSummaryRuns(camera, fragment.u, fragment.v, cells, margin))
  );
}

export function visiblePyramidVolume(
  camera: CameraView,
  snapshot: PyramidView,
  view: Pick<Selection, 'active' | 'level'>,
  margin: number,
): boolean {
  const { regions } = snapshot.model;
  for (let a = 0; a < view.active.length; a++) {
    const part = view.active[a]!;
    if (visibleRegionVolume(camera, snapshot, regions[part]!, view.level[part]!, margin)) {
      return true;
    }
  }
  return false;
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
  chunk: Pick<Chunk, 'origin'>,
  columns: ObjectColumns,
  row: number,
  marginCss = 0,
  height?: number,
): boolean {
  // Both grid endpoints are validated safe integers. Subtract the center
  // once per endpoint, exactly as for page bounds. Adding local offsets to
  // a rounded camera delta can otherwise lose a contact near world zero.
  const originU = chunk.origin[0];
  const originV = chunk.origin[1];
  const localU = columns.u[row];
  const localV = columns.v[row];
  const z = columns.baseZ[row];
  const spanU = columns.spanU[row];
  const spanV = columns.spanV[row];
  const heightEnvelope = columns.heightEnvelope[row];
  check(
    originU !== undefined &&
      originV !== undefined &&
      localU !== undefined &&
      localV !== undefined &&
      z !== undefined &&
      spanU !== undefined &&
      spanV !== undefined &&
      heightEnvelope !== undefined,
    'Invalid or detached snapshot chunk',
  );
  const { centerU, centerV } = camera;
  const u = originU + localU;
  const v = originV + localV;
  return intersectsLocal(
    camera,
    marginCss,
    u - centerU,
    v - centerV,
    z,
    u + spanU - centerU,
    v + spanV - centerV,
    z + (height ?? heightEnvelope),
  );
}

// Preserve the low bits of fractional offsets at a large grid origin.
function localDelta(base: number, offset: number, center: number): number {
  const end = base + offset;
  const added = end - base;
  const error = base - (end - added) + (offset - added);
  return end - center + error;
}

/** Find an exposed point inside the clipped projection of a solid box.
 * The top and bottom of an isometric box have slopes of ±1/2. Restrict
 * the horizontal range to columns that actually enter the viewport. */
function exposedBox(
  camera: CameraView,
  u0: number,
  v0: number,
  z0: number,
  u1: number,
  v1: number,
  z1: number,
  exposedPixel: (x: number, y: number) => ExposedPixel | null,
  preferred: ScreenPoint | undefined,
): boolean {
  const { mode, zoom, widthCss, heightCss } = camera;
  const iso = mode === 'isometric';
  const k = iso ? zoom / 2 : zoom;
  const top = heightCss / 2 + k * (iso ? (u0 + v0) / 2 - ISO_HEIGHT * z1 : v0);
  const bottom = heightCss / 2 + k * (iso ? (u1 + v1) / 2 - ISO_HEIGHT * z0 : v1);
  const topX = widthCss / 2 + k * (u0 - v0);
  const bottomX = widthCss / 2 + k * (u1 - v1);
  let left = Math.max(0, widthCss / 2 + k * (iso ? u0 - v1 : u0));
  let right = Math.min(widthCss, widthCss / 2 + k * (iso ? u1 - v0 : u1));
  if (iso) {
    left = Math.max(left, topX - 2 * (heightCss - top), bottomX - 2 * bottom);
    right = Math.min(right, topX + 2 * (heightCss - top), bottomX + 2 * bottom);
  }
  if (left >= right) {
    return false;
  }
  // A clipped footprint can miss all pixel centers. Plan already has
  // exact rectangle bounds. Only isometric samples need a scene hit.
  function exposed(x: number, y: number): boolean {
    const pixel = exposedPixel(x, y);
    return (
      !!pixel &&
      (iso ||
        (pixel.x - pixel.marginX > left &&
          pixel.x + pixel.marginX < right &&
          pixel.y - pixel.marginY > top &&
          pixel.y + pixel.marginY < bottom))
    );
  }

  // Picking includes a boundary. Only probe inside the clipped shape,
  // even when we have an actual press in a narrow opening.
  function column(x: number, y?: number): boolean {
    if (x <= left || x >= right) {
      return false;
    }
    const lo = Math.max(0, iso ? top + Math.abs(x - topX) / 2 : top);
    const hi = Math.min(heightCss, iso ? bottom - Math.abs(x - bottomX) / 2 : bottom);
    if (y !== undefined) {
      return y > lo && y < hi && exposed(x, y);
    }
    return (
      lo < hi &&
      (exposed(x, (lo + hi) / 2) || (hi - lo > 1 && (exposed(x, lo + 0.5) || exposed(x, hi - 0.5))))
    );
  }

  // Probe the center and both ends of each span. On non-square roofs
  // the top and bottom corners can lie between these columns.
  const middle = (left + right) / 2;
  return (
    (!!preferred && column(preferred.x, preferred.y)) ||
    column(middle) ||
    (right - left > 1 && (column(left + 0.5) || column(right - 0.5))) ||
    (iso &&
      ((topX !== middle && column(topX, top + 0.5)) ||
        (bottomX !== middle && column(bottomX, bottom - 0.5))))
  );
}

/** Only the current stage counts. An envelope can extend above it or
 * include empty space between its parts. */
export function visibleNode(
  camera: CameraView,
  chunk: Chunk,
  row: number,
  entry: ObjectEntry,
  detail: AssemblyDetail,
  exposed: (x: number, y: number) => ExposedPixel | null,
  preferred: ScreenPoint | undefined,
): boolean {
  const originU = chunk.origin[0]!;
  const originV = chunk.origin[1]!;
  // Exclude edge-only contacts despite the frustum's conservative widening.
  // When a tall roof touches the viewport, the local camera deltas involved
  // in the projection can be much larger than the viewport itself.
  const extent = Math.max(
    1,
    Math.abs(originU + entry.u - camera.centerU),
    Math.abs(originV + entry.v - camera.centerV),
  );
  const margin =
    -32 * Number.EPSILON * Math.max(camera.widthCss, camera.heightCss, camera.zoom * extent);
  if (!rowVisible(camera, chunk, chunk.nodes, row, margin)) {
    return false;
  }
  if (camera.mode === 'plan') {
    const u = originU + entry.u - camera.centerU;
    const v = originV + entry.v - camera.centerV;
    return exposedBox(camera, u, v, 0, u + 1, v + 1, 0, exposed, preferred);
  }
  const { page, offset, capacity } = entry.addresses[detail === 'full' ? 0 : 1];
  const { geometry } = page;
  const end = (offset + capacity) * INSTANCE_STRIDE;
  for (let i = offset * INSTANCE_STRIDE; i < end; i += INSTANCE_STRIDE) {
    const spanU = geometry[i + 3]!;
    if (spanU === 0) {
      break; // The remaining slots are reserved for larger stages.
    }
    const u = geometry[i]!;
    const v = geometry[i + 1]!;
    const z = geometry[i + 2]!;
    const u0 = localDelta(originU, u, camera.centerU);
    const v0 = localDelta(originV, v, camera.centerV);
    const u1 = localDelta(originU, u + spanU, camera.centerU);
    const v1 = localDelta(originV, v + geometry[i + 4]!, camera.centerV);
    const z1 = z + geometry[i + 5]!;
    if (
      intersectsLocal(camera, margin, u0, v0, z, u1, v1, z1) &&
      exposedBox(camera, u0, v0, z, u1, v1, z1, exposed, preferred)
    ) {
      return true;
    }
  }
  return false;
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
  raisedPortZ?: SummaryModel['raisedPortZ'],
): boolean {
  if (visibleRank(index, camera, rank, margin)) {
    return true;
  }
  if (camera.mode === 'plan') {
    return false;
  }
  const { snapshot, nodeCount } = index;
  const entity = rank < nodeCount ? snapshot.nodes[rank]! : snapshot.landmarks[rank - nodeCount]!;
  if (!entity.ports.length) {
    return false;
  }
  // A reserved region can overlap the viewport even when all its rows are
  // far outside. Only inspect individual ports if one could reach the view.
  const top = raisedPortZ?.(rank);
  if (top === 0) {
    return false;
  }
  const chunk = snapshot.chunks[index.entityChunks[rank]!]!;
  const columns = rank < nodeCount ? chunk.nodes : chunk.landmarks;
  const row = index.entityRows[rank]!;
  if (top !== undefined && !rowVisible(camera, chunk, columns, row, margin, top)) {
    return false;
  }
  for (let i = 0; i < entity.ports.length; i++) {
    const port = entity.ports[i]!;
    const portZ = port.z;
    const heightEnvelope = columns.heightEnvelope[row];
    check(heightEnvelope !== undefined, 'Invalid or detached snapshot chunk');
    if (portZ > heightEnvelope) {
      const portU = port.u;
      const portV = port.v;
      const originU = chunk.origin[0];
      const originV = chunk.origin[1];
      const localU = columns.u[row];
      const localV = columns.v[row];
      const baseZ = columns.baseZ[row];
      check(
        originU !== undefined &&
          originV !== undefined &&
          localU !== undefined &&
          localV !== undefined &&
          baseZ !== undefined,
        'Invalid or detached snapshot chunk',
      );
      const u = localDelta(originU + localU, portU, camera.centerU);
      const v = localDelta(originV + localV, portV, camera.centerV);
      const z = baseZ + portZ;
      if (intersectsLocal(camera, margin, u, v, z, u, v, z)) {
        return true;
      }
    }
  }
  return false;
}
