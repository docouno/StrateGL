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
import { validateAttributeSteps } from '../layout/attributes.js';
import {
  clearObjectColumns,
  createObjectColumns,
  readGeometryColumns,
  readObjectColumns,
  type ObjectColumns,
} from '../layout/columns.js';
import { boundary, CHUNK_SIZE, groundAxisRange } from '../layout/grid.js';
import type { LayoutGraph, LayoutOptions } from '../layout/model.js';
import { validateOverviewIndexSteps } from '../layout/overview-index.js';
import { f64AddUp } from '../layout/round-bounds.js';
import { SNAPSHOT_VERSION, type Chunk, type SceneSnapshot } from '../layout/snapshot.js';
import { decodeSpatialIndex, validateSpatialIndexSteps } from '../layout/spatial-index.js';
import type { SummaryCell } from '../layout/summary.js';
import { FAR_GRID_SIDE, NEAR_GRID_STEP, RUN_STRIDE } from '../layout/summary-grid.js';
import {
  checkId,
  isDistinctSpan,
  isPhysicalSpan,
  ReadBudget,
  validatePortSteps,
} from '../layout/validation.js';
import {
  hasValidOrigin,
  readValidBounds,
  type MutableBounds,
  captureTableBuffers,
  type ValidatedTargetData,
} from '../layout/validate-snapshot.js';
import { fitsVolumeCoordinate, fitsVolumeExtent, fitsWorldOrigin } from '../render/limits.js';
import { upper } from '../viewport/geometry.js';
import { coverageChecksum } from './checksum.js';
import { EMPTY_ATTRS, EMPTY_PORTS } from './delivery.js';
import type { CompleteDelivery, OverviewDelivery, VerifiedGraphDelivery } from './produce.js';
import { validateCellRunsSteps, validateCellScalars, type RunBounds } from './wire-cells.js';

export interface DeliveryHeightsMeta {
  readonly count: number;
  readonly peakRank: number;
  readonly peakHeight: number;
  readonly maximum: number;
  readonly maxSpanU?: number;
  readonly maxSpanV?: number;
}

/**
 * Sound conservative upper bound on root fragment spans for any valid shelf layout
 * of the input graph and options, preventing inflated-span OOM bombs on overview.
 */
export function maxRootSpans(
  containerCount: number,
  unitCount: number,
  siteSumU: number,
  siteSumV: number,
  layout: LayoutOptions,
): { readonly maxSpanU: number; readonly maxSpanV: number } {
  const maxGap = layout.gap ?? 4;
  const maxPad = layout.padding ?? 2;
  const minFreeSlots = layout.minFreeSlots ?? 1;
  const reserveRatio = layout.reserveRatio ?? 0.1;
  const unitCapSum =
    unitCount +
    containerCount * minFreeSlots +
    Math.ceil(unitCount * reserveRatio) +
    containerCount;
  const unitSideSum = containerCount + Math.ceil(Math.sqrt(containerCount * unitCapSum)) + 1;
  const overhead = 3 * containerCount + 2 * containerCount * (maxGap + maxPad) + 2 * unitSideSum;
  return {
    maxSpanU: siteSumU + overhead,
    maxSpanV: siteSumV + overhead,
  };
}

interface CheckedCellRuns extends RunBounds {
  readonly far: boolean;
  readonly count: number;
  readonly blockCount: number;
}

const UNSET = 0xffff_ffff;
const MAX_NEAR_OVERHANG = 0x8000_0000;

function validateCellHeader(
  cell: SummaryCell,
  fragment: {
    readonly u: number;
    readonly v: number;
    readonly spanU: number;
    readonly spanV: number;
  },
  out: MutableBounds,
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
  readValidBounds(cell.bounds, out, 'Invalid summary grid cell');
  const cellMinU = fragment.u + cell.u;
  const cellMinV = fragment.v + cell.v;
  const cellMaxU = cellMinU + cell.spanU;
  const cellMaxV = cellMinV + cell.spanV;
  const boundsMatchCell = cell.far
    ? out.minU === cellMinU &&
      out.minV === cellMinV &&
      out.maxU === cellMaxU &&
      out.maxV === cellMaxV
    : cell.spanU <= NEAR_GRID_STEP &&
      cell.spanV <= NEAR_GRID_STEP &&
      out.minU <= cellMinU &&
      out.minV <= cellMinV &&
      out.maxU >= cellMaxU &&
      out.maxV >= cellMaxV &&
      cellMinU - out.minU <= MAX_NEAR_OVERHANG &&
      out.maxU - cellMaxU <= MAX_NEAR_OVERHANG &&
      cellMinV - out.minV <= MAX_NEAR_OVERHANG &&
      out.maxV - cellMaxV <= MAX_NEAR_OVERHANG;
  check(
    out.minZ === 0 &&
      fitsWorldOrigin(out.minU) &&
      fitsWorldOrigin(out.minV) &&
      fitsWorldOrigin(out.maxU) &&
      fitsWorldOrigin(out.maxV) &&
      fitsVolumeCoordinate(out.maxU - out.minU) &&
      fitsVolumeCoordinate(out.maxV - out.minV) &&
      fitsVolumeExtent(out.maxHeightZ) &&
      fitsVolumeExtent(cell.meanHeight) &&
      cell.meanHeight <= upper(upper(out.maxHeightZ)) &&
      cell.u + cell.spanU <= fragment.spanU &&
      cell.v + cell.spanV <= fragment.spanV &&
      out.minU >= fragment.u &&
      out.minV >= fragment.v &&
      out.maxU <= fragment.u + fragment.spanU &&
      out.maxV <= fragment.v + fragment.spanV &&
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
    out.maxHeightZ,
    'Invalid summary grid cell',
  );
}

function checkNearRunBounds(
  runBounds: RunBounds,
  cellBounds: {
    readonly minU: number;
    readonly minV: number;
    readonly maxU: number;
    readonly maxV: number;
  },
  fragment: { readonly u: number; readonly v: number },
): void {
  check(
    runBounds.minU >= cellBounds.minU - fragment.u &&
      runBounds.minV >= cellBounds.minV - fragment.v &&
      runBounds.maxU <= cellBounds.maxU - fragment.u &&
      runBounds.maxV <= cellBounds.maxV - fragment.v,
    'Invalid summary grid cell',
  );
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
  input?: LayoutGraph,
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
      check(
        boundsScratch.minZ === 0 &&
          boundsScratch.minU <= fragment.u &&
          boundsScratch.minV <= fragment.v &&
          boundsScratch.maxU >= fragment.u + fragment.spanU &&
          boundsScratch.maxV >= fragment.v + fragment.spanV &&
          fitsVolumeExtent(boundsScratch.maxHeightZ),
        'Invalid graph fragment bounds',
      );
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

  let firstCellU = 0;
  let firstCellV = 0;
  let chunkRows = 0;
  if (verifyStructure) {
    const us = groundAxisRange(snapshot.origin.u, rootMinU, rootMaxU);
    const vs = groundAxisRange(snapshot.origin.v, rootMinV, rootMaxV);
    firstCellU = us.first;
    firstCellV = vs.first;
    const chunkCols = us.last - us.first + 1;
    chunkRows = vs.last - vs.first + 1;
    check(chunkCount === chunkCols * chunkRows, 'Invalid graph chunk count');
    const spanBufs: ArrayBuffer[] = [];
    const corridorSpans = readGeometryColumns(snapshot.corridorSpans, 'pathSpan', spanBufs);
    const edgeSpans = readGeometryColumns(snapshot.edgeSpans, 'pathSpan', spanBufs);
    check(
      typedArrayLength(corridorSpans.startU) === 0 && typedArrayLength(edgeSpans.startU) === 0,
      'Unexpected path spans in graph snapshot',
    );
  }

  const entityChunks = new Uint32Array(totalEntities);
  const entityRows = new Uint32Array(totalEntities);
  const chunkNodeCounts = new Uint32Array(chunkCount);
  const chunkLandmarkCounts = new Uint32Array(chunkCount);
  const chunkOriginBuffers = new Array<ArrayBuffer>(chunkCount);
  const chunkNodeBuffers: (ArrayBuffer | readonly ArrayBuffer[])[] = [];
  const chunkLandmarkBuffers: (ArrayBuffer | readonly ArrayBuffer[])[] = [];
  const chunkNodes: (Chunk['nodes'] | null)[] = [];
  const chunkLandmarks: (Chunk['landmarks'] | null)[] = [];
  const chunkOrigins: Chunk['origin'][] = [];
  const fragmentEntityCounts = new Uint32Array(containerCount);
  const fragmentMinChunk = new Uint32Array(containerCount);
  const fragmentMaxChunk = new Uint32Array(containerCount);
  const groundCounts = verifyStructure ? new Uint32Array(containerCount) : undefined;
  const lastGroundChunk = verifyStructure ? new Uint32Array(containerCount) : undefined;
  const seen = verifyStructure ? new Uint8Array(totalEntities) : undefined;
  const scratchBufs: ArrayBuffer[] = [];
  const nodesOut = verifyStructure ? createObjectColumns() : undefined;
  const landmarksOut = verifyStructure ? createObjectColumns() : undefined;
  const portBudget = new ReadBudget();
  let visitedEntities = 0;
  let chunkWork = 0;

  function* collectRows(
    ci: number,
    table: 'nodes' | 'landmarks',
    columns: ObjectColumns,
    count: number,
  ): Generator<void, void> {
    const isNode = table === 'nodes';
    const records = isNode ? nodes : landmarks;
    const rankOffset = isNode ? 0 : nodeCount;
    const invalid = isNode ? 'Invalid graph node row' : 'Invalid graph landmark row';
    const {
      entityIndex: entities,
      fragmentIndex: frags,
      u: us,
      v: vs,
      baseZ: zs,
      heightEnvelope: envs,
      spanU: spanUs,
      spanV: spanVs,
    } = columns;
    const origin = chunks[ci]!.origin;
    const ou = origin[0]!;
    const ov = origin[1]!;
    let prevEntity = -1;
    for (let row = 0; row < count; row++) {
      if (++chunkWork >= 4096) {
        chunkWork = 0;
        yield;
      }
      const entity = entities[row]!;
      const fi = frags[row]!;
      const rank = rankOffset + entity;
      if (verifyStructure) {
        const u = us[row]!;
        const v = vs[row]!;
        const baseZ = zs[row]!;
        const env = envs[row]!;
        const su = spanUs[row]!;
        const sv = spanVs[row]!;
        check(
          entity > prevEntity &&
            entity < records.length &&
            fi < containerCount &&
            fragments[fi]!.logicalContainerId === records[entity]!.containerId &&
            !seen![rank] &&
            u >= 0 &&
            u < CHUNK_SIZE &&
            v >= 0 &&
            v < CHUNK_SIZE &&
            baseZ === 0 &&
            isDistinctSpan(ou, u, su) &&
            isDistinctSpan(ov, v, sv) &&
            fitsVolumeCoordinate(u + su) &&
            fitsVolumeCoordinate(v + sv) &&
            Number.isFinite(env) &&
            env >= 0 &&
            fitsVolumeExtent(env),
          invalid,
        );
        let srcEnv = env;
        if (input) {
          const src = isNode ? input.nodes[entity]! : input.landmarks[entity]!;
          srcEnv = src.heightEnvelope ?? 1;
          check(
            su === (src.footprint?.[0] ?? 1) &&
              sv === (src.footprint?.[1] ?? 1) &&
              env === Math.fround(srcEnv),
            invalid,
          );
        }
        const topZ = Math.max(env, srcEnv);
        const frag = fragments[fi]!;
        const eu = ou + u;
        const ev = ov + v;
        const maxU = eu + su;
        const maxV = ev + sv;
        check(
          boundsScratch.minU <= eu &&
            boundsScratch.minV <= ev &&
            boundsScratch.maxU >= maxU &&
            boundsScratch.maxV >= maxV &&
            boundsScratch.maxU >= ou + f64AddUp(u, su) &&
            boundsScratch.maxV >= ov + f64AddUp(v, sv) &&
            boundsScratch.maxHeightZ >= topZ &&
            eu >= frag.u &&
            ev >= frag.v &&
            maxU <= frag.u + frag.spanU &&
            maxV <= frag.v + frag.spanV &&
            frag.bounds.maxHeightZ >= topZ,
          invalid,
        );
        // A large world origin can hide fractional offsets in the bounds checks.
        check(Number.isInteger(u) && Number.isInteger(v), 'Invalid graph grid position');
        const ports = records[entity]!.ports;
        if (
          ports !== undefined &&
          ports !== EMPTY_PORTS &&
          (!isArrayObject(ports) || ports.length > 0)
        ) {
          yield* validatePortSteps(
            ports,
            su,
            sv,
            records[entity]!.id,
            portBudget,
            input ? srcEnv : Math.min(boundsScratch.maxHeightZ, frag.bounds.maxHeightZ),
            env,
          );
        }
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
    visitedEntities += count;
  }

  for (let ci = 0; ci < chunkCount; ci++) {
    if (chunkWork >= 4096) {
      chunkWork = 0;
      yield;
    }
    chunkWork += 64;
    const chunk = chunks[ci]!;
    if (verifyStructure) {
      const expectedCellU = firstCellU + Math.floor(ci / chunkRows);
      const expectedCellV = firstCellV + (ci % chunkRows);
      check(
        hasPlainObject(chunk) &&
          chunk.geometryRevision === 0 &&
          chunk.attributeRevision === 0 &&
          chunk.cellU === expectedCellU &&
          chunk.cellV === expectedCellV &&
          hasValidOrigin(chunk.origin) &&
          chunk.origin[0] === boundary(snapshot.origin.u, expectedCellU) &&
          chunk.origin[1] === boundary(snapshot.origin.v, expectedCellV) &&
          fitsWorldOrigin(chunk.origin[0]) &&
          fitsWorldOrigin(chunk.origin[1]),
        'Invalid graph chunk',
      );
      readValidBounds(chunk.bounds, boundsScratch, 'Invalid graph chunk bounds');
      const chunkOriginU = chunk.origin[0];
      const chunkOriginV = chunk.origin[1];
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
      const gLen = typedArrayLength(ground.fragmentIndex);
      check(
        typedArrayLength(corridors.pathIndex) === 0 &&
          typedArrayLength(edges.pathIndex) === 0 &&
          gLen > 0 &&
          ground.fragmentIndex[0] === 0,
        'Invalid graph chunk',
      );
      const gFrags = ground.fragmentIndex;
      const gMinU = ground.minU;
      const gMinV = ground.minV;
      const gMaxU = ground.maxU;
      const gMaxV = ground.maxV;
      for (let g = 0; g < gLen; g++) {
        if (++chunkWork >= 4096) {
          chunkWork = 0;
          yield;
        }
        const gfi = gFrags[g]!;
        check(gfi < containerCount && lastGroundChunk![gfi] !== ci + 1, 'Invalid graph ground row');
        lastGroundChunk![gfi] = ci + 1;
        groundCounts![gfi]!++;
        const fragment = fragments[gfi]!;
        const minU = Math.max(chunkOriginU, fragment.u);
        const minV = Math.max(chunkOriginV, fragment.v);
        const maxU = Math.min(chunkOriginU + CHUNK_SIZE, fragment.u + fragment.spanU);
        const maxV = Math.min(chunkOriginV + CHUNK_SIZE, fragment.v + fragment.spanV);
        // Progressive fragments and chunk origins lie on the integer grid.
        check(
          minU < maxU &&
            minV < maxV &&
            gMinU[g] === minU - chunkOriginU &&
            gMinV[g] === minV - chunkOriginV &&
            gMaxU[g] === maxU - chunkOriginU &&
            gMaxV[g] === maxV - chunkOriginV &&
            boundsScratch.minU <= minU &&
            boundsScratch.minV <= minV &&
            boundsScratch.maxU >= maxU &&
            boundsScratch.maxV >= maxV,
          'Invalid graph ground row',
        );
      }
    }
    chunkOriginBuffers[ci] = typedArrayBuffer(chunk.origin);

    let nc: number;
    let lc: number;
    let nodeCols: typeof chunk.nodes;
    let landmarkCols: typeof chunk.landmarks;
    if (verifyStructure) {
      const nb = readObjectColumns(chunk.nodes, null, nodesOut);
      const lb = readObjectColumns(chunk.landmarks, null, landmarksOut);
      check(nb !== false && lb !== false, 'Invalid or detached graph chunk columns');
      nc = typedArrayLength(nodesOut!.entityIndex);
      lc = typedArrayLength(landmarksOut!.entityIndex);
      nodeCols = nodesOut!;
      landmarkCols = landmarksOut!;
      chunkNodeBuffers[ci] = captureTableBuffers(nb, nodesOut!);
      chunkLandmarkBuffers[ci] = captureTableBuffers(lb, landmarksOut!);
    } else {
      nodeCols = chunk.nodes;
      landmarkCols = chunk.landmarks;
      nc = typedArrayLength(nodeCols.entityIndex);
      lc = typedArrayLength(landmarkCols.entityIndex);
      chunkNodeBuffers[ci] = typedArrayBuffer(nodeCols.entityIndex);
      chunkLandmarkBuffers[ci] = typedArrayBuffer(landmarkCols.entityIndex);
    }
    chunkOrigins.push(chunk.origin);
    chunkNodes.push(nc ? chunk.nodes : null);
    chunkLandmarks.push(lc ? chunk.landmarks : null);
    chunkNodeCounts[ci] = nc;
    chunkLandmarkCounts[ci] = lc;

    if (nc > 0) {
      yield* collectRows(ci, 'nodes', nodeCols, nc);
    }
    if (lc > 0) {
      yield* collectRows(ci, 'landmarks', landmarkCols, lc);
    }
    if (nodesOut) {
      clearObjectColumns(nodesOut);
      clearObjectColumns(landmarksOut!);
    }
  }

  check(visitedEntities === totalEntities, 'Incomplete graph snapshot entities');
  if (verifyStructure) {
    for (let fi = 0; fi < containerCount; fi++) {
      if (portBudget.spent()) {
        yield;
      }
      const { u, v, spanU, spanV, ports, logicalContainerId, bounds } = fragments[fi]!;
      const us = groundAxisRange(snapshot.origin.u, u, u + spanU);
      const vs = groundAxisRange(snapshot.origin.v, v, v + spanV);
      const cols = us.last - us.first + 1;
      const rows = vs.last - vs.first + 1;
      check(groundCounts![fi] === cols * rows, 'Incomplete graph ground coverage');
      if (ports !== undefined && (!isArrayObject(ports) || ports.length > 0)) {
        yield* validatePortSteps(
          ports,
          spanU,
          spanV,
          logicalContainerId,
          portBudget,
          bounds.maxHeightZ,
        );
        const owner = chunks[(us.first - firstCellU) * chunkRows + vs.first - firstCellV]!.bounds;
        for (let p = 0; p < ports.length; p++) {
          if (portBudget.spent()) {
            yield;
          }
          const port = ports[p]!;
          check(
            u + port.u <= owner.maxU && v + port.v <= owner.maxV && port.z <= owner.maxHeightZ,
            'Invalid graph fragment port coverage',
          );
        }
      }
    }
  }
  return {
    slots,
    containerCount,
    nodeCount,
    primaryFragments,
    entityChunks,
    entityRows,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkOrigins,
    chunkNodes,
    chunkLandmarks,
    checkedBuffers: [],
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
  delivery: VerifiedGraphDelivery,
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
  const cellBoundsScratch = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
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
      (meta.maxSpanU === undefined || rootFragment.spanU <= meta.maxSpanU) &&
      (meta.maxSpanV === undefined || rootFragment.spanV <= meta.maxSpanV) &&
      Number.isSafeInteger(rootFragment.u + rootFragment.spanU) &&
      Number.isSafeInteger(rootFragment.v + rootFragment.spanV) &&
      Math.ceil(rootFragment.spanU / CHUNK_SIZE) * Math.ceil(rootFragment.spanV / CHUNK_SIZE) <=
        0xffff_ffff &&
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
    if (
      rootFragment.ports !== EMPTY_PORTS &&
      (!Array.isArray(rootFragment.ports) || rootFragment.ports.length > 0)
    ) {
      yield* validatePortSteps(
        rootFragment.ports,
        rootFragment.spanU,
        rootFragment.spanV,
        rootFragment.logicalContainerId,
        new ReadBudget(),
        rootFragment.bounds.maxHeightZ,
      );
    }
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
      const { rank } = root.peak;
      const row =
        rank < input.nodes.length
          ? input.nodes[rank]!
          : input.landmarks[rank - input.nodes.length]!;
      const { footprint, heightEnvelope = 1 } = row;
      check(
        hasPlainObject(root.peak) &&
          record !== null &&
          root.peak.address === null &&
          root.peak.id === record.id &&
          Number.isSafeInteger(root.peak.u) &&
          Number.isSafeInteger(root.peak.v) &&
          isPhysicalSpan(root.peak.spanU) &&
          isPhysicalSpan(root.peak.spanV) &&
          root.peak.spanU === (footprint?.[0] ?? 1) &&
          root.peak.spanV === (footprint?.[1] ?? 1) &&
          Number.isFinite(root.peak.u + root.peak.spanU) &&
          Number.isFinite(root.peak.v + root.peak.spanV) &&
          root.peak.u >= rootFragment.u &&
          root.peak.v >= rootFragment.v &&
          root.peak.u + root.peak.spanU <= rootFragment.u + rootFragment.spanU &&
          root.peak.v + root.peak.spanV <= rootFragment.v + rootFragment.spanV &&
          Number.isFinite(root.peak.heightEnvelope) &&
          root.peak.heightEnvelope === Math.fround(heightEnvelope) &&
          root.peak.heightEnvelope >= 0 &&
          fitsVolumeExtent(root.peak.heightEnvelope) &&
          root.peak.heightEnvelope <= root.bounds.maxHeightZ &&
          Number.isFinite(root.peak.height) &&
          root.peak.height >= 0 &&
          root.peak.height <= root.peak.heightEnvelope &&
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
    const checksum = coverageChecksum(members, rootFragment, root.extent, root.peak);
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
      validateCellHeader(cell, rootFragment, cellBoundsScratch);
      // Bound cell counts before running checksum/slot loops so a malformed payload cannot DoS/OOM.
      check(
        cell.count <= meta.count - cellCountSum &&
          cellBoundsScratch.maxHeightZ <= rootBoundsCheck.maxHeightZ &&
          (!cell.far || cell.blockCount <= meta.count),
        'Invalid overview coverage checksum',
      );
      work += 1 + cell.count;
      if (cell.far) {
        sawFar = true;
        yield* validateCellRunsSteps(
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
        yield* checksum.cell(cellCountSum, cell.count, cell.blockCount);
      } else {
        sawNear = true;
        const runBounds = yield* validateCellRunsSteps(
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
        checkNearRunBounds(runBounds, cellBoundsScratch, rootFragment);
        yield* checksum.cell(cellCountSum, cell.count, cell.peakOffset);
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
  const { branches, leaves } = snapshot;
  check(
    snapshot.schemaVersion === SNAPSHOT_VERSION &&
      snapshot.geometryRevision === 0 &&
      snapshot.origin.u === origin.u &&
      snapshot.origin.v === origin.v &&
      Array.isArray(branches) &&
      branches.length === 0 &&
      Array.isArray(leaves) &&
      leaves.length === 0 &&
      snapshot.corridorIds.length === 0 &&
      snapshot.containers.length === input.containers.length &&
      snapshot.fragments.length === input.containers.length &&
      snapshot.nodes.length === input.nodes.length &&
      snapshot.landmarks.length === input.landmarks.length,
    'Invalid graph snapshot',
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
  const targets = yield* buildTargetDataFromSnapshot(snapshot, true, input);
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
  yield* validateSpatialIndexSteps(decodedIndex, snapshot, targets);

  const regionBounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
  const regionPrimary = new Int32Array(regions.length);
  const seenRanks = new Uint8Array(meta.count);
  const seenPrimaries = new Uint8Array(fragCount);
  const checkedRuns = new Map<Float64Array, CheckedCellRuns>();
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
        (region.children.length === 0 || region.rows.length === 0) &&
        (region.kind === 'primary' ||
          (region.kind === 'group'
            ? region.children.length >= 2 && region.rows.length === 0
            : (region.children.length >= 2 && region.rows.length === 0) ||
              (region.children.length === 0 && region.rows.length > 0))),
      'Invalid summary hierarchy',
    );
    work += 1 + region.cells.length;
    const parentRegion = i > 0 ? regions[region.parent]! : undefined;
    if (region.kind === 'primary') {
      const parentPrimary = parentRegion ? regions[regionPrimary[region.parent]!]! : undefined;
      check(
        region.bounds === region.fragment.bounds &&
          regionByFragment[region.fragmentIndex] === i &&
          !seenPrimaries[region.fragmentIndex] &&
          (parentRegion === undefined ||
            ((parentRegion.kind === 'primary' || parentRegion.kind === 'group') &&
              region.fragment.spatialHostId === parentPrimary!.fragment.logicalContainerId &&
              region.fragment.u >= parentPrimary!.fragment.u &&
              region.fragment.v >= parentPrimary!.fragment.v &&
              region.fragment.u + region.fragment.spanU <=
                parentPrimary!.fragment.u + parentPrimary!.fragment.spanU &&
              region.fragment.v + region.fragment.spanV <=
                parentPrimary!.fragment.v + parentPrimary!.fragment.spanV)),
        'Invalid primary summary mapping',
      );
      regionPrimary[i] = i;
      seenPrimaries[region.fragmentIndex] = 1;
      totalPrimaries++;
    } else {
      check(
        parentRegion !== undefined &&
          region.fragmentIndex === parentRegion.fragmentIndex &&
          (region.kind === 'group'
            ? parentRegion.kind === 'primary' || parentRegion.kind === 'group'
            : parentRegion.kind === 'primary' || parentRegion.kind === 'direct'),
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

    readValidBounds(region.bounds, regionBounds, 'Invalid summary bounds');
    check(
      regionBounds.minZ === 0 &&
        fitsWorldOrigin(regionBounds.minU) &&
        fitsWorldOrigin(regionBounds.minV) &&
        fitsWorldOrigin(regionBounds.maxU) &&
        fitsWorldOrigin(regionBounds.maxV) &&
        fitsVolumeExtent(regionBounds.maxHeightZ) &&
        (parentRegion === undefined ||
          (regionBounds.minU >= parentRegion.bounds.minU &&
            regionBounds.minV >= parentRegion.bounds.minV &&
            regionBounds.maxU <= parentRegion.bounds.maxU &&
            regionBounds.maxV <= parentRegion.bounds.maxV &&
            regionBounds.maxHeightZ <= parentRegion.bounds.maxHeightZ)),
      'Invalid summary bounds',
    );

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
          regionByRank[rank] === i,
        'Invalid summary row rank',
      );
      const record =
        rank < nodeCount ? snapshot.nodes[rank]! : snapshot.landmarks[rank - nodeCount]!;
      check(record.containerId === region.id, 'Invalid summary row rank');
      const chunk = snapshot.chunks[targets.entityChunks[rank]!]!;
      const row = targets.entityRows[rank]!;
      const cols = rank < nodeCount ? chunk.nodes : chunk.landmarks;
      const eu = chunk.origin[0]! + cols.u[row]!;
      const ev = chunk.origin[1]! + cols.v[row]!;
      check(
        eu >= regionBounds.minU &&
          ev >= regionBounds.minV &&
          eu + cols.spanU[row]! <= regionBounds.maxU &&
          ev + cols.spanV[row]! <= regionBounds.maxV &&
          cols.heightEnvelope[row]! <= regionBounds.maxHeightZ,
        'Invalid summary row bounds',
      );
      // Direct regions use the rounded envelope unless a port extends above it.
      if (region.kind === 'direct' && record.ports?.length) {
        const src = rank < nodeCount ? input.nodes[rank]! : input.landmarks[rank - nodeCount]!;
        if ((src.heightEnvelope ?? 1) > regionBounds.maxHeightZ) {
          for (let p = 0; p < record.ports.length; p++) {
            if (++work >= 4096) {
              work = 0;
              yield;
            }
            check(record.ports[p]!.z <= regionBounds.maxHeightZ, 'Invalid summary row bounds');
          }
        }
      }
      seenRanks[rank] = 1;
      totalRows++;
    }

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
      if (++work >= 4096) {
        work = 0;
        yield;
      }
      const cell = cells[c]!;
      validateCellHeader(cell, region.fragment, cellBoundsScratch);
      check(
        cell.count <= region.count - regionCellCount &&
          cellBoundsScratch.maxHeightZ <= regionBounds.maxHeightZ &&
          (!cell.far ||
            (cell.blockCount <= region.count &&
              cellBoundsScratch.minU >= regionBounds.minU &&
              cellBoundsScratch.minV >= regionBounds.minV &&
              cellBoundsScratch.maxU <= regionBounds.maxU &&
              cellBoundsScratch.maxV <= regionBounds.maxV)),
        'Invalid summary grid cell',
      );
      let cached = checkedRuns.get(cell.runs);
      if (cached === undefined) {
        const runLen = typedArrayLength(cell.runs);
        const runBounds = yield* validateCellRunsSteps(
          cell.far,
          cell.u,
          cell.v,
          cell.spanU,
          cell.spanV,
          cell.count,
          cell.blockCount,
          cell.runs,
          0,
          runLen,
          'Invalid summary grid cell',
          'Invalid summary grid cell',
        );
        work += runLen / RUN_STRIDE;
        cached = {
          far: cell.far,
          count: cell.count,
          blockCount: cell.blockCount,
          ...runBounds,
        };
        checkedRuns.set(cell.runs, cached);
      } else {
        check(
          cached.far === cell.far &&
            cached.count === cell.count &&
            (!cell.far ||
              ((cached.blockCount === 0) === (cell.blockCount === 0) &&
                (cell.blockCount === 0 ||
                  (cached.minU >= cell.u &&
                    cached.minV >= cell.v &&
                    cached.maxU <= cell.u + cell.spanU &&
                    cached.maxV <= cell.v + cell.spanV)))),
          'Invalid summary grid cell',
        );
      }
      if (cell.far) {
        sawFar = true;
      } else {
        sawNear = true;
        checkNearRunBounds(cached, cellBoundsScratch, region.fragment);
        check(
          region.fragment.u + cached.minU >= regionBounds.minU &&
            region.fragment.v + cached.minV >= regionBounds.minV &&
            region.fragment.u + cached.maxU <= regionBounds.maxU &&
            region.fragment.v + cached.maxV <= regionBounds.maxV,
          'Invalid summary grid cell',
        );
        if (cell.peakOffset >= 0) {
          peakCells++;
          // A shared run can omit a different slot in each region.
          const { runs } = cell;
          let offset = cell.peakOffset;
          let r = 0;
          while (offset >= runs[r + 5]!) {
            offset -= runs[r + 5]!;
            r += RUN_STRIDE;
            if (++work >= 4096) {
              work = 0;
              yield;
            }
          }
          const peak = region.peak;
          check(
            peak !== null &&
              runs[r]! + offset * runs[r + 4]! === peak.u - region.fragment.u &&
              runs[r + 1] === peak.v - region.fragment.v &&
              runs[r + 2] === peak.spanU &&
              runs[r + 3] === peak.spanV,
            'Invalid graph peak address',
          );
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
      const peakOwner =
        Number.isSafeInteger(peak.rank) && peak.rank >= 0 && peak.rank < meta.count
          ? regionByRank[peak.rank]!
          : -1;
      check(
        hasPlainObject(peak) &&
          peakOwner >= i &&
          peakOwner < region.end &&
          (parentRegion === undefined ||
            parentRegion.count !== region.count ||
            parentRegion.peak!.rank === peak.rank) &&
          fitsWorldOrigin(peak.u) &&
          fitsWorldOrigin(peak.v) &&
          isPhysicalSpan(peak.spanU) &&
          isPhysicalSpan(peak.spanV) &&
          Number.isFinite(peak.u + peak.spanU) &&
          Number.isFinite(peak.v + peak.spanV) &&
          peak.u >= regionBounds.minU &&
          peak.v >= regionBounds.minV &&
          peak.u + peak.spanU <= regionBounds.maxU &&
          peak.v + peak.spanV <= regionBounds.maxV &&
          peak.u >= region.fragment.u &&
          peak.v >= region.fragment.v &&
          peak.u + peak.spanU <= region.fragment.u + region.fragment.spanU &&
          peak.v + peak.spanV <= region.fragment.v + region.fragment.spanV &&
          Number.isFinite(peak.heightEnvelope) &&
          peak.heightEnvelope >= 0 &&
          fitsVolumeExtent(peak.heightEnvelope) &&
          peak.heightEnvelope <= regionBounds.maxHeightZ &&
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
  const { nodes, landmarks } = delivery.snapshot;
  const nodeCount = nodes.length;
  for (let i = 0; i < nodeCount; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const node = nodes[i]!;
    if (node.attributes !== EMPTY_ATTRS) {
      yield* validateAttributeSteps(node.attributes, false, budget);
    }
  }
  for (let i = 0; i < landmarks.length; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const mark = landmarks[i]!;
    checkId(mark.kind, 'landmark.kind');
    if (mark.attributes !== EMPTY_ATTRS) {
      yield* validateAttributeSteps(mark.attributes, false, budget);
    }
  }
  return targets!;
}
