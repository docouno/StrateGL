import { copyAttributes } from '../layout/attributes.js';
import type { GraphEdges } from '../layout/edges.js';
import type { GraphInput } from '../layout/graph.js';
import type { Attributes, LayoutGraph, Port } from '../layout/model.js';
import { checkId, readFootprint, readPorts } from '../layout/validation.js';

/** The worker only needs each ID once. References are source table offsets. */
export interface GraphColumns {
  readonly edges: Omit<GraphEdges, 'rows'>;
  readonly containers: string[];
  readonly parents: Uint32Array<ArrayBuffer>;
  readonly ids: string[];
  readonly owners: Uint32Array<ArrayBuffer>;
  readonly spans: Float64Array<ArrayBuffer>;
  readonly heights: Float64Array<ArrayBuffer>;
  readonly kinds: string[];
  readonly ports: Map<number, readonly Port[]>;
  readonly attributes: Map<number, Attributes>;
}

export function* encodeInput(
  { nodes, landmarks, containers }: LayoutGraph,
  edges: GraphEdges,
): Generator<void, GraphColumns> {
  const size = nodes.length + landmarks.length;
  const containerIds = new Array<string>(containers.length);
  const parents = new Uint32Array(containers.length);
  const ranks = new Map<string, number>();
  const ports = new Map<number, readonly Port[]>();
  for (let i = 0; i < containers.length; i++) {
    if ((i & 2047) === 2047) {
      yield;
    }
    const row = containers[i]!;
    containerIds[i] = row.id;
    ranks.set(row.id, i);
    if (row.ports !== undefined) {
      ports.set(size + i, readPorts(row.ports, row.id)!);
    }
  }
  function owner(id: string): number {
    const rank = ranks.get(id);
    if (rank === undefined) {
      throw new Error('Unknown container reference');
    }
    return rank;
  }
  for (let i = 0; i < containers.length; i++) {
    if ((i & 2047) === 2047) {
      yield;
    }
    const { parentId } = containers[i]!;
    parents[i] = parentId === null ? 0 : owner(parentId) + 1;
  }
  const ids = new Array<string>(size);
  const owners = new Uint32Array(size);
  const spans = new Float64Array(size * 2);
  const heights = new Float64Array(size);
  const kinds = new Array<string>(landmarks.length);
  const attributes = new Map<number, Attributes>();
  const box = { spanU: 0, spanV: 0 };
  for (let i = 0; i < size; i++) {
    if ((i & 2047) === 2047) {
      yield;
    }
    const row = i < nodes.length ? nodes[i]! : landmarks[i - nodes.length]!;
    const { id, containerId, footprint, heightEnvelope = 1 } = row;
    readFootprint(footprint, id, box);
    if (!Number.isFinite(heightEnvelope)) {
      throw new Error('Invalid heightEnvelope: ' + id);
    }
    ids[i] = id;
    owners[i] = owner(containerId);
    spans[2 * i] = box.spanU;
    spans[2 * i + 1] = box.spanV;
    heights[i] = heightEnvelope;
    if (i >= nodes.length) {
      const { kind } = landmarks[i - nodes.length]!;
      checkId(kind, 'landmark.kind');
      kinds[i - nodes.length] = kind;
    }
    if (row.ports !== undefined) {
      ports.set(i, readPorts(row.ports, id)!);
    }
    if (row.attributes !== undefined) {
      attributes.set(i, copyAttributes(row.attributes));
    }
  }
  return {
    edges: { from: edges.from, to: edges.to, weights: edges.weights },
    containers: containerIds,
    parents,
    ids,
    owners,
    spans,
    heights,
    kinds,
    ports,
    attributes,
  };
}

/** The producing worker owns these columns. Only the local, validated encoder sends them. */
export function decodeInput(input: GraphColumns): GraphInput {
  const { edges, containers, parents, ids, owners, spans, heights, kinds, ports, attributes } =
    input;
  const count = ids.length - kinds.length;
  const nodes = new Array<LayoutGraph['nodes'][number]>(count);
  const landmarks = new Array<LayoutGraph['landmarks'][number]>(kinds.length);
  for (let i = 0; i < ids.length; i++) {
    const row = {
      id: ids[i]!,
      containerId: containers[owners[i]!]!,
      footprint: [spans[2 * i]!, spans[2 * i + 1]!] as const,
      heightEnvelope: heights[i]!,
      ...(ports.has(i) ? { ports: ports.get(i)! } : {}),
      ...(attributes.has(i) ? { attributes: attributes.get(i)! } : {}),
    };
    if (i < count) {
      nodes[i] = row;
    } else {
      landmarks[i - count] = { ...row, kind: kinds[i - count]! };
    }
  }
  return {
    edges,
    nodes,
    landmarks,
    containers: containers.map((id, i) => ({
      id,
      parentId: parents[i] ? containers[parents[i] - 1]! : null,
      ...(ports.has(ids.length + i) ? { ports: ports.get(ids.length + i)! } : {}),
    })),
  };
}
