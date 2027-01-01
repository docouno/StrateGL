import { check, isBufferAttached, isBufferList, typedArrayLength } from '../guards.js';
import { objectColumnPool, type ObjectColumns } from './columns.js';
import { cellAt, local } from './grid.js';
import type { RowAddress } from './handle.js';
import type { Point, Port } from './model.js';
import type { PlacementModel } from './placement.js';
import type { Chunk } from './snapshot.js';
import {
  buildSpatialIndexFromStructure,
  createSpatialEditor,
  type SpatialIndex,
} from './spatial-index.js';
import { drain } from './steps.js';
import type {
  CapturedSnapshot,
  ValidatedSnapshotStructure,
  ValidatedTargetData,
} from './validate-snapshot.js';

export interface PlacementGeometryEdit {
  readonly moved: ReadonlyMap<number, Point>;
  readonly chunks: ReadonlyMap<number, Chunk>;
  /** All objects on the new pages, including rows that only changed their ordinal. */
  readonly addresses: ReadonlyMap<number, RowAddress>;
  commit(): void;
}

export interface PlacementGeometry {
  readonly snapshot: CapturedSnapshot;
  readonly targets: ValidatedTargetData;
  readonly index: SpatialIndex;
  prepare(positions: ReadonlyMap<string, Point>): PlacementGeometryEdit;
}

const DETACHED = 'Invalid or detached snapshot chunk';

function independentPools(
  columns: readonly (ArrayBuffer | readonly ArrayBuffer[])[],
  fieldCount: number,
): boolean {
  const pools = new Set<ArrayBuffer>();
  for (const entry of columns) {
    if (isBufferList(entry)) {
      for (const buffer of entry) {
        pools.add(buffer);
      }
    } else {
      pools.add(entry);
    }
    if (pools.size > fieldCount) {
      return true;
    }
  }
  return false;
}

// Borrow pooled geometry, including layouts with one shared buffer per column.
// A host can also supply separate transferable buffers for every chunk. Give
// those installations bounded pools so selection checks never scale with rows.
function workingTables(captured: CapturedSnapshot, base: ValidatedTargetData) {
  const chunks = captured.chunks.slice();
  const targets = {
    ...base,
    base,
    entityChunks: base.entityChunks.slice(),
    entityRows: base.entityRows.slice(),
    chunkNodeCounts: base.chunkNodeCounts.slice(),
    chunkNodes: base.chunkNodes.slice(),
    chunkNodeBuffers: base.chunkNodeBuffers.slice(),
    fragmentMinChunk: base.fragmentMinChunk.slice(),
    fragmentMaxChunk: base.fragmentMaxChunk.slice(),
  };
  if (independentPools(base.chunkOriginBuffers, 1)) {
    const pool = new Float64Array(chunks.length * 3);
    const origins: Float64Array<ArrayBuffer>[] = [];
    const buffers: ArrayBuffer[] = [];
    for (const [ci, chunk] of chunks.entries()) {
      pool.set(chunk.origin, ci * 3);
      const origin = pool.subarray(ci * 3, ci * 3 + 3);
      origins.push(origin);
      buffers.push(pool.buffer);
      chunks[ci] = { ...chunk, origin };
    }
    targets.chunkOrigins = origins;
    targets.chunkOriginBuffers = buffers;
  }
  for (const kind of ['nodes', 'landmarks'] as const) {
    const nodes = kind === 'nodes';
    const keys = Object.keys(chunks[0]![kind]) as (keyof ObjectColumns)[];
    const buffers = nodes ? base.chunkNodeBuffers : base.chunkLandmarkBuffers;
    if (!independentPools(buffers, keys.length)) {
      continue;
    }
    const pool = objectColumnPool(captured[kind].length);
    const tables: (ObjectColumns | null)[] = [];
    const owners: ArrayBuffer[] = [];
    let start = 0;
    for (const [ci, chunk] of chunks.entries()) {
      const current = chunk[kind];
      const count = typedArrayLength(current.entityIndex);
      for (const key of keys) {
        pool.full[key].set(current[key], start);
      }
      const table = pool.slice(start, start + count);
      start += count;
      tables.push(count ? table : null);
      owners.push(pool.full.entityIndex.buffer);
      chunks[ci] = { ...chunk, [kind]: table };
    }
    if (nodes) {
      targets.chunkNodes = tables;
      targets.chunkNodeBuffers = owners;
    } else {
      targets.chunkLandmarks = tables;
      targets.chunkLandmarkBuffers = owners;
    }
  }
  return { chunks, targets };
}

type VisitMoves = (visit: (rank: number, point: Point) => void) => void;

// A row stores only Float32 height. Keep the original Float64 chunk top for
// every possible owner, including ties. Under a taller neighbor the exact
// height is lost, so cover the midpoint to the next Float32 (also subnormals).
// Validation bounds port Z by both the chunk top and the same rounding interval.
function rowTop(height: number, ceiling: number, ports: readonly Port[]): number {
  if (Math.fround(ceiling) === height) {
    return ceiling;
  }
  if (height === 0) {
    // Positive envelopes cannot collapse to zero, but a tiny port can round to it.
    let top = 0;
    for (const port of ports) {
      top = Math.max(top, port.z);
    }
    return top;
  }
  const exponent = Math.max(-126, Math.floor(Math.log2(height)));
  return height + 2 ** (exponent - 24);
}

/** Input positions have already passed placement policy and occupancy checks.
 * No writable row or index section is shared with the host. */
export function createPlacementGeometry(
  validated: ValidatedSnapshotStructure,
  placement: Pick<PlacementModel, 'forEachPosition'>,
): PlacementGeometry {
  const { captured, targets: base } = validated;
  check(!!captured && !!base && captured.leaves.length > 0, 'Expected a validated placement grid');
  const { chunks, targets } = workingTables(captured, base);
  const snapshot = { ...captured, chunks };
  const original = captured.chunks;
  const {
    entityChunks,
    entityRows,
    chunkNodeCounts,
    chunkNodes,
    chunkNodeBuffers,
    fragmentMinChunk,
    fragmentMaxChunk,
  } = targets;

  // The checked routing root covers a complete rectangle in (cellU, cellV) order.
  const stride = chunks.at(-1)!.cellV + 1;
  function chunkAt({ u, v }: Point): number {
    return cellAt(u, snapshot.origin.u) * stride + cellAt(v, snapshot.origin.v);
  }

  // Every fragment port belongs to the first ground cell, even on a remote face.
  const fixedTops = new Float64Array(chunks.length);
  for (const fragment of snapshot.fragments) {
    if (fragment.ports?.length) {
      const ci = chunkAt(fragment);
      for (const port of fragment.ports) {
        fixedTops[ci] = Math.max(fixedTops[ci]!, port.z);
      }
    }
  }
  const nodeTops = new Float64Array(targets.nodeCount);
  for (const [ci, chunk] of chunks.entries()) {
    for (const kind of ['nodes', 'landmarks'] as const) {
      const { entityIndex, heightEnvelope } = chunk[kind];
      for (let row = 0, count = typedArrayLength(entityIndex); row < count; row++) {
        const rank = entityIndex[row]!;
        const top = rowTop(
          heightEnvelope[row]!,
          chunk.bounds.maxHeightZ,
          snapshot[kind][rank]!.ports,
        );
        if (kind === 'nodes') {
          nodeTops[rank] = top;
        } else {
          fixedTops[ci] = Math.max(fixedTops[ci]!, top);
        }
      }
    }
  }

  function repack(visitMoves: VisitMoves): Map<number, Chunk> {
    const changes = new Map<number, Map<number, Point | null>>();
    function at(ci: number) {
      let moves = changes.get(ci);
      if (!moves) {
        check(
          isBufferAttached(targets.chunkOriginBuffers[ci]!) &&
            isBufferAttached(chunkNodeBuffers[ci]!) &&
            isBufferAttached(targets.chunkLandmarkBuffers[ci]!),
          DETACHED,
        );
        moves = new Map();
        changes.set(ci, moves);
      }
      return moves;
    }
    visitMoves((rank, point) => {
      at(entityChunks[rank]!).set(rank, null);
      at(chunkAt(point)).set(rank, point);
    });
    const updated = new Map<number, Chunk>();
    for (const [ci, moves] of changes) {
      const old = chunks[ci]!;
      const ranks: number[] = [];
      for (let row = 0; row < chunkNodeCounts[ci]!; row++) {
        const rank = old.nodes.entityIndex[row]!;
        if (!moves.has(rank)) {
          ranks.push(rank);
        }
      }
      for (const [rank, point] of moves) {
        if (point) {
          ranks.push(rank);
        }
      }
      ranks.sort((a, b) => a - b);
      const nodes = objectColumnPool(ranks.length).full;
      let originalMembers = ranks.length === targets.base.chunkNodeCounts[ci];
      let maxHeightZ = fixedTops[ci]!;
      for (const [row, rank] of ranks.entries()) {
        const columns = chunkNodes[entityChunks[rank]!]!;
        const source = entityRows[rank]!;
        const point = moves.get(rank);
        nodes.entityIndex[row] = rank;
        nodes.fragmentIndex[row] = columns.fragmentIndex[source]!;
        nodes.u[row] = point ? local(point.u, old.origin[0]!) : columns.u[source]!;
        nodes.v[row] = point ? local(point.v, old.origin[1]!) : columns.v[source]!;
        nodes.baseZ[row] = columns.baseZ[source]!;
        nodes.spanU[row] = columns.spanU[source]!;
        nodes.spanV[row] = columns.spanV[source]!;
        nodes.heightEnvelope[row] = columns.heightEnvelope[source]!;
        originalMembers &&= targets.base.entityChunks[rank] === ci;
        maxHeightZ = Math.max(maxHeightZ, nodeTops[rank]!);
      }

      // Integer 1x1 footprints fit inside their ground cell in both axes.
      // Reuse even a deliberately padded source bound when its members return.
      const bounds = originalMembers ? original[ci]!.bounds : { ...old.bounds, maxHeightZ };
      updated.set(ci, { ...old, nodes, bounds });
    }
    return updated;
  }

  function publish(ci: number, chunk: Chunk): void {
    const { nodes } = chunk;
    const count = nodes.entityIndex.length;
    chunks[ci] = chunk;
    chunkNodeCounts[ci] = count;
    chunkNodes[ci] = count ? nodes : null;
    chunkNodeBuffers[ci] = nodes.entityIndex.buffer;
    for (let row = 0; row < count; row++) {
      const rank = nodes.entityIndex[row]!;
      entityChunks[rank] = ci;
      entityRows[rank] = row;
      const fi = nodes.fragmentIndex[row]!;
      if (ci < fragmentMinChunk[fi]!) {
        fragmentMinChunk[fi] = ci;
      }
      if (ci > fragmentMaxChunk[fi]!) {
        fragmentMaxChunk[fi] = ci;
      }
    }
  }

  // Apply all changes to one captured baseline before building any index or pages.
  const initial = repack((visit) => {
    placement.forEachPosition((id, point) => {
      const rank = targets.slots.get(id)! - targets.containerCount;
      const ci = entityChunks[rank]!;
      const row = entityRows[rank]!;
      const origin = targets.chunkOrigins[ci]!;
      const cols = chunkNodes[ci]!;
      if (point.u !== origin[0]! + cols.u[row]! || point.v !== origin[1]! + cols.v[row]!) {
        visit(rank, point);
      }
    });
  });
  const chunkBounds = initial.size ? validated.chunkBounds.slice() : validated.chunkBounds;
  for (const [ci, chunk] of initial) {
    publish(ci, chunk);
    chunkBounds[ci * 6 + 5] = chunk.bounds.maxHeightZ;
  }
  const index = drain(buildSpatialIndexFromStructure({ ...validated, ...targets, chunkBounds }));
  const prepareSection = createSpatialEditor(index);
  return {
    snapshot,
    targets,
    index,
    prepare(positions) {
      const moved = new Map<number, Point>();
      const changed = repack((visit) => {
        for (const [id, point] of positions) {
          const rank = targets.slots.get(id)! - targets.containerCount;
          moved.set(rank, point);
          visit(rank, point);
        }
      });
      const sections: (() => void)[] = [];
      const addresses = new Map<number, RowAddress>();
      for (const [ci, chunk] of changed) {
        sections.push(prepareSection(ci, chunk));
        const ids = chunk.nodes.entityIndex;
        for (let row = 0, count = typedArrayLength(ids); row < count; row++) {
          addresses.set(ids[row]!, { chunk: ci, kind: 'nodes', row });
        }
      }
      return {
        moved,
        chunks: changed,
        addresses,
        commit() {
          for (const [ci, chunk] of changed) {
            publish(ci, chunk);
          }
          for (const apply of sections) {
            apply();
          }
        },
      };
    },
  };
}
