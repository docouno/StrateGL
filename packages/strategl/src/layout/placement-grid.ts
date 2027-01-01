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
  return Object.freeze({ explicitContainerId, localU: u - origin.u, localV: v - origin.v });
}

export function worldPoint(origin: Point, slot: NodeSlot): Point {
  return { u: origin.u + slot.localU, v: origin.v + slot.localV };
}

export function slotIndex(field: Field, slot: NodeSlot): number {
  const point = worldPoint(field.origin, slot);
  return Number.isSafeInteger(point.u) && Number.isSafeInteger(point.v)
    ? routingSlot(field.grid, point.u, point.v)
    : -1;
}

export interface PlacementGrid {
  readonly fields: ReadonlyMap<string, Field>;
  isNode(this: void, nodeId: string): boolean;
  original(this: void, nodeId: string): NodeSlot | null;
  source(this: void, nodeId: string): 'invalid' | 'unknown' | 'unsupported' | null;
}

/** Index only actual objects. Grid reserves can be much larger than the population. */
export function indexPlacement(validated: ValidatedSnapshotStructure): PlacementGrid {
  const { captured, targets, routing } = validated;
  check(!!captured && !!targets && !!routing, 'Placement requires a resident grid');
  const { slots, nodeCount, containerCount } = targets;
  const fields = new Map<string, Field>();
  const base = new Array<NodeSlot | null>(nodeCount + captured.landmarks.length).fill(null);
  for (const { logicalContainerId, grid } of captured.leaves) {
    if (grid) {
      const { u, v } = routing.ends.get(logicalContainerId)!;
      fields.set(logicalContainerId, { origin: { u, v }, grid, occupied: new Map() });
    }
  }
  for (let rank = 0; rank < base.length; rank++) {
    const row = rank < nodeCount ? captured.nodes[rank]! : captured.landmarks[rank - nodeCount]!;
    const end = routing.ends.get(row.id)!;
    if (end.spanU === 1 && end.spanV === 1) {
      const field = fields.get(row.containerId)!;
      base[rank] = localSlot(row.containerId, field.origin, end.u, end.v);
      field.occupied.set(routingSlot(field.grid, end.u, end.v), row.id);
    }
  }

  function isNode(nodeId: string): boolean {
    const index = slots.get(nodeId);
    return index !== undefined && index >= containerCount && index < containerCount + nodeCount;
  }

  function original(nodeId: string): NodeSlot | null {
    const index = slots.get(nodeId);
    return index === undefined ? null : (base[index - containerCount] ?? null);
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
    return rank >= 0 && rank < nodeCount && base[rank] ? null : 'unsupported';
  }

  return { fields, isNode, original, source };
}
