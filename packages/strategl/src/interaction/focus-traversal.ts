import { check } from '../guards.js';
import type { ObjectColumns } from '../layout/columns.js';
import { RADIX_SORT_THRESHOLD } from '../layout/packed-tree.js';
import { F64_HI_WORD, F64_LO_WORD } from '../layout/round-bounds.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import type { CameraView } from '../viewport/camera.js';
import type { InteractionTarget } from './controller.js';
import {
  buildFocusSpatialTree,
  queryDirection,
  queryNearest,
  type FocusSpatialTree,
} from './focus-spatial.js';
import {
  assertChunkAttached,
  isPresented,
  regionForSlot,
  type TargetIndex,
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
  info(id: string, selected: boolean): FocusTargetInfo | null;
  byOrder(current: string | null, key: FocusOrderKey): string | null;
  byDirection(current: string | null, key: FocusDirection, camera: FocusCamera): string | null;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isFragmentBefore(
  frag: { readonly u: number; readonly v: number },
  id: string,
  targetFrag: { readonly u: number; readonly v: number },
  targetId: string,
): boolean {
  if (frag.v !== targetFrag.v) {
    return frag.v < targetFrag.v;
  }
  if (frag.u !== targetFrag.u) {
    return frag.u < targetFrag.u;
  }
  return id < targetId;
}

function makeEntityInfo(
  snapshot: SceneSnapshot,
  isNode: boolean,
  recordIndex: number,
  fragmentIndex: number,
  selected: boolean,
  level: number,
  posInSet: number,
  setSize: number,
): FocusTargetInfo {
  const { fragmentId, logicalContainerId: containerId } = snapshot.fragments[fragmentIndex]!;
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
  const containers = index.snapshot.containers;
  let level = 1;
  let cursor: string | null = parentId;
  while (cursor !== null) {
    const slot = index.slots.get(cursor);
    level++;
    check(level <= containers.length, 'Cyclic container parent chain');
    cursor = slot !== undefined && slot < index.containerCount ? containers[slot]!.parentId : null;
  }
  return level;
}

function visibleChildCount(index: TargetIndex, id: string, count: number): number {
  const peak = index.view?.peak(id);
  return peak === undefined ? count : peak === null ? 0 : 1;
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
  const { snapshot } = index;

  if (target.kind === 'container') {
    const targetFragIndex = target.fragmentIndices[0]!;
    const targetFrag = snapshot.fragments[targetFragIndex]!;
    const parentId = target.parentId;
    const parentFragIndex = parentFragmentOf(index, parentId);
    let siblingContainers = 0;
    let beforeContainers = 0;
    let childContainers = 0;

    for (let ci = 0; ci < snapshot.containers.length; ci++) {
      const other = snapshot.containers[ci]!;
      if (other.parentId === target.id) {
        childContainers++;
      }
      if (other.parentId !== parentId) {
        continue;
      }
      siblingContainers++;
      if (other.id !== target.id) {
        const frag = snapshot.fragments[index.primaryFragments[ci]!]!;
        if (isFragmentBefore(frag, other.id, targetFrag, target.id)) {
          beforeContainers++;
        }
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
      childCount: visibleChildCount(index, target.id, childEntities + childContainers),
    });
  }

  assertChunkAttached(index, target.address.chunk);
  const targetChunk = snapshot.chunks[target.address.chunk]!;
  const targetColumns = targetChunk[target.address.kind];
  const targetRow = target.address.row;
  const recordIndex = targetColumns.entityIndex[targetRow]!;
  const region = index.view?.collapsedAncestor(target.id);
  if (region !== undefined) {
    const owner = index.slots.get(region)!;
    return makeEntityInfo(
      snapshot,
      target.kind === 'node',
      recordIndex,
      index.primaryFragments[owner]!,
      selected,
      containerDepth(index, snapshot.containers[owner]!.parentId) + 1,
      1,
      1,
    );
  }
  const targetU = targetChunk.origin[0]! + targetColumns.u[targetRow]!;
  const targetV = targetChunk.origin[1]! + targetColumns.v[targetRow]!;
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
    scanSiblings(chunk.nodes, index.chunkNodeCounts[ci]!, snapshot.nodes, ou, ov);
    scanSiblings(chunk.landmarks, index.chunkLandmarkCounts[ci]!, snapshot.landmarks, ou, ov);
  }
  check(
    directEntities === index.fragmentEntityCounts[targetFragIndex]!,
    'Unexpected scene entity count',
  );

  let childContainers = 0;
  for (let i = 0; i < snapshot.containers.length; i++) {
    if (snapshot.containers[i]!.parentId === target.containerId) {
      childContainers++;
    }
  }
  const containerSlot = index.slots.get(target.containerId);
  const containerParentId =
    containerSlot !== undefined && containerSlot < index.containerCount
      ? snapshot.containers[containerSlot]!.parentId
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
    records: readonly { readonly id: string }[],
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
      const v = ov + vs[row]!;
      if (v < targetV) {
        beforeEntities++;
        continue;
      }
      if (v > targetV) {
        continue;
      }
      const u = ou + us[row]!;
      if (u < targetU) {
        beforeEntities++;
        continue;
      }
      if (u === targetU) {
        const record = records[columns.entityIndex[row]!];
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

/** Build from a validated TargetIndex (shared with InteractionController). */
export function buildFocusTraversal(index: TargetIndex): FocusTraversal {
  const { tables, entityOrders } = buildFocusPreorder(index);
  const regions = index.view?.regionByFragment;
  const regionAt =
    regions && ((order: number) => regionForSlot(index, regions, tables.slotByOrder[order]!));
  const entityTree = buildFocusSpatialTree(entityOrders, tables.centers, regionAt);
  // Reuse the sort input for the inverse permutation. Small flat trees use
  // the input directly and have no internal buckets to prune.
  const leafByEntity = regions && entityTree.leafOrder !== entityOrders ? entityOrders : undefined;
  if (leafByEntity) {
    for (let i = 0; i < entityTree.leafOrder.length; i++) {
      const slot = tables.slotByOrder[entityTree.leafOrder[i]!]!;
      leafByEntity[slot - index.containerCount] = i;
    }
  }
  const containerTree = buildFocusSpatialTree(tables.containerEntries, tables.centers, regionAt);
  return createFocusTraversal(index, tables, entityTree, containerTree, leafByEntity);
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
function sortBranchMembers(index: TargetIndex): SortedBranchMembers {
  const { snapshot, containerCount, nodeCount } = index;
  const objectCount = nodeCount + snapshot.landmarks.length;

  // Map every primary fragment to its container slot and prefix-sum CSR entity ranges.
  const branchByFragment = new Uint32Array(containerCount);
  const branchEntityStarts = new Uint32Array(containerCount + 1);
  let maxSlice = 0;
  for (let ci = 0; ci < containerCount; ci++) {
    const fi = index.primaryFragments[ci]!;
    branchByFragment[fi] = ci;
    const cnt = index.fragmentEntityCounts[fi]!;
    if (cnt > maxSlice) {
      maxSlice = cnt;
    }
    branchEntityStarts[ci + 1] = branchEntityStarts[ci]! + cnt;
  }
  const branchEntityCursors = branchEntityStarts.slice(0, containerCount);
  const branchEntities = new Uint32Array(objectCount);

  // Build CSR child-container lists and root list without per-container JS arrays.
  const childContainerCounts = new Uint32Array(containerCount);
  let rootCount = 0;
  for (let ci = 0; ci < containerCount; ci++) {
    const parentId = snapshot.containers[ci]!.parentId;
    if (parentId === null) {
      rootCount++;
    } else {
      childContainerCounts[index.slots.get(parentId)!]!++;
    }
  }
  let needsContainerSort = rootCount > 1;
  if (rootCount > maxSlice) {
    maxSlice = rootCount;
  }
  const childContainerStarts = new Uint32Array(containerCount + 1);
  for (let ci = 0; ci < containerCount; ci++) {
    const cnt = childContainerCounts[ci]!;
    if (cnt > 1) {
      needsContainerSort = true;
    }
    if (cnt > maxSlice) {
      maxSlice = cnt;
    }
    childContainerStarts[ci + 1] = childContainerStarts[ci]! + cnt;
  }
  const childContainerCursors = childContainerStarts.slice(0, containerCount);
  const childContainers = new Uint32Array(containerCount - rootCount);
  const roots = new Uint32Array(rootCount);
  let rootCursor = 0;
  for (let ci = 0; ci < containerCount; ci++) {
    const parentId = snapshot.containers[ci]!.parentId;
    if (parentId === null) {
      roots[rootCursor++] = ci;
    } else {
      const parentCi = index.slots.get(parentId)!;
      childContainers[childContainerCursors[parentCi]!++] = ci;
    }
  }

  // Flat scratch columns for entity sort keys; centers are computed directly during DFS.
  const eU = new Float64Array(objectCount);
  const eV = new Float64Array(objectCount);
  let collected = 0;

  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    assertChunkAttached(index, ci);
    const chunk = snapshot.chunks[ci]!;
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    collectRows(chunk.nodes, index.chunkNodeCounts[ci]!, 0, snapshot.nodes, ou, ov);
    collectRows(
      chunk.landmarks,
      index.chunkLandmarkCounts[ci]!,
      nodeCount,
      snapshot.landmarks,
      ou,
      ov,
    );
  }
  check(collected === objectCount, 'Unexpected scene entity count');

  const sortScratch = new Uint32Array(maxSlice >= RADIX_SORT_THRESHOLD ? maxSlice : 0);
  const radixCounts = new Uint32Array(maxSlice >= RADIX_SORT_THRESHOLD ? 256 : 0);

  if (needsContainerSort) {
    const cU = new Float64Array(containerCount);
    const cV = new Float64Array(containerCount);
    for (let ci = 0; ci < containerCount; ci++) {
      const frag = snapshot.fragments[index.primaryFragments[ci]!]!;
      cU[ci] = frag.u === 0 ? 0 : frag.u;
      cV[ci] = frag.v === 0 ? 0 : frag.v;
    }
    const cUBits = new Uint32Array(cU.buffer);
    const cVBits = new Uint32Array(cV.buffer);
    const containerIdOf = (ci: number): string => snapshot.containers[ci]!.id;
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
    slot < nodeCount ? snapshot.nodes[slot]!.id : snapshot.landmarks[slot - nodeCount]!.id;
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

  function collectRows(
    columns: ObjectColumns,
    rowCount: number,
    slotOffset: number,
    table: readonly unknown[],
    ou: number,
    ov: number,
  ): void {
    for (let row = 0; row < rowCount; row++) {
      const recordIdx = columns.entityIndex[row]!;
      const fragIdx = columns.fragmentIndex[row]!;
      check(
        table[recordIdx] !== undefined && snapshot.fragments[fragIdx] !== undefined,
        'Invalid scene entity or fragment index',
      );
      const slot = slotOffset + recordIdx;
      collected++;
      const u = ou + columns.u[row]!;
      const v = ov + columns.v[row]!;
      eU[slot] = u === 0 ? 0 : u;
      eV[slot] = v === 0 ? 0 : v;
      const branchCi = branchByFragment[fragIdx]!;
      branchEntities[branchEntityCursors[branchCi]!++] = slot;
    }
  }
}

function buildFocusPreorder(index: TargetIndex): {
  readonly tables: FocusPreorderTables;
  readonly entityOrders: Uint32Array;
} {
  const { roots, childContainerStarts, childContainers, branchEntityStarts, branchEntities } =
    sortBranchMembers(index);
  const { snapshot, containerCount, nodeCount } = index;
  const objectCount = nodeCount + snapshot.landmarks.length;
  const count = objectCount + containerCount;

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
    const fragment = snapshot.fragments[index.primaryFragments[ci]!]!;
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
      const chunk = snapshot.chunks[index.entityChunks[slot]!]!;
      const row = index.entityRows[slot]!;
      const cols = slot < nodeCount ? chunk.nodes : chunk.landmarks;
      entityOrders[writtenEntities++] = written;
      writeEntry(
        containerCount + slot,
        chunk.origin[0]! + cols.u[row]! + cols.spanU[row]! * 0.5,
        chunk.origin[1]! + cols.v[row]! + cols.spanV[row]! * 0.5,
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
  leafByEntity: Uint32Array | undefined,
): FocusTraversal {
  const { snapshot, containerCount, nodeCount } = index;
  const landmarkBase = containerCount + nodeCount;
  const count = slotByOrder.length;
  return { info, byOrder, byDirection };

  function idAt(order: number): string {
    const slot = slotByOrder[order]!;
    if (slot < containerCount) {
      return snapshot.containers[slot]!.id;
    }
    return slot < landmarkBase
      ? snapshot.nodes[slot - containerCount]!.id
      : snapshot.landmarks[slot - landmarkBase]!.id;
  }

  function info(id: string, selected: boolean): FocusTargetInfo | null {
    const slot = index.slots.get(id);
    if (slot === undefined || !isPresented(index.view, id)) {
      return null;
    }
    if (slot < containerCount) {
      const container = snapshot.containers[slot]!;
      assertContainerAttached(
        index,
        index.primaryFragments[slot]!,
        parentFragmentOf(index, container.parentId),
      );
      return Object.freeze({
        kind: 'container',
        id: container.id,
        parentId: container.parentId,
        selected,
        level: containerLevels[slot]!,
        posInSet: containerPosInSets[slot]!,
        setSize: containerSetSizes[slot]!,
        childCount: visibleChildCount(index, id, childCounts[slot]!),
      });
    }
    const order = orderBySlot[slot]!;
    const region = index.view?.collapsedAncestor(id);
    const parentEntry =
      region === undefined
        ? findParentContainerOrder(containerEntries, order)
        : orderBySlot[index.slots.get(region)!]!;
    const parentCi = slotByOrder[parentEntry]!;
    const entityOffset = slot - containerCount;
    const chunkIndex = index.entityChunks[entityOffset]!;
    assertChunkAttached(index, chunkIndex);
    const isNode = slot < landmarkBase;
    return makeEntityInfo(
      snapshot,
      isNode,
      isNode ? entityOffset : slot - landmarkBase,
      index.primaryFragments[parentCi]!,
      selected,
      containerLevels[parentCi]! + 1,
      region === undefined ? order - parentEntry : 1,
      region === undefined ? childCounts[parentCi]! : 1,
    );
  }

  // Every region is a disjoint preorder interval. Its only visible entries
  // when closed are the root and (if present) one exact entity. Skip the
  // other entries in one jump without rebuilding neighboring branches.
  function visibleOrder(order: number, forward: boolean): number {
    const region = index.view?.collapsedAncestor(idAt(order));
    if (region === undefined) {
      return order;
    }
    const slot = index.slots.get(region)!;
    const peak = index.view!.peak(region);
    if (peak !== undefined && peak !== null) {
      const promoted = orderBySlot[index.slots.get(peak)!]!;
      if (forward ? promoted >= order : promoted <= order) {
        return promoted;
      }
    }
    return forward ? subtreeEnds[slot]! : orderBySlot[slot]!;
  }

  function visibleRange(
    min: number,
    max: number,
    tree: FocusSpatialTree,
    leafStart: number,
    leafEnd: number,
  ): boolean {
    const view = index.view!;
    const region = view.collapsedAncestor(idAt(min));
    if (region === undefined || max >= subtreeEnds[index.slots.get(region)!]!) {
      return true;
    }
    // Inside a closed subtree there are no visible child containers. Entity
    // buckets may all straddle the peak's preorder rank, but only one owns it.
    if (tree === containerTree) {
      return false;
    }
    const peak = view.peak(region);
    if (peak === undefined || peak === null) {
      return false;
    }
    const slot = index.slots.get(peak)!;
    const order = orderBySlot[slot]!;
    if (order < min || order > max) {
      return false;
    }
    if (!leafByEntity) {
      return true;
    }
    const leaf = leafByEntity[slot - containerCount]!;
    return leaf >= leafStart && leaf < leafEnd;
  }

  function byOrder(current: string | null, key: FocusOrderKey): string | null {
    if (count === 0 || index.view === null) {
      return null;
    }
    const slot =
      current === null || !isPresented(index.view, current) ? undefined : index.slots.get(current);
    const order = slot === undefined ? undefined : orderBySlot[slot];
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
    if (index.view) {
      next = visibleOrder(next, key === ']' || key === 'Home');
    }
    return next < count ? idAt(next) : current;
  }

  function byDirection(
    current: string | null,
    key: FocusDirection,
    camera: FocusCamera,
  ): string | null {
    if (count === 0 || index.view === null) {
      return null;
    }
    const slot =
      current === null || !isPresented(index.view, current) ? undefined : index.slots.get(current);
    const order = slot === undefined ? undefined : orderBySlot[slot];
    const iso = camera.mode === 'isometric';
    const include = index.view ? visibleRange : undefined;
    if (order === undefined) {
      const tree = entityTree.leafOrder.length > 0 ? entityTree : containerTree;
      const match = queryNearest(
        tree,
        centers,
        camera.centerU,
        camera.centerV,
        0,
        iso,
        0,
        count,
        include,
      );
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
      include,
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
      include,
    );
    if (child >= 0) {
      return idAt(child);
    }
    const fallback = queryNearest(entityTree, centers, u, v, z, iso, order + 1, end, include);
    return fallback >= 0 ? idAt(fallback) : current;
  }
}
