import {
  LABEL_ATLAS_SIZE as SIZE,
  LABEL_CELL as CELL,
  type LabelPage,
} from '../render/label-batch.js';

const SIDE = SIZE / CELL;
type Key = number | string;

export interface Stamp {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly advance: number;
}

export interface Entry {
  readonly key: Key;
  readonly variant: number;
  readonly slot: number;
  readonly cells: number;
  stamp: Stamp;
  revision: number;
  version: number;
  pinned: boolean;
  used: number;
}

/** One fixed page. Only the start of each allocation holds an entry. */
export class Atlas implements LabelPage {
  readonly pixels: Uint8Array<ArrayBuffer>;
  readonly tiles: Entry[] = [];
  private readonly slots: (Entry | undefined)[];
  private readonly index: Map<Key, Entry>[] = [];
  private serial = 0;
  private clock = 0;

  constructor(
    private readonly channels: 1 | 4,
    capacity: number = SIDE * SIDE,
  ) {
    this.pixels = new Uint8Array(SIZE * SIZE * channels);
    this.slots = new Array<Entry | undefined>(capacity);
  }

  get(key: Key, variant: number): Entry | undefined {
    return this.index[variant]?.get(key);
  }

  pin(entry: Entry): void {
    if (!entry.pinned) {
      this.tiles.push(entry);
      entry.pinned = true;
    }
  }

  release(start = 0): void {
    while (this.tiles.length > start) {
      this.tiles.pop()!.pinned = false;
    }
  }

  touch(entry: Entry): void {
    this.pin(entry);
    entry.used = ++this.clock;
  }

  retain(labels: readonly { readonly text: string }[] | undefined): void {
    // Bound the temporary index by the atlas, even for a million owners.
    const revoked = new Set<Key>();
    for (const entry of this.slots) {
      if (entry) {
        revoked.add(entry.key);
      }
    }
    if (labels) {
      for (const label of labels) {
        if (!revoked.size) {
          return;
        }
        revoked.delete(label.text);
      }
    }
    for (const entry of this.slots) {
      if (entry && revoked.has(entry.key)) {
        this.remove(entry);
      }
    }
  }

  private remove(entry: Entry): void {
    this.index[entry.variant]!.delete(entry.key);
    this.slots[entry.slot] = undefined;
  }

  get availableGlyphs(): number {
    return this.slots.length - this.tiles.length;
  }

  // Only pinned entries can prevent admission. Defer the exact LRU search
  // and all eviction until the whole strip has been rasterized successfully.
  fitsRun(stamp: Stamp): boolean {
    return this.find(Math.ceil((stamp.width + 2) / CELL), Infinity, undefined) >= 0;
  }

  // Simulate least-recently-used eviction without touching the live page.
  // Stop as soon as the first leftmost contiguous span becomes available.
  private find(cells: number, before: number, replaced: Entry | undefined): number {
    let free = 0;
    for (let i = 0; i < this.slots.length; i++) {
      if (i % SIDE === 0) {
        free = 0;
      }
      const entry = this.slots[i];
      if (entry && entry !== replaced && (entry.pinned || entry.used > before)) {
        i += entry.cells - 1;
        free = 0;
      } else if (++free === cells) {
        return i - cells + 1;
      }
    }
    return -1;
  }

  private allocate(
    key: Key,
    variant: number,
    stamp: Stamp,
    cells: number,
    old: Entry | undefined,
  ): Entry | undefined {
    if (old?.pinned) {
      return;
    }
    let before = 0;
    let slot = this.find(cells, before, old);
    while (slot < 0) {
      let oldest = Infinity;
      for (const entry of this.slots) {
        if (entry && !entry.pinned && entry !== old && entry.used > before) {
          oldest = Math.min(oldest, entry.used);
        }
      }
      if (oldest === Infinity) {
        return;
      }
      before = oldest;
      slot = this.find(cells, before, old);
    }
    if (old) {
      this.remove(old);
    }
    if (before) {
      for (const entry of this.slots) {
        if (entry && !entry.pinned && entry.used <= before) {
          this.remove(entry);
        }
      }
    }
    const entry: Entry = {
      key,
      variant,
      stamp,
      cells,
      slot,
      version: 0,
      revision: -1,
      pinned: false,
      used: 0,
    };
    this.slots[slot] = entry;
    (this.index[variant] ??= new Map()).set(key, entry);
    return entry;
  }

  write(
    key: Key,
    variant: number,
    stamp: Stamp,
    revision: number,
    data: Uint8Array | Uint8ClampedArray,
    offset = 0,
  ): Entry | undefined {
    const cells = Math.ceil((stamp.width + 2) / CELL);
    const old = this.get(key, variant);
    const entry = old?.cells === cells ? old : this.allocate(key, variant, stamp, cells, old);
    if (!entry) {
      return;
    }
    const stride = SIZE * this.channels;
    const width = cells * CELL * this.channels;
    let target =
      ((entry.slot % SIDE) + Math.floor(entry.slot / SIDE) * SIZE) * CELL * this.channels;
    let changed = !entry.version;
    for (let y = 0; y < CELL; y++, target += stride) {
      for (let x = 0; x < width; x++) {
        const value = data[offset++]!;
        if (this.pixels[target + x] !== value) {
          this.pixels[target + x] = value;
          changed = true;
        }
      }
    }
    if (changed) {
      entry.version = ++this.serial;
    }
    entry.stamp = stamp;
    entry.revision = revision;
    this.touch(entry);
    return entry;
  }
}
