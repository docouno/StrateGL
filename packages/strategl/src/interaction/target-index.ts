import { check, isPlainObject } from '../guards.js';
import { hasObjectColumnLengths, type ObjectColumns } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { hasValidOrigin, validateSceneSnapshot } from '../layout/validate-snapshot.js';
import type {
  HighlightRole,
  HighlightTarget,
  InteractionController,
  InteractionTarget,
} from './controller.js';

export interface TargetIndex {
  readonly snapshot: SceneSnapshot;
  readonly slots: ReadonlyMap<string, number>;
  readonly containerCount: number;
  readonly nodeCount: number;
  readonly primaryFragments: Uint32Array;
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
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
const ROLES_BY_MASK: readonly (readonly HighlightRole[])[] = /* @__PURE__ */ Object.freeze([
  Object.freeze([] as const),
  Object.freeze(['selected'] as const),
  Object.freeze(['hovered'] as const),
  Object.freeze(['selected', 'hovered'] as const),
  Object.freeze(['focused'] as const),
  Object.freeze(['selected', 'focused'] as const),
  Object.freeze(['hovered', 'focused'] as const),
  Object.freeze(['selected', 'hovered', 'focused'] as const),
]);

export function buildTargetIndex(snapshot: SceneSnapshot): TargetIndex {
  const data = validateSceneSnapshot(snapshot, true);
  return {
    snapshot,
    slots: data.slots,
    containerCount: snapshot.containers.length,
    nodeCount: snapshot.nodes.length,
    primaryFragments: data.primaryFragments,
    entityChunks: data.entityChunks,
    entityRows: data.entityRows,
    chunkNodeCounts: data.chunkNodeCounts,
    chunkLandmarkCounts: data.chunkLandmarkCounts,
    fragmentEntityCounts: data.fragmentEntityCounts,
    fragmentMinChunk: data.fragmentMinChunk,
    fragmentMaxChunk: data.fragmentMaxChunk,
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

function assertChunkTableAttached(index: TargetIndex, key: number): void {
  const ci = Math.trunc(key / 2);
  const isLandmark = key % 2 === 1;
  const chunk = index.snapshot.chunks[ci]!;
  const columns = isLandmark ? chunk.landmarks : chunk.nodes;
  const expected = (isLandmark ? index.chunkLandmarkCounts : index.chunkNodeCounts)[ci]!;
  check(
    hasValidOrigin(chunk.origin) && hasObjectColumnLengths(columns, expected),
    'Interaction snapshot has detached geometry',
  );
}

export function assertChunkAttached(index: TargetIndex, ci: number): void {
  const chunk = index.snapshot.chunks[ci]!;
  check(
    hasValidOrigin(chunk.origin) &&
      hasObjectColumnLengths(chunk.nodes, index.chunkNodeCounts[ci]!) &&
      hasObjectColumnLengths(chunk.landmarks, index.chunkLandmarkCounts[ci]!),
    'Interaction snapshot has detached geometry',
  );
}

export function assertAttached(index: TargetIndex): void {
  for (let ci = 0; ci < index.snapshot.chunks.length; ci++) {
    assertChunkAttached(index, ci);
  }
}

function readEntityChunk(
  index: TargetIndex,
  slot: number,
): { chunk: Chunk; ci: number; kind: RowAddress['kind']; row: number; columns: ObjectColumns } {
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const chunk = index.snapshot.chunks[ci]!;
  const columns = chunk[kind];
  const expected = (kind === 'nodes' ? index.chunkNodeCounts : index.chunkLandmarkCounts)[ci]!;
  check(
    hasValidOrigin(chunk.origin) && hasObjectColumnLengths(columns, expected),
    'Interaction target has detached geometry',
  );
  return { chunk, ci, kind, row, columns };
}

export function requireTarget(index: TargetIndex, id: string): void {
  const slot = index.slots.get(id);
  check(typeof id === 'string' && slot !== undefined, 'Unknown interaction target');
  if (!isContainerSlot(index, slot)) {
    readEntityChunk(index, slot);
  }
}

function containerBounds(snapshot: SceneSnapshot, fragmentIndex: number): Readonly<Bounds> {
  const f = snapshot.fragments[fragmentIndex]!;
  return Object.freeze({
    minU: f.u,
    minV: f.v,
    minZ: 0,
    maxU: f.u + f.spanU,
    maxV: f.v + f.spanV,
    maxHeightZ: 0,
  });
}

function entityBounds(chunk: Chunk, columns: ObjectColumns, row: number): Readonly<Bounds> {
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
    return Object.freeze({
      kind: 'container',
      id,
      parentId: snapshot.containers[slot]!.parentId,
      fragmentIds: Object.freeze([snapshot.fragments[fi]!.fragmentId]),
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(snapshot, fi),
    });
  }

  const { chunk, ci, kind, row, columns } = readEntityChunk(index, slot);
  const fragmentIndex = columns.fragmentIndex[row]!;
  const { logicalContainerId: containerId, fragmentId } = snapshot.fragments[fragmentIndex]!;
  const address = Object.freeze({ chunk: ci, kind, row });
  const bounds = entityBounds(chunk, columns, row);
  if (kind === 'landmarks') {
    const landmark = snapshot.landmarks[columns.entityIndex[row]!]!;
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

export function validateHit(index: TargetIndex, hit: unknown): void {
  check(isPlainObject(hit) && isPlainObject(hit.worldPoint), 'Invalid pick result');
  check(
    hit.geometryRevision === index.snapshot.geometryRevision,
    'Pick result belongs to another geometry revision',
  );
  const { worldPoint } = hit;
  check(
    Number.isFinite(worldPoint.u) &&
      Number.isFinite(worldPoint.v) &&
      typeof worldPoint.z === 'number' &&
      Number.isFinite(worldPoint.z) &&
      worldPoint.z >= 0,
    'Invalid pick world point',
  );
  if (hit.kind === 'background') {
    return;
  }
  const { id } = hit;
  check(typeof id === 'string', 'Invalid pick target ID');
  const slot = index.slots.get(id);
  check(slot !== undefined, 'Unknown pick target');
  const { snapshot } = index;
  if (hit.kind === 'container') {
    const fi = hit.fragmentIndex;
    check(
      typeof fi === 'number' && Number.isInteger(fi) && fi >= 0 && fi < snapshot.fragments.length,
      'Invalid pick fragment index',
    );
    const fragment = snapshot.fragments[fi];
    check(
      isContainerSlot(index, slot) &&
        fragment !== undefined &&
        fragment.logicalContainerId === hit.id &&
        fragment.fragmentId === hit.fragmentId,
      'Pick result does not match the scene container',
    );
    return;
  }
  const nodeMatch = hit.kind === 'node' && isNodeSlot(index, slot);
  const landmarkMatch =
    hit.kind === 'landmark' && !isContainerSlot(index, slot) && !isNodeSlot(index, slot);
  check(
    (nodeMatch || landmarkMatch) &&
      isPlainObject(hit.address) &&
      (hit.face === undefined || hit.face === 'top' || hit.face === 'uMax' || hit.face === 'vMax'),
    'Invalid pick entity, address, or face',
  );
  const { ci, kind: table, row, columns } = readEntityChunk(index, slot);
  const fragmentIndex = columns.fragmentIndex[row]!;
  const fragment = snapshot.fragments[fragmentIndex]!;
  check(
    hit.address.chunk === ci &&
      hit.address.kind === table &&
      hit.address.row === row &&
      hit.fragmentIndex === fragmentIndex &&
      hit.fragmentId === fragment.fragmentId &&
      hit.containerId === fragment.logicalContainerId &&
      (hit.kind === 'node' ||
        hit.landmarkKind === snapshot.landmarks[columns.entityIndex[row]!]!.kind),
    'Pick result does not match the scene entity',
  );
}

function highlightFor(index: TargetIndex, id: string, slot: number, mask: number): HighlightTarget {
  const roles = ROLES_BY_MASK[mask]!;
  if (isContainerSlot(index, slot)) {
    const fi = index.primaryFragments[slot]!;
    return Object.freeze({
      kind: 'container',
      id,
      roles,
      fragmentIndices: Object.freeze([fi]),
      bounds: containerBounds(index.snapshot, fi),
    });
  }
  const { chunk, ci, kind, row, columns } = readEntityChunk(index, slot);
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
  const landmark = index.snapshot.landmarks[columns.entityIndex[row]!]!;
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
    const item = highlightFor(index, id, slot, mask);
    result.push(item);
    if (item.kind !== 'container') {
      const key = chunkTableKey(item.address.chunk, item.kind === 'landmark');
      selectionChunkCounts.set(key, (selectionChunkCounts.get(key) ?? 0) + 1);
    }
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
    if (
      deltaSlot !== undefined &&
      !isContainerSlot(index, deltaSlot) &&
      selectionDelta.added !== selectedIds.has(selectionDelta.id)
    ) {
      chunkKey = chunkTableKey(
        index.entityChunks[deltaSlot - index.containerCount]!,
        deltaSlot >= index.containerCount + index.nodeCount,
      );
      chunkDelta = selectionDelta.added ? 1 : -1;
    }
  }

  const dropKey =
    chunkDelta === -1 && (current.selectionChunkCounts.get(chunkKey) ?? 0) <= 1 ? chunkKey : -1;
  for (const key of current.selectionChunkCounts.keys()) {
    if (key !== dropKey) {
      assertChunkTableAttached(index, key);
    }
  }
  if (chunkDelta === 1 && !current.selectionChunkCounts.has(chunkKey)) {
    assertChunkTableAttached(index, chunkKey);
  }
  for (const activeId of [nextHover, nextFocus]) {
    if (activeId !== null) {
      const slot = index.slots.get(activeId);
      if (slot !== undefined && !isContainerSlot(index, slot)) {
        readEntityChunk(index, slot);
      }
    }
  }

  const changedIds: string[] = [];
  const changes: Array<{
    readonly id: string;
    readonly slot: number;
    readonly oldMask: number;
    readonly item: HighlightTarget | null;
  }> = [];
  const candidates = [prevHover, nextHover, prevFocus, nextFocus, selectionDelta?.id ?? null];
  for (let i = 0; i < candidates.length; i++) {
    const id = candidates[i]!;
    if (id === null || changedIds.includes(id)) {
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
    changedIds.push(id);
    changes.push({
      id,
      slot,
      oldMask,
      item: newMask === 0 ? null : highlightFor(index, id, slot, newMask),
    });
  }
  if (changes.length === 0) {
    return null;
  }

  const merged = [...current.targets];
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i]!;
    const pos = lowerBoundHighlight(merged, index, change.id, change.slot);
    if (change.oldMask !== 0 && change.item !== null) {
      merged[pos] = change.item;
    } else if (change.oldMask !== 0) {
      merged.splice(pos, 1);
    } else {
      merged.splice(pos, 0, change.item!);
    }
  }
  return {
    targets: merged.length === 0 ? EMPTY_HIGHLIGHTS : Object.freeze(merged),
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

function compareSlotToHighlight(
  index: TargetIndex,
  id: string,
  slot: number,
  item: HighlightTarget,
): number {
  if (isContainerSlot(index, slot)) {
    if (item.kind !== 'container') {
      return 1;
    }
    return (
      index.primaryFragments[slot]! - item.fragmentIndices[0]! ||
      (id < item.id ? -1 : id > item.id ? 1 : 0)
    );
  }
  if (item.kind === 'container') {
    return -1;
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
  id: string,
  slot: number,
): number {
  let lo = 0;
  let hi = targets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareSlotToHighlight(index, id, slot, targets[mid]!) > 0) {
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
    return (
      a.fragmentIndices[0]! - b.fragmentIndices[0]! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  }
  if (b.kind === 'container') {
    return -1;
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
        left.address.chunk === right.address.chunk &&
        left.address.kind === right.address.kind &&
        left.address.row === right.address.row &&
        (left.kind === 'node' ||
          (right.kind === 'landmark' && left.landmarkKind === right.landmarkKind))
      );
    })
  );
}
