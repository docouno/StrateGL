import { check } from '../guards.js';
import {
  checkedEnvelope,
  defaultPrismsHeightSpec,
  extractHeightSpec,
  resolveSpecHeight,
  type HeightSpec,
} from '../world/heights.js';
import { leafOf, placeGraph, portalLink, primaryOf } from './layout-graph.js';
import type { LayoutGraph, LayoutLeaf, LayoutOptions, Point, PortalLink } from './model.js';
import { encodePyramidPart } from './pyramid-codec.js';
import {
  snapshotPyramidLimits,
  snapshotPyramidVersion,
  type InternalPyramidEntry,
  type InternalPyramidSummary,
} from './pyramid-format.js';
import { buildPyramidLabels } from './pyramid-labels.js';
import type { PyramidObject, PyramidOptions, PyramidRef } from './pyramid.js';
import type { PackedFragment } from './snapshot.js';
import { buildStaticGrid } from './summary-grid.js';
import { buildSummaryTree } from './summary-tree.js';
import { reduceSummary } from './summary.js';
import { uint32 } from './validation.js';

const NO_PORTS = Object.freeze([]);
const NO_ATTRIBUTES = Object.freeze({});
const NO_OBJECTS: readonly PyramidObject[] = Object.freeze([]);

/** Retain the placed entities and their physical anchors, without packing chunks or routes. */
function place(graph: LayoutGraph, layout: LayoutOptions | undefined, world: HeightSpec) {
  const { order, containers, nodes, landmarks } = placeGraph(graph, layout);
  const fragments = new Array<PackedFragment>(order.length);
  const leaves = new Array<LayoutLeaf | null>(order.length);
  const parents = new Int32Array(order.length).fill(-1);
  const direct = new Array<PyramidObject[]>(order.length);
  const objects = new Array<PyramidObject>(nodes.length + landmarks.length);

  for (let i = order.length - 1; i >= 0; i--) {
    const group = order[i]!;
    const { u, v, spanU, spanV } = group;
    const origin = { u, v };
    let maxHeightZ = 0;
    for (const child of group.children) {
      parents[child.index] = i;
      maxHeightZ = Math.max(maxHeightZ, fragments[child.index]!.bounds.maxHeightZ);
    }
    for (const port of group.container.ports ?? []) {
      maxHeightZ = Math.max(maxHeightZ, port.z);
    }
    direct[i] = group.items!.map((item) => {
      const { rank, id, fragmentId, u, v, spanU, spanV } = item;
      const mark = rank < nodes.length ? undefined : landmarks[rank - nodes.length]!;
      const { containerId, attributes = NO_ATTRIBUTES, ports = NO_PORTS } = mark ?? nodes[rank]!;
      const heightEnvelope = checkedEnvelope(item.heightEnvelope, 'placement', true);
      maxHeightZ = Math.max(maxHeightZ, item.heightEnvelope, heightEnvelope);
      const actualHeight = resolveSpecHeight(world, mark?.kind, heightEnvelope, attributes);
      const object: PyramidObject = {
        id,
        rank,
        containerId,
        fragmentId,
        origin,
        u,
        v,
        spanU,
        spanV,
        heightEnvelope,
        height: actualHeight,
        ...(mark ? { landmarkKind: mark.kind } : {}),
        attributes,
        ports,
      };
      objects[rank] = object;
      return object;
    });
    leaves[i] = leafOf(group);
    fragments[i] = {
      ...primaryOf(group),
      bounds: { minU: u, minV: v, minZ: 0, maxU: u + spanU, maxV: v + spanV, maxHeightZ },
    };
  }
  return { leaves, parents, fragments, direct, containers, nodes, landmarks, objects };
}

function prepare(graph: LayoutGraph, layout: LayoutOptions | undefined, world: HeightSpec) {
  const placed = place(graph, layout, world);
  const { leaves, parents, fragments, direct, objects } = placed;
  const { order } = buildSummaryTree(placed, direct);
  uint32(order.length, 'pyramid part count');
  uint32(objects.length, 'pyramid object count');
  // Preorder makes every subtree a single range of this one table, including
  // terminal parts with no objects. Release per-part row arrays immediately.
  const members = new Array<PyramidObject>(objects.length);
  const starts = new Uint32Array(order.length);
  const rowCounts = new Uint16Array(order.length);
  let terminal = 0;
  let next = 0;
  for (let i = 0; i < order.length; i++) {
    const part = order[i]!;
    check(!part.exact, 'Expected separable grid layout');
    starts[i] = next;
    if (!part.children.length) {
      terminal++;
      rowCounts[i] = part.rows.length;
      for (const rank of part.rows) {
        members[next++] = objects[rank]!;
      }
      part.rows = [];
    }
  }
  return { leaves, parents, fragments, order, members, starts, rowCounts, terminal };
}

function physical(
  kind: InternalPyramidSummary['kind'],
  fragment: PackedFragment,
  parent: PackedFragment | undefined,
  block: LayoutLeaf | null,
  firstDirect: boolean,
) {
  const parentId = parent?.logicalContainerId ?? null;
  let parentOrigin: Point | null = null;
  let link: PortalLink | null = null;
  let leaf: LayoutLeaf | null = null;
  if (kind === 'primary') {
    if (parent) {
      parentOrigin = { u: parent.u, v: parent.v };
      link = portalLink(
        fragment.fragmentId,
        parent.fragmentId,
        fragment.u - parent.u,
        fragment.v - parent.v,
      );
    }
    if (block?.id === fragment.fragmentId) {
      leaf = block;
    }
  } else if (firstDirect && block && block.id !== fragment.fragmentId) {
    leaf = block;
    parentOrigin = { u: fragment.u, v: fragment.v };
    link = portalLink(block.id, fragment.fragmentId, block.u - fragment.u, block.v - fragment.v);
  }
  return { parentId, parentOrigin, portalLink: link, leaf };
}

/** Emit independent transferable buffers, children before parents. Publish only after success. */
export function buildLayoutPyramid(
  graph: LayoutGraph,
  options: PyramidOptions,
  emit: (ref: PyramidRef, buffer: ArrayBuffer) => void,
): PyramidRef {
  const version = snapshotPyramidVersion(options.version);
  const limits = snapshotPyramidLimits(options.limits);
  const { worldPack, onLocation, labelFor } = options;
  check(onLocation === undefined || typeof onLocation === 'function', 'Invalid location callback');
  check(labelFor === undefined || typeof labelFor === 'function', 'Invalid label callback');
  const world = worldPack === undefined ? defaultPrismsHeightSpec() : extractHeightSpec(worldPack);
  const { leaves, parents, fragments, order, members, starts, rowCounts, terminal } = prepare(
    graph,
    options.layout,
    world,
  );

  // Reverse preorder leaves exactly the unclaimed child entries on this stack.
  // An emitted buffer may be transferred even before its siblings are encoded.
  const ready: InternalPyramidEntry[] = [];
  let nextTerminal = terminal;
  while (order.length) {
    const part = order.pop()!;
    const partId = order.length;
    const { parent, fragmentIndex, bounds, kind, level, tileU, tileV, extent } = part;
    const fragment = fragments[fragmentIndex]!;
    const children = part.children.map(() => ready.pop()!);
    const start = starts[partId]!;
    const rowCount = rowCounts[partId]!;
    const objects = rowCount ? members.slice(start, start + rowCount) : NO_OBJECTS;
    let count = objects.length;
    let occupiedArea = 0;
    for (const child of children) {
      count += child.summary.count;
      occupiedArea += child.summary.occupiedArea;
    }
    for (const object of objects) {
      occupiedArea += object.spanU * object.spanV;
    }
    const { heightSum, peak } = reduceSummary<PyramidObject>(
      children.length
        ? children.map((child) => child.summary)
        : objects.map((item) => ({ heightSum: item.height, peak: item })),
    );
    const area = (bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV);
    const summary: InternalPyramidSummary = {
      id: fragment.logicalContainerId,
      fragment,
      kind,
      bounds,
      level,
      tileU,
      tileV,
      extent,
      count,
      occupiedArea,
      density: occupiedArea / area,
      heightSum,
      meanHeight: count ? heightSum / count : 0,
      peak,
      cells:
        children.length === 1
          ? children[0]!.summary.cells
          : buildStaticGrid(fragment, bounds, members, start, start + count, peak, false),
      ...physical(
        kind,
        fragment,
        fragments[parents[fragmentIndex]!],
        leaves[fragmentIndex]!,
        kind === 'direct' && order[parent]!.kind === 'primary',
      ),
    };
    if (!children.length) {
      nextTerminal--;
    }
    const entry = {
      parentPartId: parent < 0 ? null : parent,
      firstTerminal: nextTerminal,
      endTerminal: children.at(-1)?.endTerminal ?? nextTerminal + 1,
      childCount: children.length,
      summary,
    };
    const packet = { ...entry, worldPackId: world.id, children, objects };
    const labels = buildPyramidLabels(packet, labelFor);
    const { ref, buffer } = encodePyramidPart({ ...packet, labels }, version, partId, limits);
    if (onLocation) {
      if (kind === 'primary') {
        onLocation(summary.id, entry.firstTerminal);
      }
      for (const object of objects) {
        onLocation(object.id, entry.firstTerminal);
      }
    }
    emit(ref, buffer);
    ready.push({ ...entry, ref });
  }
  return ready[0]!.ref;
}
