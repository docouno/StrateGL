import { check, isAttachedArrayBuffer, isPlainObject, isTypedArrayWithLength } from '../guards.js';
import { cellAt } from '../layout/grid.js';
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
import { SUMMARY_TILE_CAPACITY, SUMMARY_TILE_SIZE } from '../layout/summary-tree.js';
import { checkPort, ReadBudget } from '../layout/validation.js';
import { validateSnapshotSteps, type ValidatedTargetData } from '../layout/validate-snapshot.js';
import { Prisms } from '../world/prisms.js';
import type { CompleteDelivery, GraphDelivery, OverviewDelivery } from './delivery.js';
import { measureHeights, objectAt, type Heights, type HeightSource } from './heights.js';
import { validateGrid } from './validate-grid.js';

function* sameAttributes(
  a: PackedNode['attributes'] | undefined,
  b: Attributes | undefined,
  budget: ReadBudget,
): Generator<void, boolean> {
  if (!isPlainObject(a)) {
    return false;
  }
  const keys = Object.keys(a);
  if (!b) {
    return keys.length === 0;
  }
  if (keys.length !== Object.keys(b).length) {
    return false;
  }
  for (const key of keys) {
    if (budget.spent()) {
      yield;
    }
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function* samePorts(
  a: readonly Port[] | undefined,
  b: readonly Port[] | undefined,
  budget: ReadBudget,
): Generator<void, boolean> {
  if (a === undefined || !Array.isArray(a) || a.length !== (b?.length ?? 0)) {
    return false;
  }
  if (a === b) {
    return true;
  }
  for (let i = 0; i < a.length; i++) {
    if (budget.spent()) {
      yield;
    }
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

function* checkRecord(
  input: LayoutGraph,
  rank: number,
  record: PackedNode | PackedLandmark,
  budget: ReadBudget,
): Generator<void> {
  const { id, containerId, attributes, ports } = objectAt(input, rank);
  const mark = input.landmarks[rank - input.nodes.length];
  check(
    record.id === id &&
      record.containerId === containerId &&
      (mark ? 'kind' in record && record.kind === mark.kind : !('kind' in record)) &&
      record.attributes !== undefined &&
      (record.attributes === attributes ||
        (yield* sameAttributes(record.attributes, attributes, budget))) &&
      (yield* samePorts(record.ports, ports, budget)),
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
function* primaryOrder(input: LayoutGraph): Generator<void, LayoutGraph['containers']> {
  const children = new Map<string | null, LayoutGraph['containers'][number][]>();
  let work = 0;
  for (const container of input.containers) {
    if (++work % 2048 === 0) {
      yield;
    }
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
    if (++work % 2048 === 0) {
      yield;
    }
    const row = pending.pop()!;
    order.push(row);
    check(order.length <= input.containers.length, 'Invalid graph tree');
    const list = children.get(row.id);
    if (list) {
      for (let j = list.length - 1; j >= 0; j--) {
        if (++work % 2048 === 0) {
          yield;
        }
        pending.push(list[j]!);
      }
    }
  }
  check(order.length === input.containers.length, 'Invalid graph tree');
  return order;
}

function* checkFragment(
  fragment: PackedFragment,
  container: LayoutGraph['containers'][number],
  budget: ReadBudget,
): Generator<void> {
  checkGridBox(fragment);
  const { u, v, spanU, spanV, bounds } = fragment;
  check(
    fragment.role === 'primary' &&
      fragment.logicalContainerId === container.id &&
      fragment.spatialHostId === (container.parentId ?? container.id) &&
      fragment.fragmentId === 'p:' + container.id &&
      (yield* samePorts(fragment.ports, container.ports, budget)) &&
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
    if (budget.spent()) {
      yield;
    }
    checkPort(port, spanU, spanV, container.id);
    check(port.z <= bounds.maxHeightZ, 'Invalid graph port bound');
  }
}

/** A leaf or unary wrapper determines the exact metric. Branches expose
 * only their outer box until the complete delivery supplies child spans. */
function* checkOverviewExtent(
  root: SummaryRegion,
  order: LayoutGraph['containers'],
  direct: boolean,
  layout: LayoutOptions,
): Generator<void> {
  const { extent, fragment } = root;
  if (order.length === 1) {
    check(extent === (root.count ? SLOT_PITCH : 0), 'Invalid overview extent');
    return;
  }
  let children = 0;
  for (let i = 0; i < order.length; i++) {
    if (i && i % 2048 === 0) {
      yield;
    }
    if (order[i]!.parentId === root.id) {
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
  budget: ReadBudget,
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
    yield* checkRecord(input, peak.rank, record, budget);
  } else {
    check(peak === null && record === null, 'Unexpected promoted object');
  }
  const seen = new Uint8Array(count);
  let direct = false;
  const checksum = yield* validateGrid(root, input, heights, {
    unordered: members,
    rankAt(ordinal) {
      const rank = members[ordinal]!;
      check(rank < count && !seen[rank], 'Invalid overview rank');
      seen[rank] = 1;
      direct ||= objectAt(input, rank).containerId === root.id;
      return rank;
    },
  });
  yield* checkOverviewExtent(root, order, direct, layout);
  check(checksum === delivery.coverageChecksum, 'Invalid overview coverage checksum');
  yield* validateOverviewIndexSteps(delivery.overviewIndex, [root], 0);
}

function* matchSource(
  snapshot: SceneSnapshot,
  input: LayoutGraph,
  order: LayoutGraph['containers'],
  budget: ReadBudget,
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
    if (budget.spent()) {
      yield;
    }
    const { id, parentId } = input.containers[i]!;
    const container = snapshot.containers[i]!;
    check(container.id === id && container.parentId === parentId, 'Invalid graph owner');
    yield* checkFragment(snapshot.fragments[i]!, order[i]!, budget);
  }
  for (let i = 0; i < input.edges.length; i++) {
    if (budget.spent()) {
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
        (row.metadata === edge.metadata ||
          (yield* sameAttributes(row.metadata, edge.metadata, budget))),
      'Invalid graph edge',
    );
  }
}

function* checkGraphChunks(snapshot: SceneSnapshot, budget: ReadBudget): Generator<void> {
  for (const chunk of snapshot.chunks) {
    if (budget.spent()) {
      yield;
    }
    // The graph root covers every chunk, including those with no objects.
    // Its ground row ties each chunk to the validated grid origin and order.
    const ground = chunk.ground.fragmentIndex;
    check(chunk.attributeRevision === 0 && ground[0] === 0, 'Invalid graph chunk');
    for (const ids of [ground, chunk.nodes.entityIndex, chunk.landmarks.entityIndex]) {
      for (let row = 1; row < ids.length; row++) {
        if (budget.spent()) {
          yield;
        }
        check(ids[row - 1]! < ids[row]!, 'Invalid graph row order');
      }
    }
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

function inTile(region: SummaryRegion, u: number, v: number): boolean {
  return (
    Math.floor((u - region.fragment.u) / SUMMARY_TILE_SIZE) === region.tileU &&
    Math.floor((v - region.fragment.v) / SUMMARY_TILE_SIZE) === region.tileV
  );
}

/** A nonterminal square has two to four distinct quadrants in scan order.
 * Singleton levels are elided. Find the smallest shared square using the
 * already checked child anchors, even when the primary absorbed this split. */
function checkTileBranch(
  region: SummaryRegion,
  regions: readonly SummaryRegion[],
  kind: 'direct' | 'group',
): void {
  const { fragment, children } = region;
  check(children.length >= 2 && children.length <= 4, 'Invalid summary tile split');
  const anchors = [];
  let level = 1;
  let side = SUMMARY_TILE_SIZE * 2;
  let tileU = 0;
  let tileV = 0;
  for (const index of children) {
    const child = regions[index]!;
    const primary = child.kind === 'primary';
    check(child.kind === kind || (primary && kind === 'group'), 'Invalid summary tile type');
    const step = SUMMARY_TILE_SIZE * 2 ** child.level;
    const u = primary ? child.fragment.u - fragment.u : child.tileU * step;
    const v = primary ? child.fragment.v - fragment.v : child.tileV * step;
    check(u >= 0 && u < fragment.spanU && v >= 0 && v < fragment.spanV, 'Invalid tile anchor');
    if (!anchors.length) {
      tileU = Math.floor(u / side);
      tileV = Math.floor(v / side);
    }
    while (Math.floor(u / side) !== tileU || Math.floor(v / side) !== tileV) {
      side *= 2;
      level++;
      tileU = Math.floor(tileU / 2);
      tileV = Math.floor(tileV / 2);
    }
    anchors.push({ u, v, level: child.level });
  }
  check(
    region.kind === 'primary' ||
      (region.level === level && region.tileU === tileU && region.tileV === tileV),
    'Invalid summary tile level or coordinates',
  );
  let previous = -1;
  for (const anchor of anchors) {
    const column = Math.floor(anchor.u / (side / 2)) % 2;
    const row = Math.floor(anchor.v / (side / 2)) % 2;
    const quadrant = 2 * row + column;
    check(anchor.level < level && quadrant > previous, 'Invalid summary tile quadrant');
    previous = quadrant;
  }
}

/** Check the subdivision of one primary or technical part. Only direct
 * terminals of a subdivided row set need a tile check on each object. */
function checkPartition(
  region: SummaryRegion,
  regions: readonly SummaryRegion[],
  primaryCount: number,
): boolean {
  const { kind, level, rows, children } = region;
  const primary = kind === 'primary';
  if (kind === 'direct' && rows.length) {
    check(level === 0 && rows.length <= SUMMARY_TILE_CAPACITY, 'Invalid direct tile');
    const parent = regions[region.parent]!;
    if (parent.kind === 'primary' && regions[parent.children[0]!]!.kind !== 'direct') {
      // A small direct set beside child containers has no spatial subdivision.
      check(region.tileU === 0 && region.tileV === 0, 'Invalid unsplit direct tile');
      return false;
    }
    return true;
  }
  if (primary && !primaryCount && region.count <= SUMMARY_TILE_CAPACITY) {
    check(!children.length, 'Unexpected direct tiles');
    return false;
  }
  const mixed = primary && primaryCount > 0 && regions[children.at(-1)!]!.kind === 'direct';
  if (mixed) {
    const direct = regions[children.at(-1)!]!;
    const split = direct.count > SUMMARY_TILE_CAPACITY;
    check(split === direct.level > 0, 'Invalid mixed direct tile size');
  }
  if (
    (primary && primaryCount > 0 && primaryCount <= SUMMARY_TILE_CAPACITY) ||
    (kind === 'group' && level === 0)
  ) {
    check(
      children.length === primaryCount + Number(mixed) &&
        (primary || (primaryCount >= 2 && primaryCount <= SUMMARY_TILE_CAPACITY)),
      'Invalid summary tile occupancy',
    );
    let previousU = -Infinity;
    let previousV = -Infinity;
    for (let i = 0; i < primaryCount; i++) {
      const child = regions[children[i]!]!;
      const { u, v } = child.fragment;
      check(
        child.kind === 'primary' &&
          (primary || inTile(region, u, v)) &&
          (v > previousV || (v === previousV && u > previousU)),
        'Invalid summary tile member',
      );
      previousU = u;
      previousV = v;
    }
  } else if (mixed) {
    check(
      children.length === 2 && regions[children[0]!]!.kind === 'group',
      'Invalid mixed summary tiles',
    );
  } else {
    const branch = primary ? (primaryCount ? 'group' : 'direct') : kind;
    checkTileBranch(region, regions, branch);
  }
  return false;
}

function* validateHierarchy(
  delivery: CompleteDelivery,
  input: LayoutGraph,
  heights: Heights,
  targets: ValidatedTargetData,
  budget: ReadBudget,
  overview?: OverviewDelivery,
): Generator<void, void> {
  const { model, snapshot } = delivery;
  const { regions, regionByRank, regionByFragment } = model;
  const { fragments, origin } = snapshot;
  const n = heights.values.length;
  check(
    model.root === 0 &&
      Array.isArray(model.regions) &&
      regions.length <= 2 * (fragments.length + n) &&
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
  const primaryCounts = new Uint32Array(regions.length);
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
        children.length <= SUMMARY_TILE_CAPACITY + 1 &&
        region.rows.length <= SUMMARY_TILE_CAPACITY &&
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
      primaryCounts[i]! += ground ? 1 : primaryCounts[childIndex]!;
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
    const tiledRows = checkPartition(region, regions, primaryCounts[i]!);
    let previousU = -Infinity;
    let previousV = -Infinity;
    for (const rank of region.rows) {
      if (budget.spent()) {
        yield;
      }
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
      yield* checkRecord(input, rank, record, budget);
      const columns = chunk[table];
      const u = chunk.origin[0]! + columns.u[row]!,
        v = chunk.origin[1]! + columns.v[row]!;
      check(!tiledRows || inTile(region, u, v), 'Invalid direct tile member');
      check(v > previousV || (v === previousV && u > previousU), 'Invalid summary row order');
      previousU = u;
      previousV = v;
      const { heightEnvelope = 1, footprint } = objectAt(input, rank);
      check(
        columns.fragmentIndex[row] === fragmentIndex &&
          Number.isSafeInteger(u) &&
          Number.isSafeInteger(v) &&
          cellAt(u, origin.u) === chunk.cellU &&
          cellAt(v, origin.v) === chunk.cellV &&
          u - chunk.origin[0]! === columns.u[row] &&
          v - chunk.origin[1]! === columns.v[row] &&
          columns.baseZ[row] === 0 &&
          columns.heightEnvelope[row] === Math.fround(heightEnvelope) &&
          columns.spanU[row] === (footprint?.[0] ?? 1) &&
          columns.spanV[row] === (footprint?.[1] ?? 1) &&
          bounds.minU <= u &&
          bounds.minV <= v &&
          bounds.minZ === 0 &&
          bounds.maxU >= u + columns.spanU[row] &&
          bounds.maxV >= v + columns.spanV[row] &&
          bounds.maxHeightZ >= columns.heightEnvelope[row] &&
          // Direct tiles use packed heights. Both physical owners also
          // enclose the source envelope before Float32 rounding.
          fragment.bounds.maxHeightZ >= heightEnvelope &&
          chunk.bounds.maxHeightZ >= heightEnvelope,
        'Invalid graph placement',
      );
      for (const port of record.ports) {
        if (budget.spent()) {
          yield;
        }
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
    // A sole child accounts for all rows. Its grid was checked bottom up.
    // The root still verifies clear lanes and the accepted overview members.
    const only = primary && i !== 0 && children.length === 1 ? regions[children[0]!] : undefined;
    if (
      only?.kind === 'primary' &&
      only.cells === region.cells &&
      only.fragment.u === fragment.u &&
      only.fragment.v === fragment.v &&
      only.fragment.spanU === fragment.spanU &&
      only.fragment.spanV === fragment.spanV
    ) {
      check(
        region.occupiedArea === only.occupiedArea &&
          region.density === only.density &&
          region.heightSum === only.heightSum &&
          region.meanHeight === only.meanHeight &&
          peak?.u === only.peak?.u &&
          peak?.v === only.peak?.v,
        'Invalid shared summary grid',
      );
      continue;
    }
    yield* validateGrid(region, input, heights, {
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
  source: HeightSource = Prisms,
  overview?: OverviewDelivery,
): Generator<void, ValidatedTargetData | undefined> {
  check(delivery.phase === 'overview' || delivery.phase === 'complete', 'Invalid graph phase');
  const heights = yield* measureHeights(input, source);
  const order = yield* primaryOrder(input);
  const root = delivery.phase === 'overview' ? delivery.root : delivery.model.regions[0]!;
  const budget = new ReadBudget();
  yield* checkFragment(root.fragment, order[0]!, budget);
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
    yield* validateOverview(delivery, input, heights, order, layout, budget);
    return;
  }
  const { snapshot, model, index, overviewIndex } = delivery;
  if (overview) {
    yield* sameRoot(overview.root, root);
  }
  check(snapshot.origin.u === origin.u && snapshot.origin.v === origin.v, 'Invalid graph origin');
  yield* matchSource(snapshot, input, order, budget);
  const { structure, targets } = yield* validateSnapshotSteps(snapshot, 'targets');
  yield* checkGraphChunks(snapshot, budget);
  yield* validateSpatialIndex(index, structure);
  yield* validateHierarchy(delivery, input, heights, targets!, budget, overview);
  yield* validateOverviewIndexSteps(overviewIndex, model.regions, 0);
  return targets!;
}
