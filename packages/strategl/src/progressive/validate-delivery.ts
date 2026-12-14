import {
  check,
  hasPlainObject,
  isArrayObject,
  isAttachedArrayBuffer,
  isTypedArray,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { copyAttributeSteps } from '../layout/attributes.js';
import { readGeometryColumns, readObjectColumns } from '../layout/columns.js';
import type { LayoutGraph, LayoutOptions } from '../layout/model.js';
import { validateOverviewIndexSteps } from '../layout/overview-index.js';
import { SNAPSHOT_VERSION, type SceneSnapshot } from '../layout/snapshot.js';
import {
  decodeSpatialIndex,
  validateChunkTreeSteps,
  validateFragmentTreeSteps,
} from '../layout/spatial-index.js';
import type { SummaryCell } from '../layout/summary.js';
import { FAR_GRID_SIDE, NEAR_GRID_STEP, RUN_STRIDE } from '../layout/summary-grid.js';
import {
  checkId,
  indexPortSteps,
  isDistinctSpan,
  isPhysicalSpan,
  ReadBudget,
} from '../layout/validation.js';
import {
  hasValidOrigin,
  readValidBounds,
  type ValidatedTargetData,
} from '../layout/validate-snapshot.js';
import { fitsVolumeCoordinate, fitsVolumeExtent, fitsWorldOrigin } from '../render/limits.js';
import { coverageChecksum } from './checksum.js';
import { EMPTY_ATTRS, EMPTY_PORTS } from './delivery.js';
import type { CompleteDelivery, GraphDelivery, OverviewDelivery } from './produce.js';
import { validateCellRuns, validateCellScalars } from './wire-cells.js';

export interface DeliveryHeightsMeta {
  readonly count: number;
  readonly peakRank: number;
  readonly peakHeight: number;
  readonly maximum: number;
}

const UNSET = 0xffff_ffff;
const MAX_NEAR_OVERHANG = 0x8000_0000;

const cellBoundsScratch = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };

function validateCellHeader(
  cell: SummaryCell,
  fragment: {
    readonly u: number;
    readonly v: number;
    readonly spanU: number;
    readonly spanV: number;
  },
): void {
  check(
    hasPlainObject(cell) &&
      typeof cell.far === 'boolean' &&
      isNonNegativeFinite(cell.density) &&
      cell.density <= 1 &&
      isNonNegativeFinite(cell.meanHeight) &&
      isTypedArray(cell.runs, 'Float64Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(cell.runs)) &&
      typedArrayLength(cell.runs) % RUN_STRIDE === 0,
    'Invalid summary grid cell',
  );
  readValidBounds(cell.bounds, cellBoundsScratch, 'Invalid summary grid cell');
  const cellMinU = fragment.u + cell.u;
  const cellMinV = fragment.v + cell.v;
  const cellMaxU = cellMinU + cell.spanU;
  const cellMaxV = cellMinV + cell.spanV;
  const boundsMatchCell = cell.far
    ? cellBoundsScratch.minU === cellMinU &&
      cellBoundsScratch.minV === cellMinV &&
      cellBoundsScratch.maxU === cellMaxU &&
      cellBoundsScratch.maxV === cellMaxV
    : cell.spanU <= NEAR_GRID_STEP &&
      cell.spanV <= NEAR_GRID_STEP &&
      cellBoundsScratch.minU <= cellMinU &&
      cellBoundsScratch.minV <= cellMinV &&
      cellBoundsScratch.maxU >= cellMaxU &&
      cellBoundsScratch.maxV >= cellMaxV &&
      cellMinU - cellBoundsScratch.minU <= MAX_NEAR_OVERHANG &&
      cellBoundsScratch.maxU - cellMaxU <= MAX_NEAR_OVERHANG &&
      cellMinV - cellBoundsScratch.minV <= MAX_NEAR_OVERHANG &&
      cellBoundsScratch.maxV - cellMaxV <= MAX_NEAR_OVERHANG;
  check(
    cellBoundsScratch.minZ === 0 &&
      fitsWorldOrigin(cellBoundsScratch.minU) &&
      fitsWorldOrigin(cellBoundsScratch.minV) &&
      fitsWorldOrigin(cellBoundsScratch.maxU) &&
      fitsWorldOrigin(cellBoundsScratch.maxV) &&
      fitsVolumeCoordinate(cellBoundsScratch.maxU - cellBoundsScratch.minU) &&
      fitsVolumeCoordinate(cellBoundsScratch.maxV - cellBoundsScratch.minV) &&
      fitsVolumeExtent(cellBoundsScratch.maxHeightZ) &&
      cell.u + cell.spanU <= fragment.spanU &&
      cell.v + cell.spanV <= fragment.spanV &&
      cellBoundsScratch.minU >= fragment.u &&
      cellBoundsScratch.minV >= fragment.v &&
      cellBoundsScratch.maxU <= fragment.u + fragment.spanU &&
      cellBoundsScratch.maxV <= fragment.v + fragment.spanV &&
      boundsMatchCell,
    'Invalid summary grid cell',
  );
  validateCellScalars(
    cell.far,
    cell.u,
    cell.v,
    cell.spanU,
    cell.spanV,
    cell.occupiedArea,
    cell.count,
    cell.heightSum,
    cell.maxHeight,
    cell.blockCount,
    cell.blockHeight,
    cell.peakOffset,
    cellBoundsScratch.maxHeightZ,
    'Invalid summary grid cell',
  );
}

function validateCellNearBounds(
  cell: SummaryCell,
  fragment: { readonly u: number; readonly v: number },
): void {
  if (cell.far) {
    return;
  }
  const { runs, bounds } = cell;
  const runLength = typedArrayLength(runs);
  const minRunU = bounds.minU - fragment.u;
  const minRunV = bounds.minV - fragment.v;
  const maxRunU = bounds.maxU - fragment.u;
  const maxRunV = bounds.maxV - fragment.v;
  for (let r = 0; r < runLength; r += RUN_STRIDE) {
    const ru = runs[r]!;
    const rv = runs[r + 1]!;
    const rsu = runs[r + 2]!;
    const rsv = runs[r + 3]!;
    const step = runs[r + 4]!;
    const copies = runs[r + 5]!;
    const endU = ru + (copies - 1) * step + rsu;
    const endV = rv + rsv;
    check(
      ru >= minRunU && rv >= minRunV && endU <= maxRunU && endV <= maxRunV,
      'Invalid summary grid cell',
    );
  }
}

function isU32(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff
  );
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Build ValidatedTargetData in a single O(chunks + N) pass over a trusted or structurally
 * checked progressive SceneSnapshot, verifying attached buffers and entity/fragment bounds.
 */
export function* buildTargetDataFromSnapshot(
  snapshot: SceneSnapshot,
  verifyStructure: boolean,
): Generator<void, ValidatedTargetData> {
  const { containers, fragments, nodes, landmarks, chunks } = snapshot;
  const containerCount = containers.length;
  const nodeCount = nodes.length;
  const landmarkCount = landmarks.length;
  const totalEntities = nodeCount + landmarkCount;
  const chunkCount = chunks.length;

  const slots = new Map<string, number>();
  for (let i = 0; i < containerCount; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const id = containers[i]!.id;
    if (verifyStructure) {
      check(
        typeof id === 'string' && id.length > 0 && !slots.has(id),
        'Invalid graph container ID',
      );
    }
    slots.set(id, i);
  }
  if (verifyStructure) {
    let rootCount = 0;
    const parentSlots = new Int32Array(containerCount);
    for (let i = 0; i < containerCount; i++) {
      if (i && !(i % 4096)) {
        yield;
      }
      const parentId = containers[i]!.parentId;
      if (parentId === null) {
        rootCount++;
        parentSlots[i] = -1;
      } else {
        const parentSlot = slots.get(parentId);
        check(
          parentSlot !== undefined && parentSlot < containerCount,
          'Invalid graph container hierarchy',
        );
        parentSlots[i] = parentSlot;
      }
    }
    check(rootCount === 1, 'Invalid graph container hierarchy');
    const visit = new Uint8Array(containerCount);
    const chain: number[] = [];
    let steps = 0;
    for (let i = 0; i < containerCount; i++) {
      if (visit[i] === 2) {
        continue;
      }
      chain.length = 0;
      let cur = i;
      while (cur >= 0 && visit[cur] === 0) {
        visit[cur] = 1;
        chain.push(cur);
        cur = parentSlots[cur]!;
        if (++steps >= 4096) {
          steps = 0;
          yield;
        }
      }
      check(cur < 0 || visit[cur] === 2, 'Container cycle in graph snapshot');
      for (let k = 0; k < chain.length; k++) {
        visit[chain[k]!] = 2;
      }
    }
  }
  for (let i = 0; i < nodeCount; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const id = nodes[i]!.id;
    if (verifyStructure) {
      check(typeof id === 'string' && id.length > 0 && !slots.has(id), 'Invalid graph node ID');
    }
    slots.set(id, containerCount + i);
  }
  for (let i = 0; i < landmarkCount; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const id = landmarks[i]!.id;
    if (verifyStructure) {
      check(typeof id === 'string' && id.length > 0 && !slots.has(id), 'Invalid graph landmark ID');
    }
    slots.set(id, containerCount + nodeCount + i);
  }

  const boundsScratch = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
  check(fragments.length === containerCount, 'Invalid graph fragment count');
  const primaryFragments = new Uint32Array(containerCount);
  primaryFragments.fill(UNSET);
  let rootMinU = 0;
  let rootMinV = 0;
  let rootMaxU = 0;
  let rootMaxV = 0;
  for (let fi = 0; fi < fragments.length; fi++) {
    if (fi && !(fi % 4096)) {
      yield;
    }
    const fragment = fragments[fi]!;
    if (verifyStructure) {
      check(
        hasPlainObject(fragment) &&
          Number.isSafeInteger(fragment.u) &&
          Number.isSafeInteger(fragment.v) &&
          Number.isSafeInteger(fragment.spanU) &&
          Number.isSafeInteger(fragment.spanV) &&
          fragment.spanU >= 3 &&
          fragment.spanV >= 3 &&
          Number.isSafeInteger(fragment.u + fragment.spanU) &&
          Number.isSafeInteger(fragment.v + fragment.spanV),
        'Invalid graph fragment',
      );
      if (fi === 0) {
        rootMinU = fragment.u;
        rootMinV = fragment.v;
        rootMaxU = fragment.u + fragment.spanU;
        rootMaxV = fragment.v + fragment.spanV;
      } else {
        check(
          fragment.u >= rootMinU &&
            fragment.v >= rootMinV &&
            fragment.u + fragment.spanU <= rootMaxU &&
            fragment.v + fragment.spanV <= rootMaxV,
          'Invalid graph fragment',
        );
      }
      readValidBounds(fragment.bounds, boundsScratch, 'Invalid graph fragment bounds');
    }
    const slot = slots.get(fragment.logicalContainerId);
    check(
      slot !== undefined && slot < containerCount && primaryFragments[slot] === UNSET,
      'Invalid graph fragment owner',
    );
    if (verifyStructure) {
      const owner = containers[slot]!;
      if (fi === 0) {
        check(
          owner.parentId === null && fragment.spatialHostId === fragment.logicalContainerId,
          'Invalid graph root',
        );
      } else {
        check(
          owner.parentId !== null && fragment.spatialHostId === owner.parentId,
          'Invalid graph fragment owner',
        );
      }
    }
    primaryFragments[slot] = fi;
  }

  if (verifyStructure) {
    const spanBufs: ArrayBuffer[] = [];
    readGeometryColumns(snapshot.corridorSpans, 'pathSpan', spanBufs);
    readGeometryColumns(snapshot.edgeSpans, 'pathSpan', spanBufs);
    check(
      snapshot.corridorSpans.startU.length === 0 && snapshot.edgeSpans.startU.length === 0,
      'Unexpected path spans in graph snapshot',
    );
  }

  const entityChunks = new Uint32Array(totalEntities);
  const entityRows = new Uint32Array(totalEntities);
  const chunkNodeCounts = new Uint32Array(chunkCount);
  const chunkLandmarkCounts = new Uint32Array(chunkCount);
  const chunkOriginBuffers = new Array<ArrayBuffer>(chunkCount);
  const chunkNodeBuffers = new Array<ArrayBuffer | null>(chunkCount);
  const chunkLandmarkBuffers = new Array<ArrayBuffer | null>(chunkCount);
  const fragmentEntityCounts = new Uint32Array(containerCount);
  const fragmentMinChunk = new Uint32Array(containerCount);
  const fragmentMaxChunk = new Uint32Array(containerCount);
  const seen = verifyStructure ? new Uint8Array(totalEntities) : undefined;
  const scratchBufs: ArrayBuffer[] = [];
  let prevCellU = -Infinity;
  let prevCellV = -Infinity;
  let visitedEntities = 0;

  for (let ci = 0; ci < chunkCount; ci++) {
    if (ci && !(ci % 64)) {
      yield;
    }
    const chunk = chunks[ci]!;
    if (verifyStructure) {
      check(
        hasPlainObject(chunk) &&
          chunk.geometryRevision === 0 &&
          chunk.attributeRevision === 0 &&
          Number.isSafeInteger(chunk.cellU) &&
          Number.isSafeInteger(chunk.cellV) &&
          (chunk.cellU > prevCellU || (chunk.cellU === prevCellU && chunk.cellV > prevCellV)) &&
          hasValidOrigin(chunk.origin) &&
          fitsWorldOrigin(chunk.origin[0]!) &&
          fitsWorldOrigin(chunk.origin[1]!),
        'Invalid graph chunk',
      );
      prevCellU = chunk.cellU;
      prevCellV = chunk.cellV;
      readValidBounds(chunk.bounds, boundsScratch, 'Invalid graph chunk bounds');
      const chunkOriginU = chunk.origin[0]!;
      const chunkOriginV = chunk.origin[1]!;
      check(
        boundsScratch.minZ === 0 &&
          fitsVolumeExtent(boundsScratch.maxHeightZ) &&
          fitsVolumeCoordinate(boundsScratch.minU - chunkOriginU) &&
          fitsVolumeCoordinate(boundsScratch.maxU - chunkOriginU) &&
          fitsVolumeCoordinate(boundsScratch.minV - chunkOriginV) &&
          fitsVolumeCoordinate(boundsScratch.maxV - chunkOriginV),
        'Invalid graph chunk bounds',
      );
      scratchBufs.length = 0;
      const ground = readGeometryColumns(chunk.ground, 'ground', scratchBufs);
      const corridors = readGeometryColumns(chunk.corridors, 'section', scratchBufs);
      const edges = readGeometryColumns(chunk.edges, 'section', scratchBufs);
      check(
        corridors.pathIndex.length === 0 &&
          edges.pathIndex.length === 0 &&
          ground.fragmentIndex.length > 0 &&
          ground.fragmentIndex[0] === 0,
        'Invalid graph chunk',
      );
      const gFrags = ground.fragmentIndex;
      const gMinU = ground.minU;
      const gMinV = ground.minV;
      const gMaxU = ground.maxU;
      const gMaxV = ground.maxV;
      for (let g = 0; g < gFrags.length; g++) {
        const gfi = gFrags[g]!;
        const minU = gMinU[g]!;
        const minV = gMinV[g]!;
        const maxU = gMaxU[g]!;
        const maxV = gMaxV[g]!;
        check(
          gfi < containerCount &&
            Number.isFinite(minU) &&
            Number.isFinite(minV) &&
            Number.isFinite(maxU) &&
            Number.isFinite(maxV) &&
            minU <= maxU &&
            minV <= maxV,
          'Invalid graph ground row',
        );
      }
    }
    chunkOriginBuffers[ci] = typedArrayBuffer(chunk.origin);

    const nc = chunk.nodes.entityIndex.length;
    const lc = chunk.landmarks.entityIndex.length;
    chunkNodeCounts[ci] = nc;
    chunkLandmarkCounts[ci] = lc;

    if (verifyStructure) {
      const nb = readObjectColumns(chunk.nodes, nc);
      const lb = readObjectColumns(chunk.landmarks, lc);
      check(nb !== false && lb !== false, 'Invalid or detached graph chunk columns');
      chunkNodeBuffers[ci] = nc > 0 ? nb : null;
      chunkLandmarkBuffers[ci] = lc > 0 ? lb : null;
    } else {
      chunkNodeBuffers[ci] = nc > 0 ? typedArrayBuffer(chunk.nodes.entityIndex) : null;
      chunkLandmarkBuffers[ci] = lc > 0 ? typedArrayBuffer(chunk.landmarks.entityIndex) : null;
    }

    if (nc > 0) {
      const cols = chunk.nodes;
      const entities = cols.entityIndex;
      const frags = cols.fragmentIndex;
      const us = cols.u;
      const vs = cols.v;
      const zs = cols.baseZ;
      const envs = cols.heightEnvelope;
      const spanUs = cols.spanU;
      const spanVs = cols.spanV;
      let prevEntity = -1;
      for (let row = 0; row < nc; row++) {
        const entity = entities[row]!;
        const fi = frags[row]!;
        if (verifyStructure) {
          const u = us[row]!;
          const v = vs[row]!;
          const baseZ = zs[row]!;
          const env = envs[row]!;
          const su = spanUs[row]!;
          const sv = spanVs[row]!;
          const ou = chunk.origin[0]!;
          const ov = chunk.origin[1]!;
          check(
            entity > prevEntity &&
              entity < nodeCount &&
              fi < containerCount &&
              fragments[fi]!.logicalContainerId === nodes[entity]!.containerId &&
              !seen![entity] &&
              fitsVolumeExtent(u) &&
              fitsVolumeExtent(v) &&
              baseZ === 0 &&
              isDistinctSpan(ou, u, su) &&
              isDistinctSpan(ov, v, sv) &&
              fitsVolumeCoordinate(u + su) &&
              fitsVolumeCoordinate(v + sv) &&
              Number.isFinite(env) &&
              env >= 0 &&
              fitsVolumeExtent(env) &&
              boundsScratch.minU <= ou + u &&
              boundsScratch.minV <= ov + v &&
              boundsScratch.maxU >= ou + u + su &&
              boundsScratch.maxV >= ov + v + sv &&
              boundsScratch.maxHeightZ >= env,
            'Invalid graph node row',
          );
          seen![entity] = 1;
          prevEntity = entity;
        }
        entityChunks[entity] = ci;
        entityRows[entity] = row;
        const prev = fragmentEntityCounts[fi]!;
        if (prev === 0) {
          fragmentMinChunk[fi] = ci;
        }
        fragmentEntityCounts[fi] = prev + 1;
        fragmentMaxChunk[fi] = ci;
      }
      visitedEntities += nc;
    }

    if (lc > 0) {
      const cols = chunk.landmarks;
      const entities = cols.entityIndex;
      const frags = cols.fragmentIndex;
      const us = cols.u;
      const vs = cols.v;
      const zs = cols.baseZ;
      const envs = cols.heightEnvelope;
      const spanUs = cols.spanU;
      const spanVs = cols.spanV;
      let prevEntity = -1;
      for (let row = 0; row < lc; row++) {
        const entity = entities[row]!;
        const fi = frags[row]!;
        const rank = nodeCount + entity;
        if (verifyStructure) {
          const u = us[row]!;
          const v = vs[row]!;
          const baseZ = zs[row]!;
          const env = envs[row]!;
          const su = spanUs[row]!;
          const sv = spanVs[row]!;
          const ou = chunk.origin[0]!;
          const ov = chunk.origin[1]!;
          check(
            entity > prevEntity &&
              entity < landmarkCount &&
              fi < containerCount &&
              fragments[fi]!.logicalContainerId === landmarks[entity]!.containerId &&
              !seen![rank] &&
              fitsVolumeExtent(u) &&
              fitsVolumeExtent(v) &&
              baseZ === 0 &&
              isDistinctSpan(ou, u, su) &&
              isDistinctSpan(ov, v, sv) &&
              fitsVolumeCoordinate(u + su) &&
              fitsVolumeCoordinate(v + sv) &&
              Number.isFinite(env) &&
              env >= 0 &&
              fitsVolumeExtent(env) &&
              boundsScratch.minU <= ou + u &&
              boundsScratch.minV <= ov + v &&
              boundsScratch.maxU >= ou + u + su &&
              boundsScratch.maxV >= ov + v + sv &&
              boundsScratch.maxHeightZ >= env,
            'Invalid graph landmark row',
          );
          seen![rank] = 1;
          prevEntity = entity;
        }
        entityChunks[rank] = ci;
        entityRows[rank] = row;
        const prev = fragmentEntityCounts[fi]!;
        if (prev === 0) {
          fragmentMinChunk[fi] = ci;
        }
        fragmentEntityCounts[fi] = prev + 1;
        fragmentMaxChunk[fi] = ci;
      }
      visitedEntities += lc;
    }
  }

  check(visitedEntities === totalEntities, 'Incomplete graph snapshot entities');
  return {
    slots,
    containerCount,
    nodeCount,
    primaryFragments,
    entityChunks,
    entityRows,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkOriginBuffers,
    chunkNodeBuffers,
    chunkLandmarkBuffers,
    fragmentEntityCounts,
    fragmentMinChunk,
    fragmentMaxChunk,
  };
}

/**
 * Structural, buffer, checksum, index, and hierarchy verification for Worker and cached deliveries.
 * Reuses main-thread height metadata and checks every index, tree, and cell invariant in O(chunks + N).
 */
export function* verifyWorkerDelivery(
  delivery: GraphDelivery,
  input: LayoutGraph,
  layout: LayoutOptions,
  meta: DeliveryHeightsMeta,
  overview?: OverviewDelivery,
): Generator<void, ValidatedTargetData | undefined> {
  check(delivery.phase === 'overview' || delivery.phase === 'complete', 'Invalid graph phase');
  const origin = layout.origin ?? { u: 0, v: 0 };
  const rootMaybe = delivery.phase === 'overview' ? delivery.root : delivery.model.regions[0];
  check(hasPlainObject(rootMaybe) && hasPlainObject(rootMaybe?.fragment), 'Invalid graph root');
  const root = rootMaybe!;
  const rootFragment = root.fragment;
  const rootBoundsCheck = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
  readValidBounds(root.bounds, rootBoundsCheck, 'Invalid graph root');
  const rootExactBounds =
    delivery.phase === 'overview'
      ? root.bounds.minU === rootFragment.u &&
        root.bounds.minV === rootFragment.v &&
        root.bounds.maxU === rootFragment.u + rootFragment.spanU &&
        root.bounds.maxV === rootFragment.v + rootFragment.spanV
      : root.bounds.minU <= rootFragment.u &&
        root.bounds.minV <= rootFragment.v &&
        root.bounds.maxU >= rootFragment.u + rootFragment.spanU &&
        root.bounds.maxV >= rootFragment.v + rootFragment.spanV;
  check(
    root.kind === 'primary' &&
      root.parent === -1 &&
      root.level === 0 &&
      root.tileU === 0 &&
      root.tileV === 0 &&
      root.fragmentIndex === 0 &&
      isNonNegativeFinite(root.extent) &&
      isNonNegativeFinite(root.occupiedArea) &&
      isNonNegativeFinite(root.density) &&
      root.density <= 1 &&
      isNonNegativeFinite(root.heightSum) &&
      isNonNegativeFinite(root.meanHeight) &&
      (meta.count > 0 ||
        (root.occupiedArea === 0 &&
          root.density === 0 &&
          root.heightSum === 0 &&
          root.meanHeight === 0)) &&
      rootFragment.u === origin.u &&
      rootFragment.v === origin.v &&
      Number.isSafeInteger(rootFragment.spanU) &&
      Number.isSafeInteger(rootFragment.spanV) &&
      rootFragment.spanU >= 3 &&
      rootFragment.spanV >= 3 &&
      Number.isSafeInteger(rootFragment.u + rootFragment.spanU) &&
      Number.isSafeInteger(rootFragment.v + rootFragment.spanV) &&
      Math.ceil(rootFragment.spanU / 16) * Math.ceil(rootFragment.spanV / 16) <= 0xffff_ffff &&
      root.bounds === rootFragment.bounds &&
      rootExactBounds &&
      root.bounds.minZ === 0 &&
      root.bounds.maxHeightZ === meta.maximum &&
      fitsVolumeExtent(root.bounds.maxHeightZ) &&
      root.count === meta.count &&
      (meta.count > 0 ? root.peak !== null : root.peak === null) &&
      (root.peak?.rank ?? -1) === meta.peakRank &&
      (root.peak === null || root.peak.height === meta.peakHeight),
    'Invalid graph root',
  );

  if (delivery.phase === 'overview') {
    const { members, peak: record } = delivery;
    check(
      root.end === 1 &&
        isArrayObject(root.rows) &&
        root.rows.length === 0 &&
        isArrayObject(root.children) &&
        root.children.length === 0 &&
        isTypedArrayWithLength(members, 'Uint32Array', meta.count) &&
        isAttachedArrayBuffer(typedArrayBuffer(members)),
      'Invalid overview members',
    );
    if (root.peak) {
      check(
        hasPlainObject(root.peak) &&
          record !== null &&
          root.peak.address === null &&
          root.peak.id === record.id &&
          fitsWorldOrigin(root.peak.u) &&
          fitsWorldOrigin(root.peak.v) &&
          isPhysicalSpan(root.peak.spanU) &&
          isPhysicalSpan(root.peak.spanV) &&
          Number.isFinite(root.peak.u + root.peak.spanU) &&
          Number.isFinite(root.peak.v + root.peak.spanV) &&
          root.peak.u >= rootFragment.u &&
          root.peak.v >= rootFragment.v &&
          root.peak.u + root.peak.spanU <= rootFragment.u + rootFragment.spanU &&
          root.peak.v + root.peak.spanV <= rootFragment.v + rootFragment.spanV &&
          Number.isFinite(root.peak.heightEnvelope) &&
          root.peak.heightEnvelope >= 0 &&
          fitsVolumeExtent(root.peak.heightEnvelope) &&
          root.peak.heightEnvelope <= root.bounds.maxHeightZ &&
          Number.isFinite(root.peak.height) &&
          root.peak.height >= 0 &&
          root.peak.height <=
            Math.max(root.peak.heightEnvelope, Math.fround(root.peak.heightEnvelope)) &&
          root.peak.height === meta.peakHeight,
        'Invalid overview peak',
      );
    } else {
      check(record === null, 'Unexpected promoted object');
    }

    const seenMembers = new Uint8Array(meta.count);
    for (let m = 0; m < meta.count; m++) {
      if (m && !(m % 4096)) {
        yield;
      }
      const rank = members[m]!;
      check(rank < meta.count && !seenMembers[rank], 'Invalid overview members');
      seenMembers[rank] = 1;
    }

    const cells = root.cells;
    check(
      isArrayObject(cells) &&
        cells.length <= FAR_GRID_SIDE * FAR_GRID_SIDE &&
        (meta.count > 0 ? cells.length > 0 : cells.length === 0),
      'Invalid summary grid',
    );
    const checksum = coverageChecksum(members, rootFragment.spanU, rootFragment.spanV, root.extent);
    let cellCountSum = 0;
    let peakCells = 0;
    let sawFar = false;
    let sawNear = false;
    let work = 0;
    for (let i = 0; i < cells.length; i++) {
      if (work >= 8192) {
        work = 0;
        yield;
      }
      const cell = cells[i]!;
      validateCellHeader(cell, rootFragment);
      validateCellNearBounds(cell, rootFragment);
      // Bound cell counts before running checksum/slot loops so a malformed payload cannot DoS/OOM.
      check(
        cell.count <= meta.count - cellCountSum && (!cell.far || cell.blockCount <= meta.count),
        'Invalid overview coverage checksum',
      );
      work += 1 + cell.count;
      if (cell.far) {
        sawFar = true;
        validateCellRuns(
          true,
          cell.u,
          cell.v,
          cell.spanU,
          cell.spanV,
          cell.count,
          cell.blockCount,
          cell.runs,
          0,
          typedArrayLength(cell.runs),
          'Invalid summary grid cell',
          'Invalid summary grid cell',
          'Invalid summary grid cell',
          (ru, rv, rsu, rsv) => checksum.slot(ru, rv, rsu, rsv),
        );
        checksum.cell(cellCountSum, cell.count, cell.blockCount);
      } else {
        sawNear = true;
        validateCellRuns(
          false,
          cell.u,
          cell.v,
          cell.spanU,
          cell.spanV,
          cell.count,
          cell.blockCount,
          cell.runs,
          0,
          typedArrayLength(cell.runs),
          'Invalid summary grid cell',
          'Invalid summary grid cell',
          'Invalid summary grid cell',
          undefined,
          (slotU, rv, rsu, rsv, ordinal) => {
            if (cell.peakOffset === ordinal) {
              check(
                root.peak !== null &&
                  slotU === root.peak.u - rootFragment.u &&
                  rv === root.peak.v - rootFragment.v &&
                  rsu === root.peak.spanU &&
                  rsv === root.peak.spanV,
                'Invalid overview peak',
              );
            }
            checksum.slot(slotU, rv, rsu, rsv);
          },
        );
        checksum.cell(cellCountSum, cell.count, cell.peakOffset);
        if (cell.peakOffset >= 0) {
          peakCells++;
        }
      }
      cellCountSum += cell.count;
    }
    check(
      !(sawFar && sawNear) &&
        cellCountSum === meta.count &&
        (sawFar || peakCells === (meta.count > 0 ? 1 : 0)) &&
        checksum.value() === delivery.coverageChecksum,
      'Invalid overview coverage checksum',
    );
    yield* validateOverviewIndexSteps(delivery.overviewIndex, [root]);
    return undefined;
  }

  const { snapshot, model, index, overviewIndex } = delivery;
  check(
    snapshot.schemaVersion === SNAPSHOT_VERSION &&
      snapshot.geometryRevision === 0 &&
      snapshot.origin.u === origin.u &&
      snapshot.origin.v === origin.v &&
      snapshot.corridorIds.length === 0 &&
      snapshot.edgeSpans.startU.length === 0 &&
      snapshot.containers.length === input.containers.length &&
      snapshot.fragments.length === input.containers.length &&
      snapshot.nodes.length === input.nodes.length &&
      snapshot.landmarks.length === input.landmarks.length,
    'Invalid graph snapshot',
  );
  check(
    snapshot.chunks.length ===
      Math.ceil(rootFragment.spanU / 16) * Math.ceil(rootFragment.spanV / 16),
    'Invalid graph chunk count',
  );
  if (overview) {
    check(
      overview.root.id === root.id &&
        overview.root.fragment.spanU === root.fragment.spanU &&
        overview.root.fragment.spanV === root.fragment.spanV &&
        overview.root.extent === root.extent &&
        overview.root.peak?.u === root.peak?.u &&
        overview.root.peak?.v === root.peak?.v &&
        overview.root.cells.length === root.cells.length,
      'Graph root changed',
    );
  }
  const { regions, regionByFragment, regionByRank } = model;
  const fragCount = snapshot.fragments.length;
  check(
    model.root === 0 &&
      isArrayObject(regions) &&
      regions.length > 0 &&
      regions[0]!.end === regions.length &&
      isTypedArrayWithLength(regionByFragment, 'Int32Array', fragCount) &&
      isAttachedArrayBuffer(typedArrayBuffer(regionByFragment)) &&
      isTypedArrayWithLength(regionByRank, 'Int32Array', meta.count) &&
      isAttachedArrayBuffer(typedArrayBuffer(regionByRank)),
    'Invalid graph hierarchy',
  );
  const targets = yield* buildTargetDataFromSnapshot(snapshot, true);
  // Bypass the same-realm SpatialIndex cache so in-place buffer corruption cannot evade validation.
  const decodedIndex = decodeSpatialIndex(index, true);
  check(
    decodedIndex.geometryRevision === 0 &&
      decodedIndex.chunkCount === snapshot.chunks.length &&
      decodedIndex.fragmentCount === fragCount &&
      decodedIndex.entityCount === meta.count &&
      decodedIndex.nodeCount === input.nodes.length,
    'Invalid spatial index',
  );
  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    if (ci && !(ci % 4096)) {
      yield;
    }
    check(
      decodedIndex.chunkNodeCounts[ci] === targets.chunkNodeCounts[ci] &&
        decodedIndex.chunkLandmarkCounts[ci] === targets.chunkLandmarkCounts[ci],
      'Spatial index chunk counts mismatch snapshot',
    );
  }
  yield* validateChunkTreeSteps(decodedIndex);
  yield* validateFragmentTreeSteps(decodedIndex);

  const regionBounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
  const regionPrimary = new Int32Array(regions.length);
  const seenRanks = new Uint8Array(meta.count);
  const seenPrimaries = new Uint8Array(fragCount);
  const checkedCells = new Set<SummaryCell>();
  const nodeCount = snapshot.nodes.length;
  let totalRows = 0;
  let totalPrimaries = 0;
  let work = 0;

  for (let i = 0; i < regions.length; i++) {
    if (work >= 4096) {
      work = 0;
      yield;
    }
    const region = regions[i]!;
    check(
      hasPlainObject(region) &&
        (region.kind === 'primary' || region.kind === 'direct' || region.kind === 'group') &&
        (i === 0
          ? region.parent === -1
          : Number.isSafeInteger(region.parent) && region.parent >= 0 && region.parent < i) &&
        Number.isSafeInteger(region.end) &&
        region.end > i &&
        region.end <= regions.length &&
        isU32(region.level) &&
        region.level <= 53 &&
        isU32(region.tileU) &&
        isU32(region.tileV) &&
        isNonNegativeFinite(region.extent) &&
        isNonNegativeFinite(region.occupiedArea) &&
        isNonNegativeFinite(region.density) &&
        region.density <= 1 &&
        isNonNegativeFinite(region.heightSum) &&
        isNonNegativeFinite(region.meanHeight) &&
        (region.count > 0 ||
          (region.occupiedArea === 0 &&
            region.density === 0 &&
            region.heightSum === 0 &&
            region.meanHeight === 0)) &&
        Number.isSafeInteger(region.count) &&
        region.count >= 0 &&
        region.count <= meta.count &&
        region.count > 0 === (region.peak !== null) &&
        Number.isSafeInteger(region.fragmentIndex) &&
        region.fragmentIndex >= 0 &&
        region.fragmentIndex < fragCount &&
        region.fragment === snapshot.fragments[region.fragmentIndex] &&
        region.id === region.fragment.logicalContainerId &&
        isArrayObject(region.children) &&
        isArrayObject(region.rows) &&
        isArrayObject(region.cells) &&
        (region.children.length === 0 || region.rows.length === 0),
      'Invalid summary hierarchy',
    );
    work += 1 + region.cells.length;
    if (region.kind === 'primary') {
      check(
        region.bounds === region.fragment.bounds &&
          regionByFragment[region.fragmentIndex] === i &&
          !seenPrimaries[region.fragmentIndex] &&
          (i === 0 ||
            region.fragment.spatialHostId ===
              regions[regionPrimary[region.parent]!]!.fragment.logicalContainerId),
        'Invalid primary summary mapping',
      );
      regionPrimary[i] = i;
      seenPrimaries[region.fragmentIndex] = 1;
      totalPrimaries++;
    } else {
      check(
        i > 0 && region.fragmentIndex === regions[region.parent]!.fragmentIndex,
        'Invalid summary hierarchy',
      );
      regionPrimary[i] = regionPrimary[region.parent]!;
    }
    let cursor = i + 1;
    let childCountSum = 0;
    const children = region.children;
    for (let c = 0; c < children.length; c++) {
      if (++work >= 4096) {
        work = 0;
        yield;
      }
      const childIndex = children[c]!;
      check(
        Number.isSafeInteger(childIndex) && childIndex === cursor && childIndex < region.end,
        'Invalid summary child partition',
      );
      const child = regions[childIndex]!;
      check(
        hasPlainObject(child) &&
          child.parent === i &&
          Number.isSafeInteger(child.end) &&
          child.end > childIndex &&
          child.end <= region.end &&
          Number.isSafeInteger(child.count) &&
          child.count >= 0 &&
          child.count <= region.count - childCountSum,
        'Invalid summary child partition',
      );
      childCountSum += child.count;
      cursor = child.end;
    }
    check(cursor === region.end, 'Incomplete summary child partition');

    const rows = region.rows;
    check(
      children.length > 0 ? childCountSum === region.count : rows.length === region.count,
      'Mismatched summary region count',
    );
    for (let r = 0; r < rows.length; r++) {
      if (++work >= 4096) {
        work = 0;
        yield;
      }
      const rank = rows[r]!;
      check(
        Number.isSafeInteger(rank) &&
          rank >= 0 &&
          rank < meta.count &&
          !seenRanks[rank] &&
          regionByRank[rank] === i &&
          (rank < nodeCount
            ? snapshot.nodes[rank]!.containerId
            : snapshot.landmarks[rank - nodeCount]!.containerId) === region.id,
        'Invalid summary row rank',
      );
      seenRanks[rank] = 1;
      totalRows++;
    }

    readValidBounds(region.bounds, regionBounds, 'Invalid summary bounds');
    check(
      regionBounds.minZ === 0 &&
        fitsWorldOrigin(regionBounds.minU) &&
        fitsWorldOrigin(regionBounds.minV) &&
        fitsWorldOrigin(regionBounds.maxU) &&
        fitsWorldOrigin(regionBounds.maxV) &&
        fitsVolumeExtent(regionBounds.maxHeightZ),
      'Invalid summary bounds',
    );

    const cells = region.cells;
    check(
      cells.length <= FAR_GRID_SIDE * FAR_GRID_SIDE &&
        (region.count > 0 ? cells.length > 0 : cells.length === 0),
      'Invalid summary grid cell',
    );
    let regionCellCount = 0;
    let sawFar = false;
    let sawNear = false;
    let peakCells = 0;
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c]!;
      const unchecked = !checkedCells.has(cell);
      validateCellHeader(cell, region.fragment);
      check(
        cell.count <= region.count - regionCellCount &&
          (!cell.far ||
            (cell.blockCount <= region.count &&
              cellBoundsScratch.minU >= regionBounds.minU &&
              cellBoundsScratch.minV >= regionBounds.minV &&
              cellBoundsScratch.maxU <= regionBounds.maxU &&
              cellBoundsScratch.maxV <= regionBounds.maxV)),
        'Invalid summary grid cell',
      );
      if (unchecked) {
        validateCellRuns(
          cell.far,
          cell.u,
          cell.v,
          cell.spanU,
          cell.spanV,
          cell.count,
          cell.blockCount,
          cell.runs,
          0,
          typedArrayLength(cell.runs),
          'Invalid summary grid cell',
          'Invalid summary grid cell',
        );
        checkedCells.add(cell);
      }
      validateCellNearBounds(cell, region.fragment);
      if (cell.far) {
        sawFar = true;
      } else {
        sawNear = true;
        if (cell.peakOffset >= 0) {
          peakCells++;
        }
      }
      regionCellCount += cell.count;
    }
    check(
      !(sawFar && sawNear) &&
        regionCellCount === region.count &&
        (sawFar || peakCells === (region.count > 0 ? 1 : 0)),
      'Invalid summary grid cell',
    );

    if (region.peak) {
      const peak = region.peak;
      const addr = peak.address;
      check(
        hasPlainObject(peak) &&
          Number.isSafeInteger(peak.rank) &&
          peak.rank >= 0 &&
          peak.rank < meta.count &&
          fitsWorldOrigin(peak.u) &&
          fitsWorldOrigin(peak.v) &&
          isPhysicalSpan(peak.spanU) &&
          isPhysicalSpan(peak.spanV) &&
          Number.isFinite(peak.u + peak.spanU) &&
          Number.isFinite(peak.v + peak.spanV) &&
          Number.isFinite(peak.heightEnvelope) &&
          peak.heightEnvelope >= 0 &&
          fitsVolumeExtent(peak.heightEnvelope) &&
          Number.isFinite(peak.height) &&
          peak.height >= 0 &&
          peak.height <= Math.max(peak.heightEnvelope, Math.fround(peak.heightEnvelope)) &&
          addr !== null &&
          hasPlainObject(addr) &&
          addr.kind === (peak.rank < input.nodes.length ? 'nodes' : 'landmarks') &&
          addr.chunk === targets.entityChunks[peak.rank] &&
          addr.row === targets.entityRows[peak.rank],
        'Invalid graph peak address',
      );
      const peakChunk = snapshot.chunks[addr.chunk]!;
      const peakCols = peakChunk[addr.kind];
      const peakRow = addr.row;
      check(
        peak.u - peakChunk.origin[0]! === peakCols.u[peakRow]! &&
          peak.v - peakChunk.origin[1]! === peakCols.v[peakRow]! &&
          peak.spanU === peakCols.spanU[peakRow]! &&
          peak.spanV === peakCols.spanV[peakRow]! &&
          peak.heightEnvelope === peakCols.heightEnvelope[peakRow]!,
        'Invalid graph peak address',
      );
    }
  }
  check(totalRows === meta.count && totalPrimaries === fragCount, 'Incomplete summary hierarchy');
  yield* validateOverviewIndexSteps(overviewIndex, regions);
  return targets;
}

/** Verify structural, buffer, and index integrity of a SHA-256-authenticated cached complete delivery. */
export function* verifyCachedDelivery(
  delivery: CompleteDelivery,
  input: LayoutGraph,
  layout: LayoutOptions,
): Generator<void, ValidatedTargetData> {
  const root = delivery.model.regions[0];
  check(
    hasPlainObject(root) && hasPlainObject(root?.fragment) && hasPlainObject(root?.bounds),
    'Invalid graph root',
  );
  const rootRegion = root!;
  const count = input.nodes.length + input.landmarks.length;
  check(
    (count > 0 ? rootRegion.peak !== null : rootRegion.peak === null) &&
      Number.isFinite(rootRegion.bounds.maxHeightZ) &&
      rootRegion.bounds.maxHeightZ >= 0 &&
      fitsVolumeExtent(rootRegion.bounds.maxHeightZ),
    'Invalid graph root',
  );
  const targets = yield* verifyWorkerDelivery(delivery, input, layout, {
    count,
    peakRank: rootRegion.peak?.rank ?? -1,
    peakHeight: rootRegion.peak?.height ?? 0,
    maximum: rootRegion.bounds.maxHeightZ,
  });
  const budget = new ReadBudget();
  const { fragments, nodes, landmarks, chunks } = delivery.snapshot;
  for (let fi = 0; fi < fragments.length; fi++) {
    if (budget.spent()) {
      yield;
    }
    const fragment = fragments[fi]!;
    if (
      fragment.ports !== EMPTY_PORTS &&
      (!Array.isArray(fragment.ports) || fragment.ports.length > 0)
    ) {
      yield* indexPortSteps(
        fragment.ports,
        fragment.spanU,
        fragment.spanV,
        fragment.logicalContainerId,
        budget,
      );
    }
  }
  const nodeCount = nodes.length;
  for (let i = 0; i < nodeCount; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const node = nodes[i]!;
    if (node.ports !== EMPTY_PORTS && (!Array.isArray(node.ports) || node.ports.length > 0)) {
      const chunk = chunks[targets!.entityChunks[i]!]!;
      const row = targets!.entityRows[i]!;
      const cols = chunk.nodes;
      yield* indexPortSteps(
        node.ports,
        cols.spanU[row]!,
        cols.spanV[row]!,
        node.id,
        budget,
        Math.max(cols.heightEnvelope[row]!, chunk.bounds.maxHeightZ),
      );
    }
    if (node.attributes !== EMPTY_ATTRS) {
      yield* copyAttributeSteps(node.attributes, false, budget);
    }
  }
  for (let i = 0; i < landmarks.length; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const mark = landmarks[i]!;
    checkId(mark.kind, 'landmark.kind');
    if (mark.ports !== EMPTY_PORTS && (!Array.isArray(mark.ports) || mark.ports.length > 0)) {
      const rank = nodeCount + i;
      const chunk = chunks[targets!.entityChunks[rank]!]!;
      const row = targets!.entityRows[rank]!;
      const cols = chunk.landmarks;
      yield* indexPortSteps(
        mark.ports,
        cols.spanU[row]!,
        cols.spanV[row]!,
        mark.id,
        budget,
        Math.max(cols.heightEnvelope[row]!, chunk.bounds.maxHeightZ),
      );
    }
    if (mark.attributes !== EMPTY_ATTRS) {
      yield* copyAttributeSteps(mark.attributes, false, budget);
    }
  }
  return targets!;
}
