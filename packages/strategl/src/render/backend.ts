import type { Bounds } from '../layout/snapshot.js';
import type { CameraView } from '../viewport/camera.js';

export type SrgbColor = readonly [red: number, green: number, blue: number, alpha: number];
export type ResourceId = string;

export interface RenderPalette {
  readonly field: SrgbColor;
  readonly outline: SrgbColor;
  readonly hairline: SrgbColor | null;
  readonly contact: SrgbColor;
  readonly accent: SrgbColor;
  /** Convert explicit instance tints to gray in linear RGB. */
  readonly monochrome?: boolean;
}

export type RenderPaletteRole = Exclude<keyof RenderPalette, 'monochrome'>;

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
  /** One material for the whole batch, or one per instance in submission order. */
  readonly material: ResourceId | readonly ResourceId[];
  /** Local (u,v), world baseZ, then scales (u,v,z) for each row. */
  readonly geometry: Float64Array;
  /**
   * Per instance: sRGB tint (r,g,b), then linear emissive strength.
   * Use (-1,0,0) for the view's accent tint or (-2,0,0) for its outline tint.
   */
  readonly attributes: Float32Array;
  /**
   * Declares a retained, patchable page. The fixed envelope uses local U/V and world Z.
   * Inactive slots have all scales zero. A flat instance may have scaleZ=0.
   */
  readonly bounds?: Bounds;
}

export interface InstancePatch {
  /** Batch index within the registered chunk and starting instance index. */
  readonly batch: number;
  readonly offset: number;
  /** The specified streams cover the same nonempty range of instances. */
  readonly geometry?: Float64Array;
  readonly attributes?: Float32Array;
  readonly materials?: readonly ResourceId[];
}

export interface GroundBatch {
  /** Per rectangle: local (u,v), then positive (width,depth). */
  readonly rectangles: Float32Array;
  readonly color: SrgbColor | RenderPaletteRole;
}

export interface PolylineBatch {
  /**
   * Per section: the original straight span's world start and end (u,v,z), incoming
   * and outgoing directions (du,dv,dz), cumulative projected length at the original
   * start in units of one projected ground-axis step,
   * and the visible interval [t0,t1] along the span. Use [0,1] for a complete span.
   * Adjacent sections share the same cut parameter. Zero directions denote path ends.
   */
  readonly segments: Float64Array;
  readonly width: number;
  readonly widthUnit: 'css' | 'world';
  readonly color: SrgbColor | RenderPaletteRole;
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
  /** Reuse buffer capacity for the batch at each index across revisions. */
  readonly dynamic?: boolean;
}

export interface RenderView {
  readonly camera: CameraView;
  readonly background: SrgbColor;
  readonly palette?: RenderPalette;
  /** Unique IDs in submission order. Omitted resident chunks stay uploaded. */
  readonly chunks: readonly ResourceId[];
}

export interface RenderRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RenderSubview extends RenderView {
  /** Full camera viewport in surface-local CSS pixels, measured from the top left. */
  readonly rectCss: RenderRect;
  /** Additional crop in the same CSS coordinates. */
  readonly clipCss?: RenderRect;
}

export interface RenderFrame extends RenderView {
  readonly widthPx: number;
  readonly heightPx: number;
  /** Windows composited over the main view in array order. */
  readonly views?: readonly RenderSubview[];
}

export interface RenderChunkOptions {
  /** Attribute full uploads of this registration to the preview counter. */
  readonly preview?: boolean;
}

export type RenderBackendState = 'pending' | 'ready' | 'lost' | 'failed' | 'disposed';

export interface RenderBackend {
  readonly state: RenderBackendState;
  readonly error: Error | null;
  /** Registered data is borrowed read-only, except instance streams on a patchable page. */
  setTemplate(id: ResourceId, template: VolumeTemplate | null): void;
  setMaterialAtlas(atlas: MaterialAtlas | null): void;
  setChunk(id: ResourceId, chunk: RenderChunk | null, options?: RenderChunkOptions): void;
  /** Update ranges of fixed-capacity volume pages without rebuilding geometry buffers. */
  patchInstances(id: ResourceId, updates: readonly InstancePatch[]): void;
  setOverlay(id: ResourceId, overlay: RenderOverlay | null): void;
  /** Returns true when the frame was submitted. */
  draw(frame: RenderFrame): boolean;
  dispose(): void;
}
