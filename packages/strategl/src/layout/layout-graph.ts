import { prepareGraph } from './graph.js';
import { groundAxisRange } from './grid.js';
import type {
  GraphLayout,
  LayoutGraph,
  LayoutLeaf,
  LayoutOptions,
  Point,
  SpatialFragment,
} from './model.js';
import { measure, safeInteger } from './shelves.js';
import { checkPort, uint32 } from './validation.js';

function validateOptions(options: LayoutOptions): Point {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid layout options');
  }
  const { origin = { u: 0, v: 0 }, gap, padding, minFreeSlots = 1, reserveRatio = 0.1 } = options;
  if (!origin) {
    throw new Error('Invalid origin');
  }
  safeInteger(origin.u, 'origin.u');
  safeInteger(origin.v, 'origin.v');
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
  return { u: origin.u, v: origin.v };
}

/** Lay out a single tree. The result can borrow immutable footprints, ports and edge ends. */
export function layoutGraph(graph: LayoutGraph, options: LayoutOptions = {}): GraphLayout {
  const origin = validateOptions(options);
  const { order, objects, containers, nodes, landmarks, edges } = prepareGraph(graph);
  for (let i = order.length - 1; i >= 0; i--) {
    measure(order[i]!, options);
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
  for (const group of order) {
    const { container, children, leaf, fragmentId, u, v, spanU, spanV } = group;
    const { id, parentId, ports } = container;
    for (const port of ports ?? []) {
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
      child.u += u;
      child.v += v;
    }
    if (leaf) {
      const lu = u + leaf.u;
      const lv = v + leaf.v;
      const { grid } = leaf;
      leaves.push({
        id: children.length ? 'b:' + id : fragmentId,
        logicalContainerId: id,
        u: lu,
        v: lv,
        spanU: leaf.spanU,
        spanV: leaf.spanV,
        grid: grid && { ...grid, u: lu + grid.u, v: lv + grid.v },
      });
      for (const item of group.items) {
        item.u += lu;
        item.v += lv;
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
  };
}
