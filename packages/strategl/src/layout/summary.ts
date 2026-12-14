import { check, typedArrayLength } from '../guards.js';
import type { RowAddress } from './handle.js';
import { SPATIAL_NODE_SIZE } from './packed-tree.js';
import type { Bounds, PackedFragment, SceneSnapshot } from './snapshot.js';
import { buildSummaryTree } from './summary-tree.js';
import { readValidBounds } from './validate-snapshot.js';
import {
  buildGrid,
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

export interface SummaryModel {
  readonly regions: readonly SummaryRegion[];
  readonly root: number;
  /** Primary part for each fragment. */
  readonly regionByFragment: Int32Array;
  /** Terminal part for each source rank, nodes first. */
  readonly regionByRank: Int32Array;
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
): SummaryModel {
  const { fragments } = snapshot;
  check(
    !snapshot.corridorIds.length && !typedArrayLength(snapshot.edgeSpans.startU),
    'Summary regions do not support corridors or routed edges',
  );
  const fragmentBounds: Bounds[] = Array.from({ length: fragments.length }, (_, i) => {
    const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    readValidBounds(fragments[i]!.bounds, bounds, 'Invalid summary bounds');
    return bounds;
  });
  const byId = new Map<string, Leaf>();
  const direct = Array.from({ length: fragments.length }, (): SummaryPeak[] => []);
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
        const maxFragmentZ = fragmentBounds[fragmentIndex]!.maxHeightZ;
        check(peak.heightEnvelope <= maxFragmentZ, 'Summary bounds exclude a height envelope');
        for (let p = 0; p < ports.length; p++) {
          check(ports[p]!.z <= maxFragmentZ, 'Summary bounds exclude a port');
        }
        direct[fragmentIndex]!.push(peak);
        byId.set(id, leaf);
        leaves[peak.rank] = leaf;
      }
    }
  }

  const { order, regionByFragment, regionByRank } = buildSummaryTree(
    snapshot,
    direct,
    fragmentBounds,
  );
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
    const { peak, count, heightSum, occupiedArea } = branch;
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
        : buildGrid(fragment, members.slice(offsets[i], offsets[end]), peak, shared);
    grids[i] = grid;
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
