import { expect, it } from 'vitest';
import {
  compileWorldPack,
  createMaterialAtlas,
  createViewportCamera,
  Prisms,
  type AssemblyRequest,
  type AssemblyVariant,
  type Port,
  type SrgbColor,
  type WorldPack,
} from '../src/index.js';
import { buildFlatScene, packScene } from '../src/layout.js';

const SOURCE = { type: 'node', footprint: [3, 1], heightEnvelope: 3, ports: [] } as const;

function externalPack(): WorldPack {
  const ref = { assembly: 'shape/kit', variant: 'asymmetric' };
  const definition: AssemblyVariant = {
    id: ref.variant,
    stages: [
      {
        id: 'low',
        threshold: 1,
        boxes: [
          { min: [0, 0, 0], max: [0.25, 1, 0.5], material: 'red' },
          { min: [0.75, 0, 0.5], max: [1, 0.5, 1], material: 'red' },
        ],
      },
      {
        id: 'tall',
        threshold: 3,
        boxes: [{ min: [0, 0, 0], max: [1, 1, 1], material: 'red' }],
      },
    ],
    sizes: [
      {
        footprint: [3, 1],
        heightEnvelope: 2,
        ports: [{ id: 'in', side: 'uMin', u: 0, v: 1, z: 2 }],
      },
    ],
    coarseMaterial: 'red',
    planMaterial: 'red',
    channels: [
      { attribute: 'count', channel: 'stage' },
      { attribute: 'growth', channel: 'height' },
      { attribute: 'hue', channel: 'color' },
      { attribute: 'on', channel: 'indicator' },
    ],
  };
  return {
    ...Prisms,
    id: 'external',
    materials: {
      tileWidth: 1,
      tileHeight: 1,
      tiles: [{ id: 'red', albedo: Uint8Array.of(255, 0, 0, 255), masks: Uint8Array.of(0, 0) }],
    },
    assemblies: [{ id: ref.assembly, variants: [definition, { ...definition, id: 'other' }] }],
    node: ref,
    landmarkFallback: ref,
    landmarks: { alternate: { ...ref, variant: 'other' } },
  };
}

it('compiles each specimen into reproducible recipes, including an independently authored pack', () => {
  for (const [pack, count] of [
    [Prisms, 13],
    [externalPack(), 4],
  ] as const) {
    const world = compileWorldPack(pack);
    expect(world.specimens).toHaveLength(count);
    expect(new Set(world.specimens.map(({ id }) => id)).size).toBe(count);
    expect(world.specimens).toEqual(compileWorldPack(pack).specimens);
    for (const item of world.specimens) {
      for (const mode of ['isometric', 'plan'] as const) {
        for (const detail of ['full', 'coarse'] as const) {
          const result = world.resolve({
            source: { type: 'specimen', id: item.id, lit: false },
            view: { mode },
            detail,
            attributes: { count: 100, metric: 1, lit: true, on: true },
          });
          expect(result).toMatchObject({
            stage: item.stage,
            origin: item.origin,
            footprint: item.footprint,
            ports: item.ports,
            emissive: 0,
          });
          const triangles = result.parts.reduce(
            (sum, { template }) => sum + world.templates.get(template)!.indices.length / 3,
            0,
          );
          if (mode === 'plan') {
            expect(triangles).toBe(2);
            expect(result.silhouette).toEqual({ type: 'rectangle', footprint: item.footprint });
          } else if (detail === 'coarse') {
            expect(triangles).toBe(12);
            expect(result.silhouette).toMatchObject({ type: 'boxes', boxes: [expect.anything()] });
          }
        }
      }
    }
  }
});

it('resolves channels independently and selects the geometry of the requested view and detail', () => {
  const world = compileWorldPack(externalPack());
  const resolve = (overrides: Partial<AssemblyRequest> = {}) =>
    world.resolve({
      source: SOURCE,
      view: { mode: 'isometric' },
      ...overrides,
    });
  const a = resolve({ attributes: { count: 2, growth: 0.5, hue: '#FF0000', on: true } });
  expect(a).toMatchObject({
    stage: 'low',
    scale: [3, 1, 1.5],
    tint: [1, 0, 0],
    emissive: 1,
    ports: [],
  });
  expect(a.silhouette).toEqual({
    type: 'boxes',
    boxes: [
      { min: [0, 0, 0], max: [0.75, 1, 0.75] },
      { min: [2.25, 0, 0.75], max: [3, 0.5, 1.5] },
    ],
  });
  expect(resolve({ detail: 'coarse', attributes: { growth: 0.5 } }).silhouette).toEqual({
    type: 'boxes',
    boxes: [{ min: [0, 0, 0], max: [3, 1, 1.5] }],
  });
  for (const growth of [0, -5, 1e-50]) {
    expect(resolve({ attributes: { growth } })).toMatchObject({
      scale: [3, 1, 1],
      silhouette: { type: 'rectangle', footprint: [3, 1] },
    });
  }
  expect(resolve({ attributes: { growth: 2 } }).scale).toEqual([3, 1, 3]);
  const inherited = Object.assign(
    Object.create({ count: 10, hue: '#ffffff' }) as Record<string, number>,
    { growth: NaN },
  );
  expect(resolve({ attributes: inherited, appearance: { accent: '#0000ff' } })).toMatchObject({
    scale: [3, 1, 3],
    stage: 'low',
    tint: [0, 0, 1],
    emissive: 0,
  });
  expect(
    resolve({
      appearance: { accent: 'red' },
      attributes: { count: 3, growth: '1', on: 'true', hue: '#1' },
    }),
  ).toMatchObject({
    stage: 'tall',
    scale: [3, 1, 3],
    tint: Prisms.palettes.dark.accent.slice(0, 3),
    emissive: 0,
  });
  expect(resolve({ source: { ...SOURCE, type: 'landmark', kind: 'alternate' } }).variant).toBe(
    'other',
  );
  expect(resolve({ source: { ...SOURCE, type: 'landmark', kind: 'toString' } }).variant).toBe(
    'asymmetric',
  );
});

it('uses the ports from the snapshot, even an empty array or elevation above its Float32 envelope', () => {
  const world = compileWorldPack(Prisms);
  for (const offset of [-1e6, 1e6]) {
    const scene = buildFlatScene({ origin: { u: offset, v: -offset } });
    const wide = scene.nodes.find((node) => node.footprint?.[0] === 3)!;
    const placement = scene.placements.find(({ entityId }) => entityId === wide.id)!;
    const route = scene.edges.findIndex(
      ({ source, target }) => source.entityId === wide.id || target.entityId === wide.id,
    );
    const input = {
      ...scene,
      landmarks: scene.landmarks.map((landmark) => ({ ...landmark, ports: [] })),
    };
    const snapshot = packScene(input);
    const ports = snapshot.nodes.find(({ id }) => id === wide.id)!.ports;
    const plan = world.resolve({
      source: { ...SOURCE, ports },
      view: { mode: 'plan' },
      attributes: wide.attributes ?? {},
    });
    const port = plan.ports[0]!;
    expect(port).toMatchObject({ u: 0.5, v: 0, z: 0 });
    const points = scene.routes[route]!.points;
    expect(scene.edges[route]!.source.entityId === wide.id ? points[0] : points.at(-1)).toEqual({
      u: placement.u + port.u,
      v: placement.v + port.v,
    });
    expect(
      world.resolve({
        source: {
          ...SOURCE,
          type: 'landmark',
          kind: 'unknown',
          footprint: [3, 2],
          ports: snapshot.landmarks[0]!.ports,
        },
        view: { mode: 'plan' },
      }),
    ).toMatchObject({ variant: 'landmark', ports: [], footprint: [3, 2] });
  }
  const height = 1 + 2 ** -26;
  const port: Port = { id: ' ', side: 'uMax', u: 1, v: 0, z: height };
  const scene = buildFlatScene();
  const id = scene.landmarks[0]!.id;
  const worldPorts = packScene({
    ...scene,
    landmarks: scene.landmarks.map((item) =>
      item.id === id ? { ...item, footprint: [1, 1], ports: [port] } : item,
    ),
    placements: scene.placements.map((item) =>
      item.entityId === id ? { ...item, heightEnvelope: height, baseZ: 5 } : item,
    ),
  }).landmarks.find((item) => item.id === id)!.ports;
  for (const mode of ['isometric', 'plan'] as const) {
    const { ports } = world.resolve({
      source: {
        type: 'landmark',
        kind: 'unknown',
        footprint: [1, 1],
        heightEnvelope: Math.fround(height),
        ports: worldPorts,
      },
      view: { mode },
      attributes: { metric: 0 },
    });
    const camera = createViewportCamera({
      mode,
      widthCss: 128,
      heightCss: 128,
      zoom: 32,
      centerU: 1e6,
      centerV: -1e6,
    });
    const center = camera.project(1e6 + ports[0]!.u + 1 / 64, -1e6, 5 + ports[0]!.z, {
      x: 0,
      y: 0,
    });
    expect(center).toEqual(camera.project(1e6 + 1 + 1 / 64, -1e6, 5 + height, { x: 0, y: 0 }));
    expect(ports).toEqual([port]);
  }
});

it('rejects invalid declarations before delivering any catalog or templates', () => {
  const pack = externalPack();
  const assembly = pack.assemblies[0]!;
  const variant = assembly.variants[0]!;
  function compile(updated: Partial<AssemblyVariant>) {
    return compileWorldPack({
      ...pack,
      assemblies: [{ ...assembly, variants: [{ ...variant, ...updated }, assembly.variants[1]!] }],
    });
  }
  const low = variant.stages[0]!;
  const box = low.boxes[0]!;
  for (const [patch, error] of [
    [{ min: [0.500000001, 0, 0], max: [0.500000002, 1, 1] }, /Float32.*asymmetric.*low.*box 0/],
    [{ min: [NaN, 0, 0] }, /normalized box.*low/],
    [{ material: 'missing' }, /Unknown material.*missing.*low/],
  ] as const) {
    expect(() => compile({ stages: [{ ...low, boxes: [{ ...box, ...patch }] }] })).toThrow(error);
  }
  expect(() => compile({ stages: [{ ...low, boxes: [] }] })).toThrow(/nonempty.*low/);
  expect(() => compile({ stages: [low, { ...low, id: 'out-of-order' }] })).toThrow(
    /threshold.*out-of-order/,
  );
  expect(() =>
    compile({
      channels: [
        { channel: 'stage', attribute: 'a' },
        { channel: 'stage', attribute: 'b' },
      ],
    }),
  ).toThrow(/duplicate channel/);
  expect(() => compile({ sizes: [{ footprint: [1, 1], heightEnvelope: 2 ** 128 }] })).toThrow(
    /envelope.*asymmetric\/1×1/,
  );
  expect(() => compile({ sizes: [{ footprint: [1, 1], heightEnvelope: 1e-50 }] })).toThrow(
    /envelope.*1×1/,
  );
  expect(() => compile({ sizes: [{ footprint: [0xffffffff + 1, 1], heightEnvelope: 1 }] })).toThrow(
    /footprint/,
  );
  expect(() =>
    compile({
      sizes: [
        {
          footprint: [2, 1],
          heightEnvelope: 1,
          ports: [{ id: 'off-edge', side: 'uMax', u: 1, v: 0, z: 0 }],
        },
      ],
    }),
  ).toThrow(/port .*off-edge/);
  expect(() =>
    compileWorldPack({ ...pack, node: { assembly: 'missing', variant: 'missing' } }),
  ).toThrow(/Unknown variant/);
});

it('validates authored tables, variant assignments and renderable catalog heights before compiling', () => {
  const pack = externalPack();
  const assembly = pack.assemblies[0]!;
  const variant = assembly.variants[0]!;
  const size = { footprint: [1, 1], heightEnvelope: 3e38 } as const;
  const withSize = (input: (typeof variant.sizes)[number], stages = variant.stages): WorldPack => ({
    ...pack,
    assemblies: [
      { ...assembly, variants: [{ ...variant, sizes: [input], stages }, assembly.variants[1]!] },
    ],
  });
  const missing = null as unknown as WorldPack['node'];
  expect(() => compileWorldPack({ ...pack, node: missing })).toThrow(/Unknown variant.*node/);
  expect(() => compileWorldPack({ ...pack, landmarkFallback: missing })).toThrow(
    /Unknown variant.*fallback/,
  );
  expect(() => compileWorldPack({ ...pack, landmarks: { incomplete: missing } })).toThrow(
    /Unknown variant.*incomplete/,
  );
  expect(() => compileWorldPack(withSize({ ...size, ports: new Array<Port>(1) }))).toThrow(
    /Invalid row.*ports.*specimen/,
  );
  expect(() => compileWorldPack(withSize(size))).toThrow(/Projected height.*specimen/);
  const smallStage = [{ ...variant.stages[0]!, boxes: [variant.stages[0]!.boxes[0]!] }];
  const valid = compileWorldPack(withSize(size, smallStage));
  expect(
    valid.resolve({
      source: { type: 'specimen', id: valid.specimens[0]!.id },
      view: { mode: 'isometric' },
    }).scale[2],
  ).toBe(Math.fround(size.heightEnvelope));
  expect(() =>
    compileWorldPack(
      withSize(
        { ...size, ports: [{ id: 'too-high', side: 'uMin', u: 0, v: 0.5, z: 3e38 }] },
        smallStage,
      ),
    ),
  ).toThrow(/Projected height.*port "too-high"/);

  const world = compileWorldPack(pack);
  const source = { ...SOURCE, heightEnvelope: 3e38 };
  const attributes = { count: 10 };
  expect(() => world.resolve({ source, view: { mode: 'isometric' }, attributes })).toThrow(
    /Projected height.*tall/,
  );
  expect(
    world.resolve({
      source,
      view: { mode: 'isometric' },
      attributes: { ...attributes, growth: 0.5 },
    }).scale[2],
  ).toBe(Math.fround(Math.fround(3e38) * 0.5));
  expect(world.resolve({ source, view: { mode: 'plan' }, attributes }).scale[2]).toBe(1);
});

function linear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function luminance(color: SrgbColor | readonly number[]): number {
  return 0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);
}

it('keeps structural faces and guides legible on both fields, also in monochrome', () => {
  const world = compileWorldPack(Prisms);
  for (const theme of ['dark', 'light'] as const) {
    for (const monochrome of [false, true]) {
      const result = world.resolve({
        source: SOURCE,
        view: { mode: 'isometric', theme, monochrome, cellPitchCss: 12 },
        appearance: { accent: '#ff00cc' },
      });
      const { style } = result;
      const structural = result.parts.find(({ material }) => material === 'structure')!;
      for (const backdrop of [style.background, style.field]) {
        for (const brightness of [
          luminance(style.outline.color),
          luminance(style.hairline!.color),
          ...[0.4, 0.4 + 0.6 / Math.sqrt(6), 0.4 + 1.2 / Math.sqrt(6)].map(
            (light) => light * luminance(structural.tint),
          ),
        ]) {
          const background = luminance(backdrop);
          expect(
            (Math.max(background, brightness) + 0.05) / (Math.min(background, brightness) + 0.05),
          ).toBeGreaterThanOrEqual(3);
        }
      }
      if (monochrome) {
        for (const [r, g, b] of [result.tint, structural.tint, style.field, style.contact.color]) {
          expect(r).toBe(g);
          expect(r).toBe(b);
        }
      }
      expect(world.fieldStyle({ mode: 'isometric', cellPitchCss: 11.999 }).hairline).toBeNull();
      expect(world.fieldStyle({ mode: 'plan', cellPitchCss: 32 }).hairline).toBeNull();
    }
  }
});

it('keeps the atlas independent of 500 distinct tints, palettes and indicator states', () => {
  const pack = compileWorldPack(Prisms);
  const bytes = pack.atlas.albedo.slice();
  const masks = pack.atlas.masks.slice();
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const result = pack.resolve({
      source: SOURCE,
      view: { mode: 'plan', theme: i % 2 ? 'dark' : 'light' },
      appearance: { accent: '#' + (i * 5911).toString(16).padStart(6, '0') },
      attributes: { lit: i % 2 === 0 },
    });
    seen.add(result.tint.join());
  }
  expect(seen.size).toBe(500);
  expect(pack.atlas.albedo).toEqual(bytes);
  expect(pack.atlas.masks).toEqual(masks);
  expect(compileWorldPack(Prisms).atlas).toEqual(pack.atlas);
  for (const n of [1, 5, 500]) {
    const tiles = Array.from({ length: n }, (_, i) => ({
      ...Prisms.materials.tiles[0]!,
      id: String(i),
    }));
    const atlas = createMaterialAtlas({ ...Prisms.materials, tiles });
    expect(atlas.width * atlas.height).toBeLessThanOrEqual(64 * n * 2);
    expect(atlas.materials).toHaveLength(n);
  }
});
