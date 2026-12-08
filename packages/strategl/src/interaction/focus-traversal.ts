import { check } from '../guards.js';
import { hasObjectColumnLengths, type ObjectColumns } from '../layout/columns.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import { hasValidOrigin } from '../layout/validate-snapshot.js';
import type { CameraView } from '../viewport/camera.js';
import { ISO_HEIGHT } from '../viewport/geometry.js';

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

function comparePosition(
  au: number,
  av: number,
  aid: string,
  bu: number,
  bv: number,
  bid: string,
): number {
  return av - bv || au - bu || (aid < bid ? -1 : aid > bid ? 1 : 0);
}

function assertSnapshotChunksAttached(snapshot: SceneSnapshot): void {
  let rows = 0;
  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    const chunk = snapshot.chunks[ci]!;
    check(hasValidOrigin(chunk.origin), 'Detached scene snapshot');
    const nodeCount = chunk.nodes.entityIndex.length;
    const landmarkCount = chunk.landmarks.entityIndex.length;
    check(
      hasObjectColumnLengths(chunk.nodes, nodeCount) &&
        hasObjectColumnLengths(chunk.landmarks, landmarkCount),
      'Unexpected scene column length',
    );
    rows += nodeCount + landmarkCount;
  }
  check(
    rows === snapshot.nodes.length + snapshot.landmarks.length,
    'Unexpected scene entity count',
  );
}

function containerDepth(snapshot: SceneSnapshot, containerId: string): number {
  const parents = new Map<string, string | null>();
  for (let i = 0; i < snapshot.containers.length; i++) {
    const c = snapshot.containers[i]!;
    parents.set(c.id, c.parentId);
  }
  let level = 1;
  let cursor = parents.get(containerId) ?? null;
  while (cursor !== null) {
    level++;
    check(level <= snapshot.containers.length, 'Cyclic container parent chain');
    cursor = parents.get(cursor) ?? null;
  }
  return level;
}

/**
 * Computes exact tree metadata for one target without sorting or building the full
 * FocusTraversal table (avoids allocating traversal structures on pointer-only clicks).
 */
export function focusTargetInfo(
  snapshot: SceneSnapshot,
  id: string,
  selected: boolean,
): FocusTargetInfo | null {
  assertSnapshotChunksAttached(snapshot);

  for (let i = 0; i < snapshot.containers.length; i++) {
    const container = snapshot.containers[i]!;
    if (container.id !== id) {
      continue;
    }
    const primaryByContainer = new Map<string, number>();
    for (let fi = 0; fi < snapshot.fragments.length; fi++) {
      const f = snapshot.fragments[fi]!;
      if (f.role === 'primary') {
        primaryByContainer.set(f.logicalContainerId, fi);
      }
    }
    const targetFrag = snapshot.fragments[primaryByContainer.get(id)!]!;
    const parentId = container.parentId;
    let siblingContainers = 0;
    let beforeContainers = 0;
    let childContainers = 0;
    for (let ci = 0; ci < snapshot.containers.length; ci++) {
      const other = snapshot.containers[ci]!;
      if (other.parentId === id) {
        childContainers++;
      }
      if (other.parentId === parentId) {
        siblingContainers++;
        if (other.id !== id) {
          const frag = snapshot.fragments[primaryByContainer.get(other.id)!]!;
          if (comparePosition(frag.u, frag.v, other.id, targetFrag.u, targetFrag.v, id) < 0) {
            beforeContainers++;
          }
        }
      }
    }
    let childEntities = 0;
    let parentDirectEntities = 0;
    for (let ni = 0; ni < snapshot.nodes.length; ni++) {
      const cid = snapshot.nodes[ni]!.containerId;
      if (cid === id) {
        childEntities++;
      }
      if (parentId !== null && cid === parentId) {
        parentDirectEntities++;
      }
    }
    for (let li = 0; li < snapshot.landmarks.length; li++) {
      const cid = snapshot.landmarks[li]!.containerId;
      if (cid === id) {
        childEntities++;
      }
      if (parentId !== null && cid === parentId) {
        parentDirectEntities++;
      }
    }
    return {
      kind: 'container',
      id,
      parentId,
      selected,
      level: containerDepth(snapshot, id),
      posInSet: parentDirectEntities + beforeContainers + 1,
      setSize: parentDirectEntities + siblingContainers,
      childCount: childEntities + childContainers,
    };
  }

  let targetKind: 'node' | 'landmark' | null = null;
  let targetIndex = -1;
  let containerId = '';
  let landmarkKind = '';
  for (let i = 0; i < snapshot.nodes.length; i++) {
    if (snapshot.nodes[i]!.id === id) {
      targetKind = 'node';
      targetIndex = i;
      containerId = snapshot.nodes[i]!.containerId;
      break;
    }
  }
  if (targetKind === null) {
    for (let i = 0; i < snapshot.landmarks.length; i++) {
      if (snapshot.landmarks[i]!.id === id) {
        targetKind = 'landmark';
        targetIndex = i;
        containerId = snapshot.landmarks[i]!.containerId;
        landmarkKind = snapshot.landmarks[i]!.kind;
        break;
      }
    }
  }
  if (targetKind === null) {
    return null;
  }

  let targetU = 0;
  let targetV = 0;
  let fragmentId = '';
  let found = false;
  const targetTable = targetKind === 'node' ? 'nodes' : 'landmarks';
  for (let ci = 0; ci < snapshot.chunks.length && !found; ci++) {
    const chunk = snapshot.chunks[ci]!;
    const columns = chunk[targetTable];
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    for (let row = 0; row < columns.entityIndex.length; row++) {
      if (columns.entityIndex[row] === targetIndex) {
        const fragment = snapshot.fragments[columns.fragmentIndex[row]!];
        check(fragment !== undefined, 'Invalid scene entity or fragment index');
        targetU = ou + columns.u[row]!;
        targetV = ov + columns.v[row]!;
        fragmentId = fragment.fragmentId;
        found = true;
        break;
      }
    }
  }
  check(found, 'Missing scene entity placement');

  let directEntities = 0;
  let beforeEntities = 0;
  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    const chunk = snapshot.chunks[ci]!;
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    scanSiblings(chunk.nodes, snapshot.nodes, ou, ov);
    scanSiblings(chunk.landmarks, snapshot.landmarks, ou, ov);
  }
  let childContainers = 0;
  for (let i = 0; i < snapshot.containers.length; i++) {
    if (snapshot.containers[i]!.parentId === containerId) {
      childContainers++;
    }
  }

  const level = containerDepth(snapshot, containerId) + 1;
  const posInSet = beforeEntities + 1;
  const setSize = directEntities + childContainers;
  if (targetKind === 'landmark') {
    return {
      kind: 'landmark',
      id,
      landmarkKind,
      containerId,
      fragmentId,
      selected,
      level,
      posInSet,
      setSize,
      childCount: 0,
    };
  }
  return {
    kind: 'node',
    id,
    containerId,
    fragmentId,
    selected,
    level,
    posInSet,
    setSize,
    childCount: 0,
  };

  function scanSiblings(
    columns: ObjectColumns,
    records: readonly { readonly id: string; readonly containerId: string }[],
    ou: number,
    ov: number,
  ): void {
    const count = columns.entityIndex.length;
    for (let row = 0; row < count; row++) {
      const record = records[columns.entityIndex[row]!];
      check(record !== undefined, 'Invalid scene entity or fragment index');
      if (record.containerId !== containerId) {
        continue;
      }
      directEntities++;
      if (
        record.id !== id &&
        comparePosition(
          ou + columns.u[row]!,
          ov + columns.v[row]!,
          record.id,
          targetU,
          targetV,
          id,
        ) < 0
      ) {
        beforeEntities++;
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
  const objectCount = snapshot.nodes.length + snapshot.landmarks.length;
  const count = objectCount + containerCount;

  const containerSlotById = new Map<string, number>();
  for (let i = 0; i < containerCount; i++) {
    containerSlotById.set(snapshot.containers[i]!.id, i);
  }
  const branches: BranchLists[] = new Array<BranchLists>(containerCount);
  for (let fi = 0; fi < snapshot.fragments.length; fi++) {
    const fragment = snapshot.fragments[fi]!;
    if (fragment.role === 'primary') {
      const ci = containerSlotById.get(fragment.logicalContainerId)!;
      branches[ci] = {
        containerIndex: ci,
        fragmentIndex: fi,
        containers: [],
        entities: [],
      };
    }
  }

  // Flat scratch columns avoid allocating intermediate JS objects per entity.
  const eKind = new Uint8Array(objectCount);
  const eRecord = new Uint32Array(objectCount);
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
    collectRows(chunk.nodes, NODE, ou, ov);
    collectRows(chunk.landmarks, LANDMARK, ou, ov);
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
    return comparePosition(
      fa.u,
      fa.v,
      snapshot.containers[a]!.id,
      fb.u,
      fb.v,
      snapshot.containers[b]!.id,
    );
  };
  const entityId = (slot: number): string =>
    eKind[slot] === NODE
      ? snapshot.nodes[eRecord[slot]!]!.id
      : snapshot.landmarks[eRecord[slot]!]!.id;
  const compareEntityIndex = (a: number, b: number): number =>
    comparePosition(eU[a]!, eV[a]!, entityId(a), eU[b]!, eV[b]!, entityId(b));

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
  const childCounts = new Uint32Array(count);
  const centers = new Float64Array(count * 3);
  const subtreeEnds = new Uint32Array(count);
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
    openBranches.push(written);

    const branch = branches[branchIdx]!;
    const container = snapshot.containers[branch.containerIndex]!;
    const fragment = snapshot.fragments[branch.fragmentIndex]!;
    const childCount = branch.entities.length + branch.containers.length;
    containerEntries[writtenContainers++] = written;
    writeEntry(
      CONTAINER,
      branch.containerIndex,
      branch.fragmentIndex,
      container.id,
      level,
      posInSet,
      setSize,
      childCount,
      fragment.u + fragment.spanU * 0.5,
      fragment.v + fragment.spanV * 0.5,
      0,
    );

    const childEntities = branch.entities;
    for (let i = 0; i < childEntities.length; i++) {
      const slot = childEntities[i]!;
      writeEntry(
        eKind[slot]!,
        eRecord[slot]!,
        eFragment[slot]!,
        entityId(slot),
        level + 1,
        i + 1,
        childCount,
        0,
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

  return { info, byOrder, byDirection };

  function collectRows(
    columns: ObjectColumns,
    kind: typeof NODE | typeof LANDMARK,
    ou: number,
    ov: number,
  ): void {
    const rowCount = columns.entityIndex.length;
    check(hasObjectColumnLengths(columns, rowCount), 'Unexpected scene column length');
    const table = kind === NODE ? snapshot.nodes : snapshot.landmarks;
    for (let row = 0; row < rowCount; row++) {
      const recordIdx = columns.entityIndex[row]!;
      const fragIdx = columns.fragmentIndex[row]!;
      const record = table[recordIdx];
      const fragment = snapshot.fragments[fragIdx];
      check(
        record !== undefined && fragment !== undefined,
        'Invalid scene entity or fragment index',
      );
      const slot = collected++;
      const u = ou + columns.u[row]!;
      const v = ov + columns.v[row]!;
      eKind[slot] = kind;
      eRecord[slot] = recordIdx;
      eFragment[slot] = fragIdx;
      eU[slot] = u;
      eV[slot] = v;
      eCenterU[slot] = u + columns.spanU[row]! * 0.5;
      eCenterV[slot] = v + columns.spanV[row]! * 0.5;
      eCenterZ[slot] = columns.baseZ[row]! + columns.heightEnvelope[row]! * 0.5;
      branches[containerSlotById.get(record.containerId)!]!.entities.push(slot);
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
    childCount: number,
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
    childCounts[idx] = childCount;
    centers[idx * 3] = u;
    centers[idx * 3 + 1] = v;
    centers[idx * 3 + 2] = z;
  }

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
    const level = levels[index]!;
    const posInSet = posInSets[index]!;
    const setSize = setSizes[index]!;
    const childCount = childCounts[index]!;
    if (kind === CONTAINER) {
      const container = snapshot.containers[record]!;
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
    const fragmentId = snapshot.fragments[fragmentIndices[index]!]!.fragmentId;
    if (kind === LANDMARK) {
      const landmark = snapshot.landmarks[record]!;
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
        childCount,
      };
    }
    const node = snapshot.nodes[record]!;
    return {
      kind: 'node',
      id: node.id,
      containerId: node.containerId,
      fragmentId,
      selected,
      level,
      posInSet,
      setSize,
      childCount,
    };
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
      const match = nearest(camera.centerU, camera.centerV, 0, iso, objectCount === 0, 0, count);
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
    const end = subtreeEnds[index]!;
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
