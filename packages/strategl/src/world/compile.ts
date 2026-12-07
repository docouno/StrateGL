import { readAttribute } from '../layout/attributes.js';
import type { ChannelMapping, Footprint } from '../layout/model.js';
import type { VolumeTemplate } from '../render/backend.js';
import { fitsVolumeExtent } from '../render/limits.js';
import { accentColor, checkedView, compileAppearance, tintColor } from './appearance.js';
import { createMaterialAtlas } from './atlas.js';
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
  Assembly,
  AssemblyBox,
  AssemblyLocalBox,
  AssemblyPart,
  AssemblyRequest,
  AssemblyRole,
  AssemblyScale,
  AssemblySize,
  AssemblySpecimen,
  AssemblyStage,
  AssemblyVariant,
  AssemblyVariantRef,
  CompiledWorldPack,
  ResolvedAssembly,
  WorldPack,
} from './types.js';
import {
  addId,
  check,
  checkObject,
  deepFreeze,
  forEachDense,
  isPlainObject,
  normZero,
  own,
} from './validate.js';

type TemplatePart = Pick<AssemblyPart, 'template' | 'material'>;

interface CompiledStage {
  readonly id: string;
  readonly threshold: number;
  readonly boxes: readonly AssemblyBox[];
  readonly shell: AssemblyBox;
  readonly full: readonly TemplatePart[];
  readonly coarse: readonly TemplatePart[];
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
}

const FLAT_TEMPLATE = 'rectangle';

function resourceId(...parts: readonly string[]): string {
  return parts.map((part) => part.replace(/[%/]/g, (ch) => (ch === '%' ? '%25' : '%2F'))).join('/');
}

function finiteAttribute(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function checkedEnvelope(value: unknown, context: string, specimen = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  const rounded = normZero(Math.fround(value));
  if (!fitsVolumeExtent(value) || !fitsVolumeExtent(rounded) || (specimen && rounded <= 0)) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  return rounded;
}

/** Compile the shared render resources and resolve instances independently of a backend. */
export function compileWorldPack(rawPack: WorldPack): CompiledWorldPack {
  const pack = checkObject(rawPack, 'WorldPack') as unknown as WorldPack;
  const id = addId(new Set(), own(pack, 'id'), 'WorldPack');
  const label = `pack "${id}"`;
  const appearance = compileAppearance(pack);
  const atlas = createMaterialAtlas(own(pack, 'materials')!);

  const materials = new Map<string, 'accent' | 'outline' | undefined>();
  forEachDense(pack.materials.tiles, `materials.tiles in ${label}`, (tile) => {
    const tintSource = own(tile, 'tintSource');
    check(
      tintSource === undefined || tintSource === 'outline' || tintSource === 'accent',
      `Invalid tintSource for material "${tile.id}" in ${label}`,
    );
    materials.set(tile.id, tintSource);
  });

  function checkMaterial(material: unknown, context: string): string {
    check(
      typeof material === 'string' && materials.has(material),
      `Unknown material "${String(material)}" in ${context}`,
    );
    return material;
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
  const variants = new Map<string, CompiledVariant>();
  const assemblyIds = new Set<string>();

  function compileStage(
    rawStage: AssemblyStage,
    ref: AssemblyVariantRef,
    context: string,
    coarseMaterial: string,
    stageId: string,
    threshold: number,
  ): CompiledStage {
    const rawBoxes = own(rawStage, 'boxes');
    check(
      Array.isArray(rawBoxes) && rawBoxes.length > 0,
      `Expected a nonempty stage in ${context}`,
    );
    const boxes: AssemblyBox[] = [];
    forEachDense(rawBoxes, `${context} boxes`, (box, i) => {
      const checked = checkObject(box, `${context} box ${i}`) as unknown as AssemblyBox;
      checkMaterial(own(checked, 'material'), context);
      boxes.push(normalizedBox(checked, `${context} box ${i}`));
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
      return { template, material };
    });
    const shell = enclosingBox(boxes, coarseMaterial);
    const template = resourceId(ref.assembly, ref.variant, stageId, 'coarse');
    templates.set(template, boxTemplate([shell]));
    return {
      id: stageId,
      threshold,
      boxes,
      shell,
      full,
      coarse: [{ template, material: coarseMaterial }],
    };
  }

  function compileVariant(rawVariant: AssemblyVariant, ref: AssemblyVariantRef): CompiledVariant {
    const context = `variant "${ref.assembly}/${ref.variant}"`;
    const coarseMaterial = checkMaterial(own(rawVariant, 'coarseMaterial'), context);
    const planMaterial = checkMaterial(own(rawVariant, 'planMaterial'), context);
    const rawSizes = own(rawVariant, 'sizes');
    const rawStages = own(rawVariant, 'stages');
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
      const size = checkObject(rawSize, `${context} size ${index}`) as unknown as AssemblySize;
      const footprint: Footprint = Object.freeze(copyFootprint(own(size, 'footprint')!, context));
      const key = `${footprint[0]}×${footprint[1]}`;
      addId(sizeIds, key, context);
      const specimenLabel = `specimen "${ref.assembly}/${ref.variant}/${key}"`;
      const rawEnvelope = own(size, 'heightEnvelope');
      const envelope = checkedEnvelope(rawEnvelope, specimenLabel, true);
      const rawPorts = own(size, 'ports');
      check(
        rawPorts === undefined || Array.isArray(rawPorts),
        `Expected physical ports in ${specimenLabel}`,
      );
      const ports = copyPorts(rawPorts ?? [], footprint, specimenLabel, rawEnvelope);
      sizes.push({
        footprint,
        heightEnvelope: normZero(rawEnvelope as number),
        envelope,
        ports,
      });
    });

    const stageIds = new Set<string>();
    let previousThreshold = -Infinity;
    const stages: CompiledStage[] = [];
    forEachDense(rawStages, `${context} stages`, (rawStage, index) => {
      const stage = checkObject(rawStage, `${context} stage ${index}`) as unknown as AssemblyStage;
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

    const rawChannels = own(rawVariant, 'channels');
    check(
      rawChannels === undefined || Array.isArray(rawChannels),
      `Invalid channels in ${context}`,
    );
    const channels = new Map<ChannelMapping['channel'], string>();
    if (rawChannels !== undefined) {
      forEachDense(rawChannels, `${context} channels`, (rawMapping, index) => {
        const mapping = checkObject(
          rawMapping,
          `${context} channel ${index}`,
        ) as unknown as ChannelMapping;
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
          `Invalid or duplicate channel "${String(channel)}" in ${context}`,
        );
        channels.set(channel, attribute);
      });
    }

    return {
      ...ref,
      label: `placement of "${ref.assembly}/${ref.variant}"`,
      sizes,
      stages,
      stageAttr: channels.get('stage'),
      heightAttr: channels.get('height'),
      colorAttr: channels.get('color'),
      indicatorAttr: channels.get('indicator'),
      flat: [
        {
          template: FLAT_TEMPLATE,
          material: planMaterial,
        },
      ],
    };
  }

  const rawAssemblies = own(pack, 'assemblies');
  check(
    Array.isArray(rawAssemblies) && rawAssemblies.length > 0,
    `Expected assemblies in ${label}`,
  );
  forEachDense(rawAssemblies, `assemblies in ${label}`, (rawAssembly, index) => {
    const assembly = checkObject(
      rawAssembly,
      `assembly ${index} in ${label}`,
    ) as unknown as Assembly;
    const assemblyId = addId(assemblyIds, own(assembly, 'id'), label);
    const rawVariants = own(assembly, 'variants');
    check(
      Array.isArray(rawVariants) && rawVariants.length > 0,
      `Expected variants in assembly "${assemblyId}"`,
    );
    const variantIds = new Set<string>();
    forEachDense(rawVariants, `variants in assembly "${assemblyId}"`, (rawVariant, vIndex) => {
      const source = checkObject(
        rawVariant,
        `variant ${vIndex} in assembly "${assemblyId}"`,
      ) as unknown as AssemblyVariant;
      const variantId = addId(variantIds, own(source, 'id'), `assembly "${assemblyId}"`);
      const variant = compileVariant(source, { assembly: assemblyId, variant: variantId });
      variants.set(resourceId(variant.assembly, variant.variant), variant);
    });
  });

  function target(rawRef: unknown, context: string): CompiledVariant {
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
      `Unknown variant "${String(assembly)}/${String(variant)}" for ${context}`,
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
  const landmarks = new Map<string, CompiledVariant>();
  if (rawLandmarks !== undefined) {
    for (const kind of Object.keys(rawLandmarks)) {
      check(kind.length > 0, `Invalid landmark kind in ${label}`);
      landmarks.set(kind, target(rawLandmarks[kind], `landmark "${kind}"`));
    }
  }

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

  return {
    id,
    atlas,
    templates,
    specimens: frozenSpecimens,
    fieldStyle: appearance.fieldStyle,
    resolve,
  };

  function resolve(rawRequest: AssemblyRequest): ResolvedAssembly {
    if (!isPlainObject(rawRequest)) {
      throw new RangeError('Expected an object for AssemblyRequest');
    }
    const request = rawRequest as unknown as AssemblyRequest;
    const rawSource = own(request, 'source');
    if (!isPlainObject(rawSource)) {
      throw new RangeError('Expected an object for AssemblySource');
    }
    const sourceObj = rawSource;
    const sourceType = own(sourceObj, 'type');
    const view = checkedView(own(request, 'view')!, false);
    const detail = own(request, 'detail');
    if (detail !== undefined && detail !== 'full' && detail !== 'coarse') {
      throw new RangeError(`Invalid detail "${String(detail)}"`);
    }
    const attributes = own(request, 'attributes');
    if (attributes !== undefined && (typeof attributes !== 'object' || attributes === null)) {
      throw new RangeError('Invalid attributes record');
    }
    const overrides = own(request, 'appearance');

    let variant: CompiledVariant;
    let stage: CompiledStage | undefined;
    let footprint: Footprint;
    let envelope: number;
    let specimenLit: boolean | undefined;

    if (sourceType === 'specimen') {
      const specimenId = own(sourceObj as { readonly id: string }, 'id');
      const item = typeof specimenId === 'string' ? catalog.get(specimenId) : undefined;
      if (item === undefined) {
        throw new RangeError(`Unknown specimen "${String(specimenId)}" in ${label}`);
      }
      const lit = own(sourceObj as { readonly lit?: boolean }, 'lit');
      if (lit !== undefined && typeof lit !== 'boolean') {
        throw new RangeError(`Invalid specimen lit "${String(lit)}"`);
      }
      ({ variant, stage, envelope } = item);
      footprint = item.specimen.footprint;
      specimenLit = lit;
    } else if (sourceType === 'node' || sourceType === 'landmark') {
      if (sourceType === 'node') {
        variant = node;
      } else {
        const kind = own(sourceObj as { readonly kind: string }, 'kind');
        if (typeof kind !== 'string' || kind.length === 0) {
          throw new RangeError(`Invalid landmark kind "${String(kind)}"`);
        }
        variant = landmarks.get(kind) ?? fallback;
      }
      const placed = sourceObj as {
        readonly footprint: Footprint;
        readonly heightEnvelope: number;
      };
      footprint = copyFootprint(own(placed, 'footprint')!, variant.label);
      envelope = checkedEnvelope(own(placed, 'heightEnvelope'), variant.label);
    } else {
      throw new RangeError(`Invalid assembly source type "${String(sourceType)}"`);
    }

    if (stage === undefined) {
      const rawMetric =
        variant.stageAttr === undefined ? undefined : readAttribute(attributes, variant.stageAttr);
      const metric = finiteAttribute(rawMetric);
      stage = variant.stages[0]!;
      if (metric !== undefined) {
        for (let i = variant.stages.length - 1; i >= 0; i--) {
          if (variant.stages[i]!.threshold <= metric) {
            stage = variant.stages[i]!;
            break;
          }
        }
      }
    }

    const rawHeight =
      variant.heightAttr === undefined ? undefined : readAttribute(attributes, variant.heightAttr);
    const height = finiteAttribute(rawHeight) ?? 1;
    const clampedHeight = height <= 0 ? 0 : height >= 1 ? 1 : height;
    const scaledHeight = normZero(Math.fround(envelope * clampedHeight));
    const flat = view.mode === 'plan' || scaledHeight === 0;
    const scale: AssemblyScale = [footprint[0], footprint[1], flat ? 1 : scaledHeight];
    const coarse = detail === 'coarse';

    const mappedColor =
      variant.colorAttr === undefined ? undefined : readAttribute(attributes, variant.colorAttr);
    const overrideAccent =
      overrides !== undefined &&
      typeof overrides === 'object' &&
      overrides !== null &&
      Object.hasOwn(overrides, 'accent')
        ? overrides.accent
        : undefined;
    const resolvedAccentSrgb = accentColor(mappedColor) ?? accentColor(overrideAccent);
    const accent =
      resolvedAccentSrgb !== undefined
        ? tintColor(resolvedAccentSrgb, view.monochrome)
        : appearance.defaultAccentTint(view.theme, view.monochrome);
    const outlineTint = appearance.outlineTint(view.theme, view.monochrome);

    const templateParts = flat ? variant.flat : coarse ? stage.coarse : stage.full;
    const parts: AssemblyPart[] = new Array<AssemblyPart>(templateParts.length);
    for (let i = 0; i < templateParts.length; i++) {
      const part = templateParts[i]!;
      parts[i] = {
        template: part.template,
        material: part.material,
        tint: materials.get(part.material) === 'outline' ? outlineTint : accent,
      };
    }

    const indicator =
      specimenLit ??
      (variant.indicatorAttr !== undefined &&
        readAttribute(attributes, variant.indicatorAttr) === true);

    let silhouette: ResolvedAssembly['silhouette'];
    if (flat) {
      silhouette = { type: 'rectangle', footprint };
    } else if (coarse) {
      silhouette = {
        type: 'boxes',
        boxes: [
          {
            min: scalePoint(stage.shell.min, scale),
            max: scalePoint(stage.shell.max, scale),
          },
        ],
      };
    } else {
      const boxes: AssemblyLocalBox[] = new Array<AssemblyLocalBox>(stage.boxes.length);
      for (let i = 0; i < stage.boxes.length; i++) {
        const box = stage.boxes[i]!;
        boxes[i] = {
          min: scalePoint(box.min, scale),
          max: scalePoint(box.max, scale),
        };
      }
      silhouette = { type: 'boxes', boxes };
    }

    return {
      assembly: variant.assembly,
      variant: variant.variant,
      stage: stage.id,
      footprint,
      origin: ASSEMBLY_ORIGIN,
      scale,
      parts,
      accent,
      emissive: indicator ? 1 : 0,
      silhouette,
    };
  }
}
