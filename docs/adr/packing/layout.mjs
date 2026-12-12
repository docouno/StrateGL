import { partition } from './partition.mjs';
import { weights } from './fixture.mjs';

// Each shelf of large footprints is a separate plaza. Counting pitches
// from the left keeps a clear vertical lane every four world units.
export function leaf(f, g, conductance) {
  const order = partition(f, g.target, conductance);
  let large = 0;
  for (const i of order) if (g.width[f.start + i] === 3) large++;
  const units = f.count - large;
  const capacity = units + Math.max(1, Math.ceil(units / 10));
  const cols = 2 * Math.ceil(Math.sqrt(capacity + 3 * large) / 2);
  const rows = Math.ceil(large / (cols / 2));
  f.w = 2 * cols + 1;
  f.h = rows * 3 + Math.ceil(capacity / cols) * 2 + 1;
  let plaza = 0, slot = 0;
  for (const local of order) {
    const i = f.start + local;
    if (g.width[i] === 3) {
      g.x[i] = 1 + 4 * (plaza % (cols / 2));
      g.y[i] = 1 + 3 * Math.floor(plaza++ / (cols / 2));
    } else {
      const row = Math.floor(slot / cols);
      const col = slot++ % cols;
      g.x[i] = 1 + 2 * (row % 2 ? cols - 1 - col : col);
      g.y[i] = 1 + 3 * rows + 2 * row;
    }
  }
  f.free = { x: 1 + 2 * (Math.floor(slot / cols) % 2 ? cols - 1 - slot % cols : slot % cols),
    y: 1 + 3 * rows + 2 * Math.floor(slot / cols) };
}

function cost(w, h) {
  return w * h + .08 * Math.max(w, h) ** 2;
}

// Next-fit decreasing height. A row feeds straight into the left lane.
function shelves(items, gap) {
  items.sort((a, b) => b.h - a.h || b.w - a.w);
  let widest = 0, area = 0;
  for (const a of items) {
    widest = Math.max(widest, a.w);
    area += (a.w + gap) * (a.h + gap);
  }
  let best = Infinity, limit = widest;
  for (const factor of [.625, .75, 1, 1.25, 1.5]) {
    const candidate = Math.max(widest, Math.ceil(Math.sqrt(area) * factor));
    const { w, h } = rows(items, gap, candidate, false);
    const score = cost(w, h);
    if (score < best) {
      limit = candidate;
      best = score;
    }
  }
  return rows(items, gap, limit, true);
}

function rows(items, gap, limit, place) {
  let w = 0, h = 0, x = 0, y = 0;
  for (const a of items) {
    if (x + a.w > limit) {
      x = 0;
      y = h + gap;
    }
    if (place) {
      a.x = x;
      a.y = y;
      a.path = [x + .5, y, x + .5, y - .5, -.5, y - .5, -.5, -.5];
    }
    w = Math.max(w, x + a.w);
    h = Math.max(h, y + a.h);
    x += a.w + gap;
  }
  return { w, h };
}

// Area-balanced guillotine tree. Children cannot stretch or rotate.
// Each cut joins the upper left lane junctions of its two subtrees.
function slice(items, gap) {
  items.sort((a, b) => b.w * b.h - a.w * a.h);
  function divide(list) {
    if (list.length === 1) return list[0];
    const total = list.reduce((sum, a) => sum + a.w * a.h, 0);
    let at = 1, area = list[0].w * list[0].h;
    while (at < list.length - 1 && 2 * area + list[at].w * list[at].h < total) {
      area += list[at].w * list[at].h;
      at++;
    }
    const a = divide(list.slice(0, at));
    const b = divide(list.slice(at));
    const w = a.w + b.w + gap, h = a.h + b.h + gap;
    const maxW = Math.max(a.w, b.w), maxH = Math.max(a.h, b.h);
    const across = cost(w, maxH) <= cost(maxW, h);
    return { a, b, across, w: across ? w : maxW, h: across ? maxH : h };
  }
  function place(t, x, y, tail) {
    if (!t.a) {
      t.x = x;
      t.y = y;
      t.path = [x + .5, y, x + .5, y - .5, x - .5, y - .5, ...tail];
      return;
    }
    place(t.a, x, y, tail);
    place(t.b, x + (t.across ? t.a.w + gap : 0), y + (t.across ? 0 : t.a.h + gap),
      [x - .5, y - .5, ...tail]);
  }
  const root = divide(items);
  place(root, 0, 0, []);
  return root;
}

function composite(f, method) {
  const items = f.children.slice();
  if (items.length === 1) {
    f.w = items[0].w;
    f.h = items[0].h;
    items[0].path = [.5, 0];
    return;
  }
  const gap = f.depth === 0 ? 4 : 2;
  const padding = gap / 2;
  const packed = method === 'shelf' ? shelves(items, gap) : slice(items, gap);
  f.w = packed.w + padding * 2;
  f.h = packed.h + padding * 2;
  for (const child of items) {
    child.x += padding;
    child.y += padding;
    child.path = child.path.map(v => v + padding);
    child.path.push(.5, padding - .5, .5, 0);
  }
}

// Boundary load by endpoint increments and LCA cancellation.
export function lca(a, b) {
  while (a.depth > b.depth) a = a.parent;
  while (b.depth > a.depth) b = b.parent;
  while (a !== b) {
    a = a.parent;
    b = b.parent;
  }
  return a;
}

export function layout(g, method, conductance = true) {
  const { tree, n, target, owner } = g;
  g.x = new Float64Array(n);
  g.y = new Float64Array(n);
  for (let i = tree.length - 1; i >= 0; i--) {
    const f = tree[i];
    if (f.count) leaf(f, g, conductance);
    else composite(f, method);
  }
  for (const f of tree) {
    f.u = f.x + (f.parent?.u ?? 0);
    f.v = f.y + (f.parent?.v ?? 0);
    f.traffic = 0;
  }
  for (let e = 0; e < target.length; e++) {
    const a = tree[owner[Math.floor(e / 3)]], b = tree[owner[target[e]]];
    if (a === b) continue;
    const w = weights[e % 3];
    a.traffic += w;
    b.traffic += w;
    lca(a, b).traffic -= 2 * w;
  }
  for (let i = tree.length - 1; i > 0; i--) tree[i].parent.traffic += tree[i].traffic;
}
