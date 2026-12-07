import type { ChannelMapping, Footprint, Port } from '../layout/model.js';
import type { PackedAttributes } from '../layout/snapshot.js';
import type { MaterialAtlas, ResourceId, SrgbColor, VolumeTemplate } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';

export type AssemblyPoint = readonly [u: number, v: number, z: number];
export type AssemblyTint = readonly [red: number, green: number, blue: number];

export interface AssemblyBox {
  /** Strictly ordered corners in normalized footprint and height coordinates. */
  readonly min: AssemblyPoint;
  readonly max: AssemblyPoint;
  readonly material: ResourceId;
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
  readonly tint?: 'accent' | 'outline';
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

export interface WorldPalette {
  readonly background: SrgbColor;
  readonly field: SrgbColor;
  readonly outline: SrgbColor;
  readonly hairline: SrgbColor;
  readonly contact: SrgbColor;
  readonly accent: SrgbColor;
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
  readonly contact: WorldStroke & { readonly radius: number };
}

export interface WorldView {
  readonly mode: ViewMode;
  readonly theme?: 'dark' | 'light';
  readonly monochrome?: boolean;
  /** CSS-pixel pitch of a cell, independent of DPR. */
  readonly cellPitchCss?: number;
}

export interface WorldPack {
  readonly id: string;
  readonly materials: WorldMaterials;
  readonly palettes: { readonly dark: WorldPalette; readonly light: WorldPalette };
  readonly field: {
    readonly outlineWidthCss: number;
    readonly hairline: {
      readonly widthCss: number;
      readonly minCellPitchCss: number;
      readonly modes: readonly ViewMode[];
    };
    readonly contact: { readonly widthCss: number; readonly radius: number };
  };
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
      /** Required even when empty. These are the physical ports from the placement source. */
      readonly ports: readonly Port[];
    })
  | { readonly type: 'specimen'; readonly id: string; readonly lit?: boolean };

export interface AssemblyRequest {
  readonly source: AssemblySource;
  readonly view: WorldView;
  readonly detail?: 'full' | 'coarse';
  readonly attributes?: PackedAttributes;
  readonly appearance?: { readonly accent?: string };
}

export interface AssemblySpecimen extends AssemblyVariantRef {
  readonly id: string;
  readonly stage: string;
  readonly footprint: Footprint;
  readonly heightEnvelope: number;
  readonly origin: AssemblyPoint;
  readonly ports: readonly Port[];
  readonly roles: readonly ('node' | 'landmark' | 'landmarkFallback')[];
  readonly landmarkKinds: readonly string[];
}

export interface AssemblyPart {
  readonly template: ResourceId;
  readonly material: ResourceId;
  readonly tint: AssemblyTint;
}

export type AssemblySilhouette =
  | { readonly type: 'boxes'; readonly boxes: readonly Pick<AssemblyBox, 'min' | 'max'>[] }
  | { readonly type: 'rectangle'; readonly footprint: Footprint };

export interface ResolvedAssembly extends AssemblyVariantRef {
  readonly stage: string;
  readonly footprint: Footprint;
  readonly origin: AssemblyPoint;
  readonly ports: readonly Port[];
  readonly parts: readonly AssemblyPart[];
  /** Physical transform relative to the anchor. Use z=0 as the anchor height in plan. */
  readonly scale: AssemblyPoint;
  /** Shape in physical local coordinates, using the same view and detail as parts. */
  readonly silhouette: AssemblySilhouette;
  readonly tint: AssemblyTint;
  readonly emissive: number;
  readonly style: WorldFieldStyle;
}

export interface CompiledWorldPack {
  readonly id: string;
  readonly atlas: MaterialAtlas;
  readonly templates: ReadonlyMap<ResourceId, VolumeTemplate>;
  readonly specimens: readonly AssemblySpecimen[];
  resolve(request: AssemblyRequest): ResolvedAssembly;
  fieldStyle(view: WorldView): WorldFieldStyle;
}
