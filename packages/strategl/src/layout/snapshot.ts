import type { GroundColumns, ObjectColumns, PathSpanColumns, SectionColumns } from './columns.js';
import type {
  Attributes,
  Container,
  Edge,
  LayoutLeaf,
  Point,
  Port,
  SpatialFragment,
} from './model.js';

export interface Bounds {
  readonly minU: number;
  readonly minV: number;
  readonly minZ: number;
  readonly maxU: number;
  readonly maxV: number;
  readonly maxHeightZ: number;
}

export function sameBounds(a: Bounds, b: Bounds): boolean {
  return (
    a === b ||
    (a.minU === b.minU &&
      a.minV === b.minV &&
      a.minZ === b.minZ &&
      a.maxU === b.maxU &&
      a.maxV === b.maxV &&
      a.maxHeightZ === b.maxHeightZ)
  );
}

export interface Chunk {
  readonly cellU: number;
  readonly cellV: number;
  /** [u, v, z] in world coordinates. */
  readonly origin: Float64Array<ArrayBuffer>;
  readonly bounds: Bounds;
  readonly geometryRevision: number;
  readonly attributeRevision: number;
  readonly nodes: ObjectColumns;
  readonly landmarks: ObjectColumns;
  readonly ground: GroundColumns;
  readonly corridors: SectionColumns;
  readonly edges: SectionColumns;
}

export interface PackedNode {
  readonly id: string;
  readonly containerId: string;
  readonly ports: readonly Port[];
  readonly attributes: PackedAttributes;
}

/** Snapshot records contain only the fields supplied by their producer. */
export type PackedAttributes = Partial<Attributes>;

export interface PackedEdge extends Omit<Edge, 'metadata'> {
  readonly metadata?: PackedAttributes;
}

export interface PackedLandmark extends PackedNode {
  readonly kind: string;
}

export interface PackedFragment extends SpatialFragment {
  readonly bounds: Bounds;
}

export const SNAPSHOT_VERSION = 4;

export interface SceneSnapshot {
  readonly schemaVersion: 4;
  readonly origin: Point;
  readonly geometryRevision: number;
  readonly containers: readonly Container[];
  readonly fragments: readonly PackedFragment[];
  readonly leaves: readonly LayoutLeaf[];
  readonly nodes: readonly PackedNode[];
  readonly landmarks: readonly PackedLandmark[];
  readonly edges: readonly PackedEdge[];
  readonly corridorIds: readonly string[];
  readonly corridorSpans: PathSpanColumns;
  readonly edgeSpans: PathSpanColumns;
  readonly chunks: readonly Chunk[];
}
