import type { LayoutOptions } from '../layout/model.js';
import type { GraphVersion } from '../progressive/source.js';
import type { WireDelivery } from '../progressive/wire.js';
import type { WorldPack } from '../world/types.js';
import type { GraphColumns } from './input.js';

export const PROTOCOL = 'strategl.layout.3';

export interface Job {
  readonly format: typeof PROTOCOL;
  readonly attempt: number;
  readonly version: GraphVersion;
  readonly input: GraphColumns;
  readonly layout: LayoutOptions;
  readonly worldPack: WorldPack;
}

export type Response =
  | { format: typeof PROTOCOL; type: 'ready' }
  | (Pick<Job, 'format' | 'attempt' | 'version'> &
      ({ delivery: WireDelivery } | { error: string }));

/** Skip the input's string tables, which can have millions of entries. */
export function inputTransfers(input: GraphColumns): ArrayBuffer[] {
  const { parents, spans, heights, owners, edges, channels, ports } = input;
  return transferList([
    parents,
    spans,
    heights,
    owners,
    edges,
    channels,
    ports?.owners,
    ports?.sides,
    ports?.coordinates,
  ]);
}

/** Shared backing stores and subarray views travel exactly once. */
export function transferList(data: unknown): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const visited = new Set<object>();
  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') {
      return;
    }
    if (value instanceof ArrayBuffer) {
      buffers.add(value);
    } else if (ArrayBuffer.isView(value)) {
      buffers.add(value.buffer as ArrayBuffer);
    } else if (!visited.has(value)) {
      // Many summary regions can reference the same fragment and all its ports.
      visited.add(value);
      for (const child of Array.isArray(value) ? value : Object.values(value)) {
        visit(child);
      }
    }
  }
  visit(data);
  return [...buffers];
}
