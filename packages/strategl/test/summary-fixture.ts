import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type PyramidOptions,
  type PyramidPart,
} from '../src/layout.js';

export function summaryGraph(): LayoutGraph {
  return {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'A2', parentId: 'A' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: Array.from({ length: 36 }, (_, i) => ({
      id: 'n' + i,
      containerId: i < 9 ? 'A1' : i < 12 ? 'A2' : 'B',
      heightEnvelope: i === 0 ? 4 : i === 9 || i === 12 ? 3 : 1,
      attributes: { metric: [0, 9, 12].includes(i) ? 1 : 0 },
    })),
    landmarks: [],
    edges: [],
  };
}

export function broad(count: number, taller = 0): LayoutGraph {
  const root = { id: 'R', parentId: null };
  const children = Array.from({ length: count }, (_, i) => ({ id: 'c' + i, parentId: 'R' }));
  return {
    containers: [root, ...children],
    nodes: [...children, root].flatMap(({ id }, i) =>
      Array.from({ length: i < taller || (taller > 0 && id === root.id) ? 3 : 1 }, (_, j) => ({
        id: id + '-' + j,
        containerId: id,
        heightEnvelope: i === 0 ? 8 : id === root.id ? 1 : 4,
      })),
    ),
    landmarks: [],
    edges: [],
  };
}

export function packets(
  graph: LayoutGraph,
  labelFor?: PyramidOptions['labelFor'],
  origin = { u: 1_000_000, v: -1_000_000 },
) {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(
    graph,
    { limits, version, layout: { origin }, ...(labelFor && { labelFor }) },
    (ref, buffer) => {
      buffers.set(ref.partId, buffer);
    },
  );
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const parts = new Map<number, PyramidPart>([[ref.partId, root]]);
  for (const packet of parts.values()) {
    for (const entry of packet.children) {
      const id = entry.ref.partId;
      parts.set(id, openPyramidPart(buffers.get(id)!, { kind: 'child', entry }, limits));
    }
  }
  return { root, parts };
}
