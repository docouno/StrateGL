import { check } from '../guards.js';
import type { LayoutGraph } from '../layout/model.js';
import { fitsVolumeExtent } from '../render/limits.js';
import {
  compileWorldPack,
  getFastSilhouetteResolver,
  type SilhouetteResolver,
  type SilhouetteView,
} from '../world/compile.js';
import type { WorldPack } from '../world/types.js';

export type GraphObjects = Omit<LayoutGraph, 'edges'>;

/** Workers receive a declaration. On the main thread only the resolver is shared. */
export type HeightSource = WorldPack | SilhouetteResolver;

export function heightResolver(source: HeightSource): SilhouetteResolver {
  return typeof source === 'function'
    ? source
    : getFastSilhouetteResolver(compileWorldPack(source))!;
}

export interface Heights {
  readonly values: Float64Array;
  readonly peakRank: number;
  readonly maximum: number;
}

export function objectAt(input: GraphObjects, rank: number): LayoutGraph['nodes'][number] {
  return rank < input.nodes.length
    ? input.nodes[rank]!
    : input.landmarks[rank - input.nodes.length]!;
}

/** Use the same compiled stage shell and Float32 scale as the renderer.
 * Ports and unrounded source envelopes contribute to culling only. */
export function* measureHeights(
  input: GraphObjects,
  source: HeightSource,
): Generator<void, Heights> {
  const resolve = heightResolver(source);
  const shape: SilhouetteView = {
    flat: false,
    shell: null,
    boxes: [],
    scaleU: 0,
    scaleV: 0,
    scaleZ: 0,
  };
  const values = new Float64Array(input.nodes.length + input.landmarks.length);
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
  for (let rank = 0; rank < values.length; rank++) {
    if (rank && !(rank % 2048)) {
      yield;
    }
    const { id, heightEnvelope = 1, attributes, footprint } = objectAt(input, rank);
    const envelope = Math.fround(heightEnvelope);
    check(fitsVolumeExtent(envelope) && envelope >= 0, 'Invalid graph envelope');
    maximum = Math.max(maximum, heightEnvelope, envelope);
    const landmark = rank - input.nodes.length;
    resolve(
      landmark < 0,
      landmark < 0 ? undefined : input.landmarks[landmark]!.kind,
      footprint?.[0] ?? 1,
      footprint?.[1] ?? 1,
      envelope,
      attributes,
      true,
      shape,
    );
    const height = shape.boxes[0]!.max[2] * shape.scaleZ;
    values[rank] = height;
    if (height > tallest || (height === tallest && id < winner)) {
      peakRank = rank;
      tallest = height;
      winner = id;
    }
  }
  return { values, peakRank, maximum };
}
