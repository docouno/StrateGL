import { copyAttributeSteps } from './attributes.js';
import type { Attributes, Edge, EdgeEnd, LayoutGraph, Port } from './model.js';
import {
  indexPortSteps,
  portNameSteps,
  ReadBudget,
  readRow,
  uint32,
  unique,
} from './validation.js';

const DIRECTED = 1;
const WEIGHTED = 2;

interface Detail {
  readonly metadata: Attributes | undefined;
  readonly sourcePortId: string | undefined;
  readonly targetPortId: string | undefined;
}

/** Endpoints refer to nodes, landmarks and then containers, all in source order. */
export interface GraphEdges {
  readonly from: Uint32Array<ArrayBuffer>;
  readonly to: Uint32Array<ArrayBuffer>;
  readonly weights: Float64Array<ArrayBuffer>;
  /** Only the owner of the source rows materializes them at the end. */
  readonly rows?: {
    readonly ids: string[];
    readonly flags: Uint8Array<ArrayBuffer>;
    readonly details: Map<number, Detail>;
    decoded?: Edge[];
  };
}

/** Fixed-size tables keep four-byte ranks instead of two large string maps.
 * Compare full IDs even on a hash match. Spill unusually long probe chains. */
export class Ranks {
  readonly slots: Uint32Array;
  readonly mask: number;
  readonly spill: Map<string, number> = new Map();
  constructor(readonly ids: string[]) {
    const size = 2 ** Math.ceil(Math.log2(Math.max(1, ids.length * 2)));
    this.slots = new Uint32Array(size);
    this.mask = size - 1;
  }

  private slot(id: string): number {
    // Let the native map handle long keys instead of scanning a hub ID on every edge.
    const len = id.length;
    if (len > 128) {
      return -1;
    }
    let hash = 2166136261;
    for (let i = 0; i < len; i++) {
      hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
    }
    const { slots, mask, ids } = this;
    for (let i = 0; i < 16; i++) {
      const index = (hash + i) & mask;
      const value = slots[index]!;
      if (!value || ids[value - 1] === id) {
        return index;
      }
    }
    return -1;
  }

  get(id: string): number | undefined {
    if (typeof id !== 'string') {
      return undefined;
    }
    const len = id.length;
    if (len <= 128) {
      let hash = 2166136261;
      for (let i = 0; i < len; i++) {
        hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
      }
      const { slots, mask, ids } = this;
      for (let i = 0; i < 16; i++) {
        const value = slots[(hash + i) & mask]!;
        if (!value) {
          return undefined;
        }
        if (ids[value - 1] === id) {
          return value - 1;
        }
      }
    }
    return this.spill.get(id);
  }

  add(id: string, rank: number, field: string): void {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`Invalid ${field}: expected a nonempty ID`);
    }
    const len = id.length;
    if (len <= 128) {
      let hash = 2166136261;
      for (let i = 0; i < len; i++) {
        hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
      }
      const { slots, mask, ids } = this;
      for (let i = 0; i < 16; i++) {
        const index = (hash + i) & mask;
        const value = slots[index]!;
        if (!value) {
          slots[index] = rank + 1;
          ids[rank] = id;
          return;
        }
        if (ids[value - 1] === id) {
          throw new Error('Duplicate ' + field + ': ' + id);
        }
      }
    }
    unique(this.spill, id, rank, field);
    this.ids[rank] = id;
  }
}

/** Validate IDs and references once, before placement. */
export function* encodeEdges(
  graph: LayoutGraph,
  budget: ReadBudget = new ReadBudget(),
): Generator<void, GraphEdges> {
  const { nodes, landmarks, containers, edges } = graph;
  const tables = { nodes, landmarks, containers, edges };
  for (const key of ['nodes', 'landmarks', 'containers', 'edges'] as const) {
    if (!Array.isArray(tables[key])) {
      throw new Error('Invalid table: ' + key);
    }
  }
  uint32(nodes.length + landmarks.length + containers.length, 'entity count');
  const ranks = new Ranks(new Array<string>(nodes.length + landmarks.length + containers.length));
  const ports = new Map<number, Map<string, Port>>();
  const size = edges.length;
  type Owner = Pick<LayoutGraph['nodes'][number], 'id' | 'ports' | 'footprint' | 'heightEnvelope'>;
  for (const key of ['containers', 'nodes', 'landmarks'] as const) {
    const rows = tables[key];
    const start =
      key === 'containers' ? nodes.length + landmarks.length : key === 'nodes' ? 0 : nodes.length;
    for (let i = 0; i < rows.length; i++) {
      if (budget.spent()) {
        yield;
      }
      const row = readRow<Owner>(rows, i, key);
      const { id, ports: names } = row;
      ranks.add(id, start + i, key === 'containers' ? 'container.id' : 'entity ID');
      if (names !== undefined) {
        // Check the whole object volume here. Container spans depend on placement.
        let byId: Map<string, Port>;
        if (key === 'containers') {
          byId = yield* portNameSteps(names, id, budget);
        } else {
          const { footprint, heightEnvelope = 1 } = row;
          byId = yield* indexPortSteps(
            names,
            footprint?.[0] ?? 1,
            footprint?.[1] ?? 1,
            id,
            budget,
            heightEnvelope,
          );
        }
        if (size && byId.size) {
          ports.set(start + i, byId);
        }
      }
    }
  }

  function endpoint(
    end: EdgeEnd,
    id: string,
    field: string,
    column: Uint32Array,
    index: number,
  ): string | undefined {
    if (!end || typeof end !== 'object') {
      throw new Error(`Invalid edge endpoint ${field} of ${id}`);
    }
    const { entityId, portId } = end;
    const rank = ranks.get(entityId);
    if (rank === undefined || (portId !== undefined && !ports.get(rank)?.has(portId))) {
      throw new Error(`Unknown edge endpoint ${field} of ${id}`);
    }
    column[index] = rank;
    return portId;
  }

  const ids = new Array<string>(size);
  const from = new Uint32Array(size);
  const to = new Uint32Array(size);
  const flags = new Uint8Array(size);
  const weights = new Float64Array(size);
  const details = new Map<number, Detail>();
  const seen = new Ranks(ids);
  for (let i = 0; i < size; i++) {
    if (budget.spent()) {
      yield;
    }
    const edge = readRow(edges, i, 'edges');
    const { id, directed, source, target, weight, metadata } = edge;
    seen.add(id, i, 'edge.id');
    if (typeof directed !== 'boolean') {
      throw new Error('Invalid directed flag: ' + id);
    }
    if (weight !== undefined && (!Number.isFinite(weight) || weight < 0)) {
      throw new Error('Invalid edge weight: ' + id);
    }

    const sourcePortId = endpoint(source, id, 'source', from, i);
    const targetPortId = endpoint(target, id, 'target', to, i);
    weights[i] = weight ?? 1;
    flags[i] = (directed ? DIRECTED : 0) | (weight === undefined ? 0 : WEIGHTED);
    if (sourcePortId !== undefined || targetPortId !== undefined || metadata !== undefined) {
      details.set(i, {
        sourcePortId,
        targetPortId,
        metadata:
          metadata === undefined ? undefined : yield* copyAttributeSteps(metadata, true, budget),
      });
    }
  }
  return { from, to, weights, rows: { ids, flags, details } };
}

export function* decodeEdges(
  { rows, from, to, weights }: GraphEdges,
  { nodes, landmarks, containers }: Omit<LayoutGraph, 'edges'>,
): Generator<void, Edge[]> {
  if (!rows) {
    return [];
  }
  if (rows.decoded) {
    return rows.decoded;
  }
  const { ids, flags, details } = rows;
  function endpoint(rank: number, portId?: string): EdgeEnd {
    const i = rank - nodes.length;
    const entityId = (
      i < 0
        ? nodes[rank]!
        : i < landmarks.length
          ? landmarks[i]!
          : containers[i - landmarks.length]!
    ).id;
    return portId === undefined ? { entityId } : { entityId, portId };
  }
  const edges = new Array<Edge>(ids.length);
  for (let i = 0; i < edges.length; i++) {
    if ((i & 2047) === 2047) {
      yield;
    }
    const detail = details.get(i);
    edges[i] = {
      id: ids[i]!,
      source: endpoint(from[i]!, detail?.sourcePortId),
      target: endpoint(to[i]!, detail?.targetPortId),
      directed: !!(flags[i]! & DIRECTED),
      ...(flags[i]! & WEIGHTED ? { weight: weights[i]! } : {}),
      ...(detail?.metadata === undefined ? {} : { metadata: detail.metadata }),
    };
  }
  rows.decoded = edges;
  return edges;
}
