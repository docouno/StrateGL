import { describe, expect, it } from 'vitest';
import {
  compileWorldPack,
  createInteractionController,
  createViewportCamera,
  pick,
  Prisms,
  queryFrustumChunks,
  type CameraView,
} from '../src/index.js';
import {
  buildFlatScene,
  buildSpatialIndex,
  getTransferList,
  openSnapshot,
  packScene,
  type PlacedScene,
  type SceneSnapshot,
  type SpatialIndex,
} from '../src/layout.js';
import { groundColumnPool } from '../src/layout/columns.js';
import {
  packTree,
  packTreeSteps,
  treeLevelCount,
  treeNodeCount,
} from '../src/layout/packed-tree.js';
import { f64AddUp, froundUp } from '../src/layout/round-bounds.js';
import { decodeSpatialIndex } from '../src/layout/spatial-index.js';
import { sampleScene } from './scene-fixture.js';

function emptyScene(): PlacedScene {
  return {
    ...sampleScene(),
    containers: [],
    fragments: [],
    nodes: [],
    landmarks: [],
    placements: [],
    edges: [],
    routes: [],
  };
}

function oneChunk(count: number): SceneSnapshot {
  const { origin, fragments, containers } = sampleScene();
  const nodes = Array.from({ length: count }, (_, i) => ({ id: String(i), containerId: 'root' }));
  return packScene({
    ...emptyScene(),
    origin,
    fragments,
    containers,
    nodes,
    placements: nodes.map(({ id }) => ({
      entityId: id,
      fragmentId: 'ground',
      u: 1 / 64,
      v: 1 / 64,
      baseZ: 1,
      heightEnvelope: 3,
    })),
  });
}

const plan: CameraView = {
  mode: 'plan',
  centerU: 0,
  centerV: 0,
  zoom: 1,
  widthCss: 100,
  heightCss: 100,
};

describe('spatial index', () => {
  it('can pause inside key generation, radix sorting, leaf writes and parent reduction', () => {
    const count = 8193;
    const nodes = treeNodeCount(count);
    const leaves = new Float64Array(count * 4);
    for (let i = 0; i < count; i++) {
      leaves.set([i, i, i + 1, i + 1], i * 4);
    }
    const tree = {
      dimensions: 2 as const,
      boxes: new Float64Array(nodes * 4).fill(-1),
      indices: new Uint32Array(nodes),
      levels: new Uint32Array(treeLevelCount(count)),
    };
    const unset = 0xffffffff;
    const keys = new Uint32Array(count).fill(unset);
    const scratch = new Uint32Array(count).fill(unset);
    const steps = packTreeSteps(tree, 0, 0, count, leaves, keys, scratch, new Uint32Array(256));
    const pauses = new Set<string>();
    while (!steps.next().done) {
      if (keys[0] !== unset && keys[count - 1] === unset) {
        pauses.add('keys');
      }
      if (scratch.some((row) => row !== unset) && scratch.includes(unset)) {
        pauses.add('radix');
      }
      if (tree.boxes[0] !== -1 && tree.boxes[4 * (count - 1)] === -1) {
        pauses.add('leaves');
      }
      if (tree.boxes[4 * count] !== -1 && tree.levels[1] === 0) {
        pauses.add('parents');
      }
    }
    expect([...pauses]).toEqual(['keys', 'radix', 'leaves', 'parents']);
    expect(tree.levels.at(-1)).toBe(nodes);
    expect(tree.boxes.includes(-1)).toBe(false);
    const expected = Array.from({ length: count }, (_, i) => i).sort((a, b) => keys[a]! - keys[b]!);
    expect([...tree.indices.subarray(0, count)]).toEqual(expected);
  });

  it('transfers exactly one buffer via unified getTransferList and is byte-deterministic', () => {
    const snapshot = packScene(
      buildFlatScene({ nodeCount: 10_000, seed: 42, origin: { u: 1e6, v: -1e6 } }),
      { geometryRevision: Number.MAX_SAFE_INTEGER },
    );
    const index = buildSpatialIndex(snapshot);
    const repeated = buildSpatialIndex(snapshot);
    const bytes = new Uint8Array(index.buffer).slice();
    const expectSameBytes = (buffer: ArrayBuffer) => {
      expect(buffer.byteLength).toBe(bytes.length);
      expect(new Uint8Array(buffer).every((byte, i) => byte === bytes[i])).toBe(true);
    };
    expectSameBytes(repeated.buffer);
    const transfer = getTransferList(index);
    expect(transfer).toEqual([index.buffer]);
    expect(() => getTransferList(null as unknown as SpatialIndex)).toThrow(RangeError);
    expect(() => getTransferList({} as unknown as SpatialIndex)).toThrow(RangeError);

    const camera = { ...plan, centerU: 1e6, centerV: -1e6 };
    const hits = queryFrustumChunks(index, camera);
    expect(hits.length).toBeGreaterThan(0);
    const received = structuredClone(index, { transfer });
    expect(index.buffer.byteLength).toBe(0);
    expect(() => getTransferList(index)).toThrow(RangeError);
    expect(() => queryFrustumChunks(index, camera)).toThrow(RangeError);
    expectSameBytes(received.buffer);
    expect(received.geometryRevision).toBe(Number.MAX_SAFE_INTEGER);
    expect(queryFrustumChunks(received, camera)).toEqual(hits);
  });

  it('preserves a transferable empty index and validates the frustum before writing out', () => {
    const index = buildSpatialIndex(packScene(emptyScene()));
    expect(index.buffer.byteLength).toBe(72);
    const received = structuredClone(index, { transfer: getTransferList(index) });
    expect(index.buffer.byteLength).toBe(0);
    const out = [7];
    const query = (camera: CameraView, marginCss?: number) =>
      queryFrustumChunks(received, camera, {
        out,
        ...(marginCss === undefined ? {} : { marginCss }),
      });
    expect(() => query({ ...plan, zoom: 1e-308 })).toThrow(RangeError);
    expect(() => query({ ...plan, mode: 'isometric', zoom: Number.MIN_VALUE })).toThrow(RangeError);
    expect(() => query({ ...plan, widthCss: 0, zoom: -1 })).toThrow(RangeError);
    expect(() => query(null as unknown as CameraView)).toThrow(RangeError);
    expect(() => query(plan, Number.NaN)).toThrow(RangeError);
    expect(out).toEqual([7]);
    expect(query({ ...plan, widthCss: 0 })).toBe(out);
    expect(out).toEqual([]);

    const large = { ...plan, widthCss: 1.5e308, heightCss: 1.5e308, zoom: 0.5 };
    expect(query(large)).toBe(out);
    out.push(9);
    expect(() => query({ ...large, mode: 'isometric', zoom: 1 })).toThrow(RangeError);
    expect(out).toEqual([9]);
  });

  it.each([2, 16, 17, 256, 257, 10_000])('keeps all %i leaves in one chunk', (count) => {
    const index = buildSpatialIndex(oneChunk(count));
    const tree = decodeSpatialIndex(structuredClone(index));
    expect(tree.chunkCount).toBe(1);
    expect(tree.entityTreeLevels[0]).toBe(count);
    if (count === 17) {
      expect([...tree.entityTreeLevels]).toEqual([17, 19]);
    }
    const items = tree.entityTreeIndices.slice(0, count);
    expect(items.every((item, i) => item === i)).toBe(true);
    expect(tree.chunkEntityNodeOffsets[1]).toBe(tree.entityTreeIndices.length);
  });

  it('sorts leaves stably by unsigned Hilbert key across insertion and radix thresholds', () => {
    // All four dyadic Float32 coordinates have low Hilbert byte 0xaa (uniform pass 0),
    // while bytes 1..3 vary (3 non-uniform passes -> exercises odd-pass copy-back).
    // Listed in reverse key order: 0xeaaaaaaa, 0xaaaaaaaa, 0x03aaaaaa, 0x000003aa.
    const oddCoords = [
      [32768 / 4096, 0],
      [65535 / 4096, 65535 / 4096],
      [0, 4096 / 4096],
      [0, 16 / 4096],
    ] as const;
    for (const count of [63, 64, 65]) {
      const nodes = Array.from({ length: count }, (_, i) => ({
        id: `n-${i}`,
        containerId: 'root',
      }));
      const snapshot = packScene({
        ...emptyScene(),
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            fragmentId: 'ground',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            u: 0,
            v: 0,
            spanU: 16,
            spanV: 16,
          },
        ],
        nodes,
        placements: nodes.map((node, i) => {
          const [u, v] = oddCoords[i % oddCoords.length]!;
          return {
            entityId: node.id,
            fragmentId: 'ground',
            u,
            v,
            baseZ: 0,
            heightEnvelope: 0,
          };
        }),
      });
      const tree = decodeSpatialIndex(buildSpatialIndex(snapshot));
      expect(tree.chunkCount).toBe(1);
      const leafOrder = [...tree.entityTreeIndices.subarray(0, count)];
      // Expected stable unsigned order: group 3 (0x000003aa), group 2 (0x03aaaaaa),
      // group 1 (0xaaaaaaaa), group 0 (0xeaaaaaaa), preserving ascending index within each group.
      const expected: number[] = [];
      for (const group of [3, 2, 1, 0]) {
        for (let i = group; i < count; i += 4) {
          expected.push(i);
        }
      }
      expect(leafOrder).toEqual(expected);
    }

    // Also cover 4 non-uniform passes including exact 0x00000000 and 0xffffffff unsigned bounds
    // across both insertion sort (< 64) and radix sort (>= 64).
    const fullCoords = [
      [65535 / 4096, 0], // 0xffffffff
      [0, 0], // 0x00000000
      [65535 / 4096, 65535 / 4096], // 0xaaaaaaaa
      [0, 4096 / 4096], // 0x03aaaaaa
    ] as const;
    for (const count of [63, 64]) {
      const nodes = Array.from({ length: count }, (_, i) => ({
        id: `b-${i}`,
        containerId: 'root',
      }));
      const boundarySnap = packScene({
        ...emptyScene(),
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            fragmentId: 'ground',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            u: 0,
            v: 0,
            spanU: 16,
            spanV: 16,
          },
        ],
        nodes,
        placements: nodes.map((node, i) => {
          const [u, v] = fullCoords[i % fullCoords.length]!;
          return { entityId: node.id, fragmentId: 'ground', u, v, baseZ: 0, heightEnvelope: 0 };
        }),
      });
      const boundaryTree = decodeSpatialIndex(buildSpatialIndex(boundarySnap));
      const expectedFull: number[] = [];
      for (const group of [1, 3, 2, 0]) {
        for (let i = group; i < count; i += 4) {
          expectedFull.push(i);
        }
      }
      expect([...boundaryTree.entityTreeIndices.subarray(0, count)]).toEqual(expectedFull);
    }
  });

  it('orders extreme finite Hilbert centers without NaNs in index bounds', () => {
    const leafCount = 33;
    const leaves = new Float64Array(leafCount * 6);
    for (let i = 0; i < leafCount; i++) {
      const u = (i - 16) * 1e307;
      const v = (16 - i) * 1e307;
      leaves.set([u, v, 0, u, v, 0], i * 6);
    }
    const nodes = treeNodeCount(leafCount);
    const tree = {
      dimensions: 3 as const,
      boxes: new Float64Array(nodes * 6),
      indices: new Uint32Array(nodes),
      levels: new Uint32Array(treeLevelCount(leafCount)),
    };
    packTree(
      tree,
      0,
      0,
      leafCount,
      leaves,
      new Uint32Array(leafCount),
      new Uint32Array(0),
      new Uint32Array(0),
    );
    expect(tree.boxes.every(Number.isFinite)).toBe(true);
    const center = tree.indices.subarray(0, leafCount).indexOf(16);
    expect(center).toBeGreaterThanOrEqual(0);
    expect([...tree.boxes.subarray(center * 6, center * 6 + 6)]).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('rounds Float32 and Float64 upper boundaries outward across signs and magnitudes', () => {
    for (const [offset, span] of [
      [0, 2 ** 24 + 1],
      [1 / 64, 2 ** 24],
    ] as const) {
      const origin = { u: 1e6, v: -1e6 };
      const { containers, fragments } = sampleScene();
      const snapshot = packScene({
        ...emptyScene(),
        origin,
        containers,
        fragments: fragments.map((f) => ({ ...f, ...origin, spanU: 10.1, spanV: 10.2 })),
        nodes: [{ id: 'a', containerId: 'root', footprint: [span, 1] }],
        placements: [
          {
            entityId: 'a',
            fragmentId: 'ground',
            u: origin.u + offset,
            v: origin.v + offset,
            baseZ: 0,
            heightEnvelope: 0,
          },
        ],
      });
      const tree = decodeSpatialIndex(buildSpatialIndex(snapshot));
      expect(Math.fround(offset + span)).toBeLessThan(offset + span);
      expect(tree.entityTreeBoxes[0]).toBe(offset);
      expect(tree.entityTreeBoxes[3]).toBeGreaterThanOrEqual(offset + span);
      expect(tree.fragmentTreeBoxes[2]).toBeGreaterThan(origin.u + 10.1);
      expect(tree.fragmentTreeBoxes[3]).toBeGreaterThan(origin.v + 10.2);
    }
    expect(f64AddUp(-1e6, 10.3)).toBe(-1e6 + 10.3);
    expect(froundUp(-16777219)).toBe(-16777218);
    expect(froundUp(-Number.MIN_VALUE)).toBe(0);
    expect(froundUp(Number.MIN_VALUE)).toBe(2 ** -149);
    expect(() => froundUp(-1e39)).toThrow(RangeError);
    const maxF32 = Math.fround(3.4028234663852886e38);
    expect(() => froundUp(maxF32 * (1 + Number.EPSILON))).toThrow(RangeError);
    expect(f64AddUp(-1e6, 2 ** -35)).toBeGreaterThan(-1e6);
    expect(f64AddUp(2 ** -55, 1)).toBeGreaterThan(1);
    expect(() => f64AddUp(Number.MAX_VALUE, Number.MIN_VALUE)).toThrow(RangeError);
    expect(() => f64AddUp(Number.MIN_VALUE, Number.MAX_VALUE)).toThrow(RangeError);
  });

  it('uses spatial hosts independently of parent order for fragment depth', () => {
    const containers = [
      { id: 'c', parentId: 'b' },
      { id: 'b', parentId: 'a' },
      { id: 'a', parentId: null },
    ];
    const fragments = ['c', 'a', 'b'].map((id, i) => ({
      fragmentId: id,
      role: 'primary' as const,
      logicalContainerId: id,
      spatialHostId: ['b', 'a', 'a'][i]!,
      u: 0,
      v: 0,
      spanU: 2,
      spanV: 2,
    }));
    const packed = packScene({ ...emptyScene(), containers, fragments });
    const snapshot = {
      ...packed,
      fragments: packed.fragments.map((fragment, i) => ({
        ...fragment,
        spatialHostId: ['a', 'a', 'c'][i]!,
      })),
    };
    expect([...decodeSpatialIndex(buildSpatialIndex(snapshot)).fragmentDepths]).toEqual([1, 0, 2]);
  });

  it('rejects invalid scene records, links, placements, under-sized chunk bounds and detached columns', () => {
    const source = packScene(sampleScene());
    const f = source.fragments[0]!;
    const c = source.containers[0]!;
    const invalid = [
      { ...source, geometryRevision: 1.5 },
      { ...source, fragments: [] },
      { ...source, fragments: [...source.fragments, { ...f, fragmentId: 'other' }] },
      { ...source, fragments: [{ ...f, role: 'annex' }] },
      { ...source, fragments: [{ ...f, spanU: Infinity }] },
      { ...source, fragments: [{ ...f, u: 2 ** 52, spanU: 0.25 }] },
      { ...source, containers: [{ ...c, parentId: c.id }] },
      { ...source, nodes: [{ ...source.nodes[0]!, id: c.id }] },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({ ...chunk, origin: new Float64Array([0, 0, 1]) })),
      },
      // Valid-but-tight chunk.bounds failures across all 6 faces (must reach validateColumns, not isValidBounds).
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, maxHeightZ: chunk.bounds.minZ },
        })),
      },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, minZ: chunk.bounds.maxHeightZ },
        })),
      },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, minU: chunk.bounds.maxU },
        })),
      },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, maxU: chunk.bounds.minU },
        })),
      },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, minV: chunk.bounds.maxV },
        })),
      },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, maxV: chunk.bounds.minV },
        })),
      },
    ];
    for (const snapshot of invalid) {
      expect(() => buildSpatialIndex(snapshot as SceneSnapshot)).toThrow(RangeError);
    }

    // Spoofed [Symbol.toStringTag], prototype forgery (Object.setPrototypeOf / Object.create),
    // and Proxy wrappers on TypedArrays must all be rejected with RangeError (never TypeError).
    // Target the (0, 0) chunk whose actual origin is [0, 0, 0] so validateColumns cannot mask hasValidOrigin.
    for (const fakeOrigin of [
      Object.defineProperty(new Uint8Array(24), Symbol.toStringTag, { value: 'Float64Array' }),
      Object.setPrototypeOf(new Uint8Array(24), Float64Array.prototype),
      Object.setPrototypeOf({ byteLength: 24, 0: 0, 1: 0, 2: 0 }, Float64Array.prototype),
      new Proxy(new Float64Array([0, 0, 0]), {}),
    ]) {
      const spoofedOrigin = structuredClone(source);
      const originChunk = spoofedOrigin.chunks.find((chunk) => chunk.nodes.u.length > 0)!;
      (originChunk as unknown as { origin: unknown }).origin = fakeOrigin;
      expect(() => buildSpatialIndex(spoofedOrigin)).toThrow(RangeError);
    }

    for (const fakeSpan of [
      Object.defineProperty(new Float32Array([1.5]), Symbol.toStringTag, { value: 'Float64Array' }),
      Object.setPrototypeOf(new Float32Array([1.5]), Float64Array.prototype),
      new Proxy(new Float64Array([1]), {}),
    ]) {
      const spoofedSpan = structuredClone(source);
      const nodeChunk = spoofedSpan.chunks.find((chunk) => chunk.nodes.spanU.length > 0)!;
      (nodeChunk.nodes as unknown as { spanU: unknown }).spanU = fakeSpan;
      expect(() => buildSpatialIndex(spoofedSpan)).toThrow(RangeError);
    }

    for (const fakeBigInt of [
      Object.defineProperty(new BigInt64Array([1n]), Symbol.toStringTag, { value: 'Float32Array' }),
      Object.setPrototypeOf(new BigInt64Array([1n]), Float32Array.prototype),
    ]) {
      const spoofedBigInt = structuredClone(source);
      const bigChunk = spoofedBigInt.chunks.find((chunk) => chunk.nodes.u.length > 0)!;
      (bigChunk.nodes as unknown as { u: unknown }).u = fakeBigInt;
      expect(() => buildSpatialIndex(spoofedBigInt)).toThrow(RangeError);
    }

    // Local u + spanU === u collapse AND world-space maxU === minU collapse at extreme origin.
    const collapsed = structuredClone(source);
    const firstChunk = collapsed.chunks.find((chunk) => chunk.nodes.u.length > 0)!;
    firstChunk.nodes.u[0] = 1e20;
    (firstChunk as { bounds: typeof firstChunk.bounds }).bounds = {
      ...firstChunk.bounds,
      maxU: 1e21,
    };
    expect(() => buildSpatialIndex(collapsed)).toThrow(RangeError);

    const worldCollapsed = structuredClone(source);
    const wc = worldCollapsed.chunks.find((chunk) => chunk.nodes.u.length > 0)!;
    wc.origin[0] = 1e20;
    wc.nodes.u[0] = 0;
    (wc as { bounds: typeof wc.bounds }).bounds = {
      ...wc.bounds,
      minU: 1e20,
      maxU: 1e20,
    };
    expect(() => buildSpatialIndex(worldCollapsed)).toThrow(RangeError);

    const nested = packScene({
      ...sampleScene(),
      containers: [...sampleScene().containers, { id: 'nested', parentId: 'root' }],
      fragments: [
        ...sampleScene().fragments,
        { ...f, fragmentId: 'nested', logicalContainerId: 'nested' },
      ],
    });
    expect(() =>
      buildSpatialIndex({
        ...nested,
        fragments: nested.fragments.map((fragment) =>
          fragment.logicalContainerId === 'root'
            ? { ...fragment, spatialHostId: 'nested' }
            : fragment,
        ),
      }),
    ).toThrow(RangeError);
    const nonempty = source.chunks.find((chunk) => chunk.nodes.entityIndex.length > 0)!;
    nonempty.nodes.entityIndex[0] = 100;
    expect(() => buildSpatialIndex(source)).toThrow(RangeError);
    nonempty.nodes.entityIndex[0] = 0;
    structuredClone(nonempty.nodes.entityIndex.buffer, {
      transfer: [nonempty.nodes.entityIndex.buffer],
    });
    expect(() => buildSpatialIndex(source)).toThrow(RangeError);
  });

  it('rejects forged, shadowed, resizable, or malformed index buffers lazily before reading each section', () => {
    const snapshot = oneChunk(17);
    const source = buildSpatialIndex(snapshot);
    const tree = decodeSpatialIndex(source);
    const world = compileWorldPack(Prisms);
    const camera: CameraView = {
      mode: 'plan',
      centerU: 0.5,
      centerV: 0.5,
      zoom: 32,
      widthCss: 100,
      heightCss: 100,
    };

    const forgedTag = {
      [Symbol.toStringTag]: 'ArrayBuffer',
      byteLength: 72,
      *[Symbol.iterator]() {
        yield* new Uint32Array(buildSpatialIndex(packScene(emptyScene())).buffer);
      },
    };
    const proxied = new Proxy(source.buffer.slice(), {});
    const shadowedDetached = source.buffer.slice();
    const shadowedIndex: SpatialIndex = { ...source, buffer: shadowedDetached };
    expect(queryFrustumChunks(shadowedIndex, camera)).toEqual([0]);
    structuredClone(shadowedDetached, { transfer: [shadowedDetached] });
    Object.defineProperty(shadowedDetached, 'byteLength', { value: source.buffer.byteLength });
    expect(() => queryFrustumChunks(shadowedIndex, camera)).toThrow(RangeError);

    const FlexibleBuffer = ArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => ArrayBuffer;
    const resizable = new FlexibleBuffer(source.buffer.byteLength, {
      maxByteLength: source.buffer.byteLength * 2,
    });
    new Uint8Array(resizable).set(new Uint8Array(source.buffer));
    Object.defineProperty(resizable, 'resizable', { value: false });

    const metadataMutants: SpatialIndex[] = [
      { ...source, schemaVersion: 2 as 1 },
      { ...source, chunkCount: 2 },
      { ...source, fragmentCount: 2 },
      { ...source, entityCount: 18 },
      { ...source, geometryRevision: 1.5 },
    ];
    const eagerInvalid: SpatialIndex[] = [
      // Exercise checkMetadata() on both cached (same buffer) and cold (sliced buffer) paths.
      ...metadataMutants,
      ...metadataMutants.map((mutant) => ({ ...mutant, buffer: source.buffer.slice() })),
      { ...source, buffer: source.buffer.slice(8) },
      { ...source, buffer: forgedTag as unknown as ArrayBuffer },
      { ...source, buffer: proxied },
      { ...source, buffer: resizable },
    ];
    // Entity count mismatch between header[5] and sum of chunkNodeCounts+chunkLandmarkCounts (validateChunkOffsets).
    const badEntityTotal = source.buffer.slice();
    new Uint32Array(badEntityTotal, 20, 1)[0] = 18;
    eagerInvalid.push({ ...source, entityCount: 18, buffer: badEntityTotal });
    for (const [byte, value] of [
      [0, 0],
      [4, 2],
      [8, 8],
      [56, 1],
      [60, 1],
      [tree.chunkEntityLevelOffsets.byteOffset + 4, 3],
    ] as const) {
      const buffer = source.buffer.slice();
      new Uint32Array(buffer, byte, 1)[0] = value;
      eagerInvalid.push({ ...source, buffer });
    }
    // High word >= 2^21 exceeds MAX_SAFE_INTEGER; match geometryRevision so checkMetadata cannot mask readHeader().
    const unsafeRevisionBuffer = source.buffer.slice();
    new Uint32Array(unsafeRevisionBuffer, 48, 2).set([0, 2 ** 21]);
    eagerInvalid.push({ ...source, geometryRevision: 2 ** 53, buffer: unsafeRevisionBuffer });
    // Each header tree-size invariant (chunkNodes, chunkLevels, fragmentNodes, fragmentLevels)
    // must be rejected eagerly in O(1) without masking by its peer, even on getTransferList().
    const emptyBuf = buildSpatialIndex(packScene(emptyScene()));
    for (const [word, bytes] of [
      [6, 128], // chunkNodes = 1 for chunkCount = 0
      [7, 80], // chunkLevels = 1 for chunkCount = 0
      [10, 112], // fragmentNodes = 1 for fragmentCount = 0
      [11, 80], // fragmentLevels = 1 for fragmentCount = 0
    ] as const) {
      const forgedBuf = new ArrayBuffer(bytes);
      const forgedHeader = new Uint32Array(forgedBuf, 0, 16);
      forgedHeader.set(new Uint32Array(emptyBuf.buffer, 0, 16));
      forgedHeader[word] = 1;
      const forgedIndex: SpatialIndex = { ...emptyBuf, buffer: forgedBuf };
      expect(() => queryFrustumChunks(forgedIndex, plan)).toThrow(RangeError);
      expect(() => getTransferList(forgedIndex)).toThrow(RangeError);
    }

    for (const index of eagerInvalid) {
      expect(() => queryFrustumChunks(index, plan)).toThrow(RangeError);
    }

    // Chunk tree corruptions fail on queryFrustumChunks (lazy chunk-tree validation).
    const badChunkMinZ = source.buffer.slice();
    new Float64Array(badChunkMinZ, tree.chunkTreeBoxes.byteOffset, 6)[2] = -1;
    expect(() => queryFrustumChunks({ ...source, buffer: badChunkMinZ }, plan)).toThrow(RangeError);

    // Entity tree corruptions fail when pick() enters the corrupted chunk.
    const entityMutations: Array<(buf: ArrayBuffer) => void> = [
      (buf) => {
        new Uint32Array(buf, tree.entityTreeIndices.byteOffset, 1)[0] = 17;
      },
      (buf) => {
        // Duplicate leaf index (leaf 1 equals leaf 0).
        const leaves = new Uint32Array(buf, tree.entityTreeIndices.byteOffset, 2);
        leaves[1] = leaves[0]!;
      },
      (buf) => {
        new Uint32Array(buf, tree.entityTreeLevels.byteOffset, 1)[0] = 18;
      },
      (buf) => {
        // Invert leaf 0 box (maxU < minU) so parent containment cannot mask lo <= hi validation.
        new Float32Array(buf, tree.entityTreeBoxes.byteOffset, 6)[3] = 0;
      },
      (buf) => {
        // Shrink parent maxU while keeping lo <= hi (1/64 <= 0.5 < 1 + 1/64) to test parent containment.
        new Float32Array(buf, tree.entityTreeBoxes.byteOffset + 17 * 24, 6)[3] = 0.5;
      },
      (buf) => {
        // Raise parent minU while keeping lo <= hi (1/64 < 0.5 <= 1 + 1/64) to test parent containment.
        new Float32Array(buf, tree.entityTreeBoxes.byteOffset + 17 * 24, 6)[0] = 0.5;
      },
      (buf) => {
        // Corrupt parent child-slice offset (expected 0) to test parent child-pointer validation.
        new Uint32Array(buf, tree.entityTreeIndices.byteOffset + 17 * 4, 1)[0] = 1;
      },
    ];
    for (const mutate of entityMutations) {
      const buffer = source.buffer.slice();
      mutate(buffer);
      const corrupted: SpatialIndex = { ...source, buffer };
      // Cold frustum query stays O(C) and does not scan entity trees.
      expect(queryFrustumChunks(corrupted, camera)).toEqual([0]);
      // Entering chunk 0 validates its entity tree and throws RangeError.
      expect(() => pick({ snapshot, index: corrupted, camera, world, xCss: 50, yCss: 50 })).toThrow(
        RangeError,
      );
    }

    // Fragment tree corruptions stay lazy until pick() enters the ground fallback.
    const fragmentMutations: Array<(buf: ArrayBuffer) => void> = [
      (buf) => {
        new Uint32Array(buf, tree.fragmentDepths.byteOffset, 1)[0] = 1;
      },
      (buf) => {
        new Float64Array(buf, tree.fragmentTreeBoxes.byteOffset, 4)[0] = NaN;
      },
      (buf) => {
        new Float64Array(buf, tree.fragmentTreeBoxes.byteOffset, 4)[0] = -Infinity;
      },
      (buf) => {
        new Float64Array(buf, tree.fragmentTreeBoxes.byteOffset, 4)[2] = Infinity;
      },
      (buf) => {
        new Uint32Array(buf, tree.fragmentTreeIndices.byteOffset, 1)[0] = 1;
      },
    ];
    for (const mutate of fragmentMutations) {
      const buffer = source.buffer.slice();
      mutate(buffer);
      const corrupted: SpatialIndex = { ...source, buffer };
      // Frustum queries and direct entity hits do not read the fragment tree.
      expect(queryFrustumChunks(corrupted, camera)).toEqual([0]);
      expect(pick({ snapshot, index: corrupted, camera, world, xCss: 50, yCss: 50 }).kind).toBe(
        'node',
      );
      // Missing all entities enters findFragment() and rejects the corrupted fragment section.
      expect(() =>
        pick({
          snapshot,
          index: corrupted,
          camera: { ...camera, centerU: 1.5, centerV: 1.5 },
          world,
          xCss: 50,
          yCss: 50,
        }),
      ).toThrow(RangeError);
    }
  });

  it('matches a scan of camera-intersecting chunks, including ground-only chunks and tall roofs', () => {
    const origin = { u: -1e6, v: 1e6 };
    const scene = buildFlatScene({ nodeCount: 10_000, seed: 42, origin });
    const snapshot = packScene({
      ...scene,
      placements: scene.placements.map((p, i) => (i === 17 ? { ...p, heightEnvelope: 90 } : p)),
      corridors: [
        {
          id: 'remote-path',
          points: [
            { u: origin.u - 60, v: origin.v },
            { u: origin.u - 32, v: origin.v },
          ],
        },
      ],
    });
    expect(snapshot.chunks.some((c) => c.nodes.u.length === 0)).toBe(true);
    const index = buildSpatialIndex(snapshot);
    const out: number[] = [];
    let seed = 49;
    function next(): number {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    }
    for (const mode of ['isometric', 'plan'] as const) {
      for (let i = 0; i < 50; i++) {
        const camera = createViewportCamera({
          mode,
          widthCss: 100 + next() * 800,
          heightCss: 100 + next() * 800,
          centerU: origin.u - 80 + next() * 630,
          centerV: origin.v - 40 + next() * 460,
          zoom: 8 + next() * 100,
        });
        for (const marginCss of [0, 32]) {
          const expected = [...snapshot.chunks.keys()].filter((ci) =>
            camera.intersectsBounds(snapshot.chunks[ci]!.bounds, marginCss),
          );
          expect(queryFrustumChunks(index, camera, { out, marginCss })).toBe(out);
          expect(out).toEqual(expected);
        }
      }
      // Exercise both full-scene fast-path (n === chunkCount) and large partial sort (64 <= n < chunkCount).
      const wide = createViewportCamera({
        mode,
        widthCss: 2000,
        heightCss: 2000,
        centerU: origin.u + 250,
        centerV: origin.v + 200,
        zoom: 1,
      });
      const allExpected = [...snapshot.chunks.keys()];
      expect(queryFrustumChunks(index, wide, { out })).toBe(out);
      expect(out).toEqual(allExpected);

      const partialLarge = createViewportCamera({
        mode,
        widthCss: 900,
        heightCss: 700,
        centerU: origin.u + 220,
        centerV: origin.v + 160,
        zoom: 4,
      });
      const partialExpected = [...snapshot.chunks.keys()].filter((ci) =>
        partialLarge.intersectsBounds(snapshot.chunks[ci]!.bounds, 0),
      );
      expect(partialExpected.length).toBeGreaterThanOrEqual(64);
      expect(partialExpected.length).toBeLessThan(snapshot.chunks.length);
      Object.defineProperty(out, 'sort', {
        configurable: true,
        value() {
          throw new Error('The caller array sort is not part of the frustum query');
        },
      });
      expect(queryFrustumChunks(index, partialLarge, { out })).toBe(out);
      expect(out).toEqual(partialExpected);
    }
  });

  it('aligns packScene and buildSpatialIndex on Float32 local-bound overflow boundaries', () => {
    const maxF32 = Math.fround(3.4028234663852886e38);
    const baseZ = maxF32 - 2 ** 104;
    const exactHeight = 2 ** 104;
    const gapHeight = 2 ** 104 + 2 ** 102;
    // Confirm the (MAX_F32, MAX_F32 + 2^103) gap where Math.fround rounds down to maxF32.
    expect(Math.fround(baseZ + gapHeight)).toBe(maxF32);
    expect(baseZ + gapHeight).toBeGreaterThan(maxF32);

    const makePlaced = (heightEnvelope: number): PlacedScene => ({
      origin: { u: 0, v: 0 },
      containers: [{ id: 'root', parentId: null }],
      fragments: [
        {
          fragmentId: 'root-ground',
          logicalContainerId: 'root',
          spatialHostId: 'root',
          role: 'primary',
          u: 0,
          v: 16,
          spanU: 16,
          spanV: 16,
        },
      ],
      nodes: [{ id: 'tall', containerId: 'root', footprint: [1, 1] }],
      landmarks: [],
      placements: [
        { entityId: 'tall', fragmentId: 'root-ground', u: 1, v: 1, baseZ, heightEnvelope },
      ],
      edges: [],
      corridors: [],
      routes: [],
    });

    // Exact MAX_F32 vertical bound is accepted by both packScene and buildSpatialIndex.
    const exactSnap = packScene(makePlaced(exactHeight));
    expect(buildSpatialIndex(exactSnap).entityCount).toBe(1);

    // baseZ + heightEnvelope in (MAX_F32, MAX_F32 + 2^103) is rejected eagerly by packScene.
    expect(() => packScene(makePlaced(gapHeight))).toThrow(RangeError);

    // Hand-crafted snapshots exceeding MAX_F32 on Z are rejected during validation before indexing.
    const chunk = exactSnap.chunks[0]!;
    const manualGapZ: SceneSnapshot = {
      ...exactSnap,
      chunks: [
        {
          ...chunk,
          bounds: { ...chunk.bounds, maxHeightZ: baseZ + gapHeight },
          nodes: {
            ...chunk.nodes,
            baseZ: new Float32Array([baseZ]),
            heightEnvelope: new Float32Array([gapHeight]),
          },
        },
        ...exactSnap.chunks.slice(1),
      ],
    };
    expect(() => buildSpatialIndex(manualGapZ)).toThrow(
      new RangeError('Invalid snapshot object bounds'),
    );

    // Fragment Float64 upper-tail: (Number.MAX_VALUE, Number.MAX_VALUE + 2^970) passes naive u + spanU
    // finite checks, so validateSceneSnapshot must reject it via f64AddUp before allocating index buffers.
    const fragU = Number.MAX_VALUE - 2 ** 971;
    const exactFragSpan = 2 ** 971;
    const gapFragSpan = 2 ** 971 + 2 ** 969;
    expect(fragU + gapFragSpan).toBe(Number.MAX_VALUE);
    const makeManualFragSnap = (spanU: number): SceneSnapshot => ({
      ...exactSnap,
      nodes: [],
      chunks: [],
      fragments: [
        {
          ...exactSnap.fragments[0]!,
          u: fragU,
          v: 0,
          spanU,
          spanV: 16,
          bounds: { minU: fragU, minV: 0, minZ: 0, maxU: fragU + spanU, maxV: 16, maxHeightZ: 0 },
        },
      ],
    });
    expect(f64AddUp(fragU, exactFragSpan)).toBe(Number.MAX_VALUE);
    const gapFragSnap = makeManualFragSnap(gapFragSpan);
    expect(() => createInteractionController({ snapshot: gapFragSnap })).toThrow(RangeError);
    expect(() => buildSpatialIndex(gapFragSnap)).toThrow(RangeError);

    // packScene includes f64AddUp(baseZ, heightEnvelope) in maxHeightZ; validateSceneSnapshot rejects
    // forged snapshots with collapsed positive height or zero-width right-associated entityBounds.
    const zRoundSnap = packScene({
      ...makePlaced(2 ** 53),
      placements: [
        {
          entityId: 'tall',
          fragmentId: 'root-ground',
          u: 1,
          v: 1,
          baseZ: 1,
          heightEnvelope: 2 ** 53,
        },
      ],
    });
    expect(zRoundSnap.chunks[0]!.bounds.maxHeightZ).toBe(2 ** 53 + 2);
    expect(buildSpatialIndex(zRoundSnap).entityCount).toBe(1);

    // Non-masking Z-axis checks:
    // (a) collapsed positive height in Float32 (localMaxZ <= bounds.maxHeightZ passes, Math.fround(z + height) > z fails);
    // (b) rounded-up Z bound exceeding bounds.maxHeightZ (Math.fround(z + height) > z passes, localMaxZ <= bounds.maxHeightZ fails).
    const collapsedHeightSnap: SceneSnapshot = {
      ...exactSnap,
      chunks: [
        {
          ...chunk,
          bounds: { ...chunk.bounds, minZ: 2 ** 30, maxHeightZ: 2 ** 30 + 1 },
          nodes: {
            ...chunk.nodes,
            baseZ: new Float32Array([2 ** 30]),
            heightEnvelope: new Float32Array([1]),
          },
        },
        ...exactSnap.chunks.slice(1),
      ],
    };
    expect(() => buildSpatialIndex(collapsedHeightSnap)).toThrow(RangeError);

    const zChunk = zRoundSnap.chunks[0]!;
    const unroundedZBoundSnap: SceneSnapshot = {
      ...zRoundSnap,
      chunks: [
        { ...zChunk, bounds: { ...zChunk.bounds, maxHeightZ: 2 ** 53 } },
        ...zRoundSnap.chunks.slice(1),
      ],
    };
    expect(() => buildSpatialIndex(unroundedZBoundSnap)).toThrow(RangeError);

    const zeroWidthEntitySnap: SceneSnapshot = {
      ...exactSnap,
      chunks: [
        {
          ...chunk,
          origin: new Float64Array([2 ** 53, 0, 0]),
          bounds: {
            minU: 2 ** 53 + 2,
            maxU: 2 ** 53 + 4,
            minV: 0,
            maxV: 1,
            minZ: 0,
            maxHeightZ: 1,
          },
          nodes: {
            ...chunk.nodes,
            u: new Float32Array([1.5]),
            v: new Float32Array([0]),
            baseZ: new Float32Array([0]),
            heightEnvelope: new Float32Array([1]),
            spanU: new Float64Array([1]),
            spanV: new Float64Array([1]),
          },
        },
        ...exactSnap.chunks.slice(1),
      ],
    };
    expect(() => buildSpatialIndex(zeroWidthEntitySnap)).toThrow(RangeError);
  });

  it('keeps frustum culling aligned with pick and WebGL at 2^50..2^52 origins and ±1e308 bounds', () => {
    const world = compileWorldPack(Prisms);
    for (const [originU, centerU, zoom, widthCss] of [
      [2 ** 50 - 0.375, 2 ** 50 + 0.75, 1024, 384],
      [2 ** 52 - 0.5, 2 ** 52 + 1, 1024, 1920],
    ] as const) {
      const snap = packScene({
        origin: { u: originU, v: 0 },
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            fragmentId: 'ground',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            u: originU,
            v: 0,
            spanU: 1,
            spanV: 1,
          },
        ],
        nodes: [{ id: 'edge', containerId: 'root', footprint: [1, 1] }],
        landmarks: [],
        placements: [
          { entityId: 'edge', fragmentId: 'ground', u: originU, v: 0, baseZ: 0, heightEnvelope: 0 },
        ],
        edges: [],
        corridors: [],
        routes: [],
      });
      const index = buildSpatialIndex(snap);
      const planCam: CameraView = {
        mode: 'plan',
        centerU,
        centerV: 0.5,
        zoom,
        widthCss,
        heightCss: 720,
      };
      const hit = pick({ snapshot: snap, index, camera: planCam, world, xCss: 10, yCss: 360 });
      expect(hit).toMatchObject({ kind: 'node', id: 'edge' });
      expect(queryFrustumChunks(index, planCam)).toEqual([0]);

      const isoCam: CameraView = {
        mode: 'isometric',
        centerU,
        centerV: 0,
        zoom: zoom * 2,
        widthCss,
        heightCss: 720,
      };
      expect(queryFrustumChunks(index, isoCam)).toEqual([0]);
    }

    // Extreme ±1e308 coordinates stay overflow-free in both intersectsBounds and queryFrustumChunks.
    const base = packScene(emptyScene());
    const template = packScene({
      ...emptyScene(),
      containers: [{ id: 'root', parentId: null }],
      fragments: [
        {
          fragmentId: 'g',
          logicalContainerId: 'root',
          spatialHostId: 'root',
          role: 'primary',
          u: 0,
          v: 0,
          spanU: 1,
          spanV: 1,
        },
      ],
    }).chunks[0]!;
    const emptyTables = { ...template, ground: groundColumnPool(0).full };
    const extremeA: SceneSnapshot = {
      ...base,
      chunks: [
        {
          ...emptyTables,
          bounds: {
            minU: 1.7e308,
            maxU: 1.7e308,
            minV: 1.7e308,
            maxV: 1.7e308,
            minZ: 1.5e308,
            maxHeightZ: 1.5e308,
          },
        },
      ],
    };
    const camA: CameraView = {
      mode: 'isometric',
      centerU: 0,
      centerV: 0,
      zoom: 2e-305,
      widthCss: 200,
      heightCss: 3000,
    };
    expect(queryFrustumChunks(buildSpatialIndex(extremeA), camA)).toEqual([0]);

    const centerIsoZ = (1e308 / Math.sqrt(3 / 2)) * 2;
    const extremeB: SceneSnapshot = {
      ...base,
      chunks: [
        {
          ...emptyTables,
          bounds: {
            minU: 1e308,
            maxU: 1e308,
            minV: 1e308,
            maxV: 1e308,
            minZ: centerIsoZ,
            maxHeightZ: centerIsoZ,
          },
        },
      ],
    };
    const camB = createViewportCamera({
      mode: 'isometric',
      centerU: -1e308,
      centerV: -1e308,
      zoom: 64,
      widthCss: 800,
      heightCss: 600,
    });
    expect(camB.intersectsBounds(extremeB.chunks[0]!.bounds)).toBe(true);
    expect(queryFrustumChunks(buildSpatialIndex(extremeB), camB)).toEqual([0]);
    const camOverflow = createViewportCamera({
      mode: 'isometric',
      centerU: -1e308,
      centerV: -1e308,
      zoom: 1,
      widthCss: 800,
      heightCss: 600,
    });
    expect(() => camOverflow.intersectsBounds(extremeB.chunks[0]!.bounds, 1e308)).toThrow(
      RangeError,
    );
    expect(() =>
      queryFrustumChunks(buildSpatialIndex(extremeB), camOverflow, { marginCss: 1e308 }),
    ).toThrow(RangeError);

    // Subnormal sibling chunks grouped under a > 1e307 parent retain R-tree monotonicity and
    // match camera.intersectsBounds() identically.
    const subnormalSnap: SceneSnapshot = {
      ...base,
      chunks: [
        ...Array.from({ length: 15 }, () => ({
          ...emptyTables,
          bounds: {
            minU: 5 * Number.MIN_VALUE,
            maxU: 6 * Number.MIN_VALUE,
            minV: 0,
            maxV: 1,
            minZ: 0,
            maxHeightZ: 0,
          },
        })),
        ...Array.from({ length: 2 }, () => ({
          ...emptyTables,
          bounds: {
            minU: 2e307,
            maxU: 2e307,
            minV: 0,
            maxV: 1,
            minZ: 0,
            maxHeightZ: 0,
          },
        })),
      ],
    };
    const subnormalCam = createViewportCamera({
      mode: 'plan',
      centerU: 2 * Number.MIN_VALUE,
      centerV: 0.5,
      zoom: 1,
      widthCss: 6 * Number.MIN_VALUE,
      heightCss: 1,
    });
    const expectedSubnormal = subnormalSnap.chunks
      .map((c, i) => (subnormalCam.intersectsBounds(c.bounds) ? i : -1))
      .filter((i) => i >= 0);
    expect(expectedSubnormal).toEqual(Array.from({ length: 15 }, (_, i) => i));
    expect(queryFrustumChunks(buildSpatialIndex(subnormalSnap), subnormalCam)).toEqual(
      expectedSubnormal,
    );

    // Mixed subnormal-coordinate + normal-camera midpoint flip (+1 normal ULP) under > 1e307 parent.
    const B = 2 ** -1022;
    const U = 1024 * Number.MIN_VALUE;
    const mixedPlanSnap: SceneSnapshot = {
      ...base,
      chunks: [
        ...Array.from({ length: 15 }, () => ({
          ...emptyTables,
          bounds: {
            minU: 4092 * Number.MIN_VALUE,
            maxU: 4092 * Number.MIN_VALUE,
            minV: 0,
            maxV: 1,
            minZ: 0,
            maxHeightZ: 0,
          },
        })),
        ...Array.from({ length: 2 }, () => ({
          ...emptyTables,
          bounds: {
            minU: 2e307,
            maxU: 2e307,
            minV: 0,
            maxV: 1,
            minZ: 0,
            maxHeightZ: 0,
          },
        })),
      ],
    };
    const mixedPlanCam = createViewportCamera({
      mode: 'plan',
      centerU: -(2 ** 13 * B + 9 * 8 * U),
      centerV: 0.5,
      zoom: 1,
      widthCss: 2 * (2 ** 13 * B - 30 * 4 * U),
      heightCss: 2,
    });
    const expectedMixedPlan = mixedPlanSnap.chunks
      .map((c, i) => (mixedPlanCam.intersectsBounds(c.bounds) ? i : -1))
      .filter((i) => i >= 0);
    expect(expectedMixedPlan).toEqual(Array.from({ length: 15 }, (_, i) => i));
    expect(queryFrustumChunks(buildSpatialIndex(mixedPlanSnap), mixedPlanCam)).toEqual(
      expectedMixedPlan,
    );

    // Pure subnormal isometric axis-3 (u0 / 2 + v0 / 2 - top <= halfY) rounding under > 1e307 parent.
    const isoH = Math.sqrt(3 / 2);
    let isoK = Math.floor(2 ** 48 / isoH / 2) * 2 - 20;
    while (true) {
      const frac = isoH * isoK - Math.floor(isoH * isoK);
      if (frac > 0.451 && frac < 0.5) {
        break;
      }
      isoK -= 2;
    }
    const isoDelta = 2 ** 48 - Math.floor(isoH * isoK);
    const subnormalIsoSnap: SceneSnapshot = {
      ...base,
      chunks: [
        ...Array.from({ length: 15 }, () => ({
          ...emptyTables,
          bounds: {
            minU: (2 ** 51 - 4) * Number.MIN_VALUE,
            maxU: (2 ** 51 - 4) * Number.MIN_VALUE,
            minV: (2 ** 51 - 4) * Number.MIN_VALUE,
            maxV: (2 ** 51 - 4) * Number.MIN_VALUE,
            minZ: 0,
            maxHeightZ: (8 * isoK + 4) * Number.MIN_VALUE,
          },
        })),
        ...Array.from({ length: 2 }, () => ({
          ...emptyTables,
          bounds: {
            minU: 2e307,
            maxU: 2e307,
            minV: 2e307,
            maxV: 2e307,
            minZ: 0,
            maxHeightZ: 0,
          },
        })),
      ],
    };
    const subnormalIsoCam = createViewportCamera({
      mode: 'isometric',
      centerU: 11 * Number.MIN_VALUE,
      centerV: 11 * Number.MIN_VALUE,
      zoom: 2,
      widthCss: 2 ** 53 * Number.MIN_VALUE,
      heightCss: 2 * (8 * isoDelta - 37) * Number.MIN_VALUE,
    });
    const expectedSubnormalIso = subnormalIsoSnap.chunks
      .map((c, i) => (subnormalIsoCam.intersectsBounds(c.bounds) ? i : -1))
      .filter((i) => i >= 0);
    expect(expectedSubnormalIso).toEqual(Array.from({ length: 15 }, (_, i) => i));
    expect(queryFrustumChunks(buildSpatialIndex(subnormalIsoSnap), subnormalIsoCam)).toEqual(
      expectedSubnormalIso,
    );
  });

  it('validates detached, sparse, forged, and getter-backed inputs in getTransferList and openSnapshot', () => {
    const snap = packScene(sampleScene());
    const buffers = getTransferList(snap);
    structuredClone(snap, { transfer: buffers });
    expect(() => getTransferList(snap)).toThrow(RangeError);
    expect(() => getTransferList({ chunks: [] } as unknown as SceneSnapshot)).toThrow(RangeError);
    expect(() =>
      getTransferList({
        ...packScene(sampleScene()),
        chunks: new Array<SceneSnapshot['chunks'][number]>(1),
      }),
    ).toThrow(RangeError);
    expect(() =>
      getTransferList({
        ...packScene(sampleScene()),
        chunks: [
          {
            origin: { buffer: 'bogus' },
            nodes: {},
            landmarks: {},
            ground: {},
            corridors: {},
            edges: {},
          },
        ],
      } as unknown as SceneSnapshot),
    ).toThrow(RangeError);

    // getTransferList validates named schema columns once, ignores extra keys, follows prototypes,
    // and reads intrinsic TypedArray buffers instead of shadowed .buffer properties.
    const extraSnap = packScene(sampleScene());
    const extraChunk = extraSnap.chunks[0]!;
    const foreignBuf = new ArrayBuffer(16);
    const expectedExtraBufs = getTransferList(extraSnap);
    const withExtraProps: SceneSnapshot = {
      ...extraSnap,
      chunks: [
        {
          ...extraChunk,
          nodes: Object.assign(Object.create(extraChunk.nodes) as typeof extraChunk.nodes, {
            extraNull: null,
            extraBuf: { buffer: foreignBuf },
          }),
        },
        ...extraSnap.chunks.slice(1),
      ],
    };
    const transferWithExtra = getTransferList(withExtraProps);
    expect(transferWithExtra).toEqual(expectedExtraBufs);
    expect(transferWithExtra).not.toContain(foreignBuf);

    // Shadowed .buffer on attached origin and attached columns must still return the true backing
    // buffers (and never leak foreignBuf), while detached tables with all 8 columns shadowed must fail.
    const liveShadowSnap = packScene(sampleScene());
    const liveShadowChunk = liveShadowSnap.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
    const expectedLiveBufs = getTransferList(liveShadowSnap);
    Object.defineProperty(liveShadowChunk.origin, 'buffer', { value: foreignBuf });
    Object.defineProperty(liveShadowChunk.nodes.u, 'buffer', { value: foreignBuf });
    const liveShadowBufs = getTransferList(liveShadowSnap);
    expect(liveShadowBufs).toEqual(expectedLiveBufs);
    expect(liveShadowBufs).not.toContain(foreignBuf);

    const detachedTableShadowSnap = packScene(sampleScene());
    const detachedTableChunk = detachedTableShadowSnap.chunks.find(
      (c) => c.nodes.entityIndex.length > 0,
    )!;
    const detachedTableBuf = detachedTableChunk.nodes.entityIndex.buffer;
    structuredClone(detachedTableBuf, { transfer: [detachedTableBuf] });
    for (const col of Object.values(detachedTableChunk.nodes)) {
      Object.defineProperty(col, 'buffer', { value: new ArrayBuffer(32) });
    }
    expect(() => getTransferList(detachedTableShadowSnap)).toThrow(RangeError);

    // Shadowed detached origin and shadowed detached entityIndex must be rejected everywhere,
    // including openSnapshot and patchAttribute (and never throw uncaught TypeError).
    const shadowedOriginSnap = packScene(sampleScene());
    const shadowedOriginHandle = openSnapshot(shadowedOriginSnap);
    const detachedOrigin = shadowedOriginSnap.chunks.find(
      (c) => c.nodes.entityIndex.length > 0,
    )!.origin;
    structuredClone(detachedOrigin.buffer, { transfer: [detachedOrigin.buffer] });
    Object.defineProperty(detachedOrigin, 'buffer', { value: new ArrayBuffer(24) });
    Object.defineProperty(detachedOrigin, 'byteLength', { value: 24 });
    Object.defineProperty(detachedOrigin, 'length', { value: 3 });
    expect(() => getTransferList(shadowedOriginSnap)).toThrow(RangeError);
    expect(() => buildSpatialIndex(shadowedOriginSnap)).toThrow(RangeError);
    expect(() => openSnapshot(shadowedOriginSnap)).toThrow(RangeError);
    expect(() => shadowedOriginHandle.patchAttribute('a', 'metric', 99)).toThrow(
      'Cannot patch a transferred snapshot',
    );

    const shadowedIdsSnap = packScene(sampleScene());
    const shadowedIds = shadowedIdsSnap.chunks.find((c) => c.nodes.entityIndex.length > 0)!.nodes
      .entityIndex;
    structuredClone(shadowedIds.buffer, { transfer: [shadowedIds.buffer] });
    Object.defineProperty(shadowedIds, 'buffer', { value: new ArrayBuffer(4) });
    Object.defineProperty(shadowedIds, 'length', { value: 1 });
    expect(() => openSnapshot(shadowedIdsSnap)).toThrow(RangeError);

    // Forged plain objects, wrong TypedArray kinds, intermediate prototypes, and Proxies on entityIndex throw RangeError.
    const badIdsBase = packScene(sampleScene());
    const badIdsChunk = badIdsBase.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
    const forgedProto = Object.create(Uint32Array.prototype, {
      [Symbol.toStringTag]: { value: 'Uint32Array' },
    }) as object;
    const forgedCases: readonly unknown[] = [
      { length: 0, buffer: new ArrayBuffer(0) },
      new Float32Array([0.5]),
      new BigUint64Array([0n]),
      new Proxy(new Uint32Array([0]), {}),
      new Proxy(new Uint32Array([0]), {
        get: (target, key): unknown => Reflect.get(target, key, target),
      }),
      new Proxy(
        {},
        {
          getPrototypeOf: () => Uint32Array.prototype,
          get: (_target, key): unknown =>
            key === Symbol.toStringTag
              ? 'Uint32Array'
              : key === 'buffer'
                ? new ArrayBuffer(4)
                : key === 'length'
                  ? 1
                  : 0,
        },
      ),
      Object.setPrototypeOf(new Float32Array([0.5]), forgedProto),
      Object.setPrototypeOf({ buffer: new ArrayBuffer(4), length: 1, 0: 0 }, forgedProto),
    ];
    for (const forgedIds of forgedCases) {
      expect(() =>
        openSnapshot({
          ...badIdsBase,
          chunks: badIdsBase.chunks.map((c) =>
            c !== badIdsChunk
              ? c
              : {
                  ...c,
                  nodes: {
                    ...c.nodes,
                    entityIndex: forgedIds as Uint32Array<ArrayBuffer>,
                  },
                },
          ),
        }),
      ).toThrow(RangeError);
    }

    // Shadowing .length on ALL 8 columns of a detached table unmasks intrinsic TypedArray.length,
    // and shadowing .length = 1 on an attached empty table still validates cleanly as 0 rows
    // across both buildSpatialIndex and readObjectColumns (setScene -> assertAttached / pick).
    const shadowedLenSnap = packScene(sampleScene());
    const shadowedChunk = shadowedLenSnap.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
    const origNodeLen = shadowedChunk.nodes.entityIndex.length;
    const shadowedNodeBuf = shadowedChunk.nodes.entityIndex.buffer;
    const shadowedCtrl = createInteractionController({ snapshot: shadowedLenSnap });
    structuredClone(shadowedNodeBuf, { transfer: [shadowedNodeBuf] });
    for (const col of Object.values(shadowedChunk.nodes)) {
      Object.defineProperty(col, 'length', { value: origNodeLen });
    }
    expect(() => shadowedCtrl.getTarget('a')).toThrow(RangeError);

    const emptyLenShadowSnap = packScene(sampleScene());
    const zeroNodeChunk = emptyLenShadowSnap.chunks.find((c) => c.nodes.entityIndex.length === 0)!;
    for (const col of Object.values(zeroNodeChunk.nodes)) {
      Object.defineProperty(col, 'length', { value: 1 });
    }
    const emptyLenIndex = buildSpatialIndex(emptyLenShadowSnap);
    expect(emptyLenIndex.entityCount).toBe(2);
    const emptyLenCtrl = createInteractionController({ snapshot: emptyLenShadowSnap });
    emptyLenCtrl.setScene(emptyLenShadowSnap);
    expect(
      pick({
        snapshot: emptyLenShadowSnap,
        index: emptyLenIndex,
        camera: {
          mode: 'plan',
          centerU: (zeroNodeChunk.bounds.minU + zeroNodeChunk.bounds.maxU) * 0.5,
          centerV: (zeroNodeChunk.bounds.minV + zeroNodeChunk.bounds.maxV) * 0.5,
          zoom: 32,
          widthCss: 200,
          heightCss: 200,
        },
        world: compileWorldPack(Prisms),
        xCss: 100,
        yCss: 100,
      }),
    ).toMatchObject({ kind: 'landmark', id: 'b' });

    // Detached 0-length object columns, resizable ArrayBuffers, and SharedArrayBuffers are rejected
    // uniformly across buildSpatialIndex, openSnapshot, getTransferList, createInteractionController,
    // setScene, and pick.
    const emptyDetachedSnap = packScene(sampleScene());
    const zeroLmChunk = emptyDetachedSnap.chunks.find(
      (c) => c.landmarks.entityIndex.length === 0 && c.nodes.entityIndex.length > 0,
    )!;
    const emptyLandmarksBuf = zeroLmChunk.landmarks.entityIndex.buffer;
    const emptyDetachedCtrl = createInteractionController({ snapshot: emptyDetachedSnap });
    const emptyDetachedIndex = buildSpatialIndex(emptyDetachedSnap);
    structuredClone(emptyLandmarksBuf, { transfer: [emptyLandmarksBuf] });
    expect(() => buildSpatialIndex(emptyDetachedSnap)).toThrow(RangeError);
    expect(() => openSnapshot(emptyDetachedSnap)).toThrow(RangeError);
    expect(() => getTransferList(emptyDetachedSnap)).toThrow(RangeError);
    expect(() => createInteractionController({ snapshot: emptyDetachedSnap })).toThrow(RangeError);
    expect(() => emptyDetachedCtrl.setScene(emptyDetachedSnap)).toThrow(RangeError);
    expect(() =>
      pick({
        snapshot: emptyDetachedSnap,
        index: emptyDetachedIndex,
        camera: {
          mode: 'plan',
          centerU: (zeroLmChunk.bounds.minU + zeroLmChunk.bounds.maxU) * 0.5,
          centerV: (zeroLmChunk.bounds.minV + zeroLmChunk.bounds.maxV) * 0.5,
          zoom: 32,
          widthCss: 200,
          heightCss: 200,
        },
        world: compileWorldPack(Prisms),
        xCss: 100,
        yCss: 100,
      }),
    ).toThrow(RangeError);

    const rabSnap = packScene(sampleScene());
    const rabCtrl = createInteractionController({ snapshot: rabSnap });
    const rabIndex = buildSpatialIndex(rabSnap);
    const rabTargetChunk = rabSnap.chunks[0]!;
    const rabWorld = compileWorldPack(Prisms);
    const FlexibleBuffer = ArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => ArrayBuffer;
    const rabOrigin = new Float64Array(new FlexibleBuffer(24, { maxByteLength: 64 }));
    rabOrigin.set(rabTargetChunk.origin);
    const sabOrigin = new Float64Array(new SharedArrayBuffer(24));
    sabOrigin.set(rabTargetChunk.origin);
    for (const badOrigin of [rabOrigin, sabOrigin as unknown as Float64Array<ArrayBuffer>]) {
      const badSnap: SceneSnapshot = {
        ...rabSnap,
        chunks: [{ ...rabTargetChunk, origin: badOrigin }, ...rabSnap.chunks.slice(1)],
      };
      expect(() => buildSpatialIndex(badSnap)).toThrow(RangeError);
      expect(() => openSnapshot(badSnap)).toThrow(RangeError);
      expect(() => getTransferList(badSnap)).toThrow(RangeError);
      expect(() => createInteractionController({ snapshot: badSnap })).toThrow(RangeError);
      expect(() => rabCtrl.setScene(badSnap)).toThrow(RangeError);
      expect(() =>
        pick({
          snapshot: badSnap,
          index: rabIndex,
          camera: {
            mode: 'plan',
            centerU: (rabTargetChunk.bounds.minU + rabTargetChunk.bounds.maxU) * 0.5,
            centerV: (rabTargetChunk.bounds.minV + rabTargetChunk.bounds.maxV) * 0.5,
            zoom: 32,
            widthCss: 200,
            heightCss: 200,
          },
          world: rabWorld,
          xCss: 100,
          yCss: 100,
        }),
      ).toThrow(RangeError);
    }

    // Single-read capture between validateSceneSnapshot and buildSpatialIndex prevents TOCTOU
    // getters on geometryRevision, entity.containerId, columns, chunk bounds, and fragments from poisoning the index.
    const colGetterSnap = packScene(sampleScene());
    const targetColChunk = colGetterSnap.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
    const singleReadCounts = {
      rev: 0,
      containerId: 0,
      entityIndex: 0,
      baseZ: 0,
      minZ: 0,
      spanU: 0,
    };
    const trickyColSnap: SceneSnapshot = {
      ...colGetterSnap,
      get geometryRevision() {
        return singleReadCounts.rev++ === 0 ? colGetterSnap.geometryRevision : -1;
      },
      nodes: colGetterSnap.nodes.map((n, i) =>
        i !== 0
          ? n
          : {
              ...n,
              get containerId() {
                return singleReadCounts.containerId++ === 0 ? n.containerId : 'missing';
              },
            },
      ),
      fragments: colGetterSnap.fragments.map((f, i) =>
        i !== 0
          ? f
          : {
              ...f,
              get spanU() {
                return singleReadCounts.spanU++ === 0 ? f.spanU : -5;
              },
            },
      ),
      chunks: colGetterSnap.chunks.map((c) =>
        c !== targetColChunk
          ? c
          : {
              ...c,
              bounds: {
                ...c.bounds,
                get minZ() {
                  return singleReadCounts.minZ++ === 0 ? c.bounds.minZ : -1;
                },
              },
              nodes: {
                ...c.nodes,
                get entityIndex() {
                  return singleReadCounts.entityIndex++ === 0
                    ? targetColChunk.nodes.entityIndex
                    : ({} as Uint32Array<ArrayBuffer>);
                },
                get baseZ() {
                  return singleReadCounts.baseZ++ === 0
                    ? targetColChunk.nodes.baseZ
                    : new Float32Array([-1]);
                },
              },
            },
      ),
    };
    const builtFromGetters = buildSpatialIndex(trickyColSnap);
    expect(builtFromGetters.entityCount).toBe(2);
    expect(singleReadCounts).toEqual({
      rev: 1,
      containerId: 1,
      entityIndex: 1,
      baseZ: 1,
      minZ: 1,
      spanU: 1,
    });
    // Full byte equality proves no poisoned boxes or negative geometryRevision entered the buffer.
    const transferredGetters = structuredClone(builtFromGetters, {
      transfer: getTransferList(builtFromGetters),
    });
    expect(new Uint8Array(transferredGetters.buffer)).toEqual(
      new Uint8Array(buildSpatialIndex(colGetterSnap).buffer),
    );

    // Double-read getter on SpatialIndex.buffer, prototype-derived SpatialIndex, and SceneSnapshot chunks/origin.
    const validIndex = buildSpatialIndex(packScene(sampleScene()));
    expect(getTransferList(Object.create(validIndex) as SpatialIndex)).toEqual([validIndex.buffer]);
    let reads = 0;
    const trickyIndex = {
      schemaVersion: 1 as const,
      geometryRevision: validIndex.geometryRevision,
      chunkCount: validIndex.chunkCount,
      fragmentCount: validIndex.fragmentCount,
      entityCount: validIndex.entityCount,
      get buffer() {
        return reads++ === 0 ? validIndex.buffer : ('bogus' as unknown as ArrayBuffer);
      },
    };
    expect(getTransferList(trickyIndex)).toEqual([validIndex.buffer]);

    const onceSnap = packScene(sampleScene());
    let chunkPropReads = 0;
    let originReads = 0;
    const singleReadSnap: SceneSnapshot = {
      ...onceSnap,
      get chunks() {
        if (++chunkPropReads > 1) {
          throw new Error('chunks read twice');
        }
        return [
          {
            ...onceSnap.chunks[0]!,
            get origin() {
              if (++originReads > 1) {
                throw new Error('origin read twice');
              }
              return onceSnap.chunks[0]!.origin;
            },
          },
          ...onceSnap.chunks.slice(1),
        ];
      },
    };
    expect(getTransferList(singleReadSnap)).toEqual(getTransferList(onceSnap));
    expect(chunkPropReads).toBe(1);
    expect(originReads).toBe(1);

    // queryFrustumChunks reads camera properties and options.marginCss/out once.
    let marginReads = 0;
    let outReads = 0;
    const camReads = { mode: 0, centerU: 0, centerV: 0, zoom: 0, widthCss: 0, heightCss: 0 };
    const onceCamera: CameraView = {
      get mode(): 'plan' {
        camReads.mode++;
        return 'plan';
      },
      get centerU() {
        camReads.centerU++;
        return 0;
      },
      get centerV() {
        camReads.centerV++;
        return 0;
      },
      get zoom() {
        camReads.zoom++;
        return 32;
      },
      get widthCss() {
        camReads.widthCss++;
        return 400;
      },
      get heightCss() {
        camReads.heightCss++;
        return 300;
      },
    };
    const outArr: number[] = [];
    queryFrustumChunks(validIndex, onceCamera, {
      get marginCss() {
        marginReads++;
        return 8;
      },
      get out() {
        outReads++;
        return outArr;
      },
    });
    expect(marginReads).toBe(1);
    expect(outReads).toBe(1);
    expect(camReads).toEqual({
      mode: 1,
      centerU: 1,
      centerV: 1,
      zoom: 1,
      widthCss: 1,
      heightCss: 1,
    });

    // queryFrustumChunks rejects reentrant index detachment triggered by camera/options getters or Proxy out.
    const camDetachIdx = buildSpatialIndex(packScene(sampleScene()));
    expect(camDetachIdx.chunkCount).toBeGreaterThanOrEqual(2);
    const preservedOut = [99];
    expect(() =>
      queryFrustumChunks(
        camDetachIdx,
        {
          get mode(): 'plan' {
            structuredClone(camDetachIdx, { transfer: getTransferList(camDetachIdx) });
            return 'plan';
          },
          centerU: 0,
          centerV: 0,
          zoom: 32,
          widthCss: 0,
          heightCss: 0,
        },
        { out: preservedOut },
      ),
    ).toThrow(new RangeError('Detached spatial index'));
    expect(preservedOut).toEqual([99]);

    const optDetachIdx = buildSpatialIndex(packScene(sampleScene()));
    const optPreservedOut = [99];
    expect(() =>
      queryFrustumChunks(
        optDetachIdx,
        { mode: 'plan', centerU: 0, centerV: 0, zoom: 32, widthCss: 0, heightCss: 0 },
        {
          get marginCss() {
            structuredClone(optDetachIdx, { transfer: getTransferList(optDetachIdx) });
            return 0;
          },
          out: optPreservedOut,
        },
      ),
    ).toThrow(new RangeError('Detached spatial index'));
    expect(optPreservedOut).toEqual([99]);

    // Metadata getters on SpatialIndex that detach buffer fail with RangeError on both cached and uncached paths.
    const cachedMetaIdx = buildSpatialIndex(packScene(sampleScene()));
    const evilCachedMeta: SpatialIndex = {
      schemaVersion: 1,
      geometryRevision: cachedMetaIdx.geometryRevision,
      chunkCount: cachedMetaIdx.chunkCount,
      fragmentCount: cachedMetaIdx.fragmentCount,
      get entityCount() {
        structuredClone(cachedMetaIdx.buffer, { transfer: [cachedMetaIdx.buffer] });
        return cachedMetaIdx.entityCount;
      },
      buffer: cachedMetaIdx.buffer,
    };
    expect(() => getTransferList(evilCachedMeta)).toThrow(RangeError);
    expect(cachedMetaIdx.buffer.byteLength).toBe(0);

    const uncachedSrc = buildSpatialIndex(packScene(sampleScene()));
    const uncachedBuf = uncachedSrc.buffer.slice(0);
    const evilUncachedMeta: SpatialIndex = {
      schemaVersion: 1,
      geometryRevision: uncachedSrc.geometryRevision,
      chunkCount: uncachedSrc.chunkCount,
      fragmentCount: uncachedSrc.fragmentCount,
      get entityCount() {
        structuredClone(uncachedBuf, { transfer: [uncachedBuf] });
        return uncachedSrc.entityCount;
      },
      buffer: uncachedBuf,
    };
    expect(() => decodeSpatialIndex(evilUncachedMeta)).toThrow(RangeError);
    expect(uncachedBuf.byteLength).toBe(0);

    // Cross-table, 0-object ground-only, and cross-chunk TOCTOU detach in validateSceneSnapshot.
    for (const entry of [
      (s: SceneSnapshot) => buildSpatialIndex(s),
      (s: SceneSnapshot) => createInteractionController({ snapshot: s }),
    ]) {
      const crossTableSnap = packScene(sampleScene());
      const nodeChunk = crossTableSnap.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
      const evilCrossTable: SceneSnapshot = {
        ...crossTableSnap,
        chunks: crossTableSnap.chunks.map((c) =>
          c !== nodeChunk
            ? c
            : {
                ...c,
                landmarks: {
                  ...c.landmarks,
                  get spanV() {
                    const buf = c.nodes.entityIndex.buffer;
                    if (buf.byteLength > 0) {
                      structuredClone(buf, { transfer: [buf] });
                    }
                    return c.landmarks.spanV;
                  },
                },
              },
        ),
      };
      expect(() => entry(evilCrossTable)).toThrow(
        new RangeError('Invalid or detached snapshot chunk'),
      );
      expect(nodeChunk.nodes.entityIndex.buffer.byteLength).toBe(0);

      const groundOnlySnap = packScene({
        origin: { u: 0, v: 0 },
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            fragmentId: 'floor-root',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            u: 0,
            v: 0,
            spanU: 8,
            spanV: 8,
          },
        ],
        nodes: [],
        landmarks: [],
        placements: [],
        corridors: [],
        routes: [],
        edges: [],
      });
      const groundChunk = groundOnlySnap.chunks[0]!;
      const evilGroundOnly: SceneSnapshot = {
        ...groundOnlySnap,
        chunks: [
          {
            ...groundChunk,
            bounds: {
              ...groundChunk.bounds,
              get minU() {
                const buf = groundChunk.origin.buffer;
                if (buf.byteLength > 0) {
                  structuredClone(buf, { transfer: [buf] });
                }
                return groundChunk.bounds.minU;
              },
            },
          },
        ],
      };
      expect(() => entry(evilGroundOnly)).toThrow(
        new RangeError('Invalid or detached snapshot chunk'),
      );
      expect(groundChunk.origin.buffer.byteLength).toBe(0);

      const crossChunkSnap = packScene(sampleScene());
      expect(crossChunkSnap.chunks.length).toBeGreaterThanOrEqual(2);
      // Isolate the first origin so detaching it leaves the second chunk valid until the barrier.
      const first = crossChunkSnap.chunks[0]!;
      const firstChunk = { ...first, origin: first.origin.slice() };
      const secondChunk = crossChunkSnap.chunks[1]!;
      const evilCrossChunk: SceneSnapshot = {
        ...crossChunkSnap,
        chunks: [
          firstChunk,
          {
            ...secondChunk,
            get origin() {
              const buf = firstChunk.origin.buffer;
              if (buf.byteLength > 0) {
                structuredClone(buf, { transfer: [buf] });
              }
              return secondChunk.origin;
            },
          },
          ...crossChunkSnap.chunks.slice(2),
        ],
      };
      expect(() => entry(evilCrossChunk)).toThrow(
        new RangeError('Invalid or detached snapshot chunk'),
      );
      expect(firstChunk.origin.buffer.byteLength).toBe(0);

      // In-place TypedArray and origin mutation by a later chunk getter is caught after Pass 1.
      const mutateColsSnap = packScene(sampleScene());
      const mutatedNodeChunk = mutateColsSnap.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
      const otherChunk = mutateColsSnap.chunks.find((c) => c !== mutatedNodeChunk)!;
      const evilMutateCols: SceneSnapshot = {
        ...mutateColsSnap,
        chunks: [
          mutatedNodeChunk,
          {
            ...otherChunk,
            get origin() {
              mutatedNodeChunk.nodes.heightEnvelope[0] = -10;
              return otherChunk.origin;
            },
          },
          ...mutateColsSnap.chunks.filter((c) => c !== mutatedNodeChunk && c !== otherChunk),
        ],
      };
      expect(() => entry(evilMutateCols)).toThrow(new RangeError('Invalid snapshot object bounds'));

      const mutateOriginSnap = packScene(sampleScene());
      const origChunk0 = mutateOriginSnap.chunks[0]!;
      const origChunk1 = mutateOriginSnap.chunks[1]!;
      const evilMutateOrigin: SceneSnapshot = {
        ...mutateOriginSnap,
        chunks: [
          origChunk0,
          {
            ...origChunk1,
            get origin() {
              origChunk0.origin[0] = Number.NaN;
              return origChunk1.origin;
            },
          },
          ...mutateOriginSnap.chunks.slice(2),
        ],
      };
      expect(() => entry(evilMutateOrigin)).toThrow(
        new RangeError('Invalid or detached snapshot chunk origin'),
      );
    }

    // TOCTOU detach of earlier collected buffers in getTransferList(snapshot) and openSnapshot(snapshot).
    const transferToctouSnap = packScene(sampleScene());
    const transferChunk0 = transferToctouSnap.chunks[0]!;
    const evilTransferSnap: SceneSnapshot = {
      ...transferToctouSnap,
      chunks: [
        {
          ...transferChunk0,
          get edges() {
            const buf = transferChunk0.origin.buffer;
            if (buf.byteLength > 0) {
              structuredClone(buf, { transfer: [buf] });
            }
            return transferChunk0.edges;
          },
        },
        ...transferToctouSnap.chunks.slice(1),
      ],
    };
    expect(() => getTransferList(evilTransferSnap)).toThrow(RangeError);
    expect(transferChunk0.origin.buffer.byteLength).toBe(0);

    const openToctouSnap = packScene(sampleScene());
    const openChunk0 = openToctouSnap.chunks[0]!;
    const evilOpenSnap: SceneSnapshot = {
      ...openToctouSnap,
      chunks: [
        {
          ...openChunk0,
          get landmarks() {
            const buf = openChunk0.origin.buffer;
            if (buf.byteLength > 0) {
              structuredClone(buf, { transfer: [buf] });
            }
            return openChunk0.landmarks;
          },
        },
        ...openToctouSnap.chunks.slice(1),
      ],
    };
    expect(() => openSnapshot(evilOpenSnap)).toThrow(RangeError);
    expect(openChunk0.origin.buffer.byteLength).toBe(0);

    const openRowSnap = packScene({
      origin: { u: 0, v: 0 },
      containers: [{ id: 'root', parentId: null }],
      fragments: [
        {
          fragmentId: 'floor-root',
          logicalContainerId: 'root',
          spatialHostId: 'root',
          role: 'primary',
          u: 0,
          v: 0,
          spanU: 16,
          spanV: 16,
        },
      ],
      nodes: [
        { id: 'n0', containerId: 'root', footprint: [1, 1], attributes: {} },
        { id: 'n1', containerId: 'root', footprint: [1, 1], attributes: {} },
      ],
      landmarks: [],
      placements: [
        { entityId: 'n0', fragmentId: 'floor-root', u: 1, v: 1, baseZ: 0, heightEnvelope: 1 },
        { entityId: 'n1', fragmentId: 'floor-root', u: 3, v: 1, baseZ: 0, heightEnvelope: 1 },
      ],
      corridors: [],
      routes: [],
      edges: [],
    });
    const openRowChunk = openRowSnap.chunks[0]!;
    const evilOpenRowSnap: SceneSnapshot = {
      ...openRowSnap,
      nodes: openRowSnap.nodes.map((n, i) =>
        i !== 0
          ? n
          : {
              ...n,
              get id() {
                const buf = openRowChunk.nodes.entityIndex.buffer;
                if (buf.byteLength > 0) {
                  structuredClone(buf, { transfer: [buf] });
                }
                return n.id;
              },
            },
      ),
    };
    expect(() => openSnapshot(evilOpenRowSnap)).toThrow(RangeError);
    expect(openRowChunk.nodes.entityIndex.buffer.byteLength).toBe(0);

    const outResetDetachIdx = buildSpatialIndex(packScene(sampleScene()));
    const resetProxyOut = new Proxy<number[]>([], {
      set(target, prop, value, receiver) {
        if (prop === 'length' && outResetDetachIdx.buffer.byteLength > 0) {
          structuredClone(outResetDetachIdx, { transfer: getTransferList(outResetDetachIdx) });
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
    expect(() =>
      queryFrustumChunks(
        outResetDetachIdx,
        { mode: 'plan', centerU: 0, centerV: 0, zoom: 32, widthCss: 400, heightCss: 300 },
        { out: resetProxyOut },
      ),
    ).toThrow(new RangeError('Detached spatial index'));

    const outPushDetachIdx = buildSpatialIndex(packScene(sampleScene()));
    const pushProxyOut = new Proxy<number[]>([], {
      set(target, prop, value, receiver) {
        const ok = Reflect.set(target, prop, value, receiver);
        if (prop === '0' && outPushDetachIdx.buffer.byteLength > 0) {
          structuredClone(outPushDetachIdx, { transfer: getTransferList(outPushDetachIdx) });
        }
        return ok;
      },
    });
    expect(() =>
      queryFrustumChunks(
        outPushDetachIdx,
        { mode: 'plan', centerU: 0, centerV: 0, zoom: 32, widthCss: 400, heightCss: 300 },
        { out: pushProxyOut },
      ),
    ).toThrow(new RangeError('Detached spatial index'));

    // intersectsBounds and fitBounds read each Bounds property once.
    const testCam = createViewportCamera({
      mode: 'isometric',
      centerU: 0,
      centerV: 0,
      zoom: 64,
      widthCss: 400,
      heightCss: 300,
    });
    for (const invoke of [
      (b: SceneSnapshot['chunks'][number]['bounds']) => testCam.intersectsBounds(b),
      (b: SceneSnapshot['chunks'][number]['bounds']) => testCam.fitBounds(b, { durationMs: 0 }),
    ]) {
      const readsB = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
      const onceBounds = {
        get minU() {
          readsB.minU++;
          return 0;
        },
        get minV() {
          readsB.minV++;
          return 0;
        },
        get minZ() {
          readsB.minZ++;
          return 0;
        },
        get maxU() {
          readsB.maxU++;
          return 2;
        },
        get maxV() {
          readsB.maxV++;
          return 2;
        },
        get maxHeightZ() {
          readsB.maxHeightZ++;
          return 1;
        },
      };
      invoke(onceBounds);
      expect(readsB).toEqual({ minU: 1, minV: 1, minZ: 1, maxU: 1, maxV: 1, maxHeightZ: 1 });
    }

    // openSnapshot rejects sparse chunks, forged origin/buffers with RangeError,
    // partially detached object columns, and post-open partial detach in patchAttribute.
    const bogusOriginSnap = packScene(sampleScene());
    expect(() =>
      openSnapshot({
        ...bogusOriginSnap,
        chunks: [
          {
            ...bogusOriginSnap.chunks[0]!,
            origin: {
              byteLength: 24,
              buffer: new ArrayBuffer(24),
            } as unknown as Float64Array<ArrayBuffer>,
          },
        ],
      }),
    ).toThrow(RangeError);
    expect(() =>
      openSnapshot({
        ...bogusOriginSnap,
        chunks: [
          {
            ...bogusOriginSnap.chunks[0]!,
            origin: { byteLength: 24, buffer: {} } as unknown as Float64Array<ArrayBuffer>,
          },
        ],
      }),
    ).toThrow(RangeError);
    expect(() =>
      openSnapshot({
        ...bogusOriginSnap,
        chunks: [
          {
            ...bogusOriginSnap.chunks[0]!,
            nodes: {
              ...bogusOriginSnap.chunks[0]!.nodes,
              entityIndex: { length: 0, buffer: {} } as unknown as Uint32Array<ArrayBuffer>,
            },
          },
        ],
      }),
    ).toThrow(RangeError);

    const partial = packScene(sampleScene());
    const nodeChunk = partial.chunks.find((c) => c.nodes.entityIndex.length > 0)!;
    const handleBeforeDetach = openSnapshot(partial);
    const detachedNodeBuf = nodeChunk.nodes.entityIndex.buffer;
    structuredClone(detachedNodeBuf, { transfer: [detachedNodeBuf] });
    expect(() => handleBeforeDetach.patchAttribute('a', 'metric', 42)).toThrow(
      'Cannot patch a transferred snapshot',
    );
    expect(() => openSnapshot(partial)).toThrow(/transferred|detached/i);
    expect(() => openSnapshot({ ...packScene(sampleScene()), chunks: Array(1) })).toThrow(
      RangeError,
    );
  });
});
