import { check, forEachDense, isPlainObject } from '../guards.js';
import { captureBranches, checkContacts, contactShelves, type PhysicalChild } from './contacts.js';
import { portalLink } from './layout-graph.js';
import type { Box } from './graph.js';
import { groundAxisRange } from './grid.js';
import type {
  Container,
  Edge,
  GraphLayout,
  Landmark,
  LayoutBranch,
  LayoutLeaf,
  Node,
  Placement,
  Point,
  Port,
  PortalLink,
  SpatialFragment,
} from './model.js';
import { far, prepareRouteContacts, type Axis, type Tile } from './route-contacts.js';
import { rows, type Row } from './route-ray.js';
import { drain } from './steps.js';
import { SLOT_PITCH } from './shelves.js';
import { MAX_PRIMARY_CHILDREN } from './summary-partition.js';
import {
  checkId,
  checkPort,
  portNameSteps,
  readFootprint,
  readPortSteps,
  readRow,
  tableSize,
  unique,
  verticalExtent,
} from './validation.js';

/** Physical ancestry only. Coincident wrappers retain their identity and have no run. */
export interface Region extends Point {
  readonly box: Box;
  tile?: Tile;
  envelope?: Box;
  // A complete set of physical child bounds, with no child interiors.
  obstacles?: Row[];
  siteCount?: number;
  rows?: Row[];
  grid?: LayoutLeaf['grid'];
  readonly depth: number;
  readonly parent: Region | undefined;
  outer?: Region;
}

export function laneShift({ box }: Region, key: Axis): number {
  const limit = 2 ** 52;
  return box[key] < -limit || far(box, key) > limit ? box[key] : 0;
}

// Always capture the shelf envelope for turns in the margin. When
// both sources expose every child, retain its bounds independently
// of the child record so a query never has to read sibling data.
export function captureShelves<T>(
  parent: Region,
  children: readonly T[],
  boxOf: (child: T) => Box,
  complete: boolean,
): void {
  const obstacles: { box: Box }[] | undefined = complete ? [] : undefined;
  let u = Infinity,
    v = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const item of children) {
    const box = boxOf(item);
    obstacles?.push({ box: { u: box.u, v: box.v, spanU: box.spanU, spanV: box.spanV } });
    u = Math.min(u, box.u);
    v = Math.min(v, box.v);
    right = Math.max(right, far(box, 'u'));
    bottom = Math.max(bottom, far(box, 'v'));
  }
  if (obstacles) {
    parent.obstacles = rows(obstacles);
  }
  // With the ordinary unit inset, the outer lanes and the lanes
  // around the children coincide. The inset already proves this gap.
  const { box } = parent;
  if (
    u === box.u + 1 &&
    v === box.v + 1 &&
    right === far(box, 'u') - 1 &&
    bottom === far(box, 'v') - 1 &&
    !laneShift(parent, 'u') &&
    !laneShift(parent, 'v')
  ) {
    return;
  }
  parent.envelope = { u, v, spanU: right - u, spanV: bottom - v };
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

type PortOwners = ReadonlyMap<string, ReadonlyMap<string, Port>>;

function readEnd(
  raw: unknown,
  owners: PortOwners,
  edgeId: string,
  field: 'source' | 'target',
): readonly [string, string | undefined] {
  check(isPlainObject(raw), `Invalid edge endpoint ${field} of ${edgeId}`);
  const id = raw.entityId;
  const port = raw.portId;
  check(
    typeof id === 'string' &&
      owners.has(id) &&
      (port === undefined || (typeof port === 'string' && owners.get(id)!.has(port))),
    `Unknown edge endpoint ${field} of ${edgeId}`,
  );
  return [id, port];
}

/** Validate and capture all routing edges once with consistent RangeError semantics. */
export function readRouteEdges(
  rawEdges: unknown,
  owners: PortOwners,
  keepEdge: boolean,
): Map<string, RouteEdgeEntry> {
  const edges = new Map<string, RouteEdgeEntry>();
  forEachDense(rawEdges, 'edges', (raw) => {
    check(isPlainObject(raw), 'Invalid edge');
    const edge = raw as unknown as Edge;
    const { id, directed, weight } = edge;
    check(typeof id === 'string' && id.length > 0, 'Invalid edge.id');
    check(!edges.has(id), `Duplicate edge.id: ${id}`);
    check(typeof directed === 'boolean', `Invalid directed flag: ${id}`);
    check(
      weight === undefined ||
        (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0),
      'Invalid routing weight',
    );
    const [sourceId, sourcePort] = readEnd(edge.source, owners, id, 'source');
    const [targetId, targetPort] = readEnd(edge.target, owners, id, 'target');
    edges.set(id, {
      sourceId,
      sourcePort,
      targetId,
      targetPort,
      edge: keepEdge ? edge : undefined,
    });
  });
  return edges;
}

export interface RouteIndex {
  readonly origin: Point;
  readonly edges: ReadonlyMap<string, RouteEdgeEntry>;
  readonly ends: ReadonlyMap<string, Endpoint>;
}

export interface RoutePrimaryBox extends Box {
  readonly fragmentId: string;
  readonly portMap?: ReadonlyMap<string, Port> | undefined;
}

interface PortalGeometry {
  readonly child: Box;
  readonly parent: RoutePrimaryBox;
  readonly exits: ReadonlyMap<string, number> | undefined;
}

// Link order is arbitrary. Index the checked boxes so we can consume each
// incoming point buffer before a lazy table reuses it for the next child.
function checkPortalLinks(input: unknown, pending: Map<string, PortalGeometry>): void {
  forEachDense(input, 'portal links', (raw) => {
    check(isPlainObject(raw), 'Invalid portal link');
    const { childId, parentId, points } = raw as unknown as PortalLink;
    const geometry = pending.get(childId);
    check(
      geometry !== undefined && geometry.parent.fragmentId === parentId,
      'Unexpected portal link',
    );
    const { child, parent, exits } = geometry;
    const expected = portalLink(childId, parentId, child.u - parent.u, child.v - parent.v, exits);
    check(tableSize(points, 'portal points') === expected.points.length, 'Invalid portal points');
    for (let i = 0; i < expected.points.length; i++) {
      const point = readRow<unknown>(points, i, 'portal points');
      const target = expected.points[i]!;
      check(
        isPlainObject(point) && point.u === target.u && point.v === target.v,
        'Invalid portal point',
      );
    }
    pending.delete(childId);
  });
  check(pending.size === 0, 'Missing portal link');
}

export interface RouteTopologyInput {
  /** Only a graph layout supplies links. A snapshot derives them from its geometry. */
  readonly linkSource: Pick<GraphLayout, 'portalLinks'> | null;
  readonly origin: Point;
  readonly branches: readonly LayoutBranch[];
  readonly parents: ReadonlyMap<string, string | null>;
  readonly getPrimary: (id: string) => RoutePrimaryBox | undefined;
  readonly leaves: readonly LayoutLeaf[];
  readonly objectCount: number;
  readonly visitObjects: (
    visit: (
      id: string | undefined,
      containerId: string,
      u: number,
      v: number,
      spanU: number,
      spanV: number,
      baseZ: number,
      ports: ReadonlyMap<string, Port> | undefined,
    ) => void,
  ) => void;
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

function region(box: Box, parent?: Region): Region {
  return { u: box.u, v: box.v, box, parent, depth: parent ? parent.depth + 1 : 0 };
}

function checkBox(u: number, v: number, spanU: number, spanV: number): void {
  checkSafeInt(u, 'u');
  checkSafeInt(v, 'v');
  checkSafeInt(spanU, 'spanU', 1);
  checkSafeInt(spanV, 'spanV', 1);
  checkSafeInt(u + spanU, 'far u');
  checkSafeInt(v + spanV, 'far v');
}

export function sameBox(a: Box, b: Box): boolean {
  return a.u === b.u && a.v === b.v && a.spanU === b.spanU && a.spanV === b.spanV;
}

export function captureLeaves(rawLeaves: unknown): LayoutLeaf[] {
  const leaves: LayoutLeaf[] = [];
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
      grid = { u: gu, v: gv, columns, rows, occupied };
    }
    leaves.push({ id, logicalContainerId, u, v, spanU, spanV, grid });
  });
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

/** Geometric address within the complete grid, including its reserve. */
export function routingSlot(grid: NonNullable<LayoutLeaf['grid']>, u: number, v: number): number {
  const x = (u - grid.u) / SLOT_PITCH;
  const y = (v - grid.v) / SLOT_PITCH;
  return Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    x < grid.columns &&
    y >= 0 &&
    y < grid.rows
    ? y * grid.columns + (y % 2 === 0 ? x : grid.columns - 1 - x)
    : -1;
}

interface LeafCheck {
  readonly leaf: LayoutLeaf;
  readonly offset: number;
  units: number;
  seen?: Set<number>;
  sites?: Box[];
  region?: Region;
}

/** Validate the captured occupied rectangles once and optionally build the 2D routing endpoints. */
export function buildRouteEnds(input: RouteTopologyInput, collectEnds: true): Map<string, Endpoint>;
export function buildRouteEnds(input: RouteTopologyInput, collectEnds: false): void;
export function buildRouteEnds(
  input: RouteTopologyInput,
  collectEnds: boolean,
): Map<string, Endpoint> | void {
  const { origin, branches, parents, getPrimary, leaves, linkSource, visitObjects } = input;
  const { u, v } = origin;
  const ends = collectEnds ? new Map<string, Endpoint>() : undefined;
  const regions =
    ends && branches.some((branch) => branch.mode !== 'separated')
      ? new Map<string, Region>()
      : undefined;
  const blocks = new Map<string, LeafCheck>();
  const portals = linkSource && new Map<string, PortalGeometry>();
  const children = new Map<string, string[]>();
  let slotCount = 0;

  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    const id = leaf.logicalContainerId;
    check(getPrimary(id) !== undefined, 'Unknown leaf owner');
    check(!blocks.has(id), `Duplicate physical block: ${id}`);
    blocks.set(id, { leaf, offset: slotCount, units: 0 });
    slotCount += leaf.grid?.occupied ?? 0;
  }
  // Bound the slot table by actual objects before allocating from grid metadata.
  check(slotCount <= input.objectCount, 'Invalid leaf grid or inset');

  // Reconstruct source-order preorder. Fragment and summary order can differ.
  let root: string | undefined;
  for (const [id, parent] of parents) {
    const box = getPrimary(id)!;
    checkBox(box.u, box.v, box.spanU, box.spanV);
    check(box.fragmentId === 'p:' + id, 'Invalid primary address');
    if (parent === null) {
      check(root === undefined, 'Expected one routing root');
      root = id;
      check(box.u === u && box.v === v, 'Invalid routing origin');
      const us = groundAxisRange(u, u, u + box.spanU);
      const vs = groundAxisRange(v, v, v + box.spanV);
      checkUint32((us.last + 1) * (vs.last + 1), 'ground chunk count');
    } else {
      check(parents.has(parent), 'Unknown routing parent');
      let siblings = children.get(parent);
      if (!siblings) {
        children.set(parent, (siblings = []));
      }
      siblings.push(id);
    }
  }
  check(root !== undefined, 'Expected one routing root');
  const pending = [root];
  let visited = 0;
  let branchIndex = 0;
  while (pending.length) {
    const id = pending.pop()!;
    visited++;
    const primary = getPrimary(id)!;
    const parent = parents.get(id)!;
    const block = blocks.get(id);
    const leaf = block?.leaf;
    const childIds = children.get(id);
    if (ends) {
      const current = region(primary, parent === null ? undefined : ends.get(parent)!.region);
      ends.set(id, {
        u: primary.u,
        v: primary.v,
        spanU: primary.spanU,
        spanV: primary.spanV,
        region: current,
        container: true,
        ports: primary.portMap,
      });
      if (regions && current.parent && sameBox(current.box, current.parent.box)) {
        // Keep a single jump over each run of coincident wrappers in the
        // physical shelf index. Logical paths still need the individual parents.
        current.outer = current.parent.outer ?? current.parent;
      }
      regions?.set(primary.fragmentId, current);
      if (block) {
        block.region = childIds ? region(block.leaf, current) : current;
        block.region.grid = block.leaf.grid;
        if (childIds) {
          regions?.set(block.leaf.id, block.region);
        }
      }
    }
    if (!childIds) {
      check(
        !!leaf && leaf.id === primary.fragmentId && sameBox(primary, leaf),
        'Missing or mismatched physical leaf',
      );
      continue;
    }
    for (let i = childIds.length - 1; i >= 0; i--) {
      pending.push(childIds[i]!);
    }
    const boxes: (RoutePrimaryBox | LayoutLeaf)[] = childIds.map((child) => getPrimary(child)!);
    if (leaf) {
      check(leaf.id === 'b:' + id, 'Invalid mixed block address');
      boxes.push(leaf);
    }
    let exits: ReadonlyMap<string, number> | undefined;
    if (boxes.length === 1) {
      check(sameBox(primary, boxes[0]!), 'Mismatched unary boundary');
    } else {
      const branch = branches[branchIndex++];
      check(branch?.parentId === primary.fragmentId, 'Missing or misplaced branch');
      if (branch.mode === 'separated') {
        check(branch.contacts.length === 0, 'Unexpected contact on separated shelf');
        shelves(primary, boxes);
        if (ends) {
          // Only ungrouped parents expose all their children in the
          // corresponding pyramid part. The direct block has its own slot.
          captureShelves(
            ends.get(id)!.region,
            boxes,
            (box) => box,
            !regions && childIds.length <= MAX_PRIMARY_CHILDREN,
          );
        }
      } else {
        const local: PhysicalChild[] = boxes.map((box) => ({
          id: 'fragmentId' in box ? box.fragmentId : box.id,
          u: box.u - primary.u,
          v: box.v - primary.v,
          spanU: box.spanU,
          spanV: box.spanV,
        }));
        const topology = contactShelves(primary, local, branch.mode);
        checkContacts(branch.contacts, topology.contacts);
        exits = topology.exits;
      }
    }
    if (portals) {
      for (const child of boxes) {
        const childId = 'fragmentId' in child ? child.fragmentId : child.id;
        portals.set(childId, { child, parent: primary, exits });
      }
    }
  }
  check(visited === parents.size, 'Cycle in routing containers');
  check(branchIndex === branches.length, 'Unexpected branch');
  if (linkSource) {
    checkPortalLinks(linkSource.portalLinks, portals!);
  }

  if (regions) {
    prepareRouteContacts(branches, regions, ends!);
    for (const [id, ids] of children) {
      const parent = ends!.get(id)!.region;
      const childRegions = ids.map((child) => ends!.get(child)!.region);
      const block = blocks.get(id);
      if (block) {
        childRegions.push(block.region!);
      }
      parent.rows = rows(childRegions.map((region) => ({ box: region.box, region })));
    }
  }

  const occupied = new Uint8Array(slotCount);
  visitObjects((id, containerId, u, v, spanU, spanV, baseZ, ports) => {
    const block = blocks.get(containerId);
    check(block !== undefined && baseZ === 0, 'Expected a grounded object in a leaf');
    checkBox(u, v, spanU, spanV);
    let endpoint: Endpoint | undefined;
    if (ends) {
      check(id !== undefined && !!block.region, 'Missing routing endpoint');
      endpoint = { u, v, spanU, spanV, region: block.region, container: false, ports };
      ends.set(id, endpoint);
    }

    // Only multi-cell sites need to be sorted into shelves after the visit.
    if (spanU !== 1 || spanV !== 1) {
      (block.sites ??= []).push(endpoint ?? { u, v, spanU, spanV });
      return;
    }
    const grid = block.leaf.grid;
    check(grid !== null, 'Missing routing grid');
    const slot = routingSlot(grid, u, v);
    check(slot >= 0, 'Invalid routing slot');
    if (slot < grid.occupied) {
      const index = block.offset + slot;
      check(occupied[index] === 0, 'Invalid routing slot');
      occupied[index] = 1;
    } else {
      const seen = (block.seen ??= new Set());
      check(!seen.has(slot), 'Invalid routing slot');
      seen.add(slot);
    }
    block.units++;
  });

  for (const [id, { leaf, units, sites, region }] of blocks) {
    check(units > 0 || sites !== undefined || !children.has(id), 'Empty mixed block');
    if (region && !regions) {
      region.siteCount = sites?.length ?? 0;
    }
    const bottom = sites ? shelves(leaf, sites) : leaf.v;
    const { grid } = leaf;
    check(
      leaf.spanU >= 3 && leaf.spanV >= 3 && (!grid || (grid.v > bottom && grid.occupied === units)),
      'Invalid leaf grid or inset',
    );
  }

  if (regions) {
    for (const block of blocks.values()) {
      block.region!.rows = rows((block.sites ?? []).map((box) => ({ box })));
    }
    for (const parent of Array.from(regions.values()).reverse()) {
      const child = parent.rows?.[0]?.items[0]?.region;
      if (child && sameBox(child.box, parent.box)) {
        parent.rows = child.rows!;
        if (child.envelope) {
          parent.envelope = child.envelope;
        }
        parent.grid = child.grid ?? null;
      }
    }
  }
  return ends;
}

const EMPTY_PORTS: readonly Port[] = [];

/** Finish each table before requesting another one from the host. */
export function readLayout(
  layout: GraphLayout,
): Pick<GraphLayout, 'leaves' | 'branches' | 'scene'> {
  const leaves = captureLeaves(layout.leaves);
  check(leaves.length > 0, 'Missing physical leaves');
  const branches = captureBranches(layout.branches);
  const scene = layout.scene;
  check(isPlainObject(scene), 'Expected a placed scene');
  check(
    tableSize(scene.routes, 'routes') === 0 && tableSize(scene.corridors, 'corridors') === 0,
    'Expected a layout without static paths',
  );
  return { leaves, branches, scene };
}

/** Validate a standalone GraphLayout in one pass without copying unused attributes or metadata. */
export function prepareRouteIndex(layout: GraphLayout): RouteIndex {
  check(isPlainObject(layout), 'Expected a graph layout');
  const { scene, leaves, branches } = readLayout(layout);
  const rawOrigin = scene.origin;
  check(isPlainObject(rawOrigin), 'Invalid routing origin');
  const origin = {
    u: checkSafeInt(rawOrigin.u, 'origin.u'),
    v: checkSafeInt(rawOrigin.v, 'origin.v'),
  };
  const parents = new Map<string, string | null>();
  forEachDense(scene.containers, 'containers', (raw) => {
    check(isPlainObject(raw), 'Invalid container');
    const { id, parentId } = raw as unknown as Container;
    check(parentId === null || typeof parentId === 'string', 'Invalid container parent');
    unique(parents, id, parentId, 'container.id');
  });

  const owners = new Map<string, ReadonlyMap<string, Port>>();
  const emptyNames = new Map<string, Port>();
  const primaryBoxes = new Map<string, RoutePrimaryBox>();
  const fragmentOwners = new Map<string, string>();
  function addOwnerPorts(id: string, input: readonly Port[] | undefined): readonly Port[] {
    const rows = input === undefined ? EMPTY_PORTS : drain(readPortSteps(input, id));
    const names = rows.length ? drain(portNameSteps(rows, id)) : emptyNames;
    unique(owners, id, names, 'entity ID');
    return rows;
  }

  forEachDense(scene.fragments, 'fragments', (raw) => {
    check(isPlainObject(raw), 'Invalid fragment');
    const { fragmentId, logicalContainerId, role, spatialHostId, u, v, spanU, spanV, ports } =
      raw as unknown as SpatialFragment;
    unique(fragmentOwners, fragmentId, logicalContainerId, 'fragmentId');
    const parentId = parents.get(logicalContainerId);
    check(
      parentId !== undefined &&
        role === 'primary' &&
        spatialHostId === (parentId ?? logicalContainerId),
      `Invalid primary fragment or host: ${fragmentId}`,
    );
    check(
      !primaryBoxes.has(logicalContainerId),
      `Duplicate primary of container: ${logicalContainerId}`,
    );
    const portList = addOwnerPorts(logicalContainerId, ports);
    for (let i = 0; i < portList.length; i++) {
      checkPort(portList[i]!, spanU, spanV, fragmentId);
    }
    primaryBoxes.set(logicalContainerId, {
      fragmentId,
      u,
      v,
      spanU,
      spanV,
      portMap: portList.length ? owners.get(logicalContainerId) : undefined,
    });
  });
  check(primaryBoxes.size === parents.size, 'Missing primary fragment');

  interface ObjectSpec {
    readonly containerId: string;
    readonly spanU: number;
    readonly spanV: number;
    readonly portList: readonly Port[];
    readonly ports: ReadonlyMap<string, Port> | undefined;
    placed: boolean;
    u: number;
    v: number;
    baseZ: number;
  }
  const objectSpecs = new Map<string, ObjectSpec>();
  const size = { spanU: 1, spanV: 1 };
  function addObject(raw: unknown, landmark: boolean): void {
    check(isPlainObject(raw), landmark ? 'Invalid landmark' : 'Invalid node');
    const node = raw as unknown as Node;
    const { id, containerId } = node;
    if (landmark) {
      checkId((node as Landmark).kind, 'landmark.kind');
    }
    checkId(id, 'entity ID');
    check(parents.has(containerId), `Unknown container for ${id}`);
    const portList = addOwnerPorts(id, node.ports);
    readFootprint(node.footprint, id, size);
    const { spanU, spanV } = size;
    objectSpecs.set(id, {
      containerId,
      spanU,
      spanV,
      portList,
      ports: portList.length ? owners.get(id) : undefined,
      placed: false,
      u: 0,
      v: 0,
      baseZ: 0,
    });
  }
  forEachDense(scene.nodes, 'nodes', (raw) => addObject(raw, false));
  forEachDense(scene.landmarks, 'landmarks', (raw) => addObject(raw, true));

  let placedCount = 0;
  forEachDense(scene.placements, 'placements', (raw) => {
    check(isPlainObject(raw), 'Invalid placement');
    const { entityId, fragmentId, u, v, baseZ, heightEnvelope } = raw as unknown as Placement;
    checkId(entityId, 'placement.entityId');
    checkId(fragmentId, 'placement.fragmentId');
    const spec = objectSpecs.get(entityId);
    check(
      spec !== undefined && fragmentOwners.get(fragmentId) === spec.containerId,
      `Invalid placement of ${entityId} in ${fragmentId}`,
    );
    check(!spec.placed, `Duplicate placement: ${entityId}`);
    verticalExtent(entityId, baseZ, heightEnvelope);
    for (const port of spec.portList) {
      checkPort(port, spec.spanU, spec.spanV, entityId, heightEnvelope);
    }
    spec.placed = true;
    spec.u = u;
    spec.v = v;
    spec.baseZ = baseZ;
    placedCount++;
  });
  check(placedCount === objectSpecs.size, 'Missing placement');

  const edges = readRouteEdges(scene.edges, owners, true);
  const ends = buildRouteEnds(
    {
      origin,
      branches,
      parents,
      getPrimary: (id) => primaryBoxes.get(id),
      linkSource: layout,
      leaves,
      objectCount: objectSpecs.size,
      visitObjects(visit) {
        for (const [id, spec] of objectSpecs) {
          visit(
            id,
            spec.containerId,
            spec.u,
            spec.v,
            spec.spanU,
            spec.spanV,
            spec.baseZ,
            spec.ports,
          );
        }
      },
    },
    true,
  );
  return { origin, edges, ends };
}
