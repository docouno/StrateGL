import type { SeparatedLayoutOptions } from '../layout/layout-graph.js';
import type { GraphVersion } from '../progressive/source.js';
import type { WireDelivery } from '../progressive/wire.js';
import type { GraphColumns } from './input.js';

export const PROTOCOL = 'strategl.layout.2';

export interface Job {
  readonly format: typeof PROTOCOL;
  readonly attempt: number;
  readonly version: GraphVersion;
  readonly input: GraphColumns;
  readonly layout: SeparatedLayoutOptions;
}

export type Response =
  | { format: typeof PROTOCOL; type: 'ready' }
  | (Pick<Job, 'format' | 'attempt' | 'version'> &
      ({ delivery: WireDelivery } | { error: string }));

/** Collect the exact deduplicated ArrayBuffers in GraphColumns directly without DFS. */
export function inputTransfers(input: GraphColumns): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>([
    input.parents.buffer,
    input.owners.buffer,
    input.spanU.buffer,
    input.spanV.buffer,
    input.envelopes.buffer,
    input.heights.buffer,
    input.idUnits.buffer,
    input.idOffsets.buffer,
    input.edges.from.buffer,
    input.edges.to.buffer,
    input.edges.weights.buffer,
  ]);
  const { containerPorts, raisedPorts } = input;
  if (containerPorts) {
    buffers.add(containerPorts.ids.buffer);
    buffers.add(containerPorts.owners.buffer);
    buffers.add(containerPorts.sides.buffer);
    buffers.add(containerPorts.coordinates.buffer);
  }
  if (raisedPorts) {
    buffers.add(raisedPorts.ranks.buffer);
    buffers.add(raisedPorts.maxZ.buffer);
  }
  return [...buffers];
}
