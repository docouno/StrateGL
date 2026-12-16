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
  return (
    !!grid &&
    grid.u > leaf.u &&
    grid.v > leaf.v &&
    grid.u - leaf.u + grid.columns * SLOT_PITCH <= leaf.spanU &&
    grid.v - leaf.v + grid.rows * SLOT_PITCH <= leaf.spanV &&
    routingSlot(grid, row) >= 0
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
  kind: AnchorKind;
  partId: number;
  carrierPartId: number;
  carrierRevision: number;
  entityId: string;
  portId: string | undefined;
}

function emptyKey(): AnchorKey {
  return {
    kind: 'portal',
    partId: 0,
    carrierPartId: 0,
    carrierRevision: 0,
    entityId: '',
    portId: undefined,
  };
}

export function sameAnchor(a: AnchorKey, b: AnchorKey): boolean {
  return (
    a.kind === b.kind &&
    a.partId === b.partId &&
    a.carrierPartId === b.carrierPartId &&
    a.carrierRevision === b.carrierRevision &&
    a.entityId === b.entityId &&
    a.portId === b.portId
  );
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
): boolean {
  let region: PhysicalRegion | undefined = store.regions.get(entry.ref.partId);
  const rank = snapshot.ranks.get(end.entityId);
  const owner = rank === undefined ? -1 : view.ownerAt(rank);
  const level = view.level[owner];
  if (
    (level === COARSE || level === FULL) &&
    store.objects.has(end.entityId) &&
    view.targets.visible(end.entityId)
  ) {
    key.kind = 'exact-object';
    key.partId = key.carrierPartId = entry.ref.partId;
  } else {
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
        key.kind = exact ? 'exact-container' : 'portal';
        key.partId = ref.partId;
        key.carrierPartId = parentPartId ?? ref.partId;
        break;
      }
      region = region.parent;
    }
    if (!region || region.depth < common.depth) {
      return false;
    }
  }
  key.carrierRevision = store.revisions.get(key.carrierPartId)!;
  key.entityId = key.kind === 'portal' ? '' : end.entityId;
  key.portId = key.kind === 'portal' ? undefined : end.portId;
  return true;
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
  readonly source: AnchorKey = emptyKey();
  readonly target: AnchorKey = emptyKey();
  private blocked = new WeakSet<PyramidEdge>();
  private current: PyramidEdge | null = null;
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
    this.check();
  }

  check(): void {
    const { current, store, root } = this;
    if (!current || this.blocked.has(current)) {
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
  }

  resolve(
    snapshot: PyramidView,
    view: RegionView,
    camera: CameraView,
  ): 'shown' | 'portal' | 'hidden' | 'blocked' {
    this.check();
    const { current, source, target, store } = this;
    if (!current || this.blocked.has(current)) {
      return 'blocked';
    }
    const common = store.regions.get(this.commonPart)!;
    if (
      view.targets.unsupported ||
      !anchor(
        source,
        store,
        current.source,
        store.entries.get(this.sourcePart)!,
        common,
        snapshot,
        view,
        camera,
      ) ||
      !anchor(
        target,
        store,
        current.target,
        store.entries.get(this.targetPart)!,
        common,
        snapshot,
        view,
        camera,
      )
    ) {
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
    );
    return points && { edgeId: current!.id, points };
  }

  revoke(): void {
    this.current = null;
    this.blocked = new WeakSet();
  }
}
