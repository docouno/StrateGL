import { drain } from './steps.js';
import { finite } from '../finite.js';
import { copyAttributeSteps } from './attributes.js';
import type {
  Container,
  Edge,
  EdgeEnd,
  Footprint,
  Node,
  PlacedScene,
  Placement,
  Port,
} from './model.js';
import type { PackedFragment, PackedLandmark, PackedNode } from './snapshot.js';
import type { MutableBounds } from './validate-snapshot.js';

export function checkId(id: string, field: string): void {
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error(`Invalid ${field}: expected a nonempty ID`);
  }
}

export function uint32(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`Invalid Uint32 ${field}`);
  }
  return value;
}

/** Tables are dense. A hole must not silently skip a row or pick up an inherited value. */
export function forEachRow<T>(
  table: readonly T[],
  name: string,
  visit: (row: T, index: number) => void | Generator<void>,
): void {
  drain(visitRows(table, name, visit));
}

/** A getter on an input row may cancel the operation synchronously. */
export interface ReadSignal {
  throwIfAborted(): void;
}

/** A getter can revoke the graph before the next field is touched. */
export function afterRead<T>(value: T, signal?: ReadSignal): T {
  signal?.throwIfAborted();
  return value;
}

/** Nested fields and port tables spend the same slice as their owning rows. */
export class ReadBudget {
  private remaining = 2048;

  constructor(readonly signal: ReadSignal | undefined = undefined) {}

  spent(): boolean {
    if (--this.remaining) {
      return false;
    }
    this.remaining = 2048;
    return true;
  }
}

export function tableSize(table: readonly unknown[], name: string, signal?: ReadSignal): number {
  signal?.throwIfAborted();
  if (!Array.isArray(table)) {
    throw new RangeError(`Invalid table: ${name}`);
  }
  return afterRead(table.length, signal);
}

function readIndex<T>(rows: readonly T[], index: number, signal?: ReadSignal): T | undefined {
  // Even an ownership check may call the input's getOwnPropertyDescriptor trap.
  return afterRead(Object.hasOwn(rows, index), signal) ? afterRead(rows[index], signal) : undefined;
}

export function readRow<T>(
  rows: readonly T[],
  index: number,
  name: string,
  signal?: ReadSignal,
): T {
  const row = readIndex(rows, index, signal);
  if (!row || typeof row !== 'object') {
    throw new RangeError(`Invalid row: ${name}[${index}]`);
  }
  return row;
}

export function* visitRows<T>(
  table: readonly T[],
  name: string,
  visit: (row: T, index: number) => void | Generator<void>,
  budget: ReadBudget = new ReadBudget(),
): Generator<void> {
  const { signal } = budget;
  const count = tableSize(table, name, signal);
  for (let i = 0; i < count; i++) {
    if (budget.spent()) {
      yield;
      signal?.throwIfAborted();
    }
    const steps = visit(readRow<T>(table, i, name, signal), i);
    signal?.throwIfAborted();
    if (steps) {
      yield* steps;
    }
  }
}

export function unique<T>(map: Map<string, T>, id: string, value: T, field: string): void {
  checkId(id, field);
  if (map.has(id)) {
    throw new Error(`Duplicate ${field}: ${id}`);
  }
  map.set(id, value);
}

/** Capture the rows before a later input getter can change a port used by a route. */
export function* readPortSteps(
  ports: readonly Port[],
  owner: string,
  budget: ReadBudget,
): Generator<void, Port[]> {
  const { signal } = budget;
  const rows: Port[] = [];
  yield* visitRows(
    ports,
    `ports of ${owner}`,
    (port) => {
      const id = afterRead(port.id, signal);
      const side = afterRead(port.side, signal);
      const u = afterRead(port.u, signal);
      const v = afterRead(port.v, signal);
      const z = afterRead(port.z, signal);
      rows.push({ id, side, u, v, z });
    },
    budget,
  );
  return rows;
}

export function indexPorts(
  ports: readonly Port[] | undefined,
  u: number,
  v: number,
  owner: string,
): Map<string, Port> {
  return drain(indexPortSteps(ports, u, v, owner, new ReadBudget()));
}

export function indexPortSteps(
  ports: readonly Port[] | undefined,
  u: number,
  v: number,
  owner: string,
  budget: ReadBudget,
  height?: number,
): Generator<void, Map<string, Port>> {
  return portNameSteps(ports, owner, budget, (p) => {
    checkPort(p, u, v, owner);
    if (height !== undefined) {
      checkPortHeight(p, height, owner);
    }
  });
}

export function* portNameSteps(
  ports: readonly Port[] | undefined,
  owner: string,
  budget: ReadBudget,
  validate?: (port: Port) => void,
): Generator<void, Map<string, Port>> {
  const byId = new Map<string, Port>();
  if (ports === undefined) {
    return byId;
  }
  const { signal } = budget;
  const name = `ports of ${owner}`;
  const count = tableSize(ports, name, signal);
  for (let i = 0; i < count; i++) {
    if (budget.spent()) {
      yield;
      signal?.throwIfAborted();
    }
    const port = readRow(ports, i, name, signal);
    const id = afterRead(port.id, signal);
    checkId(id, `port.id of ${owner}`);
    if (byId.has(id)) {
      throw new Error(`Duplicate port ${owner}/${id}`);
    }
    validate?.(port);
    byId.set(id, port);
  }
  return byId;
}

function checkPortHeight(p: Port, height: number, owner: string): void {
  if (p.z > height) {
    throw new Error(`Port above heightEnvelope: ${owner}/${p.id}`);
  }
}

export function checkPort(p: Port, u: number, v: number, owner: string): void {
  const onFace =
    (p.side === 'uMin' && p.u === 0) ||
    (p.side === 'uMax' && p.u === u) ||
    (p.side === 'vMin' && p.v === 0) ||
    (p.side === 'vMax' && p.v === v);
  if (
    !onFace ||
    !Number.isFinite(p.u) ||
    !Number.isFinite(p.v) ||
    !Number.isFinite(p.z) ||
    !(p.u >= 0 && p.u <= u && p.v >= 0 && p.v <= v && p.z >= 0)
  ) {
    throw new Error(`Invalid coordinates or side of port ${owner}/${p.id}`);
  }
}

/** A parent walk per unvisited chain gives a parent-first order without recursive calls. */
function* parentOrder(
  containers: Map<string, Container>,
  budget: ReadBudget,
): Generator<void, string[]> {
  const ordered: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const chain: string[] = [];
  for (const start of containers.keys()) {
    let id: string | null = start;
    while (id !== null) {
      if (budget.spent()) {
        yield;
      }
      const current = state.get(id);
      if (current === 'done') {
        break;
      }
      if (current === 'visiting') {
        throw new Error(`Container cycle at ${id}`);
      }
      const container: Container | undefined = containers.get(id);
      if (!container) {
        throw new Error(`Unknown parent container: ${id}`);
      }
      state.set(id, 'visiting');
      chain.push(id);
      id = container.parentId;
    }
    while (chain.length) {
      if (budget.spent()) {
        yield;
      }
      const member = chain.pop()!;
      ordered.push(member);
      state.set(member, 'done');
    }
  }
  return ordered;
}

type Owners = Map<string, Map<string, Port>>;

export function isPhysicalSpan(value: unknown): value is number {
  return typeof value === 'number' && Math.fround(value) > 0 && value <= 0xffff_ffff;
}

/** Both local GPU endpoints and either order of world-space addition must resolve the interval. */
export function isDistinctSpan(origin: number, local: number, span: number): boolean {
  const start = origin + local;
  return (
    isPhysicalSpan(span) &&
    Math.fround(local + Math.fround(span)) > local &&
    start + span > start &&
    origin + (local + span) > start
  );
}

/** Capture indexed values once. A caller's tuple may have getters or a custom iterator. */
export function readFootprint(
  footprint: Footprint | undefined,
  id: string,
  out: { spanU: number; spanV: number },
  signal?: ReadSignal,
): void {
  if (footprint === undefined) {
    out.spanU = 1;
    out.spanV = 1;
    return;
  }
  if (!Array.isArray(footprint) || afterRead(footprint.length, signal) !== 2) {
    throw new Error(`Invalid footprint of ${id}`);
  }
  const spanU: unknown = readIndex(footprint, 0, signal);
  if (!isPhysicalSpan(spanU)) {
    throw new Error(`Invalid footprint spanU of ${id}`);
  }
  const spanV: unknown = readIndex(footprint, 1, signal);
  if (!isPhysicalSpan(spanV)) {
    throw new Error(`Invalid footprint spanV of ${id}`);
  }
  out.spanU = spanU;
  out.spanV = spanV;
}

function* indexEdges(
  edges: readonly Edge[],
  owners: Owners,
  visit: (edge: Edge) => void,
  budget: ReadBudget,
): Generator<void, Map<string, number>> {
  function checkEnd(end: EdgeEnd, edgeId: string, field: 'source' | 'target'): EdgeEnd {
    if (!end || typeof end !== 'object') {
      throw new Error(`Invalid edge endpoint ${field} of ${edgeId}`);
    }
    const { entityId, portId } = end;
    const ports = owners.get(entityId);
    if (!ports || (portId !== undefined && !ports.has(portId))) {
      throw new Error(`Unknown edge endpoint ${field} of ${edgeId}`);
    }
    return portId === undefined ? { entityId } : { entityId, portId };
  }
  const edgeIndices = new Map<string, number>();
  const count = tableSize(edges, 'edges');
  for (let index = 0; index < count; index++) {
    if (budget.spent()) {
      yield;
    }
    const { id, source, target, directed, weight, metadata } = readRow(edges, index, 'edges');
    unique(edgeIndices, id, index, 'edge.id');
    if (typeof directed !== 'boolean') {
      throw new Error(`Invalid directed flag: ${id}`);
    }
    if (weight !== undefined) {
      finite(weight, 'edge.weight');
    }
    visit({
      id,
      source: checkEnd(source, id, 'source'),
      target: checkEnd(target, id, 'target'),
      directed,
      ...(weight === undefined ? {} : { weight }),
      ...(metadata === undefined
        ? {}
        : { metadata: yield* copyAttributeSteps(metadata, true, budget) }),
    });
  }
  return edgeIndices;
}

export function emptyBounds(): MutableBounds {
  return {
    minU: Infinity,
    minV: Infinity,
    minZ: Infinity,
    maxU: -Infinity,
    maxV: -Infinity,
    maxHeightZ: -Infinity,
  };
}

export interface SceneIndex {
  readonly containers: Container[];
  readonly sources: Node[];
  readonly nodes: PackedNode[];
  readonly landmarks: PackedLandmark[];
  readonly parentFirst: string[];
  readonly primary: Map<string, number>;
  readonly placements: Map<string, Pick<Placement, 'u' | 'v' | 'baseZ' | 'heightEnvelope'>>;
  readonly fragments: (PackedFragment & { readonly ports: readonly Port[] })[];
  readonly edges: Edge[];
  readonly ports: Owners;
  readonly edgeIndices: Map<string, number>;
}

export function* indexScene(scene: PlacedScene): Generator<void, SceneIndex> {
  const budget = new ReadBudget();
  const containers = new Map<string, Container>();
  const owners = new Map<string, Map<string, Port>>();
  const ports: Owners = new Map();
  const emptyNames = new Map<string, Port>();
  function addOwner(id: string, names: Map<string, Port>): void {
    unique(owners, id, names, 'entity ID');
    if (names.size) {
      ports.set(id, names);
    }
  }
  yield* visitRows(
    scene.containers,
    'containers',
    ({ id, parentId }) => {
      unique(containers, id, { id, parentId }, 'container.id');
    },
    budget,
  );
  const parentFirst = yield* parentOrder(containers, budget);
  const primary = new Map<string, number>();
  const fragmentOwners = new Map<string, string>();
  const fragments: SceneIndex['fragments'] = [];
  yield* visitRows(
    scene.fragments,
    'fragments',
    function* (f, index) {
      const { fragmentId, logicalContainerId, role, spatialHostId, u, v, spanU, spanV } = f;
      unique(fragmentOwners, fragmentId, logicalContainerId, 'fragmentId');
      const container = containers.get(logicalContainerId);
      if (
        !container ||
        role !== 'primary' ||
        spatialHostId !== (container.parentId ?? container.id)
      ) {
        throw new Error(`Invalid primary fragment or host: ${fragmentId}`);
      }
      unique(primary, container.id, index, 'primary of container');
      const source = f.ports;
      const rows = source === undefined ? [] : yield* readPortSteps(source, container.id, budget);
      addOwner(
        container.id,
        rows.length ? yield* indexPortSteps(rows, spanU, spanV, container.id, budget) : emptyNames,
      );
      fragments.push({
        fragmentId,
        logicalContainerId,
        role,
        spatialHostId,
        u,
        v,
        spanU,
        spanV,
        ports: rows,
        bounds: emptyBounds(),
      });
    },
    budget,
  );
  const containerRows: Container[] = [];
  for (const container of containers.values()) {
    if (budget.spent()) {
      yield;
    }
    if (!primary.has(container.id)) {
      throw new Error(`Missing primary fragment for ${container.id}`);
    }
    containerRows.push(container);
  }

  // Keep the checked owner in the output record before any object footprint is evaluated.
  const objects = new Map<string, string>();
  // A second table lookup could pair the checked ID with another row's footprint.
  const sources: Node[] = [];
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  function* addObjects<T extends Node>(
    table: readonly T[],
    name: string,
    readKind?: (node: T) => string,
  ): Generator<void> {
    const count = tableSize(table, name);
    for (let i = 0; i < count; i++) {
      if (budget.spent()) {
        yield;
      }
      const node = readRow(table, i, name);
      let kind: string | undefined;
      if (readKind) {
        kind = readKind(node);
        checkId(kind, 'landmark.kind');
      }
      const { id, containerId } = node;
      if (!containers.has(containerId)) {
        throw new Error(`Unknown container for ${id}`);
      }
      const source = node.ports;
      const rows = source === undefined ? [] : yield* readPortSteps(source, id, budget);
      addOwner(id, rows.length ? yield* portNameSteps(rows, id, budget) : emptyNames);
      objects.set(id, containerId);
      sources.push(node);
      const attributes = node.attributes;
      const record = {
        id,
        containerId,
        ports: rows,
        attributes:
          attributes === undefined ? {} : yield* copyAttributeSteps(attributes, false, budget),
      };
      if (kind === undefined) {
        nodes.push(record);
      } else {
        landmarks.push({ ...record, kind });
      }
    }
  }
  yield* addObjects(scene.nodes, 'nodes');
  yield* addObjects(scene.landmarks, 'landmarks', (node) => node.kind);
  const placements: SceneIndex['placements'] = new Map();
  yield* visitRows(scene.placements, 'placements', (p) => {
    const { entityId, fragmentId } = p;
    const containerId = objects.get(entityId);
    if (containerId === undefined || fragmentOwners.get(fragmentId) !== containerId) {
      throw new Error(`Invalid placement of ${entityId} in ${fragmentId}`);
    }
    // Routed ports and object geometry must use the same world coordinates.
    const placement = ports.has(entityId)
      ? { u: p.u, v: p.v, baseZ: p.baseZ, heightEnvelope: p.heightEnvelope }
      : p;
    unique(placements, entityId, placement, 'placement');
  });
  for (const id of objects.keys()) {
    if (budget.spent()) {
      yield;
    }
    if (!placements.has(id)) {
      throw new Error(`Missing placement for ${id}`);
    }
  }

  const edges: Edge[] = [];
  const edgeIndices = yield* indexEdges(scene.edges, owners, (edge) => edges.push(edge), budget);
  return {
    containers: containerRows,
    sources,
    nodes,
    landmarks,
    parentFirst,
    primary,
    placements,
    fragments,
    edges,
    ports,
    edgeIndices,
  };
}

export function verticalExtent(
  id: string,
  ports: readonly Port[] | undefined,
  base: number,
  height: number,
): {
  top: number;
  baseZ: number;
  heightEnvelope: number;
  localTop: number;
} {
  finite(base, 'baseZ');
  finite(height, 'heightEnvelope');
  const top = finite(base + height, 'object top');
  if (base < 0 || height < 0 || (height > 0 && top <= base)) {
    throw new Error(`Invalid vertical extent (heightEnvelope) of ${id}`);
  }
  const baseZ = finite(Math.fround(base), 'chunk-local coordinate');
  const heightEnvelope = finite(Math.fround(height), 'heightEnvelope');
  const localTop = finite(Math.fround(baseZ + heightEnvelope), 'local top');
  if (height > 0 && !(localTop > baseZ)) {
    throw new Error(`Collapsed height of ${id}`);
  }
  for (const port of ports ?? []) {
    checkPortHeight(port, height, id);
  }
  return { top, baseZ, heightEnvelope, localTop };
}
