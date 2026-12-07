import { readAttribute } from '../layout/attributes.js';
import type { ChannelMapping, Footprint, Port } from '../layout/model.js';
import type { VolumeTemplate } from '../render/backend.js';
import { fitsVolumeHeight, ISO_HEIGHT } from '../viewport/geometry.js';
import { accentColor, compileAppearance, tintColor } from './appearance.js';
import { addId, check, createMaterialAtlas } from './atlas.js';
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
  AssemblyPart,
  AssemblyPoint,
  AssemblyRequest,
  AssemblySpecimen,
  AssemblyStage,
  AssemblyVariant,
  AssemblyVariantRef,
  CompiledWorldPack,
  ResolvedAssembly,
  WorldPack,
} from './types.js';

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
  readonly sizes: readonly (Pick<AssemblySpecimen, 'footprint' | 'heightEnvelope' | 'ports'> & {
    readonly envelope: number;
  })[];
  readonly channels: ReadonlyMap<ChannelMapping['channel'], string>;
  readonly stages: readonly CompiledStage[];
  readonly flat: readonly TemplatePart[];
}

function resourceId(...parts: readonly string[]): string {
  return JSON.stringify(parts);
}

function finiteAttribute(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function checkedEnvelope(value: number, context: string, specimen = false): number {
  const rounded = Math.fround(value);
  check(
    Number.isFinite(value) && value >= 0 && Number.isFinite(rounded) && (!specimen || rounded > 0),
    `Invalid height envelope in ${context}`,
  );
  return rounded;
}

function checkProjectedHeight(height: number, context: string): void {
  check(fitsVolumeHeight(height), `Projected height exceeds Float32 range in ${context}`);
}

const FLAT_TEMPLATE = resourceId('rectangle');

/** Compile the shared render resources and resolve instances independently of a backend. */
export function compileWorldPack(pack: WorldPack): CompiledWorldPack {
  const { id } = pack;
  const label = `pack "${id}"`;
  addId(new Set(), id, 'WorldPack');
  const appearance = compileAppearance(pack);
  const atlas = createMaterialAtlas(pack.materials);
  const materials = new Map(
    pack.materials.tiles.map(({ id: material, tint }) => {
      check(
        tint === undefined || tint === 'outline' || tint === 'accent',
        `Invalid tint for material "${material}" in ${label}`,
      );
      return [material, tint] as const;
    }),
  );
  function checkMaterial(material: string, context: string): void {
    check(materials.has(material), `Unknown material "${material}" in ${context}`);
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
    stage: AssemblyStage,
    ref: AssemblyVariantRef,
    context: string,
    coarseMaterial: string,
  ): CompiledStage {
    check(stage.boxes.length > 0, `Expected a nonempty stage in ${context}`);
    const boxes = stage.boxes.map((box, i) => {
      checkMaterial(box.material, context);
      return normalizedBox(box, `${context} box ${i}`);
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
      const template = resourceId(ref.assembly, ref.variant, stage.id, 'full', String(i));
      templates.set(template, boxTemplate(group));
      return { template, material };
    });
    const shell = enclosingBox(boxes, coarseMaterial);
    const template = resourceId(ref.assembly, ref.variant, stage.id, 'coarse');
    templates.set(template, boxTemplate([shell]));
    return {
      id: stage.id,
      threshold: stage.threshold,
      boxes,
      shell,
      full,
      coarse: [{ template, material: coarseMaterial }],
    };
  }

  function compileVariant(source: AssemblyVariant, ref: AssemblyVariantRef): CompiledVariant {
    const context = `variant "${ref.assembly}/${ref.variant}"`;
    checkMaterial(source.coarseMaterial, context);
    checkMaterial(source.planMaterial, context);
    check(
      source.sizes.length > 0 && source.stages.length > 0,
      `Expected sizes and stages in ${context}`,
    );
    const sizeIds = new Set<string>();
    const sizes = source.sizes.map((size) => {
      const footprint = copyFootprint(size.footprint, context);
      const key = footprint.join('×');
      addId(sizeIds, key, context);
      const specimenLabel = `specimen "${ref.assembly}/${ref.variant}/${key}"`;
      const envelope = checkedEnvelope(size.heightEnvelope, specimenLabel, true);
      const ports = copyPorts(size.ports ?? [], footprint, specimenLabel, size.heightEnvelope);
      for (const { id, z } of ports) {
        check(
          Number.isFinite(Math.fround(ISO_HEIGHT * z)),
          `Projected height exceeds Float32 range in ${specimenLabel} port "${id}"`,
        );
      }
      return { footprint, heightEnvelope: size.heightEnvelope, envelope, ports };
    });
    const stageIds = new Set<string>();
    let threshold = -Infinity;
    const stages = source.stages.map((stage) => {
      addId(stageIds, stage.id, context);
      const stageLabel = `${context}, stage "${stage.id}"`;
      check(
        Number.isFinite(stage.threshold) && stage.threshold > threshold,
        `Invalid stage threshold in ${stageLabel}`,
      );
      threshold = stage.threshold;
      return compileStage(stage, ref, stageLabel, source.coarseMaterial);
    });
    const channels = new Map<ChannelMapping['channel'], string>();
    for (const { attribute, channel } of source.channels ?? []) {
      check(
        typeof attribute === 'string' &&
          attribute.length > 0 &&
          (channel === 'stage' ||
            channel === 'height' ||
            channel === 'color' ||
            channel === 'indicator') &&
          !channels.has(channel),
        `Invalid or duplicate channel "${channel}" in ${context}`,
      );
      channels.set(channel, attribute);
    }
    return {
      ...ref,
      sizes,
      stages,
      channels,
      flat: [
        {
          template: FLAT_TEMPLATE,
          material: source.planMaterial,
        },
      ],
    };
  }

  for (const assembly of pack.assemblies) {
    addId(assemblyIds, assembly.id, label);
    check(assembly.variants.length > 0, `Expected variants in assembly "${assembly.id}"`);
    const variantIds = new Set<string>();
    for (const source of assembly.variants) {
      addId(variantIds, source.id, `assembly "${assembly.id}"`);
      const variant = compileVariant(source, { assembly: assembly.id, variant: source.id });
      variants.set(resourceId(variant.assembly, variant.variant), variant);
    }
  }

  function target(ref: AssemblyVariantRef, context: string): CompiledVariant {
    const variant = ref ? variants.get(resourceId(ref.assembly, ref.variant)) : undefined;
    check(
      variant !== undefined,
      `Unknown variant "${ref?.assembly}/${ref?.variant}" for ${context}`,
    );
    return variant;
  }
  const node = target(pack.node, 'node');
  const fallback = target(pack.landmarkFallback, 'landmark fallback');
  const landmarks = new Map(
    Object.entries(pack.landmarks ?? {}).map(([kind, ref]) => {
      check(kind.length > 0, `Invalid landmark kind in ${label}`);
      return [kind, target(ref, `landmark "${kind}"`)] as const;
    }),
  );

  const specimens: AssemblySpecimen[] = [];
  const catalog = new Map<
    string,
    {
      specimen: AssemblySpecimen;
      variant: CompiledVariant;
      stage: CompiledStage;
      envelope: number;
    }
  >();
  for (const variant of variants.values()) {
    const landmarkKinds = [...landmarks]
      .filter(([, value]) => value === variant)
      .map(([kind]) => kind);
    const roles: AssemblySpecimen['roles'][number][] = [];
    if (variant === node) {
      roles.push('node');
    }
    if (variant === fallback) {
      roles.push('landmarkFallback');
    }
    if (landmarkKinds.length) {
      roles.push('landmark');
    }
    for (const stage of variant.stages) {
      for (const { envelope, ...size } of variant.sizes) {
        const specimenId = resourceId(
          variant.assembly,
          variant.variant,
          stage.id,
          ...size.footprint.map(String),
        );
        checkProjectedHeight(envelope * stage.shell.max[2], `specimen ${specimenId}`);
        const specimen: AssemblySpecimen = {
          id: specimenId,
          assembly: variant.assembly,
          variant: variant.variant,
          stage: stage.id,
          ...size,
          roles,
          landmarkKinds,
          origin: ASSEMBLY_ORIGIN,
        };
        specimens.push(specimen);
        catalog.set(specimen.id, { specimen, variant, stage, envelope });
      }
    }
  }

  return { id, atlas, templates, specimens, fieldStyle: appearance.fieldStyle, resolve };

  function resolve({
    source,
    view,
    detail,
    attributes,
    appearance: overrides,
  }: AssemblyRequest): ResolvedAssembly {
    let variant: CompiledVariant;
    let stage: CompiledStage | undefined;
    let footprint: Footprint;
    let envelope: number;
    let ports: readonly Port[];

    if (source.type === 'specimen') {
      const item = catalog.get(source.id);
      check(item !== undefined, `Unknown specimen "${source.id}" in ${label}`);
      ({ variant, stage, envelope } = item);
      ({ footprint, ports } = item.specimen);
    } else {
      variant = source.type === 'node' ? node : (landmarks.get(source.kind) ?? fallback);
      const context = `placement of "${variant.assembly}/${variant.variant}"`;
      footprint = copyFootprint(source.footprint, context);
      ports = copyPorts(source.ports, footprint, context);
      envelope = checkedEnvelope(source.heightEnvelope, context);
    }

    function attribute(channel: ChannelMapping['channel']) {
      const key = variant.channels.get(channel);
      return key === undefined ? undefined : readAttribute(attributes, key);
    }

    const metric = finiteAttribute(attribute('stage'));
    stage ??=
      variant.stages.findLast(({ threshold }) => metric !== undefined && threshold <= metric) ??
      variant.stages[0]!;
    const height = finiteAttribute(attribute('height')) ?? 1;
    const scaledHeight = Math.fround(envelope * Math.max(0, Math.min(1, height)));
    const flat = view.mode === 'plan' || scaledHeight === 0;
    if (!flat) {
      checkProjectedHeight(
        scaledHeight * stage.shell.max[2],
        `variant "${variant.assembly}/${variant.variant}", stage "${stage.id}"`,
      );
    }
    const scale: AssemblyPoint = [footprint[0], footprint[1], flat ? 1 : scaledHeight];
    const coarse = detail === 'coarse';
    const palette = appearance.palette(view);
    const accent =
      accentColor(attribute('color')) ?? accentColor(overrides?.accent) ?? palette.accent;
    const tint = tintColor(accent, view.monochrome);
    const outlineTint = tintColor(palette.outline, view.monochrome);
    const parts = (flat ? variant.flat : coarse ? stage.coarse : stage.full).map((part) => ({
      ...part,
      tint: materials.get(part.material) === 'outline' ? outlineTint : tint,
    }));
    const emissive =
      (source.type === 'specimen' ? source.lit : undefined) ?? attribute('indicator') === true;

    return {
      assembly: variant.assembly,
      variant: variant.variant,
      stage: stage.id,
      footprint,
      origin: ASSEMBLY_ORIGIN,
      ports,
      scale,
      parts,
      tint,
      emissive: Number(emissive),
      style: appearance.fieldStyle(view),
      silhouette: flat
        ? { type: 'rectangle', footprint }
        : {
            type: 'boxes',
            boxes: (coarse ? [stage.shell] : stage.boxes).map(({ min, max }) => ({
              min: scalePoint(min, scale),
              max: scalePoint(max, scale),
            })),
          },
    };
  }
}
