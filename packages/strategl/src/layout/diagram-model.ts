import type { EdgeEnd, Footprint, Point, Port } from './model.js';

export interface DiagramStep extends Point {
  readonly id: string;
  readonly shape: 'rectangle' | 'diamond';
  readonly footprint: Footprint;
  readonly ports: readonly Port[];
  readonly text: string;
}

export interface DiagramSegment {
  readonly id: string;
  readonly from: Point;
  readonly to: Point;
}

export type DiagramEnd = Required<EdgeEnd>;

export interface DiagramConnection {
  readonly id: string;
  readonly source: DiagramEnd;
  readonly target: DiagramEnd;
  readonly directed: boolean;
  /** Ordered, oriented segment IDs. Reuse an ID to share the whole stroke. */
  readonly segments: readonly string[];
  /** Center of the text beside the first segment. */
  readonly exit?: Point & { readonly text: string };
}

export interface DiagramLayout {
  readonly containerId: string;
  readonly steps: readonly DiagramStep[];
  readonly segments: readonly DiagramSegment[];
  readonly connections: readonly DiagramConnection[];
}

export interface PlanDiagram extends DiagramLayout {
  readonly kind: 'diagram';
  readonly geometryRevision: number;
}

/** Lay out one sheet in world units. The measured box excludes padding. */
export type LayoutStrategy<T> = (
  input: T,
  context: { readonly measure: (text: string) => Footprint },
) => DiagramLayout;
