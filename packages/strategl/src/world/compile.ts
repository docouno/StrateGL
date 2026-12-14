import type { ChannelMapping, Footprint, Scalar } from '../layout/model.js';
import type { VolumeTemplate } from '../render/backend.js';
import { fitsVolumeExtent } from '../render/limits.js';
import type { ViewMode } from '../viewport/geometry.js';
import { accentColor, checkedView, compileAppearance, tintColor } from './appearance.js';
import { compileMaterials } from './atlas.js';
import type { HeightSpec, VariantHeightRule } from './heights.js';
import {
  ASSEMBLY_ORIGIN,
  boxTemplate,
  copyFootprint,
  copyPorts,
  enclosingBox,
  normalizedBox,
  scalePoint,
} from './geometry.js';
import type {
  AssemblyBox,
  AssemblyLocalBox,
  AssemblyPart,
  AssemblyRequest,
  AssemblyRole,
  AssemblyScale,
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

export function getHeightSpec(world: CompiledWorldPack): HeightSpec {
  return compiledHeightSpecs.get(world)!;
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

function resourceId(...parts: readonly string[]): string {
  return parts.map((part) => part.replace(/[%/]/g, (ch) => (ch === '%' ? '%25' : '%2F'))).join('/');
}

function finiteAttribute(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function checkedEnvelope(value: unknown, context: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    !fitsVolumeExtent(value)
  ) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  if (!fitsVolumeExtent(normZero(Math.fround(value)))) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  return normZero(value);
}

function readChannels(source: Record<string, unknown>, context: string) {
  const rawChannels = own(source, 'channels');
  check(rawChannels === undefined || Array.isArray(rawChannels), `Invalid channels in ${context}`);
  const channels = new Map<ChannelMapping['channel'], string>();
  if (rawChannels !== undefined) {
    forEachDense(rawChannels, `${context} channels`, (rawMapping, index) => {
      const mapping = checkObject(rawMapping, `${context} channel ${index}`);
      const attribute = own(mapping, 'attribute');
      const channel = own(mapping, 'channel');
      check(
        typeof attribute === 'string' &&
          attribute.length > 0 &&
          (channel === 'stage' ||
            channel === 'height' ||
            channel === 'color' ||
            channel === 'indicator') &&
          !channels.has(channel),
        `Invalid or duplicate channel "${formatValue(channel)}" in ${context}`,
      );
      channels.set(channel, attribute);
    });
  }
  return channels;
}

function bindVariants<T>(
  pack: Record<string, unknown>,
  label: string,
  read: (source: Record<string, unknown>, ref: AssemblyVariantRef, context: string) => T,
) {
  const variants = new Map<string, T>();
  const assemblyIds = new Set<string>();
  const rawAssemblies = own(pack, 'assemblies');
  check(
    Array.isArray(rawAssemblies) && rawAssemblies.length > 0,
    `Expected assemblies in ${label}`,
  );
  forEachDense(rawAssemblies, `assemblies in ${label}`, (rawAssembly, index) => {
    const assembly = checkObject(rawAssembly, `assembly ${index} in ${label}`);
    const assemblyId = addId(assemblyIds, own(assembly, 'id'), label);
    const rawVariants = own(assembly, 'variants');
    check(
      Array.isArray(rawVariants) && rawVariants.length > 0,
      `Expected variants in assembly "${assemblyId}"`,
    );
    const variantIds = new Set<string>();
    forEachDense(rawVariants, `variants in assembly "${assemblyId}"`, (rawVariant, vIndex) => {
      const source = checkObject(rawVariant, `variant ${vIndex} in assembly "${assemblyId}"`);
      const variantId = addId(variantIds, own(source, 'id'), `assembly "${assemblyId}"`);
      const ref = { assembly: assemblyId, variant: variantId };
      const context = `variant "${assemblyId}/${variantId}"`;
      variants.set(resourceId(assemblyId, variantId), read(source, ref, context));
    });
  });

  function target(rawRef: unknown, context: string): T {
    if (!isPlainObject(rawRef)) {
      throw new RangeError(`Unknown variant for ${context}`);
    }
    const assembly = own(rawRef, 'assembly');
    const variant = own(rawRef, 'variant');
    const resolved =
      typeof assembly === 'string' && typeof variant === 'string'
        ? variants.get(resourceId(assembly, variant))
        : undefined;
    check(
      resolved !== undefined,
      `Unknown variant "${formatValue(assembly)}/${formatValue(variant)}" for ${context}`,
    );
    return resolved;
  }

  const node = target(own(pack, 'node'), 'node');
  const fallback = target(own(pack, 'landmarkFallback'), 'landmark fallback');
  const rawLandmarks = own(pack, 'landmarks');
  check(
    rawLandmarks === undefined || isPlainObject(rawLandmarks),
    `Invalid landmarks map in ${label}`,
  );
  const landmarks = new Map<string, T>();
  if (rawLandmarks !== undefined) {
    for (const kind of Object.keys(rawLandmarks)) {
      check(kind.length > 0, `Invalid landmark kind in ${label}`);
      landmarks.set(kind, target(rawLandmarks[kind], `landmark "${kind}"`));
    }
  }

  return {
    variants,
    node,
    fallback,
    landmarks,
    landmark: (kind: string) => landmarks.get(kind) ?? fallback,
  };
}

interface SilhouetteKey {
  readonly channel: 'stage' | 'height';
  readonly attribute: string;
}

/** Resolve only the keys read by the silhouette, without building render resources. */
export function silhouetteKeys(pack: WorldPack): {
  node: readonly SilhouetteKey[];
  landmark: (kind: string) => readonly SilhouetteKey[];
} {
  const { node, landmark } = bindVariants(
    checkObject(pack, 'WorldPack'),
    'WorldPack',
    (source, _, context) => {
      const channels = readChannels(source, context);
      const stage = channels.get('stage');
      const height = channels.get('height');
      const keys: SilhouetteKey[] = [];
      if (stage !== undefined) {
        keys.push({ channel: 'stage', attribute: stage });
      }
      if (height !== undefined && height !== stage) {
        keys.push({ channel: 'height', attribute: height });
      }
      return keys;
    },
  );
  return { node, landmark };
}

/** Compile the shared render resources and resolve instances independently of a backend. */
export function compileWorldPack(rawPack: WorldPack): CompiledWorldPack {
  const pack = checkObject(rawPack, 'WorldPack');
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
      const heightEnvelope = checkedEnvelope(own(size, 'heightEnvelope'), specimenLabel);
      const envelope = normZero(Math.fround(heightEnvelope));
      check(envelope > 0, `Invalid height envelope in ${specimenLabel}`);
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
    node: toHeightRule(node),
    fallback: toHeightRule(fallback),
    landmarks: landmarkHeightRules,
  });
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
    return attributes && Object.hasOwn(attributes, key) ? attributes[key] : undefined;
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
      envelope = normZero(
        Math.fround(checkedEnvelope(own(rawSource, 'heightEnvelope'), variant.label)),
      );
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
