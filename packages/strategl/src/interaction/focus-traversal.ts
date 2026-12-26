import { check } from '../guards.js';
import type { ObjectColumns } from '../layout/columns.js';
import { RADIX_SORT_THRESHOLD } from '../layout/packed-tree.js';
import { F64_HI_WORD, F64_LO_WORD } from '../layout/round-bounds.js';
import { assertPyramidAttached, type SceneData } from '../runtime/pyramid-view.js';
import type { CameraView } from '../viewport/camera.js';
import type { InteractionTarget } from './controller.js';
import { createFocusOrder, type FocusOrder } from './focus-order.js';
import {
  buildFocusSpatialTree,
  queryDirection,
  queryNearest,
  type FocusSpatialTree,
} from './focus-spatial.js';
import {
  assertAttached,
  assertChunkAttached,
  isPresented,
  idAtSlot,
  logicalParentId,
  type TargetView,
  type TargetIndex,
  type TargetCatalog,
} from './target-index.js';

export type FocusTargetInfo =
  | {
      readonly kind: 'node';
      readonly id: string;
      readonly containerId: string;
      readonly fragmentId: string;
      readonly selected: boolean;
      readonly level: number;
      readonly posInSet: number;
      readonly setSize: number;
      readonly childCount: number;
    }
  | {
      readonly kind: 'landmark';
      readonly id: string;
      readonly landmarkKind: string;
      readonly containerId: string;
      readonly fragmentId: string;
      readonly selected: boolean;
      readonly level: number;
      readonly posInSet: number;
      readonly setSize: number;
      readonly childCount: number;
    }
  | {
      readonly kind: 'container';
      readonly id: string;
      readonly parentId: string | null;
      readonly selected: boolean;
      readonly level: number;
      readonly posInSet: number;
      readonly setSize: number;
      readonly childCount: number;
    };

export type FocusCamera = Pick<CameraView, 'mode' | 'centerU' | 'centerV'>;
export type FocusDirection = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';
export type FocusOrderKey = '[' | ']' | 'Home' | 'End';

export interface FocusTraversal {
  /** Apply one accepted unit move to the installed direct traversal. */
  move?(rank: number): void;
  info(id: string, selected: boolean): FocusTargetInfo | null;
  byOrder(current: string | null, key: FocusOrderKey): string | null;
  byDirection(current: string | null, key: FocusDirection, camera: FocusCamera): string | null;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isFragmentBefore(index: TargetIndex, sibling: number, target: InteractionTarget): boolean {
  const frag = index.snapshot.fragments[index.primaryFragments[sibling]!]!;
  if (frag.v !== target.bounds.minV) {
    return frag.v < target.bounds.minV;
  }
  return frag.u === target.bounds.minU
    ? idAtSlot(index.snapshot, sibling) < target.id
    : frag.u < target.bounds.minU;
}

function makeEntityInfo(
  snapshot: SceneData | TargetCatalog,
  isNode: boolean,
  recordIndex: number,
  fragmentIndex: number,
  selected: boolean,
  level: number,
  posInSet: number,
  setSize: number,
): FocusTargetInfo {
  const fragment = snapshot.fragments[fragmentIndex]!;
  const { fragmentId, logicalContainerId: containerId } = fragment;
  if (isNode) {
    const node = snapshot.nodes[recordIndex]!;
    return Object.freeze({
      kind: 'node',
      id: node.id,
      containerId,
      fragmentId,
      selected,
      level,
      posInSet,
      setSize,
      childCount: 0,
    });
  }
  const landmark = snapshot.landmarks[recordIndex]!;
  return Object.freeze({
    kind: 'landmark',
    id: landmark.id,
    landmarkKind: landmark.kind,
    containerId,
    fragmentId,
    selected,
    level,
    posInSet,
    setSize,
    childCount: 0,
  });
}

function assertContainerAttached(
  index: TargetIndex,
  fragIndex: number,
  parentFragIndex: number,
): void {
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    return;
  }
  // Placement counts are owned by the installation. A vacated first
  // chunk no longer identifies a sibling or a buffer read by this lookup.
  if (index.base) {
    return;
  }
  if (index.fragmentEntityCounts[fragIndex]! > 0) {
    assertChunkAttached(index, index.fragmentMinChunk[fragIndex]!);
  }
  if (parentFragIndex >= 0 && index.fragmentEntityCounts[parentFragIndex]! > 0) {
    assertChunkAttached(index, index.fragmentMinChunk[parentFragIndex]!);
  }
}

function parentFragmentOf(index: TargetIndex, parentId: string | null): number {
  if (parentId === null) {
    return -1;
  }
  const parentSlot = index.slots.get(parentId);
  return parentSlot !== undefined && parentSlot < index.containerCount
    ? index.primaryFragments[parentSlot]!
    : -1;
}

function containerDepth(index: TargetIndex, parentId: string | null): number {
  let level = 1;
  let cursor: string | null = parentId;
  while (cursor !== null) {
    const slot = index.slots.get(cursor);
    level++;
    check(level <= index.containerCount, 'Cyclic container parent chain');
    cursor =
      slot !== undefined && slot < index.containerCount ? logicalParentId(index, slot) : null;
  }
  return level;
}

// A focused item can need fresh ARIA metadata on every pan. Count only
// presented siblings here. Sorting and spatial search stay lazy until a key.
function presentedInfo(
  index: TargetIndex,
  view: TargetView,
  target: InteractionTarget,
  selected: boolean,
): FocusTargetInfo {
  const { snapshot, containerCount, nodeCount } = index;
  const slot = index.slots.get(target.id)!;
  const parent = view.parent(slot);
  const container = target.kind === 'container';
  // Host lookups already use accepted rows. Until the frame commits, rank
  // the moved node at its displayed corner, as either target or sibling.
  const previous = index.storage === 'snapshot' ? index.previousPlacement : undefined;
  const { minU, minV } = previous?.rank === slot - containerCount ? previous.bounds : target.bounds;
  let childCount = 0;
  let posInSet = 1;
  let setSize = 0;
  let level = 1;
  for (let ancestor = parent; ancestor >= 0; ancestor = view.parent(ancestor)) {
    level++;
    check(level <= index.containerCount + 1, 'Cyclic container parent chain');
  }
  let lastChunk = -1;
  for (let i = 0; i < view.slots.length; i++) {
    const sibling = view.slots[i]!;
    const owner = view.parent(sibling);
    if (owner === slot) {
      childCount++;
    }
    if (owner !== parent) {
      continue;
    }
    setSize++;
    if (sibling === slot) {
      continue;
    }
    if (sibling < containerCount) {
      if (container && isFragmentBefore(index, sibling, target)) {
        posInSet++;
      }
    } else if (container) {
      posInSet++;
    } else {
      const rank = sibling - containerCount;
      let u: number;
      let v: number;
      if (rank === previous?.rank) {
        u = previous.bounds.minU;
        v = previous.bounds.minV;
      } else {
        const chunkIndex = index.entityChunks[rank]!;
        if (chunkIndex !== lastChunk) {
          assertChunkAttached(index, chunkIndex);
          lastChunk = chunkIndex;
        }
        const chunk = snapshot.chunks[chunkIndex]!;
        const columns = rank < nodeCount ? chunk.nodes : chunk.landmarks;
        const row = index.entityRows[rank]!;
        v = chunk.origin[1]! + columns.v[row]!;
        u = chunk.origin[0]! + columns.u[row]!;
      }
      if (
        v < minV ||
        (v === minV && (u < minU || (u === minU && idAtSlot(snapshot, sibling) < target.id)))
      ) {
        posInSet++;
      }
    }
  }
  if (container) {
    if (!index.peak) {
      assertContainerAttached(
        index,
        index.primaryFragments[slot]!,
        parent >= 0 ? index.primaryFragments[parent]! : -1,
      );
    }
    return Object.freeze({
      kind: 'container',
      id: target.id,
      parentId: target.parentId,
      selected,
      level,
      posInSet,
      setSize,
      childCount,
    });
  }
  const rank = slot - containerCount;
  if (!index.peak) {
    assertChunkAttached(index, index.entityChunks[rank]!);
  }
  return makeEntityInfo(
    snapshot,
    rank < nodeCount,
    rank < nodeCount ? rank : rank - nodeCount,
    index.primaryFragments[parent]!,
    selected,
    level,
    posInSet,
    setSize,
  );
}

/**
 * Computes exact tree metadata for one already-resolved target without building
 * the full FocusTraversal table. Uses TargetIndex fragment counts and chunk ranges
 * so container lookups are O(C) with zero chunk scans and entity lookups scan only
 * the chunks overlapped by their fragment.
 */
export function focusTargetInfo(
  index: TargetIndex,
  target: InteractionTarget,
  selected: boolean,
): FocusTargetInfo | null {
  if (!isPresented(index.view, target.id)) {
    return null;
  }
  if (index.view) {
    return presentedInfo(index, index.view, target, selected);
  }
  check(index.storage === 'snapshot' && target.storage === 'snapshot', 'Expected a full scene');
  const { snapshot } = index;

  if (target.kind === 'container') {
    const targetFragIndex = target.fragmentIndices[0]!;
    const slot = index.slots.get(target.id)!;
    const parentId = target.parentId;
    const parentFragIndex = parentFragmentOf(index, parentId);
    let siblingContainers = 0;
    let beforeContainers = 0;
    let childContainers = 0;

    for (let ci = 0; ci < index.containerCount; ci++) {
      const parent = logicalParentId(index, ci);
      if (parent === target.id) {
        childContainers++;
      }
      if (parent !== parentId) {
        continue;
      }
      siblingContainers++;
      if (ci !== slot && isFragmentBefore(index, ci, target)) {
        beforeContainers++;
      }
    }

    assertContainerAttached(index, targetFragIndex, parentFragIndex);
    const childEntities = index.fragmentEntityCounts[targetFragIndex]!;
    const parentDirectEntities =
      parentFragIndex >= 0 ? index.fragmentEntityCounts[parentFragIndex]! : 0;

    return Object.freeze({
      kind: 'container',
      id: target.id,
      parentId,
      selected,
      level: containerDepth(index, parentId),
      posInSet: parentDirectEntities + beforeContainers + 1,
      setSize: parentDirectEntities + siblingContainers,
      childCount: childEntities + childContainers,
    });
  }

  check(target.address !== null, 'Expected a resident target');
  const slot = index.slots.get(target.id);
  check(slot !== undefined && slot >= index.containerCount, 'Expected a resident target');
  const rank = slot - index.containerCount;
  const isNode = rank < index.nodeCount;
  const targetChunkIndex = index.entityChunks[rank]!;
  const targetRow = index.entityRows[rank]!;
  assertChunkAttached(index, targetChunkIndex);
  const targetChunk = snapshot.chunks[targetChunkIndex]!;
  const targetColumns = isNode ? targetChunk.nodes : targetChunk.landmarks;
  const targetOrigin = targetChunk.origin;
  const recordIndex = targetColumns.entityIndex[targetRow]!;
  const previous = index.previousPlacement;
  const targetU =
    previous?.rank === rank ? previous.bounds.minU : targetOrigin[0]! + targetColumns.u[targetRow]!;
  const targetV =
    previous?.rank === rank ? previous.bounds.minV : targetOrigin[1]! + targetColumns.v[targetRow]!;
  const targetFragIndex = target.fragmentIndex;

  const minChunk = index.fragmentMinChunk[targetFragIndex]!;
  const maxChunk = index.fragmentMaxChunk[targetFragIndex]!;
  let directEntities = 0;
  let beforeEntities = 0;
  for (let ci = minChunk; ci <= maxChunk; ci++) {
    assertChunkAttached(index, ci);
    const chunk = snapshot.chunks[ci]!;
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    scanSiblings(chunk.nodes, index.chunkNodeCounts[ci]!, 'nodes', ou, ov);
    scanSiblings(chunk.landmarks, index.chunkLandmarkCounts[ci]!, 'landmarks', ou, ov);
  }
  check(
    directEntities === index.fragmentEntityCounts[targetFragIndex]!,
    'Unexpected scene entity count',
  );

  let childContainers = 0;
  for (let i = 0; i < index.containerCount; i++) {
    if (logicalParentId(index, i) === target.containerId) {
      childContainers++;
    }
  }
  const containerSlot = index.slots.get(target.containerId);
  const containerParentId =
    containerSlot !== undefined && containerSlot < index.containerCount
      ? logicalParentId(index, containerSlot)
      : null;

  const level = containerDepth(index, containerParentId) + 1;
  const posInSet = beforeEntities + 1;
  const setSize = directEntities + childContainers;
  return makeEntityInfo(
    snapshot,
    target.kind === 'node',
    recordIndex,
    targetFragIndex,
    selected,
    level,
    posInSet,
    setSize,
  );

  function scanSiblings(
    columns: ObjectColumns,
    count: number,
    table: 'nodes' | 'landmarks',
    ou: number,
    ov: number,
  ): void {
    const fragIndices = columns.fragmentIndex;
    const us = columns.u;
    const vs = columns.v;
    for (let row = 0; row < count; row++) {
      if (fragIndices[row] !== targetFragIndex) {
        continue;
      }
      directEntities++;
      const prevBounds =
        table === 'nodes' && previous !== undefined && previous.rank === columns.entityIndex[row]
          ? previous.bounds
          : undefined;
      const v = prevBounds ? prevBounds.minV : ov + vs[row]!;
      if (v < targetV) {
        beforeEntities++;
        continue;
      }
      if (v > targetV) {
        continue;
      }
      const u = prevBounds ? prevBounds.minU : ou + us[row]!;
      if (u < targetU) {
        beforeEntities++;
        continue;
      }
      if (u === targetU) {
        const record = snapshot[table][columns.entityIndex[row]!];
        check(record !== undefined, 'Invalid scene entity or fragment index');
        if (record.id < target.id) {
          beforeEntities++;
        }
      }
    }
  }
}

/**
 * Stable 8-bit LSD radix sort by finite Float64 value (with -0 normalized to +0)
 * using monotonic IEEE-754 sign-magnitude bit flipping.
 */
function radixSortByFloat64(
  slice: Uint32Array,
  bits: Uint32Array,
  scratch: Uint32Array,
  counts: Uint32Array,
): void {
  const n = slice.length;
  let src = slice;
  let dst = scratch;
  for (let pass = 0; pass < 8; pass++) {
    const isHi = pass >= 4;
    const wordOffset = isHi ? F64_HI_WORD : F64_LO_WORD;
    const shift = (pass & 3) * 8;
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const slot = src[i]!;
      const hi = bits[slot * 2 + F64_HI_WORD]!;
      const raw = bits[slot * 2 + wordOffset]!;
      const mask = hi >> 31;
      const keyWord = isHi ? raw ^ (mask | 0x80000000) : raw ^ mask;
      counts[(keyWord >>> shift) & 0xff]!++;
    }
    let uniform = false;
    let sum = 0;
    for (let b = 0; b < 256; b++) {
      const c = counts[b]!;
      if (c === n) {
        uniform = true;
        break;
      }
      counts[b] = sum;
      sum += c;
    }
    if (uniform) {
      continue;
    }
    for (let i = 0; i < n; i++) {
      const slot = src[i]!;
      const hi = bits[slot * 2 + F64_HI_WORD]!;
      const raw = bits[slot * 2 + wordOffset]!;
      const mask = hi >> 31;
      const keyWord = isHi ? raw ^ (mask | 0x80000000) : raw ^ mask;
      dst[counts[(keyWord >>> shift) & 0xff]!++] = slot;
    }
    const next = src;
    src = dst;
    dst = next;
  }
  if (src !== slice) {
    slice.set(src.subarray(0, n));
  }
}

function sortByCoordPair(
  slice: Uint32Array,
  us: Float64Array,
  vs: Float64Array,
  uBits: Uint32Array,
  vBits: Uint32Array,
  idOf: (slot: number) => string,
  scratch: Uint32Array,
  counts: Uint32Array,
): void {
  const n = slice.length;
  if (n <= 1) {
    return;
  }
  if (n < RADIX_SORT_THRESHOLD) {
    for (let i = 1; i < n; i++) {
      const slot = slice[i]!;
      const v = vs[slot]!;
      const u = us[slot]!;
      let id: string | undefined;
      let j = i - 1;
      while (j >= 0) {
        const prev = slice[j]!;
        const pv = vs[prev]!;
        if (pv < v) {
          break;
        }
        if (pv === v) {
          const pu = us[prev]!;
          if (pu < u) {
            break;
          }
          if (pu === u) {
            id ??= idOf(slot);
            if (idOf(prev) <= id) {
              break;
            }
          }
        }
        slice[j + 1] = prev;
        j--;
      }
      slice[j + 1] = slot;
    }
    return;
  }

  radixSortByFloat64(slice, uBits, scratch, counts);
  radixSortByFloat64(slice, vBits, scratch, counts);

  // Resolve exact (v, u) ties by ID; only coincident runs pay string comparison cost.
  let i = 0;
  while (i < n) {
    const first = slice[i]!;
    const v = vs[first]!;
    const u = us[first]!;
    let runEnd = i + 1;
    while (runEnd < n && vs[slice[runEnd]!] === v && us[slice[runEnd]!] === u) {
      runEnd++;
    }
    const runLen = runEnd - i;
    if (runLen > 1) {
      if (runLen < 32) {
        for (let k = i + 1; k < runEnd; k++) {
          const slot = slice[k]!;
          const id = idOf(slot);
          let j = k - 1;
          while (j >= i && idOf(slice[j]!) > id) {
            slice[j + 1] = slice[j]!;
            j--;
          }
          slice[j + 1] = slot;
        }
      } else {
        slice.subarray(i, runEnd).sort((a, b) => compareId(idOf(a), idOf(b)));
      }
    }
    i = runEnd;
  }
}

interface FocusPreorderTables {
  readonly orderBySlot: Uint32Array;
  readonly slotByOrder: Uint32Array;
  readonly centers: Float64Array;
  readonly containerEntries: Uint32Array;
  readonly containerLevels: Uint32Array;
  readonly containerPosInSets: Uint32Array;
  readonly containerSetSizes: Uint32Array;
  readonly childCounts: Uint32Array;
  readonly subtreeEnds: Uint32Array;
  readonly subtreeHasEntities: Uint8Array;
}

/** Dense indices keep lookup and spatial tables proportional to the displayed set. */
interface FocusSlots {
  readonly count: number;
  readonly containerCount: number;
  resident(local: number): number;
  local(resident: number): number | undefined;
  parent(local: number): number;
}

function focusSlots(index: TargetIndex): FocusSlots {
  const { view } = index;
  if (view === undefined) {
    // The full scene already numbers containers first.
    assertAttached(index);
    return {
      count: index.slots.size,
      containerCount: index.containerCount,
      resident: (slot) => slot,
      local: (slot) => slot,
      parent(slot) {
        const id = logicalParentId(index, slot);
        return id === null ? -1 : index.slots.get(id)!;
      },
    };
  }
  const count = view?.slots.length ?? 0;
  const resident = new Uint32Array(count);
  const local = new Map<number, number>();
  let containerCount = 0;
  let end = count;
  for (let i = 0; i < count; i++) {
    const slot = view!.slots[i]!;
    const position = slot < index.containerCount ? containerCount++ : --end;
    resident[position] = slot;
    local.set(slot, position);
  }
  return {
    count,
    containerCount,
    resident: (position) => resident[position]!,
    local: (slot) => local.get(slot),
    parent(position) {
      const parent = view!.parent(resident[position]!);
      return parent < 0 ? -1 : local.get(parent)!;
    },
  };
}

/** Direct placement builds once at installation. Other views stay lazy until navigation. */
export function buildFocusTraversal(index: TargetIndex): FocusTraversal {
  const slots = focusSlots(index);
  const { tables, entityOrders } = buildFocusPreorder(index, slots);
  const { centers, containerEntries, orderBySlot, slotByOrder } = tables;
  const order =
    index.storage === 'snapshot' && index.base && index.view === undefined
      ? createFocusOrder(index, orderBySlot, centers, (entry) =>
          findParentContainerOrder(containerEntries, entry),
        )
      : undefined;
  const entityTree = buildFocusSpatialTree(
    entityOrders,
    centers,
    order && index.storage === 'snapshot'
      ? {
          origins: index.chunkOrigins,
          chunk: (entry) => index.entityChunks[slotByOrder[entry]! - index.containerCount]!,
          position: order.position,
        }
      : undefined,
  );
  const containerTree = buildFocusSpatialTree(containerEntries, centers);
  return createFocusTraversal(index, slots, tables, entityTree, containerTree, order);
}

interface SortedBranchMembers {
  readonly roots: Uint32Array;
  readonly childContainerStarts: Uint32Array;
  readonly childContainers: Uint32Array;
  readonly branchEntityStarts: Uint32Array;
  readonly branchEntities: Uint32Array;
}

/**
 * Builds and sorts the CSR child-container and entity lists in a separate frame so
 * temporary sort key and scratch typed arrays become GC-eligible before DFS allocates
 * the retained preorder tables.
 */
function sortBranchMembers(index: TargetIndex, slots: FocusSlots): SortedBranchMembers {
  const { snapshot, nodeCount } = index;
  const previous = index.storage === 'snapshot' ? index.previousPlacement : undefined;
  const { count, containerCount } = slots;
  const objectCount = count - containerCount;
  const branchEntityStarts = new Uint32Array(containerCount + 1);
  const childContainerStarts = new Uint32Array(containerCount + 1);
  let rootCount = 0;
  for (let slot = 0; slot < count; slot++) {
    const parent = slots.parent(slot);
    if (parent < 0) {
      rootCount++;
    } else if (slot < containerCount) {
      childContainerStarts[parent + 1]!++;
    } else {
      branchEntityStarts[parent + 1]!++;
    }
  }

  let maxSlice = rootCount;
  let needsContainerSort = rootCount > 1;
  for (let ci = 0; ci < containerCount; ci++) {
    const children = childContainerStarts[ci + 1]!;
    needsContainerSort ||= children > 1;
    maxSlice = Math.max(maxSlice, children, branchEntityStarts[ci + 1]!);
    childContainerStarts[ci + 1]! += childContainerStarts[ci]!;
    branchEntityStarts[ci + 1]! += branchEntityStarts[ci]!;
  }
  const childContainerCursors = childContainerStarts.slice(0, containerCount);
  const childContainers = new Uint32Array(containerCount - rootCount);
  const roots = new Uint32Array(rootCount);
  let rootCursor = 0;
  for (let ci = 0; ci < containerCount; ci++) {
    const parent = slots.parent(ci);
    if (parent < 0) {
      roots[rootCursor++] = ci;
    } else {
      childContainers[childContainerCursors[parent]!++] = ci;
    }
  }

  const branchEntityCursors = branchEntityStarts.slice(0, containerCount);
  const branchEntities = new Uint32Array(objectCount);
  const eU = new Float64Array(objectCount);
  const eV = new Float64Array(objectCount);
  let lastChunk = -1;
  for (let i = 0; i < objectCount; i++) {
    const parent = slots.parent(containerCount + i);
    branchEntities[branchEntityCursors[parent]!++] = i;
    // The compact overview contains at most one object, so it has no sort peers.
    if (index.peak) {
      continue;
    }
    const rank = slots.resident(containerCount + i) - index.containerCount;
    const ci = index.entityChunks[rank]!;
    if (index.view && ci !== lastChunk) {
      assertChunkAttached(index, ci);
      lastChunk = ci;
    }
    if (previous !== undefined && rank === previous.rank) {
      const u = previous.bounds.minU;
      const v = previous.bounds.minV;
      eU[i] = u === 0 ? 0 : u;
      eV[i] = v === 0 ? 0 : v;
      continue;
    }
    const chunk = snapshot.chunks[ci]!;
    const columns = rank < nodeCount ? chunk.nodes : chunk.landmarks;
    const row = index.entityRows[rank]!;
    const u = chunk.origin[0]! + columns.u[row]!;
    const v = chunk.origin[1]! + columns.v[row]!;
    eU[i] = u === 0 ? 0 : u;
    eV[i] = v === 0 ? 0 : v;
  }

  const sortScratch = new Uint32Array(maxSlice >= RADIX_SORT_THRESHOLD ? maxSlice : 0);
  const radixCounts = new Uint32Array(maxSlice >= RADIX_SORT_THRESHOLD ? 256 : 0);

  if (needsContainerSort) {
    const cU = new Float64Array(containerCount);
    const cV = new Float64Array(containerCount);
    for (let ci = 0; ci < containerCount; ci++) {
      const fi = index.primaryFragments[slots.resident(ci)]!;
      const frag = snapshot.fragments[fi]!;
      cU[ci] = frag.u === 0 ? 0 : frag.u;
      cV[ci] = frag.v === 0 ? 0 : frag.v;
    }
    const cUBits = new Uint32Array(cU.buffer);
    const cVBits = new Uint32Array(cV.buffer);
    const containerIdOf = (ci: number): string => idAtSlot(snapshot, slots.resident(ci));
    sortByCoordPair(roots, cU, cV, cUBits, cVBits, containerIdOf, sortScratch, radixCounts);
    for (let ci = 0; ci < containerCount; ci++) {
      const cStart = childContainerStarts[ci]!;
      const cEnd = childContainerStarts[ci + 1]!;
      if (cEnd - cStart > 1) {
        sortByCoordPair(
          childContainers.subarray(cStart, cEnd),
          cU,
          cV,
          cUBits,
          cVBits,
          containerIdOf,
          sortScratch,
          radixCounts,
        );
      }
    }
  }

  const eUBits = new Uint32Array(eU.buffer);
  const eVBits = new Uint32Array(eV.buffer);
  const entityIdOf = (slot: number): string =>
    idAtSlot(snapshot, slots.resident(containerCount + slot));
  for (let ci = 0; ci < containerCount; ci++) {
    const eStart = branchEntityStarts[ci]!;
    const eEnd = branchEntityStarts[ci + 1]!;
    if (eEnd - eStart > 1) {
      sortByCoordPair(
        branchEntities.subarray(eStart, eEnd),
        eU,
        eV,
        eUBits,
        eVBits,
        entityIdOf,
        sortScratch,
        radixCounts,
      );
    }
  }

  return { roots, childContainerStarts, childContainers, branchEntityStarts, branchEntities };
}

function buildFocusPreorder(
  index: TargetIndex,
  slots: FocusSlots,
): {
  readonly tables: FocusPreorderTables;
  readonly entityOrders: Uint32Array;
} {
  const { roots, childContainerStarts, childContainers, branchEntityStarts, branchEntities } =
    sortBranchMembers(index, slots);
  const { snapshot, nodeCount } = index;
  const previous = index.storage === 'snapshot' ? index.previousPlacement : undefined;
  const { count, containerCount } = slots;
  const objectCount = count - containerCount;

  // Compact retained arrays: bidirectional slot/order permutation + centers + O(C) metadata.
  const orderBySlot = new Uint32Array(count);
  const slotByOrder = new Uint32Array(count);
  const centers = new Float64Array(count * 3);
  const containerEntries = new Uint32Array(containerCount);
  const containerLevels = new Uint32Array(containerCount);
  const containerPosInSets = new Uint32Array(containerCount);
  const containerSetSizes = new Uint32Array(containerCount);
  const childCounts = new Uint32Array(containerCount);
  const subtreeEnds = new Uint32Array(containerCount);
  const subtreeHasEntities = new Uint8Array(containerCount);
  const entityOrders = new Uint32Array(objectCount);

  let written = 0;
  let writtenContainers = 0;
  let writtenEntities = 0;
  const pendingBranch: number[] = [];
  const pendingLevel: number[] = [];
  const pendingPos: number[] = [];
  const pendingSetSize: number[] = [];
  const openBranches: number[] = [];
  const openEntityStarts: number[] = [];
  enqueue(roots, 0, roots.length, 1, 0);

  while (pendingBranch.length > 0) {
    const ci = pendingBranch.pop()!;
    const level = pendingLevel.pop()!;
    const posInSet = pendingPos.pop()!;
    const setSize = pendingSetSize.pop()!;
    while (openBranches.length >= level) {
      const closed = openBranches.pop()!;
      subtreeEnds[closed] = written;
      subtreeHasEntities[closed] = writtenEntities > openEntityStarts.pop()! ? 1 : 0;
    }

    openBranches.push(ci);
    openEntityStarts.push(writtenEntities);
    const fi = index.primaryFragments[slots.resident(ci)]!;
    const fragment = snapshot.fragments[fi]!;
    const eStart = branchEntityStarts[ci]!;
    const eEnd = branchEntityStarts[ci + 1]!;
    const cStart = childContainerStarts[ci]!;
    const cEnd = childContainerStarts[ci + 1]!;
    const directEntityCount = eEnd - eStart;
    const childCount = directEntityCount + (cEnd - cStart);

    containerLevels[ci] = level;
    containerPosInSets[ci] = posInSet;
    containerSetSizes[ci] = setSize;
    childCounts[ci] = childCount;
    containerEntries[writtenContainers++] = written;
    writeEntry(ci, fragment.u + fragment.spanU * 0.5, fragment.v + fragment.spanV * 0.5, 0);

    for (let i = eStart; i < eEnd; i++) {
      const slot = branchEntities[i]!;
      entityOrders[writtenEntities++] = written;
      if (index.peak) {
        const { u, v, spanU, spanV, heightEnvelope } = index.peak;
        writeEntry(containerCount + slot, u + spanU * 0.5, v + spanV * 0.5, heightEnvelope * 0.5);
        continue;
      }
      const rank = slots.resident(containerCount + slot) - index.containerCount;
      if (previous !== undefined && rank === previous.rank) {
        const { minU, maxU, minV, maxV, minZ, maxHeightZ } = previous.bounds;
        writeEntry(
          containerCount + slot,
          minU + (maxU - minU) * 0.5,
          minV + (maxV - minV) * 0.5,
          minZ + (maxHeightZ - minZ) * 0.5,
        );
        continue;
      }
      const chunk = snapshot.chunks[index.entityChunks[rank]!]!;
      const row = index.entityRows[rank]!;
      const cols = rank < nodeCount ? chunk.nodes : chunk.landmarks;
      const origin = chunk.origin;
      writeEntry(
        containerCount + slot,
        origin[0]! + cols.u[row]! + cols.spanU[row]! * 0.5,
        origin[1]! + cols.v[row]! + cols.spanV[row]! * 0.5,
        cols.baseZ[row]! + cols.heightEnvelope[row]! * 0.5,
      );
    }
    enqueue(childContainers, cStart, cEnd, level + 1, directEntityCount);
  }
  for (let i = 0; i < openBranches.length; i++) {
    const closed = openBranches[i]!;
    subtreeEnds[closed] = written;
    subtreeHasEntities[closed] = writtenEntities > openEntityStarts[i]! ? 1 : 0;
  }
  check(written === count, 'Cyclic container parent chain');

  return {
    tables: {
      orderBySlot,
      slotByOrder,
      centers,
      containerEntries,
      containerLevels,
      containerPosInSets,
      containerSetSizes,
      childCounts,
      subtreeEnds,
      subtreeHasEntities,
    },
    entityOrders,
  };

  function enqueue(
    children: Uint32Array,
    start: number,
    end: number,
    level: number,
    positionsTaken: number,
  ): void {
    const childLen = end - start;
    const total = positionsTaken + childLen;
    for (let i = end - 1; i >= start; i--) {
      pendingBranch.push(children[i]!);
      pendingLevel.push(level);
      pendingPos.push(positionsTaken + (i - start) + 1);
      pendingSetSize.push(total);
    }
  }

  function writeEntry(targetSlot: number, u: number, v: number, z: number): void {
    const idx = written++;
    orderBySlot[targetSlot] = idx;
    slotByOrder[idx] = targetSlot;
    centers[idx * 3] = u;
    centers[idx * 3 + 1] = v;
    centers[idx * 3 + 2] = z;
  }
}

function findParentContainerOrder(containerEntries: Uint32Array, idx: number): number {
  let lo = 0;
  let hi = containerEntries.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (containerEntries[mid]! < idx) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return containerEntries[lo]!;
}

function createFocusTraversal(
  index: TargetIndex,
  slots: FocusSlots,
  {
    orderBySlot,
    slotByOrder,
    centers,
    containerEntries,
    containerLevels,
    containerPosInSets,
    containerSetSizes,
    childCounts,
    subtreeEnds,
    subtreeHasEntities,
  }: FocusPreorderTables,
  entityTree: FocusSpatialTree,
  containerTree: FocusSpatialTree,
  positions: FocusOrder | undefined,
): FocusTraversal {
  const { snapshot, nodeCount } = index;
  const { containerCount, count } = slots;
  return { info, byOrder, byDirection, ...(positions && { move }) };

  function move(rank: number): void {
    const ci = index.entityChunks[rank]!;
    assertChunkAttached(index, ci);
    const { nodes, origin } = snapshot.chunks[ci]!;
    const row = index.entityRows[rank]!;
    const entry = orderBySlot[containerCount + rank]!;
    positions!.move(entry, origin[0]! + nodes.u[row]! + 0.5, origin[1]! + nodes.v[row]! + 0.5);
    entityTree.move?.(entry);
  }

  function idAt(order: number): string {
    return idAtSlot(snapshot, slots.resident(slotByOrder[order]!));
  }

  function slotOf(id: string | null): number | undefined {
    const resident = id === null ? undefined : index.slots.get(id);
    return resident === undefined ? undefined : slots.local(resident);
  }

  function info(id: string, selected: boolean): FocusTargetInfo | null {
    const slot = slotOf(id);
    if (slot === undefined) {
      return null;
    }
    const resident = slots.resident(slot);
    if (slot < containerCount) {
      const parentId = logicalParentId(index, resident);
      assertContainerAttached(
        index,
        index.primaryFragments[resident]!,
        parentFragmentOf(index, parentId),
      );
      return Object.freeze({
        kind: 'container',
        id,
        parentId,
        selected,
        level: containerLevels[slot]!,
        posInSet: containerPosInSets[slot]!,
        setSize: containerSetSizes[slot]!,
        childCount: childCounts[slot]!,
      });
    }
    const order = orderBySlot[slot]!;
    const parentEntry = findParentContainerOrder(containerEntries, order);
    const parentCi = slotByOrder[parentEntry]!;
    const rank = resident - index.containerCount;
    if (!index.peak) {
      assertChunkAttached(index, index.entityChunks[rank]!);
    }
    return makeEntityInfo(
      snapshot,
      rank < nodeCount,
      rank < nodeCount ? rank : rank - nodeCount,
      index.primaryFragments[slots.resident(parentCi)]!,
      selected,
      containerLevels[parentCi]! + 1,
      (positions ? positions.position(order) : order) - parentEntry,
      childCounts[parentCi]!,
    );
  }

  function byOrder(current: string | null, key: FocusOrderKey): string | null {
    if (count === 0) {
      return null;
    }
    const slot = slotOf(current);
    const entry = slot === undefined ? undefined : orderBySlot[slot];
    const order = positions && entry !== undefined ? positions.position(entry) : entry;
    const last = count - 1;
    let next: number;
    switch (key) {
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      case ']':
        next = order === undefined ? 0 : Math.min(last, order + 1);
        break;
      case '[':
        next = order === undefined ? last : Math.max(0, order - 1);
        break;
    }
    return idAt(positions ? positions.at(next) : next);
  }

  function byDirection(
    current: string | null,
    key: FocusDirection,
    camera: FocusCamera,
  ): string | null {
    if (count === 0) {
      return null;
    }
    const slot = slotOf(current);
    const order = slot === undefined ? undefined : orderBySlot[slot];
    const iso = camera.mode === 'isometric';
    if (order === undefined) {
      const tree = entityTree.leafOrder.length > 0 ? entityTree : containerTree;
      const match = queryNearest(tree, centers, camera.centerU, camera.centerV, 0, iso, 0, count);
      return match >= 0 ? idAt(match) : null;
    }

    const u = centers[order * 3]!;
    const v = centers[order * 3 + 1]!;
    const z = centers[order * 3 + 2]!;
    const isContainer = slot! < containerCount;
    const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
    const sign = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
    const weight = iso ? 4 : 2;
    const match = queryDirection(
      isContainer ? containerTree : entityTree,
      centers,
      u,
      v,
      z,
      iso,
      horizontal,
      sign,
      weight,
      0,
      count,
    );
    if (match >= 0) {
      return idAt(match);
    }
    if (!isContainer || subtreeHasEntities[slot!] === 0) {
      return current;
    }
    const end = subtreeEnds[slot!]!;
    const child = queryDirection(
      entityTree,
      centers,
      u,
      v,
      z,
      iso,
      horizontal,
      sign,
      weight,
      order + 1,
      end,
    );
    if (child >= 0) {
      return idAt(child);
    }
    const fallback = queryNearest(entityTree, centers, u, v, z, iso, order + 1, end);
    return fallback >= 0 ? idAt(fallback) : current;
  }
}
