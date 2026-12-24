export type Scalar = string | number | boolean;
export type Attributes = Readonly<Record<string, Scalar>>;
/** Positive world dimensions. Grid layout requires integer spans. */
export type Footprint = readonly [spanU: number, spanV: number];

export interface Point {
  readonly u: number;
  readonly v: number;
}

export interface Port extends Point {
  readonly id: string;
  readonly z: number;
  readonly side: 'uMin' | 'uMax' | 'vMin' | 'vMax';
}

export interface ChannelMapping {
  readonly attribute: string;
  readonly channel: 'height' | 'stage' | 'color' | 'indicator';
}

export interface Container {
  readonly id: string;
  readonly parentId: string | null;
}

export interface Node {
  readonly id: string;
  readonly containerId: string;
  readonly footprint?: Footprint;
  readonly ports?: readonly Port[];
  readonly attributes?: Attributes;
}

export interface Landmark extends Node {
  readonly kind: string;
}

export interface EdgeEnd {
  readonly entityId: string;
  readonly portId?: string;
}

export interface Edge {
  readonly id: string;
  readonly source: EdgeEnd;
  readonly target: EdgeEnd;
  readonly directed: boolean;
  readonly weight?: number;
  readonly metadata?: Attributes;
}

/** World-space lower corner and size of the primary ground rectangle. */
export interface SpatialFragment extends Point {
  readonly fragmentId: string;
  readonly logicalContainerId: string;
  readonly spatialHostId: string;
  readonly role: 'primary';
  readonly spanU: number;
  readonly spanV: number;
  readonly ports?: readonly Port[];
}

export interface Placement extends Point {
  readonly entityId: string;
  readonly fragmentId: string;
  readonly baseZ: number;
  readonly heightEnvelope: number;
}

export interface Corridor {
  readonly id: string;
  readonly points: readonly Point[];
}

export interface EdgeRoute {
  readonly edgeId: string;
  readonly points: readonly Point[];
}

export interface PlacedScene {
  readonly origin: Point;
  readonly containers: readonly Container[];
  readonly nodes: readonly Node[];
  readonly landmarks: readonly Landmark[];
  readonly edges: readonly Edge[];
  readonly fragments: readonly SpatialFragment[];
  readonly placements: readonly Placement[];
  readonly corridors: readonly Corridor[];
  readonly routes: readonly EdgeRoute[];
}

/** One rooted tree. Object footprints and ports are local, with no world positions. */
export interface LayoutGraph {
  readonly containers: readonly (Container & { readonly ports?: readonly Port[] })[];
  readonly nodes: readonly (Node & { readonly heightEnvelope?: number })[];
  readonly landmarks: readonly (Landmark & { readonly heightEnvelope?: number })[];
  readonly edges: readonly Edge[];
}

export interface LayoutOptions {
  readonly origin?: Point;
  readonly gap?: number;
  readonly padding?: number;
  readonly reserveRatio?: number;
  readonly minFreeSlots?: number;
}

/** How a parent places its immediate physical children. Independent of projection. */
export type PlacementMode = 'separated' | 'continuous' | 'docked';

export interface LocalLayoutOptions extends LayoutOptions {
  /** Called once per branching parent in preorder. Defaults to separated. */
  readonly placementMode?: (parent: Container) => PlacementMode;
}

/** One shared interval, expressed in the parent's coordinate system. */
export interface LayoutContact {
  /** The maximum face of beforeId meets the minimum face of afterId. */
  readonly beforeId: string;
  readonly afterId: string;
  readonly axis: 'u' | 'v';
  readonly at: number;
  readonly start: number;
  readonly end: number;
  /** Both sides use this point in docked placement. Continuous intervals are open. */
  readonly portal: Point | null;
}

export interface LayoutBranch {
  /** Physical primary ID. Children can include the parent's direct object block. */
  readonly parentId: string;
  readonly mode: PlacementMode;
  readonly contacts: readonly LayoutContact[];
}

/** Physical space for one owner's direct objects, including any unused grid slots. */
export interface LayoutLeaf extends Point {
  readonly id: string;
  readonly logicalContainerId: string;
  readonly spanU: number;
  readonly spanV: number;
  readonly grid:
    | (Point & {
        readonly columns: number;
        readonly rows: number;
        readonly occupied: number;
      })
    | null;
}

/** A reference connection to the parent in parent-relative coordinates.
 * Its points may follow a wall. Use the router to find a traversable path. */
export interface PortalLink {
  readonly childId: string;
  readonly parentId: string;
  readonly points: readonly Point[];
}

export interface GraphLayout {
  readonly scene: PlacedScene;
  readonly leaves: readonly LayoutLeaf[];
  readonly branches: readonly LayoutBranch[];
  readonly portalLinks: readonly PortalLink[];
}
