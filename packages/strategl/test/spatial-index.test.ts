import { describe, expect, it } from 'vitest';
import {
  compileWorldPack,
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
  packScene,
  type PlacedScene,
  type SceneSnapshot,
  type SpatialIndex,
} from '../src/layout.js';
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
  it('transfers exactly one buffer via unified getTransferList and is byte-deterministic', () => {
    const snapshot = packScene(
      buildFlatScene({ nodeCount: 10_000, seed: 42, origin: { u: 1e6, v: -1e6 } }),
      { geometryRevision: Number.MAX_SAFE_INTEGER },
    );
    const index = buildSpatialIndex(snapshot);
    const repeated = buildSpatialIndex(snapshot);
    const bytes = new Uint8Array(index.buffer).slice();
    expect(new Uint8Array(repeated.buffer)).toEqual(bytes);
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
    expect(new Uint8Array(received.buffer)).toEqual(bytes);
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

  it('orders extreme finite Hilbert centers without NaNs in index bounds', () => {
    const source = oneChunk(0);
    const template = source.chunks[0]!;
    const chunks = Array.from({ length: 33 }, (_, i) => {
      const u = (i - 16) * 1e307;
      const v = (16 - i) * 1e307;
      return {
        ...template,
        origin: new Float64Array([u, v, 0]),
        bounds: { minU: u, minV: v, minZ: 0, maxU: u, maxV: v, maxHeightZ: 0 },
      };
    });
    const index = buildSpatialIndex({ ...source, chunks });
    const transferred = structuredClone(index, { transfer: getTransferList(index) });
    const tree = decodeSpatialIndex(transferred);
    expect(tree.chunkTreeBoxes.every(Number.isFinite)).toBe(true);
    expect(queryFrustumChunks(transferred, plan)).toEqual([16]);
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
    const base = packScene(emptyScene());
    const containers = [
      { id: 'c', parentId: 'b' },
      { id: 'b', parentId: 'a' },
      { id: 'a', parentId: null },
    ];
    const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 2, maxV: 2, maxHeightZ: 0 };
    const fragments = ['c', 'a', 'b'].map((id, i) => ({
      fragmentId: id,
      role: 'primary' as const,
      logicalContainerId: id,
      spatialHostId: ['a', 'a', 'c'][i]!,
      u: 0,
      v: 0,
      spanU: 2,
      spanV: 2,
      bounds,
    }));
    expect([
      ...decodeSpatialIndex(buildSpatialIndex({ ...base, containers, fragments })).fragmentDepths,
    ]).toEqual([1, 0, 2]);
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
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, maxHeightZ: 0 },
        })),
      },
      {
        ...source,
        chunks: source.chunks.map((chunk) => ({
          ...chunk,
          bounds: { ...chunk.bounds, maxU: chunk.bounds.minU },
        })),
      },
    ];
    for (const snapshot of invalid) {
      expect(() => buildSpatialIndex(snapshot as SceneSnapshot)).toThrow(RangeError);
    }

    const collapsed = structuredClone(source);
    const firstChunk = collapsed.chunks.find((chunk) => chunk.nodes.u.length > 0)!;
    firstChunk.nodes.u[0] = 1e20;
    firstChunk.bounds.maxU = 1e21;
    expect(() => buildSpatialIndex(collapsed)).toThrow(RangeError);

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

    const eagerInvalid: SpatialIndex[] = [
      { ...source, chunkCount: 2 },
      { ...source, geometryRevision: 1.5 },
      { ...source, buffer: source.buffer.slice(8) },
      { ...source, buffer: forgedTag as unknown as ArrayBuffer },
      { ...source, buffer: proxied },
      { ...source, buffer: resizable },
    ];
    for (const [byte, value] of [
      [0, 0],
      [52, 2 ** 21],
      [60, 1],
      [tree.chunkEntityLevelOffsets.byteOffset + 4, 3],
    ] as const) {
      const buffer = source.buffer.slice();
      new Uint32Array(buffer, byte, 1)[0] = value;
      eagerInvalid.push({ ...source, buffer });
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
        // Shrink parent box maxU below child maxU.
        new Float32Array(buf, tree.entityTreeBoxes.byteOffset + 17 * 24, 6)[3] = 0;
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

    // Fragment tree corruptions fail when pick() enters the ground fallback.
    const badDepth = source.buffer.slice();
    new Uint32Array(badDepth, tree.fragmentDepths.byteOffset, 1)[0] = 1;
    expect(() =>
      pick({
        snapshot,
        index: { ...source, buffer: badDepth },
        camera: { ...camera, centerU: 1.5, centerV: 1.5 },
        world,
        xCss: 50,
        yCss: 50,
      }),
    ).toThrow(RangeError);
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
    }
  });
});
