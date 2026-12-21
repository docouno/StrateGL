import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { Container, LayoutLeaf, Port } from './model.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import { drain } from './steps.js';
import { checkDisjointSteps, checkGridBox } from './summary-grid.js';
import {
  MAX_PRIMARY_CHILDREN,
  MAX_ROWS,
  SLOT_PITCH,
  overlaps,
  partitionSteps,
} from './summary-partition.js';
import { stableSort } from './summary-sort.js';
import type { SummaryRegion } from './summary.js';
import { readValidBounds } from './validate-snapshot.js';

export interface SummarySource {
  readonly fragments: readonly PackedFragment[];
  readonly containers: readonly Container[];
  readonly nodes: readonly { readonly ports?: readonly Port[] }[];
  readonly landmarks: readonly { readonly ports?: readonly Port[] }[];
}

/** Only ports above a rounded envelope need an extra bound during subdivision. */
export interface SummaryRow extends Box {
  readonly rank: number;
  readonly id: string;
  readonly heightEnvelope: number;
  readonly maxPortZ?: number;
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

function rowBounds(source: SummarySource, rows: SummaryRow[]): Bounds {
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
    if (row.maxPortZ !== undefined) {
      maxHeightZ = Math.max(maxHeightZ, row.maxPortZ);
    } else {
      maxHeightZ = Math.max(maxHeightZ, row.heightEnvelope);
      const item = source.nodes[row.rank] ?? source.landmarks[row.rank - source.nodes.length];
      const ports = item?.ports;
      if (ports) {
        for (let i = 0; i < ports.length; i++) {
          maxHeightZ = Math.max(maxHeightZ, ports[i]!.z);
        }
      }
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

function checkedPrimaryHeight(fragment: PackedFragment): number {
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
  return bounds.maxHeightZ;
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

// A cell vacated by an edit must have the same owner after a reload. Split the
// physical field, including reserve, rather than its current set of occupants.
// Each split leaves a whole routing lane between its two rectangles.
function partitionField(
  fragmentIndex: number,
  grid: NonNullable<LayoutLeaf['grid']>,
  rows: SummaryRow[],
): Part {
  function split(x: number, y: number, columns: number, count: number, items: SummaryRow[]): Part {
    const minU = grid.u + x * SLOT_PITCH;
    const minV = grid.v + y * SLOT_PITCH;
    const children: Part[] = [];
    if (columns * count > MAX_ROWS) {
      const vertical = columns >= count;
      const half = Math.floor((vertical ? columns : count) / 2);
      const cut = (vertical ? minU : minV) + half * SLOT_PITCH;
      const left: SummaryRow[] = [];
      const right: SummaryRow[] = [];
      for (const row of items) {
        ((vertical ? row.u : row.v) < cut ? left : right).push(row);
      }
      if (vertical) {
        children.push(
          split(x, y, half, count, left),
          split(x + half, y, columns - half, count, right),
        );
      } else {
        children.push(
          split(x, y, columns, half, left),
          split(x, y + half, columns, count - half, right),
        );
      }
    }
    const maxHeightZ = children.length
      ? Math.max(children[0]!.bounds.maxHeightZ, children[1]!.bounds.maxHeightZ)
      : items.reduce((z, row) => Math.max(z, row.maxPortZ ?? row.heightEnvelope), 0);
    return {
      kind: 'direct',
      fragmentIndex,
      children,
      rows: children.length ? [] : items.map((row) => row.rank),
      level: children.length ? Math.max(children[0]!.level, children[1]!.level) + 1 : 0,
      tileU: x,
      tileV: y,
      bounds: {
        minU,
        minV,
        minZ: 0,
        maxU: minU + (columns - 1) * SLOT_PITCH + 1,
        maxV: minV + (count - 1) * SLOT_PITCH + 1,
        maxHeightZ,
      },
      extent: items.length ? SLOT_PITCH : 0,
      exact: false,
    };
  }
  return split(0, 0, grid.columns, grid.rows, rows);
}

function* subdivide(
  source: SummarySource,
  owner: Part,
  rows: SummaryRow[],
  leaf?: LayoutLeaf,
): Generator<void> {
  const { fragments } = source;
  const { children, fragmentIndex } = owner;
  const fragment = fragments[fragmentIndex]!;
  const sortedRows = yield* stableSort(rows, (a, b) => a.v - b.v || a.u - b.u || byId(a.id, b.id));
  const grid = leaf?.grid?.occupied ? leaf.grid : undefined;
  const capacity = grid
    ? grid.columns * grid.rows + sortedRows.length - grid.occupied
    : sortedRows.length;
  if (!children.length && capacity <= MAX_ROWS) {
    yield* checkDisjointSteps(sortedRows, []);
    owner.rows = sortedRows.map((row) => row.rank);
    owner.extent = sortedRows.length ? SLOT_PITCH : 0;
    return;
  }
  const primary = (part: Part) => fragments[part.fragmentIndex]!;
  const descendants: PackedFragment[] = [];
  for (const part of children) {
    const child = primary(part);
    checkGridBox(child, fragment);
    check(
      child.bounds.maxHeightZ <= fragment.bounds.maxHeightZ,
      'Summary bounds exclude a descendant',
    );
    descendants.push(child);
    if (descendants.length % 2048 === 0) {
      yield;
    }
  }
  yield* checkDisjointSteps(sortedRows, descendants);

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
    partitionSteps(
      fragment,
      items,
      MAX_PRIMARY_CHILDREN,
      primary,
      (batch) => (batch.length === 1 ? batch[0]! : group(batch)),
      group,
      keepExact,
    );
  const sortedChildren =
    children.length > 1
      ? yield* stableSort(children, (a, b) => {
          const x = primary(a);
          const y = primary(b);
          return x.v - y.v || x.u - y.u || byId(x.logicalContainerId, y.logicalContainerId);
        })
      : children;
  if (sortedChildren !== children) {
    owner.children = sortedChildren;
  }
  if (sortedChildren.length > MAX_PRIMARY_CHILDREN) {
    if (!sortedRows.length) {
      owner.children = (yield* groupChildren(sortedChildren)).children;
    } else {
      // Preserve the shelf and the space to either side of the direct leaf.
      // Its first occupied row and leftmost item have a one-unit inset.
      const top = leaf?.v ?? sortedRows[0]!.v - 1;
      let left = leaf?.u ?? Infinity;
      for (let i = 0; !leaf && i < sortedRows.length; i++) {
        left = Math.min(left, sortedRows[i]!.u - 1);
        if ((i + 1) % 4096 === 0) {
          yield;
        }
      }
      const sides: Part[][] = [[], [], [], []];
      let scanned = 0;
      for (const child of sortedChildren) {
        const { u, v } = primary(child);
        sides[v < top ? 0 : v > top ? 3 : u < left ? 1 : 2]!.push(child);
        if (++scanned % 4096 === 0) {
          yield;
        }
      }
      const grouped: Part[] = [];
      for (const side of sides) {
        if (side.length) {
          grouped.push(yield* groupChildren(side));
        }
      }
      owner.children = grouped;
    }
  }
  if (sortedRows.length) {
    const field =
      grid &&
      partitionField(
        fragmentIndex,
        grid,
        sortedRows.filter((item) => item.spanU === 1 && item.spanV === 1),
      );
    const sites = field
      ? sortedRows.filter((item) => item.spanU !== 1 || item.spanV !== 1)
      : sortedRows;
    const shelf = sites.length
      ? yield* partitionSteps(
          fragment,
          sites,
          MAX_ROWS,
          (row) => row,
          (items): Part => ({
            kind: 'direct',
            fragmentIndex,
            children: [],
            rows: items.map((row) => row.rank),
            level: 0,
            tileU: 0,
            tileV: 0,
            bounds: rowBounds(source, items),
            extent: SLOT_PITCH,
            exact: false,
          }),
          (items) => branch('direct', items),
          keepExact,
        )
      : undefined;
    const direct = field && shelf ? branch('direct', [shelf, field]) : (field ?? shelf!);
    if (sortedChildren.length) {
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

interface SummaryTreeParts {
  order: (Omit<Part, 'children'> & { children: number[]; parent: number })[];
  regionByFragment: Int32Array<ArrayBuffer>;
  regionByRank: Int32Array<ArrayBuffer>;
}

export function* buildSummaryTreeSteps(
  source: SummarySource,
  direct: SummaryRow[][],
  placement?: readonly LayoutLeaf[],
): Generator<void, SummaryTreeParts> {
  const { fragments } = source;
  const byId = new Map<string, Part>();
  const parts: Part[] = [];
  let scanned = 0;
  for (const [fragmentIndex, fragment] of fragments.entries()) {
    if (++scanned % 1024 === 0) {
      yield;
    }
    const maxHeightZ = checkedPrimaryHeight(fragment);
    for (const port of fragment.ports ?? []) {
      if (++scanned % 1024 === 0) {
        yield;
      }
      check(port.z <= maxHeightZ, 'Summary bounds exclude a port');
    }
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
    parts.push(part);
  }
  let root: Part | undefined;
  for (const [index, { id, parentId }] of source.containers.entries()) {
    if (index && index % 2048 === 0) {
      yield;
    }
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
  const leaves = placement && new Map(placement.map((leaf) => [leaf.logicalContainerId, leaf]));
  let visited = 0;
  for (const owner of parts) {
    const rows = direct[owner.fragmentIndex] ?? [];
    visited += 1 + owner.children.length + rows.length;
    if (visited >= 1024) {
      visited = 0;
      yield;
    }
    yield* subdivide(
      source,
      owner,
      rows,
      leaves?.get(fragments[owner.fragmentIndex]!.logicalContainerId),
    );
  }
  const order: SummaryTreeParts['order'] = [];
  const regionByFragment = new Int32Array(fragments.length);
  const regionByRank = new Int32Array(source.nodes.length + source.landmarks.length);
  let primaryCount = 0;
  const pending = [{ part: root, parent: -1 }];
  while (pending.length) {
    const { part, parent } = pending.pop()!;
    visited += 1 + part.rows.length + part.children.length;
    if (visited >= 2048) {
      visited = 0;
      yield;
    }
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

export function buildSummaryTree(source: SummarySource, direct: SummaryRow[][]): SummaryTreeParts {
  return drain(buildSummaryTreeSteps(source, direct));
}
