import { check } from '../../src/guards.js';
import { pick } from '../../src/interaction/pick.js';
import type { PyramidPart } from '../../src/layout.js';
import { samePyramidVersion } from '../../src/layout/pyramid-format.js';
import { createViewportCamera } from '../../src/viewport/camera.js';
import { compileWorldPack } from '../../src/world/compile.js';
import { Prisms } from '../../src/world/prisms.js';

const world = compileWorldPack(Prisms);
export const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
export const version = {
  source: 'adjacent',
  view: 'prisms',
  data: '1',
  access: 'all',
  layout: '1',
};

export function builds(): number {
  return (globalThis as { treeBuilds?: number }).treeBuilds ?? 0;
}

export interface Receipt {
  readonly partId: number;
  readonly sentBytes: number;
  readonly detached: boolean;
  readonly builds: number;
  readonly hits: string[];
}

// Run the same independent rays before delivery and after transfer. Only the
// requested expansion is present, even when the object belongs to a deeper owner.
export function probe(part: PyramidPart): string[] {
  const ids: string[] = [];
  const { partId } = part.ref;
  for (const mode of ['plan', 'isometric'] as const) {
    const camera = createViewportCamera({
      mode,
      centerU: 11,
      centerV: 14,
      widthCss: 800,
      heightCss: 600,
      zoom: 16,
    });
    function expect(id: string, owner: string, u: number, v: number, z: number) {
      const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
      const hit = pick({ part, world, camera, xCss: x, yCss: y });
      const point = hit.worldPoint;
      check(
        hit.storage === 'pyramid' &&
          hit.partId === partId &&
          samePyramidVersion(hit.version, version) &&
          hit.kind !== 'background' &&
          hit.id === id &&
          hit.fragmentId === 'p:' + owner &&
          !('fragmentIndex' in hit) &&
          (owner === id
            ? hit.kind === 'container'
            : hit.kind === 'node' &&
              hit.containerId === owner &&
              hit.address.partId === partId &&
              hit.address.source === (part.childCount ? 'peak' : 'object') &&
              samePyramidVersion(hit.address.version, version) &&
              (part.childCount
                ? part.children[hit.address.row]?.summary.peak?.id
                : part.objects[hit.address.row]?.id) === id) &&
          Math.abs(point.u - u) < 1e-6 &&
          Math.abs(point.v - v) < 1e-6 &&
          Math.abs(point.z - (mode === 'plan' ? 0 : z)) < 1e-6,
        mode + ' expected ' + id + ' at ' + [u, v, z].join() + ', got ' + JSON.stringify(hit),
      );
      ids.push(hit.id);
    }
    switch (part.summary.id) {
      case 'R':
        expect('n0', 'A1', 4.5, 19.5, 3.98);
        expect('n12', 'B', 3.5, 3.5, 2.985);
        expect('A', 'A', 10.5, 19.5, 0.885);
        expect('B', 'B', 9.5, 3.5, 0.36);
        expect('A', 'A', 7.5, 19.5, 0);
        expect('R', 'R', 5, 15, 0);
        if (mode === 'isometric') {
          expect('A', 'A', 7, 19.5, 0.18);
        }
        break;
      case 'B':
        expect('n12', 'B', 3.5, 3.5, 2.985);
        expect('n21', 'B', 9.5, 3.5, 0.36);
        break;
      case 'A':
        expect('n0', 'A1', 4.5, 19.5, 3.98);
        expect('A1', 'A1', 10.5, 19.5, 0.36);
        break;
      default:
        throw new Error('Unexpected delivery');
    }
  }
  return ids;
}
