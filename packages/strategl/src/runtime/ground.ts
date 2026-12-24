import { check, typedArrayLength } from '../guards.js';
import type { PathSpanColumns, SectionColumns } from '../layout/columns.js';
import { checkLines } from '../render/descriptors.js';
import { boundary } from '../layout/grid.js';
import { forEachSection, preparePath } from '../layout/path.js';
import type { EdgeRoute, Point } from '../layout/model.js';
import type { SummaryTree } from '../layout/summary.js';
import type { Bounds, Chunk, PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
import type { GroundBatch, PolylineBatch, RenderChunk, RenderOverlay } from '../render/backend.js';
import type { CameraView } from '../viewport/camera.js';
import type { CompiledWorldPack, WorldFieldStyle } from '../world/types.js';
import type { Boundaries, Cuts } from './boundaries.js';
import { PORTS_PER_PAGE } from './instances.js';
import { GRAPH_ROOT_PAGE_SIZE } from './summary-blocks.js';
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

export function appendPaths(
  out: number[],
  originU: number,
  originV: number,
  sections: SectionColumns,
  spans: PathSpanColumns,
  selected?: ReadonlySet<number>,
): void {
  const { offsets, startU, startV, endU, endV, distance } = spans;
  const spanDirection = (i: number): Point => {
    const su = startU[i];
    const sv = startV[i];
    const eu = endU[i];
    const ev = endV[i];
    check(
      su !== undefined && sv !== undefined && eu !== undefined && ev !== undefined,
      'Invalid or detached snapshot chunk',
    );
    return { u: eu - su, v: ev - sv };
  };
  for (let row = 0, count = typedArrayLength(sections.spanIndex); row < count; row++) {
    const path = sections.pathIndex[row];
    const i = sections.spanIndex[row];
    const t0 = sections.t0[row];
    const t1 = sections.t1[row];
    check(
      path !== undefined && i !== undefined && t0 !== undefined && t1 !== undefined,
      'Invalid or detached snapshot chunk',
    );
    if (selected && !selected.has(path)) {
      continue;
    }
    const first = offsets[path];
    const nextOffset = offsets[path + 1];
    check(first !== undefined && nextOffset !== undefined, 'Invalid or detached snapshot chunk');
    const last = nextOffset - 1;
    const su = startU[i];
    const sv = startV[i];
    const eu = endU[i];
    const ev = endV[i];
    const dist = distance[i];
    const firstStartU = startU[first];
    const firstStartV = startV[first];
    const lastEndU = endU[last];
    const lastEndV = endV[last];
    check(
      su !== undefined &&
        sv !== undefined &&
        eu !== undefined &&
        ev !== undefined &&
        dist !== undefined &&
        firstStartU !== undefined &&
        firstStartV !== undefined &&
        lastEndU !== undefined &&
        lastEndV !== undefined,
      'Invalid or detached snapshot chunk',
    );
    const closed = firstStartU === lastEndU && firstStartV === lastEndV;
    appendSection(
      out,
      originU,
      originV,
      { u: su, v: sv },
      { u: eu, v: ev },
      i > first ? spanDirection(i - 1) : closed ? spanDirection(last) : noDirection,
      i < last ? spanDirection(i + 1) : closed ? spanDirection(first) : noDirection,
      dist,
      t0,
      t1,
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

type GroundFrame = Pick<Chunk, 'origin' | 'bounds' | 'geometryRevision'>;

const MAX_GROUND_TILES = 4096;
const MAX_GROUND_STEP = 1 << 24;

export function groundTileStep(
  spanU: number,
  spanV: number,
): { readonly stepU: number; readonly stepV: number } {
  let stepU = GRAPH_ROOT_PAGE_SIZE;
  let stepV = GRAPH_ROOT_PAGE_SIZE;
  let cols = Math.ceil(spanU / stepU);
  let rows = Math.ceil(spanV / stepV);
  while (cols * rows > MAX_GROUND_TILES && (stepU < MAX_GROUND_STEP || stepV < MAX_GROUND_STEP)) {
    if (cols >= rows && stepU < MAX_GROUND_STEP) {
      stepU *= 2;
      cols = Math.ceil(spanU / stepU);
    } else if (stepV < MAX_GROUND_STEP) {
      stepV *= 2;
      rows = Math.ceil(spanV / stepV);
    } else {
      stepU *= 2;
      cols = Math.ceil(spanU / stepU);
    }
  }
  return { stepU, stepV };
}

/** Both graph deliveries draw the same ground pages. Their anchors and
 * clipping are independent of the smaller detail chunks. */
export function* rootFrames(
  root: PackedFragment,
  geometryRevision: number,
): Generator<GroundFrame> {
  const { stepU, stepV } = groundTileStep(root.spanU, root.spanV);
  const endU = root.u + root.spanU;
  const endV = root.v + root.spanV;
  for (let v = root.v; v < endV; v += stepV) {
    for (let u = root.u; u < endU; u += stepU) {
      const origin = new Float64Array([u, v, 0]);
      const bounds = {
        minU: u,
        minV: v,
        minZ: 0,
        maxU: Math.min(endU, u + stepU),
        maxV: Math.min(endV, v + stepV),
        maxHeightZ: 0,
      };
      yield { origin, bounds, geometryRevision };
    }
  }
}

function groundRects(origin: Point, chunk: Chunk, fragment: PackedFragment) {
  const minU = fragment.u;
  const minV = fragment.v;
  const maxU = minU + fragment.spanU;
  const maxV = minV + fragment.spanV;
  const anchor = chunk.origin;
  check(anchor[0] !== undefined && anchor[1] !== undefined, 'Invalid or detached snapshot chunk');
  const endU = boundary(origin.u, chunk.cellU + 1);
  const endV = boundary(origin.v, chunk.cellV + 1);
  const clip = {
    minU: Math.max(minU, anchor[0]),
    minV: Math.max(minV, anchor[1]),
    maxU: Math.min(maxU, endU),
    maxV: Math.min(maxV, endV),
  };
  return { rect: { minU, minV, maxU, maxV }, clip, anchor };
}

export function groundBounds(origin: Point, chunk: Chunk, fragment: PackedFragment): Bounds {
  return { ...groundRects(origin, chunk, fragment).clip, minZ: 0, maxHeightZ: 0 };
}

// A grid axis spans at most (2^32 - 1) chunks of 16 units. Both the low
// 16 bits and the remaining multiple of 2^16 fit exactly in Float32.
function fieldInset(span: number): number {
  return Math.fround(span) === span ? 0 : span % 65_536;
}

/** Split at the anchor so each local endpoint is either zero or one exact
 * span. Only the outer four edges belong to the perimeter. */
export function primaryGround(fragment: PackedFragment, width: number): RenderChunk {
  const { u, v, spanU, spanV } = fragment;
  const lowU = fieldInset(spanU);
  const lowV = fieldInset(spanV);
  const originU = u + lowU;
  const originV = v + lowV;
  const rectangles: number[] = [];
  for (const y of lowV ? [-lowV, 0] : [0]) {
    for (const x of lowU ? [-lowU, 0] : [0]) {
      rectangles.push(x, y, x < 0 ? lowU : spanU - lowU, y < 0 ? lowV : spanV - lowV);
    }
  }
  const rect = { minU: u, minV: v, maxU: u + spanU, maxV: v + spanV };
  const perimeter: number[] = [];
  appendPerimeter(perimeter, new Float64Array([originU, originV]), rect, rect);
  return {
    originU,
    originV,
    geometryRevision: 0,
    ground: [{ rectangles: new Float32Array(rectangles), color: 'field' }],
    polylines: [
      { segments: new Float64Array(perimeter), color: 'outline', width, widthUnit: 'css' },
    ],
  };
}

export function appendFragmentPerimeter(
  out: number[],
  origin: Point,
  chunk: Chunk,
  fragment: PackedFragment,
  edges?: number,
): void {
  const { rect, clip, anchor } = groundRects(origin, chunk, fragment);
  appendPerimeter(out, anchor, rect, clip, undefined, edges);
}

function appendPerimeter(
  out: number[],
  origin: Float64Array,
  rect: GroundRect,
  clip: GroundRect,
  cuts?: Cuts,
  // Bits follow the corners below. Keep the full prefix for clipped dashes.
  visible = 0b1111,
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
    if (ownsEdge && (visible & (1 << i)) !== 0) {
      const start = corners[i]!;
      const end = corners[(i + 1) % 4]!;
      const intervals = cuts?.[i];
      let edge = from;
      let first = 0;
      let last = intervals?.length ?? 0;
      while (first < last) {
        const mid = Math.floor((first + last) / 2);
        if (intervals![mid]!.end <= from) {
          first = mid + 1;
        } else {
          last = mid;
        }
      }
      while (edge < to) {
        const gap = intervals?.[first++];
        const until = Math.min(to, gap?.start ?? to);
        if (edge < until) {
          appendSection(
            out,
            origin[0]!,
            origin[1]!,
            start,
            end,
            direction(corners[(i + 3) % 4]!, start),
            direction(end, corners[(i + 2) % 4]!),
            distance,
            edge / length,
            until / length,
          );
        }
        edge = gap?.end ?? to;
      }
    }
    distance += length;
  }
}

function guideCount(origin: number, min: number, max: number): number {
  let first = Math.max(1, Math.ceil(min - origin));
  let end = Math.ceil(max - origin);
  // Match the half-open clip test after rounding back to world coordinates.
  if (origin + first < min) {
    first++;
  }
  if (origin + (end - 1) >= max) {
    end--;
  }
  return Math.max(0, end - first);
}

export function countGuides({ root, chunk: { bounds } }: GroundFrameSource): number {
  return (
    guideCount(root.u, bounds.minU, bounds.maxU) + guideCount(root.v, bounds.minV, bounds.maxV)
  );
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
export function* groundRanges(
  chunk: Chunk,
  model: SummaryTree | undefined,
): Generator<{ region: number; rows: number[] | undefined }> {
  if (!model) {
    yield { region: -1, rows: undefined };
    return;
  }
  const ids = chunk.ground.fragmentIndex;
  for (let row = 0, n = typedArrayLength(ids); row < n; row++) {
    const fragment = ids[row]!;
    yield { region: model.regionByFragment[fragment]!, rows: [row] };
  }
}

export type GroundFrameSource = { root: PackedFragment; chunk: GroundFrame };

export type GroundSource =
  | { snapshot: SceneSnapshot; chunk: Chunk; rows?: readonly number[] | undefined }
  | GroundFrameSource;

export interface GroundBuilder {
  (source: GroundSource, includeGuides?: boolean): RenderChunk;
  guides(source: GroundFrameSource): RenderChunk | null;
  readonly hasHairline: boolean;
}

/** Shared Pass 1 geometry for both projections and all object detail levels. */
export function createGroundBuilder(
  world: CompiledWorldPack,
  boundaries?: Boundaries,
): GroundBuilder {
  // Compare just the last batch of the same kind and length. A different shape
  // replaces the candidate; the descriptors already registered stay immutable.
  const fields = new Map<number, GroundBatch>();
  const strokes = new Map<string, PolylineBatch>();
  const style = world.fieldStyle({ mode: 'isometric', cellPitchCss: largestPitch });
  const hairline =
    style.hairline ?? world.fieldStyle({ mode: 'plan', cellPitchCss: largestPitch }).hairline;
  const appendStroke = (
    polylines: PolylineBatch[],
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
  const prepareGround = (source: GroundSource, includeGuides = true): RenderChunk => {
    const { chunk } = source;
    const originU = chunk.origin[0]!;
    const originV = chunk.origin[1]!;
    const count =
      'root' in source
        ? 1
        : (source.rows?.length ?? typedArrayLength(source.chunk.ground.fragmentIndex));
    const rectangles = new Float32Array(count * 4);
    const perimeter: number[] = [];
    const guides: number[] = [];
    for (let j = 0; j < count; j++) {
      const i = j * 4;
      let geometry;
      let fragmentIndex = -1;
      if ('root' in source) {
        const { u, v, spanU, spanV } = source.root;
        geometry = {
          rect: { minU: u, minV: v, maxU: u + spanU, maxV: v + spanV },
          clip: chunk.bounds,
        };
        rectangles[2] = geometry.clip.maxU - originU;
        rectangles[3] = geometry.clip.maxV - originV;
      } else {
        const row = source.rows?.[j] ?? j;
        const { ground } = source.chunk;
        fragmentIndex = ground.fragmentIndex[row]!;
        const fragment = source.snapshot.fragments[fragmentIndex]!;
        geometry = groundRects(source.snapshot.origin, source.chunk, fragment);
        rectangles[i] = ground.minU[row]!;
        rectangles[i + 1] = ground.minV[row]!;
        rectangles[i + 2] = ground.maxU[row]! - ground.minU[row]!;
        rectangles[i + 3] = ground.maxV[row]! - ground.minV[row]!;
      }
      const { rect, clip } = geometry;
      const cuts = boundaries?.outlines.get(fragmentIndex);
      if (cuts !== null) {
        appendPerimeter(perimeter, chunk.origin, rect, clip, cuts);
      }
      // An uninterrupted field needs only its parent grid.
      if (includeGuides && hairline && cuts !== null && !boundaries?.noGuides.has(fragmentIndex)) {
        appendGuides(guides, chunk.origin, rect, clip);
      }
    }
    const corridors: number[] = [];
    const edges: number[] = [];
    if ('snapshot' in source) {
      appendPaths(
        corridors,
        originU,
        originV,
        source.chunk.corridors,
        source.snapshot.corridorSpans,
      );
      appendPaths(edges, originU, originV, source.chunk.edges, source.snapshot.edgeSpans);
    }
    const polylines: PolylineBatch[] = [];
    if (includeGuides && hairline) {
      appendStroke(polylines, guides, 'hairline', hairline.widthCss);
    }
    appendStroke(polylines, perimeter, 'outline', style.outline.widthCss);
    const walls = 'snapshot' in source ? boundaries?.fixed.get(source.chunk) : undefined;
    if (walls) {
      appendStroke(polylines, walls, 'outline', boundaries!.width);
    }
    appendStroke(polylines, corridors, 'outline', style.outline.widthCss);
    appendStroke(polylines, edges, 'contact', style.contact.widthCss);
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
  /** Build only the hairline guide chunk for a ground tile (used lazily when zoomed in). */
  prepareGround.guides = (source: GroundFrameSource): RenderChunk | null => {
    if (!hairline) {
      return null;
    }
    const { root, chunk } = source;
    const guides: number[] = [];
    appendGuides(
      guides,
      chunk.origin,
      { minU: root.u, minV: root.v, maxU: root.u + root.spanU, maxV: root.v + root.spanV },
      chunk.bounds,
    );
    if (!guides.length) {
      return null;
    }
    const polylines: PolylineBatch[] = [];
    appendStroke(polylines, guides, 'hairline', hairline.widthCss);
    return {
      originU: chunk.origin[0]!,
      originV: chunk.origin[1]!,
      geometryRevision: chunk.geometryRevision,
      polylines,
    };
  };
  prepareGround.hasHairline = !!hairline;
  return prepareGround;
}

const RING_SEGMENTS = 16;

/** Match the closed polyline's removal of coincident vertices at tiny radii. */
function countRing(u: number, v: number, radius: number): number {
  const firstU = u + radius;
  let lastU = firstU;
  let lastV = v;
  let vertices = 1;
  for (let i = 1; i < RING_SEGMENTS; i++) {
    const angle = (i * Math.PI) / (RING_SEGMENTS / 2);
    const x = u + Math.cos(angle) * radius;
    const y = v + Math.sin(angle) * radius;
    if (Math.fround(x - lastU) !== 0 || Math.fround(y - lastV) !== 0) {
      vertices++;
      lastU = x;
      lastV = y;
    }
  }
  if (Math.fround(lastU - firstU) === 0 && Math.fround(lastV - v) === 0) {
    vertices--;
  }
  return vertices < 2 ? 0 : vertices;
}

export function countDecorations(
  snapshot: SceneSnapshot,
  chunk: Chunk,
  first: number,
  end: number,
  ordinals: Uint32Array,
  radius: number,
): number {
  let segments = (end - first) * 4;
  const nodeCount = typedArrayLength(chunk.nodes.entityIndex);
  for (let i = first; i < end; i++) {
    const ordinal = ordinals[i]!;
    const kind = ordinal < nodeCount ? 'nodes' : 'landmarks';
    const row = ordinal < nodeCount ? ordinal : ordinal - nodeCount;
    const columns = chunk[kind];
    const { ports } = snapshot[kind][columns.entityIndex[row]!]!;
    const u = columns.u[row]!;
    const v = columns.v[row]!;
    // At least one axis advances by over a quarter radius on every ring edge.
    const extent = Math.max(u + columns.spanU[row]!, v + columns.spanV[row]!);
    if (radius > Math.max(8 * Number.EPSILON * extent, 2 ** -147)) {
      segments += RING_SEGMENTS * ports.length;
    } else {
      for (const port of ports) {
        segments += countRing(u + port.u, v + port.v, radius);
      }
    }
  }
  return segments;
}

/** A page's local geometry is independent of the chunk origin, entity IDs and attributes. */
function decorationKey(objects: readonly ObjectDecorPlacement[]): string {
  const values: number[] = [];
  for (const { u, v, z, footprint, ports } of objects) {
    values.push(u, v, z, footprint[0], footprint[1], ports.length);
    for (const port of ports) {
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
    portTops: Float64Array | undefined,
    ordinals?: Uint32Array,
    portOffset = 0,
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
      const { ports: all } = snapshot[kind][entityIndex]!;
      // Only a single-row page can continue. Bound the cache key and
      // height scan as well as the geometry and validation work.
      const ports =
        all.length > PORTS_PER_PAGE ? all.slice(portOffset, portOffset + PORTS_PER_PAGE) : all;
      if (portTops) {
        let top = portOffset ? portTops[ordinal]! : z;
        for (let p = 0; p < ports.length; p++) {
          top = Math.max(top, z + ports[p]!.z);
        }
        portTops[ordinal] = top;
      }
      objects.push({ u, v, z, footprint: [spanU, spanV], ports });
      portCount += ports.length;
    }
    // Identical rings can recur on the same row. Only its first page owns the footprint.
    const key = (portOffset ? 'rings:' : '') + decorationKey(objects);
    const existing = pages.get(key);
    if (existing) {
      return existing;
    }
    const out = allocateObjectDecor(portOffset ? 0 : objects.length, portCount);
    for (const object of objects) {
      appendObjectDecor(out, object, 'isometric', field.contact.radiusWorld, true);
    }
    const overlay = { revision: 0, polylines: objectDecorBatches(out, field) };
    checkLines(overlay.polylines);
    pages.set(key, overlay);
    return overlay;
  };
}

// Use a CSS pixel diagonal for coverage. Backing-size rounding must not
// change which pages compete with labels for the main-view budget.
export function strokeMarginCss(style: WorldFieldStyle, camera: CameraView): number {
  const halfWidth =
    Math.max(4, style.outline.widthCss, style.contact.widthCss, style.hairline?.widthCss ?? 0) / 2;
  // For orthogonal world paths the projected turn's half-angle tangent is
  // at most 2. Bevel joins and the AA extension fit an axis-aligned margin
  // of 3 radii plus one extra AA pixel, where the radius includes AA.
  // Walls have twice the outline radius but no joins, so also fit here.
  const stroke = 3 * halfWidth + 4 * Math.SQRT2;
  const projection = camera.mode === 'plan' ? camera.zoom : camera.zoom / Math.SQRT2;
  return stroke + projection * objectDecorRadius(style.contact.radiusWorld);
}
