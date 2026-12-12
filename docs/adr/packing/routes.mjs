import { weights } from './fixture.mjs';
import { lca, leaf } from './layout.mjs';

function check(value, label) {
  if (!value) throw Error(label);
}

// Independent integral image of solid unit cells. All channel centerlines
// have one half-integer axis. Test the cells touched by each open segment.
function occupancy(f, g, insert) {
  const pitch = f.w + 1;
  const sum = new Uint32Array(pitch * (f.h + 1));
  function occupy(x, y, w, h) {
    check(x > 0 && y > 0 && x + w < f.w && y + h < f.h, 'bounds');
    for (let v = y; v < y + h; v++) {
      for (let u = x; u < x + w; u++) {
        check(!sum[(v + 1) * pitch + u + 1]++, 'overlap');
      }
    }
  }
  for (let i = f.start; i < f.start + f.count; i++) {
    occupy(g.x[i], g.y[i], g.width[i], g.height[i]);
  }
  if (insert) occupy(f.free.x, f.free.y, 1, 1);
  for (let i = pitch + 1; i < sum.length; i++) {
    if (i % pitch) sum[i] += sum[i - 1] + sum[i - pitch] - sum[i - pitch - 1];
  }
  return (x, y, u, v) => {
    const l = Math.floor(Math.min(x, u)), r = Math.ceil(Math.max(x, u));
    const t = Math.floor(Math.min(y, v)), b = Math.ceil(Math.max(y, v));
    check((x === u && x % 1 === .5 || y === v && y % 1 === .5)
      && l >= 0 && r <= f.w && t >= 0 && b <= f.h, 'lane');
    check(sum[b * pitch + r] + sum[t * pitch + l] === sum[t * pitch + r] + sum[b * pitch + l],
      'blocked lane');
  };
}

function checkParent(f, { portals, paths }) {
  for (const a of f.children) {
    check(a.x >= 0 && a.y >= 0 && a.x + a.w <= f.w && a.y + a.h <= f.h, 'child bounds');
    const begin = portals[2 * a.id] * 2;
    const end = begin + portals[2 * a.id + 1] * 2;
    check(paths[begin] === a.x + .5 && paths[begin + 1] === a.y &&
      paths[end - 2] === .5 && paths[end - 1] === 0, 'portal');
    for (const b of f.children) {
      if (a !== b) check(a.x + a.w <= b.x || b.x + b.w <= a.x ||
        a.y + a.h <= b.y || b.y + b.h <= a.y, 'sibling overlap');
      for (let p = begin + 2; p < end; p += 2) {
        const x = paths[p - 2], y = paths[p - 1], u = paths[p], v = paths[p + 1];
        check((x === u || y === v) && u >= 0 && u <= f.w && v >= 0 && v <= f.h, 'portal lane');
        check(Math.max(x, u) <= b.x || Math.min(x, u) >= b.x + b.w ||
          Math.max(y, v) <= b.y || Math.min(y, v) >= b.y + b.h, 'sibling crossing');
      }
    }
  }
}

function checkSummary(f, g, s) {
  const k = f.id * 6;
  const id = s.grid[k + 3], host = g.tree[g.owner[id]];
  check(host.u + g.x[id] + g.width[id] / 2 === f.u + s.promotedXY[2 * f.id] &&
    host.v + g.y[id] + g.height[id] / 2 === f.v + s.promotedXY[2 * f.id + 1], 'promotion');
  f.mass = f.children.reduce((sum, a) => sum + a.mass, f.count);
  f.peak = f.children.reduce((peak, a) => Math.max(peak, a.peak), 0);
  for (let j = f.start; j < f.start + f.count; j++) f.peak = Math.max(f.peak, g.z[j]);
  let mass = 0, z = 0;
  for (let i = s.grid[k]; i < s.grid[k] + f.cols * f.rows; i++) {
    mass += s.density[i];
    z = Math.max(z, s.maxZ[i]);
  }
  check(mass === f.mass && z === f.peak && g.z[id] === z && s.grid[k + 4] === z, 'summary');
}

// One controlled update in the largest leaf. Preserve all old IDs and arcs.
// Compare filling a free slot to rebuilding the same leaf from scratch.
function insertion(f, g, conductance) {
  const n = f.count;
  const copy = {
    x: new Float64Array(n + 1), y: new Float64Array(n + 1),
    width: new Uint8Array(n + 1), height: new Uint8Array(n + 1),
    target: new Uint32Array(3 * (n + 1)),
  };
  for (const key of ['x', 'y', 'width', 'height']) {
    copy[key].set(g[key].subarray(f.start, f.start + n));
  }
  copy.x[n] = f.free.x;
  copy.y[n] = f.free.y;
  copy.width[n] = copy.height[n] = 1;
  for (let e = 0; e < n * 3; e++) {
    const j = g.target[3 * f.start + e] - f.start;
    copy.target[e] = j < 0 || j >= n ? n + 1 : j;
  }
  copy.target.set([0, 1, 2], 3 * n);
  const expanded = { ...f, start: 0, count: n + 1 };
  const moved = () => {
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (copy.x[i] !== g.x[f.start + i] || copy.y[i] !== g.y[f.start + i]) count++;
    }
    return count;
  };
  occupancy(expanded, copy, false);
  const reserved = moved();
  leaf(expanded, copy, conductance);
  occupancy(expanded, copy, false);
  return { n, reserved, rebuilt: moved(), resized: expanded.w !== f.w || expanded.h !== f.h };
}

// Concatenate verified legs up to the LCA, folding collinear runs and
// backtracking. Folding never introduces a point outside the original union.
function polyline() {
  const xs = [], ys = [];
  let size = 0;
  function add(x, y) {
    if (size && x === xs[size - 1] && y === ys[size - 1]) return;
    if (size >= 2 && (x === xs[size - 1] && x === xs[size - 2] ||
        y === ys[size - 1] && y === ys[size - 2])) {
      size--;
      if (x === xs[size - 1] && y === ys[size - 1]) return;
    }
    xs[size] = x;
    ys[size++] = y;
  }
  return {
    add,
    reset() { size = 0; },
    reverseInto(other) {
      for (let i = size - 1; i >= 0; i--) other.add(xs[i], ys[i]);
    },
    measure(stats) {
      check(size >= 2, 'empty route');
      stats.segments += size - 1;
      for (let i = 1; i < size; i++) {
        const dx = Math.abs(xs[i] - xs[i - 1]), dy = Math.abs(ys[i] - ys[i - 1]);
        check((dx === 0) !== (dy === 0), 'route');
        stats.length += dx + dy;
      }
    },
  };
}

export function verify(g, s, conductance) {
  const { tree, target, owner, x, y, width, height } = g;
  const { portals, paths } = s;
  const local = { length: 0, segments: 0, edges: 0 };
  const cross = { ...local };
  let area = 0, unary = 0, bloat = 1, blocks = 0;
  const route = polyline(), back = polyline();

  const loads = new Uint32Array(tree.length);
  function external(line, i, f, ancestor, weight) {
    line.reset();
    const u = f.u + x[i] + width[i] / 2, v = f.v + y[i];
    line.add(u, v);
    line.add(u, v - .5);
    line.add(f.u + .5, v - .5);
    while (f !== ancestor) {
      loads[f.id] += weight;
      const start = portals[2 * f.id] * 2;
      const end = start + portals[2 * f.id + 1] * 2;
      f = f.parent;
      for (let p = start; p < end; p += 2) line.add(f.u + paths[p], f.v + paths[p + 1]);
    }
  }

  for (let k = tree.length - 1; k >= 0; k--) {
    const f = tree[k];
    checkSummary(f, g, s);
    if (!f.count) {
      checkParent(f, s);
      if (f.children.length === 1) {
        unary++;
        const a = f.children[0];
        bloat = Math.max(bloat, f.w * f.h / (a.w * a.h));
        check(f.w === a.w && f.h === a.h, 'unary');
      }
      continue;
    }
    if (f.block) blocks++;
    // Also challenge all existing local lanes with the reserved slot occupied.
    const clear = occupancy(f, g, true);
    for (let i = f.start; i < f.start + f.count; i++) {
      area += width[i] * height[i];
      const u = x[i] + width[i] / 2, v = y[i] - .5;
      clear(u, y[i], u, v);
      clear(u, v, .5, v);
      clear(.5, v, .5, 0);
      for (let e = 3 * i; e < 3 * i + 3; e++) {
        const j = target[e], other = tree[owner[j]];
        if (f !== other) {
          const ancestor = lca(f, other);
          external(route, i, f, ancestor, weights[e % 3]);
          external(back, j, other, ancestor, weights[e % 3]);
          back.reverseInto(route);
          route.measure(cross);
          cross.edges++;
          continue;
        }
        const tx = x[j] + width[j] / 2, ty = y[j] - .5;
        route.reset();
        route.add(u, y[i]);
        route.add(u, v);
        if (v !== ty) {
          const lane = .5 + 4 * Math.floor(Math.min(u, tx) / 4);
          clear(u, v, lane, v);
          clear(lane, v, lane, ty);
          clear(lane, ty, tx, ty);
          route.add(lane, v);
          route.add(lane, ty);
        } else clear(u, v, tx, ty);
        route.add(tx, ty);
        route.add(tx, y[j]);
        route.measure(local);
        local.edges++;
      }
    }
  }
  for (const f of tree) check(loads[f.id] === s.grid[6 * f.id + 5], 'boundary weight');
  const root = tree[0];
  check(root.mass === g.n && !root.traffic && local.edges + cross.edges === 3 * g.n, 'totals');
  const largest = tree.reduce((a, b) => a.count >= b.count ? a : b);
  return { local, cross, area, root: [root.w, root.h], unary, bloat, blocks,
    insertion: insertion(largest, g, conductance) };
}
