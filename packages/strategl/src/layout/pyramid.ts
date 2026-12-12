import type { WorldPack } from '../world/types.js';
import type { Attributes, LayoutLeaf, LayoutOptions, Point, PortalLink, Port } from './model.js';
import type { OverviewIndex } from './overview-index.js';
import type { SummaryPeak, SummaryShape } from './summary.js';

export interface PyramidVersion {
  readonly source: string;
  readonly view: string;
  readonly data: string;
  readonly access: string;
  readonly layout: string;
}

export interface PyramidLimits {
  readonly maxBytes: number;
  readonly maxRecords: number;
}

export interface PyramidRef {
  readonly version: PyramidVersion;
  readonly partId: number;
  readonly byteLength: number;
  readonly recordCount: number;
}

export interface PyramidOptions {
  readonly version: PyramidVersion;
  readonly limits: PyramidLimits;
  readonly layout?: LayoutOptions;
  readonly worldPack?: WorldPack;
}

type Signal = typeof globalThis extends { AbortSignal: { prototype: infer S } } ? S : never;

export interface PyramidSource {
  readonly root: PyramidRef;
  loadChildren(ref: PyramidRef, signal: Signal): Promise<ArrayBuffer>;
}

export interface PyramidAddress {
  readonly version: PyramidVersion;
  readonly partId: number;
  readonly row: number;
  readonly kind: 'nodes' | 'landmarks';
}

/** World coordinates decoded from offsets relative to the owning primary. */
export interface PyramidObject extends Omit<SummaryPeak, 'address' | 'fragmentIndex'> {
  readonly origin: Point;
  readonly ports: readonly Port[];
  readonly attributes: Attributes;
}

export interface PyramidSummary extends Omit<SummaryShape, 'peak' | 'fragmentIndex'> {
  readonly peak: PyramidObject | null;
  readonly parentOrigin: Point | null;
  readonly parentId: string | null;
  readonly portalLink: PortalLink | null;
  readonly leaf: LayoutLeaf | null;
}

export interface PyramidEntry {
  readonly ref: PyramidRef;
  readonly parentPartId: number | null;
  readonly firstTerminal: number;
  readonly endTerminal: number;
  readonly childCount: number;
  readonly summary: PyramidSummary;
}

export type PyramidExpectation =
  | { readonly kind: 'root'; readonly ref: PyramidRef }
  | { readonly kind: 'child'; readonly entry: PyramidEntry };

export interface PyramidPart extends PyramidEntry {
  readonly worldPackId: string;
  readonly children: readonly PyramidEntry[];
  /** Exact rows of a terminal. Nonterminals supply the next summaries instead. */
  readonly objects: readonly PyramidObject[];
  readonly index: OverviewIndex & Pick<PyramidRef, 'version' | 'partId'>;
}
