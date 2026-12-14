import { isAttachedArrayBuffer, isTypedArray, typedArrayBuffer } from '../guards.js';
import type { ChannelMapping } from '../layout/model.js';
import type { PackedAttributes } from '../layout/snapshot.js';
import { fitsVolumeExtent } from '../render/limits.js';
import { normalizedBox } from './geometry.js';
import type { AssemblyVariantRef, WorldPack } from './types.js';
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

export interface HeightResolver {
  readonly id: string;
  height(
    landmarkKind: string | undefined,
    heightEnvelope: number,
    attributes: PackedAttributes,
  ): number;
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

function readHeightRules(rawPack: WorldPack) {
  const pack = checkObject(rawPack, 'WorldPack');
  const id = addId(new Set(), own(pack, 'id'), 'WorldPack');
  const label = `pack "${id}"`;
  const bound = bindVariants(pack, label, (source, _, context): VariantHeightRule => {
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
  return { id, ...bound };
}

/** Extract only stage/height rules from a WorldPack without compiling GPU materials or meshes. */
export function extractHeightSpec(rawPack: WorldPack): HeightSpec {
  const { node, fallback, landmarks: landmarkMap } = readHeightRules(rawPack);
  const landmarks: Record<string, VariantHeightRule> = Object.create(null) as Record<
    string,
    VariantHeightRule
  >;
  for (const [kind, rule] of landmarkMap) {
    landmarks[kind] = rule;
  }
  return { node, fallback, landmarks };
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

function makeResolver(
  id: string,
  node: VariantHeightRule,
  fallback: VariantHeightRule,
  landmarks: ReadonlyMap<string, VariantHeightRule>,
): HeightResolver {
  return {
    id,
    height(landmarkKind, heightEnvelope, attributes) {
      const rule = landmarkKind === undefined ? node : (landmarks.get(landmarkKind) ?? fallback);
      return resolveRuleHeight(rule, checkedEnvelope(heightEnvelope, 'placement'), attributes);
    },
  };
}

let defaultPrisms: HeightResolver | undefined;

/** Built-in Prisms stage/height recipe without constructing material tiles or render meshes. */
export function defaultPrismsHeightResolver(): HeightResolver {
  if (defaultPrisms) {
    return defaultPrisms;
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
  defaultPrisms = makeResolver('prisms', node, fallback, new Map());
  return defaultPrisms;
}

/** Compile only the headless height recipe of a WorldPack, without texture atlases or GPU meshes. */
export function compileHeightResolver(rawPack: WorldPack): HeightResolver {
  const { id, node, fallback, landmarks } = readHeightRules(rawPack);
  return makeResolver(id, node, fallback, landmarks);
}

const canonicalPacks = new WeakSet<WorldPack>();

export function isCanonicalWorldPack(pack: WorldPack): boolean {
  return canonicalPacks.has(pack);
}

function copyVariantRef(raw: unknown, context: string): AssemblyVariantRef {
  check(
    raw !== null && typeof raw === 'object' && !Array.isArray(raw),
    `Unknown variant in ${context}`,
  );
  const ref = raw as Record<string, unknown>;
  const assembly = own(ref, 'assembly');
  const variant = own(ref, 'variant');
  check(
    typeof assembly === 'string' && typeof variant === 'string',
    `Unknown variant in ${context}`,
  );
  return { assembly, variant };
}

function copyColor(raw: unknown, context: string): readonly [number, number, number, number] {
  check(Array.isArray(raw) && raw.length === 4, `Invalid color in ${context}`);
  const color: readonly unknown[] = raw;
  return [color[0] as number, color[1] as number, color[2] as number, color[3] as number];
}

function copyPoint(raw: unknown, context: string): readonly [number, number, number] {
  check(Array.isArray(raw) && raw.length === 3, `Invalid point in ${context}`);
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
    tiles.push({
      id: own(tile, 'id') as string,
      tintSource: (own(tile, 'tintSource') ?? 'accent') as 'accent' | 'outline',
      albedo: albedo.slice(),
      masks: masks.slice(),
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
          check(Array.isArray(rawFp) && rawFp.length === 2, 'Invalid size footprint');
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

  const landmarks: Record<string, AssemblyVariantRef> = {};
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
