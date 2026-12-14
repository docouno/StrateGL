import { check } from '../guards.js';
import type { Box } from '../layout/graph.js';
import { planLayoutFromColumns, type LayoutPlanCore } from '../layout/layout-graph.js';
import type { LayoutOptions, Port } from '../layout/model.js';
import { buildOverviewIndexSteps, type OverviewIndex } from '../layout/overview-index.js';
import { packGraphColumns } from '../layout/pack.js';
import { SLOT_PITCH } from '../layout/shelves.js';
import type {
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import { buildSpatialIndexFromPacked, type SpatialIndex } from '../layout/spatial-index.js';
import {
  prepareGraphSummaries,
  type SummaryCell,
  type SummaryPeak,
  type SummaryRegion,
  type SummaryTree,
} from '../layout/summary.js';
import { cutFarRuns } from '../layout/summary-far.js';
import { cellStats, createGrid, gridFor, RUN_STRIDE, support } from '../layout/summary-grid.js';
import type { SlotGroup } from '../layout/weighted-order.js';
import { compareEncodedId, decodeContainerPorts, type GraphColumns } from '../worker/input.js';
import { coverageChecksum } from './checksum.js';

export interface OverviewDelivery {
  readonly phase: 'overview';
  readonly root: SummaryRegion;
  readonly overviewIndex: OverviewIndex;
  readonly peak: PackedNode | PackedLandmark | null;
}

/** Internal transport envelope carrying overview coverage proof prior to stripping. */
export interface VerifiedOverviewDelivery extends OverviewDelivery {
  /** Ranks grouped by center cell, independent of slot order. */
  readonly members: Uint32Array<ArrayBuffer>;
  /** Detects accidental changes to planned coverage and cell membership. */
  readonly coverageChecksum: number;
}

export interface CompleteDelivery {
  readonly phase: 'complete';
  readonly snapshot: SceneSnapshot;
  readonly index: SpatialIndex;
  readonly overviewIndex: OverviewIndex;
  readonly model: SummaryTree;
}

export type GraphDelivery = OverviewDelivery | CompleteDelivery;
export type VerifiedGraphDelivery = VerifiedOverviewDelivery | CompleteDelivery;

/** Worker-produced delivery prior to main-thread source attachment (omits input strings & edges). */
export interface ColumnarOverview extends Omit<VerifiedOverviewDelivery, 'peak'> {
  readonly peak: null;
}

export interface ColumnarComplete extends CompleteDelivery {
  readonly fragmentOwners: Uint32Array<ArrayBuffer>;
}

export type ColumnarDelivery = ColumnarOverview | ColumnarComplete;

interface OverviewFarBucket extends Box {
  occupiedArea: number;
  maxHeightZ: number;
  maxHeight: number;
  count: number;
  heightSum: number;
  intersections: number;
  intersectionSum: number;
  minU: number;
  minV: number;
  maxU: number;
  maxV: number;
  restCount: number;
  restHeightSum: number;
  restIntersections: number;
  restIntersectionSum: number;
  restMinU: number;
  restMinV: number;
  restMaxU: number;
  restMaxV: number;
  hasPeak: boolean;
  readonly members: number[];
}

function* prepareFarOverviewCells(
  columns: GraphColumns,
  plan: LayoutPlanCore,
  fragment: PackedFragment,
  step: number,
  extent: number,
  peakFragmentIndex: number,
): Generator<
  void,
  {
    cells: SummaryCell[];
    members: Uint32Array<ArrayBuffer>;
    peak: SummaryPeak | null;
    occupiedArea: number;
    heightSum: number;
    extent: number;
    checksumValue: number;
  }
> {
  const { heights, envelopes, peakRank, owners } = columns;
  const { u, v, spanU, spanV } = fragment;
  const count = heights.length;
  const cols = Math.ceil(spanU / step);
  const rows = Math.ceil(spanV / step);
  const buckets = new Array<OverviewFarBucket | undefined>(cols * rows);
  const rootOwnerIndex = plan.fragmentOwners[0]!;
  let peak: SummaryPeak | null = null;
  let occupiedArea = 0;

  function bucketAt(x: number, y: number): OverviewFarBucket {
    const key = y * cols + x;
    let bucket = buckets[key];
    if (!bucket) {
      bucket = {
        u: u + x * step,
        v: v + y * step,
        spanU: Math.min(step, spanU - x * step),
        spanV: Math.min(step, spanV - y * step),
        occupiedArea: 0,
        maxHeightZ: 0,
        maxHeight: 0,
        count: 0,
        heightSum: 0,
        intersections: 0,
        intersectionSum: 0,
        minU: Infinity,
        minV: Infinity,
        maxU: -Infinity,
        maxV: -Infinity,
        restCount: 0,
        restHeightSum: 0,
        restIntersections: 0,
        restIntersectionSum: 0,
        restMinU: Infinity,
        restMinV: Infinity,
        restMaxU: -Infinity,
        restMaxV: -Infinity,
        hasPeak: false,
        members: [],
      };
      buckets[key] = bucket;
    }
    return bucket;
  }

  for (let gi = 0; gi < plan.groups.length; gi++) {
    if (gi && !(gi & 1023)) {
      yield;
    }
    const group = plan.groups[gi]!;
    const slotCount = group.slots.length >>> 1;
    const firstRank = group.members[0]!;
    if (owners[firstRank] === rootOwnerIndex) {
      extent = Math.max(extent, SLOT_PITCH);
    }
    if (group.spanU === 1 && group.spanV === 1 && slotCount > 1) {
      // Every multi-slot 1x1 group sits strictly inside one far cell and excludes peakRank.
      const s0u = group.slots[0]!;
      const s0v = group.slots[1]!;
      const b = bucketAt(Math.floor((s0u - u) / step), Math.floor((s0v - v) / step));
      const bEndU = b.u + b.spanU;
      const bEndV = b.v + b.spanV;
      let gMinU = s0u;
      let gMinV = s0v;
      let gMaxU = s0u + 1;
      let gMaxV = s0v + 1;
      for (let i = 1; i < slotCount; i++) {
        const su = group.slots[2 * i]!;
        const sv = group.slots[2 * i + 1]!;
        check(
          su >= b.u && su < bEndU && sv >= b.v && sv < bEndV,
          'Unresolved slots cross an overview cell',
        );
        if (su < gMinU) {
          gMinU = su;
        }
        if (sv < gMinV) {
          gMinV = sv;
        }
        if (su + 1 > gMaxU) {
          gMaxU = su + 1;
        }
        if (sv + 1 > gMaxV) {
          gMaxV = sv + 1;
        }
      }
      let hSum = 0;
      let maxH = b.maxHeight;
      let maxZ = b.maxHeightZ;
      for (let m = 0; m < slotCount; m++) {
        const rank = group.members[m]!;
        check(rank !== peakRank, 'Unresolved graph peak');
        const h = heights[rank]!;
        const env = Math.fround(envelopes[rank]!);
        hSum += h;
        if (h > maxH) {
          maxH = h;
        }
        if (env > maxZ) {
          maxZ = env;
        }
        b.members.push(rank);
      }
      b.occupiedArea += slotCount;
      occupiedArea += slotCount;
      b.maxHeight = maxH;
      b.maxHeightZ = maxZ;
      b.count += slotCount;
      b.heightSum += hSum;
      b.intersections += slotCount;
      b.intersectionSum += hSum;
      b.restCount += slotCount;
      b.restHeightSum += hSum;
      b.restIntersections += slotCount;
      b.restIntersectionSum += hSum;
      if (gMinU < b.minU) {
        b.minU = gMinU;
      }
      if (gMinV < b.minV) {
        b.minV = gMinV;
      }
      if (gMaxU > b.maxU) {
        b.maxU = gMaxU;
      }
      if (gMaxV > b.maxV) {
        b.maxV = gMaxV;
      }
      if (gMinU < b.restMinU) {
        b.restMinU = gMinU;
      }
      if (gMinV < b.restMinV) {
        b.restMinV = gMinV;
      }
      if (gMaxU > b.restMaxU) {
        b.restMaxU = gMaxU;
      }
      if (gMaxV > b.restMaxV) {
        b.restMaxV = gMaxV;
      }
      continue;
    }

    // Singleton group (site, single unit, or resolved peak).
    check(slotCount === 1, 'Expected singleton overview group');
    const su = group.slots[0]!;
    const sv = group.slots[1]!;
    const w = group.spanU;
    const h = group.spanV;
    const endU = su + w;
    const endV = sv + h;
    const rank = firstRank;
    const height = heights[rank]!;
    const env = Math.fround(envelopes[rank]!);
    const isPeak = rank === peakRank;
    occupiedArea += w * h;
    if (isPeak) {
      const owner = plan.fragments[peakFragmentIndex]!;
      peak = {
        id: '',
        address: null,
        containerId: owner.logicalContainerId,
        fragmentIndex: peakFragmentIndex,
        fragmentId: owner.fragmentId,
        rank: peakRank,
        u: su,
        v: sv,
        spanU: w,
        spanV: h,
        heightEnvelope: env,
        height,
      };
    }
    for (let y = Math.floor((sv - v) / step); y * step < endV - v; y++) {
      for (let x = Math.floor((su - u) / step); x * step < endU - u; x++) {
        const b = bucketAt(x, y);
        const ow = Math.min(endU, b.u + b.spanU) - Math.max(su, b.u);
        const oh = Math.min(endV, b.v + b.spanV) - Math.max(sv, b.v);
        b.occupiedArea += ow * oh;
        if (env > b.maxHeightZ) {
          b.maxHeightZ = env;
        }
        // Subtract the bucket origin before adding a half-span to retain sub-unit precision at |origin| >= 2^52.
        const rx = su - b.u + w / 2;
        const ry = sv - b.v + h / 2;
        const center = rx >= 0 && rx < b.spanU && ry >= 0 && ry < b.spanV;
        if (center) {
          b.count++;
          b.heightSum += height;
          if (height > b.maxHeight) {
            b.maxHeight = height;
          }
          b.members.push(rank);
        }
        b.intersections++;
        b.intersectionSum += height;
        if (su < b.minU) {
          b.minU = su;
        }
        if (sv < b.minV) {
          b.minV = sv;
        }
        if (endU > b.maxU) {
          b.maxU = endU;
        }
        if (endV > b.maxV) {
          b.maxV = endV;
        }
        if (isPeak) {
          b.hasPeak = true;
        } else {
          if (center) {
            b.restCount++;
            b.restHeightSum += height;
          }
          b.restIntersections++;
          b.restIntersectionSum += height;
          if (su < b.restMinU) {
            b.restMinU = su;
          }
          if (sv < b.restMinV) {
            b.restMinV = sv;
          }
          if (endU > b.restMaxU) {
            b.restMaxU = endU;
          }
          if (endV > b.restMaxV) {
            b.restMaxV = endV;
          }
        }
      }
    }
  }

  const members = new Uint32Array(count);
  const checksum = coverageChecksum(members, fragment, extent, peak);
  const cells: SummaryCell[] = [];
  let at = 0;
  let heightSum = 0;
  let work = 0;
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    if (!b) {
      continue;
    }
    if (work >= 8192) {
      work = 0;
      yield;
    }
    work += 1 + b.count;
    const cellStart = at;
    for (let m = 0; m < b.members.length; m++) {
      members[at++] = b.members[m]!;
    }
    const residualCount = b.hasPeak ? b.restCount : b.count;
    const residualHeightSum = b.hasPeak ? b.restHeightSum : b.heightSum;
    const residualIntersections = b.hasPeak ? b.restIntersections : b.intersections;
    const residualIntersectionSum = b.hasPeak ? b.restIntersectionSum : b.intersectionSum;
    const residualBox = b.hasPeak
      ? { minU: b.restMinU, minV: b.restMinV, maxU: b.restMaxU, maxV: b.restMaxV }
      : { minU: b.minU, minV: b.minV, maxU: b.maxU, maxV: b.maxV };
    const runs = cutFarRuns(fragment, b, residualBox, b.hasPeak ? peak : null);
    for (let r = 0; r < runs.length; r += RUN_STRIDE) {
      checksum.slot(runs[r]!, runs[r + 1]!, runs[r + 2]!, runs[r + 3]!);
    }
    checksum.cell(cellStart, b.count, residualIntersections);
    const votes = residualCount || residualIntersections;
    const sum = residualCount ? residualHeightSum : residualIntersectionSum;
    cells.push({
      far: true,
      u: b.u - u,
      v: b.v - v,
      spanU: b.spanU,
      spanV: b.spanV,
      bounds: {
        minU: b.u,
        minV: b.v,
        minZ: 0,
        maxU: b.u + b.spanU,
        maxV: b.v + b.spanV,
        maxHeightZ: b.maxHeightZ,
      },
      occupiedArea: b.occupiedArea,
      density: b.occupiedArea / (b.spanU * b.spanV),
      count: b.count,
      heightSum: b.heightSum,
      meanHeight: b.count ? b.heightSum / b.count : 0,
      maxHeight: b.maxHeight,
      runs,
      blockCount: residualIntersections,
      blockHeight: votes ? sum / votes : 0,
      peakOffset: -1,
    });
    heightSum += b.heightSum;
  }
  check(at === count && !!peak === !!count, 'Incomplete graph overview');
  return {
    cells,
    members,
    peak,
    occupiedArea,
    heightSum,
    extent,
    checksumValue: checksum.value(),
  };
}

function* prepareOverviewFromColumns(
  columns: GraphColumns,
  plan: LayoutPlanCore,
  containerPorts: readonly (readonly Port[] | undefined)[] | undefined,
): Generator<void, ColumnarOverview> {
  const { heights, envelopes, peakRank, maximum, owners, containers } = columns;
  const count = heights.length;
  const primary = plan.fragments[0]!;
  const { u, v, spanU, spanV, logicalContainerId: id } = primary;
  const bounds = {
    minU: u,
    minV: v,
    minZ: 0,
    maxU: u + spanU,
    maxV: v + spanV,
    maxHeightZ: maximum,
  };
  const rootPorts = containerPorts?.[plan.fragmentOwners[0]!] ?? primary.ports ?? [];
  const fragment: PackedFragment = { ...primary, ports: rootPorts, bounds };
  let extent = 0;
  const peakOwnerId = peakRank < 0 ? undefined : containers[owners[peakRank]!]!;
  let peakFragmentIndex = 0;
  for (let i = 1; i < plan.fragments.length; i++) {
    if (!(i % 2048)) {
      yield;
    }
    const child = plan.fragments[i]!;
    if (child.spatialHostId === id) {
      extent = Math.max(extent, child.spanU, child.spanV);
    }
    if (child.logicalContainerId === peakOwnerId) {
      peakFragmentIndex = i;
    }
  }

  const rootGrid = gridFor(fragment, bounds, count, false);
  if (rootGrid.far && count > 0) {
    const far = yield* prepareFarOverviewCells(
      columns,
      plan,
      fragment,
      rootGrid.step,
      extent,
      peakFragmentIndex,
    );
    const root: SummaryRegion = {
      id,
      kind: 'primary',
      fragmentIndex: 0,
      fragment,
      bounds,
      level: 0,
      tileU: 0,
      tileV: 0,
      extent: far.extent,
      parent: -1,
      end: 1,
      children: [],
      rows: [],
      count,
      occupiedArea: far.occupiedArea,
      density: far.occupiedArea / (spanU * spanV),
      peak: far.peak,
      heightSum: far.heightSum,
      meanHeight: count ? far.heightSum / count : 0,
      cells: far.cells,
    };
    return {
      phase: 'overview',
      root,
      peak: null,
      members: far.members,
      coverageChecksum: far.checksumValue,
      overviewIndex: yield* buildOverviewIndexSteps([root]),
    };
  }

  const grid = createGrid<SlotGroup>(fragment);
  let peak: SummaryPeak | null = null;
  let occupiedArea = 0;
  const slotBox: Box = { u: 0, v: 0, spanU: 1, spanV: 1 };
  const rootOwnerIndex = plan.fragmentOwners[0]!;
  for (let gi = 0; gi < plan.groups.length; gi++) {
    if (gi && !(gi & 1023)) {
      yield;
    }
    const group = plan.groups[gi]!;
    const slotCount = group.slots.length >>> 1;
    slotBox.u = group.slots[0]!;
    slotBox.v = group.slots[1]!;
    slotBox.spanU = group.spanU;
    slotBox.spanV = group.spanV;
    const cell = grid.center(slotBox);
    cell.group.push(group);
    if (group.spanU === 1 && group.spanV === 1) {
      // 1x1 integer unit slots stay inside a single 8x8 cell; no createCellWalk clipping needed.
      cell.occupiedArea += slotCount;
      occupiedArea += slotCount;
      if (slotCount > 1) {
        const cellMinU = u + cell.u;
        const cellMaxU = cellMinU + cell.spanU;
        const cellMinV = v + cell.v;
        const cellMaxV = cellMinV + cell.spanV;
        for (let i = 1; i < slotCount; i++) {
          const su = group.slots[2 * i]!;
          const sv = group.slots[2 * i + 1]!;
          check(
            su >= cellMinU && su < cellMaxU && sv >= cellMinV && sv < cellMaxV,
            'Unresolved slots cross an overview cell',
          );
        }
      }
    } else {
      const slotArea = group.spanU * group.spanV;
      for (let i = 0; i < slotCount; i++) {
        slotBox.u = group.slots[2 * i]!;
        slotBox.v = group.slots[2 * i + 1]!;
        while (!grid.cover(slotBox)) {
          yield;
        }
        if (i) {
          check(grid.center(slotBox) === cell, 'Unresolved slots cross an overview cell');
        }
        occupiedArea += slotArea;
      }
    }
    const firstRank = group.members[0]!;
    if (owners[firstRank] === rootOwnerIndex) {
      extent = Math.max(extent, SLOT_PITCH);
    }
    if (firstRank === peakRank) {
      check(group.members.length === 1, 'Unresolved graph peak');
      const owner = plan.fragments[peakFragmentIndex]!;
      peak = {
        id: '',
        address: null,
        containerId: owner.logicalContainerId,
        fragmentIndex: peakFragmentIndex,
        fragmentId: owner.fragmentId,
        rank: peakRank,
        u: group.slots[0]!,
        v: group.slots[1]!,
        spanU: group.spanU,
        spanV: group.spanV,
        heightEnvelope: Math.fround(envelopes[peakRank]!),
        height: heights[peakRank]!,
      };
    }
  }

  const cells: SummaryCell[] = [];
  const members = new Uint32Array(count);
  const checksum = coverageChecksum(members, fragment, extent, peak);
  const slotPool: Box[] = Array.from({ length: 16 }, () => ({ u: 0, v: 0, spanU: 1, spanV: 1 }));
  const slots: Box[] = [];
  const heightsInCell: number[] = [];
  const orderedDrafts = yield* grid.ordered();
  const state = { at: 0, heightSum: 0 };

  function finalizeCellsBatch(start: number, end: number): void {
    let at = state.at;
    let heightSum = state.heightSum;
    for (let d = start; d < end; d++) {
      const draft = orderedDrafts[d]!;
      slots.length = 0;
      heightsInCell.length = 0;
      let cellMax = 0;
      const draftGroups = draft.group;
      for (let g = 0; g < draftGroups.length; g++) {
        const group = draftGroups[g]!;
        const slotCount = group.slots.length >>> 1;
        for (let s = 0; s < slotCount; s++) {
          const idx = slots.length;
          let box = slotPool[idx];
          if (!box) {
            box = { u: 0, v: 0, spanU: 1, spanV: 1 };
            slotPool[idx] = box;
          }
          box.u = group.slots[2 * s]!;
          box.v = group.slots[2 * s + 1]!;
          box.spanU = group.spanU;
          box.spanV = group.spanV;
          slots.push(box);
        }
        const groupMembers = group.members;
        for (let m = 0; m < groupMembers.length; m++) {
          const rank = groupMembers[m]!;
          members[at++] = rank;
          heightsInCell.push(heights[rank]!);
          const envF32 = Math.fround(envelopes[rank]!);
          if (envF32 > cellMax) {
            cellMax = envF32;
          }
        }
      }
      if (draftGroups.length > 1) {
        slots.sort((a, b) => a.v - b.v || a.u - b.u);
      }
      let offset = -1;
      if (peak !== null) {
        for (let s = 0; s < slots.length; s++) {
          const slot = slots[s]!;
          if (slot.u === peak.u && slot.v === peak.v) {
            offset = s;
            break;
          }
        }
      }
      for (let s = 0; s < slots.length; s++) {
        const slot = slots[s]!;
        checksum.slot(slot.u - u, slot.v - v, slot.spanU, slot.spanV);
      }
      checksum.cell(at - slots.length, slots.length, offset);
      const cell = cellStats(support(fragment, draft, slots, cellMax), heightsInCell, offset);
      cells.push(cell);
      heightSum += cell.heightSum;
    }
    state.at = at;
    state.heightSum = heightSum;
  }

  for (let start = 0; start < orderedDrafts.length; start += 512) {
    if (start > 0) {
      yield;
    }
    finalizeCellsBatch(start, Math.min(orderedDrafts.length, start + 512));
  }
  const { at, heightSum } = state;
  check(at === count && !!peak === !!count, 'Incomplete graph overview');
  const root: SummaryRegion = {
    id,
    kind: 'primary',
    fragmentIndex: 0,
    fragment,
    bounds,
    level: 0,
    tileU: 0,
    tileV: 0,
    extent,
    parent: -1,
    end: 1,
    children: [],
    rows: [],
    count,
    occupiedArea,
    density: occupiedArea / (spanU * spanV),
    peak,
    heightSum,
    meanHeight: count ? heightSum / count : 0,
    cells,
  };
  return {
    phase: 'overview',
    root,
    peak: null,
    members,
    coverageChecksum: checksum.value(),
    overviewIndex: yield* buildOverviewIndexSteps([root]),
  };
}

/**
 * Pure numeric progressive graph producer shared by the Worker and main-thread fallback.
 * Imports zero WorldPack or GPU modules so the worker bundle stays minimal.
 */
export function* produceGraphFromColumns(
  columns: GraphColumns,
  layout: LayoutOptions,
): Generator<void | ColumnarDelivery, void> {
  const containerPorts = decodeContainerPorts(columns);
  const plan = yield* planLayoutFromColumns(
    {
      containers: columns.containers,
      parents: columns.parents,
      owners: columns.owners,
      spanU: columns.spanU,
      spanV: columns.spanV,
      edges: columns.edges,
      ...(containerPorts ? { containerPorts } : {}),
    },
    layout,
    columns.peakRank,
  );
  const overview = yield* prepareOverviewFromColumns(columns, plan, containerPorts);
  yield overview;

  const packed = yield* packGraphColumns(plan, {
    nodeCount: columns.nodeCount,
    landmarkCount: columns.landmarkCount,
    spanU: columns.spanU,
    spanV: columns.spanV,
    envelopes: columns.envelopes,
    ...(containerPorts ? { containerPorts } : {}),
  });
  const index = yield* buildSpatialIndexFromPacked(
    packed.snapshot,
    columns.nodeCount,
    columns.landmarkCount,
  );
  const { idUnits, idOffsets } = columns;
  const model = yield* prepareGraphSummaries(packed, {
    nodeCount: columns.nodeCount,
    landmarkCount: columns.landmarkCount,
    spanU: columns.spanU,
    spanV: columns.spanV,
    envelopes: columns.envelopes,
    heights: columns.heights,
    compareRankId: (a, b) => compareEncodedId(idUnits, idOffsets, a, b),
    ...(columns.raisedPorts ? { raisedPorts: columns.raisedPorts } : {}),
  });
  const complete: ColumnarComplete = {
    phase: 'complete',
    snapshot: packed.snapshot,
    index,
    model,
    overviewIndex: yield* buildOverviewIndexSteps(model.regions),
    fragmentOwners: plan.fragmentOwners,
  };
  yield complete;
}
