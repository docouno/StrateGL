import { isPlainObject, isTypedArray } from '../guards.js';
import { hasObjectColumnLengths } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import {
  decodeSpatialIndex,
  SPATIAL_NODE_SIZE,
  type SpatialIndex,
} from '../layout/spatial-index.js';
import { validateCameraView, type CameraView } from '../viewport/camera.js';
import { ISO_HEIGHT, lower, upper, type WorldPoint } from '../viewport/geometry.js';
import type {
  AssemblyDetail,
  AssemblySilhouette,
  AssemblySource,
  CompiledWorldPack,
} from '../world/types.js';
import { recordPickSnapshot } from './pick-snapshot.js';

export type PickFace = 'top' | 'uMax' | 'vMax';

interface ObjectHit {
  readonly id: string;
  readonly containerId: string;
  readonly fragmentId: string;
  readonly fragmentIndex: number;
  readonly address: RowAddress;
  readonly worldPoint: WorldPoint;
  readonly face: PickFace;
}

export type PickResult =
  | (ObjectHit & { readonly kind: 'node' })
  | (ObjectHit & { readonly kind: 'landmark'; readonly landmarkKind: string })
  | {
      readonly kind: 'container';
      readonly id: string;
      readonly fragmentId: string;
      readonly fragmentIndex: number;
      readonly worldPoint: WorldPoint;
    }
  | { readonly kind: 'background'; readonly worldPoint: WorldPoint };

export interface PickQuery {
  readonly snapshot: SceneSnapshot;
  readonly index: SpatialIndex;
  readonly camera: CameraView;
  readonly world: CompiledWorldPack;
  readonly xCss: number;
  readonly yCss: number;
  readonly detail?: AssemblyDetail;
}

type DecodedIndex = ReturnType<typeof decodeSpatialIndex>;

const MISS = -Infinity;
// A 32-bit leaf count allows at most eight levels with fan-out 16.
const STACK_CAPACITY = 8 * SPATIAL_NODE_SIZE;
const ISOMETRIC = /* @__PURE__ */ Object.freeze({ mode: 'isometric' } as const);

function frontOf(aZ: number, a: number, bZ: number, b: number): boolean {
  return aZ > bZ || (aZ === bZ && a < b);
}

/** Drains candidate chunks in depth order without allocating a sort buffer on each pick. */
class ChunkCandidates {
  chunks = new Uint32Array(SPATIAL_NODE_SIZE);
  exits = new Float64Array(SPATIAL_NODE_SIZE);
  size = 0;

  push(chunk: number, exit: number): void {
    let i = this.size++;
    if (i === this.chunks.length) {
      const chunks = new Uint32Array(i * 2);
      const exits = new Float64Array(i * 2);
      chunks.set(this.chunks);
      exits.set(this.exits);
      this.chunks = chunks;
      this.exits = exits;
    }
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!frontOf(exit, chunk, this.exits[parent]!, this.chunks[parent]!)) {
        break;
      }
      this.chunks[i] = this.chunks[parent]!;
      this.exits[i] = this.exits[parent]!;
      i = parent;
    }
    this.chunks[i] = chunk;
    this.exits[i] = exit;
  }

  pop(): number {
    const first = this.chunks[0]!;
    const size = --this.size;
    const chunk = this.chunks[size]!;
    const exit = this.exits[size]!;
    let i = 0;
    for (let child = 1; child < size; child = i * 2 + 1) {
      const right = child + 1;
      if (
        right < size &&
        frontOf(this.exits[right]!, this.chunks[right]!, this.exits[child]!, this.chunks[child]!)
      ) {
        child = right;
      }
      if (!frontOf(this.exits[child]!, this.chunks[child]!, exit, chunk)) {
        break;
      }
      this.chunks[i] = this.chunks[child]!;
      this.exits[i] = this.exits[child]!;
      i = child;
    }
    this.chunks[i] = chunk;
    this.exits[i] = exit;
    return first;
  }
}

function createScratch() {
  return {
    stackNodes: new Uint32Array(STACK_CAPACITY),
    stackLevels: new Uint32Array(STACK_CAPACITY),
    stackExits: new Float64Array(STACK_CAPACITY),
    candidates: new ChunkCandidates(),
    rayU: 0,
    rayV: 0,
    rayULo: 0,
    rayUHi: 0,
    rayVLo: 0,
    rayVHi: 0,
    centerULo: 0,
    centerUHi: 0,
    centerVLo: 0,
    centerVHi: 0,
    bestZ: MISS,
    bestChunk: 0,
    bestObject: 0,
    bestFace: 'top' as PickFace,
    hitFace: 'top' as PickFace,
  };
}

type Scratch = ReturnType<typeof createScratch>;
const sharedScratch: Scratch = /* @__PURE__ */ createScratch();
let scratchBusy = false;

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected finite ${name}`);
  }
  return value;
}

function hasOrigin(chunk: unknown): chunk is Pick<Chunk, 'origin'> {
  const origin =
    chunk !== null && typeof chunk === 'object' && 'origin' in chunk ? chunk.origin : undefined;
  return (
    isTypedArray(origin, '[object Float64Array]') &&
    origin.length === 3 &&
    Number.isFinite(origin[0]) &&
    Number.isFinite(origin[1]) &&
    origin[2] === 0
  );
}

function assertSnapshotMatch(snapshot: SceneSnapshot, tree: DecodedIndex, index: SpatialIndex) {
  if (
    !isPlainObject(snapshot) ||
    snapshot.schemaVersion !== 1 ||
    snapshot.geometryRevision !== index.geometryRevision ||
    !Array.isArray(snapshot.chunks) ||
    snapshot.chunks.length !== index.chunkCount ||
    !Array.isArray(snapshot.fragments) ||
    snapshot.fragments.length !== index.fragmentCount ||
    !Array.isArray(snapshot.nodes) ||
    snapshot.nodes.length !== tree.nodeCount ||
    !Array.isArray(snapshot.landmarks) ||
    snapshot.landmarks.length !== index.entityCount - tree.nodeCount ||
    (index.chunkCount > 0 && !hasOrigin(snapshot.chunks[0]))
  ) {
    throw new RangeError('Snapshot does not match the spatial index or has been transferred');
  }
}

function checkedChunk(snapshot: SceneSnapshot, tree: DecodedIndex, ci: number): Chunk {
  const chunk = snapshot.chunks[ci];
  if (
    !hasOrigin(chunk) ||
    chunk.geometryRevision !== snapshot.geometryRevision ||
    !hasObjectColumnLengths(chunk.nodes, tree.chunkNodeCounts[ci]!) ||
    !hasObjectColumnLengths(chunk.landmarks, tree.chunkLandmarkCounts[ci]!)
  ) {
    throw new RangeError(`Snapshot chunk ${ci} does not match the spatial index`);
  }
  return chunk;
}

function includesPoint(
  minU: number,
  minV: number,
  maxU: number,
  maxV: number,
  uLo: number,
  uHi: number,
  vLo: number,
  vHi: number,
): boolean {
  return lower(minU) <= uHi && uLo <= upper(maxU) && lower(minV) <= vHi && vLo <= upper(maxV);
}

function sweptExit(
  minU: number,
  minV: number,
  minZ: number,
  maxU: number,
  maxV: number,
  maxZ: number,
  uLo: number,
  uHi: number,
  vLo: number,
  vHi: number,
): number {
  const enter = Math.max(
    lower(minZ),
    lower((lower(minU) - uHi) / ISO_HEIGHT),
    lower((lower(minV) - vHi) / ISO_HEIGHT),
  );
  const exit = Math.min(
    upper(maxZ),
    upper((upper(maxU) - uLo) / ISO_HEIGHT),
    upper((upper(maxV) - vLo) / ISO_HEIGHT),
  );
  return enter <= exit ? exit : MISS;
}

function pushRange(
  scratch: Scratch,
  sp: number,
  start: number,
  end: number,
  level: number,
): number {
  for (let i = end - 1; i >= start; i--) {
    scratch.stackNodes[sp] = i;
    scratch.stackLevels[sp++] = level;
  }
  return sp;
}

function collectChunks(tree: DecodedIndex, iso: boolean, scratch: Scratch): void {
  const { chunkTreeLevels: levels, chunkTreeBoxes: boxes, chunkTreeIndices: indices } = tree;
  const { rayULo, rayUHi, rayVLo, rayVHi, centerULo, centerUHi, centerVLo, centerVHi } = scratch;
  const candidates = scratch.candidates;
  candidates.size = 0;
  let level = levels.length - 1;
  let sp = pushRange(scratch, 0, levels[level - 1] ?? 0, levels[level] ?? 0, level);
  while (sp > 0) {
    const offset = scratch.stackNodes[--sp]! * 6;
    level = scratch.stackLevels[sp]!;
    // Widen in world space before subtracting the camera center. At a large
    // origin both can round to the same value even if the ray is just inside.
    const minU = lower(boxes[offset]!) - centerUHi;
    const minV = lower(boxes[offset + 1]!) - centerVHi;
    const maxU = upper(boxes[offset + 3]!) - centerULo;
    const maxV = upper(boxes[offset + 4]!) - centerVLo;
    const zExit = iso
      ? sweptExit(
          minU,
          minV,
          boxes[offset + 2]!,
          maxU,
          maxV,
          boxes[offset + 5]!,
          rayULo,
          rayUHi,
          rayVLo,
          rayVHi,
        )
      : includesPoint(minU, minV, maxU, maxV, rayULo, rayUHi, rayVLo, rayVHi)
        ? 0
        : MISS;
    if (zExit === MISS) {
      continue;
    }
    const index = indices[offset / 6]!;
    if (level > 0) {
      sp = pushRange(
        scratch,
        sp,
        index,
        Math.min(index + SPATIAL_NODE_SIZE, levels[level - 1]!),
        level - 1,
      );
    } else if (tree.chunkNodeCounts[index]! + tree.chunkLandmarkCounts[index]! > 0) {
      candidates.push(index, zExit);
    }
  }
}

function silhouetteExit(
  silhouette: AssemblySilhouette,
  u: number,
  v: number,
  baseZ: number,
  spanU: number,
  spanV: number,
  rayU: number,
  rayV: number,
  scratch: Scratch,
): number {
  if (silhouette.type === 'rectangle') {
    const qU = rayU + ISO_HEIGHT * baseZ;
    const qV = rayV + ISO_HEIGHT * baseZ;
    scratch.hitFace = 'top';
    return qU >= u && qU <= u + spanU && qV >= v && qV <= v + spanV ? baseZ : MISS;
  }

  let best = MISS;
  for (const { min, max } of silhouette.boxes) {
    const top = baseZ + max[2];
    const uMax = (u + max[0] - rayU) / ISO_HEIGHT;
    const vMax = (v + max[1] - rayV) / ISO_HEIGHT;
    const enter = Math.max(
      baseZ + min[2],
      (u + min[0] - rayU) / ISO_HEIGHT,
      (v + min[1] - rayV) / ISO_HEIGHT,
    );
    const exit = Math.min(top, uMax, vMax);
    if (enter <= exit && exit > best) {
      best = exit;
      // Match the visible face order of the Assembly box template.
      scratch.hitFace = exit === top ? 'top' : exit === vMax ? 'vMax' : 'uMax';
    }
  }
  return best;
}

function scanChunk(
  tree: DecodedIndex,
  query: PickQuery,
  scratch: Scratch,
  ci: number,
  iso: boolean,
): void {
  const { snapshot, camera } = query;
  const chunk = checkedChunk(snapshot, tree, ci);
  const localU = camera.centerU - chunk.origin[0]! + scratch.rayU;
  const localV = camera.centerV - chunk.origin[1]! + scratch.rayV;
  const uLo = lower(localU);
  const uHi = upper(localU);
  const vLo = lower(localV);
  const vHi = upper(localV);
  const nodeCount = tree.chunkNodeCounts[ci]!;
  const levelOffset = tree.chunkEntityLevelOffsets[ci]!;
  const nodeOffset = tree.chunkEntityNodeOffsets[ci]!;
  const { entityTreeLevels: levels, entityTreeBoxes: boxes, entityTreeIndices: indices } = tree;
  let level = tree.chunkEntityLevelOffsets[ci + 1]! - levelOffset - 1;
  let start = level > 0 ? levels[levelOffset + level - 1]! : 0;
  let end = levels[levelOffset + level]!;
  let sp = 0;

  walk: for (;;) {
    // Sort siblings by increasing depth bound in-place. The stack pops the
    // closest subtree first and can skip the rest once it has an exact hit.
    const segment = sp;
    for (let node = start; node < end; node++) {
      const offset = (nodeOffset + node) * 6;
      const minU = boxes[offset]!;
      const minV = boxes[offset + 1]!;
      const maxU = boxes[offset + 3]!;
      const maxV = boxes[offset + 4]!;
      const zExit = iso
        ? sweptExit(
            minU,
            minV,
            boxes[offset + 2]!,
            maxU,
            maxV,
            boxes[offset + 5]!,
            uLo,
            uHi,
            vLo,
            vHi,
          )
        : includesPoint(minU, minV, maxU, maxV, uLo, uHi, vLo, vHi)
          ? 0
          : MISS;
      if (zExit === MISS || zExit < scratch.bestZ) {
        continue;
      }
      let pos = sp++;
      while (
        pos > segment &&
        frontOf(scratch.stackExits[pos - 1]!, scratch.stackNodes[pos - 1]!, zExit, node)
      ) {
        scratch.stackNodes[pos] = scratch.stackNodes[pos - 1]!;
        scratch.stackExits[pos] = scratch.stackExits[pos - 1]!;
        pos--;
      }
      scratch.stackNodes[pos] = node;
      scratch.stackLevels[sp - 1] = level;
      scratch.stackExits[pos] = zExit;
    }

    while (sp > 0) {
      const node = scratch.stackNodes[--sp]!;
      if (scratch.stackExits[sp]! < scratch.bestZ) {
        continue;
      }
      level = scratch.stackLevels[sp]!;
      const object = indices[nodeOffset + node]!;
      if (level > 0) {
        start = object;
        end = Math.min(start + SPATIAL_NODE_SIZE, levels[levelOffset + level - 1]!);
        level--;
        continue walk;
      }
      const hitZ = resolveObject(query, chunk, object, nodeCount, iso, localU, localV, scratch);
      if (
        hitZ !== MISS &&
        (hitZ > scratch.bestZ ||
          (hitZ === scratch.bestZ &&
            (ci < scratch.bestChunk || (ci === scratch.bestChunk && object < scratch.bestObject))))
      ) {
        scratch.bestZ = hitZ;
        scratch.bestChunk = ci;
        scratch.bestObject = object;
        scratch.bestFace = scratch.hitFace;
      }
    }
    return;
  }
}

function resolveObject(
  query: PickQuery,
  chunk: Chunk,
  object: number,
  nodeCount: number,
  iso: boolean,
  localU: number,
  localV: number,
  scratch: Scratch,
): number {
  const { snapshot, world, detail } = query;
  const isNode = object < nodeCount;
  const row = isNode ? object : object - nodeCount;
  const columns = isNode ? chunk.nodes : chunk.landmarks;
  const entityIndex = columns.entityIndex[row]!;
  const fragmentIndex = columns.fragmentIndex[row]!;
  const node = isNode ? snapshot.nodes[entityIndex] : undefined;
  const landmark = isNode ? undefined : snapshot.landmarks[entityIndex];
  const entity = node ?? landmark;
  if (entity === undefined || snapshot.fragments[fragmentIndex] === undefined) {
    throw new RangeError('Invalid spatial index object reference');
  }

  const u = columns.u[row]!;
  const v = columns.v[row]!;
  const spanU = columns.spanU[row]!;
  const spanV = columns.spanV[row]!;
  if (!iso) {
    scratch.hitFace = 'top';
    return localU >= u && localU <= u + spanU && localV >= v && localV <= v + spanV ? 0 : MISS;
  }

  const footprint = [spanU, spanV] as const;
  const heightEnvelope = columns.heightEnvelope[row]!;
  const source: AssemblySource = landmark
    ? { type: 'landmark', kind: landmark.kind, footprint, heightEnvelope }
    : { type: 'node', footprint, heightEnvelope };
  const { silhouette } = world.resolve({
    source,
    view: ISOMETRIC,
    detail: detail ?? 'full',
    attributes: entity.attributes,
  });
  return silhouetteExit(
    silhouette,
    u,
    v,
    columns.baseZ[row]!,
    spanU,
    spanV,
    localU,
    localV,
    scratch,
  );
}

function findFragment(
  snapshot: SceneSnapshot,
  tree: DecodedIndex,
  camera: CameraView,
  scratch: Scratch,
): number {
  const {
    fragmentTreeLevels: levels,
    fragmentTreeBoxes: boxes,
    fragmentTreeIndices: indices,
  } = tree;
  const { centerULo, centerUHi, centerVLo, centerVHi, rayULo, rayUHi, rayVLo, rayVHi } = scratch;
  let level = levels.length - 1;
  let sp = pushRange(scratch, 0, levels[level - 1] ?? 0, levels[level] ?? 0, level);
  let bestFragment = -1;
  let bestDepth = -1;
  while (sp > 0) {
    const node = scratch.stackNodes[--sp]!;
    level = scratch.stackLevels[sp]!;
    const offset = node * 4;
    if (
      !includesPoint(
        lower(boxes[offset]!) - centerUHi,
        lower(boxes[offset + 1]!) - centerVHi,
        upper(boxes[offset + 2]!) - centerULo,
        upper(boxes[offset + 3]!) - centerVLo,
        rayULo,
        rayUHi,
        rayVLo,
        rayVHi,
      )
    ) {
      continue;
    }
    const index = indices[node]!;
    if (level > 0) {
      sp = pushRange(
        scratch,
        sp,
        index,
        Math.min(index + SPATIAL_NODE_SIZE, levels[level - 1]!),
        level - 1,
      );
      continue;
    }
    const depth = tree.fragmentDepths[index]!;
    if (depth < bestDepth || (depth === bestDepth && index <= bestFragment)) {
      continue;
    }
    const fragment = snapshot.fragments[index];
    if (fragment === undefined) {
      throw new RangeError('Invalid spatial index fragment reference');
    }
    const du = camera.centerU - fragment.u + scratch.rayU;
    const dv = camera.centerV - fragment.v + scratch.rayV;
    if (du >= 0 && du <= fragment.spanU && dv >= 0 && dv <= fragment.spanV) {
      bestFragment = index;
      bestDepth = depth;
    }
  }
  return bestFragment;
}

function worldPoint(u: number, v: number, z: number): WorldPoint {
  return { u: finite(u, 'hit u'), v: finite(v, 'hit v'), z: z === 0 ? 0 : z };
}

function objectHit(
  snapshot: SceneSnapshot,
  camera: CameraView,
  tree: DecodedIndex,
  scratch: Scratch,
): PickResult {
  const ci = scratch.bestChunk;
  const oi = scratch.bestObject;
  const chunk = snapshot.chunks[ci]!;
  const nodes = tree.chunkNodeCounts[ci]!;
  const kind = oi < nodes ? 'nodes' : 'landmarks';
  const columns = chunk[kind];
  const row = kind === 'nodes' ? oi : oi - nodes;
  const entityIndex = columns.entityIndex[row]!;
  const fragmentIndex = columns.fragmentIndex[row]!;
  const { fragmentId } = snapshot.fragments[fragmentIndex]!;
  const entity = snapshot[kind][entityIndex]!;
  const z = scratch.bestZ;
  const ou = chunk.origin[0]!;
  const ov = chunk.origin[1]!;
  const hit: ObjectHit = {
    id: entity.id,
    containerId: entity.containerId,
    fragmentId,
    fragmentIndex,
    address: { chunk: ci, kind, row },
    worldPoint: worldPoint(
      ou + (camera.centerU - ou + scratch.rayU + ISO_HEIGHT * z),
      ov + (camera.centerV - ov + scratch.rayV + ISO_HEIGHT * z),
      z,
    ),
    face: scratch.bestFace,
  };
  return kind === 'nodes'
    ? { ...hit, kind: 'node' }
    : { ...hit, kind: 'landmark', landmarkKind: snapshot.landmarks[entityIndex]!.kind };
}

/** Resolve one CSS-pixel point synchronously against the visible Assembly geometry. */
export function pick(query: PickQuery): PickResult {
  if (!isPlainObject(query)) {
    throw new RangeError('Expected a pick query object');
  }
  const { index, snapshot, camera, world, xCss, yCss, detail } = query;
  const tree = decodeSpatialIndex(index);
  assertSnapshotMatch(snapshot, tree, index);
  const planZoom = validateCameraView(camera);
  finite(xCss, 'xCss');
  finite(yCss, 'yCss');
  if (detail !== undefined && detail !== 'full' && detail !== 'coarse') {
    throw new RangeError('Invalid Assembly detail');
  }
  if (typeof world?.resolve !== 'function') {
    throw new RangeError('Expected a compiled WorldPack');
  }
  if (camera.widthCss === 0 || camera.heightCss === 0) {
    return recordPickSnapshot(snapshot, {
      kind: 'background',
      worldPoint: worldPoint(camera.centerU, camera.centerV, 0),
    });
  }

  const dx = finite((xCss - camera.widthCss * 0.5) / planZoom, 'projected x');
  const dy = finite((yCss - camera.heightCss * 0.5) / planZoom, 'projected y');
  const iso = camera.mode === 'isometric';
  const ownsScratch = !scratchBusy;
  const scratch = ownsScratch ? sharedScratch : createScratch();
  if (ownsScratch) {
    scratchBusy = true;
  }
  try {
    scratch.rayU = finite(iso ? dy + dx * 0.5 : dx, 'ray u');
    scratch.rayV = finite(iso ? dy - dx * 0.5 : dy, 'ray v');
    scratch.rayULo = lower(scratch.rayU);
    scratch.rayUHi = upper(scratch.rayU);
    scratch.rayVLo = lower(scratch.rayV);
    scratch.rayVHi = upper(scratch.rayV);
    scratch.centerULo = lower(camera.centerU);
    scratch.centerUHi = upper(camera.centerU);
    scratch.centerVLo = lower(camera.centerV);
    scratch.centerVHi = upper(camera.centerV);
    scratch.bestZ = MISS;

    collectChunks(tree, iso, scratch);
    const candidates = scratch.candidates;
    while (candidates.size > 0 && candidates.exits[0]! >= scratch.bestZ) {
      scanChunk(tree, query, scratch, candidates.pop(), iso);
      if (!iso && scratch.bestZ !== MISS) {
        break;
      }
    }
    if (scratch.bestZ !== MISS) {
      return recordPickSnapshot(snapshot, objectHit(snapshot, camera, tree, scratch));
    }
    const fragmentIndex = findFragment(snapshot, tree, camera, scratch);
    if (fragmentIndex >= 0) {
      const fragment = snapshot.fragments[fragmentIndex]!;
      return recordPickSnapshot(snapshot, {
        kind: 'container',
        id: fragment.logicalContainerId,
        fragmentId: fragment.fragmentId,
        fragmentIndex,
        worldPoint: worldPoint(
          fragment.u + (camera.centerU - fragment.u + scratch.rayU),
          fragment.v + (camera.centerV - fragment.v + scratch.rayV),
          0,
        ),
      });
    }
    return recordPickSnapshot(snapshot, {
      kind: 'background',
      worldPoint: worldPoint(camera.centerU + scratch.rayU, camera.centerV + scratch.rayV, 0),
    });
  } finally {
    if (ownsScratch) {
      scratchBusy = false;
    }
  }
}
