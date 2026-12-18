import type { MapLabel } from './owners.js';
import { isBaseText, type BaseMetrics } from './font.js';
import { drawable, type DynamicMetrics } from './raster.js';

export interface Measurement {
  refs: number;
  revision: number;
  deferredAt: number;
  value: DynamicMetrics | undefined;
}

export interface TextEntry {
  refs: number;
  readonly base: boolean;
  readonly drawable: boolean;
  metrics: BaseMetrics | undefined;
  title: Measurement | undefined;
  normal: Measurement | undefined;
}

/** One installation owns a reference per resident name. The base font uses
 * em units. Only platform measurements depend on the requested size. */
export class TextCache {
  private readonly entries = new Map<string, TextEntry>();
  private dynamic = 0;

  readonly has = (text: string): boolean => this.entries.has(text);

  get size(): number {
    return this.entries.size;
  }

  get hasDynamic(): boolean {
    return this.dynamic !== 0;
  }

  add({ text, kind }: MapLabel, previous?: TextCache): TextEntry {
    let entry = this.entries.get(text);
    const prior = previous?.entries.get(text);
    if (!entry) {
      const base = prior?.base ?? isBaseText(text);
      entry = {
        refs: 0,
        base,
        drawable: prior?.drawable ?? (base || drawable(text)),
        metrics: prior?.metrics,
        title: undefined,
        normal: undefined,
      };
      this.entries.set(text, entry);
      if (!base && entry.drawable) {
        this.dynamic++;
      }
    }
    return this.retain(entry, kind, prior);
  }

  retain(entry: TextEntry, kind: MapLabel['kind'], prior?: TextEntry): TextEntry {
    entry.refs++;
    if (!entry.base && entry.drawable) {
      const key = kind === 'container' ? 'title' : 'normal';
      const old = prior?.[key];
      const measurement = (entry[key] ??= {
        refs: 0,
        revision: old?.revision ?? -1,
        deferredAt: 0,
        value: old?.value,
      });
      measurement.refs++;
    }
    return entry;
  }

  remove({ text, kind }: MapLabel, entry: TextEntry): void {
    const key = kind === 'container' ? 'title' : 'normal';
    const measurement = entry[key];
    if (measurement && --measurement.refs === 0) {
      entry[key] = undefined;
    }
    if (--entry.refs === 0) {
      this.entries.delete(text);
      if (!entry.base && entry.drawable) {
        this.dynamic--;
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.dynamic = 0;
  }
}
