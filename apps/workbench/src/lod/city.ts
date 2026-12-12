import type { Bounds, ViewportCamera } from 'strategl';

export const seed = 0x10c17;
export const threshold = 69;
export const endpointCap = 64_000;
export type Format = 'blocks' | 'tile';
export interface Building {
  u: number;
  v: number;
  w: number;
  d: number;
  h: number;
  tone: number;
}

export interface District {
  id: string;
  bounds: Bounds;
  children: District[];
  leaves: Building[];
  peaks: Building[];
  blocks: Building[];
  columns: number;
  rows: number;
  density: number[];
}

function summarize(
  id: string,
  u: number,
  v: number,
  w: number,
  d: number,
  children: District[],
  leaves: Building[],
): District {
  // Keep bins nearly square up to a 16x16 budget. Even counts follow the
  // recursive street grid. Leave room at the central arterials.
  const step = Math.max(5, Math.max(w, d) / 8);
  const bins = (size: number) => 2 * Math.max(1, Math.round(size / step));
  const columns = bins(w),
    rows = bins(d);
  const dw = w / columns,
    dd = d / rows;
  const counts = Array<number>(columns * rows).fill(0);
  const heights = counts.slice();
  for (const b of leaves) {
    const i = Math.floor((b.u - u) / dw) + columns * Math.floor((b.v - v) / dd);
    counts[i]!++;
    heights[i]! += b.h;
  }
  const peaks = [...leaves].sort((a, b) => b.h - a.h).slice(0, w >= 40 ? 4 : 1);
  const blocks: Building[] = [];
  const density = counts.map((count, i) => {
    if (!count) {
      return 0;
    }
    const x = i % columns,
      y = Math.floor(i / columns);
    const fill = Math.min(1, count / (dw * dd));
    const h = heights[i]! / count;
    const coverage = 0.53 + 0.41 * fill;
    const gap = (n: number, total: number) => (n === total / 2 || n === total / 2 - 1 ? 0.84 : 1);
    const width = dw * coverage * gap(x, columns);
    const depth = dd * coverage * gap(y, rows);
    const tone = Math.min(0.93, 0.18 + 0.44 * fill + 0.15 * h);
    blocks.push({
      u: u + (x + 0.5) * dw - width / 2,
      v: v + (y + 0.5) * dd - depth / 2,
      w: width,
      d: depth,
      h,
      tone,
    });
    return tone;
  });
  return {
    id,
    bounds: { minU: u, minV: v, minZ: 0, maxU: u + w, maxV: v + d, maxHeightZ: peaks[0]?.h ?? 0 },
    children,
    leaves,
    peaks,
    blocks,
    columns,
    rows,
    density,
  };
}

export function city() {
  let state = seed;
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  }
  const all: District[] = [];
  function district(
    id: string,
    u: number,
    v: number,
    w: number,
    d: number,
    levels: number,
  ): District {
    const children: District[] = [];
    const leaves: Building[] = [];
    if (levels > 0) {
      const size = Math.floor((w - 2) / 2);
      for (let i = 0; i < 4; i++) {
        const child = district(
          id + '.' + i,
          u + (i % 2) * (w - size),
          v + Math.floor(i / 2) * (w - size),
          size,
          size,
          levels - 1,
        );
        children.push(child);
        leaves.push(...child.leaves);
      }
    } else {
      const occupancy = 0.64 + 0.33 * random();
      const base = 0.4 + random() * 1.7;
      for (let y = 0; y < d; y++) {
        for (let x = 0; x < w; x++) {
          if (
            random() > occupancy ||
            (w >= 12 && x === Math.floor(w / 2)) ||
            (d >= 12 && y === Math.floor(d / 2))
          ) {
            continue;
          }
          const h = random() < 0.009 ? 4 + random() * 6 : base * (0.4 + random());
          leaves.push({
            u: u + x + 0.06,
            v: v + y + 0.06,
            w: 0.88,
            d: 0.88,
            h,
            tone: h > 4 ? 1 : Math.min(0.94, 0.31 + h * 0.24),
          });
        }
      }
    }
    const node = summarize(id, u, v, w, d, children, leaves);
    all.push(node);
    return node;
  }
  const roots = [district('west', 0, 0, 200, 200, 3), district('east', 204, 0, 200, 200, 3)];
  // A rank-size tail on adjacent shelves. The first aisle faces both giants.
  for (let i = 0; i < 48; i++) {
    roots.push(district('tiny' + i, 10 + i * 8, 202, 6, 6, 0));
  }
  let u = 0,
    v = 210,
    row = 0;
  for (let rank = 1; rank <= 240; rank++) {
    const w = Math.max(6, Math.round(96 * rank ** -0.56));
    const d = rank % 3 === 0 ? w : Math.max(4, Math.round(w * 0.6));
    if (u + w > 404) {
      v += row + 2;
      row = 0;
      u = 0;
    }
    roots.push(district('tail' + rank, u, v, w, d, 0));
    u += w + 2;
    row = Math.max(row, d);
  }
  return { roots, all, count: roots.reduce((n, r) => n + r.leaves.length, 0) };
}

export type City = ReturnType<typeof city>;
export function cost(n: District, format: Format) {
  return n.peaks.length + (format === 'blocks' ? n.blocks.length : 1);
}

export interface Cut {
  open: Set<string>;
  chunks: Map<string, District>;
  instances: number;
  deferred: number;
}

export function frontier(
  roots: District[],
  camera: ViewportCamera,
  format: Format,
  previous = new Set<string>(),
  cap = endpointCap,
  expand = threshold,
): Cut {
  const open = new Set<string>();
  const chunks = new Map<string, District>();
  const pending: { node: District; retained: number; span: number; distance: number }[] = [];
  let instances = 0,
    deferred = 0;
  function add(node: District) {
    const { id, bounds: b } = node;
    chunks.set(id, node);
    instances += cost(node, format);
    const span = camera.cellPitchCss(Math.max(b.maxU - b.minU, b.maxV - b.minV));
    // The two projections can round an exact threshold a few ulps down.
    if (span + Number.EPSILON * 4 * expand >= expand * (previous.has(id) ? 0.85 : 1)) {
      // Rank before multiplying by zoom. Subtracting the viewport center
      // after projection broke symmetric ties as pitch oscillated.
      const du = (b.minU + b.maxU) / 2 - camera.centerU;
      const dv = (b.minV + b.maxV) / 2 - camera.centerV;
      pending.push({
        node,
        retained: Number(previous.has(id)),
        span,
        distance: camera.mode === 'plan' ? Math.hypot(du, dv) : Math.hypot(du - dv, (du + dv) / 2),
      });
    }
  }
  // Reserve summaries that a small zoom-out could bring into view along
  // any edge. Only visible rows are actually submitted.
  const margin = 1 + 0.011 * Math.max(camera.widthCss, camera.heightCss);

  function visible(nodes: District[]) {
    let fringe = 0;
    const inside = nodes.filter((n) => {
      if (camera.intersectsBounds(n.bounds)) {
        return true;
      }
      if (camera.intersectsBounds(n.bounds, margin)) {
        fringe += cost(n, format);
      }
      return false;
    });
    return { inside, fringe };
  }
  const initial = visible(roots);
  initial.inside.forEach(add);
  let reserve = initial.fringe;
  if (instances > cap) {
    throw new RangeError('Budget cannot cover visible root summaries');
  }
  while (pending.length) {
    // Account for complete retained subtrees before admitting new detail.
    // Otherwise an entering root can pre-empt the old frontier at the next level.
    pending.sort(
      (a, b) =>
        a.retained - b.retained ||
        a.span - b.span ||
        b.distance - a.distance ||
        b.node.id.localeCompare(a.node.id),
    );
    const { node } = pending.pop()!;
    const { inside: children, fringe } = visible(node.children);
    const extra =
      (node.children.length
        ? children.reduce((sum, c) => sum + cost(c, format), 0)
        : node.leaves.length) - cost(node, format);
    // Retained detail can use the headroom. New detail must leave
    // space for the whole fringe, including its own children.
    const headroom = previous.has(node.id) ? 0 : Math.max(cap * 0.02, reserve + fringe);
    if (instances + extra > cap || (extra + fringe > 0 && instances + extra > cap - headroom)) {
      deferred++;
      continue;
    }
    reserve += fringe;
    open.add(node.id);
    chunks.delete(node.id);
    instances -= cost(node, format);
    if (node.children.length) {
      children.forEach(add);
    } else {
      chunks.set(node.id + '/detail', node);
      instances += node.leaves.length;
    }
  }
  return { open, chunks, instances, deferred };
}

export function damage(camera: ViewportCamera, a: Cut, b: Cut) {
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const [id, n] of [...a.chunks, ...b.chunks]) {
    if (a.chunks.has(id) && b.chunks.has(id)) {
      continue;
    }
    const box = n.bounds;
    for (const u of [box.minU, box.maxU]) {
      for (const v of [box.minV, box.maxV]) {
        for (const z of [0, box.maxHeightZ]) {
          const p = camera.project(u, v, z, { x: 0, y: 0 });
          x = Math.min(x, p.x - 1);
          y = Math.min(y, p.y - 1);
          right = Math.max(right, p.x + 1);
          bottom = Math.max(bottom, p.y + 1);
        }
      }
    }
  }
  return Number.isFinite(x) ? { x, y, width: right - x, height: bottom - y } : null;
}
