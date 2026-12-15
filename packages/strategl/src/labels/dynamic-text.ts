import { srgbToLinear } from '../color.js';
import type { SrgbColor } from '../render/backend.js';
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
  private readonly pending = new Map<string, Stamp>();
  private cancelled = false;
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

  begin([r, g, b, a]: SrgbColor): void {
    this.cancelled = false;
    this.fonts?.refresh();
    this.lightInk =
      a * (0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)) < 0.18;
  }

  release(): void {
    this.sdf?.release();
    this.runs?.release();
  }

  retain(labels: readonly MapLabel[] | undefined): void {
    this.cancelled = true;
    this.runs?.retain(labels);
    this.raster?.clear();
  }

  dispose(): void {
    this.cancelled = true;
    this.fonts?.dispose();
    this.raster?.dispose();
    this.raster = this.fonts = this.distance = this.staging = this.runs = this.sdf = undefined;
  }

  measure(text: string, em: number): DynamicMetrics | undefined {
    if (this.cancelled) {
      return;
    }
    try {
      this.fonts ??= watchFonts(this.surface, this.invalidate);
      this.raster ??= createRaster(this.surface, this.fonts.family);
      return this.raster?.measure(text, em * 2);
    } catch {
      return;
    }
  }

  reserve(line: DynamicMetrics, out: Glyph[]): boolean {
    if (this.cancelled) {
      return false;
    }
    const variant = line.em === 32 ? 0 : 1;
    if (line.kind === 4) {
      // Base direction is a pure function of the exact string.
      const key = variant + (this.lightInk ? 2 : 0);
      let entry = this.runs?.get(line.text, key);
      if (entry?.revision === this.revision) {
        this.runs!.touch(entry);
      } else {
        let data;
        try {
          data = this.raster!.run(line, this.lightInk);
        } catch {
          return false;
        }
        if (!data || this.cancelled) {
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

    const atlas = (this.sdf ??= new Atlas(1));
    const start = atlas.tiles.length;
    const { pending } = this;
    const { text, em } = line;
    let missing = 0;
    let success = false;
    try {
      for (let i = 0; i < text.length; i++) {
        const c = text[i]!;
        const old = atlas.get(c, variant);
        if (old) {
          atlas.pin(old);
        }
        if (old?.revision === this.revision || pending.has(c)) {
          continue;
        }
        if (!old) {
          missing++;
        }
        if (missing > atlas.availableGlyphs) {
          return false;
        }
        let glyph;
        try {
          glyph = this.raster!.glyph(c, em);
        } catch {
          return false;
        }
        if (!glyph || this.cancelled) {
          return false;
        }
        // A single scratch page covers the worst case of 256 distinct
        // signs. No evictions until every mask in the word has succeeded.
        this.staging ??= new Uint8Array(SIZE * SIZE);
        this.distance ??= new DistanceField();
        this.distance.write(glyph.data, this.staging, pending.size * CELL * CELL);
        pending.set(c, glyph.stamp);
      }
      if (missing > atlas.availableGlyphs) {
        return false;
      }
      if (pending.size) {
        let offset = 0;
        for (const [key, stamp] of pending) {
          atlas.write(key, variant, stamp, this.revision, this.staging!, offset);
          offset += CELL * CELL;
        }
      }
      let pen = 0;
      for (let i = 0; i < text.length; i++) {
        const entry = atlas.get(text[i]!, variant)!;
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
        atlas.release(start);
      }
    }
  }
}
