import { isTypedArray, typedArrayLength } from '../guards.js';
import { afterRead, tableSize, type ReadSignal } from '../layout/validation.js';
import type { SrgbColor } from '../render/backend.js';
import type { AssemblyVariant, AssemblyVariantRef, WorldPack, WorldPalette } from './types.js';
import { check, isPlainObject } from './validate.js';

type Capture<T> = (value: T, signal?: ReadSignal) => T;
type Readers<T> = { [K in keyof T]-?: Capture<NonNullable<T[K]>> };

// Named fields are own properties, regardless of enumerability. Make the
// projection exhaustive even for optional fields, and leave semantic checks
// (IDs, dimensions, references, thresholds, etc.) to compileWorldPack.
function fields<T extends object>(readers: Readers<NoInfer<T>>): Capture<T> {
  const keys = Object.keys(readers) as (keyof T)[];
  return (source, signal) => {
    check(afterRead(isPlainObject(source), signal), 'Expected a WorldPack object');
    const result = {} as T;
    for (const key of keys) {
      if (!afterRead(Object.hasOwn(source, key), signal)) {
        continue;
      }
      const value = afterRead(source[key], signal);
      if (value !== undefined) {
        check(value !== null, 'Invalid WorldPack field');
        result[key] = readers[key](value, signal);
      }
    }
    return result;
  };
}

function rows<T>(read: Capture<T>): Capture<readonly T[]> {
  return (source, signal) => {
    const count = tableSize(source, 'WorldPack', signal);
    const result: T[] = [];
    for (let i = 0; i < count; i++) {
      result.push(read(afterRead(source[i]!, signal), signal));
    }
    return result;
  };
}

function records<T extends object>(readers: Readers<NoInfer<T>>): Capture<readonly T[]> {
  return rows(fields(readers));
}

function scalar<T extends number | string>(value: T): T {
  check(typeof value === 'string' || typeof value === 'number', 'Invalid WorldPack scalar');
  return value;
}

function tuple<T extends readonly number[]>(length: T['length'], requireOwn = true): Capture<T> {
  return (value, signal) => {
    check(tableSize(value, 'WorldPack tuple', signal) === length, 'Invalid WorldPack tuple');
    const result: number[] = [];
    for (let index = 0; index < length; index++) {
      const item = afterRead(value[index], signal);
      check(
        (!requireOwn || afterRead(Object.hasOwn(value, index), signal)) && typeof item === 'number',
        'Invalid WorldPack tuple',
      );
      result.push(item);
    }
    return result as unknown as T;
  };
}

function bytes(value: Uint8Array, signal?: ReadSignal): Uint8Array {
  const length = isTypedArray(value, 'Uint8Array') ? typedArrayLength(value) : 0;
  check(
    length > 0 && afterRead(value.length, signal) === length,
    'Invalid material tile byte array',
  );
  return new Uint8Array(value);
}

const color = tuple<SrgbColor>(4);
const palette = fields<WorldPalette>({
  background: color,
  field: color,
  outline: color,
  hairline: color,
  contact: color,
  accent: color,
});
const reference = fields<AssemblyVariantRef>({ assembly: scalar, variant: scalar });
const variants = records<AssemblyVariant>({
  id: scalar,
  coarseMaterial: scalar,
  planMaterial: scalar,
  sizes: records({
    footprint: tuple(2),
    heightEnvelope: scalar,
    ports: records({ id: scalar, side: scalar, u: scalar, v: scalar, z: scalar }),
  }),
  stages: records({
    id: scalar,
    threshold: scalar,
    // normalizedBox visits min as a dense array and requires own max coordinates.
    boxes: records({ min: tuple(3, false), max: tuple(3), material: scalar }),
  }),
  channels: records({ attribute: scalar, channel: scalar }),
});
const declaration = fields<WorldPack>({
  id: scalar,
  palettes: fields({ dark: palette, light: palette }),
  field: fields({
    outlineWidthCss: scalar,
    hairline: fields({ widthCss: scalar, minCellPitchCss: scalar, modes: rows(scalar) }),
    contact: fields({ widthCss: scalar, radiusWorld: scalar }),
  }),
  materials: fields({
    tileWidth: scalar,
    tileHeight: scalar,
    tiles: records({ id: scalar, tintSource: scalar, albedo: bytes, masks: bytes }),
  }),
  assemblies: records({ id: scalar, variants }),
  node: reference,
  landmarkFallback: reference,
  landmarks(source, signal) {
    // Only the landmark dictionary uses enumerable keys in the compiler.
    check(afterRead(isPlainObject(source), signal), 'Invalid landmarks map');
    const entries: [string, AssemblyVariantRef][] = [];
    for (const kind of afterRead(Object.getOwnPropertyNames(source), signal)) {
      if (afterRead(Object.prototype.propertyIsEnumerable.call(source, kind), signal)) {
        entries.push([kind, reference(afterRead(source[kind]!, signal), signal)]);
      }
    }
    return Object.fromEntries(entries);
  },
});

/** Own the declarative input before compilation, fingerprinting or transfer. */
export function captureWorldPack(pack: WorldPack, signal?: ReadSignal): WorldPack {
  signal?.throwIfAborted();
  return declaration(pack, signal);
}
