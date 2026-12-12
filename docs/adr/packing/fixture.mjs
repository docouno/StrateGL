// The hierarchy is in preorder. Node IDs are contiguous inside each leaf.
export function generate(shape, n, seed, holdout = false) {
  const tree = [];
  let cursor = 0;
  function fragment(parent, count = 0, block = false) {
    const f = {
      id: tree.length, parent, depth: parent ? parent.depth + 1 : 0,
      start: cursor, count, block, children: [], traffic: 0, x: 0, y: 0,
    };
    tree.push(f);
    parent?.children.push(f);
    cursor += count;
    return f;
  }

  function balanced(parent, size) {
    if (size <= 256) return fragment(parent, size);
    const f = fragment(parent);
    const k = Math.min(holdout ? 7 : 8, Math.ceil(size / 128));
    for (let i = 0; i < k; i++) {
      balanced(f, Math.floor(size / k) + Number(i < size % k));
    }
  }

  if (shape === 'flat') fragment(null, n);
  else if (shape === 'balanced') balanced(null, n);
  else if (shape === 'zipf') {
    const root = fragment(null);
    const ranks = holdout ? 4 : 8;
    while (cursor < n) {
      const group = fragment(root);
      for (let rank = 1; rank <= ranks && cursor < n; rank++) {
        const size = Math.min(Math.floor(50000 / rank), n - cursor - 300);
        if (size < 20) break;
        fragment(group, size);
      }
      while (n - cursor > 0 && group.children.length < ranks + 15) {
        fragment(group, Math.min(20, n - cursor));
      }
    }
  } else if (shape === 'deep') {
    const root = fragment(null);
    // 6..8 levels. Each mixed parent also holds direct nodes, normalized
    // into a LeafBlock. Other ancestors are deliberately unary.
    for (let i = 0; cursor < n; i++) {
      let parent = root;
      const depth = 6 + i % 3;
      for (let j = 1; j < depth; j++) {
        parent = fragment(parent);
        if (j === 2 || j === 5) fragment(parent, j === 2 ? 80 : (holdout ? 320 : 160), true);
      }
      fragment(parent, holdout ? 100 : 760);
    }
  } else throw Error(shape);

  if (cursor !== n || tree.some(f => f.count && f.count < 4)) throw Error('size');
  const owner = new Uint32Array(n);
  const target = new Uint32Array(3 * n);
  const width = new Uint8Array(n).fill(1);
  const height = new Uint8Array(n).fill(1);
  const z = new Uint8Array(n);
  let state = seed;
  function random(k) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(k * state / 2 ** 32);
  }
  for (const { id, start, count } of tree) {
    if (!count) continue;
    owner.fill(id, start, start + count);
    const order = Uint32Array.from({ length: count }, (_, i) => start + i);
    for (let i = count - 1; i; i--) {
      const j = random(i + 1);
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }
    for (let j = 0; j < count; j++) {
      const i = order[j];
      if (j % 50 === 0) {
        width[i] = 3;
        height[i] = j % 100 ? 1 : 2;
      }
      z[i] = width[i] === 3 ? 20 + random(13) : 1 + random(16);
      // A shuffled ring with short chords. Third arcs leave the leaf,
      // with one in five drawn towards a high-degree hub.
      target[3 * i] = order[(j + 1) % count];
      target[3 * i + 1] = order[(j + 2 + random(Math.min(11, count - 2))) % count];
      let to;
      if (count === n) {
        to = random(5) ? random(n) : 0;
        if (to === i) to = (i + 1) % n;
      } else {
        to = random(5) ? random(n - count) : 0;
        if (to >= start) to += count;
      }
      target[3 * i + 2] = to;
    }
  }
  return { tree, n, owner, target, width, height, z };
}

// Arc weights by position (ring, chord, remote).
export const weights = [3, 2, 1];
