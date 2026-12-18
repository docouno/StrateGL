import { LABEL_ATLAS_SIZE as SIZE, LABEL_CELL as CELL } from '../render/label-batch.js';
import { Atlas, type Entry, type Stamp } from './atlas.js';
import { DistanceField } from './distance.js';
import type { Glyph } from './font.js';
import { watchFonts, type FontWatch } from './font-watch.js';
import { createRaster, type DynamicMetrics } from './raster.js';

function writeQuad(out: Glyph[], index: number, line: DynamicMetrics, entry: Entry, pen: number) {
  const { stamp, slot } = entry;
  const { em, right, bottom } = line;
  const g = (out[index] ??= { left: 0, top: 0, right: 0, bottom: 0, u0: 0, v0: 0, u1: 0, v1: 0 });
  g.left = (stamp.left + pen - line.stamp.left) / em - right;
  g.top = (stamp.top - line.stamp.top) / em - bottom;
  g.right = g.left + stamp.width / em;
  g.bottom = g.top + stamp.height / em;
  g.u0 = ((slot % (SIZE / CELL)) * CELL + 1) / SIZE;
  g.v0 = (Math.floor(slot / (SIZE / CELL)) * CELL + 1) / SIZE;
  g.u1 = g.u0 + stamp.width / SIZE;
  g.v1 = g.v0 + stamp.height / SIZE;
}

/** One font stack and two independent residency budgets per mounted surface. */
export class DynamicText {
  private fonts: FontWatch | undefined;
  private raster: ReturnType<typeof createRaster>;
  private distance: DistanceField | undefined;
  private staging: Uint8Array | undefined;
  private readonly missing: number[] = [];
  private readonly stamps: Stamp[] = [];
  private readonly failedGlyphs = new Set<number>();
  private unavailable = false;
  cancelled = false;
  private lightInk = false;
  sdf: Atlas | undefined;
  runs: Atlas | undefined;

  constructor(
    private readonly surface: HTMLElement,
    private readonly invalidate: () => void,
  ) {}

  get revision(): number {
    return this.fonts?.revision ?? 0;
  }

  begin(lightInk: boolean): void {
    this.cancelled = false;
    this.unavailable = false;
    if (this.failedGlyphs.size) {
      this.failedGlyphs.clear();
    }
    this.fonts?.refresh();
    this.lightInk = lightInk;
  }

  release(): void {
    this.sdf?.release();
    this.runs?.release();
  }

  cancel(): void {
    this.cancelled = true;
  }

  retain(keep: ((text: string) => boolean) | undefined): void {
    // Called inside scene publication. Do not call into the host here.
    // The scratch canvas is cleared before each draw and reset on disposal.
    this.cancelled = true;
    this.runs?.retain(keep);
  }

  dispose(): void {
    this.cancelled = true;
    this.fonts?.dispose();
    this.raster?.dispose();
    this.raster = this.fonts = this.distance = this.staging = this.runs = this.sdf = undefined;
  }

  // A lost context may return transparent pixels instead of throwing.
  // Never publish them as a permanent rejection for this font revision.
  private validRaster(): boolean {
    this.unavailable = !this.raster || this.raster.isContextLost();
    return !this.unavailable && !this.cancelled;
  }

  /** Undefined means undrawable at this revision. Null allows a later retry. */
  measure(text: string, em: number, phase: 'bounds' | 'shape'): DynamicMetrics | undefined | null {
    if (this.cancelled) {
      return;
    }
    if (this.unavailable) {
      return null;
    }
    try {
      if (!this.fonts) {
        const fonts = watchFonts(this.surface, () => {
          // A notification can arrive synchronously inside a canvas call.
          this.cancelled = true;
          this.invalidate();
        });
        if (this.cancelled) {
          fonts.dispose();
          return;
        }
        this.fonts = fonts;
      }
      if (!this.raster) {
        const raster = createRaster(this.surface, this.fonts.family, this);
        if (this.cancelled) {
          raster?.dispose();
          return;
        }
        if (!raster) {
          this.unavailable = true;
          return null;
        }
        this.raster = raster;
      }
      const result = this.raster.measure(text, em * 2, phase);
      return this.validRaster() ? result : null;
    } catch {
      // Retry an unavailable surface once on the next requested frame.
      this.unavailable = !this.raster;
      return null;
    }
  }

  /** With no output, only test availability, leaving pins and LRU intact. */
  reserve(line: DynamicMetrics, out: Glyph[] | null): boolean {
    const ink = line.kind === 4 && this.lightInk ? 2 : 1;
    if (this.cancelled || (line.rejected & ink) !== 0) {
      return false;
    }
    const variant = line.em === 32 ? 0 : 1;
    if (line.kind === 4) {
      // Base direction is a pure function of the exact string.
      const key = variant + (this.lightInk ? 2 : 0);
      const cached = this.runs?.get(line.text, key);
      let entry = cached?.revision === this.revision ? cached : undefined;
      if (!entry && (this.unavailable || (this.runs && !this.runs.fitsRun(line.stamp)))) {
        return false;
      }
      if (!out) {
        return !!entry || this.validRaster();
      }
      if (entry) {
        this.runs!.touch(entry);
      } else {
        let data;
        try {
          data = this.raster!.run(line, this.lightInk);
          if (!this.validRaster()) {
            return false;
          }
        } catch {
          return false;
        }
        if (!data) {
          line.rejected |= ink;
          return false;
        }
        entry = (this.runs ??= new Atlas(4)).write(line.text, key, line.stamp, this.revision, data);
        if (!entry) {
          return false;
        }
      }
      writeQuad(out, 0, line, entry, 0);
      return true;
    }

    const start = this.sdf?.tiles.length ?? 0;
    const { missing, stamps } = this;
    let count = 0;
    const { text, em } = line;
    let available = this.sdf?.availableGlyphs ?? (SIZE / CELL) ** 2;
    let success = false;
    try {
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        const old = this.sdf?.get(c, variant);
        if (old && !old.pinned) {
          if (!available) {
            return false;
          }
          this.sdf!.pin(old);
          available--;
        }
        if (old?.revision === this.revision) {
          continue;
        }
        // Different words can share a failed read. Check the entire
        // word before rasterizing even its first missing character.
        if (this.failedGlyphs.has(variant * 65536 + c)) {
          return false;
        }
        // Only the prefix belongs to this word. Reuse it even on a full
        // page, where an entire frame of rejected words can hit this path.
        let j = 0;
        while (j < count && missing[j] !== c) {
          j++;
        }
        if (j === count) {
          if (!old && --available < 0) {
            return false;
          }
          missing[count++] = c;
        }
      }
      if (count && this.unavailable) {
        return false;
      }
      if (!out) {
        return !count || this.validRaster();
      }
      const atlas = (this.sdf ??= new Atlas(1));
      for (let i = 0; i < count; i++) {
        let glyph;
        try {
          glyph = this.raster!.glyph(String.fromCharCode(missing[i]!), em);
          if (!this.validRaster()) {
            return false;
          }
        } catch {
          this.failedGlyphs.add(variant * 65536 + missing[i]!);
          return false;
        }
        if (!glyph) {
          line.rejected |= ink;
          return false;
        }
        // A single scratch page covers the worst case of 256 distinct
        // signs. No evictions until every mask in the word has succeeded.
        this.staging ??= new Uint8Array(SIZE * SIZE);
        this.distance ??= new DistanceField();
        this.distance.write(glyph.data, this.staging, i * CELL * CELL);
        stamps[i] = glyph.stamp;
      }
      for (let i = 0; i < count; i++) {
        atlas.write(
          missing[i]!,
          variant,
          stamps[i]!,
          this.revision,
          this.staging!,
          i * CELL * CELL,
        );
      }
      let pen = 0;
      for (let i = 0; i < text.length; i++) {
        const entry = atlas.get(text.charCodeAt(i), variant)!;
        atlas.touch(entry);
        writeQuad(out, i, line, entry, pen);
        pen += entry.stamp.advance;
      }
      success = true;
      return true;
    } finally {
      if (!success) {
        this.sdf?.release(start);
      }
    }
  }
}
