import { expect, onTestFinished, vi } from 'vitest';
import type { SummaryMove } from '../src/layout/summary.js';
import * as instances from '../src/runtime/instances.js';
import type { ExplicitSceneBinding } from '../src/runtime/scene.js';

function watchRows<T>(entries: readonly T[]) {
  const touched = new Set<number>();
  for (const [i, initial] of entries.entries()) {
    let current = initial;
    Object.defineProperty(entries, i, {
      get() {
        touched.add(i);
        return current;
      },
      set(value: T) {
        touched.add(i);
        current = value;
      },
    });
  }
  return touched;
}

/** Observe actual uploads and row resolution for the fixed moves of rank zero. */
export function watchSummaryPages(binding: ExplicitSceneBinding) {
  const { summary } = binding.lod!;
  const { index, sections } = binding.overview!;
  const before = sections!.slice();
  const blocks = summary.blocks.slice();
  const indices = watchRows(sections!);
  const pages = watchRows(summary.blocks);
  const installed: string[] = [];
  const released: string[] = [];
  const rows = vi.spyOn(instances, 'prepareRows');
  onTestFinished(() => rows.mockRestore());
  let chunk = binding.targets.entityChunks[0]!;
  return {
    installSceneChunk(id: string) {
      if (id.includes(':region:')) {
        installed.push(id);
      }
    },
    setChunk(id: string) {
      if (id.includes(':region:')) {
        released.push(id);
      }
    },
    verify(move: SummaryMove) {
      const next = binding.targets.entityChunks[0]!;
      expect(rows).toHaveBeenCalledTimes(chunk === next ? 1 : 2);
      chunk = next;
      rows.mockClear();
      expect(binding.overview!.index).toBe(index);
      expect(binding.overview!.sections).toBe(sections);
      // These short moves keep both cells occupied with identical envelopes.
      expect(indices.size).toBe(0);
      expect(pages).toEqual(new Set(move.regions.keys()));
      // Check the counters against a deliberate full traversal.
      expect(sections!.every((s, i) => s === before[i])).toBe(true);
      expect(summary.blocks.every((b, i) => b === blocks[i] || move.regions.has(i))).toBe(true);
      expect(indices.size).toBe(before.length);
      expect(pages.size).toBe(blocks.length);
      const old = new Set<string>();
      const fresh = new Set<string>();
      for (const [i, region] of move.regions) {
        for (const page of blocks[i]!) {
          if (!summary.blocks[i]!.includes(page)) {
            old.add(page.plan).add(page.isometric);
          }
        }
        for (const page of summary.blocks[i]!) {
          if (!blocks[i]!.includes(page)) {
            fresh.add(page.plan).add(page.isometric);
          }
        }
        // Rank zero remains the peak in these moves and keeps its page keys.
        expect(region.peak?.rank).toBe(0);
        const plan = summary.peakPage(i, 'plan');
        const isometric = summary.peakPage(i, 'isometric');
        old.add(plan).add(isometric);
        fresh.add(plan).add(isometric);
        blocks[i] = summary.blocks[i];
      }
      expect(installed.sort()).toEqual([...fresh].sort());
      expect(released.sort()).toEqual([...old].sort());
      const counts = {
        sections: move.regions.size,
        installed: installed.length,
        released: released.length,
      };
      installed.length = released.length = 0;
      indices.clear();
      pages.clear();
      return counts;
    },
  };
}
