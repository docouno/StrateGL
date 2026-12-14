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
): void {
  if (!Array.isArray(table)) {
    throw new Error(`Invalid table: ${name}`);
  }
  const count = table.length;
  for (let i = 0; i < count; i++) {
    const row = Object.hasOwn(table, i) ? (table[i] as T | undefined) : undefined;
    if (row === null || typeof row !== 'object') {
      throw new Error(`Invalid row: ${name}[${i}]`);
    }
    visit(row, i);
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
): readonly Port[] | undefined {
  if (ports === undefined) {
    return undefined;
  }
  const rows: Port[] = [];
  forEachRow(ports, `ports of ${owner}`, ({ id, side, u, v, z }) => {
    rows.push({ id, side, u, v, z });
  });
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
export function parentOrder(parents: ReadonlyMap<string, string | null>): string[] {
  const ordered: string[] = [];
  const done = new Set<string>();
  const chain: string[] = [];
  const visiting = new Set<string>();
  for (const start of parents.keys()) {
    if (done.has(start)) {
      continue;
    }
    let id: string | null = start;
    while (id !== null && !done.has(id)) {
      if (visiting.has(id)) {
        throw new Error(`Container cycle at ${id}`);
      }
      const parent = parents.get(id);
      if (parent === undefined) {
        throw new Error(`Unknown parent container: ${id}`);
      }
      visiting.add(id);
      chain.push(id);
      id = parent;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const member = chain[i]!;
      ordered.push(member);
      done.add(member);
    }
    visiting.clear();
    chain.length = 0;
  }
  return ordered;
}

export type PortOwners = ReadonlyMap<string, ReadonlyMap<string, Port>>;

function checkEdgeEnd(
  end: EdgeEnd,
  owners: PortOwners,
  edgeId: string,
  field: 'source' | 'target',
): EdgeEnd {
  if (!end || typeof end !== 'object') {
    throw new RangeError(`Invalid edge endpoint ${field} of ${edgeId}`);
  }
  const { entityId, portId } = end;
  const ports = owners.get(entityId);
  if (!ports || (portId !== undefined && !ports.has(portId))) {
    throw new RangeError(`Unknown edge endpoint ${field} of ${edgeId}`);
  }
  return portId === undefined ? { entityId } : { entityId, portId };
}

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
): void {
  if (footprint === undefined) {
    out.spanU = 1;
    out.spanV = 1;
    return;
  }
  if (!Array.isArray(footprint) || footprint.length !== 2) {
    throw new Error(`Invalid footprint of ${id}`);
  }
  const spanU: unknown = Object.hasOwn(footprint, 0) ? footprint[0] : undefined;
  if (!isPhysicalSpan(spanU)) {
    throw new Error(`Invalid footprint spanU of ${id}`);
  }
  const spanV: unknown = Object.hasOwn(footprint, 1) ? footprint[1] : undefined;
  if (!isPhysicalSpan(spanV)) {
    throw new Error(`Invalid footprint spanV of ${id}`);
  }
  out.spanU = spanU;
  out.spanV = spanV;
}

export function indexEdges(
  edges: readonly Edge[],
  owners: PortOwners,
  visit: (edge: Edge) => void,
): Map<string, number> {
  const edgeIndices = new Map<string, number>();
  forEachRow(edges, 'edges', ({ id, source, target, directed, weight, metadata }, index) => {
    unique(edgeIndices, id, index, 'edge.id');
    if (typeof directed !== 'boolean') {
      throw new Error(`Invalid directed flag: ${id}`);
    }
    if (weight !== undefined) {
      finite(weight, 'edge.weight');
    }
    visit({
      id,
      source: checkEdgeEnd(source, owners, id, 'source'),
      target: checkEdgeEnd(target, owners, id, 'target'),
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
  readonly parents: Map<string, string | null>;
  readonly sources: Node[];
  readonly nodes: PackedNode[];
  readonly landmarks: PackedLandmark[];
  readonly parentFirst: string[];
  readonly primary: Map<string, number>;
  readonly placements: Map<string, Pick<Placement, 'u' | 'v' | 'baseZ' | 'heightEnvelope'>>;
  readonly fragments: (PackedFragment & { readonly ports: readonly Port[] })[];
  readonly edges: Edge[];
  readonly ports: Map<string, Map<string, Port>>;
  readonly edgeIndices: Map<string, number>;
}

export function indexScene(scene: PlacedScene): SceneIndex {
  const containers: Container[] = [];
  const parents = new Map<string, string | null>();
  const owners = new Map<string, Map<string, Port>>();
  const ports = new Map<string, Map<string, Port>>();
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
  forEachRow(scene.containers, 'containers', ({ id, parentId }) => {
    unique(parents, id, parentId, 'container.id');
    containers.push({ id, parentId });
  });
  const parentFirst = parentOrder(parents);
  const primary = new Map<string, number>();
  const fragmentOwners = new Map<string, string>();
  const fragments: SceneIndex['fragments'] = [];
  forEachRow(scene.fragments, 'fragments', (f, index) => {
    const { fragmentId, logicalContainerId, role, spatialHostId, u, v, spanU, spanV } = f;
    unique(fragmentOwners, fragmentId, logicalContainerId, 'fragmentId');
    const parentId = parents.get(logicalContainerId);
    if (
      parentId === undefined ||
      role !== 'primary' ||
      spatialHostId !== (parentId ?? logicalContainerId)
    ) {
      throw new Error(`Invalid primary fragment or host: ${fragmentId}`);
    }
    unique(primary, logicalContainerId, index, 'primary of container');
    const rows = addOwner(logicalContainerId, f.ports);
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
  for (const id of parents.keys()) {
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
    if (!parents.has(containerId)) {
      throw new Error(`Unknown container for ${id}`);
    }
    const rows = addOwner(id, node.ports);
    objects.set(id, containerId);
    sources.push(node);
    return { id, containerId, ports: rows, attributes: copyAttributes(node.attributes) };
  }
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  forEachRow(scene.nodes, 'nodes', (node) => nodes.push(addObject(node)));
  forEachRow(scene.landmarks, 'landmarks', (landmark) => {
    const { kind } = landmark;
    checkId(kind, 'landmark.kind');
    landmarks.push({ ...addObject(landmark), kind });
  });
  const placements: SceneIndex['placements'] = new Map();
  forEachRow(scene.placements, 'placements', (p) => {
    const { entityId, fragmentId } = p;
    const containerId = objects.get(entityId);
    if (containerId === undefined || fragmentOwners.get(fragmentId) !== containerId) {
      throw new Error(`Invalid placement of ${entityId} in ${fragmentId}`);
    }
    // Capture placement coordinates once so later readers cannot observe a mutated getter.
    const placement = { u: p.u, v: p.v, baseZ: p.baseZ, heightEnvelope: p.heightEnvelope };
    unique(placements, entityId, placement, 'placement');
  });
  for (const id of objects.keys()) {
    if (!placements.has(id)) {
      throw new Error(`Missing placement for ${id}`);
    }
  }

  const edges: Edge[] = [];
  const edgeIndices = indexEdges(scene.edges, owners, (edge) => edges.push(edge));
  return {
    containers,
    parents,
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
