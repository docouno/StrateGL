import { readValidBounds } from './validate-snapshot.js';
import { check, typedArrayLength } from '../guards.js';
import type { RowAddress } from './handle.js';
import type { PackedColumnsResult } from './pack.js';
import { SPATIAL_NODE_SIZE } from './packed-tree.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import { drain } from './steps.js';
import { defaultBetterItem, type ItemPeakComparator } from './summary-far.js';
import {
  buildGridSteps,
  checkGridBox,
  editGrid,
  FAR_GRID_SIDE,
  type GridMember,
  type SharedCell,
  type SummaryCell,
  type SummaryGrid,
  type SummaryItem,
} from './summary-grid.js';
import { buildSummaryTreeSteps, type SummaryRow, type SummarySource } from './summary-tree.js';

export { RUN_STRIDE, type SummaryCell } from './summary-grid.js';

export interface SummaryPeak {
  readonly id: string;
  readonly address: RowAddress | null;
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
  readonly regionByFragment: Int32Array<ArrayBuffer>;
  /** Terminal part for each source rank, nodes first. */
  readonly regionByRank: Int32Array<ArrayBuffer>;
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
type PeakComparator<T> = (candidate: T, current: T) => boolean;

function defaultBetterPeak<T extends Candidate>(candidate: T, current: T): boolean {
  return (
    candidate.height > current.height ||
    (candidate.height === current.height && candidate.id < current.id)
  );
}

function measure<T extends Candidate>(
  children: readonly Measure<T>[],
  betterPeak: PeakComparator<T> = defaultBetterPeak,
  changed?: Measure<T>,
  next?: Measure<T>,
): Measure<T> {
  let heightSum = 0;
  let peak: T | null = null;
  for (const child of children) {
    const value = child === changed ? next! : child;
    heightSum += value.heightSum;
    const candidate = value.peak;
    if (candidate && (!peak || betterPeak(candidate, peak))) {
      peak = candidate;
    }
  }
  return { heightSum, peak };
}

function join(children: Reduction[], betterPeak: PeakComparator<SummaryPeak>): Reduction {
  const parent: Reduction = {
    ...measure(children, betterPeak),
    children,
    count: 0,
    occupiedArea: 0,
  };
  for (const child of children) {
    child.parent = parent;
    parent.count += child.count;
    parent.occupiedArea += child.occupiedArea;
  }
  return parent;
}

function reduce<T>(children: readonly T[], combine: (group: T[]) => T): T {
  while (children.length > SPATIAL_NODE_SIZE) {
    const parents: T[] = [];
    for (let i = 0; i < children.length; i += SPATIAL_NODE_SIZE) {
      parents.push(combine(children.slice(i, i + SPATIAL_NODE_SIZE)));
    }
    children = parents;
  }
  return combine(children.slice());
}

/** The producer and resident model sum terminal batches in the same order. */
export function reduceSummary<T extends Candidate>(children: readonly Measure<T>[]): Measure<T> {
  return reduce(children, (group) => measure(group));
}

function checkHeight(height: number, envelope: number): void {
  check(Number.isFinite(height) && height >= 0 && height <= envelope, 'Invalid summary height');
}

// Only bounded near grids need to match the initial overview's cell order.
function regionHeightSum(grid: SummaryGrid, reduced: number): number {
  if ('buckets' in grid || grid.cells.length > FAR_GRID_SIDE * FAR_GRID_SIDE) {
    return reduced;
  }
  let sum = 0;
  for (const cell of grid.cells) {
    sum += cell.heightSum;
  }
  return sum;
}

function* assembleTree(
  source: SummarySource,
  direct: SummaryRow[][],
  leaves: Leaf[],
  editable: boolean,
  betterPeak: PeakComparator<SummaryPeak>,
  betterItem: ItemPeakComparator,
): Generator<void, { tree: SummaryTree; grids: SummaryGrid[] }> {
  const { fragments } = source;
  const { order, regionByFragment, regionByRank } = yield* buildSummaryTreeSteps(source, direct);
  const regions = new Array<SummaryRegion>(order.length);
  const branches = new Array<Reduction>(order.length);
  const grids = new Array<SummaryGrid>(order.length);
  const shared = new Map<GridMember, SharedCell>();
  // Each subtree owns a contiguous interval of this one list. The reduction
  // tree and the sparse cells retain references to the same mutable leaves.
  const offsets = [0];
  const members: Leaf[] = [];
  let scanned = 0;
  for (const { rows } of order) {
    scanned += 1 + rows.length;
    if (scanned >= 2048) {
      scanned = 0;
      yield;
    }
    for (const rank of rows) {
      const leaf = leaves[rank]!;
      leaf.order = members.length;
      members.push(leaf);
    }
    offsets.push(members.length);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const part = order[i]!;
    const { rows, children, fragmentIndex, bounds } = part;
    const fragment = fragments[fragmentIndex]!;
    const branch = reduce(
      rows.length ? rows.map((rank) => leaves[rank]!) : children.map((index) => branches[index]!),
      (group) => join(group, betterPeak),
    );
    branches[i] = branch;
    branch.regionIndex = i;
    const { peak, count, occupiedArea } = branch;
    if (count >= 1024 || i % 16 === 0) {
      yield;
    }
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
        : yield* buildGridSteps(
            fragment,
            bounds,
            members,
            offsets[i]!,
            offsets[end]!,
            peak,
            part.exact,
            shared,
            editable,
            betterItem,
          );
    grids[i] = grid;
    const heightSum = regionHeightSum(grid, branch.heightSum);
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
    tree: { regions, root: 0, regionByFragment, regionByRank },
    grids,
  };
}

/** Prepare once from the same validated snapshot as the detail index. */
export function buildSummaries(
  snapshot: SceneSnapshot,
  height: (address: RowAddress) => number,
): SummaryModel {
  const rawFragments = snapshot.fragments;
  check(
    !snapshot.corridorIds.length && !typedArrayLength(snapshot.edgeSpans.startU),
    'Summary regions do not support corridors or routed edges',
  );
  const fragments = Array.from({ length: rawFragments.length }, (_, i) => {
    const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    const fragment = rawFragments[i]!;
    readValidBounds(fragment.bounds, bounds, 'Invalid summary bounds');
    const { fragmentId, logicalContainerId, spatialHostId, role, u, v, spanU, spanV, ports } =
      fragment;
    return {
      fragmentId,
      logicalContainerId,
      spatialHostId,
      role,
      u,
      v,
      spanU,
      spanV,
      ...(ports && { ports }),
      bounds,
    };
  });
  const byId = new Map<string, Leaf>();
  const direct = Array.from({ length: fragments.length }, (): SummaryRow[] => []);
  const leaves = new Array<Leaf>(snapshot.nodes.length + snapshot.landmarks.length);
  for (let index = 0; index < snapshot.chunks.length; index++) {
    const chunk = snapshot.chunks[index]!;
    for (const kind of ['nodes', 'landmarks'] as const) {
      const columns = chunk[kind];
      for (let row = 0, count = typedArrayLength(columns.entityIndex); row < count; row++) {
        const originU = chunk.origin[0];
        const originV = chunk.origin[1];
        const entity = columns.entityIndex[row];
        const fragmentIndex = columns.fragmentIndex[row];
        const localU = columns.u[row];
        const localV = columns.v[row];
        const baseZ = columns.baseZ[row];
        const spanU = columns.spanU[row];
        const spanV = columns.spanV[row];
        const heightEnvelope = columns.heightEnvelope[row];
        check(
          originU !== undefined &&
            originV !== undefined &&
            entity !== undefined &&
            fragmentIndex !== undefined &&
            localU !== undefined &&
            localV !== undefined &&
            baseZ !== undefined &&
            spanU !== undefined &&
            spanV !== undefined &&
            heightEnvelope !== undefined,
          'Invalid or detached snapshot chunk',
        );
        const { id, containerId, ports } = snapshot[kind][entity]!;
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
          u: originU + localU,
          v: originV + localV,
          spanU,
          spanV,
          heightEnvelope,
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
        check(baseZ === 0, 'Expected a grounded summary object');
        checkGridBox(peak, fragment);
        check(
          peak.u - originU === localU && peak.v - originV === localV,
          'Summary origin loses local precision',
        );
        const maxFragmentZ = fragment.bounds.maxHeightZ;
        let maxPortZ = 0;
        check(peak.heightEnvelope <= maxFragmentZ, 'Summary bounds exclude a height envelope');
        for (let p = 0; p < ports.length; p++) {
          maxPortZ = Math.max(maxPortZ, ports[p]!.z);
          check(maxPortZ <= maxFragmentZ, 'Summary bounds exclude a port');
        }
        direct[fragmentIndex]!.push(maxPortZ > peak.heightEnvelope ? { ...peak, maxPortZ } : peak);
        byId.set(id, leaf);
        leaves[peak.rank] = leaf;
      }
    }
  }

  const { tree, grids } = drain(
    assembleTree(
      {
        fragments,
        containers: snapshot.containers,
        nodes: snapshot.nodes,
        landmarks: snapshot.landmarks,
      },
      direct,
      leaves,
      true,
      defaultBetterPeak,
      defaultBetterItem,
    ),
  );
  const { regions, root, regionByFragment, regionByRank } = tree;
  return {
    regions,
    root,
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
        value = measure(siblings, defaultBetterPeak, branch, value);
        branch = branch.parent;
      }

      return {
        changes,
        visited,
        commit() {
          for (const commit of commitCells) {
            commit();
          }
          for (const { regionIndex, cells, nextCells } of changes) {
            for (let i = 0; i < cells.length; i++) {
              grids[regionIndex]!.cells[cells[i]!] = nextCells[i]!;
            }
          }
          for (const { branch, value } of path) {
            Object.assign(branch, value);
            if (branch.regionIndex !== undefined) {
              const heightSum = regionHeightSum(grids[branch.regionIndex]!, value.heightSum);
              Object.assign(regions[branch.regionIndex]!, {
                peak: value.peak,
                heightSum,
                meanHeight: heightSum / branch.count,
              });
            }
          }
        },
      };
    },
  };
}

export interface ColumnarSummaryInput {
  readonly nodeCount: number;
  readonly landmarkCount: number;
  readonly spanU: Uint32Array;
  readonly spanV: Uint32Array;
  readonly envelopes: Float64Array;
  readonly heights: Float64Array;
  readonly compareRankId: (a: number, b: number) => number;
  readonly raisedPorts?: { readonly ranks: Uint32Array; readonly maxZ: Float64Array };
}

const EMPTY_SUMMARY_ROWS: SummaryRow[] = [];

/**
 * Build the immutable SummaryTree directly from freshly packed progressive columns.
 * Uses encoded UTF-16 ID comparison for exact peak tie-breaking without string tables.
 */
export function* prepareGraphSummaries(
  packed: PackedColumnsResult,
  input: ColumnarSummaryInput,
): Generator<void, SummaryTree> {
  const { snapshot, posU, posV, fragOfRank, entityChunk, entityRow } = packed;
  const { fragments } = snapshot;
  const { nodeCount, landmarkCount, spanU, spanV, envelopes, heights, compareRankId, raisedPorts } =
    input;
  const total = nodeCount + landmarkCount;
  let raisedIdx = 0;
  const direct = new Array<SummaryRow[]>(fragments.length);
  const leaves = new Array<Leaf>(total);
  for (let rank = 0; rank < total; rank++) {
    if (rank && !(rank % 1024)) {
      yield;
    }
    const fragmentIndex = fragOfRank[rank]!;
    const fragment = fragments[fragmentIndex]!;
    const heightEnvelope = Math.fround(envelopes[rank]!);
    const height = heights[rank]!;
    const su = spanU[rank]!;
    const sv = spanV[rank]!;
    const peak: SummaryPeak = {
      id: '',
      address: {
        chunk: entityChunk[rank]!,
        kind: rank < nodeCount ? 'nodes' : 'landmarks',
        row: entityRow[rank]!,
      },
      containerId: fragment.logicalContainerId,
      fragmentIndex,
      fragmentId: fragment.fragmentId,
      rank,
      u: posU[rank]!,
      v: posV[rank]!,
      spanU: su,
      spanV: sv,
      heightEnvelope,
      height,
    };
    const leaf: Leaf = {
      order: 0,
      count: 1,
      occupiedArea: su * sv,
      heightSum: height,
      peak,
    };
    const maxPortZ =
      raisedPorts?.ranks[raisedIdx] === rank ? raisedPorts.maxZ[raisedIdx++] : undefined;
    const directRow: SummaryRow =
      maxPortZ !== undefined && maxPortZ > heightEnvelope ? { ...peak, maxPortZ } : peak;
    let bucket = direct[fragmentIndex];
    if (!bucket) {
      bucket = [];
      direct[fragmentIndex] = bucket;
    }
    bucket.push(directRow);
    leaves[rank] = leaf;
  }
  // The tree builder expects a dense table, including fragments with no direct rows.
  for (let i = 0; i < direct.length; i++) {
    if (i && !(i % 2048)) {
      yield;
    }
    direct[i] ??= EMPTY_SUMMARY_ROWS;
  }
  const betterPeak: PeakComparator<SummaryPeak> = (candidate, current) =>
    candidate.height > current.height ||
    (candidate.height === current.height && compareRankId(candidate.rank, current.rank) < 0);
  const betterItem: ItemPeakComparator = (candidate: SummaryItem, current: SummaryItem) =>
    betterPeak(candidate as SummaryPeak, current as SummaryPeak);
  const { tree } = yield* assembleTree(
    {
      fragments,
      containers: snapshot.containers,
      // buildSummaryTree only reads nodes.length + landmarks.length to size regionByRank.
      nodes: { length: nodeCount } as SceneSnapshot['nodes'],
      landmarks: { length: landmarkCount } as SceneSnapshot['landmarks'],
    },
    direct,
    leaves,
    false,
    betterPeak,
    betterItem,
  );
  return tree;
}
