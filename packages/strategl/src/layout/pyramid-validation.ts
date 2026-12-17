import { check } from '../guards.js';
import { fitsVolumeExtent } from '../render/limits.js';
import type { Box } from './graph.js';
import { groundAxisRange } from './grid.js';
import type { LayoutLeaf, Point, Port } from './model.js';
import type { PyramidObject } from './pyramid.js';
import { validateNearChildVotes, validatePyramidCells } from './pyramid-cells.js';
import {
  samePyramidValue,
  type InternalPyramidEntry,
  type InternalPyramidPart,
  type InternalPyramidSummary,
} from './pyramid-format.js';
import type { Bounds } from './snapshot.js';
import { buildStaticGrid, checkDisjoint, checkGridBox } from './summary-grid.js';
import {
  MAX_PRIMARY_CHILDREN,
  MAX_ROWS,
  SLOT_PITCH,
  SUMMARY_TILE_SIZE,
} from './summary-partition.js';
import { reduceSummary } from './summary.js';
import { indexPorts, uint32 } from './validation.js';

// Decoded port lists are frozen. Reuse the index built during validation
// for as long as a resident summary or terminal owns the list.
const portMaps = /* @__PURE__ */ new WeakMap<readonly Port[], Map<string, Port>>();

export function pyramidPorts(
  ports: readonly Port[] | undefined,
): ReadonlyMap<string, Port> | undefined {
  return ports && portMaps.get(ports);
}

function box(b: Bounds): Box {
  return { u: b.minU, v: b.minV, spanU: b.maxU - b.minU, spanV: b.maxV - b.minV };
}

function sameOrigin(a: Point, b: Point | null): boolean {
  return b !== null && a.u === b.u && a.v === b.v;
}

function sameBox(a: Box, b: Box): boolean {
  return sameOrigin(a, b) && a.spanU === b.spanU && a.spanV === b.spanV;
}

function checkLeaf(s: InternalPyramidSummary, leaf: LayoutLeaf): void {
  const { grid, u, v, spanU, spanV } = leaf;
  checkGridBox(leaf, s.fragment);
  check(
    leaf.logicalContainerId === s.id &&
      spanU > 0 &&
      spanV > 0 &&
      (s.kind === 'primary'
        ? leaf.id === s.fragment.fragmentId && sameBox(s.fragment, leaf)
        : s.kind === 'direct'),
    'Invalid pyramid leaf',
  );
  if (s.kind === 'direct') {
    checkGridBox(box(s.bounds), leaf);
  }
  if (grid) {
    const { columns, rows, occupied } = grid;
    check(
      rows > 0 &&
        columns > 0 &&
        Number.isSafeInteger(columns * rows) &&
        occupied <= columns * rows &&
        occupied <= s.count &&
        Number.isSafeInteger(grid.u) &&
        Number.isSafeInteger(grid.v) &&
        grid.u >= u &&
        grid.v >= v &&
        grid.u <= u + spanU &&
        grid.v <= v + spanV,
      'Invalid pyramid leaf grid',
    );
  }
}

function checkPhysical(s: InternalPyramidSummary): void {
  const { id, fragment: f, parentId, parentOrigin, leaf, kind } = s;
  checkGridBox(f);
  check(
    f.logicalContainerId === id &&
      parentId !== id &&
      f.spatialHostId === (parentId ?? id) &&
      f.spanU > 0 &&
      f.spanV > 0 &&
      sameBox(f, box(f.bounds)) &&
      f.bounds.minZ === 0 &&
      f.bounds.maxHeightZ >= 0,
    'Invalid pyramid primary',
  );
  // Keep decoded fragments within the render ground/volume coordinate contract.
  const us = groundAxisRange(f.u, f.u, f.u + f.spanU);
  const vs = groundAxisRange(f.v, f.v, f.v + f.spanV);
  uint32((us.last + 1) * (vs.last + 1), 'ground chunk count');
  if (f.ports?.length) {
    portMaps.set(f.ports, indexPorts(f.ports, f.spanU, f.spanV, id));
    for (const port of f.ports) {
      check(port.z <= f.bounds.maxHeightZ, 'Pyramid primary excludes a port');
    }
  }
  if (leaf) {
    checkLeaf(s, leaf);
  }
  // Technical levels do not create physical boundaries or redirect a portal.
  const primary = kind === 'primary';
  const physical = primary ? (parentId === null ? null : f) : leaf;
  if (physical === null) {
    check(!parentOrigin && !s.portalLink, 'Unexpected pyramid portal');
    return;
  }
  check(
    parentOrigin !== null &&
      Number.isSafeInteger(parentOrigin.u) &&
      Number.isSafeInteger(parentOrigin.v) &&
      s.portalLink !== null &&
      s.portalLink.points.length >= 1 &&
      s.portalLink.childId !== s.portalLink.parentId &&
      s.portalLink.childId === (primary ? f.fragmentId : leaf!.id) &&
      (primary || (sameOrigin(f, parentOrigin) && s.portalLink.parentId === f.fragmentId)),
    'Invalid pyramid portal link',
  );
}

function checkObject(s: InternalPyramidSummary, row: PyramidObject, local: boolean): void {
  const { id, containerId, origin, ports, spanU, spanV, height, heightEnvelope } = row;
  checkGridBox(row, box(s.bounds));
  check(
    (containerId === s.id
      ? s.kind !== 'group' &&
        sameOrigin(s.fragment, origin) &&
        row.fragmentId === s.fragment.fragmentId
      : !local &&
        s.kind !== 'direct' &&
        Number.isSafeInteger(origin.u) &&
        Number.isSafeInteger(origin.v) &&
        origin.u >= s.bounds.minU &&
        origin.v >= s.bounds.minV) &&
      row.u >= origin.u &&
      row.v >= origin.v &&
      spanU > 0 &&
      spanV > 0 &&
      spanU <= 0xffffffff &&
      spanV <= 0xffffffff &&
      height >= 0 &&
      height <= heightEnvelope &&
      heightEnvelope <= s.bounds.maxHeightZ &&
      fitsVolumeExtent(heightEnvelope) &&
      Math.fround(heightEnvelope) === heightEnvelope,
    'Invalid pyramid object geometry or owner',
  );
  if (ports.length) {
    portMaps.set(ports, indexPorts(ports, spanU, spanV, id));
    for (const port of ports) {
      check(
        Math.fround(port.z) <= heightEnvelope && port.z <= s.bounds.maxHeightZ,
        'Pyramid object excludes a port',
      );
    }
  }
}

function checkEntry(entry: InternalPyramidEntry, exact = false): Box[] {
  const { summary: s, childCount: n, firstTerminal, endTerminal } = entry;
  const { kind, fragment, bounds, count, peak, heightSum, occupiedArea } = s;
  const length = endTerminal - firstTerminal;
  check(
    n <= (kind === 'direct' || s.leaf ? 4 : MAX_PRIMARY_CHILDREN + Number(kind === 'primary')) &&
      (n ? length >= n : length === 1) &&
      count <= length * MAX_ROWS &&
      entry.ref.partId + (n ? length : 0) <= 0xffffffff &&
      (kind === 'primary' || n !== 1) &&
      (kind !== 'group' || n > 0) &&
      (kind !== 'direct' || count >= length),
    'Invalid pyramid fanout or terminal interval',
  );
  checkPhysical(s);
  if (n === 1) {
    // A single-child nonterminal cannot have a direct leaf or own direct peak.
    check(!s.leaf && peak?.containerId !== s.id, 'Invalid pyramid wrapper or peak owner');
  }
  const region = box(bounds);
  checkGridBox(region, fragment);
  if (s.level || s.tileU || s.tileV) {
    const side = SUMMARY_TILE_SIZE * 2 ** s.level;
    check(
      kind !== 'primary' &&
        side < 2 * Math.max(fragment.spanU, fragment.spanV) &&
        Math.floor((region.u - fragment.u) / side) === s.tileU &&
        Math.floor((region.v - fragment.v) / side) === s.tileV,
      'Invalid pyramid tile address',
    );
  }
  check(
    region.spanU > 0 &&
      region.spanV > 0 &&
      bounds.minZ === 0 &&
      bounds.maxHeightZ >= 0 &&
      bounds.maxHeightZ <= fragment.bounds.maxHeightZ &&
      (kind !== 'primary' ||
        (samePyramidValue(bounds, fragment.bounds) &&
          (n === 0) === (!!s.leaf && count <= MAX_ROWS))) &&
      (kind === 'direct' || s.leaf
        ? s.extent === (count ? SLOT_PITCH : 0)
        : Number.isSafeInteger(s.extent) &&
          s.extent > 0 &&
          s.extent <= Math.max(region.spanU, region.spanV)),
    'Invalid pyramid region bounds',
  );
  const area = region.spanU * region.spanV;
  check(
    !!peak === (count !== 0) &&
      Number.isSafeInteger(occupiedArea) &&
      occupiedArea >= count &&
      occupiedArea <= area &&
      s.density === occupiedArea / area &&
      s.meanHeight === (count ? heightSum / count : 0) &&
      (peak ? heightSum >= peak.height : heightSum === 0 && occupiedArea === 0),
    'Invalid pyramid summary totals',
  );
  if (peak) {
    checkObject(s, peak, !n || !!s.leaf);
  }
  if (exact) {
    return [];
  }
  return validatePyramidCells(s);
}

/** A technical part has no padding. Its area and density refer to its members' hull. */
function checkHull(s: InternalPyramidSummary, members: readonly Box[]): void {
  if (s.kind === 'primary') {
    return;
  }
  const { minU, minV, maxU, maxV } = s.bounds;
  check(
    members.some((b) => b.u === minU) &&
      members.some((b) => b.v === minV) &&
      members.some((b) => b.u + b.spanU === maxU) &&
      members.some((b) => b.v + b.spanV === maxV),
    'Invalid pyramid technical bounds',
  );
}

function checkTerminal(part: InternalPyramidPart): void {
  const { summary: s, objects: rows } = part;
  check(rows.length === s.count, 'Invalid pyramid terminal object count');
  let previous: PyramidObject | undefined;
  for (const row of rows) {
    checkObject(s, row, true);
    check(
      !previous || previous.v < row.v || (previous.v === row.v && previous.u < row.u),
      'Invalid pyramid object order',
    );
    previous = row;
  }
  checkDisjoint(rows);
  checkHull(s, rows);
  // A terminal exposes every member, so all grid fields are locally provable.
  const cells = buildStaticGrid(s.fragment, s.bounds, rows, 0, rows.length, s.peak, false);
  check(samePyramidValue(s.cells, cells), 'Pyramid grid does not match exact objects');
}

function checkChildren(
  part: InternalPyramidPart,
  owners: Set<string>,
  bindFragment: (fragmentId: string, ownerId: string) => void,
  supports: Box[],
): void {
  const { summary: s, children } = part;
  let first = part.firstTerminal;
  let prevPartId = part.ref.partId;
  let extent = 0;
  const rectangles: Box[] = [];
  const cuts: Box[][] = [];
  const mixed = s.kind === 'primary' && !s.leaf;
  for (const [i, child] of children.entries()) {
    const { summary: c, ref, childCount, firstTerminal, endTerminal } = child;
    const next = children[i + 1]?.ref.partId;
    const terminals = childCount ? endTerminal - firstTerminal : 0;
    check(
      child.parentPartId === part.ref.partId &&
        firstTerminal === first &&
        (i === 0 ? ref.partId === part.ref.partId + 1 : ref.partId > prevPartId) &&
        (next === undefined ||
          (childCount ? next - ref.partId - 1 >= terminals : next === ref.partId + 1)),
      'Invalid pyramid child address or coverage',
    );
    prevPartId = ref.partId;
    first = endTerminal;
    cuts.push(checkEntry(child));
    checkGridBox(box(c.bounds), box(s.bounds));
    check(c.bounds.maxHeightZ <= s.bounds.maxHeightZ, 'Pyramid bounds exclude a child');
    if (c.kind === 'primary') {
      check(
        !owners.has(c.id) &&
          c.parentId === s.id &&
          sameOrigin(s.fragment, c.parentOrigin) &&
          c.portalLink?.parentId === s.fragment.fragmentId,
        'Invalid pyramid child owner or portal',
      );
      owners.add(c.id);
      bindFragment(c.fragment.fragmentId, c.id);
      extent = Math.max(extent, c.fragment.spanU, c.fragment.spanV);
    } else {
      check(
        children.length > 1 &&
          c.parentId === s.parentId &&
          samePyramidValue(c.fragment, s.fragment),
        'Invalid pyramid technical owner',
      );
      extent = Math.max(extent, c.extent);
    }
    if (c.leaf) {
      bindFragment(c.leaf.id, c.id);
    }
    if (c.kind === 'direct') {
      check(
        s.kind !== 'group' &&
          (mixed ? !!c.leaf && child === children.at(-1) && children.length > 1 : c.leaf === null),
        'Invalid pyramid direct branch',
      );
    } else {
      check(s.kind === 'group' || mixed, 'Unexpected pyramid physical child');
    }
    rectangles.push(c.leaf ?? box(c.bounds));
  }
  checkDisjoint(rectangles);
  checkHull(s, rectangles);
  check(
    first === part.endTerminal &&
      extent === s.extent &&
      (children.length <= MAX_PRIMARY_CHILDREN || children.at(-1)!.summary.kind === 'direct'),
    'Incomplete pyramid coverage',
  );
  const known = cuts.flat();
  if (children.length === 1 && sameBox(s.fragment, children[0]!.summary.fragment)) {
    check(
      samePyramidValue(s.cells, children[0]!.summary.cells),
      'Pyramid grid differs from its single child',
    );
  } else if (!s.cells[0]?.far) {
    // A near parent fits the same 16-by-16 limit for every contained child.
    // Different physical anchors can still put a footprint in a different cell.
    const order = (a: Box, b: Box) => a.v - b.v || a.u - b.u;
    supports.sort(order);
    known.sort(order);
    check(
      known.length === supports.length && supports.every((row, i) => sameBox(row, known[i]!)),
      'Pyramid supports differ from child footprints',
    );
    checkDisjoint(known);
    validateNearChildVotes(s, children, cuts);
  }
}

/** Validate local structural, geometry and aggregation invariants of one opened packet.
 * Cross-level truthfulness of hidden far descendants belongs to the host audit. */
export function validatePyramidPart(part: InternalPyramidPart, rootCount: number): void {
  const { summary: s, objects, children, childCount } = part;
  check(
    childCount === children.length &&
      (!childCount || !objects.length) &&
      (part.parentPartId === null
        ? part.ref.partId === 0 &&
          part.firstTerminal === 0 &&
          s.kind === 'primary' &&
          s.parentId === null
        : part.parentPartId < part.ref.partId && (s.kind !== 'primary' || s.parentId !== null)),
    'Invalid pyramid part header',
  );
  const supports = checkEntry(part, childCount === 0);
  const owners = new Set([s.id]);
  if (s.parentId !== null) {
    owners.add(s.parentId);
  }
  const fragmentOwners = new Map<string, string>([[s.fragment.fragmentId, s.id]]);
  function bindFragment(fragmentId: string, ownerId: string): void {
    const existing = fragmentOwners.get(fragmentId);
    check(existing === undefined || existing === ownerId, 'Duplicate pyramid fragment ID');
    fragmentOwners.set(fragmentId, ownerId);
  }
  if (s.kind === 'primary' && s.parentId !== null && s.portalLink) {
    bindFragment(s.portalLink.parentId, s.parentId);
  }
  if (s.leaf) {
    bindFragment(s.leaf.id, s.id);
  }
  if (childCount) {
    checkChildren(part, owners, bindFragment, supports);
  } else {
    checkTerminal(part);
  }

  const ids = new Set<string>();
  const ranks = new Set<number>();
  let lastNode = -1;
  let firstLandmark = Infinity;
  let count = 0;
  let area = 0;
  const contributions: { heightSum: number; peak: PyramidObject | null }[] = [];
  function add(row: PyramidObject): void {
    check(row.rank < rootCount, 'Pyramid rank outside the source table');
    check(!ids.has(row.id) && !ranks.has(row.rank), 'Duplicate pyramid object');
    bindFragment(row.fragmentId, row.containerId);
    ids.add(row.id);
    ranks.add(row.rank);
    if (row.landmarkKind === undefined) {
      lastNode = Math.max(lastNode, row.rank);
    } else {
      firstLandmark = Math.min(firstLandmark, row.rank);
    }
  }
  for (const { summary: c } of children) {
    count += c.count;
    area += c.occupiedArea;
    contributions.push(c);
    if (c.peak) {
      if (c.peak.containerId !== c.id) {
        check(!owners.has(c.peak.containerId), 'Conflicting pyramid peak owner');
        owners.add(c.peak.containerId);
      }
      add(c.peak);
    }
  }
  for (const row of objects) {
    count++;
    area += row.spanU * row.spanV;
    contributions.push({ heightSum: row.height, peak: row });
    add(row);
  }
  for (const id of ids) {
    check(!owners.has(id), 'Pyramid object conflicts with a container');
  }
  check(lastNode < firstLandmark, 'Pyramid ranks must put nodes before landmarks');
  const { heightSum, peak } = reduceSummary(contributions);
  check(
    count === s.count &&
      area === s.occupiedArea &&
      heightSum === s.heightSum &&
      samePyramidValue(peak, s.peak),
    'Pyramid summary does not match its children or objects',
  );
}
