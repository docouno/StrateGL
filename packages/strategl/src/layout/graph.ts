import { copyAttributeSteps } from './attributes.js';
import { decodeEdges, encodeEdges, type GraphEdges } from './edges.js';
import type { Container, LayoutGraph, LayoutLeaf } from './model.js';
import {
  afterRead,
  checkId,
  indexPortSteps,
  ReadBudget,
  readPortSteps,
  readRow,
  tableSize,
  visitRows,
  portNameSteps,
  readFootprint,
  verticalExtent,
  type ReadSignal,
} from './validation.js';

// A cache miss can reuse its private input columns. Never cache caller-owned graphs.
const captures = new WeakMap<LayoutGraph, GraphInput>();

/** Snapshot consumers also need the named edge records for the input digest. */
export function* captureGraph(
  input: LayoutGraph,
  signal: ReadSignal,
): Generator<void, LayoutGraph> {
  signal.throwIfAborted();
  if (captures.has(input)) {
    return input;
  }
  const graph = yield* readGraph(input, signal);
  const copy = { ...graph, edges: yield* decodeEdges(graph.edges, graph) };
  captures.set(copy, graph);
  return copy;
}

/** Capture named fields and indexed values once, before placement or transfer. */
export function* readGraph(input: LayoutGraph, signal?: ReadSignal): Generator<void, GraphInput> {
  signal?.throwIfAborted();
  const captured = captures.get(input);
  if (captured) {
    return captured;
  }
  const containers: LayoutGraph['containers'][number][] = [];
  const nodes: LayoutGraph['nodes'][number][] = [];
  const landmarks: LayoutGraph['landmarks'][number][] = [];
  const budget = new ReadBudget(signal);
  yield* visitRows(
    input.containers,
    'containers',
    function* (row) {
      const id = afterRead(row.id, signal);
      checkId(id, 'container.id');
      const parentId = afterRead(row.parentId, signal);
      const ports = afterRead(row.ports, signal);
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
  // Keep the flat case in one loop. Only optional tables need nested generators.
  function* readObjects<T extends ObjectRow>(
    rows: readonly T[],
    name: string,
    append: (record: ObjectRow, row: T) => void,
  ): Generator<void> {
    const count = tableSize(rows, name, signal);
    for (let i = 0; i < count; i++) {
      if (budget.spent()) {
        yield;
        signal?.throwIfAborted();
      }
      const row = readRow(rows, i, name, signal);
      const id = afterRead(row.id, signal);
      checkId(id, 'object.id');
      const containerId = afterRead(row.containerId, signal);
      const source = afterRead(row.ports, signal);
      const ports = source === undefined ? undefined : yield* readPortSteps(source, id, budget);
      const footprint = afterRead(row.footprint, signal);
      const attributes = afterRead(row.attributes, signal);
      const heightEnvelope = afterRead(row.heightEnvelope, signal);
      readFootprint(footprint, id, size, signal);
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
    landmarks.push({ ...copy, kind: afterRead(row.kind, signal) }),
  );
  const tables = { containers, nodes, landmarks };
  const edges = yield* encodeEdges({ ...tables, edges: afterRead(input.edges, signal) }, budget);
  return { ...tables, edges };
}

/** The edge encoder checks dense tables, unique IDs and link references once. */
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

export interface Group extends Box {
  readonly container: LayoutGraph['containers'][number];
  readonly children: Group[];
  members: number[];
  readonly fragmentId: string;
  nested: boolean;
  leaf?: Box & { grid: LayoutLeaf['grid']; sites: Site[]; units: number[] };
}

/** Child order follows the table even when a parent comes after its children. */
function* preorder(groups: Map<string, Group>, budget: ReadBudget): Generator<void, Group[]> {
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
  if (!root) {
    throw new Error('Missing root container');
  }
  const pending = [root];
  const order: Group[] = [];
  while (pending.length) {
    const group = pending.pop()!;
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
  if (order.length !== groups.size) {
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
  for (const container of graph.containers) {
    const { id, parentId, ports } = container;
    // Container port coordinates are checked after packing the children.
    if (ports !== undefined) {
      yield* portNameSteps(ports, id, budget);
    }
    groups.set(id, {
      container,
      children: [],
      members: [],
      fragmentId: 'p:' + id,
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

  const size = { spanU: 1, spanV: 1 };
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
    const { id, containerId, footprint, heightEnvelope = 1, ports } = input;
    const owner = groups.get(containerId);
    if (!owner) {
      throw new Error(`Unknown container for ${id}`);
    }
    readFootprint(footprint, id, size);
    if (!Number.isInteger(size.spanU) || !Number.isInteger(size.spanV)) {
      throw new Error(`Expected an integer grid footprint for ${id}`);
    }
    verticalExtent(id, undefined, 0, heightEnvelope);
    if (ports !== undefined) {
      yield* indexPortSteps(ports, size.spanU, size.spanV, id, budget, heightEnvelope);
    }
    spanU[rank] = size.spanU;
    spanV[rank] = size.spanV;
    owner.members.push(rank);
    owners[rank] = owner;
  }
  return { order: yield* preorder(groups, budget), owners, containers, spanU, spanV };
}
