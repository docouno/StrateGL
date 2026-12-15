import { check, isPlainObject } from '../guards.js';
import { copyAttributeSteps } from '../layout/attributes.js';
import { pathSpanColumns } from '../layout/columns.js';
import type { Container, LayoutGraph, Port } from '../layout/model.js';
import type {
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import type { SummaryPeak, SummaryRegion } from '../layout/summary.js';
import { ReadBudget, readPortSteps } from '../layout/validation.js';
import type { ColumnarDelivery, VerifiedGraphDelivery } from './produce.js';

export const EMPTY_PORTS: readonly Port[] = Object.freeze([]);
export const EMPTY_ATTRS: Readonly<Record<string, never>> = Object.freeze({});

export function isRank(index: number, size: number): boolean {
  return Number.isSafeInteger(index) && index >= 0 && index < size;
}

export function hydratePeak(
  input: LayoutGraph,
  peak: Omit<SummaryPeak, 'id' | 'containerId' | 'fragmentId' | 'landmarkKind'>,
  fragments?: readonly PackedFragment[],
): SummaryPeak {
  check(isPlainObject(peak), 'Invalid summary peak reference');
  const {
    rank,
    fragmentIndex,
    u,
    v,
    spanU,
    spanV,
    height,
    heightEnvelope,
    address: rawAddress,
  } = peak;
  check(
    isRank(rank, input.nodes.length + input.landmarks.length) &&
      isRank(fragmentIndex, input.containers.length) &&
      (rawAddress === null || isPlainObject(rawAddress)),
    'Invalid summary peak reference',
  );
  const address =
    rawAddress === null
      ? null
      : { chunk: rawAddress.chunk, kind: rawAddress.kind, row: rawAddress.row };
  const isNode = rank < input.nodes.length;
  const mark = isNode ? undefined : input.landmarks[rank - input.nodes.length]!;
  const row = mark ?? input.nodes[rank]!;
  const owner = fragments?.[fragmentIndex];
  check(!owner || owner.logicalContainerId === row.containerId, 'Invalid peak owner');
  return {
    rank,
    fragmentIndex,
    u,
    v,
    spanU,
    spanV,
    height,
    heightEnvelope,
    address,
    id: row.id,
    containerId: row.containerId,
    fragmentId: owner?.fragmentId ?? 'p:' + row.containerId,
    ...(mark ? { landmarkKind: mark.kind } : {}),
  };
}

export function* copyPeakRecord(
  input: LayoutGraph,
  rank: number,
  budget: ReadBudget = new ReadBudget(),
): Generator<void, PackedNode | PackedLandmark> {
  check(isRank(rank, input.nodes.length + input.landmarks.length), 'Invalid summary peak rank');
  const isNode = rank < input.nodes.length;
  const mark = isNode ? undefined : input.landmarks[rank - input.nodes.length]!;
  const row = mark ?? input.nodes[rank]!;
  const { id, containerId, ports, attributes } = row;
  return {
    id,
    containerId,
    ...(mark ? { kind: mark.kind } : {}),
    ports: ports === undefined ? EMPTY_PORTS : yield* readPortSteps(ports, id, budget),
    attributes:
      attributes === undefined ? EMPTY_ATTRS : yield* copyAttributeSteps(attributes, false, budget),
  };
}

export function* hydrateSourceTables(
  input: LayoutGraph,
  budget: ReadBudget,
): Generator<
  void,
  Pick<SceneSnapshot, 'containers' | 'nodes' | 'landmarks' | 'edges' | 'edgeSpans'>
> {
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
  return { containers, nodes, landmarks, edges, edgeSpans };
}

/** Attach main-thread source identity records and edges to a ColumnarDelivery. */
export function* attachSource(
  delivery: ColumnarDelivery,
  input: LayoutGraph,
): Generator<void, VerifiedGraphDelivery> {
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
  const sourceTables = yield* hydrateSourceTables(input, budget);
  return {
    phase: 'complete',
    snapshot: { ...snapshot, ...sourceTables },
    index,
    overviewIndex,
    model: { ...model, regions },
  };
}
