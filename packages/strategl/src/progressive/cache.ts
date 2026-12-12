import { check, isAttachedArrayBuffer, isPlainObject } from '../guards.js';
import type { WorldPack } from '../world/types.js';
import type { CompleteDelivery } from './delivery.js';
import { sameVersion, type GraphSnapshot, type GraphSource, type GraphVersion } from './source.js';

const FORMAT = 'strategl.graph.1';
const PAGE_BYTES = 256 * 1024;

// Web Crypto has no streaming interface. Hash fixed-size pages, then the
// ordered page digests. Only cache users pay for traversal or hashing.
async function digest(value: unknown, signal: AbortSignal): Promise<string> {
  const page = new Uint8Array(PAGE_BYTES);
  const bytes = new DataView(page.buffer);
  let offset = 0;
  const blocks: Uint8Array[] = [];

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
      page[offset++] = 6;
      bytes.setUint32(offset, input.length);
      offset += 4;
      for (let i = 0; i < input.length; i++) {
        check(Object.hasOwn(input, i), 'Sparse graph cache input');
        yield* write(input[i], depth + 1);
      }
    } else if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) {
      const view = ArrayBuffer.isView(input);
      const buffer = view ? input.buffer : input;
      check(isAttachedArrayBuffer(buffer), 'Invalid graph cache buffer');
      page[offset++] = 7;
      yield* write(Object.prototype.toString.call(input));
      yield* write(view ? input.byteOffset : 0);
      yield* write(input.byteLength);
      const source = new Uint8Array(buffer, view ? input.byteOffset : 0, input.byteLength);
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

export async function saveSnapshot(
  version: GraphVersion,
  fingerprint: string,
  result: CompleteDelivery,
  signal: AbortSignal,
): Promise<GraphSnapshot> {
  signal.throwIfAborted();
  const copy = structuredClone({ format: FORMAT, version, fingerprint, result } as const);
  const checksum = await digest(copy, signal);
  return { ...copy, checksum };
}

export async function verifySnapshot(
  cache: GraphSnapshot,
  source: GraphSource,
  pack: WorldPack,
  signal: AbortSignal,
): Promise<void> {
  const { format, version, fingerprint: key, result, checksum } = cache;
  check(format === FORMAT && result.phase === 'complete', 'Unknown graph snapshot format');
  check(sameVersion(version, source.version), 'Stale graph snapshot version');
  check(key === (await fingerprint(source, pack, signal)), 'Graph snapshot input changed');
  check(
    checksum === (await digest({ format, version, fingerprint: key, result }, signal)),
    'Invalid graph snapshot checksum',
  );
}
