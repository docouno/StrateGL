import type { LayoutGraph } from '../src/layout.js';
import type { SummaryRegion, SummaryShape } from '../src/layout/summary.js';

/** Send only the overview, keeping resident child links and source rows at the producer. */
export function regionShape(part: SummaryRegion): SummaryShape {
  return {
    count: part.count,
    occupiedArea: part.occupiedArea,
    density: part.density,
    heightSum: part.heightSum,
    meanHeight: part.meanHeight,
    peak: part.peak,
    bounds: part.bounds,
    id: part.id,
    fragment: part.fragment,
    fragmentIndex: part.fragmentIndex,
    kind: part.kind,
    level: part.level,
    tileU: part.tileU,
    tileV: part.tileV,
    extent: part.extent,
    cells: part.cells,
  };
}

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
