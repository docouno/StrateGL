import { check } from '../guards.js';
import type { Box } from './graph.js';
import { portalLink } from './layout-graph.js';
import type { LayoutLeaf, Point } from './model.js';
import type { PyramidEntry, PyramidObject, PyramidPart, PyramidSummary } from './pyramid.js';
import { validateChildVotes, validatePyramidCells } from './pyramid-cells.js';
import { validateFarExpansion } from './pyramid-coverage.js';
import { checkChildSize, samePyramidValue, type StoredPart } from './pyramid-format.js';
import { SLOT_PITCH } from './shelves.js';
import type { Bounds } from './snapshot.js';
import { buildStaticGrid, checkDisjoint, checkGridBox } from './summary-grid.js';
import { MAX_PRIMARY_CHILDREN, MAX_ROWS, SUMMARY_TILE_SIZE } from './summary-partition.js';
import { reduceSummary } from './summary.js';
import { indexPorts } from './validation.js';

function box(b: Bounds): Box {
  return { u: b.minU, v: b.minV, spanU: b.maxU - b.minU, spanV: b.maxV - b.minV };
}

function sameOrigin(a: Point, b: Point | null): boolean {
  return b !== null && a.u === b.u && a.v === b.v;
}

function sameBox(a: Box, b: Box): boolean {
  return sameOrigin(a, b) && a.spanU === b.spanU && a.spanV === b.spanV;
}

function checkLeaf(s: PyramidSummary, leaf: LayoutLeaf): void {
  const { grid, u, v, spanU, spanV } = leaf;
  checkGridBox(leaf, s.fragment);
  check(
    leaf.logicalContainerId === s.id &&
      spanU >= 3 &&
      spanV >= 3 &&
      (s.kind === 'primary'
        ? leaf.id === s.fragment.fragmentId && sameBox(s.fragment, leaf)
        : s.kind === 'direct' &&
          leaf.id === 'b:' + s.id &&
          u > s.fragment.u &&
          v > s.fragment.v &&
          u + spanU < s.fragment.u + s.fragment.spanU &&
          v + spanV < s.fragment.v + s.fragment.spanV),
    'Invalid pyramid leaf',
  );
  if (s.kind === 'direct') {
    checkGridBox(box(s.bounds), leaf);
  }
  if (grid) {
    const { columns, rows, occupied } = grid;
    check(
      rows > 0 &&
        rows <= columns &&
        columns <= rows + 1 &&
        Number.isSafeInteger(columns * rows) &&
        occupied <= columns * rows &&
        occupied <= s.count &&
        grid.u === u + 1 &&
        grid.v > v &&
        grid.u + SLOT_PITCH * columns <= u + spanU &&
        grid.v + SLOT_PITCH * rows === v + spanV,
      'Invalid pyramid leaf grid',
    );
  }
}

function checkPhysical(s: PyramidSummary): void {
  const { id, fragment: f, parentId, parentOrigin, leaf, kind } = s;
  checkGridBox(f);
  check(
    f.logicalContainerId === id &&
      f.fragmentId === 'p:' + id &&
      parentId !== id &&
      f.spatialHostId === (parentId ?? id) &&
      f.spanU >= 3 &&
      f.spanV >= 3 &&
      sameBox(f, box(f.bounds)) &&
      f.bounds.minZ === 0 &&
      f.bounds.maxHeightZ >= 0,
    'Invalid pyramid primary',
  );
  if (f.ports?.length) {
    indexPorts(f.ports, f.spanU, f.spanV, id);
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
      Number.isSafeInteger(parentOrigin.v),
    'Invalid pyramid portal origin',
  );
  const u = physical.u - parentOrigin.u;
  const v = physical.v - parentOrigin.v;
  const expected = primary
    ? portalLink(f.fragmentId, 'p:' + parentId!, u, v)
    : portalLink(leaf!.id, f.fragmentId, u, v);
  check(
    (primary || sameOrigin(f, parentOrigin)) &&
      ((u > 0 && v > 0) || (primary && u === 0 && v === 0)) &&
      samePyramidValue(s.portalLink, expected),
    'Invalid pyramid portal link',
  );
}

function checkObject(s: PyramidSummary, row: PyramidObject, local: boolean): void {
  const { id, containerId, origin, ports, spanU, spanV, height, heightEnvelope } = row;
  checkGridBox(row, box(s.bounds));
  check(
    row.fragmentId === 'p:' + containerId &&
      (containerId === s.id
        ? s.kind !== 'group' && sameOrigin(s.fragment, origin)
        : !local &&
          s.kind !== 'direct' &&
          Number.isSafeInteger(origin.u) &&
          Number.isSafeInteger(origin.v) &&
          (sameOrigin(origin, s.fragment) ||
            (origin.u > s.fragment.u && origin.v > s.fragment.v)) &&
          origin.u >= s.bounds.minU &&
          origin.v >= s.bounds.minV) &&
      row.u > origin.u &&
      row.v > origin.v &&
      row.u + spanU < s.fragment.u + s.fragment.spanU &&
      row.v + spanV < s.fragment.v + s.fragment.spanV &&
      spanU > 0 &&
      spanV > 0 &&
      spanU <= 0xffffffff &&
      spanV <= 0xffffffff &&
      height >= 0 &&
      height <= heightEnvelope &&
      heightEnvelope <= s.bounds.maxHeightZ &&
      Math.fround(heightEnvelope) === heightEnvelope,
    'Invalid pyramid object geometry or owner',
  );
  if (ports.length) {
    indexPorts(ports, spanU, spanV, id);
    for (const port of ports) {
      check(
        Math.fround(port.z) <= heightEnvelope && port.z <= s.bounds.maxHeightZ,
        'Pyramid object excludes a port',
      );
    }
  }
}

function checkEntry(entry: PyramidEntry, exact = false): Box[] {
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
    // A wrapper has one coincident primary. A direct shelf would require
    // either a terminal or a second branch.
    check(
      !s.leaf &&
        peak?.containerId !== s.id &&
        s.extent === Math.max(fragment.spanU, fragment.spanV),
      'Invalid pyramid wrapper or peak owner',
    );
  }
  const region = box(bounds);
  checkGridBox(region, fragment);
  // Forced splits along free lanes carry no square address. For an advertised
  // square, the lower corners must agree even when a footprint extends past it.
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
          s.extent >= 3 &&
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
    if (kind === 'primary' && n > 1 && !s.leaf) {
      // Both a direct block and a child primary are inset from this shelf.
      // Only a direct object's owner can still be anchored at the shelf itself.
      check(
        (peak.containerId === s.id || (peak.origin.u > fragment.u && peak.origin.v > fragment.v)) &&
          peak.u > bounds.minU + 1 &&
          peak.v > bounds.minV + 1 &&
          peak.u + peak.spanU < bounds.maxU - 1 &&
          peak.v + peak.spanV < bounds.maxV - 1,
        'Invalid pyramid peak owner or inset',
      );
    }
  }
  if (exact) {
    return [];
  }
  const supports = validatePyramidCells(s);
  checkSlots(s, supports);
  return supports;
}

function checkSlot(leaf: LayoutLeaf, row: Box): void {
  const { grid } = leaf;
  check(
    row.u > leaf.u &&
      row.v > leaf.v &&
      row.u + row.spanU < leaf.u + leaf.spanU &&
      row.v + row.spanV < leaf.v + leaf.spanV,
    'Pyramid object outside the leaf inset',
  );
  if (row.spanU !== 1 || row.spanV !== 1) {
    check(!grid || row.v + row.spanV < grid.v, 'Pyramid site intersects a grid');
    return;
  }
  check(grid !== null, 'Missing pyramid grid');
  const y = (row.v - grid.v) / SLOT_PITCH;
  const x = (row.u - grid.u) / SLOT_PITCH;
  const col = y % 2 === 0 ? x : grid.columns - 1 - x;
  check(
    Number.isInteger(x) &&
      Number.isInteger(y) &&
      x >= 0 &&
      y >= 0 &&
      x < grid.columns &&
      y * grid.columns + col < grid.occupied,
    'Pyramid object outside the occupied grid',
  );
}

function checkSlots(s: PyramidSummary, rows: readonly Box[]): void {
  const { leaf, count, occupiedArea } = s;
  if (!leaf) {
    return;
  }
  let units = 0;
  for (const row of rows) {
    checkSlot(leaf, row);
    units += Number(row.spanU === 1 && row.spanV === 1);
  }
  const occupied = leaf.grid?.occupied ?? 0;
  // Every remaining non-unit site contributes at least two square units.
  check(
    units <= occupied &&
      occupied - units <= count - rows.length &&
      (occupied === count ? occupiedArea === count : occupiedArea >= 2 * count - occupied),
    'Invalid pyramid occupied slots',
  );
}

/** A technical part has no padding. Its area and density refer to its members' hull. */
function checkHull(s: PyramidSummary, members: readonly Box[]): void {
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

function checkTerminal(part: PyramidPart): void {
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
  checkSlots(s, rows);
  checkDisjoint(rows, 1);
  checkHull(s, rows);
  // A terminal exposes every member, so all grid fields are locally provable.
  const cells = buildStaticGrid(s.fragment, s.bounds, rows, s.peak, false, rows.length);
  check(samePyramidValue(s.cells, cells), 'Pyramid grid does not match exact objects');
}

function checkChildren(part: StoredPart, owners: Set<string>, supports: Box[]): void {
  const { summary: s, children } = part;
  let first = part.firstTerminal;
  let extent = 0;
  const rectangles: Box[] = [];
  const physical: Box[] = [];
  const cuts: Box[][] = [];
  const mixed = s.kind === 'primary' && !s.leaf;
  for (const [i, child] of children.entries()) {
    const { summary: c, ref, childCount, firstTerminal, endTerminal } = child;
    // Preorder reserves one ID per terminal. Only the remaining IDs before
    // the next sibling can belong to internal descendants.
    const next = children[i + 1]?.ref.partId;
    const terminals = childCount ? endTerminal - firstTerminal : 0;
    const internal = next === undefined ? undefined : next - ref.partId - 1 - terminals;
    check(
      child.parentPartId === part.ref.partId &&
        firstTerminal === first &&
        (i > 0 || ref.partId === part.ref.partId + 1) &&
        (internal === undefined || (childCount ? internal >= 0 : internal === 0)),
      'Invalid pyramid child address or coverage',
    );
    first = endTerminal;
    cuts.push(checkEntry(child));
    checkChildSize(child, part.worldPackId, internal);
    checkGridBox(box(c.bounds), box(s.bounds));
    check(c.bounds.maxHeightZ <= s.bounds.maxHeightZ, 'Pyramid bounds exclude a child');
    if (c.kind === 'primary') {
      check(
        !owners.has(c.id) &&
          c.parentId === s.id &&
          sameOrigin(s.fragment, c.parentOrigin) &&
          (children.length === 1
            ? sameBox(c.fragment, s.fragment)
            : !sameOrigin(c.fragment, s.fragment) &&
              c.fragment.u + c.fragment.spanU < s.fragment.u + s.fragment.spanU &&
              c.fragment.v + c.fragment.spanV < s.fragment.v + s.fragment.spanV),
        'Invalid pyramid child owner or inset',
      );
      owners.add(c.id);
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
    if (c.kind === 'direct') {
      check(
        s.kind !== 'group' &&
          (mixed ? !!c.leaf && child === children.at(-1) && children.length > 1 : c.leaf === null),
        'Invalid pyramid direct branch',
      );
    } else {
      check(s.kind === 'group' || mixed, 'Unexpected pyramid physical child');
    }
    const footprint = c.leaf ?? box(c.bounds);
    if (c.kind === 'primary' || c.leaf) {
      // Only physical siblings need a free lane. Technical hulls may touch.
      for (const other of physical) {
        check(
          footprint.v === other.v
            ? footprint.u + footprint.spanU < other.u || other.u + other.spanU < footprint.u
            : footprint.v + footprint.spanV < other.v || other.v + other.spanV < footprint.v,
          'Missing pyramid shelf passage',
        );
      }
      physical.push(footprint);
    }
    rectangles.push(footprint);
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
  if (children.length === 1) {
    check(
      samePyramidValue(s.cells, children[0]!.summary.cells),
      'Pyramid grid differs from its single child',
    );
  } else if (s.cells[0]?.far) {
    checkSlots(s, known);
    validateFarExpansion(s, known, children);
  } else {
    // A near parent fits the same 16-by-16 limit for every contained child.
    // Different physical anchors can still put a footprint in a different cell.
    const order = (a: Box, b: Box) => a.v - b.v || a.u - b.u;
    supports.sort(order);
    known.sort(order);
    check(
      known.length === supports.length && supports.every((row, i) => sameBox(row, known[i]!)),
      'Pyramid supports differ from child footprints',
    );
  }
  // The cut covers every exact support in a near parent. Check lanes once,
  // including those between members of different technical branches.
  checkDisjoint(known, 1);
  if (children.length > 1) {
    validateChildVotes(s, children, cuts);
  }
}

/** Only local records and immediate children are read. Sizes and scalar types have
 * already been checked by the packet decoder. Never allocate by a global rank. */
export function validatePyramidPart(part: StoredPart, rootCount: number): void {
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
  if (childCount) {
    checkChildren(part, owners, supports);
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
