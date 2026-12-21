import type { WorldPack } from '../world/types.js';
import type { SeparatedLayoutOptions } from './layout-graph.js';
import type { Attributes, EdgeEnd, LayoutLeaf, Point, PortalLink, Port } from './model.js';
import type { Bounds, PackedFragment } from './snapshot.js';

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

export interface PyramidLabel {
  readonly kind: 'container' | 'node' | 'landmark';
  readonly id: string;
  readonly text: string;
  readonly priority: number;
}

export interface PyramidOptions {
  readonly version: PyramidVersion;
  readonly limits: PyramidLimits;
  readonly layout?: SeparatedLayoutOptions;
  readonly worldPack?: WorldPack;
  /** Supply authorized text once per physical container or exact object. */
  readonly labelFor?: (
    id: string,
    kind: PyramidLabel['kind'],
  ) => Pick<PyramidLabel, 'text' | 'priority'> | undefined;
  /** Stage one index entry per container or object. Publish only after the build succeeds. */
  readonly onLocation?: (id: string, terminal: number) => void;
}

export interface PyramidLocation {
  readonly version: PyramidVersion;
  readonly id: string;
  /** First terminal under the primary, or the terminal holding the exact object. */
  readonly terminal: number;
}

/** The actual endpoint and its route through this edition of the map. */
export interface PyramidEdgeEnd extends EdgeEnd {
  readonly terminal: number;
}

export interface PyramidEdge {
  readonly id: string;
  readonly directed: boolean;
  readonly source: PyramidEdgeEnd;
  readonly target: PyramidEdgeEnd;
}

export interface PyramidEdgeCost {
  readonly bytes: number;
  readonly records: number;
}

type Lookup = {
  readonly kind: 'edge';
  readonly version: PyramidVersion;
  readonly edgeId: string;
};

type Adjacency = {
  readonly kind: 'adjacent';
  readonly version: PyramidVersion;
  readonly entityId: string;
  readonly cursor: string | null;
};

export type PyramidEdgeHeader = Lookup | Adjacency;

export type PyramidEdgeQuery = PyramidEdgeHeader & { readonly limits: PyramidLimits };

export type PyramidEdgeReply =
  | (Lookup &
      ({ readonly status: 'found'; readonly edge: PyramidEdge } | { readonly status: 'missing' }))
  | (Adjacency & { readonly status: 'page'; readonly edges: readonly PyramidEdge[] } & (
        | { readonly complete: false; readonly nextCursor: string }
        | { readonly complete: true; readonly nextCursor: null }
      ))
  | (PyramidEdgeHeader & { readonly status: 'budget' });

type Signal = typeof globalThis extends { AbortSignal: { prototype: infer S } } ? S : never;

export interface PyramidSource {
  readonly root: PyramidRef;
  loadPart(ref: PyramidRef, signal: Signal): Promise<ArrayBuffer>;
  loadEntityEdges(query: PyramidEdgeQuery, signal: Signal): Promise<PyramidEdgeReply>;
  locate(id: string, signal: Signal): Promise<PyramidLocation | null>;
}

/** Local record address within an open part: objects[row] or children[row].summary.peak. */
export interface PyramidAddress {
  readonly version: PyramidVersion;
  readonly partId: number;
  readonly source: 'object' | 'peak';
  readonly row: number;
}

export interface PyramidCell {
  readonly far: boolean;
  readonly u: number;
  readonly v: number;
  readonly spanU: number;
  readonly spanV: number;
  readonly bounds: Bounds;
  readonly occupiedArea: number;
  readonly density: number;
  readonly count: number;
  readonly heightSum: number;
  readonly meanHeight: number;
  readonly maxHeight: number;
  /** [u, v, spanU, spanV, stepU, copies], relative to the primary origin. */
  readonly runs: readonly number[];
  readonly blockCount: number;
  readonly blockHeight: number;
  readonly peakOffset: number;
}

/** World coordinates decoded from offsets relative to the owning primary. */
export interface PyramidObject {
  readonly id: string;
  readonly containerId: string;
  readonly fragmentId: string;
  /** Source order, with landmarks following all nodes. */
  readonly rank: number;
  readonly landmarkKind?: string;
  readonly origin: Point;
  readonly u: number;
  readonly v: number;
  readonly spanU: number;
  readonly spanV: number;
  readonly heightEnvelope: number;
  readonly height: number;
  readonly ports: readonly Port[];
  readonly attributes: Attributes;
}

export interface PyramidSummary {
  readonly count: number;
  readonly occupiedArea: number;
  readonly density: number;
  readonly heightSum: number;
  readonly meanHeight: number;
  readonly peak: PyramidObject | null;
  readonly bounds: Bounds;
  readonly id: string;
  readonly fragment: PackedFragment;
  readonly kind: 'primary' | 'direct' | 'group';
  readonly level: number;
  readonly tileU: number;
  readonly tileV: number;
  readonly extent: number;
  readonly cells: readonly PyramidCell[];
  readonly parentOrigin: Point | null;
  readonly parentId: string | null;
  readonly portalLink: PortalLink | null;
  readonly leaf: LayoutLeaf | null;
}

export interface PyramidIndexInfo {
  readonly version: PyramidVersion;
  readonly partId: number;
  readonly leafCount: number;
  readonly nodeCount: number;
  readonly levelCount: number;
  readonly byteLength: number;
}

export interface PyramidEntry {
  readonly ref: PyramidRef;
  readonly worldPackId: string;
  readonly parentPartId: number | null;
  readonly firstTerminal: number;
  readonly endTerminal: number;
  readonly childCount: number;
  readonly rootCount: number;
  readonly summary: PyramidSummary;
}

export type PyramidExpectation =
  | { readonly kind: 'root'; readonly ref: PyramidRef }
  | { readonly kind: 'child'; readonly entry: PyramidEntry };

export interface PyramidPart extends PyramidEntry {
  readonly children: readonly PyramidEntry[];
  /** Exact rows of a terminal. Nonterminals supply the next summaries instead. */
  readonly objects: readonly PyramidObject[];
  /** Root and child titles, then exact object names, in local address order. */
  readonly labels: readonly PyramidLabel[];
  readonly index: PyramidIndexInfo;
}
