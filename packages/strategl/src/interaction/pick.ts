import { fast2SumErr } from '../finite.js';
import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import {
  clearObjectColumns,
  createObjectColumns,
  readObjectColumns,
  type MutableObjectColumns,
} from '../layout/columns.js';
import { COARSE, OPEN, SUMMARY } from '../layout/detail.js';
import type { StepContour } from '../layout/diagram-contour.js';
import type { RowAddress } from '../layout/handle.js';
import type { SpatialFragment } from '../layout/model.js';
import type { OverviewIndex } from '../layout/overview-index.js';
import type { PyramidAddress, PyramidPart, PyramidVersion } from '../layout/pyramid.js';
import {
  RUN_STRIDE,
  type SummaryCell,
  type SummaryTree,
  type SummaryPeak,
  type SummaryRegion,
  type SummaryShape,
} from '../layout/summary.js';
import {
  hasLayoutTables,
  SNAPSHOT_VERSION,
  type Chunk,
  type PackedLandmark,
  type PackedNode,
  type SceneSnapshot,
} from '../layout/snapshot.js';
import {
  assertIndexAttached,
  decodeSpatialIndex,
  ensureChunkTreeValid,
  ensureEntityChunkValid,
  ensureFragmentTreeValid,
  SPATIAL_NODE_SIZE,
  type DecodedSpatialIndex,
  type SpatialIndex,
} from '../layout/spatial-index.js';
import { hasValidOrigin } from '../layout/validate-snapshot.js';
import { isPhysicalSpan } from '../layout/validation.js';
import { fitsVolumeExtent } from '../render/limits.js';
import type { ExposedPixel } from '../runtime/previews.js';
import {
  assertPyramidAttached,
  createPyramidPickView,
  type PyramidPickView,
} from '../runtime/pyramid-view.js';
import { readCameraView, type CameraView, type ReadCameraView } from '../viewport/camera.js';
import {
  ISO_HEIGHT,
  includesPoint,
  testIsoAxes,
  sweptExit,
  lower,
  upper,
  type WorldPoint,
} from '../viewport/geometry.js';
import {
  getFastSilhouetteResolver,
  readAssemblyResolver,
  type SilhouetteResolver,
  type SilhouetteView,
} from '../world/compile.js';
import type {
  AssemblyBox,
  AssemblyDetail,
  AssemblySilhouette,
  AssemblySource,
  CompiledWorldPack,
} from '../world/types.js';

export type PickFace = 'top' | 'uMax' | 'vMax';

type ObjectHit = {
  readonly id: string;
  readonly containerId: string;
  /** Present for 3D box hits in isometric mode. */
  readonly face?: PickFace;
};

type Hit<Address> =
  | { readonly kind: 'container'; readonly id: string }
  | (ObjectHit & { readonly address: Address } & (
        { readonly kind: 'node' } | { readonly kind: 'landmark'; readonly landmarkKind: string }
      ));

type SnapshotHit = {
  readonly storage: 'snapshot';
  readonly geometryRevision: number;
} & (
  | { readonly kind: 'background' }
  | (Hit<RowAddress | null> & { readonly fragmentId: string; readonly fragmentIndex: number })
);

type PyramidHit = {
  readonly storage: 'pyramid';
  readonly version: PyramidVersion;
  readonly partId: number;
} & ({ readonly kind: 'background' } | (Hit<PyramidAddress> & { readonly fragmentId: string }));

export type PickResult = (SnapshotHit | PyramidHit) & {
  readonly worldPoint: Readonly<WorldPoint>;
};

type SnapshotQuery = {
  readonly snapshot: SceneSnapshot;
  readonly index: SpatialIndex;
  readonly detail?: AssemblyDetail;
  readonly part?: never;
};

export type PickQuery = {
  readonly camera: CameraView;
  readonly world: CompiledWorldPack;
  readonly xCss: number;
  readonly yCss: number;
} & (
  | SnapshotQuery
  | {
      readonly part: PyramidPart;
      readonly detail?: never;
      readonly snapshot?: never;
      readonly index?: never;
    }
);

export interface PickOverview {
  readonly model: SummaryTree;
  readonly index: OverviewIndex;
  readonly sections?: readonly OverviewIndex[] | undefined;
  readonly level: Uint8Array;
  /** Presented parts in preorder and inclusive ranges of the overview tree. */
  readonly active: readonly number[];
  readonly partRanges: Uint32Array;
  readonly detailChunks: Uint8Array;
  readonly silhouettes: readonly (AssemblySilhouette | null)[];
  ownerAt(rank: number): number;
  detailAt(rank: number): AssemblyDetail | undefined;
}

/** Only the parts of a held pointer's displayed frame overwritten before the next draw. */
export interface PressGeometry {
  readonly world: CompiledWorldPack;
  readonly attributes: Map<string, PackedNode['attributes']>;
  readonly regions: Map<
    SummaryRegion,
    {
      peak: SummaryPeak;
      silhouette: AssemblySilhouette;
      cells: Map<number, SummaryCell>;
    }
  >;
}

const UNIT_BOX = [{ min: [0, 0, 0], max: [1, 1, 1] }] as const;
const MISS = -Infinity;
// A 32-bit leaf count allows at most eight levels with fan-out 16.
const STACK_CAPACITY = 8 * SPATIAL_NODE_SIZE;
const ISOMETRIC = /* @__PURE__ */ Object.freeze({ mode: 'isometric' } as const);
const EMPTY_BOXES: readonly AssemblyBox[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_CHUNKS: readonly Chunk[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_FRAGMENTS: readonly SpatialFragment[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_NODES: readonly PackedNode[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_LANDMARKS: readonly PackedLandmark[] = /* @__PURE__ */ Object.freeze([]);

function frontOf(aZ: number, a: number, bZ: number, b: number): boolean {
  return aZ > bZ || (aZ === bZ && a < b);
}

/** Drains chunks or overview leaves in depth order without allocating a sort buffer on each pick. */
class Candidates {
  chunks = new Uint32Array(SPATIAL_NODE_SIZE);
  exits = new Float64Array(SPATIAL_NODE_SIZE);
  size = 0;

  push(chunk: number, exit: number): void {
    let i = this.size++;
    if (i === this.chunks.length) {
      const chunks = new Uint32Array(i * 2);
      const exits = new Float64Array(i * 2);
      chunks.set(this.chunks);
      exits.set(this.exits);
      this.chunks = chunks;
      this.exits = exits;
    }
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!frontOf(exit, chunk, this.exits[parent]!, this.chunks[parent]!)) {
        break;
      }
      this.chunks[i] = this.chunks[parent]!;
      this.exits[i] = this.exits[parent]!;
      i = parent;
    }
    this.chunks[i] = chunk;
    this.exits[i] = exit;
  }

  pop(): number {
    const first = this.chunks[0]!;
    const size = --this.size;
    const chunk = this.chunks[size]!;
    const exit = this.exits[size]!;
    let i = 0;
    for (let child = 1; child < size; child = i * 2 + 1) {
      const right = child + 1;
      if (
        right < size &&
        frontOf(this.exits[right]!, this.chunks[right]!, this.exits[child]!, this.chunks[child]!)
      ) {
        child = right;
      }
      if (!frontOf(this.exits[child]!, this.chunks[child]!, exit, chunk)) {
        break;
      }
      this.chunks[i] = this.chunks[child]!;
      this.exits[i] = this.exits[child]!;
      i = child;
    }
    this.chunks[i] = chunk;
    this.exits[i] = exit;
    return first;
  }
}

function createScratch() {
  return {
    stackNodes: new Uint32Array(STACK_CAPACITY),
    stackLevels: new Uint32Array(STACK_CAPACITY),
    stackExits: new Float64Array(STACK_CAPACITY),
    candidates: new Candidates(),
    // Global regions whose local indices intersect this ray.
    pendingParts: [] as number[],
    silhouette: {
      flat: false,
      shell: null,
      boxes: EMPTY_BOXES,
      scaleU: 1,
      scaleV: 1,
      scaleZ: 1,
    } satisfies SilhouetteView,
    centerU: 0,
    centerV: 0,
    rayU: 0,
    rayV: 0,
    rayMargin: 0,
    halfX: 0,
    halfY: 0,
    sourceRank: -1,
    rayULo: 0,
    rayUHi: 0,
    rayVLo: 0,
    rayVHi: 0,
    centerULo: 0,
    centerUHi: 0,
    centerVLo: 0,
    centerVHi: 0,
    // [0..3]: chunk/fragment-local [uHi, uLo, vHi, vLo]; [4..7]: flat-shifted [qUHi, qULo, qVHi, qVLo].
    localRay: new Float64Array(8),
    chunkOriginU: 0,
    chunkOriginV: 0,
    chunk0: null as Chunk | null,
    origin0: null as Float64Array<ArrayBuffer> | null,
    chunks: EMPTY_CHUNKS,
    fragments: EMPTY_FRAGMENTS,
    nodes: EMPTY_NODES,
    contours: undefined as readonly StepContour[] | undefined,
    landmarks: EMPTY_LANDMARKS,
    nodeCols: createObjectColumns(),
    landmarkCols: createObjectColumns(),
    nodeColsShared: true,
    landmarkColsShared: true,
    bestZ: MISS,
    bestRegion: 0,
    bestBucket: 0,
    bestRank: 0,
    hitRegion: 0,
    hitPlanRank: 0,
    bestPeak: null as SummaryPeak | null,
    bestPeakRegion: 0,
    bestBlock: null as SummaryShape | null,
    bestGroundOrder: -1,
    bestChunk: 0,
    bestObject: 0,
    bestNodeCount: 0,
    bestFace: undefined as PickFace | undefined,
    bestEntity: null as PackedNode | PackedLandmark | null,
    bestLandmarkKind: undefined as string | undefined,
    bestFragment: null as SpatialFragment | null,
    bestFragmentIndex: 0,
    hitFace: undefined as PickFace | undefined,
    hitEntity: null as PackedNode | PackedLandmark | null,
    hitLandmarkKind: undefined as string | undefined,
    hitFragment: null as SpatialFragment | null,
    hitFragmentIndex: 0,
  };
}

type Scratch = ReturnType<typeof createScratch>;
const sharedScratch: Scratch = /* @__PURE__ */ createScratch();
const cameraScratch: ReadCameraView = {
  mode: 'isometric',
  centerU: 0,
  centerV: 0,
  planZoom: 1,
  widthCss: 0,
  heightCss: 0,
};
let scratchBusy = false;

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected finite ${name}`);
  }
  return value;
}

function readValidOrigin(chunk: unknown): Float64Array<ArrayBuffer> | null {
  if (chunk === null || typeof chunk !== 'object' || !('origin' in chunk)) {
    return null;
  }
  const origin = chunk.origin;
  return hasValidOrigin(origin) ? origin : null;
}

function areColumnsAttached(columns: MutableObjectColumns): boolean {
  return (
    isAttachedArrayBuffer(typedArrayBuffer(columns.entityIndex)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.fragmentIndex)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.u)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.v)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.baseZ)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.heightEnvelope)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.spanU)) &&
    isAttachedArrayBuffer(typedArrayBuffer(columns.spanV))
  );
}

function readCheckedChunk(
  tree: DecodedSpatialIndex,
  ci: number,
  nodeCount: number,
  landmarkCount: number,
  scratch: Scratch,
): void {
  const chunk = ci === 0 ? scratch.chunk0 : scratch.chunks[ci];
  if (chunk === null || typeof chunk !== 'object') {
    throw new RangeError(`Snapshot chunk ${ci} does not match the spatial index`);
  }
  const origin = ci === 0 ? scratch.origin0 : chunk.origin;
  if (!hasValidOrigin(origin)) {
    throw new RangeError(`Snapshot chunk ${ci} does not match the spatial index`);
  }
  const originU = origin[0]!;
  const originV = origin[1]!;
  if (chunk.geometryRevision !== tree.geometryRevision) {
    throw new RangeError(`Snapshot chunk ${ci} does not match the spatial index`);
  }
  const nodeBuf = readObjectColumns(chunk.nodes, nodeCount, scratch.nodeCols);
  if (nodeBuf === false) {
    throw new RangeError(`Snapshot chunk ${ci} does not match the spatial index`);
  }
  const landmarkBuf = readObjectColumns(chunk.landmarks, landmarkCount, scratch.landmarkCols);
  if (landmarkBuf === false) {
    throw new RangeError(`Snapshot chunk ${ci} does not match the spatial index`);
  }
  if (
    !hasValidOrigin(origin) ||
    !(nodeBuf !== null ? isAttachedArrayBuffer(nodeBuf) : areColumnsAttached(scratch.nodeCols))
  ) {
    throw new RangeError('Snapshot chunk has detached geometry');
  }
  scratch.chunkOriginU = originU;
  scratch.chunkOriginV = originV;
  scratch.nodeColsShared = nodeBuf !== null;
  scratch.landmarkColsShared = landmarkBuf !== null;
}

function pushRange(
  scratch: Scratch,
  sp: number,
  start: number,
  end: number,
  level: number,
): number {
  for (let i = end - 1; i >= start; i--) {
    scratch.stackNodes[sp] = i;
    scratch.stackLevels[sp++] = level;
  }
  return sp;
}

function hasActivePart(view: PickOverview, node: number): boolean {
  const { active, partRanges, index } = view;
  const offset = 2 * (node - index.levels[0]!);
  const first = partRanges[offset]!;
  const last = partRanges[offset + 1]!;
  let lo = 0;
  let hi = active.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const part = active[mid]!;
    if (part < first) {
      lo = mid + 1;
    } else if (part > last) {
      hi = mid;
    } else {
      return true;
    }
  }
  return false;
}

function onGround(fragment: SpatialFragment, scratch: Scratch): boolean {
  setLocalAxis(scratch.localRay, 0, scratch.centerU, fragment.u, scratch.rayU);
  setLocalAxis(scratch.localRay, 2, scratch.centerV, fragment.v, scratch.rayV);
  return inLocalRect(0, 0, fragment.spanU, fragment.spanV, scratch.localRay, 0);
}

// A primary entry encloses its footprint even when it has no peak. A
// standalone technical part exposes its physical owner inside its bounds.
function considerGround(
  region: SummaryRegion,
  owner: number,
  pyramid: boolean,
  depths: Uint32Array | undefined,
  scratch: Scratch,
): void {
  if (region.kind !== 'primary') {
    if (owner !== 0) {
      return;
    }
    const { minU, minV, maxU, maxV } = region.bounds;
    setLocalAxis(scratch.localRay, 0, scratch.centerU, minU, scratch.rayU);
    setLocalAxis(scratch.localRay, 2, scratch.centerV, minV, scratch.rayV);
    if (!inLocalRect(0, 0, maxU - minU, maxV - minV, scratch.localRay, 0)) {
      return;
    }
  }
  const { fragmentIndex, fragment } = region;
  // Local summaries reorder siblings spatially. Resolve shared edges in the
  // same fragment order as findFragment. Packets use their presentation order.
  const order = pyramid ? owner : fragmentIndex;
  const previous = scratch.bestGroundOrder;
  if (previous >= 0) {
    const depth = depths?.[fragmentIndex] ?? 0;
    const best = depths?.[scratch.bestFragmentIndex] ?? 0;
    if (depth < best || (depth === best && order < previous)) {
      return;
    }
  }
  if (onGround(fragment, scratch)) {
    scratch.bestGroundOrder = order;
    scratch.bestFragmentIndex = fragmentIndex;
    scratch.bestFragment = fragment;
  }
}

/** A packet names its region as 0 and its immediate children as 1..n.
 * A snapshot spans the full preorder or a single placement section. */
function overviewOwner(local: number, pyramid: PyramidPickView | undefined, base: number): number {
  if (!pyramid) {
    return base + local;
  }
  return local === 0 ? base : pyramid.model.regions[base]!.children[local - 1]!;
}

function collectCandidates(
  tree: DecodedSpatialIndex | OverviewIndex,
  iso: boolean,
  scratch: Scratch,
  overview?: PickOverview,
  depths?: Uint32Array,
  pyramid?: PyramidPickView,
  base = 0,
): void {
  const detail = 'chunkCount' in tree;
  const levels = detail ? tree.chunkTreeLevels : tree.levels;
  const boxes = detail ? tree.chunkTreeBoxes : tree.boxes;
  const indices = detail ? tree.chunkTreeIndices : tree.indices;
  const { rayULo, rayUHi, rayVLo, rayVHi, centerULo, centerUHi, centerVLo, centerVHi } = scratch;
  const candidates = scratch.candidates;
  candidates.size = 0;
  if (levels.length === 0) {
    return;
  }
  let level = levels.length - 1;
  let sp = pushRange(scratch, 0, level > 0 ? levels[level - 1]! : 0, levels[level]!, level);
  while (sp > 0) {
    const offset = scratch.stackNodes[--sp]! * 6;
    level = scratch.stackLevels[sp]!;
    // Widen in world space before subtracting the camera center. At a large
    // origin both can round to the same value even if the ray is just inside.
    const minU = lower(boxes[offset]!) - centerUHi;
    const minV = lower(boxes[offset + 1]!) - centerVHi;
    const maxU = upper(boxes[offset + 3]!) - centerULo;
    const maxV = upper(boxes[offset + 4]!) - centerVLo;
    const zExit = iso
      ? sweptExit(
          minU,
          minV,
          boxes[offset + 2]!,
          maxU,
          maxV,
          boxes[offset + 5]!,
          rayULo,
          rayUHi,
          rayVLo,
          rayVHi,
        )
      : includesPoint(minU, minV, maxU, maxV, rayULo, rayUHi, rayVLo, rayVHi)
        ? 0
        : MISS;
    if (zExit === MISS) {
      continue;
    }
    const index = indices[offset / 6]!;
    if (level > 0) {
      if (
        !detail &&
        !pyramid &&
        overview &&
        tree === overview.index &&
        !hasActivePart(overview, offset / 6)
      ) {
        continue;
      }
      sp = pushRange(
        scratch,
        sp,
        index,
        Math.min(index + SPATIAL_NODE_SIZE, levels[level - 1]!),
        level - 1,
      );
    } else if (detail) {
      // Closed parts contribute only through the overview. A mixed chunk
      // still needs the exact row check before resolving a silhouette.
      const active = overview
        ? overview.detailChunks[index]
        : tree.chunkNodeCounts[index]! + tree.chunkLandmarkCounts[index]!;
      if (active) {
        candidates.push(index, zExit);
      }
    } else {
      const local = tree.refs[2 * index]! - 1;
      const owner = overviewOwner(local, pyramid, base);
      const row = tree.refs[2 * index + 1]!;
      const region = (overview ?? pyramid)!.model.regions[owner]!;
      // The parent owns this summary and its ground. Only terminal rows
      // can add hits for the packet's own region on a deeper visit.
      if (pyramid && base !== 0 && local === 0 && row <= region.cells.length) {
        continue;
      }
      // A standalone part presents one complete expansion. The mounted
      // selector instead supplies the committed side of a transition.
      const state = overview
        ? overview.level[owner]
        : owner !== 0
          ? SUMMARY
          : region.children.length
            ? OPEN
            : COARSE;
      if (!state) {
        continue;
      }
      if (pyramid && overview && local !== 0 && row === 0 && state !== SUMMARY) {
        // The child's complete bounds include its elevated volumes. Skip all
        // descendants of a closed region or one that the ray cannot reach.
        scratch.pendingParts.push(owner);
      }
      if (row === 0 && scratch.bestZ === MISS) {
        considerGround(region, owner, pyramid !== undefined, depths, scratch);
      }
      // A terminal appends exact leaves after its summary supports.
      const exact = pyramid && row > region.cells.length;
      if (exact ? state !== COARSE : state !== SUMMARY) {
        continue;
      }
      candidates.push(index, zExit);
    }
  }
}

/** Writes (hi + lo) + delta as a normalized 106-bit pair at out[offset..offset+1]. */
function addLocalAxis(
  out: Float64Array,
  offset: number,
  hi: number,
  lo: number,
  delta: number,
): void {
  const sHi = hi + delta;
  const err = fast2SumErr(hi, delta, sHi) + lo;
  const rHi = sHi + err;
  out[offset] = rHi;
  out[offset + 1] = fast2SumErr(sHi, err, rHi);
}

/** Writes (center - origin) + ray as a normalized 106-bit pair at out[offset..offset+1]. */
function setLocalAxis(
  out: Float64Array,
  offset: number,
  center: number,
  origin: number,
  ray: number,
): void {
  const dHi = center - origin;
  if (Number.isFinite(dHi)) {
    addLocalAxis(out, offset, dHi, fast2SumErr(center, -origin, dHi), ray);
    if (Number.isFinite(out[offset]!)) {
      return;
    }
  }
  const wHi = center + ray;
  if (Number.isFinite(wHi)) {
    addLocalAxis(out, offset, wHi, fast2SumErr(center, ray, wHi), -origin);
    if (Number.isFinite(out[offset]!)) {
      return;
    }
  }
  const rHi = ray - origin;
  addLocalAxis(out, offset, rHi, fast2SumErr(ray, -origin, rHi), center);
}

/** Computes (base + extent) - (rayHi + rayLo) without cancellation near base + extent. */
function edgeMinusRay(base: number, extent: number, rayHi: number, rayLo: number): number {
  const eHi = base + extent;
  const eLo = fast2SumErr(base, extent, eHi);
  const dHi = eHi - rayHi;
  const dLo = fast2SumErr(eHi, -rayHi, dHi);
  return dHi + (dLo + eLo - rayLo);
}

// Each clockwise edge bounds a closed half-plane. Project the same
// per-axis screen rounding error used for the spatial index onto its normal.
function inContour({ vertices }: StepContour, scratch: Scratch): boolean {
  const ray = scratch.localRay;
  const error = scratch.rayMargin;
  let a = vertices[vertices.length - 1]!;
  for (let i = 0; i < vertices.length; i++) {
    const b = vertices[i]!;
    const du = b[0] - a[0],
      dv = b[1] - a[1];
    const left = du * edgeMinusRay(a[1], 0, ray[2]!, ray[3]!);
    const right = dv * edgeMinusRay(a[0], 0, ray[0]!, ray[1]!);
    // Adding the step offset to either endpoint can round even before
    // projection. Bound that addition in chunk coordinates on each axis.
    const uError = error + Number.EPSILON * Math.max(Math.abs(a[0]), Math.abs(b[0]));
    const vError = error + Number.EPSILON * Math.max(Math.abs(a[1]), Math.abs(b[1]));
    const tolerance =
      Math.abs(du) * vError +
      Math.abs(dv) * uError +
      8 * Number.EPSILON * (Math.abs(left) + Math.abs(right));
    if (left - right > tolerance) {
      return false;
    }
    a = b;
  }
  return true;
}

function inLocalRect(
  u: number,
  v: number,
  spanU: number,
  spanV: number,
  ray: Float64Array,
  offset: number,
): boolean {
  const uHi = ray[offset]!;
  const uLo = ray[offset + 1]!;
  const vHi = ray[offset + 2]!;
  const vLo = ray[offset + 3]!;
  return (
    (u < uHi || (u === uHi && uLo >= 0)) &&
    edgeMinusRay(u, spanU, uHi, uLo) >= 0 &&
    (v < vHi || (v === vHi && vLo >= 0)) &&
    edgeMinusRay(v, spanV, vHi, vLo) >= 0
  );
}

// A single source box must cover the entire sample. A closer box can
// obscure it anywhere in the sample, even between two corner rays.
// Inward offsets on all four projection axes test containment. Outward
// offsets test intersection. Clip the top by the same shifted side planes.
function sampleExit(
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  bottom: number,
  top: number,
  scratch: Scratch,
  source: boolean,
): number {
  const sign = source ? -1 : 1;
  const x = sign * scratch.halfX;
  const y = sign * scratch.halfY;
  const d = sign * scratch.rayMargin;
  if (!testIsoAxes(u0, u1, v0, v1, ISO_HEIGHT * bottom, ISO_HEIGHT * top, x, y, d)) {
    return MISS;
  }
  return Math.min(top, (Math.min(u1, v1) + d) / ISO_HEIGHT, ((u1 + v1) / 2 + y) / ISO_HEIGHT);
}

function flatRectangleExit(
  u: number,
  v: number,
  baseZ: number,
  spanU: number,
  spanV: number,
  scratch: Scratch,
  source = false,
): number {
  const localRay = scratch.localRay;
  if (scratch.sourceRank >= 0) {
    return sampleExit(
      edgeMinusRay(u, 0, localRay[0]!, localRay[1]!),
      edgeMinusRay(u, spanU, localRay[0]!, localRay[1]!),
      edgeMinusRay(v, 0, localRay[2]!, localRay[3]!),
      edgeMinusRay(v, spanV, localRay[2]!, localRay[3]!),
      baseZ,
      baseZ,
      scratch,
      source,
    );
  }
  const shift = ISO_HEIGHT * baseZ;
  addLocalAxis(localRay, 4, localRay[0]!, localRay[1]!, shift);
  addLocalAxis(localRay, 6, localRay[2]!, localRay[3]!, shift);
  scratch.hitFace = undefined;
  return inLocalRect(u, v, spanU, spanV, localRay, 4) ? baseZ : MISS;
}

function scaledBoxesExit(
  boxes: readonly {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[],
  scaleU: number,
  scaleV: number,
  scaleZ: number,
  u: number,
  v: number,
  baseZ: number,
  scratch: Scratch,
  source = false,
): number {
  const localRay = scratch.localRay;
  const uHi = localRay[0]!;
  const uLo = localRay[1]!;
  const vHi = localRay[2]!;
  const vLo = localRay[3]!;
  let best = MISS;
  for (let i = 0; i < boxes.length; i++) {
    const { min, max } = boxes[i]!;
    const top = baseZ + max[2] * scaleZ;
    if (top <= best || top < scratch.bestZ) {
      continue;
    }
    if (scratch.sourceRank >= 0) {
      const z = sampleExit(
        edgeMinusRay(u, min[0] * scaleU, uHi, uLo),
        edgeMinusRay(u, max[0] * scaleU, uHi, uLo),
        edgeMinusRay(v, min[1] * scaleV, vHi, vLo),
        edgeMinusRay(v, max[1] * scaleV, vHi, vLo),
        baseZ + min[2] * scaleZ,
        top,
        scratch,
        source,
      );
      best = Math.max(best, z);
      continue;
    }
    const uMax = edgeMinusRay(u, max[0] * scaleU, uHi, uLo) / ISO_HEIGHT;
    const vMax = edgeMinusRay(v, max[1] * scaleV, vHi, vLo) / ISO_HEIGHT;
    const exit = Math.min(top, uMax, vMax);
    if (exit <= best || exit < scratch.bestZ) {
      continue;
    }
    const enter = Math.max(
      baseZ + min[2] * scaleZ,
      edgeMinusRay(u, min[0] * scaleU, uHi, uLo) / ISO_HEIGHT,
      edgeMinusRay(v, min[1] * scaleV, vHi, vLo) / ISO_HEIGHT,
    );
    if (enter <= exit) {
      best = exit;
      // Match the visible face order of the Assembly box template.
      scratch.hitFace = exit === top ? 'top' : exit === vMax ? 'vMax' : 'uMax';
    }
  }
  return best;
}

function silhouetteExit(
  silhouette: AssemblySilhouette,
  u: number,
  v: number,
  baseZ: number,
  spanU: number,
  spanV: number,
  scratch: Scratch,
  source = false,
): number {
  if (silhouette.type === 'rectangle') {
    return flatRectangleExit(u, v, baseZ, spanU, spanV, scratch, source);
  }
  return scaledBoxesExit(silhouette.boxes, 1, 1, 1, u, v, baseZ, scratch, source);
}

function setRay(
  scratch: Scratch,
  centerU: number,
  centerV: number,
  dx: number,
  dy: number,
  iso: boolean,
  margin: number,
): void {
  scratch.rayMargin = margin;
  scratch.centerU = centerU;
  scratch.centerV = centerV;
  scratch.rayU = finite(iso ? dy + dx * 0.5 : dx, 'ray u');
  scratch.rayV = finite(iso ? dy - dx * 0.5 : dy, 'ray v');
  scratch.rayULo = lower(scratch.rayU) - margin;
  scratch.rayUHi = upper(scratch.rayU) + margin;
  scratch.rayVLo = lower(scratch.rayV) - margin;
  scratch.rayVHi = upper(scratch.rayV) + margin;
  scratch.centerULo = lower(centerU);
  scratch.centerUHi = upper(centerU);
  scratch.centerVLo = lower(centerV);
  scratch.centerVHi = upper(centerV);
  scratch.bestZ = MISS;
  scratch.bestGroundOrder = -1;
  scratch.bestFragmentIndex = -1;
  scratch.bestFace = undefined;
}

// In isometric view exact pages draw in region, chunk and row order. Plan
// uses global source rank. Blocks follow every exact object at equal depth.
function acceptHit(
  scratch: Scratch,
  z: number,
  region: number,
  bucket: number,
  rank: number,
): boolean {
  if (z === MISS || z < scratch.bestZ) {
    return false;
  }
  if (z === scratch.bestZ) {
    const order =
      region - scratch.bestRegion || bucket - scratch.bestBucket || rank - scratch.bestRank;
    if (order >= 0) {
      return false;
    }
  }
  scratch.bestZ = z;
  scratch.bestRegion = region;
  scratch.bestBucket = bucket;
  scratch.bestRank = rank;
  return true;
}

function blockExit(cell: SummaryCell, iso: boolean, scratch: Scratch): number {
  const { runs, blockCount, blockHeight, peakOffset } = cell;
  if (blockCount === 0) {
    return MISS;
  }
  let best = MISS;
  let ordinal = 0;
  for (let i = 0; i < runs.length; i += RUN_STRIDE) {
    const v = runs[i + 1]!;
    const spanU = runs[i + 2]!;
    const spanV = runs[i + 3]!;
    const step = runs[i + 4]!;
    const count = runs[i + 5]!;
    for (let j = 0; j < count; j++, ordinal++) {
      if (iso && ordinal === peakOffset) {
        continue;
      }
      const u = runs[i]! + j * step;
      const z =
        !iso || blockHeight === 0
          ? flatRectangleExit(u, v, 0, spanU, spanV, scratch)
          : scaledBoxesExit(UNIT_BOX, spanU, spanV, blockHeight, u, v, 0, scratch);
      best = Math.max(best, z);
    }
  }
  return best;
}

function scanOverview(
  query: PickOverview | PyramidPickView,
  iso: boolean,
  scratch: Scratch,
  mounted?: PickOverview,
  base = 0,
  press?: PressGeometry,
  depths?: Uint32Array,
  section?: OverviewIndex,
): void {
  const { regions } = query.model;
  const pyramid = 'part' in query ? query : undefined;
  const presented = 'part' in query ? mounted : query;
  const index =
    section ??
    ('part' in query ? query.parts.get(query.model.regions[base]!.partId!)!.index : query.index);
  const { boxes, refs } = index;
  check(isAttachedArrayBuffer(boxes.buffer), 'Detached overview index');
  const fragmentDepths = depths ?? pyramid?.fragmentDepths;
  collectCandidates(index, iso, scratch, presented, fragmentDepths, pyramid, base);
  const candidates = scratch.candidates;
  if (!section && presented?.sections) {
    // Reuse the heap for each local tree. The top pass has already considered
    // the ground of every open part and rejected all inactive regions.
    const pending = scratch.pendingParts;
    while (candidates.size > 0 && candidates.exits[0]! >= scratch.bestZ) {
      pending.push(candidates.pop());
    }
    for (let i = 0; i < pending.length; i++) {
      const owner = pending[i]!;
      scanOverview(query, iso, scratch, presented, owner, press, depths, presented.sections[owner]);
    }
    pending.length = 0;
    return;
  }
  while (candidates.size > 0 && candidates.exits[0]! >= scratch.bestZ) {
    const leaf = candidates.pop();
    const owner = overviewOwner(refs[2 * leaf]! - 1, pyramid, base);
    const row = refs[2 * leaf + 1]!;
    const region = regions[owner]!;
    const displayed = press?.regions.get(region);
    if (row === 0 || row > region.cells.length) {
      const peak = row === 0 ? (displayed?.peak ?? region.peak) : null;
      const rank = row === 0 ? peak?.rank : region.rows[row - region.cells.length - 1]!;
      if (rank === undefined || (presented && presented.ownerAt(rank) !== owner)) {
        continue;
      }
      const object = pyramid ? pyramid.objects[rank]! : peak!;
      const { u, v, spanU, spanV } = object;
      setLocalAxis(scratch.localRay, 0, scratch.centerU, u, scratch.rayU);
      setLocalAxis(scratch.localRay, 2, scratch.centerV, v, scratch.rayV);
      const z = iso
        ? silhouetteExit(
            displayed?.silhouette ?? query.silhouettes[pyramid ? rank : owner]!,
            0,
            0,
            0,
            spanU,
            spanV,
            scratch,
          )
        : flatRectangleExit(0, 0, 0, spanU, spanV, scratch);
      // The dense local rank addresses a loaded row. Only the original
      // source rank determines submission order in plan view.
      if (acceptHit(scratch, z, iso ? owner : 0, 0, iso ? row : object.rank)) {
        scratch.bestPeak = peak;
        scratch.bestPeakRegion = owner;
        scratch.bestObject = rank;
        scratch.bestBlock = null;
        scratch.bestFace = scratch.hitFace;
      }
    } else {
      setLocalAxis(scratch.localRay, 0, scratch.centerU, region.fragment.u, scratch.rayU);
      setLocalAxis(scratch.localRay, 2, scratch.centerV, region.fragment.v, scratch.rayV);
      const z = blockExit(displayed?.cells.get(row - 1) ?? region.cells[row - 1]!, iso, scratch);
      if (acceptHit(scratch, z, Number.MAX_SAFE_INTEGER, owner, leaf)) {
        scratch.bestBlock = region;
        scratch.bestPeak = null;
      }
    }
  }
}

// Keep the inner box tests separate from chunk setup and leaf decoding so they can be inlined.
function pushBoxHits(
  scratch: Scratch,
  iso: boolean,
  boxes: Float32Array,
  nodeOffset: number,
  start: number,
  end: number,
  level: number,
  sp: number,
  uLo: number,
  uHi: number,
  vLo: number,
  vHi: number,
): number {
  // A depth-ordered stack can prune distant subtrees in isometric view.
  // In plan every exit is at zero and the winner depends only on source rank.
  const segment = sp;
  for (let node = start; node < end; node++) {
    const offset = (nodeOffset + node) * 6;
    const minU = boxes[offset]!;
    const minV = boxes[offset + 1]!;
    const maxU = boxes[offset + 3]!;
    const maxV = boxes[offset + 4]!;
    const zExit = iso
      ? sweptExit(
          minU,
          minV,
          boxes[offset + 2]!,
          maxU,
          maxV,
          boxes[offset + 5]!,
          uLo,
          uHi,
          vLo,
          vHi,
        )
      : includesPoint(minU, minV, maxU, maxV, uLo, uHi, vLo, vHi)
        ? 0
        : MISS;
    if (zExit === MISS || zExit < scratch.bestZ) {
      continue;
    }
    let pos = sp++;
    while (
      iso &&
      pos > segment &&
      frontOf(scratch.stackExits[pos - 1]!, scratch.stackNodes[pos - 1]!, zExit, node)
    ) {
      scratch.stackNodes[pos] = scratch.stackNodes[pos - 1]!;
      scratch.stackExits[pos] = scratch.stackExits[pos - 1]!;
      pos--;
    }
    scratch.stackNodes[pos] = node;
    scratch.stackLevels[sp - 1] = level;
    scratch.stackExits[pos] = zExit;
  }
  return sp;
}

function scanChunk(
  tree: DecodedSpatialIndex,
  world: CompiledWorldPack,
  resolve: CompiledWorldPack['resolve'],
  detail: AssemblyDetail,
  fastResolve: SilhouetteResolver | undefined,
  scratch: Scratch,
  ci: number,
  iso: boolean,
  overview?: PickOverview,
  press?: PressGeometry,
): void {
  assertIndexAttached(tree);
  ensureEntityChunkValid(tree, ci);
  const nodeCount = tree.chunkNodeCounts[ci]!;
  readCheckedChunk(tree, ci, nodeCount, tree.chunkLandmarkCounts[ci]!, scratch);
  assertIndexAttached(tree);
  setLocalAxis(scratch.localRay, 0, scratch.centerU, scratch.chunkOriginU, scratch.rayU);
  setLocalAxis(scratch.localRay, 2, scratch.centerV, scratch.chunkOriginV, scratch.rayV);
  const uLo = lower(scratch.localRay[0]!) - scratch.rayMargin;
  const uHi = upper(scratch.localRay[0]!) + scratch.rayMargin;
  const vLo = lower(scratch.localRay[2]!) - scratch.rayMargin;
  const vHi = upper(scratch.localRay[2]!) + scratch.rayMargin;
  const section = tree.entitySections?.[ci];
  const levelOffset = section ? 0 : tree.chunkEntityLevelOffsets[ci]!;
  const nodeOffset = section ? 0 : tree.chunkEntityNodeOffsets[ci]!;
  const {
    entityTreeLevels: levels,
    entityTreeBoxes: boxes,
    entityTreeIndices: indices,
  } = section ?? tree;
  let level = (section ? levels.length : tree.chunkEntityLevelOffsets[ci + 1]! - levelOffset) - 1;
  if (level < 0) {
    return;
  }
  let start = level > 0 ? levels[levelOffset + level - 1]! : 0;
  let end = levels[levelOffset + level]!;
  let sp = 0;

  walk: for (;;) {
    sp = pushBoxHits(scratch, iso, boxes, nodeOffset, start, end, level, sp, uLo, uHi, vLo, vHi);

    while (sp > 0) {
      const node = scratch.stackNodes[--sp]!;
      if (scratch.stackExits[sp]! < scratch.bestZ) {
        continue;
      }
      level = scratch.stackLevels[sp]!;
      assertIndexAttached(tree);
      const object = indices[nodeOffset + node]!;
      if (level > 0) {
        start = object;
        end = Math.min(start + SPATIAL_NODE_SIZE, levels[levelOffset + level - 1]!);
        level--;
        continue walk;
      }
      const hitZ = resolveObject(
        world,
        resolve,
        detail,
        fastResolve,
        object,
        nodeCount,
        iso,
        scratch,
        overview,
        press,
      );
      if (hitZ === MISS) {
        continue;
      }
      const rank = iso ? object : scratch.hitPlanRank;
      if (acceptHit(scratch, hitZ, iso && overview ? scratch.hitRegion : 0, iso ? ci : 0, rank)) {
        scratch.bestChunk = ci;
        scratch.bestObject = object;
        scratch.bestNodeCount = nodeCount;
        scratch.bestFace = scratch.hitFace;
        scratch.bestEntity = scratch.hitEntity;
        scratch.bestLandmarkKind = scratch.hitLandmarkKind;
        scratch.bestFragment = scratch.hitFragment;
        scratch.bestFragmentIndex = scratch.hitFragmentIndex;
      }
    }
    return;
  }
}

function resolveObject(
  world: CompiledWorldPack,
  resolve: CompiledWorldPack['resolve'],
  detail: AssemblyDetail,
  fastResolve: SilhouetteResolver | undefined,
  object: number,
  nodeCount: number,
  iso: boolean,
  scratch: Scratch,
  overview?: PickOverview,
  press?: PressGeometry,
): number {
  const isNode = object < nodeCount;
  const row = isNode ? object : object - nodeCount;
  const columns = isNode ? scratch.nodeCols : scratch.landmarkCols;
  const shared = isNode ? scratch.nodeColsShared : scratch.landmarkColsShared;
  check(
    typedArrayLength(columns.entityIndex) > row &&
      (shared ||
        (typedArrayLength(columns.fragmentIndex) > row &&
          typedArrayLength(columns.u) > row &&
          typedArrayLength(columns.v) > row &&
          typedArrayLength(columns.spanU) > row &&
          typedArrayLength(columns.spanV) > row &&
          typedArrayLength(columns.baseZ) > row &&
          typedArrayLength(columns.heightEnvelope) > row)),
    'Snapshot chunk has detached geometry',
  );
  const entityIndex = columns.entityIndex[row]!;
  const fragmentIndex = columns.fragmentIndex[row]!;
  const rank = (isNode ? 0 : scratch.nodes.length) + entityIndex;
  if (overview) {
    const region = overview.ownerAt(rank);
    if (region < 0 || overview.level[region] === SUMMARY) {
      return MISS;
    }
    scratch.hitRegion = region;
    detail = overview.detailAt(rank)!;
  }
  const u = columns.u[row]!;
  const v = columns.v[row]!;
  const spanU = columns.spanU[row]!;
  const spanV = columns.spanV[row]!;
  const heightEnvelope = iso ? columns.heightEnvelope[row]! : 0;
  const baseZ = iso ? columns.baseZ[row]! : 0;
  check(
    Number.isFinite(u) &&
      Number.isFinite(v) &&
      isPhysicalSpan(spanU) &&
      isPhysicalSpan(spanV) &&
      (!iso ||
        (Number.isFinite(baseZ) &&
          baseZ >= 0 &&
          fitsVolumeExtent(heightEnvelope) &&
          heightEnvelope >= 0)),
    'Invalid snapshot object bounds',
  );
  const node = isNode ? scratch.nodes[entityIndex] : undefined;
  const landmark = isNode ? undefined : scratch.landmarks[entityIndex];
  const entity = node ?? landmark;
  const fragment = scratch.fragments[fragmentIndex];
  check(isPlainObject(entity) && isPlainObject(fragment), 'Invalid spatial index object reference');
  scratch.hitEntity = entity;
  scratch.hitFragment = fragment;
  scratch.hitFragmentIndex = fragmentIndex;

  const localRay = scratch.localRay;
  if (!iso) {
    scratch.hitFace = undefined;
    const contour = scratch.contours?.[rank];
    if (contour) {
      if (!inContour(contour, scratch)) {
        return MISS;
      }
    } else if (!inLocalRect(u, v, spanU, spanV, localRay, 0)) {
      return MISS;
    }
    scratch.hitPlanRank = rank;
    scratch.hitLandmarkKind = landmark !== undefined ? landmark.kind : undefined;
    return 0;
  }
  const landmarkKind = landmark !== undefined ? landmark.kind : undefined;
  scratch.hitLandmarkKind = landmarkKind;
  const uHi = localRay[0]!;
  const uLo = localRay[1]!;
  const vHi = localRay[2]!;
  const vLo = localRay[3]!;

  const isSource = rank === scratch.sourceRank;
  const attributes = press?.attributes.get(entity.id) ?? entity.attributes;
  if (fastResolve !== undefined) {
    const view = scratch.silhouette;
    fastResolve(
      isNode,
      landmarkKind,
      spanU,
      spanV,
      heightEnvelope,
      attributes,
      detail === 'coarse',
      view,
    );
    if (view.flat) {
      return flatRectangleExit(u, v, baseZ, spanU, spanV, scratch, isSource);
    }
    if (view.shell !== null && scratch.sourceRank < 0) {
      const { min, max } = view.shell;
      const top = baseZ + max[2] * view.scaleZ;
      if (top < scratch.bestZ) {
        return MISS;
      }
      const shellExit = Math.min(
        top,
        edgeMinusRay(u, max[0] * view.scaleU, uHi, uLo) / ISO_HEIGHT,
        edgeMinusRay(v, max[1] * view.scaleV, vHi, vLo) / ISO_HEIGHT,
      );
      if (
        shellExit < scratch.bestZ ||
        Math.max(
          baseZ + min[2] * view.scaleZ,
          edgeMinusRay(u, min[0] * view.scaleU, uHi, uLo) / ISO_HEIGHT,
          edgeMinusRay(v, min[1] * view.scaleV, vHi, vLo) / ISO_HEIGHT,
        ) > shellExit
      ) {
        return MISS;
      }
    }
    return scaledBoxesExit(
      view.boxes,
      view.scaleU,
      view.scaleV,
      view.scaleZ,
      u,
      v,
      baseZ,
      scratch,
      isSource,
    );
  }

  const footprint = [spanU, spanV] as const;
  const source: AssemblySource = landmark
    ? { type: 'landmark', kind: landmarkKind!, footprint, heightEnvelope }
    : { type: 'node', footprint, heightEnvelope };
  const { silhouette } = Reflect.apply(resolve, world, [
    {
      source,
      view: ISOMETRIC,
      detail,
      attributes,
    },
  ]) as ReturnType<CompiledWorldPack['resolve']>;
  return silhouetteExit(silhouette, u, v, baseZ, spanU, spanV, scratch, isSource);
}

function findFragment(tree: DecodedSpatialIndex, scratch: Scratch): number {
  assertIndexAttached(tree);
  ensureFragmentTreeValid(tree);
  const {
    fragmentTreeLevels: levels,
    fragmentTreeBoxes: boxes,
    fragmentTreeIndices: indices,
  } = tree;
  const { centerULo, centerUHi, centerVLo, centerVHi, rayULo, rayUHi, rayVLo, rayVHi } = scratch;
  if (levels.length === 0) {
    return -1;
  }
  let level = levels.length - 1;
  let sp = pushRange(scratch, 0, level > 0 ? levels[level - 1]! : 0, levels[level]!, level);
  let bestFragment = -1;
  let bestDepth = -1;
  while (sp > 0) {
    assertIndexAttached(tree);
    const node = scratch.stackNodes[--sp]!;
    level = scratch.stackLevels[sp]!;
    const offset = node * 4;
    if (
      !includesPoint(
        lower(boxes[offset]!) - centerUHi,
        lower(boxes[offset + 1]!) - centerVHi,
        upper(boxes[offset + 2]!) - centerULo,
        upper(boxes[offset + 3]!) - centerVLo,
        rayULo,
        rayUHi,
        rayVLo,
        rayVHi,
      )
    ) {
      continue;
    }
    const index = indices[node]!;
    if (level > 0) {
      sp = pushRange(
        scratch,
        sp,
        index,
        Math.min(index + SPATIAL_NODE_SIZE, levels[level - 1]!),
        level - 1,
      );
      continue;
    }
    const depth = tree.fragmentDepths[index]!;
    // At equal depth the later snapshot fragment wins.
    if (depth < bestDepth || (depth === bestDepth && index <= bestFragment)) {
      continue;
    }
    const fragment = scratch.fragments[index];
    check(isPlainObject(fragment), 'Invalid spatial index fragment reference');
    const { u, v, spanU, spanV } = fragment;
    check(
      Number.isFinite(u) &&
        Number.isFinite(v) &&
        Number.isFinite(spanU) &&
        Number.isFinite(spanV) &&
        spanU > 0 &&
        spanV > 0,
      'Invalid snapshot fragment bounds',
    );
    setLocalAxis(scratch.localRay, 0, scratch.centerU, u, scratch.rayU);
    setLocalAxis(scratch.localRay, 2, scratch.centerV, v, scratch.rayV);
    if (inLocalRect(0, 0, spanU, spanV, scratch.localRay, 0)) {
      bestFragment = index;
      bestDepth = depth;
      scratch.bestFragment = fragment;
    }
  }
  return bestFragment;
}

function worldPoint(u: number, v: number, z: number): Readonly<WorldPoint> {
  const hitZ = finite(z, 'hit z');
  check(hitZ >= 0, 'Expected nonnegative hit z');
  return Object.freeze({ u: finite(u, 'hit u'), v: finite(v, 'hit v'), z: hitZ === 0 ? 0 : hitZ });
}

function hitPoint(scratch: Scratch): Readonly<WorldPoint> {
  const z = scratch.bestZ;
  const shift = ISO_HEIGHT * z;
  const uHi = scratch.centerU + scratch.rayU;
  const vHi = scratch.centerV + scratch.rayV;
  addLocalAxis(scratch.localRay, 0, uHi, fast2SumErr(scratch.centerU, scratch.rayU, uHi), shift);
  addLocalAxis(scratch.localRay, 2, vHi, fast2SumErr(scratch.centerV, scratch.rayV, vHi), shift);
  return worldPoint(scratch.localRay[0]!, scratch.localRay[2]!, z);
}

function volumeHit(geometryRevision: number, scratch: Scratch, id: string): PickResult {
  const point = hitPoint(scratch);
  const block = scratch.bestBlock;
  if (block) {
    return {
      kind: 'container',
      id,
      storage: 'snapshot',
      geometryRevision,
      fragmentId: block.fragment.fragmentId,
      fragmentIndex: block.fragmentIndex,
      worldPoint: point,
    };
  }
  const peak = scratch.bestPeak;
  const ci = scratch.bestChunk;
  const oi = scratch.bestObject;
  const nodes = scratch.bestNodeCount;
  const kind = (peak ? peak.landmarkKind === undefined : oi < nodes) ? 'nodes' : 'landmarks';
  const fragmentIndex = peak ? peak.fragmentIndex : scratch.bestFragmentIndex;
  const fragmentId = peak ? peak.fragmentId : scratch.bestFragment!.fragmentId;
  const containerId = (peak ?? scratch.bestEntity!).containerId;
  const address = peak
    ? peak.address && Object.freeze({ ...peak.address })
    : Object.freeze({ chunk: ci, kind, row: kind === 'nodes' ? oi : oi - nodes });
  const face = scratch.bestFace;
  const hit: PickResult =
    kind === 'nodes'
      ? {
          kind: 'node',
          id,
          storage: 'snapshot',
          geometryRevision,
          containerId,
          fragmentId,
          fragmentIndex,
          address,
          worldPoint: point,
        }
      : {
          kind: 'landmark',
          id,
          storage: 'snapshot',
          geometryRevision,
          landmarkKind: peak ? peak.landmarkKind! : scratch.bestLandmarkKind!,
          containerId,
          fragmentId,
          fragmentIndex,
          address,
          worldPoint: point,
        };
  if (face !== undefined) {
    (hit as { face?: PickFace }).face = face;
  }
  return hit;
}

/** Resolve one CSS-pixel point against a snapshot or one complete expansion of an open part. */
export function pick(
  query: Extract<PickQuery, { readonly snapshot: SceneSnapshot }>,
): Extract<PickResult, { storage: 'snapshot' }>;
export function pick(
  query: Extract<PickQuery, { readonly part: PyramidPart }>,
): Extract<PickResult, { storage: 'pyramid' }>;
export function pick(query: PickQuery): PickResult;
export function pick(query: PickQuery): PickResult {
  check(typeof query === 'object' && query !== null, 'Expected a pick query object');
  const part = query.part;
  if (part !== undefined) {
    check(
      !('index' in query || 'snapshot' in query || 'detail' in query),
      'A pyramid pick uses the supplied part and its own index',
    );
    const { world, camera, xCss, yCss } = query;
    return pickPyramid({ opened: part, world }, camera, xCss, yCss)!;
  }
  return pickSnapshot(query, query.camera, query.xCss, query.yCss, query.detail)!;
}

type SnapshotSource = {
  readonly drawing?: { readonly contours: readonly StepContour[] };
  readonly snapshot: SceneSnapshot | undefined;
  readonly index: SpatialIndex | undefined;
  readonly world: CompiledWorldPack;
};

/** Check a visible source against its isometric neighbors in one index walk. */
export function coversPixel(
  scene: SnapshotSource,
  camera: CameraView,
  detail: AssemblyDetail,
  overview: PickOverview | undefined,
  pixel: ExposedPixel,
  rank: number,
): boolean {
  const scratch = acquireScratch();
  try {
    scratch.sourceRank = rank;
    scratch.halfX = pixel.marginX;
    scratch.halfY = pixel.marginY;
    traceSnapshot(scratch, scene, camera, pixel.x, pixel.y, detail, overview);
    return (
      scratch.bestZ !== MISS &&
      !scratch.bestBlock &&
      !scratch.bestPeak &&
      scratch.bestEntity === scratch.nodes[rank]
    );
  } finally {
    releaseScratch(scratch);
  }
}

export function pickScene(
  scene: SnapshotSource | { readonly snapshot: PyramidPickView },
  camera: CameraView,
  xCss: number,
  yCss: number,
  detail: AssemblyDetail | undefined,
  needsHit?: (id: string | null) => boolean,
  overview?: PickOverview,
  press?: PressGeometry,
): PickResult | null {
  if ('index' in scene) {
    return pickSnapshot(
      scene,
      camera,
      xCss,
      yCss,
      detail,
      needsHit,
      overview,
      press,
      scene.drawing?.contours,
    );
  }
  check(
    overview?.model === scene.snapshot.model && overview.index === scene.snapshot.part.index,
    'Missing or mismatched pyramid presentation',
  );
  return pickPyramid(scene.snapshot, camera, xCss, yCss, needsHit, overview);
}

function traceSnapshot(
  scratch: Scratch,
  scene: SnapshotSource,
  camera: CameraView,
  xCss: number,
  yCss: number,
  detail: AssemblyDetail | undefined,
  overview?: PickOverview,
  press?: PressGeometry,
  contours?: readonly StepContour[],
): number {
  const { index, snapshot } = scene;
  const world = press?.world ?? scene.world;
  const tree = index === undefined ? undefined : decodeSpatialIndex(index);
  let chunk0: Chunk | null = null;
  let origin0: Float64Array<ArrayBuffer> | null = null;
  let revision: number;
  check(
    !tree || isPlainObject(snapshot),
    'Snapshot does not match the spatial index or has been transferred',
  );
  const chunks = snapshot?.chunks;
  const fragments = snapshot?.fragments;
  const nodes = snapshot?.nodes;
  const landmarks = snapshot?.landmarks;
  if (tree) {
    const { schemaVersion, geometryRevision } = snapshot!;
    check(
      schemaVersion === SNAPSHOT_VERSION &&
        hasLayoutTables(snapshot!) &&
        geometryRevision === tree.geometryRevision &&
        Array.isArray(chunks) &&
        chunks.length === tree.chunkCount &&
        Array.isArray(fragments) &&
        fragments.length === tree.fragmentCount &&
        Array.isArray(nodes) &&
        nodes.length === tree.nodeCount &&
        Array.isArray(landmarks) &&
        landmarks.length === tree.entityCount - tree.nodeCount,
      'Snapshot does not match the spatial index or has been transferred',
    );
    if (tree.chunkCount > 0) {
      const raw = (chunks as readonly Chunk[])[0];
      origin0 = readValidOrigin(raw);
      check(origin0 !== null, 'Snapshot does not match the spatial index or has been transferred');
      chunk0 = raw!;
    }
    revision = tree.geometryRevision;
  } else {
    check(snapshot === undefined && overview !== undefined, 'Expected a scene or overview');
    revision = 0;
  }
  readCameraView(camera, cameraScratch);
  const { mode, centerU, centerV, planZoom, widthCss, heightCss } = cameraScratch;
  finite(xCss, 'xCss');
  finite(yCss, 'yCss');
  check(
    detail === undefined || detail === 'full' || detail === 'coarse',
    'Invalid Assembly detail',
  );
  const resolvedDetail: AssemblyDetail = detail ?? 'full';
  const resolve = readAssemblyResolver(world);
  if (tree) {
    assertIndexAttached(tree);
  }
  check(
    origin0 === null || hasValidOrigin(origin0),
    'Snapshot does not match the spatial index or has been transferred',
  );
  if (widthCss === 0 || heightCss === 0) {
    setRay(scratch, centerU, centerV, 0, 0, false, 0);
    return revision;
  }

  const dx = finite((xCss - widthCss * 0.5) / planZoom, 'projected x');
  const dy = finite((yCss - heightCss * 0.5) / planZoom, 'projected y');
  const iso = mode === 'isometric';
  scratch.chunk0 = chunk0;
  scratch.origin0 = origin0;
  scratch.chunks = chunks ?? EMPTY_CHUNKS;
  scratch.fragments = fragments ?? EMPTY_FRAGMENTS;
  scratch.nodes = nodes ?? EMPTY_NODES;
  scratch.contours = contours;
  scratch.landmarks = landmarks ?? EMPTY_LANDMARKS;
  // Screen projection and division by zoom round before local subtraction.
  // Carry this error through both index levels and the closed step edges.
  let margin = contours ? (2 * Number.EPSILON * Math.max(widthCss, heightCss)) / planZoom : 0;
  if (scratch.sourceRank >= 0) {
    scratch.halfX /= planZoom;
    scratch.halfY /= planZoom;
    margin = scratch.halfY + scratch.halfX / 2;
  }
  setRay(scratch, centerU, centerV, dx, dy, iso, margin);

  if (tree) {
    const fastResolve = getFastSilhouetteResolver(world);
    ensureChunkTreeValid(tree);
    collectCandidates(tree, iso, scratch, overview);
    const candidates = scratch.candidates;
    while (candidates.size > 0 && candidates.exits[0]! >= scratch.bestZ) {
      scanChunk(
        tree,
        world,
        resolve,
        resolvedDetail,
        fastResolve,
        scratch,
        candidates.pop(),
        iso,
        overview,
        press,
      );
    }
  }
  if (overview) {
    if (tree) {
      ensureFragmentTreeValid(tree);
    }
    scanOverview(overview, iso, scratch, undefined, 0, press, tree?.fragmentDepths);
  } else if (scratch.bestZ === MISS && scratch.sourceRank < 0) {
    scratch.bestFragmentIndex = findFragment(tree!, scratch);
  }
  return revision;
}

function pickSnapshot(
  scene: SnapshotSource,
  camera: CameraView,
  xCss: number,
  yCss: number,
  detail: AssemblyDetail | undefined,
  needsHit?: (id: string | null) => boolean,
  overview?: PickOverview,
  press?: PressGeometry,
  contours?: readonly StepContour[],
): PickResult | null {
  const scratch = acquireScratch();
  try {
    const revision = traceSnapshot(
      scratch,
      scene,
      camera,
      xCss,
      yCss,
      detail,
      overview,
      press,
      contours,
    );
    const { centerU, centerV, bestFragmentIndex: fragmentIndex } = scratch;
    if (scratch.bestZ !== MISS) {
      const winner = scratch.bestBlock ?? scratch.bestPeak ?? scratch.bestEntity!;
      const id = winner.id;
      return needsHit?.(id) === false ? null : volumeHit(revision, scratch, id);
    }
    if (fragmentIndex >= 0) {
      const fragment = scratch.bestFragment!;
      const id = fragment.logicalContainerId;
      if (needsHit?.(id) === false) {
        return null;
      }
      return {
        kind: 'container',
        id,
        storage: 'snapshot',
        geometryRevision: revision,
        fragmentId: fragment.fragmentId,
        fragmentIndex,
        worldPoint: worldPoint(centerU + scratch.rayU, centerV + scratch.rayV, 0),
      };
    }
    if (needsHit?.(null) === false) {
      return null;
    }
    return {
      kind: 'background',
      storage: 'snapshot',
      geometryRevision: revision,
      worldPoint: worldPoint(centerU + scratch.rayU, centerV + scratch.rayV, 0),
    };
  } finally {
    releaseScratch(scratch);
  }
}

function acquireScratch(): Scratch {
  if (scratchBusy) {
    return createScratch();
  }
  scratchBusy = true;
  return sharedScratch;
}

function releaseScratch(scratch: Scratch): void {
  if (scratch === sharedScratch) {
    scratch.sourceRank = -1;
    scratch.pendingParts.length = 0;
    scratch.chunk0 = null;
    scratch.origin0 = null;
    scratch.chunks = EMPTY_CHUNKS;
    scratch.fragments = EMPTY_FRAGMENTS;
    scratch.nodes = EMPTY_NODES;
    scratch.contours = undefined;
    scratch.landmarks = EMPTY_LANDMARKS;
    clearObjectColumns(scratch.nodeCols);
    clearObjectColumns(scratch.landmarkCols);
    scratch.hitEntity = null;
    scratch.hitLandmarkKind = undefined;
    scratch.hitFragment = null;
    scratch.bestPeak = null;
    scratch.bestBlock = null;
    scratch.bestEntity = null;
    scratch.bestLandmarkKind = undefined;
    scratch.bestFragment = null;
    scratch.silhouette.shell = null;
    scratch.silhouette.boxes = EMPTY_BOXES;
    scratchBusy = false;
  }
}

function pickPyramid(
  source: PyramidPickView | { readonly opened: PyramidPart; readonly world: CompiledWorldPack },
  camera: CameraView,
  xCss: number,
  yCss: number,
  needsHit?: (id: string | null) => boolean,
  presented?: PickOverview,
): PickResult | null {
  readCameraView(camera, cameraScratch);
  const { mode, centerU, centerV, planZoom, widthCss, heightCss } = cameraScratch;
  finite(xCss, 'xCss');
  finite(yCss, 'yCss');
  // A host resolver can reenter pick or move the camera.
  const view = 'opened' in source ? createPyramidPickView(source.opened, source.world) : source;
  const { version, partId } = view.part.ref;
  if (!widthCss || !heightCss) {
    assertPyramidAttached(view);
    return needsHit?.(null) === false
      ? null
      : {
          kind: 'background',
          storage: 'pyramid',
          version,
          partId,
          worldPoint: worldPoint(centerU, centerV, 0),
        };
  }
  const dx = finite((xCss - widthCss * 0.5) / planZoom, 'projected x');
  const dy = finite((yCss - heightCss * 0.5) / planZoom, 'projected y');
  const iso = mode === 'isometric';
  const scratch = acquireScratch();
  try {
    setRay(scratch, centerU, centerV, dx, dy, iso, 0);
    scanOverview(view, iso, scratch, presented);
    while (scratch.pendingParts.length) {
      scanOverview(view, iso, scratch, presented, scratch.pendingParts.pop());
    }
    const rank = scratch.bestObject;
    const object = scratch.bestZ !== MISS && !scratch.bestBlock ? view.objects[rank]! : null;
    const fragment = scratch.bestBlock?.fragment ?? scratch.bestFragment;
    if (needsHit?.(object?.id ?? fragment?.logicalContainerId ?? null) === false) {
      return null;
    }
    const hit = {
      storage: 'pyramid' as const,
      version,
      partId,
      worldPoint:
        scratch.bestZ !== MISS
          ? hitPoint(scratch)
          : worldPoint(centerU + scratch.rayU, centerV + scratch.rayV, 0),
    };
    if (object) {
      const address = scratch.bestPeak
        ? view.peakAddresses[scratch.bestPeakRegion]!
        : view.addresses[rank]!;
      const entity = {
        ...hit,
        partId: address.partId,
        id: object.id,
        containerId: object.containerId,
        fragmentId: object.fragmentId,
        address,
        ...(scratch.bestFace === undefined ? {} : { face: scratch.bestFace }),
      };
      return object.landmarkKind === undefined
        ? { ...entity, kind: 'node' }
        : { ...entity, kind: 'landmark', landmarkKind: object.landmarkKind };
    }
    if (!fragment) {
      return { ...hit, kind: 'background' };
    }
    const fragmentIndex = scratch.bestBlock?.fragmentIndex ?? scratch.bestFragmentIndex;
    const primary = view.model.regionByFragment[fragmentIndex]!;
    return {
      ...hit,
      partId: view.model.regions[primary]!.carrierId!,
      kind: 'container',
      id: fragment.logicalContainerId,
      fragmentId: fragment.fragmentId,
    };
  } finally {
    releaseScratch(scratch);
  }
}
