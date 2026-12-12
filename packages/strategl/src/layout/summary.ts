import { check, own } from '../guards.js';
import type { RowAddress } from './handle.js';
import { SPATIAL_NODE_SIZE } from './packed-tree.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import { readValidBounds } from './validate-snapshot.js';
import {
  buildGrid,
  checkDisjoint,
  checkGridBox,
  measureCell,
  type SummaryCell,
  type GridMember,
} from './summary-grid.js';

export { RUN_STRIDE, type SummaryCell } from './summary-grid.js';

export interface SummaryPeak {
  readonly id: string;
  readonly address: RowAddress;
  readonly containerId: string;
  readonly fragmentId: string;
  readonly fragmentIndex: number;
  /** Source order, with landmarks following all nodes. */
  readonly rank: number;
  readonly landmarkKind?: string;
  readonly u: number;
  readonly v: number;
  readonly spanU: number;
  readonly spanV: number;
  readonly heightEnvelope: number;
  readonly height: number;
}

export interface SummaryTotals {
  readonly count: number;
  readonly occupiedArea: number;
  readonly density: number;
  readonly heightSum: number;
  readonly meanHeight: number;
  readonly peak: SummaryPeak | null;
  readonly bounds: Bounds;
}

/** Transferable subset. No links to the reduction tree or hidden objects. */
export interface SummaryRegion extends SummaryTotals {
  readonly id: string;
  readonly fragment: PackedFragment;
  readonly fragmentIndex: number;
  readonly extent: number;
  readonly cells: readonly SummaryCell[];
}

export interface SummaryPatch {
  readonly regionIndex: number;
  readonly peak: SummaryPeak | null;
  readonly cells: readonly number[];
  readonly nextCells: readonly SummaryCell[];
  readonly visited: number;
  commit(): void;
}

export interface SummaryModel {
  readonly regions: readonly SummaryRegion[];
  /** Region index for each fragment, including the region itself. -1 outside. */
  readonly regionByFragment: Int32Array;
  /** Indexed by fragment, including ancestors above the summaries. */
  readonly totals: readonly SummaryTotals[];
  preparePatch(id: string, height: number): SummaryPatch | null;
}

interface Measure {
  heightSum: number;
  peak: SummaryPeak | null;
}

interface Reduction extends Measure {
  parent?: Reduction;
  children?: Reduction[];
  totals?: SummaryTotals;
  count: number;
  occupiedArea: number;
}

type Leaf = Reduction & GridMember;

function measure(children: Reduction[], changed?: Reduction, next?: Measure): Measure {
  let heightSum = 0;
  let peak: SummaryPeak | null = null;
  for (const child of children) {
    const value = child === changed ? next! : child;
    heightSum += value.heightSum;
    const candidate = value.peak;
    if (
      candidate &&
      (!peak ||
        candidate.height > peak.height ||
        (candidate.height === peak.height && candidate.id < peak.id))
    ) {
      peak = candidate;
    }
  }
  return { heightSum, peak };
}

function join(children: Reduction[]): Reduction {
  const parent: Reduction = { ...measure(children), children, count: 0, occupiedArea: 0 };
  for (const child of children) {
    child.parent = parent;
    parent.count += child.count;
    parent.occupiedArea += child.occupiedArea;
  }
  return parent;
}

function reduce(children: Reduction[]): Reduction {
  while (children.length > SPATIAL_NODE_SIZE) {
    const parents: Reduction[] = [];
    for (let i = 0; i < children.length; i += SPATIAL_NODE_SIZE) {
      parents.push(join(children.slice(i, i + SPATIAL_NODE_SIZE)));
    }
    children = parents;
  }
  return join(children);
}

export function forEachSummaryRegion(ids: readonly string[], visit: (id: string) => void): void {
  check(Array.isArray(ids), 'Expected an array of summary regions');
  const length = ids.length;
  for (let i = 0; i < length; i++) {
    const id: unknown = own(ids, i);
    check(typeof id === 'string', 'Expected a container ID in summaryRegions');
    visit(id);
  }
}

function hierarchy({ fragments, containers }: SceneSnapshot, ids: readonly string[]) {
  const byId = new Map(fragments.map((f, index) => [f.logicalContainerId, index]));
  const requested = new Set<string>();
  forEachSummaryRegion(ids, (id) => {
    check(byId.has(id), 'Expected a container ID in summaryRegions');
    check(!requested.has(id), 'Duplicate summary region');
    requested.add(id);
  });
  const selected = [...requested].sort().map((id) => byId.get(id)!);
  const regionByFragment = new Int32Array(fragments.length).fill(-1);
  selected.forEach((index, region) => {
    regionByFragment[index] = region;
  });
  const children = fragments.map((): number[] => []);
  const order: number[] = [];
  for (const { id, parentId } of containers) {
    const index = byId.get(id)!;
    check(
      fragments[index]!.spatialHostId === (parentId ?? id),
      'Expected summary ownership to match the spatial host',
    );
    if (parentId === null) {
      order.push(index);
    } else {
      children[byId.get(parentId)!]!.push(index);
    }
  }
  const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
  for (let i = 0; i < order.length; i++) {
    const index = order[i]!;
    const region = regionByFragment[index]!;
    if (region >= 0) {
      const fragment = fragments[index]!;
      checkGridBox(fragment);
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
    for (const child of children[index]!) {
      if (region >= 0) {
        check(regionByFragment[child] === -1, 'Nested summary regions');
        regionByFragment[child] = region;
      }
      order.push(child);
    }
  }
  check(order.length === fragments.length, 'Invalid summary hierarchy');
  checkDisjoint(selected.map((index) => fragments[index]!));
  return { selected, children, order, regionByFragment };
}

function byIdOrder(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

function checkHeight(height: number, envelope: number): void {
  check(Number.isFinite(height) && height >= 0 && height <= envelope, 'Invalid summary height');
}

/** Prepare once from the same validated snapshot as the detail index. */
export function buildSummaries(
  snapshot: SceneSnapshot,
  ids: readonly string[],
  height: (address: RowAddress) => number,
): SummaryModel {
  const { fragments } = snapshot;
  const { selected, children, order, regionByFragment } = hierarchy(snapshot, ids);
  check(
    !selected.length || (!snapshot.corridorIds.length && !snapshot.edgeSpans.startU.length),
    'Summary regions do not support corridors or routed edges',
  );
  const byId = new Map<string, Leaf>();
  const direct = fragments.map((): Leaf[] => []);
  const members = selected.map((): Leaf[] => []);
  snapshot.chunks.forEach((chunk, index) => {
    for (const kind of ['nodes', 'landmarks'] as const) {
      const columns = chunk[kind];
      for (let row = 0; row < columns.entityIndex.length; row++) {
        const entity = columns.entityIndex[row]!;
        const { id, containerId } = snapshot[kind][entity]!;
        const fragmentIndex = columns.fragmentIndex[row]!;
        const fragment = fragments[fragmentIndex]!;
        const region = regionByFragment[fragmentIndex]!;
        const address = { chunk: index, kind, row };
        const peak: SummaryPeak = {
          id,
          address,
          containerId,
          fragmentIndex,
          fragmentId: fragment.fragmentId,
          rank: kind === 'nodes' ? entity : snapshot.nodes.length + entity,
          ...(kind === 'landmarks' ? { landmarkKind: snapshot.landmarks[entity]!.kind } : {}),
          u: chunk.origin[0]! + columns.u[row]!,
          v: chunk.origin[1]! + columns.v[row]!,
          spanU: columns.spanU[row]!,
          spanV: columns.spanV[row]!,
          heightEnvelope: columns.heightEnvelope[row]!,
          height: height(address),
        };
        checkHeight(peak.height, peak.heightEnvelope);
        const leaf: Leaf = {
          count: 1,
          occupiedArea: peak.spanU * peak.spanV,
          heightSum: peak.height,
          peak,
          cell: -1,
        };
        if (region >= 0) {
          check(columns.baseZ[row] === 0, 'Expected a grounded summary object');
          checkGridBox(peak, fragment);
          check(
            peak.u - chunk.origin[0]! === columns.u[row] &&
              peak.v - chunk.origin[1]! === columns.v[row],
            'Summary origin loses local precision',
          );
          check(
            peak.heightEnvelope <= fragment.bounds.maxHeightZ,
            'Summary bounds exclude a height envelope',
          );
          members[region]!.push(leaf);
        }
        direct[fragmentIndex]!.push(leaf);
        byId.set(id, leaf);
      }
    }
  });

  const totals = new Array<SummaryTotals>(fragments.length);
  const branches = new Array<Reduction>(fragments.length);
  for (const index of order.reverse()) {
    const fragment = fragments[index]!;
    const nested = children[index]!;
    const leaves = direct[index]!;
    if (regionByFragment[index]! >= 0) {
      const boxes = leaves.map(({ peak }) => peak);
      const descendants = nested.map((child) => fragments[child]!);
      for (const child of descendants) {
        checkGridBox(child, fragment);
        check(
          child.bounds.maxHeightZ <= fragment.bounds.maxHeightZ,
          'Summary bounds exclude a descendant',
        );
      }
      checkDisjoint([...boxes, ...descendants]);
    }
    // Keep reduction boundaries and floating-point sums independent of input row order.
    leaves.sort((a, b) => byIdOrder(a.peak.id, b.peak.id));
    nested.sort((a, b) =>
      byIdOrder(fragments[a]!.logicalContainerId, fragments[b]!.logicalContainerId),
    );
    const branch = reduce([...leaves, ...nested.map((child) => branches[child]!)]);
    branches[index] = branch;
    const { count, occupiedArea, heightSum, peak } = branch;
    branch.totals = totals[index] = {
      count,
      occupiedArea,
      peak,
      heightSum,
      density: occupiedArea / (fragment.spanU * fragment.spanV),
      meanHeight: count ? heightSum / count : 0,
      bounds: fragment.bounds,
    };
  }

  const grids = selected.map((index, region) =>
    buildGrid(fragments[index]!, members[region]!, totals[index]!.peak),
  );
  const regions = selected.map((index, region): SummaryRegion => {
    const fragment = fragments[index]!;
    let extent = 1;
    for (const child of children[index]!) {
      const { spanU, spanV } = fragments[child]!;
      extent = Math.max(extent, spanU, spanV);
    }
    return Object.assign(totals[index]!, {
      id: fragment.logicalContainerId,
      fragment,
      fragmentIndex: index,
      extent,
      cells: grids[region]!.cells,
    });
  });
  return {
    regions,
    regionByFragment,
    totals,
    preparePatch(id, height) {
      const leaf = byId.get(id);
      check(leaf !== undefined, 'Unknown summary target');
      if (height === leaf.peak.height) {
        return null;
      }
      checkHeight(height, leaf.peak.heightEnvelope);
      const regionIndex = regionByFragment[leaf.peak.fragmentIndex]!;
      const region = regions[regionIndex];
      const replacement = { ...leaf.peak, height };
      const path: { branch: Reduction; value: Measure }[] = [];
      let branch: Reduction = leaf;
      let value: Measure = { peak: replacement, heightSum: height };
      let peak: SummaryPeak | null = null;
      let visited = 1;
      for (;;) {
        path.push({ branch, value });
        if (region && branch.totals === region) {
          peak = value.peak;
        }
        if (!branch.parent) {
          break;
        }
        const siblings = branch.parent.children!;
        visited += siblings.length;
        value = measure(siblings, branch, value);
        branch = branch.parent;
      }

      const cells: number[] = [];
      const nextCells: SummaryCell[] = [];
      if (region && peak) {
        const grid = grids[regionIndex]!;
        cells.push(leaf.cell);
        if (peak.id !== region.peak!.id) {
          const other = peak.id === id ? region.peak! : peak;
          const otherCell = byId.get(other.id)!.cell;
          if (otherCell !== leaf.cell) {
            cells.push(otherCell);
          }
        }
        for (const index of cells) {
          const group = grid.groups[index]!;
          visited += group.length;
          nextCells.push(measureCell(grid.cells[index]!, group, peak, replacement));
        }
      }
      return {
        regionIndex,
        peak,
        cells,
        nextCells,
        visited,
        commit() {
          for (const { branch, value } of path) {
            Object.assign(branch, value);
            if (branch.totals) {
              Object.assign(branch.totals, value, { meanHeight: value.heightSum / branch.count });
            }
          }
          for (let i = 0; i < cells.length; i++) {
            grids[regionIndex]!.cells[cells[i]!] = nextCells[i]!;
          }
        },
      };
    },
  };
}
