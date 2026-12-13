import { own } from '../guards.js';
import type { GraphEdges } from '../layout/edges.js';
import type { GraphInput } from '../layout/graph.js';
import type { LayoutGraph, Port } from '../layout/model.js';
import { checkId, ReadBudget, uint32 } from '../layout/validation.js';
import { silhouetteKeys } from '../world/compile.js';
import type { WorldPack } from '../world/types.js';

const sides: Port['side'][] = ['uMin', 'uMax', 'vMin', 'vMax'];

interface PortColumns {
  readonly ids: Uint32Array<ArrayBuffer>;
  readonly owners: Uint32Array<ArrayBuffer>;
  readonly sides: Uint8Array<ArrayBuffer>;
  readonly coordinates: Float64Array<ArrayBuffer>;
}

interface Channels {
  stage?: Float64Array<ArrayBuffer>;
  height?: Float64Array<ArrayBuffer>;
}

/** The worker only needs each ID once. References are source table offsets. */
export interface GraphColumns {
  readonly edges: Omit<GraphEdges, 'rows'>;
  readonly containers: string[];
  readonly parents: Uint32Array<ArrayBuffer>;
  readonly ids: string[];
  readonly owners: Uint32Array<ArrayBuffer>;
  readonly spans: Float64Array<ArrayBuffer>;
  readonly heights: Float64Array<ArrayBuffer>;
  /** Landmark kinds and port IDs share a dictionary across all owners. */
  readonly names: string[];
  readonly kinds?: Uint32Array<ArrayBuffer>;
  readonly ports: PortColumns | undefined;
  readonly channels: Channels;
}

export function* encodeInput(
  { nodes, landmarks, containers, edges }: GraphInput,
  worldPack: WorldPack,
): Generator<void, GraphColumns> {
  const keys = silhouetteKeys(worldPack);
  const size = nodes.length + landmarks.length;
  const containerIds = new Array<string>(containers.length);
  const parents = new Uint32Array(containers.length);
  const ranks = new Map<string, number>();
  let portCount = 0;
  for (let i = 0; i < containers.length; i++) {
    if ((i & 2047) === 2047) {
      yield;
    }
    const row = containers[i]!;
    containerIds[i] = row.id;
    ranks.set(row.id, i);
    portCount += row.ports?.length ?? 0;
  }
  function owner(id: string): number {
    const rank = ranks.get(id);
    if (rank === undefined) {
      throw new Error('Unknown container reference');
    }
    return rank;
  }
  const budget = new ReadBudget();
  const raised = new Map<number, Port>();
  const ids = new Array<string>(size);
  const owners = new Uint32Array(size);
  const spans = new Float64Array(size * 2);
  const heights = new Float64Array(size);
  const names: string[] = [];
  let nameRanks: Map<string, number> | undefined;
  function nameRank(name: string): number {
    nameRanks ??= new Map();
    const rank = nameRanks.get(name);
    if (rank !== undefined) {
      return rank;
    }
    nameRanks.set(name, names.length);
    return names.push(name) - 1;
  }
  const kinds = landmarks.length ? new Uint32Array(landmarks.length) : undefined;
  const channels: Channels = {};
  for (let i = 0; i < size; i++) {
    if (budget.spent()) {
      yield;
    }
    const row = i < nodes.length ? nodes[i]! : landmarks[i - nodes.length]!;
    const { id, containerId, footprint, heightEnvelope = 1 } = row;
    ids[i] = id;
    owners[i] = owner(containerId);
    spans[2 * i] = footprint?.[0] ?? 1;
    spans[2 * i + 1] = footprint?.[1] ?? 1;
    heights[i] = heightEnvelope;
    let kind: string | undefined;
    if (i >= nodes.length) {
      kind = landmarks[i - nodes.length]!.kind;
      checkId(kind, 'landmark.kind');
      kinds![i - nodes.length] = nameRank(kind);
    }
    // Direct group bounds use the packed Float32 envelope. Only a port
    // above that rounded height can increase the group's exact maximum.
    if (row.ports && heightEnvelope > Math.fround(heightEnvelope)) {
      let top = Math.fround(heightEnvelope);
      for (const port of row.ports) {
        if (budget.spent()) {
          yield;
        }
        if (port.z > top) {
          top = port.z;
          raised.set(i, port);
        }
      }
    }
    if (row.attributes !== undefined) {
      // Capture rejects nonfinite numbers, so NaN unambiguously means absent.
      const selected = kind === undefined ? keys.node : keys.landmark(kind);
      for (const { channel, attribute } of selected) {
        const value = own(row.attributes, attribute);
        if (typeof value === 'number') {
          const column = (channels[channel] ??= new Float64Array(size).fill(NaN));
          column[i] = value;
        }
      }
    }
  }
  portCount += raised.size;
  const ports: PortColumns | undefined = portCount
    ? {
        ids: new Uint32Array(uint32(portCount, 'port count')),
        owners: new Uint32Array(portCount),
        sides: new Uint8Array(portCount),
        coordinates: new Float64Array(3 * portCount),
      }
    : undefined;
  let at = 0;
  function appendPort(columns: PortColumns, rank: number, port: Port): void {
    const { u, v, z } = port;
    const side = sides.indexOf(port.side);
    // Reject invalid fields before typed array writes can coerce them.
    // The layout checks container coordinates against the computed spans.
    if (side < 0 || !Number.isFinite(u) || !Number.isFinite(v) || !Number.isFinite(z)) {
      const id = rank < size ? ids[rank] : containerIds[rank - size];
      throw new Error(`Invalid coordinates or side of port ${id}/${port.id}`);
    }
    columns.ids[at] = nameRank(port.id);
    columns.owners[at] = rank;
    columns.sides[at] = side;
    columns.coordinates[3 * at] = u;
    columns.coordinates[3 * at + 1] = v;
    columns.coordinates[3 * at + 2] = z;
    at++;
  }
  if (ports) {
    for (const [rank, port] of raised) {
      if (budget.spent()) {
        yield;
      }
      appendPort(ports, rank, port);
    }
  }
  for (let i = 0; i < containers.length; i++) {
    if (budget.spent()) {
      yield;
    }
    const row = containers[i]!;
    parents[i] = row.parentId === null ? 0 : owner(row.parentId) + 1;
    if (ports && row.ports) {
      for (const port of row.ports) {
        if (budget.spent()) {
          yield;
        }
        appendPort(ports, size + i, port);
      }
    }
  }
  return {
    // Keep the receiver's checked ranks for reconstructing edge rows after transfer.
    edges: { from: edges.from.slice(), to: edges.to.slice(), weights: edges.weights.slice() },
    containers: containerIds,
    parents,
    ids,
    owners,
    spans,
    heights,
    names,
    ...(kinds ? { kinds } : {}),
    ports,
    channels,
  };
}

/** The producing worker owns these columns. Only the local, validated encoder sends them. */
export function decodeInput(input: GraphColumns, worldPack: WorldPack): GraphInput {
  const { edges, containers, parents, ids, owners, spans, heights, kinds, ports, channels } = input;
  // Rows and their selected ports arrive in increasing source rank order.
  let at = 0;
  function readPorts(rank: number): { ports: Port[] } | undefined {
    if (!ports || ports.owners[at] !== rank) {
      return;
    }
    const rows: Port[] = [];
    while (ports.owners[at] === rank) {
      rows.push({
        id: input.names[ports.ids[at]!]!,
        side: sides[ports.sides[at]!]!,
        u: ports.coordinates[3 * at]!,
        v: ports.coordinates[3 * at + 1]!,
        z: ports.coordinates[3 * at + 2]!,
      });
      at++;
    }
    return { ports: rows };
  }
  const landmarks = new Array<LayoutGraph['landmarks'][number]>(kinds?.length ?? 0);
  const count = ids.length - landmarks.length;
  const keys = channels.stage || channels.height ? silhouetteKeys(worldPack) : undefined;
  const nodes = new Array<LayoutGraph['nodes'][number]>(count);
  for (let i = 0; i < ids.length; i++) {
    const kind = i < count ? undefined : input.names[kinds![i - count]!]!;
    let attributes: Record<string, number> | undefined;
    if (keys) {
      const selected = kind === undefined ? keys.node : keys.landmark(kind);
      for (const { channel, attribute } of selected) {
        const value = channels[channel]?.[i];
        if (value !== undefined && !Number.isNaN(value)) {
          attributes ??= Object.create(null) as Record<string, number>;
          attributes[attribute] = value;
        }
      }
    }
    const row = {
      id: ids[i]!,
      containerId: containers[owners[i]!]!,
      footprint: [spans[2 * i]!, spans[2 * i + 1]!] as const,
      heightEnvelope: heights[i]!,
      ...readPorts(i),
      ...(attributes ? { attributes } : {}),
    };
    if (i < count) {
      nodes[i] = row;
    } else {
      landmarks[i - count] = { ...row, kind: kind! };
    }
  }
  return {
    edges,
    nodes,
    landmarks,
    containers: containers.map((id, i) => ({
      id,
      parentId: parents[i] ? containers[parents[i] - 1]! : null,
      ...readPorts(ids.length + i),
    })),
  };
}
