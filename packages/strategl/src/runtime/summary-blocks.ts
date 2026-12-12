import type { Point } from '../layout/model.js';
import { SLOT_PITCH } from '../layout/shelves.js';
import type { Bounds } from '../layout/snapshot.js';
import {
  RUN_STRIDE,
  type SummaryCell,
  type SummaryChange,
  type SummaryRegion,
} from '../layout/summary.js';
import { SUMMARY_TILE_SIZE } from '../layout/summary-partition.js';
import { FAR_GRID_SIDE } from '../layout/summary-grid.js';
import type { RenderChunk, VolumeTemplate } from '../render/backend.js';
import { MAX_VOLUME_EXTENT } from '../render/limits.js';
import type { ViewMode } from '../viewport/geometry.js';
import { boxTemplate } from '../world/geometry.js';
import { diffPage, makePage, volumeFor, type InstanceEdit, type Page } from './instances.js';

const MAX_COPIES = 4;

function template(mode: ViewMode, copies: number): string {
  return 'runtime-run:' + mode + ':' + copies;
}

/** Integer positions keep the exact footprint, per-box normals and material UVs. */
export function summaryTemplates(): ReadonlyMap<string, VolumeTemplate> {
  const templates = new Map<string, VolumeTemplate>();
  for (const mode of ['plan', 'isometric'] as const) {
    const flat = mode === 'plan';
    for (let count = 2; count <= MAX_COPIES; count++) {
      const boxes = Array.from({ length: count }, (_, i) => ({
        min: [i * SLOT_PITCH, 0, 0] as const,
        max: [i * SLOT_PITCH + 1, 1, flat ? 0 : 1] as const,
        material: '',
      }));
      templates.set(template(mode, count), boxTemplate(boxes, flat));
    }
  }
  return templates;
}

interface Batch {
  readonly copies: number;
  readonly page: Page;
  rows: number;
}

export interface BlockPage {
  readonly bounds: Bounds;
  readonly plan: string;
  readonly isometric: string;
}

interface Tile extends BlockPage {
  readonly anchor: Point;
  readonly batches: Readonly<Record<ViewMode, readonly Batch[]>>;
}

function runSize(runs: Float64Array, i: number): number {
  return runs[i + 2] === 1 && runs[i + 3] === 1 && runs[i + 4] === SLOT_PITCH ? MAX_COPIES : 1;
}

// A page groups neighboring cells. Heights and colors are still per cell.
function encodeBlocks(
  id: string,
  cells: readonly SummaryCell[],
  anchor: Point,
  material: string,
  mode: ViewMode,
  promotable: boolean,
  mutable: boolean,
): Batch[] {
  const plan = mode === 'plan';
  const counts = new Uint32Array(MAX_COPIES + 1);
  let largest = 1;
  let farSlots = 0;
  for (const { runs, far, peakOffset } of cells) {
    if (far && mutable) {
      farSlots++;
      continue;
    }
    let row = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const size = runSize(runs, i);
      for (let n = runs[i + 5]!; n > 0; n -= size) {
        const copies = Math.min(n, size);
        if (!mutable && !plan && row <= peakOffset && peakOffset < row + copies) {
          counts[1] = counts[1]! + copies - 1;
        } else {
          counts[copies] = counts[copies]! + 1;
        }
        row += copies;
        largest = Math.max(largest, copies);
      }
    }
  }
  if (farSlots) {
    // Only one rectangular winner can cut holes. Within one cell it adds
    // at most three pieces. A single row/column adds one per cell plus two
    // end pieces. Across multiple rows and columns only the four corners
    // can split. A patch never changes the capacity or the culling bounds.
    counts[1] = counts[1]! + farSlots + Math.min(3 * farSlots, FAR_GRID_SIDE + 2);
  } else if (mutable && !plan && promotable) {
    counts[1] = counts[1]! + largest - 1;
  }
  const batches: Batch[] = [];
  for (let copies = 1; copies <= MAX_COPIES; copies++) {
    if (counts[copies]) {
      batches[copies] = { copies, page: makePage(id, counts[copies]!, material), rows: 0 };
    }
  }
  for (const { runs, blockCount, blockHeight, density, meanHeight, peakOffset } of cells) {
    if (promotable && blockCount === 0) {
      continue;
    }
    const tone = meanHeight / (1 + meanHeight);
    const color = [0.42 + 0.13 * density, 0.44 + 0.07 * tone, 0.6 + 0.1 * density, 0];
    let row = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const u = runs[i]! - anchor.u;
      const v = runs[i + 1]! - anchor.v;
      const spanU = runs[i + 2]!;
      const spanV = runs[i + 3]!;
      const step = runs[i + 4]!;
      const count = runs[i + 5]!;
      const size = runSize(runs, i);
      for (let start = 0; start < count; start += size) {
        const copies = Math.min(size, count - start);
        const split = promotable && !plan && row <= peakOffset && peakOffset < row + copies;
        const stride = split ? 1 : copies;
        for (let j = 0; j < copies; j += stride) {
          if (split && row + j === peakOffset) {
            continue;
          }
          const batch = batches[stride]!;
          const { geometry, attributes } = batch.page;
          const offset = batch.rows * 6;
          geometry[offset] = u + (start + j) * step;
          geometry[offset + 1] = v;
          geometry[offset + 3] = spanU;
          geometry[offset + 4] = spanV;
          geometry[offset + 5] = plan ? 1 : promotable ? blockHeight : meanHeight;
          attributes.set(color, batch.rows * 4);
          batch.rows++;
        }
        row += copies;
      }
    }
  }
  return batches.filter(Boolean);
}

interface Placement {
  readonly region: number;
  readonly offset: number;
  readonly indices: number[];
}

interface Binding extends Placement {
  readonly ordinary: Tile;
  readonly promoted: Tile;
}

interface Group {
  readonly cells: SummaryCell[];
  readonly placements: Placement[];
}

// Group by support identity, never by the current height or elected peak.
// A shared tile can occur only on a single path through the pyramid.
function groupTiles(regions: readonly SummaryRegion[], mutable: boolean): Group[] {
  const matching = new Map<Float64Array, Group[]>();
  const groups: Group[] = [];
  for (const [region, { cells, bounds }] of regions.entries()) {
    // A grid axis spans less than 2^36 units, so its 16-way split fits
    // each far cell in 2^32 units. Avoid batching across a larger gap.
    const farBatch =
      Math.max(bounds.maxU - bounds.minU, bounds.maxV - bounds.minV) > MAX_VOLUME_EXTENT ? 1 : 64;
    const tiles = new Map<string, number[]>();
    for (const [index, cell] of cells.entries()) {
      if (mutable ? cell.far || cell.count : cell.blockCount) {
        // A far cell can cover many physical tiles. Batch its short, ordered
        // runs instead of creating one draw call per occupied cell.
        const key = cell.far
          ? 'far:' + Math.floor(index / farBatch)
          : Math.floor(cell.v / SUMMARY_TILE_SIZE) + ':' + Math.floor(cell.u / SUMMARY_TILE_SIZE);
        const indices = tiles.get(key);
        if (indices) {
          indices.push(index);
        } else {
          tiles.set(key, [index]);
        }
      }
    }
    let offset = 0;
    for (const indices of tiles.values()) {
      const key = cells[indices[0]!]!.runs;
      const candidates = matching.get(key) ?? [];
      let group = candidates.find(
        (item) =>
          item.cells.length === indices.length &&
          item.cells.every((cell, j) => cell.runs === cells[indices[j]!]!.runs),
      );
      if (!group) {
        group = { cells: indices.map((i) => cells[i]!), placements: [] };
        candidates.push(group);
        matching.set(key, candidates);
        groups.push(group);
      }
      group.placements.push({ region, offset: offset++, indices });
    }
  }
  return groups;
}

function hasPeak(cell: SummaryCell): boolean {
  return cell.peakOffset !== -1;
}

interface BlockPages {
  readonly pages: readonly (readonly BlockPage[])[];
  prepareEdit(changes: readonly SummaryChange[], updates: InstanceEdit[]): () => void;
}

export function prepareBlocks(
  regions: readonly SummaryRegion[],
  material: string,
  geometryRevision: number,
  prefix: string,
  register: (id: string, chunk: RenderChunk) => void,
  mutable: boolean,
): BlockPages {
  const pages = regions.map((): BlockPage[] => []);
  const byCell = regions.map((): Binding[] => []);
  let serial = 0;

  function install(
    region: SummaryRegion,
    cells: SummaryCell[],
    promotable: boolean,
    reusePlan?: Tile,
  ): Tile {
    const bounds: Bounds = {
      minU: Math.min(...cells.map((c) => c.bounds.minU)),
      minV: Math.min(...cells.map((c) => c.bounds.minV)),
      minZ: 0,
      maxU: Math.max(...cells.map((c) => c.bounds.maxU)),
      maxV: Math.max(...cells.map((c) => c.bounds.maxV)),
      maxHeightZ: Math.max(...cells.map((c) => c.bounds.maxHeightZ)),
    };
    // Runs are relative to the primary. Retain the same page-local offset
    // when an editable grid changes its winner.
    const { minU: originU, minV: originV } = bounds;
    const anchor = { u: originU - region.fragment.u, v: originV - region.fragment.v };
    function create(mode: ViewMode): readonly Batch[] {
      const id = prefix + 'block:' + serial++;
      const batches = encodeBlocks(id, cells, anchor, material, mode, promotable, mutable);
      register(id, {
        originU,
        originV,
        geometryRevision,
        volumes: batches.map(({ copies, page }) => {
          const volume = volumeFor(bounds, originU, originV, page, mode === 'plan');
          return {
            ...volume,
            material,
            template: copies > 1 ? template(mode, copies) : volume.template,
          };
        }),
      });
      return batches;
    }
    const plan = reusePlan?.batches.plan ?? create('plan');
    const isometric = create('isometric');
    return {
      bounds,
      anchor,
      plan: plan[0]!.page.id,
      isometric: isometric[0]!.page.id,
      batches: { plan, isometric },
    };
  }

  for (const { cells, placements } of groupTiles(regions, mutable)) {
    const region = regions[placements[0]!.region]!;
    // The full tile and the tile minus its winner cover every ancestor.
    // Equal populations on one path always elect the same winner.
    const shared = placements.some((p) => regions[p.region]!.count !== region.count);
    const ordinary = install(region, cells, !shared);
    let promoted = ordinary;
    if (shared) {
      const current = placements.find((p) =>
        p.indices.some((i) => hasPeak(regions[p.region]!.cells[i]!)),
      );
      const variant = current
        ? current.indices.map((i) => regions[current.region]!.cells[i]!)
        : cells;
      // The plan uses a base under the peak unless that cell contains only the peak.
      promoted = install(
        region,
        variant,
        true,
        cells.every((cell) => cell.count > 1) ? ordinary : undefined,
      );
    }
    for (const placement of placements) {
      const { region, indices, offset } = placement;
      const binding = { ...placement, ordinary, promoted };
      for (const i of indices) {
        byCell[region]![i] = binding;
      }
      pages[region]![offset] = indices.some((i) => hasPeak(regions[region]!.cells[i]!))
        ? promoted
        : ordinary;
    }
  }

  function prepareEdit(changes: readonly SummaryChange[], updates: InstanceEdit[]): () => void {
    const remap = new Map<Binding, Tile>();
    const touched = new Set<string>();
    for (const { regionIndex, cells, nextCells } of changes) {
      for (const index of cells) {
        const binding = byCell[regionIndex]![index]!;
        if (remap.has(binding)) {
          continue;
        }
        const next = binding.indices.map((i) => {
          const k = cells.indexOf(i);
          return k < 0 ? regions[regionIndex]!.cells[i]! : nextCells[k]!;
        });
        const tile = next.some(hasPeak) ? binding.promoted : binding.ordinary;
        remap.set(binding, tile);
        for (const mode of ['plan', 'isometric'] as const) {
          const id = tile[mode];
          if (touched.has(id)) {
            continue;
          }
          touched.add(id);
          const batches = encodeBlocks(
            id,
            next,
            tile.anchor,
            material,
            mode,
            tile === binding.promoted,
            true,
          );
          for (const [i, batch] of batches.entries()) {
            diffPage(
              updates,
              tile.batches[mode][i]!.page,
              batch.page,
              mode === 'plan' ? 'plan' : 'coarse',
              0,
              i,
            );
          }
        }
      }
    }
    return () => {
      for (const [{ region, offset }, tile] of remap) {
        pages[region]![offset] = tile;
      }
    };
  }

  return { pages, prepareEdit };
}
