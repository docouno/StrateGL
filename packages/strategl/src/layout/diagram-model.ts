import type { EdgeEnd, Footprint, Point, Port } from './model.js';

export const diagramShapes = [
  'rectangle',
  'diamond',
  'hexagon',
  'pentagon-up',
  'pentagon-down',
  'pentagon-up-marked',
  'pentagon-down-marked',
  'capsule',
] as const;

/** The point is the minimum corner of the bounding box. Port offsets start there. */
export interface DiagramStep extends Point {
  readonly id: string;
  readonly shape: (typeof diagramShapes)[number];
  readonly footprint: Footprint;
  readonly ports: readonly Port[];
  readonly text: string;
}

/** A nonzero horizontal or vertical stroke in world coordinates. */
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
  /** Add a target arrowhead. Segment order always runs from source to target. */
  readonly directed: boolean;
  /** Ordered, oriented segment IDs. Reuse an ID to share the whole stroke. */
  readonly segments: readonly string[];
  /** Center of the text beside the first segment. */
  readonly exit?: Point & { readonly text: string };
}

/** One sheet in plan view. Supply the steps in reading order. */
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
