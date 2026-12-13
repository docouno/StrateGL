import {
  afterRead,
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  typedArrayBuffer,
  typedArrayLength,
  type ReadSignal,
} from '../guards.js';
import { drain } from '../layout/steps.js';
import type { WorldPack } from '../world/types.js';
import type { CompleteDelivery } from './delivery.js';
import {
  copyVersion,
  GRAPH_SNAPSHOT_FORMAT as FORMAT,
  sameVersion,
  type GraphSnapshot,
  type GraphSource,
  type GraphVersion,
} from './source.js';
import { runSteps } from './steps.js';

const UNKNOWN_FORMAT = 'Unknown graph snapshot format';
const STALE_VERSION = 'Stale graph snapshot version';
const PAGE_BYTES = 256 * 1024;

// Web Crypto has no streaming interface. Hash fixed-size pages, then the
// ordered page digests. Only cache users pay for traversal or hashing.
async function digest(
  value: unknown,
  signal: AbortSignal,
  shared?: ReadonlySet<object>,
): Promise<string> {
  const page = new Uint8Array(PAGE_BYTES);
  const bytes = new DataView(page.buffer);
  let offset = 0;
  const blocks: Uint8Array[] = [];
  const tables = new Map<object, number>();

  // The ordinal of the first occurrence survives a structured clone. Only
  // track shared tables, so an edge and its two ends need no registry entries.
  function reference(input: object): boolean {
    const previous = tables.get(input);
    if (previous === undefined) {
      tables.set(input, tables.size);
      return false;
    }
    page[offset++] = 9;
    bytes.setUint32(offset, previous);
    offset += 4;
    return true;
  }

  function* write(input: unknown, depth = 0): Generator<void> {
    check(depth < 64, 'Invalid graph cache structure');
    if (offset > PAGE_BYTES - 9) {
      // A token never straddles the page boundary. Page lengths are hashed.
      yield;
    }
    if (input === null || input === undefined || typeof input === 'boolean') {
      page[offset++] = input === null ? 0 : input === undefined ? 1 : input ? 2 : 3;
    } else if (typeof input === 'number') {
      page[offset++] = 4;
      bytes.setFloat64(offset, input);
      offset += 8;
    } else if (typeof input === 'string') {
      page[offset++] = 5;
      bytes.setUint32(offset, input.length);
      offset += 4;
      // Preserve lone surrogates, which UTF-8 conversion would collapse.
      for (let i = 0; i < input.length; i++) {
        if (offset > PAGE_BYTES - 2) {
          yield;
        }
        bytes.setUint16(offset, input.charCodeAt(i));
        offset += 2;
      }
    } else if (Array.isArray(input)) {
      if (shared?.has(input) && reference(input)) {
        return;
      }
      page[offset++] = 6;
      bytes.setUint32(offset, input.length);
      offset += 4;
      for (let i = 0; i < input.length; i++) {
        check(Object.hasOwn(input, i), 'Sparse graph cache input');
        yield* write(input[i], depth + 1);
      }
    } else if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) {
      if (reference(input)) {
        return;
      }
      page[offset++] = 7;
      yield* write(Object.prototype.toString.call(input));
      if (ArrayBuffer.isView(input)) {
        yield* write(input.byteOffset);
        yield* write(input.byteLength);
        yield* write(input.buffer, depth + 1);
        return;
      }
      check(isAttachedArrayBuffer(input), 'Invalid graph cache buffer');
      yield* write(input.byteLength);
      const source = new Uint8Array(input);
      for (let i = 0; i < source.length;) {
        if (offset === PAGE_BYTES) {
          yield;
        }
        const size = Math.min(PAGE_BYTES - offset, source.length - i);
        page.set(source.subarray(i, i + size), offset);
        offset += size;
        i += size;
      }
    } else {
      check(isPlainObject(input), 'Unsupported graph cache input');
      if (shared?.has(input) && reference(input)) {
        return;
      }
      page[offset++] = 8;
      const keys = Object.keys(input).sort();
      bytes.setUint32(offset, keys.length);
      offset += 4;
      for (const key of keys) {
        yield* write(key);
        yield* write(input[key], depth + 1);
      }
    }
  }

  const stream = write(value);
  let done = false;
  while (!done) {
    signal.throwIfAborted();
    done = !!stream.next().done;
    blocks.push(new Uint8Array(await crypto.subtle.digest('SHA-256', page.subarray(0, offset))));
    offset = 0;
  }
  signal.throwIfAborted();
  const hashes = new Uint8Array(blocks.length * 32);
  blocks.forEach((block, i) => hashes.set(block, i * 32));
  const result = new Uint8Array(await crypto.subtle.digest('SHA-256', hashes));
  signal.throwIfAborted();
  return Array.from(result, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function fingerprint(
  source: GraphSource,
  pack: WorldPack,
  signal: AbortSignal,
): Promise<string> {
  const {
    origin = { u: 0, v: 0 },
    gap,
    padding,
    minFreeSlots = 1,
    reserveRatio = 0.1,
  } = source.layout ?? {};
  return digest(
    [FORMAT, source.input, { origin, gap, padding, minFreeSlots, reserveRatio }, pack],
    signal,
  );
}

function snapshotChecksum(
  copy: Omit<GraphSnapshot, 'checksum'>,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  // A unary chain can share one grid across all of its regions.
  const shared = new Set<object>(copy.result.snapshot.fragments);
  for (const region of copy.result.model.regions) {
    shared.add(region.cells);
  }
  return digest(copy, signal, shared);
}

const COLUMN_TYPES = [Float64Array, Float32Array, Uint32Array, Int32Array];

/** Preserve shared fragments, cells and column buffers in both directions. */
function* copyDelivery(
  result: CompleteDelivery,
  signal: ReadSignal,
): Generator<void, CompleteDelivery> {
  const copies = new WeakMap<object, object>();
  let visited = 0;
  function* copy(value: unknown): Generator<void, unknown> {
    // The getter that returned this value may have released the remaining fields.
    signal.throwIfAborted();
    if (++visited % 1024 === 0) {
      yield;
    }
    if (value === null || typeof value !== 'object') {
      check(typeof value !== 'function' && typeof value !== 'symbol', 'Invalid graph cache value');
      return value;
    }
    const known = copies.get(value);
    if (known) {
      return known;
    }
    if (Array.isArray(value)) {
      const rows = new Array<unknown>(afterRead(value.length, signal));
      copies.set(value, rows);
      for (let i = 0; i < rows.length; i++) {
        check(afterRead(Object.hasOwn(value, i), signal), 'Sparse graph cache input');
        rows[i] = yield* copy(value[i]);
      }
      return rows;
    }
    if (ArrayBuffer.isView(value)) {
      // Use the actual column type and range even when a host shadows properties.
      const tag: unknown = Reflect.get(Uint8Array.prototype, Symbol.toStringTag, value);
      const View = COLUMN_TYPES.find((type) => type.name === tag);
      check(View !== undefined, 'Unsupported graph cache column');
      const offset = Reflect.get(Uint8Array.prototype, 'byteOffset', value);
      const buffer = yield* copy(typedArrayBuffer(value));
      check(isAttachedArrayBuffer(buffer), 'Invalid graph cache buffer');
      const view = new View(buffer, offset, typedArrayLength(value));
      copies.set(value, view);
      return view;
    }
    if (!isPlainObject(value, signal)) {
      check(isAttachedArrayBuffer(value), 'Invalid graph cache buffer');
      const source = new Uint8Array(value);
      const bytes = new Uint8Array(source.length);
      copies.set(value, bytes.buffer);
      for (let i = 0; i < source.length; i += PAGE_BYTES) {
        bytes.set(source.subarray(i, i + PAGE_BYTES), i);
        yield;
      }
      return bytes.buffer;
    }
    const fields: Record<string, unknown> = {};
    copies.set(value, fields);
    for (const key of afterRead(Object.getOwnPropertyNames(value), signal)) {
      if (!afterRead(Object.prototype.propertyIsEnumerable.call(value, key), signal)) {
        continue;
      }
      const field = yield* copy(value[key]);
      if (key in fields) {
        // Prototype names, including __proto__, are ordinary attribute keys.
        Object.defineProperty(fields, key, {
          value: field,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        fields[key] = field;
      }
    }
    return fields;
  }
  return (yield* copy(result)) as CompleteDelivery;
}

/** Reject unrelated headers without borrowing their payload. Take ownership
 * of a matching delivery before the host can transfer its buffers on return. */
export function captureSnapshot(
  cache: GraphSnapshot,
  expected: GraphVersion,
  signal: ReadSignal,
): GraphSnapshot | string {
  const format = afterRead(cache.format, signal);
  if (format !== FORMAT) {
    return UNKNOWN_FORMAT;
  }
  const version = copyVersion(afterRead(cache.version, signal), signal);
  if (!sameVersion(version, expected)) {
    return STALE_VERSION;
  }
  return {
    format,
    version,
    fingerprint: afterRead(cache.fingerprint, signal),
    result: drain(copyDelivery(afterRead(cache.result, signal), signal)),
    checksum: afterRead(cache.checksum, signal),
  };
}

export async function saveSnapshot(
  version: GraphVersion,
  fingerprint: string,
  result: CompleteDelivery,
  signal: AbortSignal,
): Promise<GraphSnapshot> {
  signal.throwIfAborted();
  const context = { format: FORMAT, version: { ...version }, fingerprint } as const;
  // runSteps starts in a new task, leaving the ready frame free to finish.
  // Cancellation stops the generator without calling either completion handler.
  let cancel: () => void;
  const delivery = await new Promise<CompleteDelivery>((resolve, reject) => {
    cancel = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error('Graph snapshot cancelled'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    runSteps(copyDelivery(result, signal), resolve, reject, signal);
  }).finally(() => signal.removeEventListener('abort', cancel));
  const copy = { ...context, result: delivery };
  return { ...copy, checksum: await snapshotChecksum(copy, signal) };
}

export async function verifySnapshot(
  cache: GraphSnapshot,
  source: GraphSource,
  pack: WorldPack,
  signal: AbortSignal,
): Promise<void> {
  const { format, version, fingerprint: key, result, checksum } = cache;
  check(format === FORMAT && result.phase === 'complete', UNKNOWN_FORMAT);
  check(sameVersion(version, source.version), STALE_VERSION);
  check(key === (await fingerprint(source, pack, signal)), 'Graph snapshot input changed');
  check(
    checksum === (await snapshotChecksum({ format, version, fingerprint: key, result }, signal)),
    'Invalid graph snapshot checksum',
  );
}
