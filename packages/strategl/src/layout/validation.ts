import { drain } from './steps.js';
import { finite } from '../finite.js';
import { fitsVolumeExtent } from '../render/limits.js';
import { copyAttributeSteps } from './attributes.js';
import type {
  Container,
  Edge,
  EdgeEnd,
  Footprint,
  Landmark,
  Node,
  PlacedScene,
  Placement,
  Port,
} from './model.js';
import type { PackedFragment, PackedLandmark, PackedNode } from './snapshot.js';
import type { MutableBounds } from './validate-snapshot.js';

export function checkId(id: string, field: string): void {
  if (typeof id !== 'string' || id.length === 0) {
    throw new RangeError(`Invalid ${field}: expected a nonempty ID`);
  }
}

export function uint32(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`Invalid Uint32 ${field}`);
  }
  return value;
}

/** Tables are dense. A hole must not silently skip a row or pick up an inherited value. */
export function forEachRow<T>(
  table: readonly T[],
  name: string,
  visit: (row: T, index: number) => void,
): void {
  const count = tableSize(table, name);
  for (let i = 0; i < count; i++) {
    visit(readRow<T>(table, i, name), i);
  }
}

/** Rows, nested fields and batches share one cooperative slice. */
export class ReadBudget {
  private left = 2048;

  get remaining(): number {
    return this.left;
  }

  spent(cost = 1): boolean {
    this.left -= cost;
    if (this.left > 0) {
      return false;
    }
    this.left = 2048;
    return true;
  }
}

export function tableSize(table: readonly unknown[], name: string): number {
  if (!Array.isArray(table)) {
    throw new RangeError(`Invalid table: ${name}`);
  }
  return table.length;
}

function readIndex<T>(rows: readonly T[], index: number): T | undefined {
  return Object.hasOwn(rows, index) ? rows[index] : undefined;
}

export function readRow<T>(rows: readonly T[], index: number, name: string): T {
  const row = readIndex(rows, index);
  if (!row || typeof row !== 'object') {
    throw new RangeError(`Invalid row: ${name}[${index}]`);
  }
  return row;
}

export function unique<T>(map: Map<string, T>, id: string, value: T, field: string): void {
  checkId(id, field);
  if (map.has(id)) {
    throw new RangeError(`Duplicate ${field}: ${id}`);
  }
  map.set(id, value);
}

/** Capture port fields as plain records. */
export function* readPortSteps(
  ports: readonly Port[],
  owner: string,
  budget?: ReadBudget,
): Generator<void, Port[]> {
  const count = tableSize(ports, `ports of ${owner}`);
  const rows: Port[] = [];
  for (let i = 0; i < count; i++) {
    if (budget?.spent()) {
      yield;
    }
    const { id, side, u, v, z } = readRow<Port>(ports, i, `ports of ${owner}`);
    rows.push({ id, side, u, v, z });
  }
  return rows;
}

export function indexPorts(
  ports: readonly Port[] | undefined,
  u: number,
  v: number,
  owner: string,
): Map<string, Port> {
  return drain(indexPortSteps(ports, u, v, owner));
}

export function indexPortSteps(
  ports: readonly Port[] | undefined,
  u: number,
  v: number,
  owner: string,
  budget?: ReadBudget,
  height?: number,
): Generator<void, Map<string, Port>> {
  return portNameSteps(ports, owner, budget, (p, id) => checkPort(p, u, v, owner, height, id));
}

export function* validatePortSteps(
  ports: readonly Port[] | undefined,
  u: number,
  v: number,
  owner: string,
  budget?: ReadBudget,
  maxZ?: number,
  envelopeZ?: number,
): Generator<void> {
  if (ports === undefined) {
    return;
  }
  const name = `ports of ${owner}`;
  const count = tableSize(ports, name);
  let seen: Set<string> | undefined;
  let firstId: string | undefined;
  for (let i = 0; i < count; i++) {
    if (budget?.spent()) {
      yield;
    }
    const port = readRow(ports, i, name);
    const id = port.id;
    checkId(id, `port.id of ${owner}`);
    if (i === 0) {
      firstId = id;
    } else if (i === 1) {
      if (id === firstId) {
        throw new RangeError(`Duplicate port ${owner}/${id}`);
      }
      if (count > 2) {
        seen = new Set([firstId!, id]);
      }
    } else {
      if (seen!.has(id)) {
        throw new RangeError(`Duplicate port ${owner}/${id}`);
      }
      seen!.add(id);
    }
    const { side, u: pu, v: pv, z: pz } = port;
    if (!onPortFace(side, pu, pv, pz, u, v)) {
      throw new RangeError(`Invalid coordinates or side of port ${owner}/${id}`);
    }
    if (
      (maxZ !== undefined && pz > maxZ) ||
      (envelopeZ !== undefined && Math.fround(pz) > envelopeZ)
    ) {
      throw new RangeError(`Port above heightEnvelope: ${owner}/${id}`);
    }
  }
}

export function* portNameSteps(
  ports: readonly Port[] | undefined,
  owner: string,
  budget?: ReadBudget,
  validate?: (port: Port, id: string) => Port | void,
): Generator<void, Map<string, Port>> {
  const byId = new Map<string, Port>();
  if (ports === undefined) {
    return byId;
  }
  const name = `ports of ${owner}`;
  const count = tableSize(ports, name);
  for (let i = 0; i < count; i++) {
    if (budget?.spent()) {
      yield;
    }
    const port = readRow(ports, i, name);
    const id = port.id;
    checkId(id, `port.id of ${owner}`);
    if (byId.has(id)) {
      throw new RangeError(`Duplicate port ${owner}/${id}`);
    }
    // Names alone need no second copy. Geometry consumers supply a capture
    // callback for host records or pass ports they have already captured.
    byId.set(id, validate?.(port, id) ?? port);
  }
  return byId;
}

function onPortFace(
  side: Port['side'],
  pu: number,
  pv: number,
  pz: number,
  u: number,
  v: number,
): boolean {
  return (
    Number.isFinite(u) &&
    Number.isFinite(v) &&
    Number.isFinite(pu) &&
    Number.isFinite(pv) &&
    Number.isFinite(pz) &&
    pu >= 0 &&
    pu <= u &&
    pv >= 0 &&
    pv <= v &&
    pz >= 0 &&
    fitsVolumeExtent(pz) &&
    ((side === 'uMin' && pu === 0) ||
      (side === 'uMax' && pu === u) ||
      (side === 'vMin' && pv === 0) ||
      (side === 'vMax' && pv === v))
  );
}

export function checkPort(
  p: Port,
  u: number,
  v: number,
  owner: string,
  height?: number,
  knownId?: string,
): Port {
  const id = knownId ?? p.id;
  const { side, u: pu, v: pv, z: pz } = p;
  if (!onPortFace(side, pu, pv, pz, u, v)) {
    throw new RangeError(`Invalid coordinates or side of port ${owner}/${id}`);
  }
  if (height !== undefined && pz > height) {
    throw new RangeError(`Port above heightEnvelope: ${owner}/${id}`);
  }
  return { id, side, u: pu, v: pv, z: pz };
}

/** A parent walk per unvisited chain gives a parent-first order without recursive calls. */
export function parentOrder(parents: ReadonlyMap<string, string | null>): string[] {
  const ordered: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const chain: string[] = [];
  for (const start of parents.keys()) {
    let id: string | null = start;
    while (id !== null) {
      const current = state.get(id);
      if (current === 'done') {
        break;
      }
      if (current === 'visiting') {
        throw new RangeError(`Container cycle at ${id}`);
      }
      const parent = parents.get(id);
      if (parent === undefined) {
        throw new RangeError(`Unknown parent container: ${id}`);
      }
      state.set(id, 'visiting');
      chain.push(id);
      id = parent;
    }
    while (chain.length) {
      const member = chain.pop()!;
      ordered.push(member);
      state.set(member, 'done');
    }
  }
  return ordered;
}

type EdgeOwners = Pick<SceneIndex, 'primary' | 'placements' | 'ports'>;

function checkEdgeEnd(
  end: EdgeEnd,
  owners: EdgeOwners,
  edgeId: string,
  field: 'source' | 'target',
): EdgeEnd {
  if (!end || typeof end !== 'object') {
    throw new RangeError(`Invalid edge endpoint ${field} of ${edgeId}`);
  }
  const { entityId, portId } = end;
  if (
    (!owners.placements.has(entityId) && !owners.primary.has(entityId)) ||
    (portId !== undefined && !owners.ports.get(entityId)?.has(portId))
  ) {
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

/** Read and validate a dense 2-element footprint tuple. */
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
    throw new RangeError(`Invalid footprint of ${id}`);
  }
  const spanU: unknown = readIndex(footprint, 0);
  if (!isPhysicalSpan(spanU)) {
    throw new RangeError(`Invalid footprint spanU of ${id}`);
  }
  const spanV: unknown = readIndex(footprint, 1);
  if (!isPhysicalSpan(spanV)) {
    throw new RangeError(`Invalid footprint spanV of ${id}`);
  }
  out.spanU = spanU;
  out.spanV = spanV;
}

function indexEdges(
  edges: readonly Edge[],
  owners: EdgeOwners,
  visit: (edge: Edge) => void,
): Map<string, number> {
  const edgeIndices = new Map<string, number>();
  const count = tableSize(edges, 'edges');
  for (let index = 0; index < count; index++) {
    const edge = readRow(edges, index, 'edges');
    const { id, directed, weight } = edge;
    unique(edgeIndices, id, index, 'edge.id');
    if (typeof directed !== 'boolean') {
      throw new RangeError(`Invalid directed flag: ${id}`);
    }
    if (weight !== undefined) {
      finite(weight, 'edge.weight');
    }
    const source = checkEdgeEnd(edge.source, owners, id, 'source');
    const target = checkEdgeEnd(edge.target, owners, id, 'target');
    const metadata = edge.metadata;
    visit({
      id,
      source,
      target,
      directed,
      ...(weight === undefined ? {} : { weight }),
      ...(metadata === undefined ? {} : { metadata: drain(copyAttributeSteps(metadata, true)) }),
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
  readonly parents: Map<string, string | null>;
  readonly nodes: PackedNode[];
  readonly landmarks: PackedLandmark[];
  readonly parentFirst: string[];
  readonly primary: Map<string, number>;
  readonly placements: Map<
    string,
    Pick<Placement, 'u' | 'v' | 'baseZ' | 'heightEnvelope'> & {
      readonly containerId: string;
      claimed: boolean;
      spanU: number;
      spanV: number;
    }
  >;
  readonly fragments: (PackedFragment & { readonly ports: readonly Port[] })[];
  readonly edges: Edge[];
  readonly ports: Map<string, Map<string, Port>>;
  readonly edgeIndices: Map<string, number>;
}

// Only a fixed record in a stored table can wait until all owners and
// static paths are captured. A computed table or row may be a temporary view.
function hasLazySize(node: Node): boolean {
  return (
    'footprint' in node &&
    !!Object.getOwnPropertyDescriptor(node, 'footprint')?.get &&
    Object.getOwnPropertyDescriptor(node, 'id')?.value !== undefined &&
    Object.getOwnPropertyDescriptor(node, 'containerId')?.value !== undefined
  );
}

export function indexScene(scene: PlacedScene, deferredSizes?: Map<string, Node>): SceneIndex {
  const containers: Container[] = [];
  const parents = new Map<string, string | null>();
  const ports = new Map<string, Map<string, Port>>();
  forEachRow(scene.containers, 'containers', ({ id, parentId }) => {
    if (parentId !== null) {
      checkId(parentId, 'container.parentId');
    }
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
      throw new RangeError(`Invalid primary fragment or host: ${fragmentId}`);
    }
    unique(primary, logicalContainerId, index, 'primary of container');
    finite(spanU, 'ground width');
    finite(spanV, 'ground depth');
    const source = f.ports;
    const rows = source === undefined ? [] : drain(readPortSteps(source, logicalContainerId));
    if (rows.length) {
      ports.set(logicalContainerId, drain(indexPortSteps(rows, spanU, spanV, logicalContainerId)));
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
      throw new RangeError(`Missing primary fragment for ${id}`);
    }
  }

  // The placement owns the checked dimensions used by both routing and packing.
  const placements: SceneIndex['placements'] = new Map();
  forEachRow(scene.placements, 'placements', (p) => {
    const { entityId, fragmentId, u, v, baseZ, heightEnvelope } = p;
    checkId(entityId, 'placement.entityId');
    checkId(fragmentId, 'placement.fragmentId');
    const containerId = fragmentOwners.get(fragmentId);
    if (containerId === undefined) {
      throw new RangeError(`Invalid placement of ${entityId} in ${fragmentId}`);
    }
    const placement = {
      containerId,
      u,
      v,
      baseZ,
      heightEnvelope,
      claimed: false,
      spanU: 1,
      spanV: 1,
    };
    unique(placements, entityId, placement, 'placement');
  });

  const sources = new Map<Node, string>();
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  for (const name of ['nodes', 'landmarks'] as const) {
    // Look before reading. A getter can cache the row or table on first use.
    const field = deferredSizes && Object.getOwnPropertyDescriptor(scene, name);
    const table = scene[name];
    const count = tableSize(table, name);
    const pending = field?.value === table ? deferredSizes : undefined;
    for (let i = 0; i < count; i++) {
      const slot = pending && Object.getOwnPropertyDescriptor(table, i);
      const node = readRow(table, i, name);
      const previous = sources.get(node);
      if (previous !== undefined) {
        throw new RangeError(`Changed source identity for ${previous}`);
      }
      const deferred = pending && slot?.value === node && hasLazySize(node);
      const { id, containerId } = node;
      let kind: string | undefined;
      if (name === 'landmarks') {
        kind = (node as Landmark).kind;
        checkId(kind, 'landmark.kind');
      }
      checkId(id, 'entity ID');
      if (!parents.has(containerId)) {
        throw new RangeError(`Unknown container for ${id}`);
      }
      const placement = placements.get(id);
      if (!placement || placement.containerId !== containerId) {
        throw new RangeError(`Invalid placement of ${id}`);
      }
      if (placement.claimed || primary.has(id)) {
        throw new RangeError(`Duplicate entity ID: ${id}`);
      }
      placement.claimed = true;
      const source = node.ports;
      const rows = source === undefined ? [] : drain(readPortSteps(source, id));
      if (rows.length) {
        ports.set(id, drain(portNameSteps(rows, id)));
      }
      sources.set(node, id);
      if (deferred) {
        pending.set(id, node);
      } else {
        readFootprint(node.footprint, id, placement);
      }
      const attributes = node.attributes;
      const record = {
        id,
        containerId,
        ports: rows,
        attributes: attributes === undefined ? {} : drain(copyAttributeSteps(attributes, false)),
      };
      if (kind === undefined) {
        nodes.push(record);
      } else {
        landmarks.push({ ...record, kind });
      }
    }
  }
  // Each object claimed a distinct placement. Equal counts also rule out
  // stale placements before the table is used to resolve edge endpoints.
  if (placements.size !== sources.size) {
    throw new RangeError('Unexpected placement');
  }

  const edges: Edge[] = [];
  const edgeIndices = indexEdges(scene.edges, { primary, placements, ports }, (edge) =>
    edges.push(edge),
  );
  return {
    containers,
    parents,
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
    throw new RangeError(`Invalid vertical extent (heightEnvelope) of ${id}`);
  }
  const baseZ = finite(Math.fround(base), 'chunk-local coordinate');
  const heightEnvelope = finite(Math.fround(height), 'heightEnvelope');
  const localTop = finite(Math.fround(baseZ + heightEnvelope), 'local top');
  if (height > 0 && !(localTop > baseZ)) {
    throw new RangeError(`Collapsed height of ${id}`);
  }
  return { top, baseZ, heightEnvelope, localTop };
}
