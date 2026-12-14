import { check, typedArrayLength } from '../guards.js';
import type { PathSpanColumns, SectionColumns } from '../layout/columns.js';
import { checkLines } from '../render/descriptors.js';
import { boundary } from '../layout/grid.js';
import { forEachSection, preparePath } from '../layout/path.js';
import type { EdgeRoute, Point } from '../layout/model.js';
import type { SummaryModel } from '../layout/summary.js';
import type { Bounds, Chunk, PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
import type { GroundBatch, PolylineBatch, RenderChunk, RenderOverlay } from '../render/backend.js';
import type { CameraView } from '../viewport/camera.js';
import type { CompiledWorldPack, WorldFieldStyle } from '../world/types.js';
import {
  allocateObjectDecor,
  type ObjectDecorPlacement,
  appendObjectDecor,
  objectDecorBatches,
  objectDecorRadius,
} from './lines.js';

const noDirection: Point = { u: 0, v: 0 };
const largestPitch = Number.MAX_VALUE;

function direction(a: Point, b: Point): Point {
  return { u: b.u - a.u, v: b.v - a.v };
}

function appendSection(
  out: number[],
  originU: number,
  originV: number,
  start: Point,
  end: Point,
  incoming: Point,
  outgoing: Point,
  distance: number,
  t0: number,
  t1: number,
): void {
  out.push(
    start.u - originU,
    start.v - originV,
    0,
    end.u - originU,
    end.v - originV,
    0,
    incoming.u,
    incoming.v,
    0,
    outgoing.u,
    outgoing.v,
    0,
    distance,
    t0,
    t1,
  );
}

function appendPaths(
  out: number[],
  origin: Float64Array,
  sections: SectionColumns,
  spans: PathSpanColumns,
): void {
  const originU = origin[0]!;
  const originV = origin[1]!;
  const { offsets, startU, startV, endU, endV, distance } = spans;
  const spanDirection = (i: number): Point => ({
    u: endU[i]! - startU[i]!,
    v: endV[i]! - startV[i]!,
  });
  for (let row = 0, count = typedArrayLength(sections.spanIndex); row < count; row++) {
    const path = sections.pathIndex[row]!;
    const i = sections.spanIndex[row]!;
    const first = offsets[path]!;
    const last = offsets[path + 1]! - 1;
    const closed = startU[first] === endU[last] && startV[first] === endV[last];
    appendSection(
      out,
      originU,
      originV,
      { u: startU[i]!, v: startV[i]! },
      { u: endU[i]!, v: endV[i]! },
      i > first ? spanDirection(i - 1) : closed ? spanDirection(last) : noDirection,
      i < last ? spanDirection(i + 1) : closed ? spanDirection(first) : noDirection,
      distance[i]!,
      sections.t0[row]!,
      sections.t1[row]!,
    );
  }
}

export interface RouteCell {
  readonly originU: number;
  readonly originV: number;
  readonly rows: number[];
}

/** One requested path. Its pages need no resident ground at the same address. */
export function routeSections(
  route: EdgeRoute,
  origin: Point,
  budget: number,
): { cost: number; cells: Map<string, RouteCell> } {
  const { points } = route;
  const spans = preparePath(points, origin, route.edgeId);
  let cost = 0;
  for (const { range } of spans) {
    cost += range.last - range.first + 1;
  }
  const cells = new Map<string, RouteCell>();
  if (cost > budget) {
    return { cost, cells };
  }
  const last = points.length - 1;
  const closed = points[0]!.u === points[last]!.u && points[0]!.v === points[last]!.v;
  for (let i = 0; i < spans.length; i++) {
    const start = points[i]!;
    const end = points[i + 1]!;
    const prev = i > 0 ? points[i - 1] : closed ? points[last - 1] : undefined;
    const next = i + 1 < last ? points[i + 2] : closed ? points[1] : undefined;
    const incoming = prev ? direction(prev, start) : noDirection;
    const outgoing = next ? direction(end, next) : noDirection;
    const span = spans[i]!;
    forEachSection(span, (u, v, _from, _to, t0, t1) => {
      const key = u + ':' + v;
      let cell = cells.get(key);
      if (!cell) {
        cell = {
          originU: boundary(origin.u, u),
          originV: boundary(origin.v, v),
          rows: [],
        };
        cells.set(key, cell);
      }
      appendSection(
        cell.rows,
        cell.originU,
        cell.originV,
        start,
        end,
        incoming,
        outgoing,
        span.distance,
        t0,
        t1,
      );
    });
  }
  return { cost, cells };
}

interface GroundRect {
  readonly minU: number;
  readonly minV: number;
  readonly maxU: number;
  readonly maxV: number;
}

function groundRects(
  origin: Point,
  chunk: Chunk,
  fragment: PackedFragment,
): { rect: GroundRect; clip: GroundRect } {
  const originU = chunk.origin[0];
  const originV = chunk.origin[1];
  check(originU !== undefined && originV !== undefined, 'Invalid or detached snapshot chunk');
  const rect = {
    minU: fragment.u,
    minV: fragment.v,
    maxU: fragment.u + fragment.spanU,
    maxV: fragment.v + fragment.spanV,
  };
  const clip = {
    minU: Math.max(rect.minU, originU),
    minV: Math.max(rect.minV, originV),
    maxU: Math.min(rect.maxU, boundary(origin.u, chunk.cellU + 1)),
    maxV: Math.min(rect.maxV, boundary(origin.v, chunk.cellV + 1)),
  };
  return { rect, clip };
}

export function groundBounds(
  snapshot: SceneSnapshot,
  chunk: Chunk,
  fragment: PackedFragment,
): Bounds {
  return { ...groundRects(snapshot.origin, chunk, fragment).clip, minZ: 0, maxHeightZ: 0 };
}

export function appendFragmentPerimeter(
  out: number[],
  origin: Point,
  chunk: Chunk,
  fragment: PackedFragment,
): void {
  const { rect, clip } = groundRects(origin, chunk, fragment);
  appendPerimeter(out, chunk.origin, rect, clip);
}

function appendPerimeter(
  out: number[],
  origin: Float64Array,
  rect: GroundRect,
  clip: GroundRect,
): void {
  const corners: readonly Point[] = [
    { u: rect.minU, v: rect.minV },
    { u: rect.maxU, v: rect.minV },
    { u: rect.maxU, v: rect.maxV },
    { u: rect.minU, v: rect.maxV },
  ];
  const spanU = rect.maxU - rect.minU;
  const spanV = rect.maxV - rect.minV;
  const edges = [
    [clip.minV === rect.minV, clip.minU - rect.minU, clip.maxU - rect.minU, spanU],
    [clip.maxU === rect.maxU, clip.minV - rect.minV, clip.maxV - rect.minV, spanV],
    [clip.maxV === rect.maxV, rect.maxU - clip.maxU, rect.maxU - clip.minU, spanU],
    [clip.minU === rect.minU, rect.maxV - clip.maxV, rect.maxV - clip.minV, spanV],
  ] as const;
  let distance = 0;
  for (let i = 0; i < edges.length; i++) {
    const [ownsEdge, from, to, length] = edges[i]!;
    if (ownsEdge) {
      const start = corners[i]!;
      const end = corners[(i + 1) % 4]!;
      appendSection(
        out,
        origin[0]!,
        origin[1]!,
        start,
        end,
        direction(corners[(i + 3) % 4]!, start),
        direction(end, corners[(i + 2) % 4]!),
        distance,
        from / length,
        to / length,
      );
    }
    distance += length;
  }
}

function appendGuides(
  out: number[],
  origin: Float64Array,
  rect: GroundRect,
  clip: GroundRect,
): void {
  const spanU = rect.maxU - rect.minU;
  const spanV = rect.maxV - rect.minV;
  const v0 = (clip.minV - rect.minV) / spanV;
  const v1 = (clip.maxV - rect.minV) / spanV;
  const u0 = (clip.minU - rect.minU) / spanU;
  const u1 = (clip.maxU - rect.minU) / spanU;
  // Keep the grid aligned to the fragment's origin. The half-open chunk
  // interval gives a guide on a shared boundary to one chunk only.
  let previous = rect.minU;
  for (let i = Math.max(1, Math.ceil(clip.minU - rect.minU)); i < clip.maxU - rect.minU; i++) {
    const u = rect.minU + i;
    if (u > previous && u >= clip.minU && u < clip.maxU) {
      appendSection(
        out,
        origin[0]!,
        origin[1]!,
        { u, v: rect.minV },
        { u, v: rect.maxV },
        noDirection,
        noDirection,
        0,
        v0,
        v1,
      );
      previous = u;
    }
  }
  previous = rect.minV;
  for (let i = Math.max(1, Math.ceil(clip.minV - rect.minV)); i < clip.maxV - rect.minV; i++) {
    const v = rect.minV + i;
    if (v > previous && v >= clip.minV && v < clip.maxV) {
      appendSection(
        out,
        origin[0]!,
        origin[1]!,
        { u: rect.minU, v },
        { u: rect.maxU, v },
        noDirection,
        noDirection,
        0,
        u0,
        u1,
      );
      previous = v;
    }
  }
}

function sameRows(a: Float32Array | Float64Array, b: ArrayLike<number>): boolean {
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) {
      return false;
    }
  }
  return true;
}

/** Region fields remain visible while their descendants switch with the detail pages. */
export function groundRanges(
  chunk: Chunk,
  model: SummaryModel | undefined,
): Array<{ region: number; rows: number[] | undefined }> {
  if (!model) {
    return [{ region: -1, rows: undefined }];
  }
  const ids = chunk.ground.fragmentIndex;
  return Array.from({ length: typedArrayLength(ids) }, (_, row) => ({
    region: model.regionByFragment[ids[row]!]!,
    rows: [row],
  }));
}

/** Shared Pass 1 geometry for both projections and all object detail levels. */
export function createGroundBuilder(world: CompiledWorldPack) {
  // Compare just the last batch of the same kind and length. A different shape
  // replaces the candidate; the descriptors already registered stay immutable.
  const fields = new Map<number, GroundBatch>();
  const strokes = new Map<string, PolylineBatch>();
  const style = world.fieldStyle({ mode: 'isometric', cellPitchCss: largestPitch });
  const hairline =
    style.hairline ?? world.fieldStyle({ mode: 'plan', cellPitchCss: largestPitch }).hairline;
  return (snapshot: SceneSnapshot, chunk: Chunk, rows?: readonly number[]): RenderChunk => {
    const originU = chunk.origin[0]!;
    const originV = chunk.origin[1]!;
    const { ground } = chunk;
    const count = rows?.length ?? typedArrayLength(ground.fragmentIndex);
    const rectangles = new Float32Array(count * 4);
    const perimeter: number[] = [];
    const guides: number[] = [];
    for (let j = 0; j < count; j++) {
      const row = rows?.[j] ?? j;
      const fragment = snapshot.fragments[ground.fragmentIndex[row]!]!;
      const { rect, clip } = groundRects(snapshot.origin, chunk, fragment);
      const i = j * 4;
      rectangles[i] = ground.minU[row]!;
      rectangles[i + 1] = ground.minV[row]!;
      rectangles[i + 2] = ground.maxU[row]! - ground.minU[row]!;
      rectangles[i + 3] = ground.maxV[row]! - ground.minV[row]!;
      appendPerimeter(perimeter, chunk.origin, rect, clip);
      if (hairline) {
        appendGuides(guides, chunk.origin, rect, clip);
      }
    }
    const corridors: number[] = [];
    const edges: number[] = [];
    appendPaths(corridors, chunk.origin, chunk.corridors, snapshot.corridorSpans);
    appendPaths(edges, chunk.origin, chunk.edges, snapshot.edgeSpans);
    const polylines: PolylineBatch[] = [];
    const append = (
      rows: number[],
      color: 'hairline' | 'outline' | 'contact',
      width: number,
    ): void => {
      if (rows.length) {
        const key = color + ':' + rows.length;
        let batch = strokes.get(key);
        if (!batch || batch.width !== width || !sameRows(batch.segments, rows)) {
          batch = { segments: new Float64Array(rows), color, width, widthUnit: 'css' };
          strokes.set(key, batch);
        }
        polylines.push(batch);
      }
    };
    if (hairline) {
      append(guides, 'hairline', hairline.widthCss);
    }
    append(perimeter, 'outline', style.outline.widthCss);
    append(corridors, 'outline', style.outline.widthCss);
    append(edges, 'contact', style.contact.widthCss);
    let field = fields.get(rectangles.length);
    if (rectangles.length && (!field || !sameRows(field.rectangles, rectangles))) {
      field = { rectangles, color: 'field' };
      fields.set(rectangles.length, field);
    }
    return {
      originU,
      originV,
      geometryRevision: chunk.geometryRevision,
      ground: field ? [field] : [],
      polylines,
    };
  };
}

/** A page's local geometry is independent of the chunk origin, entity IDs and attributes. */
function decorationKey(objects: readonly ObjectDecorPlacement[]): string {
  const values: number[] = [];
  for (const { u, v, z, footprint, ports } of objects) {
    values.push(u, v, z, footprint[0], footprint[1], ports.length);
    for (let i = 0; i < ports.length; i++) {
      const port = ports[i]!;
      values.push(port.u, port.v, port.z);
    }
  }
  // Finite numbers round-trip through decimal strings; preserve the sign of zero as well.
  return values.map((value) => (Object.is(value, -0) ? '-0' : value)).join(',');
}

/**
 * The ordinary Full-detail footprint and contact rings use physical snapshot
 * ports. These horizontal strokes are shared: the plan shader ignores Z.
 */
export function createDecorationBuilder(world: CompiledWorldPack) {
  const field = world.fieldStyle({ mode: 'isometric' });
  const pages = new Map<string, RenderOverlay>();
  return function prepareDecorations(
    snapshot: SceneSnapshot,
    chunk: Chunk,
    first: number,
    end: number,
    portTops: Float64Array,
    ordinals?: Uint32Array,
  ): RenderOverlay {
    const objects: ObjectDecorPlacement[] = [];
    let portCount = 0;
    const nodeCount = typedArrayLength(chunk.nodes.entityIndex);
    for (let i = first; i < end; i++) {
      const ordinal = ordinals?.[i] ?? i;
      const kind = ordinal < nodeCount ? 'nodes' : 'landmarks';
      const row = ordinal < nodeCount ? ordinal : ordinal - nodeCount;
      const columns = chunk[kind];
      const entityIndex = columns.entityIndex[row];
      const u = columns.u[row];
      const v = columns.v[row];
      const z = columns.baseZ[row];
      const spanU = columns.spanU[row];
      const spanV = columns.spanV[row];
      check(
        entityIndex !== undefined &&
          u !== undefined &&
          v !== undefined &&
          z !== undefined &&
          spanU !== undefined &&
          spanV !== undefined,
        'Invalid or detached snapshot chunk',
      );
      const { ports } = snapshot[kind][entityIndex]!;
      let top = z;
      for (let j = 0; j < ports.length; j++) {
        top = Math.max(top, z + ports[j]!.z);
      }
      portTops[ordinal] = top;
      objects.push({ u, v, z, footprint: [spanU, spanV], ports });
      portCount += ports.length;
    }
    const key = decorationKey(objects);
    const existing = pages.get(key);
    if (existing) {
      return existing;
    }
    const out = allocateObjectDecor(objects.length, portCount);
    for (const object of objects) {
      appendObjectDecor(out, object, 'isometric', field.contact.radiusWorld, true);
    }
    const overlay = { revision: 0, polylines: objectDecorBatches(out, field) };
    checkLines(overlay.polylines);
    pages.set(key, overlay);
    return overlay;
  };
}

/** Conservative screen-space reach outside a chunk's structural bounds. */
export function strokeMarginCss(
  style: WorldFieldStyle,
  camera: CameraView,
  widthPx: number,
  heightPx: number,
): number {
  const aa = Math.hypot(camera.widthCss / widthPx, camera.heightCss / heightPx);
  const halfWidth =
    Math.max(4, style.outline.widthCss, style.contact.widthCss, style.hairline?.widthCss ?? 0) / 2;
  // For orthogonal world paths the projected turn's half-angle tangent is
  // at most 2. Bevel joins and the AA extension fit an axis-aligned margin
  // of 3 radii plus one extra AA pixel, where the radius includes AA.
  const stroke = 3 * halfWidth + 4 * aa;
  const projection = camera.mode === 'plan' ? camera.zoom : camera.zoom / Math.SQRT2;
  return stroke + projection * objectDecorRadius(style.contact.radiusWorld);
}
