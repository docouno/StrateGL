import type { ChannelMapping, Footprint, Port } from '../layout/model.js';
import type { PackedAttributes } from '../layout/snapshot.js';
import type { MaterialAtlas, ResourceId, SrgbColor, VolumeTemplate } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';

export type WorldTheme = 'dark' | 'light';
export type AssemblyDetail = 'full' | 'coarse';
export type AssemblyRole = 'node' | 'landmark' | 'landmarkFallback';
export type AssemblyPoint = readonly [u: number, v: number, z: number];
export type AssemblyScale = readonly [scaleU: number, scaleV: number, scaleZ: number];
export type AssemblyTint = readonly [red: number, green: number, blue: number];

export interface AssemblyBox {
  /** Strictly ordered corners in normalized [0, 1] footprint and height coordinates. */
  readonly min: AssemblyPoint;
  readonly max: AssemblyPoint;
  readonly material: ResourceId;
}

export interface AssemblyLocalBox {
  /** Strictly ordered corners in physical local coordinates relative to the instance anchor. */
  readonly min: AssemblyPoint;
  readonly max: AssemblyPoint;
}

export interface AssemblyStage {
  readonly id: string;
  readonly threshold: number;
  readonly boxes: readonly AssemblyBox[];
}

export interface AssemblySize {
  readonly footprint: Footprint;
  readonly heightEnvelope: number;
  /** Physical coordinates relative to the lower footprint corner. */
  readonly ports?: readonly Port[];
}

export interface AssemblyVariantRef {
  readonly assembly: string;
  readonly variant: string;
}

export interface AssemblyVariant {
  readonly id: string;
  /** Sample footprints and authored port defaults for the catalog. Does not restrict resolve(). */
  readonly sizes: readonly AssemblySize[];
  readonly stages: readonly AssemblyStage[];
  readonly channels?: readonly ChannelMapping[];
  readonly coarseMaterial: ResourceId;
  readonly planMaterial: ResourceId;
}

export interface Assembly {
  readonly id: string;
  readonly variants: readonly AssemblyVariant[];
}

export interface WorldMaterialTile {
  readonly id: ResourceId;
  /** Color source for the tint mask. Defaults to the resolved accent. */
  readonly tintSource?: 'accent' | 'outline';
  /** Opaque RGBA8 sRGB, with row zero at t=0. */
  readonly albedo: Uint8Array;
  /** RG8 linear, with tint in R and emissive in G. */
  readonly masks: Uint8Array;
}

export interface WorldMaterials {
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly tiles: readonly WorldMaterialTile[];
}

/** Opaque sRGB palette colors (each channel in [0, 1] with alpha === 1). */
export interface WorldPalette {
  readonly background: SrgbColor;
  readonly field: SrgbColor;
  readonly outline: SrgbColor;
  readonly hairline: SrgbColor;
  readonly contact: SrgbColor;
  readonly accent: SrgbColor;
}

export interface WorldFieldConfig {
  readonly outlineWidthCss: number;
  readonly hairline: {
    readonly widthCss: number;
    readonly minCellPitchCss: number;
    readonly modes: readonly ViewMode[];
  };
  readonly contact: {
    readonly widthCss: number;
    /** Contact ring radius in world units. */
    readonly radiusWorld: number;
  };
}

export interface WorldStroke {
  readonly color: SrgbColor;
  readonly widthCss: number;
}

export interface WorldFieldStyle {
  readonly background: SrgbColor;
  readonly field: SrgbColor;
  readonly outline: WorldStroke;
  readonly hairline: WorldStroke | null;
  readonly contact: WorldStroke & { readonly radiusWorld: number };
}

export interface WorldView {
  readonly mode: ViewMode;
  readonly theme?: WorldTheme;
  readonly monochrome?: boolean;
}

export interface WorldFieldView extends WorldView {
  /** CSS-pixel pitch of a cell, independent of DPR. */
  readonly cellPitchCss?: number;
}

export interface WorldPack {
  readonly id: string;
  readonly materials: WorldMaterials;
  readonly palettes: Readonly<Record<WorldTheme, WorldPalette>>;
  readonly field: WorldFieldConfig;
  readonly assemblies: readonly Assembly[];
  readonly node: AssemblyVariantRef;
  readonly landmarkFallback: AssemblyVariantRef;
  readonly landmarks?: Readonly<Record<string, AssemblyVariantRef>>;
}

export type AssemblySelection =
  { readonly type: 'node' } | { readonly type: 'landmark'; readonly kind: string };

export type AssemblySource =
  | (AssemblySelection & {
      readonly footprint: Footprint;
      readonly heightEnvelope: number;
    })
  | { readonly type: 'specimen'; readonly id: string; readonly lit?: boolean };

export interface AssemblyRequest {
  readonly source: AssemblySource;
  readonly view: WorldView;
  readonly detail?: AssemblyDetail;
  readonly attributes?: PackedAttributes;
  readonly appearance?: {
    /** Optional #RRGGBB container accent override. Invalid values fall through to the palette accent. */
    readonly accent?: string;
  };
}

export interface AssemblySpecimen extends AssemblyVariantRef {
  readonly id: string;
  readonly stage: string;
  readonly footprint: Footprint;
  readonly heightEnvelope: number;
  readonly origin: AssemblyPoint;
  /** Authored physical ports for catalog previews and layout input defaults. */
  readonly ports: readonly Port[];
  readonly roles: readonly AssemblyRole[];
  readonly landmarkKinds: readonly string[];
}

export interface AssemblyPart {
  readonly template: ResourceId;
  readonly material: ResourceId;
  /** Effective sRGB tint for this part's VolumeBatch attributes (respects tintSource and monochrome). */
  readonly tint: AssemblyTint;
}

export type AssemblySilhouette =
  | { readonly type: 'boxes'; readonly boxes: readonly AssemblyLocalBox[] }
  | { readonly type: 'rectangle'; readonly footprint: Footprint };

export interface ResolvedAssembly extends AssemblyVariantRef {
  readonly stage: string;
  readonly footprint: Footprint;
  readonly origin: AssemblyPoint;
  readonly parts: readonly AssemblyPart[];
  /**
   * Physical scale [scaleU, scaleV, scaleZ] for VolumeBatch.geometry.
   * For flat recipes (plan mode or zero effective height, whose template lies at z=0),
   * scaleZ is 1. Use anchor z=0 in plan mode.
   */
  readonly scale: AssemblyScale;
  /** Shape in physical local coordinates, using the same view and detail as parts. */
  readonly silhouette: AssemblySilhouette;
  /** Resolved instance accent in sRGB (monochrome-adjusted when enabled). Use part.tint for batches. */
  readonly accent: AssemblyTint;
  /** Linear emissive factor (0 or 1) for VolumeBatch attributes. */
  readonly emissive: number;
}

export interface CompiledWorldPack {
  readonly id: string;
  readonly atlas: MaterialAtlas;
  readonly templates: ReadonlyMap<ResourceId, VolumeTemplate>;
  readonly specimens: readonly AssemblySpecimen[];
  resolve(request: AssemblyRequest): ResolvedAssembly;
  fieldStyle(view: WorldFieldView): WorldFieldStyle;
}
