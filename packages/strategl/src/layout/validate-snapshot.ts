import {
  assertBuffersAttached,
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isPlainObject,
  snapshotField,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { checkAttribute } from './attributes.js';
import {
  createObjectColumns,
  readGeometryColumns,
  readObjectColumns,
  type GroundColumns,
  type MutableObjectColumns,
  type ObjectColumns,
  type PathSpanColumns,
  type SectionColumns,
} from './columns.js';
import { captureBranches } from './contacts.js';
import type { Box } from './graph.js';
import {
  axisRange,
  boundary,
  checkOrigin,
  CHUNK_SIZE,
  groundAxisRange,
  local,
  type AxisRange,
} from './grid.js';
import type { Point, Port, SpatialFragment } from './model.js';
import { pathParameter } from './path.js';
import {
  buildRouteEnds,
  captureLeaves,
  readRouteEdges,
  type RouteEdgeEntry,
  type RouteIndex,
  type RoutePrimaryBox,
  type RouteTopologyInput,
} from './route-index.js';
import { f64AddUp, MAX_FLOAT32 } from './round-bounds.js';
import {
  SNAPSHOT_VERSION,
  type Bounds,
  type Chunk,
  type PackedFragment,
  type PackedNode,
  type PackedLandmark,
  type SceneSnapshot,
} from './snapshot.js';
import { drain } from './steps.js';
import { checkPort, indexPorts, isDistinctSpan, portNameSteps } from './validation.js';

export type MutableBounds = { -readonly [K in keyof Bounds]: Bounds[K] };

export interface SpatialStructure {
  readonly geometryRevision: number;
  readonly chunkCount: number;
  readonly fragmentCount: number;
  readonly nodeCount: number;
  readonly landmarkCount: number;
  readonly fragmentDepths: Uint32Array;
  readonly fragmentBoxes: Float64Array;
  readonly chunkBounds: Float64Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly chunkNodes: readonly (ObjectColumns | null)[];
  readonly chunkLandmarks: readonly (ObjectColumns | null)[];
}

export interface ValidatedSnapshotStructure extends SpatialStructure {
  /** Stable geometry for an explicit installation. Numeric views still borrow their original buffers. */
  readonly captured?: CapturedSnapshot;
  readonly sourceChunks?: readonly Chunk[];
  readonly sourceTables?: SourceTables;
  readonly chunkOrigins: readonly Float64Array<ArrayBuffer>[];
  readonly chunkOriginBuffers: readonly ArrayBuffer[];
  readonly chunkNodeBuffers: readonly (ArrayBuffer | readonly ArrayBuffer[])[];
  readonly chunkLandmarkBuffers: readonly (ArrayBuffer | readonly ArrayBuffer[])[];
  readonly checkedBuffers: readonly ArrayBuffer[];
  readonly targets?: ValidatedTargetData;
  readonly routing?: RouteIndex;
}

export interface ObjectRowIndex {
  readonly slots: ReadonlyMap<string, number>;
  readonly containerCount: number;
  readonly nodeCount: number;
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly chunkOriginBuffers: readonly ArrayBuffer[];
  readonly chunkNodeBuffers: readonly (ArrayBuffer | readonly ArrayBuffer[])[];
  readonly chunkLandmarkBuffers: readonly (ArrayBuffer | readonly ArrayBuffer[])[];
}

export interface ValidatedTargetData extends ObjectRowIndex {
  /** Stable addresses of the borrowed snapshot behind a placement installation. */
  readonly base?: ValidatedTargetData;
  readonly primaryFragments: Uint32Array;
  readonly chunkOrigins: readonly Float64Array<ArrayBuffer>[];
  readonly chunkNodes: readonly (ObjectColumns | null)[];
  readonly chunkLandmarks: readonly (ObjectColumns | null)[];
  readonly checkedBuffers: readonly ArrayBuffer[];
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
}

interface TargetBuffers {
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
}

const UNSET = 0xffffffff;
const EMPTY_PORT_MAP: ReadonlyMap<string, Port> = new Map();

export function hasValidOrigin(origin: unknown): origin is Float64Array<ArrayBuffer> {
  return (
    isTypedArrayWithLength(origin, 'Float64Array', 3) &&
    isAttachedArrayBuffer(typedArrayBuffer(origin)) &&
    Number.isFinite(origin[0]) &&
    Number.isFinite(origin[1]) &&
    origin[2] === 0
  );
}

export function readChunkRevision(chunk: Chunk): number {
  return readAttributeRevision(Object.getOwnPropertyDescriptor(chunk, 'attributeRevision')?.value);
}

export function readAttributeRevision(value: unknown): number {
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    'Invalid snapshot attributeRevision',
  );
  return value;
}

export function readValidBounds(bounds: unknown, out: MutableBounds, message: string): void {
  if (bounds === null || typeof bounds !== 'object') {
    throw new RangeError(message);
  }
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = bounds as Bounds;
  check(
    Number.isFinite(minU) &&
      Number.isFinite(minV) &&
      Number.isFinite(minZ) &&
      Number.isFinite(maxU) &&
      Number.isFinite(maxV) &&
      Number.isFinite(maxHeightZ) &&
      minU <= maxU &&
      minV <= maxV &&
      minZ >= 0 &&
      minZ <= maxHeightZ,
    message,
  );
  out.minU = minU;
  out.minV = minV;
  out.minZ = minZ;
  out.maxU = maxU;
  out.maxV = maxV;
  out.maxHeightZ = maxHeightZ;
}

export function checkPrimaryBounds(bounds: Bounds, { u, v, spanU, spanV }: Box): void {
  check(
    bounds.minU <= u &&
      bounds.minV <= v &&
      bounds.minZ === 0 &&
      bounds.maxU >= u + spanU &&
      bounds.maxV >= v + spanV,
    'Summary bounds exclude the primary fragment',
  );
}

function readId(value: unknown): string {
  check(typeof value === 'string' && value.length > 0, 'Expected a nonempty snapshot ID');
  return value;
}

/** Parent-first depths over dense container indices 0..count-1 with a single visit per slot. */
function validateDepths(
  count: number,
  depthBuf: Int32Array,
  parentOf: (slot: number) => number,
  idOf: (slot: number) => string,
  context: string,
): void {
  depthBuf.fill(-2);
  const chain: number[] = [];
  for (let slot = 0; slot < count; slot++) {
    if (depthBuf[slot]! >= 0) {
      continue;
    }
    chain.length = 0;
    let cursor = slot;
    let depth = -1;
    while (cursor !== -1) {
      const existing = depthBuf[cursor]!;
      if (existing >= 0) {
        depth = existing;
        break;
      }
      if (existing === -1) {
        throw new RangeError(`Invalid or cyclic ${context}: ${idOf(cursor)}`);
      }
      depthBuf[cursor] = -1;
      chain.push(cursor);
      cursor = parentOf(cursor);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      depthBuf[chain[i]!] = ++depth;
    }
  }
}

export function captureTableBuffers(
  sharedBuffer: ArrayBuffer | null,
  cols: MutableObjectColumns,
): ArrayBuffer | readonly ArrayBuffer[] {
  if (sharedBuffer !== null) {
    return sharedBuffer;
  }
  const buffers: ArrayBuffer[] = [];
  for (const buf of [
    typedArrayBuffer(cols.entityIndex),
    typedArrayBuffer(cols.fragmentIndex),
    typedArrayBuffer(cols.u),
    typedArrayBuffer(cols.v),
    typedArrayBuffer(cols.baseZ),
    typedArrayBuffer(cols.heightEnvelope),
    typedArrayBuffer(cols.spanU),
    typedArrayBuffer(cols.spanV),
  ]) {
    if (!buffers.includes(buf)) {
      buffers.push(buf);
    }
  }
  return buffers;
}

interface SnapshotPorts {
  readonly id: string;
  readonly ports: readonly Port[];
  readonly byName: ReadonlyMap<string, Port> | undefined;
}

function validateColumnRows(
  cols: ObjectColumns,
  count: number,
  entityContainerSlots: readonly number[],
  entityPorts: ReadonlyMap<number, SnapshotPorts>,
  fragmentLogicalSlots: Int32Array,
  ground: readonly GroundCoverage[],
  marked: Uint8Array,
  ou: number,
  ov: number,
  allChunkBounds: Float64Array,
  boundsOffset: number,
  chunkIndex: number,
  entityOffset: number,
  targets: TargetBuffers | null,
): void {
  const {
    entityIndex: entityIds,
    fragmentIndex: fragmentIds,
    u: uCol,
    v: vCol,
    baseZ: baseZCol,
    heightEnvelope: heightCol,
    spanU: spanUCol,
    spanV: spanVCol,
  } = cols;
  const boundMinU = allChunkBounds[boundsOffset]!;
  const boundMinV = allChunkBounds[boundsOffset + 1]!;
  const boundMinZ = allChunkBounds[boundsOffset + 2]!;
  const boundMaxU = allChunkBounds[boundsOffset + 3]!;
  const boundMaxV = allChunkBounds[boundsOffset + 4]!;
  const boundMaxZ = allChunkBounds[boundsOffset + 5]!;
  const entityCount = entityContainerSlots.length;
  const fragmentCount = fragmentLogicalSlots.length;
  for (let row = 0; row < count; row++) {
    const entityIndex = entityIds[row]!;
    const fragIndex = fragmentIds[row]!;
    check(
      entityIndex < entityCount &&
        fragIndex < fragmentCount &&
        entityContainerSlots[entityIndex] === fragmentLogicalSlots[fragIndex] &&
        marked[entityIndex] === 0,
      'Invalid or duplicate snapshot object row',
    );
    const u = uCol[row]!;
    const v = vCol[row]!;
    const z = baseZCol[row]!;
    const height = heightCol[row]!;
    const spanU = spanUCol[row]!;
    const spanV = spanVCol[row]!;
    const minU = ou + u;
    const minV = ov + v;
    const maxU = minU + spanU;
    const maxV = minV + spanV;
    const maxZ = z + height;
    const ceiling = Math.min(boundMaxZ, ground[fragIndex]!.ceiling);
    check(
      Number.isFinite(maxZ) &&
        isDistinctSpan(ou, u, spanU) &&
        isDistinctSpan(ov, v, spanV) &&
        z >= 0 &&
        height >= 0 &&
        (height === 0 || Math.fround(maxZ) > z),
      'Invalid snapshot object bounds',
    );
    const authored = entityPorts.get(entityIndex);
    if (authored) {
      if (authored.byName) {
        for (let p = 0; p < authored.ports.length; p++) {
          checkPort(authored.ports[p]!, spanU, spanV, authored.id);
        }
      } else {
        indexPorts(authored.ports, spanU, spanV, authored.id);
      }
      for (let p = 0; p < authored.ports.length; p++) {
        const port = authored.ports[p]!;
        check(
          Math.fround(port.z) <= height && z + port.z <= ceiling,
          'Invalid snapshot port height',
        );
      }
    }
    const groupedMaxU = ou + f64AddUp(u, spanU);
    const groupedMaxV = ov + f64AddUp(v, spanV);
    const localMaxZ = f64AddUp(z, height);
    check(
      localMaxZ <= MAX_FLOAT32 &&
        boundMinU <= minU &&
        maxU <= boundMaxU &&
        groupedMaxU <= boundMaxU &&
        boundMinV <= minV &&
        maxV <= boundMaxV &&
        groupedMaxV <= boundMaxV &&
        boundMinZ <= z &&
        localMaxZ <= ceiling,
      'Invalid snapshot object bounds',
    );
    marked[entityIndex] = 1;
    if (targets !== null) {
      const target = entityOffset + entityIndex;
      targets.entityChunks[target] = chunkIndex;
      targets.entityRows[target] = row;
      const prev = targets.fragmentEntityCounts[fragIndex]!;
      if (prev === 0) {
        targets.fragmentMinChunk[fragIndex] = chunkIndex;
      }
      targets.fragmentEntityCounts[fragIndex] = prev + 1;
      targets.fragmentMaxChunk[fragIndex] = chunkIndex;
    }
  }
}

interface PathCoverage {
  readonly columns: PathSpanColumns;
  readonly nextCell: Float64Array;
  readonly lastCell: Float64Array;
}

interface GroundCoverage {
  readonly u: AxisRange;
  readonly v: AxisRange;
  readonly maxPortU: number;
  readonly maxPortV: number;
  readonly maxPortZ: number;
  readonly ceiling: number;
  nextU: number;
  nextV: number;
}

interface GeometryCell {
  readonly u: number;
  readonly v: number;
  readonly minU: number;
  readonly minV: number;
  readonly maxU: number;
  readonly maxV: number;
}

function validatePathSpans(
  columns: PathSpanColumns,
  pathCount: number,
  allowEmpty: boolean,
  origin: Point,
): PathCoverage {
  const { offsets, startU, startV, endU, endV, distance } = columns;
  const total = typedArrayLength(startU);
  check(
    typedArrayLength(offsets) === pathCount + 1 && offsets[0] === 0 && offsets[pathCount] === total,
    'Invalid snapshot path offsets',
  );
  const nextCell = new Float64Array(total);
  const lastCell = new Float64Array(total);
  for (let path = 0; path < pathCount; path++) {
    const first = offsets[path]!;
    const last = offsets[path + 1]!;
    check(
      first <= last && last <= total && (allowEmpty || first < last),
      'Invalid snapshot path offsets',
    );
    let prefix = 0;
    for (let i = first; i < last; i++) {
      const du = endU[i]! - startU[i]!;
      const dv = endV[i]! - startV[i]!;
      check(
        Number.isFinite(du) &&
          Number.isFinite(dv) &&
          (du === 0) !== (dv === 0) &&
          (i === first || (startU[i] === endU[i - 1] && startV[i] === endV[i - 1])) &&
          distance[i] === prefix,
        'Invalid snapshot source span',
      );
      prefix += Math.abs(du) + Math.abs(dv);
      check(Number.isFinite(prefix), 'Invalid snapshot path length');
      const start = du === 0 ? startV[i]! : startU[i]!;
      const end = du === 0 ? endV[i]! : endU[i]!;
      const range = axisRange(
        du === 0 ? origin.v : origin.u,
        Math.min(start, end),
        Math.max(start, end),
      );
      nextCell[i] = range.first;
      lastCell[i] = range.last;
    }
  }
  return { columns, nextCell, lastCell };
}

function validateSections(
  columns: SectionColumns,
  coverage: PathCoverage,
  cell: GeometryCell,
  bounds: Float64Array,
  boundsOffset: number,
): void {
  const { pathIndex, spanIndex, t0, t1 } = columns;
  const { columns: spans, nextCell, lastCell } = coverage;
  const count = typedArrayLength(pathIndex);
  const pathCount = typedArrayLength(spans.offsets) - 1;
  for (let row = 0; row < count; row++) {
    const path = pathIndex[row]!;
    const span = spanIndex[row]!;
    check(
      path < pathCount &&
        spans.offsets[path]! <= span &&
        span < spans.offsets[path + 1]! &&
        0 <= t0[row]! &&
        t0[row]! < t1[row]! &&
        t1[row]! <= 1,
      'Invalid snapshot path section',
    );
    const horizontal = spans.startV[span] === spans.endV[span];
    const start = horizontal ? spans.startU[span]! : spans.startV[span]!;
    const end = horizontal ? spans.endU[span]! : spans.endV[span]!;
    const fixed = horizontal ? spans.startV[span]! : spans.startU[span]!;
    const movingCell = horizontal ? cell.u : cell.v;
    check(
      movingCell === nextCell[span] &&
        movingCell <= lastCell[span]! &&
        fixed >= (horizontal ? cell.minV : cell.minU) &&
        fixed < (horizontal ? cell.maxV : cell.maxU),
      'Invalid snapshot path section owner',
    );
    const lo = Math.max(Math.min(start, end), horizontal ? cell.minU : cell.minV);
    const hi = Math.min(Math.max(start, end), horizontal ? cell.maxU : cell.maxV);
    const axis = horizontal ? 0 : 1;
    check(
      t0[row] === pathParameter(start, end, start < end ? lo : hi) &&
        t1[row] === pathParameter(start, end, start < end ? hi : lo) &&
        bounds[boundsOffset + axis]! <= lo &&
        hi <= bounds[boundsOffset + axis + 3]! &&
        bounds[boundsOffset + 1 - axis]! <= fixed &&
        fixed <= bounds[boundsOffset + 4 - axis]! &&
        bounds[boundsOffset + 2] === 0,
      'Invalid snapshot path section coverage',
    );
    nextCell[span] = movingCell + 1;
  }
}

function validatePathCoverage({ nextCell, lastCell }: PathCoverage): void {
  for (let i = 0; i < nextCell.length; i++) {
    check(nextCell[i] === lastCell[i]! + 1, 'Missing snapshot path section');
  }
}

function validateGround(
  columns: GroundColumns,
  coverage: readonly GroundCoverage[],
  cell: GeometryCell,
  bounds: Float64Array,
  boundsOffset: number,
): void {
  const { fragmentIndex, minU, minV, maxU, maxV } = columns;
  const count = typedArrayLength(fragmentIndex);
  for (let row = 0; row < count; row++) {
    const expected = coverage[fragmentIndex[row]!];
    check(
      expected !== undefined &&
        cell.u === expected.nextU &&
        cell.v === expected.nextV &&
        cell.u <= expected.u.last,
      'Invalid snapshot ground rectangle owner',
    );
    const loU = Math.max(cell.minU, expected.u.min);
    const loV = Math.max(cell.minV, expected.v.min);
    const hiU = Math.min(cell.maxU, expected.u.max);
    const hiV = Math.min(cell.maxV, expected.v.max);
    check(
      minU[row] === local(loU, cell.minU) &&
        minV[row] === local(loV, cell.minV) &&
        maxU[row] === local(hiU, cell.minU) &&
        maxV[row] === local(hiV, cell.minV) &&
        bounds[boundsOffset]! <= Math.min(loU, cell.minU + minU[row]!) &&
        bounds[boundsOffset + 1]! <= Math.min(loV, cell.minV + minV[row]!) &&
        Math.max(hiU, cell.minU + maxU[row]!) <= bounds[boundsOffset + 3]! &&
        Math.max(hiV, cell.minV + maxV[row]!) <= bounds[boundsOffset + 4]! &&
        bounds[boundsOffset + 2] === 0,
      'Invalid snapshot ground rectangle coverage',
    );
    // The first ground cell owns every fragment port, including ones on
    // distant faces. Its ground already covers the three lower bounds.
    if (cell.u === expected.u.first && cell.v === expected.v.first) {
      check(
        expected.maxPortU <= bounds[boundsOffset + 3]! &&
          expected.maxPortV <= bounds[boundsOffset + 4]! &&
          expected.maxPortZ <= bounds[boundsOffset + 5]!,
        'Invalid snapshot fragment port coverage',
      );
    }
    if (expected.nextV < expected.v.last) {
      expected.nextV++;
    } else {
      expected.nextU++;
      expected.nextV = expected.v.first;
    }
  }
}

// Keep only the attribute dictionary live. The shared getter keeps the checked
// identity stable without a closure or a second source table per installation.
const NO_PORTS: readonly Port[] = [];

class CapturedNode implements PackedNode {
  constructor(
    readonly source: PackedNode,
    readonly id: string,
    readonly containerId: string,
    readonly ports: readonly Port[],
  ) {}

  get attributes(): PackedNode['attributes'] {
    return this.source.attributes;
  }
}

export type SourceTables = Pick<
  SceneSnapshot,
  'containers' | 'fragments' | 'nodes' | 'landmarks' | 'corridorIds' | 'chunks'
>;

export interface CapturedSnapshot extends SceneSnapshot {
  readonly nodes: readonly CapturedNode[];
  readonly landmarks: readonly (CapturedNode & PackedLandmark)[];
}

interface ValidatedEdits {
  readonly records: {
    readonly nodes: readonly PackedNode[];
    readonly landmarks: readonly PackedNode[];
  };
  readonly sourceChunks: readonly Chunk[];
  readonly targets: ObjectRowIndex;
}

export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  options?: {
    readonly collectTargets: true;
    readonly buildRouting?: boolean;
    readonly captureAttributes?: boolean;
  },
): ValidatedSnapshotStructure;
export function validateSceneSnapshot(
  snapshot: CapturedSnapshot,
  options: { readonly buildRouting: true },
): ValidatedSnapshotStructure;
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  options: { readonly targetsOnly: 'interaction' },
): ValidatedTargetData & { readonly snapshot: SceneSnapshot };
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  options: { readonly targetsOnly: 'editing' },
): ValidatedEdits;
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  options: {
    readonly targetsOnly?: 'interaction' | 'editing';
    readonly collectTargets?: boolean;
    readonly buildRouting?: boolean;
    readonly captureAttributes?: boolean;
  } = {},
):
  | ValidatedSnapshotStructure
  | ValidatedEdits
  | (ValidatedTargetData & { readonly snapshot: SceneSnapshot }) {
  const targetsOnly = options.targetsOnly !== undefined;
  const edits: { nodes: PackedNode[]; landmarks: PackedNode[] } | null =
    options.targetsOnly === 'editing' ? { nodes: [], landmarks: [] } : null;
  const collectTargets = targetsOnly || options.collectTargets === true;
  const capture = collectTargets && !edits;
  const buildRouting = !targetsOnly && options.buildRouting === true;
  // Enabling routing on the current installation reuses its checked port records.
  const reindex = buildRouting && !collectTargets;
  check(isPlainObject(snapshot), 'Invalid scene snapshot header');
  const schemaVersion = snapshot.schemaVersion;
  const geometryRevision = snapshotField(snapshot, 'geometryRevision');
  check(
    schemaVersion === SNAPSHOT_VERSION &&
      Number.isSafeInteger(geometryRevision) &&
      geometryRevision >= 0,
    'Invalid scene snapshot header or schemaVersion',
  );
  const rawCorridorIds = snapshot.corridorIds;
  check(Array.isArray(rawCorridorIds), 'Invalid snapshot path metadata');
  const corridorCount = rawCorridorIds.length;
  const corridorIds: string[] = [];
  for (let i = 0; i < corridorCount; i++) {
    const id = readId(snapshotField(rawCorridorIds, i));
    if (capture) {
      corridorIds.push(id);
    }
  }
  const rawOrigin = snapshot.origin;
  check(isPlainObject(rawOrigin), 'Invalid scene snapshot origin');
  const gridOrigin = { u: rawOrigin.u, v: rawOrigin.v };
  checkOrigin(gridOrigin);
  const { u: gridU, v: gridV } = gridOrigin;
  // Physical boundaries affect the rendered ground even with routing disabled.
  const leaves = reindex ? snapshot.leaves : captureLeaves(snapshot.leaves);
  const branches = reindex ? snapshot.branches : captureBranches(snapshot.branches);
  const hasLayout = leaves.length > 0;
  check(hasLayout || branches.length === 0, 'Unexpected branches without layout leaves');
  check(hasLayout || !buildRouting, 'Scene snapshot has no routing layout');
  const containers: SceneSnapshot['containers'][number][] = [];
  const fragments: PackedFragment[] = [];
  const nodes: CapturedNode[] = [];
  const landmarks: (CapturedNode & PackedLandmark)[] = [];
  const chunks: Chunk[] = [];
  const slots = collectTargets ? new Map<string, number>() : null;
  const ids = collectTargets ? null : new Set<string>();
  // Standalone editors address only objects. Keep container IDs out of their
  // long-lived map while checking uniqueness across all three tables.
  const containerSlots = slots && !edits ? slots : new Map<string, number>();
  const containerIds: string[] = [];
  const parentIds: (string | null)[] = [];

  const rawContainers = snapshot.containers;
  forEachDense(rawContainers, 'snapshot containers', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot container');
    const id = readId(snapshotField(raw, 'id'));
    const prevSize = containerSlots.size;
    containerSlots.set(id, i);
    if (containerSlots.size === prevSize) {
      throw new RangeError(`Duplicate snapshot ID: ${id}`);
    }
    const parentId = raw.parentId;
    check(parentId === null || typeof parentId === 'string', 'Invalid container parent');
    if (capture) {
      containers.push({ id, parentId });
    }
    containerIds.push(id);
    parentIds.push(parentId);
  });
  const containerCount = containerIds.length;
  const slotOffset = edits ? containerCount : 0;
  const depthBuf = new Int32Array(containerCount);
  validateDepths(
    containerCount,
    depthBuf,
    (slot) => {
      const parentId = parentIds[slot]!;
      if (parentId === null) {
        return -1;
      }
      const parentSlot = containerSlots.get(parentId);
      if (parentSlot === undefined) {
        throw new RangeError(`Invalid or cyclic container parent: ${parentId}`);
      }
      return parentSlot;
    },
    (slot) => containerIds[slot]!,
    'container parent',
  );
  let routeParents: Map<string, string | null> | null = null;
  let routePrimaryBoxes: Map<string, RoutePrimaryBox> | null = null;
  let routeOwners: Map<string, ReadonlyMap<string, Port>> | null = null;
  if (hasLayout) {
    routeParents = new Map<string, string | null>();
    for (let slot = 0; slot < containerCount; slot++) {
      routeParents.set(containerIds[slot]!, parentIds[slot]!);
    }
    routePrimaryBoxes = new Map<string, RoutePrimaryBox>();
    if (buildRouting) {
      routeOwners = new Map<string, ReadonlyMap<string, Port>>();
    }
  }
  const fragmentIds = new Set<string>();
  const primaryFragments = new Uint32Array(containerCount);
  primaryFragments.fill(UNSET);
  const fragmentLogicalSlots = new Int32Array(containerCount);
  // An automatic map requires spatial hosts to match the checked parent tree.
  const hostSlotsByContainer = hasLayout ? null : new Int32Array(containerCount);
  const fragmentBoxes = targetsOnly ? null : new Float64Array(containerCount * 4);
  const groundCoverage: GroundCoverage[] = [];
  let matchedPrimary = 0;
  const rawFragments = snapshot.fragments;
  forEachDense(rawFragments, 'snapshot fragments', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot fragment');
    const id = readId(snapshotField(raw, 'fragmentId'));
    const prevFragmentCount = fragmentIds.size;
    fragmentIds.add(id);
    if (fragmentIds.size === prevFragmentCount) {
      throw new RangeError(`Duplicate fragment ID: ${id}`);
    }

    const logicalContainerId = snapshotField(
      raw as unknown as SpatialFragment,
      'logicalContainerId',
    );
    const { u, v, spanU, spanV, role, spatialHostId } = raw as unknown as SpatialFragment;
    const logicalSlot = containerSlots.get(logicalContainerId);
    const hostSlot = containerSlots.get(spatialHostId);
    if (
      role !== 'primary' ||
      logicalSlot === undefined ||
      hostSlot === undefined ||
      primaryFragments[logicalSlot] !== UNSET
    ) {
      throw new RangeError(`Invalid primary fragment or host: ${id}`);
    }
    if (!(
      Number.isFinite(u) &&
      Number.isFinite(v) &&
      Number.isFinite(spanU) &&
      Number.isFinite(spanV) &&
      spanU > 0 &&
      spanV > 0 &&
      Number.isFinite(u + spanU) &&
      Number.isFinite(v + spanV) &&
      u + spanU > u &&
      v + spanV > v
    )) {
      throw new RangeError(`Invalid ground bounds: ${id}`);
    }
    const maxU = f64AddUp(u, spanU);
    const maxV = f64AddUp(v, spanV);
    const rawPorts = (raw as unknown as SpatialFragment).ports;
    let portMap: Map<string, Port> | undefined;
    if (rawPorts !== undefined) {
      check(Array.isArray(rawPorts), `Invalid table: ports of ${id}`);
      if (rawPorts.length > 0) {
        portMap = reindex
          ? drain(portNameSteps(rawPorts, id))
          : indexPorts(rawPorts, spanU, spanV, id);
      }
    }
    if (hasLayout) {
      const expectedHost = routeParents!.get(logicalContainerId) ?? logicalContainerId;
      check(spatialHostId === expectedHost, `Invalid primary fragment or host: ${id}`);
      routeOwners?.set(logicalContainerId, portMap ?? EMPTY_PORT_MAP);
      routePrimaryBoxes!.set(logicalContainerId, {
        fragmentId: id,
        u,
        v,
        spanU,
        spanV,
        portMap,
      });
    }
    let ceiling = Infinity;
    if (collectTargets || hasLayout) {
      const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
      readValidBounds(raw.bounds, bounds, 'Invalid snapshot fragment bounds');
      if (hasLayout) {
        checkPrimaryBounds(bounds, { u, v, spanU, spanV });
        ceiling = bounds.maxHeightZ;
      }
      if (capture) {
        fragments.push({
          fragmentId: id,
          logicalContainerId,
          spatialHostId,
          role,
          u,
          v,
          spanU,
          spanV,
          bounds,
          ...(rawPorts !== undefined && { ports: portMap ? [...portMap.values()] : [] }),
        });
      }
    }
    const rangeU = groundAxisRange(gridU, u, u + spanU);
    const rangeV = groundAxisRange(gridV, v, v + spanV);
    let maxPortU = u;
    let maxPortV = v;
    let maxPortZ = 0;
    if (portMap) {
      for (const port of portMap.values()) {
        maxPortU = Math.max(maxPortU, u + port.u);
        maxPortV = Math.max(maxPortV, v + port.v);
        maxPortZ = Math.max(maxPortZ, port.z);
      }
    }
    check(maxPortZ <= ceiling, 'Summary bounds exclude a port');
    groundCoverage.push({
      u: rangeU,
      v: rangeV,
      maxPortU,
      maxPortV,
      maxPortZ,
      ceiling,
      nextU: rangeU.first,
      nextV: rangeV.first,
    });
    primaryFragments[logicalSlot] = i;
    fragmentLogicalSlots[i] = logicalSlot;
    if (hostSlotsByContainer) {
      hostSlotsByContainer[logicalSlot] = hostSlot;
    }
    if (fragmentBoxes !== null) {
      const o = i * 4;
      fragmentBoxes[o] = u;
      fragmentBoxes[o + 1] = v;
      fragmentBoxes[o + 2] = maxU;
      fragmentBoxes[o + 3] = maxV;
    }
    matchedPrimary++;
  });
  check(containerCount === matchedPrimary, 'Missing primary fragment');
  fragmentIds.clear();

  // A later detail change reuses this geometry. Verify direct child
  // coverage now, even when the first presentation has no summaries.
  if (hasLayout) {
    for (let slot = 0; slot < containerCount; slot++) {
      const parent = parentIds[slot]!;
      if (parent !== null) {
        const child = primaryFragments[slot]!;
        const owner = primaryFragments[containerSlots.get(parent)!]!;
        check(
          groundCoverage[child]!.ceiling <= groundCoverage[owner]!.ceiling,
          'Summary bounds exclude a descendant',
        );
      }
    }
  }
  parentIds.length = 0;

  if (hostSlotsByContainer) {
    validateDepths(
      containerCount,
      depthBuf,
      (slot) => {
        const hostSlot = hostSlotsByContainer[slot]!;
        return hostSlot === slot ? -1 : hostSlot;
      },
      (slot) => containerIds[slot]!,
      'spatial host',
    );
    containerIds.length = 0;
  }

  let fragmentDepths: Uint32Array | null = null;
  if (!targetsOnly) {
    fragmentDepths = new Uint32Array(containerCount);
    for (let slot = 0; slot < containerCount; slot++) {
      fragmentDepths[primaryFragments[slot]!] = depthBuf[slot]!;
    }
  }

  function validateEntity(
    raw: unknown,
    landmark: boolean,
    outSlots: number[],
    outPorts: Map<number, SnapshotPorts>,
  ): void {
    check(isPlainObject(raw), 'Invalid snapshot entity');
    const id = readId(snapshotField(raw, 'id'));
    const attributes = raw.attributes;
    check(isPlainObject(attributes), 'Invalid snapshot attributes');
    const entries = Object.entries(attributes);
    for (const [key, value] of entries) {
      check(
        typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number',
        'Invalid snapshot attribute value',
      );
      checkAttribute(key, value);
    }
    const ports = raw.ports;
    check(Array.isArray(ports), 'Invalid snapshot port list');
    let portMap: ReadonlyMap<string, Port> | undefined;
    if (ports.length > 0) {
      let values: readonly Port[] = ports;
      if (!reindex) {
        const captured: Port[] = [];
        forEachDense(ports, 'snapshot ports', (port) => {
          check(isPlainObject(port), 'Invalid snapshot port');
          const { id: portId, side, u, v, z } = port as unknown as Port;
          captured.push({ id: portId, side, u, v, z });
        });
        values = captured;
      }
      if (buildRouting) {
        portMap = drain(portNameSteps(values, id));
      }
      outPorts.set(outSlots.length, { id, ports: values, byName: portMap });
    }
    if (slots !== null) {
      const prevSize = slots.size;
      slots.set(id, prevSize + slotOffset);
      if (slots.size === prevSize || (edits && containerSlots.has(id))) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
    } else {
      if (containerSlots.has(id)) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
      const prevSize = ids!.size;
      ids!.add(id);
      if (ids!.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
    }
    const containerId = raw.containerId;
    const containerSlot =
      typeof containerId === 'string' ? containerSlots.get(containerId) : undefined;
    check(
      containerSlot !== undefined && containerSlot < containerCount,
      'Unknown entity container',
    );
    outSlots.push(containerSlot);
    routeOwners?.set(id, portMap ?? EMPTY_PORT_MAP);
    const kind = landmark ? readId(raw.kind) : undefined;
    if (edits) {
      (landmark ? edits.landmarks : edits.nodes).push(raw as unknown as PackedNode);
    } else if (collectTargets) {
      const record = new CapturedNode(
        raw as unknown as PackedNode,
        id,
        containers[containerSlot]!.id,
        outPorts.get(outSlots.length - 1)?.ports ?? NO_PORTS,
      );
      if (options.captureAttributes) {
        // A move rebuilds pages after the final permission check. Use the
        // validated scalars, without re-entering any source accessors.
        Object.defineProperty(record, 'attributes', { value: Object.fromEntries(entries) });
      }
      if (kind !== undefined) {
        landmarks.push(Object.assign(record, { kind }));
      } else {
        nodes.push(record);
      }
    }
  }
  const nodeContainerSlots: number[] = [];
  const nodePorts = new Map<number, SnapshotPorts>();
  const rawNodes = snapshot.nodes;
  forEachDense(rawNodes, 'snapshot nodes', (raw) => {
    validateEntity(raw, false, nodeContainerSlots, nodePorts);
  });
  const landmarkContainerSlots: number[] = [];
  const landmarkPorts = new Map<number, SnapshotPorts>();
  const rawLandmarks = snapshot.landmarks;
  forEachDense(rawLandmarks, 'snapshot landmarks', (raw) => {
    validateEntity(raw, true, landmarkContainerSlots, landmarkPorts);
  });
  if (containerSlots !== slots) {
    containerSlots.clear();
    ids?.clear();
  }

  const totalNodes = nodeContainerSlots.length;
  const totalLandmarks = landmarkContainerSlots.length;
  const totalEntities = totalNodes + totalLandmarks;
  const totalTargets = containerCount + totalEntities;
  if (collectTargets) {
    check(totalTargets <= 0xffffffff, 'Too many interaction targets');
  }
  const chunkList: Record<string, unknown>[] = [];
  const rawChunks = snapshot.chunks;
  forEachDense(rawChunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    chunkList.push(raw);
  });
  const chunkCount = chunkList.length;
  const targets: TargetBuffers | null = collectTargets
    ? {
        entityChunks: new Uint32Array(totalEntities),
        entityRows: new Uint32Array(totalEntities),
        fragmentEntityCounts: new Uint32Array(containerCount),
        fragmentMinChunk: new Uint32Array(containerCount),
        fragmentMaxChunk: new Uint32Array(containerCount),
      }
    : null;
  const chunkNodeCounts = new Uint32Array(chunkCount);
  const chunkLandmarkCounts = new Uint32Array(chunkCount);
  const chunkOriginBuffers: ArrayBuffer[] = [];
  const chunkNodeBuffers: (ArrayBuffer | readonly ArrayBuffer[])[] = [];
  const chunkLandmarkBuffers: (ArrayBuffer | readonly ArrayBuffer[])[] = [];
  const allChunkBounds = new Float64Array(chunkCount * 6);
  const chunkOrigins: Float64Array<ArrayBuffer>[] = [];
  const chunkCells = new Float64Array(chunkCount * 2);
  const chunkNodes: (ObjectColumns | null)[] = [];
  const chunkLandmarks: (ObjectColumns | null)[] = [];

  const chunkBounds: MutableBounds = {
    minU: 0,
    minV: 0,
    minZ: 0,
    maxU: 0,
    maxV: 0,
    maxHeightZ: 0,
  };
  const cols = createObjectColumns();
  const checkedBuffers: ArrayBuffer[] = [];
  const edges = snapshot.edges;
  check(Array.isArray(edges), 'Invalid snapshot path metadata');
  const edgeCount = edges.length;
  const corridorSpans = readGeometryColumns(snapshot.corridorSpans, 'pathSpan', checkedBuffers);
  const edgeSpans = readGeometryColumns(snapshot.edgeSpans, 'pathSpan', checkedBuffers);
  let routingEdges: Map<string, RouteEdgeEntry> | null = null;
  if (hasLayout) {
    check(
      corridorCount === 0 && typedArrayLength(edgeSpans.startU) === 0,
      'Routing snapshot must not contain static paths',
    );
  }
  if (buildRouting) {
    routingEdges = readRouteEdges(edges, routeOwners!, false);
    check(routingEdges.size === edgeCount, 'Snapshot edges mutated during validation');
    routeOwners!.clear();
    routeOwners = null;
  }
  const groundTables: GroundColumns[] = [];
  const corridorTables: SectionColumns[] = [];
  const edgeTables: SectionColumns[] = [];
  let nodeCount = 0;
  let landmarkCount = 0;

  // Pass 1: read all user-visible chunk properties, bounds, and column views once.
  for (let i = 0; i < chunkCount; i++) {
    const chunkRev = snapshotField(chunkList[i]!, 'geometryRevision');
    const {
      cellU,
      cellV,
      origin,
      bounds,
      nodes,
      landmarks,
      ground,
      corridors,
      edges: sections,
    } = chunkList[i]! as unknown as Chunk;
    check(
      chunkRev === geometryRevision && hasValidOrigin(origin),
      'Invalid or detached snapshot chunk origin',
    );
    const attributeRevision = readChunkRevision(chunkList[i]! as unknown as Chunk);
    check(
      Number.isSafeInteger(cellU) && Number.isSafeInteger(cellV),
      'Invalid snapshot chunk cell',
    );
    const originBuf = typedArrayBuffer(origin);
    chunkOrigins.push(origin);
    chunkCells[i * 2] = cellU;
    chunkCells[i * 2 + 1] = cellV;
    groundTables.push(readGeometryColumns(ground, 'ground', checkedBuffers));
    corridorTables.push(readGeometryColumns(corridors, 'section', checkedBuffers));
    edgeTables.push(readGeometryColumns(sections, 'section', checkedBuffers));
    check(isPlainObject(bounds), 'Invalid snapshot chunk bounds');
    readValidBounds(bounds, chunkBounds, 'Invalid snapshot chunk bounds');
    const bo = i * 6;
    allChunkBounds[bo] = chunkBounds.minU;
    allChunkBounds[bo + 1] = chunkBounds.minV;
    allChunkBounds[bo + 2] = chunkBounds.minZ;
    allChunkBounds[bo + 3] = chunkBounds.maxU;
    allChunkBounds[bo + 4] = chunkBounds.maxV;
    allChunkBounds[bo + 5] = chunkBounds.maxHeightZ;

    const nodeShared = readObjectColumns(nodes, null, cols);
    check(nodeShared !== false, 'Invalid or detached snapshot object columns');
    const chunkNodeCount = typedArrayLength(cols.entityIndex);
    chunkNodeCounts[i] = chunkNodeCount;
    nodeCount += chunkNodeCount;
    const capturedNodes = chunkNodeCount > 0 || capture ? { ...cols } : null;
    chunkNodes.push(chunkNodeCount > 0 ? capturedNodes : null);
    chunkOriginBuffers.push(originBuf);
    chunkNodeBuffers.push(captureTableBuffers(nodeShared, cols));

    const landmarkShared = readObjectColumns(landmarks, null, cols);
    check(landmarkShared !== false, 'Invalid or detached snapshot object columns');
    const chunkLandmarkCount = typedArrayLength(cols.entityIndex);
    chunkLandmarkCounts[i] = chunkLandmarkCount;
    landmarkCount += chunkLandmarkCount;
    const capturedLandmarks = chunkLandmarkCount > 0 || capture ? { ...cols } : null;
    chunkLandmarks.push(chunkLandmarkCount > 0 ? capturedLandmarks : null);
    if (capture) {
      chunks.push({
        cellU,
        cellV,
        origin,
        bounds: { ...chunkBounds },
        geometryRevision,
        attributeRevision,
        nodes: capturedNodes!,
        landmarks: capturedLandmarks!,
        ground: groundTables[i]!,
        corridors: corridorTables[i]!,
        edges: edgeTables[i]!,
      });
    }
    chunkLandmarkBuffers.push(captureTableBuffers(landmarkShared, cols));
  }
  check(
    nodeCount === totalNodes && landmarkCount === totalLandmarks,
    'Missing or detached snapshot object rows',
  );

  // Barrier: no user getters execute after Pass 1; re-verify attachment and finite origins
  // before validating row values directly from native TypedArray views.
  assertBuffersAttached(chunkOriginBuffers, 'Invalid or detached snapshot chunk');
  assertBuffersAttached(chunkNodeBuffers, 'Invalid or detached snapshot chunk');
  assertBuffersAttached(chunkLandmarkBuffers, 'Invalid or detached snapshot chunk');
  assertBuffersAttached(checkedBuffers, 'Invalid or detached snapshot chunk');
  const corridorCoverage = validatePathSpans(corridorSpans, corridorCount, false, gridOrigin);
  const edgeCoverage = validatePathSpans(edgeSpans, edgeCount, true, gridOrigin);
  for (let i = 0; i < chunkCount; i++) {
    const cellU = chunkCells[i * 2]!;
    const cellV = chunkCells[i * 2 + 1]!;
    const origin = chunkOrigins[i]!;
    check(
      Number.isFinite(origin[0]) && Number.isFinite(origin[1]) && origin[2] === 0,
      'Invalid or detached snapshot chunk origin',
    );
    const corridors = corridorTables[i]!;
    const edges = edgeTables[i]!;
    const ground = groundTables[i]!;
    const groundCount = typedArrayLength(ground.fragmentIndex);
    if (hasLayout) {
      // The root covers the entire packed grid, with one chunk per cell.
      check(groundCount > 0, 'Invalid routing chunk address');
      if (i > 0) {
        const prevU = chunkCells[i * 2 - 2]!;
        check(
          cellU > prevU || (cellU === prevU && cellV > chunkCells[i * 2 - 1]!),
          'Invalid routing chunk order',
        );
      }
    }
    if (groundCount || typedArrayLength(corridors.spanIndex) || typedArrayLength(edges.spanIndex)) {
      const cell = {
        u: cellU,
        v: cellV,
        minU: boundary(gridU, cellU),
        minV: boundary(gridV, cellV),
        maxU: boundary(gridU, cellU + 1),
        maxV: boundary(gridV, cellV + 1),
      };
      check(
        origin[0] === cell.minU && origin[1] === cell.minV,
        'Invalid snapshot geometry chunk origin',
      );
      validateGround(ground, groundCoverage, cell, allChunkBounds, i * 6);
      validateSections(corridors, corridorCoverage, cell, allChunkBounds, i * 6);
      validateSections(edges, edgeCoverage, cell, allChunkBounds, i * 6);
    }
  }
  for (const { nextU, u } of groundCoverage) {
    check(nextU === u.last + 1, 'Missing snapshot ground rectangle');
  }
  validatePathCoverage(corridorCoverage);
  validatePathCoverage(edgeCoverage);

  // Pass 2: validate row indices and bounds purely on captured native TypedArrays.
  const seenNodes = new Uint8Array(totalNodes);
  const seenLandmarks = new Uint8Array(totalLandmarks);
  for (let i = 0; i < chunkCount; i++) {
    const origin = chunkOrigins[i]!;
    const ou = origin[0]!;
    const ov = origin[1]!;
    const bo = i * 6;
    const nodeCols = chunkNodes[i]!;
    if (nodeCols !== null) {
      validateColumnRows(
        nodeCols,
        chunkNodeCounts[i]!,
        nodeContainerSlots,
        nodePorts,
        fragmentLogicalSlots,
        groundCoverage,
        seenNodes,
        ou,
        ov,
        allChunkBounds,
        bo,
        i,
        0,
        targets,
      );
    }
    const landmarkCols = chunkLandmarks[i]!;
    if (landmarkCols !== null) {
      validateColumnRows(
        landmarkCols,
        chunkLandmarkCounts[i]!,
        landmarkContainerSlots,
        landmarkPorts,
        fragmentLogicalSlots,
        groundCoverage,
        seenLandmarks,
        ou,
        ov,
        allChunkBounds,
        bo,
        i,
        totalNodes,
        targets,
      );
    }
  }
  const captured: CapturedSnapshot | undefined = capture
    ? {
        schemaVersion,
        geometryRevision,
        origin: gridOrigin,
        containers,
        fragments,
        nodes,
        landmarks,
        chunks,
        leaves,
        branches,
        edges,
        corridorIds,
        corridorSpans,
        edgeSpans,
      }
    : undefined;
  let routing: RouteIndex | undefined;
  if (hasLayout) {
    // Only routing needs object IDs. A later enable already receives the
    // captured snapshot, so neither path revisits the host's records.
    const routeSource = buildRouting ? (captured ?? snapshot) : undefined;
    const topology: RouteTopologyInput = {
      origin: gridOrigin,
      linkSource: null,
      parents: routeParents!,
      getPrimary: (id) => routePrimaryBoxes!.get(id),
      leaves,
      branches,
      objectCount: totalEntities,
      visitObjects(visit) {
        function visitKind(
          cols: ObjectColumns,
          count: number,
          ou: number,
          ov: number,
          entities: readonly PackedNode[] | undefined,
          entityContainers: readonly number[],
          ports: ReadonlyMap<number, SnapshotPorts>,
        ): void {
          for (let row = 0; row < count; row++) {
            const entity = cols.entityIndex[row]!;
            const localU = cols.u[row]!;
            const localV = cols.v[row]!;
            // The lower corner owns the row, even when its footprint crosses a cell edge.
            check(
              localU >= 0 && localU < CHUNK_SIZE && localV >= 0 && localV < CHUNK_SIZE,
              'Invalid routing object cell',
            );
            const worldU = ou + localU;
            const worldV = ov + localV;
            check(
              worldU - ou === localU && worldV - ov === localV,
              'Routing origin loses local precision',
            );
            visit(
              entities?.[entity]?.id,
              containerIds[entityContainers[entity]!]!,
              worldU,
              worldV,
              cols.spanU[row]!,
              cols.spanV[row]!,
              cols.baseZ[row]!,
              entities && ports.size ? ports.get(entity)?.byName : undefined,
            );
          }
        }
        for (let i = 0; i < chunkCount; i++) {
          const origin = chunkOrigins[i]!;
          const ou = origin[0]!;
          const ov = origin[1]!;
          const nodeCols = chunkNodes[i]!;
          if (nodeCols !== null) {
            visitKind(
              nodeCols,
              chunkNodeCounts[i]!,
              ou,
              ov,
              routeSource?.nodes,
              nodeContainerSlots,
              nodePorts,
            );
          }
          const landmarkCols = chunkLandmarks[i]!;
          if (landmarkCols !== null) {
            visitKind(
              landmarkCols,
              chunkLandmarkCounts[i]!,
              ou,
              ov,
              routeSource?.landmarks,
              landmarkContainerSlots,
              landmarkPorts,
            );
          }
        }
      },
    };
    if (buildRouting) {
      routing = { origin: gridOrigin, edges: routingEdges!, ends: buildRouteEnds(topology, true) };
    } else {
      buildRouteEnds(topology, false);
    }
  }
  const rows: ObjectRowIndex | undefined = targets
    ? {
        slots: slots!,
        containerCount,
        nodeCount: totalNodes,
        entityChunks: targets.entityChunks,
        entityRows: targets.entityRows,
        chunkNodeCounts,
        chunkLandmarkCounts,
        chunkOriginBuffers,
        chunkNodeBuffers,
        chunkLandmarkBuffers,
      }
    : undefined;
  if (edits) {
    return { records: edits, sourceChunks: chunkList as unknown as Chunk[], targets: rows! };
  }
  const targetData: ValidatedTargetData | undefined = targets
    ? {
        ...rows!,
        primaryFragments,
        chunkOrigins,
        chunkNodes,
        chunkLandmarks,
        checkedBuffers,
        fragmentEntityCounts: targets.fragmentEntityCounts,
        fragmentMinChunk: targets.fragmentMinChunk,
        fragmentMaxChunk: targets.fragmentMaxChunk,
      }
    : undefined;
  if (targetsOnly) {
    return { ...targetData!, snapshot: captured! };
  }
  return {
    geometryRevision,
    chunkCount,
    fragmentCount: containerCount,
    nodeCount: totalNodes,
    landmarkCount: totalLandmarks,
    fragmentDepths: fragmentDepths!,
    fragmentBoxes: fragmentBoxes!,
    chunkBounds: allChunkBounds,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkOrigins,
    chunkNodes,
    chunkLandmarks,
    chunkOriginBuffers,
    chunkNodeBuffers,
    chunkLandmarkBuffers,
    checkedBuffers,
    ...(captured && {
      sourceChunks: chunkList as unknown as Chunk[],
      sourceTables: {
        containers: rawContainers,
        fragments: rawFragments,
        nodes: rawNodes,
        landmarks: rawLandmarks,
        chunks: rawChunks,
        corridorIds: rawCorridorIds,
      },
      captured,
    }),
    ...(targetData ? { targets: targetData } : {}),
    ...(routing ? { routing } : {}),
  };
}
