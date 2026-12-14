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
  type SummaryHierarchy,
  type SummaryPeak,
  type SummaryRegion,
} from '../layout/summary.js';
import { cellStats, createGrid, support } from '../layout/summary-grid.js';
import type { SlotGroup } from '../layout/weighted-order.js';
import { compareEncodedId, decodeContainerPorts, type GraphColumns } from '../worker/input.js';
import { coverageChecksum } from './checksum.js';

export interface OverviewDelivery {
  readonly phase: 'overview';
  readonly root: SummaryRegion;
  readonly overviewIndex: OverviewIndex;
  readonly peak: PackedNode | PackedLandmark | null;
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
  readonly model: SummaryHierarchy;
}

export type GraphDelivery = OverviewDelivery | CompleteDelivery;

/** Worker-produced delivery prior to main-thread source attachment (omits input strings & edges). */
export interface ColumnarOverview extends Omit<OverviewDelivery, 'peak'> {
  readonly peak: null;
}

export interface ColumnarComplete extends CompleteDelivery {
  readonly fragmentOwners: Uint32Array<ArrayBuffer>;
}

export type ColumnarDelivery = ColumnarOverview | ColumnarComplete;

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
  const grid = createGrid<SlotGroup>(fragment);
  let peak: SummaryPeak | null = null;
  let occupiedArea = 0;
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
  const checksum = coverageChecksum(members, spanU, spanV, extent);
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
    overviewIndex: yield* buildOverviewIndexSteps([root], 0),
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
    overviewIndex: yield* buildOverviewIndexSteps(model.regions, 0),
    fragmentOwners: plan.fragmentOwners,
  };
  yield complete;
}
