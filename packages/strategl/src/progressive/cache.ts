import {
  arrayBufferByteLength,
  check,
  hasPlainObject,
  isArrayObject,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArrayLength,
  typedArrayTagName,
} from '../guards.js';
import type { GroundColumns, ObjectColumns } from '../layout/columns.js';
import type { Attributes, LayoutGraph, Port } from '../layout/model.js';
import type { OverviewIndex } from '../layout/overview-index.js';
import type { SpatialIndex } from '../layout/spatial-index.js';
import { FAR_GRID_SIDE } from '../layout/summary-grid.js';
import { snapshotWorldPack } from '../world/compile.js';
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
import type { CellTable } from './wire-cells.js';
import { toWireCompleteSteps, type WireChunks, type WireComplete } from './wire.js';

const UNKNOWN_FORMAT = 'Unknown graph snapshot format';
const STALE_VERSION = 'Stale graph snapshot version';
const PAGE_BYTES = 256 * 1024;
const INLINE_STR_LIMIT = 1024;

export interface StoredGraphSnapshot extends GraphSnapshot {
  readonly fingerprint: string;
  readonly checksum: string;
  readonly payload: WireComplete;
}

interface ClonedWireBuffers {
  readonly index: SpatialIndex;
  readonly overviewIndex: OverviewIndex;
  readonly fragmentOwners: Uint32Array<ArrayBuffer>;
  readonly chunks: WireChunks;
  readonly regionByFragment: Int32Array<ArrayBuffer>;
  readonly regionByRank: Int32Array<ArrayBuffer>;
  readonly cells: CellTable;
}

export interface CapturedGraphSnapshot {
  readonly format: typeof FORMAT;
  readonly version: GraphVersion;
  readonly fingerprint: string;
  readonly checksum: string;
  readonly rawSnapshot: WireComplete['snapshot'];
  readonly rawFragments: WireComplete['snapshot']['fragments'];
  readonly rawModel: WireComplete['model'];
  readonly buffers: ClonedWireBuffers;
}

class PageHasher {
  private buf = new Uint8Array(PAGE_BYTES + 4096);
  private view = new DataView(this.buf.buffer);
  private offset = 0;
  private readonly blocks: Uint8Array[] = [];

  private reserve(bytes: number): void {
    const needed = this.offset + bytes;
    if (needed <= this.buf.length) {
      return;
    }
    let nextLen = this.buf.length * 2;
    while (nextLen < needed) {
      nextLen *= 2;
    }
    const grown = new Uint8Array(nextLen);
    grown.set(this.buf.subarray(0, this.offset));
    this.buf = grown;
    this.view = new DataView(grown.buffer);
  }

  needsFlush(): boolean {
    return this.offset >= PAGE_BYTES;
  }

  async flushPages(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    while (this.offset >= PAGE_BYTES) {
      const digest = await crypto.subtle.digest('SHA-256', this.buf.subarray(0, PAGE_BYTES));
      signal.throwIfAborted();
      this.blocks.push(new Uint8Array(digest));
      this.buf.copyWithin(0, PAGE_BYTES, this.offset);
      this.offset -= PAGE_BYTES;
    }
  }

  byte(value: number): void {
    this.reserve(1);
    this.buf[this.offset++] = value;
  }

  u32(value: number): void {
    check(
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff,
      'Invalid graph cache integer',
    );
    this.reserve(4);
    this.view.setUint32(this.offset, value);
    this.offset += 4;
  }

  f64(value: number): void {
    check(typeof value === 'number', 'Invalid graph cache number');
    this.reserve(9);
    this.buf[this.offset++] = 4;
    this.view.setFloat64(this.offset, value);
    this.offset += 8;
  }

  strSync(value: string): void {
    check(typeof value === 'string', 'Invalid graph cache string');
    const len = value.length;
    this.reserve(5 + len * 2);
    this.buf[this.offset++] = 5;
    this.view.setUint32(this.offset, len);
    this.offset += 4;
    // Preserve UTF-16 code units exactly, including lone surrogates.
    for (let i = 0; i < len; i++) {
      this.view.setUint16(this.offset, value.charCodeAt(i));
      this.offset += 2;
    }
  }

  async str(value: string, signal: AbortSignal): Promise<void> {
    check(typeof value === 'string', 'Invalid graph cache string');
    const len = value.length;
    if (len <= INLINE_STR_LIMIT) {
      this.strSync(value);
      if (this.offset >= PAGE_BYTES) {
        await this.flushPages(signal);
      }
      return;
    }
    this.reserve(5);
    this.buf[this.offset++] = 5;
    this.view.setUint32(this.offset, len);
    this.offset += 4;
    let i = 0;
    while (i < len) {
      if (this.offset >= PAGE_BYTES) {
        await this.flushPages(signal);
      }
      const roomChars = Math.max(1, (PAGE_BYTES - this.offset) >> 1);
      const end = Math.min(len, i + roomChars);
      this.reserve((end - i) * 2);
      for (; i < end; i++) {
        this.view.setUint16(this.offset, value.charCodeAt(i));
        this.offset += 2;
      }
    }
    if (this.offset >= PAGE_BYTES) {
      await this.flushPages(signal);
    }
  }

  async bytes(source: Uint8Array, signal: AbortSignal): Promise<void> {
    let i = 0;
    while (i < source.length) {
      if (this.offset >= PAGE_BYTES) {
        await this.flushPages(signal);
      }
      const chunk = Math.min(PAGE_BYTES - this.offset, source.length - i);
      this.reserve(chunk);
      this.buf.set(source.subarray(i, i + chunk), this.offset);
      this.offset += chunk;
      i += chunk;
    }
    if (this.offset >= PAGE_BYTES) {
      await this.flushPages(signal);
    }
  }

  async finish(signal: AbortSignal): Promise<string> {
    await this.flushPages(signal);
    if (this.offset > 0 || this.blocks.length === 0) {
      const digest = await crypto.subtle.digest('SHA-256', this.buf.subarray(0, this.offset));
      signal.throwIfAborted();
      this.blocks.push(new Uint8Array(digest));
      this.offset = 0;
    }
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

function readTypedArrayMeta(view: unknown): {
  readonly tag: string;
  readonly buffer: ArrayBuffer;
  readonly byteOffset: number;
  readonly byteLength: number;
} {
  const name = typedArrayTagName(view);
  check(name !== undefined, 'Invalid graph cache column');
  const ta = view as ArrayBufferView;
  const buffer = typedArrayBuffer(ta);
  check(isAttachedArrayBuffer(buffer), 'Detached graph cache buffer');
  const byteOffset = typedArrayByteOffset(ta);
  const byteLength = typedArrayByteLength(ta);
  return { tag: '[object ' + name + ']', buffer, byteOffset, byteLength };
}

async function hashGeneric(
  hasher: PageHasher,
  value: unknown,
  signal: AbortSignal,
  depth = 0,
): Promise<void> {
  check(depth < 64, 'Invalid graph cache structure');
  if (value === null || value === undefined || typeof value === 'boolean') {
    hasher.byte(value === null ? 0 : value === undefined ? 1 : value ? 2 : 3);
  } else if (typeof value === 'number') {
    hasher.f64(value);
  } else if (typeof value === 'string') {
    await hasher.str(value, signal);
  } else if (Array.isArray(value)) {
    const len = value.length;
    hasher.byte(6);
    hasher.u32(len);
    for (let i = 0; i < len; i++) {
      check(Object.hasOwn(value, i), 'Sparse graph cache input');
      await hashGeneric(hasher, value[i], signal, depth + 1);
    }
  } else if (typedArrayTagName(value) !== undefined) {
    const { tag, buffer, byteOffset, byteLength } = readTypedArrayMeta(value);
    hasher.byte(7);
    hasher.strSync(tag);
    hasher.u32(byteLength);
    await hasher.bytes(new Uint8Array(buffer, byteOffset, byteLength), signal);
  } else {
    check(isPlainObject(value), 'Unsupported graph cache input');
    hasher.byte(8);
    const keys = Object.keys(value).sort();
    hasher.u32(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      await hasher.str(key, signal);
      await hashGeneric(hasher, value[key], signal, depth + 1);
    }
  }
  if (hasher.needsFlush()) {
    await hasher.flushPages(signal);
  }
}

async function hashPorts(
  hasher: PageHasher,
  ports: readonly Port[],
  signal: AbortSignal,
): Promise<void> {
  check(isArrayObject(ports), 'Invalid graph cache ports');
  const len = ports.length;
  hasher.byte(6);
  hasher.u32(len);
  for (let i = 0; i < len; i++) {
    check(Object.hasOwn(ports, i), 'Sparse graph cache ports');
    const p = ports[i]!;
    check(hasPlainObject(p), 'Invalid graph cache port');
    const { id, side, u, v, z } = p;
    await hasher.str(id, signal);
    await hasher.str(side, signal);
    hasher.f64(u);
    hasher.f64(v);
    hasher.f64(z);
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }
}

const FAST_ATTR_LIMIT = 32;
const fastAttrValues = new Array<unknown>(FAST_ATTR_LIMIT);

interface PendingAttributes {
  readonly keys: readonly string[];
  readonly prefix: readonly unknown[];
}

/** Synchronous fast path for small flat attribute maps; returns captured keys/prefix if async streaming is needed. */
function hashAttributesFast(hasher: PageHasher, attrs: Attributes): PendingAttributes | undefined {
  check(isPlainObject(attrs), 'Invalid graph cache attributes');
  const keys = Object.keys(attrs);
  const count = keys.length;
  if (count === 0) {
    hasher.byte(8);
    hasher.u32(0);
    return undefined;
  }
  if (count > 1) {
    keys.sort();
  }
  if (count > FAST_ATTR_LIMIT) {
    return { keys, prefix: [] };
  }
  try {
    for (let i = 0; i < count; i++) {
      const k = keys[i]!;
      if (k.length > INLINE_STR_LIMIT) {
        return { keys, prefix: fastAttrValues.slice(0, i) };
      }
      const v = attrs[k];
      fastAttrValues[i] = v;
      if (
        v !== null &&
        v !== undefined &&
        typeof v !== 'number' &&
        typeof v !== 'boolean' &&
        !(typeof v === 'string' && v.length <= INLINE_STR_LIMIT)
      ) {
        return { keys, prefix: fastAttrValues.slice(0, i + 1) };
      }
    }
    hasher.byte(8);
    hasher.u32(count);
    for (let i = 0; i < count; i++) {
      hasher.strSync(keys[i]!);
      const v = fastAttrValues[i];
      if (typeof v === 'number') {
        hasher.f64(v);
      } else if (typeof v === 'string') {
        hasher.strSync(v);
      } else if (typeof v === 'boolean') {
        hasher.byte(v ? 2 : 3);
      } else {
        hasher.byte(v === null ? 0 : 1);
      }
    }
    return undefined;
  } finally {
    fastAttrValues.fill(undefined, 0, count);
  }
}

async function hashAttributes(
  hasher: PageHasher,
  attrs: Attributes,
  signal: AbortSignal,
  pending: PendingAttributes,
): Promise<void> {
  const { keys, prefix } = pending;
  hasher.byte(8);
  hasher.u32(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k.length <= INLINE_STR_LIMIT) {
      hasher.strSync(k);
    } else {
      await hasher.str(k, signal);
    }
    const v = i < prefix.length ? prefix[i] : attrs[k];
    if (typeof v === 'number') {
      hasher.f64(v);
    } else if (typeof v === 'string') {
      if (v.length <= INLINE_STR_LIMIT) {
        hasher.strSync(v);
      } else {
        await hasher.str(v, signal);
      }
    } else if (typeof v === 'boolean') {
      hasher.byte(v ? 2 : 3);
    } else {
      await hashGeneric(hasher, v, signal);
    }
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }
}

async function hashGraphInput(
  hasher: PageHasher,
  input: LayoutGraph,
  signal: AbortSignal,
): Promise<void> {
  check(hasPlainObject(input), 'Invalid graph cache input');
  const { containers, nodes, landmarks, edges } = input;
  check(
    isArrayObject(containers) &&
      isArrayObject(nodes) &&
      isArrayObject(landmarks) &&
      isArrayObject(edges),
    'Invalid graph cache tables',
  );
  const containerCount = containers.length;
  hasher.u32(containerCount);
  for (let i = 0; i < containerCount; i++) {
    check(Object.hasOwn(containers, i), 'Sparse graph cache containers');
    const c = containers[i]!;
    check(hasPlainObject(c), 'Invalid graph cache container');
    const { id, parentId, ports } = c;
    if (typeof id === 'string' && id.length <= INLINE_STR_LIMIT) {
      hasher.strSync(id);
    } else {
      await hasher.str(id, signal);
    }
    if (parentId === null) {
      hasher.byte(0);
    } else if (typeof parentId === 'string' && parentId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(parentId);
    } else {
      await hasher.str(parentId, signal);
    }
    if (ports === undefined) {
      hasher.byte(1);
    } else if (isArrayObject(ports) && ports.length === 0) {
      hasher.byte(6);
      hasher.u32(0);
    } else {
      await hashPorts(hasher, ports, signal);
    }
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }
  const nodeCount = nodes.length;
  hasher.u32(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    check(Object.hasOwn(nodes, i), 'Sparse graph cache nodes');
    const n = nodes[i]!;
    check(hasPlainObject(n), 'Invalid graph cache node');
    const { id, containerId, footprint, heightEnvelope, ports, attributes } = n;
    if (typeof id === 'string' && id.length <= INLINE_STR_LIMIT) {
      hasher.strSync(id);
    } else {
      await hasher.str(id, signal);
    }
    if (typeof containerId === 'string' && containerId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(containerId);
    } else {
      await hasher.str(containerId, signal);
    }
    if (footprint === undefined) {
      hasher.byte(1);
    } else {
      check(
        isArrayObject(footprint) &&
          footprint.length === 2 &&
          Object.hasOwn(footprint, 0) &&
          Object.hasOwn(footprint, 1),
        'Invalid graph cache footprint',
      );
      hasher.byte(6);
      hasher.f64(footprint[0]);
      hasher.f64(footprint[1]);
    }
    if (heightEnvelope === undefined) {
      hasher.byte(1);
    } else {
      hasher.f64(heightEnvelope);
    }
    if (ports === undefined) {
      hasher.byte(1);
    } else if (isArrayObject(ports) && ports.length === 0) {
      hasher.byte(6);
      hasher.u32(0);
    } else {
      await hashPorts(hasher, ports, signal);
    }
    if (attributes === undefined) {
      hasher.byte(1);
    } else {
      const pending = hashAttributesFast(hasher, attributes);
      if (pending !== undefined) {
        await hashAttributes(hasher, attributes, signal, pending);
      }
    }
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }
  const landmarkCount = landmarks.length;
  hasher.u32(landmarkCount);
  for (let i = 0; i < landmarkCount; i++) {
    check(Object.hasOwn(landmarks, i), 'Sparse graph cache landmarks');
    const lm = landmarks[i]!;
    check(hasPlainObject(lm), 'Invalid graph cache landmark');
    const { id, containerId, kind, footprint, heightEnvelope, ports, attributes } = lm;
    if (typeof id === 'string' && id.length <= INLINE_STR_LIMIT) {
      hasher.strSync(id);
    } else {
      await hasher.str(id, signal);
    }
    if (typeof containerId === 'string' && containerId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(containerId);
    } else {
      await hasher.str(containerId, signal);
    }
    if (typeof kind === 'string' && kind.length <= INLINE_STR_LIMIT) {
      hasher.strSync(kind);
    } else {
      await hasher.str(kind, signal);
    }
    if (footprint === undefined) {
      hasher.byte(1);
    } else {
      check(
        isArrayObject(footprint) &&
          footprint.length === 2 &&
          Object.hasOwn(footprint, 0) &&
          Object.hasOwn(footprint, 1),
        'Invalid graph cache footprint',
      );
      hasher.byte(6);
      hasher.f64(footprint[0]);
      hasher.f64(footprint[1]);
    }
    if (heightEnvelope === undefined) {
      hasher.byte(1);
    } else {
      hasher.f64(heightEnvelope);
    }
    if (ports === undefined) {
      hasher.byte(1);
    } else if (isArrayObject(ports) && ports.length === 0) {
      hasher.byte(6);
      hasher.u32(0);
    } else {
      await hashPorts(hasher, ports, signal);
    }
    if (attributes === undefined) {
      hasher.byte(1);
    } else {
      const pending = hashAttributesFast(hasher, attributes);
      if (pending !== undefined) {
        await hashAttributes(hasher, attributes, signal, pending);
      }
    }
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }
  const edgeCount = edges.length;
  hasher.u32(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    check(Object.hasOwn(edges, i), 'Sparse graph cache edges');
    const e = edges[i]!;
    check(hasPlainObject(e), 'Invalid graph cache edge');
    const { id, source, target, directed, weight, metadata } = e;
    check(
      hasPlainObject(source) && hasPlainObject(target) && typeof directed === 'boolean',
      'Invalid graph cache edge',
    );
    const { entityId: sourceEntityId, portId: sourcePortId } = source;
    const { entityId: targetEntityId, portId: targetPortId } = target;
    if (typeof id === 'string' && id.length <= INLINE_STR_LIMIT) {
      hasher.strSync(id);
    } else {
      await hasher.str(id, signal);
    }
    if (typeof sourceEntityId === 'string' && sourceEntityId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(sourceEntityId);
    } else {
      await hasher.str(sourceEntityId, signal);
    }
    if (sourcePortId === undefined) {
      hasher.byte(1);
    } else if (typeof sourcePortId === 'string' && sourcePortId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(sourcePortId);
    } else {
      await hasher.str(sourcePortId, signal);
    }
    if (typeof targetEntityId === 'string' && targetEntityId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(targetEntityId);
    } else {
      await hasher.str(targetEntityId, signal);
    }
    if (targetPortId === undefined) {
      hasher.byte(1);
    } else if (typeof targetPortId === 'string' && targetPortId.length <= INLINE_STR_LIMIT) {
      hasher.strSync(targetPortId);
    } else {
      await hasher.str(targetPortId, signal);
    }
    hasher.byte(directed ? 2 : 3);
    if (weight === undefined) {
      hasher.byte(1);
    } else {
      hasher.f64(weight);
    }
    if (metadata === undefined) {
      hasher.byte(1);
    } else {
      const pending = hashAttributesFast(hasher, metadata);
      if (pending !== undefined) {
        await hashAttributes(hasher, metadata, signal, pending);
      }
    }
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }
}

/** Stream-hash the canonical LayoutGraph, normalized LayoutOptions, and declared WorldPack fields. */
export async function fingerprint(
  source: Pick<GraphSource, 'input' | 'layout'>,
  pack: WorldPack,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const hasher = new PageHasher();
  hasher.strSync(FORMAT);
  const {
    origin = { u: 0, v: 0 },
    gap,
    padding,
    minFreeSlots = 1,
    reserveRatio = 0.1,
  } = source.layout ?? {};
  hasher.f64(origin.u);
  hasher.f64(origin.v);
  if (gap === undefined) {
    hasher.byte(1);
  } else {
    hasher.f64(gap);
  }
  if (padding === undefined) {
    hasher.byte(1);
  } else {
    hasher.f64(padding);
  }
  hasher.f64(minFreeSlots);
  hasher.f64(reserveRatio);
  const canonicalPack = snapshotWorldPack(pack);
  await hashGeneric(hasher, canonicalPack, signal);
  await hashGraphInput(hasher, source.input, signal);
  return hasher.finish(signal);
}

async function hashWirePayload(
  hasher: PageHasher,
  payload: WireComplete,
  signal: AbortSignal,
): Promise<void> {
  check(
    isPlainObject(payload) &&
      isPlainObject(payload.index) &&
      isPlainObject(payload.overviewIndex) &&
      isPlainObject(payload.snapshot) &&
      isPlainObject(payload.snapshot.origin) &&
      isPlainObject(payload.snapshot.fragments) &&
      isPlainObject(payload.snapshot.chunks) &&
      isPlainObject(payload.model) &&
      isPlainObject(payload.model.cells),
    'Invalid graph cache payload',
  );
  const seenBuffers = new Map<ArrayBuffer, number>();
  const hashBuffer = async (buf: ArrayBuffer): Promise<void> => {
    check(isAttachedArrayBuffer(buf), 'Invalid graph cache buffer');
    const existing = seenBuffers.get(buf);
    if (existing !== undefined) {
      hasher.byte(9);
      hasher.u32(existing);
      return;
    }
    const byteLength = arrayBufferByteLength(buf, 'Invalid graph cache buffer');
    seenBuffers.set(buf, seenBuffers.size);
    hasher.byte(7);
    hasher.u32(byteLength);
    await hasher.bytes(new Uint8Array(buf), signal);
  };
  const hashView = async (view: ArrayBufferView): Promise<void> => {
    const { tag, buffer, byteOffset, byteLength } = readTypedArrayMeta(view);
    hasher.strSync(tag);
    hasher.u32(byteOffset);
    hasher.u32(byteLength);
    await hashBuffer(buffer);
  };

  hasher.strSync(payload.phase);
  // SpatialIndex + OverviewIndex
  hasher.u32(payload.index.schemaVersion);
  hasher.f64(payload.index.geometryRevision);
  hasher.u32(payload.index.chunkCount);
  hasher.u32(payload.index.fragmentCount);
  hasher.u32(payload.index.entityCount);
  await hashBuffer(payload.index.buffer);
  hasher.u32(payload.overviewIndex.dimensions);
  await hashView(payload.overviewIndex.boxes);
  await hashView(payload.overviewIndex.indices);
  await hashView(payload.overviewIndex.refs);
  await hashView(payload.overviewIndex.levels);

  // Snapshot metadata + columnar chunks
  const { snapshot, model } = payload;
  hasher.u32(snapshot.schemaVersion);
  hasher.f64(snapshot.geometryRevision);
  hasher.f64(snapshot.origin.u);
  hasher.f64(snapshot.origin.v);
  await hashView(snapshot.fragments.owners);
  check(isArrayObject(snapshot.fragments.rows), 'Invalid graph cache fragments');
  const fragmentRowCount = snapshot.fragments.rows.length;
  hasher.u32(fragmentRowCount);
  for (let i = 0; i < fragmentRowCount; i++) {
    check(Object.hasOwn(snapshot.fragments.rows, i), 'Sparse graph cache fragments');
    const f = snapshot.fragments.rows[i]!;
    check(hasPlainObject(f) && hasPlainObject(f.bounds), 'Invalid graph cache fragment');
    hasher.f64(f.u);
    hasher.f64(f.v);
    hasher.f64(f.spanU);
    hasher.f64(f.spanV);
    hasher.f64(f.bounds.minU);
    hasher.f64(f.bounds.minV);
    hasher.f64(f.bounds.minZ);
    hasher.f64(f.bounds.maxU);
    hasher.f64(f.bounds.maxV);
    hasher.f64(f.bounds.maxHeightZ);
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
    }
  }

  const { chunks } = snapshot;
  hasher.u32(chunks.count);
  await hashView(chunks.cellUV);
  await hashView(chunks.bounds);
  await hashView(chunks.origins);
  await hashView(chunks.nodeEnds);
  await hashView(chunks.landmarkEnds);
  await hashView(chunks.groundEnds);
  for (const table of [chunks.nodes, chunks.landmarks]) {
    check(isPlainObject(table), 'Invalid graph cache object table');
    await hashView(table.spanU);
    await hashView(table.spanV);
    await hashView(table.entityIndex);
    await hashView(table.fragmentIndex);
    await hashView(table.u);
    await hashView(table.v);
    await hashView(table.baseZ);
    await hashView(table.heightEnvelope);
  }
  check(isPlainObject(chunks.ground), 'Invalid graph cache ground table');
  await hashView(chunks.ground.fragmentIndex);
  await hashView(chunks.ground.minU);
  await hashView(chunks.ground.minV);
  await hashView(chunks.ground.maxU);
  await hashView(chunks.ground.maxV);

  // Summary model
  hasher.u32(model.root);
  await hashView(model.regionByFragment);
  await hashView(model.regionByRank);
  await hashView(model.cells.values);
  await hashView(model.cells.runs);
  check(isArrayObject(model.regions), 'Invalid graph cache regions');
  const regionCount = model.regions.length;
  hasher.u32(regionCount);
  for (let i = 0; i < regionCount; i++) {
    check(Object.hasOwn(model.regions, i), 'Sparse graph cache regions');
    const r = model.regions[i]!;
    check(
      hasPlainObject(r) &&
        hasPlainObject(r.bounds) &&
        isArrayObject(r.children) &&
        isArrayObject(r.rows) &&
        isArrayObject(r.cells),
      'Invalid graph cache region',
    );
    check(
      r.kind === 'primary' || r.kind === 'direct' || r.kind === 'group',
      'Invalid graph cache region kind',
    );
    hasher.strSync(r.kind);
    hasher.u32(r.fragmentIndex);
    hasher.f64(r.parent);
    hasher.u32(r.end);
    hasher.u32(r.level);
    hasher.u32(r.tileU);
    hasher.u32(r.tileV);
    hasher.f64(r.extent);
    hasher.u32(r.count);
    hasher.f64(r.occupiedArea);
    hasher.f64(r.density);
    hasher.f64(r.heightSum);
    hasher.f64(r.meanHeight);
    hasher.f64(r.bounds.minU);
    hasher.f64(r.bounds.minV);
    hasher.f64(r.bounds.minZ);
    hasher.f64(r.bounds.maxU);
    hasher.f64(r.bounds.maxV);
    hasher.f64(r.bounds.maxHeightZ);
    const childCount = r.children.length;
    hasher.u32(childCount);
    for (let k = 0; k < childCount; k++) {
      check(Object.hasOwn(r.children, k), 'Sparse graph cache children');
      hasher.u32(r.children[k]!);
      if (k && !(k & 4095) && hasher.needsFlush()) {
        await hasher.flushPages(signal);
      }
    }
    const regionRowCount = r.rows.length;
    hasher.u32(regionRowCount);
    for (let k = 0; k < regionRowCount; k++) {
      check(Object.hasOwn(r.rows, k), 'Sparse graph cache rows');
      hasher.u32(r.rows[k]!);
      if (k && !(k & 4095) && hasher.needsFlush()) {
        await hasher.flushPages(signal);
      }
    }
    const cellCount = r.cells.length;
    hasher.u32(cellCount);
    for (let k = 0; k < cellCount; k++) {
      check(Object.hasOwn(r.cells, k), 'Sparse graph cache cells');
      hasher.u32(r.cells[k]!);
      if (k && !(k & 4095) && hasher.needsFlush()) {
        await hasher.flushPages(signal);
      }
    }
    if (r.peak === null) {
      hasher.byte(0);
    } else {
      check(isPlainObject(r.peak), 'Invalid graph cache peak');
      hasher.byte(1);
      const p = r.peak;
      hasher.u32(p.rank);
      hasher.u32(p.fragmentIndex);
      hasher.f64(p.u);
      hasher.f64(p.v);
      hasher.f64(p.spanU);
      hasher.f64(p.spanV);
      hasher.f64(p.heightEnvelope);
      hasher.f64(p.height);
      if (p.address === null) {
        hasher.byte(0);
      } else {
        check(isPlainObject(p.address), 'Invalid graph cache peak address');
        hasher.byte(1);
        hasher.u32(p.address.chunk);
        check(
          p.address.kind === 'nodes' || p.address.kind === 'landmarks',
          'Invalid graph cache peak address kind',
        );
        hasher.strSync(p.address.kind);
        hasher.u32(p.address.row);
      }
    }
    if (hasher.needsFlush()) {
      await hasher.flushPages(signal);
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
  hasher.strSync(format);
  await hasher.str(version.source, signal);
  await hasher.str(version.view, signal);
  await hasher.str(version.data, signal);
  await hasher.str(version.access, signal);
  await hasher.str(version.layout, signal);
  hasher.strSync(key);
  await hashWirePayload(hasher, payload, signal);
  return hasher.finish(signal);
}

/**
 * Synchronously clone ONLY the fixed ~15 pooled ArrayBuffers and ~36 TypedArray view descriptors
 * of a WireComplete payload (O(1) JS object work regardless of graph size), so immediate host
 * transfers after setGraph() cannot detach or zero out buffer views.
 */
function cloneWireBuffers(
  rawIdx: WireComplete['index'],
  rawOv: WireComplete['overviewIndex'],
  rawFragments: WireComplete['snapshot']['fragments'],
  rawChunks: WireComplete['snapshot']['chunks'],
  rawModel: WireComplete['model'],
  rawCells: WireComplete['model']['cells'],
): ClonedWireBuffers {
  const buffers = new Map<ArrayBuffer, ArrayBuffer>();
  function cloneBuf(buf: unknown): ArrayBuffer {
    check(isAttachedArrayBuffer(buf), 'Invalid graph cache buffer');
    let copy = buffers.get(buf);
    if (!copy) {
      const byteLength = arrayBufferByteLength(buf, 'Invalid graph cache buffer');
      copy = new ArrayBuffer(byteLength);
      new Uint8Array(copy).set(new Uint8Array(buf));
      buffers.set(buf, copy);
    }
    return copy;
  }
  function cloneF64(v: unknown): Float64Array<ArrayBuffer> {
    check(isTypedArray(v, 'Float64Array'), 'Invalid Float64Array column');
    return new Float64Array(
      cloneBuf(typedArrayBuffer(v)),
      typedArrayByteOffset(v),
      typedArrayLength(v),
    );
  }
  function cloneF32(v: unknown): Float32Array<ArrayBuffer> {
    check(isTypedArray(v, 'Float32Array'), 'Invalid Float32Array column');
    return new Float32Array(
      cloneBuf(typedArrayBuffer(v)),
      typedArrayByteOffset(v),
      typedArrayLength(v),
    );
  }
  function cloneU32(v: unknown): Uint32Array<ArrayBuffer> {
    check(isTypedArray(v, 'Uint32Array'), 'Invalid Uint32Array column');
    return new Uint32Array(
      cloneBuf(typedArrayBuffer(v)),
      typedArrayByteOffset(v),
      typedArrayLength(v),
    );
  }
  function cloneI32(v: unknown): Int32Array<ArrayBuffer> {
    check(isTypedArray(v, 'Int32Array'), 'Invalid Int32Array column');
    return new Int32Array(
      cloneBuf(typedArrayBuffer(v)),
      typedArrayByteOffset(v),
      typedArrayLength(v),
    );
  }
  function cloneObjectCols(cols: unknown): ObjectColumns {
    check(isPlainObject(cols), 'Invalid object columns');
    return {
      spanU: cloneF64(cols.spanU),
      spanV: cloneF64(cols.spanV),
      entityIndex: cloneU32(cols.entityIndex),
      fragmentIndex: cloneU32(cols.fragmentIndex),
      u: cloneF32(cols.u),
      v: cloneF32(cols.v),
      baseZ: cloneF32(cols.baseZ),
      heightEnvelope: cloneF32(cols.heightEnvelope),
    };
  }
  function cloneGroundCols(cols: unknown): GroundColumns {
    check(isPlainObject(cols), 'Invalid ground columns');
    return {
      fragmentIndex: cloneU32(cols.fragmentIndex),
      minU: cloneF32(cols.minU),
      minV: cloneF32(cols.minV),
      maxU: cloneF32(cols.maxU),
      maxV: cloneF32(cols.maxV),
    };
  }

  const chunkCount = rawChunks.count;
  check(
    typeof chunkCount === 'number' && Number.isSafeInteger(chunkCount) && chunkCount >= 0,
    'Invalid chunk count',
  );
  const index: SpatialIndex = {
    schemaVersion: rawIdx.schemaVersion,
    geometryRevision: rawIdx.geometryRevision,
    chunkCount: rawIdx.chunkCount,
    fragmentCount: rawIdx.fragmentCount,
    entityCount: rawIdx.entityCount,
    buffer: cloneBuf(rawIdx.buffer),
  };
  const overviewIndex: OverviewIndex = {
    dimensions: rawOv.dimensions,
    boxes: cloneF64(rawOv.boxes),
    indices: cloneU32(rawOv.indices),
    refs: cloneU32(rawOv.refs),
    levels: cloneU32(rawOv.levels),
  };
  const chunks: WireChunks = {
    count: chunkCount,
    cellUV: cloneF64(rawChunks.cellUV),
    bounds: cloneF64(rawChunks.bounds),
    origins: cloneF64(rawChunks.origins),
    nodeEnds: cloneU32(rawChunks.nodeEnds),
    landmarkEnds: cloneU32(rawChunks.landmarkEnds),
    groundEnds: cloneU32(rawChunks.groundEnds),
    nodes: cloneObjectCols(rawChunks.nodes),
    landmarks: cloneObjectCols(rawChunks.landmarks),
    ground: cloneGroundCols(rawChunks.ground),
  };
  return {
    index,
    overviewIndex,
    fragmentOwners: cloneU32(rawFragments.owners),
    chunks,
    regionByFragment: cloneI32(rawModel.regionByFragment),
    regionByRank: cloneI32(rawModel.regionByRank),
    cells: {
      values: cloneF64(rawCells.values),
      runs: cloneF64(rawCells.runs),
    },
  };
}

function* copyNumberListSteps(
  raw: unknown,
  label: string,
  work: { count: number },
  maxLength?: number,
): Generator<void, number[]> {
  check(Array.isArray(raw), label);
  const arr: readonly unknown[] = raw;
  const len = arr.length;
  check(maxLength === undefined || len <= maxLength, label);
  const out = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    if (++work.count >= 4096) {
      work.count = 0;
      yield;
    }
    check(Object.hasOwn(arr, i), label);
    const v = arr[i];
    check(typeof v === 'number', label);
    out[i] = v;
  }
  return out;
}

/** Cooperatively clone pure-JS WireComplete metadata and attach already-cloned private buffers. */
function* cloneWireMetadata(
  rawSnapshot: WireComplete['snapshot'],
  rawFragments: WireComplete['snapshot']['fragments'],
  rawModel: WireComplete['model'],
  cloned: ClonedWireBuffers,
): Generator<void, WireComplete> {
  const { schemaVersion, geometryRevision, origin: rawOrigin } = rawSnapshot;
  check(isPlainObject(rawOrigin), 'Invalid snapshot origin');
  const { u: originU, v: originV } = rawOrigin;
  const fragmentCount = cloned.fragmentOwners.length;
  const entityCount = cloned.regionByRank.length;
  check(cloned.regionByFragment.length === fragmentCount, 'Invalid summary regions');
  const rawRows = rawFragments.rows;
  check(Array.isArray(rawRows), 'Invalid fragment rows');
  const rowCount = rawRows.length;
  check(rowCount === fragmentCount, 'Invalid fragment rows');
  const rows = new Array<WireComplete['snapshot']['fragments']['rows'][number]>(rowCount);
  for (let i = 0; i < rowCount; i++) {
    if (i && !(i % 1024)) {
      yield;
    }
    check(Object.hasOwn(rawRows, i), 'Sparse fragment rows');
    const f = rawRows[i]!;
    check(isPlainObject(f), 'Invalid fragment row');
    const { u, v, spanU, spanV, bounds: rawBounds } = f;
    check(isPlainObject(rawBounds), 'Invalid fragment row');
    const { minU, minV, minZ, maxU, maxV, maxHeightZ } = rawBounds;
    rows[i] = {
      u,
      v,
      spanU,
      spanV,
      bounds: { minU, minV, minZ, maxU, maxV, maxHeightZ },
    };
  }

  const { root: modelRoot, regions: rawRegions } = rawModel;
  check(Array.isArray(rawRegions), 'Invalid summary regions');
  const regionCount = rawRegions.length;
  check(
    regionCount > 0 && regionCount <= 2 * (fragmentCount + entityCount),
    'Invalid summary regions',
  );
  const sharedCells = new Map<readonly number[], number[]>();
  const sharedPeaks = new Map<object, WireComplete['model']['regions'][number]['peak']>();
  const regions = new Array<WireComplete['model']['regions'][number]>(regionCount);
  const work = { count: 0 };
  let totalRows = 0;
  let totalChildren = 0;
  for (let i = 0; i < regionCount; i++) {
    if (i && !(i % 256)) {
      yield;
    }
    check(Object.hasOwn(rawRegions, i), 'Sparse summary regions');
    const r = rawRegions[i]!;
    check(isPlainObject(r), 'Invalid summary region');
    const {
      kind,
      fragmentIndex,
      parent,
      end,
      level,
      tileU,
      tileV,
      extent,
      count,
      occupiedArea,
      density,
      heightSum,
      meanHeight,
      bounds: rawBounds,
      children: rawChildren,
      rows: rawRegionRows,
      cells: rawCells,
      peak: rawPeak,
    } = r;
    check(isPlainObject(rawBounds), 'Invalid summary region');
    const { minU, minV, minZ, maxU, maxV, maxHeightZ } = rawBounds;
    let cellsCopy = sharedCells.get(rawCells);
    if (!cellsCopy) {
      cellsCopy = yield* copyNumberListSteps(
        rawCells,
        'Invalid summary cell ranks',
        work,
        FAR_GRID_SIDE * FAR_GRID_SIDE,
      );
      sharedCells.set(rawCells, cellsCopy);
    }
    const rowsCopy = yield* copyNumberListSteps(
      rawRegionRows,
      'Invalid summary rows',
      work,
      entityCount - totalRows,
    );
    totalRows += rowsCopy.length;
    const childrenCopy = yield* copyNumberListSteps(
      rawChildren,
      'Invalid summary children',
      work,
      regionCount - totalChildren,
    );
    totalChildren += childrenCopy.length;
    let peakCopy: WireComplete['model']['regions'][number]['peak'] = null;
    if (rawPeak !== null) {
      const existing = sharedPeaks.get(rawPeak);
      if (existing !== undefined) {
        peakCopy = existing;
      } else {
        check(isPlainObject(rawPeak), 'Invalid summary peak');
        const {
          address: rawAddress,
          fragmentIndex: peakFragmentIndex,
          rank,
          u,
          v,
          spanU,
          spanV,
          heightEnvelope,
          height,
        } = rawPeak;
        let addressCopy = null;
        if (rawAddress !== null) {
          check(isPlainObject(rawAddress), 'Invalid summary peak address');
          const { chunk, kind: addrKind, row } = rawAddress;
          addressCopy = { chunk, kind: addrKind, row };
        }
        peakCopy = {
          address: addressCopy,
          fragmentIndex: peakFragmentIndex,
          rank,
          u,
          v,
          spanU,
          spanV,
          heightEnvelope,
          height,
        };
        sharedPeaks.set(rawPeak, peakCopy);
      }
    }
    regions[i] = {
      kind,
      fragmentIndex,
      parent,
      end,
      level,
      tileU,
      tileV,
      extent,
      count,
      occupiedArea,
      density,
      heightSum,
      meanHeight,
      bounds: { minU, minV, minZ, maxU, maxV, maxHeightZ },
      children: childrenCopy,
      rows: rowsCopy,
      cells: cellsCopy,
      peak: peakCopy,
    };
  }
  return {
    phase: 'complete',
    index: cloned.index,
    overviewIndex: cloned.overviewIndex,
    snapshot: {
      schemaVersion,
      geometryRevision,
      origin: { u: originU, v: originV },
      fragments: { owners: cloned.fragmentOwners, rows },
      chunks: cloned.chunks,
    },
    model: {
      root: modelRoot,
      regionByFragment: cloned.regionByFragment,
      regionByRank: cloned.regionByRank,
      regions,
      cells: cloned.cells,
    },
  };
}

/**
 * Validate snapshot format/version and synchronously clone ONLY the ~15 pooled ArrayBuffers
 * and ~36 view descriptors (O(1) JS work). Metadata cloning and SHA-256 verification run
 * asynchronously in materializeSnapshot + verifySnapshot.
 */
export function captureSnapshot(
  cache: GraphSnapshot,
  expected: GraphVersion,
): CapturedGraphSnapshot | string {
  if (!isPlainObject(cache) || cache.format !== FORMAT) {
    return UNKNOWN_FORMAT;
  }
  const version = copyVersion(cache.version);
  if (!sameVersion(version, expected)) {
    return STALE_VERSION;
  }
  const stored = cache as unknown as StoredGraphSnapshot;
  const { fingerprint: storedFingerprint, checksum, payload } = stored;
  if (
    typeof storedFingerprint !== 'string' ||
    typeof checksum !== 'string' ||
    !isPlainObject(payload)
  ) {
    return UNKNOWN_FORMAT;
  }
  const {
    phase,
    index: rawIdx,
    overviewIndex: rawOv,
    snapshot: rawSnapshot,
    model: rawModel,
  } = payload;
  if (phase !== 'complete') {
    return UNKNOWN_FORMAT;
  }
  check(
    isPlainObject(rawIdx) &&
      isPlainObject(rawOv) &&
      isPlainObject(rawSnapshot) &&
      isPlainObject(rawModel),
    'Invalid graph cache payload',
  );
  const { fragments: rawFragments, chunks: rawChunks } = rawSnapshot;
  const { cells: rawCells } = rawModel;
  check(
    isPlainObject(rawFragments) && isPlainObject(rawChunks) && isPlainObject(rawCells),
    'Invalid graph cache payload',
  );
  const buffers = cloneWireBuffers(rawIdx, rawOv, rawFragments, rawChunks, rawModel, rawCells);
  return {
    format: FORMAT,
    version,
    fingerprint: storedFingerprint,
    checksum,
    rawSnapshot,
    rawFragments,
    rawModel,
    buffers,
  };
}

function runStepsPromise<T>(steps: Generator<void, T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let cancel: () => void;
  return new Promise<T>((resolve, reject) => {
    cancel = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error('Graph snapshot cancelled'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    runSteps(steps, resolve, reject, signal);
  }).finally(() => signal.removeEventListener('abort', cancel));
}

/** Cooperatively materialize a CapturedGraphSnapshot into an isolated StoredGraphSnapshot. */
export async function materializeSnapshot(
  captured: CapturedGraphSnapshot,
  signal: AbortSignal,
): Promise<StoredGraphSnapshot> {
  const payload = await runStepsPromise(
    cloneWireMetadata(
      captured.rawSnapshot,
      captured.rawFragments,
      captured.rawModel,
      captured.buffers,
    ),
    signal,
  );
  return {
    format: captured.format,
    version: captured.version,
    fingerprint: captured.fingerprint,
    checksum: captured.checksum,
    payload,
  } as StoredGraphSnapshot;
}

export async function saveSnapshot(
  version: GraphVersion,
  key: string,
  result: CompleteDelivery,
  signal: AbortSignal,
): Promise<GraphSnapshot> {
  // Defer reading delivery into a fresh task so revocation after ready cancels before reading.
  function* encode(): Generator<void, WireComplete> {
    yield;
    return yield* toWireCompleteSteps(result, true);
  }
  const payload = await runStepsPromise(encode(), signal);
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
