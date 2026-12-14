import { summaryGraph } from '../webgl/summary-graph.ts';

// ADR 03's seeded locality model, with a large, distinguishable peak in
// the first leaf of every top-level district. No graph goes to the browser.
function balanced(size, seed) {
  const containers = [];
  const nodes = new Array(size);
  const links = new Uint32Array(3 * size);
  function random(k) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((k * seed) / 2 ** 32);
  }

  function place(parentId, start, count, promote) {
    const id = 'c' + containers.length;
    containers.push({ id, parentId });
    if (count > 256) {
      const k = Math.min(8, Math.ceil(count / 128));
      for (let i = 0; i < k; i++) {
        const n = Math.floor(count / k) + Number(i < count % k);
        place(id, start, n, parentId === null || (promote && i === 0));
        start += n;
      }
      return;
    }
    const order = Uint32Array.from({ length: count }, (_, i) => start + i);
    for (let i = count - 1; i > 0; i--) {
      const j = random(i + 1);
      const swap = order[i];
      order[i] = order[j];
      order[j] = swap;
    }
    for (let j = 0; j < count; j++) {
      const i = order[j];
      const peak = promote && i === start;
      const site = j % 50 === 0;
      const height = 1 + random(16);
      nodes[i] = {
        id: 'n' + i,
        containerId: id,
        footprint: peak ? [32, 32] : site ? [3, j % 100 ? 1 : 2] : [1, 1],
        heightEnvelope: peak ? 64 : height,
        attributes: { metric: peak ? 1 : height / 16 },
      };
      links[3 * i] = order[(j + 1) % count];
      links[3 * i + 1] = order[(j + 2 + random(Math.min(11, count - 2))) % count];
      const remote = random(5) ? random(size - count) : 0;
      links[3 * i + 2] = remote < start ? remote : remote + count;
    }
  }

  place(null, 0, size, true);
  const ends = nodes.map(({ id }) => ({ entityId: id }));
  const edges = Array.from(links, (target, i) => ({
    id: 'e' + i,
    source: ends[Math.floor(i / 3)],
    target: ends[target],
    weight: 3 - (i % 3),
    directed: true,
  }));
  return { containers, nodes, landmarks: [], edges };
}

export function fixture(shape, size, seed) {
  if (shape === 'balanced') {
    if (size === 36) {
      return summaryGraph();
    }
    if (Number.isSafeInteger(size) && size > 256) {
      return balanced(size, seed);
    }
  }
  if (
    !['wide', 'wide-star', 'flat', 'star'].includes(shape) ||
    !Number.isSafeInteger(size) ||
    size < 2
  ) {
    throw new Error('Expected balanced:36, balanced (>256), wide, wide-star, flat or star');
  }

  const containers = [{ id: 'R', parentId: null }];
  const wide = shape.startsWith('wide');
  const nodes = Array.from({ length: size }, (_, i) => {
    const containerId = wide ? 'c' + i : 'R';
    if (wide) {
      containers.push({ id: containerId, parentId: 'R' });
    }
    return i
      ? { id: 'n' + i, containerId }
      : {
          id: 'n0',
          containerId,
          footprint: [32, 32],
          heightEnvelope: 64,
          attributes: { metric: 1 },
        };
  });
  const edges = [];
  if (shape.endsWith('star')) {
    const source = { entityId: 'n0' };
    for (let i = 1; i < size; i++) {
      edges.push({
        id: 'e' + i,
        source,
        target: { entityId: nodes[size - i].id },
        directed: true,
        weight: 1 + (i % 3),
      });
    }
  }
  return { containers, nodes, landmarks: [], edges };
}
