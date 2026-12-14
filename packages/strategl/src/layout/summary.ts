import { check } from '../guards.js';
import type { RowAddress } from './handle.js';
import { SPATIAL_NODE_SIZE } from './packed-tree.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import { buildSummaryTree } from './summary-tree.js';
import {
  buildGrid,
  editGrid,
  type SharedCell,
  checkGridBox,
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

/** Geometry and totals of one frontier part, independent of the resident tree. */
export interface SummaryShape {
  readonly count: number;
  readonly occupiedArea: number;
  readonly density: number;
  readonly heightSum: number;
  readonly meanHeight: number;
  readonly peak: SummaryPeak | null;
  readonly bounds: Bounds;
  readonly id: string;
  readonly fragment: PackedFragment;
  readonly fragmentIndex: number;
  readonly kind: 'primary' | 'direct' | 'group';
  readonly level: number;
  readonly tileU: number;
  readonly tileV: number;
  readonly extent: number;
  readonly cells: readonly SummaryCell[];
}

/** Local part. Only primaries introduce a new application ID. */
export interface SummaryRegion extends SummaryShape {
  readonly parent: number;
  /** Exclusive end of this subtree in preorder. */
  readonly end: number;
  readonly children: readonly number[];
  /** Source ranks in terminal parts, ordered by v, u and ID. */
  readonly rows: readonly number[];
  /** True on frontier regions whose children/objects are not loaded in memory. */
  readonly unloaded?: boolean;
}

export interface SummaryChange {
  readonly regionIndex: number;
  readonly peak: SummaryPeak;
  readonly cells: readonly number[];
  readonly nextCells: readonly SummaryCell[];
}

export interface SummaryPatch {
  readonly changes: readonly SummaryChange[];
  readonly visited: number;
  commit(): void;
}

export interface SummaryTree {
  readonly regions: readonly SummaryRegion[];
  readonly root: number;
  /** Primary part for each fragment. */
  readonly regionByFragment: Int32Array;
  /** Terminal part for each source rank, nodes first. */
  readonly regionByRank: Int32Array;
  /** True when terminals only supply Coarse pages (no Full detail pages). */
  readonly coarseOnly?: boolean;
}

export interface SummaryModel extends SummaryTree {
  preparePatch(id: string, height: number): SummaryPatch | null;
}

interface Measure<T = SummaryPeak> {
  heightSum: number;
  peak: T | null;
}

interface Reduction extends Measure {
  parent?: Reduction;
  children?: Reduction[];
  regionIndex?: number;
  count: number;
  occupiedArea: number;
}

type Leaf = Reduction & GridMember & { peak: SummaryPeak };

type Candidate = Pick<SummaryPeak, 'id' | 'height'>;

function measure<T extends Candidate>(
  children: readonly Measure<T>[],
  changed?: Measure<T>,
  next?: Measure<T>,
): Measure<T> {
  let heightSum = 0;
  let peak: T | null = null;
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

function reduce<T>(children: readonly T[], join: (group: T[]) => T): T {
  while (children.length > SPATIAL_NODE_SIZE) {
    const parents: T[] = [];
    for (let i = 0; i < children.length; i += SPATIAL_NODE_SIZE) {
      parents.push(join(children.slice(i, i + SPATIAL_NODE_SIZE)));
    }
    children = parents;
  }
  return join(children.slice());
}

/** The producer and resident model sum terminal batches in the same order. */
export function reduceSummary<T extends Candidate>(children: readonly Measure<T>[]): Measure<T> {
  return reduce(children, (group) => measure(group));
}

function checkHeight(height: number, envelope: number): void {
  check(Number.isFinite(height) && height >= 0 && height <= envelope, 'Invalid summary height');
}

/** Prepare once from the same validated snapshot as the detail index. */
export function buildSummaries(
  snapshot: SceneSnapshot,
  height: (address: RowAddress) => number,
): SummaryModel {
  const { fragments } = snapshot;
  check(
    !snapshot.corridorIds.length && !snapshot.edgeSpans.startU.length,
    'Summary regions do not support corridors or routed edges',
  );
  const byId = new Map<string, Leaf>();
  const direct = fragments.map((): SummaryPeak[] => []);
  const leaves = new Array<Leaf>(snapshot.nodes.length + snapshot.landmarks.length);
  snapshot.chunks.forEach((chunk, index) => {
    for (const kind of ['nodes', 'landmarks'] as const) {
      const columns = chunk[kind];
      for (let row = 0; row < columns.entityIndex.length; row++) {
        const entity = columns.entityIndex[row]!;
        const { id, containerId, ports } = snapshot[kind][entity]!;
        const fragmentIndex = columns.fragmentIndex[row]!;
        const fragment = fragments[fragmentIndex]!;
        check(fragment.logicalContainerId === containerId, 'Invalid summary owner');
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
          order: 0,
          count: 1,
          occupiedArea: peak.spanU * peak.spanV,
          heightSum: peak.height,
          peak,
        };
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
        for (const port of ports) {
          check(port.z <= fragment.bounds.maxHeightZ, 'Summary bounds exclude a port');
        }
        direct[fragmentIndex]!.push(peak);
        byId.set(id, leaf);
        leaves[peak.rank] = leaf;
      }
    }
  });

  const { order, regionByFragment, regionByRank } = buildSummaryTree(snapshot, direct);
  const regions = new Array<SummaryRegion>(order.length);
  const branches = new Array<Reduction>(order.length);
  const grids = new Array<ReturnType<typeof buildGrid>>(order.length);
  const shared = new Map<GridMember, SharedCell>();
  // Each subtree owns a contiguous interval of this one list. The reduction
  // tree and the sparse cells retain references to the same mutable leaves.
  const offsets = [0];
  const members: Leaf[] = [];
  for (const { rows } of order) {
    for (const rank of rows) {
      leaves[rank]!.order = members.length;
      members.push(leaves[rank]!);
    }
    offsets.push(members.length);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const part = order[i]!;
    const { rows, children, fragmentIndex, bounds } = part;
    const fragment = fragments[fragmentIndex]!;
    const branch = reduce(
      rows.length ? rows.map((rank) => leaves[rank]!) : children.map((index) => branches[index]!),
      join,
    );
    branches[i] = branch;
    branch.regionIndex = i;
    const { peak, count, heightSum, occupiedArea } = branch;
    const end = children.length ? regions[children.at(-1)!]!.end : i + 1;
    const only = children.length === 1 ? order[children[0]!] : undefined;
    // Equal unary frames have exactly the same members, grid and peak.
    const grid =
      only &&
      only.exact === part.exact &&
      only.bounds.minU === bounds.minU &&
      only.bounds.minV === bounds.minV &&
      only.bounds.maxU === bounds.maxU &&
      only.bounds.maxV === bounds.maxV &&
      fragments[only.fragmentIndex]!.u === fragment.u &&
      fragments[only.fragmentIndex]!.v === fragment.v &&
      fragments[only.fragmentIndex]!.spanU === fragment.spanU &&
      fragments[only.fragmentIndex]!.spanV === fragment.spanV
        ? grids[children[0]!]!
        : buildGrid(
            fragment,
            bounds,
            members,
            offsets[i]!,
            offsets[end]!,
            peak,
            part.exact,
            shared,
          );
    grids[i] = grid;
    const area = (bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV);
    regions[i] = {
      kind: part.kind,
      fragmentIndex: part.fragmentIndex,
      children: part.children,
      rows: part.rows,
      level: part.level,
      tileU: part.tileU,
      tileV: part.tileV,
      extent: part.extent,
      parent: part.parent,
      bounds: part.cullingBounds ?? bounds,
      id: fragment.logicalContainerId,
      fragment,
      end,
      count,
      occupiedArea,
      peak,
      heightSum,
      density: occupiedArea / area,
      meanHeight: count ? heightSum / count : 0,
      cells: grid.cells,
    };
  }
  return {
    regions,
    root: 0,
    regionByFragment,
    regionByRank,
    preparePatch(id, height) {
      const leaf = byId.get(id);
      check(leaf !== undefined, 'Unknown summary target');
      if (height === leaf.peak.height) {
        return null;
      }
      checkHeight(height, leaf.peak.heightEnvelope);
      const replacement = { ...leaf.peak, height };
      const path: { branch: Reduction; value: Measure }[] = [];
      const changes: SummaryChange[] = [];
      const commitCells: (() => void)[] = [];
      let branch: Reduction = leaf;
      let value: Measure = { peak: replacement, heightSum: height };
      let visited = 1;
      for (;;) {
        path.push({ branch, value });
        const i = branch.regionIndex;
        if (i !== undefined) {
          const region = regions[i]!;
          const grid = grids[i]!;
          const peak = value.peak!;
          const previous = changes.at(-1);
          if (previous && grids[previous.regionIndex] === grid) {
            changes.push({ ...previous, regionIndex: i });
          } else {
            const edit = editGrid(grid, region.fragment, leaf, replacement, region.peak!, peak);
            visited += edit.visited;
            if (edit.commit) {
              commitCells.push(edit.commit);
            }
            changes.push({ regionIndex: i, cells: edit.cells, nextCells: edit.nextCells, peak });
          }
        }
        if (!branch.parent) {
          break;
        }
        const siblings = branch.parent.children!;
        visited += siblings.length;
        value = measure(siblings, branch, value);
        branch = branch.parent;
      }

      return {
        changes,
        visited,
        commit() {
          for (const { branch, value } of path) {
            Object.assign(branch, value);
            if (branch.regionIndex !== undefined) {
              Object.assign(regions[branch.regionIndex]!, value, {
                meanHeight: value.heightSum / branch.count,
              });
            }
          }
          for (const commit of commitCells) {
            commit();
          }
          for (const { regionIndex, cells, nextCells } of changes) {
            for (let i = 0; i < cells.length; i++) {
              grids[regionIndex]!.cells[cells[i]!] = nextCells[i]!;
            }
          }
        },
      };
    },
  };
}
