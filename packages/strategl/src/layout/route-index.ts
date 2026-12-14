import { check, forEachDense, isPlainObject } from '../guards.js';
import type { Box } from './graph.js';
import { groundAxisRange } from './grid.js';
import type {
  Container,
  Edge,
  GraphLayout,
  Landmark,
  LayoutLeaf,
  Node,
  Placement,
  Point,
  Port,
  SpatialFragment,
} from './model.js';
import { SLOT_PITCH } from './shelves.js';
import {
  checkId,
  checkPort,
  parentOrder,
  portNames,
  readFootprint,
  readPorts,
  unique,
  verticalExtent,
  type PortOwners,
} from './validation.js';

/** Physical ancestry only. Coincident wrappers retain their identity and have no run. */
export interface Region extends Point {
  readonly depth: number;
  readonly parent: Region | undefined;
}

export interface Endpoint extends Box {
  readonly region: Region;
  readonly container: boolean;
  readonly ports: ReadonlyMap<string, Port> | undefined;
}

export interface RouteEdgeEntry {
  readonly sourceId: string;
  readonly sourcePort: string | undefined;
  readonly targetId: string;
  readonly targetPort: string | undefined;
  readonly edge: Edge | undefined;
}

export function readRouteEdgeEntry(
  source: unknown,
  target: unknown,
  owners: PortOwners,
  edgeId: string,
  edge?: Edge,
): RouteEdgeEntry {
  check(isPlainObject(source), `Invalid edge endpoint source of ${edgeId}`);
  const sourceId = source.entityId;
  const sourcePort = source.portId;
  check(
    typeof sourceId === 'string' &&
      owners.has(sourceId) &&
      (sourcePort === undefined ||
        (typeof sourcePort === 'string' && owners.get(sourceId)!.has(sourcePort))),
    `Unknown edge endpoint source of ${edgeId}`,
  );
  check(isPlainObject(target), `Invalid edge endpoint target of ${edgeId}`);
  const targetId = target.entityId;
  const targetPort = target.portId;
  check(
    typeof targetId === 'string' &&
      owners.has(targetId) &&
      (targetPort === undefined ||
        (typeof targetPort === 'string' && owners.get(targetId)!.has(targetPort))),
    `Unknown edge endpoint target of ${edgeId}`,
  );
  return { sourceId, sourcePort, targetId, targetPort, edge };
}

export interface RouteIndex {
  readonly origin: Point;
  readonly edges: ReadonlyMap<string, RouteEdgeEntry>;
  readonly ends: ReadonlyMap<string, Endpoint>;
}

export interface RoutePrimaryBox extends Box {
  readonly fragmentId: string;
  readonly ports: ReadonlyMap<string, Port> | undefined;
}

export interface RouteTopologyInput {
  readonly origin: Point;
  readonly parentFirst: readonly string[];
  readonly parents: ReadonlyMap<string, string | null>;
  readonly primaryBoxes: ReadonlyMap<string, RoutePrimaryBox>;
  readonly leaves: readonly LayoutLeaf[];
  readonly visitObjects: (
    visit: (
      id: string,
      containerId: string,
      u: number,
      v: number,
      spanU: number,
      spanV: number,
      baseZ: number,
      ports: ReadonlyMap<string, Port> | undefined,
    ) => void,
  ) => void;
  readonly edges: ReadonlyMap<string, RouteEdgeEntry>;
}

function checkSafeInt(value: unknown, field: string, minimum = Number.MIN_SAFE_INTEGER): number {
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum,
    `Invalid or unsafe ${field}`,
  );
  return value;
}

function checkUint32(value: number, field: string): number {
  check(Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff, `Invalid Uint32 ${field}`);
  return value;
}

function region(u: number, v: number, parent?: Region): Region {
  return { u, v, parent, depth: parent ? parent.depth + 1 : 0 };
}

function checkBox(box: Box): void {
  checkSafeInt(box.u, 'u');
  checkSafeInt(box.v, 'v');
  checkSafeInt(box.spanU, 'spanU', 1);
  checkSafeInt(box.spanV, 'spanV', 1);
  checkSafeInt(box.u + box.spanU, 'far u');
  checkSafeInt(box.v + box.spanV, 'far v');
}

function sameBox(a: Box, b: Box): boolean {
  return a.u === b.u && a.v === b.v && a.spanU === b.spanU && a.spanV === b.spanV;
}

/** Validate each leaf and grid once; push plain immutable records only when `out` is provided. */
export function validateLeaves(rawLeaves: unknown, out?: LayoutLeaf[]): void {
  forEachDense(rawLeaves, 'leaves', (raw) => {
    check(isPlainObject(raw), 'Invalid layout leaf');
    const id = raw.id;
    const logicalContainerId = raw.logicalContainerId;
    check(typeof id === 'string' && id.length > 0, 'Invalid leaf id');
    check(
      typeof logicalContainerId === 'string' && logicalContainerId.length > 0,
      'Invalid leaf owner',
    );
    const u = checkSafeInt(raw.u, 'u');
    const v = checkSafeInt(raw.v, 'v');
    const spanU = checkSafeInt(raw.spanU, 'spanU', 1);
    const spanV = checkSafeInt(raw.spanV, 'spanV', 1);
    checkSafeInt(u + spanU, 'far u');
    checkSafeInt(v + spanV, 'far v');
    const rawGrid = raw.grid;
    let grid: LayoutLeaf['grid'] = null;
    if (rawGrid !== null) {
      check(isPlainObject(rawGrid), 'Invalid routing grid');
      const columns = checkSafeInt(rawGrid.columns, 'columns', 1);
      const rows = checkSafeInt(rawGrid.rows, 'rows', 1);
      const capacity = checkSafeInt(columns * rows, 'grid capacity', 1);
      const occupied = checkSafeInt(rawGrid.occupied, 'grid occupied', 0);
      const gu = checkSafeInt(rawGrid.u, 'grid u');
      const gv = checkSafeInt(rawGrid.v, 'grid v');
      check(
        occupied <= capacity &&
          gu > u &&
          gu - u + columns * SLOT_PITCH <= spanU &&
          gv > v &&
          gv - v + rows * SLOT_PITCH <= spanV,
        'Invalid routing grid bounds',
      );
      if (out) {
        grid = { u: gu, v: gv, columns, rows, occupied };
      }
    }
    if (out) {
      out.push({ id, logicalContainerId, u, v, spanU, spanV, grid });
    }
  });
}

/** Capture each leaf and grid once into plain immutable records with full bounds validation. */
export function captureLeaves(rawLeaves: unknown): LayoutLeaf[] {
  const leaves: LayoutLeaf[] = [];
  validateLeaves(rawLeaves, leaves);
  return leaves;
}

/** One full clear row above each shelf, one clear column on each side.
 * A short item can leave on its own side, even next to a taller one. */
function shelves(parent: Box, boxes: Box[]): number {
  boxes.sort((a, b) => a.v - b.v || a.u - b.u);
  let row = -Infinity;
  let bottom = parent.v;
  let right = parent.u;
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]!;
    if (box.v !== row) {
      check(box.v > bottom, 'Missing routing lane between shelves');
      row = box.v;
      right = parent.u;
    }
    check(box.u > right, 'Missing routing lane between neighbors');
    right = box.u + box.spanU;
    bottom = Math.max(bottom, box.v + box.spanV);
    check(
      right < parent.u + parent.spanU && bottom < parent.v + parent.spanV,
      'Missing routing inset',
    );
  }
  return bottom;
}

function checkLeaf(leaf: LayoutLeaf, items: readonly Box[] | undefined): void {
  const { grid } = leaf;
  if (!items || items.length === 0) {
    check(
      leaf.spanU >= 3 && leaf.spanV >= 3 && (!grid || grid.occupied === 0),
      'Invalid leaf grid or inset',
    );
    return;
  }
  let sites: Box[] | undefined;
  let occupied: Uint8Array | undefined;
  let occupiedCount = 0;
  if (grid !== null) {
    check(grid.occupied <= items.length, 'Invalid leaf grid or inset');
    occupied = new Uint8Array(grid.occupied);
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.spanU !== 1 || item.spanV !== 1) {
      (sites ??= []).push(item);
      continue;
    }
    check(grid !== null, 'Missing routing grid');
    const x = (item.u - grid.u) / SLOT_PITCH;
    const y = (item.v - grid.v) / SLOT_PITCH;
    const slot = y * grid.columns + (y % 2 === 0 ? x : grid.columns - 1 - x);
    check(
      Number.isInteger(x) &&
        Number.isInteger(y) &&
        x >= 0 &&
        x < grid.columns &&
        y >= 0 &&
        y < grid.rows &&
        slot < grid.occupied &&
        occupied![slot] === 0,
      'Invalid routing slot',
    );
    occupied![slot] = 1;
    occupiedCount++;
  }
  const bottom = sites ? shelves(leaf, sites) : leaf.v;
  check(
    leaf.spanU >= 3 &&
      leaf.spanV >= 3 &&
      (!grid || (grid.v > bottom && grid.occupied === occupiedCount)),
    'Invalid leaf grid or inset',
  );
}

/** Validate the captured occupied rectangles once and build the 2D physical routing tree. */
export function buildRouteIndex({
  origin,
  parentFirst,
  parents,
  primaryBoxes,
  leaves,
  visitObjects,
  edges,
}: RouteTopologyInput): RouteIndex {
  const { u, v } = origin;
  const ends = new Map<string, Endpoint>();
  const blocks = new Map<string, LayoutLeaf>();
  const children = new Map<string, Box[]>();
  const items = new Map<string, Box[]>();
  const leafRegions = new Map<string, Region>();

  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    const id = leaf.logicalContainerId;
    check(primaryBoxes.has(id), 'Unknown leaf owner');
    check(!blocks.has(id), `Duplicate physical block: ${id}`);
    blocks.set(id, leaf);
  }

  let roots = 0;
  for (let i = 0; i < parentFirst.length; i++) {
    const id = parentFirst[i]!;
    const box = primaryBoxes.get(id)!;
    checkBox(box);
    check(box.fragmentId === 'p:' + id, 'Invalid primary address');
    const parent = parents.get(id)!;
    if (parent === null) {
      roots++;
      check(box.u === u && box.v === v, 'Invalid routing origin');
      const us = groundAxisRange(u, u, u + box.spanU);
      const vs = groundAxisRange(v, v, v + box.spanV);
      checkUint32((us.last + 1) * (vs.last + 1), 'ground chunk count');
    } else {
      let siblings = children.get(parent);
      if (!siblings) {
        children.set(parent, (siblings = []));
      }
      siblings.push(box);
    }
    const primary = region(box.u, box.v, parent === null ? undefined : ends.get(parent)!.region);
    ends.set(id, {
      u: box.u,
      v: box.v,
      spanU: box.spanU,
      spanV: box.spanV,
      region: primary,
      container: true,
      ports: box.ports,
    });
  }
  check(roots === 1, 'Expected one routing root');

  for (let i = 0; i < parentFirst.length; i++) {
    const id = parentFirst[i]!;
    const primary = ends.get(id)!;
    const boxes = children.get(id);
    const leaf = blocks.get(id);
    if (!boxes) {
      check(
        !!leaf && leaf.id === 'p:' + id && sameBox(primary, leaf),
        'Missing or mismatched physical leaf',
      );
      leafRegions.set(id, primary.region);
    } else {
      if (leaf) {
        check(leaf.id === 'b:' + id, 'Invalid mixed block address');
        boxes.push(leaf);
        leafRegions.set(id, region(leaf.u, leaf.v, primary.region));
      }
      if (boxes.length === 1) {
        check(sameBox(primary, boxes[0]!), 'Mismatched unary boundary');
      } else {
        shelves(primary, boxes);
      }
    }
  }

  visitObjects((id, containerId, objU, objV, spanU, spanV, baseZ, ports) => {
    const group = leafRegions.get(containerId);
    check(!!group && baseZ === 0, 'Expected a grounded object in a leaf');
    const item: Endpoint = {
      u: objU,
      v: objV,
      spanU,
      spanV,
      region: group,
      container: false,
      ports,
    };
    checkBox(item);
    ends.set(id, item);
    let list = items.get(containerId);
    if (!list) {
      items.set(containerId, (list = []));
    }
    list.push(item);
  });

  for (const [id, leaf] of blocks) {
    const objects = items.get(id);
    check((objects !== undefined && objects.length > 0) || !children.has(id), 'Empty mixed block');
    checkLeaf(leaf, objects);
  }

  return { origin: { u, v }, edges, ends };
}

/** Validate a standalone GraphLayout in one pass without copying unused attributes or metadata. */
export function prepareRouteIndex(layout: GraphLayout): RouteIndex {
  check(isPlainObject(layout), 'Expected a graph layout');
  const { scene, leaves: rawLeaves } = layout;
  check(isPlainObject(scene), 'Expected a placed scene');
  const {
    origin: rawOrigin,
    routes,
    corridors,
    containers: rawContainers,
    fragments: rawFragments,
    nodes: rawNodes,
    landmarks: rawLandmarks,
    placements: rawPlacements,
    edges: rawEdges,
  } = scene;
  check(
    Array.isArray(routes) && !routes.length && Array.isArray(corridors) && !corridors.length,
    'Expected a layout without static paths',
  );
  check(isPlainObject(rawOrigin), 'Invalid routing origin');
  const origin = {
    u: checkSafeInt(rawOrigin.u, 'origin.u'),
    v: checkSafeInt(rawOrigin.v, 'origin.v'),
  };
  const leaves = captureLeaves(rawLeaves);
  check(leaves.length > 0, 'Missing physical leaves');

  const containers = new Map<string, Container>();
  const parents = new Map<string, string | null>();
  forEachDense(rawContainers, 'containers', (raw) => {
    check(isPlainObject(raw), 'Invalid container');
    const { id, parentId } = raw as unknown as Container;
    check(parentId === null || typeof parentId === 'string', 'Invalid container parent');
    unique(containers, id, { id, parentId }, 'container.id');
    parents.set(id, parentId);
  });
  const parentFirst = parentOrder(containers);

  const owners = new Map<string, ReadonlyMap<string, Port>>();
  const emptyNames = new Map<string, Port>();
  const primaryBoxes = new Map<string, RoutePrimaryBox>();
  const fragmentOwners = new Map<string, string>();
  function addOwnerPorts(id: string, input: readonly Port[] | undefined): readonly Port[] {
    const rows = readPorts(input, id) ?? [];
    const names = rows.length ? portNames(rows, id) : emptyNames;
    unique(owners, id, names, 'entity ID');
    return rows;
  }

  forEachDense(rawFragments, 'fragments', (raw) => {
    check(isPlainObject(raw), 'Invalid fragment');
    const { fragmentId, logicalContainerId, role, spatialHostId, u, v, spanU, spanV, ports } =
      raw as unknown as SpatialFragment;
    unique(fragmentOwners, fragmentId, logicalContainerId, 'fragmentId');
    const container = containers.get(logicalContainerId);
    check(
      !!container && role === 'primary' && spatialHostId === (container.parentId ?? container.id),
      `Invalid primary fragment or host: ${fragmentId}`,
    );
    check(!primaryBoxes.has(container.id), `Duplicate primary of container: ${container.id}`);
    const portList = addOwnerPorts(container.id, ports);
    for (let i = 0; i < portList.length; i++) {
      checkPort(portList[i]!, spanU, spanV, fragmentId);
    }
    primaryBoxes.set(container.id, {
      fragmentId,
      u,
      v,
      spanU,
      spanV,
      ports: portList.length ? owners.get(container.id) : undefined,
    });
  });
  check(primaryBoxes.size === containers.size, 'Missing primary fragment');

  interface ObjectSpec {
    readonly containerId: string;
    readonly spanU: number;
    readonly spanV: number;
    readonly portList: readonly Port[];
    readonly ports: ReadonlyMap<string, Port> | undefined;
  }
  const objectSpecs = new Map<string, ObjectSpec>();
  const size = { spanU: 1, spanV: 1 };
  function addObject(raw: unknown, landmark: boolean): void {
    check(isPlainObject(raw), landmark ? 'Invalid landmark' : 'Invalid node');
    const { id, containerId, footprint, ports } = raw as unknown as Node;
    if (landmark) {
      checkId((raw as unknown as Landmark).kind, 'landmark.kind');
    }
    check(containers.has(containerId), `Unknown container for ${id}`);
    const portList = addOwnerPorts(id, ports);
    readFootprint(footprint, id, size);
    const { spanU, spanV } = size;
    for (let i = 0; i < portList.length; i++) {
      checkPort(portList[i]!, spanU, spanV, id);
    }
    objectSpecs.set(id, {
      containerId,
      spanU,
      spanV,
      portList,
      ports: portList.length ? owners.get(id) : undefined,
    });
  }
  forEachDense(rawNodes, 'nodes', (raw) => addObject(raw, false));
  forEachDense(rawLandmarks, 'landmarks', (raw) => addObject(raw, true));

  interface PlacedObject {
    readonly id: string;
    readonly containerId: string;
    readonly u: number;
    readonly v: number;
    readonly spanU: number;
    readonly spanV: number;
    readonly baseZ: number;
    readonly ports: ReadonlyMap<string, Port> | undefined;
  }
  const seenPlacements = new Set<string>();
  const placed: PlacedObject[] = [];
  forEachDense(rawPlacements, 'placements', (raw) => {
    check(isPlainObject(raw), 'Invalid placement');
    const { entityId, fragmentId, u, v, baseZ, heightEnvelope } = raw as unknown as Placement;
    const spec = objectSpecs.get(entityId);
    check(
      spec !== undefined && fragmentOwners.get(fragmentId) === spec.containerId,
      `Invalid placement of ${entityId} in ${fragmentId}`,
    );
    check(!seenPlacements.has(entityId), `Duplicate placement: ${entityId}`);
    seenPlacements.add(entityId);
    verticalExtent(entityId, spec.portList, baseZ, heightEnvelope);
    placed.push({
      id: entityId,
      containerId: spec.containerId,
      u,
      v,
      spanU: spec.spanU,
      spanV: spec.spanV,
      baseZ,
      ports: spec.ports,
    });
  });
  check(placed.length === objectSpecs.size, 'Missing placement');

  const edges = new Map<string, RouteEdgeEntry>();
  forEachDense(rawEdges, 'edges', (raw) => {
    check(isPlainObject(raw), 'Invalid edge');
    const { id, source, target, directed, weight } = raw as unknown as Edge;
    checkId(id, 'edge.id');
    check(!edges.has(id), `Duplicate edge.id: ${id}`);
    check(typeof directed === 'boolean', `Invalid directed flag: ${id}`);
    check(
      weight === undefined ||
        (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0),
      'Invalid routing weight',
    );
    edges.set(id, readRouteEdgeEntry(source, target, owners, id, raw as unknown as Edge));
  });

  return buildRouteIndex({
    origin,
    parentFirst,
    parents,
    primaryBoxes,
    leaves,
    visitObjects(visit) {
      for (let i = 0; i < placed.length; i++) {
        const obj = placed[i]!;
        visit(obj.id, obj.containerId, obj.u, obj.v, obj.spanU, obj.spanV, obj.baseZ, obj.ports);
      }
    },
    edges,
  });
}
