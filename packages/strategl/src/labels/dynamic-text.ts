import { LABEL_ATLAS_SIZE as SIZE, LABEL_CELL as CELL } from '../render/label-batch.js';
import { Atlas, type Entry, type Stamp } from './atlas.js';
import { DistanceField } from './distance.js';
import type { Glyph } from './font.js';
import { watchFonts, type FontWatch } from './font-watch.js';
import type { MapLabel } from './owners.js';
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
  private readonly pending = new Map<number, Stamp | undefined>();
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
    this.fonts?.refresh();
    this.lightInk = lightInk;
  }

  release(): void {
    this.sdf?.release();
    this.runs?.release();
  }

  retain(labels: readonly MapLabel[] | undefined): void {
    // Called inside scene publication. Do not call into the host here.
    // The scratch canvas is cleared before each draw and reset on disposal.
    this.cancelled = true;
    this.runs?.retain(labels);
  }

  dispose(): void {
    this.cancelled = true;
    this.fonts?.dispose();
    this.raster?.dispose();
    this.raster = this.fonts = this.distance = this.staging = this.runs = this.sdf = undefined;
  }

  /** Undefined means undrawable at this revision. Null allows a later retry. */
  measure(text: string, em: number): DynamicMetrics | undefined | null {
    if (this.cancelled) {
      return;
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
        const raster = createRaster(this.surface, this.fonts.family);
        if (this.cancelled) {
          raster?.dispose();
          return;
        }
        this.raster = raster;
      }
      return this.raster?.measure(text, em * 2);
    } catch {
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
      if (!entry && this.runs && !this.runs.fitsRun(line.stamp)) {
        return false;
      }
      if (!out) {
        return true;
      }
      if (entry) {
        this.runs!.touch(entry);
      } else {
        let data;
        try {
          data = this.raster!.run(line, this.lightInk);
        } catch {
          return false;
        }
        if (this.cancelled) {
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
    const { pending } = this;
    const { text, em } = line;
    let available = this.sdf?.availableGlyphs ?? (SIZE / CELL) ** 2;
    let success = false;
    try {
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        const old = this.sdf?.get(c, variant);
        if (old && !old.pinned) {
          this.sdf!.pin(old);
          available--;
        }
        if (old?.revision !== this.revision && !pending.has(c)) {
          if (!old) {
            available--;
          }
          pending.set(c, undefined);
        }
        if (available < 0) {
          return false;
        }
      }
      if (!out) {
        return true;
      }
      const atlas = (this.sdf ??= new Atlas(1));
      if (pending.size) {
        let offset = 0;
        for (const c of pending.keys()) {
          let glyph;
          try {
            glyph = this.raster!.glyph(String.fromCharCode(c), em);
          } catch {
            return false;
          }
          if (this.cancelled) {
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
          this.distance.write(glyph.data, this.staging, offset);
          offset += CELL * CELL;
          pending.set(c, glyph.stamp);
        }
        offset = 0;
        for (const [key, stamp] of pending) {
          atlas.write(key, variant, stamp!, this.revision, this.staging!, offset);
          offset += CELL * CELL;
        }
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
      if (pending.size) {
        pending.clear();
      }
      if (!success) {
        this.sdf?.release(start);
      }
    }
  }
}
