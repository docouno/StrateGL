import { check } from '../guards.js';
import { hasObjectColumnLengths, type ObjectColumns } from '../layout/columns.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import { hasValidOrigin } from '../layout/validate-snapshot.js';
import type { CameraView } from '../viewport/camera.js';
import { ISO_HEIGHT } from '../viewport/geometry.js';
import type { InteractionTarget } from './controller.js';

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

const CONTAINER = 0;
const NODE = 1;
const LANDMARK = 2;

export interface FocusTraversal {
  info(id: string, selected: boolean): FocusTargetInfo | null;
  byOrder(current: string | null, key: FocusOrderKey): string | null;
  byDirection(current: string | null, key: FocusDirection, camera: FocusCamera): string | null;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function makeFocusTargetInfo(
  snapshot: SceneSnapshot,
  kind: number,
  recordIndex: number,
  fragmentIndex: number,
  selected: boolean,
  level: number,
  posInSet: number,
  setSize: number,
  childCount: number,
): FocusTargetInfo {
  if (kind === CONTAINER) {
    const container = snapshot.containers[recordIndex]!;
    return {
      kind: 'container',
      id: container.id,
      parentId: container.parentId,
      selected,
      level,
      posInSet,
      setSize,
      childCount,
    };
  }
  const fragmentId = snapshot.fragments[fragmentIndex]!.fragmentId;
  if (kind === LANDMARK) {
    const landmark = snapshot.landmarks[recordIndex]!;
    return {
      kind: 'landmark',
      id: landmark.id,
      landmarkKind: landmark.kind,
      containerId: landmark.containerId,
      fragmentId,
      selected,
      level,
      posInSet,
      setSize,
      childCount: 0,
    };
  }
  const node = snapshot.nodes[recordIndex]!;
  return {
    kind: 'node',
    id: node.id,
    containerId: node.containerId,
    fragmentId,
    selected,
    level,
    posInSet,
    setSize,
    childCount: 0,
  };
}

const SHALLOW_DEPTH_HOPS = 8;

function containerDepth(snapshot: SceneSnapshot, parentId: string | null): number {
  let level = 1;
  let cursor: string | null = parentId;
  const containers = snapshot.containers;
  while (cursor !== null && level <= SHALLOW_DEPTH_HOPS) {
    let next: string | null = null;
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i]!;
      if (c.id === cursor) {
        next = c.parentId;
        break;
      }
    }
    level++;
    check(level <= containers.length, 'Cyclic container parent chain');
    cursor = next;
  }
  if (cursor === null) {
    return level;
  }
  const parents = new Map<string, string | null>();
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i]!;
    parents.set(c.id, c.parentId);
  }
  while (cursor !== null) {
    level++;
    check(level <= containers.length, 'Cyclic container parent chain');
    cursor = parents.get(cursor) ?? null;
  }
  return level;
}

function checkChunkColumns(chunk: SceneSnapshot['chunks'][number]): {
  readonly nodeCount: number;
  readonly landmarkCount: number;
} {
  check(hasValidOrigin(chunk.origin), 'Detached scene snapshot');
  const nodeCount = chunk.nodes.entityIndex.length;
  const landmarkCount = chunk.landmarks.entityIndex.length;
  check(
    hasObjectColumnLengths(chunk.nodes, nodeCount) &&
      hasObjectColumnLengths(chunk.landmarks, landmarkCount),
    'Unexpected scene column length',
  );
  return { nodeCount, landmarkCount };
}

/**
 * Computes exact tree metadata for one already-resolved target without sorting or building
 * the full FocusTraversal table (avoids allocating traversal structures on pointer clicks).
 */
export function focusTargetInfo(
  snapshot: SceneSnapshot,
  target: InteractionTarget,
  selected: boolean,
): FocusTargetInfo {
  const expectedRows = snapshot.nodes.length + snapshot.landmarks.length;

  if (target.kind === 'container') {
    const targetFragIndex = target.fragmentIndices[0]!;
    const targetFrag = snapshot.fragments[targetFragIndex]!;
    const parentId = target.parentId;
    let parentFragIndex = -1;
    let siblingContainers = 1;
    let beforeContainers = 0;
    let childContainers = 0;

    if (snapshot.containers.length > 1) {
      const fragments = snapshot.fragments;
      let unresolvedSiblings: Set<string> | null = null;
      siblingContainers = 0;
      for (let ci = 0; ci < snapshot.containers.length; ci++) {
        const other = snapshot.containers[ci]!;
        if (other.id === parentId) {
          const direct = fragments[ci];
          if (
            direct !== undefined &&
            direct.role === 'primary' &&
            direct.logicalContainerId === parentId
          ) {
            parentFragIndex = ci;
          }
        }
        if (other.parentId === target.id) {
          childContainers++;
        }
        if (other.parentId === parentId) {
          siblingContainers++;
          if (other.id !== target.id) {
            const direct = fragments[ci];
            if (
              direct !== undefined &&
              direct.role === 'primary' &&
              direct.logicalContainerId === other.id
            ) {
              const diff = direct.v - targetFrag.v || direct.u - targetFrag.u;
              if (diff < 0 || (diff === 0 && other.id < target.id)) {
                beforeContainers++;
              }
            } else {
              unresolvedSiblings ??= new Set();
              unresolvedSiblings.add(other.id);
            }
          }
        }
      }
      if ((parentId !== null && parentFragIndex === -1) || unresolvedSiblings !== null) {
        for (let fi = 0; fi < fragments.length; fi++) {
          const f = fragments[fi]!;
          if (f.role !== 'primary') {
            continue;
          }
          if (parentFragIndex === -1 && f.logicalContainerId === parentId) {
            parentFragIndex = fi;
          }
          if (unresolvedSiblings !== null && unresolvedSiblings.has(f.logicalContainerId)) {
            const diff = f.v - targetFrag.v || f.u - targetFrag.u;
            if (diff < 0 || (diff === 0 && f.logicalContainerId < target.id)) {
              beforeContainers++;
            }
          }
        }
      }
    }

    let rows = 0;
    let childEntities = 0;
    let parentDirectEntities = 0;
    for (let ci = 0; ci < snapshot.chunks.length; ci++) {
      const chunk = snapshot.chunks[ci]!;
      const { nodeCount, landmarkCount } = checkChunkColumns(chunk);
      rows += nodeCount + landmarkCount;
      countFragmentRows(chunk.nodes.fragmentIndex, nodeCount);
      countFragmentRows(chunk.landmarks.fragmentIndex, landmarkCount);
    }
    check(rows === expectedRows, 'Unexpected scene entity count');

    return {
      kind: 'container',
      id: target.id,
      parentId,
      selected,
      level: containerDepth(snapshot, parentId),
      posInSet: parentDirectEntities + beforeContainers + 1,
      setSize: parentDirectEntities + siblingContainers,
      childCount: childEntities + childContainers,
    };

    function countFragmentRows(fragmentIndices: Uint32Array, count: number): void {
      for (let row = 0; row < count; row++) {
        const fi = fragmentIndices[row]!;
        if (fi === targetFragIndex) {
          childEntities++;
        } else if (fi === parentFragIndex) {
          parentDirectEntities++;
        }
      }
    }
  }

  const targetChunk = snapshot.chunks[target.address.chunk]!;
  checkChunkColumns(targetChunk);
  const targetColumns = targetChunk[target.address.kind];
  const targetRow = target.address.row;
  const targetU = targetChunk.origin[0]! + targetColumns.u[targetRow]!;
  const targetV = targetChunk.origin[1]! + targetColumns.v[targetRow]!;
  const targetFragIndex = target.fragmentIndex;

  let rows = 0;
  let directEntities = 0;
  let beforeEntities = 0;
  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    const chunk = snapshot.chunks[ci]!;
    const { nodeCount, landmarkCount } = checkChunkColumns(chunk);
    rows += nodeCount + landmarkCount;
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    scanSiblings(chunk.nodes, snapshot.nodes, nodeCount, ou, ov);
    scanSiblings(chunk.landmarks, snapshot.landmarks, landmarkCount, ou, ov);
  }
  check(rows === expectedRows, 'Unexpected scene entity count');

  let childContainers = 0;
  let containerParentId: string | null = null;
  for (let i = 0; i < snapshot.containers.length; i++) {
    const c = snapshot.containers[i]!;
    if (c.parentId === target.containerId) {
      childContainers++;
    }
    if (c.id === target.containerId) {
      containerParentId = c.parentId;
    }
  }

  const level = containerDepth(snapshot, containerParentId) + 1;
  const posInSet = beforeEntities + 1;
  const setSize = directEntities + childContainers;
  const recordIndex = targetColumns.entityIndex[targetRow]!;
  return makeFocusTargetInfo(
    snapshot,
    target.kind === 'landmark' ? LANDMARK : NODE,
    recordIndex,
    targetFragIndex,
    selected,
    level,
    posInSet,
    setSize,
    0,
  );

  function scanSiblings(
    columns: ObjectColumns,
    records: readonly { readonly id: string }[],
    count: number,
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

interface BranchLists {
  readonly containerIndex: number;
  readonly fragmentIndex: number;
  readonly containers: number[];
  readonly entities: number[];
}

/** Build only from a snapshot accepted by the interaction controller. */
export function buildFocusTraversal(snapshot: SceneSnapshot): FocusTraversal {
  const containerCount = snapshot.containers.length;
  const nodeCount = snapshot.nodes.length;
  const objectCount = nodeCount + snapshot.landmarks.length;
  const count = objectCount + containerCount;

  const containerSlotById = new Map<string, number>();
  for (let i = 0; i < containerCount; i++) {
    containerSlotById.set(snapshot.containers[i]!.id, i);
  }
  const branches: BranchLists[] = new Array<BranchLists>(containerCount);
  const branchByFragment = new Uint32Array(snapshot.fragments.length);
  for (let fi = 0; fi < snapshot.fragments.length; fi++) {
    const fragment = snapshot.fragments[fi]!;
    const ci = containerSlotById.get(fragment.logicalContainerId)!;
    branchByFragment[fi] = ci;
    if (fragment.role === 'primary') {
      branches[ci] = {
        containerIndex: ci,
        fragmentIndex: fi,
        containers: [],
        entities: [],
      };
    }
  }

  // Flat scratch columns indexed by [0, nodeCount) for nodes and [nodeCount, objectCount) for landmarks.
  const eFragment = new Uint32Array(objectCount);
  const eU = new Float64Array(objectCount);
  const eV = new Float64Array(objectCount);
  const eCenterU = new Float64Array(objectCount);
  const eCenterV = new Float64Array(objectCount);
  const eCenterZ = new Float64Array(objectCount);
  let collected = 0;

  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    const chunk = snapshot.chunks[ci]!;
    check(hasValidOrigin(chunk.origin), 'Detached scene snapshot');
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    collectRows(chunk.nodes, 0, snapshot.nodes, ou, ov);
    collectRows(chunk.landmarks, nodeCount, snapshot.landmarks, ou, ov);
  }
  check(collected === objectCount, 'Unexpected scene entity count');

  const roots: number[] = [];
  for (let i = 0; i < containerCount; i++) {
    const parentId = snapshot.containers[i]!.parentId;
    if (parentId === null) {
      roots.push(i);
    } else {
      branches[containerSlotById.get(parentId)!]!.containers.push(i);
    }
  }
  const compareBranchIndex = (a: number, b: number): number => {
    const fa = snapshot.fragments[branches[a]!.fragmentIndex]!;
    const fb = snapshot.fragments[branches[b]!.fragmentIndex]!;
    return (
      fa.v - fb.v ||
      fa.u - fb.u ||
      compareId(snapshot.containers[a]!.id, snapshot.containers[b]!.id)
    );
  };
  const entityId = (slot: number): string =>
    slot < nodeCount ? snapshot.nodes[slot]!.id : snapshot.landmarks[slot - nodeCount]!.id;
  const compareEntityIndex = (a: number, b: number): number =>
    eV[a]! - eV[b]! || eU[a]! - eU[b]! || compareId(entityId(a), entityId(b));

  roots.sort(compareBranchIndex);
  for (let i = 0; i < containerCount; i++) {
    branches[i]!.containers.sort(compareBranchIndex);
    branches[i]!.entities.sort(compareEntityIndex);
  }

  const kinds = new Uint8Array(count);
  const recordIndices = new Uint32Array(count);
  const fragmentIndices = new Uint32Array(count);
  const levels = new Uint32Array(count);
  const posInSets = new Uint32Array(count);
  const setSizes = new Uint32Array(count);
  const centers = new Float64Array(count * 3);
  const childCounts = new Uint32Array(containerCount);
  const subtreeEnds = new Uint32Array(containerCount);
  const containerEntries = new Uint32Array(containerCount);
  const indexById = new Map<string, number>();

  let written = 0;
  let writtenContainers = 0;
  const pendingBranch: number[] = [];
  const pendingLevel: number[] = [];
  const pendingPos: number[] = [];
  const pendingSetSize: number[] = [];
  const openBranches: number[] = [];
  enqueue(roots, 1, 0);

  while (pendingBranch.length > 0) {
    const branchIdx = pendingBranch.pop()!;
    const level = pendingLevel.pop()!;
    const posInSet = pendingPos.pop()!;
    const setSize = pendingSetSize.pop()!;
    while (openBranches.length >= level) {
      subtreeEnds[openBranches.pop()!] = written;
    }

    const branch = branches[branchIdx]!;
    openBranches.push(branch.containerIndex);
    const container = snapshot.containers[branch.containerIndex]!;
    const fragment = snapshot.fragments[branch.fragmentIndex]!;
    const childCount = branch.entities.length + branch.containers.length;
    childCounts[branch.containerIndex] = childCount;
    containerEntries[writtenContainers++] = written;
    writeEntry(
      CONTAINER,
      branch.containerIndex,
      branch.fragmentIndex,
      container.id,
      level,
      posInSet,
      setSize,
      fragment.u + fragment.spanU * 0.5,
      fragment.v + fragment.spanV * 0.5,
      0,
    );

    const childEntities = branch.entities;
    for (let i = 0; i < childEntities.length; i++) {
      const slot = childEntities[i]!;
      const isNode = slot < nodeCount;
      const recordIdx = isNode ? slot : slot - nodeCount;
      writeEntry(
        isNode ? NODE : LANDMARK,
        recordIdx,
        eFragment[slot]!,
        entityId(slot),
        level + 1,
        i + 1,
        childCount,
        eCenterU[slot]!,
        eCenterV[slot]!,
        eCenterZ[slot]!,
      );
    }
    enqueue(branch.containers, level + 1, childEntities.length);
  }
  for (let i = 0; i < openBranches.length; i++) {
    subtreeEnds[openBranches[i]!] = written;
  }

  // Construct runtime closures in a separate lexical scope so V8 releases all build scratch buffers.
  return createFocusTraversal({
    snapshot,
    kinds,
    recordIndices,
    fragmentIndices,
    levels,
    posInSets,
    setSizes,
    childCounts,
    centers,
    subtreeEnds,
    containerEntries,
    indexById,
  });

  function collectRows(
    columns: ObjectColumns,
    slotOffset: number,
    table: readonly unknown[],
    ou: number,
    ov: number,
  ): void {
    const rowCount = columns.entityIndex.length;
    check(hasObjectColumnLengths(columns, rowCount), 'Unexpected scene column length');
    for (let row = 0; row < rowCount; row++) {
      const recordIdx = columns.entityIndex[row]!;
      const fragIdx = columns.fragmentIndex[row]!;
      const record = table[recordIdx];
      const fragment = snapshot.fragments[fragIdx];
      check(
        record !== undefined && fragment !== undefined,
        'Invalid scene entity or fragment index',
      );
      const slot = slotOffset + recordIdx;
      collected++;
      const u = ou + columns.u[row]!;
      const v = ov + columns.v[row]!;
      eFragment[slot] = fragIdx;
      eU[slot] = u;
      eV[slot] = v;
      eCenterU[slot] = u + columns.spanU[row]! * 0.5;
      eCenterV[slot] = v + columns.spanV[row]! * 0.5;
      eCenterZ[slot] = columns.baseZ[row]! + columns.heightEnvelope[row]! * 0.5;
      branches[branchByFragment[fragIdx]!]!.entities.push(slot);
    }
  }

  function enqueue(children: number[], level: number, positionsTaken: number): void {
    const total = positionsTaken + children.length;
    for (let i = children.length - 1; i >= 0; i--) {
      pendingBranch.push(children[i]!);
      pendingLevel.push(level);
      pendingPos.push(positionsTaken + i + 1);
      pendingSetSize.push(total);
    }
  }

  function writeEntry(
    kind: number,
    recordIndex: number,
    fragmentIndex: number,
    id: string,
    level: number,
    posInSet: number,
    setSize: number,
    u: number,
    v: number,
    z: number,
  ): void {
    const idx = written++;
    indexById.set(id, idx);
    kinds[idx] = kind;
    recordIndices[idx] = recordIndex;
    fragmentIndices[idx] = fragmentIndex;
    levels[idx] = level;
    posInSets[idx] = posInSet;
    setSizes[idx] = setSize;
    centers[idx * 3] = u;
    centers[idx * 3 + 1] = v;
    centers[idx * 3 + 2] = z;
  }
}

interface FocusTraversalData {
  readonly snapshot: SceneSnapshot;
  readonly kinds: Uint8Array;
  readonly recordIndices: Uint32Array;
  readonly fragmentIndices: Uint32Array;
  readonly levels: Uint32Array;
  readonly posInSets: Uint32Array;
  readonly setSizes: Uint32Array;
  readonly childCounts: Uint32Array;
  readonly centers: Float64Array;
  readonly subtreeEnds: Uint32Array;
  readonly containerEntries: Uint32Array;
  readonly indexById: ReadonlyMap<string, number>;
}

function createFocusTraversal({
  snapshot,
  kinds,
  recordIndices,
  fragmentIndices,
  levels,
  posInSets,
  setSizes,
  childCounts,
  centers,
  subtreeEnds,
  containerEntries,
  indexById,
}: FocusTraversalData): FocusTraversal {
  const count = kinds.length;
  return { info, byOrder, byDirection };

  function idAt(index: number): string {
    const kind = kinds[index]!;
    const record = recordIndices[index]!;
    if (kind === CONTAINER) {
      return snapshot.containers[record]!.id;
    }
    return kind === NODE ? snapshot.nodes[record]!.id : snapshot.landmarks[record]!.id;
  }

  function info(id: string, selected: boolean): FocusTargetInfo | null {
    const index = indexById.get(id);
    if (index === undefined) {
      return null;
    }
    const kind = kinds[index]!;
    const record = recordIndices[index]!;
    return makeFocusTargetInfo(
      snapshot,
      kind,
      record,
      fragmentIndices[index]!,
      selected,
      levels[index]!,
      posInSets[index]!,
      setSizes[index]!,
      kind === CONTAINER ? childCounts[record]! : 0,
    );
  }

  function byOrder(current: string | null, key: FocusOrderKey): string | null {
    if (count === 0) {
      return null;
    }
    const index = current === null ? undefined : indexById.get(current);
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
        next = index === undefined ? 0 : Math.min(last, index + 1);
        break;
      case '[':
        next = index === undefined ? last : Math.max(0, index - 1);
        break;
    }
    return idAt(next);
  }

  function byDirection(
    current: string | null,
    key: FocusDirection,
    camera: FocusCamera,
  ): string | null {
    if (count === 0) {
      return null;
    }
    const index = current === null ? undefined : indexById.get(current);
    const iso = camera.mode === 'isometric';
    if (index === undefined) {
      const match = nearest(
        camera.centerU,
        camera.centerV,
        0,
        iso,
        count === containerEntries.length,
        0,
        count,
      );
      return match >= 0 ? idAt(match) : null;
    }

    const u = centers[index * 3]!;
    const v = centers[index * 3 + 1]!;
    const z = centers[index * 3 + 2]!;
    const isContainer = kinds[index] === CONTAINER;
    const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
    const sign = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
    const weight = iso ? 4 : 2;
    const match = inDirection(u, v, z, iso, horizontal, sign, weight, isContainer, 0, count);
    if (match >= 0) {
      return idAt(match);
    }
    if (!isContainer) {
      return current;
    }
    const end = subtreeEnds[recordIndices[index]!]!;
    const child = inDirection(u, v, z, iso, horizontal, sign, weight, false, index + 1, end);
    if (child >= 0) {
      return idAt(child);
    }
    const fallback = nearest(u, v, z, iso, false, index + 1, end);
    return fallback >= 0 ? idAt(fallback) : current;
  }

  function inDirection(
    u: number,
    v: number,
    z: number,
    iso: boolean,
    horizontal: boolean,
    sign: number,
    weight: number,
    containers: boolean,
    start: number,
    end: number,
  ): number {
    let best = -1;
    let bestCone = false;
    let bestScore = Infinity;
    let bestAcross = Infinity;
    let bestAlong = Infinity;
    const first = containers ? 0 : start;
    const limit = containers ? containerEntries.length : end;
    for (let cursor = first; cursor < limit; cursor++) {
      const i = containers ? containerEntries[cursor]! : cursor;
      if (!containers && kinds[i] === CONTAINER) {
        continue;
      }
      const du = centers[i * 3]! - u;
      const dv = centers[i * 3 + 1]! - v;
      const sx = iso ? du - dv : du;
      const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (centers[i * 3 + 2]! - z) : dv;
      const along = (horizontal ? sx : sy) * sign;
      if (!(along > 1e-9)) {
        continue;
      }
      const across = Math.abs(horizontal ? sy : sx);
      const inCone = across <= along;
      const score = along + weight * across;
      if (
        best < 0 ||
        (inCone !== bestCone
          ? inCone
          : score < bestScore ||
            (score === bestScore &&
              (across < bestAcross || (across === bestAcross && along < bestAlong))))
      ) {
        best = i;
        bestCone = inCone;
        bestScore = score;
        bestAcross = across;
        bestAlong = along;
      }
    }
    return best;
  }

  function nearest(
    u: number,
    v: number,
    z: number,
    iso: boolean,
    containers: boolean,
    start: number,
    end: number,
  ): number {
    let best = -1;
    let bestDistance = Infinity;
    let useHypot = false;
    const first = containers ? 0 : start;
    const limit = containers ? containerEntries.length : end;
    for (let cursor = first; cursor < limit; cursor++) {
      const i = containers ? containerEntries[cursor]! : cursor;
      if (!containers && kinds[i] === CONTAINER) {
        continue;
      }
      const du = centers[i * 3]! - u;
      const dv = centers[i * 3 + 1]! - v;
      const sx = iso ? du - dv : du;
      const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (centers[i * 3 + 2]! - z) : dv;
      if (!useHypot) {
        const d2 = sx * sx + sy * sy;
        if (Number.isFinite(d2) && (d2 > 0 || (sx === 0 && sy === 0))) {
          if (best < 0 || d2 < bestDistance) {
            best = i;
            bestDistance = d2;
          }
          continue;
        }
        useHypot = true;
        bestDistance = best < 0 ? Infinity : Math.sqrt(bestDistance);
      }
      const distance = Math.hypot(sx, sy);
      if (best < 0 || distance < bestDistance) {
        best = i;
        bestDistance = distance;
      }
    }
    return best;
  }
}
