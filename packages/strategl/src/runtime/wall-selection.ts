import { OPEN } from '../layout/detail.js';
import type { LayoutContact } from '../layout/model.js';
import type { SummaryRegion } from '../layout/summary.js';
import type { ViewportCamera } from '../viewport/camera.js';
import type { WallPage, WallSide } from './boundaries.js';
import type { Cut } from './detail-transition.js';
import { indexPages } from './page-index.js';
import { intersects } from './visibility.js';

export interface WallPrices {
  delta: number;
  reserve: number;
  readonly neighbors: number[];
}

// One reusable patch per image. Keep the ordinary cut intact until both
// images and the complete route fit, including zero-cost replacements.
export class Openings {
  readonly indices: number[] = [];
  readonly ids: string[] = [];
  apply(out: string[]): void {
    for (let i = 0; i < this.indices.length; i++) {
      out[this.indices[i]!] = this.ids[i]!;
    }
  }
}

export interface WallSelection {
  begin(pass: number, stroke: number, band: number): void;
  change(owner: number, level: Uint8Array, proposed: (part: number) => number): WallPrices;
  visit(
    cut: Pick<Cut, 'level' | 'active'>,
    out?: string[],
    doors?: ReadonlySet<LayoutContact>,
    openings?: Openings,
  ): number;
}

/** A primary becomes available when its immediate summary parent opens.
 * A direct block belongs to its physical owner even if the occupied rows
 * are outside the window. Its wall pieces lie on the physical leaf itself. */
export function createWallSelection(
  pages: ReadonlyMap<number, readonly WallPage[]>,
  regions: readonly SummaryRegion[],
  camera: ViewportCamera,
  cost: (id: string) => number,
): WallSelection {
  const groups = new Map(
    Array.from(pages, ([owner, walls]) => [owner, { walls, query: indexPages(walls) }]),
  );
  let pass = 0;
  let stroke = 0;
  let band = 0;
  const prices: WallPrices = { delta: 0, reserve: 0, neighbors: [] };

  function active(
    side: WallSide,
    level: Uint8Array,
    proposed?: (part: number) => number,
    wide = false,
  ) {
    const { owner, primary } = side;
    if ((proposed ? proposed(owner) : level[owner]) !== OPEN) {
      return false;
    }
    return (
      primary === null ||
      !!(proposed ? proposed(primary) : level[primary]) ||
      (wide && intersects(camera, regions[primary]!.bounds, band))
    );
  }

  // Admission, replay and submission use the same choice. A wall is indexed
  // by both owners. On replay only the first active side may submit it.
  function variant(
    wall: WallPage,
    level: Uint8Array,
    proposed?: (part: number) => number,
    wide = false,
    owner?: number,
  ) {
    const a = active(wall.before, level, proposed, wide);
    const b = active(wall.after, level, proposed, wide);
    if (!a && !b) {
      return;
    }
    if (owner !== undefined && owner !== (a ? wall.before : wall.after).owner) {
      return;
    }
    return a && b ? wall.open : wall.closed;
  }

  function difference(
    wall: WallPage,
    level: Uint8Array,
    proposed: (part: number) => number,
    wide: boolean,
  ) {
    const current = variant(wall, level, undefined, wide);
    const next = variant(wall, level, proposed, wide);
    if (current === next) {
      return 0;
    }
    return (next ? cost(next) : 0) - (current ? cost(current) : 0);
  }

  return {
    begin(frame, margin, reserve) {
      pass = frame;
      stroke = margin;
      band = reserve;
    },
    change(owner, level, proposed) {
      prices.delta = prices.reserve = prices.neighbors.length = 0;
      const group = groups.get(owner);
      if (!group || proposed(owner) !== OPEN) {
        return prices;
      }
      // Local layouts open one parent at a time. Visit its incident pages
      // once, including contacts whose two children arrive together.
      const { walls, query } = group;
      const visible = query?.(camera, pass, stroke + band);
      for (let i = 0, n = visible?.length ?? walls.length; i < n; i++) {
        const wall = walls[visible ? visible[i]! : i]!;
        if (!intersects(camera, wall.bounds, stroke + band)) {
          continue;
        }
        const wide = difference(wall, level, proposed, true);
        const delta = intersects(camera, wall.bounds, stroke)
          ? difference(wall, level, proposed, false)
          : 0;
        prices.delta += delta;
        prices.reserve += wide - delta;
        const other = wall.before.owner === owner ? wall.after.owner : wall.before.owner;
        if (other !== owner && level[other] !== OPEN && (delta || wide)) {
          prices.neighbors.push(other);
        }
      }
      return prices;
    },

    visit({ level, active: parts }, out, doors, openings) {
      if (openings) {
        openings.indices.length = openings.ids.length = 0;
      }
      let count = 0;
      for (const owner of parts) {
        if (level[owner] !== OPEN) {
          continue;
        }
        const group = groups.get(owner);
        if (!group) {
          continue;
        }
        const { walls, query } = group;
        const visible = query?.(camera, pass, stroke + band);
        for (let i = 0, n = visible?.length ?? walls.length; i < n; i++) {
          const wall = walls[visible ? visible[i]! : i]!;
          if (!intersects(camera, wall.bounds, stroke)) {
            continue;
          }
          const id = variant(wall, level, undefined, false, owner);
          if (!id) {
            continue;
          }
          if (out) {
            if (openings && id === wall.closed && doors?.has(wall.contact)) {
              openings.indices.push(out.length);
              openings.ids.push(wall.open);
              count += cost(wall.open) - cost(id);
            }
            out.push(id);
          } else {
            count += cost(id);
          }
        }
      }
      return count;
    },
  };
}
