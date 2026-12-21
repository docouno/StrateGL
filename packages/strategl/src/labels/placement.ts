import type { RenderView } from '../render/backend.js';
import { LABEL_STRIDE, lightLabelInk, type LabelBatches } from '../render/label-batch.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { PreviewMask } from '../runtime/previews.js';
import type { RegionView } from '../runtime/region-view.js';
import type { AssemblyDetail } from '../world/types.js';
import {
  FONT_HEIGHT,
  FONT_RANGE,
  FONT_WIDTH,
  fontPixels,
  measureLabel,
  writeGlyphs,
  type Glyph,
} from './font.js';
import type { DynamicText } from './dynamic-text.js';
import type { LabelMetrics } from './raster.js';
import type { Measurement } from './text-cache.js';
import { createGrid } from './grid.js';
import { createOcclusion, type Band } from './occlusion.js';
import type { LabelSource, Owner, Owners, Position } from './owners.js';

const GAP = 2;
const ENTER = 2;
const AREA_SHARE = 0.06;

function reserve(data: Float32Array, count: number): Float32Array {
  const size = count * LABEL_STRIDE;
  if (size <= data.length) {
    return data;
  }
  const next = new Float32Array(Math.max(size, data.length * 2, 32 * LABEL_STRIDE));
  next.set(data);
  return next;
}

function quad(
  data: Float32Array,
  row: number,
  x: number,
  y: number,
  ux: number,
  uy: number,
  vx: number,
  vy: number,
  kind: number,
  u0 = 0,
  v0 = 0,
  u1 = 1,
  v1 = 1,
): void {
  const i = row * LABEL_STRIDE;
  data[i] = x;
  data[i + 1] = y;
  data[i + 2] = ux;
  data[i + 3] = uy;
  data[i + 4] = vx;
  data[i + 5] = vy;
  data[i + 6] = u0;
  data[i + 7] = v0;
  data[i + 8] = u1;
  data[i + 9] = v1;
  data[i + 10] = kind;
}

interface Masks {
  readonly masks: readonly PreviewMask[];
  readonly maskCount: number;
}

export interface LabelPlacer {
  prepare(
    binding: LabelSource,
    renderer: Pick<OwnedWebGL2Backend, 'visitPages'>,
    frame: RenderView,
    previews: Masks,
    chunks: readonly number[],
    detail: AssemblyDetail,
    view: RegionView | undefined,
    budget: number,
    dynamic?: DynamicText,
    canSubmit?: () => boolean,
    markers?: Masks,
  ): LabelBatches;
  commit(): void;
  clearShown(): void;
  discard(): void;
  rebind(next: Owners | undefined): void;
  evict(): void;
}

/** One set of reusable buffers and one sequence of attempts per engine. */
export function createLabelPlacer(): LabelPlacer {
  const grid = createGrid();
  let occlusion: ReturnType<typeof createOcclusion> | undefined;
  const batches: { -readonly [K in keyof LabelBatches]: LabelBatches[K] } = {
    font: { width: FONT_WIDTH, height: FONT_HEIGHT, range: FONT_RANGE, pixels: fontPixels },
    lightInk: false,
    msdf: false,
    sdf: undefined,
    runs: undefined,
    ground: new Float32Array(),
    groundCount: 0,
    screen: new Float32Array(),
    screenCount: 0,
  };
  const band: Band = { x: 0, y: 0, ux: 0, uy: 0, vx: 0, vy: 0 };
  const glyphs: Glyph[] = [];
  // Only the occupied prefixes hold owners. Clearing slots keeps both
  // arrays at their high-water marks without retaining evicted pages.
  let shown: (Owner | undefined)[] = [];
  let pending: (Owner | undefined)[] = [];
  let shownCount = 0;
  let count = 0;
  let attempt = 0;
  const box = { left: 0, top: 0, right: 0, bottom: 0 };
  const axes = { ux: 0, uy: 0, vx: 0, vy: 0 };
  const viewport = { width: 0, height: 0, iso: false, scale: 0 };

  function reserveMasks({ masks, maskCount }: Masks): void {
    for (let i = 0; i < maskCount; i++) {
      grid.add(masks[i]!, -1);
    }
  }

  function fits(gap: number): boolean {
    return (
      box.left >= gap &&
      box.right <= viewport.width - gap &&
      box.top >= gap &&
      box.bottom <= viewport.height - gap &&
      !grid.some(box, gap)
    );
  }

  function ground(owner: Owner, metrics: LabelMetrics, em: number, gap: number): boolean {
    const { iso, scale } = viewport;
    const vertical = owner.dv > 0;
    // The projected unit axes have length sqrt(1.25) and determinant 1
    // in the dimetric basis. Normalize the em perpendicular to the baseline.
    const s = (iso ? Math.sqrt(1.25) : 1) * em;
    const halfLength = (owner.du + owner.dv) * scale;
    if ((metrics.right + gap / em) * s > halfLength) {
      return false;
    }
    axes.ux = iso || !vertical ? s : 0;
    axes.uy = iso ? (vertical ? -s / 2 : s / 2) : vertical ? -s : 0;
    axes.vx = vertical ? s : iso ? -s : 0;
    axes.vy = iso ? s / 2 : vertical ? 0 : s;
    const dx = metrics.right * axes.ux;
    const dy = metrics.right * axes.uy;
    const ex = metrics.bottom * axes.vx;
    const ey = metrics.bottom * axes.vy;
    box.left = owner.x - Math.abs(dx) - Math.abs(ex);
    box.right = owner.x + Math.abs(dx) + Math.abs(ex);
    box.top = owner.y - Math.abs(dy) - Math.abs(ey);
    box.bottom = owner.y + Math.abs(dy) + Math.abs(ey);
    if (!fits(gap)) {
      return false;
    }
    band.x = owner.x - dx - ex;
    band.y = owner.y - dy - ey;
    band.ux = dx * 2;
    band.uy = dy * 2;
    band.vx = ex * 2;
    band.vy = ey * 2;
    return true;
  }

  function screen(
    owner: Owner,
    metrics: LabelMetrics,
    em: number,
    side: 'above' | 'below',
    previous: Position | undefined,
  ): boolean {
    const half = metrics.right * em + 4;
    const h = metrics.bottom * em * 2 + 2;
    box.left = owner.x - half;
    box.right = owner.x + half;
    box.top = side === 'above' ? owner.y - 8 - h : owner.y - 4;
    box.bottom = side === 'above' ? owner.y + 4 : owner.y + 8 + h;
    axes.ux = axes.vy = em;
    axes.uy = axes.vx = 0;
    return fits(GAP + (previous === side ? 0 : ENTER));
  }

  let prepared = false;

  function choose(
    owner: Owner,
    metrics: LabelMetrics,
    previous: Position | undefined,
    canScreen: boolean,
    renderer: Pick<OwnedWebGL2Backend, 'visitPages'>,
    frame: RenderView,
    canSubmit: (() => boolean) | undefined,
  ): Position | undefined | false {
    const { kind } = owner.label;
    const em = kind === 'container' ? 18 : 16;
    if (kind === 'corridor') {
      const gap = GAP + (previous === 'ground' ? 0 : ENTER);
      if (ground(owner, metrics, em, gap)) {
        if (!prepared) {
          // A canvas callback may have removed highlight or scene pages
          // since the draw list was built. Validate once before reading it.
          if (canSubmit && !canSubmit()) {
            return false;
          }
          prepared = true;
          (occlusion ??= createOcclusion()).prepare(renderer, frame);
        }
        if (occlusion!.clear(band, gap)) {
          return 'ground';
        }
      }
    }
    if (canScreen) {
      const first = previous === 'below' ? 'below' : 'above';
      const second = first === 'above' ? 'below' : 'above';
      if (screen(owner, metrics, em, first, previous)) {
        return first;
      }
      if (screen(owner, metrics, em, second, previous)) {
        return second;
      }
    }
    return undefined;
  }

  function emit(owner: Owner, metrics: LabelMetrics, pos: Position): void {
    const { left, top, right, bottom } = box;
    const { ux, uy, vx, vy } = axes;
    const { x, y } = owner;
    const flat = pos === 'ground';
    let row = flat ? batches.groundCount : batches.screenCount;
    const end = row + metrics.count + (flat ? 0 : 2);
    let centerY = y;
    let data: Float32Array;
    if (flat) {
      data = batches.ground = reserve(batches.ground, end);
      batches.groundCount = end;
    } else {
      data = batches.screen = reserve(batches.screen, end);
      batches.screenCount = end;
      const sign = pos === 'above' ? 1 : -1;
      const edge = y - sign * 8;
      const y0 = sign > 0 ? top : edge;
      const y1 = sign > 0 ? edge : bottom;
      centerY = (y0 + y1) / 2;
      // Extend one CSS pixel under the plaque to meet its inset edge.
      // Keep the tip four pixels from the far end of the pointer quad.
      quad(data, row++, x - 4, edge - sign, 8, 0, 0, sign * 13, 2);
      quad(data, row++, left, y0, right - left, 0, 0, y1 - y0, 1);
    }

    for (let i = 0; i < metrics.count; i++) {
      const g = glyphs[i]!;
      const w = g.right - g.left;
      const h = g.bottom - g.top;
      quad(
        data,
        row++,
        x + ux * g.left + vx * g.top,
        centerY + uy * g.left + vy * g.top,
        w * ux,
        w * uy,
        h * vx,
        h * vy,
        metrics.kind,
        g.u0,
        g.v0,
        g.u1,
        g.v1,
      );
    }
    grid.add(box, count);
    remember(owner, pos);
  }

  function remember(owner: Owner, pos: Position): void {
    owner.pending = pos;
    pending[count++] = owner;
  }

  // Owners of a name share the result of a failed read for this preparation.
  // Capacity can only shrink while accepted entries are pinned.
  function defer(owner: Owner, entry: Measurement): void {
    entry.deferredAt = attempt;
    // A fresh quota probe may have forgotten its preferred side. A failed
    // reservation must retain the position of the last successful draw.
    if (owner.shown) {
      remember(owner, owner.shown);
    }
  }

  function discard(): void {
    while (count) {
      pending[--count] = undefined;
    }
  }

  function forgetShown(): void {
    while (shownCount) {
      shown[--shownCount]!.shown = undefined;
      shown[shownCount] = undefined;
    }
  }

  function clearShown(): void {
    forgetShown();
    discard();
    batches.sdf = batches.runs = undefined;
  }

  function prune(rows: (Owner | undefined)[], size: number): number {
    let n = 0;
    for (let i = 0; i < size; i++) {
      const owner = rows[i]!;
      if (owner.text) {
        rows[n++] = owner;
      } else {
        owner.shown = undefined;
      }
    }
    rows.fill(undefined, n, size);
    return n;
  }

  return {
    clearShown,
    discard,
    evict() {
      shownCount = prune(shown, shownCount);
      count = prune(pending, count);
    },
    rebind(next) {
      clearShown();
      if (next) {
        for (const owner of next.owners) {
          if (owner.shown) {
            shown[shownCount++] = owner;
          }
        }
      }
    },
    prepare(
      binding,
      renderer,
      frame,
      previews,
      chunks,
      detail,
      view,
      budget,
      dynamic,
      canSubmit,
      markers,
    ) {
      discard();
      batches.msdf = false;
      batches.sdf = batches.runs = undefined;
      batches.lightInk = lightLabelInk(frame.palette?.field ?? frame.background);
      attempt++;
      dynamic?.begin(batches.lightInk);
      batches.groundCount = batches.screenCount = 0;
      // An adaptive view has only screen labels (pointer, plaque and ink).
      const minimum = view ? 3 : 1;
      if (budget < minimum || dynamic?.cancelled) {
        return batches;
      }
      const { camera } = frame;
      viewport.width = camera.widthCss;
      viewport.height = camera.heightCss;
      if (!view) {
        viewport.iso = camera.mode === 'isometric';
        viewport.scale = viewport.iso ? camera.zoom / 2 : camera.zoom;
      }
      grid.reset(viewport.width, viewport.height);
      reserveMasks(previews);
      if (markers) {
        reserveMasks(markers);
      }
      const visibleCount = binding.collect(camera, chunks, detail, view);
      const quota = viewport.width * viewport.height * AREA_SHARE;
      let area = 0;
      try {
        for (let i = 0; i < visibleCount; i++) {
          const used = batches.groundCount + batches.screenCount;
          if (used + minimum > budget) {
            break;
          }
          const owner = binding.at(i);
          const record = owner.text!;
          if (!record.drawable) {
            continue;
          }
          let metrics: LabelMetrics | undefined;
          const entry = owner.label.kind === 'container' ? record.title : record.normal;
          if (record.base) {
            metrics = record.metrics ??= measureLabel(owner.label.text);
          } else if (entry && dynamic) {
            if (entry.deferredAt === attempt) {
              defer(owner, entry);
              continue;
            }
            const revision = dynamic.revision;
            if (entry.revision !== revision) {
              // Every candidate, including the pointer, covers the anchor.
              // An occupied point rules out all sides before shaping.
              box.left = box.right = owner.x;
              box.top = box.bottom = owner.y;
              if (!fits(owner.shown ? GAP : GAP + ENTER)) {
                continue;
              }
              const { text, kind } = owner.label;
              // A canvas callback may rebind the same name. Only publish a
              // new revision after its matching measurement is available.
              const value = dynamic.measure(text, kind === 'container' ? 18 : 16, 'bounds');
              if (dynamic.cancelled) {
                return batches;
              }
              if (value === null) {
                defer(owner, entry);
                continue;
              }
              entry.value = value;
              entry.revision = revision;
            }
            metrics = entry.value;
          }
          let previous = owner.shown;
          while (metrics && used + metrics.count <= budget) {
            const canScreen = used + metrics.count + 2 <= budget;
            const position = choose(
              owner,
              metrics,
              previous,
              canScreen,
              renderer,
              frame,
              canSubmit,
            );
            if (position === false) {
              return batches;
            }
            if (!position) {
              break;
            }
            if (metrics.kind !== 0 && metrics.needsComparison) {
              // Splitting may only enlarge the whole run's bounds. Defer
              // pixel reads until that minimum box has somewhere to fit.
              const exact = dynamic!.measure(metrics.text, metrics.em / 2, 'shape');
              if (dynamic!.cancelled) {
                return batches;
              }
              if (exact === null) {
                defer(owner, entry!);
                break;
              }
              metrics = entry!.value = exact;
              continue;
            }
            const next = area + (box.right - box.left + 2 * GAP) * (box.bottom - box.top + 2 * GAP);
            const overQuota = used > 0 && next > quota * (previous ? 1 : 0.98);
            // An unavailable name cannot set the area cutoff for the rest.
            // Above quota only check capacity, without producing pixels.
            if (metrics.kind !== 0 && !dynamic?.reserve(metrics, overQuota ? null : glyphs)) {
              if (dynamic?.cancelled) {
                return batches;
              }
              defer(owner, entry!);
              break;
            }
            if (overQuota) {
              if (!previous) {
                return batches;
              }
              // Rejecting a retained position clears its history on commit.
              // Test fresh entry now so a redraw cannot change the cutoff.
              previous = undefined;
              continue;
            }
            if (metrics.kind === 0) {
              batches.msdf = true;
              writeGlyphs(metrics, glyphs);
            } else if (metrics.kind === 3) {
              batches.sdf = dynamic!.sdf;
            } else {
              batches.runs = dynamic!.runs;
            }
            area = next;
            emit(owner, metrics, position);
            break;
          }
        }
      } finally {
        if (prepared) {
          prepared = false;
          occlusion!.reset();
        }
      }
      return batches;
    },
    commit() {
      forgetShown();
      for (let i = 0; i < count; i++) {
        const owner = pending[i]!;
        owner.shown = owner.pending;
      }
      const old = shown;
      shown = pending;
      pending = old;
      shownCount = count;
      count = 0;
    },
  };
}
