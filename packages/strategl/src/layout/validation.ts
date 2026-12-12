import { drain } from './steps.js';
import { finite } from '../finite.js';
import { copyAttributes } from './attributes.js';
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
  visit: (row: T, index: number) => void,
  signal?: ReadSignal,
): void {
  drain(visitRows(table, name, visit, signal));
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

export function readRow<T>(
  rows: readonly T[],
  index: number,
  name: string,
  signal?: ReadSignal,
): T {
  const row = Object.hasOwn(rows, index) ? afterRead(rows[index], signal) : undefined;
  if (!row || typeof row !== 'object') {
    throw new RangeError(`Invalid row: ${name}[${index}]`);
  }
  return row;
}

export function* visitRows<T>(
  table: readonly T[],
  name: string,
  visit: (row: T, index: number) => void,
  signal?: ReadSignal,
): Generator<void> {
  signal?.throwIfAborted();
  if (!Array.isArray(table)) {
    throw new RangeError(`Invalid table: ${name}`);
  }
  const count = afterRead(table.length, signal);
  for (let i = 0; i < count; i++) {
    if (i && !(i % 2048)) {
      yield;
      signal?.throwIfAborted();
    }
    visit(readRow<T>(table, i, name, signal), i);
    signal?.throwIfAborted();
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
export function readPorts(
  ports: readonly Port[] | undefined,
  owner: string,
  signal?: ReadSignal,
): readonly Port[] | undefined {
  signal?.throwIfAborted();
  if (ports === undefined) {
    return undefined;
  }
  const rows: Port[] = [];
  forEachRow(
    ports,
    `ports of ${owner}`,
    (port) => {
      const id = afterRead(port.id, signal);
      const { side, u, v, z } = port;
      rows.push({ id, side, u, v, z });
    },
    signal,
  );
  return rows;
}

export function indexPorts(
  ports: readonly Port[] | undefined,
  u: number,
  v: number,
  owner: string,
): Map<string, Port> {
  const byId = portNames(ports, owner);
  for (const p of byId.values()) {
    checkPort(p, u, v, owner);
  }
  return byId;
}

export function portNames(ports: readonly Port[] | undefined, owner: string): Map<string, Port> {
  const byId = new Map<string, Port>();
  forEachRow(ports === undefined ? [] : ports, `ports of ${owner}`, (p) => {
    checkId(p.id, `port.id of ${owner}`);
    if (byId.has(p.id)) {
      throw new Error(`Duplicate port ${owner}/${p.id}`);
    }
    byId.set(p.id, p);
  });
  return byId;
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
function parentOrder(containers: Map<string, Container>): string[] {
  const ordered: string[] = [];
  const done = new Set<string>();
  for (const start of containers.keys()) {
    let id: string | null = start;
    const chain = new Set<string>();
    while (id !== null && !done.has(id)) {
      if (chain.has(id)) {
        throw new Error(`Container cycle at ${id}`);
      }
      const container: Container | undefined = containers.get(id);
      if (!container) {
        throw new Error(`Unknown parent container: ${id}`);
      }
      chain.add(id);
      id = container.parentId;
    }
    for (const member of Array.from(chain).reverse()) {
      ordered.push(member);
      done.add(member);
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
  if (!Array.isArray(footprint) || footprint.length !== 2) {
    throw new Error(`Invalid footprint of ${id}`);
  }
  signal?.throwIfAborted();
  const spanU: unknown = Object.hasOwn(footprint, 0) ? afterRead(footprint[0], signal) : undefined;
  if (!isPhysicalSpan(spanU)) {
    throw new Error(`Invalid footprint spanU of ${id}`);
  }
  const spanV: unknown = Object.hasOwn(footprint, 1) ? afterRead(footprint[1], signal) : undefined;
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
  yield* visitRows(edges, 'edges', ({ id, source, target, directed, weight, metadata }, index) => {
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
      ...(metadata === undefined ? {} : { metadata: copyAttributes(metadata, true) }),
    });
  });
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
  const containers = new Map<string, Container>();
  const owners = new Map<string, Map<string, Port>>();
  const ports: Owners = new Map();
  const emptyNames = new Map<string, Port>();
  function addOwner(id: string, input: readonly Port[] | undefined): readonly Port[] {
    const rows = readPorts(input, id) ?? [];
    const names = rows.length ? portNames(rows, id) : emptyNames;
    unique(owners, id, names, 'entity ID');
    if (rows.length) {
      ports.set(id, names);
    }
    return rows;
  }
  yield* visitRows(scene.containers, 'containers', ({ id, parentId }) => {
    unique(containers, id, { id, parentId }, 'container.id');
  });
  const parentFirst = parentOrder(containers);
  const primary = new Map<string, number>();
  const fragmentOwners = new Map<string, string>();
  const fragments: SceneIndex['fragments'] = [];
  yield* visitRows(scene.fragments, 'fragments', (f, index) => {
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
    const rows = addOwner(container.id, f.ports);
    for (const port of rows) {
      checkPort(port, spanU, spanV, fragmentId);
    }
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
  });
  for (const id of containers.keys()) {
    if (!primary.has(id)) {
      throw new Error(`Missing primary fragment for ${id}`);
    }
  }

  // Keep the checked owner in the output record before any object footprint is evaluated.
  const objects = new Map<string, string>();
  // A second table lookup could pair the checked ID with another row's footprint.
  const sources: Node[] = [];
  function addObject(node: Node): PackedNode {
    const { id, containerId } = node;
    if (!containers.has(containerId)) {
      throw new Error(`Unknown container for ${id}`);
    }
    const rows = addOwner(id, node.ports);
    objects.set(id, containerId);
    sources.push(node);
    return { id, containerId, ports: rows, attributes: copyAttributes(node.attributes) };
  }
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  yield* visitRows(scene.nodes, 'nodes', (node) => nodes.push(addObject(node)));
  yield* visitRows(scene.landmarks, 'landmarks', (landmark) => {
    const { kind } = landmark;
    checkId(kind, 'landmark.kind');
    landmarks.push({ ...addObject(landmark), kind });
  });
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
    if (!placements.has(id)) {
      throw new Error(`Missing placement for ${id}`);
    }
  }

  const edges: Edge[] = [];
  const edgeIndices = yield* indexEdges(scene.edges, owners, (edge) => edges.push(edge));
  return {
    containers: [...containers.values()],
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
    if (port.z > height) {
      throw new Error(`Port above heightEnvelope: ${id}/${port.id}`);
    }
  }
  return { top, baseZ, heightEnvelope, localTop };
}
