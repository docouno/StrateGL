import type { Point } from '../layout/model.js';
import { sameBounds, type Bounds } from '../layout/snapshot.js';
import {
  RUN_STRIDE,
  type SummaryCell,
  type SummaryChange,
  type SummaryRegion,
} from '../layout/summary.js';
import { FAR_GRID_SIDE } from '../layout/summary-grid.js';
import { SLOT_PITCH, SUMMARY_TILE_SIZE } from '../layout/summary-partition.js';
import type { RenderChunk, VolumeTemplate } from '../render/backend.js';
import { MAX_VOLUME_EXTENT } from '../render/limits.js';
import type { ViewMode } from '../viewport/geometry.js';
import { boxTemplate } from '../world/geometry.js';
import { diffPage, makePage, volumeFor, type InstanceEdit, type Page } from './instances.js';

const MAX_COPIES = 4;
/** The immutable root can span several layout tiles per render page. */
export const GRAPH_ROOT_PAGE_SIZE: number = 4 * SUMMARY_TILE_SIZE;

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
  mode: ViewMode,
  promotable: boolean,
  mutable: boolean,
): Batch[] {
  const plan = mode === 'plan';
  const counts = new Uint32Array(MAX_COPIES + 1);
  let largest = 1;
  let farSlots = 0;
  for (const { runs, far, blockCount, peakOffset } of cells) {
    if (!mutable && promotable && blockCount === 0) {
      continue;
    }
    if (far && mutable) {
      farSlots++;
      continue;
    }
    let row = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const size = runSize(runs, i);
      for (let n = runs[i + 5]!; n > 0; n -= size) {
        const copies = Math.min(n, size);
        if (!mutable && promotable && !plan && row <= peakOffset && peakOffset < row + copies) {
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
  // The entire block batch uses one material, including after edits.
  const batches: Batch[] = [];
  for (let copies = 1; copies <= MAX_COPIES; copies++) {
    if (counts[copies]) {
      batches[copies] = { copies, page: makePage(id, counts[copies]!), rows: 0 };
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

// Runs are fragment-local. A shared view alone cannot identify a world-space page.
function sameSupport(a: SummaryCell, b: SummaryCell): boolean {
  return (
    a === b ||
    (a.runs === b.runs &&
      a.far === b.far &&
      a.density === b.density &&
      sameBounds(a.bounds, b.bounds))
  );
}

/**
 * A grid axis spans less than 2^36 units, so its 16-way split fits each far
 * cell in 2^32 units. Avoid batching across a larger gap.
 */
function farBatchFor(bounds: Bounds): number {
  return Math.max(bounds.maxU - bounds.minU, bounds.maxV - bounds.minV) > MAX_VOLUME_EXTENT
    ? 1
    : 64;
}

function tileIndices({ cells, bounds }: SummaryRegion, mutable: boolean) {
  const farBatch = farBatchFor(bounds);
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
  return tiles.values();
}

// Group by support identity, never by the current height or elected peak.
// A shared tile can occur only on a single path through the pyramid.
function groupTiles(regions: readonly SummaryRegion[], mutable: boolean): Group[] {
  const matching = new Map<Float64Array, Group[]>();
  const groups: Group[] = [];
  for (const [region, part] of regions.entries()) {
    const { cells } = part;
    let offset = 0;
    for (const indices of tileIndices(part, mutable)) {
      const first = cells[indices[0]!]!;
      const key = first.runs;
      const candidates = matching.get(key) ?? [];
      let group = candidates.find(
        (item) =>
          item.cells.length === indices.length &&
          item.cells.every((cell, j) => sameSupport(cell, cells[indices[j]!]!)),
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
  return cell.peakOffset !== -1 || (cell.far && cell.blockCount < cell.count);
}

interface BlockPages {
  readonly pages: readonly (readonly BlockPage[])[];
  prepareEdit(changes: readonly SummaryChange[], updates: InstanceEdit[]): () => void;
  prepareMove(
    changes: ReadonlyMap<number, SummaryRegion>,
    stage: (id: string, chunk: RenderChunk) => void,
    release: (id: string) => void,
  ): () => void;
}

export function prepareBlocks(
  regions: readonly SummaryRegion[],
  material: string,
  geometryRevision: number,
  prefix: string,
  register: (id: string, chunk: RenderChunk) => void,
  mutable: boolean,
  owners?: Int32Array,
): BlockPages {
  const pages = regions.map((): BlockPage[] => []);
  const byCell = mutable ? regions.map((): Binding[] => []) : undefined;
  let serial = 0;

  function install(
    region: SummaryRegion,
    cells: SummaryCell[],
    promotable: boolean,
    reusePlan?: Tile,
    stage = register,
  ): Tile {
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    let maxHeightZ = -Infinity;
    for (const cell of cells) {
      const b = cell.bounds;
      if (b.minU < minU) {
        minU = b.minU;
      }
      if (b.minV < minV) {
        minV = b.minV;
      }
      if (b.maxU > maxU) {
        maxU = b.maxU;
      }
      if (b.maxV > maxV) {
        maxV = b.maxV;
      }
      if (b.maxHeightZ > maxHeightZ) {
        maxHeightZ = b.maxHeightZ;
      }
    }
    const bounds: Bounds = { minU, minV, minZ: 0, maxU, maxV, maxHeightZ };
    // Runs are relative to the primary. Retain the same page-local offset
    // when an editable grid changes its winner.
    const { minU: originU, minV: originV } = bounds;
    const anchor = { u: originU - region.fragment.u, v: originV - region.fragment.v };
    function registerView(id: string, mode: ViewMode, batches: readonly Batch[]): void {
      stage(id, {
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
    }
    const plan = reusePlan?.plan ?? prefix + 'block:' + serial++;
    const isometric = prefix + 'block:' + serial++;
    const boxes = encodeBlocks(isometric, cells, anchor, 'isometric', promotable, mutable);
    // Flat templates ignore height. Keep separate rows when a near peak
    // is omitted in isometric view or edits can change the winner.
    const share = !mutable && cells.every((cell) => cell.peakOffset === -1);
    const flat =
      reusePlan?.batches.plan ??
      (share ? boxes : encodeBlocks(plan, cells, anchor, 'plan', promotable, mutable));
    if (!reusePlan) {
      registerView(plan, 'plan', flat);
    }
    registerView(isometric, 'isometric', boxes);
    return { bounds, anchor, plan, isometric, batches: { plan: flat, isometric: boxes } };
  }

  // A move may change both the number of cells and their offsets in a tile.
  // Keep the GPU allocation for each unchanged list of cell identities, even
  // if its local page or cell numbers have shifted.
  function prepareTiles(
    i: number,
    region: SummaryRegion,
    stage: typeof register,
    release?: (id: string) => void,
  ) {
    const previous = regions[i]!.cells;
    const old = byCell![i]!;
    if (
      release &&
      previous.length === region.cells.length &&
      previous.every((cell, k) => cell === region.cells[k])
    ) {
      return { next: pages[i]!, bindings: old };
    }
    const available = new Map<SummaryCell, Binding>();
    for (let k = 0; k < old.length; k++) {
      const binding = old[k];
      if (binding?.indices[0] === k) {
        available.set(previous[k]!, binding);
      }
    }
    const next: BlockPage[] = [];
    const bindings: Binding[] = [];
    for (const indices of tileIndices(region, true)) {
      const cells = indices.map((k) => region.cells[k]!);
      const first = cells[0]!;
      const match = available.get(first);
      let tile: Tile;
      if (
        match &&
        match.indices.length === cells.length &&
        match.indices.every((k, j) => previous[k] === cells[j])
      ) {
        tile = match.promoted;
        available.delete(first);
      } else {
        tile = install(region, cells, true, undefined, stage);
      }
      const binding = { region: i, indices, offset: next.length, ordinary: tile, promoted: tile };
      next.push(tile);
      for (const k of indices) {
        bindings[k] = binding;
      }
    }
    if (release) {
      for (const { promoted } of available.values()) {
        release(promoted.plan);
        release(promoted.isometric);
      }
    }
    return { next, bindings };
  }

  if (owners) {
    for (const [i, region] of regions.entries()) {
      const owner = owners[i]!;
      if (owner === i) {
        const { next, bindings } = prepareTiles(i, region, register);
        pages[i] = next;
        byCell![i] = bindings;
      } else {
        pages[i] = pages[owner]!;
        byCell![i] = byCell![owner]!;
      }
    }
  } else {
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
        const reusePlan = variant.every((cell) => !cell.far && cell.count > 1);
        promoted = install(region, variant, true, reusePlan ? ordinary : undefined);
      }
      for (const { region, indices, offset } of placements) {
        if (byCell) {
          const binding = { region, indices, offset, ordinary, promoted };
          for (const i of indices) {
            byCell[region]![i] = binding;
          }
        }
        pages[region]![offset] = indices.some((i) => hasPeak(regions[region]!.cells[i]!))
          ? promoted
          : ordinary;
      }
    }
  }

  function prepareEdit(changes: readonly SummaryChange[], updates: InstanceEdit[]): () => void {
    const remap = new Map<Binding, Tile>();
    const touched = new Set<string>();
    for (const { regionIndex, cells, nextCells } of changes) {
      for (const index of cells) {
        const binding = byCell![regionIndex]![index]!;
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

  return {
    pages,
    prepareEdit,
    prepareMove(changes, stage, release) {
      const staged = new Map<number, ReturnType<typeof prepareTiles>>();
      for (const [i, region] of changes) {
        if (owners![i] === i) {
          staged.set(i, prepareTiles(i, region, stage, release));
        }
      }
      return () => {
        for (const i of changes.keys()) {
          const { next, bindings } = staged.get(owners![i]!)!;
          pages[i] = next;
          byCell![i] = bindings;
        }
      };
    },
  };
}

/**
 * Partition an immutable region's cells into block tiles and build GPU chunks lazily
 * for only the requested ViewMode (plan or isometric).
 */
export function partitionRegionTiles(region: SummaryRegion): {
  readonly bounds: Bounds;
  readonly cells: readonly SummaryCell[];
}[] {
  const { cells, bounds } = region;
  const farBatch = farBatchFor(bounds);
  // Immutable progressive regions are never patched; coarser 64-unit tiles keep VBO count bounded.
  const side = GRAPH_ROOT_PAGE_SIZE;
  const buckets = new Map<string, SummaryCell[]>();
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    if (!cell.blockCount) {
      continue;
    }
    const key = cell.far
      ? 'far:' + Math.floor(i / farBatch)
      : Math.floor(cell.v / side) + ':' + Math.floor(cell.u / side);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(cell);
  }
  const tiles: { bounds: Bounds; cells: SummaryCell[] }[] = [];
  for (const group of buckets.values()) {
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    let maxHeightZ = 0;
    for (const c of group) {
      if (c.bounds.minU < minU) {
        minU = c.bounds.minU;
      }
      if (c.bounds.minV < minV) {
        minV = c.bounds.minV;
      }
      if (c.bounds.maxU > maxU) {
        maxU = c.bounds.maxU;
      }
      if (c.bounds.maxV > maxV) {
        maxV = c.bounds.maxV;
      }
      if (c.bounds.maxHeightZ > maxHeightZ) {
        maxHeightZ = c.bounds.maxHeightZ;
      }
    }
    tiles.push({
      bounds: { minU, minV, minZ: 0, maxU, maxV, maxHeightZ },
      cells: group,
    });
  }
  return tiles;
}

/** Compute the exact GPU instance count for one immutable block tile without allocating buffers. */
export function countBlockInstances(cells: readonly SummaryCell[], mode: ViewMode): number {
  const plan = mode === 'plan';
  let total = 0;
  for (let c = 0; c < cells.length; c++) {
    const cell = cells[c]!;
    if (cell.blockCount === 0) {
      continue;
    }
    const { runs, peakOffset } = cell;
    let row = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const size = runSize(runs, i);
      for (let n = runs[i + 5]!; n > 0; n -= size) {
        const copies = Math.min(n, size);
        if (!plan && row <= peakOffset && peakOffset < row + copies) {
          total += copies - 1;
        } else {
          total += 1;
        }
        row += copies;
      }
    }
  }
  return total;
}

export function buildLazyBlockChunk(
  id: string,
  region: SummaryRegion,
  cells: readonly SummaryCell[],
  bounds: Bounds,
  material: string,
  geometryRevision: number,
  mode: ViewMode,
): RenderChunk {
  const originU = bounds.minU;
  const originV = bounds.minV;
  const anchor = { u: originU - region.fragment.u, v: originV - region.fragment.v };
  const batches = encodeBlocks(id, cells, anchor, mode, true, false);
  return {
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
  };
}
