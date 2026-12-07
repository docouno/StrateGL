import type { Container, EdgeEnd, Node, PlacedScene, Port, SpatialFragment } from './model.js';

export function checkId(id: string, field: string): void {
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error(`Invalid ${field}: expected a nonempty ID`);
  }
}

export function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Non-finite ${field}`);
  }
  return value;
}

export function uint32(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`Invalid Uint32 ${field}: ${value}`);
  }
  return value;
}

function unique<T>(map: Map<string, T>, id: string, value: T, field: string): void {
  checkId(id, field);
  if (map.has(id)) {
    throw new Error(`Duplicate ${field}: ${id}`);
  }
  map.set(id, value);
}

function portIds(ports: readonly Port[] = [], u: number, v: number, owner: string): Set<string> {
  const ids = new Set<string>();
  for (const p of ports) {
    checkId(p.id, 'port.id');
    if (ids.has(p.id)) {
      throw new Error(`Duplicate port ${owner}/${p.id}`);
    }
    const onFace =
      (p.side === 'uMin' && p.u === 0) ||
      (p.side === 'uMax' && p.u === u) ||
      (p.side === 'vMin' && p.v === 0) ||
      (p.side === 'vMax' && p.v === v);
    if (
      !onFace ||
      !Number.isFinite(p.u) ||
      !Number.isFinite(p.v) ||
      !(p.u >= 0 && p.u <= u && p.v >= 0 && p.v <= v && p.z >= 0) ||
      !Number.isFinite(p.z)
    ) {
      throw new Error(`Invalid coordinates or side of port ${owner}/${p.id}`);
    }
    ids.add(p.id);
  }
  return ids;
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

export interface SceneIndex {
  readonly parentFirst: string[];
  readonly primary: Map<string, number>;
  readonly placements: Map<string, PlacedScene['placements'][number]>;
  readonly edgeIndices: Map<string, number>;
}

export function indexScene(scene: PlacedScene): SceneIndex {
  const containers = new Map<string, Container>();
  const owners = new Map<string, Set<string>>();
  for (const c of scene.containers) {
    unique(containers, c.id, c, 'container.id');
    owners.set(c.id, new Set());
  }
  const parentFirst = parentOrder(containers);
  const primary = new Map<string, number>();
  const fragments = new Map<string, SpatialFragment>();
  scene.fragments.forEach((f, index) => {
    unique(fragments, f.fragmentId, f, 'fragmentId');
    const container = containers.get(f.logicalContainerId);
    if (
      !container ||
      f.role !== 'primary' ||
      f.spatialHostId !== (container.parentId ?? container.id)
    ) {
      throw new Error(`Invalid primary fragment or host: ${f.fragmentId}`);
    }
    unique(primary, container.id, index, 'primary of container');
    owners.set(container.id, portIds(f.ports, f.spanU, f.spanV, f.fragmentId));
  });
  for (const id of containers.keys()) {
    if (!primary.has(id)) {
      throw new Error(`Missing primary fragment for ${id}`);
    }
  }

  const objects = new Map<string, Node>();
  function addObject(node: Node): void {
    if (!containers.has(node.containerId)) {
      throw new Error(`Unknown container for ${node.id}`);
    }
    const footprint = node.footprint ?? [1, 1];
    if (
      footprint.length !== 2 ||
      !uint32(footprint[0], 'spanU') ||
      !uint32(footprint[1], 'spanV')
    ) {
      throw new Error(`Invalid footprint of ${node.id}`);
    }
    unique(owners, node.id, portIds(node.ports, ...footprint, node.id), 'entity ID');
    objects.set(node.id, node);
  }
  scene.nodes.forEach(addObject);
  for (const landmark of scene.landmarks) {
    checkId(landmark.kind, 'landmark.kind');
    addObject(landmark);
  }
  const placements: SceneIndex['placements'] = new Map();
  for (const p of scene.placements) {
    const node = objects.get(p.entityId);
    const fragment = fragments.get(p.fragmentId);
    if (!node || !fragment || fragment.logicalContainerId !== node.containerId) {
      throw new Error(`Invalid placement of ${p.entityId} in ${p.fragmentId}`);
    }
    unique(placements, p.entityId, p, 'placement');
  }
  for (const id of objects.keys()) {
    if (!placements.has(id)) {
      throw new Error(`Missing placement for ${id}`);
    }
  }

  function checkEnd(end: EdgeEnd): void {
    const ports = owners.get(end.entityId);
    if (!ports || (end.portId !== undefined && !ports.has(end.portId))) {
      throw new Error(`Unknown edge endpoint: ${end.entityId}/${end.portId ?? ''}`);
    }
  }
  const edgeIndices = new Map<string, number>();
  scene.edges.forEach((edge, index) => {
    unique(edgeIndices, edge.id, index, 'edge.id');
    checkEnd(edge.source);
    checkEnd(edge.target);
    if (typeof edge.directed !== 'boolean') {
      throw new Error(`Invalid directed flag: ${edge.id}`);
    }
    if (edge.weight !== undefined) {
      finite(edge.weight, 'edge.weight');
    }
  });
  const routed = new Set<string>();
  for (const route of scene.routes) {
    if (!edgeIndices.has(route.edgeId) || routed.has(route.edgeId)) {
      throw new Error(`Invalid route: ${route.edgeId}`);
    }
    routed.add(route.edgeId);
  }
  const corridors = new Set<string>();
  for (const c of scene.corridors) {
    checkId(c.id, 'corridor.id');
    if (corridors.has(c.id)) {
      throw new Error(`Duplicate corridor: ${c.id}`);
    }
    corridors.add(c.id);
  }
  return { parentFirst, primary, placements, edgeIndices };
}
