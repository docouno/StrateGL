import type { LayoutOptions } from '../layout/model.js';
import type { GraphVersion } from '../progressive/source.js';
import type { WireDelivery } from '../progressive/wire.js';
import type { WorldPack } from '../world/types.js';
import type { GraphColumns } from './input.js';

export const PROTOCOL = 'strategl.layout.1';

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

/** Shared backing stores and subarray views travel exactly once. */
export function transferList(data: unknown): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') {
      return;
    }
    if (value instanceof ArrayBuffer) {
      buffers.add(value);
    } else if (ArrayBuffer.isView(value)) {
      buffers.add(value.buffer as ArrayBuffer);
    } else if (Array.isArray(value)) {
      for (const child of value) {
        visit(child);
      }
    } else {
      for (const child of Object.values(value)) {
        visit(child);
      }
    }
  }
  visit(data);
  return [...buffers];
}
