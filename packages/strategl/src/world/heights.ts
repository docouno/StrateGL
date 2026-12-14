import type { ChannelMapping } from '../layout/model.js';
import { fitsVolumeExtent } from '../render/limits.js';
import type { AssemblyVariantRef, WorldPack } from './types.js';
import {
  addId,
  check,
  checkObject,
  forEachDense,
  formatValue,
  isPlainObject,
  normalizedBox,
  normZero,
  own,
} from './validate.js';

export interface HeightStage {
  readonly threshold: number;
  readonly maxZ: number;
}

export interface VariantHeightRule {
  readonly stageAttr: string | undefined;
  readonly heightAttr: string | undefined;
  readonly stages: readonly HeightStage[];
}

export interface HeightSpec {
  readonly id: string;
  readonly node: VariantHeightRule;
  readonly fallback: VariantHeightRule;
  readonly landmarks: Readonly<Record<string, VariantHeightRule>>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function resourceId(...parts: readonly string[]): string {
  return parts.map((part) => part.replace(/[%/]/g, (ch) => (ch === '%' ? '%25' : '%2F'))).join('/');
}

export function readChannels(
  source: Record<string, unknown>,
  context: string,
): Map<ChannelMapping['channel'], string> {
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

export function bindVariants<T>(
  pack: Record<string, unknown>,
  label: string,
  read: (source: Record<string, unknown>, ref: AssemblyVariantRef, context: string) => T,
): {
  readonly variants: Map<string, T>;
  readonly node: T;
  readonly fallback: T;
  readonly landmarks: Map<string, T>;
  readonly landmark: (kind: string) => T;
} {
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

/** Extract only stage/height rules from a WorldPack without compiling GPU materials or meshes. */
export function extractHeightSpec(rawPack: WorldPack): HeightSpec {
  const pack = checkObject(rawPack, 'WorldPack');
  const id = addId(new Set(), own(pack, 'id'), 'WorldPack');
  const label = `pack "${id}"`;
  const {
    node,
    fallback,
    landmarks: landmarkMap,
  } = bindVariants(pack, label, (source, _, context): VariantHeightRule => {
    const rawStages = own(source, 'stages');
    check(Array.isArray(rawStages) && rawStages.length > 0, `Expected stages in ${context}`);
    const stageIds = new Set<string>();
    let previousThreshold = -Infinity;
    const stages: HeightStage[] = [];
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
      stages.push({ threshold: normZero(threshold), maxZ: top });
    });
    const channels = readChannels(source, context);
    return {
      stageAttr: channels.get('stage'),
      heightAttr: channels.get('height'),
      stages,
    };
  });
  const landmarks: Record<string, VariantHeightRule> = Object.create(null) as Record<
    string,
    VariantHeightRule
  >;
  for (const [kind, rule] of landmarkMap) {
    landmarks[kind] = rule;
  }
  return { id, node, fallback, landmarks };
}

let defaultPrismsSpec: HeightSpec | undefined;

/** Built-in Prisms stage/height recipe without constructing material tiles or render meshes. */
export function defaultPrismsHeightSpec(): HeightSpec {
  if (defaultPrismsSpec) {
    return defaultPrismsSpec;
  }
  const stages: HeightStage[] = Array.from({ length: 6 }, (_, index) => ({
    threshold: normZero(index / 6),
    maxZ: normZero(Math.fround(0.31 + index * 0.127 + 0.05)),
  }));
  const node: VariantHeightRule = { stageAttr: 'metric', heightAttr: undefined, stages };
  const fallback: VariantHeightRule = {
    stageAttr: undefined,
    heightAttr: undefined,
    stages: [{ threshold: 0, maxZ: normZero(Math.fround(0.61)) }],
  };
  defaultPrismsSpec = {
    id: 'prisms',
    node,
    fallback,
    landmarks: Object.create(null) as Record<string, VariantHeightRule>,
  };
  return defaultPrismsSpec;
}

/** Validate a source heightEnvelope consistently across layout, worker, pyramid, and WorldPack. */
export function checkedEnvelope(value: unknown, context: string, rejectSubnormal = false): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    !fitsVolumeExtent(value)
  ) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  const rounded = normZero(Math.fround(value));
  if (!fitsVolumeExtent(rounded) || (rejectSubnormal && value > 0 && rounded === 0)) {
    throw new RangeError(`Invalid height envelope in ${context}`);
  }
  return rounded;
}

/** Compute the exact rendered actualHeight from pre-read stage/height attribute values. */
export function resolveRuleHeightValues(
  rule: VariantHeightRule,
  envelopeF32: number,
  stageValue: unknown,
  heightValue: unknown,
): number {
  const { stages } = rule;
  let stage = stages[0]!;
  const metric = finiteNumber(stageValue);
  if (metric !== undefined) {
    for (let i = stages.length - 1; i >= 0; i--) {
      if (stages[i]!.threshold <= metric) {
        stage = stages[i]!;
        break;
      }
    }
  }
  let scale = 1;
  const raw = finiteNumber(heightValue);
  if (raw !== undefined) {
    scale = raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
  }
  const scaledHeight = normZero(Math.fround(envelopeF32 * scale));
  return stage.maxZ * scaledHeight;
}

/** Compute the exact rendered actualHeight matching compileWorldPack().resolve(). */
function resolveRuleHeight(
  rule: VariantHeightRule,
  envelopeF32: number,
  attributes: Record<string, unknown> | undefined,
): number {
  const { stageAttr, heightAttr } = rule;
  const stageValue =
    stageAttr !== undefined &&
    attributes !== undefined &&
    Object.prototype.propertyIsEnumerable.call(attributes, stageAttr)
      ? attributes[stageAttr]
      : undefined;
  const heightValue =
    heightAttr !== undefined &&
    attributes !== undefined &&
    Object.prototype.propertyIsEnumerable.call(attributes, heightAttr)
      ? attributes[heightAttr]
      : undefined;
  return resolveRuleHeightValues(rule, envelopeF32, stageValue, heightValue);
}

export function landmarkRule(spec: HeightSpec, kind: string): VariantHeightRule {
  return Object.hasOwn(spec.landmarks, kind) ? spec.landmarks[kind]! : spec.fallback;
}

export function resolveSpecHeight(
  spec: HeightSpec,
  landmarkKind: string | undefined,
  heightEnvelope: number,
  attributes: Record<string, unknown> | undefined,
): number {
  const rule = landmarkKind === undefined ? spec.node : landmarkRule(spec, landmarkKind);
  return resolveRuleHeight(rule, checkedEnvelope(heightEnvelope, 'placement'), attributes);
}
