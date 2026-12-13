import { check } from '../guards.js';
import { SLOT_PITCH } from './shelves.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import type { SummaryPeak, SummaryRegion } from './summary.js';
import { checkDisjoint, checkGridBox } from './summary-grid.js';
import { stableSort } from './summary-sort.js';
import { readValidBounds } from './validate-snapshot.js';

export const SUMMARY_TILE_SIZE = 16;
export const SUMMARY_TILE_CAPACITY: number = SUMMARY_TILE_SIZE * SUMMARY_TILE_SIZE;

interface Part {
  kind: SummaryRegion['kind'];
  fragmentIndex: number;
  children: Part[];
  rows: number[];
  level: number;
  tileU: number;
  tileV: number;
  bounds: Bounds;
  extent: number;
}

function union(children: Part[]): Bounds {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = 0;
  for (const { bounds } of children) {
    minU = Math.min(minU, bounds.minU);
    minV = Math.min(minV, bounds.minV);
    maxU = Math.max(maxU, bounds.maxU);
    maxV = Math.max(maxV, bounds.maxV);
    maxHeightZ = Math.max(maxHeightZ, bounds.maxHeightZ);
  }
  return { minU, minV, minZ: 0, maxU, maxV, maxHeightZ };
}

/** Only ports above a rounded envelope need an extra bound during subdivision. */
export interface DirectRow extends SummaryPeak {
  readonly maxPortZ?: number;
}

function rowBounds(rows: DirectRow[]): Bounds {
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
    maxHeightZ = Math.max(maxHeightZ, row.maxPortZ ?? row.heightEnvelope);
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

interface Tile<T> {
  tileU: number;
  tileV: number;
  items: T[];
}

/** Occupied squares only. Coordinates come from lower corners, never the chunk grid. */
function* buckets<T>(
  fragment: PackedFragment,
  side: number,
  entries: T[],
  position: (entry: T) => { u: number; v: number },
): Generator<void, Tile<T>[]> {
  const columns = Math.ceil(fragment.spanU / side);
  const tiles = new Map<number, Tile<T>>();
  const occupied: Tile<T>[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (i && i % 2048 === 0) {
      yield;
    }
    const entry = entries[i]!;
    const { u, v } = position(entry);
    const tileU = Math.floor((u - fragment.u) / side);
    const tileV = Math.floor((v - fragment.v) / side);
    const key = tileV * columns + tileU;
    let tile = tiles.get(key);
    if (!tile) {
      tiles.set(key, (tile = { tileU, tileV, items: [] }));
      occupied.push(tile);
    }
    tile.items.push(entry);
  }
  return yield* stableSort(occupied, (a, b) => a.tileV - b.tileV || a.tileU - b.tileU);
}

function* partition<T>(
  owner: Part,
  fragments: readonly PackedFragment[],
  kind: 'direct' | 'group',
  entries: T[],
  position: (item: T) => { u: number; v: number },
  make: (items: T[]) => Part,
): Generator<void, Part> {
  if (entries.length <= SUMMARY_TILE_CAPACITY) {
    return make(entries);
  }
  const { fragmentIndex } = owner;
  const fragment = fragments[fragmentIndex]!;
  let side = SUMMARY_TILE_SIZE;
  let parts: Part[] = [];
  let visited = 0;
  for (const { items, tileU, tileV } of yield* buckets(fragment, side, entries, position)) {
    visited += items.length;
    if (visited >= 2048) {
      visited = 0;
      yield;
    }
    const part = make(items);
    if (part.kind !== 'primary') {
      part.tileU = tileU;
      part.tileV = tileV;
    }
    parts.push(part);
  }
  // Each higher square has at most four occupied children. A skipped
  // level never changes a child's original footprint or logical owner.
  for (let level = 1; parts.length > 1; level++) {
    side *= 2;
    const tiles = yield* buckets(fragment, side, parts, (part) => {
      if (part.kind === 'primary') {
        return fragments[part.fragmentIndex]!;
      }
      const step = SUMMARY_TILE_SIZE * 2 ** part.level;
      return { u: fragment.u + part.tileU * step, v: fragment.v + part.tileV * step };
    });
    parts = [];
    for (const { items, tileU, tileV } of tiles) {
      if (parts.length && parts.length % 1024 === 0) {
        yield;
      }
      parts.push(
        items.length === 1
          ? items[0]!
          : {
              kind,
              fragmentIndex,
              children: items,
              rows: [],
              tileU,
              tileV,
              level,
              extent: maxExtent(items, fragments),
              bounds: union(items),
            },
      );
    }
  }
  return parts[0]!;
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

function orderedRanks(rows: SummaryPeak[]): number[] {
  rows.sort((a, b) => a.v - b.v || a.u - b.u || byId(a.id, b.id));
  return rows.map((row) => row.rank);
}

function* subdivide(
  fragments: readonly PackedFragment[],
  owner: Part,
  rows: DirectRow[],
): Generator<void> {
  const { children, fragmentIndex } = owner;
  const fragment = fragments[fragmentIndex]!;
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
  yield* checkDisjoint(rows, descendants);
  // Tiles are ordered separately. Sort only within each terminal tile, where
  // disjoint integer lower corners limit the number of items to the tile capacity.
  if (!children.length && rows.length <= SUMMARY_TILE_CAPACITY) {
    owner.rows = orderedRanks(rows);
    owner.extent = rows.length ? SLOT_PITCH : 0;
    return;
  }
  function byPosition(a: Part, b: Part): number {
    const x = primary(a);
    const y = primary(b);
    return x.v - y.v || x.u - y.u || byId(x.logicalContainerId, y.logicalContainerId);
  }
  if (children.length > SUMMARY_TILE_CAPACITY) {
    const group = yield* partition(owner, fragments, 'group', children, primary, (items) =>
      items.length === 1
        ? items[0]!
        : {
            kind: 'group',
            fragmentIndex,
            children: items.sort(byPosition),
            rows: [],
            level: 0,
            tileU: 0,
            tileV: 0,
            bounds: union(items),
            extent: maxExtent(items, fragments),
          },
    );
    owner.children = rows.length ? [group] : group.children;
  } else {
    children.sort(byPosition);
  }
  if (rows.length) {
    const direct = yield* partition(
      owner,
      fragments,
      'direct',
      rows,
      (row) => row,
      (items) => ({
        kind: 'direct',
        fragmentIndex,
        children: [],
        rows: orderedRanks(items),
        level: 0,
        tileU: 0,
        tileV: 0,
        bounds: rowBounds(items),
        extent: SLOT_PITCH,
      }),
    );
    if (children.length) {
      owner.children.push(direct);
    } else {
      owner.children = direct.children;
    }
  }
  owner.extent = maxExtent(owner.children, fragments);
}

interface SummaryTree {
  order: (Omit<Part, 'children'> & { children: number[]; parent: number })[];
  regionByFragment: Int32Array<ArrayBuffer>;
  regionByRank: Int32Array<ArrayBuffer>;
}

export function* buildSummaryTree(
  snapshot: SceneSnapshot,
  direct: DirectRow[][],
): Generator<void, SummaryTree> {
  const { fragments } = snapshot;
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
    };
    byId.set(fragment.logicalContainerId, part);
    parts.push(part);
  }
  let root: Part | undefined;
  for (const [index, { id, parentId }] of snapshot.containers.entries()) {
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
  let visited = 0;
  for (const owner of parts) {
    const rows = direct[owner.fragmentIndex] ?? [];
    visited += 1 + owner.children.length + rows.length;
    if (visited >= 1024) {
      visited = 0;
      yield;
    }
    yield* subdivide(fragments, owner, rows);
  }
  const order: SummaryTree['order'] = [];
  const regionByFragment = new Int32Array(fragments.length);
  const regionByRank = new Int32Array(snapshot.nodes.length + snapshot.landmarks.length);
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
