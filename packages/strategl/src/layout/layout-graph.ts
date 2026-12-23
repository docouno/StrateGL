import { contactShelves, checkMode, type PhysicalChild } from './contacts.js';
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
  LayoutBranch,
  LayoutGraph,
  LayoutLeaf,
  LayoutOptions,
  LocalLayoutOptions,
  Node,
  Placement,
  Point,
  PortalLink,
  SpatialFragment,
} from './model.js';
import { measure, safeInteger, SLOT_PITCH } from './shelves.js';
import { drain } from './steps.js';
import { farStepFor } from './summary-grid.js';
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

export function captureLayout(options: LayoutOptions = {}): LayoutOptions & { origin: Point } {
  const { placementMode, ...layout } = readOptions(options);
  if (placementMode !== undefined) {
    throw new Error('placementMode is only supported by layoutGraph');
  }
  return layout;
}

function readOptions(options: LocalLayoutOptions) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid layout options');
  }
  const origin = options.origin;
  if (origin === null) {
    throw new Error('Invalid origin');
  }
  const u = origin === undefined ? 0 : origin.u;
  const v = origin === undefined ? 0 : origin.v;
  safeInteger(u, 'origin.u');
  safeInteger(v, 'origin.v');
  const { gap, padding, minFreeSlots = 1, reserveRatio = 0.1, placementMode } = options;
  if (placementMode !== undefined && typeof placementMode !== 'function') {
    throw new Error('Expected a placementMode function');
  }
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
    placementMode,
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
  readonly groups: SlotGroup[];
  readonly links: Adjacency;
}

export interface PlacementPlan extends LayoutPlanCore {
  readonly graph: GraphInput;
  readonly leaves: LayoutLeaf[];
  readonly branches: LayoutBranch[];
  readonly portalLinks: PortalLink[];
}

// Membership is a property of the physical leaf. Neither the root's
// overview resolution nor a change in ancestor spacing may reorder a leaf.
const LOCAL_CELL = 8;

function crossesOverview(slots: Float64Array, root: Box, step: number): boolean {
  const x = Math.floor((slots[0]! - root.u) / step);
  const y = Math.floor((slots[1]! - root.v) / step);
  for (let i = 2; i < slots.length; i += 2) {
    if (
      Math.floor((slots[i]! - root.u) / step) !== x ||
      Math.floor((slots[i + 1]! - root.v) / step) !== y
    ) {
      return true;
    }
  }
  return false;
}

// Visit occupied cells in order of first appearance. The left inset is
// one unit, so four pitch-two columns fit in each cell. The vertical inset
// varies with the height of the multi-slot shelf above the unit grid.
function* occupiedCells(
  leaf: Box,
  grid: NonNullable<LayoutLeaf['grid']>,
  total: number,
): Generator<Float64Array> {
  const { columns } = grid;
  const perCell = LOCAL_CELL / SLOT_PITCH;
  const last = Math.floor((total - 1) / columns);
  // Only the last row can be partial. A snake fills odd rows from the right.
  const length = total - last * columns;
  const start = last & 1 ? columns - length : 0;
  const end = start + length;
  const slots = new Float64Array(2 * total);
  let next = 0;
  for (let row = 0; row <= last;) {
    const top = grid.v + row * SLOT_PITCH;
    const rows = Math.ceil((LOCAL_CELL - (top % LOCAL_CELL)) / SLOT_PITCH);
    const bottom = Math.min(row + rows, last + 1);
    // A band containing just the final row can start or end inside a cell.
    const left = row === last ? start - (start % perCell) : 0;
    const right = row === last ? end : columns;
    for (let col = left; col < right; col += perCell) {
      const first = next;
      const limit = Math.min(col + perCell, columns);
      for (let r = row; r < bottom; r++) {
        const lo = r === last ? Math.max(start, col) : col;
        const hi = r === last ? Math.min(end, limit) : limit;
        for (let c = lo; c < hi; c++) {
          slots[next++] = leaf.u + grid.u + c * SLOT_PITCH;
          slots[next++] = leaf.v + grid.v + r * SLOT_PITCH;
        }
      }
      yield slots.subarray(first, next);
    }
    row = bottom;
  }
}

function* groupUnits(
  fragmentId: string,
  fragmentIndex: number,
  leaf: Box,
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
  let first = 0;
  for (const slots of occupiedCells(leaf, grid, units.length)) {
    const count = slots.length / 2;
    // Account for generating each coordinate pair and copying its member.
    if (budget.spent(count * 2)) {
      yield;
    }
    const members = units.slice(first, first + count);
    first += count;
    const group: SlotGroup = { fragmentId, fragmentIndex, members, slots, spanU: 1, spanV: 1 };
    // A deferred group contributes all its heights to one overview cell.
    // Split only after assigning the entire local group, never before.
    if (
      count > 1 &&
      peakRank >= 0 &&
      (members.includes(peakRank) || crossesOverview(slots, root, farStep))
    ) {
      const assigned = yield* assignSlots(group, links, scratch);
      for (let i = 0; i < assigned.length; i++) {
        groups.push({
          fragmentId,
          fragmentIndex,
          members: [assigned[i]!],
          slots: slots.subarray(2 * i, 2 * i + 2),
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

/** The separated shelf has a clear lane above it. A touching shelf
 * records a reference along its boundary, which may include walls. */
export function portalLink(
  childId: string,
  parentId: string,
  u: number,
  v: number,
  exits?: ReadonlyMap<string, number>,
): PortalLink {
  const top = { u: 0.5, v: 0 };
  if (exits) {
    return {
      childId,
      parentId,
      points: [{ u: exits.get(childId) ?? u + 0.5, v }, { u: 0.5, v }, top],
    };
  }
  return {
    childId,
    parentId,
    points:
      u === 0 && v === 0
        ? [top]
        : [{ u: u + 0.5, v }, { u: u + 0.5, v: v - 0.5 }, { u: 0.5, v: v - 0.5 }, top],
  };
}

type LayoutMetadata = Pick<PlacementPlan, 'leaves' | 'portalLinks' | 'branches'>;

function recordBranch(group: Group, meta: LayoutMetadata): ReadonlyMap<string, number> | undefined {
  const { mode, fragmentId: parentId, children, leaf } = group;
  if (!mode) {
    return;
  }
  if (mode === 'separated') {
    meta.branches.push({ parentId, mode, contacts: [] });
    return;
  }
  // Child offsets are still parent-local here, before the preorder translation.
  const boxes: PhysicalChild[] = children.map(({ fragmentId: id, u, v, spanU, spanV }) => ({
    id,
    u,
    v,
    spanU,
    spanV,
  }));
  if (leaf) {
    boxes.push({
      id: 'b:' + group.container.id,
      u: leaf.u,
      v: leaf.v,
      spanU: leaf.spanU,
      spanV: leaf.spanV,
    });
  }
  const { contacts, exits } = contactShelves(group, boxes, mode);
  meta.branches.push({ parentId, mode, contacts });
  return exits;
}

function* planPrepared(
  prepared: PreparedGraph,
  edges: Pick<GraphEdges, 'from' | 'to' | 'weights'>,
  layout: LayoutOptions & { origin: Point },
  peakRank: number,
  meta?: LayoutMetadata,
): Generator<void, LayoutPlanCore> {
  const { origin } = layout;
  const { order, owners, containers } = prepared;
  const links = yield* localLinks(owners, edges, order.length === 1);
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

  const farStep = farStepFor(0, 0, root.spanU, root.spanV, owners.length).step;
  const fragments: SpatialFragment[] = [];
  const fragmentOwners = new Uint32Array(order.length);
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
    const exits = meta && recordBranch(group, meta);
    for (const child of children) {
      if (budget.spent()) {
        yield;
      }
      meta?.portalLinks.push(portalLink(child.fragmentId, fragmentId, child.u, child.v, exits));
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
      const { sites, units, grid } = leaf;
      if (meta) {
        const entry = leafOf(group)!;
        meta.leaves.push(entry);
        if (children.length) {
          meta.portalLinks.push(portalLink(entry.id, fragmentId, relU, relV, exits));
        }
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
      if (grid && units.length) {
        yield* groupUnits(
          fragmentId,
          fragmentIndex,
          leaf,
          grid,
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
  return { origin, containers, fragments, fragmentOwners, groups, links };
}

/** At this boundary only singleton groups identify the occupant of a slot. */
export function planLayout(
  graph: GraphInput,
  options: LocalLayoutOptions = {},
  peakRank = -1,
): PlacementPlan {
  const { placementMode, ...layout } = readOptions(options);
  const prepared = prepareGraph(graph);
  for (const group of prepared.order) {
    if (group.children.length + Number(group.members.length > 0) < 2) {
      continue;
    }
    const { id, parentId } = group.container;
    const mode: unknown = placementMode
      ? placementMode(Object.freeze({ id, parentId }))
      : 'separated';
    if (mode !== null && typeof mode === 'object') {
      // An async selector is invalid. Observe its rejection even across realms
      // without awaiting the result or invoking a host's thenable.
      try {
        const ignore = () => undefined;
        // A subclass controls the result of then through Symbol.species.
        const observe: () => unknown = Promise.prototype.then.bind(mode, ignore, ignore);
        observe();
      } catch {
        // Other objects take the same synchronous error below.
      }
    }
    checkMode(mode, id);
    group.mode = mode;
  }
  const meta: LayoutMetadata = { leaves: [], branches: [], portalLinks: [] };
  const core = drain(planPrepared(prepared, graph.edges, layout, peakRank, meta));
  return { graph, ...core, ...meta };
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
  return yield* planPrepared(prepared, columns.edges, layout, peakRank);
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
  const layout = captureLayout(options);
  const graph = readGraph(input);
  const prepared = prepareGraph(graph);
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

export function finishLayout(plan: PlacementPlan): GraphLayout {
  const { graph, origin, containers, fragments, leaves, branches, portalLinks, groups, links } =
    plan;
  const n = graph.nodes.length;
  const nodes = new Array<Node>(n);
  const landmarks = new Array<Landmark>(graph.landmarks.length);
  const placements = new Array<Placement>(n + landmarks.length);
  const scratch = createAssignScratch();
  for (const group of groups) {
    const order =
      group.members.length === 1 ? group.members : drain(assignSlots(group, links, scratch));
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
  }
  const edges = decodeEdges(graph.edges, graph);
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
    branches,
    portalLinks,
  };
}

/** Exhaust the same two stages used for progressive opening. */
export function layoutGraph(input: LayoutGraph, options: LocalLayoutOptions = {}): GraphLayout {
  return finishLayout(planLayout(readGraph(input), options));
}
