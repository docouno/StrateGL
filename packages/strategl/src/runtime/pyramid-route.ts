import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../layout/detail.js';
import { traceAnchors } from '../layout/edge-router.js';
import type { Box } from '../layout/graph.js';
import type { EdgeRoute, LayoutLeaf } from '../layout/model.js';
import { pyramidPorts } from '../layout/pyramid-validation.js';
import type { PyramidEdge, PyramidEdgeEnd, PyramidEntry } from '../layout/pyramid.js';
import { routingSlot, type Endpoint } from '../layout/route-index.js';
import { SLOT_PITCH } from '../layout/summary-partition.js';
import type { CameraView } from '../viewport/camera.js';
import { inset, type PhysicalRegion } from './pyramid-region.js';
import { childAt, type PyramidResidency } from './pyramid-residency.js';
import type { PyramidView } from './pyramid-view.js';
import type { RegionView } from './region-view.js';
import { visibleGround } from './visibility.js';

function validSite(row: Box, leaf: LayoutLeaf | null): boolean {
  if (!leaf || leaf.spanU < 3 || leaf.spanV < 3 || !inset(row, leaf)) {
    return false;
  }
  const { grid } = leaf;
  if (row.spanU !== 1 || row.spanV !== 1) {
    return !grid || row.v + row.spanV < grid.v;
  }
  if (!grid) {
    return false;
  }
  // A partial publication only attests the dense prefix produced by layoutGraph.
  const slot = routingSlot(grid, row.u, row.v);
  return (
    grid.u > leaf.u &&
    grid.v > leaf.v &&
    grid.u - leaf.u + grid.columns * SLOT_PITCH <= leaf.spanU &&
    grid.v - leaf.v + grid.rows * SLOT_PITCH <= leaf.spanV &&
    slot >= 0 &&
    slot < grid.occupied
  );
}

function covers(entry: PyramidEntry, terminal: number): boolean {
  return entry.firstTerminal <= terminal && terminal < entry.endTerminal;
}

/** Find the deepest authenticated entry. Stop at a primary before following
 * the interval shared with its first descendant. No reads or LRU touches. */
function inspect(
  store: PyramidResidency,
  root: PyramidEntry,
  end: PyramidEdgeEnd,
  other: PyramidEdgeEnd,
): PyramidEntry | undefined {
  const { terminal, entityId, portId } = end;
  let entry = root;
  for (;;) {
    const { summary, ref } = entry;
    if (!covers(entry, terminal) || !store.allowsTerminal(entityId, terminal, entry)) {
      return;
    }
    const region = store.regions.get(ref.partId)!;
    if (!region.connected) {
      return;
    }
    if (summary.kind === 'primary' && summary.id === entityId) {
      return terminal === entry.firstTerminal &&
        !covers(entry, other.terminal) &&
        (portId === undefined || pyramidPorts(summary.fragment.ports)?.has(portId))
        ? entry
        : undefined;
    }
    if (
      portId !== undefined &&
      summary.peak?.id === entityId &&
      !pyramidPorts(summary.peak.ports)?.has(portId)
    ) {
      return;
    }
    const part = store.parts.get(ref.partId);
    if (!part) {
      return entry;
    }
    if (!part.childCount) {
      const row = store.objects.get(entityId);
      return row &&
        validSite(row, region.entry.summary.leaf) &&
        (portId === undefined || pyramidPorts(row.ports)?.has(portId))
        ? entry
        : undefined;
    }
    entry = childAt(part, terminal);
  }
}

// Only the two rectangles entering the LCA must be compared. A host that
// publishes a grid is responsible for separations from unrelated branches.
function separated(a: Box, b: Box): boolean {
  return a.v === b.v
    ? a.u + a.spanU < b.u || b.u + b.spanU < a.u
    : a.v + a.spanV < b.v || b.v + b.spanV < a.v;
}

function commonRegion(
  store: PyramidResidency,
  edge: PyramidEdge,
  source: PyramidEntry,
  target: PyramidEntry,
): PhysicalRegion | undefined {
  let a = store.regions.get(source.ref.partId)!;
  let b = store.regions.get(target.ref.partId)!;
  let left: Box | undefined = store.objects.get(edge.source.entityId);
  let right: Box | undefined = store.objects.get(edge.target.entityId);
  while (a !== b) {
    if (a.depth >= b.depth) {
      left = a.box;
      a = a.parent!;
    } else {
      right = b.box;
      b = b.parent!;
    }
  }
  return left && right && left !== right && !separated(left, right) ? undefined : a;
}

type AnchorKind = 'portal' | 'exact-object' | 'exact-container';

// The cache can outlive a view or packet. Never store either one here.
export interface AnchorKey {
  readonly kind: AnchorKind;
  readonly partId: number;
  readonly carrierPartId: number;
  readonly carrierRevision: number;
  readonly entityId: string;
  readonly portId: string | undefined;
}

export interface RouteAnchors {
  readonly source: AnchorKey;
  readonly target: AnchorKey;
}

export function usesPart({ source, target }: RouteAnchors, id: number): boolean {
  return (
    source.partId === id ||
    source.carrierPartId === id ||
    target.partId === id ||
    target.carrierPartId === id
  );
}

const EMPTY_KEY: AnchorKey = {
  kind: 'portal',
  partId: 0,
  carrierPartId: 0,
  carrierRevision: 0,
  entityId: '',
  portId: undefined,
};

// Identity changes only when a physical endpoint changes. This also keeps
// a rejected line's price valid without retaining its path or any packets.
function resolveKey(
  previous: AnchorKey,
  store: PyramidResidency,
  end: PyramidEdgeEnd,
  kind: AnchorKind,
  partId: number,
  carrierPartId: number,
): AnchorKey {
  const carrierRevision = store.revisions.get(carrierPartId)!;
  const entityId = kind === 'portal' ? '' : end.entityId;
  const portId = kind === 'portal' ? undefined : end.portId;
  return previous.kind === kind &&
    previous.partId === partId &&
    previous.carrierPartId === carrierPartId &&
    previous.carrierRevision === carrierRevision &&
    previous.entityId === entityId &&
    previous.portId === portId
    ? previous
    : { kind, partId, carrierPartId, carrierRevision, entityId, portId };
}

function anchor(
  key: AnchorKey,
  store: PyramidResidency,
  end: PyramidEdgeEnd,
  entry: PyramidEntry,
  common: PhysicalRegion,
  snapshot: PyramidView,
  view: RegionView,
  camera: CameraView,
): AnchorKey {
  const rank = snapshot.ranks.get(end.entityId);
  const owner = rank === undefined ? -1 : view.ownerAt(rank);
  const level = view.level[owner];
  if (
    (level === COARSE || level === FULL) &&
    store.objects.has(end.entityId) &&
    view.targets.visible(end.entityId)
  ) {
    return resolveKey(key, store, end, 'exact-object', entry.ref.partId, entry.ref.partId);
  }
  let region: PhysicalRegion | undefined = store.regions.get(entry.ref.partId);
  while (region && region.depth >= common.depth) {
    const index = snapshot.regionByPart.get(region.entry.ref.partId);
    if (
      index !== undefined &&
      view.level[index] !== HIDDEN &&
      visibleGround(camera, region.bounds, 0)
    ) {
      const { summary, childCount, ref, parentPartId } = region.entry;
      const active = view.level[index];
      const exact =
        summary.kind === 'primary' &&
        summary.id === end.entityId &&
        (active === OPEN ||
          active === COARSE ||
          active === FULL ||
          (active === SUMMARY && childCount === 0 && summary.count === 0));
      return resolveKey(
        key,
        store,
        end,
        exact ? 'exact-container' : 'portal',
        ref.partId,
        parentPartId ?? ref.partId,
      );
    }
    region = region.parent;
  }
  return EMPTY_KEY;
}

function endpoint(store: PyramidResidency, key: AnchorKey): Endpoint | PhysicalRegion {
  const region = store.regions.get(key.partId)!;
  if (key.kind === 'portal') {
    return region;
  }
  const container = key.kind === 'exact-container';
  const site = container ? region.entry.summary.fragment : store.objects.get(key.entityId)!;
  const { u, v, spanU, spanV } = site;
  return { u, v, spanU, spanV, container, region, ports: pyramidPorts(site.ports) };
}

/** The ID stays selected through collapse and eviction. Only evidence
 * against this particular accepted row survives eviction of that evidence. */
export class PyramidTrace {
  source: AnchorKey = EMPTY_KEY;
  target: AnchorKey = EMPTY_KEY;
  cost: number | 'blocked' | undefined;
  private blocked = new WeakSet<PyramidEdge>();
  private current: PyramidEdge | null = null;
  private checkedRevision = -1;
  private sourcePart = 0;
  private targetPart = 0;
  private commonPart = 0;

  constructor(
    private readonly store: PyramidResidency,
    private readonly root: PyramidEntry,
  ) {}

  get edge(): PyramidEdge | null {
    return this.current;
  }

  select(edge: PyramidEdge | null): void {
    this.current = edge;
    this.checkedRevision = -1;
    if (edge) {
      this.check();
    } else {
      this.resetAnchors();
    }
  }

  resetAnchors(): void {
    this.source = this.target = EMPTY_KEY;
    this.cost = undefined;
  }

  check(): void {
    const { current, store, root } = this;
    // Both endpoints and the packets are immutable. Camera changes only
    // require resolving the visible anchors on the already checked paths.
    if (!current || this.checkedRevision === store.revision || this.blocked.has(current)) {
      return;
    }
    const a = inspect(store, root, current.source, current.target);
    const b = inspect(store, root, current.target, current.source);
    const common = a && b && commonRegion(store, current, a, b);
    if (!common || !a || !b) {
      this.blocked.add(current);
      return;
    }
    this.sourcePart = a.ref.partId;
    this.targetPart = b.ref.partId;
    this.commonPart = common.entry.ref.partId;
    this.checkedRevision = store.revision;
  }

  resolve(
    snapshot: PyramidView,
    view: RegionView,
    camera: CameraView,
  ): 'shown' | 'portal' | 'hidden' | 'blocked' {
    this.check();
    const { current, store } = this;
    if (!current || this.blocked.has(current)) {
      this.resetAnchors();
      return 'blocked';
    }
    if (view.targets.unsupported) {
      this.resetAnchors();
      return 'hidden';
    }
    const common = store.regions.get(this.commonPart)!;
    const source = anchor(
      this.source,
      store,
      current.source,
      store.entries.get(this.sourcePart)!,
      common,
      snapshot,
      view,
      camera,
    );
    const target =
      source === EMPTY_KEY
        ? EMPTY_KEY
        : anchor(
            this.target,
            store,
            current.target,
            store.entries.get(this.targetPart)!,
            common,
            snapshot,
            view,
            camera,
          );
    if (source !== this.source || target !== this.target) {
      this.source = source;
      this.target = target;
      this.cost = undefined;
    }
    if (source === EMPTY_KEY || target === EMPTY_KEY) {
      return 'hidden';
    }
    if (source.kind === 'portal' || target.kind === 'portal') {
      return source.kind === target.kind && source.partId === target.partId ? 'hidden' : 'portal';
    }
    return 'shown';
  }

  route(): EdgeRoute | undefined {
    const { current, store, root, source, target } = this;
    const points = traceAnchors(
      root.summary.fragment,
      endpoint(store, source),
      source.portId,
      endpoint(store, target),
      target.portId,
      source.entityId,
      target.entityId,
    );
    return points && { edgeId: current!.id, points };
  }

  revoke(): void {
    this.select(null);
    this.blocked = new WeakSet();
  }
}
