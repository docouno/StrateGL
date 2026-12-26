import {
  assertBuffersAttached,
  check,
  isBufferAttached,
  isBufferList,
  isPlainObject,
} from '../guards.js';
import type { ObjectColumns } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { PlacementGeometryEdit } from '../layout/placement-geometry.js';
import type { PyramidAddress } from '../layout/pyramid.js';
import { samePyramidVersion } from '../layout/pyramid-format.js';
import {
  sameBounds,
  type Bounds,
  type PackedFragment,
  type PackedLandmark,
  type PackedNode,
  type SceneSnapshot,
} from '../layout/snapshot.js';
import type { SummaryPeak, SummaryRegion } from '../layout/summary.js';
import { assertPyramidAttached, type PyramidView } from '../runtime/pyramid-view.js';
import { validateSceneSnapshot, type ValidatedTargetData } from '../layout/validate-snapshot.js';
import type { WorldPoint } from '../viewport/geometry.js';
import type {
  BaseController,
  HighlightRole,
  HighlightTarget,
  InteractionTarget,
} from './controller.js';
import type { PickResult } from './pick.js';

/** Changes identity with the presented targets, addresses or accessible parents. */
export interface TargetView {
  /** Resident slots, each listed once, in no particular order. */
  readonly slots: ArrayLike<number>;
  readonly unsupported: boolean;
  visible(id: string): boolean;
  /** Presented container slot, or -1 at the root. */
  parent(slot: number): number;
  /** Address of the displayed pyramid row, keyed by its dense object rank. */
  address?(rank: number): PyramidAddress | undefined;
}

export type TargetCatalog = Pick<
  SceneSnapshot,
  'origin' | 'geometryRevision' | 'containers' | 'fragments' | 'nodes' | 'landmarks' | 'chunks'
>;

export type TargetSnapshot = TargetCatalog | PyramidView;

export interface OverviewTargetSource {
  readonly root?: SummaryRegion;
  readonly peak?: PackedNode | PackedLandmark | null;
}

export function isResident(catalog: TargetSnapshot): catalog is SceneSnapshot {
  return 'schemaVersion' in catalog;
}

interface TargetSlots extends Pick<
  ValidatedTargetData,
  'slots' | 'containerCount' | 'nodeCount' | 'primaryFragments' | 'entityRows' | 'entityChunks'
> {
  /** Undefined exposes the entire snapshot. Null waits for the first frame. */
  view: TargetView | null | undefined;
}

export interface SnapshotTargets extends TargetSlots, ValidatedTargetData {
  readonly storage: 'snapshot';
  readonly snapshot: TargetCatalog;
  /** Original identity exposed by the standalone controller. */
  readonly source?: SceneSnapshot;
  /** Present only in a compact catalog without addressable detail. */
  readonly peak?: SummaryPeak;
  /** Advanced only when the replacement geometry reaches the display. */
  placementRevision?: number;
  movedRanks?: readonly number[];
  /** Position in the displayed frame while the working rows are already current. */
  previousPlacement?: ReadonlyMap<number, Bounds> | undefined;
}

interface PyramidTargets extends TargetSlots {
  readonly storage: 'pyramid';
  readonly snapshot: PyramidView;
  readonly peak?: undefined;
}

export type TargetIndex = SnapshotTargets | PyramidTargets;

export function idAtSlot(snapshot: TargetSnapshot, slot: number): string {
  const rank = slot - snapshot.containers.length;
  const nodeCount = snapshot.nodes.length;
  return rank < 0
    ? snapshot.containers[slot]!.id
    : rank < nodeCount
      ? snapshot.nodes[rank]!.id
      : snapshot.landmarks[rank - nodeCount]!.id;
}

export function logicalParentId(index: TargetIndex, slot: number): string | null {
  const { snapshot, nodeCount } = index;
  const rank = slot - index.containerCount;
  // A promoted object's logical owner can be outside the loaded cut. Start
  // fallback at the closest available primary and keep the original ID for return.
  if (rank >= 0 && index.storage === 'pyramid') {
    const { model } = index.snapshot;
    return model.regions[model.regionByRank[rank]!]!.id;
  }
  return rank < 0
    ? snapshot.containers[slot]!.parentId
    : rank < nodeCount
      ? snapshot.nodes[rank]!.containerId
      : snapshot.landmarks[rank - nodeCount]!.containerId;
}

/** Resolve each frame from the original logical address, including a partial return. */
export function resolveVisibleFocus(
  index: TargetIndex,
  view: TargetView | undefined,
  id: string | null,
  ancestors?: readonly string[],
): string | null {
  let steps = 0;
  while (id !== null && view && !view.visible(id)) {
    check(++steps <= index.containerCount + 1, 'Cyclic container parent chain');
    if (index.storage === 'snapshot' && index.peak?.id === id) {
      id = idAtSlot(index.snapshot, 0);
    } else {
      const slot = index.slots.get(id);
      if (slot === undefined) {
        // A cold return may have restored only a prefix of the physical path.
        if (ancestors) {
          for (const ancestor of ancestors) {
            if (view.visible(ancestor)) {
              return ancestor;
            }
          }
        }
        return null;
      }
      id = logicalParentId(index, slot);
    }
  }
  return id;
}

export function isPresented(view: TargetIndex['view'], id: string): boolean {
  return view === undefined || (view !== null && view.visible(id));
}

// The controller survives instrumentation of its methods. A delegating
// wrapper can share its checked index by forwarding the lookup itself.
const controllerIndices = /* @__PURE__ */ new WeakMap<
  BaseController | BaseController['getTarget'],
  () => TargetIndex
>();

export function registerControllerIndex(
  controller: BaseController,
  readIndex: () => TargetIndex,
): void {
  controllerIndices.set(controller, readIndex);
  controllerIndices.set(controller.getTarget, readIndex);
}

export function getControllerTargetIndex(controller: BaseController): TargetIndex | null {
  const readIndex =
    controllerIndices.get(controller) ?? controllerIndices.get(controller.getTarget);
  return readIndex?.() ?? null;
}

interface OrderedHighlights {
  readonly targets: readonly HighlightTarget[];
  readonly selectionChunkCounts: Map<number, number>;
}

export type HighlightState = OrderedHighlights | PlacementHighlights;

export interface HighlightPatch {
  readonly targets: readonly HighlightTarget[] | null;
  readonly changes: readonly (HighlightTarget | string)[];
  readonly chunkKey: number;
  readonly chunkDelta: number;
}

export interface SelectionDelta {
  readonly id: string;
  readonly added: boolean;
}

const EMPTY_HIGHLIGHTS: readonly HighlightTarget[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_CHUNK_COUNTS: Map<number, number> = /* @__PURE__ */ new Map();

// Bitmask order: 1 = selected, 2 = hovered, 4 = focused.
const ROLES_BY_MASK: readonly (readonly HighlightRole[])[] = /* @__PURE__ */ (() =>
  Object.freeze([
    Object.freeze([] as const),
    Object.freeze(['selected'] as const),
    Object.freeze(['hovered'] as const),
    Object.freeze(['selected', 'hovered'] as const),
    Object.freeze(['focused'] as const),
    Object.freeze(['selected', 'focused'] as const),
    Object.freeze(['hovered', 'focused'] as const),
    Object.freeze(['selected', 'hovered', 'focused'] as const),
  ]))();

export function buildTargetIndex(
  snapshot: SceneSnapshot,
  validated?: ValidatedTargetData,
): SnapshotTargets {
  return {
    storage: 'snapshot',
    source: snapshot,
    view: undefined,
    ...(validated
      ? { snapshot, ...validated }
      : validateSceneSnapshot(snapshot, { targetsOnly: 'interaction' })),
    ...(validated?.base && { placementRevision: 0 }),
  };
}

/** Only an engine-owned delivery stays private from validation to installation. */
export function buildGraphTargets(
  snapshot: SceneSnapshot,
  targets: ValidatedTargetData | undefined,
): SnapshotTargets {
  check(targets !== undefined, 'Missing validated graph targets');
  return { storage: 'snapshot', snapshot, view: null, ...targets };
}

const EMPTY_ROWS = /* @__PURE__ */ new Uint32Array();

/** Only the published primary and peak have slots. The physical rank and
 * owning primary on the peak are independent of this compact display order. */
export function buildOverviewTargets(delivery?: OverviewTargetSource): SnapshotTargets {
  const root = delivery?.root;
  const peak = root?.peak;
  const object = delivery?.peak;
  const slots = new Map<string, number>();
  if (root) {
    slots.set(root.id, 0);
  }
  if (peak) {
    slots.set(peak.id, 1);
  }
  const nodes = object && !('kind' in object) ? [object] : [];
  return {
    storage: 'snapshot',
    snapshot: {
      origin: root ? { u: root.fragment.u, v: root.fragment.v } : { u: 0, v: 0 },
      geometryRevision: 0,
      containers: root ? [{ id: root.id, parentId: null }] : [],
      fragments: root ? [root.fragment] : [],
      nodes,
      landmarks: object && 'kind' in object ? [object] : [],
      chunks: [],
    },
    view: null,
    ...(peak && { peak }),
    slots,
    containerCount: root ? 1 : 0,
    nodeCount: nodes.length,
    primaryFragments: root ? Uint32Array.of(0) : EMPTY_ROWS,
    entityChunks: EMPTY_ROWS,
    entityRows: EMPTY_ROWS,
    chunkNodeCounts: EMPTY_ROWS,
    chunkLandmarkCounts: EMPTY_ROWS,
    chunkOrigins: [],
    chunkNodes: [],
    chunkLandmarks: [],
    checkedBuffers: [],
    chunkOriginBuffers: [],
    chunkNodeBuffers: [],
    chunkLandmarkBuffers: [],
    fragmentEntityCounts: EMPTY_ROWS,
    fragmentMinChunk: EMPTY_ROWS,
    fragmentMaxChunk: EMPTY_ROWS,
  };
}

/** Compact ordinals only. The source order of a peak can be arbitrarily large. */
export function buildPyramidTargetIndex(snapshot: PyramidView): PyramidTargets {
  assertPyramidAttached(snapshot);
  const slots = new Map<string, number>();
  const containerCount = snapshot.containers.length;
  const primaryFragments = new Uint32Array(containerCount);
  snapshot.containers.forEach(({ id }, slot) => {
    slots.set(id, slot);
    primaryFragments[slot] = slot;
  });
  const entityChunks = new Uint32Array(snapshot.objects.length);
  snapshot.objects.forEach(({ id }, rank) => {
    slots.set(id, containerCount + rank);
    entityChunks[rank] = rank;
  });
  return {
    storage: 'pyramid',
    snapshot,
    view: null,
    slots,
    containerCount,
    nodeCount: snapshot.nodes.length,
    primaryFragments,
    entityChunks,
    entityRows: new Uint32Array(snapshot.objects.length),
  };
}

function isContainerSlot(index: TargetIndex, slot: number): boolean {
  return slot < index.containerCount;
}

function isNodeSlot(index: TargetIndex, slot: number): boolean {
  return slot >= index.containerCount && slot < index.containerCount + index.nodeCount;
}

function entityTable(index: TargetIndex, slot: number): RowAddress['kind'] {
  return slot < index.containerCount + index.nodeCount ? 'nodes' : 'landmarks';
}

export function findSingleSelectionDelta(
  prev: readonly string[],
  next: readonly string[],
): SelectionDelta | undefined {
  const diff = next.length - prev.length;
  if (diff !== 1 && diff !== -1) {
    return undefined;
  }
  const longer = diff === 1 ? next : prev;
  const shorter = diff === 1 ? prev : next;
  let i = 0;
  while (i < shorter.length && shorter[i] === longer[i]) {
    i++;
  }
  const id = longer[i]!;
  for (let j = i; j < shorter.length; j++) {
    if (shorter[j] !== longer[j + 1]) {
      return undefined;
    }
  }
  return { id, added: diff === 1 };
}

function chunkTableKey(chunk: number, isLandmark: boolean): number {
  return chunk * 2 + (isLandmark ? 1 : 0);
}

function assertTableAttached(
  index: ValidatedTargetData | PyramidTargets,
  ci: number,
  isLandmark: boolean,
): void {
  if (!('chunkNodeBuffers' in index)) {
    assertPyramidAttached(index.snapshot);
    return;
  }
  const tableBuf = (isLandmark ? index.chunkLandmarkBuffers : index.chunkNodeBuffers)[ci]!;
  check(
    isBufferAttached(index.chunkOriginBuffers[ci]!) && isBufferAttached(tableBuf),
    'Interaction snapshot has detached geometry',
  );
}

export function assertSlotAttached(index: TargetIndex, slot: number): void {
  if (index.peak) {
    return;
  }
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    return;
  }
  assertObjectAttached(index, slot);
}

export function assertObjectAttached(index: ValidatedTargetData, slot: number): void {
  assertTableAttached(
    index,
    index.entityChunks[slot - index.containerCount]!,
    slot >= index.containerCount + index.nodeCount,
  );
}

export function assertChunkAttached(index: TargetIndex, ci: number): void {
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    return;
  }
  const nodeBuf = index.chunkNodeBuffers[ci]!;
  const landmarkBuf = index.chunkLandmarkBuffers[ci]!;
  check(
    isBufferAttached(index.chunkOriginBuffers[ci]!) &&
      isBufferAttached(nodeBuf) &&
      (landmarkBuf === nodeBuf || isBufferAttached(landmarkBuf)),
    'Interaction snapshot has detached geometry',
  );
}

export function assertAttached(index: TargetIndex): void {
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    return;
  }
  for (let ci = 0; ci < index.chunkOriginBuffers.length; ci++) {
    assertChunkAttached(index, ci);
  }
  assertBuffersAttached(index.checkedBuffers, 'Interaction snapshot has detached geometry');
}

export function requireTarget(index: TargetIndex, id: string): void {
  const slot = index.slots.get(id);
  check(
    slot !== undefined && (index.storage !== 'pyramid' || hasPyramidSlot(index, slot)),
    'Unknown interaction target',
  );
  if (!isContainerSlot(index, slot)) {
    assertSlotAttached(index, slot);
  }
}

function containerBounds(f: PackedFragment): Bounds {
  const { u: minU, v: minV, spanU, spanV } = f;
  return Object.freeze({
    minU,
    minV,
    minZ: 0,
    maxU: minU + spanU,
    maxV: minV + spanV,
    maxHeightZ: 0,
  });
}

function landmarkKind(snapshot: TargetCatalog, columns: ObjectColumns, row: number): string {
  const entity = columns.entityIndex[row];
  check(entity !== undefined, 'Interaction snapshot has detached geometry');
  return snapshot.landmarks[entity]!.kind;
}

function entityBounds(origin: Float64Array, columns: ObjectColumns, row: number): Bounds {
  const ou = origin[0];
  const ov = origin[1];
  const u = columns.u[row];
  const v = columns.v[row];
  const baseZ = columns.baseZ[row];
  const spanU = columns.spanU[row];
  const spanV = columns.spanV[row];
  const heightEnvelope = columns.heightEnvelope[row];
  check(
    ou !== undefined &&
      ov !== undefined &&
      u !== undefined &&
      v !== undefined &&
      baseZ !== undefined &&
      spanU !== undefined &&
      spanV !== undefined &&
      heightEnvelope !== undefined,
    'Interaction snapshot has detached geometry',
  );
  return Object.freeze({
    minU: ou + u,
    minV: ov + v,
    minZ: baseZ,
    maxU: ou + (u + spanU),
    maxV: ov + (v + spanV),
    maxHeightZ: baseZ + heightEnvelope,
  });
}

function peakBounds(peak: SummaryPeak): Bounds {
  return Object.freeze({
    minU: peak.u,
    minV: peak.v,
    minZ: 0,
    maxU: peak.u + peak.spanU,
    maxV: peak.v + peak.spanV,
    maxHeightZ: peak.heightEnvelope,
  });
}

function peakTarget(peak: SummaryPeak, geometryRevision: number): InteractionTarget {
  const { id, fragmentId, fragmentIndex, containerId, landmarkKind: kind } = peak;
  const object = {
    storage: 'snapshot' as const,
    geometryRevision,
    id,
    fragmentId,
    fragmentIndex,
    containerId,
    bounds: peakBounds(peak),
    address: null,
  };
  return kind === undefined
    ? Object.freeze({ kind: 'node' as const, ...object })
    : Object.freeze({ kind: 'landmark' as const, ...object, landmarkKind: kind });
}

function primaryCarrier(snapshot: PyramidView, fragment: number): number {
  const { model } = snapshot;
  return model.regions[model.regionByFragment[fragment]!]!.carrierId!;
}

// Eviction takes effect synchronously, before the next projection replaces
// the committed slot table. A promoted row may still have another carrier.
function hasPyramidSlot(index: PyramidTargets, slot: number): boolean {
  const { snapshot } = index;
  return isContainerSlot(index, slot)
    ? snapshot.parts.has(primaryCarrier(snapshot, index.primaryFragments[slot]!))
    : snapshot.addressAt(slot - index.containerCount) !== undefined;
}

function pyramidAddress(snapshot: PyramidView, rank: number, view: TargetIndex['view']) {
  return view?.address?.(rank) ?? snapshot.addressAt(rank);
}

function pyramidTarget(index: PyramidTargets, slot: number, id: string, view: TargetIndex['view']) {
  const { snapshot } = index;
  const { version } = snapshot.part.ref;
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    return {
      storage: 'pyramid' as const,
      version,
      partId: primaryCarrier(snapshot, fi),
      kind: 'container' as const,
      id,
      parentId: snapshot.containers[slot]!.parentId,
      fragmentIds: Object.freeze([snapshot.fragments[fi]!.fragmentId]),
      bounds: containerBounds(snapshot.fragments[fi]!),
    };
  }
  const rank = slot - index.containerCount;
  const address = pyramidAddress(snapshot, rank, view)!;
  const { containerId, fragmentId, landmarkKind, u, v, spanU, spanV, heightEnvelope } =
    snapshot.objects[rank]!;
  return {
    storage: 'pyramid' as const,
    version,
    partId: address.partId,
    id,
    ...(landmarkKind === undefined
      ? { kind: 'node' as const }
      : { kind: 'landmark' as const, landmarkKind }),
    containerId,
    fragmentId,
    address,
    bounds: Object.freeze({
      minU: u,
      minV: v,
      minZ: 0,
      maxU: u + spanU,
      maxV: v + spanV,
      maxHeightZ: heightEnvelope,
    }),
  };
}

export function targetFor(
  index: TargetIndex,
  id: string | null,
  view: TargetIndex['view'] = index.view,
): InteractionTarget | null {
  if (id === null) {
    return null;
  }
  const slot = index.slots.get(id);
  if (slot === undefined) {
    return null;
  }
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    return hasPyramidSlot(index, slot) ? Object.freeze(pyramidTarget(index, slot, id, view)) : null;
  }
  const { snapshot } = index;
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    const container = snapshot.containers[slot]!;
    const fragment = snapshot.fragments[fi]!;
    return Object.freeze({
      storage: 'snapshot',
      geometryRevision: snapshot.geometryRevision,
      kind: 'container',
      id,
      parentId: container.parentId,
      fragmentIds: Object.freeze([fragment.fragmentId]),
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(fragment),
    });
  }

  if (index.peak) {
    return peakTarget(index.peak, snapshot.geometryRevision);
  }
  assertSlotAttached(index, slot);
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const origin = index.chunkOrigins[ci]!;
  const columns = (kind === 'nodes' ? index.chunkNodes : index.chunkLandmarks)[ci]!;
  const fragmentIndex = columns.fragmentIndex[row]!;
  const fragment = snapshot.fragments[fragmentIndex]!;
  const containerId = fragment.logicalContainerId;
  const fragmentId = fragment.fragmentId;
  const address = Object.freeze({ chunk: ci, kind, row });
  const bounds = entityBounds(origin, columns, row);
  if (kind === 'landmarks') {
    return Object.freeze({
      storage: 'snapshot',
      geometryRevision: snapshot.geometryRevision,
      kind: 'landmark',
      id,
      landmarkKind: landmarkKind(snapshot, columns, row),
      containerId,
      fragmentId,
      fragmentIndex,
      address,
      bounds,
    });
  }
  return Object.freeze({
    storage: 'snapshot',
    geometryRevision: snapshot.geometryRevision,
    kind: 'node',
    id,
    containerId,
    fragmentId,
    fragmentIndex,
    address,
    bounds,
  });
}

/** A host dereferences rows in its own snapshot. Geometry and hit validation
 * keep using the current working row until this last step. */
export function sourceAddress<T extends InteractionTarget | PickResult | null>(
  index: TargetIndex,
  result: T,
): T {
  if (
    index.storage !== 'snapshot' ||
    !index.base ||
    !result ||
    result.storage !== 'snapshot' ||
    !('address' in result) ||
    !result.address
  ) {
    return result;
  }
  const rank = index.slots.get(result.id)! - index.containerCount;
  const chunk = index.base.entityChunks[rank]!;
  const row = index.base.entityRows[rank]!;
  if (result.address.chunk === chunk && result.address.row === row) {
    return result;
  }
  const address = Object.freeze({ chunk, row, kind: result.address.kind });
  const mapped = { ...result, address };
  Object.freeze(mapped);
  return mapped;
}

export function validateHit(
  index: TargetIndex,
  hit: unknown,
  backgroundPointOut?: WorldPoint,
): string | null {
  check(isPlainObject(hit), 'Invalid pick result');
  const { worldPoint } = hit;
  check(isPlainObject(worldPoint), 'Invalid pick result');
  check(hit.storage === index.storage, 'Pick result belongs to another storage');
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    const { partId, version } = index.snapshot.part.ref;
    check(
      typeof hit.partId === 'number' &&
        index.snapshot.parts.has(hit.partId) &&
        (hit.kind !== 'background' || hit.partId === partId) &&
        samePyramidVersion(hit.version, version),
      'Pick result belongs to another pyramid part',
    );
  } else {
    check(
      hit.geometryRevision === index.snapshot.geometryRevision,
      'Pick result belongs to another geometry revision',
    );
  }
  const u = worldPoint.u;
  const v = worldPoint.v;
  const z = worldPoint.z;
  check(
    Number.isFinite(u) &&
      Number.isFinite(v) &&
      typeof z === 'number' &&
      Number.isFinite(z) &&
      z >= 0,
    'Invalid pick world point',
  );
  const { kind } = hit;
  if (kind === 'background') {
    if (backgroundPointOut !== undefined) {
      backgroundPointOut.u = u as number;
      backgroundPointOut.v = v as number;
      backgroundPointOut.z = z;
    }
    return null;
  }
  const { id } = hit;
  check(typeof id === 'string', 'Invalid pick target ID');
  const slot = index.slots.get(id);
  check(slot !== undefined, 'Unknown pick target');
  if (kind === 'container' && index.storage === 'pyramid') {
    check(
      isContainerSlot(index, slot) &&
        hit.partId === primaryCarrier(index.snapshot, index.primaryFragments[slot]!) &&
        hit.fragmentId === index.snapshot.fragments[index.primaryFragments[slot]!]!.fragmentId,
      'Pick result does not match the scene container',
    );
    return id;
  }
  if (kind === 'container' && index.storage === 'snapshot') {
    const { snapshot } = index;
    const fi = hit.fragmentIndex;
    check(typeof fi === 'number' && Number.isInteger(fi) && fi >= 0, 'Invalid pick fragment index');
    const { fragments } = snapshot;
    check(fi < fragments.length, 'Invalid pick fragment index');
    const fragment = fragments[fi];
    check(
      isContainerSlot(index, slot) &&
        fragment !== undefined &&
        fragment.logicalContainerId === id &&
        fragment.fragmentId === hit.fragmentId,
      'Pick result does not match the scene container',
    );
    return id;
  }
  const nodeMatch = kind === 'node' && isNodeSlot(index, slot);
  const landmarkMatch =
    kind === 'landmark' && !isContainerSlot(index, slot) && !isNodeSlot(index, slot);
  const { address, face } = hit;
  check(
    (nodeMatch || landmarkMatch) &&
      (face === undefined || face === 'top' || face === 'uMax' || face === 'vMax'),
    'Invalid pick entity, address, or face',
  );
  if (index.storage === 'snapshot' && index.peak) {
    const { fragmentIndex, fragmentId, containerId, landmarkKind: kindName } = index.peak;
    check(
      address === null &&
        hit.fragmentIndex === fragmentIndex &&
        hit.fragmentId === fragmentId &&
        hit.containerId === containerId &&
        (kind === 'node' || hit.landmarkKind === kindName),
      'Pick result does not match the promoted object',
    );
    return id;
  }
  check(isPlainObject(address), 'Invalid pick entity, address, or face');
  const entityOffset = slot - index.containerCount;
  if (index.storage === 'pyramid') {
    const object = index.snapshot.objects[entityOffset]!;
    const expected = pyramidAddress(index.snapshot, entityOffset, index.view);
    check(
      expected !== undefined &&
        hit.partId === expected.partId &&
        address.partId === expected.partId &&
        samePyramidVersion(address.version, expected.version) &&
        address.source === expected.source &&
        address.row === expected.row &&
        hit.fragmentId === object.fragmentId &&
        hit.containerId === object.containerId &&
        (kind === 'node' || hit.landmarkKind === object.landmarkKind),
      'Pick result does not match the pyramid object',
    );
    return id;
  }
  const { snapshot } = index;
  const addressChunk = address.chunk;
  const addressKind = address.kind;
  const addressRow = address.row;
  const hitFragmentIndex = hit.fragmentIndex;
  const hitFragmentId = hit.fragmentId;
  const hitContainerId = hit.containerId;
  const hitLandmarkKind = kind === 'landmark' ? hit.landmarkKind : undefined;
  assertSlotAttached(index, slot);
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const table = entityTable(index, slot);
  const columns = (table === 'nodes' ? index.chunkNodes : index.chunkLandmarks)[ci]!;
  const fragmentIndex = columns.fragmentIndex[row];
  check(fragmentIndex !== undefined, 'Interaction snapshot has detached geometry');
  const fragment = snapshot.fragments[fragmentIndex]!;
  const landmarkIndex = kind === 'landmark' ? columns.entityIndex[row] : undefined;
  check(
    kind === 'node' || landmarkIndex !== undefined,
    'Interaction snapshot has detached geometry',
  );
  check(
    addressChunk === ci &&
      addressKind === table &&
      addressRow === row &&
      hitFragmentIndex === fragmentIndex &&
      hitFragmentId === fragment.fragmentId &&
      hitContainerId === fragment.logicalContainerId &&
      (kind === 'node' || hitLandmarkKind === snapshot.landmarks[landmarkIndex!]!.kind),
    'Pick result does not match the scene entity',
  );
  return id;
}

function highlightFor(
  index: TargetIndex,
  id: string,
  slot: number,
  mask: number,
  checkAttached = true,
  view: TargetIndex['view'] = index.view,
): HighlightTarget {
  const roles = ROLES_BY_MASK[mask]!;
  if (index.storage === 'pyramid') {
    const { snapshot } = index;
    const { version } = snapshot.part.ref;
    if (isContainerSlot(index, slot)) {
      const fi = index.primaryFragments[slot]!;
      return Object.freeze({
        storage: 'pyramid',
        version,
        partId: primaryCarrier(snapshot, fi),
        kind: 'container',
        id,
        roles,
        fragmentIds: Object.freeze([snapshot.fragments[fi]!.fragmentId]),
        bounds: containerBounds(snapshot.fragments[fi]!),
      });
    }
    const rank = slot - index.containerCount;
    const { fragmentId, landmarkKind, u, v, spanU, spanV, heightEnvelope } =
      snapshot.objects[rank]!;
    const bounds = Object.freeze({
      minU: u,
      minV: v,
      minZ: 0,
      maxU: u + spanU,
      maxV: v + spanV,
      maxHeightZ: heightEnvelope,
    });
    const address = pyramidAddress(snapshot, rank, view)!;
    const { partId } = address;
    if (landmarkKind === undefined) {
      return Object.freeze({
        storage: 'pyramid',
        version,
        partId,
        kind: 'node',
        id,
        roles,
        fragmentId,
        address,
        bounds,
      });
    }
    return Object.freeze({
      storage: 'pyramid',
      version,
      partId,
      kind: 'landmark',
      id,
      landmarkKind,
      roles,
      fragmentId,
      address,
      bounds,
    });
  }
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    return Object.freeze({
      storage: 'snapshot',
      kind: 'container',
      id,
      roles,
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(index.snapshot.fragments[fi]!),
    });
  }
  if (index.peak) {
    const { fragmentIndex, landmarkKind: kind } = index.peak;
    const bounds = peakBounds(index.peak);
    return kind === undefined
      ? Object.freeze({
          storage: 'snapshot',
          kind: 'node',
          id,
          roles,
          fragmentIndex,
          address: null,
          bounds,
        })
      : Object.freeze({
          storage: 'snapshot',
          kind: 'landmark',
          id,
          landmarkKind: kind,
          roles,
          fragmentIndex,
          address: null,
          bounds,
        });
  }
  if (checkAttached) {
    assertSlotAttached(index, slot);
  }
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const origin = index.chunkOrigins[ci]!;
  const columns = (kind === 'nodes' ? index.chunkNodes : index.chunkLandmarks)[ci]!;
  const bounds = entityBounds(origin, columns, row);
  const address = Object.freeze({ chunk: ci, kind, row });
  const fragmentIndex = columns.fragmentIndex[row]!;
  if (kind === 'nodes') {
    return Object.freeze({
      storage: 'snapshot',
      kind: 'node',
      id,
      roles,
      fragmentIndex,
      address,
      bounds,
    });
  }
  return Object.freeze({
    storage: 'snapshot',
    kind: 'landmark',
    id,
    landmarkKind: landmarkKind(index.snapshot, columns, row),
    roles,
    fragmentIndex,
    address,
    bounds,
  });
}

export type InteractionMove = Pick<PlacementGeometryEdit, 'moved' | 'chunks' | 'addresses'>;

function countBuffer(counts: Map<ArrayBuffer, number>, buffer: ArrayBuffer, delta: number): void {
  const next = (counts.get(buffer) ?? 0) + delta;
  if (next === 0) {
    counts.delete(buffer);
  } else {
    counts.set(buffer, next);
  }
}

/** Mounted edits need the active descriptors by ID. Full overlay sync reads
 * the map directly; the ordered snapshot is only materialized for getHighlights(). */
export class PlacementHighlights {
  private readonly byId = new Map<string, HighlightTarget>();
  private readonly references = new Map<ArrayBuffer, number>();
  private ordered: readonly HighlightTarget[] | undefined;

  constructor(
    private readonly index: SnapshotTargets,
    targets: readonly HighlightTarget[],
  ) {
    for (const target of targets) {
      this.byId.set(target.id, target);
      if (
        target.storage === 'snapshot' &&
        target.kind !== 'container' &&
        target.address &&
        target.roles.includes('selected')
      ) {
        this.count(this.references, target.address.chunk, target.kind === 'landmark', 1);
      }
    }
    this.validate();
  }

  equals(other: PlacementHighlights): boolean {
    if (this.byId.size !== other.byId.size) {
      return false;
    }
    for (const [id, left] of this.byId) {
      const right = other.byId.get(id);
      if (!right || !sameHighlightTarget(left, right)) {
        return false;
      }
    }
    return true;
  }

  equalsTargets(other: readonly HighlightTarget[]): boolean {
    if (this.byId.size !== other.length) {
      return false;
    }
    for (const right of other) {
      const left = this.byId.get(right.id);
      if (!left || !sameHighlightTarget(left, right)) {
        return false;
      }
    }
    return true;
  }

  get map(): ReadonlyMap<string, HighlightTarget> {
    return this.byId;
  }

  get targets(): readonly HighlightTarget[] {
    if (!this.ordered) {
      const values = [...this.byId.values()];
      sortHighlights(this.index, values);
      this.ordered = Object.freeze(values);
    }
    return this.ordered;
  }

  // Only the borrowed buffers can be detached by the host. A moved chunk
  // keeps its origin but owns a new private table even for unshifted rows.
  private count(
    counts: Map<ArrayBuffer, number>,
    chunk: number,
    landmark: boolean,
    delta: number,
    replaced = false,
  ): void {
    const { index } = this;
    const base = index.base!;
    const origin = index.chunkOriginBuffers[chunk]!;
    if (origin === base.chunkOriginBuffers[chunk]) {
      countBuffer(counts, origin, delta);
    }
    if (replaced) {
      return;
    }
    const key = landmark ? 'chunkLandmarkBuffers' : 'chunkNodeBuffers';
    const buffers = index[key][chunk]!;
    if (buffers !== base[key][chunk]) {
      return;
    }
    if (isBufferList(buffers)) {
      for (const buffer of buffers) {
        countBuffer(counts, buffer, delta);
      }
    } else {
      countBuffer(counts, buffers, delta);
    }
  }

  validate(key = -1, delta = 0): void {
    // Removing the final reference is legal even if the buffer is detached.
    const dropped = delta < 0 ? new Map<ArrayBuffer, number>() : undefined;
    if (dropped) {
      this.count(dropped, Math.trunc(key / 2), key % 2 === 1, 1);
    }
    for (const [buffer, count] of this.references) {
      if (count > (dropped?.get(buffer) ?? 0)) {
        check(isBufferAttached(buffer), 'Interaction snapshot has detached geometry');
      }
    }
    if (delta > 0) {
      assertTableAttached(this.index, Math.trunc(key / 2), key % 2 === 1);
    }
  }

  apply({ changes, chunkKey, chunkDelta }: HighlightPatch): void {
    if (chunkDelta) {
      this.count(this.references, Math.trunc(chunkKey / 2), chunkKey % 2 === 1, chunkDelta);
    }
    for (const change of changes) {
      if (typeof change === 'string') {
        this.byId.delete(change);
      } else {
        this.byId.set(change.id, change);
      }
    }
    this.ordered = undefined;
  }

  restore(changes: readonly (HighlightTarget | string)[]): (HighlightTarget | string)[] {
    const ids = new Set<string>();
    for (const change of changes) {
      ids.add(typeof change === 'string' ? change : change.id);
    }
    return Array.from(ids, (id) => this.byId.get(id) ?? id);
  }

  prepareMove(edit: InteractionMove): {
    readonly bounds: ReadonlyMap<string, Bounds>;
    readonly changes: readonly HighlightTarget[];
    commit(): void;
  } {
    this.validate();
    const { index } = this;
    const previousPlacement = new Map<number, Bounds>();
    const bounds = new Map<string, Bounds>();
    for (const rank of edit.moved.keys()) {
      const id = index.snapshot.nodes[rank]!.id;
      previousPlacement.set(rank, this.byId.get(id)?.bounds ?? targetFor(index, id)!.bounds);
      const destination = edit.addresses.get(rank)!;
      const next = edit.chunks.get(destination.chunk)!;
      bounds.set(id, entityBounds(next.origin, next.nodes, destination.row));
    }
    const deltas = new Map<ArrayBuffer, number>();
    const changes: HighlightTarget[] = [];
    for (const [rank, address] of edit.addresses) {
      if (rank >= index.nodeCount) {
        continue;
      }
      const target = this.byId.get(index.snapshot.nodes[rank]!.id);
      if (target?.storage !== 'snapshot' || target.kind !== 'node' || !target.address) {
        continue;
      }
      const previous = target.address;
      if (target.roles.includes('selected')) {
        this.count(deltas, previous.chunk, false, -1);
        this.count(deltas, address.chunk, false, 1, true);
      }
      if (
        !edit.moved.has(rank) &&
        previous.chunk === address.chunk &&
        previous.row === address.row
      ) {
        continue;
      }
      changes.push(
        Object.freeze({
          ...target,
          address: Object.freeze({ ...address }),
          bounds: bounds.get(target.id) ?? target.bounds,
        }),
      );
    }
    return {
      bounds,
      changes,
      commit: () => {
        index.previousPlacement = previousPlacement;
        for (const [buffer, delta] of deltas) {
          countBuffer(this.references, buffer, delta);
        }
        for (const change of changes) {
          this.byId.set(change.id, change);
        }
        if (changes.length) {
          this.ordered = undefined;
        }
      },
    };
  }
}

export function buildHighlights(
  index: TargetIndex,
  selection: readonly string[],
  hoveredId: string | null,
  focusedId: string | null,
  view: TargetIndex['view'] = index.view,
): HighlightState {
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
  }
  const result: HighlightTarget[] = [];
  const selectionChunkCounts = new Map<number, number>();
  let sawHover = false;
  let sawFocus = false;

  for (let i = 0; i < selection.length; i++) {
    const id = selection[i]!;
    const slot = index.slots.get(id);
    if (slot === undefined) {
      continue;
    }
    let mask = 1;
    if (id === hoveredId) {
      mask |= 2;
      sawHover = true;
    }
    if (id === focusedId) {
      mask |= 4;
      sawFocus = true;
    }
    if (index.storage === 'pyramid' || isContainerSlot(index, slot) || index.peak || index.base) {
      result.push(highlightFor(index, id, slot, mask, false, view));
      continue;
    }
    const entityOffset = slot - index.containerCount;
    const key = chunkTableKey(
      index.entityChunks[entityOffset]!,
      slot >= index.containerCount + index.nodeCount,
    );
    const prevCount = selectionChunkCounts.get(key) ?? 0;
    result.push(highlightFor(index, id, slot, mask, prevCount === 0));
    selectionChunkCounts.set(key, prevCount + 1);
  }
  if (hoveredId !== null && !sawHover) {
    const slot = index.slots.get(hoveredId);
    if (slot !== undefined) {
      const sameFocus = focusedId === hoveredId;
      if (sameFocus) {
        sawFocus = true;
      }
      result.push(highlightFor(index, hoveredId, slot, sameFocus ? 6 : 2, true, view));
    }
  }
  if (focusedId !== null && !sawFocus) {
    const slot = index.slots.get(focusedId);
    if (slot !== undefined) {
      result.push(highlightFor(index, focusedId, slot, 4, true, view));
    }
  }
  if (index.storage === 'snapshot' && index.base) {
    return new PlacementHighlights(index, result);
  }
  if (result.length === 0) {
    return { targets: EMPTY_HIGHLIGHTS, selectionChunkCounts: EMPTY_CHUNK_COUNTS };
  }
  sortHighlights(index, result);
  return {
    targets: Object.freeze(result),
    selectionChunkCounts:
      selectionChunkCounts.size === 0 ? EMPTY_CHUNK_COUNTS : selectionChunkCounts,
  };
}

function sortHighlights(index: TargetIndex, targets: HighlightTarget[]): void {
  targets.sort((left, right) => compareSlotToHighlight(index, index.slots.get(left.id)!, right));
}

// Within one installation a row is immutable. A new cut can still replace
// its carrier or move its slot. Roles change separately at frame preparation.
export function restagePyramidHighlights(
  index: PyramidTargets,
  current: HighlightState,
  selected: ReadonlySet<string>,
  hover: string | null,
  focus: string | null,
): HighlightState {
  const { targets } = current;
  const expected =
    selected.size +
    Number(hover !== null && !selected.has(hover)) +
    Number(focus !== null && focus !== hover && !selected.has(focus));
  if (targets.length !== expected) {
    // A formerly absent ID may have just arrived.
    return buildHighlights(index, [...selected], hover, focus);
  }
  const { snapshot, containerCount } = index;
  assertPyramidAttached(snapshot);
  let changed: HighlightTarget[] | undefined;
  let last = -1;
  let reordered = false;
  for (let i = 0; i < targets.length; i++) {
    const item = targets[i]!;
    const slot = index.slots.get(item.id);
    if (slot === undefined) {
      changed ??= targets.slice(0, i);
      continue;
    }
    const rank = slot - containerCount;
    const order = rank < 0 ? snapshot.objects.length + slot : rank;
    reordered ||= order < last;
    last = order;
    if (
      item.storage === 'pyramid' &&
      item.version === snapshot.part.ref.version &&
      (item.kind === 'container'
        ? rank < 0 && item.partId === primaryCarrier(snapshot, slot)
        : rank >= 0 && sameRow(item.address, snapshot.addresses[rank]!))
    ) {
      changed?.push(item);
    } else {
      changed ??= targets.slice(0, i);
      changed.push(highlightFor(index, item.id, slot, ROLES_BY_MASK.indexOf(item.roles), false));
    }
  }
  if (reordered) {
    sortHighlights(index, (changed ??= [...targets]));
  }
  return changed
    ? { targets: Object.freeze(changed), selectionChunkCounts: EMPTY_CHUNK_COUNTS }
    : current;
}

function sameRow(a: PyramidAddress, b: PyramidAddress): boolean {
  return a === b || (a.partId === b.partId && a.source === b.source && a.row === b.row);
}

/**
 * Incrementally patches highlights when hover, focus, or at most one selected ID changes
 * on the same scene, reusing all unchanged frozen descriptors without O(K log K) sorting
 * or cloning the chunk-count map.
 */
export function patchHighlights(
  index: TargetIndex,
  current: HighlightState,
  selectedIds: ReadonlySet<string>,
  prevHover: string | null,
  nextHover: string | null,
  prevFocus: string | null,
  nextFocus: string | null,
  selectionDelta?: SelectionDelta,
  view: TargetIndex['view'] = index.view,
  staged = false,
): HighlightPatch | null {
  let chunkKey = -1;
  let chunkDelta = 0;
  // Only snapshots need attachment bookkeeping by independently transferable chunk.
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
  } else if (selectionDelta !== undefined) {
    const deltaSlot = index.slots.get(selectionDelta.id);
    if (!index.peak && deltaSlot !== undefined && !isContainerSlot(index, deltaSlot)) {
      chunkKey = chunkTableKey(
        index.entityChunks[deltaSlot - index.containerCount]!,
        deltaSlot >= index.containerCount + index.nodeCount,
      );
      chunkDelta = selectionDelta.added ? 1 : -1;
    }
  }

  const editable = current instanceof PlacementHighlights;
  if (editable) {
    current.validate(chunkKey, chunkDelta);
  } else if (current.selectionChunkCounts.size > 0) {
    const dropKey =
      chunkDelta === -1 && (current.selectionChunkCounts.get(chunkKey) ?? 0) <= 1 ? chunkKey : -1;
    for (const key of current.selectionChunkCounts.keys()) {
      if (key !== dropKey) {
        assertTableAttached(index, Math.trunc(key / 2), key % 2 === 1);
      }
    }
  }
  if (!editable && chunkDelta > 0 && !current.selectionChunkCounts.has(chunkKey)) {
    assertTableAttached(index, Math.trunc(chunkKey / 2), chunkKey % 2 === 1);
  }
  if (nextHover !== null) {
    const slot = index.slots.get(nextHover);
    if (slot !== undefined && !isContainerSlot(index, slot)) {
      assertSlotAttached(index, slot);
    }
  }
  if (nextFocus !== null && nextFocus !== nextHover) {
    const slot = index.slots.get(nextFocus);
    if (slot !== undefined && !isContainerSlot(index, slot)) {
      assertSlotAttached(index, slot);
    }
  }

  let merged: HighlightTarget[] | null = null;
  const changes: (HighlightTarget | string)[] = [];
  const candidates = [
    prevHover !== nextHover ? prevHover : null,
    prevHover !== nextHover ? nextHover : null,
    prevFocus !== nextFocus ? prevFocus : null,
    prevFocus !== nextFocus ? nextFocus : null,
    selectionDelta?.id ?? null,
  ];
  // An unchanged ID can move from a summary in the parent to the exact
  // row in its child. Role changes are handled by the regular patch below.
  if (index.storage === 'pyramid' && view !== index.view && current.targets.length) {
    const { snapshot, view: previous } = index;
    function rebind(i: number, rank: number) {
      const item = (merged ?? current.targets)[i]!;
      if (item.storage !== 'pyramid' || item.kind === 'container' || candidates.includes(item.id)) {
        return;
      }
      const address = pyramidAddress(snapshot, rank, view)!;
      if (sameRow(item.address, address)) {
        return;
      }
      merged ??= [...current.targets];
      const replacement = Object.freeze({ ...item, partId: address.partId, address });
      merged[i] = replacement;
      changes.push(replacement);
    }

    // A staged index starts at the default addresses. A reset can also
    // clear the previous view, but may still have departing peak overrides.
    if (
      view &&
      (previous || staged) &&
      (previous?.slots.length ?? 0) + view.slots.length < current.targets.length
    ) {
      for (const shown of previous ? [previous, view] : [view]) {
        for (let i = 0; i < shown.slots.length; i++) {
          const slot = shown.slots[i]!;
          const rank = slot - index.containerCount;
          if (
            rank < 0 ||
            pyramidAddress(snapshot, rank, previous) === pyramidAddress(snapshot, rank, view)
          ) {
            continue;
          }
          const id = snapshot.objects[rank]!.id;
          if (selectedIds.has(id) || id === prevHover || id === prevFocus) {
            rebind(lowerBoundHighlight(current.targets, index, slot), rank);
          }
        }
      }
    } else {
      for (let i = 0; i < current.targets.length; i++) {
        const item = current.targets[i]!;
        if (item.kind !== 'container') {
          rebind(i, index.slots.get(item.id)! - index.containerCount);
        }
      }
    }
  }
  for (let i = 0; i < candidates.length; i++) {
    const id = candidates[i]!;
    if (id === null || candidates.indexOf(id) !== i) {
      continue;
    }
    const slot = index.slots.get(id);
    if (slot === undefined) {
      continue;
    }
    const wasSelected = selectedIds.has(id);
    const nowSelected =
      selectionDelta !== undefined && id === selectionDelta.id ? selectionDelta.added : wasSelected;
    const oldMask = (wasSelected ? 1 : 0) | (id === prevHover ? 2 : 0) | (id === prevFocus ? 4 : 0);
    const newMask = (nowSelected ? 1 : 0) | (id === nextHover ? 2 : 0) | (id === nextFocus ? 4 : 0);
    if (oldMask === newMask) {
      continue;
    }
    const item = newMask ? highlightFor(index, id, slot, newMask, false, view) : id;
    changes.push(item);
    if (editable) {
      continue;
    }
    merged ??= [...current.targets];
    const pos = lowerBoundHighlight(merged, index, slot);
    if (typeof item === 'string') {
      merged.splice(pos, 1);
    } else if (oldMask !== 0) {
      merged[pos] = item;
    } else {
      merged.splice(pos, 0, item);
    }
  }
  if (!changes.length) {
    return null;
  }
  return {
    targets: merged === null ? null : merged.length ? Object.freeze(merged) : EMPTY_HIGHLIGHTS,
    changes,
    chunkKey,
    chunkDelta,
  };
}

/** Applies the validated chunk-count delta in place at commit time. */
export function applyHighlightPatch(
  current: HighlightState,
  patch: HighlightPatch,
): HighlightState {
  if (current instanceof PlacementHighlights) {
    current.apply(patch);
    return current;
  }
  let counts = current.selectionChunkCounts;
  if (patch.chunkDelta > 0) {
    if (counts === EMPTY_CHUNK_COUNTS) {
      counts = new Map([[patch.chunkKey, 1]]);
    } else {
      counts.set(patch.chunkKey, (counts.get(patch.chunkKey) ?? 0) + 1);
    }
  } else if (patch.chunkDelta < 0) {
    const next = (counts.get(patch.chunkKey) ?? 0) - 1;
    if (next > 0) {
      counts.set(patch.chunkKey, next);
    } else {
      counts.delete(patch.chunkKey);
      if (counts.size === 0) {
        counts = EMPTY_CHUNK_COUNTS;
      }
    }
  }
  return { targets: patch.targets!, selectionChunkCounts: counts };
}

function compareSlotToHighlight(index: TargetIndex, slot: number, item: HighlightTarget): number {
  if (item.storage === 'pyramid') {
    const container = isContainerSlot(index, slot);
    if (container !== (item.kind === 'container')) {
      return container ? 1 : -1;
    }
    return slot - index.slots.get(item.id)!;
  }
  if (isContainerSlot(index, slot)) {
    if (item.kind !== 'container') {
      return 1;
    }
    return index.primaryFragments[slot]! - item.fragmentIndices[0]!;
  }
  if (item.kind === 'container') {
    return -1;
  }
  if (item.address === null) {
    return 0;
  }
  const entityOffset = slot - index.containerCount;
  const isLandmark = slot >= index.containerCount + index.nodeCount ? 1 : 0;
  return (
    index.entityChunks[entityOffset]! - item.address.chunk ||
    isLandmark - Number(item.kind === 'landmark') ||
    index.entityRows[entityOffset]! - item.address.row
  );
}

function lowerBoundHighlight(
  targets: readonly HighlightTarget[],
  index: TargetIndex,
  slot: number,
): number {
  let lo = 0;
  let hi = targets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareSlotToHighlight(index, slot, targets[mid]!) > 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function sameHighlightTarget(left: HighlightTarget, right: HighlightTarget): boolean {
  if (left === right) {
    return true;
  }
  if (
    left.kind !== right.kind ||
    left.id !== right.id ||
    left.roles !== right.roles ||
    !sameBounds(left.bounds, right.bounds)
  ) {
    return false;
  }
  if (left.storage === 'pyramid' || right.storage === 'pyramid') {
    return (
      left.storage === 'pyramid' &&
      right.storage === 'pyramid' &&
      left.partId === right.partId &&
      samePyramidVersion(left.version, right.version) &&
      (left.kind === 'container' ||
        (right.kind !== 'container' && sameRow(left.address, right.address)))
    );
  }
  if (left.kind === 'container' || right.kind === 'container') {
    return (
      left.kind === 'container' &&
      right.kind === 'container' &&
      sameArray(left.fragmentIndices, right.fragmentIndices)
    );
  }
  return (
    left.fragmentIndex === right.fragmentIndex &&
    left.address?.chunk === right.address?.chunk &&
    left.address?.kind === right.address?.kind &&
    left.address?.row === right.address?.row &&
    (left.kind === 'node' ||
      (right.kind === 'landmark' && left.landmarkKind === right.landmarkKind))
  );
}

function sameHighlights(a: readonly HighlightTarget[], b: readonly HighlightTarget[]): boolean {
  if (a === b) {
    return true;
  }
  return a.length === b.length && a.every((left, i) => sameHighlightTarget(left, b[i]!));
}

export function sameHighlightState(a: HighlightState, b: HighlightState): boolean {
  if (a === b) {
    return true;
  }
  if (a instanceof PlacementHighlights && b instanceof PlacementHighlights) {
    return a.equals(b);
  }
  if (a instanceof PlacementHighlights) {
    return a.equalsTargets(b.targets);
  }
  if (b instanceof PlacementHighlights) {
    return b.equalsTargets(a.targets);
  }
  return sameHighlights(a.targets, b.targets);
}
