import { boundary } from '../layout/grid.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SpatialIndex } from '../layout/spatial-index.js';
import { queryFrustumChunks } from '../viewport/frustum.js';

const KINDS = ['nodes', 'landmarks'] as const;

function overlaps(chunk: Chunk, minU: number, minV: number, spanU: number, spanV: number) {
  for (const kind of KINDS) {
    const rows = chunk[kind];
    for (let i = 0; i < rows.entityIndex.length; i++) {
      const du = rows.u[i]! - minU;
      const dv = rows.v[i]! - minV;
      if (du < spanU && dv < spanV && du > -rows.spanU[i]! && dv > -rows.spanV[i]!) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Chunks normally batch independently. Only footprints protruding into a
 * different chunk can compete for the same plan pixels across origins.
 * Find those conflicts once at preparation, before splitting source ranges.
 */
export function orderedPlanChunks(snapshot: SceneSnapshot, index: SpatialIndex): Uint8Array {
  const ordered = new Uint8Array(snapshot.chunks.length);
  const options = { out: [] as number[] };
  const query = {
    mode: 'plan' as const,
    zoom: 1,
    centerU: 0,
    centerV: 0,
    widthCss: 0,
    heightCss: 0,
  };
  snapshot.chunks.forEach((chunk, ci) => {
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    const width = boundary(snapshot.origin.u, chunk.cellU + 1) - ou;
    const depth = boundary(snapshot.origin.v, chunk.cellV + 1) - ov;
    for (const kind of KINDS) {
      const rows = chunk[kind];
      for (let i = 0; i < rows.entityIndex.length; i++) {
        if (i > 0 && rows.entityIndex[i]! < rows.entityIndex[i - 1]!) {
          ordered[ci] = 1;
        }
        const u = rows.u[i]!;
        const v = rows.v[i]!;
        const spanU = rows.spanU[i]!;
        const spanV = rows.spanV[i]!;
        if (u >= 0 && v >= 0 && u + spanU <= width && v + spanV <= depth) {
          continue;
        }
        query.centerU = ou + (u + spanU / 2);
        query.centerV = ov + (v + spanV / 2);
        query.widthCss = spanU;
        query.heightCss = spanV;
        for (const other of queryFrustumChunks(index, query, options)) {
          if (other === ci || (ordered[ci] && ordered[other])) {
            continue;
          }
          const target = snapshot.chunks[other]!;
          const localU = ou - target.origin[0]! + u;
          const localV = ov - target.origin[1]! + v;
          if (overlaps(target, localU, localV, spanU, spanV)) {
            ordered[ci] = ordered[other] = 1;
          }
        }
      }
    }
  });
  return ordered;
}
