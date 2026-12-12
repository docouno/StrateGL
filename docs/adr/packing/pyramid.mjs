// A fixed schema for measuring the bytes, not a package interchange format.
// Arrays alias one buffer. The header records N, F, bin and vertex counts.
export function serialize(g) {
  const { tree, n } = g;
  const m = tree.length;
  let cells = 0, points = 0;
  for (const f of tree) {
    f.cols = Math.max(1, Math.round(8 * f.w / Math.max(f.w, f.h)));
    f.rows = Math.max(1, Math.round(8 * f.h / Math.max(f.w, f.h)));
    cells += f.cols * f.rows;
    points += (f.path?.length ?? 0) / 2;
  }
  const bytes = {
    header: 16, nodes: n * 23, fragments: m * 48,
    summaries: m * 40 + cells * 8, portals: 8 * m + 16 * points,
  };
  const buffer = new ArrayBuffer(Object.values(bytes).reduce((a, b) => a + b));
  let offset = 0;
  function take(type, length) {
    const view = new type(buffer, offset, length);
    offset += view.byteLength;
    return view;
  }
  const floats = length => take(Float64Array, length);
  const ints = length => take(Uint32Array, length);
  ints(4).set([n, m, cells, points]);
  floats(n).set(g.x);
  floats(n).set(g.y);
  const bounds = floats(4 * m), promotedXY = floats(2 * m), paths = floats(2 * points);
  ints(n).set(g.owner);
  const fragments = ints(4 * m); // parent, direct range start, count, block flag
  const grid = ints(6 * m); // offset, cols, rows, promoted ID, max Z, macro weight
  const density = ints(cells), maxZ = ints(cells), portals = ints(2 * m);
  for (const column of [g.width, g.height, g.z]) take(Uint8Array, n).set(column);
  if (offset !== buffer.byteLength) throw Error('size');

  let cell = 0, point = 0;
  for (const f of tree) {
    const i = f.id;
    bounds.set([f.x, f.y, f.w, f.h], 4 * i);
    fragments.set([f.parent?.id ?? i, f.start, f.count, Number(f.block)], 4 * i);
    grid.set([cell, f.cols, f.rows, 0, 0, f.traffic], 6 * i);
    portals.set([point, (f.path?.length ?? 0) / 2], 2 * i);
    if (f.path) {
      paths.set(f.path, point * 2);
      point += f.path.length / 2;
    }
    cell += f.cols * f.rows;
  }
  // Aggregate children by bin center. Counts and max heights are exact,
  // spatial placement of a child's mass in its parent is approximate.
  for (let i = m - 1; i >= 0; i--) {
    const f = tree[i];
    const start = grid[6 * i];
    function add(x, y, mass, z) {
      const index = start + Math.floor(y * f.rows / f.h) * f.cols + Math.floor(x * f.cols / f.w);
      density[index] += mass;
      maxZ[index] = Math.max(maxZ[index], z);
    }
    function promote(id, x, y) {
      if (g.z[id] <= grid[6 * i + 4]) return;
      grid[6 * i + 3] = id;
      grid[6 * i + 4] = g.z[id];
      promotedXY[2 * i] = x;
      promotedXY[2 * i + 1] = y;
    }
    for (let j = f.start; j < f.start + f.count; j++) {
      const x = g.x[j] + g.width[j] / 2, y = g.y[j] + g.height[j] / 2;
      add(x, y, 1, g.z[j]);
      promote(j, x, y);
    }
    for (const child of f.children) {
      const j = child.id;
      promote(grid[6 * j + 3], child.x + promotedXY[2 * j], child.y + promotedXY[2 * j + 1]);
      let bin = grid[6 * j];
      for (let row = 0; row < child.rows; row++) {
        for (let col = 0; col < child.cols; col++, bin++) {
          if (density[bin]) add(child.x + (col + .5) * child.w / child.cols,
            child.y + (row + .5) * child.h / child.rows, density[bin], maxZ[bin]);
        }
      }
    }
  }
  return { bytes, buffer, grid, density, maxZ, promotedXY, portals, paths };
}
