import { check, isPlainObject } from '../guards.js';
import { hasObjectColumnLengths, hasObjectColumnTypes } from '../layout/columns.js';
import type { RowAddress } from '../layout/handle.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import {
  decodeSpatialIndex,
  ensureChunkTreeValid,
  ensureEntityChunkValid,
  ensureFragmentTreeValid,
  SPATIAL_NODE_SIZE,
  type DecodedSpatialIndex,
  type SpatialIndex,
} from '../layout/spatial-index.js';
import { hasValidOrigin } from '../layout/validate-snapshot.js';
import { validateCameraView, type CameraView } from '../viewport/camera.js';
import { ISO_HEIGHT, lower, upper, type WorldPoint } from '../viewport/geometry.js';
import {
  getFastSilhouetteResolver,
  type SilhouetteResolver,
  type SilhouetteView,
} from '../world/compile.js';
import type {
  AssemblyBox,
  AssemblyDetail,
  AssemblySilhouette,
  AssemblySource,
  CompiledWorldPack,
} from '../world/types.js';

export type PickFace = 'top' | 'uMax' | 'vMax';

export type PickResult =
  | {
      readonly kind: 'node';
      readonly id: string;
      readonly geometryRevision: number;
      readonly containerId: string;
      readonly fragmentId: string;
      readonly fragmentIndex: number;
      readonly address: RowAddress;
      readonly worldPoint: Readonly<WorldPoint>;
      /** Present for 3D box hits in isometric mode; omitted in plan mode and for flat shapes. */
      readonly face?: PickFace;
    }
  | {
      readonly kind: 'landmark';
      readonly id: string;
      readonly geometryRevision: number;
      readonly landmarkKind: string;
      readonly containerId: string;
      readonly fragmentId: string;
      readonly fragmentIndex: number;
      readonly address: RowAddress;
      readonly worldPoint: Readonly<WorldPoint>;
      /** Present for 3D box hits in isometric mode; omitted in plan mode and for flat shapes. */
      readonly face?: PickFace;
    }
  | {
      readonly kind: 'container';
      readonly id: string;
      readonly geometryRevision: number;
      readonly fragmentId: string;
      readonly fragmentIndex: number;
      readonly worldPoint: Readonly<WorldPoint>;
    }
  | {
      readonly kind: 'background';
      readonly geometryRevision: number;
      readonly worldPoint: Readonly<WorldPoint>;
    };

export interface PickQuery {
  readonly snapshot: SceneSnapshot;
  readonly index: SpatialIndex;
  readonly camera: CameraView;
  readonly world: CompiledWorldPack;
  readonly xCss: number;
  readonly yCss: number;
  readonly detail?: AssemblyDetail;
}

const MISS = -Infinity;
// A 32-bit leaf count allows at most eight levels with fan-out 16.
const STACK_CAPACITY = 8 * SPATIAL_NODE_SIZE;
const ISOMETRIC = /* @__PURE__ */ Object.freeze({ mode: 'isometric' } as const);
const EMPTY_BOXES: readonly AssemblyBox[] = /* @__PURE__ */ Object.freeze([]);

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
    silhouette: {
      flat: false,
      shell: null,
      boxes: EMPTY_BOXES,
      scaleU: 1,
      scaleV: 1,
      scaleZ: 1,
    } satisfies SilhouetteView,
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
    // [0..3]: chunk/fragment-local [uHi, uLo, vHi, vLo]; [4..7]: flat-shifted [qUHi, qULo, qVHi, qVLo].
    localRay: new Float64Array(8),
    bestZ: MISS,
    bestChunk: 0,
    bestObject: 0,
    bestFace: undefined as PickFace | undefined,
    hitFace: undefined as PickFace | undefined,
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

function hasChunkOrigin(chunk: unknown): chunk is Pick<Chunk, 'origin'> {
  return (
    chunk !== null && typeof chunk === 'object' && 'origin' in chunk && hasValidOrigin(chunk.origin)
  );
}

function assertSnapshotMatch(
  snapshot: SceneSnapshot,
  tree: DecodedSpatialIndex,
  index: SpatialIndex,
): void {
  check(
    isPlainObject(snapshot) &&
      snapshot.schemaVersion === 1 &&
      snapshot.geometryRevision === index.geometryRevision &&
      Array.isArray(snapshot.chunks) &&
      snapshot.chunks.length === index.chunkCount &&
      Array.isArray(snapshot.fragments) &&
      snapshot.fragments.length === index.fragmentCount &&
      Array.isArray(snapshot.nodes) &&
      snapshot.nodes.length === tree.nodeCount &&
      Array.isArray(snapshot.landmarks) &&
      snapshot.landmarks.length === index.entityCount - tree.nodeCount &&
      (index.chunkCount === 0 || hasChunkOrigin(snapshot.chunks[0])),
    'Snapshot does not match the spatial index or has been transferred',
  );
}

function checkedChunk(snapshot: SceneSnapshot, tree: DecodedSpatialIndex, ci: number): Chunk {
  const chunk = snapshot.chunks[ci];
  if (!(
    hasChunkOrigin(chunk) &&
    chunk.geometryRevision === snapshot.geometryRevision &&
    hasObjectColumnTypes(chunk.nodes) &&
    hasObjectColumnTypes(chunk.landmarks) &&
    hasObjectColumnLengths(chunk.nodes, tree.chunkNodeCounts[ci]!) &&
    hasObjectColumnLengths(chunk.landmarks, tree.chunkLandmarkCounts[ci]!)
  )) {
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

function collectChunks(tree: DecodedSpatialIndex, iso: boolean, scratch: Scratch): void {
  ensureChunkTreeValid(tree);
  const { chunkTreeLevels: levels, chunkTreeBoxes: boxes, chunkTreeIndices: indices } = tree;
  const { rayULo, rayUHi, rayVLo, rayVHi, centerULo, centerUHi, centerVLo, centerVHi } = scratch;
  const candidates = scratch.candidates;
  candidates.size = 0;
  if (levels.length === 0) {
    return;
  }
  let level = levels.length - 1;
  let sp = pushRange(scratch, 0, level > 0 ? levels[level - 1]! : 0, levels[level]!, level);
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

/** Overflow-free Fast2Sum rounding error of a + b when sum is finite. */
function fast2SumErr(a: number, b: number, sum: number): number {
  if (!Number.isFinite(sum)) {
    return 0;
  }
  return Math.abs(a) >= Math.abs(b) ? b - (sum - a) : a - (sum - b);
}

/** Writes (hi + lo) + delta as a normalized 106-bit pair at out[offset..offset+1]. */
function addLocalAxis(
  out: Float64Array,
  offset: number,
  hi: number,
  lo: number,
  delta: number,
): void {
  const sHi = hi + delta;
  const err = fast2SumErr(hi, delta, sHi) + lo;
  const rHi = sHi + err;
  out[offset] = rHi;
  out[offset + 1] = fast2SumErr(sHi, err, rHi);
}

/** Writes (center - origin) + ray as a normalized 106-bit pair at out[offset..offset+1]. */
function setLocalAxis(
  out: Float64Array,
  offset: number,
  center: number,
  origin: number,
  ray: number,
): void {
  const dHi = center - origin;
  if (Number.isFinite(dHi)) {
    addLocalAxis(out, offset, dHi, fast2SumErr(center, -origin, dHi), ray);
    return;
  }
  const wHi = center + ray;
  addLocalAxis(out, offset, wHi, fast2SumErr(center, ray, wHi), -origin);
}

/** Computes (base + extent) - (rayHi + rayLo) without cancellation near base + extent. */
function edgeMinusRay(base: number, extent: number, rayHi: number, rayLo: number): number {
  const eHi = base + extent;
  const eLo = fast2SumErr(base, extent, eHi);
  const dHi = eHi - rayHi;
  const dLo = fast2SumErr(eHi, -rayHi, dHi);
  return dHi + (dLo + eLo - rayLo);
}

function flatRectangleExit(
  u: number,
  v: number,
  baseZ: number,
  spanU: number,
  spanV: number,
  scratch: Scratch,
): number {
  const localRay = scratch.localRay;
  const shift = ISO_HEIGHT * baseZ;
  addLocalAxis(localRay, 4, localRay[0]!, localRay[1]!, shift);
  addLocalAxis(localRay, 6, localRay[2]!, localRay[3]!, shift);
  const qUHi = localRay[4]!;
  const qULo = localRay[5]!;
  const qVHi = localRay[6]!;
  const qVLo = localRay[7]!;
  scratch.hitFace = undefined;
  return edgeMinusRay(u, 0, qUHi, qULo) <= 0 &&
    edgeMinusRay(u, spanU, qUHi, qULo) >= 0 &&
    edgeMinusRay(v, 0, qVHi, qVLo) <= 0 &&
    edgeMinusRay(v, spanV, qVHi, qVLo) >= 0
    ? baseZ
    : MISS;
}

function scaledBoxesExit(
  boxes: readonly {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[],
  scaleU: number,
  scaleV: number,
  scaleZ: number,
  u: number,
  v: number,
  baseZ: number,
  scratch: Scratch,
): number {
  const localRay = scratch.localRay;
  const uHi = localRay[0]!;
  const uLo = localRay[1]!;
  const vHi = localRay[2]!;
  const vLo = localRay[3]!;
  let best = MISS;
  for (let i = 0; i < boxes.length; i++) {
    const { min, max } = boxes[i]!;
    const top = baseZ + max[2] * scaleZ;
    const uMax = edgeMinusRay(u, max[0] * scaleU, uHi, uLo) / ISO_HEIGHT;
    const vMax = edgeMinusRay(v, max[1] * scaleV, vHi, vLo) / ISO_HEIGHT;
    const enter = Math.max(
      baseZ + min[2] * scaleZ,
      edgeMinusRay(u, min[0] * scaleU, uHi, uLo) / ISO_HEIGHT,
      edgeMinusRay(v, min[1] * scaleV, vHi, vLo) / ISO_HEIGHT,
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

function silhouetteExit(
  silhouette: AssemblySilhouette,
  u: number,
  v: number,
  baseZ: number,
  spanU: number,
  spanV: number,
  scratch: Scratch,
): number {
  if (silhouette.type === 'rectangle') {
    return flatRectangleExit(u, v, baseZ, spanU, spanV, scratch);
  }
  return scaledBoxesExit(silhouette.boxes, 1, 1, 1, u, v, baseZ, scratch);
}

function scanChunk(
  tree: DecodedSpatialIndex,
  query: PickQuery,
  fastResolve: SilhouetteResolver | undefined,
  scratch: Scratch,
  ci: number,
  iso: boolean,
): void {
  ensureEntityChunkValid(tree, ci);
  const { snapshot, camera } = query;
  const chunk = checkedChunk(snapshot, tree, ci);
  setLocalAxis(scratch.localRay, 0, camera.centerU, chunk.origin[0]!, scratch.rayU);
  setLocalAxis(scratch.localRay, 2, camera.centerV, chunk.origin[1]!, scratch.rayV);
  const uLo = lower(scratch.localRay[0]!);
  const uHi = upper(scratch.localRay[0]!);
  const vLo = lower(scratch.localRay[2]!);
  const vHi = upper(scratch.localRay[2]!);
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
      const hitZ = resolveObject(query, fastResolve, chunk, object, nodeCount, iso, scratch);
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
  fastResolve: SilhouetteResolver | undefined,
  chunk: Chunk,
  object: number,
  nodeCount: number,
  iso: boolean,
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
  check(
    isPlainObject(entity) && isPlainObject(snapshot.fragments[fragmentIndex]),
    'Invalid spatial index object reference',
  );

  const u = columns.u[row]!;
  const v = columns.v[row]!;
  const spanU = columns.spanU[row]!;
  const spanV = columns.spanV[row]!;
  const localRay = scratch.localRay;
  const uHi = localRay[0]!;
  const uLo = localRay[1]!;
  const vHi = localRay[2]!;
  const vLo = localRay[3]!;
  if (!iso) {
    scratch.hitFace = undefined;
    return edgeMinusRay(u, 0, uHi, uLo) <= 0 &&
      edgeMinusRay(u, spanU, uHi, uLo) >= 0 &&
      edgeMinusRay(v, 0, vHi, vLo) <= 0 &&
      edgeMinusRay(v, spanV, vHi, vLo) >= 0
      ? 0
      : MISS;
  }

  const heightEnvelope = columns.heightEnvelope[row]!;
  const baseZ = columns.baseZ[row]!;
  if (fastResolve !== undefined) {
    const view = scratch.silhouette;
    fastResolve(
      isNode,
      landmark?.kind,
      spanU,
      spanV,
      heightEnvelope,
      entity.attributes,
      detail === 'coarse',
      view,
    );
    if (view.flat) {
      return flatRectangleExit(u, v, baseZ, spanU, spanV, scratch);
    }
    if (view.shell !== null) {
      const { min, max } = view.shell;
      const shellExit = Math.min(
        baseZ + max[2] * view.scaleZ,
        edgeMinusRay(u, max[0] * view.scaleU, uHi, uLo) / ISO_HEIGHT,
        edgeMinusRay(v, max[1] * view.scaleV, vHi, vLo) / ISO_HEIGHT,
      );
      if (
        shellExit < scratch.bestZ ||
        Math.max(
          baseZ + min[2] * view.scaleZ,
          edgeMinusRay(u, min[0] * view.scaleU, uHi, uLo) / ISO_HEIGHT,
          edgeMinusRay(v, min[1] * view.scaleV, vHi, vLo) / ISO_HEIGHT,
        ) > shellExit
      ) {
        return MISS;
      }
    }
    return scaledBoxesExit(view.boxes, view.scaleU, view.scaleV, view.scaleZ, u, v, baseZ, scratch);
  }

  const footprint = [spanU, spanV] as const;
  const source: AssemblySource = landmark
    ? { type: 'landmark', kind: landmark.kind, footprint, heightEnvelope }
    : { type: 'node', footprint, heightEnvelope };
  const { silhouette } = world.resolve({
    source,
    view: ISOMETRIC,
    detail: detail ?? 'full',
    attributes: entity.attributes,
  });
  return silhouetteExit(silhouette, u, v, baseZ, spanU, spanV, scratch);
}

function findFragment(
  snapshot: SceneSnapshot,
  tree: DecodedSpatialIndex,
  camera: CameraView,
  scratch: Scratch,
): number {
  ensureFragmentTreeValid(tree);
  const {
    fragmentTreeLevels: levels,
    fragmentTreeBoxes: boxes,
    fragmentTreeIndices: indices,
  } = tree;
  const { centerULo, centerUHi, centerVLo, centerVHi, rayULo, rayUHi, rayVLo, rayVHi } = scratch;
  if (levels.length === 0) {
    return -1;
  }
  let level = levels.length - 1;
  let sp = pushRange(scratch, 0, level > 0 ? levels[level - 1]! : 0, levels[level]!, level);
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
    check(isPlainObject(fragment), 'Invalid spatial index fragment reference');
    setLocalAxis(scratch.localRay, 0, camera.centerU, fragment.u, scratch.rayU);
    setLocalAxis(scratch.localRay, 2, camera.centerV, fragment.v, scratch.rayV);
    const duHi = scratch.localRay[0]!;
    const duLo = scratch.localRay[1]!;
    const dvHi = scratch.localRay[2]!;
    const dvLo = scratch.localRay[3]!;
    if (
      edgeMinusRay(0, 0, duHi, duLo) <= 0 &&
      edgeMinusRay(0, fragment.spanU, duHi, duLo) >= 0 &&
      edgeMinusRay(0, 0, dvHi, dvLo) <= 0 &&
      edgeMinusRay(0, fragment.spanV, dvHi, dvLo) >= 0
    ) {
      bestFragment = index;
      bestDepth = depth;
    }
  }
  return bestFragment;
}

function worldPoint(u: number, v: number, z: number): Readonly<WorldPoint> {
  return Object.freeze({ u: finite(u, 'hit u'), v: finite(v, 'hit v'), z: z === 0 ? 0 : z });
}

function objectHit(
  snapshot: SceneSnapshot,
  camera: CameraView,
  tree: DecodedSpatialIndex,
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
  const address = Object.freeze({ chunk: ci, kind, row });
  const shift = ISO_HEIGHT * z;
  const uHi = camera.centerU + scratch.rayU;
  const vHi = camera.centerV + scratch.rayV;
  addLocalAxis(scratch.localRay, 0, uHi, fast2SumErr(camera.centerU, scratch.rayU, uHi), shift);
  addLocalAxis(scratch.localRay, 2, vHi, fast2SumErr(camera.centerV, scratch.rayV, vHi), shift);
  const point = worldPoint(scratch.localRay[0]!, scratch.localRay[2]!, z);
  const face = scratch.bestFace;
  const hit: PickResult =
    kind === 'nodes'
      ? {
          kind: 'node',
          id: entity.id,
          geometryRevision: snapshot.geometryRevision,
          containerId: entity.containerId,
          fragmentId,
          fragmentIndex,
          address,
          worldPoint: point,
        }
      : {
          kind: 'landmark',
          id: entity.id,
          geometryRevision: snapshot.geometryRevision,
          landmarkKind: snapshot.landmarks[entityIndex]!.kind,
          containerId: entity.containerId,
          fragmentId,
          fragmentIndex,
          address,
          worldPoint: point,
        };
  if (face !== undefined) {
    (hit as { face?: PickFace }).face = face;
  }
  return hit;
}

/** Resolve one CSS-pixel point synchronously against the visible Assembly geometry. */
export function pick(query: PickQuery): PickResult {
  check(isPlainObject(query), 'Expected a pick query object');
  const { index, snapshot, camera, world, xCss, yCss, detail } = query;
  const tree = decodeSpatialIndex(index);
  assertSnapshotMatch(snapshot, tree, index);
  const planZoom = validateCameraView(camera);
  finite(xCss, 'xCss');
  finite(yCss, 'yCss');
  check(
    detail === undefined || detail === 'full' || detail === 'coarse',
    'Invalid Assembly detail',
  );
  check(typeof world?.resolve === 'function', 'Expected a compiled WorldPack');
  if (camera.widthCss === 0 || camera.heightCss === 0) {
    return {
      kind: 'background',
      geometryRevision: snapshot.geometryRevision,
      worldPoint: worldPoint(camera.centerU, camera.centerV, 0),
    };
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
    scratch.bestFace = undefined;

    const fastResolve = getFastSilhouetteResolver(world);
    collectChunks(tree, iso, scratch);
    const candidates = scratch.candidates;
    while (candidates.size > 0 && candidates.exits[0]! >= scratch.bestZ) {
      scanChunk(tree, query, fastResolve, scratch, candidates.pop(), iso);
      if (!iso && scratch.bestZ !== MISS) {
        break;
      }
    }
    if (scratch.bestZ !== MISS) {
      return objectHit(snapshot, camera, tree, scratch);
    }
    const fragmentIndex = findFragment(snapshot, tree, camera, scratch);
    if (fragmentIndex >= 0) {
      const fragment = snapshot.fragments[fragmentIndex]!;
      return {
        kind: 'container',
        id: fragment.logicalContainerId,
        geometryRevision: snapshot.geometryRevision,
        fragmentId: fragment.fragmentId,
        fragmentIndex,
        worldPoint: worldPoint(camera.centerU + scratch.rayU, camera.centerV + scratch.rayV, 0),
      };
    }
    return {
      kind: 'background',
      geometryRevision: snapshot.geometryRevision,
      worldPoint: worldPoint(camera.centerU + scratch.rayU, camera.centerV + scratch.rayV, 0),
    };
  } finally {
    if (ownsScratch) {
      scratchBusy = false;
    }
  }
}
