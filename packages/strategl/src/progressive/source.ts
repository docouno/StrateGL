import { check } from '../guards.js';
import type { LayoutGraph, LayoutOptions } from '../layout/model.js';
import { afterRead, type ReadSignal } from '../layout/validation.js';
import type { CompleteDelivery } from './delivery.js';

/** Opaque host keys. Change the corresponding key whenever the authorized input changes. */
export interface GraphVersion {
  readonly source: string;
  readonly view: string;
  readonly data: string;
  readonly access: string;
  readonly layout: string;
}

export function copyVersion(value: GraphVersion, signal?: ReadSignal): GraphVersion {
  signal?.throwIfAborted();
  const version = {
    source: afterRead(value.source, signal),
    view: afterRead(value.view, signal),
    data: afterRead(value.data, signal),
    access: afterRead(value.access, signal),
    layout: afterRead(value.layout, signal),
  };
  for (const key of Object.values(version)) {
    check(typeof key === 'string' && key.length > 0, 'Invalid graph version');
  }
  return Object.freeze(version);
}

export function sameVersion(a: GraphVersion, b: GraphVersion): boolean {
  return (
    a.source === b.source &&
    a.view === b.view &&
    a.data === b.data &&
    a.access === b.access &&
    a.layout === b.layout
  );
}

declare const identity: unique symbol;

/** Compare by reference. Never persist an installation with a snapshot. */
export type GraphInstallation = { readonly [identity]: true };

export type GraphState =
  | { readonly stage: 'revoked'; readonly installation: GraphInstallation }
  | {
      readonly stage: 'loading' | 'overview' | 'ready' | 'failed' | 'cancelled';
      readonly installation: GraphInstallation;
      readonly version: GraphVersion;
      readonly execution: 'worker' | 'main' | 'snapshot';
      readonly reason?: string;
    };

export const GRAPH_SNAPSHOT_FORMAT = 'strategl.graph.2';

/** A structured-cloneable, host-owned copy of one complete delivery. */
export interface GraphSnapshot {
  readonly format: typeof GRAPH_SNAPSHOT_FORMAT;
  readonly version: GraphVersion;
  readonly fingerprint: string;
  readonly result: CompleteDelivery;
  readonly checksum: string;
}

export interface GraphSource {
  readonly input: LayoutGraph;
  readonly version: GraphVersion;
  readonly layout?: LayoutOptions;
  readonly initialSnapshot?: GraphSnapshot;
  readonly onSnapshot?: (snapshot: GraphSnapshot) => void;
  readonly workerFactory?: () => BrowserType<'Worker'>;
  readonly signal?: BrowserType<'AbortSignal'>;
}

type BrowserType<Key extends string> =
  typeof globalThis extends Record<Key, { prototype: infer T }> ? T : never;
