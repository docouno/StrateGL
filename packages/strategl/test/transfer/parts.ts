import { check, isAttachedArrayBuffer, typedArrayBuffer } from '../../src/guards.js';
import { pick } from '../../src/interaction/pick.js';
import type { PackedFragment, SceneSnapshot, SpatialIndex } from '../../src/layout.js';
import type { OverviewIndex } from '../../src/layout/overview-index.js';
import { RUN_STRIDE, type SummaryRegion } from '../../src/layout/summary.js';
import type { ViewMode } from '../../src/viewport/geometry.js';
import { compileWorldPack } from '../../src/world/compile.js';
import { Prisms } from '../../src/world/prisms.js';
import type { AssemblySilhouette } from '../../src/world/types.js';

export const world = compileWorldPack(Prisms);
export const dataset = 'adjacent';
export const geometryRevision = 7;

export interface Overview {
  id: 'overview';
  data: {
    ground: readonly PackedFragment[];
    regions: readonly SummaryRegion[];
    silhouettes: readonly (AssemblySilhouette | null)[];
    links: readonly ('A' | 'B')[];
  };
  index: OverviewIndex;
}

export interface Detail {
  id: 'A' | 'B';
  data: { snapshot: SceneSnapshot; parentId: string | null; spatialHostId: string };
  index: SpatialIndex;
}

export type Part = Overview | Detail;
export interface Request {
  dataset: string;
  id: Part['id'];
  geometryRevision: number;
}

export function builds(): number {
  return (globalThis as { treeBuilds?: number }).treeBuilds ?? 0;
}

export function buffers(value: unknown, found = new Set<ArrayBuffer>()) {
  if (value instanceof ArrayBuffer) {
    check(isAttachedArrayBuffer(value), 'Detached buffer');
    found.add(value);
  } else if (ArrayBuffer.isView(value)) {
    buffers(typedArrayBuffer(value), found);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      buffers(child, found);
    }
  }
  return found;
}

function size(value: unknown) {
  const found = buffers(value);
  let bytes = 0;
  for (const buffer of found) {
    bytes += buffer.byteLength;
  }
  return { buffers: found.size, bytes };
}

export function measureBuffers(part: { data: unknown; index: unknown }) {
  const data = size(part.data);
  const index = size(part.index);
  const total = size(part);
  check(total.buffers === data.buffers + index.buffers, 'Shared data and index buffers');
  return { data, index, total };
}

export function measure(part: Part) {
  const sizes = measureBuffers(part);
  if (part.id !== 'overview') {
    const { nodes, fragments, chunks } = part.data.snapshot;
    const ground = chunks.reduce((n, chunk) => n + chunk.ground.fragmentIndex.length, 0);
    return { ...sizes, nodes: nodes.length, fragments: fragments.length, ground };
  }
  const { regions, ground } = part.data;
  const cells = regions.flatMap((region) => region.cells);
  const runs = cells.reduce((n, cell) => n + cell.runs.length / RUN_STRIDE, 0);
  return {
    ...sizes,
    ground: ground.length,
    regions: regions.length,
    peaks: regions.filter((region) => region.peak).length,
    cells: cells.length,
    runs,
  };
}

export function screen(mode: ViewMode, u: number, v: number, z: number) {
  const camera = { mode, centerU: 11, centerV: 14, widthCss: 800, heightCss: 600, zoom: 16 };
  const x = u - camera.centerU;
  const y = v - camera.centerV;
  return {
    camera,
    xCss: 400 + (mode === 'plan' ? 16 * x : 8 * (x - y)),
    yCss: 300 + (mode === 'plan' ? 16 * y : 8 * ((x + y) / 2 - Math.sqrt(1.5) * z)),
  };
}

export function detailHits({ id, data, index }: Detail) {
  const points =
    id === 'A'
      ? ([
          [4.5, 19.5, 3.98],
          [10.5, 19.5, 0.36],
          [17.5, 19.5, 0.36],
        ] as const)
      : ([
          [3.5, 3.5, 2.985],
          [9.5, 3.5, 0.36],
        ] as const);
  return (['plan', 'isometric'] as const).flatMap((mode) =>
    points.map(([u, v, z]) =>
      pick({ snapshot: data.snapshot, index, world, ...screen(mode, u, v, z) }),
    ),
  );
}

export function indexBuffer(part: Part): ArrayBuffer {
  return part.id === 'overview' ? part.index.boxes.buffer : part.index.buffer;
}

// Structured cloning preserves shared references in a single message. Use that
// identity as a test-only receipt tying the data and buffer to this exact request.
export interface Delivery {
  part: Part;
  receipt: Request & { data: Part['data']; indexBuffer: ArrayBuffer };
  sent: ReturnType<typeof measure>;
  before: ReturnType<typeof detailHits>;
}

export function verify({ part, receipt, sent }: Delivery, expected: Request): void {
  check(
    receipt.dataset === expected.dataset &&
      receipt.geometryRevision === expected.geometryRevision &&
      receipt.id === expected.id &&
      part.id === expected.id &&
      receipt.indexBuffer === indexBuffer(part) &&
      receipt.data === part.data &&
      part.index.geometryRevision === expected.geometryRevision,
    'Wrong delivery',
  );
  check(JSON.stringify(measure(part)) === JSON.stringify(sent), 'Delivery sizes changed');
}

export function rejects(run: () => void, message: string): void {
  try {
    run();
  } catch (error) {
    if (error instanceof Error && error.message.includes(message)) {
      return;
    }
    throw error;
  }
  throw new Error('Expected rejection: ' + message);
}
