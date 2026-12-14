import { decodeEdges, type GraphEdges } from './edges.js';
import {
  prepareGraph,
  prepareGraphFromColumns,
  readGraph,
  type Box,
  type ColumnarGraphShape,
  type GraphInput,
  type Group,
  type PreparedGraph,
} from './graph.js';
import { groundAxisRange } from './grid.js';
import type {
  Container,
  GraphLayout,
  Landmark,
  LayoutGraph,
  LayoutLeaf,
  LayoutOptions,
  Node,
  Placement,
  Point,
  PortalLink,
  SpatialFragment,
} from './model.js';
import { measure, safeInteger, SLOT_PITCH } from './shelves.js';
import { drain } from './steps.js';
import { FAR_GRID_SIDE, NEAR_GRID_STEP } from './summary-grid.js';
import { MAX_ROWS } from './summary-partition.js';
import { checkPort, ReadBudget, uint32 } from './validation.js';
import {
  assignSlots,
  createAssignScratch,
  localLinks,
  weightedOrder,
  type Adjacency,
  type AssignScratch,
  type SlotGroup,
} from './weighted-order.js';

/** Validate and normalize layout options with canonical defaults. */
export function captureLayout(options: LayoutOptions = {}): LayoutOptions & { origin: Point } {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid layout options');
  }
  const { origin, gap, padding, minFreeSlots = 1, reserveRatio = 0.1 } = options;
  if (origin === null) {
    throw new Error('Invalid origin');
  }
  const u = origin === undefined ? 0 : origin.u;
  const v = origin === undefined ? 0 : origin.v;
  safeInteger(u, 'origin.u');
  safeInteger(v, 'origin.v');
  if (gap !== undefined) {
    safeInteger(gap, 'gap', 1);
  }
  if (padding !== undefined) {
    safeInteger(padding, 'padding', 1);
  }
  safeInteger(minFreeSlots, 'minFreeSlots', 0);
  if (!Number.isFinite(reserveRatio) || reserveRatio < 0) {
    throw new Error('Invalid reserveRatio');
  }
  return {
    origin: { u, v },
    minFreeSlots,
    reserveRatio,
    ...(gap === undefined ? {} : { gap }),
    ...(padding === undefined ? {} : { padding }),
  };
}

export interface LayoutPlanCore {
  readonly origin: Point;
  readonly containers: Container[];
  readonly fragments: SpatialFragment[];
  /** Source container index for each fragment in preorder. */
  readonly fragmentOwners: Uint32Array<ArrayBuffer>;
  readonly leaves: LayoutLeaf[];
  readonly portalLinks: PortalLink[];
  readonly groups: SlotGroup[];
  readonly links: Adjacency;
}

export interface PlacementPlan extends LayoutPlanCore {
  readonly graph: GraphInput;
}

const UNIT_BATCH = 8192;

function rootOverviewStep(root: Box, totalEntities: number): number {
  const columns = Math.ceil(root.spanU / NEAR_GRID_STEP);
  const rows = Math.ceil(root.spanV / NEAR_GRID_STEP);
  if (totalEntities <= MAX_ROWS && columns <= FAR_GRID_SIDE && rows <= FAR_GRID_SIDE) {
    return NEAR_GRID_STEP;
  }
  return Math.max(NEAR_GRID_STEP, Math.ceil(Math.max(root.spanU, root.spanV) / FAR_GRID_SIDE));
}

function subCellAxis(delta: number, farStep: number, subCols: number): number {
  const far = Math.floor(delta / farStep);
  return far * subCols + Math.floor((delta - far * farStep) / NEAR_GRID_STEP);
}

function bucketUnitsDense(
  start: number,
  end: number,
  total: number,
  columns: number,
  gridU: number,
  gridV: number,
  rootU: number,
  rootV: number,
  farStep: number,
  subCols: number,
  minCX: number,
  minCY: number,
  leafCols: number,
  indexTable: Int32Array,
  buckets: number[][],
): void {
  for (let i = start; i < end; i++) {
    const row = Math.floor(i / columns);
    const column = i - row * columns;
    const inset = row & 1 ? Math.max(0, (row + 1) * columns - total) : 0;
    const u = gridU + SLOT_PITCH * (column + inset);
    const v = gridV + SLOT_PITCH * row;
    const cx = subCellAxis(u - rootU, farStep, subCols) - minCX;
    const cy = subCellAxis(v - rootV, farStep, subCols) - minCY;
    const key = cy * leafCols + cx;
    let idx = indexTable[key]!;
    if (idx === 0) {
      idx = buckets.push([]);
      indexTable[key] = idx;
    }
    buckets[idx - 1]!.push(u, v);
  }
}

/**
 * Enumerate occupied slots only. A cell can straddle leaves, so partition
 * each leaf separately, anchored at the published root rather than the leaf.
 * Sub-bucketing within each root overview cell keeps every SlotGroup inside
 * a single overview cell (near or far) while bounding assignSlots group size.
 */
function* groupUnits(
  fragmentId: string,
  fragmentIndex: number,
  grid: NonNullable<LayoutLeaf['grid']>,
  units: number[],
  root: Box,
  farStep: number,
  peakRank: number,
  links: Adjacency,
  groups: SlotGroup[],
  scratch: AssignScratch,
  budget: ReadBudget,
): Generator<void> {
  const { columns, u: gridU, v: gridV } = grid;
  const total = units.length;
  if (total === 1) {
    groups.push({
      fragmentId,
      fragmentIndex,
      members: [units[0]!],
      slots: Float64Array.of(gridU, gridV),
      spanU: 1,
      spanV: 1,
    });
    return;
  }
  const rootU = root.u;
  const rootV = root.v;
  const subCols = Math.ceil(farStep / NEAR_GRID_STEP);
  const minCX = subCellAxis(gridU - rootU, farStep, subCols);
  const maxCX = subCellAxis(gridU + SLOT_PITCH * (columns - 1) - rootU, farStep, subCols);
  const lastRow = Math.floor((total - 1) / columns);
  const minCY = subCellAxis(gridV - rootV, farStep, subCols);
  const maxCY = subCellAxis(gridV + SLOT_PITCH * lastRow - rootV, farStep, subCols);
  const leafCols = maxCX - minCX + 1;
  const leafRows = maxCY - minCY + 1;
  let cellList: Iterable<number[]>;
  if (leafCols * leafRows <= 262_144) {
    const indexTable = new Int32Array(leafCols * leafRows);
    const buckets: number[][] = [];
    for (let start = 0; start < total; start += UNIT_BATCH) {
      if (start > 0) {
        yield;
      }
      bucketUnitsDense(
        start,
        Math.min(total, start + UNIT_BATCH),
        total,
        columns,
        gridU,
        gridV,
        rootU,
        rootV,
        farStep,
        subCols,
        minCX,
        minCY,
        leafCols,
        indexTable,
        buckets,
      );
    }
    cellList = buckets;
  } else {
    const stride = subCellAxis(root.spanU, farStep, subCols) + 1;
    const cells = new Map<number, number[]>();
    for (let i = 0; i < total; i++) {
      if (budget.spent()) {
        yield;
      }
      const row = Math.floor(i / columns);
      const column = i - row * columns;
      const inset = row & 1 ? Math.max(0, (row + 1) * columns - total) : 0;
      const u = gridU + SLOT_PITCH * (column + inset);
      const v = gridV + SLOT_PITCH * row;
      const key =
        subCellAxis(v - rootV, farStep, subCols) * stride +
        subCellAxis(u - rootU, farStep, subCols);
      let coords = cells.get(key);
      if (!coords) {
        coords = [];
        cells.set(key, coords);
      }
      coords.push(u, v);
    }
    cellList = cells.values();
  }
  const packed = new Float64Array(total * 2);
  let first = 0;
  for (const coords of cellList) {
    if (budget.spent()) {
      yield;
    }
    const count = coords.length >>> 1;
    const coordStart = first * 2;
    for (let i = 0; i < coords.length; i++) {
      packed[coordStart + i] = coords[i]!;
    }
    const slots = packed.subarray(coordStart, coordStart + coords.length);
    const members = units.slice(first, first + count);
    first += count;
    const group: SlotGroup = { fragmentId, fragmentIndex, members, slots, spanU: 1, spanV: 1 };
    if (count > 1 && members.includes(peakRank)) {
      // Only scheduling depends on which object wins promotion.
      const assigned = yield* assignSlots(group, links, scratch);
      for (let i = 0; i < assigned.length; i++) {
        groups.push({
          fragmentId,
          fragmentIndex,
          members: [assigned[i]!],
          slots: packed.subarray(coordStart + 2 * i, coordStart + 2 * i + 2),
          spanU: 1,
          spanV: 1,
        });
      }
    } else {
      groups.push(group);
    }
  }
}

export function primaryOf(group: Group): SpatialFragment {
  const { container, fragmentId, u, v, spanU, spanV } = group;
  const { id, parentId, ports } = container;
  return {
    fragmentId,
    logicalContainerId: id,
    spatialHostId: parentId ?? id,
    role: 'primary',
    u,
    v,
    spanU,
    spanV,
    ...(ports === undefined ? {} : { ports }),
  };
}

export function leafOf(group: Group): LayoutLeaf | null {
  const { container, children, leaf, fragmentId } = group;
  if (!leaf) {
    return null;
  }
  const { u, v, spanU, spanV, grid } = leaf;
  return {
    id: children.length ? 'b:' + container.id : fragmentId,
    logicalContainerId: container.id,
    u,
    v,
    spanU,
    spanV,
    grid: grid && { ...grid, u: u + grid.u, v: v + grid.v },
  };
}

/** A lane above the shelf and the parent's left inset are always free. */
export function portalLink(childId: string, parentId: string, u: number, v: number): PortalLink {
  const top = { u: 0.5, v: 0 };
  return {
    childId,
    parentId,
    points:
      u === 0 && v === 0
        ? [top]
        : [{ u: u + 0.5, v }, { u: u + 0.5, v: v - 0.5 }, { u: 0.5, v: v - 0.5 }, top],
  };
}

function* planPrepared(
  prepared: PreparedGraph,
  edges: Pick<GraphEdges, 'from' | 'to' | 'weights'>,
  layout: LayoutOptions & { origin: Point },
  peakRank: number,
  ownerIndices?: Uint32Array,
): Generator<void, LayoutPlanCore> {
  const { origin } = layout;
  const { order, owners, containers } = prepared;
  const links = yield* localLinks(owners, edges, ownerIndices, order.length === 1);
  yield* weightedOrder(order, links);
  const budget = new ReadBudget();
  for (let i = order.length - 1; i >= 0; i--) {
    if (i && i % 512 === 0) {
      yield;
    }
    yield* measure(order[i]!, prepared, layout, budget);
  }

  // Every offset is nonnegative and every rectangle lies inside this primary.
  // Checking its far corner and chunk range bounds the whole tree without expanding it.
  const root = order[0]!;
  root.u = origin.u;
  root.v = origin.v;
  const endU = safeInteger(root.u + root.spanU, 'world u edge');
  const endV = safeInteger(root.v + root.spanV, 'world v edge');
  const us = groundAxisRange(root.u, root.u, endU);
  const vs = groundAxisRange(root.v, root.v, endV);
  uint32((us.last + 1) * (vs.last + 1), 'ground chunk count');

  const farStep = rootOverviewStep(root, owners.length);
  const fragments: SpatialFragment[] = [];
  const fragmentOwners = new Uint32Array(order.length);
  const leaves: LayoutLeaf[] = [];
  const portalLinks: PortalLink[] = [];
  const groups: SlotGroup[] = [];
  const scratch = createAssignScratch();
  for (let fragmentIndex = 0; fragmentIndex < order.length; fragmentIndex++) {
    if (fragmentIndex && fragmentIndex % 512 === 0) {
      yield;
    }
    const group = order[fragmentIndex]!;
    const { container, containerIndex, children, leaf, fragmentId, u, v, spanU, spanV } = group;
    const { id, ports } = container;
    fragmentOwners[fragmentIndex] = containerIndex;
    for (const port of ports ?? []) {
      if (budget.spent()) {
        yield;
      }
      checkPort(port, spanU, spanV, id);
    }
    fragments.push(primaryOf(group));
    for (const child of children) {
      if (budget.spent()) {
        yield;
      }
      portalLinks.push(portalLink(child.fragmentId, fragmentId, child.u, child.v));
      child.u += u;
      child.v += v;
    }
    if (leaf) {
      const relU = leaf.u;
      const relV = leaf.v;
      const lu = u + relU;
      const lv = v + relV;
      leaf.u = lu;
      leaf.v = lv;
      const { sites, units } = leaf;
      const leafEntry = leafOf(group)!;
      leaves.push(leafEntry);
      if (children.length) {
        portalLinks.push(portalLink(leafEntry.id, fragmentId, relU, relV));
      }
      if (sites.length) {
        const siteCoords = new Float64Array(sites.length * 2);
        for (let s = 0; s < sites.length; s++) {
          if (budget.spent()) {
            yield;
          }
          const site = sites[s]!;
          site.u += lu;
          site.v += lv;
          siteCoords[2 * s] = site.u;
          siteCoords[2 * s + 1] = site.v;
          groups.push({
            fragmentId,
            fragmentIndex,
            members: [site.rank],
            slots: siteCoords.subarray(2 * s, 2 * s + 2),
            spanU: site.spanU,
            spanV: site.spanV,
          });
        }
      }
      if (leafEntry.grid && units.length) {
        yield* groupUnits(
          fragmentId,
          fragmentIndex,
          leafEntry.grid,
          units,
          root,
          farStep,
          peakRank,
          links,
          groups,
          scratch,
          budget,
        );
      }
    }
  }
  return { origin, containers, fragments, fragmentOwners, leaves, portalLinks, groups, links };
}

/** At this boundary only singleton groups identify the occupant of a slot. */
export function* planLayout(
  graph: GraphInput,
  options: LayoutOptions = {},
  peakRank = -1,
): Generator<void, PlacementPlan> {
  const layout = captureLayout(options);
  const prepared = yield* prepareGraph(graph);
  const core = yield* planPrepared(prepared, graph.edges, layout, peakRank);
  return { graph, ...core };
}

/** Columnar Stage 1 planning for the progressive layout pipeline. */
export function* planLayoutFromColumns(
  columns: ColumnarGraphShape & {
    readonly edges: Pick<GraphEdges, 'from' | 'to' | 'weights'>;
  },
  options: LayoutOptions = {},
  peakRank = -1,
): Generator<void, LayoutPlanCore> {
  const layout = captureLayout(options);
  const prepared = yield* prepareGraphFromColumns(columns);
  return yield* planPrepared(prepared, columns.edges, layout, peakRank, columns.owners);
}

/** Measure shelves and place all objects directly for precomputed pyramid builds. */
export function placeGraph(
  input: LayoutGraph,
  options: LayoutOptions = {},
): {
  readonly order: Group[];
  readonly containers: Container[];
  readonly nodes: readonly LayoutGraph['nodes'][number][];
  readonly landmarks: readonly LayoutGraph['landmarks'][number][];
  readonly origin: Point;
} {
  const graph = drain(readGraph(input));
  const layout = captureLayout(options);
  const prepared = drain(prepareGraph(graph));
  const core = drain(planPrepared(prepared, graph.edges, layout, -1));
  const { order } = prepared;
  for (const group of order) {
    group.items = [];
  }
  const n = graph.nodes.length;
  const scratch = createAssignScratch();
  for (const slotGroup of core.groups) {
    const assigned =
      slotGroup.members.length === 1
        ? slotGroup.members
        : drain(assignSlots(slotGroup, core.links, scratch));
    const owner = order[slotGroup.fragmentIndex]!;
    const items = owner.items!;
    for (let i = 0; i < assigned.length; i++) {
      const rank = assigned[i]!;
      const source = rank < n ? graph.nodes[rank]! : graph.landmarks[rank - n]!;
      items.push({
        rank,
        id: source.id,
        fragmentId: slotGroup.fragmentId,
        u: slotGroup.slots[2 * i]!,
        v: slotGroup.slots[2 * i + 1]!,
        spanU: slotGroup.spanU,
        spanV: slotGroup.spanV,
        heightEnvelope: source.heightEnvelope ?? 1,
      });
    }
  }
  return {
    order,
    containers: core.containers,
    nodes: graph.nodes,
    landmarks: graph.landmarks,
    origin: core.origin,
  };
}

export function* finishLayout(plan: PlacementPlan): Generator<void, GraphLayout> {
  const { graph, origin, containers, fragments, leaves, portalLinks, groups, links } = plan;
  const n = graph.nodes.length;
  const nodes = new Array<Node>(n);
  const landmarks = new Array<Landmark>(graph.landmarks.length);
  const placements = new Array<Placement>(n + landmarks.length);
  const scratch = createAssignScratch();
  let assignedCount = 0;
  for (const group of groups) {
    const order =
      group.members.length === 1 ? group.members : yield* assignSlots(group, links, scratch);
    for (let i = 0; i < order.length; i++) {
      const rank = order[i]!;
      const u = group.slots[2 * i]!;
      const v = group.slots[2 * i + 1]!;
      const source = rank < n ? graph.nodes[rank]! : graph.landmarks[rank - n]!;
      const { heightEnvelope = 1, ...node } = source;
      if (rank < n) {
        nodes[rank] = node;
      } else {
        landmarks[rank - n] = { ...node, kind: graph.landmarks[rank - n]!.kind };
      }
      placements[rank] = {
        entityId: node.id,
        fragmentId: group.fragmentId,
        u,
        v,
        baseZ: 0,
        heightEnvelope,
      };
    }
    assignedCount += order.length;
    if (assignedCount >= 256) {
      assignedCount = 0;
      yield;
    }
  }
  const edges = yield* decodeEdges(graph.edges, graph);
  return {
    scene: {
      origin,
      containers,
      nodes,
      landmarks,
      edges,
      fragments,
      placements,
      corridors: [],
      routes: [],
    },
    leaves,
    portalLinks,
  };
}

/** Exhaust the same two stages used for progressive opening. */
export function layoutGraph(input: LayoutGraph, options: LayoutOptions = {}): GraphLayout {
  const graph = drain(readGraph(input));
  const plan = drain(planLayout(graph, options));
  return drain(finishLayout(plan));
}
