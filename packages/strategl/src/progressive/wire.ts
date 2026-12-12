import { check } from '../guards.js';
import { pathSpanColumns } from '../layout/columns.js';
import type { SummaryCell, SummaryRegion, SummaryHierarchy } from '../layout/summary.js';
import { encodeCells, decodeCells, type CellTable } from './wire-cells.js';
import { copyAttributes } from '../layout/attributes.js';
import type { Edge, EdgeEnd, LayoutGraph, Node } from '../layout/model.js';
import type { PackedLandmark, PackedNode, SceneSnapshot } from '../layout/snapshot.js';
import { readPorts } from '../layout/validation.js';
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

export function packedNode({ id, containerId, ports, attributes }: Node): PackedNode {
  return {
    id,
    containerId,
    ports: readPorts(ports, id) ?? [],
    attributes: attributes === undefined ? {} : copyAttributes(attributes),
  };
}

function endpoint({ entityId, portId }: EdgeEnd): EdgeEnd {
  return portId === undefined ? { entityId } : { entityId, portId };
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
  const regions: SummaryRegion[] = [];
  for (const region of delivery.model.regions) {
    if (regions.length && !(regions.length % 256)) {
      yield;
    }
    regions.push({
      ...region,
      cells: region.cells.map((index) => {
        check(
          Number.isSafeInteger(index) && index >= 0 && index < cells.length,
          'Invalid summary cell rank',
        );
        return cells[index]!;
      }),
    });
  }
  const model = { root, regionByRank, regionByFragment, regions };
  const containers = input.containers.map(({ id, parentId }) => ({ id, parentId }));
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  const edges: Edge[] = [];
  for (const node of input.nodes) {
    nodes.push(packedNode(node));
    if (!(nodes.length % 2048)) {
      yield;
    }
  }
  for (const mark of input.landmarks) {
    landmarks.push({ ...packedNode(mark), kind: mark.kind });
    if (!(landmarks.length % 2048)) {
      yield;
    }
  }
  for (const { id, source, target, directed, weight, metadata } of input.edges) {
    edges.push({
      id,
      source: endpoint(source),
      target: endpoint(target),
      directed,
      ...(weight === undefined ? {} : { weight }),
      ...(metadata === undefined ? {} : { metadata: copyAttributes(metadata, true) }),
    });
    if (!(edges.length % 2048)) {
      yield;
    }
  }
  const edgeSpans = pathSpanColumns(new Uint32Array(edges.length + 1), []);
  return {
    ...delivery,
    model,
    snapshot: { ...delivery.snapshot, containers, nodes, landmarks, edges, edgeSpans },
  };
}
