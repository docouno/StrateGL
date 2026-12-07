import type { ViewportCamera } from '../viewport/camera.js';

export type SrgbColor = readonly [red: number, green: number, blue: number, alpha: number];
export type ResourceId = string;

export interface VolumeTemplate {
  /** Interleaved position (u,v,z), normal (u,v,z), UV (s,t), in template coordinates. */
  readonly vertices: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
}

export interface MaterialRegion {
  readonly id: ResourceId;
  /** Integer texel rectangle. Row zero corresponds to t=0. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MaterialAtlas {
  readonly width: number;
  readonly height: number;
  readonly albedo: Uint8Array;
  readonly masks: Uint8Array;
  readonly materials: readonly MaterialRegion[];
}

export interface VolumeBatch {
  readonly template: ResourceId;
  readonly material: ResourceId;
  /** Per instance: local (u,v,baseZ), then positive (scaleU,scaleV,scaleZ). */
  readonly geometry: Float32Array;
  /** Per instance: sRGB tint (r,g,b), then linear emissive strength. */
  readonly attributes: Float32Array;
}

export interface GroundBatch {
  /** Per rectangle: local (u,v), then positive (width,depth). */
  readonly rectangles: Float32Array;
  readonly color: SrgbColor;
}

export interface PolylineBatch {
  /**
   * Per segment: local start and end (u,v,z), incoming and outgoing world direction (du,dv,dz),
   * then cumulative length before the start, in axis-aligned ground steps. Zero directions
   * denote true endpoints. At a join use the same adjoining directions on both sections.
   */
  readonly segments: Float32Array;
  /**
   * Per section: world distances along its straight span from the true start to the
   * section start, and from the section end to the true end. Directions in segments
   * then describe neighbors at the true ends. With spanEndpoints, round the shorter
   * distance first and subtract it from the source length to obtain its complement.
   * Omit for complete spans.
   */
  readonly sectionDistances?: Float32Array;
  /**
   * Per row: original world start (u,v,z) and end (u,v,z) in traversal order.
   * For oblique joins and cuts, copy the same pair onto every piece before rounding
   * to chunk-local coordinates. Use sectionDistances as well when cutting a span.
   */
  readonly spanEndpoints?: Float64Array;
  readonly width: number;
  readonly widthUnit: 'css' | 'world';
  readonly color: SrgbColor;
  readonly dash?: { readonly onCss: number; readonly offCss: number };
}

export interface RenderChunk {
  readonly originU: number;
  readonly originV: number;
  readonly geometryRevision: number;
  readonly attributeRevision: number;
  readonly ground?: readonly GroundBatch[];
  readonly polylines?: readonly PolylineBatch[];
  readonly volumes?: readonly VolumeBatch[];
}

export interface RenderOverlay {
  readonly revision: number;
  readonly polylines: readonly PolylineBatch[];
}

export interface RenderFrame {
  readonly camera: Pick<
    ViewportCamera,
    'centerU' | 'centerV' | 'mode' | 'zoom' | 'widthCss' | 'heightCss'
  >;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly background: SrgbColor;
  /** Unique IDs in submission order. Omitted resident chunks stay uploaded. */
  readonly chunks: readonly ResourceId[];
}

export type RenderBackendState = 'pending' | 'ready' | 'lost' | 'failed' | 'disposed';

export interface RenderBackend {
  readonly state: RenderBackendState;
  readonly error: Error | null;
  /** Registered data is borrowed read-only. Pass null to release an unused resource. */
  setTemplate(id: ResourceId, template: VolumeTemplate | null): void;
  setMaterialAtlas(atlas: MaterialAtlas | null): void;
  setChunk(id: ResourceId, chunk: RenderChunk | null): void;
  setOverlay(id: ResourceId, overlay: RenderOverlay | null): void;
  /** Returns true when the frame was submitted. */
  draw(frame: RenderFrame): boolean;
  dispose(): void;
}
