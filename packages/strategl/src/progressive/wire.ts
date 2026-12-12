import { check } from '../guards.js';
import { pathSpanColumns } from '../layout/columns.js';
import type { SummaryCell, SummaryRegion, SummaryHierarchy } from '../layout/summary.js';
import { encodeCells, decodeCells, type CellTable } from './wire-cells.js';
import { copyAttributeSteps } from '../layout/attributes.js';
import type { Container, LayoutGraph, Node } from '../layout/model.js';
import type { PackedLandmark, PackedNode, SceneSnapshot } from '../layout/snapshot.js';
import { ReadBudget, readPortSteps } from '../layout/validation.js';
import type { CompleteDelivery, GraphDelivery, OverviewDelivery } from './delivery.js';

interface WireOverview extends Omit<OverviewDelivery, 'root'> {
  readonly root: Omit<SummaryRegion, 'cells'> & { cells: CellTable };
}

interface WireRegion extends Omit<SummaryRegion, 'cells'> {
  readonly cells: readonly number[];
}

interface WireComplete extends Omit<CompleteDelivery, 'snapshot' | 'model'> {
  readonly snapshot: Omit<SceneSnapshot, keyof LayoutGraph | 'edgeSpans'>;
  readonly model: Omit<SummaryHierarchy, 'regions'> & { regions: WireRegion[]; cells: CellTable };
}
export type WireDelivery = WireOverview | WireComplete;

/** Only geometry, summaries and indices travel back. Each table uses source
 * ranks, so the receiver already has its authorized copy of the input. */
export function toWire(delivery: GraphDelivery): WireDelivery {
  if (delivery.phase === 'overview') {
    return { ...delivery, root: { ...delivery.root, cells: encodeCells(delivery.root.cells) } };
  }
  const { schemaVersion, geometryRevision, origin, fragments, chunks, corridorIds, corridorSpans } =
    delivery.snapshot;
  const cells: SummaryCell[] = [];
  const ids = new Map<SummaryCell, number>();
  const regions = delivery.model.regions.map((region) => ({
    ...region,
    cells: region.cells.map((cell) => {
      let id = ids.get(cell);
      if (id === undefined) {
        id = cells.length;
        cells.push(cell);
        ids.set(cell, id);
      }
      return id;
    }),
  }));
  return {
    ...delivery,
    snapshot: {
      schemaVersion,
      geometryRevision,
      origin,
      fragments,
      chunks,
      corridorIds,
      corridorSpans,
    },
    model: { ...delivery.model, regions, cells: encodeCells(cells) },
  };
}

/** The overview can be published while placement still uses the input. */
export function* copyPeak({
  id,
  containerId,
  ports,
  attributes,
}: Node): Generator<void, PackedNode> {
  const budget = new ReadBudget();
  return {
    id,
    containerId,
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
  if (delivery.phase === 'overview') {
    const cells = yield* decodeCells(delivery.root.cells);
    return { ...delivery, root: { ...delivery.root, cells } };
  }
  const { root, regionByRank, regionByFragment } = delivery.model;
  const cells = yield* decodeCells(delivery.model.cells);
  const budget = new ReadBudget();
  const regions: SummaryRegion[] = [];
  for (const region of delivery.model.regions) {
    if (regions.length && !(regions.length % 256)) {
      yield;
    }
    check(Array.isArray(region.cells), 'Invalid summary cell ranks');
    const ranks: readonly number[] = region.cells;
    const references = new Array<SummaryCell>(ranks.length);
    for (let i = 0; i < ranks.length; i++) {
      if (budget.spent()) {
        yield;
      }
      const index = ranks[i]!;
      check(
        Number.isSafeInteger(index) && index >= 0 && index < cells.length,
        'Invalid summary cell rank',
      );
      references[i] = cells[index]!;
    }
    regions.push({ ...region, cells: references });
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
    snapshot: { ...delivery.snapshot, containers, nodes, landmarks, ...edgeTables(input.edges) },
  };
}
