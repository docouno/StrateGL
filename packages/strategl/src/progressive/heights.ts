import type { LayoutGraph } from '../layout/model.js';
import {
  checkedGraphEnvelope,
  extractHeightSpec,
  landmarkRule,
  resolveRuleHeight,
  type HeightSpec,
} from '../world/heights.js';
import { Prisms } from '../world/prisms.js';
import type { WorldPack } from '../world/types.js';

export type GraphObjects = Omit<LayoutGraph, 'edges'>;

/** Accepts either a compiled HeightSpec or a raw WorldPack declaration (without compiling GPU assets). */
export type HeightSource = WorldPack | HeightSpec;

export function isHeightSpec(source: HeightSource): source is HeightSpec {
  return 'node' in source && 'stages' in source.node;
}

export function resolveHeightSpec(source: HeightSource): HeightSpec {
  return isHeightSpec(source) ? source : extractHeightSpec(source);
}

export interface Heights {
  readonly values: Float64Array<ArrayBuffer>;
  readonly peakRank: number;
  readonly maximum: number;
}

export function objectAt(input: GraphObjects, rank: number): LayoutGraph['nodes'][number] {
  return rank < input.nodes.length
    ? input.nodes[rank]!
    : input.landmarks[rank - input.nodes.length]!;
}

/** Use the same stage shell and Float32 scale as the renderer without compiling GPU resources.
 * Ports and unrounded source envelopes contribute to culling only. */
export function* measureHeights(
  input: GraphObjects,
  source: HeightSource = Prisms,
): Generator<void, Heights> {
  const spec = resolveHeightSpec(source);
  const nodeCount = input.nodes.length;
  const total = nodeCount + input.landmarks.length;
  const values = new Float64Array(total);
  let peakRank = -1;
  let maximum = 0;
  let tallest = -1;
  let winner = '';
  let work = 0;
  for (const { ports } of input.containers) {
    if (++work % 2048 === 0) {
      yield;
    }
    if (ports) {
      for (const port of ports) {
        if (++work % 2048 === 0) {
          yield;
        }
        maximum = Math.max(maximum, port.z);
      }
    }
  }
  for (let rank = 0; rank < total; rank++) {
    if (rank && !(rank % 2048)) {
      yield;
    }
    const isNode = rank < nodeCount;
    const row = isNode ? input.nodes[rank]! : input.landmarks[rank - nodeCount]!;
    const { id, heightEnvelope = 1, attributes } = row;
    const envelope = checkedGraphEnvelope(heightEnvelope);
    maximum = Math.max(maximum, heightEnvelope, envelope);
    const rule = isNode ? spec.node : landmarkRule(spec, input.landmarks[rank - nodeCount]!.kind);
    const height = resolveRuleHeight(rule, envelope, attributes);
    values[rank] = height;
    if (height > tallest || (height === tallest && id < winner)) {
      peakRank = rank;
      tallest = height;
      winner = id;
    }
  }
  return { values, peakRank, maximum };
}
