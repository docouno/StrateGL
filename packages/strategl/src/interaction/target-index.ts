import {
  canCheckDetachedArrayBuffer,
  check,
  isDetachedArrayBuffer,
  isPlainObject,
} from '../guards.js';
import { readObjectColumns, type ObjectColumns } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type {
  Bounds,
  Chunk,
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import type { SummaryPeak, SummaryRegion } from '../layout/summary.js';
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

export interface OverviewTargetSource {
  readonly overviewIndex: { readonly geometryRevision: number };
  readonly root?: SummaryRegion;
  readonly peak?: PackedNode | PackedLandmark | null;
}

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

function slotId(snapshot: TargetCatalog, slot: number, parent: boolean): string | null {
  const { containers } = snapshot;
  const rank = slot - containers.length;
  if (rank < 0) {
    const container = containers[slot]!;
    return parent ? container.parentId : container.id;
  }
  const { nodes } = snapshot;
  const entity = rank < nodes.length ? nodes[rank]! : snapshot.landmarks[rank - nodes.length]!;
  return parent ? entity.containerId : entity.id;
}

export function idAtSlot(snapshot: TargetCatalog, slot: number): string {
  return slotId(snapshot, slot, false)!;
}

export function logicalParentId(snapshot: TargetCatalog, slot: number): string | null {
  return slotId(snapshot, slot, true);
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
        ? idAtSlot(index.snapshot, 0)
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

export function buildTargetIndex(
  snapshot: SceneSnapshot,
  validated?: ValidatedTargetData,
): TargetIndex {
  return { snapshot, view: undefined, ...(validated ?? validateSceneSnapshot(snapshot, true)) };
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
export function buildOverviewTargets(delivery?: OverviewTargetSource): TargetIndex {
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

function assertTableAttached(index: TargetIndex, ci: number, isLandmark: boolean): void {
  const tableBuf = (isLandmark ? index.chunkLandmarkBuffers : index.chunkNodeBuffers)[ci]!;
  if (canCheckDetachedArrayBuffer && tableBuf !== null) {
    const originBuf = index.chunkOriginBuffers[ci]!;
    check(
      !isDetachedArrayBuffer(originBuf) && !isDetachedArrayBuffer(tableBuf),
      'Interaction snapshot has detached geometry',
    );
    return;
  }
  const chunk = index.snapshot.chunks[ci]!;
  const columns = isLandmark ? chunk.landmarks : chunk.nodes;
  const expected = (isLandmark ? index.chunkLandmarkCounts : index.chunkNodeCounts)[ci]!;
  check(
    hasValidOrigin(chunk.origin) && readObjectColumns(columns, expected) !== false,
    'Interaction snapshot has detached geometry',
  );
}

function assertSlotAttached(index: TargetIndex, slot: number): void {
  if (index.peak) {
    return;
  }
  assertTableAttached(
    index,
    index.entityChunks[slot - index.containerCount]!,
    slot >= index.containerCount + index.nodeCount,
  );
}

export function assertChunkAttached(index: TargetIndex, ci: number): void {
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
  const chunk = index.snapshot.chunks[ci]!;
  check(
    hasValidOrigin(chunk.origin) &&
      readObjectColumns(chunk.nodes, index.chunkNodeCounts[ci]!) !== false &&
      readObjectColumns(chunk.landmarks, index.chunkLandmarkCounts[ci]!) !== false,
    'Interaction snapshot has detached geometry',
  );
}

export function assertAttached(index: TargetIndex): void {
  const count = index.snapshot.chunks.length;
  for (let ci = 0; ci < count; ci++) {
    assertChunkAttached(index, ci);
  }
}

export function requireTarget(index: TargetIndex, id: string): void {
  const slot = index.slots.get(id);
  check(slot !== undefined, 'Unknown interaction target');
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
  return snapshot.landmarks[columns.entityIndex[row]!]!.kind;
}

function entityBounds(chunk: Chunk, columns: ObjectColumns, row: number): Bounds {
  const ou = chunk.origin[0]!;
  const ov = chunk.origin[1]!;
  const u = columns.u[row]!;
  const v = columns.v[row]!;
  const baseZ = columns.baseZ[row]!;
  return Object.freeze({
    minU: ou + u,
    minV: ov + v,
    minZ: baseZ,
    maxU: ou + (u + columns.spanU[row]!),
    maxV: ov + (v + columns.spanV[row]!),
    maxHeightZ: baseZ + columns.heightEnvelope[row]!,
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

function peakTarget(peak: SummaryPeak): InteractionTarget {
  const { id, fragmentId, fragmentIndex, containerId, landmarkKind: kind } = peak;
  const object = {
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

export function targetFor(index: TargetIndex, id: string | null): InteractionTarget | null {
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
    const container = snapshot.containers[slot]!;
    const fragment = snapshot.fragments[fi]!;
    return Object.freeze({
      kind: 'container',
      id,
      parentId: container.parentId,
      fragmentIds: Object.freeze([fragment.fragmentId]),
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(fragment),
    });
  }

  if (index.peak) {
    return peakTarget(index.peak);
  }
  assertSlotAttached(index, slot);
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const chunk = snapshot.chunks[ci]!;
  const columns = chunk[kind];
  const fragmentIndex = columns.fragmentIndex[row]!;
  const fragment = snapshot.fragments[fragmentIndex]!;
  const containerId = fragment.logicalContainerId;
  const fragmentId = fragment.fragmentId;
  const address = Object.freeze({ chunk: ci, kind, row });
  const bounds = entityBounds(chunk, columns, row);
  if (kind === 'landmarks') {
    return Object.freeze({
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
): string | null {
  check(isPlainObject(hit), 'Invalid pick result');
  const { worldPoint } = hit;
  check(isPlainObject(worldPoint), 'Invalid pick result');
  check(
    hit.geometryRevision === index.snapshot.geometryRevision,
    'Pick result belongs to another geometry revision',
  );
  const { u, v, z } = worldPoint;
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
  const { snapshot } = index;
  if (kind === 'container') {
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
  if (index.peak) {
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
  assertSlotAttached(index, slot);
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const table = entityTable(index, slot);
  const chunk = snapshot.chunks[ci]!;
  const columns = chunk[table];
  const fragmentIndex = columns.fragmentIndex[row]!;
  const fragment = snapshot.fragments[fragmentIndex]!;
  check(
    address.chunk === ci &&
      address.kind === table &&
      address.row === row &&
      hit.fragmentIndex === fragmentIndex &&
      hit.fragmentId === fragment.fragmentId &&
      hit.containerId === fragment.logicalContainerId &&
      (kind === 'node' || hit.landmarkKind === landmarkKind(snapshot, columns, row)),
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
): HighlightTarget {
  const roles = ROLES_BY_MASK[mask]!;
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    return Object.freeze({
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
      ? Object.freeze({ kind: 'node', id, roles, fragmentIndex, address: null, bounds })
      : Object.freeze({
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
  const chunk = index.snapshot.chunks[ci]!;
  const columns = chunk[kind];
  const bounds = entityBounds(chunk, columns, row);
  const address = Object.freeze({ chunk: ci, kind, row });
  const fragmentIndex = columns.fragmentIndex[row]!;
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
  return Object.freeze({
    kind: 'landmark',
    id,
    landmarkKind: landmarkKind(index.snapshot, columns, row),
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
      result.push(highlightFor(index, id, slot, mask, false));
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
      result.push(highlightFor(index, hoveredId, slot, sameFocus ? 6 : 2));
    }
  }
  if (focusedId !== null && !sawFocus) {
    const slot = index.slots.get(focusedId);
    if (slot !== undefined) {
      result.push(highlightFor(index, focusedId, slot, 4));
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
        assertTableAttached(index, Math.trunc(key / 2), key % 2 === 1);
      }
    }
  }
  if (chunkDelta > 0 && !current.selectionChunkCounts.has(chunkKey)) {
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
      const item = highlightFor(index, id, slot, newMask, false);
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
