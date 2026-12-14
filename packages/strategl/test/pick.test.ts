import { expect, it, vi } from 'vitest';
import { pick, type PickQuery } from '../src/interaction/pick.js';
import { buildFlatScene } from '../src/layout/flat-scene.js';
import { getTransferList, openSnapshot } from '../src/layout/handle.js';
import type { Attributes, Footprint, PlacedScene, Point } from '../src/layout/model.js';
import { packScene } from '../src/layout/pack.js';
import { f64AddUp } from '../src/layout/round-bounds.js';
import type { Bounds, SceneSnapshot } from '../src/layout/snapshot.js';
import { buildSpatialIndex, decodeSpatialIndex } from '../src/layout/spatial-index.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { ISO_HEIGHT, type ViewMode } from '../src/viewport/geometry.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import type { AssemblyBox, AssemblyVariant, CompiledWorldPack } from '../src/world/types.js';

interface Item {
  id: string;
  u: number;
  v: number;
  baseZ?: number;
  height?: number;
  footprint?: Footprint;
  landmarkKind?: string;
  containerId?: string;
  attributes?: Attributes;
}

const ZERO = { u: 0, v: 0 };
const LARGE = { u: 1e6, v: -1e6 };
const BASE_BOX: AssemblyBox = { min: [0, 0, 0], max: [1, 1, 1], material: 'structure' };

function testWorld(landmarkBoxes: readonly AssemblyBox[] = [BASE_BOX]): CompiledWorldPack {
  const box: AssemblyVariant = {
    id: 'box',
    sizes: [{ footprint: [1, 1], heightEnvelope: 1 }],
    coarseMaterial: 'structure',
    planMaterial: 'structure',
    channels: [{ channel: 'height', attribute: 'height' }],
    stages: [{ id: 'body', threshold: 0, boxes: [BASE_BOX] }],
  };
  return compileWorldPack({
    ...Prisms,
    id: 'test-geometry',
    assemblies: [
      {
        id: 'test',
        variants: [
          box,
          { ...box, id: 'landmark', stages: [{ id: 'body', threshold: 0, boxes: landmarkBoxes }] },
        ],
      },
    ],
    node: { assembly: 'test', variant: 'box' },
    landmarkFallback: { assembly: 'test', variant: 'landmark' },
  });
}

function placed(items: readonly Item[], origin: Point = ZERO): PlacedScene {
  const entity = ({ id, containerId = 'root', footprint = [1, 1], attributes = {} }: Item) => ({
    id,
    containerId,
    footprint,
    attributes,
  });
  return {
    origin,
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'floor-root',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        ...origin,
        spanU: 32,
        spanV: 32,
      },
    ],
    nodes: items.filter((item) => item.landmarkKind === undefined).map(entity),
    landmarks: items
      .filter((item) => item.landmarkKind !== undefined)
      .map((item) => ({ ...entity(item), kind: item.landmarkKind! })),
    placements: items.map((item) => ({
      entityId: item.id,
      fragmentId: `floor-${item.containerId ?? 'root'}`,
      u: origin.u + item.u,
      v: origin.v + item.v,
      baseZ: item.baseZ ?? 0,
      heightEnvelope: item.height ?? 1,
    })),
    corridors: [],
    routes: [],
    edges: [],
  };
}

function fixture(scene: PlacedScene, mode: ViewMode = 'isometric', world = testWorld()) {
  const snapshot = packScene(scene, { geometryRevision: 7 });
  const index = buildSpatialIndex(snapshot);
  const camera = createViewportCamera({
    mode,
    centerU: scene.origin.u,
    centerV: scene.origin.v,
    widthCss: 1024,
    heightCss: 768,
    zoom: mode === 'isometric' ? 64 : 32,
  });
  return { snapshot, index, camera, world };
}

function projected(camera: ViewportCamera, u: number, v: number, z: number) {
  const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
  return { xCss: x, yCss: y };
}

it('picks the nearest visible roof or side of a 3×2 landmark crossing an owner chunk boundary', () => {
  const f = fixture(
    placed(
      [
        { id: 'behind', u: 9.5, v: 9.5, footprint: [3, 1] },
        { id: 'front', u: 15.5, v: 15.5, height: 6, footprint: [3, 2], landmarkKind: 'marker' },
        { id: 'across', u: 16.5, v: 16.5, height: 2 },
      ],
      LARGE,
    ),
  );
  const owner = f.snapshot.chunks.findIndex((chunk) => chunk.landmarks.u.length > 0);
  expect(f.snapshot.chunks[owner]?.cellU).toBe(0);
  for (const [u, v, z, face] of [
    [17, 16.5, 6, 'top'],
    [18.5, 16.25, 4, 'uMax'],
    [16.5, 17.5, 4, 'vMax'],
  ] as const) {
    const screen = projected(f.camera, LARGE.u + u, LARGE.v + v, z);
    const hit = pick({ ...f, ...screen });
    expect(hit).toMatchObject({
      kind: 'landmark',
      landmarkKind: 'marker',
      id: 'front',
      geometryRevision: 7,
      face,
      containerId: 'root',
      fragmentId: 'floor-root',
      fragmentIndex: 0,
      address: { chunk: owner, row: 0, kind: 'landmarks' },
    });
    expect(Object.isFrozen(hit.worldPoint)).toBe(true);
    expect(hit.worldPoint.u).toBeCloseTo(LARGE.u + u, 8);
    expect(hit.worldPoint.v).toBeCloseTo(LARGE.v + v, 8);
    expect(hit.worldPoint.z).toBeCloseTo(z, 8);
    const roundTrip = projected(f.camera, hit.worldPoint.u, hit.worldPoint.v, hit.worldPoint.z);
    expect(roundTrip.xCss).toBeCloseTo(screen.xCss, 8);
    expect(roundTrip.yCss).toBeCloseTo(screen.yCss, 8);
  }
  expect(
    pick({ ...f, ...projected(f.camera, LARGE.u + 17, LARGE.v + 16.5, 6), detail: 'coarse' }),
  ).toMatchObject({ kind: 'landmark', id: 'front' });
});

it('reaches the visible top of a tall rear 1×1 object above a short foreground object', () => {
  const f = fixture(
    placed([
      { id: 'short', u: 6, v: 6, footprint: [3, 1] },
      { id: 'tower', u: 5, v: 5, height: 7 },
    ]),
  );
  const high = pick({ ...f, ...projected(f.camera, 5.5, 5.5, 7) });
  const low = pick({ ...f, ...projected(f.camera, 6.5, 6.5, 1) });
  expect(high).toMatchObject({ kind: 'node', id: 'tower', face: 'top' });
  expect(low).toMatchObject({ kind: 'node', id: 'short', face: 'top' });
});

it.each([
  {
    label: 'between separate towers',
    boxes: [
      { min: [0, 0.75, 0], max: [0.25, 1, 1], material: 'structure' },
      { min: [0.75, 0, 0], max: [1, 0.25, 1], material: 'structure' },
    ],
  },
  {
    label: 'under an elevated canopy',
    boxes: [
      { min: [0, 0.75, 0], max: [0.25, 1, 0.75], material: 'structure' },
      { min: [0, 0, 0.75], max: [1, 1, 1], material: 'structure' },
    ],
  },
] as const)('picks through the full silhouette $label and hits the coarse shell', ({ boxes }) => {
  const f = fixture(
    placed(
      [
        { id: 'solid', u: 2, v: 2, height: 0.25 },
        { id: 'open', u: 2, v: 2, landmarkKind: 'kit' },
      ],
      LARGE,
    ),
    'isometric',
    testWorld(boxes),
  );
  const query = { ...f, ...projected(f.camera, LARGE.u + 2.5, LARGE.v + 2.5, 0.25) };
  expect(pick(query)).toMatchObject({ kind: 'node', id: 'solid' });
  expect(pick({ ...query, detail: 'coarse' })).toMatchObject({ kind: 'landmark', id: 'open' });
});

it('picks flat Assemblies at the stored base height and ignores base height in plan', () => {
  const f = fixture(
    placed(
      [
        { id: 'ground-flat', u: 1.25, v: 2.5, height: 0 },
        { id: 'raised-flat', u: 5.5, v: 6.5, baseZ: 4, height: 5, attributes: { height: 0 } },
      ],
      { u: 1e6 + 0.1, v: -1e6 + 0.1 },
    ),
  );
  const { u, v } = f.snapshot.origin;
  const ground = pick({ ...f, ...projected(f.camera, u + 1.5, v + 3, 0) });
  expect(ground).toMatchObject({
    kind: 'node',
    id: 'ground-flat',
    geometryRevision: 7,
    worldPoint: { z: 0 },
  });
  expect('face' in ground).toBe(false);
  const raised = pick({ ...f, ...projected(f.camera, u + 5.75, v + 7, 4) });
  expect(raised).toMatchObject({
    kind: 'node',
    id: 'raised-flat',
    geometryRevision: 7,
    worldPoint: { z: 4 },
  });
  expect('face' in raised).toBe(false);

  f.camera.setViewMode('plan');
  const resolve = vi.fn(f.world.resolve.bind(f.world));
  const plan = { ...f, world: { ...f.world, resolve } };
  const planHit = pick({ ...plan, ...projected(f.camera, u + 6.5, v + 7.5, 4) });
  expect(planHit).toMatchObject({
    kind: 'node',
    id: 'raised-flat',
    geometryRevision: 7,
    worldPoint: { z: 0 },
  });
  expect('face' in planHit).toBe(false);
  expect(pick({ ...plan, ...projected(f.camera, u + 6.5 + 2 ** -18, v + 7.5, 4) })).toMatchObject({
    kind: 'container',
    geometryRevision: 7,
  });
  expect(resolve).not.toHaveBeenCalled();
});

it('matches fast-path silhouette resolution identically with wrapped WorldPack.resolve', () => {
  // Multi-stage Prisms pack (exercises metric-based stage selection and 3-box stage.shell pre-test).
  const prismsWorld = compileWorldPack(Prisms);
  const prismsWrapped: CompiledWorldPack = {
    ...prismsWorld,
    resolve: (request) => prismsWorld.resolve(request),
  };
  const fp = fixture(
    placed(
      [
        { id: 'low', u: 2, v: 2, height: 3, attributes: { metric: 0 } },
        { id: 'mid', u: 6, v: 2, height: 3, attributes: { metric: 0.55 } },
        { id: 'high', u: 10, v: 2, height: 3, attributes: { metric: 1 } },
        { id: 'lm', u: 2, v: 6, height: 2, footprint: [3, 2], landmarkKind: 'tower' },
      ],
      LARGE,
    ),
    'isometric',
    prismsWorld,
  );
  for (const detail of ['full', 'coarse'] as const) {
    for (const [u, v, z] of [
      [2.5, 2.5, 0.9],
      [2.5, 2.5, 2.5], // misses stage-1 shell, must match wrapped
      [6.5, 2.5, 1.8],
      [10.5, 2.5, 2.9],
      [3.5, 7, 1.2],
    ] as const) {
      const screen = projected(fp.camera, LARGE.u + u, LARGE.v + v, z);
      expect(pick({ ...fp, ...screen, detail })).toEqual(
        pick({ ...fp, world: prismsWrapped, ...screen, detail }),
      );
    }
  }

  // Custom pack with mapped landmark kind and inset multi-box stage (shell min > 0, max < 1 on [3, 2])
  // plus height-0 flat shape and multi-box shellExit === scratch.bestZ tie where loser visits first.
  const insetBoxes: readonly AssemblyBox[] = [
    { min: [0.2, 0.15, 0.1], max: [0.55, 0.85, 0.8], material: 'structure' },
    { min: [0.65, 0.25, 0.2], max: [0.9, 0.75, 0.9], material: 'structure' },
  ];
  const mappedVariant: AssemblyVariant = {
    id: 'mapped',
    sizes: [{ footprint: [3, 2], heightEnvelope: 2 }],
    coarseMaterial: 'structure',
    planMaterial: 'structure',
    channels: [{ channel: 'height', attribute: 'height' }],
    stages: [{ id: 'split', threshold: 0, boxes: insetBoxes }],
  };
  const customWorld = compileWorldPack({
    ...Prisms,
    id: 'mapped-inset',
    assemblies: [
      {
        id: 'custom',
        variants: [
          mappedVariant,
          {
            ...mappedVariant,
            id: 'fallback',
            stages: [{ id: 'body', threshold: 0, boxes: [BASE_BOX] }],
          },
        ],
      },
    ],
    node: { assembly: 'custom', variant: 'mapped' },
    landmarkFallback: { assembly: 'custom', variant: 'fallback' },
    landmarks: { relay: { assembly: 'custom', variant: 'mapped' } },
  });
  const customWrapped: CompiledWorldPack = {
    ...customWorld,
    resolve: (request) => customWorld.resolve(request),
  };
  const fc = fixture(
    placed(
      [
        { id: 'winner', u: 2, v: 2, height: 2, footprint: [3, 2] },
        {
          id: 'loser',
          u: 2,
          v: 2,
          height: 4,
          footprint: [3, 2],
          attributes: { height: 0.5 }, // larger envelope pops first, identical shellExit === bestZ
        },
        { id: 'flat', u: 8, v: 8, baseZ: 2, height: 3, attributes: { height: 0 } },
        { id: 'relay-lm', u: 8, v: 2, height: 2, footprint: [3, 2], landmarkKind: 'relay' },
      ],
      LARGE,
    ),
    'isometric',
    customWorld,
  );
  for (const detail of ['full', 'coarse'] as const) {
    for (const [u, v, z, expected] of [
      // Rays inside the entity AABB [2..5, 2..4, 0..2] that isolate each inset shell bound miss:
      [2.4, 2.5, 1.8, { kind: 'container' }], // misses inset shell.min[0] (2.6)
      [3.0, 2.25, 1.8, { kind: 'container' }], // misses inset shell.min[1] (2.3)
      [4.9, 3.0, 0.1, { kind: 'container' }], // misses inset shell.max[0] (4.7)
      // Inside inset shell (hits coarse shell vMax), but passes cleanly through gap between the 2 boxes in full:
      [
        3.85,
        3.65,
        0.25,
        detail === 'coarse' ? { kind: 'node', id: 'winner', face: 'vMax' } : { kind: 'container' },
      ],
      [3.2, 3.0, 1.6, { kind: 'node', id: 'winner' }], // hits first box (tie between winner and loser)
      [4.3, 3.0, 1.8, { kind: 'node', id: 'winner' }], // hits second box (tie at shell top z = 1.8)
      [8.5, 8.5, 2, { kind: 'node', id: 'flat' }], // flat shape
      [9.2, 3.0, 1.6, { kind: 'landmark', id: 'relay-lm', landmarkKind: 'relay' }], // mapped landmark 'relay'
    ] as const) {
      const screen = projected(fc.camera, LARGE.u + u, LARGE.v + v, z);
      const fast = pick({ ...fc, ...screen, detail });
      const slow = pick({ ...fc, world: customWrapped, ...screen, detail });
      expect(fast).toEqual(slow);
      expect(fast).toMatchObject(expected);
    }
  }
});

it.each(['isometric', 'plan'] as const)(
  'preserves a closed edge when %s camera center rounds to chunk maxU',
  (mode) => {
    const origin = { u: 2 ** 50 - 0.375, v: 0 };
    const draft = placed([{ id: 'flat', u: 0, v: 1, height: 0 }], origin);
    const f = fixture(
      {
        ...draft,
        fragments: [{ ...draft.fragments[0]!, u: origin.u + 8, spanU: 8, v: 16, spanV: 4 }],
      },
      mode,
    );
    const own = f.snapshot.chunks.find((chunk) => chunk.nodes.u.length > 0)!;
    const localRoundedMax = own.bounds.maxU - own.origin[0]!;
    expect(localRoundedMax).toBeLessThan(1);
    const camera = {
      mode,
      centerU: own.bounds.maxU,
      centerV: 1.5,
      zoom: mode === 'isometric' ? 64 : 32,
      widthCss: 64,
      heightCss: 64,
    };
    const rel = 1 - localRoundedMax;
    const xCss = 32 + 32 * rel;
    const yCss = 32 + (mode === 'isometric' ? 16 * rel : 0);
    expect(pick({ ...f, camera, xCss, yCss })).toMatchObject({ kind: 'node', id: 'flat' });
  },
);

function cancellationSnapshot(id: string, originU: number, localU: number, height: number) {
  const scene = placed([{ id, u: 0, v: 0, height, footprint: [2 ** 32 - 2, 1] }], {
    u: originU,
    v: 0,
  });
  const base = packScene({
    ...scene,
    fragments: [{ ...scene.fragments[0]!, v: 16, spanU: 16, spanV: 16 }],
  });
  const owner = base.chunks[0]!;
  return {
    ...base,
    chunks: [
      { ...owner, nodes: { ...owner.nodes, u: new Float32Array([localU]) } },
      ...base.chunks.slice(1),
    ],
  };
}

it.each([
  { u: 0, spanU: 2 ** 24 + 1 },
  { u: 1 / 64, spanU: 2 ** 24 },
])(
  'retains the exact plan footprint where Float32 rounds a far bound down (%o)',
  ({ u, spanU }) => {
    const f = fixture(placed([{ id: 'wide', u, v: 0.5, footprint: [spanU, 1] }], LARGE), 'plan');
    const edge = u + spanU;
    expect(Math.fround(edge)).toBeLessThan(edge);
    const point = projected(f.camera, LARGE.u + edge, LARGE.v + 1, 0);
    expect(pick({ ...f, ...point })).toMatchObject({ kind: 'node', id: 'wide' });
    expect(pick({ ...f, xCss: point.xCss + 0.125, yCss: point.yCss })).toMatchObject({
      kind: 'background',
    });
  },
);

it.each([
  { mode: 'plan' as const, localU: Math.fround(0.5 + 3 * 2 ** -23), rayU: 2 ** -22 },
  { mode: 'isometric' as const, localU: Math.fround(0.5 + 3 * 2 ** -23), rayU: 2 ** -22 },
  { mode: 'plan' as const, localU: Math.fround(0.5 + 2 ** -23), rayU: 2 ** -23 },
])(
  'does not prune a chunk when (origin + u) + spanU cancels below origin + (u + spanU) (%o)',
  ({ mode, localU, rayU }) => {
    const ou = -(2 ** 32 + 1);
    const spanU = 2 ** 32 - 2;
    const height = mode === 'isometric' ? 1 : 0;
    const base = cancellationSnapshot('span', ou, localU, height);
    const chunk = base.chunks[0]!;
    const tightMaxU = ou + localU + spanU;
    const outwardMaxU = ou + (localU + spanU);
    const tightSnapshot: SceneSnapshot = {
      ...base,
      chunks: [
        {
          ...chunk,
          bounds: {
            minU: ou + localU,
            minV: 0,
            minZ: 0,
            maxU: tightMaxU,
            maxV: 1,
            maxHeightZ: height,
          },
        },
        ...base.chunks.slice(1),
      ],
    };
    expect(() => buildSpatialIndex(tightSnapshot)).toThrow(RangeError);

    const validMaxU = Math.max(outwardMaxU, -2.5 + 2 ** -21);
    const validSnapshot: SceneSnapshot = {
      ...tightSnapshot,
      chunks: [
        {
          ...tightSnapshot.chunks[0]!,
          bounds: { ...tightSnapshot.chunks[0]!.bounds, maxU: validMaxU },
        },
        ...base.chunks.slice(1),
      ],
    };
    const index = buildSpatialIndex(validSnapshot);
    const world = compileWorldPack(Prisms);
    const zoom = mode === 'isometric' ? 8192 : 4096;
    const camera = { mode, centerU: -2.5, centerV: 0.5, zoom, widthCss: 64, heightCss: 64 };
    const xCss = 32 + 4096 * rayU;
    const yCss = 32 + (mode === 'isometric' ? 2048 * rayU : 0);
    expect(pick({ snapshot: validSnapshot, index, camera, world, xCss, yCss })).toMatchObject({
      kind: 'node',
      id: 'span',
    });

    // packScene must also emit chunk.bounds satisfying ou + f64AddUp(u, spanU) when u + spanU loses bits.
    const packed = packScene(
      placed([{ id: 'span', u: 2 ** -24, v: 0, height, footprint: [2 ** 30, 1] }], {
        u: -(2 ** 28),
        v: 0,
      }),
    );
    expect(() => buildSpatialIndex(packed)).not.toThrow();
    expect(packed.chunks[0]!.bounds.maxU).toBeGreaterThanOrEqual(-(2 ** 28) + (2 ** 30 + 2 ** -22));
  },
);

it('maintains spatial index soundness and edge parity under origin-span cancellation', () => {
  const world = compileWorldPack(Prisms);

  // 1. maxU === 0 from pure packScene(): adding a distant bystander in the same chunk must not flip a miss to a hit.
  for (const mode of ['plan', 'isometric'] as const) {
    const height = mode === 'isometric' ? 1 : 0;
    const solo = packScene(
      placed([{ id: 'wide', u: 0, v: 0, height, footprint: [2 ** 31, 1] }], {
        u: -(2 ** 31),
        v: 0,
      }),
    );
    const withBystander = packScene(
      placed(
        [
          { id: 'wide', u: 0, v: 0, height, footprint: [2 ** 31, 1] },
          { id: 'bystander', u: 1, v: 10, height, footprint: [2 ** 31, 1] },
        ],
        { u: -(2 ** 31), v: 0 },
      ),
    );
    const camera = {
      mode,
      centerU: 2 ** -22,
      centerV: 0.5,
      zoom: mode === 'isometric' ? 64 : 32,
      widthCss: 64,
      heightCss: 64,
    };
    const soloHit = pick({
      snapshot: solo,
      index: buildSpatialIndex(solo),
      camera,
      world,
      xCss: 32,
      yCss: 32,
    });
    const bystanderHit = pick({
      snapshot: withBystander,
      index: buildSpatialIndex(withBystander),
      camera,
      world,
      xCss: 32,
      yCss: 32,
    });
    expect(soloHit.kind).toBe('background');
    expect(bystanderHit.kind).toBe('background');
  }

  // 2. minU cancellation on a 1x1 node from pure packScene() with a bystander in the same chunk.
  const minBase = placed([{ id: 'tiny', u: 0, v: 0, height: 0 }], { u: -16, v: 0 });
  const minWithBystander = placed(
    [
      { id: 'tiny', u: 0, v: 0, height: 0 },
      { id: 'bystander', u: 6, v: 10, height: 0 },
    ],
    { u: -16, v: 0 },
  );
  const minCamera = {
    mode: 'plan' as const,
    centerU: -(2 ** -50),
    centerV: 0.5,
    zoom: 32,
    widthCss: 64,
    heightCss: 64,
  };
  const minSoloSnap = packScene({
    ...minBase,
    fragments: [{ ...minBase.fragments[0]!, u: 0, spanU: 16, v: 0, spanV: 16 }],
    placements: minBase.placements.map((p) =>
      p.entityId === 'tiny' ? { ...p, u: -(2 ** -55) } : p,
    ),
  });
  const minBystanderSnap = packScene({
    ...minWithBystander,
    fragments: [{ ...minWithBystander.fragments[0]!, u: 0, spanU: 16, v: 0, spanV: 16 }],
    placements: minWithBystander.placements.map((p) =>
      p.entityId === 'tiny' ? { ...p, u: -(2 ** -55) } : p,
    ),
  });
  expect(
    pick({
      snapshot: minSoloSnap,
      index: buildSpatialIndex(minSoloSnap),
      camera: minCamera,
      world,
      xCss: 32,
      yCss: 32,
    }).kind,
  ).toBe('background');
  expect(
    pick({
      snapshot: minBystanderSnap,
      index: buildSpatialIndex(minBystanderSnap),
      camera: minCamera,
      world,
      xCss: 32,
      yCss: 32,
    }).kind,
  ).toBe('background');

  // 3. Exact ray strictly inside u + spanU when centerU - ou rounds up and u + spanU rounds down.
  const ou = -(2 ** 32 + 1);
  const localU = Math.fround(0.5 + 2 ** -22);
  const insideBase = cancellationSnapshot('inside', ou, localU, 0);
  const insideChunk = insideBase.chunks[0]!;
  const insideSnap: SceneSnapshot = {
    ...insideBase,
    chunks: [
      {
        ...insideChunk,
        bounds: {
          minU: ou + localU,
          minV: 0,
          minZ: 0,
          maxU: -2.5 + 2 ** -21,
          maxV: 1,
          maxHeightZ: 0,
        },
      },
      ...insideBase.chunks.slice(1),
    ],
  };
  const insideCam = {
    mode: 'plan' as const,
    centerU: -2.5 + 3 * 2 ** -23,
    centerV: 0.5,
    zoom: 2 ** 23,
    widthCss: 64,
    heightCss: 64,
  };
  const insideHit = pick({
    snapshot: insideSnap,
    index: buildSpatialIndex(insideSnap),
    camera: insideCam,
    world,
    xCss: 32 - 1.5,
    yCss: 32,
  });
  expect(insideHit).toMatchObject({ kind: 'node', id: 'inside' });
  expect(insideHit.worldPoint.u).toBe(-2.5 + 1.5 * 2 ** -23);
  expect(insideHit.worldPoint.u).toBeLessThan(-2.5 + 2 ** -22);
  expect(
    insideCam.widthCss * 0.5 + (insideHit.worldPoint.u - insideCam.centerU) * insideCam.zoom,
  ).toBeCloseTo(32 - 1.5, 9);
  expect(
    insideCam.heightCss * 0.5 + (insideHit.worldPoint.v - insideCam.centerV) * insideCam.zoom,
  ).toBeCloseTo(32, 9);

  // 4. Fragment upper-edge cancellation: ray at -1 + (1 + 2^-49) = +2^-49 passes tree widening
  //    but must miss fragment [-16, 0] in the leaf test (where single-Float64 rounds 15 + 1 + 2^-49 -> 16).
  const fragScene = packScene({
    ...placed([], { u: -16, v: 0 }),
    fragments: [
      {
        fragmentId: 'ground',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: -16,
        v: 0,
        spanU: 16,
        spanV: 16,
      },
    ],
  });
  expect(
    pick({
      snapshot: fragScene,
      index: buildSpatialIndex(fragScene),
      camera: { mode: 'plan', centerU: -1, centerV: 8, zoom: 1, widthCss: 2, heightCss: 16 },
      world,
      xCss: 2 + 2 ** -49,
      yCss: 8,
    }).kind,
  ).toBe('background');

  // 5. Large-origin container hits compute worldPoint directly without fragment.u round-trip loss.
  const hugeFragBase = packScene(placed([]));
  const makeFragmentOnlySnap = (
    u: number,
    v: number,
    spanU: number,
    spanV: number,
  ): SceneSnapshot => ({
    ...hugeFragBase,
    fragments: [
      {
        ...hugeFragBase.fragments[0]!,
        u,
        v,
        spanU,
        spanV,
        bounds: { minU: u, minV: v, minZ: 0, maxU: u + spanU, maxV: v + spanV, maxHeightZ: 0 },
      },
    ],
  });
  // These synthetic fragment leaves exercise the ray math beyond the packed ground grid.
  function extremeIndex(snapshot: SceneSnapshot) {
    const index = buildSpatialIndex(hugeFragBase);
    const { u, v, spanU, spanV } = snapshot.fragments[0]!;
    decodeSpatialIndex(index).fragmentTreeBoxes.set([u, v, f64AddUp(u, spanU), f64AddUp(v, spanV)]);
    return index;
  }
  const hugeFragSnap = makeFragmentOnlySnap(-1e18, -1e18, 2e18, 2e18);
  const hugeFragHit = pick({
    snapshot: hugeFragSnap,
    index: extremeIndex(hugeFragSnap),
    camera: { mode: 'plan', centerU: 1.5, centerV: 2.5, zoom: 64, widthCss: 64, heightCss: 64 },
    world,
    xCss: 32,
    yCss: 32,
  });
  expect(hugeFragHit).toMatchObject({
    kind: 'container',
    id: 'root',
    worldPoint: { u: 1.5, v: 2.5, z: 0 },
  });

  // 6. Fast2Sum avoids Knuth TwoSum intermediate overflow on ±Number.MAX_VALUE fragments/rays.
  const bjmOffset = -1.5 * 2 ** 971;
  const maxNegFragSnap = makeFragmentOnlySnap(-Number.MAX_VALUE, -1, Number.MAX_VALUE, 2);
  expect(
    pick({
      snapshot: maxNegFragSnap,
      index: extremeIndex(maxNegFragSnap),
      camera: { mode: 'plan', centerU: bjmOffset, centerV: 0, zoom: 1, widthCss: 2, heightCss: 2 },
      world,
      xCss: 1,
      yCss: 1,
    }),
  ).toMatchObject({ kind: 'container', id: 'root', worldPoint: { u: bjmOffset, v: 0, z: 0 } });

  const maxPosFragSnap = makeFragmentOnlySnap(0, -1, Number.MAX_VALUE, 2);
  expect(
    pick({
      snapshot: maxPosFragSnap,
      index: extremeIndex(maxPosFragSnap),
      camera: { mode: 'plan', centerU: bjmOffset, centerV: 0, zoom: 1, widthCss: 2, heightCss: 2 },
      world,
      xCss: Number.MAX_VALUE,
      yCss: 1,
    }),
  ).toMatchObject({
    kind: 'container',
    id: 'root',
    worldPoint: { u: bjmOffset + Number.MAX_VALUE, v: 0, z: 0 },
  });

  // 7. Re-associate (center + ray) - origin when center - origin overflows ±1e308.
  const wideMaxFragSnap = makeFragmentOnlySnap(-1e308, -1, 1.5e308, 2);
  expect(
    pick({
      snapshot: wideMaxFragSnap,
      index: extremeIndex(wideMaxFragSnap),
      camera: { mode: 'plan', centerU: 1e308, centerV: 0, zoom: 1, widthCss: 2, heightCss: 2 },
      world,
      xCss: 1 - 0.7e308,
      yCss: 1,
    }),
  ).toMatchObject({
    kind: 'container',
    id: 'root',
    worldPoint: { u: 1e308 - 0.7e308, v: 0, z: 0 },
  });

  // 8. Re-associate when finite center - origin overflows after adding ray at +Number.MAX_VALUE.
  const maxEdgeFragSnap = makeFragmentOnlySnap(
    -(Number.MAX_VALUE - 2 ** 971),
    -1,
    Number.MAX_VALUE,
    2,
  );
  expect(
    pick({
      snapshot: maxEdgeFragSnap,
      index: extremeIndex(maxEdgeFragSnap),
      camera: {
        mode: 'plan',
        centerU: -(2 ** 970),
        centerV: 0,
        zoom: 1,
        widthCss: 2,
        heightCss: 2,
      },
      world,
      xCss: 1 + 3 * 2 ** 970,
      yCss: 1,
    }),
  ).toMatchObject({
    kind: 'container',
    id: 'root',
    worldPoint: { u: 2 ** 971, v: 0, z: 0 },
  });

  // 9. Fall back to (ray - origin) + center when both (center - origin) and fl(center + ray) - origin overflow.
  const tripleGroupFragSnap = makeFragmentOnlySnap(
    -(2 ** 1023 - 5 * 2 ** 970),
    -1,
    Number.MAX_VALUE,
    2,
  );
  expect(
    pick({
      snapshot: tripleGroupFragSnap,
      index: extremeIndex(tripleGroupFragSnap),
      camera: {
        mode: 'plan',
        centerU: 2 ** 1023 + 2 * 2 ** 971,
        centerV: 0,
        zoom: 1,
        widthCss: 2,
        heightCss: 2,
      },
      world,
      xCss: -(2 ** 970),
      yCss: 1,
    }),
  ).toMatchObject({
    kind: 'container',
    id: 'root',
    worldPoint: { u: 2 ** 1023 + 2 * 2 ** 971, v: 0, z: 0 },
  });

  // 10. Camera properties are read once and cached against reentrant mutation inside custom world.resolve().
  const reentrantSnap = packScene(placed([{ id: 'n', u: 0, v: 0, height: 2 }]));
  const reentrantIndex = buildSpatialIndex(reentrantSnap);
  const baseCamera = createViewportCamera({
    mode: 'isometric',
    centerU: 0.5,
    centerV: 0.5,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  // Prisms stage-1 top sits at 0.36 * height = 0.72 so projecting at z = 0.72 hits the node directly.
  const pt = projected(baseCamera, 0.5, 0.5, 0.72);
  const baseHit = pick({
    snapshot: reentrantSnap,
    index: reentrantIndex,
    camera: baseCamera,
    world,
    ...pt,
  });
  expect(baseHit).toMatchObject({ kind: 'node', id: 'n', face: 'top' });
  let panned = false;
  const mutatingWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (!panned) {
        panned = true;
        baseCamera.panBy(5000, 5000);
      }
      return world.resolve(request);
    },
  };
  const reentrantHit = pick({
    snapshot: reentrantSnap,
    index: reentrantIndex,
    camera: baseCamera,
    world: mutatingWorld,
    ...pt,
  });
  expect(panned).toBe(true);
  expect(reentrantHit).toEqual(baseHit);

  const camCounts = { mode: 0, centerU: 0, centerV: 0, zoom: 0, widthCss: 0, heightCss: 0 };
  const countedCam = {
    get mode(): 'isometric' {
      camCounts.mode++;
      return 'isometric';
    },
    get centerU() {
      camCounts.centerU++;
      return 0.5;
    },
    get centerV() {
      camCounts.centerV++;
      return 0.5;
    },
    get zoom() {
      camCounts.zoom++;
      return 64;
    },
    get widthCss() {
      camCounts.widthCss++;
      return 400;
    },
    get heightCss() {
      camCounts.heightCss++;
      return 300;
    },
  };
  expect(
    pick({
      snapshot: reentrantSnap,
      index: reentrantIndex,
      camera: countedCam,
      world,
      ...pt,
    }),
  ).toEqual(baseHit);
  expect(camCounts).toEqual({
    mode: 1,
    centerU: 1,
    centerV: 1,
    zoom: 1,
    widthCss: 1,
    heightCss: 1,
  });

  // 11. query.snapshot, query.world, query.detail, and world.resolve are read once and immune
  //     to mutating query inside custom world.resolve() across multiple overlapping candidates.
  const overlapSnap = packScene(
    placed([
      { id: 'first', u: 0, v: 0, height: 2 },
      { id: 'second', u: 0, v: 0, height: 2 },
    ]),
  );
  const overlapIndex = buildSpatialIndex(overlapSnap);
  const overlapCam = createViewportCamera({
    mode: 'isometric',
    centerU: 0.5,
    centerV: 0.5,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  const overlapPt = projected(overlapCam, 0.5, 0.5, 0.72);
  const expectedOverlapHit = pick({
    snapshot: overlapSnap,
    index: overlapIndex,
    camera: overlapCam,
    world,
    ...overlapPt,
  });
  expect(expectedOverlapHit).toMatchObject({ kind: 'node', id: 'first', face: 'top' });
  const queryReads = { snapshot: 0, world: 0, detail: 0 };
  let resolveCalls = 0;
  const queryMutatingWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (++resolveCalls === 1) {
        Object.defineProperty(mutableQuery, 'world', { value: null, configurable: true });
        Object.defineProperty(mutableQuery, 'detail', { value: 'invalid', configurable: true });
        Object.defineProperty(mutableQuery, 'snapshot', { value: null, configurable: true });
        Object.defineProperty(queryMutatingWorld, 'resolve', { value: null, configurable: true });
      }
      return world.resolve(request);
    },
  };
  const mutableQuery: PickQuery = {
    get snapshot() {
      queryReads.snapshot++;
      return overlapSnap;
    },
    index: overlapIndex,
    camera: overlapCam,
    get world() {
      queryReads.world++;
      return queryMutatingWorld;
    },
    get detail() {
      queryReads.detail++;
      return 'full' as const;
    },
    ...overlapPt,
  };
  expect(pick(mutableQuery)).toEqual(expectedOverlapHit);
  expect(resolveCalls).toBe(2);
  expect(queryReads).toEqual({ snapshot: 1, world: 1, detail: 1 });

  // 12. Reentrant transfer/mutation of snapshot inside custom world.resolve() still returns
  //     the captured objectHit cleanly without TypeError and preserves tree.geometryRevision.
  const detachSnap = packScene(placed([{ id: 'solo', u: 0, v: 0, height: 2 }]));
  const detachIndex = buildSpatialIndex(detachSnap);
  const detachPt = projected(overlapCam, 0.5, 0.5, 0.72);
  const expectedDetachHit = pick({
    snapshot: detachSnap,
    index: detachIndex,
    camera: overlapCam,
    world,
    ...detachPt,
  });
  expect(expectedDetachHit).toMatchObject({
    kind: 'node',
    id: 'solo',
    geometryRevision: 0,
    face: 'top',
  });
  const detachingWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      structuredClone(detachSnap, { transfer: getTransferList(detachSnap) });
      (detachSnap as { geometryRevision: number }).geometryRevision = 999;
      return world.resolve(request);
    },
  };
  expect(
    pick({
      snapshot: detachSnap,
      index: detachIndex,
      camera: overlapCam,
      world: detachingWorld,
      ...detachPt,
    }),
  ).toEqual(expectedDetachHit);
  expect(detachSnap.chunks[0]!.origin.byteLength).toBe(0);

  // 13. SpatialIndex metadata getters are read once via decodeSpatialIndex (not re-read in assertSnapshotMatch).
  const idxBaseSnap = packScene(placed([{ id: 'x', u: 0, v: 0, height: 2 }]));
  const idxBase = buildSpatialIndex(idxBaseSnap);
  const metaReads = { rev: 0, chunk: 0, frag: 0, entity: 0 };
  const shiftingMatchIndex = {
    schemaVersion: 1 as const,
    get geometryRevision() {
      return metaReads.rev++ === 0 ? idxBase.geometryRevision : 99;
    },
    get chunkCount() {
      return metaReads.chunk++ === 0 ? idxBase.chunkCount : 0;
    },
    get fragmentCount() {
      return metaReads.frag++ === 0 ? idxBase.fragmentCount : 99;
    },
    get entityCount() {
      return metaReads.entity++ === 0 ? idxBase.entityCount : 99;
    },
    buffer: idxBase.buffer,
  };
  expect(
    pick({
      snapshot: idxBaseSnap,
      index: shiftingMatchIndex,
      camera: overlapCam,
      world,
      ...detachPt,
    }),
  ).toMatchObject({ kind: 'node', id: 'x', face: 'top' });
  expect(metaReads).toEqual({ rev: 1, chunk: 1, frag: 1, entity: 1 });

  let mismatchChunkReads = 0;
  const shiftingMismatchIndex = {
    schemaVersion: 1 as const,
    geometryRevision: idxBase.geometryRevision,
    get chunkCount() {
      return mismatchChunkReads++ === 0 ? idxBase.chunkCount : 0;
    },
    fragmentCount: idxBase.fragmentCount,
    entityCount: idxBase.entityCount,
    buffer: idxBase.buffer,
  };
  expect(() =>
    pick({
      snapshot: { ...idxBaseSnap, chunks: [] },
      index: shiftingMismatchIndex,
      camera: overlapCam,
      world,
      ...detachPt,
    }),
  ).toThrow(RangeError);
  expect(mismatchChunkReads).toBe(1);

  // 14. Reentrant transfer of SpatialIndex inside custom world.resolve() never corrupts objectHit,
  //     never turns a container hit into background, and rejects continued tree/chunk traversal.
  const soloIdxSnap = packScene(placed([{ id: 'solo', u: 0, v: 0, height: 2 }]));
  const soloIdx = buildSpatialIndex(soloIdxSnap);
  const expectedSoloIdxHit = pick({
    snapshot: soloIdxSnap,
    index: soloIdx,
    camera: overlapCam,
    world,
    ...detachPt,
  });
  expect(expectedSoloIdxHit).toMatchObject({
    kind: 'node',
    id: 'solo',
    geometryRevision: 0,
    address: { chunk: 0, kind: 'nodes', row: 0 },
  });
  const detachSoloIdxWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      structuredClone(soloIdx, { transfer: getTransferList(soloIdx) });
      return world.resolve(request);
    },
  };
  expect(
    pick({
      snapshot: soloIdxSnap,
      index: soloIdx,
      camera: overlapCam,
      world: detachSoloIdxWorld,
      ...detachPt,
    }),
  ).toEqual(expectedSoloIdxHit);
  expect(soloIdx.buffer.byteLength).toBe(0);

  const missIdxSnap = packScene(placed([{ id: 'solo', u: 0, v: 0, height: 2 }]));
  const missIdx = buildSpatialIndex(missIdxSnap);
  const detachMissWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      structuredClone(missIdx, { transfer: getTransferList(missIdx) });
      return { ...world.resolve(request), silhouette: { type: 'boxes', boxes: [] } };
    },
  };
  expect(() =>
    pick({
      snapshot: missIdxSnap,
      index: missIdx,
      camera: overlapCam,
      world: detachMissWorld,
      ...detachPt,
    }),
  ).toThrow(new RangeError('Detached spatial index'));
  expect(missIdx.buffer.byteLength).toBe(0);

  // 16 nodes at (0,0) form group 0 and 1 node at (0.5,0.5) forms a 1-leaf group 1 with higher sweptExit;
  // returning a real hit at z = 0.5 makes findFragment unreachable while group 0 (zExit ~= 0.704 >= 0.5)
  // still pops its level-1 internal node and must throw 'Detached spatial index'.
  const deepChunkSnap = packScene(
    placed([
      ...Array.from({ length: 16 }, (_, i) => ({ id: `n-${i}`, u: 0, v: 0, height: 2 })),
      { id: 'front-group', u: 0.5, v: 0.5, height: 2 },
    ]),
  );
  const deepChunkIdx = buildSpatialIndex(deepChunkSnap);
  const deepPt = projected(overlapCam, 0.75, 0.75, 0.5);
  let deepDetached = false;
  const detachDeepWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (!deepDetached) {
        deepDetached = true;
        structuredClone(deepChunkIdx, { transfer: getTransferList(deepChunkIdx) });
      }
      return {
        ...world.resolve(request),
        silhouette: { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [1, 1, 0.5] }] },
      };
    },
  };
  expect(() =>
    pick({
      snapshot: deepChunkSnap,
      index: deepChunkIdx,
      camera: overlapCam,
      world: detachDeepWorld,
      ...deepPt,
    }),
  ).toThrow(new RangeError('Detached spatial index'));
  expect(deepDetached).toBe(true);
  expect(deepChunkIdx.buffer.byteLength).toBe(0);

  const twoChunkSnap = packScene(
    placed([
      { id: 'c0', u: 15, v: 15, footprint: [2, 2], height: 2 },
      { id: 'c1', u: 16.25, v: 16.25, height: 2 },
    ]),
  );
  expect(twoChunkSnap.chunks.filter((c) => c.nodes.entityIndex.length > 0)).toHaveLength(2);
  const twoChunkIdx = buildSpatialIndex(twoChunkSnap);
  const twoChunkCam = createViewportCamera({
    mode: 'isometric',
    centerU: 16.5,
    centerV: 16.5,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  // Ray through (16.5, 16.5, 0.5) hits c1 in chunk 1 (zExit ~= 1.112) at z = 0.5 while chunk 0
  // (zExit ~= 0.908 >= 0.5) stays unpruned; findFragment is unreachable and checkedChunk cannot mask it.
  const twoChunkPt = projected(twoChunkCam, 16.5, 16.5, 0.5);
  let chunkDetached = false;
  const detachChunkLoopWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (!chunkDetached) {
        chunkDetached = true;
        structuredClone(twoChunkIdx, { transfer: getTransferList(twoChunkIdx) });
      }
      return {
        ...world.resolve(request),
        silhouette: { type: 'boxes', boxes: [{ min: [0, 0, 0], max: [1, 1, 0.5] }] },
      };
    },
  };
  expect(() =>
    pick({
      snapshot: twoChunkSnap,
      index: twoChunkIdx,
      camera: twoChunkCam,
      world: detachChunkLoopWorld,
      ...twoChunkPt,
    }),
  ).toThrow(new RangeError('Detached spatial index'));
  expect(chunkDetached).toBe(true);
  expect(twoChunkIdx.buffer.byteLength).toBe(0);

  // 15. Single-read chunk.origin/nodes/fragments in pick() and mid-chunk column detach protection.
  const singleChunkSnap = packScene(
    placed([
      { id: 'c0-anchor', u: 0, v: 0, height: 2 },
      { id: 'c1-target', u: 16, v: 16, height: 2 },
    ]),
  );
  const singleChunkIdx = buildSpatialIndex(singleChunkSnap);
  const targetChunkIdx = singleChunkSnap.chunks.findIndex(
    (c) => c.origin[0] === 16 && c.origin[1] === 16,
  );
  expect(targetChunkIdx).toBeGreaterThan(0);
  const targetChunk = singleChunkSnap.chunks[targetChunkIdx]!;
  let targetOriginReads = 0;
  let targetNodesReads = 0;
  const singleReadChunkSnap: SceneSnapshot = {
    ...singleChunkSnap,
    chunks: singleChunkSnap.chunks.map((c, idx) =>
      idx !== targetChunkIdx
        ? c
        : {
            ...c,
            get origin() {
              if (++targetOriginReads === 1) {
                return targetChunk.origin;
              }
              structuredClone(singleChunkIdx, { transfer: getTransferList(singleChunkIdx) });
              return null as unknown as Float64Array<ArrayBuffer>;
            },
            get nodes() {
              if (++targetNodesReads === 1) {
                return targetChunk.nodes;
              }
              return null as unknown as typeof targetChunk.nodes;
            },
          },
    ),
  };
  const targetChunkCam = createViewportCamera({
    mode: 'isometric',
    centerU: 16.5,
    centerV: 16.5,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  expect(
    pick({
      snapshot: singleReadChunkSnap,
      index: singleChunkIdx,
      camera: targetChunkCam,
      world,
      ...projected(targetChunkCam, 16.5, 16.5, 0.72),
    }),
  ).toMatchObject({ kind: 'node', id: 'c1-target', face: 'top' });
  expect({ targetOriginReads, targetNodesReads }).toEqual({
    targetOriginReads: 1,
    targetNodesReads: 1,
  });

  // Multi-buffer ObjectColumns: detaching only the `u` column during candidate 1 rejects candidate 2.
  const multiBufBase = packScene(
    placed([
      { id: 'm0', u: 0, v: 0, height: 2 },
      { id: 'm1', u: 0, v: 0, height: 2 },
    ]),
  );
  const multiNodeChunk = multiBufBase.chunks[0]!;
  const multiNodes = {
    entityIndex: new Uint32Array(multiNodeChunk.nodes.entityIndex),
    fragmentIndex: new Uint32Array(multiNodeChunk.nodes.fragmentIndex),
    u: new Float32Array(multiNodeChunk.nodes.u),
    v: new Float32Array(multiNodeChunk.nodes.v),
    baseZ: new Float32Array(multiNodeChunk.nodes.baseZ),
    heightEnvelope: new Float32Array(multiNodeChunk.nodes.heightEnvelope),
    spanU: new Float64Array(multiNodeChunk.nodes.spanU),
    spanV: new Float64Array(multiNodeChunk.nodes.spanV),
  };
  const multiBufSnap: SceneSnapshot = {
    ...multiBufBase,
    chunks: [{ ...multiNodeChunk, nodes: multiNodes }, ...multiBufBase.chunks.slice(1)],
  };
  const multiBufIdx = buildSpatialIndex(multiBufSnap);
  let multiResolveCalls = 0;
  const detachUColWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (++multiResolveCalls === 1) {
        structuredClone(multiNodes.u.buffer, { transfer: [multiNodes.u.buffer] });
      }
      return world.resolve(request);
    },
  };
  expect(() =>
    pick({
      snapshot: multiBufSnap,
      index: multiBufIdx,
      camera: overlapCam,
      world: detachUColWorld,
      ...detachPt,
    }),
  ).toThrow(new RangeError('Snapshot chunk has detached geometry'));
  expect(multiResolveCalls).toBe(1);
  expect(multiNodes.u.buffer.byteLength).toBe(0);

  // Container hit reads snapshot.fragments and fragments[i] once (cached in scratch & findFragment).
  const floorBase = packScene(placed([{ id: 'corner', u: 0, v: 0, height: 2 }]));
  const floorIdx = buildSpatialIndex(floorBase);
  let fragPropReads = 0;
  let fragSlotReads = 0;
  const singleFragList = [floorBase.fragments[0]!];
  Object.defineProperty(singleFragList, 0, {
    enumerable: true,
    get() {
      return ++fragSlotReads === 1 ? floorBase.fragments[0]! : null;
    },
  });
  const singleFragSnap: SceneSnapshot = {
    ...floorBase,
    get fragments() {
      return ++fragPropReads === 1
        ? singleFragList
        : (null as unknown as typeof floorBase.fragments);
    },
  };
  const floorCam = createViewportCamera({
    mode: 'plan',
    centerU: 3,
    centerV: 3,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  expect(
    pick({
      snapshot: singleFragSnap,
      index: floorIdx,
      camera: floorCam,
      world,
      ...projected(floorCam, 3, 3, 0),
    }),
  ).toMatchObject({ kind: 'container', id: 'root' });
  expect(fragPropReads).toBe(1);
  expect(fragSlotReads).toBe(1);

  // Detaching chunk.nodes inside a snapshot.nodes[0] getter during resolveObject still uses the
  // pre-detach coordinates captured immediately after the typedArrayLength guard (both plan and iso).
  for (const mode of ['plan', 'isometric'] as const) {
    const preReadBase = packScene(placed([{ id: 'n-pre', u: 0, v: 0, height: 2 }]));
    const preReadIdx = buildSpatialIndex(preReadBase);
    const preReadNodes = [preReadBase.nodes[0]!];
    Object.defineProperty(preReadNodes, 0, {
      enumerable: true,
      get() {
        const buf = preReadBase.chunks[0]!.nodes.entityIndex.buffer;
        if (buf.byteLength > 0) {
          structuredClone(buf, { transfer: [buf] });
        }
        return preReadBase.nodes[0]!;
      },
    });
    const preReadSnap: SceneSnapshot = { ...preReadBase, nodes: preReadNodes };
    const preReadCam = createViewportCamera({
      mode,
      centerU: 0.5,
      centerV: 0.5,
      zoom: 64,
      widthCss: 400,
      heightCss: 300,
    });
    const preReadPt = projected(preReadCam, 0.5, 0.5, mode === 'isometric' ? 0.72 : 0);
    expect(
      pick({
        snapshot: preReadSnap,
        index: preReadIdx,
        camera: preReadCam,
        world,
        ...preReadPt,
      }),
    ).toMatchObject({ kind: 'node', id: 'n-pre' });
    expect(preReadBase.chunks[0]!.nodes.entityIndex.buffer.byteLength).toBe(0);
  }

  // Snapshot array getters (chunks, fragments, nodes, landmarks) are read once and immune to
  // reentrant nulling of snapshot properties inside custom world.resolve().
  const snapArrayBase = packScene(
    placed([
      { id: 's0', u: 0, v: 0, height: 2 },
      { id: 's1', u: 0, v: 0, height: 2 },
      { id: 's2', u: 0, v: 0, height: 2, landmarkKind: 'marker' },
    ]),
  );
  const snapArrayIdx = buildSpatialIndex(snapArrayBase);
  const arrayReads = { chunks: 0, fragments: 0, nodes: 0, landmarks: 0 };
  const mutableSnap: SceneSnapshot = {
    ...snapArrayBase,
    get chunks() {
      return ++arrayReads.chunks === 1
        ? snapArrayBase.chunks
        : (null as unknown as typeof snapArrayBase.chunks);
    },
    get fragments() {
      return ++arrayReads.fragments === 1
        ? snapArrayBase.fragments
        : (null as unknown as typeof snapArrayBase.fragments);
    },
    get nodes() {
      return ++arrayReads.nodes === 1
        ? snapArrayBase.nodes
        : (null as unknown as typeof snapArrayBase.nodes);
    },
    get landmarks() {
      return ++arrayReads.landmarks === 1
        ? snapArrayBase.landmarks
        : (null as unknown as typeof snapArrayBase.landmarks);
    },
  };
  let mutSnapCalls = 0;
  const nullingSnapWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (++mutSnapCalls === 1) {
        Object.defineProperty(mutableSnap, 'chunks', { value: null, configurable: true });
        Object.defineProperty(mutableSnap, 'fragments', { value: null, configurable: true });
        Object.defineProperty(mutableSnap, 'nodes', { value: null, configurable: true });
        Object.defineProperty(mutableSnap, 'landmarks', { value: null, configurable: true });
      }
      return world.resolve(request);
    },
  };
  expect(
    pick({
      snapshot: mutableSnap,
      index: snapArrayIdx,
      camera: overlapCam,
      world: nullingSnapWorld,
      ...detachPt,
    }),
  ).toMatchObject({ kind: 'landmark', id: 's2', face: 'uMax' });
  expect(mutSnapCalls).toBe(3);
  expect(arrayReads).toEqual({ chunks: 1, fragments: 1, nodes: 1, landmarks: 1 });

  // 16. Chunk-0 single-read for chunks[0] & origin, plus snapshot detach inside camera getter
  //     before zero-viewport and background early returns.
  const c0Base = packScene(placed([{ id: 'c0-only', u: 0, v: 0, height: 2 }]));
  const c0Idx = buildSpatialIndex(c0Base);
  const c0Raw = c0Base.chunks[0]!;
  let c0SlotReads = 0;
  let c0OriginReads = 0;
  const c0ProxyChunk = {
    ...c0Raw,
    get origin() {
      return ++c0OriginReads === 1 ? c0Raw.origin : (null as unknown as Float64Array<ArrayBuffer>);
    },
  };
  const c0Chunks = [...c0Base.chunks];
  Object.defineProperty(c0Chunks, 0, {
    enumerable: true,
    get() {
      return ++c0SlotReads === 1 ? c0ProxyChunk : null;
    },
  });
  expect(
    pick({
      snapshot: { ...c0Base, chunks: c0Chunks },
      index: c0Idx,
      camera: overlapCam,
      world,
      ...detachPt,
    }),
  ).toMatchObject({ kind: 'node', id: 'c0-only', face: 'top' });
  expect({ c0SlotReads, c0OriginReads }).toEqual({ c0SlotReads: 1, c0OriginReads: 1 });

  for (const zeroViewport of [true, false]) {
    const camDetachSnap = packScene(placed([{ id: 'det', u: 0, v: 0, height: 2 }]));
    const camDetachIdx = buildSpatialIndex(camDetachSnap);
    const detachingCam = {
      mode: 'isometric' as const,
      centerU: 500,
      centerV: 500,
      zoom: 64,
      widthCss: zeroViewport ? 0 : 400,
      get heightCss() {
        const bufs = getTransferList(camDetachSnap);
        if (bufs.length > 0) {
          structuredClone(camDetachSnap, { transfer: bufs });
        }
        return zeroViewport ? 0 : 300;
      },
    };
    expect(() =>
      pick({
        snapshot: camDetachSnap,
        index: camDetachIdx,
        camera: detachingCam,
        world,
        xCss: 0,
        yCss: 0,
      }),
    ).toThrow(RangeError);
    expect(camDetachSnap.chunks[0]!.origin.buffer.byteLength).toBe(0);
  }

  // Detaching the SpatialIndex itself inside camera.heightCss on a zero-viewport pick must throw
  // before the zero-viewport early return.
  const idxDetachSnap = packScene(placed([{ id: 'det-idx', u: 0, v: 0, height: 2 }]));
  const idxDetachIndex = buildSpatialIndex(idxDetachSnap);
  const detachingIdxCam = {
    mode: 'isometric' as const,
    centerU: 0,
    centerV: 0,
    zoom: 64,
    widthCss: 0,
    get heightCss() {
      const bufs = getTransferList(idxDetachIndex);
      if (bufs.length > 0) {
        structuredClone(idxDetachIndex, { transfer: bufs });
      }
      return 0;
    },
  };
  expect(() =>
    pick({
      snapshot: idxDetachSnap,
      index: idxDetachIndex,
      camera: detachingIdxCam,
      world,
      xCss: 0,
      yCss: 0,
    }),
  ).toThrow(new RangeError('Detached spatial index'));
  expect(idxDetachIndex.buffer.byteLength).toBe(0);

  // 17. Mutated object/fragment bounds (baseZ, spanU, u, heightEnvelope) and custom negative-Z
  //     silhouettes reject cleanly instead of returning invalid worldPoint.z or degenerate hits.
  const flatBase = packScene(placed([{ id: 'flat-n', u: 0, v: 0, height: 0 }]));
  const flatIdx = buildSpatialIndex(flatBase);
  const flatIsoCam = createViewportCamera({
    mode: 'isometric',
    centerU: 0.5,
    centerV: 0.5,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  const flatPlanCam = createViewportCamera({
    mode: 'plan',
    centerU: 0.5,
    centerV: 0.5,
    zoom: 64,
    widthCss: 400,
    heightCss: 300,
  });
  const flatIsoPt = projected(flatIsoCam, 0.5, 0.5, 0);
  const flatPlanOriginPt = projected(flatPlanCam, 0, 0.5, 0);
  const flatPlanMidPt = projected(flatPlanCam, 0.5, 0.5, 0);
  const negZPt = projected(flatIsoCam, 0.5 + ISO_HEIGHT * 0.25, 0.5 + ISO_HEIGHT * 0.25, 0);

  // baseZ = -2 would miss flatRectangleExit and silently hit container without resolveObject's guard.
  const negBaseZ = structuredClone(flatBase);
  negBaseZ.chunks[0]!.nodes.baseZ[0] = -2;
  expect(() =>
    pick({
      snapshot: negBaseZ,
      index: flatIdx,
      camera: flatIsoCam,
      world,
      ...flatIsoPt,
    }),
  ).toThrow(new RangeError('Invalid snapshot object bounds'));

  // Spy custom world proves resolveObject rejects heightEnvelope < 0 before invoking world.resolve().
  let negHeightResolveCalls = 0;
  const spyWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      negHeightResolveCalls++;
      return world.resolve(request);
    },
  };
  const negHeight = structuredClone(flatBase);
  negHeight.chunks[0]!.nodes.heightEnvelope[0] = -1;
  expect(() =>
    pick({
      snapshot: negHeight,
      index: flatIdx,
      camera: flatIsoCam,
      world: spyWorld,
      ...flatIsoPt,
    }),
  ).toThrow(new RangeError('Invalid snapshot object bounds'));
  expect(negHeightResolveCalls).toBe(0);

  const zeroSpan = structuredClone(flatBase);
  zeroSpan.chunks[0]!.nodes.spanU[0] = 0;
  expect(() =>
    pick({
      snapshot: zeroSpan,
      index: flatIdx,
      camera: flatPlanCam,
      world,
      ...flatPlanOriginPt,
    }),
  ).toThrow(new RangeError('Invalid snapshot object bounds'));

  const nanU = structuredClone(flatBase);
  nanU.chunks[0]!.nodes.u[0] = Number.NaN;
  expect(() =>
    pick({
      snapshot: nanU,
      index: flatIdx,
      camera: flatPlanCam,
      world,
      ...flatPlanMidPt,
    }),
  ).toThrow(new RangeError('Invalid snapshot object bounds'));

  let negZResolveCalls = 0;
  const negZWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      negZResolveCalls++;
      return {
        ...world.resolve(request),
        silhouette: {
          type: 'boxes',
          boxes: [{ min: [0, 0, -2], max: [1, 1, -0.25] }],
        },
      };
    },
  };
  expect(() =>
    pick({
      snapshot: flatBase,
      index: flatIdx,
      camera: flatIsoCam,
      world: negZWorld,
      ...negZPt,
    }),
  ).toThrow(new RangeError('Expected nonnegative hit z'));
  expect(negZResolveCalls).toBe(1);

  // Symmetric fragment bounds validation in findFragment() rejects zero/NaN/infinite/non-numeric fields.
  const fragZeroPt = projected(flatPlanCam, 0, 2.5, 0);
  const fragMidPt = projected(flatPlanCam, 2.5, 2.5, 0);
  const badFragments: Array<[Partial<Record<'u' | 'spanU', unknown>>, typeof fragMidPt]> = [
    [{ spanU: 0 }, fragZeroPt],
    [{ u: Number.NaN }, fragMidPt],
    [{ spanU: Number.POSITIVE_INFINITY }, fragMidPt],
    [{ spanU: '10' }, fragMidPt],
  ];
  for (const [patch, pt] of badFragments) {
    const badFragSnap: SceneSnapshot = {
      ...flatBase,
      fragments: [
        { ...flatBase.fragments[0]!, ...(patch as Partial<SceneSnapshot['fragments'][0]>) },
      ],
    };
    expect(() =>
      pick({
        snapshot: badFragSnap,
        index: flatIdx,
        camera: flatPlanCam,
        world,
        ...pt,
      }),
    ).toThrow(new RangeError('Invalid snapshot fragment bounds'));
  }

  // 18. Single-read landmark.kind on isometric fast-path, isometric slow-path (immune to reentrant
  //     mutation in subsequent world.resolve()), and plan (misses never touch kind).
  const fastLmBase = packScene(
    placed([{ id: 'lm-fast', u: 0, v: 0, height: 2, landmarkKind: 'marker' }]),
  );
  const fastLmIdx = buildSpatialIndex(fastLmBase);
  let fastLmKindReads = 0;
  const fastLmSnap: SceneSnapshot = {
    ...fastLmBase,
    landmarks: [
      {
        ...fastLmBase.landmarks[0]!,
        get kind() {
          return ++fastLmKindReads === 1 ? 'marker' : 'mutated';
        },
      },
    ],
  };
  expect(
    pick({
      snapshot: fastLmSnap,
      index: fastLmIdx,
      camera: overlapCam,
      world,
      ...detachPt,
    }),
  ).toMatchObject({ kind: 'landmark', id: 'lm-fast', landmarkKind: 'marker' });
  expect(fastLmKindReads).toBe(1);
  const lmSnapBase = packScene(
    placed([
      { id: 'lm-win', u: 0, v: 0, height: 2, landmarkKind: 'marker' },
      { id: 'lm-next', u: 0, v: 0, height: 1, landmarkKind: 'marker' },
    ]),
  );
  const lmIdx = buildSpatialIndex(lmSnapBase);
  let lmKindReads = 0;
  const lmMutatedList = lmSnapBase.landmarks.map((lm, idx) =>
    idx !== 0
      ? lm
      : {
          ...lm,
          get kind() {
            return ++lmKindReads === 1 ? 'marker' : 'mutated';
          },
        },
  );
  const lmMutatedSnap: SceneSnapshot = { ...lmSnapBase, landmarks: lmMutatedList };
  let lmResolveCalls = 0;
  const mutatingKindWorld: CompiledWorldPack = {
    ...world,
    resolve(request) {
      if (++lmResolveCalls === 2) {
        Object.defineProperty(lmMutatedList[0]!, 'kind', {
          value: 'overwritten',
          configurable: true,
        });
      }
      return world.resolve(request);
    },
  };
  expect(
    pick({
      snapshot: lmMutatedSnap,
      index: lmIdx,
      camera: overlapCam,
      world: mutatingKindWorld,
      ...detachPt,
    }),
  ).toMatchObject({ kind: 'landmark', id: 'lm-win', landmarkKind: 'marker' });
  expect(lmKindReads).toBe(1);
  expect(lmResolveCalls).toBe(2);

  let planLmKindReads = 0;
  const planLmBase = packScene(
    placed([{ id: 'lm-plan', u: 0, v: 0, height: 2, landmarkKind: 'marker' }]),
  );
  const planLmIdx = buildSpatialIndex(planLmBase);
  const planLmSnap: SceneSnapshot = {
    ...planLmBase,
    landmarks: [
      {
        ...planLmBase.landmarks[0]!,
        get kind() {
          return ++planLmKindReads === 1 ? 'marker' : 'mutated';
        },
      },
    ],
  };
  // Border miss that enters resolveObject in plan mode does not touch landmark.kind; hit reads it once.
  expect(
    pick({
      snapshot: planLmSnap,
      index: planLmIdx,
      camera: flatPlanCam,
      world,
      ...projected(flatPlanCam, 1 + 4 * Number.EPSILON, 0.5, 0),
    }),
  ).toMatchObject({ kind: 'container', id: 'root' });
  expect(planLmKindReads).toBe(0);
  expect(
    pick({
      snapshot: planLmSnap,
      index: planLmIdx,
      camera: flatPlanCam,
      world,
      ...projected(flatPlanCam, 0.5, 0.5, 0),
    }),
  ).toMatchObject({ kind: 'landmark', id: 'lm-plan', landmarkKind: 'marker' });
  expect(planLmKindReads).toBe(1);

  // 19. Cross-table TOCTOU barrier inside readCheckedChunk: detaching chunk.origin or chunk.nodes
  //     (shared or multi-buffer) from a chunk.landmarks getter rejects the visited chunk.
  for (const target of ['origin', 'nodes-shared', 'nodes-multi'] as const) {
    const xBase = packScene(
      placed([{ id: 'only-lm', u: 0, v: 0, height: 2, landmarkKind: 'marker' }]),
    );
    const xIdx = buildSpatialIndex(xBase);
    const xChunk = xBase.chunks[0]!;
    const xNodes =
      target === 'nodes-multi'
        ? {
            entityIndex: new Uint32Array(xChunk.nodes.entityIndex),
            fragmentIndex: new Uint32Array(xChunk.nodes.fragmentIndex),
            u: new Float32Array(xChunk.nodes.u),
            v: new Float32Array(xChunk.nodes.v),
            baseZ: new Float32Array(xChunk.nodes.baseZ),
            heightEnvelope: new Float32Array(xChunk.nodes.heightEnvelope),
            spanU: new Float64Array(xChunk.nodes.spanU),
            spanV: new Float64Array(xChunk.nodes.spanV),
          }
        : xChunk.nodes;
    let xDetached = false;
    const xSnap: SceneSnapshot = {
      ...xBase,
      chunks: [
        {
          ...xChunk,
          nodes: xNodes,
          get landmarks() {
            const buf =
              target === 'origin'
                ? xChunk.origin.buffer
                : target === 'nodes-multi'
                  ? xNodes.u.buffer
                  : xNodes.entityIndex.buffer;
            if (!xDetached) {
              xDetached = true;
              structuredClone(buf, { transfer: [buf] });
            }
            return xChunk.landmarks;
          },
        },
        ...xBase.chunks.slice(1),
      ],
    };
    expect(() =>
      pick({
        snapshot: xSnap,
        index: xIdx,
        camera: overlapCam,
        world,
        ...detachPt,
      }),
    ).toThrow(new RangeError('Snapshot chunk has detached geometry'));
    expect(xDetached).toBe(true);
  }
});

it.each(['isometric', 'plan'] as const)(
  'returns background when picking an empty scene in %s mode',
  (mode) => {
    const empty = packScene({
      origin: ZERO,
      containers: [],
      fragments: [],
      nodes: [],
      landmarks: [],
      placements: [],
      edges: [],
      routes: [],
      corridors: [],
    });
    const index = buildSpatialIndex(empty);
    const camera = { mode, centerU: 10, centerV: 20, zoom: 32, widthCss: 64, heightCss: 64 };
    const hit = pick({
      snapshot: empty,
      index,
      camera,
      world: compileWorldPack(Prisms),
      xCss: 32,
      yCss: 32,
    });
    expect(hit).toEqual({
      storage: 'snapshot',
      kind: 'background',
      geometryRevision: empty.geometryRevision,
      worldPoint: { u: 10, v: 20, z: 0 },
    });
  },
);

it('uses exact fragment extents and the deepest spatial host before background', () => {
  const draft = placed(
    [
      { id: 'a', u: 3, v: 3, containerId: 'leaf' },
      { id: 'marker', u: 5, v: 5, containerId: 'leaf', landmarkKind: 'sign' },
    ],
    LARGE,
  );
  const f = fixture(
    {
      ...draft,
      containers: [
        ...draft.containers,
        { id: 'mid', parentId: 'root' },
        { id: 'leaf', parentId: 'mid' },
      ],
      fragments: [
        { ...draft.fragments[0]!, spanU: 10.1, spanV: 12 },
        {
          fragmentId: 'floor-mid',
          role: 'primary',
          logicalContainerId: 'mid',
          spatialHostId: 'root',
          u: LARGE.u + 1,
          v: LARGE.v + 1,
          spanU: 7,
          spanV: 7,
        },
        {
          fragmentId: 'floor-leaf',
          role: 'primary',
          logicalContainerId: 'leaf',
          spatialHostId: 'mid',
          u: LARGE.u + 2,
          v: LARGE.v + 2,
          spanU: 4,
          spanV: 4,
        },
      ],
    },
    'plan',
  );
  for (const [u, v, kind, id] of [
    [3.5, 3.5, 'node', 'a'],
    [5.5, 5.5, 'landmark', 'marker'],
    [4.5, 4.5, 'container', 'leaf'],
    [7.5, 7.5, 'container', 'mid'],
    [9.5, 9.5, 'container', 'root'],
  ] as const) {
    const hit = pick({ ...f, ...projected(f.camera, LARGE.u + u, LARGE.v + v, 0) });
    expect(hit).toMatchObject({ kind, id });
    if (kind === 'landmark') {
      expect('face' in hit).toBe(false);
    }
  }
  const camera = {
    mode: 'plan' as const,
    zoom: 1024,
    widthCss: 64,
    heightCss: 64,
    centerU: LARGE.u + 10.1,
    centerV: LARGE.v + 3,
  };
  expect(pick({ ...f, camera, xCss: 32 + 2 ** -26, yCss: 32 })).toMatchObject({
    kind: 'container',
    id: 'root',
  });
  expect(pick({ ...f, camera, xCss: 32 + 2 ** -20, yCss: 32 })).toMatchObject({
    kind: 'background',
  });
});

it.each(['isometric', 'plan'] as const)(
  'orders depth ties in %s by submission order even when losers visit first',
  (mode) => {
    // Larger envelopes force neighbor/landmark/second to pop ahead of first on the
    // isometric depth heap/stack while attributes keep all actual tops at z = 1.
    const f = fixture(
      placed([
        {
          id: 'landmark',
          u: 15,
          v: 1,
          height: 3,
          landmarkKind: 'plaque',
          attributes: { height: 1 / 3 },
        },
        { id: 'first', u: 15, v: 1, height: 1 },
        { id: 'second', u: 15, v: 1, height: 4, attributes: { height: 0.25 } },
        { id: 'neighbor', u: 16, v: 1, height: 5, attributes: { height: 0.2 } },
      ]),
      mode,
    );
    const hit = pick({ ...f, ...projected(f.camera, 16, 1.5, 1) });
    expect(hit).toMatchObject({ kind: 'node', id: 'first', address: { row: 0, kind: 'nodes' } });
  },
);

it.each([0, 1.5])('preserves plan rank across chunk boundaries after moving by %s', (shift) => {
  const upper: Item = { id: 'upper', u: 14.75 + shift, v: 1 };
  const lower: Item = { id: 'lower', u: 13.75 + shift, v: 1, footprint: [3, 1] };
  for (const items of [
    [upper, lower],
    [lower, upper],
    [{ ...lower, landmarkKind: 'base' }, upper],
  ]) {
    const { camera, world, snapshot, index } = fixture(placed(items), 'plan');
    const scene = structuredClone(
      { snapshot, index },
      {
        transfer: [...getTransferList(snapshot), ...getTransferList(index)],
      },
    );
    const target = projected(camera, 15.25 + shift, 1.5, 0);
    expect(pick({ ...scene, ...target, camera, world })).toMatchObject({
      kind: 'node',
      id: items[0]!.landmarkKind ? 'upper' : items[0]!.id,
    });
  }
});

it('traverses multi-level fragment trees (>= 17 fragments) and breaks equal-depth ties by highest index', () => {
  const containers = [
    { id: 'root', parentId: null },
    ...Array.from({ length: 24 }, (_, i) => ({ id: `c${i}`, parentId: 'root' })),
  ];
  const fragments = [
    {
      fragmentId: 'f-root',
      logicalContainerId: 'root',
      spatialHostId: 'root',
      role: 'primary' as const,
      u: LARGE.u,
      v: LARGE.v,
      spanU: 100,
      spanV: 100,
    },
    ...Array.from({ length: 22 }, (_, i) => ({
      fragmentId: `f-${i}`,
      logicalContainerId: `c${i}`,
      spatialHostId: 'root',
      role: 'primary' as const,
      u: LARGE.u + (i % 5) * 18,
      v: LARGE.v + Math.floor(i / 5) * 18,
      spanU: 10,
      spanV: 10,
    })),
    // Two overlapping equal-depth fragments at (LARGE.u + 40, LARGE.v + 40).
    // Give c23 (higher index 24) a lower Hilbert center than c22 (index 23) so the winner
    // visits first on the LIFO stack (or vice versa via c24), ensuring index <= bestFragment is exercised.
    {
      fragmentId: 'f-22',
      logicalContainerId: 'c22',
      spatialHostId: 'root',
      role: 'primary' as const,
      u: LARGE.u + 42,
      v: LARGE.v + 42,
      spanU: 8,
      spanV: 8,
    },
    {
      fragmentId: 'f-23',
      logicalContainerId: 'c23',
      spatialHostId: 'root',
      role: 'primary' as const,
      u: LARGE.u + 40,
      v: LARGE.v + 40,
      spanU: 8,
      spanV: 8,
    },
  ];
  const f = fixture(
    {
      origin: LARGE,
      containers,
      fragments,
      nodes: [],
      landmarks: [],
      placements: [],
      corridors: [],
      routes: [],
      edges: [],
    },
    'plan',
  );
  // Overlap region [42..48]: c23 (index 24) wins even when visited ahead of c22 (index 23).
  expect(pick({ ...f, ...projected(f.camera, LARGE.u + 44, LARGE.v + 44, 0) })).toMatchObject({
    kind: 'container',
    id: 'c23',
    fragmentIndex: 24,
  });
  expect(pick({ ...f, ...projected(f.camera, LARGE.u + 49, LARGE.v + 49, 0) })).toMatchObject({
    kind: 'container',
    id: 'c22',
    fragmentIndex: 23,
  });
});

it('picks current silhouette stages after patching attributes in the same indexed snapshot', () => {
  const f = fixture(
    placed([{ id: 'prism', u: 3, v: 3, height: 3, attributes: { metric: 0 } }]),
    'isometric',
    compileWorldPack(Prisms),
  );
  const point = { ...f, ...projected(f.camera, 3.5, 3.5, 2.9) };
  expect(pick(point).kind).toBe('background');
  expect(openSnapshot(f.snapshot).patchAttribute('prism', 'metric', 1)).not.toBeNull();
  expect(pick(point)).toMatchObject({ kind: 'node', id: 'prism' });

  const sized = fixture(placed([{ id: 'box', u: 3, v: 3, height: 3 }]), 'isometric');
  const roof = { ...sized, ...projected(sized.camera, 3.5, 3.5, 2.9) };
  expect(pick(roof)).toMatchObject({ kind: 'node', id: 'box' });
  openSnapshot(sized.snapshot).patchAttribute('box', 'height', 0);
  expect(pick(roof).kind).not.toBe('node');
});

it('validates input on zero viewports and protects typed-array reads on visited chunks', () => {
  const f = fixture(
    placed([
      { id: 'a', u: 0, v: 0 },
      { id: 'b', u: 17, v: 17 },
    ]),
    'plan',
  );
  const query = { ...f, ...projected(f.camera, 17.5, 17.5, 0) };
  const zero = { ...query, camera: { ...f.camera, widthCss: 0 } };
  expect(pick(zero)).toEqual({
    storage: 'snapshot',
    kind: 'background',
    geometryRevision: 7,
    worldPoint: { u: 0, v: 0, z: 0 },
  });
  expect(() => pick({ ...zero, xCss: NaN })).toThrow(RangeError);
  expect(() => pick({ ...zero, detail: 'tiny' } as unknown as PickQuery)).toThrow(RangeError);
  expect(() => pick({ ...zero, world: null } as unknown as PickQuery)).toThrow(RangeError);
  expect(() =>
    pick({ ...zero, camera: { ...zero.camera, mode: 'isometric', zoom: Number.MIN_VALUE } }),
  ).toThrow(RangeError);
  expect(() => pick({ ...query, camera: { ...f.camera, zoom: 1e-308 } })).toThrow(RangeError);
  expect(() => pick({ ...zero, snapshot: { ...f.snapshot, geometryRevision: 8 } })).toThrow(
    RangeError,
  );
  expect(() =>
    pick({
      ...zero,
      snapshot: {
        ...f.snapshot,
        nodes: [],
        landmarks: f.snapshot.nodes.map((item) => ({ ...item, kind: 'm' })),
      },
    }),
  ).toThrow(RangeError);

  const changed = structuredClone(f.snapshot);
  const later = changed.chunks.find((c) => c.nodes.entityIndex[0] === 1)!;
  later.origin[0] = NaN;
  expect(() => pick({ ...query, snapshot: changed })).toThrow(RangeError);
  later.origin[0] = 16;
  const savedEntity = later.nodes.entityIndex[0]!;
  later.nodes.entityIndex[0] = 0xffffffff;
  expect(() => pick({ ...query, snapshot: changed })).toThrow(RangeError);
  later.nodes.entityIndex[0] = savedEntity;
  const savedNode = changed.nodes[savedEntity]!;
  (changed.nodes as unknown[])[savedEntity] = null;
  expect(() => pick({ ...query, snapshot: changed })).toThrow(RangeError);
  (changed.nodes as unknown[])[savedEntity] = savedNode;
  const savedU = later.nodes.u;
  (later.nodes as unknown as { u: unknown }).u = [1];
  expect(() => pick({ ...query, snapshot: changed })).toThrow(RangeError);
  (later.nodes as unknown as { u: Float32Array }).u = savedU;
  later.nodes.fragmentIndex[0] = f.snapshot.fragments.length;
  expect(() => pick({ ...query, snapshot: changed })).toThrow(RangeError);
  structuredClone(later.nodes.u, { transfer: [later.nodes.u.buffer] });
  expect(() => pick({ ...query, snapshot: changed })).toThrow(RangeError);

  const received = structuredClone(f.index, { transfer: getTransferList(f.index) });
  expect(() => pick(zero)).toThrow(RangeError);
  expect(pick({ ...query, index: received })).toMatchObject({ kind: 'node', id: 'b' });
});

it('isolates nested picks and recovers after a throwing resolver', () => {
  const f = fixture(
    placed([
      { id: 'low', u: 2, v: 2 },
      { id: 'tall', u: 20, v: 20, height: 6 },
    ]),
  );
  const outer = { ...f, ...projected(f.camera, 20.25, 20.25, 6) };
  const inner = { ...f, ...projected(f.camera, 2.5, 2.5, 1) };
  const resolve: CompiledWorldPack['resolve'] = (request) => {
    expect(pick(inner)).toMatchObject({ kind: 'node', id: 'low' });
    return f.world.resolve(request);
  };
  expect(pick({ ...outer, world: { ...f.world, resolve } })).toMatchObject({
    kind: 'node',
    id: 'tall',
  });
  const error = new Error('test resolver error');
  expect(() =>
    pick({
      ...outer,
      world: {
        ...f.world,
        resolve: () => {
          throw error;
        },
      },
    }),
  ).toThrow(error);
  expect(pick(outer)).toMatchObject({ kind: 'node', id: 'tall' });
});

it.each(['ascending', 'descending', 'hilbert', 'chunks'])(
  'prunes depth-ordered silhouette resolution for %s overlapping candidates',
  (order) => {
    let objects: Item[];
    let winner: Item;
    if (order === 'hilbert') {
      objects = Array.from({ length: 256 }, (_, i) => {
        const u = i % 16;
        const v = Math.floor(i / 16);
        return { id: `box-${i}`, u, v, baseZ: Math.min(u, v) / ISO_HEIGHT, height: 1 };
      });
      winner = objects[255]!;
    } else {
      const stride = order === 'chunks' ? 16 : 0.25;
      objects = Array.from({ length: 60 }, (_, i) => ({
        id: `box-${i}`,
        u: i * stride,
        v: i * stride,
        baseZ: (i * stride) / ISO_HEIGHT,
        height: 1,
      }));
      winner = objects[59]!;
      if (order === 'descending') {
        objects.reverse();
      }
    }
    const f = fixture(placed(objects, LARGE));
    const resolve = vi.fn(f.world.resolve.bind(f.world));
    const result = pick({
      ...f,
      world: { ...f.world, resolve },
      ...projected(
        f.camera,
        LARGE.u + winner.u + 0.5,
        LARGE.v + winner.v + 0.5,
        Math.fround(winner.baseZ!) + 0.75,
      ),
    });
    expect(result).toMatchObject({ kind: 'node', id: winner.id });
    expect(resolve.mock.calls.length).toBeGreaterThan(0);
    expect(resolve.mock.calls.length).toBeLessThanOrEqual(2);
  },
);

it('drains multi-step chunk candidate heap past foreground misses to reach the true winner', () => {
  // 25 chunks along the isometric ray: chunks 5..24 have height: 0 (miss at ray z)
  // while chunk 4 holds the true hit, forcing 20+ heap pops with multi-level sift-down.
  const objects: Item[] = Array.from({ length: 25 }, (_, i) => ({
    id: `chunk-${i}`,
    u: i * 16,
    v: i * 16,
    baseZ: (i * 16) / ISO_HEIGHT,
    height: 1,
    attributes: i > 4 ? { height: 0 } : {},
  }));
  const f = fixture(placed(objects, LARGE));
  const target = objects[4]!;
  const result = pick({
    ...f,
    ...projected(
      f.camera,
      LARGE.u + target.u + 0.5,
      LARGE.v + target.v + 0.5,
      Math.fround(target.baseZ!) + 0.5,
    ),
  });
  expect(result).toMatchObject({ kind: 'node', id: 'chunk-4' });
});

it('keeps p95 pick time below 0.5 ms on sparse, dense, stage-1, and miss 10,000-node scenes', () => {
  const dense = Array.from({ length: 10_000 }, (_, i): Item => {
    const u = (i % 100) / 8;
    const v = Math.floor(i / 100) / 8;
    return {
      id: `box-${i}`,
      u,
      v,
      height: (i % 7) * 0.125 + 1,
      footprint: i % 4 === 0 ? [3, 2] : [1, 1],
      attributes: { metric: 1 },
    };
  });
  const stage1Overlap = Array.from({ length: 10_000 }, (_, i): Item => ({
    id: `stage1-${i}`,
    u: (i % 100) * 0.25,
    v: Math.floor(i / 100) * 0.25,
    height: 3,
    footprint: i % 4 === 0 ? [3, 2] : [1, 1],
    attributes: { metric: 0 },
  }));
  const stage1Gaps = Array.from({ length: 10_000 }, (_, i): Item => ({
    id: `gap-${i}`,
    u: (i % 100) * 3,
    v: Math.floor(i / 100) * 3,
    height: 3,
    footprint: [1, 1],
    attributes: { metric: 0 },
  }));
  const scenes = [
    {
      name: 'sparse',
      scene: buildFlatScene({ nodeCount: 10_000, seed: 1, origin: LARGE }),
      expectHits: 'mostly' as const,
      offset: [0.5, 0.5, 0] as const,
    },
    {
      name: 'dense',
      scene: placed(dense, LARGE),
      expectHits: 'mostly' as const,
      offset: [0.5, 0.5, 0] as const,
    },
    {
      name: 'stage1-overlap',
      scene: placed(stage1Overlap, LARGE),
      expectHits: 'mostly' as const,
      offset: [0.5, 0.5, 2.5] as const,
    },
    {
      name: 'stage1-miss',
      scene: placed(stage1Gaps, LARGE),
      expectHits: 'none' as const,
      offset: [1.2, 1.2, 0] as const,
    },
  ];
  const sampleCount = 512;
  const world = compileWorldPack(Prisms);
  for (const { name, scene, expectHits, offset } of scenes) {
    const f = fixture(scene, 'isometric', world);
    const bounds = f.snapshot.chunks.reduce<Bounds>(
      (acc, chunk) => ({
        minU: Math.min(acc.minU, chunk.bounds.minU),
        minV: Math.min(acc.minV, chunk.bounds.minV),
        minZ: 0,
        maxU: Math.max(acc.maxU, chunk.bounds.maxU),
        maxV: Math.max(acc.maxV, chunk.bounds.maxV),
        maxHeightZ: Math.max(acc.maxHeightZ, chunk.bounds.maxHeightZ),
      }),
      { minU: Infinity, minV: Infinity, minZ: 0, maxU: -Infinity, maxV: -Infinity, maxHeightZ: 0 },
    );
    for (const [mode, detail] of [
      ['isometric', 'full'],
      ['isometric', 'coarse'],
      ['plan', 'full'],
    ] as const) {
      f.camera.setViewMode(mode);
      f.camera.fitBounds(bounds, { durationMs: 0, paddingCss: 8 });
      const points = Array.from({ length: sampleCount }, (_, sample) => {
        const item = scene.placements[(sample * 239) % scene.placements.length]!;
        const z = mode === 'isometric' ? offset[2] : 0;
        return {
          ...f,
          detail,
          ...projected(f.camera, item.u + offset[0], item.v + offset[1], z),
        };
      });
      for (const point of points) {
        pick(point);
      }
      const elapsed = new Float64Array(sampleCount);
      let hits = 0;
      for (let i = 0; i < sampleCount; i++) {
        const before = performance.now();
        const result = pick(points[i]!);
        elapsed[i] = performance.now() - before;
        hits += Number(result.kind === 'node');
      }
      if (expectHits === 'mostly') {
        expect(hits).toBeGreaterThan(sampleCount / 2);
      } else if (expectHits === 'none') {
        expect(hits).toBe(0);
      }
      const p95 = elapsed.sort()[Math.ceil(sampleCount * 0.95) - 1]!;
      console.info(
        `pick p95 | ${name} | ${mode}/${detail} | ${p95.toFixed(3)} ms | ${hits}/${sampleCount} hits`,
      );
      expect(p95).toBeLessThan(0.5);
    }
  }
}, 20_000);
