import { check } from '../guards.js';
import { REF_RECORDS, refBytes } from '../layout/pyramid-format.js';
import type { PyramidEntry, PyramidLimits, PyramidObject, PyramidPart } from '../layout/pyramid.js';

export interface Charge {
  bytes: number;
  records: number;
}

export type Admission = 'ready' | 'wait' | 'budget';

/** Common charge for one admission pass. A temporary pin (false) can end
 * when an in-flight read or a navigation command releases its reservation. */
export interface Protection {
  readonly pins: Map<number, boolean>;
  readonly fixed: Charge;
  readonly total: Charge;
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

/** Installation-local indices over the packets that are actually in memory.
 * A partId is unique here because every resident has one unbroken path to root. */
export class PyramidResidency {
  readonly parts: Map<number, PyramidPart> = new Map();
  readonly entries: Map<number, PyramidEntry> = new Map();
  readonly terminals: Map<string, number> = new Map();
  private readonly carriers = new Map<string, number>();
  private readonly ranks = new Set<number>();
  private readonly recent = new Map<number, number>();
  private readonly depths = new Map<number, number>();
  private tick = 0;
  revision = 0;
  residentBytes: number;
  residentRecords: number;
  evictions = 0;

  constructor(root: PyramidPart) {
    this.residentBytes = refBytes(root.ref.version);
    this.residentRecords = REF_RECORDS;
    this.entries.set(root.ref.partId, root);
    this.terminals.set(root.summary.id, root.firstTerminal);
    this.carriers.set(root.summary.id, root.ref.partId);
    this.insert(root);
  }

  insert(part: PyramidPart): void {
    const { byteLength, recordCount, partId } = part.ref;
    // The parent authenticated this summary. Only its peak may already
    // be known. All other IDs and source ranks must be new.
    const inherited = part.parentPartId !== null ? part.summary.peak?.id : undefined;
    for (const { ref, summary } of part.children) {
      check(!this.entries.has(ref.partId), 'Duplicate pyramid part');
      check(
        summary.kind !== 'primary' || !this.carriers.has(summary.id),
        'Duplicate pyramid primary',
      );
    }
    visitPyramidRows(part, ({ id, rank }) => {
      check(
        id === inherited || (!this.carriers.has(id) && !this.ranks.has(rank)),
        'Conflicting pyramid object',
      );
    });
    this.parts.set(partId, part);
    this.depths.set(partId, part.parentPartId === null ? 0 : this.depth(part.parentPartId) + 1);
    this.recent.set(partId, 0);
    this.revision++;
    this.residentBytes += byteLength;
    this.residentRecords += recordCount;
    for (const entry of part.children) {
      this.entries.set(entry.ref.partId, entry);
      if (entry.summary.kind === 'primary') {
        this.terminals.set(entry.summary.id, entry.firstTerminal);
        this.carriers.set(entry.summary.id, partId);
      }
    }
    visitPyramidRows(part, ({ id, rank }) => {
      this.carriers.set(id, partId);
      this.ranks.add(rank);
      if (!part.childCount) {
        this.terminals.set(id, part.firstTerminal);
      }
    });
  }

  private remove(part: PyramidPart): void {
    const { byteLength, recordCount, partId } = part.ref;
    this.parts.delete(partId);
    this.depths.delete(partId);
    this.recent.delete(partId);
    this.residentBytes -= byteLength;
    this.residentRecords -= recordCount;
    this.revision++;
    this.evictions++;
    for (const { ref, summary } of part.children) {
      this.entries.delete(ref.partId);
      if (summary.kind === 'primary') {
        this.terminals.delete(summary.id);
        this.carriers.delete(summary.id);
      }
    }
    visitPyramidRows(part, ({ id, rank }) => {
      this.terminals.delete(id);
      if (id === part.summary.peak?.id) {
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

  /** The deepest resident carrier narrows a peak to one child interval.
   * Only a primary or an exact row confirms the terminal. */
  allowsTerminal(id: string, terminal: number): boolean {
    const known = this.terminals.get(id);
    if (known !== undefined) {
      return known === terminal;
    }
    const carrier = this.carriers.get(id);
    if (carrier === undefined) {
      return true;
    }
    const part = this.parts.get(carrier)!;
    const entry = part.children.find(({ summary }) => summary.peak?.id === id)!;
    return entry.firstTerminal <= terminal && terminal < entry.endTerminal;
  }

  /** Shared by all denied candidates until admission or a callback changes
   * ownership. Only a candidate's own path needs to be priced separately. */
  protect(root: PyramidPart, used: Iterable<number>, selected: Iterable<string>): Protection {
    const fixed = { bytes: refBytes(root.ref.version), records: REF_RECORDS };
    const charge: Protection = {
      pins: new Map<number, boolean>(),
      fixed,
      total: { ...fixed },
    };
    this.retain(charge, root.ref.partId, true);
    for (const id of used) {
      this.retain(charge, id, true);
    }
    for (const id of selected) {
      this.retain(charge, this.carriers.get(id), true);
    }
    return charge;
  }

  retain(charge: Protection, id: number | undefined, fixed = false): void {
    let part = id === undefined ? undefined : this.parts.get(id);
    while (part && !charge.pins.has(part.ref.partId)) {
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
    let bytes = charge.fixed.bytes + ref.byteLength;
    let records = charge.fixed.records + ref.recordCount;
    let totalBytes = charge.total.bytes + ref.byteLength;
    let totalRecords = charge.total.records + ref.recordCount;
    let part = this.parts.get(entry.parentPartId!);
    while (part && !charge.pins.get(part.ref.partId)) {
      bytes += part.ref.byteLength;
      records += part.ref.recordCount;
      if (!charge.pins.has(part.ref.partId)) {
        totalBytes += part.ref.byteLength;
        totalRecords += part.ref.recordCount;
      }
      part = part.parentPartId === null ? undefined : this.parts.get(part.parentPartId);
    }
    if (bytes > cache.maxBytes || records > cache.maxRecords) {
      return 'budget';
    }
    if (totalBytes > cache.maxBytes || totalRecords > cache.maxRecords) {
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
      !charge.pins.has(candidate.ref.partId) &&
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
    this.parts.clear();
    this.depths.clear();
    this.entries.clear();
    this.recent.clear();
    this.terminals.clear();
    this.carriers.clear();
    this.ranks.clear();
    this.residentBytes = 0;
    this.residentRecords = 0;
  }
}
