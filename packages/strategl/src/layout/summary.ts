import { afterRead, check, type ReadSignal } from '../guards.js';
import type { RowAddress } from './handle.js';
import { SPATIAL_NODE_SIZE } from './packed-tree.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import { drain } from './steps.js';
import { buildSummaryTree, type DirectRow } from './summary-tree.js';
import {
  buildGrid,
  type SummaryGrid,
  memberCell,
  type SharedCell,
  checkGridBox,
  measureCell,
  type SummaryCell,
  type GridMember,
} from './summary-grid.js';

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

export interface SummaryHierarchy {
  readonly regions: readonly SummaryRegion[];
  readonly root: number;
  /** Primary part for each fragment. */
  readonly regionByFragment: Int32Array<ArrayBuffer>;
  /** Terminal part for each source rank, nodes first. */
  readonly regionByRank: Int32Array<ArrayBuffer>;
}

export interface SummaryModel extends SummaryHierarchy {
  preparePatch(id: string, height: number): SummaryPatch | null;
}

interface Measure {
  heightSum: number;
  peak: SummaryPeak | null;
}

interface Reduction extends Measure {
  parent?: Reduction;
  children?: Reduction[];
  regionIndex?: number;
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

function checkHeight(height: number, envelope: number): void {
  check(Number.isFinite(height) && height >= 0 && height <= envelope, 'Invalid summary height');
}

/** Prepare once from the same validated snapshot as the detail index. */
export function buildSummaries(
  snapshot: SceneSnapshot,
  height: (address: RowAddress) => number,
  signal?: ReadSignal,
): SummaryModel {
  return drain(prepareSummaries(snapshot, height, signal));
}

export function* prepareSummaries(
  snapshot: SceneSnapshot,
  height: (address: RowAddress) => number,
  signal?: ReadSignal,
): Generator<void, SummaryModel> {
  const { fragments } = snapshot;
  check(
    !snapshot.corridorIds.length && !snapshot.edgeSpans.startU.length,
    'Summary regions do not support corridors or routed edges',
  );
  const byId = new Map<string, Leaf>();
  const direct = new Array<DirectRow[]>(fragments.length);
  const leaves = new Array<Leaf>(snapshot.nodes.length + snapshot.landmarks.length);
  let scanned = 0;
  for (const [index, chunk] of snapshot.chunks.entries()) {
    if (!(index % 32)) {
      yield;
    }
    for (const kind of ['nodes', 'landmarks'] as const) {
      const columns = chunk[kind];
      for (let row = 0; row < columns.entityIndex.length; row++) {
        if (++scanned % 512 === 0) {
          yield;
        }
        const entity = columns.entityIndex[row]!;
        const record = afterRead(snapshot[kind][entity]!, signal);
        const id = afterRead(record.id, signal);
        const containerId = afterRead(record.containerId, signal);
        const ports = afterRead(record.ports, signal);
        const fragmentIndex = columns.fragmentIndex[row]!;
        const fragment = fragments[fragmentIndex]!;
        check(
          afterRead(fragment.logicalContainerId, signal) === containerId,
          'Invalid summary owner',
        );
        const address = { chunk: index, kind, row };
        const peak: SummaryPeak = {
          id,
          address,
          containerId,
          fragmentIndex,
          fragmentId: afterRead(fragment.fragmentId, signal),
          rank: kind === 'nodes' ? entity : snapshot.nodes.length + entity,
          ...(kind === 'landmarks'
            ? { landmarkKind: afterRead(snapshot.landmarks[entity]!.kind, signal) }
            : {}),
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
        };
        check(columns.baseZ[row] === 0, 'Expected a grounded summary object');
        checkGridBox(peak, fragment);
        signal?.throwIfAborted();
        check(
          peak.u - chunk.origin[0]! === columns.u[row] &&
            peak.v - chunk.origin[1]! === columns.v[row],
          'Summary origin loses local precision',
        );
        check(
          peak.heightEnvelope <= fragment.bounds.maxHeightZ,
          'Summary bounds exclude a height envelope',
        );
        let maxPortZ = 0;
        for (const port of ports) {
          if (++scanned % 512 === 0) {
            yield;
          }
          const z = port.z;
          check(z <= fragment.bounds.maxHeightZ, 'Summary bounds exclude a port');
          maxPortZ = Math.max(maxPortZ, z);
        }
        signal?.throwIfAborted();
        // Keep the packed height on the public peak even when a port extends its bounds.
        const directRow = maxPortZ > peak.heightEnvelope ? { ...peak, maxPortZ } : peak;
        (direct[fragmentIndex] ??= []).push(directRow);
        byId.set(id, leaf);
        leaves[peak.rank] = leaf;
      }
    }
  }

  const { order, regionByFragment, regionByRank } = yield* buildSummaryTree(snapshot, direct);
  const regions = new Array<SummaryRegion>(order.length);
  const branches = new Array<Reduction>(order.length);
  const grids = new Array<SummaryGrid>(order.length);
  const shared = new Map<GridMember, SharedCell>();
  // Each subtree owns a contiguous interval of this one list. The reduction
  // tree and the sparse cells retain references to the same mutable leaves.
  const offsets = [0];
  const members: Leaf[] = [];
  scanned = 0;
  for (const { rows } of order) {
    scanned += 1 + rows.length;
    if (scanned >= 2048) {
      scanned = 0;
      yield;
    }
    for (const rank of rows) {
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
    );
    branches[i] = branch;
    branch.regionIndex = i;
    const { peak, count, occupiedArea } = branch;
    if (count >= 1024 || i % 16 === 0) {
      yield;
    }
    const end = children.length ? regions[children.at(-1)!]!.end : i + 1;
    const only = children.length === 1 ? regions[children[0]!]!.fragment : undefined;
    // Equal unary frames have exactly the same members, grid and peak.
    const grid =
      only &&
      only.u === fragment.u &&
      only.v === fragment.v &&
      only.spanU === fragment.spanU &&
      only.spanV === fragment.spanV
        ? grids[children[0]!]!
        : yield* buildGrid(fragment, members, offsets[i]!, offsets[end]!, peak, shared);
    grids[i] = grid;
    // The first delivery has no child hierarchy yet. Both roots reduce
    // the same ordered grid, regardless of how its members were placed.
    const { heightSum } = grid;
    const area =
      part.kind === 'primary'
        ? fragment.spanU * fragment.spanV
        : (bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV);
    regions[i] = {
      ...part,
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
            const cells = [memberCell(region.cells, region.fragment, replacement)];
            if (peak.id !== region.peak!.id) {
              const other = peak.id === id ? region.peak! : peak;
              const cell = memberCell(region.cells, region.fragment, other);
              if (cell !== cells[0]) {
                cells.push(cell);
              }
            }
            const nextCells = cells.map((index) => {
              const group = grid.groups[index]!;
              visited += group.length;
              return measureCell(grid.cells[index]!, group, peak, replacement);
            });
            changes.push({ regionIndex: i, cells, nextCells, peak });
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
