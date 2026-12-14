import { prepareGraph, type Group } from './graph.js';
import { groundAxisRange } from './grid.js';
import type {
  GraphLayout,
  LayoutGraph,
  LayoutLeaf,
  LayoutOptions,
  Point,
  PortalLink,
  SpatialFragment,
} from './model.js';
import { measure, safeInteger, type ShelfOptions } from './shelves.js';
import { checkPort, uint32 } from './validation.js';

function readOptions(options: LayoutOptions): ShelfOptions & { origin: Point } {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid layout options');
  }
  const { origin = { u: 0, v: 0 }, gap, padding, minFreeSlots = 1, reserveRatio = 0.1 } = options;
  if (!origin) {
    throw new Error('Invalid origin');
  }
  const u = safeInteger(origin.u, 'origin.u');
  const v = safeInteger(origin.v, 'origin.v');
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
  return { origin: { u, v }, gap, padding, minFreeSlots, reserveRatio };
}

/** Measure shelves and place all objects before either output is materialized. */
export function placeGraph(
  graph: LayoutGraph,
  options: LayoutOptions = {},
  keepEdges = true,
): ReturnType<typeof prepareGraph> & { origin: Point } {
  const settings = readOptions(options);
  const { origin } = settings;
  const prepared = prepareGraph(graph, keepEdges);
  const { order } = prepared;
  for (let i = order.length - 1; i >= 0; i--) {
    measure(order[i]!, settings);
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

  for (const group of order) {
    const { container, children, leaf, u, v, spanU, spanV } = group;
    for (const port of container.ports ?? []) {
      checkPort(port, spanU, spanV, container.id);
    }
    for (const child of children) {
      child.u += u;
      child.v += v;
    }
    if (leaf) {
      leaf.u += u;
      leaf.v += v;
      for (const item of group.items) {
        item.u += leaf.u;
        item.v += leaf.v;
      }
    }
  }
  return { ...prepared, origin };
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

/** Lay out a single tree. The result can borrow immutable edge ends. */
export function layoutGraph(graph: LayoutGraph, options?: LayoutOptions): GraphLayout {
  const { order, objects, containers, nodes, landmarks, edges, origin } = placeGraph(
    graph,
    options,
  );
  const fragments = order.map(primaryOf);
  const leaves: LayoutLeaf[] = [];
  const portalLinks: PortalLink[] = [];
  for (const group of order) {
    const { fragmentId, u, v, children } = group;
    for (const child of children) {
      portalLinks.push(portalLink(child.fragmentId, fragmentId, child.u - u, child.v - v));
    }
    const leaf = leafOf(group);
    if (leaf) {
      leaves.push(leaf);
      if (children.length) {
        portalLinks.push(portalLink(leaf.id, fragmentId, leaf.u - u, leaf.v - v));
      }
    }
  }
  const placements = Array.from(objects.values(), ({ id, fragmentId, u, v, heightEnvelope }) => ({
    entityId: id,
    fragmentId,
    u,
    v,
    baseZ: 0,
    heightEnvelope,
  }));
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
