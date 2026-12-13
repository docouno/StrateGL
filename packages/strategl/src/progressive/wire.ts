import {
  check,
  isAttachedArrayBuffer,
  isTypedArrayWithLength,
  typedArrayBuffer,
} from '../guards.js';
import { copyAttributeSteps } from '../layout/attributes.js';
import { pathSpanColumns } from '../layout/columns.js';
import type { Container, LayoutGraph, Node } from '../layout/model.js';
import type {
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import type {
  SummaryCell,
  SummaryRegion,
  SummaryHierarchy,
  SummaryPeak,
} from '../layout/summary.js';
import { ReadBudget, readPortSteps, readRow, tableSize } from '../layout/validation.js';
import type { CompleteDelivery, GraphDelivery, OverviewDelivery } from './delivery.js';
import type { GraphObjects } from './heights.js';
import { encodeCells, decodeCells, type CellTable } from './wire-cells.js';

type WirePeak = Omit<SummaryPeak, 'id' | 'containerId' | 'fragmentId' | 'landmarkKind'>;
type WireFragment = Pick<PackedFragment, 'u' | 'v' | 'spanU' | 'spanV' | 'bounds'>;

interface WireRegion extends Omit<SummaryRegion, 'id' | 'fragment' | 'peak' | 'cells'> {
  readonly peak: WirePeak | null;
}

interface WireOverview extends Omit<OverviewDelivery, 'root' | 'peak'> {
  readonly root: WireRegion & { fragment: WireFragment; cells: CellTable };
}

interface WireComplete extends Omit<CompleteDelivery, 'snapshot' | 'model'> {
  readonly snapshot: Omit<SceneSnapshot, keyof LayoutGraph | 'edgeSpans' | 'fragments'> & {
    fragments: { owners: Uint32Array<ArrayBuffer>; rows: WireFragment[] };
  };
  readonly model: Omit<SummaryHierarchy, 'regions'> & {
    regions: (WireRegion & { cells: readonly number[] })[];
    cells: CellTable;
  };
}
export type WireDelivery = WireOverview | WireComplete;

/** Ancestors can share a peak, individual cells or an entire grid. */
function shared<T extends object, U>(convert: (source: T) => U) {
  const values = new Map<T, U>();
  return (source: T) => {
    let value = values.get(source);
    if (value === undefined) {
      value = convert(source);
      values.set(source, value);
    }
    return value;
  };
}

function encodePeak(peak: SummaryPeak): WirePeak {
  const { address, fragmentIndex, rank, u, v, spanU, spanV, heightEnvelope, height } = peak;
  return { address, fragmentIndex, rank, u, v, spanU, spanV, heightEnvelope, height };
}

function encodeFragment({ u, v, spanU, spanV, bounds }: PackedFragment): WireFragment {
  return { u, v, spanU, spanV, bounds };
}

function encodeRegion({ id, fragment, ...region }: SummaryRegion) {
  check(id === fragment.logicalContainerId, 'Invalid summary owner');
  return region;
}

/** Only geometry, summaries and indices travel back. Each table uses source
 * ranks, so the receiver already has its authorized copy of the input. */
export function toWire(delivery: GraphDelivery): WireDelivery {
  if (delivery.phase === 'overview') {
    const { phase, root, overviewIndex, members, coverageChecksum } = delivery;
    return {
      phase,
      root: {
        ...encodeRegion(root),
        fragment: encodeFragment(root.fragment),
        peak: root.peak && encodePeak(root.peak),
        cells: encodeCells(root.cells),
      },
      overviewIndex,
      members,
      coverageChecksum,
    };
  }
  const { schemaVersion, geometryRevision, origin, fragments, chunks, corridorIds, corridorSpans } =
    delivery.snapshot;
  // Placement order can differ from container source order.
  const ranks = new Map<string, number>();
  delivery.snapshot.containers.forEach(({ id }, i) => ranks.set(id, i));
  const owners = new Uint32Array(fragments.length);
  const rows = fragments.map((fragment, i) => {
    const rank = ranks.get(fragment.logicalContainerId);
    check(rank !== undefined, 'Unknown fragment owner');
    owners[i] = rank;
    return encodeFragment(fragment);
  });
  const cells: SummaryCell[] = [];
  const cellRank = shared((cell: SummaryCell) => cells.push(cell) - 1);
  const cellRanks = shared((list: readonly SummaryCell[]) => list.map(cellRank));
  const peak = shared(encodePeak);
  const regions = delivery.model.regions.map((region) => ({
    ...encodeRegion(region),
    peak: region.peak && peak(region.peak),
    cells: cellRanks(region.cells),
  }));
  return {
    ...delivery,
    snapshot: {
      schemaVersion,
      geometryRevision,
      origin,
      fragments: { owners, rows },
      chunks,
      corridorIds,
      corridorSpans,
    },
    model: { ...delivery.model, regions, cells: encodeCells(cells) },
  };
}

function isRank(index: number, size: number): boolean {
  return Number.isSafeInteger(index) && index >= 0 && index < size;
}

function peakRecord({ nodes, landmarks }: GraphObjects, rank: number) {
  check(isRank(rank, nodes.length + landmarks.length), 'Invalid summary peak rank');
  const mark = rank < nodes.length ? undefined : landmarks[rank - nodes.length];
  return { row: mark ?? nodes[rank]!, mark };
}

function decodePeak(
  input: GraphObjects,
  peak: WirePeak,
  fragments?: PackedFragment[],
): SummaryPeak {
  const { rank, fragmentIndex } = peak;
  check(
    isRank(fragmentIndex, input.containers.length) &&
      !('id' in peak || 'containerId' in peak || 'fragmentId' in peak || 'landmarkKind' in peak),
    'Invalid summary peak reference',
  );
  const { row, mark } = peakRecord(input, rank);
  const { id, containerId } = row;
  // The overview can promote a hidden child before its fragment arrives.
  const owner = fragments?.[fragmentIndex];
  check(!owner || owner.logicalContainerId === containerId, 'Invalid peak owner');
  return {
    ...peak,
    id,
    containerId,
    fragmentId: owner?.fragmentId ?? 'p:' + containerId,
    ...(mark ? { landmarkKind: mark.kind } : {}),
  };
}

function decodeFragment(
  row: WireFragment,
  { id, parentId, ports = [] }: LayoutGraph['containers'][number],
): PackedFragment {
  check(
    !(
      'ports' in row ||
      'role' in row ||
      'fragmentId' in row ||
      'logicalContainerId' in row ||
      'spatialHostId' in row
    ),
    'Unexpected fragment record',
  );
  return {
    fragmentId: 'p:' + id,
    logicalContainerId: id,
    role: 'primary',
    spatialHostId: parentId ?? id,
    u: row.u,
    v: row.v,
    spanU: row.spanU,
    spanV: row.spanV,
    ports,
    bounds: row.bounds,
  };
}

/** Both execution paths publish a private copy while placement still uses
 * the input. Check the rank before dereferencing a worker's summary. */
export function* copyPeak(
  input: GraphObjects,
  rank: number,
  budget: ReadBudget = new ReadBudget(),
): Generator<void, PackedNode | PackedLandmark> {
  const { row, mark } = peakRecord(input, rank);
  const { id, containerId, ports, attributes } = row;
  return {
    id,
    containerId,
    ...(mark ? { kind: mark.kind } : {}),
    ports: ports === undefined ? [] : yield* readPortSteps(ports, id, budget),
    attributes:
      attributes === undefined ? {} : yield* copyAttributeSteps(attributes, false, budget),
  };
}

/** Detail keeps the receiver's private fields, never the caller's records. */
function capturedNode({ id, containerId, ports = [], attributes = {} }: Node): PackedNode {
  return { id, containerId, ports, attributes };
}

/** Only the receiver needs individual edges. Layout does not route them yet. */
export function edgeTables(
  edges: LayoutGraph['edges'],
): Pick<SceneSnapshot, 'edges' | 'edgeSpans'> {
  return { edges, edgeSpans: pathSpanColumns(new Uint32Array(edges.length + 1), []) };
}

export function* fromWire(
  delivery: WireDelivery,
  input: LayoutGraph,
): Generator<void, GraphDelivery> {
  const budget = new ReadBudget();
  if (delivery.phase === 'overview') {
    const { root } = delivery;
    check(!('peak' in delivery || 'id' in root), 'Unexpected overview record');
    for (const owner of input.containers) {
      if (budget.spent()) {
        yield;
      }
      if (owner.parentId === null) {
        const { id, ports } = owner;
        const fragment = decodeFragment(root.fragment, {
          id,
          parentId: null,
          ports: ports ? yield* readPortSteps(ports, id, budget) : [],
        });
        const cells = yield* decodeCells(root.cells);
        const summary = root.peak === null ? null : decodePeak(input, root.peak);
        const peak = summary ? yield* copyPeak(input, summary.rank, budget) : null;
        return { ...delivery, root: { ...root, id, fragment, cells, peak: summary }, peak };
      }
    }
    throw new RangeError('Missing overview root');
  }
  const { owners, rows } = delivery.snapshot.fragments;
  const count = input.containers.length;
  check(
    Array.isArray(rows) &&
      rows.length === count &&
      isTypedArrayWithLength(owners, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(owners)),
    'Invalid fragment table',
  );
  const fragments: PackedFragment[] = [];
  for (let i = 0; i < count; i++) {
    if (budget.spent()) {
      yield;
    }
    const rank = owners[i]!;
    check(rank < count, 'Invalid fragment owner rank');
    fragments.push(decodeFragment(readRow(rows, i, 'fragments'), input.containers[rank]!));
  }
  const { root, regionByRank, regionByFragment } = delivery.model;
  check(Array.isArray(delivery.model.regions), 'Invalid summary table');
  const cells = yield* decodeCells(delivery.model.cells);
  const regions: SummaryRegion[] = [];
  const cellLists = new Map<readonly number[], SummaryCell[]>();
  const restorePeak = shared((value: WirePeak) => decodePeak(input, value, fragments));
  for (const region of delivery.model.regions) {
    if (regions.length && !(regions.length % 256)) {
      yield;
    }
    const { fragmentIndex } = region;
    check(
      isRank(fragmentIndex, count) && !('id' in region || 'fragment' in region),
      'Invalid summary fragment reference',
    );
    const fragment = fragments[fragmentIndex]!;
    const { cells: ranks, peak } = region;
    const size = tableSize(ranks, 'summary cell ranks');
    let references = cellLists.get(ranks);
    if (!references) {
      references = [];
      for (let i = 0; i < size; i++) {
        if (budget.spent()) {
          yield;
        }
        const index = ranks[i]!;
        check(isRank(index, cells.length), 'Invalid summary cell rank');
        references[i] = cells[index]!;
      }
      cellLists.set(ranks, references);
    }
    regions.push({
      ...region,
      id: fragment.logicalContainerId,
      fragment,
      peak: peak === null ? null : restorePeak(peak),
      cells: references,
    });
  }
  const model = { root, regionByRank, regionByFragment, regions };
  const containers: Container[] = [];
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  for (const { id, parentId } of input.containers) {
    containers.push({ id, parentId });
    if (budget.spent()) {
      yield;
    }
  }
  for (const node of input.nodes) {
    nodes.push(capturedNode(node));
    if (budget.spent()) {
      yield;
    }
  }
  for (const mark of input.landmarks) {
    landmarks.push({ ...capturedNode(mark), kind: mark.kind });
    if (budget.spent()) {
      yield;
    }
  }
  return {
    ...delivery,
    model,
    snapshot: {
      ...delivery.snapshot,
      fragments,
      containers,
      nodes,
      landmarks,
      ...edgeTables(input.edges),
    },
  };
}
