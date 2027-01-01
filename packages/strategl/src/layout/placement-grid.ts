import { check } from '../guards.js';
import type { LayoutLeaf, Point } from './model.js';
import { id, type NodeSlot } from './placement-state.js';
import { routingSlot } from './route-index.js';
import type { ValidatedSnapshotStructure } from './validate-snapshot.js';

export interface Field {
  readonly origin: Point;
  readonly grid: NonNullable<LayoutLeaf['grid']>;
  readonly occupied: Map<number, string>;
}

export function localSlot(
  explicitContainerId: string,
  origin: Point,
  u: number,
  v: number,
): NodeSlot {
  return Object.freeze({
    explicitContainerId,
    localU: u - origin.u || 0,
    localV: v - origin.v || 0,
  });
}

export function worldPoint(origin: Point, slot: NodeSlot): Point {
  return { u: origin.u + slot.localU, v: origin.v + slot.localV };
}

export function slotIndex(field: Field, slot: NodeSlot): number {
  const u = field.origin.u + slot.localU;
  const v = field.origin.v + slot.localV;
  return Number.isSafeInteger(u) && Number.isSafeInteger(v) ? routingSlot(field.grid, u, v) : -1;
}

export interface PlacementGrid {
  readonly fields: ReadonlyMap<string, Field>;
  isNode(this: void, nodeId: string): boolean;
  original(this: void, nodeId: string): NodeSlot | null;
  source(this: void, nodeId: string): 'invalid' | 'unknown' | 'unsupported' | null;
}

/** Index only actual objects. Grid reserves can be much larger than the population. */
export function indexPlacement(validated: ValidatedSnapshotStructure): PlacementGrid {
  const { captured, targets } = validated;
  check(
    !!captured && !!targets && captured.leaves.length > 0,
    'Placement requires a resident grid',
  );
  const { nodes, landmarks, leaves, fragments } = captured;
  const {
    slots,
    nodeCount,
    containerCount,
    primaryFragments,
    entityChunks,
    entityRows,
    chunkOrigins,
    chunkNodes,
    chunkLandmarks,
  } = targets;
  const total = nodeCount + landmarks.length;
  const fields = new Map<string, Field>();
  const coords = new Float64Array(total * 2);
  coords.fill(NaN);
  const base = new Array<NodeSlot | null>(total).fill(null);
  for (const { logicalContainerId, grid } of leaves) {
    if (grid) {
      const { u, v } = fragments[primaryFragments[slots.get(logicalContainerId)!]!]!;
      fields.set(logicalContainerId, { origin: { u, v }, grid, occupied: new Map() });
    }
  }
  for (let rank = 0; rank < total; rank++) {
    const chunkIndex = entityChunks[rank]!;
    const row = entityRows[rank]!;
    const cols = rank < nodeCount ? chunkNodes[chunkIndex]! : chunkLandmarks[chunkIndex]!;
    if (cols.spanU[row] === 1 && cols.spanV[row] === 1) {
      const entity = rank < nodeCount ? nodes[rank]! : landmarks[rank - nodeCount]!;
      const field = fields.get(entity.containerId)!;
      const origin = chunkOrigins[chunkIndex]!;
      const u = origin[0]! + cols.u[row]!;
      const v = origin[1]! + cols.v[row]!;
      coords[rank * 2] = u - field.origin.u;
      coords[rank * 2 + 1] = v - field.origin.v;
      field.occupied.set(routingSlot(field.grid, u, v), entity.id);
    }
  }

  function isNode(nodeId: string): boolean {
    const index = slots.get(nodeId);
    return index !== undefined && index >= containerCount && index < containerCount + nodeCount;
  }

  function original(nodeId: string): NodeSlot | null {
    const index = slots.get(nodeId);
    if (index === undefined) {
      return null;
    }
    const rank = index - containerCount;
    if (rank < 0 || rank >= total || Number.isNaN(coords[rank * 2]!)) {
      return null;
    }
    let slot = base[rank]!;
    if (!slot) {
      const entity = rank < nodeCount ? nodes[rank]! : landmarks[rank - nodeCount]!;
      slot = Object.freeze({
        explicitContainerId: entity.containerId,
        localU: coords[rank * 2]! || 0,
        localV: coords[rank * 2 + 1]! || 0,
      });
      base[rank] = slot;
    }
    return slot;
  }

  function source(nodeId: string): 'invalid' | 'unknown' | 'unsupported' | null {
    if (!id(nodeId)) {
      return 'invalid';
    }
    const index = slots.get(nodeId);
    if (index === undefined) {
      return 'unknown';
    }
    const rank = index - containerCount;
    return rank >= 0 && rank < nodeCount && !Number.isNaN(coords[rank * 2]!) ? null : 'unsupported';
  }

  return { fields, isNode, original, source };
}
