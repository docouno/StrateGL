import type { Vertex } from './weighted-order.js';
import { copyAttributes } from './attributes.js';
import type { Container, Edge, Landmark, LayoutGraph, LayoutLeaf, Node, Port } from './model.js';
import {
  checkId,
  forEachRow,
  indexEdges,
  indexPorts,
  portNames,
  readFootprint,
  readPorts,
  unique,
  verticalExtent,
} from './validation.js';

export interface Box {
  u: number;
  v: number;
  spanU: number;
  spanV: number;
}

export interface Item extends Box, Vertex {
  readonly fragmentId: string;
  readonly localIndex: number;
  readonly rank: number;
  readonly id: string;
  readonly heightEnvelope: number;
}

export interface Group extends Box {
  readonly container: LayoutGraph['containers'][number];
  readonly children: Group[];
  readonly items: Item[];
  readonly fragmentId: string;
  index: number;
  nested: boolean;
  leaf?: Box & { grid: LayoutLeaf['grid'] };
}

/** Child order follows the table even when a parent comes after its children. */
function preorder(groups: Map<string, Group>): Group[] {
  let root: Group | undefined;
  for (const group of groups.values()) {
    const { parentId } = group.container;
    if (parentId === null) {
      if (root) {
        throw new Error('Expected only one root container');
      }
      root = group;
    } else {
      const parent = groups.get(parentId);
      if (!parent) {
        throw new Error(`Unknown parent container for ${group.container.id}`);
      }
      parent.children.push(group);
    }
  }
  if (!root) {
    throw new Error('Missing root container');
  }
  const pending = [root];
  const order: Group[] = [];
  while (pending.length) {
    const group = pending.pop()!;
    group.index = order.length;
    order.push(group);
    // Unary wrappers do not count as a branch for the spacing profile.
    const nested = group.nested || group.children.length > 1 || group.items.length > 0;
    for (let i = group.children.length - 1; i >= 0; i--) {
      const child = group.children[i]!;
      child.nested = nested;
      pending.push(child);
    }
  }
  // With one parent per non-root and no missing references, only cycles can disconnect rows.
  if (order.length !== groups.size) {
    throw new Error('Cycle in containers');
  }
  return order;
}

interface PreparedGraph {
  order: Group[];
  objects: Map<string, Item>;
  containers: Container[];
  nodes: Node[];
  landmarks: Landmark[];
  edges: Edge[];
}

export function prepareGraph(graph: LayoutGraph, keepEdges = true): PreparedGraph {
  const groups = new Map<string, Group>();
  const owners = new Map<string, Map<string, Port>>();
  // Entities without explicit ports can share an empty index.
  const empty = new Map<string, Port>();
  const containers: Container[] = [];
  forEachRow(graph.containers, 'containers', (input) => {
    const { id, parentId } = input;
    checkId(id, 'container.id');
    const ports = readPorts(input.ports, id);
    const container = { id, parentId };
    unique(
      groups,
      id,
      {
        container: ports === undefined ? container : { ...container, ports },
        children: [],
        items: [],
        fragmentId: 'p:' + id,
        index: 0,
        nested: false,
        u: 0,
        v: 0,
        spanU: 0,
        spanV: 0,
      },
      'container.id',
    );
    // Container port coordinates can only be checked after packing the children.
    owners.set(id, ports === undefined ? empty : portNames(ports, id));
    containers.push(container);
  });

  const objects = new Map<string, Item>();
  const size = { spanU: 1, spanV: 1 };
  function addObject(input: LayoutGraph['nodes'][number]): Node {
    const { id, containerId } = input;
    checkId(id, 'object.id');
    const ports = readPorts(input.ports, id);
    const { footprint, heightEnvelope = 1, attributes } = input;
    const owner = groups.get(containerId);
    if (!owner) {
      throw new Error(`Unknown container for ${id}`);
    }
    readFootprint(footprint, id, size);
    const { spanU, spanV } = size;
    if (!Number.isInteger(spanU) || !Number.isInteger(spanV)) {
      throw new Error(`Expected an integer grid footprint for ${id}`);
    }
    const names = ports === undefined ? empty : indexPorts(ports, spanU, spanV, id);
    unique(owners, id, names, 'entity ID');
    verticalExtent(id, ports, 0, heightEnvelope);
    const item: Item = {
      id,
      heightEnvelope,
      u: 0,
      v: 0,
      spanU,
      spanV,
      fragmentId: owner.fragmentId,
      localIndex: owner.items.length,
      rank: objects.size,
      neighbors: [],
    };
    owner.items.push(item);
    objects.set(id, item);
    return {
      id,
      containerId,
      ...(footprint === undefined ? {} : { footprint: [spanU, spanV] as const }),
      ...(ports === undefined ? {} : { ports }),
      ...(attributes === undefined ? {} : { attributes: copyAttributes(attributes) }),
    };
  }
  const nodes: Node[] = [];
  const landmarks: Landmark[] = [];
  forEachRow(graph.nodes, 'nodes', (node) => nodes.push(addObject(node)));
  forEachRow(graph.landmarks, 'landmarks', (landmark) => {
    const { kind } = landmark;
    checkId(kind, 'landmark.kind');
    landmarks.push({ ...addObject(landmark), kind });
  });
  const order = preorder(groups);
  const edges: Edge[] = [];
  indexEdges(graph.edges, owners, (edge) => {
    const { id, source, target, weight } = edge;
    if (weight !== undefined && weight < 0) {
      throw new Error(`Negative edge weight: ${id}`);
    }
    const a = objects.get(source.entityId);
    const b = objects.get(target.entityId);
    if (a && b && a !== b && a.fragmentId === b.fragmentId && weight !== 0) {
      a.neighbors.push({ to: b.localIndex, weight: weight ?? 1 });
      b.neighbors.push({ to: a.localIndex, weight: weight ?? 1 });
    }
    if (keepEdges) {
      edges.push(edge);
    }
  });
  return { order, objects, containers, nodes, landmarks, edges };
}
