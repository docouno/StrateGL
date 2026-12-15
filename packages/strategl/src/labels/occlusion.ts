import type { Bounds } from '../layout/snapshot.js';
import type {
  PolylineBatch,
  RenderChunk,
  RenderOverlay,
  RenderView,
  VolumeBatch,
} from '../render/backend.js';
import { INSTANCE_STRIDE, SEGMENT_STRIDE } from '../render/descriptors.js';
import { pointAt } from '../segment.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import { ISO_HEIGHT } from '../viewport/geometry.js';
import { createGrid } from './grid.js';

/** Top left and the two full projected ground-axis vectors in CSS pixels. */
export interface Band {
  x: number;
  y: number;
  ux: number;
  uy: number;
  vx: number;
  vy: number;
}

// Keep reusable numeric fields for fractional camera offsets and stroke radii.
class Page {
  u = 0;
  v = 0;
  radius = 0;
  rows: Float64Array | null = null;
}

function end(rows: Float64Array, i: number, t: number): number {
  return pointAt(rows[i]!, rows[i + 3]!, t);
}

// Full decorations share immutable segment arrays. A highlight revision
// supplies a new array, so it cannot reuse a stale envelope.
const envelopes = new WeakMap<Float64Array, Bounds>();

function strokeBounds(rows: Float64Array): Bounds {
  const cached = envelopes.get(rows);
  if (cached) {
    return cached;
  }
  let minU = Infinity,
    minV = Infinity,
    minZ = Infinity;
  let maxU = -Infinity,
    maxV = -Infinity,
    maxHeightZ = -Infinity;
  for (let i = 0; i < rows.length; i += SEGMENT_STRIDE) {
    for (let j = 13; j <= 14; j++) {
      const t = rows[i + j]!;
      const u = end(rows, i, t);
      const v = end(rows, i + 1, t);
      const z = end(rows, i + 2, t);
      minU = Math.min(minU, u);
      minV = Math.min(minV, v);
      minZ = Math.min(minZ, z);
      maxU = Math.max(maxU, u);
      maxV = Math.max(maxV, v);
      maxHeightZ = Math.max(maxHeightZ, z);
    }
  }
  const bounds = { minU, minV, minZ, maxU, maxV, maxHeightZ };
  envelopes.set(rows, bounds);
  return bounds;
}

const DIAGONAL = Math.sqrt(1.25);

/** Direct scenes only. Index submitted pages once, then test only the
 * intersecting pages' actual instance slots or clipped stroke sections. */
export function createOcclusion(): {
  prepare(renderer: Pick<OwnedWebGL2Backend, 'visitPages'>, frame: RenderView): void;
  clear(area: Band, gapCss: number): boolean;
  reset(): void;
} {
  const grid = createGrid();
  const box = { left: 0, top: 0, right: 0, bottom: 0 };
  const pages: Page[] = [];
  let count = 0;
  let iso = false;
  let zoom = 0;
  let pitch = 0;
  let midX = 0,
    midY = 0;
  let centerU = 0,
    centerV = 0;
  let palette: RenderView['palette'];

  function add(chunk: RenderChunk, batch: VolumeBatch | PolylineBatch): void {
    let rows: Float64Array;
    let bounds: Bounds;
    let radius = 0;
    if ('segments' in batch) {
      const { color, segments, width, widthUnit } = batch;
      const alpha = typeof color === 'string' ? (palette ? palette[color]?.[3] : 1) : color[3];
      if (!segments.length || !alpha) {
        return;
      }
      rows = segments;
      bounds = strokeBounds(segments);
      const css = Math.max(1, width * (widthUnit === 'css' ? 1 : pitch));
      // Bevel joins fit the endpoint disk. Pad its coverage by one CSS
      // pixel diagonal for AA, independent of the backing buffer.
      radius = css / 2 + Math.SQRT2;
    } else {
      // Every direct page has a retained patch envelope.
      rows = batch.geometry;
      bounds = batch.bounds!;
    }
    const u = chunk.originU - centerU;
    const v = chunk.originV - centerV;
    const u0 = u + bounds.minU,
      u1 = u + bounds.maxU;
    const v0 = v + bounds.minV,
      v1 = v + bounds.maxV;
    box.left = midX + zoom * (iso ? u0 - v1 : u0) - radius;
    box.right = midX + zoom * (iso ? u1 - v0 : u1) + radius;
    box.top = midY + zoom * (iso ? (u0 + v0) / 2 - ISO_HEIGHT * bounds.maxHeightZ : v0) - radius;
    box.bottom = midY + zoom * (iso ? (u1 + v1) / 2 - ISO_HEIGHT * bounds.minZ : v1) + radius;
    if (box.left > midX * 2 || box.top > midY * 2 || box.right < 0 || box.bottom < 0) {
      return;
    }
    const page = (pages[count] ??= new Page());
    page.u = u;
    page.v = v;
    page.radius = radius;
    page.rows = rows;
    grid.add(box, count++);
  }

  function visit(chunk: RenderChunk, overlay: RenderOverlay | undefined): void {
    if (chunk.volumes) {
      for (const batch of chunk.volumes) {
        add(chunk, batch);
      }
    }
    // Ground polylines, including the corridor itself, are drawn before the word.
    if (overlay) {
      for (const line of overlay.polylines) {
        add(chunk, line);
      }
    }
  }

  // Center relative to viewport center and support radii of the entire band.
  // In isometric view the edge normals of both shapes are x, y+x/2, y-x/2.
  // Also reject disjoint y intervals before testing the diagonals.
  const query = { x: 0, y: 0, rx: 0, ry: 0, ru: 0, rv: 0, gap: 0 };
  let band: Band;

  function blocks(id: number): boolean {
    const page = pages[id]!;
    const rows = page.rows!;
    if (page.radius) {
      return strokeBlocks(page, rows);
    }
    const { x, y, rx, ry, ru, rv } = query;
    for (let i = 0; i < rows.length; i += INSTANCE_STRIDE) {
      if (!rows[i + 3]) {
        continue; // inactive slot, distinct from a zero-height surface
      }
      const a = rows[i + 3]! / 2,
        b = rows[i + 4]! / 2;
      const u = page.u + rows[i]! + a;
      const v = page.v + rows[i + 1]! + b;
      if (!iso) {
        if (Math.abs(zoom * u - x) <= rx + zoom * a && Math.abs(zoom * v - y) <= ry + zoom * b) {
          return true;
        }
        continue;
      }
      const h = (ISO_HEIGHT * rows[i + 5]!) / 2;
      const z = ISO_HEIGHT * rows[i + 2]! + h;
      const dx = zoom * (u - v) - x;
      const dy = zoom * ((u + v) / 2 - z) - y;
      if (
        Math.abs(dx) <= rx + zoom * (a + b) &&
        Math.abs(dy) <= ry + zoom * ((a + b) / 2 + h) &&
        Math.abs(dy + dx / 2) <= ru + zoom * (a + h) &&
        Math.abs(dy - dx / 2) <= rv + zoom * (b + h)
      ) {
        return true;
      }
    }
    return false;
  }

  function strokeBlocks(page: Page, rows: Float64Array): boolean {
    const { x, y, rx, ry, ru, rv, gap } = query;
    const { ux, uy, vx, vy } = band;
    const r = page.radius;
    for (let i = 0; i < rows.length; i += SEGMENT_STRIDE) {
      const t0 = rows[i + 13]!,
        t1 = rows[i + 14]!;
      const u0 = page.u + end(rows, i, t0),
        v0 = page.v + end(rows, i + 1, t0);
      const u1 = page.u + end(rows, i, t1),
        v1 = page.v + end(rows, i + 1, t1);
      const x0 = zoom * (iso ? u0 - v0 : u0);
      const x1 = zoom * (iso ? u1 - v1 : u1);
      const dx = (x0 + x1) / 2 - x,
        ex = (x1 - x0) / 2;
      const ax = Math.abs(ex);
      if (Math.abs(dx) > rx + ax + r) {
        continue;
      }
      const y0 = zoom * (iso ? (u0 + v0) / 2 - ISO_HEIGHT * end(rows, i + 2, t0) : v0);
      const y1 = zoom * (iso ? (u1 + v1) / 2 - ISO_HEIGHT * end(rows, i + 2, t1) : v1);
      const dy = (y0 + y1) / 2 - y,
        ey = (y1 - y0) / 2;
      const ay = Math.abs(ey);
      if (Math.abs(dy) > ry + ay + r) {
        continue;
      }
      if (
        iso &&
        (Math.abs(dy + dx / 2) > ru + Math.abs(ey + ex / 2) + DIAGONAL * r ||
          Math.abs(dy - dx / 2) > rv + Math.abs(ey - ex / 2) + DIAGONAL * r)
      ) {
        continue;
      }
      // Final separating axis is normal to the segment itself.
      const support = (Math.abs(uy * ex - ux * ey) + Math.abs(vy * ex - vx * ey)) / 2;
      // Scale before squaring to retain hypot's range without boxing the
      // two arguments on every stroke test. A point has zero support here.
      const scale = Math.max(ax, ay);
      const ratio = scale ? Math.min(ax, ay) / scale : 0;
      const length = scale * Math.sqrt(1 + ratio * ratio);
      if (Math.abs(dy * ex - dx * ey) <= support + (gap + r) * length) {
        return true;
      }
    }
    return false;
  }

  function reset(): void {
    while (count) {
      pages[--count]!.rows = null;
    }
    palette = undefined;
  }

  return {
    prepare(renderer, frame) {
      reset();
      const { camera } = frame;
      iso = camera.mode === 'isometric';
      zoom = iso ? camera.zoom / 2 : camera.zoom;
      pitch = iso ? zoom * DIAGONAL : zoom;
      centerU = camera.centerU;
      centerV = camera.centerV;
      midX = camera.widthCss / 2;
      midY = camera.heightCss / 2;
      palette = frame.palette;
      grid.reset(camera.widthCss, camera.heightCss);
      renderer.visitPages(frame.chunks, visit);
    },
    clear(area, gap) {
      band = area;
      const { x, y, ux, uy, vx, vy } = band;
      const cx = x + (ux + vx) / 2;
      const cy = y + (uy + vy) / 2;
      query.gap = gap;
      query.x = cx - midX;
      query.y = cy - midY;
      query.rx = (Math.abs(ux) + Math.abs(vx)) / 2 + gap;
      query.ry = (Math.abs(uy) + Math.abs(vy)) / 2 + gap;
      query.ru = (Math.abs(uy + ux / 2) + Math.abs(vy + vx / 2)) / 2 + DIAGONAL * gap;
      query.rv = (Math.abs(uy - ux / 2) + Math.abs(vy - vx / 2)) / 2 + DIAGONAL * gap;
      box.left = cx - query.rx;
      box.top = cy - query.ry;
      box.right = cx + query.rx;
      box.bottom = cy + query.ry;
      return !grid.some(box, 0, blocks);
    },
    reset,
  };
}
