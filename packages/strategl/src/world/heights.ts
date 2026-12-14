import type { ChannelMapping } from '../layout/model.js';
import { fitsVolumeExtent } from '../render/limits.js';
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
  readonly node: VariantHeightRule;
  readonly fallback: VariantHeightRule;
  readonly landmarks: Readonly<Record<string, VariantHeightRule>>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStageMaxZ(rawBoxes: unknown, context: string): number {
  check(Array.isArray(rawBoxes) && rawBoxes.length > 0, `Expected a nonempty stage in ${context}`);
  let maxZ = -Infinity;
  forEachDense(rawBoxes, `${context} boxes`, (rawBox, i) => {
    const box = checkObject(rawBox, `${context} box ${i}`);
    const min = own(box, 'min');
    const max = own(box, 'max');
    check(
      Array.isArray(min) && min.length === 3 && Array.isArray(max) && max.length === 3,
      `Invalid box bounds in ${context} box ${i}`,
    );
    const minZ: unknown = min[2];
    const topZ: unknown = max[2];
    check(
      typeof minZ === 'number' &&
        Number.isFinite(minZ) &&
        typeof topZ === 'number' &&
        Number.isFinite(topZ) &&
        minZ >= 0 &&
        topZ <= 1 &&
        topZ > minZ,
      `Invalid box Z range in ${context} box ${i}`,
    );
    const normLow = normZero(Math.fround(minZ));
    const normTop = normZero(Math.fround(topZ));
    check(normLow < normTop, `Box collapses in Float32 in ${context} box ${i}`);
    if (normTop > maxZ) {
      maxZ = normTop;
    }
  });
  return maxZ;
}

function readHeightChannels(
  source: Record<string, unknown>,
  context: string,
): { stageAttr: string | undefined; heightAttr: string | undefined } {
  const rawChannels = own(source, 'channels');
  check(rawChannels === undefined || Array.isArray(rawChannels), `Invalid channels in ${context}`);
  let stageAttr: string | undefined;
  let heightAttr: string | undefined;
  const seen = new Set<ChannelMapping['channel']>();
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
          !seen.has(channel),
        `Invalid or duplicate channel "${formatValue(channel)}" in ${context}`,
      );
      seen.add(channel);
      if (channel === 'stage') {
        stageAttr = attribute;
      } else if (channel === 'height') {
        heightAttr = attribute;
      }
    });
  }
  return { stageAttr, heightAttr };
}

function variantKey(assembly: string, variant: string): string {
  return `${assembly.replace(/[%/]/g, (c) => (c === '%' ? '%25' : '%2F'))}/${variant.replace(/[%/]/g, (c) => (c === '%' ? '%25' : '%2F'))}`;
}

/** Extract only stage/height rules from a WorldPack without compiling GPU materials or meshes. */
export function extractHeightSpec(rawPack: WorldPack): HeightSpec {
  const pack = checkObject(rawPack, 'WorldPack');
  const id = addId(new Set(), own(pack, 'id'), 'WorldPack');
  const label = `pack "${id}"`;
  const rawAssemblies = own(pack, 'assemblies');
  check(
    Array.isArray(rawAssemblies) && rawAssemblies.length > 0,
    `Expected assemblies in ${label}`,
  );
  const variants = new Map<string, VariantHeightRule>();
  const assemblyIds = new Set<string>();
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
        stages.push({
          threshold: normZero(threshold),
          maxZ: readStageMaxZ(own(stage, 'boxes'), stageLabel),
        });
      });
      const { stageAttr, heightAttr } = readHeightChannels(source, context);
      variants.set(variantKey(assemblyId, variantId), { stageAttr, heightAttr, stages });
    });
  });

  function target(rawRef: unknown, context: string): VariantHeightRule {
    if (!isPlainObject(rawRef)) {
      throw new RangeError(`Unknown variant for ${context}`);
    }
    const assembly = own(rawRef, 'assembly');
    const variant = own(rawRef, 'variant');
    const resolved =
      typeof assembly === 'string' && typeof variant === 'string'
        ? variants.get(variantKey(assembly, variant))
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
  const landmarks: Record<string, VariantHeightRule> = Object.create(null) as Record<
    string,
    VariantHeightRule
  >;
  if (rawLandmarks !== undefined) {
    for (const kind of Object.keys(rawLandmarks)) {
      check(kind.length > 0, `Invalid landmark kind in ${label}`);
      landmarks[kind] = target(rawLandmarks[kind], `landmark "${kind}"`);
    }
  }
  return { node, fallback, landmarks };
}

/** Validate a source heightEnvelope consistently with verticalExtent and compileWorldPack. */
export function checkedGraphEnvelope(value: number): number {
  const envelope = normZero(Math.fround(value));
  check(
    typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      fitsVolumeExtent(value) &&
      fitsVolumeExtent(envelope) &&
      (value === 0 || envelope > 0),
    'Invalid graph envelope',
  );
  return envelope;
}

/** Compute the exact rendered actualHeight matching compileWorldPack().resolve(). */
export function resolveRuleHeight(
  rule: VariantHeightRule,
  envelopeF32: number,
  attributes: Record<string, unknown> | undefined,
): number {
  const { stageAttr, heightAttr, stages } = rule;
  let stage = stages[0]!;
  if (stageAttr !== undefined && attributes !== undefined && Object.hasOwn(attributes, stageAttr)) {
    const metric = finiteNumber(attributes[stageAttr]);
    if (metric !== undefined) {
      for (let i = stages.length - 1; i >= 0; i--) {
        if (stages[i]!.threshold <= metric) {
          stage = stages[i]!;
          break;
        }
      }
    }
  }
  let scale = 1;
  if (
    heightAttr !== undefined &&
    attributes !== undefined &&
    Object.hasOwn(attributes, heightAttr)
  ) {
    const raw = finiteNumber(attributes[heightAttr]);
    if (raw !== undefined) {
      scale = raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
    }
  }
  const scaledHeight = normZero(Math.fround(envelopeF32 * scale));
  return stage.maxZ * scaledHeight;
}

export function landmarkRule(spec: HeightSpec, kind: string): VariantHeightRule {
  return Object.hasOwn(spec.landmarks, kind) ? spec.landmarks[kind]! : spec.fallback;
}
