import { copyAttributeSteps } from '../layout/attributes.js';
import { pathSpanColumns } from '../layout/columns.js';
import { decodeEdges } from '../layout/edges.js';
import type { GraphInput } from '../layout/graph.js';
import type { Container, LayoutGraph, LayoutOptions, Port } from '../layout/model.js';
import type { PackedFragment, PackedLandmark, PackedNode } from '../layout/snapshot.js';
import type { SummaryPeak, SummaryRegion } from '../layout/summary.js';
import { ReadBudget, readPortSteps } from '../layout/validation.js';
import { extractGraphColumns } from '../worker/input.js';
import { Prisms } from '../world/prisms.js';
import { resolveHeightSpec, type GraphObjects, type HeightSource } from './heights.js';
import {
  produceGraphFromColumns,
  type ColumnarComplete,
  type ColumnarDelivery,
  type ColumnarOverview,
  type CompleteDelivery,
  type GraphDelivery,
  type OverviewDelivery,
} from './produce.js';

export {
  produceGraphFromColumns,
  type ColumnarComplete,
  type ColumnarDelivery,
  type ColumnarOverview,
  type CompleteDelivery,
  type GraphDelivery,
  type OverviewDelivery,
};

const EMPTY_PORTS: readonly Port[] = Object.freeze([]);
const EMPTY_ATTRS: Readonly<Record<string, never>> = Object.freeze({});

function hydratePeak(
  input: GraphObjects,
  peak: SummaryPeak,
  fragments?: readonly PackedFragment[],
): SummaryPeak {
  const { rank, fragmentIndex } = peak;
  const isNode = rank < input.nodes.length;
  const row = isNode ? input.nodes[rank]! : input.landmarks[rank - input.nodes.length]!;
  const owner = fragments?.[fragmentIndex];
  return {
    ...peak,
    id: row.id,
    containerId: row.containerId,
    fragmentId: owner?.fragmentId ?? 'p:' + row.containerId,
    ...(isNode ? {} : { landmarkKind: input.landmarks[rank - input.nodes.length]!.kind }),
  };
}

function* copyPeakRecord(
  input: GraphObjects,
  rank: number,
  budget: ReadBudget,
): Generator<void, PackedNode | PackedLandmark> {
  const isNode = rank < input.nodes.length;
  const row = isNode ? input.nodes[rank]! : input.landmarks[rank - input.nodes.length]!;
  const { id, containerId, ports, attributes } = row;
  return {
    id,
    containerId,
    ...(isNode ? {} : { kind: input.landmarks[rank - input.nodes.length]!.kind }),
    ports: ports === undefined ? EMPTY_PORTS : yield* readPortSteps(ports, id, budget),
    attributes:
      attributes === undefined ? EMPTY_ATTRS : yield* copyAttributeSteps(attributes, false, budget),
  };
}

/** Attach main-thread source identity records and edges to a ColumnarDelivery. */
export function* attachSource(
  delivery: ColumnarDelivery,
  input: LayoutGraph,
): Generator<void, GraphDelivery> {
  const budget = new ReadBudget();
  if (delivery.phase === 'overview') {
    const rawPeak = delivery.root.peak;
    const peak = rawPeak ? hydratePeak(input, rawPeak) : null;
    const record = peak ? yield* copyPeakRecord(input, peak.rank, budget) : null;
    return {
      phase: 'overview',
      root: { ...delivery.root, peak },
      overviewIndex: delivery.overviewIndex,
      peak: record,
      members: delivery.members,
      coverageChecksum: delivery.coverageChecksum,
    };
  }
  const { snapshot, index, overviewIndex, model } = delivery;
  const { fragments } = snapshot;
  const hydratedPeaks = new Map<SummaryPeak, SummaryPeak>();
  const regions = new Array<SummaryRegion>(model.regions.length);
  for (let i = 0; i < model.regions.length; i++) {
    if (i && !(i % 512)) {
      yield;
    }
    const region = model.regions[i]!;
    let peak = region.peak;
    if (peak) {
      let cached = hydratedPeaks.get(peak);
      if (!cached) {
        cached = hydratePeak(input, peak, fragments);
        hydratedPeaks.set(peak, cached);
      }
      peak = cached;
    }
    regions[i] = peak === region.peak ? region : { ...region, peak };
  }
  const containers = new Array<Container>(input.containers.length);
  for (let i = 0; i < input.containers.length; i++) {
    if (budget.spent()) {
      yield;
    }
    const { id, parentId } = input.containers[i]!;
    containers[i] = { id, parentId };
  }
  const nodes = new Array<PackedNode>(input.nodes.length);
  for (let i = 0; i < input.nodes.length; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const { id, containerId, ports, attributes } = input.nodes[i]!;
    nodes[i] = {
      id,
      containerId,
      ports: ports === undefined ? EMPTY_PORTS : ports,
      attributes: attributes === undefined ? EMPTY_ATTRS : attributes,
    };
  }
  const landmarks = new Array<PackedLandmark>(input.landmarks.length);
  for (let i = 0; i < input.landmarks.length; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const { id, containerId, kind, ports, attributes } = input.landmarks[i]!;
    landmarks[i] = {
      id,
      containerId,
      kind,
      ports: ports === undefined ? EMPTY_PORTS : ports,
      attributes: attributes === undefined ? EMPTY_ATTRS : attributes,
    };
  }
  const edges = input.edges;
  const edgeSpans = pathSpanColumns(new Uint32Array(edges.length + 1), []);
  return {
    phase: 'complete',
    snapshot: {
      ...snapshot,
      containers,
      nodes,
      landmarks,
      edges,
      edgeSpans,
    },
    index,
    overviewIndex,
    model: { ...model, regions },
  };
}

/** Standalone producer used by unit tests and offline verification. */
export function* produceGraph(
  input: LayoutGraph | GraphInput,
  layout: LayoutOptions,
  source: HeightSource = Prisms,
): Generator<void | GraphDelivery, void> {
  const extracted = yield* extractGraphColumns(input, resolveHeightSpec(source));
  const rawGraph: LayoutGraph = Array.isArray(input.edges)
    ? (input as LayoutGraph)
    : { ...input, edges: yield* decodeEdges((input as GraphInput).edges, input) };
  for (const step of produceGraphFromColumns(extracted.columns, layout)) {
    if (step) {
      yield yield* attachSource(step, rawGraph);
    } else {
      yield;
    }
  }
}
