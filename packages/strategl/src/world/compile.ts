import { isAttachedArrayBuffer, isTypedArray, typedArrayBuffer } from '../guards.js';
import type { ChannelMapping, Footprint, Scalar } from '../layout/model.js';
import type { PackedAttributes } from '../layout/snapshot.js';
import type { VolumeTemplate } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import { accentColor, checkedView, compileAppearance, tintColor } from './appearance.js';
import { compileMaterials } from './atlas.js';
import {
  bindVariants,
  checkedEnvelope,
  readChannels,
  resourceId,
  type HeightSpec,
  type VariantHeightRule,
} from './heights.js';
import {
  ASSEMBLY_ORIGIN,
  boxTemplate,
  copyFootprint,
  copyPorts,
  enclosingBox,
  scalePoint,
} from './geometry.js';
import type {
  AssemblyBox,
  AssemblyLocalBox,
  AssemblyPart,
  AssemblyRequest,
  AssemblyRole,
  AssemblyScale,
  AssemblySelection,
  AssemblySilhouette,
  AssemblySpecimen,
  AssemblyTint,
  AssemblyVariantRef,
  CompiledWorldPack,
  ResolvedAssembly,
  WorldFieldStyle,
  WorldPack,
  WorldTheme,
} from './types.js';
import {
  addId,
  check,
  checkObject,
  deepFreeze,
  forEachDense,
  formatValue,
  isPlainObject,
  normalizedBox,
  normZero,
  own,
} from './validate.js';

interface TemplatePart {
  readonly template: string;
  readonly material: string;
  readonly outline: boolean;
}

interface CompiledStage {
  readonly id: string;
  readonly threshold: number;
  readonly boxes: readonly AssemblyBox[];
  readonly shell: AssemblyBox;
  readonly coarseBoxes: readonly AssemblyBox[];
  readonly full: readonly TemplatePart[];
  readonly coarse: readonly TemplatePart[];
}

export interface SilhouetteView {
  flat: boolean;
  shell: AssemblyBox | null;
  boxes: readonly AssemblyBox[];
  scaleU: number;
  scaleV: number;
  scaleZ: number;
}

export type SilhouetteResolver = (
  isNode: boolean,
  landmarkKind: string | undefined,
  spanU: number,
  spanV: number,
  heightEnvelope: number,
  attributes: unknown,
  coarse: boolean,
  out: SilhouetteView,
) => void;

const fastSilhouettes = new WeakMap<CompiledWorldPack, SilhouetteResolver>();
const compiledHeightSpecs = new WeakMap<CompiledWorldPack, HeightSpec>();
const compiledWorldPacks = new WeakMap<CompiledWorldPack, WorldPack>();

export function getHeightSpec(world: CompiledWorldPack): HeightSpec {
  return compiledHeightSpecs.get(world)!;
}

export function getWorldPackSnapshot(world: CompiledWorldPack): WorldPack {
  return compiledWorldPacks.get(world)!;
}

interface AttributeEdit {
  readonly key: string;
  readonly value: Scalar;
}

interface AssemblyRenderData {
  readonly footprint: Footprint;
  readonly height: number;
  /** Top of the scaled coarse shell relative to the placement base. */
  readonly actualHeight: number;
  readonly boxes: readonly AssemblyBox[];
  readonly coarseBoxes: readonly AssemblyBox[];
  readonly parts: readonly TemplatePart[];
  readonly flatPart: TemplatePart;
  readonly accent: AssemblyTint;
  readonly outlineMaterials: ReadonlySet<string>;
  readonly emissive: number;
  readonly maxBoxes: number;
  readonly mappedAttributes: ReadonlySet<string>;
}

export const OUTLINE_TINT: AssemblyTint = [-2, 0, 0];
const DEFAULT_ACCENT_TINT: AssemblyTint = [-1, 0, 0];

interface AssemblyOutline {
  readonly stage: string;
  readonly height: number;
  readonly flat: boolean;
  readonly silhouette: AssemblySilhouette;
}

const renderResolvers = new WeakMap<
  CompiledWorldPack,
  {
    resolve(request: AssemblyRequest, edit?: AttributeEdit): AssemblyRenderData;
    outline(request: AssemblyRequest): AssemblyOutline;
    accent(theme: WorldTheme, monochrome: boolean): AssemblyTint;
    fieldStyle(
      mode: ViewMode,
      theme: WorldTheme,
      monochrome: boolean,
      pitch: number,
    ): WorldFieldStyle;
  }
>();

/** Both projections use the same physical height and stage for summary statistics. */
export function placementRequest(
  landmarkKind: string | undefined,
  footprint: Footprint,
  heightEnvelope: number,
  attributes: PackedAttributes,
  accent?: string,
): AssemblyRequest & { readonly source: AssemblySelection } {
  return {
    source:
      landmarkKind === undefined
        ? { type: 'node', footprint, heightEnvelope }
        : { type: 'landmark', kind: landmarkKind, footprint, heightEnvelope },
    view: { mode: 'isometric' },
    attributes,
    ...(accent === undefined ? {} : { appearance: { accent } }),
  };
}

export function resolveAssemblyRender(
  world: CompiledWorldPack,
  request: AssemblyRequest,
  edit?: AttributeEdit,
): AssemblyRenderData {
  return renderResolvers.get(world)!.resolve(request, edit);
}

export function resolveAssemblyOutline(
  world: CompiledWorldPack,
  request: AssemblyRequest,
): AssemblyOutline {
  return renderResolvers.get(world)!.outline(request);
}

function scaledSilhouette(boxes: readonly AssemblyBox[], scale: AssemblyScale): AssemblySilhouette {
  const scaled = new Array<AssemblyLocalBox>(boxes.length);
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]!;
    scaled[i] = { min: scalePoint(box.min, scale), max: scalePoint(box.max, scale) };
  }
  return { type: 'boxes', boxes: scaled };
}

export function coarseSilhouette(data: AssemblyRenderData): AssemblySilhouette {
  const { footprint, height, coarseBoxes } = data;
  return height === 0
    ? { type: 'rectangle', footprint }
    : scaledSilhouette(coarseBoxes, [footprint[0], footprint[1], height]);
}

export function paletteAccent(
  world: CompiledWorldPack,
  theme: WorldTheme,
  monochrome: boolean,
): AssemblyTint {
  return renderResolvers.get(world)!.accent(theme, monochrome);
}

export function paletteFieldStyle(
  world: CompiledWorldPack,
  mode: ViewMode,
  theme: WorldTheme,
  monochrome: boolean,
  pitch: number,
): WorldFieldStyle {
  return renderResolvers.get(world)!.fieldStyle(mode, theme, monochrome, pitch);
}

export function readAssemblyResolver(world: CompiledWorldPack): CompiledWorldPack['resolve'] {
  const resolve: unknown =
    world !== null && typeof world === 'object' ? Reflect.get(world, 'resolve') : undefined;
  check(typeof resolve === 'function', 'Expected a compiled WorldPack');
  return resolve as CompiledWorldPack['resolve'];
}

/** Internal zero-alloc silhouette resolver lookup for packs compiled by compileWorldPack(). */
export function getFastSilhouetteResolver(
  world: CompiledWorldPack,
): SilhouetteResolver | undefined {
  return fastSilhouettes.get(world);
}

interface CompiledVariant extends AssemblyVariantRef {
  readonly label: string;
  readonly sizes: readonly (Pick<AssemblySpecimen, 'footprint' | 'heightEnvelope' | 'ports'> & {
    readonly envelope: number;
  })[];
  readonly stageAttr: string | undefined;
  readonly heightAttr: string | undefined;
  readonly colorAttr: string | undefined;
  readonly indicatorAttr: string | undefined;
  readonly stages: readonly CompiledStage[];
  readonly flat: readonly TemplatePart[];
  readonly maxBoxes: number;
  readonly mappedAttributes: ReadonlySet<string>;
}

const FLAT_TEMPLATE = 'rectangle';

function finiteAttribute(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const canonicalPacks = new WeakSet<WorldPack>();

function copyVariantRef(raw: unknown, context: string): AssemblyVariantRef {
  check(isPlainObject(raw), `Unknown variant in ${context}`);
  const assembly = own(raw, 'assembly');
  const variant = own(raw, 'variant');
  check(
    typeof assembly === 'string' && typeof variant === 'string',
    `Unknown variant in ${context}`,
  );
  return { assembly, variant };
}

function copyColor(raw: unknown, context: string): readonly [number, number, number, number] {
  check(
    Array.isArray(raw) &&
      raw.length === 4 &&
      Object.hasOwn(raw, 0) &&
      Object.hasOwn(raw, 1) &&
      Object.hasOwn(raw, 2) &&
      Object.hasOwn(raw, 3),
    `Invalid color in ${context}`,
  );
  const color: readonly unknown[] = raw;
  return [color[0] as number, color[1] as number, color[2] as number, color[3] as number];
}

function copyPoint(raw: unknown, context: string): readonly [number, number, number] {
  check(
    Array.isArray(raw) &&
      raw.length === 3 &&
      Object.hasOwn(raw, 0) &&
      Object.hasOwn(raw, 1) &&
      Object.hasOwn(raw, 2),
    `Invalid point in ${context}`,
  );
  const point: readonly unknown[] = raw;
  return [point[0] as number, point[1] as number, point[2] as number];
}

function copyPalette(raw: unknown, context: string) {
  const palette = checkObject(raw, context);
  return {
    background: copyColor(own(palette, 'background'), `${context}.background`),
    field: copyColor(own(palette, 'field'), `${context}.field`),
    outline: copyColor(own(palette, 'outline'), `${context}.outline`),
    hairline: copyColor(own(palette, 'hairline'), `${context}.hairline`),
    contact: copyColor(own(palette, 'contact'), `${context}.contact`),
    accent: copyColor(own(palette, 'accent'), `${context}.accent`),
  };
}

/**
 * Snapshot only declared WorldPack fields via own() so extra host properties/methods are ignored,
 * non-enumerable declared fields are included, and post-mount host mutations cannot drift.
 */
export function snapshotWorldPack(rawPack: WorldPack): WorldPack {
  if (canonicalPacks.has(rawPack)) {
    return rawPack;
  }
  const pack = checkObject(rawPack, 'WorldPack');
  const id = own(pack, 'id');
  check(typeof id === 'string', 'Invalid WorldPack id');

  const rawMaterials = checkObject(own(pack, 'materials'), 'WorldPack.materials');
  const rawTiles = own(rawMaterials, 'tiles');
  const tiles: {
    id: string;
    tintSource: 'accent' | 'outline';
    albedo: Uint8Array;
    masks: Uint8Array;
  }[] = [];
  forEachDense(rawTiles, 'WorldPack.materials.tiles', (rawTile, index) => {
    const tile = checkObject(rawTile, `WorldPack.materials.tiles[${index}]`);
    const albedo = own(tile, 'albedo');
    const masks = own(tile, 'masks');
    check(
      isTypedArray(albedo, 'Uint8Array') &&
        isAttachedArrayBuffer(typedArrayBuffer(albedo)) &&
        isTypedArray(masks, 'Uint8Array') &&
        isAttachedArrayBuffer(typedArrayBuffer(masks)),
      `Invalid tile bytes at ${index}`,
    );
    const rawTint = own(tile, 'tintSource');
    tiles.push({
      id: own(tile, 'id') as string,
      tintSource: (rawTint === undefined ? 'accent' : rawTint) as 'accent' | 'outline',
      albedo: new Uint8Array(albedo),
      masks: new Uint8Array(masks),
    });
  });

  const rawPalettes = checkObject(own(pack, 'palettes'), 'WorldPack.palettes');
  const palettes = {
    dark: copyPalette(own(rawPalettes, 'dark'), 'WorldPack.palettes.dark'),
    light: copyPalette(own(rawPalettes, 'light'), 'WorldPack.palettes.light'),
  };

  const rawField = checkObject(own(pack, 'field'), 'WorldPack.field');
  const rawHairline = checkObject(own(rawField, 'hairline'), 'WorldPack.field.hairline');
  const rawModes = own(rawHairline, 'modes');
  const modes: ('isometric' | 'plan')[] = [];
  forEachDense(rawModes, 'WorldPack.field.hairline.modes', (m) => {
    modes.push(m as 'isometric' | 'plan');
  });
  const rawContact = checkObject(own(rawField, 'contact'), 'WorldPack.field.contact');
  const field = {
    outlineWidthCss: own(rawField, 'outlineWidthCss') as number,
    hairline: {
      widthCss: own(rawHairline, 'widthCss') as number,
      minCellPitchCss: own(rawHairline, 'minCellPitchCss') as number,
      modes,
    },
    contact: {
      widthCss: own(rawContact, 'widthCss') as number,
      radiusWorld: own(rawContact, 'radiusWorld') as number,
    },
  };

  const assemblies: WorldPack['assemblies'][number][] = [];
  forEachDense(own(pack, 'assemblies'), 'WorldPack.assemblies', (rawAssembly, aIndex) => {
    const assembly = checkObject(rawAssembly, `WorldPack.assemblies[${aIndex}]`);
    const variants: WorldPack['assemblies'][number]['variants'][number][] = [];
    forEachDense(
      own(assembly, 'variants'),
      `WorldPack.assemblies[${aIndex}].variants`,
      (rawVariant, vIndex) => {
        const variant = checkObject(rawVariant, `variant ${vIndex}`);
        const sizes: {
          footprint: readonly [number, number];
          heightEnvelope: number;
          ports: readonly {
            id: string;
            side: 'uMin' | 'uMax' | 'vMin' | 'vMax';
            u: number;
            v: number;
            z: number;
          }[];
        }[] = [];
        forEachDense(own(variant, 'sizes'), 'variant.sizes', (rawSize, sIndex) => {
          const size = checkObject(rawSize, `size ${sIndex}`);
          const rawFp = own(size, 'footprint');
          check(
            Array.isArray(rawFp) &&
              rawFp.length === 2 &&
              Object.hasOwn(rawFp, 0) &&
              Object.hasOwn(rawFp, 1),
            'Invalid size footprint',
          );
          const fp: readonly unknown[] = rawFp;
          const ports: {
            id: string;
            side: 'uMin' | 'uMax' | 'vMin' | 'vMax';
            u: number;
            v: number;
            z: number;
          }[] = [];
          const rawPorts = own(size, 'ports');
          if (rawPorts !== undefined) {
            forEachDense(rawPorts, 'size.ports', (rawPort, pIndex) => {
              const port = checkObject(rawPort, `port ${pIndex}`);
              ports.push({
                id: own(port, 'id') as string,
                side: own(port, 'side') as 'uMin' | 'uMax' | 'vMin' | 'vMax',
                u: own(port, 'u') as number,
                v: own(port, 'v') as number,
                z: own(port, 'z') as number,
              });
            });
          }
          sizes.push({
            footprint: [fp[0] as number, fp[1] as number],
            heightEnvelope: own(size, 'heightEnvelope') as number,
            ports,
          });
        });

        const stages: {
          id: string;
          threshold: number;
          boxes: readonly {
            min: readonly [number, number, number];
            max: readonly [number, number, number];
            material: string;
          }[];
        }[] = [];
        forEachDense(own(variant, 'stages'), 'variant.stages', (rawStage, stIndex) => {
          const stage = checkObject(rawStage, `stage ${stIndex}`);
          const boxes: {
            min: readonly [number, number, number];
            max: readonly [number, number, number];
            material: string;
          }[] = [];
          forEachDense(own(stage, 'boxes'), 'stage.boxes', (rawBox, bIndex) => {
            const box = checkObject(rawBox, `box ${bIndex}`);
            boxes.push({
              min: copyPoint(own(box, 'min'), 'box.min'),
              max: copyPoint(own(box, 'max'), 'box.max'),
              material: own(box, 'material') as string,
            });
          });
          stages.push({
            id: own(stage, 'id') as string,
            threshold: own(stage, 'threshold') as number,
            boxes,
          });
        });

        const channels: { attribute: string; channel: ChannelMapping['channel'] }[] = [];
        const rawChannels = own(variant, 'channels');
        if (rawChannels !== undefined) {
          forEachDense(rawChannels, 'variant.channels', (rawMapping, cIndex) => {
            const mapping = checkObject(rawMapping, `channel ${cIndex}`);
            channels.push({
              attribute: own(mapping, 'attribute') as string,
              channel: own(mapping, 'channel') as ChannelMapping['channel'],
            });
          });
        }

        variants.push({
          id: own(variant, 'id') as string,
          sizes,
          stages,
          channels,
          coarseMaterial: own(variant, 'coarseMaterial') as string,
          planMaterial: own(variant, 'planMaterial') as string,
        });
      },
    );
    assemblies.push({
      id: own(assembly, 'id') as string,
      variants,
    });
  });

  const landmarks: Record<string, AssemblyVariantRef> = Object.create(null) as Record<
    string,
    AssemblyVariantRef
  >;
  const rawLandmarks = own(pack, 'landmarks');
  if (rawLandmarks !== undefined) {
    check(isPlainObject(rawLandmarks), 'Invalid WorldPack.landmarks');
    for (const kind of Object.keys(rawLandmarks).sort()) {
      landmarks[kind] = copyVariantRef(rawLandmarks[kind], `WorldPack.landmarks.${kind}`);
    }
  }

  const snapshot: WorldPack = {
    id,
    materials: {
      tileWidth: own(rawMaterials, 'tileWidth') as number,
      tileHeight: own(rawMaterials, 'tileHeight') as number,
      tiles,
    },
    palettes,
    field,
    assemblies,
    node: copyVariantRef(own(pack, 'node'), 'node in WorldPack'),
    landmarkFallback: copyVariantRef(
      own(pack, 'landmarkFallback'),
      'landmark fallback in WorldPack',
    ),
    landmarks,
  };
  canonicalPacks.add(snapshot);
  return snapshot;
}

/** Compile the shared render resources and resolve instances independently of a backend. */
export function compileWorldPack(rawPack: WorldPack): CompiledWorldPack {
  const snapshot = snapshotWorldPack(rawPack);
  const pack = checkObject(snapshot, 'WorldPack');
  const id = addId(new Set(), own(pack, 'id'), 'WorldPack');
  const label = `pack "${id}"`;
  const appearance = compileAppearance(pack, id);
  const { atlas, materialIds, outlineMaterials } = compileMaterials(
    own(pack, 'materials'),
    `materials in ${label}`,
  );

  function checkMaterial(material: unknown, context: string): string {
    check(
      typeof material === 'string' && materialIds.has(material),
      `Unknown material "${formatValue(material)}" in ${context}`,
    );
    return material;
  }

  function makePart(template: string, material: string): TemplatePart {
    return { template, material, outline: outlineMaterials.has(material) };
  }

  const templates = new Map<string, VolumeTemplate>([
    [
      FLAT_TEMPLATE,
      boxTemplate(
        [
          {
            min: ASSEMBLY_ORIGIN,
            max: [1, 1, 0],
            material: '',
          },
        ],
        true,
      ),
    ],
  ]);

  function compileStage(
    stage: Record<string, unknown>,
    ref: AssemblyVariantRef,
    context: string,
    coarseMaterial: string,
    stageId: string,
    threshold: number,
  ): CompiledStage {
    const rawBoxes = own(stage, 'boxes');
    check(
      Array.isArray(rawBoxes) && rawBoxes.length > 0,
      `Expected a nonempty stage in ${context}`,
    );
    const boxes: AssemblyBox[] = [];
    forEachDense(rawBoxes, `${context} boxes`, (rawBox, i) => {
      const box = normalizedBox(rawBox, `${context} box ${i}`);
      checkMaterial(box.material, context);
      boxes.push(box);
    });
    // Preserve declaration order across materials, including equal-depth surfaces.
    const groups: { material: string; boxes: AssemblyBox[] }[] = [];
    for (const box of boxes) {
      const last = groups.at(-1);
      if (last?.material === box.material) {
        last.boxes.push(box);
      } else {
        groups.push({ material: box.material, boxes: [box] });
      }
    }
    const full = groups.map(({ material, boxes: group }, i) => {
      const template = resourceId(ref.assembly, ref.variant, stageId, 'full', String(i));
      templates.set(template, boxTemplate(group));
      return makePart(template, material);
    });
    const shell = enclosingBox(boxes, coarseMaterial);
    const coarseBoxes = [shell];
    const template = resourceId(ref.assembly, ref.variant, stageId, 'coarse');
    templates.set(template, boxTemplate(coarseBoxes));
    return {
      id: stageId,
      threshold,
      boxes,
      shell,
      coarseBoxes,
      full,
      coarse: [makePart(template, coarseMaterial)],
    };
  }

  function compileVariant(
    source: Record<string, unknown>,
    ref: AssemblyVariantRef,
    context: string,
  ): CompiledVariant {
    const coarseMaterial = checkMaterial(own(source, 'coarseMaterial'), context);
    const planMaterial = checkMaterial(own(source, 'planMaterial'), context);
    const rawSizes = own(source, 'sizes');
    const rawStages = own(source, 'stages');
    check(
      Array.isArray(rawSizes) &&
        rawSizes.length > 0 &&
        Array.isArray(rawStages) &&
        rawStages.length > 0,
      `Expected sizes and stages in ${context}`,
    );

    const sizeIds = new Set<string>();
    const sizes: CompiledVariant['sizes'][number][] = [];
    forEachDense(rawSizes, `${context} sizes`, (rawSize, index) => {
      const size = checkObject(rawSize, `${context} size ${index}`);
      const footprint: Footprint = Object.freeze(copyFootprint(own(size, 'footprint'), context));
      check(
        Number.isInteger(footprint[0]) && Number.isInteger(footprint[1]),
        `Expected an integer specimen footprint in ${context}`,
      );
      const key = `${footprint[0]}×${footprint[1]}`;
      addId(sizeIds, key, context);
      const specimenLabel = `specimen "${ref.assembly}/${ref.variant}/${key}"`;
      const rawEnvelope = own(size, 'heightEnvelope');
      const envelope = checkedEnvelope(rawEnvelope, specimenLabel);
      check(envelope > 0, `Invalid height envelope in ${specimenLabel}`);
      const heightEnvelope = normZero(rawEnvelope as number);
      const rawPorts = own(size, 'ports');
      check(
        rawPorts === undefined || Array.isArray(rawPorts),
        `Expected physical ports in ${specimenLabel}`,
      );
      const ports = copyPorts(rawPorts ?? [], footprint, specimenLabel, heightEnvelope);
      sizes.push({
        footprint,
        heightEnvelope,
        envelope,
        ports,
      });
    });

    const stageIds = new Set<string>();
    let previousThreshold = -Infinity;
    const stages: CompiledStage[] = [];
    forEachDense(rawStages, `${context} stages`, (rawStage, index) => {
      const stage = checkObject(rawStage, `${context} stage ${index}`);
      const stageId = addId(stageIds, own(stage, 'id'), context);
      const stageLabel = `${context}, stage "${stageId}"`;
      const threshold = own(stage, 'threshold');
      check(
        typeof threshold === 'number' &&
          Number.isFinite(threshold) &&
          threshold > previousThreshold,
        `Invalid stage threshold in ${stageLabel}`,
      );
      previousThreshold = threshold;
      stages.push(
        compileStage(stage, ref, stageLabel, coarseMaterial, stageId, normZero(threshold)),
      );
    });

    const channels = readChannels(source, context);
    return {
      ...ref,
      label: `placement of "${ref.assembly}/${ref.variant}"`,
      sizes,
      stages,
      stageAttr: channels.get('stage'),
      heightAttr: channels.get('height'),
      colorAttr: channels.get('color'),
      indicatorAttr: channels.get('indicator'),
      flat: [makePart(FLAT_TEMPLATE, planMaterial)],
      maxBoxes: stages.reduce((max, stage) => Math.max(max, stage.boxes.length), 1),
      mappedAttributes: new Set(channels.values()),
    };
  }

  const { variants, node, fallback, landmarks, landmark } = bindVariants(
    pack,
    label,
    compileVariant,
  );
  const specimens: AssemblySpecimen[] = [];
  const catalog = new Map<
    string,
    {
      readonly specimen: AssemblySpecimen;
      readonly variant: CompiledVariant;
      readonly stage: CompiledStage;
      readonly envelope: number;
    }
  >();
  for (const variant of variants.values()) {
    const landmarkKinds: string[] = [];
    for (const [kind, value] of landmarks) {
      if (value === variant) {
        landmarkKinds.push(kind);
      }
    }
    const roles: AssemblyRole[] = [];
    if (variant === node) {
      roles.push('node');
    }
    if (variant === fallback) {
      roles.push('landmarkFallback');
    }
    if (landmarkKinds.length > 0) {
      roles.push('landmark');
    }
    const frozenRoles = Object.freeze(roles);
    const frozenKinds = Object.freeze(landmarkKinds);
    for (const stage of variant.stages) {
      for (const { envelope, footprint, heightEnvelope, ports } of variant.sizes) {
        const specimenId = resourceId(
          variant.assembly,
          variant.variant,
          stage.id,
          String(footprint[0]),
          String(footprint[1]),
        );
        const specimen: AssemblySpecimen = Object.freeze({
          id: specimenId,
          assembly: variant.assembly,
          variant: variant.variant,
          stage: stage.id,
          footprint,
          heightEnvelope,
          ports,
          roles: frozenRoles,
          landmarkKinds: frozenKinds,
          origin: ASSEMBLY_ORIGIN,
        });
        specimens.push(specimen);
        catalog.set(specimen.id, { specimen, variant, stage, envelope });
      }
    }
  }
  const frozenSpecimens = deepFreeze(specimens);
  const compiled: CompiledWorldPack = Object.freeze({
    id,
    atlas,
    templates,
    specimens: frozenSpecimens,
    fieldStyle: appearance.fieldStyle,
    resolve,
  });
  function toHeightRule(v: CompiledVariant): VariantHeightRule {
    return {
      stageAttr: v.stageAttr,
      heightAttr: v.heightAttr,
      stages: v.stages.map((s) => ({ threshold: s.threshold, maxZ: s.shell.max[2] })),
    };
  }
  const landmarkHeightRules: Record<string, VariantHeightRule> = Object.create(null) as Record<
    string,
    VariantHeightRule
  >;
  for (const [kind, v] of landmarks) {
    landmarkHeightRules[kind] = toHeightRule(v);
  }
  compiledHeightSpecs.set(compiled, {
    id,
    node: toHeightRule(node),
    fallback: toHeightRule(fallback),
    landmarks: landmarkHeightRules,
  });
  compiledWorldPacks.set(compiled, snapshot);
  fastSilhouettes.set(compiled, resolveSilhouette);
  renderResolvers.set(compiled, {
    outline(request) {
      const { stage, footprint, height, detail } = resolvePlacement(request);
      const flat = height === 0;
      const boxes = detail === 'coarse' ? stage.coarseBoxes : stage.boxes;
      return {
        stage: stage.id,
        height,
        flat,
        silhouette: flat
          ? { type: 'rectangle', footprint }
          : scaledSilhouette(boxes, [footprint[0], footprint[1], height]),
      };
    },
    resolve(request, edit) {
      const { variant, stage, footprint, height, color, emissive } = resolvePlacement(
        request,
        edit,
      );
      return {
        footprint,
        height,
        actualHeight: stage.shell.max[2] * height,
        boxes: stage.boxes,
        coarseBoxes: stage.coarseBoxes,
        parts: stage.full,
        flatPart: variant.flat[0]!,
        accent: color === undefined ? DEFAULT_ACCENT_TINT : tintColor(color, false),
        outlineMaterials,
        emissive,
        maxBoxes: variant.maxBoxes,
        mappedAttributes: variant.mappedAttributes,
      };
    },
    accent: appearance.defaultAccentTint,
    fieldStyle: appearance.fieldStyleFor,
  });

  return compiled;

  function selectStage(
    variant: CompiledVariant,
    attributes: Record<string, unknown> | undefined,
    edit?: AttributeEdit,
  ): CompiledStage {
    const rawMetric = attribute(variant.stageAttr, attributes, edit);
    const metric = finiteAttribute(rawMetric);
    let stage = variant.stages[0]!;
    if (metric !== undefined) {
      for (let i = variant.stages.length - 1; i >= 0; i--) {
        if (variant.stages[i]!.threshold <= metric) {
          stage = variant.stages[i]!;
          break;
        }
      }
    }
    return stage;
  }

  function scaledHeightFor(
    variant: CompiledVariant,
    envelope: number,
    attributes: Record<string, unknown> | undefined,
    edit?: AttributeEdit,
  ): number {
    const rawHeight = attribute(variant.heightAttr, attributes, edit);
    const height = finiteAttribute(rawHeight) ?? 1;
    const clampedHeight = height <= 0 ? 0 : height >= 1 ? 1 : height;
    return normZero(Math.fround(envelope * clampedHeight));
  }

  function resolveSilhouette(
    isNode: boolean,
    landmarkKind: string | undefined,
    spanU: number,
    spanV: number,
    heightEnvelope: number,
    rawAttributes: unknown,
    coarse: boolean,
    out: SilhouetteView,
  ): void {
    if (rawAttributes !== undefined && !isPlainObject(rawAttributes)) {
      throw new RangeError('Invalid attributes record');
    }
    let variant: CompiledVariant;
    if (isNode) {
      variant = node;
    } else {
      if (typeof landmarkKind !== 'string' || landmarkKind.length === 0) {
        throw new RangeError(`Invalid landmark kind "${formatValue(landmarkKind)}"`);
      }
      variant = landmark(landmarkKind);
    }
    // The picker already validated both spans and the Float32 height column.
    const stage = selectStage(variant, rawAttributes);
    const scaledHeight = scaledHeightFor(variant, heightEnvelope, rawAttributes);
    out.flat = scaledHeight === 0;
    out.shell = !coarse && stage.boxes.length > 1 ? stage.shell : null;
    out.boxes = coarse ? stage.coarseBoxes : stage.boxes;
    out.scaleU = spanU;
    out.scaleV = spanV;
    out.scaleZ = scaledHeight;
  }

  function attribute(
    key: string | undefined,
    attributes: Record<string, unknown> | undefined,
    edit?: AttributeEdit,
  ): unknown {
    if (key === undefined) {
      return undefined;
    }
    if (edit?.key === key) {
      return edit.value;
    }
    return attributes && Object.prototype.propertyIsEnumerable.call(attributes, key)
      ? attributes[key]
      : undefined;
  }

  function resolvePlacement(rawRequest: AssemblyRequest, edit?: AttributeEdit) {
    if (!isPlainObject(rawRequest)) {
      throw new RangeError('Expected an object for AssemblyRequest');
    }
    const rawSource = own(rawRequest, 'source');
    if (!isPlainObject(rawSource)) {
      throw new RangeError('Expected an object for AssemblySource');
    }
    const sourceType = own(rawSource, 'type');
    const view = checkedView(own(rawRequest, 'view'), false);
    const detail = own(rawRequest, 'detail');
    if (detail !== undefined && detail !== 'full' && detail !== 'coarse') {
      throw new RangeError(`Invalid detail "${formatValue(detail)}"`);
    }
    const attributes = own(rawRequest, 'attributes');
    if (attributes !== undefined && !isPlainObject(attributes)) {
      throw new RangeError('Invalid attributes record');
    }
    const overrides = own(rawRequest, 'appearance');
    if (overrides !== undefined && !isPlainObject(overrides)) {
      throw new RangeError('Invalid appearance record');
    }

    let variant: CompiledVariant;
    let stage: CompiledStage | undefined;
    let footprint: Footprint;
    let envelope: number;
    let specimenLit: boolean | undefined;

    if (sourceType === 'specimen') {
      const specimenId = own(rawSource, 'id');
      const item = typeof specimenId === 'string' ? catalog.get(specimenId) : undefined;
      if (item === undefined) {
        throw new RangeError(`Unknown specimen "${formatValue(specimenId)}" in ${label}`);
      }
      const lit = own(rawSource, 'lit');
      if (lit !== undefined && typeof lit !== 'boolean') {
        throw new RangeError(`Invalid specimen lit "${formatValue(lit)}"`);
      }
      ({ variant, stage, envelope } = item);
      footprint = item.specimen.footprint;
      specimenLit = lit;
    } else if (sourceType === 'node' || sourceType === 'landmark') {
      if (sourceType === 'node') {
        variant = node;
      } else {
        const kind = own(rawSource, 'kind');
        if (typeof kind !== 'string' || kind.length === 0) {
          throw new RangeError(`Invalid landmark kind "${formatValue(kind)}"`);
        }
        variant = landmark(kind);
      }
      footprint = copyFootprint(own(rawSource, 'footprint'), variant.label);
      envelope = checkedEnvelope(own(rawSource, 'heightEnvelope'), variant.label);
    } else {
      throw new RangeError(`Invalid assembly source type "${formatValue(sourceType)}"`);
    }

    if (stage === undefined) {
      stage = selectStage(variant, attributes, edit);
    }

    const height = scaledHeightFor(variant, envelope, attributes, edit);
    const mappedColor = attribute(variant.colorAttr, attributes, edit);
    const overrideAccent = overrides !== undefined ? own(overrides, 'accent') : undefined;
    const color = accentColor(mappedColor) ?? accentColor(overrideAccent);
    const indicator = specimenLit ?? attribute(variant.indicatorAttr, attributes, edit) === true;
    return { variant, stage, footprint, height, color, emissive: indicator ? 1 : 0, view, detail };
  }

  function resolve(request: AssemblyRequest): ResolvedAssembly {
    const { variant, stage, footprint, height, color, emissive, view, detail } =
      resolvePlacement(request);
    const flat = view.mode === 'plan' || height === 0;
    const scale: AssemblyScale = [footprint[0], footprint[1], flat ? 1 : height];
    const coarse = detail === 'coarse';
    const accent =
      color !== undefined
        ? tintColor(color, view.monochrome)
        : appearance.defaultAccentTint(view.theme, view.monochrome);
    const outlineTint = appearance.outlineTint(view.theme, view.monochrome);

    const templateParts = flat ? variant.flat : coarse ? stage.coarse : stage.full;
    const parts: AssemblyPart[] = new Array<AssemblyPart>(templateParts.length);
    for (let i = 0; i < templateParts.length; i++) {
      const part = templateParts[i]!;
      parts[i] = {
        template: part.template,
        material: part.material,
        tint: part.outline ? outlineTint : accent,
      };
    }

    const silhouette: AssemblySilhouette = flat
      ? { type: 'rectangle', footprint }
      : scaledSilhouette(coarse ? stage.coarseBoxes : stage.boxes, scale);

    return {
      assembly: variant.assembly,
      variant: variant.variant,
      stage: stage.id,
      footprint,
      origin: ASSEMBLY_ORIGIN,
      scale,
      parts,
      accent,
      emissive,
      silhouette,
    };
  }
}
