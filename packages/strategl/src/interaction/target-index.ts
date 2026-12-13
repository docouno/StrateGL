import {
  afterRead,
  canCheckDetachedArrayBuffer,
  check,
  isDetachedArrayBuffer,
  isPlainObject,
  type ReadSignal,
} from '../guards.js';
import { readObjectColumns, type ObjectColumns } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SummaryPeak } from '../layout/summary.js';
import type { OverviewDelivery } from '../progressive/delivery.js';
import {
  hasValidOrigin,
  validateSceneSnapshot,
  type ValidatedTargetData,
} from '../layout/validate-snapshot.js';
import type { WorldPoint } from '../viewport/geometry.js';
import type {
  HighlightRole,
  HighlightTarget,
  InteractionController,
  InteractionTarget,
} from './controller.js';

/** Changes identity with the presented targets or their accessible parents. */
export interface TargetView {
  /** Resident slots, each listed once, in no particular order. */
  readonly slots: ArrayLike<number>;
  readonly unsupported: boolean;
  visible(id: string): boolean;
  /** Presented container slot, or -1 at the root. */
  parent(slot: number): number;
}

export type TargetCatalog = Pick<
  SceneSnapshot,
  'origin' | 'geometryRevision' | 'containers' | 'fragments' | 'nodes' | 'landmarks' | 'chunks'
>;

export function isResident(catalog: TargetCatalog): catalog is SceneSnapshot {
  return 'schemaVersion' in catalog;
}

export interface TargetIndex extends ValidatedTargetData {
  readonly snapshot: TargetCatalog;
  /** Present only in a compact catalog without addressable detail. */
  readonly peak?: SummaryPeak;
  /** Undefined exposes the entire snapshot. Null waits for the first frame. */
  view: TargetView | null | undefined;
}

export function idAtSlot(snapshot: TargetCatalog, slot: number): string {
  const rank = slot - snapshot.containers.length;
  const nodeCount = snapshot.nodes.length;
  return rank < 0
    ? snapshot.containers[slot]!.id
    : rank < nodeCount
      ? snapshot.nodes[rank]!.id
      : snapshot.landmarks[rank - nodeCount]!.id;
}

export function logicalParentId(snapshot: TargetCatalog, slot: number): string | null {
  const rank = slot - snapshot.containers.length;
  const nodeCount = snapshot.nodes.length;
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
): string | null {
  while (id !== null && view && !view.visible(id)) {
    id =
      index.peak?.id === id
        ? index.snapshot.containers[0]!.id
        : logicalParentId(index.snapshot, index.slots.get(id)!);
  }
  return id;
}

export function isPresented(view: TargetIndex['view'], id: string): boolean {
  return view === undefined || (view !== null && view.visible(id));
}

const controllerIndices = /* @__PURE__ */ new WeakMap<InteractionController, () => TargetIndex>();

export function registerControllerIndex(
  controller: InteractionController,
  readIndex: () => TargetIndex,
): void {
  controllerIndices.set(controller, readIndex);
}

export function getControllerTargetIndex(controller: InteractionController): TargetIndex | null {
  return controllerIndices.get(controller)?.() ?? null;
}

export interface HighlightState {
  readonly targets: readonly HighlightTarget[];
  readonly selectionChunkCounts: Map<number, number>;
}

export interface HighlightPatch {
  readonly targets: readonly HighlightTarget[];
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

export function buildTargetIndex(snapshot: SceneSnapshot): TargetIndex {
  return { snapshot, view: undefined, ...validateSceneSnapshot(snapshot, true) };
}

/** Only an engine-owned delivery stays private from validation to installation. */
export function buildGraphTargets(
  snapshot: SceneSnapshot,
  targets: ValidatedTargetData | undefined,
): TargetIndex {
  check(targets !== undefined, 'Missing validated graph targets');
  return { snapshot, view: null, ...targets };
}

const EMPTY_ROWS = /* @__PURE__ */ new Uint32Array();

/** Only the published primary and peak have slots. The physical rank and
 * owning primary on the peak are independent of this compact display order. */
export function buildOverviewTargets(delivery?: OverviewDelivery): TargetIndex {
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
    snapshot: {
      origin: root ? { u: root.fragment.u, v: root.fragment.v } : { u: 0, v: 0 },
      geometryRevision: delivery?.overviewIndex.geometryRevision ?? 0,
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
    chunkOriginBuffers: [],
    chunkNodeBuffers: [],
    chunkLandmarkBuffers: [],
    fragmentEntityCounts: EMPTY_ROWS,
    fragmentMinChunk: EMPTY_ROWS,
    fragmentMaxChunk: EMPTY_ROWS,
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
  index: TargetIndex,
  ci: number,
  isLandmark: boolean,
  signal?: ReadSignal,
): void {
  const tableBuf = (isLandmark ? index.chunkLandmarkBuffers : index.chunkNodeBuffers)[ci]!;
  if (canCheckDetachedArrayBuffer && tableBuf !== null) {
    const originBuf = index.chunkOriginBuffers[ci]!;
    check(
      !isDetachedArrayBuffer(originBuf) && !isDetachedArrayBuffer(tableBuf),
      'Interaction snapshot has detached geometry',
    );
    return;
  }
  const chunk = afterRead(index.snapshot.chunks[ci]!, signal);
  const columns = afterRead(isLandmark ? chunk.landmarks : chunk.nodes, signal);
  const expected = (isLandmark ? index.chunkLandmarkCounts : index.chunkNodeCounts)[ci]!;
  check(
    hasValidOrigin(afterRead(chunk.origin, signal)) &&
      readObjectColumns(columns, expected, undefined, signal) !== false,
    'Interaction snapshot has detached geometry',
  );
}

function assertSlotAttached(index: TargetIndex, slot: number, signal?: ReadSignal): void {
  if (index.peak) {
    return;
  }
  assertTableAttached(
    index,
    index.entityChunks[slot - index.containerCount]!,
    slot >= index.containerCount + index.nodeCount,
    signal,
  );
}

export function assertChunkAttached(index: TargetIndex, ci: number, signal?: ReadSignal): void {
  const nodeBuf = index.chunkNodeBuffers[ci]!;
  const landmarkBuf = index.chunkLandmarkBuffers[ci]!;
  if (canCheckDetachedArrayBuffer && nodeBuf !== null && landmarkBuf !== null) {
    const originBuf = index.chunkOriginBuffers[ci]!;
    check(
      !isDetachedArrayBuffer(originBuf) &&
        !isDetachedArrayBuffer(nodeBuf) &&
        (landmarkBuf === nodeBuf || !isDetachedArrayBuffer(landmarkBuf)),
      'Interaction snapshot has detached geometry',
    );
    return;
  }
  const chunk = afterRead(index.snapshot.chunks[ci]!, signal);
  check(
    hasValidOrigin(afterRead(chunk.origin, signal)) &&
      readObjectColumns(
        afterRead(chunk.nodes, signal),
        index.chunkNodeCounts[ci]!,
        undefined,
        signal,
      ) !== false &&
      readObjectColumns(
        afterRead(chunk.landmarks, signal),
        index.chunkLandmarkCounts[ci]!,
        undefined,
        signal,
      ) !== false,
    'Interaction snapshot has detached geometry',
  );
}

export function assertAttached(index: TargetIndex, signal?: ReadSignal): void {
  const count = afterRead(index.snapshot.chunks.length, signal);
  for (let ci = 0; ci < count; ci++) {
    assertChunkAttached(index, ci, signal);
  }
}

export function requireTarget(index: TargetIndex, id: string, signal?: ReadSignal): void {
  const slot = index.slots.get(id);
  check(slot !== undefined, 'Unknown interaction target');
  if (!isContainerSlot(index, slot)) {
    assertSlotAttached(index, slot, signal);
  }
}

function containerBounds(
  snapshot: TargetCatalog,
  fragmentIndex: number,
  signal?: ReadSignal,
): Bounds {
  const f = afterRead(snapshot.fragments[fragmentIndex]!, signal);
  const minU = afterRead(f.u, signal);
  const minV = afterRead(f.v, signal);
  return Object.freeze({
    minU,
    minV,
    minZ: 0,
    maxU: minU + afterRead(f.spanU, signal),
    maxV: minV + afterRead(f.spanV, signal),
    maxHeightZ: 0,
  });
}

function entityBounds(
  chunk: Chunk,
  columns: ObjectColumns,
  row: number,
  signal?: ReadSignal,
): Bounds {
  const origin = afterRead(chunk.origin, signal);
  const ou = origin[0]!;
  const ov = origin[1]!;
  const u = afterRead(columns.u, signal)[row]!;
  const v = afterRead(columns.v, signal)[row]!;
  const baseZ = afterRead(columns.baseZ, signal)[row]!;
  return Object.freeze({
    minU: ou + u,
    minV: ov + v,
    minZ: baseZ,
    maxU: ou + (u + afterRead(columns.spanU, signal)[row]!),
    maxV: ov + (v + afterRead(columns.spanV, signal)[row]!),
    maxHeightZ: baseZ + afterRead(columns.heightEnvelope, signal)[row]!,
  });
}

function peakTarget(peak: SummaryPeak) {
  const {
    id,
    fragmentId,
    fragmentIndex,
    containerId,
    u,
    v,
    spanU,
    spanV,
    heightEnvelope,
    landmarkKind,
  } = peak;
  const bounds = Object.freeze({
    minU: u,
    minV: v,
    minZ: 0,
    maxU: u + spanU,
    maxV: v + spanV,
    maxHeightZ: heightEnvelope,
  });
  const object = { id, fragmentId, fragmentIndex, containerId, bounds, address: null };
  return landmarkKind === undefined
    ? Object.freeze({ kind: 'node' as const, ...object })
    : Object.freeze({ kind: 'landmark' as const, ...object, landmarkKind });
}

export function targetFor(
  index: TargetIndex,
  id: string | null,
  signal?: ReadSignal,
): InteractionTarget | null {
  if (id === null) {
    return null;
  }
  const slot = index.slots.get(id);
  if (slot === undefined) {
    return null;
  }
  const { snapshot } = index;
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    return Object.freeze({
      kind: 'container',
      id,
      parentId: afterRead(snapshot.containers[slot]!.parentId, signal),
      fragmentIds: Object.freeze([afterRead(snapshot.fragments[fi]!.fragmentId, signal)]),
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(snapshot, fi, signal),
    });
  }

  if (index.peak) {
    return peakTarget(index.peak);
  }
  assertSlotAttached(index, slot, signal);
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const chunk = afterRead(snapshot.chunks[ci]!, signal);
  const columns = afterRead(chunk[kind], signal);
  const fragmentIndex = afterRead(columns.fragmentIndex, signal)[row]!;
  const fragment = afterRead(snapshot.fragments[fragmentIndex]!, signal);
  const containerId = afterRead(fragment.logicalContainerId, signal);
  const fragmentId = afterRead(fragment.fragmentId, signal);
  const address = Object.freeze({ chunk: ci, kind, row });
  const bounds = entityBounds(chunk, columns, row, signal);
  if (kind === 'landmarks') {
    const landmark = snapshot.landmarks[afterRead(columns.entityIndex, signal)[row]!]!;
    return Object.freeze({
      kind: 'landmark',
      id,
      landmarkKind: landmark.kind,
      containerId,
      fragmentId,
      fragmentIndex,
      address,
      bounds,
    });
  }
  return Object.freeze({
    kind: 'node',
    id,
    containerId,
    fragmentId,
    fragmentIndex,
    address,
    bounds,
  });
}

export function validateHit(
  index: TargetIndex,
  hit: unknown,
  backgroundPointOut?: WorldPoint,
  signal?: ReadSignal,
): string | null {
  check(isPlainObject(hit), 'Invalid pick result');
  const worldPoint = hit.worldPoint;
  check(isPlainObject(worldPoint), 'Invalid pick result');
  check(
    hit.geometryRevision === afterRead(index.snapshot.geometryRevision, signal),
    'Pick result belongs to another geometry revision',
  );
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
  const kind = hit.kind;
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
  const { snapshot } = index;
  if (kind === 'container') {
    const fi = hit.fragmentIndex;
    check(
      typeof fi === 'number' && Number.isInteger(fi) && fi >= 0 && fi < snapshot.fragments.length,
      'Invalid pick fragment index',
    );
    const fragment = afterRead(snapshot.fragments[fi], signal);
    check(
      isContainerSlot(index, slot) &&
        fragment !== undefined &&
        afterRead(fragment.logicalContainerId, signal) === id &&
        afterRead(fragment.fragmentId, signal) === hit.fragmentId,
      'Pick result does not match the scene container',
    );
    return id;
  }
  const nodeMatch = kind === 'node' && isNodeSlot(index, slot);
  const landmarkMatch =
    kind === 'landmark' && !isContainerSlot(index, slot) && !isNodeSlot(index, slot);
  const address = hit.address;
  const face = hit.face;
  check(
    (nodeMatch || landmarkMatch) &&
      (face === undefined || face === 'top' || face === 'uMax' || face === 'vMax'),
    'Invalid pick entity, address, or face',
  );
  if (index.peak) {
    const { fragmentIndex, fragmentId, containerId, landmarkKind } = index.peak;
    check(
      address === null &&
        hit.fragmentIndex === fragmentIndex &&
        hit.fragmentId === fragmentId &&
        hit.containerId === containerId &&
        (kind === 'node' || hit.landmarkKind === landmarkKind),
      'Pick result does not match the promoted object',
    );
    return id;
  }
  check(isPlainObject(address), 'Invalid pick entity, address, or face');
  assertSlotAttached(index, slot, signal);
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const table = entityTable(index, slot);
  const chunk = afterRead(snapshot.chunks[ci]!, signal);
  const columns = afterRead(chunk[table], signal);
  const fragmentIndex = afterRead(columns.fragmentIndex, signal)[row]!;
  const fragment = afterRead(snapshot.fragments[fragmentIndex]!, signal);
  check(
    address.chunk === ci &&
      address.kind === table &&
      address.row === row &&
      hit.fragmentIndex === fragmentIndex &&
      hit.fragmentId === afterRead(fragment.fragmentId, signal) &&
      hit.containerId === afterRead(fragment.logicalContainerId, signal) &&
      (kind === 'node' ||
        hit.landmarkKind ===
          snapshot.landmarks[afterRead(columns.entityIndex, signal)[row]!]!.kind),
    'Pick result does not match the scene entity',
  );
  return id;
}

function highlightFor(
  index: TargetIndex,
  id: string,
  slot: number,
  mask: number,
  signal?: ReadSignal,
  checkAttached = true,
): HighlightTarget {
  const roles = ROLES_BY_MASK[mask]!;
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    return Object.freeze({
      kind: 'container',
      id,
      roles,
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(index.snapshot, fi, signal),
    });
  }
  if (index.peak) {
    return Object.freeze({ ...peakTarget(index.peak), roles });
  }
  if (checkAttached) {
    assertSlotAttached(index, slot, signal);
  }
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const chunk = afterRead(index.snapshot.chunks[ci]!, signal);
  const columns = afterRead(chunk[kind], signal);
  const bounds = entityBounds(chunk, columns, row, signal);
  const address = Object.freeze({ chunk: ci, kind, row });
  const fragmentIndex = afterRead(columns.fragmentIndex, signal)[row]!;
  if (kind === 'nodes') {
    return Object.freeze({
      kind: 'node',
      id,
      roles,
      fragmentIndex,
      address,
      bounds,
    });
  }
  const landmark = index.snapshot.landmarks[afterRead(columns.entityIndex, signal)[row]!]!;
  return Object.freeze({
    kind: 'landmark',
    id,
    landmarkKind: landmark.kind,
    roles,
    fragmentIndex,
    address,
    bounds,
  });
}

export function buildHighlights(
  index: TargetIndex,
  selection: readonly string[],
  hoveredId: string | null,
  focusedId: string | null,
  signal?: ReadSignal,
): HighlightState {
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
    if (isContainerSlot(index, slot) || index.peak) {
      result.push(highlightFor(index, id, slot, mask, signal, false));
      continue;
    }
    const entityOffset = slot - index.containerCount;
    const key = chunkTableKey(
      index.entityChunks[entityOffset]!,
      slot >= index.containerCount + index.nodeCount,
    );
    const prevCount = selectionChunkCounts.get(key) ?? 0;
    result.push(highlightFor(index, id, slot, mask, signal, prevCount === 0));
    selectionChunkCounts.set(key, prevCount + 1);
  }
  if (hoveredId !== null && !sawHover) {
    const slot = index.slots.get(hoveredId);
    if (slot !== undefined) {
      const sameFocus = focusedId === hoveredId;
      if (sameFocus) {
        sawFocus = true;
      }
      result.push(highlightFor(index, hoveredId, slot, sameFocus ? 6 : 2, signal));
    }
  }
  if (focusedId !== null && !sawFocus) {
    const slot = index.slots.get(focusedId);
    if (slot !== undefined) {
      result.push(highlightFor(index, focusedId, slot, 4, signal));
    }
  }
  if (result.length === 0) {
    return { targets: EMPTY_HIGHLIGHTS, selectionChunkCounts: EMPTY_CHUNK_COUNTS };
  }
  result.sort(compareHighlights);
  return {
    targets: Object.freeze(result),
    selectionChunkCounts:
      selectionChunkCounts.size === 0 ? EMPTY_CHUNK_COUNTS : selectionChunkCounts,
  };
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
  signal?: ReadSignal,
): HighlightPatch | null {
  let chunkKey = -1;
  let chunkDelta = 0;
  if (selectionDelta !== undefined) {
    const deltaSlot = index.slots.get(selectionDelta.id);
    if (!index.peak && deltaSlot !== undefined && !isContainerSlot(index, deltaSlot)) {
      chunkKey = chunkTableKey(
        index.entityChunks[deltaSlot - index.containerCount]!,
        deltaSlot >= index.containerCount + index.nodeCount,
      );
      chunkDelta = selectionDelta.added ? 1 : -1;
    }
  }

  if (current.selectionChunkCounts.size > 0) {
    const dropKey =
      chunkDelta === -1 && (current.selectionChunkCounts.get(chunkKey) ?? 0) <= 1 ? chunkKey : -1;
    for (const key of current.selectionChunkCounts.keys()) {
      if (key !== dropKey) {
        assertTableAttached(index, Math.trunc(key / 2), key % 2 === 1, signal);
      }
    }
  }
  if (chunkDelta > 0 && !current.selectionChunkCounts.has(chunkKey)) {
    assertTableAttached(index, Math.trunc(chunkKey / 2), chunkKey % 2 === 1, signal);
  }
  if (nextHover !== null) {
    const slot = index.slots.get(nextHover);
    if (slot !== undefined && !isContainerSlot(index, slot)) {
      assertSlotAttached(index, slot, signal);
    }
  }
  if (nextFocus !== null && nextFocus !== nextHover) {
    const slot = index.slots.get(nextFocus);
    if (slot !== undefined && !isContainerSlot(index, slot)) {
      assertSlotAttached(index, slot, signal);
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
    merged ??= [...current.targets];
    const pos = lowerBoundHighlight(merged, index, slot);
    if (newMask === 0) {
      merged.splice(pos, 1);
      changes.push(id);
    } else {
      const item = highlightFor(index, id, slot, newMask, signal, false);
      changes.push(item);
      if (oldMask !== 0) {
        merged[pos] = item;
      } else {
        merged.splice(pos, 0, item);
      }
    }
  }
  if (merged === null) {
    return null;
  }
  return {
    targets: merged.length === 0 ? EMPTY_HIGHLIGHTS : Object.freeze(merged),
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
  return { targets: patch.targets, selectionChunkCounts: counts };
}

function compareSlotToHighlight(index: TargetIndex, slot: number, item: HighlightTarget): number {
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

function compareHighlights(a: HighlightTarget, b: HighlightTarget): number {
  if (a.kind === 'container') {
    if (b.kind !== 'container') {
      return 1;
    }
    return a.fragmentIndices[0]! - b.fragmentIndices[0]!;
  }
  if (b.kind === 'container') {
    return -1;
  }
  if (!a.address || !b.address) {
    return 0;
  }
  return (
    a.address.chunk - b.address.chunk ||
    Number(a.kind === 'landmark') - Number(b.kind === 'landmark') ||
    a.address.row - b.address.row
  );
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

function sameBounds(a: Bounds, b: Bounds): boolean {
  return (
    a.minU === b.minU &&
    a.minV === b.minV &&
    a.minZ === b.minZ &&
    a.maxU === b.maxU &&
    a.maxV === b.maxV &&
    a.maxHeightZ === b.maxHeightZ
  );
}

export function sameHighlights(
  a: readonly HighlightTarget[],
  b: readonly HighlightTarget[],
): boolean {
  return (
    a.length === b.length &&
    a.every((left, i) => {
      const right = b[i]!;
      if (
        left.kind !== right.kind ||
        left.id !== right.id ||
        left.roles !== right.roles ||
        !sameBounds(left.bounds, right.bounds)
      ) {
        return false;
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
    })
  );
}
