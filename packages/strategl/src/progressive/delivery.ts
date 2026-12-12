import { check } from '../guards.js';
import type { Box, GraphInput } from '../layout/graph.js';
import { planLayout, finishLayout, type PlacementPlan } from '../layout/layout-graph.js';
import type { LayoutOptions } from '../layout/model.js';
import { buildOverviewIndexSteps, type OverviewIndex } from '../layout/overview-index.js';
import { packSceneSteps } from '../layout/pack.js';
import { SLOT_PITCH } from '../layout/shelves.js';
import type {
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import { buildSpatialIndexSteps, type SpatialIndex } from '../layout/spatial-index.js';
import {
  prepareSummaries,
  type SummaryCell,
  type SummaryHierarchy,
  type SummaryPeak,
  type SummaryRegion,
} from '../layout/summary.js';
import { cellStats, createGrid, support } from '../layout/summary-grid.js';
import { Prisms } from '../world/prisms.js';
import type { WorldPack } from '../world/types.js';
import { measureHeights, objectAt, type Heights } from './heights.js';
import { coverageChecksum } from './validate-grid.js';
import { copyPeak } from './wire.js';

export { validateDelivery } from './validate-delivery.js';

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

function* prepareOverview(
  input: GraphInput,
  plan: PlacementPlan,
  heights: Heights,
): Generator<void, OverviewDelivery> {
  const { values, peakRank, maximum } = heights;
  const count = values.length;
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
  const fragment: PackedFragment = { ...primary, ports: primary.ports ?? [], bounds };
  const grid = createGrid<PlacementPlan['groups'][number]>(fragment);
  let peak: SummaryPeak | null = null;
  let record: PackedNode | PackedLandmark | null = null;
  let occupiedArea = 0;
  let extent = 0;
  const peakOwner = peakRank < 0 ? undefined : objectAt(input, peakRank).containerId;
  let fragmentIndex = 0;
  for (let i = 1; i < plan.fragments.length; i++) {
    if (!(i % 2048)) {
      yield;
    }
    const child = plan.fragments[i]!;
    if (child.spatialHostId === id) {
      extent = Math.max(extent, child.spanU, child.spanV);
    }
    if (child.logicalContainerId === peakOwner) {
      fragmentIndex = i;
    }
  }
  for (const group of plan.groups) {
    const first = group.slots[0]!;
    const cell = grid.center(first);
    cell.group.push(group);
    for (let i = 0; i < group.slots.length; i++) {
      const slot = group.slots[i]!;
      while (!grid.cover(slot)) {
        yield;
      }
      if (i) {
        check(grid.center(slot) === cell, 'Unresolved slots cross an overview cell');
      }
      occupiedArea += slot.spanU * slot.spanV;
    }
    const row = objectAt(input, group.members[0]!);
    if (row.containerId === id) {
      extent = Math.max(extent, SLOT_PITCH);
    }
    if (group.members[0] === peakRank) {
      check(group.members.length === 1, 'Unresolved graph peak');
      const owner = plan.fragments[fragmentIndex]!;
      const landmark = input.landmarks[peakRank - input.nodes.length];
      const copy = yield* copyPeak(row);
      record = landmark ? { ...copy, kind: landmark.kind } : copy;
      peak = {
        id: row.id,
        address: null,
        containerId: row.containerId,
        fragmentIndex,
        fragmentId: owner.fragmentId,
        rank: peakRank,
        ...(landmark ? { landmarkKind: landmark.kind } : {}),
        u: first.u,
        v: first.v,
        spanU: first.spanU,
        spanV: first.spanV,
        heightEnvelope: Math.fround(row.heightEnvelope ?? 1),
        height: values[peakRank]!,
      };
    }
  }

  const cells: SummaryCell[] = [];
  const members = new Uint32Array(count);
  const checksum = coverageChecksum(members, spanU, spanV, extent);
  let at = 0;
  let heightSum = 0;
  // The slot and member lists have no pairwise correspondence. Only the
  // promoted object has to be identified among the ordered support runs.
  const slots: Box[] = [];
  const heightsInCell: number[] = [];
  for (const draft of yield* grid.ordered()) {
    if (cells.length && !(cells.length % 256)) {
      yield;
    }
    slots.length = 0;
    heightsInCell.length = 0;
    let maximum = 0;
    for (const group of draft.group) {
      for (const slot of group.slots) {
        slots.push(slot);
      }
      for (const rank of group.members) {
        members[at++] = rank;
        heightsInCell.push(values[rank]!);
        maximum = Math.max(maximum, Math.fround(objectAt(input, rank).heightEnvelope ?? 1));
      }
    }
    slots.sort((a, b) => a.v - b.v || a.u - b.u);
    const offset = peak ? slots.findIndex((slot) => slot.u === peak.u && slot.v === peak.v) : -1;
    for (const slot of slots) {
      checksum.slot(slot.u - u, slot.v - v, slot.spanU, slot.spanV);
    }
    checksum.cell(at - slots.length, slots.length, offset);
    const cell = cellStats(support(fragment, draft, slots, maximum), heightsInCell, offset);
    cells.push(cell);
    heightSum += cell.heightSum;
  }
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
    peak: record,
    members,
    coverageChecksum: checksum.value(),
    overviewIndex: yield* buildOverviewIndexSteps([root], 0),
  };
}

/** No continuation state is reachable through a transferred buffer. */
export function* produceGraph(
  input: GraphInput,
  layout: LayoutOptions,
  pack: WorldPack = Prisms,
): Generator<void | GraphDelivery, void> {
  const heights = yield* measureHeights(input, pack);
  const plan = yield* planLayout(input, layout, heights.peakRank);
  const overview = yield* prepareOverview(input, plan, heights);
  yield overview;
  const { scene } = yield* finishLayout(plan);
  const snapshot = yield* packSceneSteps(scene);
  const index = yield* buildSpatialIndexSteps(snapshot);
  const { regions, root, regionByFragment, regionByRank } = yield* prepareSummaries(
    snapshot,
    ({ chunk, kind, row }) => {
      const rank =
        snapshot.chunks[chunk]![kind].entityIndex[row]! +
        (kind === 'nodes' ? 0 : snapshot.nodes.length);
      return heights.values[rank]!;
    },
  );
  const complete: CompleteDelivery = {
    phase: 'complete',
    snapshot,
    index,
    model: { regions, root, regionByFragment, regionByRank },
    overviewIndex: yield* buildOverviewIndexSteps(regions, snapshot.geometryRevision),
  };
  yield complete;
}
