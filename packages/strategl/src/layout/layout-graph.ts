import { afterRead, type ReadSignal } from '../guards.js';
import { decodeEdges } from './edges.js';
import { readGraph, prepareGraph, type Box, type GraphInput } from './graph.js';
import { groundAxisRange } from './grid.js';
import type {
  GraphLayout,
  LayoutGraph,
  LayoutLeaf,
  LayoutOptions,
  Point,
  Container,
  Node,
  Landmark,
  Placement,
  SpatialFragment,
} from './model.js';
import { CELL_WIDTH } from './summary-grid.js';
import { drain } from './steps.js';
import {
  assignSlots,
  localLinks,
  weightedOrder,
  type Adjacency,
  type SlotGroup,
} from './weighted-order.js';
import { measure, safeInteger, SLOT_PITCH } from './shelves.js';
import { checkPort, ReadBudget, uint32 } from './validation.js';

/** Read inherited options and getters exactly once before validating or cloning. */
export function captureLayout(
  options: LayoutOptions = {},
  signal?: ReadSignal,
): LayoutOptions & { origin: Point } {
  signal?.throwIfAborted();
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid layout options');
  }
  const origin = afterRead(options.origin, signal);
  const gap = afterRead(options.gap, signal);
  const padding = afterRead(options.padding, signal);
  const slots = afterRead(options.minFreeSlots, signal);
  const ratio = afterRead(options.reserveRatio, signal);
  const minFreeSlots = slots === undefined ? 1 : slots;
  const reserveRatio = ratio === undefined ? 0.1 : ratio;
  if (origin === null) {
    throw new Error('Invalid origin');
  }
  const u = origin === undefined ? 0 : afterRead(origin.u, signal);
  const v = origin === undefined ? 0 : afterRead(origin.v, signal);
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

export interface PlacementPlan {
  readonly graph: GraphInput;
  readonly origin: Point;
  readonly containers: Container[];
  readonly fragments: SpatialFragment[];
  readonly leaves: LayoutLeaf[];
  readonly groups: SlotGroup[];
  readonly links: Adjacency;
}

/**
 * Enumerate occupied slots only. A cell can straddle leaves, so partition
 * each leaf separately, anchored at the published root rather than the leaf.
 */
function* groupUnits(
  fragmentId: string,
  grid: NonNullable<LayoutLeaf['grid']>,
  units: number[],
  root: Box,
  peakRank: number,
  links: Adjacency,
  groups: SlotGroup[],
  budget: ReadBudget,
): Generator<void> {
  const cells = new Map<number, Box[]>();
  const stride = Math.ceil(root.spanU / CELL_WIDTH);
  for (let i = 0; i < units.length; i++) {
    if (budget.spent()) {
      yield;
    }
    const row = Math.floor(i / grid.columns);
    const column = i % grid.columns;
    // Enumerate the support in geometric order. A partial odd row occupies
    // the right side of the grid regardless of its eventual occupants.
    const inset = row % 2 ? Math.max(0, (row + 1) * grid.columns - units.length) : 0;
    const u = grid.u + SLOT_PITCH * (column + inset);
    const v = grid.v + SLOT_PITCH * row;
    const key =
      Math.floor((v - root.v) / CELL_WIDTH) * stride + Math.floor((u - root.u) / CELL_WIDTH);
    let cell = cells.get(key);
    if (!cell) {
      cell = [];
      cells.set(key, cell);
    }
    cell.push({ u, v, spanU: 1, spanV: 1 });
  }
  let first = 0;
  for (const slots of cells.values()) {
    if (budget.spent()) {
      yield;
    }
    const members = units.slice(first, first + slots.length);
    first += slots.length;
    const group = { fragmentId, members, slots };
    if (slots.length > 1 && members.includes(peakRank)) {
      // Only scheduling depends on which object wins promotion.
      const assigned = yield* assignSlots(group, links);
      for (let i = 0; i < assigned.length; i++) {
        groups.push({ fragmentId, members: [assigned[i]!], slots: [slots[i]!] });
      }
    } else {
      groups.push(group);
    }
  }
}

/** At this boundary only singleton groups identify the occupant of a slot. */
export function* planLayout(
  graph: GraphInput,
  options: LayoutOptions = {},
  peakRank = -1,
): Generator<void, PlacementPlan> {
  const layout = captureLayout(options);
  const { origin } = layout;
  const prepared = yield* prepareGraph(graph);
  const { order, owners, containers } = prepared;
  const links = yield* localLinks(owners, graph.edges);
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

  const fragments: SpatialFragment[] = [];
  const leaves: LayoutLeaf[] = [];
  const groups: SlotGroup[] = [];
  for (const group of order) {
    if (fragments.length && fragments.length % 512 === 0) {
      yield;
    }
    const { container, children, leaf, fragmentId, u, v, spanU, spanV } = group;
    const { id, parentId, ports } = container;
    for (const port of ports ?? []) {
      if (budget.spent()) {
        yield;
      }
      checkPort(port, spanU, spanV, id);
    }
    fragments.push({
      fragmentId,
      logicalContainerId: id,
      spatialHostId: parentId ?? id,
      role: 'primary',
      u,
      v,
      spanU,
      spanV,
      ...(ports === undefined ? {} : { ports }),
    });
    for (const child of children) {
      if (budget.spent()) {
        yield;
      }
      child.u += u;
      child.v += v;
    }
    if (leaf) {
      const lu = u + leaf.u;
      const lv = v + leaf.v;
      const { sites, units } = leaf;
      const grid = leaf.grid && { ...leaf.grid, u: lu + leaf.grid.u, v: lv + leaf.grid.v };
      leaves.push({
        id: children.length ? 'b:' + id : fragmentId,
        logicalContainerId: id,
        u: lu,
        v: lv,
        spanU: leaf.spanU,
        spanV: leaf.spanV,
        grid,
      });
      for (const site of sites) {
        if (budget.spent()) {
          yield;
        }
        site.u += lu;
        site.v += lv;
        groups.push({ fragmentId, members: [site.rank], slots: [site] });
      }
      if (grid && units.length) {
        yield* groupUnits(fragmentId, grid, units, root, peakRank, links, groups, budget);
      }
    }
  }
  return { graph, origin, containers, fragments, leaves, groups, links };
}

export function* finishLayout(plan: PlacementPlan): Generator<void, GraphLayout> {
  const { graph, origin, containers, fragments, leaves, groups, links } = plan;
  const n = graph.nodes.length;
  const nodes = new Array<Node>(n);
  const landmarks = new Array<Landmark>(graph.landmarks.length);
  const placements = new Array<Placement>(n + landmarks.length);
  let count = 0;
  for (const group of groups) {
    if (++count % 128 === 0) {
      yield;
    }
    const order = group.members.length === 1 ? group.members : yield* assignSlots(group, links);
    for (let i = 0; i < order.length; i++) {
      const rank = order[i]!;
      const { u, v } = group.slots[i]!;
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
  };
}

/** Exhaust the same two stages used for progressive opening. */
export function layoutGraph(input: LayoutGraph, options: LayoutOptions = {}): GraphLayout {
  const graph = drain(readGraph(input));
  const plan = drain(planLayout(graph, options));
  return drain(finishLayout(plan));
}
