import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import type { Attributes, LayoutGraph, Port } from '../layout/model.js';
import { drain } from '../layout/steps.js';
import type { WorldPack } from '../world/types.js';
import type { CompleteDelivery } from './produce.js';
import {
  copyVersion,
  GRAPH_SNAPSHOT_FORMAT as FORMAT,
  sameVersion,
  type GraphSnapshot,
  type GraphSource,
  type GraphVersion,
} from './source.js';
import { runSteps } from './steps.js';
import { toWire, type WireComplete } from './wire.js';

const UNKNOWN_FORMAT = 'Unknown graph snapshot format';
const STALE_VERSION = 'Stale graph snapshot version';
const PAGE_BYTES = 256 * 1024;

export interface StoredGraphSnapshot extends GraphSnapshot {
  readonly fingerprint: string;
  readonly checksum: string;
  readonly payload: WireComplete;
}

class PageHasher {
  private readonly page = new Uint8Array(PAGE_BYTES);
  private readonly view = new DataView(this.page.buffer);
  private offset = 0;
  private readonly blocks: Uint8Array[] = [];

  private async flush(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.offset === 0 && this.blocks.length > 0) {
      return;
    }
    const digest = await crypto.subtle.digest('SHA-256', this.page.subarray(0, this.offset));
    signal.throwIfAborted();
    this.blocks.push(new Uint8Array(digest));
    this.offset = 0;
  }

  private async ensure(bytes: number, signal: AbortSignal): Promise<void> {
    if (this.offset + bytes > PAGE_BYTES) {
      await this.flush(signal);
    }
  }

  async byte(value: number, signal: AbortSignal): Promise<void> {
    await this.ensure(1, signal);
    this.page[this.offset++] = value;
  }

  async u32(value: number, signal: AbortSignal): Promise<void> {
    await this.ensure(4, signal);
    this.view.setUint32(this.offset, value >>> 0);
    this.offset += 4;
  }

  async f64(value: number, signal: AbortSignal): Promise<void> {
    await this.ensure(9, signal);
    this.page[this.offset++] = 4;
    this.view.setFloat64(this.offset, value);
    this.offset += 8;
  }

  async str(value: string, signal: AbortSignal): Promise<void> {
    const len = value.length;
    await this.ensure(5, signal);
    this.page[this.offset++] = 5;
    this.view.setUint32(this.offset, len);
    this.offset += 4;
    // Preserve UTF-16 code units exactly, including lone surrogates.
    for (let i = 0; i < len; i++) {
      if (this.offset + 2 > PAGE_BYTES) {
        await this.flush(signal);
      }
      this.view.setUint16(this.offset, value.charCodeAt(i));
      this.offset += 2;
    }
  }

  async bytes(source: Uint8Array, signal: AbortSignal): Promise<void> {
    let i = 0;
    while (i < source.length) {
      if (this.offset === PAGE_BYTES) {
        await this.flush(signal);
      }
      const chunk = Math.min(PAGE_BYTES - this.offset, source.length - i);
      this.page.set(source.subarray(i, i + chunk), this.offset);
      this.offset += chunk;
      i += chunk;
    }
  }

  async finish(signal: AbortSignal): Promise<string> {
    await this.flush(signal);
    const hashes = new Uint8Array(this.blocks.length * 32);
    for (let i = 0; i < this.blocks.length; i++) {
      hashes.set(this.blocks[i]!, i * 32);
    }
    const final = new Uint8Array(await crypto.subtle.digest('SHA-256', hashes));
    signal.throwIfAborted();
    let hex = '';
    for (let i = 0; i < final.length; i++) {
      hex += final[i]!.toString(16).padStart(2, '0');
    }
    return hex;
  }
}

async function hashGeneric(
  hasher: PageHasher,
  value: unknown,
  signal: AbortSignal,
  depth = 0,
): Promise<void> {
  check(depth < 64, 'Invalid graph cache structure');
  if (value === null || value === undefined || typeof value === 'boolean') {
    await hasher.byte(value === null ? 0 : value === undefined ? 1 : value ? 2 : 3, signal);
  } else if (typeof value === 'number') {
    await hasher.f64(value, signal);
  } else if (typeof value === 'string') {
    await hasher.str(value, signal);
  } else if (Array.isArray(value)) {
    await hasher.byte(6, signal);
    await hasher.u32(value.length, signal);
    for (let i = 0; i < value.length; i++) {
      check(Object.hasOwn(value, i), 'Sparse graph cache input');
      await hashGeneric(hasher, value[i], signal, depth + 1);
    }
  } else if (ArrayBuffer.isView(value)) {
    const buffer = typedArrayBuffer(value);
    check(isAttachedArrayBuffer(buffer), 'Detached graph cache buffer');
    await hasher.byte(7, signal);
    await hasher.str(value.constructor.name, signal);
    await hasher.bytes(new Uint8Array(buffer, value.byteOffset, value.byteLength), signal);
  } else {
    check(isPlainObject(value), 'Unsupported graph cache input');
    await hasher.byte(8, signal);
    const keys = Object.keys(value).sort();
    await hasher.u32(keys.length, signal);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      await hasher.str(key, signal);
      await hashGeneric(hasher, value[key], signal, depth + 1);
    }
  }
}

async function hashPorts(
  hasher: PageHasher,
  ports: readonly Port[] | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (ports === undefined) {
    await hasher.byte(1, signal);
    return;
  }
  await hasher.byte(6, signal);
  await hasher.u32(ports.length, signal);
  for (let i = 0; i < ports.length; i++) {
    const p = ports[i]!;
    await hasher.str(p.id, signal);
    await hasher.str(p.side, signal);
    await hasher.f64(p.u, signal);
    await hasher.f64(p.v, signal);
    await hasher.f64(p.z, signal);
  }
}

async function hashAttributes(
  hasher: PageHasher,
  attrs: Attributes | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (attrs === undefined) {
    await hasher.byte(1, signal);
    return;
  }
  const keys = Object.keys(attrs).sort();
  await hasher.byte(8, signal);
  await hasher.u32(keys.length, signal);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    await hasher.str(k, signal);
    const v = attrs[k];
    if (typeof v === 'number') {
      await hasher.f64(v, signal);
    } else if (typeof v === 'string') {
      await hasher.str(v, signal);
    } else if (typeof v === 'boolean') {
      await hasher.byte(v ? 2 : 3, signal);
    } else {
      await hashGeneric(hasher, v, signal);
    }
  }
}

async function hashGraphInput(
  hasher: PageHasher,
  input: LayoutGraph,
  signal: AbortSignal,
): Promise<void> {
  const { containers, nodes, landmarks, edges } = input;
  await hasher.u32(containers.length, signal);
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i]!;
    await hasher.str(c.id, signal);
    if (c.parentId === null) {
      await hasher.byte(0, signal);
    } else {
      await hasher.str(c.parentId, signal);
    }
    await hashPorts(hasher, c.ports, signal);
  }
  await hasher.u32(nodes.length, signal);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    await hasher.str(n.id, signal);
    await hasher.str(n.containerId, signal);
    if (n.footprint === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.byte(6, signal);
      await hasher.f64(n.footprint[0], signal);
      await hasher.f64(n.footprint[1], signal);
    }
    if (n.heightEnvelope === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.f64(n.heightEnvelope, signal);
    }
    await hashPorts(hasher, n.ports, signal);
    await hashAttributes(hasher, n.attributes, signal);
  }
  await hasher.u32(landmarks.length, signal);
  for (let i = 0; i < landmarks.length; i++) {
    const lm = landmarks[i]!;
    await hasher.str(lm.id, signal);
    await hasher.str(lm.containerId, signal);
    await hasher.str(lm.kind, signal);
    if (lm.footprint === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.byte(6, signal);
      await hasher.f64(lm.footprint[0], signal);
      await hasher.f64(lm.footprint[1], signal);
    }
    if (lm.heightEnvelope === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.f64(lm.heightEnvelope, signal);
    }
    await hashPorts(hasher, lm.ports, signal);
    await hashAttributes(hasher, lm.attributes, signal);
  }
  await hasher.u32(edges.length, signal);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]!;
    await hasher.str(e.id, signal);
    await hasher.str(e.source.entityId, signal);
    if (e.source.portId === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.str(e.source.portId, signal);
    }
    await hasher.str(e.target.entityId, signal);
    if (e.target.portId === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.str(e.target.portId, signal);
    }
    await hasher.byte(e.directed ? 2 : 3, signal);
    if (e.weight === undefined) {
      await hasher.byte(1, signal);
    } else {
      await hasher.f64(e.weight, signal);
    }
    await hashAttributes(hasher, e.metadata, signal);
  }
}

/** Stream-hash the canonical LayoutGraph, normalized LayoutOptions, and WorldPack declaration. */
export async function fingerprint(
  source: Pick<GraphSource, 'input' | 'layout'>,
  pack: WorldPack,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const hasher = new PageHasher();
  await hasher.str(FORMAT, signal);
  const {
    origin = { u: 0, v: 0 },
    gap,
    padding,
    minFreeSlots = 1,
    reserveRatio = 0.1,
  } = source.layout ?? {};
  await hasher.f64(origin.u, signal);
  await hasher.f64(origin.v, signal);
  if (gap === undefined) {
    await hasher.byte(1, signal);
  } else {
    await hasher.f64(gap, signal);
  }
  if (padding === undefined) {
    await hasher.byte(1, signal);
  } else {
    await hasher.f64(padding, signal);
  }
  await hasher.f64(minFreeSlots, signal);
  await hasher.f64(reserveRatio, signal);
  await hashGeneric(hasher, pack, signal);
  await hashGraphInput(hasher, source.input, signal);
  return hasher.finish(signal);
}

async function hashWirePayload(
  hasher: PageHasher,
  payload: WireComplete,
  signal: AbortSignal,
): Promise<void> {
  const seenBuffers = new Map<ArrayBuffer, number>();
  const hashBuffer = async (buf: ArrayBuffer): Promise<void> => {
    check(isAttachedArrayBuffer(buf), 'Invalid graph cache buffer');
    const existing = seenBuffers.get(buf);
    if (existing !== undefined) {
      await hasher.byte(9, signal);
      await hasher.u32(existing, signal);
      return;
    }
    seenBuffers.set(buf, seenBuffers.size);
    await hasher.byte(7, signal);
    await hasher.u32(buf.byteLength, signal);
    await hasher.bytes(new Uint8Array(buf), signal);
  };
  const hashView = async (view: ArrayBufferView): Promise<void> => {
    await hasher.u32(view.byteOffset, signal);
    await hasher.u32(view.byteLength, signal);
    await hashBuffer(typedArrayBuffer(view));
  };

  await hasher.str(payload.phase, signal);
  // SpatialIndex + OverviewIndex
  await hasher.u32(payload.index.schemaVersion, signal);
  await hasher.f64(payload.index.geometryRevision, signal);
  await hasher.u32(payload.index.chunkCount, signal);
  await hasher.u32(payload.index.fragmentCount, signal);
  await hasher.u32(payload.index.entityCount, signal);
  await hashBuffer(payload.index.buffer);
  await hasher.f64(payload.overviewIndex.geometryRevision, signal);
  await hasher.u32(payload.overviewIndex.dimensions, signal);
  await hashView(payload.overviewIndex.boxes);
  await hashView(payload.overviewIndex.indices);
  await hashView(payload.overviewIndex.refs);
  await hashView(payload.overviewIndex.levels);

  // Snapshot metadata + pooled chunks
  const { snapshot, model } = payload;
  await hasher.u32(snapshot.schemaVersion, signal);
  await hasher.f64(snapshot.geometryRevision, signal);
  await hasher.f64(snapshot.origin.u, signal);
  await hasher.f64(snapshot.origin.v, signal);
  await hashView(snapshot.fragments.owners);
  await hasher.u32(snapshot.fragments.rows.length, signal);
  for (let i = 0; i < snapshot.fragments.rows.length; i++) {
    const f = snapshot.fragments.rows[i]!;
    await hasher.f64(f.u, signal);
    await hasher.f64(f.v, signal);
    await hasher.f64(f.spanU, signal);
    await hasher.f64(f.spanV, signal);
    await hasher.f64(f.bounds.minU, signal);
    await hasher.f64(f.bounds.minV, signal);
    await hasher.f64(f.bounds.minZ, signal);
    await hasher.f64(f.bounds.maxU, signal);
    await hasher.f64(f.bounds.maxV, signal);
    await hasher.f64(f.bounds.maxHeightZ, signal);
  }
  await hasher.u32(snapshot.chunks.length, signal);
  for (let i = 0; i < snapshot.chunks.length; i++) {
    const c = snapshot.chunks[i]!;
    await hasher.f64(c.cellU, signal);
    await hasher.f64(c.cellV, signal);
    await hasher.f64(c.geometryRevision, signal);
    await hasher.f64(c.attributeRevision, signal);
    await hasher.f64(c.bounds.minU, signal);
    await hasher.f64(c.bounds.minV, signal);
    await hasher.f64(c.bounds.minZ, signal);
    await hasher.f64(c.bounds.maxU, signal);
    await hasher.f64(c.bounds.maxV, signal);
    await hasher.f64(c.bounds.maxHeightZ, signal);
    await hashView(c.origin);
    for (const table of [c.nodes, c.landmarks]) {
      await hashView(table.spanU);
      await hashView(table.spanV);
      await hashView(table.entityIndex);
      await hashView(table.fragmentIndex);
      await hashView(table.u);
      await hashView(table.v);
      await hashView(table.baseZ);
      await hashView(table.heightEnvelope);
    }
    await hashView(c.ground.fragmentIndex);
    await hashView(c.ground.minU);
    await hashView(c.ground.minV);
    await hashView(c.ground.maxU);
    await hashView(c.ground.maxV);
    for (const sec of [c.corridors, c.edges]) {
      await hashView(sec.t0);
      await hashView(sec.t1);
      await hashView(sec.pathIndex);
      await hashView(sec.spanIndex);
    }
  }
  await hasher.u32(snapshot.corridorIds.length, signal);
  for (const id of snapshot.corridorIds) {
    await hasher.str(id, signal);
  }
  await hashView(snapshot.corridorSpans.offsets);
  await hashView(snapshot.corridorSpans.startU);
  await hashView(snapshot.corridorSpans.startV);
  await hashView(snapshot.corridorSpans.endU);
  await hashView(snapshot.corridorSpans.endV);
  await hashView(snapshot.corridorSpans.distance);

  // Summary model
  await hasher.u32(model.root, signal);
  await hashView(model.regionByFragment);
  await hashView(model.regionByRank);
  await hashView(model.cells.values);
  await hashView(model.cells.runs);
  await hasher.u32(model.regions.length, signal);
  for (let i = 0; i < model.regions.length; i++) {
    const r = model.regions[i]!;
    await hasher.str(r.kind, signal);
    await hasher.u32(r.fragmentIndex, signal);
    await hasher.f64(r.parent, signal);
    await hasher.u32(r.end, signal);
    await hasher.u32(r.level, signal);
    await hasher.u32(r.tileU, signal);
    await hasher.u32(r.tileV, signal);
    await hasher.f64(r.extent, signal);
    await hasher.u32(r.count, signal);
    await hasher.f64(r.occupiedArea, signal);
    await hasher.f64(r.density, signal);
    await hasher.f64(r.heightSum, signal);
    await hasher.f64(r.meanHeight, signal);
    await hasher.f64(r.bounds.minU, signal);
    await hasher.f64(r.bounds.minV, signal);
    await hasher.f64(r.bounds.minZ, signal);
    await hasher.f64(r.bounds.maxU, signal);
    await hasher.f64(r.bounds.maxV, signal);
    await hasher.f64(r.bounds.maxHeightZ, signal);
    await hasher.u32(r.children.length, signal);
    for (let k = 0; k < r.children.length; k++) {
      await hasher.u32(r.children[k]!, signal);
    }
    await hasher.u32(r.rows.length, signal);
    for (let k = 0; k < r.rows.length; k++) {
      await hasher.u32(r.rows[k]!, signal);
    }
    await hasher.u32(r.cells.length, signal);
    for (let k = 0; k < r.cells.length; k++) {
      await hasher.u32(r.cells[k]!, signal);
    }
    if (r.peak === null) {
      await hasher.byte(0, signal);
    } else {
      await hasher.byte(1, signal);
      const p = r.peak;
      await hasher.u32(p.rank, signal);
      await hasher.u32(p.fragmentIndex, signal);
      await hasher.f64(p.u, signal);
      await hasher.f64(p.v, signal);
      await hasher.f64(p.spanU, signal);
      await hasher.f64(p.spanV, signal);
      await hasher.f64(p.heightEnvelope, signal);
      await hasher.f64(p.height, signal);
      if (p.address === null) {
        await hasher.byte(0, signal);
      } else {
        await hasher.byte(1, signal);
        await hasher.u32(p.address.chunk, signal);
        await hasher.str(p.address.kind, signal);
        await hasher.u32(p.address.row, signal);
      }
    }
  }
}

async function snapshotChecksum(
  format: string,
  version: GraphVersion,
  key: string,
  payload: WireComplete,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const hasher = new PageHasher();
  await hasher.str(format, signal);
  await hasher.str(version.source, signal);
  await hasher.str(version.view, signal);
  await hasher.str(version.data, signal);
  await hasher.str(version.access, signal);
  await hasher.str(version.layout, signal);
  await hasher.str(key, signal);
  await hashWirePayload(hasher, payload, signal);
  return hasher.finish(signal);
}

const COLUMN_TYPES = [
  ['Float64Array', Float64Array],
  ['Float32Array', Float32Array],
  ['Uint32Array', Uint32Array],
  ['Int32Array', Int32Array],
] as const;

/**
 * Clone a WireComplete payload while preserving shared pooled backing ArrayBuffers.
 * Because pooled chunks share ~10 ArrayBuffers, copying takes a few milliseconds via slice(0).
 */
function* cloneWire(payload: WireComplete): Generator<void, WireComplete> {
  const buffers = new Map<ArrayBuffer, ArrayBuffer>();
  const objects = new WeakMap<object, object>();
  let visited = 0;

  function cloneBuffer(buf: ArrayBuffer): ArrayBuffer {
    check(isAttachedArrayBuffer(buf), 'Invalid graph cache buffer');
    let copy = buffers.get(buf);
    if (!copy) {
      copy = buf.slice(0);
      buffers.set(buf, copy);
    }
    return copy;
  }

  function* copy(value: unknown): Generator<void, unknown> {
    if (++visited % 2048 === 0) {
      yield;
    }
    if (value === null || typeof value !== 'object') {
      check(typeof value !== 'function' && typeof value !== 'symbol', 'Invalid graph cache value');
      return value;
    }
    const existing = objects.get(value);
    if (existing) {
      return existing;
    }
    if (value instanceof ArrayBuffer) {
      return cloneBuffer(value);
    }
    if (ArrayBuffer.isView(value)) {
      const entry = COLUMN_TYPES.find(([tag]) => isTypedArray(value, tag));
      check(entry !== undefined, 'Unsupported graph cache column');
      const [, View] = entry;
      const copiedBuf = cloneBuffer(typedArrayBuffer(value));
      const view = new View(copiedBuf, value.byteOffset, typedArrayLength(value));
      objects.set(value, view);
      return view;
    }
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      objects.set(value, out);
      for (let i = 0; i < value.length; i++) {
        check(Object.hasOwn(value, i), 'Sparse graph cache input');
        out[i] = yield* copy(value[i]);
      }
      return out;
    }
    check(isPlainObject(value), 'Unsupported graph cache object');
    const out: Record<string, unknown> = {};
    objects.set(value, out);
    for (const key of Object.keys(value)) {
      const field = yield* copy(value[key]);
      if (key in out) {
        Object.defineProperty(out, key, {
          value: field,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        out[key] = field;
      }
    }
    return out;
  }

  return (yield* copy(payload)) as WireComplete;
}

/**
 * Validate snapshot format and version synchronously without blocking on payload cloning.
 * Payload cloning and SHA-256 verification run asynchronously in verifySnapshot.
 */
export function captureSnapshot(
  cache: GraphSnapshot,
  expected: GraphVersion,
): StoredGraphSnapshot | string {
  if (!isPlainObject(cache) || cache.format !== FORMAT) {
    return UNKNOWN_FORMAT;
  }
  const version = copyVersion(cache.version);
  if (!sameVersion(version, expected)) {
    return STALE_VERSION;
  }
  const stored = cache as unknown as StoredGraphSnapshot;
  if (
    typeof stored.fingerprint !== 'string' ||
    typeof stored.checksum !== 'string' ||
    !isPlainObject(stored.payload) ||
    stored.payload.phase !== 'complete'
  ) {
    return UNKNOWN_FORMAT;
  }
  // Clone only the ~10 pooled backing buffers synchronously so immediate host transfers cannot detach them.
  const payload = drain(cloneWire(stored.payload));
  return {
    format: FORMAT,
    version,
    fingerprint: stored.fingerprint,
    checksum: stored.checksum,
    payload,
  } as StoredGraphSnapshot;
}

export async function saveSnapshot(
  version: GraphVersion,
  key: string,
  result: CompleteDelivery,
  signal: AbortSignal,
): Promise<GraphSnapshot> {
  signal.throwIfAborted();
  // Defer reading delivery into a fresh task so revocation after ready cancels before reading.
  let cancel: () => void;
  const payload = await new Promise<WireComplete>((resolve, reject) => {
    cancel = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error('Graph snapshot cancelled'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    function* encode(): Generator<void, WireComplete> {
      yield;
      const wire = toWire(result);
      check(wire.phase === 'complete', 'Invalid complete delivery');
      return yield* cloneWire(wire);
    }
    runSteps(encode(), resolve, reject, signal);
  }).finally(() => signal.removeEventListener('abort', cancel));
  const versionCopy = { ...version };
  const checksum = await snapshotChecksum(FORMAT, versionCopy, key, payload, signal);
  return {
    format: FORMAT,
    version: versionCopy,
    fingerprint: key,
    checksum,
    payload,
  } as StoredGraphSnapshot;
}

export async function verifySnapshot(
  cache: StoredGraphSnapshot,
  source: Pick<GraphSource, 'input' | 'layout' | 'version'>,
  pack: WorldPack,
  signal: AbortSignal,
): Promise<void> {
  const { format, version, fingerprint: key, payload, checksum } = cache;
  check(format === FORMAT && payload.phase === 'complete', UNKNOWN_FORMAT);
  check(sameVersion(version, source.version), STALE_VERSION);
  check(key === (await fingerprint(source, pack, signal)), 'Graph snapshot input changed');
  check(
    checksum === (await snapshotChecksum(format, version, key, payload, signal)),
    'Invalid graph snapshot checksum',
  );
}
