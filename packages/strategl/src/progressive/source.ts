import { check } from '../guards.js';
import type { GraphInstallation } from '../interaction/controller.js';
import type { SeparatedLayoutOptions } from '../layout/layout-graph.js';
import type { LayoutGraph } from '../layout/model.js';

export type { GraphInstallation } from '../interaction/controller.js';

/** Opaque host keys. Change the corresponding key whenever the authorized input changes. */
export interface GraphVersion {
  readonly source: string;
  readonly view: string;
  readonly data: string;
  readonly access: string;
  readonly layout: string;
}

export function copyVersion(value: GraphVersion): GraphVersion {
  const version = {
    source: value.source,
    view: value.view,
    data: value.data,
    access: value.access,
    layout: value.layout,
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

type GraphProgress = {
  readonly installation: GraphInstallation;
  readonly version: GraphVersion;
  readonly execution: 'worker' | 'main' | 'snapshot';
};

export type GraphState =
  | { readonly stage: 'revoked'; readonly installation: GraphInstallation }
  | (GraphProgress & { readonly stage: 'failed'; readonly reason: string })
  | (GraphProgress & {
      readonly stage: 'loading' | 'overview' | 'ready' | 'cancelled';
      readonly reason?: string;
    });

export const GRAPH_SNAPSHOT_FORMAT = 'strategl.graph.2';

declare const snapshotBrand: unique symbol;

/**
 * Opaque, structured-cloneable snapshot of one complete graph delivery.
 * Store it with IndexedDB or structured clone and pass it back via `GraphSource.initialSnapshot`.
 */
export interface GraphSnapshot {
  readonly format: typeof GRAPH_SNAPSHOT_FORMAT;
  readonly version: GraphVersion;
  readonly [snapshotBrand]: true;
}

export interface WorkerMessageEvent {
  readonly data: unknown;
}

/** Structural subset of the Web Worker API compatible with DOM Workers and custom test doubles. */
export interface WorkerLike {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: (event: WorkerMessageEvent) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: object) => void): void;
  removeEventListener(type: 'message', listener: (event: WorkerMessageEvent) => void): void;
  removeEventListener(type: 'error' | 'messageerror', listener: (event: object) => void): void;
  terminate(): void;
}

/** Structural subset of AbortSignal accepted by progressive graph sources. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(
    type: 'abort',
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface GraphSource {
  readonly input: LayoutGraph;
  readonly version: GraphVersion;
  readonly layout?: SeparatedLayoutOptions;
  readonly initialSnapshot?: GraphSnapshot;
  readonly onSnapshot?: (snapshot: GraphSnapshot) => void;
  readonly workerFactory?: () => WorkerLike;
  readonly signal?: AbortSignalLike;
}
