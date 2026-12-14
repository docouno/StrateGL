import { SLOT_PITCH } from '../layout/shelves.js';
import type { Bounds } from '../layout/snapshot.js';
import {
  RUN_STRIDE,
  type SummaryCell,
  type SummaryChange,
  type SummaryRegion,
} from '../layout/summary.js';
import { SUMMARY_TILE_SIZE } from '../layout/summary-tree.js';
import type { RenderChunk, VolumeTemplate } from '../render/backend.js';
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
  readonly batches: Readonly<Record<ViewMode, readonly Batch[]>>;
}

function runSize(runs: Float64Array, i: number): number {
  return runs[i + 2] === 1 && runs[i + 3] === 1 && runs[i + 4] === SLOT_PITCH ? MAX_COPIES : 1;
}

// A page groups neighboring cells. Heights and colors are still per cell.
// Only the run containing the promoted object can need extra singleton slots.
function encodeBlocks(
  id: string,
  cells: readonly SummaryCell[],
  material: string,
  mode: ViewMode,
  peak: 'none' | 'fixed' | 'editable',
): Batch[] {
  const plan = mode === 'plan';
  // Plan keeps a base under the peak unless it is alone in its cell.
  function omitted(cell: SummaryCell): number {
    return peak !== 'none' && (!plan || !cell.blockCount) ? cell.peakOffset : -1;
  }
  const counts = new Uint32Array(MAX_COPIES + 1);
  let largest = 1;
  for (const cell of cells) {
    const { runs } = cell;
    let offset = peak === 'fixed' ? omitted(cell) : -1;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const size = runSize(runs, i);
      for (let n = runs[i + 5]!; n > 0; n -= size) {
        const copies = Math.min(n, size);
        if (offset >= 0 && offset < copies) {
          counts[1] = counts[1]! + copies - 1;
        } else {
          counts[copies] = counts[copies]! + 1;
          largest = Math.max(largest, copies);
        }
        offset -= copies;
      }
    }
  }
  if (!plan && peak === 'editable') {
    counts[1] = counts[1]! + largest - 1;
  }
  const batches: Batch[] = [];
  for (let copies = 1; copies <= MAX_COPIES; copies++) {
    if (counts[copies]) {
      batches[copies] = { copies, page: makePage(id, counts[copies]!, ''), rows: 0 };
    }
  }
  for (const cell of cells) {
    const { runs, blockHeight, density, meanHeight } = cell;
    let peakOffset = omitted(cell);
    const tone = meanHeight / (1 + meanHeight);
    const color = [0.42 + 0.13 * density, 0.44 + 0.07 * tone, 0.6 + 0.1 * density, 0];
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const u = runs[i]!;
      const v = runs[i + 1]!;
      const spanU = runs[i + 2]!;
      const spanV = runs[i + 3]!;
      const step = runs[i + 4]!;
      const count = runs[i + 5]!;
      const size = runSize(runs, i);
      for (let start = 0; start < count; start += size) {
        const copies = Math.min(size, count - start);
        const stride = peakOffset >= 0 && peakOffset < copies ? 1 : copies;
        for (let j = 0; j < copies; j += stride) {
          if (j === peakOffset) {
            continue;
          }
          const batch = batches[stride]!;
          const { geometry, attributes } = batch.page;
          const offset = batch.rows * 6;
          geometry[offset] = u + (start + j) * step;
          geometry[offset + 1] = v;
          geometry[offset + 3] = spanU;
          geometry[offset + 4] = spanV;
          geometry[offset + 5] = plan ? 1 : peak === 'none' ? meanHeight : blockHeight;
          attributes.set(color, batch.rows * 4);
          batch.rows++;
        }
        peakOffset -= copies;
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
  readonly placements: (Placement & { initialPeak: boolean })[];
}

// Runs are fragment-local. A shared view alone cannot identify a world-space page.
function sameSupport(a: SummaryCell, b: SummaryCell): boolean {
  return (
    a === b ||
    (a.runs === b.runs &&
      a.density === b.density &&
      a.bounds.minU === b.bounds.minU &&
      a.bounds.minV === b.bounds.minV &&
      a.bounds.maxU === b.bounds.maxU &&
      a.bounds.maxV === b.bounds.maxV &&
      a.bounds.maxHeightZ === b.bounds.maxHeightZ)
  );
}

// Group by support identity, never by the current height or elected peak.
// A shared tile can occur only on a single path through the pyramid.
function* groupTiles(
  regions: readonly SummaryRegion[],
  editable: boolean,
): Generator<void, Group[]> {
  const matching = new Map<Float64Array, Group[]>();
  const groups: Group[] = [];
  let work = 0;
  for (const [region, { cells }] of regions.entries()) {
    const side = !editable && region === 0 ? GRAPH_ROOT_PAGE_SIZE : SUMMARY_TILE_SIZE;
    const tiles = new Map<string, number[]>();
    for (const [index, cell] of cells.entries()) {
      if (++work % 1024 === 0) {
        yield;
      }
      if (cell.count) {
        const key = Math.floor(cell.v / side) + ':' + Math.floor(cell.u / side);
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
      if (++work % 1024 === 0) {
        yield;
      }
      const first = cells[indices[0]!]!;
      if (!editable && indices.length === 1 && !first.blockCount) {
        continue;
      }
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
      const initialPeak = indices.some((i) => hasPeak(cells[i]!));
      group.placements.push({ region, offset: offset++, indices, initialPeak });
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

export function* prepareBlocks(
  regions: readonly SummaryRegion[],
  material: string,
  geometryRevision: number,
  prefix: string,
  register: (id: string, chunk: RenderChunk) => void,
  editable: boolean,
): Generator<void, BlockPages> {
  const pages = regions.map((): BlockPage[] => []);
  const byCell = editable ? regions.map((): Binding[] => []) : undefined;
  let serial = 0;

  function install(
    region: SummaryRegion,
    cells: SummaryCell[],
    promotable: boolean,
    reusePlan?: Tile,
  ): Tile {
    const { u, v } = region.fragment;
    const bounds: Bounds = {
      minU: Math.min(...cells.map((c) => c.bounds.minU)),
      minV: Math.min(...cells.map((c) => c.bounds.minV)),
      minZ: 0,
      maxU: Math.max(...cells.map((c) => c.bounds.maxU)),
      maxV: Math.max(...cells.map((c) => c.bounds.maxV)),
      maxHeightZ: Math.max(...cells.map((c) => c.bounds.maxHeightZ)),
    };
    function create(mode: ViewMode): readonly Batch[] {
      const id = prefix + 'block:' + serial++;
      const peak = !promotable ? 'none' : editable ? 'editable' : 'fixed';
      const batches = encodeBlocks(id, cells, material, mode, peak);
      register(id, {
        originU: u,
        originV: v,
        geometryRevision,
        volumes: batches.map(({ copies, page }) => {
          const volume = volumeFor(bounds, u, v, page, mode === 'plan');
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
      plan: plan[0]!.page.id,
      isometric: isometric[0]!.page.id,
      batches: { plan, isometric },
    };
  }

  const groups = yield* groupTiles(regions, editable);
  for (const [i, { cells, placements }] of groups.entries()) {
    if (i % 8 === 0) {
      yield;
    }
    const first = placements[0]!;
    const region = regions[first.region]!;
    // Equal populations on one path always elect the same winner. Only
    // editable scenes need both variants before their winners diverge.
    const both = placements.some((p) =>
      editable ? regions[p.region]!.count !== region.count : p.initialPeak !== first.initialPeak,
    );
    const ordinary = install(region, cells, !both && (editable || first.initialPeak));
    let promoted = ordinary;
    if (both) {
      const current = placements.find((p) => p.initialPeak);
      const variant = current
        ? current.indices.map((i) => regions[current.region]!.cells[i]!)
        : cells;
      const reusePlan = variant.every((cell) => (editable ? cell.count > 1 : cell.blockCount > 0));
      promoted = install(region, variant, true, reusePlan ? ordinary : undefined);
    }
    for (const { region, indices, offset, initialPeak } of placements) {
      if (byCell) {
        const binding = { region, indices, offset, ordinary, promoted };
        for (const i of indices) {
          byCell[region]![i] = binding;
        }
      }
      pages[region]![offset] = initialPeak ? promoted : ordinary;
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
          const peak = tile === binding.promoted ? 'editable' : 'none';
          const batches = encodeBlocks(id, next, material, mode, peak);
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

/**
 * Partition an immutable region's cells into block tiles and build GPU chunks lazily
 * for only the requested ViewMode (plan or isometric).
 */
export function partitionRegionTiles(region: SummaryRegion): {
  readonly bounds: Bounds;
  readonly cells: readonly SummaryCell[];
  readonly hasPeak: boolean;
}[] {
  const { cells } = region;
  // Immutable progressive regions are never patched; coarser 64-unit tiles keep VBO count bounded.
  const side = GRAPH_ROOT_PAGE_SIZE;
  const buckets = new Map<string, SummaryCell[]>();
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    if (cell.count) {
      const key = Math.floor(cell.v / side) + ':' + Math.floor(cell.u / side);
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push(cell);
    }
  }
  const tiles: { bounds: Bounds; cells: SummaryCell[]; hasPeak: boolean }[] = [];
  for (const group of buckets.values()) {
    if (group.length === 1 && !group[0]!.blockCount) {
      continue;
    }
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    let maxHeightZ = 0;
    let promoted = false;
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
      if (c.peakOffset !== -1) {
        promoted = true;
      }
    }
    tiles.push({
      bounds: { minU, minV, minZ: 0, maxU, maxV, maxHeightZ },
      cells: group,
      hasPeak: promoted,
    });
  }
  return tiles;
}

/** Compute the exact GPU instance count for one block tile without allocating buffers. */
export function countBlockInstances(
  cells: readonly SummaryCell[],
  mode: ViewMode,
  hasPeakCell: boolean,
): number {
  const plan = mode === 'plan';
  let total = 0;
  for (let c = 0; c < cells.length; c++) {
    const cell = cells[c]!;
    const { runs } = cell;
    let offset = hasPeakCell && (!plan || !cell.blockCount) ? cell.peakOffset : -1;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const size = runSize(runs, i);
      for (let n = runs[i + 5]!; n > 0; n -= size) {
        const copies = Math.min(n, size);
        if (offset >= 0 && offset < copies) {
          total += copies - 1;
        } else {
          total += 1;
        }
        offset -= copies;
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
  hasPeakCell: boolean,
  material: string,
  geometryRevision: number,
  mode: ViewMode,
): RenderChunk {
  const { u, v } = region.fragment;
  const batches = encodeBlocks(id, cells, material, mode, hasPeakCell ? 'fixed' : 'none');
  return {
    originU: u,
    originV: v,
    geometryRevision,
    volumes: batches.map(({ copies, page }) => {
      const volume = volumeFor(bounds, u, v, page, mode === 'plan');
      return {
        ...volume,
        material,
        template: copies > 1 ? template(mode, copies) : volume.template,
      };
    }),
  };
}
