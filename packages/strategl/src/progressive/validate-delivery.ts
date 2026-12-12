import { check, isAttachedArrayBuffer, isPlainObject, isTypedArrayWithLength } from '../guards.js';
import type { Attributes, LayoutGraph, LayoutOptions, Port } from '../layout/model.js';
import { validateOverviewIndexSteps } from '../layout/overview-index.js';
import { SLOT_PITCH } from '../layout/shelves.js';
import type {
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import { validateSpatialIndex } from '../layout/spatial-index.js';
import type { SummaryPeak, SummaryRegion } from '../layout/summary.js';
import { checkGridBox } from '../layout/summary-grid.js';
import { checkPort } from '../layout/validation.js';
import {
  provideValidatedTargets,
  validateSnapshotSteps,
  type ValidatedTargetData,
} from '../layout/validate-snapshot.js';
import { Prisms } from '../world/prisms.js';
import type { WorldPack } from '../world/types.js';
import type { CompleteDelivery, GraphDelivery, OverviewDelivery } from './delivery.js';
import { measureHeights, objectAt, type Heights } from './heights.js';
import { validateGrid } from './validate-grid.js';

function sameAttributes(
  a: PackedNode['attributes'] | undefined,
  b: Attributes | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!isPlainObject(a)) {
    return false;
  }
  const keys = Object.keys(a);
  return (
    keys.length === (b ? Object.keys(b).length : 0) &&
    keys.every((key) => b !== undefined && Object.hasOwn(b, key) && a[key] === b[key])
  );
}

function samePorts(a: readonly Port[] | undefined, b: readonly Port[] | undefined): boolean {
  if (a === undefined || !Array.isArray(a) || a.length !== (b?.length ?? 0)) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const port: unknown = a[i];
    const expected = b![i]!;
    if (
      !isPlainObject(port) ||
      port.id !== expected.id ||
      port.u !== expected.u ||
      port.v !== expected.v ||
      port.z !== expected.z ||
      port.side !== expected.side
    ) {
      return false;
    }
  }
  return true;
}

function checkRecord(input: LayoutGraph, rank: number, record: PackedNode | PackedLandmark): void {
  const { id, containerId, attributes, ports } = objectAt(input, rank);
  const mark = input.landmarks[rank - input.nodes.length];
  check(
    record.id === id &&
      record.containerId === containerId &&
      (mark ? 'kind' in record && record.kind === mark.kind : !('kind' in record)) &&
      record.attributes !== undefined &&
      sameAttributes(record.attributes, attributes) &&
      samePorts(record.ports, ports),
    'Invalid graph object',
  );
}

function checkPeak(
  input: LayoutGraph,
  heights: Heights,
  peak: SummaryPeak,
  fragmentIndex: number,
  rank: number,
): void {
  const { id, containerId, heightEnvelope = 1, footprint } = objectAt(input, rank);
  check(
    peak.rank === rank &&
      peak.id === id &&
      peak.containerId === containerId &&
      peak.fragmentIndex === fragmentIndex &&
      peak.fragmentId === 'p:' + containerId &&
      peak.landmarkKind === input.landmarks[rank - input.nodes.length]?.kind &&
      peak.height === heights.values[rank] &&
      peak.heightEnvelope === Math.fround(heightEnvelope) &&
      peak.spanU === (footprint?.[0] ?? 1) &&
      peak.spanV === (footprint?.[1] ?? 1),
    'Invalid graph peak',
  );
}

/** The peak may belong to a hidden branch. Verify its true fragment ordinal
 * from the input table alone, without reproducing placements. */
function primaryOrder(input: LayoutGraph): LayoutGraph['containers'] {
  const children = new Map<string | null, LayoutGraph['containers'][number][]>();
  for (const container of input.containers) {
    let list = children.get(container.parentId);
    if (!list) {
      children.set(container.parentId, (list = []));
    }
    list.push(container);
  }
  const roots = children.get(null);
  check(roots?.length === 1, 'Invalid graph tree');
  const pending = [roots[0]!];
  const order = [];
  while (pending.length) {
    const row = pending.pop()!;
    order.push(row);
    check(order.length <= input.containers.length, 'Invalid graph tree');
    const list = children.get(row.id);
    if (list) {
      for (let j = list.length - 1; j >= 0; j--) {
        pending.push(list[j]!);
      }
    }
  }
  check(order.length === input.containers.length, 'Invalid graph tree');
  return order;
}

function checkFragment(
  fragment: PackedFragment,
  container: LayoutGraph['containers'][number],
): void {
  checkGridBox(fragment);
  const { u, v, spanU, spanV, bounds } = fragment;
  check(
    fragment.role === 'primary' &&
      fragment.logicalContainerId === container.id &&
      fragment.spatialHostId === (container.parentId ?? container.id) &&
      fragment.fragmentId === 'p:' + container.id &&
      samePorts(fragment.ports, container.ports) &&
      spanU >= 3 &&
      spanV >= 3 &&
      Number.isSafeInteger(spanU * spanV) &&
      bounds.minU === u &&
      bounds.minV === v &&
      bounds.maxU === u + spanU &&
      bounds.maxV === v + spanV &&
      bounds.minZ === 0 &&
      Number.isFinite(bounds.maxHeightZ) &&
      bounds.maxHeightZ >= 0,
    'Invalid graph fragment',
  );
  for (const port of container.ports ?? []) {
    checkPort(port, spanU, spanV, container.id);
    check(port.z <= bounds.maxHeightZ, 'Invalid graph port bound');
  }
}

/** A leaf or unary wrapper determines the exact metric. Branches expose
 * only their outer box until the complete delivery supplies child spans. */
function checkOverviewExtent(
  root: SummaryRegion,
  order: LayoutGraph['containers'],
  direct: boolean,
  layout: LayoutOptions,
): void {
  const { extent, fragment } = root;
  if (order.length === 1) {
    check(extent === (root.count ? SLOT_PITCH : 0), 'Invalid overview extent');
    return;
  }
  let children = 0;
  for (const row of order) {
    if (row.parentId === root.id) {
      children++;
    }
  }
  const side = Math.max(fragment.spanU, fragment.spanV);
  if (children === 1 && !direct) {
    check(extent === side, 'Invalid overview extent');
    return;
  }
  const inside = side - 2 * (layout.padding ?? 2);
  const gap = layout.gap ?? 4;
  check(
    Number.isSafeInteger(extent) &&
      extent >= 3 &&
      extent <= inside &&
      (direct || inside <= children * extent + (children - 1) * gap),
    'Invalid overview extent',
  );
}

function* validateOverview(
  delivery: OverviewDelivery,
  input: LayoutGraph,
  heights: Heights,
  order: LayoutGraph['containers'],
  layout: LayoutOptions,
): Generator<void, void> {
  const { root, members, peak: record } = delivery;
  const { peak, count } = root;
  check(
    root.end === 1 &&
      Array.isArray(root.rows) &&
      root.rows.length === 0 &&
      Array.isArray(root.children) &&
      root.children.length === 0 &&
      isTypedArrayWithLength(members, 'Uint32Array', count) &&
      isAttachedArrayBuffer(members.buffer),
    'Invalid overview members',
  );
  if (peak) {
    check(
      record !== null &&
        peak.address === null &&
        Number.isSafeInteger(peak.fragmentIndex) &&
        order[peak.fragmentIndex]?.id === peak.containerId,
      'Invalid overview peak',
    );
    checkPeak(input, heights, peak, peak.fragmentIndex, heights.peakRank);
    checkRecord(input, peak.rank, record);
  } else {
    check(peak === null && record === null, 'Unexpected promoted object');
  }
  const seen = new Uint8Array(count);
  let direct = false;
  yield* validateGrid(root, input, heights, {
    unordered: true,
    rankAt(ordinal) {
      const rank = members[ordinal]!;
      check(rank < count && !seen[rank], 'Invalid overview rank');
      seen[rank] = 1;
      direct ||= objectAt(input, rank).containerId === root.id;
      return rank;
    },
  });
  checkOverviewExtent(root, order, direct, layout);
  yield* validateOverviewIndexSteps(delivery.overviewIndex, [root], 0);
}

function* matchSource(
  snapshot: SceneSnapshot,
  input: LayoutGraph,
  order: LayoutGraph['containers'],
): Generator<void, void> {
  check(
    snapshot.geometryRevision === 0 &&
      snapshot.corridorIds.length === 0 &&
      snapshot.edgeSpans.startU.length === 0 &&
      snapshot.containers.length === order.length &&
      snapshot.fragments.length === order.length &&
      snapshot.nodes.length === input.nodes.length &&
      snapshot.landmarks.length === input.landmarks.length &&
      snapshot.edges.length === input.edges.length,
    'Invalid graph snapshot',
  );
  for (let i = 0; i < order.length; i++) {
    const { id, parentId } = input.containers[i]!;
    const container = snapshot.containers[i]!;
    check(container.id === id && container.parentId === parentId, 'Invalid graph owner');
    checkFragment(snapshot.fragments[i]!, order[i]!);
  }
  for (let i = 0; i < input.edges.length; i++) {
    if (i && !(i % 4096)) {
      yield;
    }
    const edge = input.edges[i]!;
    const row = snapshot.edges[i]!;
    check(
      row.id === edge.id &&
        row.directed === edge.directed &&
        row.weight === edge.weight &&
        row.source.entityId === edge.source.entityId &&
        row.source.portId === edge.source.portId &&
        row.target.entityId === edge.target.entityId &&
        row.target.portId === edge.target.portId &&
        sameAttributes(row.metadata, edge.metadata),
      'Invalid graph edge',
    );
  }
}

function* sameRoot(a: SummaryRegion, b: SummaryRegion): Generator<void, void> {
  check(
    a.fragment.spanU === b.fragment.spanU &&
      a.fragment.spanV === b.fragment.spanV &&
      a.extent === b.extent &&
      a.peak?.u === b.peak?.u &&
      a.peak?.v === b.peak?.v &&
      a.heightSum === b.heightSum &&
      a.cells.length === b.cells.length,
    'Graph root changed',
  );
  for (let i = 0; i < a.cells.length; i++) {
    if (i && !(i % 256)) {
      yield;
    }
    const x = a.cells[i]!,
      y = b.cells[i]!;
    check(
      x.u === y.u &&
        x.v === y.v &&
        x.occupiedArea === y.occupiedArea &&
        x.count === y.count &&
        x.peakOffset === y.peakOffset &&
        x.heightSum === y.heightSum &&
        x.blockHeight === y.blockHeight &&
        x.bounds.maxHeightZ === y.bounds.maxHeightZ &&
        x.runs.length === y.runs.length &&
        x.runs.every((value, j) => value === y.runs[j]),
      'Graph coverage changed',
    );
  }
}

function* validateHierarchy(
  delivery: CompleteDelivery,
  input: LayoutGraph,
  heights: Heights,
  targets: ValidatedTargetData,
  overview?: OverviewDelivery,
): Generator<void, void> {
  const { model, snapshot } = delivery;
  const { regions, regionByRank, regionByFragment } = model;
  const { fragments } = snapshot;
  const n = heights.values.length;
  check(
    model.root === 0 &&
      Array.isArray(model.regions) &&
      regions[0]!.end === regions.length &&
      isTypedArrayWithLength(regionByRank, 'Int32Array', n) &&
      isAttachedArrayBuffer(regionByRank.buffer) &&
      isTypedArrayWithLength(regionByFragment, 'Int32Array', fragments.length) &&
      isAttachedArrayBuffer(regionByFragment.buffer),
    'Invalid graph hierarchy',
  );
  const root = fragments[0]!;
  const location = (u: number, v: number) => (v - root.v) * root.spanU + (u - root.u);
  const ranks = new Map<number, number>();
  const leafRanks = new Uint8Array(n);
  const visited = new Int32Array(n);
  let rows = 0;
  let primaries = 0;
  for (let i = regions.length - 1; i >= 0; i--) {
    // Each region also visits its rows and the supports of every child.
    if (!(i % 8)) {
      yield;
    }
    const region = regions[i]!;
    const { fragmentIndex, fragment, kind, children, bounds, peak } = region;
    const primary = kind === 'primary';
    check(
      Number.isSafeInteger(fragmentIndex) &&
        fragment === fragments[fragmentIndex] &&
        region.id === fragment.logicalContainerId &&
        (primary
          ? regionByFragment[fragmentIndex] === i &&
            bounds === fragment.bounds &&
            region.level === 0 &&
            region.tileU === 0 &&
            region.tileV === 0
          : kind === 'direct' || kind === 'group') &&
        Number.isSafeInteger(region.level) &&
        region.level >= 0 &&
        Number.isSafeInteger(region.tileU) &&
        region.tileU >= 0 &&
        Number.isSafeInteger(region.tileV) &&
        region.tileV >= 0 &&
        Array.isArray(region.children) &&
        Array.isArray(regions[i]!.rows) &&
        (!children.length || !region.rows.length) &&
        Number.isSafeInteger(region.end) &&
        region.end > i &&
        region.end <= regions.length,
      'Invalid summary hierarchy',
    );
    if (primary) {
      primaries++;
    }
    let next = i + 1,
      count = 0,
      extent = 0,
      winner = -1;
    function promote(rank: number): void {
      if (
        winner < 0 ||
        heights.values[rank]! > heights.values[winner]! ||
        (heights.values[rank] === heights.values[winner] &&
          objectAt(input, rank).id < objectAt(input, winner).id)
      ) {
        winner = rank;
      }
    }
    for (const childIndex of children) {
      const child = regions[childIndex]!;
      const ground = child.kind === 'primary';
      check(
        childIndex === next &&
          child.parent === i &&
          (ground
            ? child.fragment.spatialHostId === region.id
            : child.fragmentIndex === fragmentIndex) &&
          bounds.minU <= child.bounds.minU &&
          bounds.minV <= child.bounds.minV &&
          bounds.minZ === 0 &&
          bounds.maxU >= child.bounds.maxU &&
          bounds.maxV >= child.bounds.maxV &&
          bounds.maxHeightZ >= child.bounds.maxHeightZ,
        'Invalid summary subtree',
      );
      next = child.end;
      count += child.count;
      extent = Math.max(
        extent,
        ground ? Math.max(child.fragment.spanU, child.fragment.spanV) : child.extent,
      );
      if (child.peak) {
        promote(child.peak.rank);
      }
    }
    let previousU = -Infinity;
    let previousV = -Infinity;
    for (const rank of region.rows) {
      check(
        Number.isSafeInteger(rank) &&
          rank >= 0 &&
          rank < n &&
          !leafRanks[rank] &&
          regionByRank[rank] === i,
        'Invalid summary membership',
      );
      leafRanks[rank] = 1;
      count++;
      rows++;
      extent = SLOT_PITCH;
      const ci = targets.entityChunks[rank]!;
      const row = targets.entityRows[rank]!;
      const chunk = snapshot.chunks[ci]!;
      const table = rank < snapshot.nodes.length ? 'nodes' : 'landmarks';
      const record = snapshot[table][table === 'nodes' ? rank : rank - snapshot.nodes.length]!;
      checkRecord(input, rank, record);
      const columns = chunk[table];
      const u = chunk.origin[0]! + columns.u[row]!,
        v = chunk.origin[1]! + columns.v[row]!;
      check(v > previousV || (v === previousV && u > previousU), 'Invalid summary row order');
      previousU = u;
      previousV = v;
      const { heightEnvelope = 1, footprint } = objectAt(input, rank);
      check(
        columns.fragmentIndex[row] === fragmentIndex &&
          chunk.attributeRevision === 0 &&
          Number.isSafeInteger(u) &&
          Number.isSafeInteger(v) &&
          columns.baseZ[row] === 0 &&
          columns.heightEnvelope[row] === Math.fround(heightEnvelope) &&
          columns.spanU[row] === (footprint?.[0] ?? 1) &&
          columns.spanV[row] === (footprint?.[1] ?? 1) &&
          bounds.minU <= u &&
          bounds.minV <= v &&
          bounds.minZ === 0 &&
          bounds.maxU >= u + columns.spanU[row] &&
          bounds.maxV >= v + columns.spanV[row] &&
          bounds.maxHeightZ >= columns.heightEnvelope[row],
        'Invalid graph placement',
      );
      for (const port of record.ports) {
        check(port.z <= bounds.maxHeightZ, 'Invalid graph port bound');
      }
      ranks.set(location(u, v), rank);
      promote(rank);
    }
    check(
      next === region.end &&
        extent === region.extent &&
        count === region.count &&
        (winner < 0 ? peak === null : peak?.rank === winner),
      'Invalid summary reduction',
    );
    if (peak) {
      const address = peak.address;
      check(
        address !== null &&
          address.chunk === targets.entityChunks[winner] &&
          address.row === targets.entityRows[winner] &&
          address.kind === (winner < snapshot.nodes.length ? 'nodes' : 'landmarks') &&
          ranks.get(location(peak.u, peak.v)) === winner,
        'Invalid graph peak address',
      );
      checkPeak(
        input,
        heights,
        peak,
        snapshot.chunks[address.chunk]![address.kind].fragmentIndex[address.row]!,
        winner,
      );
    }
    yield* validateGrid(region, input, heights, {
      unordered: false,
      ...(i === 0 && overview ? { acceptedMembers: overview.members } : {}),
      rankAt(_ordinal, u, v, w, h) {
        const rank = ranks.get(location(u, v));
        check(
          rank !== undefined &&
            visited[rank] !== i + 1 &&
            regionByRank[rank]! >= i &&
            regionByRank[rank]! < region.end,
          'Invalid summary rank',
        );
        visited[rank] = i + 1;
        const size = objectAt(input, rank).footprint;
        check((size?.[0] ?? 1) === w && (size?.[1] ?? 1) === h, 'Invalid summary slot size');
        return rank;
      },
    });
  }
  check(
    rows === n && ranks.size === n && primaries === fragments.length,
    'Incomplete summary hierarchy',
  );
}

export function* validateDelivery(
  delivery: GraphDelivery,
  input: LayoutGraph,
  layout: LayoutOptions,
  pack: WorldPack = Prisms,
  overview?: OverviewDelivery,
): Generator<void, void> {
  check(delivery.phase === 'overview' || delivery.phase === 'complete', 'Invalid graph phase');
  const heights = yield* measureHeights(input, pack);
  const order = primaryOrder(input);
  const root = delivery.phase === 'overview' ? delivery.root : delivery.model.regions[0]!;
  checkFragment(root.fragment, order[0]!);
  const origin = layout.origin ?? { u: 0, v: 0 };
  check(
    root.kind === 'primary' &&
      root.id === order[0]!.id &&
      root.parent === -1 &&
      root.level === 0 &&
      root.tileU === 0 &&
      root.tileV === 0 &&
      root.fragmentIndex === 0 &&
      root.fragment.u === origin.u &&
      root.fragment.v === origin.v &&
      root.bounds === root.fragment.bounds &&
      root.bounds.maxHeightZ === heights.maximum &&
      root.count === heights.values.length &&
      (root.peak?.rank ?? -1) === heights.peakRank,
    'Invalid graph root',
  );
  if (delivery.phase === 'overview') {
    yield* validateOverview(delivery, input, heights, order, layout);
    return;
  }
  const { snapshot, model, index, overviewIndex } = delivery;
  if (overview) {
    yield* sameRoot(overview.root, root);
  }
  check(snapshot.origin.u === origin.u && snapshot.origin.v === origin.v, 'Invalid graph origin');
  yield* matchSource(snapshot, input, order);
  const { structure, targets } = yield* validateSnapshotSteps(snapshot, true);
  yield* validateSpatialIndex(index, structure);
  yield* validateHierarchy(delivery, input, heights, targets!, overview);
  yield* validateOverviewIndexSteps(overviewIndex, model.regions, 0);
  provideValidatedTargets(snapshot, targets!);
}
