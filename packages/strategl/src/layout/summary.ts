import { check, typedArrayLength } from '../guards.js';
import type { RowAddress } from './handle.js';
import type { LayoutLeaf, Point } from './model.js';
import type { PackedColumnsResult } from './pack.js';
import { SPATIAL_NODE_SIZE } from './packed-tree.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import { drain } from './steps.js';
import { defaultBetterItem, type ItemPeakComparator } from './summary-far.js';
import { editFieldGrid } from './summary-field.js';
import {
  buildGridSteps,
  checkGridBox,
  editGrid,
  FAR_GRID_SIDE,
  gridFor,
  moveNearGrid,
  type GridMember,
  type SharedCell,
  type SummaryCell,
  type SummaryGrid,
  type SummaryItem,
} from './summary-grid.js';
import { SLOT_PITCH } from './summary-partition.js';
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
  /** Highest port above the packed envelope, or zero in its absence. */
  raisedPortZ?(this: void, rank: number): number;
  prepareMove?(
    positions: ReadonlyMap<number, Point>,
    addresses: ReadonlyMap<number, RowAddress>,
  ): SummaryMove;
}

export interface SummaryMove {
  readonly terminals: ReadonlyMap<number, number>;
  readonly regions: ReadonlyMap<number, SummaryRegion>;
  readonly visited: number;
  commit(): void;
}

/** Locate a validated unit slot, including a completely empty terminal. */
export function placementRegion(
  model: SummaryTree,
  fragmentIndex: number,
  u: number,
  v: number,
): number {
  let index = model.regionByFragment[fragmentIndex]!;
  for (;;) {
    const region = model.regions[index]!;
    if (!region.children.length) {
      return index;
    }
    let next = -1;
    for (let i = 0; i < region.children.length; i++) {
      const child = region.children[i]!;
      const { kind, bounds } = model.regions[child]!;
      if (
        kind === 'direct' &&
        u >= bounds.minU &&
        v >= bounds.minV &&
        u < bounds.maxU &&
        v < bounds.maxV
      ) {
        next = child;
        break;
      }
    }
    if (next < 0) {
      return -1;
    }
    index = next;
  }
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

type Leaf = Reduction & GridMember & { peak: SummaryPeak; maxPortZ?: number };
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

function join(
  children: Reduction[],
  betterPeak: PeakComparator<SummaryPeak>,
  links?: [Reduction, Reduction][],
): Reduction {
  const parent: Reduction = {
    ...measure(children, betterPeak),
    children,
    count: 0,
    occupiedArea: 0,
  };
  for (const child of children) {
    if (links) {
      links.push([child, parent]);
    } else {
      child.parent = parent;
    }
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
  if (!('groups' in grid) || grid.cells.length > FAR_GRID_SIDE * FAR_GRID_SIDE) {
    return reduced;
  }
  let sum = 0;
  for (const cell of grid.cells) {
    sum += cell.heightSum;
  }
  return sum;
}

interface PlacementPart {
  readonly bounds: Bounds;
  readonly exact: boolean;
  branch: Reduction;
}

function* assembleTree(
  source: SummarySource,
  direct: SummaryRow[][],
  leaves: Leaf[],
  editable: boolean,
  betterPeak: PeakComparator<SummaryPeak>,
  betterItem: ItemPeakComparator,
  fields?: readonly LayoutLeaf[],
): Generator<
  void,
  { tree: SummaryTree; grids: SummaryGrid[]; parts: PlacementPart[] | undefined }
> {
  const { fragments } = source;
  const { order, regionByFragment, regionByRank } = yield* buildSummaryTreeSteps(
    source,
    direct,
    fields,
  );
  const regions = new Array<SummaryRegion>(order.length);
  const branches = new Array<Reduction>(order.length);
  const grids = new Array<SummaryGrid>(order.length);
  const options = { shared: new Map<GridMember, SharedCell>(), editable, better: betterItem };
  // Each subtree owns a contiguous interval of this one list. The reduction
  // tree and the sparse cells retain references to the same mutable leaves.
  const offsets = [0];
  const members: Leaf[] = [];
  let scanned = 0;
  for (let i = 0; i < order.length; i++) {
    const { rows } = order[i]!;
    scanned += 1 + rows.length;
    if (scanned >= 2048) {
      scanned = 0;
      yield;
    }
    for (const rank of rows) {
      const leaf = leaves[rank]!;
      leaf.order = fields ? i : members.length;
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
            fields ? { ...options, field: { first: i, limit: end } } : options,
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
    parts: fields && order.map(({ bounds, exact }, i) => ({ bounds, exact, branch: branches[i]! })),
  };
}

/** Prepare once from the same validated snapshot as the detail index. */
export function buildSummaries(
  snapshot: SceneSnapshot,
  height: (address: RowAddress) => number,
  placement = false,
): SummaryModel {
  const { fragments } = snapshot;
  check(
    !snapshot.corridorIds.length && !typedArrayLength(snapshot.edgeSpans.startU),
    'Summary regions do not support corridors or routed edges',
  );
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
        if (placement && maxPortZ > peak.heightEnvelope) {
          leaf.maxPortZ = maxPortZ;
        }
        byId.set(id, leaf);
        leaves[peak.rank] = leaf;
      }
    }
  }

  const { tree, grids, parts } = drain(
    assembleTree(
      snapshot,
      direct,
      leaves,
      true,
      defaultBetterPeak,
      defaultBetterItem,
      placement ? snapshot.leaves : undefined,
    ),
  );
  const { regions, root, regionByFragment, regionByRank } = tree;
  return {
    regions,
    root,
    regionByFragment,
    regionByRank,
    ...(parts && {
      prepareMove: prepareMoves(tree, parts, leaves, byId, grids),
      raisedPortZ: (rank: number) => leaves[rank]!.maxPortZ ?? 0,
    }),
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

function prepareMoves(
  tree: SummaryTree,
  parts: PlacementPart[],
  leaves: Leaf[],
  byId: Map<string, Leaf>,
  grids: SummaryGrid[],
): NonNullable<SummaryModel['prepareMove']> {
  const { regions, regionByRank } = tree;
  return (positions, addresses) => {
    const moved = new Map<number, Leaf>();
    const terminals = new Map<number, number>();
    const changed = new Set<number>();
    for (const [rank, { u, v }] of positions) {
      const leaf = leaves[rank]!;
      const from = regionByRank[rank]!;
      const to = placementRegion(tree, leaf.peak.fragmentIndex, u, v);
      const address = addresses.get(rank);
      check(to >= 0 && address !== undefined, 'Missing placement summary address');
      moved.set(rank, { ...leaf, order: to, peak: { ...leaf.peak, u, v, address } });
      terminals.set(rank, to);
      for (const terminal of [from, to]) {
        for (let i = terminal; i >= 0 && !changed.has(i); i = regions[i]!.parent) {
          changed.add(i);
        }
      }
    }
    const member = (row: number) => moved.get(row) ?? leaves[row]!;

    // Descending preorder puts both edits before their common ancestor.
    // Do not reparent any live reduction node until publication succeeds.
    const links: [Reduction, Reduction][] = [];
    const next = new Map<number, SummaryRegion>();
    const branches = new Map<number, Reduction>();
    const nextGrids = new Map<number, SummaryGrid>();
    const commits: (() => void)[] = [];
    let visited = 0;
    for (const i of [...changed].sort((a, b) => b - a)) {
      const current = regions[i]!;
      const { children, end, fragment } = current;
      const removed: Leaf[] = [];
      const added: Leaf[] = [];
      for (const [rank, to] of terminals) {
        const from = regionByRank[rank]!;
        if (i <= from && from < end) {
          removed.push(leaves[rank]!);
        }
        if (i <= to && to < end) {
          added.push(moved.get(rank)!);
        }
      }
      const part = parts[i]!;
      let rows = current.rows;
      if (!children.length) {
        const sorted = rows.filter((entry) => !moved.has(entry));
        if (added.length) {
          for (const leaf of added) {
            sorted.push(leaf.peak.rank);
          }
          sorted.sort((a, b) => {
            const x = member(a).peak;
            const y = member(b).peak;
            return x.v - y.v || x.u - y.u;
          });
        }
        rows = sorted;
      }
      const members = children.length
        ? children.map((index) => branches.get(index) ?? parts[index]!.branch)
        : rows.map(member);
      const branch = reduce<Reduction>(members, (group) => join(group, defaultBetterPeak, links));
      branch.regionIndex = i;
      branches.set(i, branch);
      const { count, peak, occupiedArea } = branch;
      let { bounds, extent } = current;
      if (current.kind === 'direct') {
        const maxHeightZ = children.length
          ? Math.max(
              ...children.map((index) => (next.get(index) ?? regions[index]!).bounds.maxHeightZ),
            )
          : rows.reduce((z, entry) => {
              const row = member(entry);
              return Math.max(z, row.maxPortZ ?? row.peak.heightEnvelope);
            }, 0);
        bounds = { ...bounds, maxHeightZ };
        extent = count ? SLOT_PITCH : 0;
      }

      const old = grids[i]!;
      const wasFar = 'field' in old;
      const only = children.length === 1 ? children[0] : undefined;
      let grid: SummaryGrid;
      if (only !== undefined && grids[only] === old) {
        grid = nextGrids.get(only)!;
      } else if (gridFor(fragment, part.bounds, count, part.exact).far !== wasFar) {
        // Only a direct section at 256 <-> 257 can cross the threshold.
        // Its physical rectangle fits the near grid. Ignore empty subtrees.
        const items: Leaf[] = [];
        for (let j = i; j < end;) {
          const section = j === i ? current : (next.get(j) ?? regions[j]!);
          for (const row of section.rows) {
            items.push(member(row));
          }
          j = section.count ? j + 1 : section.end;
        }
        visited += items.length;
        grid = drain(
          buildGridSteps(fragment, part.bounds, items, 0, items.length, peak, part.exact, {
            field: { first: i, limit: end },
          }),
        );
      } else if (wasFar) {
        const edit = editFieldGrid(old, fragment, removed, added, current.peak, peak);
        grid = edit.grid;
        commits.push(edit.commit);
        visited += edit.visited;
      } else {
        check('groups' in old, 'Expected editable summary cells');
        grid = moveNearGrid(old, fragment, removed, added, current.peak, peak);
      }
      nextGrids.set(i, grid);
      const heightSum = regionHeightSum(grid, branch.heightSum);
      const area = (part.bounds.maxU - part.bounds.minU) * (part.bounds.maxV - part.bounds.minV);
      next.set(i, {
        ...current,
        bounds,
        extent,
        rows,
        peak,
        count,
        occupiedArea,
        density: occupiedArea / area,
        heightSum,
        meanHeight: count ? heightSum / count : 0,
        cells: grid.cells,
      });
    }
    return {
      terminals,
      regions: next,
      visited: visited + links.length,
      commit() {
        for (const commit of commits) {
          commit();
        }
        for (const [child, parent] of links) {
          child.parent = parent;
        }
        for (const [index, region] of next) {
          Object.assign(regions[index]!, region);
          parts[index]!.branch = branches.get(index)!;
          grids[index] = nextGrids.get(index)!;
        }
        for (const [rank, leaf] of moved) {
          leaves[rank] = leaf;
          byId.set(leaf.peak.id, leaf);
          regionByRank[rank] = leaf.order;
        }
        // Other ranks can shift within a repacked chunk. Their geometry and
        // election are unchanged, so update the shared leaf address in place.
        for (const [row, location] of addresses) {
          Object.assign(leaves[row]!.peak, { address: location });
        }
      },
    };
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
