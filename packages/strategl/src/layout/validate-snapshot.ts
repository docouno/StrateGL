import { check, forEachDense, isPlainObject, isTypedArray } from '../guards.js';
import { hasObjectColumnLengths, hasObjectColumnTypes, type ObjectColumns } from './columns.js';
import type { Container } from './model.js';
import { f64AddUp, MAX_FLOAT32 } from './round-bounds.js';
import type { Bounds, PackedNode, SceneSnapshot } from './snapshot.js';

export interface ValidatedSnapshotStructure {
  readonly fragmentDepths: Uint32Array;
}

export interface ValidatedTargetData {
  readonly slots: Map<string, number>;
  readonly primaryFragments: Uint32Array;
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
}

interface TargetBuffers {
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
}

export function hasValidOrigin(origin: unknown): origin is Float64Array<ArrayBuffer> {
  return (
    isTypedArray(origin, 'Float64Array') &&
    origin.byteLength === 24 &&
    Number.isFinite(origin[0]) &&
    Number.isFinite(origin[1]) &&
    origin[2] === 0
  );
}

export function isValidBounds(bounds: unknown): bounds is Bounds {
  if (bounds === null || typeof bounds !== 'object') {
    return false;
  }
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = bounds as Bounds;
  return (
    Number.isFinite(minU) &&
    Number.isFinite(minV) &&
    Number.isFinite(minZ) &&
    Number.isFinite(maxU) &&
    Number.isFinite(maxV) &&
    Number.isFinite(maxHeightZ) &&
    minU <= maxU &&
    minV <= maxV &&
    minZ >= 0 &&
    minZ <= maxHeightZ
  );
}

function readId(value: unknown): string {
  check(typeof value === 'string' && value.length > 0, 'Expected a nonempty snapshot ID');
  return value;
}

/** Parent-first depths with a single visit per ID, including on deep chains. */
function depths(
  containers: ReadonlyMap<string, Container>,
  parentOf: (id: string) => string | null,
  context: string,
): Map<string, number> {
  const result = new Map<string, number>();
  const chain: string[] = [];
  for (const id of containers.keys()) {
    if (result.has(id)) {
      continue;
    }
    chain.length = 0;
    let cursor: string | null = id;
    let depth = -1;
    while (cursor !== null) {
      const existing = result.get(cursor);
      if (existing !== undefined) {
        if (existing === -1) {
          throw new RangeError(`Invalid or cyclic ${context}: ${cursor}`);
        }
        depth = existing;
        break;
      }
      if (!containers.has(cursor)) {
        throw new RangeError(`Invalid or cyclic ${context}: ${cursor}`);
      }
      result.set(cursor, -1);
      chain.push(cursor);
      cursor = parentOf(cursor);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      result.set(chain[i]!, ++depth);
    }
  }
  return result;
}

function validateColumns(
  columns: ObjectColumns,
  entities: readonly PackedNode[],
  marked: Uint8Array,
  snapshot: SceneSnapshot,
  origin: Float64Array,
  bounds: Bounds,
  chunkIndex: number,
  entityOffset: number,
  targets: TargetBuffers | null,
): number {
  check(hasObjectColumnTypes(columns), 'Invalid snapshot object column type');
  const count = columns.entityIndex.length;
  check(hasObjectColumnLengths(columns, count), 'Inconsistent snapshot object column lengths');

  const ou = origin[0]!;
  const ov = origin[1]!;
  for (let row = 0; row < count; row++) {
    const entityIndex = columns.entityIndex[row]!;
    const entity = entities[entityIndex];
    const fragIndex = columns.fragmentIndex[row]!;
    const fragment = snapshot.fragments[fragIndex];
    check(
      entity !== undefined &&
        fragment !== undefined &&
        entity.containerId === fragment.logicalContainerId &&
        marked[entityIndex] === 0,
      'Invalid or duplicate snapshot object row',
    );
    const u = columns.u[row]!;
    const v = columns.v[row]!;
    const z = columns.baseZ[row]!;
    const height = columns.heightEnvelope[row]!;
    const spanU = columns.spanU[row]!;
    const spanV = columns.spanV[row]!;
    const minU = ou + u;
    const minV = ov + v;
    const maxU = minU + spanU;
    const maxV = minV + spanV;
    const maxZ = z + height;
    check(
      Number.isFinite(minU) &&
        Number.isFinite(minV) &&
        Number.isFinite(maxU) &&
        Number.isFinite(maxV) &&
        Number.isFinite(maxZ) &&
        u + spanU > u &&
        v + spanV > v &&
        maxU > minU &&
        maxV > minV &&
        ou + (u + spanU) > minU &&
        ov + (v + spanV) > minV &&
        z >= 0 &&
        height >= 0 &&
        (height === 0 || Math.fround(z + height) > z) &&
        spanU > 0 &&
        spanV > 0,
      'Invalid snapshot object bounds',
    );
    const groupedMaxU = ou + f64AddUp(u, spanU);
    const groupedMaxV = ov + f64AddUp(v, spanV);
    const localMaxZ = f64AddUp(z, height);
    check(
      localMaxZ <= MAX_FLOAT32 &&
        Number.isFinite(groupedMaxU) &&
        Number.isFinite(groupedMaxV) &&
        bounds.minU <= minU &&
        maxU <= bounds.maxU &&
        groupedMaxU <= bounds.maxU &&
        bounds.minV <= minV &&
        maxV <= bounds.maxV &&
        groupedMaxV <= bounds.maxV &&
        bounds.minZ <= z &&
        maxZ <= bounds.maxHeightZ &&
        localMaxZ <= bounds.maxHeightZ,
      'Invalid snapshot object bounds',
    );
    marked[entityIndex] = 1;
    if (targets !== null) {
      const target = entityOffset + entityIndex;
      targets.entityChunks[target] = chunkIndex;
      targets.entityRows[target] = row;
      const prev = targets.fragmentEntityCounts[fragIndex]!;
      if (prev === 0) {
        targets.fragmentMinChunk[fragIndex] = chunkIndex;
      }
      targets.fragmentEntityCounts[fragIndex] = prev + 1;
      targets.fragmentMaxChunk[fragIndex] = chunkIndex;
    }
  }
  return count;
}

export function validateSceneSnapshot(snapshot: SceneSnapshot): ValidatedSnapshotStructure;
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  collectTargets: true,
): ValidatedTargetData;
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  collectTargets = false,
): ValidatedSnapshotStructure | ValidatedTargetData {
  check(
    isPlainObject(snapshot) &&
      snapshot.schemaVersion === 1 &&
      Number.isSafeInteger(snapshot.geometryRevision) &&
      snapshot.geometryRevision >= 0,
    'Invalid scene snapshot header',
  );
  const slots = collectTargets ? new Map<string, number>() : null;
  const ids = collectTargets ? null : new Set<string>();
  let nextSlot = 0;
  function addId(value: unknown): string {
    const id = readId(value);
    if (slots !== null) {
      const prevSize = slots.size;
      slots.set(id, nextSlot);
      if (slots.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
      nextSlot++;
    } else {
      const prevSize = ids!.size;
      ids!.add(id);
      if (ids!.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
    }
    return id;
  }

  const containers = new Map<string, Container>();
  forEachDense(snapshot.containers, 'snapshot containers', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot container');
    const id = addId(raw.id);
    check(raw.parentId === null || typeof raw.parentId === 'string', 'Invalid container parent');
    containers.set(id, snapshot.containers[i]!);
  });
  depths(containers, (id) => containers.get(id)!.parentId, 'container parent');

  const fragmentIds = new Set<string>();
  const primaryFragmentMap = new Map<string, number>();
  const primaryFragments = collectTargets ? new Uint32Array(snapshot.containers.length) : null;
  forEachDense(snapshot.fragments, 'snapshot fragments', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot fragment');
    const id = readId(raw.fragmentId);
    const prevFragmentCount = fragmentIds.size;
    fragmentIds.add(id);
    if (fragmentIds.size === prevFragmentCount) {
      throw new RangeError(`Duplicate fragment ID: ${id}`);
    }

    const { u, v, spanU, spanV, role, logicalContainerId, spatialHostId } = snapshot.fragments[i]!;
    if (
      role !== 'primary' ||
      !containers.has(logicalContainerId) ||
      !containers.has(spatialHostId) ||
      primaryFragmentMap.has(logicalContainerId)
    ) {
      throw new RangeError(`Invalid primary fragment or host: ${id}`);
    }
    if (!(
      Number.isFinite(u) &&
      Number.isFinite(v) &&
      Number.isFinite(spanU) &&
      Number.isFinite(spanV) &&
      spanU > 0 &&
      spanV > 0 &&
      Number.isFinite(u + spanU) &&
      Number.isFinite(v + spanV) &&
      u + spanU > u &&
      v + spanV > v
    )) {
      throw new RangeError(`Invalid ground bounds: ${id}`);
    }
    f64AddUp(u, spanU);
    f64AddUp(v, spanV);
    primaryFragmentMap.set(logicalContainerId, i);
    if (primaryFragments !== null) {
      primaryFragments[slots!.get(logicalContainerId)!] = i;
    }
  });
  check(containers.size === primaryFragmentMap.size, 'Missing primary fragment');

  const spatialDepths = depths(
    containers,
    (id) => {
      const host = snapshot.fragments[primaryFragmentMap.get(id)!]!.spatialHostId;
      return host === id ? null : host;
    },
    'spatial host',
  );
  let fragmentDepths: Uint32Array | null = null;
  if (!collectTargets) {
    fragmentDepths = new Uint32Array(snapshot.fragments.length);
    for (let i = 0; i < snapshot.fragments.length; i++) {
      fragmentDepths[i] = spatialDepths.get(snapshot.fragments[i]!.logicalContainerId)!;
    }
  }

  function validateEntity(raw: unknown): asserts raw is Record<string, unknown> {
    check(isPlainObject(raw), 'Invalid snapshot entity');
    addId(raw.id);
    check(
      typeof raw.containerId === 'string' && containers.has(raw.containerId),
      'Unknown entity container',
    );
  }
  forEachDense(snapshot.nodes, 'snapshot nodes', validateEntity);
  forEachDense(snapshot.landmarks, 'snapshot landmarks', (raw) => {
    validateEntity(raw);
    readId(raw.kind);
  });

  const totalTargets =
    snapshot.containers.length + snapshot.nodes.length + snapshot.landmarks.length;
  if (collectTargets) {
    check(totalTargets <= 0xffffffff, 'Too many interaction targets');
  }
  const chunks = snapshot.chunks;
  forEachDense(chunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
  });
  const totalEntities = snapshot.nodes.length + snapshot.landmarks.length;
  const targets: TargetBuffers | null = collectTargets
    ? {
        entityChunks: new Uint32Array(totalEntities),
        entityRows: new Uint32Array(totalEntities),
        fragmentEntityCounts: new Uint32Array(snapshot.fragments.length),
        fragmentMinChunk: new Uint32Array(snapshot.fragments.length),
        fragmentMaxChunk: new Uint32Array(snapshot.fragments.length),
      }
    : null;
  const chunkNodeCounts = collectTargets ? new Uint32Array(chunks.length) : null;
  const chunkLandmarkCounts = collectTargets ? new Uint32Array(chunks.length) : null;

  const seenNodes = new Uint8Array(snapshot.nodes.length);
  const seenLandmarks = new Uint8Array(snapshot.landmarks.length);
  let nodeCount = 0;
  let landmarkCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    const { geometryRevision, origin, bounds, nodes, landmarks } = chunks[i]!;
    check(
      geometryRevision === snapshot.geometryRevision && hasValidOrigin(origin),
      'Invalid or detached snapshot chunk origin',
    );
    check(isPlainObject(bounds) && isValidBounds(bounds), 'Invalid snapshot chunk bounds');
    const chunkNodes = validateColumns(
      nodes,
      snapshot.nodes,
      seenNodes,
      snapshot,
      origin,
      bounds,
      i,
      0,
      targets,
    );
    const chunkLandmarks = validateColumns(
      landmarks,
      snapshot.landmarks,
      seenLandmarks,
      snapshot,
      origin,
      bounds,
      i,
      snapshot.nodes.length,
      targets,
    );
    if (chunkNodeCounts !== null && chunkLandmarkCounts !== null) {
      chunkNodeCounts[i] = chunkNodes;
      chunkLandmarkCounts[i] = chunkLandmarks;
    }
    nodeCount += chunkNodes;
    landmarkCount += chunkLandmarks;
  }
  check(
    nodeCount === snapshot.nodes.length && landmarkCount === snapshot.landmarks.length,
    'Missing or detached snapshot object rows',
  );
  if (targets !== null) {
    return {
      slots: slots!,
      primaryFragments: primaryFragments!,
      entityChunks: targets.entityChunks,
      entityRows: targets.entityRows,
      chunkNodeCounts: chunkNodeCounts!,
      chunkLandmarkCounts: chunkLandmarkCounts!,
      fragmentEntityCounts: targets.fragmentEntityCounts,
      fragmentMinChunk: targets.fragmentMinChunk,
      fragmentMaxChunk: targets.fragmentMaxChunk,
    };
  }
  return { fragmentDepths: fragmentDepths! };
}
