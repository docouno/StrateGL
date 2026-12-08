import { check, isPlainObject } from '../guards.js';
import { hasObjectColumnLengths } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { validateSceneSnapshot } from '../layout/validate-snapshot.js';
import type { HighlightRole, HighlightTarget, InteractionTarget } from './controller.js';
import { assertPickSnapshot } from './pick-snapshot.js';

const NODE = 0;
const LANDMARK = 1;
const CONTAINER = 2;

export interface TargetIndex {
  readonly snapshot: SceneSnapshot;
  readonly slots: ReadonlyMap<string, number>;
  readonly kinds: Uint8Array;
  readonly chunkOrFragmentStart: Uint32Array;
  readonly rowOrFragmentCount: Uint32Array;
  readonly fragmentIndices: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
}

export function buildTargetIndex(snapshot: SceneSnapshot): TargetIndex {
  const { primaryFragments } = validateSceneSnapshot(snapshot);
  const size = snapshot.containers.length + snapshot.nodes.length + snapshot.landmarks.length;
  check(size <= 0xffffffff, 'Too many interaction targets');
  const slots = new Map<string, number>();
  const kinds = new Uint8Array(size);
  const chunkOrFragmentStart = new Uint32Array(size);
  const rowOrFragmentCount = new Uint32Array(size);
  const fragmentIndices = new Uint32Array(snapshot.fragments.length);
  const chunkNodeCounts = new Uint32Array(snapshot.chunks.length);
  const chunkLandmarkCounts = new Uint32Array(snapshot.chunks.length);

  snapshot.containers.forEach(({ id }, i) => {
    slots.set(id, i);
    kinds[i] = CONTAINER;
    chunkOrFragmentStart[i] = i;
    rowOrFragmentCount[i] = 1;
    fragmentIndices[i] = primaryFragments.get(id)!;
  });
  snapshot.chunks.forEach((chunk, ci) => {
    chunkNodeCounts[ci] = chunk.nodes.entityIndex.length;
    chunkLandmarkCounts[ci] = chunk.landmarks.entityIndex.length;
    for (const kind of ['nodes', 'landmarks'] as const) {
      chunk[kind].entityIndex.forEach((entityIndex, row) => {
        const slot = slots.size;
        slots.set(snapshot[kind][entityIndex]!.id, slot);
        kinds[slot] = kind === 'nodes' ? NODE : LANDMARK;
        chunkOrFragmentStart[slot] = ci;
        rowOrFragmentCount[slot] = row;
      });
    }
  });

  return {
    snapshot,
    slots,
    kinds,
    chunkOrFragmentStart,
    rowOrFragmentCount,
    fragmentIndices,
    chunkNodeCounts,
    chunkLandmarkCounts,
  };
}

export function assertAttached(index: TargetIndex): void {
  for (let ci = 0; ci < index.snapshot.chunks.length; ci++) {
    const chunk = index.snapshot.chunks[ci]!;
    check(
      chunk.origin.byteLength === 24 &&
        hasObjectColumnLengths(chunk.nodes, index.chunkNodeCounts[ci]!) &&
        hasObjectColumnLengths(chunk.landmarks, index.chunkLandmarkCounts[ci]!),
      'Interaction snapshot has detached geometry',
    );
  }
}

function entityTable(index: TargetIndex, slot: number): RowAddress['kind'] {
  return index.kinds[slot] === NODE ? 'nodes' : 'landmarks';
}

function readEntityChunk(index: TargetIndex, slot: number): Chunk {
  const chunk = index.snapshot.chunks[index.chunkOrFragmentStart[slot]!]!;
  const row = index.rowOrFragmentCount[slot]!;
  const columns = chunk[entityTable(index, slot)];
  check(
    chunk.origin.byteLength === 24 &&
      columns.entityIndex.length > row &&
      columns.fragmentIndex.length > row,
    'Interaction target has detached geometry',
  );
  return chunk;
}

export function requireTarget(index: TargetIndex, id: string): void {
  const slot = index.slots.get(id);
  check(typeof id === 'string' && slot !== undefined, 'Unknown interaction target');
  if (index.kinds[slot] !== CONTAINER) {
    readEntityChunk(index, slot);
  }
}

function containerFragments(index: TargetIndex, slot: number): readonly number[] {
  const start = index.chunkOrFragmentStart[slot]!;
  const count = index.rowOrFragmentCount[slot]!;
  const fragments: number[] = [];
  for (let i = start; i < start + count; i++) {
    fragments.push(index.fragmentIndices[i]!);
  }
  return Object.freeze(fragments);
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
  if (index.kinds[slot] === CONTAINER) {
    const fragmentIndices = containerFragments(index, slot);
    return Object.freeze({
      kind: 'container',
      id,
      parentId: snapshot.containers[slot]!.parentId,
      fragmentIds: Object.freeze(fragmentIndices.map((i) => snapshot.fragments[i]!.fragmentId)),
      fragmentIndices,
    });
  }

  const chunk = readEntityChunk(index, slot);
  const kind = entityTable(index, slot);
  const row = index.rowOrFragmentCount[slot]!;
  const fragmentIndex = chunk[kind].fragmentIndex[row]!;
  const { logicalContainerId: containerId, fragmentId } = snapshot.fragments[fragmentIndex]!;
  const address = Object.freeze({ chunk: index.chunkOrFragmentStart[slot]!, kind, row });
  const fields = { id, containerId, fragmentId, fragmentIndex, address };
  if (kind === 'landmarks') {
    const landmark = snapshot.landmarks[chunk.landmarks.entityIndex[row]!]!;
    return Object.freeze({ kind: 'landmark', landmarkKind: landmark.kind, ...fields });
  }
  return Object.freeze({ kind: 'node', ...fields });
}

export function validateHit(index: TargetIndex, hit: unknown): void {
  check(isPlainObject(hit) && isPlainObject(hit.worldPoint), 'Invalid pick result');
  assertPickSnapshot(index.snapshot, hit);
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
  const kind = index.kinds[slot];
  const { snapshot } = index;
  if (hit.kind === 'container') {
    const fi = hit.fragmentIndex;
    check(
      typeof fi === 'number' && Number.isInteger(fi) && fi >= 0 && fi < snapshot.fragments.length,
      'Invalid pick fragment index',
    );
    const fragment = snapshot.fragments[fi];
    check(
      kind === CONTAINER &&
        fragment !== undefined &&
        fragment.logicalContainerId === hit.id &&
        fragment.fragmentId === hit.fragmentId,
      'Pick result does not match the scene container',
    );
    return;
  }
  check(
    ((hit.kind === 'node' && kind === NODE) || (hit.kind === 'landmark' && kind === LANDMARK)) &&
      isPlainObject(hit.address) &&
      (hit.face === 'top' || hit.face === 'uMax' || hit.face === 'vMax'),
    'Invalid pick entity, address, or face',
  );
  const chunk = readEntityChunk(index, slot);
  const table = entityTable(index, slot);
  const row = index.rowOrFragmentCount[slot]!;
  const fragmentIndex = chunk[table].fragmentIndex[row]!;
  const fragment = snapshot.fragments[fragmentIndex]!;
  check(
    hit.address.chunk === index.chunkOrFragmentStart[slot] &&
      hit.address.kind === table &&
      hit.address.row === row &&
      hit.fragmentIndex === fragmentIndex &&
      hit.fragmentId === fragment.fragmentId &&
      hit.containerId === fragment.logicalContainerId &&
      (hit.kind === 'node' ||
        hit.landmarkKind === snapshot.landmarks[chunk.landmarks.entityIndex[row]!]!.kind),
    'Pick result does not match the scene entity',
  );
}

function groundBounds(snapshot: SceneSnapshot, fragments: readonly number[]): Readonly<Bounds> {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (const i of fragments) {
    const f = snapshot.fragments[i]!;
    minU = Math.min(minU, f.u);
    minV = Math.min(minV, f.v);
    maxU = Math.max(maxU, f.u + f.spanU);
    maxV = Math.max(maxV, f.v + f.spanV);
  }
  return Object.freeze({ minU, minV, minZ: 0, maxU, maxV, maxHeightZ: 0 });
}

export function buildHighlights(
  index: TargetIndex,
  selection: readonly string[],
  hoveredId: string | null,
  focusedId: string | null,
): readonly HighlightTarget[] {
  const byId = new Map<string, HighlightRole[]>();
  function add(id: string | null, role: HighlightRole): void {
    if (id !== null && index.slots.has(id)) {
      const current = byId.get(id);
      if (current === undefined) {
        byId.set(id, [role]);
      } else {
        current.push(role);
      }
    }
  }
  for (const id of selection) {
    add(id, 'selected');
  }
  add(hoveredId, 'hovered');
  add(focusedId, 'focused');

  const result: HighlightTarget[] = [];
  for (const [id, roles] of byId) {
    const slot = index.slots.get(id)!;
    Object.freeze(roles);
    if (index.kinds[slot] === CONTAINER) {
      const fragmentIndices = containerFragments(index, slot);
      result.push(
        Object.freeze({
          kind: 'container',
          id,
          roles,
          fragmentIndices,
          bounds: groundBounds(index.snapshot, fragmentIndices),
        }),
      );
      continue;
    }

    const chunk = readEntityChunk(index, slot);
    const ci = index.chunkOrFragmentStart[slot]!;
    const kind = entityTable(index, slot);
    const row = index.rowOrFragmentCount[slot]!;
    const columns = chunk[kind];
    check(
      hasObjectColumnLengths(
        columns,
        (kind === 'nodes' ? index.chunkNodeCounts : index.chunkLandmarkCounts)[ci]!,
      ),
      'Interaction highlight has detached geometry',
    );
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    const u = columns.u[row]!;
    const v = columns.v[row]!;
    const baseZ = columns.baseZ[row]!;
    const bounds = Object.freeze({
      minU: ou + u,
      minV: ov + v,
      minZ: baseZ,
      maxU: ou + (u + columns.spanU[row]!),
      maxV: ov + (v + columns.spanV[row]!),
      maxHeightZ: baseZ + columns.heightEnvelope[row]!,
    });
    const address = Object.freeze({ chunk: ci, kind, row });
    const fields = { id, roles, fragmentIndex: columns.fragmentIndex[row]!, address, bounds };
    if (kind === 'nodes') {
      result.push(Object.freeze({ kind: 'node', ...fields }));
    } else {
      const landmark = index.snapshot.landmarks[columns.entityIndex[row]!]!;
      result.push(Object.freeze({ kind: 'landmark', landmarkKind: landmark.kind, ...fields }));
    }
  }
  return Object.freeze(result.sort(compareHighlights));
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
  return a === b || (a.length === b.length && a.every((value, i) => value === b[i]));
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
        !sameArray(left.roles, right.roles) ||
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
