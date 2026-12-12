import { check } from '../guards.js';
import { SLOT_PITCH } from './shelves.js';
import type { Box } from './graph.js';
import type { Container, Port } from './model.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import { MAX_PRIMARY_CHILDREN, MAX_ROWS, overlaps, partition } from './summary-partition.js';
import type { SummaryRegion } from './summary.js';
import { checkDisjoint, checkGridBox } from './summary-grid.js';
import { readValidBounds } from './validate-snapshot.js';

interface Source {
  readonly fragments: readonly PackedFragment[];
  readonly containers: readonly Container[];
  readonly nodes: readonly { readonly ports?: readonly Port[] }[];
  readonly landmarks: readonly { readonly ports?: readonly Port[] }[];
}

interface Row extends Box {
  readonly rank: number;
  readonly id: string;
  readonly heightEnvelope: number;
}

interface Part {
  kind: SummaryRegion['kind'];
  fragmentIndex: number;
  children: Part[];
  rows: number[];
  level: number;
  tileU: number;
  tileV: number;
  /** Physical edges for partitioning, area and grid placement. */
  bounds: Bounds;
  /** A packed ground edge can round outside its physical rectangle. */
  cullingBounds?: Bounds;
  extent: number;
  exact: boolean;
}

function union(children: Part[], culling = false): Bounds {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = 0;
  for (const child of children) {
    const bounds = culling ? (child.cullingBounds ?? child.bounds) : child.bounds;
    minU = Math.min(minU, bounds.minU);
    minV = Math.min(minV, bounds.minV);
    maxU = Math.max(maxU, bounds.maxU);
    maxV = Math.max(maxV, bounds.maxV);
    maxHeightZ = Math.max(maxHeightZ, bounds.maxHeightZ);
  }
  return { minU, minV, minZ: 0, maxU, maxV, maxHeightZ };
}

function rowBounds(source: Source, rows: Row[]): Bounds {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = 0;
  for (const row of rows) {
    minU = Math.min(minU, row.u);
    minV = Math.min(minV, row.v);
    maxU = Math.max(maxU, row.u + row.spanU);
    maxV = Math.max(maxV, row.v + row.spanV);
    maxHeightZ = Math.max(maxHeightZ, row.heightEnvelope);
    const item = source.nodes[row.rank] ?? source.landmarks[row.rank - source.nodes.length]!;
    for (const port of item.ports ?? []) {
      maxHeightZ = Math.max(maxHeightZ, port.z);
    }
  }
  return { minU, minV, minZ: 0, maxU, maxV, maxHeightZ };
}

function maxExtent(children: Part[], fragments: readonly PackedFragment[]): number {
  let extent = 0;
  for (const child of children) {
    if (child.kind === 'primary') {
      const fragment = fragments[child.fragmentIndex]!;
      extent = Math.max(extent, fragment.spanU, fragment.spanV);
    } else {
      extent = Math.max(extent, child.extent);
    }
  }
  return extent;
}

function checkPrimary(fragment: PackedFragment): void {
  checkGridBox(fragment);
  const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
  readValidBounds(fragment.bounds, bounds, 'Invalid summary bounds');
  check(
    bounds.minU <= fragment.u &&
      bounds.minV <= fragment.v &&
      bounds.minZ === 0 &&
      bounds.maxU >= fragment.u + fragment.spanU &&
      bounds.maxV >= fragment.v + fragment.spanV,
    'Summary bounds exclude the primary fragment',
  );
  for (const port of fragment.ports ?? []) {
    check(port.z <= bounds.maxHeightZ, 'Summary bounds exclude a port');
  }
}

function byId(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

function keepExact(part: Part): void {
  const pending = [part];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.kind !== 'primary' && !current.exact) {
      current.exact = true;
      pending.push(...current.children);
    }
  }
}

function subdivide(source: Source, owner: Part, rows: Row[]): void {
  const { fragments } = source;
  const { children, fragmentIndex } = owner;
  const fragment = fragments[fragmentIndex]!;
  rows.sort((a, b) => a.v - b.v || a.u - b.u || byId(a.id, b.id));
  if (!children.length && rows.length <= MAX_ROWS) {
    checkDisjoint(rows);
    owner.rows = rows.map((row) => row.rank);
    owner.extent = rows.length ? SLOT_PITCH : 0;
    return;
  }
  const primary = (part: Part) => fragments[part.fragmentIndex]!;
  const descendants = children.map(primary);
  for (const child of descendants) {
    checkGridBox(child, fragment);
    check(
      child.bounds.maxHeightZ <= fragment.bounds.maxHeightZ,
      'Summary bounds exclude a descendant',
    );
  }
  checkDisjoint([...rows, ...descendants]);

  function branch(kind: 'group' | 'direct', items: Part[]): Part {
    const result: Part = {
      kind,
      fragmentIndex,
      children: items,
      rows: [],
      level: 0,
      tileU: 0,
      tileV: 0,
      bounds: union(items),
      extent: maxExtent(items, fragments),
      exact: false,
    };
    if (items.some((item) => item.cullingBounds)) {
      result.cullingBounds = union(items, true);
    }
    return result;
  }
  const group = (items: Part[]) => branch('group', items);
  const groupChildren = (items: Part[]) =>
    partition(
      fragment,
      items,
      MAX_PRIMARY_CHILDREN,
      primary,
      (batch) => (batch.length === 1 ? batch[0]! : group(batch)),
      group,
      keepExact,
    );
  children.sort((a, b) => {
    const x = primary(a);
    const y = primary(b);
    return x.v - y.v || x.u - y.u || byId(x.logicalContainerId, y.logicalContainerId);
  });
  if (children.length > MAX_PRIMARY_CHILDREN) {
    if (!rows.length) {
      owner.children = groupChildren(children).children;
    } else {
      // Preserve the shelf and the space to either side of the direct leaf.
      // Its first occupied row and leftmost item have a one-unit inset.
      const top = rows[0]!.v - 1;
      const left = rows.reduce((u, row) => Math.min(u, row.u - 1), Infinity);
      const sides: Part[][] = [[], [], [], []];
      for (const child of children) {
        const { u, v } = primary(child);
        sides[v < top ? 0 : v > top ? 3 : u < left ? 1 : 2]!.push(child);
      }
      owner.children = sides.filter((side) => side.length).map(groupChildren);
    }
  }
  if (rows.length) {
    const direct = partition(
      fragment,
      rows,
      MAX_ROWS,
      (row) => row,
      (items): Part => ({
        kind: 'direct',
        fragmentIndex,
        children: [],
        rows: items.map((item) => item.rank),
        level: 0,
        tileU: 0,
        tileV: 0,
        bounds: rowBounds(source, items),
        extent: SLOT_PITCH,
        exact: false,
      }),
      (items) => branch('direct', items),
      keepExact,
    );
    if (children.length) {
      owner.children.push(direct);
      // A hand-placed scene can surround an unrelated primary with direct rows.
      for (const a of owner.children) {
        if (owner.children.some((b) => b !== a && overlaps(a.bounds, b.bounds))) {
          keepExact(a);
        }
      }
    } else {
      owner.children = direct.children;
    }
  }
  owner.extent = maxExtent(owner.children, fragments);
}

interface SummaryTree {
  order: (Omit<Part, 'children'> & { children: number[]; parent: number })[];
  regionByFragment: Int32Array;
  regionByRank: Int32Array;
}

export function buildSummaryTree(source: Source, direct: Row[][]): SummaryTree {
  const { fragments } = source;
  const byId = new Map<string, Part>();
  const parts: Part[] = fragments.map((fragment, fragmentIndex) => {
    checkPrimary(fragment);
    const part: Part = {
      kind: 'primary',
      fragmentIndex,
      children: [],
      rows: [],
      level: 0,
      tileU: 0,
      tileV: 0,
      extent: 0,
      bounds: fragment.bounds,
      exact: false,
    };
    const { bounds, u, v, spanU, spanV } = fragment;
    if (
      bounds.minU !== u ||
      bounds.minV !== v ||
      bounds.maxU !== u + spanU ||
      bounds.maxV !== v + spanV
    ) {
      part.cullingBounds = bounds;
      part.bounds = { ...bounds, minU: u, minV: v, maxU: u + spanU, maxV: v + spanV };
    }
    byId.set(fragment.logicalContainerId, part);
    return part;
  });
  let root: Part | undefined;
  for (const { id, parentId } of source.containers) {
    const part = byId.get(id)!;
    check(
      fragments[part.fragmentIndex]!.spatialHostId === (parentId ?? id),
      'Expected summary ownership to match the spatial host',
    );
    if (parentId === null) {
      check(!root, 'Expected one summary root');
      root = part;
    } else {
      byId.get(parentId)!.children.push(part);
    }
  }
  check(root !== undefined, 'Missing summary root');
  for (const owner of parts) {
    subdivide(source, owner, direct[owner.fragmentIndex]!);
  }
  const order: SummaryTree['order'] = [];
  const regionByFragment = new Int32Array(fragments.length);
  const regionByRank = new Int32Array(source.nodes.length + source.landmarks.length);
  let primaryCount = 0;
  const pending = [{ part: root, parent: -1 }];
  while (pending.length) {
    const { part, parent } = pending.pop()!;
    const index = order.length;
    order.push({ ...part, children: [], parent });
    if (parent >= 0) {
      order[parent]!.children.push(index);
    }
    if (part.kind === 'primary') {
      regionByFragment[part.fragmentIndex] = index;
      primaryCount++;
    }
    for (const rank of part.rows) {
      regionByRank[rank] = index;
    }
    for (let i = part.children.length - 1; i >= 0; i--) {
      pending.push({ part: part.children[i]!, parent: index });
    }
  }
  check(primaryCount === fragments.length, 'Invalid summary hierarchy');
  return { order, regionByFragment, regionByRank };
}
