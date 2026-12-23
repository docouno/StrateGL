import { check } from '../guards.js';
import { REF_RECORDS, refBytes } from '../layout/pyramid-format.js';
import type { PyramidEntry, PyramidLimits, PyramidObject, PyramidPart } from '../layout/pyramid.js';
import { captureMargin } from '../layout/route-index.js';
import { physicalRegion, type PhysicalRegion } from './pyramid-region.js';

/** The packet validator proves contiguous, sorted terminal intervals. */
export function childAt(part: PyramidPart, terminal: number): PyramidEntry {
  const { children } = part;
  let lower = 0;
  let upper = children.length;
  while (lower < upper) {
    const mid = Math.floor((lower + upper) / 2);
    if (terminal < children[mid]!.endTerminal) {
      upper = mid;
    } else {
      lower = mid + 1;
    }
  }
  return children[lower]!;
}

export interface Charge {
  bytes: number;
  records: number;
}

export type Admission = 'ready' | 'wait' | 'budget';

interface PathCost {
  readonly fixedBytes: number;
  readonly fixedRecords: number;
  readonly totalBytes: number;
  readonly totalRecords: number;
}

const EMPTY_PATH: PathCost = { fixedBytes: 0, fixedRecords: 0, totalBytes: 0, totalRecords: 0 };

/** Common charge for one admission pass. A temporary pin (false) can end
 * when an in-flight read or a navigation command releases its reservation. */
export interface Protection {
  readonly selected: ReadonlyMap<number, boolean> | undefined;
  readonly pins: Map<number, boolean>;
  readonly paths: Map<number, PathCost>;
  readonly fixed: Charge;
  readonly total: Charge;
}

function protection(root: PyramidPart, selection?: Protection): Protection {
  const fixed = selection
    ? { ...selection.fixed }
    : { bytes: refBytes(root.ref.version), records: REF_RECORDS };
  return {
    selected: selection?.pins,
    pins: new Map(),
    paths: new Map(),
    fixed,
    total: { ...fixed },
  };
}

function pin(charge: Protection, id: number): boolean | undefined {
  return charge.pins.get(id) ?? charge.selected?.get(id);
}

/** Rows supplied by this packet, excluding its own repeated summary. */
export function visitPyramidRows(part: PyramidPart, visit: (row: PyramidObject) => void): void {
  for (const { summary } of part.children) {
    if (summary.peak) {
      visit(summary.peak);
    }
  }
  for (const row of part.objects) {
    visit(row);
  }
}

// A direct peak belongs to an already known primary. An owner deeper
// than the child itself is only known to lie somewhere below that child.
function hiddenOwner({ summary }: PyramidEntry): string | undefined {
  const owner = summary.peak?.containerId;
  return owner === summary.id ? undefined : owner;
}

/** Installation-local indices over the packets that are actually in memory.
 * A partId is unique here because every resident has one unbroken path to root. */
export class PyramidResidency {
  readonly parts: Map<number, PyramidPart> = new Map();
  readonly entries: Map<number, PyramidEntry> = new Map();
  readonly regions: Map<number, PhysicalRegion> = new Map();
  readonly revisions: Map<number, number> = new Map();
  readonly objects: Map<string, PyramidObject> = new Map();
  private readonly peaks = new Map<string, PyramidEntry>();
  readonly terminals: Map<string, number> = new Map();
  // Only a resident representation has a packet ID. Hidden peak owners
  // have an interval for validation, but cannot pin anything.
  private readonly carriers = new Map<string, number | PyramidEntry>();
  private readonly ranks = new Set<number>();
  private readonly recent = new Map<number, number>();
  private readonly depths = new Map<number, number>();
  private selection: { ids: ReadonlySet<string>; charge?: Protection } | undefined;
  private tick = 0;
  revision = 0;
  residentBytes: number;
  residentRecords: number;
  evictions = 0;

  constructor(root: PyramidPart) {
    this.residentBytes = refBytes(root.ref.version);
    this.residentRecords = REF_RECORDS;
    this.entries.set(root.ref.partId, root);
    this.regions.set(root.ref.partId, physicalRegion(root));
    this.terminals.set(root.summary.id, root.firstTerminal);
    this.carriers.set(root.summary.id, root.ref.partId);
    this.insert(root);
  }

  insert(part: PyramidPart): void {
    const { byteLength, recordCount, partId } = part.ref;
    // The parent already authenticated the peak and named its owner.
    const inherited = part.parentPartId !== null ? part.summary.peak : null;
    for (const entry of part.children) {
      const { ref, summary } = entry;
      const owner = hiddenOwner(entry);
      check(!this.entries.has(ref.partId), 'Duplicate pyramid part');
      check(
        summary.kind !== 'primary' ||
          summary.id === inherited?.containerId ||
          !this.carriers.has(summary.id),
        'Duplicate pyramid primary',
      );
      check(
        owner === undefined || owner === inherited?.containerId || !this.carriers.has(owner),
        'Conflicting pyramid peak owner',
      );
    }
    visitPyramidRows(part, ({ id, rank }) => {
      check(
        id === inherited?.id || (!this.carriers.has(id) && !this.ranks.has(rank)),
        'Conflicting pyramid object',
      );
    });
    if (part.summary.kind === 'primary' && !part.summary.leaf && part.childCount > 1) {
      // A technical group bounds all its children. The direct block
      // occupies its full leaf, including its own routing inset.
      captureMargin(
        this.regions.get(partId)!,
        part.children,
        ({ summary: { leaf, bounds } }) => {
          if (leaf) {
            return leaf;
          }
          const { minU: u, minV: v, maxU, maxV } = bounds;
          return { u, v, spanU: maxU - u, spanV: maxV - v };
        },
        part.children.length === 2 && part.children.every((c) => c.summary.kind !== 'group'),
      );
    }
    this.parts.set(partId, part);
    this.depths.set(partId, part.parentPartId === null ? 0 : this.depth(part.parentPartId) + 1);
    this.recent.set(partId, 0);
    this.revisions.set(partId, ++this.revision);
    this.residentBytes += byteLength;
    this.residentRecords += recordCount;
    // Of the IDs already available for selection, only an inherited peak
    // can move to a deeper carrier. Its pinned ancestors cannot be evicted.
    if (inherited && this.selection?.charge && this.selection.ids.has(inherited.id)) {
      this.retain(this.selection.charge, partId, true);
    }
    for (const entry of part.children) {
      this.entries.set(entry.ref.partId, entry);
      this.regions.set(entry.ref.partId, physicalRegion(entry, this.regions.get(partId)));
      if (entry.summary.peak) {
        this.peaks.set(entry.summary.peak.id, entry);
      }
      if (entry.summary.kind === 'primary') {
        this.terminals.set(entry.summary.id, entry.firstTerminal);
        this.carriers.set(entry.summary.id, partId);
      }
      const owner = hiddenOwner(entry);
      if (owner !== undefined) {
        this.carriers.set(owner, entry);
      }
    }
    visitPyramidRows(part, (row) => {
      const { id, rank } = row;
      this.carriers.set(id, partId);
      this.ranks.add(rank);
      if (!part.childCount) {
        this.terminals.set(id, part.firstTerminal);
        this.objects.set(id, row);
      }
    });
  }

  private remove(part: PyramidPart): void {
    const { byteLength, recordCount, partId } = part.ref;
    if (part.summary.kind === 'primary') {
      const region = this.regions.get(partId)!;
      delete region.envelope;
      delete region.pair;
    }
    this.parts.delete(partId);
    this.revisions.delete(partId);
    this.depths.delete(partId);
    this.recent.delete(partId);
    this.residentBytes -= byteLength;
    this.residentRecords -= recordCount;
    this.revision++;
    this.evictions++;
    for (const entry of part.children) {
      const { ref, summary } = entry;
      this.entries.delete(ref.partId);
      this.regions.delete(ref.partId);
      if (summary.peak) {
        this.peaks.delete(summary.peak.id);
      }
      if (summary.kind === 'primary') {
        this.terminals.delete(summary.id);
        this.carriers.delete(summary.id);
      }
      const owner = hiddenOwner(entry);
      if (owner !== undefined) {
        this.carriers.delete(owner);
      }
    }
    const owner = hiddenOwner(part);
    if (owner !== undefined) {
      this.carriers.set(owner, this.entries.get(partId)!);
    }
    visitPyramidRows(part, ({ id, rank }) => {
      this.terminals.delete(id);
      this.objects.delete(id);
      if (id === part.summary.peak?.id) {
        this.peaks.set(id, this.entries.get(partId)!);
        this.carriers.set(id, part.parentPartId!);
      } else {
        this.ranks.delete(rank);
        this.carriers.delete(id);
      }
    });
  }

  touch(used: Iterable<number>): void {
    const stamp = ++this.tick;
    for (const id of used) {
      let current = this.parts.get(id);
      while (current && this.recent.get(current.ref.partId) !== stamp) {
        this.recent.set(current.ref.partId, stamp);
        current = current.parentPartId === null ? undefined : this.parts.get(current.parentPartId);
      }
    }
  }

  depth(id: number): number {
    return this.depths.get(id)!;
  }

  /** A primary or exact row confirms the address. A peak can only rule
   * out an interval, both for the object and for its hidden owner. */
  allowsTerminal(id: string, terminal: number, entry: PyramidEntry): boolean {
    const known = this.terminals.get(id);
    if (known !== undefined) {
      return known === terminal;
    }
    const carrier = this.carriers.get(id);
    if (carrier === undefined) {
      // The parent already names every ID in an empty or singleton terminal.
      return entry.childCount > 0 || entry.summary.count > 1;
    }
    const interval = typeof carrier === 'number' ? this.peaks.get(id)! : carrier;
    return interval.firstTerminal <= terminal && terminal < interval.endTerminal;
  }

  // The controller updates its set in place and publishes every change.
  select(ids: ReadonlySet<string>): void {
    this.selection = ids.size ? { ids } : undefined;
  }

  /** Shared by all denied candidates until admission or a callback changes
   * ownership. Only a candidate's own path needs to be priced separately. */
  protect(root: PyramidPart, used: Iterable<number>): Protection {
    // Price selection paths only when admission needs them. A pan or an
    // unrelated arrival changes the other pins, not this part of the cost.
    const selection = this.selection;
    if (selection && !selection.charge) {
      selection.charge = protection(root);
      for (const id of selection.ids) {
        const carrier = this.carriers.get(id);
        if (typeof carrier === 'number') {
          this.retain(selection.charge, carrier, true);
        }
      }
    }
    const charge = protection(root, selection?.charge);
    this.retain(charge, root.ref.partId, true);
    for (const id of used) {
      this.retain(charge, id, true);
    }
    return charge;
  }

  retain(charge: Protection, id: number, fixed = false): void {
    if (charge.paths.size) {
      charge.paths.clear();
    }
    let part = this.parts.get(id);
    while (part && pin(charge, part.ref.partId) === undefined) {
      charge.pins.set(part.ref.partId, fixed);
      charge.total.bytes += part.ref.byteLength;
      charge.total.records += part.ref.recordCount;
      if (fixed) {
        charge.fixed.bytes += part.ref.byteLength;
        charge.fixed.records += part.ref.recordCount;
      }
      part = part.parentPartId === null ? undefined : this.parts.get(part.parentPartId);
    }
  }

  /** A permanent refusal and a wait for a competing reservation have
   * different consequences for an interrupted visibility probe. */
  admission(entry: PyramidEntry, cache: PyramidLimits, charge: Protection): Admission {
    const { ref } = entry;
    // Cache only the extra path cost. Siblings can try different reservations
    // and limits against the same pins without repricing their shared ancestors.
    let id = entry.parentPartId!;
    let path = charge.paths.get(id);
    let branch: PyramidPart[] | undefined;
    while (!path && !pin(charge, id)) {
      const part = this.parts.get(id)!;
      (branch ??= []).push(part);
      id = part.parentPartId!;
      path = charge.paths.get(id);
    }
    path ??= EMPTY_PATH;
    while (branch?.length) {
      const { ref: parent } = branch.pop()!;
      // Temporary pins already cover this part and all its ancestors in total.
      const held = pin(charge, parent.partId) !== undefined;
      path = {
        fixedBytes: path.fixedBytes + parent.byteLength,
        fixedRecords: path.fixedRecords + parent.recordCount,
        totalBytes: held ? 0 : path.totalBytes + parent.byteLength,
        totalRecords: held ? 0 : path.totalRecords + parent.recordCount,
      };
      charge.paths.set(parent.partId, path);
    }
    if (
      charge.fixed.bytes + path.fixedBytes + ref.byteLength > cache.maxBytes ||
      charge.fixed.records + path.fixedRecords + ref.recordCount > cache.maxRecords
    ) {
      return 'budget';
    }
    if (
      charge.total.bytes + path.totalBytes + ref.byteLength > cache.maxBytes ||
      charge.total.records + path.totalRecords + ref.recordCount > cache.maxRecords
    ) {
      return 'wait';
    }

    return 'ready';
  }

  makeRoom(
    entry: PyramidEntry,
    cache: PyramidLimits,
    reservedBytes: number,
    reservedRecords: number,
    charge: Protection,
    evict: (part: PyramidPart) => void,
  ): Admission {
    const result = this.admission(entry, cache, charge);
    if (result !== 'ready') {
      return result;
    }
    const maxBytes = cache.maxBytes - reservedBytes - entry.ref.byteLength;
    const maxRecords = cache.maxRecords - reservedRecords - entry.ref.recordCount;
    // Build the LRU heap once. Removing a leaf can only expose its parent,
    // whose bounded child list is cheap to check again.
    const available = (candidate: PyramidPart) =>
      candidate.ref.partId !== entry.parentPartId &&
      pin(charge, candidate.ref.partId) === undefined &&
      !candidate.children.some((child) => this.parts.has(child.ref.partId));
    const older = (a: number, b: number) =>
      (this.recent.get(a)! - this.recent.get(b)! || a - b) < 0;
    const heap: number[] = [];
    for (const [id, candidate] of this.parts) {
      if (available(candidate)) {
        heap.push(id);
      }
    }

    function siftDown(at: number, id: number): void {
      while (at * 2 + 1 < heap.length) {
        let child = at * 2 + 1;
        if (child + 1 < heap.length && older(heap[child + 1]!, heap[child]!)) {
          child++;
        }
        if (!older(heap[child]!, id)) {
          break;
        }
        heap[at] = heap[child]!;
        at = child;
      }
      heap[at] = id;
    }

    for (let at = (heap.length >>> 1) - 1; at >= 0; at--) {
      siftDown(at, heap[at]!);
    }
    while (this.residentBytes > maxBytes || this.residentRecords > maxRecords) {
      const victim = this.parts.get(heap[0]!)!;
      this.remove(victim);
      const parent = this.parts.get(victim.parentPartId!)!;
      const next = available(parent) ? parent.ref.partId : heap.pop()!;
      if (heap.length) {
        siftDown(0, next);
      }
      evict(victim);
    }
    return 'ready';
  }

  clear(): void {
    this.selection = undefined;
    this.parts.clear();
    this.depths.clear();
    this.entries.clear();
    this.regions.clear();
    this.revisions.clear();
    this.objects.clear();
    this.peaks.clear();
    this.recent.clear();
    this.terminals.clear();
    this.carriers.clear();
    this.ranks.clear();
    this.residentBytes = 0;
    this.residentRecords = 0;
  }
}
