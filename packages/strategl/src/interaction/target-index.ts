import { assertBuffersAttached, check, isBufferAttached, isPlainObject } from '../guards.js';
import type { ObjectColumns } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import { validateSceneSnapshot, type ValidatedTargetData } from '../layout/validate-snapshot.js';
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

export interface TargetIndex extends ValidatedTargetData {
  readonly snapshot: SceneSnapshot;
  /** Undefined exposes the entire snapshot. Null waits for the first frame. */
  view: TargetView | null | undefined;
}

export function idAtSlot(snapshot: SceneSnapshot, slot: number): string {
  const rank = slot - snapshot.containers.length;
  const nodeCount = snapshot.nodes.length;
  return rank < 0
    ? snapshot.containers[slot]!.id
    : rank < nodeCount
      ? snapshot.nodes[rank]!.id
      : snapshot.landmarks[rank - nodeCount]!.id;
}

export function logicalParentId(snapshot: SceneSnapshot, slot: number): string | null {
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
    id = logicalParentId(index.snapshot, index.slots.get(id)!);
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

export function buildTargetIndexFromValidated(
  snapshot: SceneSnapshot,
  validated: ValidatedTargetData,
): TargetIndex {
  return {
    snapshot,
    view: undefined,
    ...validated,
  };
}

export function buildTargetIndex(snapshot: SceneSnapshot): TargetIndex {
  return buildTargetIndexFromValidated(
    snapshot,
    validateSceneSnapshot(snapshot, { targetsOnly: true }),
  );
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
  check(
    isBufferAttached(index.chunkOriginBuffers[ci]!) && isBufferAttached(tableBuf),
    'Interaction snapshot has detached geometry',
  );
}

export function assertSlotAttached(index: TargetIndex, slot: number): void {
  assertTableAttached(
    index,
    index.entityChunks[slot - index.containerCount]!,
    slot >= index.containerCount + index.nodeCount,
  );
}

export function assertChunkAttached(index: TargetIndex, ci: number): void {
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
  for (let ci = 0; ci < index.chunkOriginBuffers.length; ci++) {
    assertChunkAttached(index, ci);
  }
  assertBuffersAttached(index.checkedBuffers, 'Interaction snapshot has detached geometry');
}

export function requireTarget(index: TargetIndex, id: string): void {
  const slot = index.slots.get(id);
  check(slot !== undefined, 'Unknown interaction target');
  if (!isContainerSlot(index, slot)) {
    assertSlotAttached(index, slot);
  }
}

function containerBounds(snapshot: SceneSnapshot, fragmentIndex: number): Bounds {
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

  assertSlotAttached(index, slot);
  const entityOffset = slot - index.containerCount;
  const ci = index.entityChunks[entityOffset]!;
  const row = index.entityRows[entityOffset]!;
  const kind = entityTable(index, slot);
  const origin = index.chunkOrigins[ci]!;
  const columns = (kind === 'nodes' ? index.chunkNodes : index.chunkLandmarks)[ci]!;
  const fragmentIndex = columns.fragmentIndex[row];
  check(fragmentIndex !== undefined, 'Interaction snapshot has detached geometry');
  const { logicalContainerId: containerId, fragmentId } = snapshot.fragments[fragmentIndex]!;
  const address = Object.freeze({ chunk: ci, kind, row });
  const bounds = entityBounds(origin, columns, row);
  if (kind === 'landmarks') {
    const entityIndex = columns.entityIndex[row];
    check(entityIndex !== undefined, 'Interaction snapshot has detached geometry');
    const landmark = snapshot.landmarks[entityIndex]!;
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
): string | null {
  check(isPlainObject(hit), 'Invalid pick result');
  const worldPoint = hit.worldPoint;
  check(isPlainObject(worldPoint), 'Invalid pick result');
  check(
    hit.geometryRevision === index.snapshot.geometryRevision,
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
    const fragment = snapshot.fragments[fi];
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
  const address = hit.address;
  const face = hit.face;
  check(
    (nodeMatch || landmarkMatch) &&
      isPlainObject(address) &&
      (face === undefined || face === 'top' || face === 'uMax' || face === 'vMax'),
    'Invalid pick entity, address, or face',
  );
  const addressChunk = address.chunk;
  const addressKind = address.kind;
  const addressRow = address.row;
  const hitFragmentIndex = hit.fragmentIndex;
  const hitFragmentId = hit.fragmentId;
  const hitContainerId = hit.containerId;
  const hitLandmarkKind = kind === 'landmark' ? hit.landmarkKind : undefined;
  assertSlotAttached(index, slot);
  const entityOffset = slot - index.containerCount;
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
): HighlightTarget {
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
  const fragmentIndex = columns.fragmentIndex[row];
  check(fragmentIndex !== undefined, 'Interaction snapshot has detached geometry');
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
  const entityIndex = columns.entityIndex[row];
  check(entityIndex !== undefined, 'Interaction snapshot has detached geometry');
  const landmark = index.snapshot.landmarks[entityIndex]!;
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
    if (isContainerSlot(index, slot)) {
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
    if (deltaSlot !== undefined && !isContainerSlot(index, deltaSlot)) {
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
