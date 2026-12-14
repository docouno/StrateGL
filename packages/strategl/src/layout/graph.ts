import { copyAttributeSteps } from './attributes.js';
import { encodeEdges, type GraphEdges } from './edges.js';
import type { Container, LayoutGraph, LayoutLeaf, Port } from './model.js';
import {
  checkId,
  ReadBudget,
  readFootprint,
  readPortSteps,
  readRow,
  tableSize,
  verticalExtent,
  visitRows,
} from './validation.js';

export function checkGridFootprint(id: string, spanU: number, spanV: number): void {
  if (
    !Number.isInteger(spanU) ||
    !Number.isInteger(spanV) ||
    spanU < 1 ||
    spanV < 1 ||
    spanU > 0xffff_ffff ||
    spanV > 0xffff_ffff
  ) {
    throw new Error(`Expected an integer grid footprint for ${id}`);
  }
}

/** Capture named fields and indexed values once, before placement. */
export function* readGraph(input: LayoutGraph): Generator<void, GraphInput> {
  const containers: LayoutGraph['containers'][number][] = [];
  const nodes: LayoutGraph['nodes'][number][] = [];
  const landmarks: LayoutGraph['landmarks'][number][] = [];
  const budget = new ReadBudget();
  yield* visitRows(
    input.containers,
    'containers',
    function* (row) {
      const { id, parentId, ports } = row;
      checkId(id, 'container.id');
      containers.push(
        ports === undefined
          ? { id, parentId }
          : { id, parentId, ports: yield* readPortSteps(ports, id, budget) },
      );
    },
    budget,
  );
  const size = { spanU: 1, spanV: 1 };
  type ObjectRow = LayoutGraph['nodes'][number];
  function* readObjects<T extends ObjectRow>(
    rows: readonly T[],
    name: string,
    append: (record: ObjectRow, row: T) => void,
  ): Generator<void> {
    const count = tableSize(rows, name);
    for (let i = 0; i < count; i++) {
      if (budget.spent()) {
        yield;
      }
      const row = readRow(rows, i, name);
      const { id, containerId, ports: source, footprint, attributes, heightEnvelope } = row;
      checkId(id, 'object.id');
      const ports = source === undefined ? undefined : yield* readPortSteps(source, id, budget);
      readFootprint(footprint, id, size);
      checkGridFootprint(id, size.spanU, size.spanV);
      if (heightEnvelope !== undefined) {
        verticalExtent(id, 0, heightEnvelope);
      }
      append(
        {
          id,
          containerId,
          ...(footprint === undefined ? {} : { footprint: [size.spanU, size.spanV] as const }),
          ...(ports === undefined ? {} : { ports }),
          ...(heightEnvelope === undefined ? {} : { heightEnvelope }),
          ...(attributes === undefined
            ? {}
            : { attributes: yield* copyAttributeSteps(attributes, false, budget) }),
        },
        row,
      );
    }
  }
  yield* readObjects(input.nodes, 'nodes', (copy) => nodes.push(copy));
  yield* readObjects(input.landmarks, 'landmarks', (copy, row) =>
    landmarks.push({ ...copy, kind: row.kind }),
  );
  const tables = { containers, nodes, landmarks };
  const edges = yield* encodeEdges({ ...tables, edges: input.edges }, budget);
  return { ...tables, edges };
}

/** The edge encoder checks IDs, link references and object ports before placement. */
export interface GraphInput extends Omit<LayoutGraph, 'edges'> {
  readonly edges: GraphEdges;
}

export interface Box {
  u: number;
  v: number;
  spanU: number;
  spanV: number;
}

export interface Site extends Box {
  readonly rank: number;
}

export interface PlacedItem extends Box {
  readonly rank: number;
  readonly id: string;
  readonly fragmentId: string;
  readonly heightEnvelope: number;
}

export interface Group extends Box {
  readonly container: LayoutGraph['containers'][number];
  readonly containerIndex: number;
  readonly children: Group[];
  members: number[];
  readonly fragmentId: string;
  index: number;
  nested: boolean;
  leaf?: Box & { grid: LayoutLeaf['grid']; sites: Site[]; units: number[] };
  items?: PlacedItem[];
}

/** Child order follows the table even when a parent comes after its children. */
function* preorder(
  size: number,
  root: Group | undefined,
  budget: ReadBudget,
): Generator<void, Group[]> {
  if (!root) {
    throw new Error('Missing root container');
  }
  const pending = [root];
  const order: Group[] = [];
  while (pending.length) {
    const group = pending.pop()!;
    group.index = order.length;
    order.push(group);
    if (budget.spent()) {
      yield;
    }
    // Unary wrappers do not count as a branch for the spacing profile.
    const nested = group.nested || group.children.length > 1 || group.members.length > 0;
    for (let i = group.children.length - 1; i >= 0; i--) {
      if (budget.spent()) {
        yield;
      }
      const child = group.children[i]!;
      child.nested = nested;
      pending.push(child);
    }
  }
  if (order.length !== size) {
    throw new Error('Cycle in containers');
  }
  return order;
}

export interface PreparedGraph {
  order: Group[];
  owners: Group[];
  containers: Container[];
  spanU: Uint32Array;
  spanV: Uint32Array;
}

export function* prepareGraph(graph: GraphInput): Generator<void, PreparedGraph> {
  const budget = new ReadBudget();
  const groups = new Map<string, Group>();
  const containers: Container[] = [];
  for (let i = 0; i < graph.containers.length; i++) {
    const container = graph.containers[i]!;
    const { id, parentId } = container;
    groups.set(id, {
      container,
      containerIndex: i,
      children: [],
      members: [],
      fragmentId: 'p:' + id,
      index: 0,
      nested: false,
      u: 0,
      v: 0,
      spanU: 0,
      spanV: 0,
    });
    containers.push({ id, parentId });
    if (budget.spent()) {
      yield;
    }
  }

  let root: Group | undefined;
  for (const group of groups.values()) {
    if (budget.spent()) {
      yield;
    }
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

  const n = graph.nodes.length + graph.landmarks.length;
  const spanU = new Uint32Array(n);
  const spanV = new Uint32Array(n);
  const owners = new Array<Group>(n);
  for (let rank = 0; rank < n; rank++) {
    if (budget.spent()) {
      yield;
    }
    const landmark = rank - graph.nodes.length;
    const input = landmark < 0 ? graph.nodes[rank]! : graph.landmarks[landmark]!;
    if (landmark >= 0) {
      checkId(graph.landmarks[landmark]!.kind, 'landmark.kind');
    }
    const { id, containerId, footprint, heightEnvelope = 1 } = input;
    const owner = groups.get(containerId);
    if (!owner) {
      throw new Error(`Unknown container for ${id}`);
    }
    verticalExtent(id, 0, heightEnvelope);
    spanU[rank] = footprint?.[0] ?? 1;
    spanV[rank] = footprint?.[1] ?? 1;
    owner.members.push(rank);
    owners[rank] = owner;
  }
  return {
    order: yield* preorder(groups.size, root, budget),
    owners,
    containers,
    spanU,
    spanV,
  };
}

export interface ColumnarGraphShape {
  readonly containers: readonly string[];
  readonly parents: Uint32Array;
  readonly owners: Uint32Array;
  readonly spanU: Uint32Array;
  readonly spanV: Uint32Array;
  readonly containerPorts?: readonly (readonly Port[] | undefined)[];
}

function assignOwnersBatch(
  groups: Group[],
  ownerIndices: Uint32Array,
  owners: Group[],
  start: number,
  end: number,
): void {
  for (let rank = start; rank < end; rank++) {
    const owner = groups[ownerIndices[rank]!]!;
    owner.members.push(rank);
    owners[rank] = owner;
  }
}

/** Build PreparedGraph directly from validated numeric columns with zero per-node Map lookups. */
export function* prepareGraphFromColumns(
  input: ColumnarGraphShape,
): Generator<void, PreparedGraph> {
  const budget = new ReadBudget();
  const {
    containers: containerIds,
    parents,
    owners: ownerIndices,
    spanU,
    spanV,
    containerPorts,
  } = input;
  const cCount = containerIds.length;
  const groups = new Array<Group>(cCount);
  const containers = new Array<Container>(cCount);
  for (let i = 0; i < cCount; i++) {
    if (budget.spent()) {
      yield;
    }
    const id = containerIds[i]!;
    const p = parents[i]!;
    const parentId = p === 0 ? null : containerIds[p - 1]!;
    const ports = containerPorts?.[i];
    containers[i] = { id, parentId };
    groups[i] = {
      container: ports ? { id, parentId, ports } : { id, parentId },
      containerIndex: i,
      children: [],
      members: [],
      fragmentId: 'p:' + id,
      index: 0,
      nested: false,
      u: 0,
      v: 0,
      spanU: 0,
      spanV: 0,
    };
  }
  let root: Group | undefined;
  for (let i = 0; i < cCount; i++) {
    if (budget.spent()) {
      yield;
    }
    const group = groups[i]!;
    const p = parents[i]!;
    if (p === 0) {
      if (root) {
        throw new Error('Expected only one root container');
      }
      root = group;
    } else {
      groups[p - 1]!.children.push(group);
    }
  }
  const n = ownerIndices.length;
  const owners = new Array<Group>(n);
  for (let start = 0; start < n; start += 16_384) {
    if (start > 0) {
      yield;
    }
    assignOwnersBatch(groups, ownerIndices, owners, start, Math.min(n, start + 16_384));
  }
  return { order: yield* preorder(cCount, root, budget), owners, containers, spanU, spanV };
}
