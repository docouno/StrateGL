import { check } from '../guards.js';
import { REF_RECORDS, refBytes } from '../layout/pyramid-format.js';
import type {
  PyramidEntry,
  PyramidLimits,
  PyramidObject,
  PyramidPart,
  PyramidRef,
} from '../layout/pyramid.js';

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

  /** Only compute transitive pins under pressure. Intermediate parents cannot
   * be removed before all their children. Never evict on an impossible request. */
  makeRoom(
    ref: PyramidRef,
    cache: PyramidLimits,
    reservedBytes: number,
    reservedRecords: number,
    protectedIds: Iterable<number>,
    selection: Iterable<string>,
    evict: (part: PyramidPart) => void,
  ): boolean {
    const maxBytes = cache.maxBytes - reservedBytes - ref.byteLength;
    const maxRecords = cache.maxRecords - reservedRecords - ref.recordCount;
    if (this.residentBytes <= maxBytes && this.residentRecords <= maxRecords) {
      return true;
    }

    const keep = new Set<number>();
    let bytes = refBytes(ref.version);
    let records = REF_RECORDS;
    const retain = (id: number | undefined) => {
      let current = id === undefined ? undefined : this.parts.get(id);
      while (current && !keep.has(current.ref.partId)) {
        keep.add(current.ref.partId);
        bytes += current.ref.byteLength;
        records += current.ref.recordCount;
        current = current.parentPartId === null ? undefined : this.parts.get(current.parentPartId);
      }
    };
    for (const id of protectedIds) {
      retain(id);
    }
    for (const id of selection) {
      retain(this.carriers.get(id));
    }
    if (bytes > maxBytes || records > maxRecords) {
      return false;
    }

    while (this.residentBytes > maxBytes || this.residentRecords > maxRecords) {
      let victim: PyramidPart | undefined;
      let oldest = Infinity;
      for (const [id, part] of this.parts) {
        const used = this.recent.get(id)!;
        if (
          used > oldest ||
          (used === oldest && id > victim!.ref.partId) ||
          keep.has(id) ||
          part.children.some((child) => this.parts.has(child.ref.partId))
        ) {
          continue;
        }
        victim = part;
        oldest = used;
      }
      this.remove(victim!);
      evict(victim!);
    }
    return true;
  }

  clear(): void {
    this.parts.clear();
    this.entries.clear();
    this.recent.clear();
    this.terminals.clear();
    this.carriers.clear();
    this.ranks.clear();
    this.residentBytes = 0;
    this.residentRecords = 0;
  }
}
