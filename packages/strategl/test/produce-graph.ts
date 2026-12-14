import { decodeEdges } from '../src/layout/edges.js';
import type { GraphInput } from '../src/layout/graph.js';
import type { LayoutGraph, LayoutOptions } from '../src/layout/model.js';
import { drain } from '../src/layout/steps.js';
import { attachSource } from '../src/progressive/delivery.js';
import { produceGraphFromColumns, type GraphDelivery } from '../src/progressive/produce.js';
import type { DeliveryHeightsMeta } from '../src/progressive/validate-delivery.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { extractHeightSpec, type HeightSpec } from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';
import type { WorldPack } from '../src/world/types.js';

function toLayoutGraph(input: LayoutGraph | GraphInput): LayoutGraph {
  return Array.isArray(input.edges)
    ? (input as LayoutGraph)
    : { ...input, edges: drain(decodeEdges((input as GraphInput).edges, input)) };
}

/** Test-only helper mirroring worker/main-thread extraction + progressive production. */
export function* produceGraph(
  input: LayoutGraph | GraphInput,
  layout: LayoutOptions,
  source: WorldPack | HeightSpec = Prisms,
): Generator<void | GraphDelivery, void> {
  const rawGraph = toLayoutGraph(input);
  const spec = 'node' in source && 'fallback' in source ? source : extractHeightSpec(source);
  const extracted = yield* extractGraphColumns(rawGraph, spec);
  for (const step of produceGraphFromColumns(extracted.columns, layout)) {
    if (step) {
      yield yield* attachSource(step, rawGraph);
    } else {
      yield;
    }
  }
}

/** Compute DeliveryHeightsMeta matching transport.ts for direct verifyWorkerDelivery tests. */
export function heightsMetaFor(
  input: LayoutGraph,
  source: WorldPack | HeightSpec = Prisms,
): DeliveryHeightsMeta {
  const spec = 'node' in source && 'fallback' in source ? source : extractHeightSpec(source);
  const extracted = drain(extractGraphColumns(input, spec));
  return {
    count: extracted.columns.nodeCount + extracted.columns.landmarkCount,
    peakRank: extracted.columns.peakRank,
    peakHeight: extracted.peakHeight,
    maximum: extracted.columns.maximum,
  };
}
