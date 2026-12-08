import { check, forEachDense, isPlainObject, isTypedArray } from '../guards.js';
import { hasObjectColumnLengths, hasObjectColumnTypes, type ObjectColumns } from './columns.js';
import type { Container } from './model.js';
import type { PackedNode, SceneSnapshot } from './snapshot.js';

interface SnapshotStructure {
  readonly containers: Map<string, Container>;
  readonly primaryFragments: Map<string, number>;
  readonly fragmentDepths: Uint32Array;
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
  for (const id of containers.keys()) {
    if (result.has(id)) {
      continue;
    }
    const chain = new Set<string>();
    let cursor: string | null = id;
    while (cursor !== null && !result.has(cursor)) {
      check(
        containers.has(cursor) && !chain.has(cursor),
        `Invalid or cyclic ${context}: ${cursor}`,
      );
      chain.add(cursor);
      cursor = parentOf(cursor);
    }
    let depth = cursor === null ? -1 : result.get(cursor)!;
    for (const member of Array.from(chain).reverse()) {
      result.set(member, ++depth);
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
): number {
  check(hasObjectColumnTypes(columns), 'Invalid snapshot object column type');
  const count = columns.entityIndex.length;
  check(hasObjectColumnLengths(columns, count), 'Inconsistent snapshot object column lengths');

  for (let row = 0; row < count; row++) {
    const entityIndex = columns.entityIndex[row]!;
    const entity = entities[entityIndex];
    const fragment = snapshot.fragments[columns.fragmentIndex[row]!];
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
    check(
      Number.isFinite(origin[0]! + u) &&
        Number.isFinite(origin[1]! + v) &&
        Number.isFinite(origin[0]! + (u + spanU)) &&
        Number.isFinite(origin[1]! + (v + spanV)) &&
        Number.isFinite(z + height) &&
        z >= 0 &&
        height >= 0 &&
        spanU > 0 &&
        spanV > 0,
      'Invalid snapshot object bounds',
    );
    marked[entityIndex] = 1;
  }
  return count;
}

export function validateSceneSnapshot(snapshot: SceneSnapshot): SnapshotStructure {
  check(
    isPlainObject(snapshot) &&
      snapshot.schemaVersion === 1 &&
      Number.isSafeInteger(snapshot.geometryRevision) &&
      snapshot.geometryRevision >= 0,
    'Invalid scene snapshot header',
  );
  const ids = new Set<string>();
  function addId(value: unknown): string {
    const id = readId(value);
    check(!ids.has(id), `Duplicate snapshot ID: ${id}`);
    ids.add(id);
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
  const primaryFragments = new Map<string, number>();
  forEachDense(snapshot.fragments, 'snapshot fragments', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot fragment');
    const id = readId(raw.fragmentId);
    check(!fragmentIds.has(id), `Duplicate fragment ID: ${id}`);
    fragmentIds.add(id);

    const { u, v, spanU, spanV, role, logicalContainerId, spatialHostId } = snapshot.fragments[i]!;
    check(
      role === 'primary' &&
        containers.has(logicalContainerId) &&
        containers.has(spatialHostId) &&
        !primaryFragments.has(logicalContainerId),
      `Invalid primary fragment or host: ${id}`,
    );
    check(
      Number.isFinite(u) &&
        Number.isFinite(v) &&
        Number.isFinite(spanU) &&
        Number.isFinite(spanV) &&
        spanU > 0 &&
        spanV > 0 &&
        Number.isFinite(u + spanU) &&
        Number.isFinite(v + spanV) &&
        u + spanU > u &&
        v + spanV > v,
      `Invalid ground bounds: ${id}`,
    );
    primaryFragments.set(logicalContainerId, i);
  });
  check(containers.size === primaryFragments.size, 'Missing primary fragment');
  const spatialDepths = depths(
    containers,
    (id) => {
      const host = snapshot.fragments[primaryFragments.get(id)!]!.spatialHostId;
      return host === id ? null : host;
    },
    'spatial host',
  );
  const fragmentDepths = new Uint32Array(snapshot.fragments.length);
  for (let i = 0; i < snapshot.fragments.length; i++) {
    fragmentDepths[i] = spatialDepths.get(snapshot.fragments[i]!.logicalContainerId)!;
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

  const seenNodes = new Uint8Array(snapshot.nodes.length);
  const seenLandmarks = new Uint8Array(snapshot.landmarks.length);
  let nodeCount = 0;
  let landmarkCount = 0;
  forEachDense(snapshot.chunks, 'snapshot chunks', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const { geometryRevision, origin, bounds, nodes, landmarks } = snapshot.chunks[i]!;
    check(
      geometryRevision === snapshot.geometryRevision &&
        isTypedArray(origin, '[object Float64Array]') &&
        origin.byteLength === 24 &&
        Number.isFinite(origin[0]) &&
        Number.isFinite(origin[1]) &&
        origin[2] === 0,
      'Invalid or detached snapshot chunk origin',
    );
    check(isPlainObject(bounds), 'Expected snapshot chunk bounds');
    const { minU, minV, minZ, maxU, maxV, maxHeightZ } = bounds;
    check(
      Number.isFinite(minU) &&
        Number.isFinite(minV) &&
        Number.isFinite(minZ) &&
        Number.isFinite(maxU) &&
        Number.isFinite(maxV) &&
        Number.isFinite(maxHeightZ) &&
        minU <= maxU &&
        minV <= maxV &&
        minZ >= 0 &&
        minZ <= maxHeightZ,
      'Invalid snapshot chunk bounds',
    );
    nodeCount += validateColumns(nodes, snapshot.nodes, seenNodes, snapshot, origin);
    landmarkCount += validateColumns(
      landmarks,
      snapshot.landmarks,
      seenLandmarks,
      snapshot,
      origin,
    );
  });
  check(
    nodeCount === snapshot.nodes.length && landmarkCount === snapshot.landmarks.length,
    'Missing or detached snapshot object rows',
  );
  return { containers, primaryFragments, fragmentDepths };
}
