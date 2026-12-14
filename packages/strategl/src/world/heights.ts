import type { ChannelMapping, Scalar } from '../layout/model.js';
import type { PackedAttributes } from '../layout/snapshot.js';
import { fitsVolumeExtent } from '../render/limits.js';
import { normalizedBox } from './geometry.js';
import type { WorldPack } from './types.js';
import {
  addId,
  check,
  checkObject,
  forEachDense,
  formatValue,
  isPlainObject,
  normZero,
  own,
} from './validate.js';

interface StageHeight {
  readonly threshold: number;
  readonly top: number;
}

interface VariantHeight {
  readonly stageAttr: string | undefined;
  readonly heightAttr: string | undefined;
  readonly stages: readonly StageHeight[];
}

export interface HeightResolver {
  readonly id: string;
  height(
    landmarkKind: string | undefined,
    heightEnvelope: number,
    attributes: PackedAttributes,
  ): number;
}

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
  const rounded = normZero(Math.fround(value));
  if (!fitsVolumeExtent(rounded)) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  return rounded;
}

function resolveHeight(
  variant: VariantHeight,
  heightEnvelope: number,
  attributes: PackedAttributes,
): number {
  const envelope = checkedEnvelope(heightEnvelope, 'placement');
  const rawMetric =
    variant.stageAttr === undefined ? undefined : own(attributes, variant.stageAttr);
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
  const rawHeight =
    variant.heightAttr === undefined ? undefined : own(attributes, variant.heightAttr);
  const scale = finiteAttribute(rawHeight) ?? 1;
  const clamped = scale <= 0 ? 0 : scale >= 1 ? 1 : scale;
  return stage.top * normZero(Math.fround(envelope * clamped));
}

function makeResolver(
  id: string,
  node: VariantHeight,
  fallback: VariantHeight,
  landmarks: ReadonlyMap<string, VariantHeight>,
): HeightResolver {
  return {
    id,
    height(landmarkKind, heightEnvelope, attributes) {
      const variant = landmarkKind === undefined ? node : (landmarks.get(landmarkKind) ?? fallback);
      return resolveHeight(variant, heightEnvelope, attributes);
    },
  };
}

let defaultPrisms: HeightResolver | undefined;

/** Built-in Prisms stage/height recipe without constructing material tiles or render meshes. */
export function defaultPrismsHeightResolver(): HeightResolver {
  if (defaultPrisms) {
    return defaultPrisms;
  }
  const stages: StageHeight[] = Array.from({ length: 6 }, (_, index) => ({
    threshold: normZero(index / 6),
    top: normZero(Math.fround(0.31 + index * 0.127 + 0.05)),
  }));
  const node: VariantHeight = { stageAttr: 'metric', heightAttr: undefined, stages };
  const fallback: VariantHeight = {
    stageAttr: undefined,
    heightAttr: undefined,
    stages: [{ threshold: 0, top: normZero(Math.fround(0.61)) }],
  };
  defaultPrisms = makeResolver('prisms', node, fallback, new Map());
  return defaultPrisms;
}

/** Compile only the headless height recipe of a WorldPack, without texture atlases or GPU meshes. */
export function compileHeightResolver(rawPack: WorldPack): HeightResolver {
  const pack = checkObject(rawPack, 'WorldPack');
  const id = addId(new Set(), own(pack, 'id'), 'WorldPack');
  const label = `pack "${id}"`;
  const variants = new Map<string, VariantHeight>();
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
      const context = `variant "${assemblyId}/${variantId}"`;
      const rawStages = own(source, 'stages');
      check(Array.isArray(rawStages) && rawStages.length > 0, `Expected stages in ${context}`);
      const stageIds = new Set<string>();
      let previousThreshold = -Infinity;
      const stages: StageHeight[] = [];
      forEachDense(rawStages, `${context} stages`, (rawStage, sIndex) => {
        const stage = checkObject(rawStage, `${context} stage ${sIndex}`);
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
        const rawBoxes = own(stage, 'boxes');
        check(
          Array.isArray(rawBoxes) && rawBoxes.length > 0,
          `Expected a nonempty stage in ${stageLabel}`,
        );
        let top = 0;
        forEachDense(rawBoxes, `${stageLabel} boxes`, (rawBox, bIndex) => {
          const box = normalizedBox(rawBox, `${stageLabel} box ${bIndex}`);
          if (box.max[2] > top) {
            top = box.max[2];
          }
        });
        stages.push({ threshold: normZero(threshold), top });
      });

      const rawChannels = own(source, 'channels');
      check(
        rawChannels === undefined || Array.isArray(rawChannels),
        `Invalid channels in ${context}`,
      );
      const channels = new Map<ChannelMapping['channel'], string>();
      if (rawChannels !== undefined) {
        forEachDense(rawChannels, `${context} channels`, (rawMapping, cIndex) => {
          const mapping = checkObject(rawMapping, `${context} channel ${cIndex}`);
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

      variants.set(resourceId(assemblyId, variantId), {
        stageAttr: channels.get('stage'),
        heightAttr: channels.get('height'),
        stages,
      });
    });
  });

  function target(rawRef: unknown, context: string): VariantHeight {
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
  const landmarks = new Map<string, VariantHeight>();
  if (rawLandmarks !== undefined) {
    for (const kind of Object.keys(rawLandmarks)) {
      check(kind.length > 0, `Invalid landmark kind in ${label}`);
      landmarks.set(kind, target(rawLandmarks[kind], `landmark "${kind}"`));
    }
  }
  return makeResolver(id, node, fallback, landmarks);
}

export type HeightAttribute = Scalar;
