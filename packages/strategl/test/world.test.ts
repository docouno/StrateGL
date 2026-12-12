import { expect, it } from 'vitest';
import { srgbToLinear } from '../src/color.js';
import {
  compileWorldPack,
  createViewportCamera,
  Prisms,
  type AssemblyRequest,
  type AssemblyVariant,
  type Port,
  type SrgbColor,
  type WorldPack,
} from '../src/index.js';
import { buildFlatScene, packScene, readAttribute } from '../src/layout.js';
import { createMaterialAtlas } from '../src/world/atlas.js';
import { captureWorldPack } from '../src/world/capture.js';

const SOURCE = { type: 'node', footprint: [3, 1], heightEnvelope: 3 } as const;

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

it('captures declared properties once and owns their values across a worker transfer', () => {
  const pack = structuredClone(Prisms);
  const node = pack.assemblies[0]!.variants[0]!;
  const channels = node.channels!;
  let reads = 0;
  Object.defineProperty(node, 'channels', {
    enumerable: false,
    get() {
      reads++;
      return channels;
    },
  });
  Object.defineProperty(channels[0], 'attribute', { enumerable: false });
  Object.defineProperty(node.sizes[0], 'ports', { enumerable: false });
  Object.defineProperty(node.stages[0]!.boxes, '0', { enumerable: false });
  Object.defineProperty(pack.materials.tiles[0], 'tintSource', { enumerable: false });
  Object.assign(node, { debug: () => 'host method' });
  Object.defineProperty(pack, 'extra', {
    enumerable: true,
    get() {
      throw new Error('Unrelated property read');
    },
  });

  const owned = captureWorldPack(pack);
  expect(reads).toBe(1);
  Object.assign(channels[0]!, { attribute: 'ignored' });
  Object.assign(node.stages[0]!.boxes[0]!.max, { 2: 0 });
  pack.materials.tiles[0]!.albedo.fill(0);
  pack.materials.tiles[0]!.masks.fill(0);
  const received = structuredClone(owned);
  expect(received).toStrictEqual(Prisms);
  expect(
    compileWorldPack(received).resolve({
      source: SOURCE,
      attributes: { metric: 1 },
      view: { mode: 'isometric' },
    }).stage,
  ).toBe('stage-6');
});

it('reads landmark names as dictionary keys and ignores inherited variant fields', () => {
  const pack = externalPack();
  const variant = pack.assemblies[0]!.variants[0]!;
  Reflect.deleteProperty(variant, 'channels');
  Object.setPrototypeOf(variant, { channels: [{ channel: 'stage', attribute: 'count' }] });
  const landmarks = { ['__proto__']: pack.node, alternate: pack.landmarks!.alternate! };
  Object.defineProperty(landmarks, 'ignored', { value: null });
  const input = { ...pack, landmarks };
  const expected = compileWorldPack(input);
  const received = compileWorldPack(structuredClone(captureWorldPack(input)));
  expect(received.specimens).toEqual(expected.specimens);
  const request: AssemblyRequest = {
    source: SOURCE,
    attributes: { count: 10 },
    view: { mode: 'isometric' },
  };
  expect(received.resolve(request)).toEqual(expected.resolve(request));
});

it('does not make invalid WorldPack declarations valid during capture', () => {
  for (const corrupt of [
    (pack: WorldPack) =>
      Object.defineProperty(pack.assemblies[0]!.variants[0], 'channels', {
        value: null,
        enumerable: false,
      }),
    (pack: WorldPack) => Object.assign(pack, { node: Object.create(pack.node) as object }),
    (pack: WorldPack) => Object.assign(pack, { landmarks: [] }),
    (pack: WorldPack) => Object.assign(pack.landmarks!.alternate!, { variant: 'missing' }),
    (pack: WorldPack) => Object.assign(pack.assemblies[0]!.variants[1]!, { id: pack.node.variant }),
    (pack: WorldPack) =>
      Object.assign(pack.materials.tiles[0]!, {
        albedo: new Uint8ClampedArray([255, 0, 0, 255]),
      }),
    (pack: WorldPack) => Reflect.deleteProperty(pack.assemblies, 0),
    (pack: WorldPack) =>
      Object.assign(pack.assemblies[0]!.variants[0]!.stages[0]!, {
        threshold: NaN,
      }),
  ]) {
    const pack = externalPack();
    corrupt(pack);
    expect(() => compileWorldPack(pack)).toThrow(RangeError);
    expect(() => compileWorldPack(structuredClone(captureWorldPack(pack)))).toThrow(RangeError);
  }
});

it('compiles each specimen into reproducible recipes, roles, and authored ports', () => {
  for (const [pack, count] of [
    [Prisms, 13],
    [externalPack(), 4],
  ] as const) {
    const world = compileWorldPack(pack);
    expect(world.specimens).toHaveLength(count);
    expect(new Set(world.specimens.map(({ id }) => id)).size).toBe(count);
    expect(world.specimens).toEqual(compileWorldPack(pack).specimens);
    for (const item of world.specimens) {
      expect(item.id.startsWith('[')).toBe(false);
      for (const mode of ['isometric', 'plan'] as const) {
        for (const detail of ['full', 'coarse'] as const) {
          const litOff = world.resolve({
            source: { type: 'specimen', id: item.id, lit: false },
            view: { mode },
            detail,
            attributes: { count: 100, metric: 1, lit: true, on: true },
          });
          expect(litOff).toMatchObject({
            stage: item.stage,
            origin: item.origin,
            footprint: item.footprint,
            emissive: 0,
          });
          const litOn = world.resolve({
            source: { type: 'specimen', id: item.id, lit: true },
            view: { mode },
            detail,
            attributes: { count: 0, metric: 0, lit: false, on: false },
          });
          expect(litOn.emissive).toBe(1);
          const litDefault = world.resolve({
            source: { type: 'specimen', id: item.id },
            view: { mode },
            detail,
          });
          expect(litDefault.emissive).toBe(0);
          const litInherited = world.resolve({
            source: { type: 'specimen', id: item.id },
            view: { mode },
            detail,
            attributes: { lit: true, on: true },
          });
          expect(litInherited.emissive).toBe(1);

          const triangles = litOff.parts.reduce(
            (sum, { template }) => sum + world.templates.get(template)!.indices.length / 3,
            0,
          );
          if (mode === 'plan') {
            expect(triangles).toBe(2);
            expect(litOff.silhouette).toEqual({ type: 'rectangle', footprint: item.footprint });
          } else if (detail === 'coarse') {
            expect(triangles).toBe(12);
            expect(litOff.silhouette).toMatchObject({
              type: 'boxes',
              boxes: [expect.anything()],
            });
          } else if (pack === Prisms) {
            expect(triangles).toBe(36);
            expect(litOff.silhouette).toMatchObject({
              type: 'boxes',
              boxes: [expect.anything(), expect.anything(), expect.anything()],
            });
          }
        }
      }
    }
  }

  const prisms = compileWorldPack(Prisms);
  const unitNodes = prisms.specimens.filter(
    (item) => item.roles.includes('node') && item.footprint[0] === 1,
  );
  const wideNodes = prisms.specimens.filter(
    (item) => item.roles.includes('node') && item.footprint[0] === 3,
  );
  expect(unitNodes).toHaveLength(6);
  expect(wideNodes).toHaveLength(6);
  for (const item of [...unitNodes, ...wideNodes]) {
    expect(item.roles).toEqual(['node']);
    expect(item.landmarkKinds).toEqual([]);
    expect(item.ports).toEqual([{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }]);
  }
  const fallbackSpecimens = prisms.specimens.filter((item) =>
    item.roles.includes('landmarkFallback'),
  );
  expect(fallbackSpecimens).toHaveLength(1);
  expect(fallbackSpecimens[0]).toMatchObject({
    footprint: [3, 2],
    roles: ['landmarkFallback'],
    landmarkKinds: [],
    ports: [],
  });

  const external = compileWorldPack(externalPack());
  const defaultSpecimens = external.specimens.filter((item) => item.variant === 'asymmetric');
  const alternateSpecimens = external.specimens.filter((item) => item.variant === 'other');
  expect(defaultSpecimens[0]).toMatchObject({
    id: 'shape%2Fkit/asymmetric/low/3/1',
    roles: ['node', 'landmarkFallback'],
    landmarkKinds: [],
  });
  expect(alternateSpecimens[0]).toMatchObject({
    roles: ['landmark'],
    landmarkKinds: ['alternate'],
  });
});

it('grows Prisms monotonically across six stages and drives lit without touching string state', () => {
  const prisms = compileWorldPack(Prisms);
  const heights: number[] = [];
  for (let i = 0; i < 6; i++) {
    const resolved = prisms.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 2 },
      view: { mode: 'isometric' },
      attributes: { metric: i / 6, lit: i % 2 === 1 },
    });
    expect(resolved.stage).toBe(`stage-${i + 1}`);
    expect(resolved.emissive).toBe(i % 2);
    expect(resolved.silhouette.type).toBe('boxes');
    if (resolved.silhouette.type === 'boxes') {
      const top = Math.max(...resolved.silhouette.boxes.map(({ max }) => max[2]));
      heights.push(top);
    }
  }
  for (let i = 1; i < heights.length; i++) {
    expect(heights[i]!).toBeGreaterThan(heights[i - 1]!);
  }
  const fallback = prisms.resolve({
    source: { type: 'landmark', kind: 'unknown', footprint: [3, 2], heightEnvelope: 1 },
    view: { mode: 'isometric' },
    attributes: { state: 'busy' },
  });
  expect(fallback.emissive).toBe(0);
  expect(
    prisms.resolve({
      source: { type: 'landmark', kind: 'unknown', footprint: [3, 2], heightEnvelope: 1 },
      view: { mode: 'isometric' },
      attributes: { state: 'busy', lit: true },
    }).emissive,
  ).toBe(1);
});

it('resolves channels independently, prioritizes mapped color over container override, and handles edge values', () => {
  const world = compileWorldPack(externalPack());
  const resolve = (overrides: Partial<AssemblyRequest> = {}) =>
    world.resolve({
      source: SOURCE,
      view: { mode: 'isometric' },
      ...overrides,
    });
  // Mapped color channel wins over valid container appearance override.
  const a = resolve({
    attributes: { count: 2, growth: 0.5, hue: '#FF0000', on: true },
    appearance: { accent: '#00FF00' },
  });
  expect(a).toMatchObject({
    stage: 'low',
    scale: [3, 1, 1.5],
    accent: [1, 0, 0],
    emissive: 1,
  });
  expect(a.silhouette).toEqual({
    type: 'boxes',
    boxes: [
      { min: [0, 0, 0], max: [0.75, 1, 0.75] },
      { min: [2.25, 0, 0.75], max: [3, 0.5, 1.5] },
    ],
  });
  // Invalid mapped color falls through to valid container appearance override.
  expect(
    resolve({
      attributes: { hue: 'not-hex' },
      appearance: { accent: '#0000ff' },
    }).accent,
  ).toEqual([0, 0, 1]);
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
  const inheritedAppearance = Object.create({ accent: '#ff00ff' }) as { accent?: string };
  expect(resolve({ attributes: inherited, appearance: inheritedAppearance })).toMatchObject({
    scale: [3, 1, 3],
    stage: 'low',
    accent: Prisms.palettes.dark.accent.slice(0, 3),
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
    accent: Prisms.palettes.dark.accent.slice(0, 3),
    emissive: 0,
  });
  expect(resolve({ source: { ...SOURCE, type: 'landmark', kind: 'alternate' } }).variant).toBe(
    'other',
  );
  expect(resolve({ source: { ...SOURCE, type: 'landmark', kind: 'toString' } }).variant).toBe(
    'asymmetric',
  );
  expect(readAttribute(null as unknown as undefined, 'count')).toBeUndefined();
  expect(readAttribute([] as unknown as undefined, 'length')).toBeUndefined();
  expect(readAttribute(new Date() as unknown as undefined, 'getTime')).toBeUndefined();
});

it('aligns snapshot ports and resolved placed recipes without injecting authored ports', () => {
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
      source: SOURCE,
      view: { mode: 'plan' },
      attributes: wide.attributes ?? {},
    });
    expect(plan).toMatchObject({ footprint: [3, 1], scale: [3, 1, 1] });
    const port = ports[0]!;
    expect(port).toMatchObject({ u: 0.5, v: 0, z: 0 });
    const points = scene.routes[route]!.points;
    expect(scene.edges[route]!.source.entityId === wide.id ? points[0] : points.at(-1)).toEqual({
      u: placement.u + port.u,
      v: placement.v + port.v,
    });
    expect(snapshot.landmarks[0]!.ports).toEqual([]);
    expect(
      world.resolve({
        source: {
          type: 'landmark',
          kind: 'unknown',
          footprint: [3, 2],
          heightEnvelope: 3,
        },
        view: { mode: 'plan' },
      }),
    ).toMatchObject({ variant: 'landmark', footprint: [3, 2] });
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
    const resolved = world.resolve({
      source: {
        type: 'landmark',
        kind: 'unknown',
        footprint: [1, 1],
        heightEnvelope: Math.fround(height),
      },
      view: { mode },
      attributes: { metric: 0 },
    });
    expect(resolved.variant).toBe('landmark');
    const camera = createViewportCamera({
      mode,
      widthCss: 128,
      heightCss: 128,
      zoom: 32,
      centerU: 1e6,
      centerV: -1e6,
    });
    const center = camera.project(1e6 + worldPorts[0]!.u + 1 / 64, -1e6, 5 + worldPorts[0]!.z, {
      x: 0,
      y: 0,
    });
    expect(center).toEqual(camera.project(1e6 + 1 + 1 / 64, -1e6, 5 + height, { x: 0, y: 0 }));
    expect(worldPorts).toEqual([port]);
  }
});

it('prevents delimiter collisions, isolates independent packs, and freezes exported catalogs', () => {
  const base = externalPack();
  const variant = base.assemblies[0]!.variants[0]!;
  const colliding = compileWorldPack({
    ...base,
    assemblies: [
      { id: 'a/b', variants: [{ ...variant, id: 'c' }] },
      { id: 'a', variants: [{ ...variant, id: 'b/c' }] },
    ],
    node: { assembly: 'a/b', variant: 'c' },
    landmarkFallback: { assembly: 'a', variant: 'b/c' },
    landmarks: {},
  });
  expect(colliding.specimens).toHaveLength(4);
  expect(new Set(colliding.specimens.map((s) => s.id)).size).toBe(4);
  expect(colliding.specimens.map((s) => s.id)).toContain('a%2Fb/c/low/3/1');
  expect(colliding.specimens.map((s) => s.id)).toContain('a/b%2Fc/low/3/1');

  // Independent packs with identical local IDs and input mutation after compile do not interfere.
  const mutableAlbedo = Uint8Array.of(255, 0, 0, 255);
  const mutablePalette: SrgbColor = [0.2, 0.4, 0.6, 1];
  const mutablePack: WorldPack = {
    ...base,
    id: 'shared-name',
    palettes: {
      dark: { ...Prisms.palettes.dark, accent: mutablePalette },
      light: { ...Prisms.palettes.light },
    },
    materials: {
      tileWidth: 1,
      tileHeight: 1,
      tiles: [{ id: 'red', albedo: mutableAlbedo, masks: Uint8Array.of(0, 0) }],
    },
  };
  const first = compileWorldPack(mutablePack);
  const second = compileWorldPack({ ...base, id: 'shared-name' });
  mutableAlbedo[0] = 0;
  (mutablePalette as unknown as number[])[0] = 0.9;
  expect(first.atlas.albedo[0]).toBe(255);
  expect(first.resolve({ source: SOURCE, view: { mode: 'plan' } }).accent).toEqual([0.2, 0.4, 0.6]);
  expect(second.resolve({ source: SOURCE, view: { mode: 'plan' } }).accent).toEqual(
    Prisms.palettes.dark.accent.slice(0, 3),
  );

  // Built-in Prisms and compiled pack/atlas/templates/catalog/styles are frozen against runtime mutation.
  expect(Object.isFrozen(Prisms)).toBe(true);
  expect(Object.isFrozen(Prisms.palettes.dark.background)).toBe(true);
  const prisms = compileWorldPack(Prisms);
  const item = prisms.specimens[0]!;
  expect(Object.isFrozen(prisms)).toBe(true);
  expect(Object.isFrozen(prisms.atlas)).toBe(true);
  expect(Object.isFrozen(prisms.atlas.materials)).toBe(true);
  expect(Object.isFrozen(prisms.atlas.materials[0])).toBe(true);
  expect(Object.isFrozen(prisms.templates.values().next().value)).toBe(true);
  expect(Object.isFrozen(prisms.specimens)).toBe(true);
  expect(Object.isFrozen(item)).toBe(true);
  expect(Object.isFrozen(item.footprint)).toBe(true);
  expect(Object.isFrozen(item.ports)).toBe(true);
  expect(Object.isFrozen(item.ports[0])).toBe(true);
  expect(Object.isFrozen(item.roles)).toBe(true);
  const style = prisms.fieldStyle({ mode: 'isometric', cellPitchCss: 24 });
  expect(Object.isFrozen(style)).toBe(true);
  expect(Object.isFrozen(style.outline.color)).toBe(true);
  expect(() => {
    (item.footprint as unknown as number[])[0] = 999;
  }).toThrow(TypeError);
  expect(() => {
    (item.ports[0] as unknown as { u: number }).u = 777;
  }).toThrow(TypeError);
});

it('rejects invalid declarations, atlas inputs, and runtime resolve/fieldStyle arguments with RangeError', () => {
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
  expect(() => compile({ stages: [{ ...low, boxes: new Array(1) }] })).toThrow(RangeError);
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
  expect(() =>
    compile({ channels: null as unknown as NonNullable<AssemblyVariant['channels']> }),
  ).toThrow(RangeError);
  expect(() => compile({ coarseMaterial: 'missing' })).toThrow(/Unknown material.*missing/);
  expect(() => compile({ planMaterial: 'missing' })).toThrow(/Unknown material.*missing/);
  expect(() => compile({ sizes: [{ footprint: [1, 1], heightEnvelope: 2 ** 128 }] })).toThrow(
    /envelope.*asymmetric\/1×1/,
  );
  expect(() => compile({ sizes: [{ footprint: [1, 1], heightEnvelope: 2 ** 32 + 1 }] })).toThrow(
    /envelope.*asymmetric\/1×1/,
  );
  expect(() => compile({ sizes: [{ footprint: [1, 1], heightEnvelope: 1e-50 }] })).toThrow(
    /envelope.*1×1/,
  );
  expect(() => compile({ sizes: [{ footprint: [1.5, 1], heightEnvelope: 1 }] })).toThrow(
    /footprint/,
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
  ).toThrow(RangeError);
  expect(() =>
    compile({
      sizes: [
        {
          footprint: [1, 1],
          heightEnvelope: 1,
          ports: [{ id: 'too-tall', side: 'uMin', u: 0, v: 0, z: 1.5 }],
        },
      ],
    }),
  ).toThrow(/height of port "too-tall"/);
  expect(() =>
    compile({
      sizes: [
        {
          footprint: [1, 1],
          heightEnvelope: 1,
          ports: [{ id: '', side: 'uMin', u: 0, v: 0, z: 0 }],
        },
      ],
    }),
  ).toThrow(/port\.id of specimen/);
  expect(() =>
    compile({
      sizes: [{ footprint: [1, 1], heightEnvelope: 1, ports: new Array<Port>(1) }],
    }),
  ).toThrow(RangeError);
  expect(() =>
    compile({
      sizes: [{ footprint: [1, 1], heightEnvelope: 1, ports: null as unknown as Port[] }],
    }),
  ).toThrow(RangeError);
  expect(() =>
    compile({
      sizes: [
        {
          footprint: [1, 1],
          heightEnvelope: 1,
          ports: [Object.create({ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }) as Port],
        },
      ],
    }),
  ).toThrow(RangeError);
  expect(() =>
    compile({
      sizes: [
        {
          footprint: [1, 1],
          heightEnvelope: 1,
          ports: [
            Object.assign([], { id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }) as unknown as Port,
          ],
        },
      ],
    }),
  ).toThrow(RangeError);
  expect(() =>
    compile({
      sizes: [
        {
          footprint: [1, 1],
          heightEnvelope: 1,
          ports: [{ id: Object.create(null) as string, side: 'vMin', u: 0.5, v: 0, z: 0 }],
        },
      ],
    }),
  ).toThrow(RangeError);

  const missing = null as unknown as WorldPack['node'];
  expect(() => compileWorldPack(null as unknown as WorldPack)).toThrow(RangeError);
  expect(() =>
    compileWorldPack({ ...pack, node: { assembly: 'missing', variant: 'missing' } }),
  ).toThrow(/Unknown variant/);
  expect(() => compileWorldPack({ ...pack, node: missing })).toThrow(/Unknown variant.*node/);
  expect(() =>
    compileWorldPack({ ...pack, node: Object.create(pack.node) as WorldPack['node'] }),
  ).toThrow(RangeError);
  expect(() =>
    compileWorldPack({
      ...pack,
      node: { assembly: { toJSON: () => 'shape/kit' } as unknown as string, variant: 'asymmetric' },
    }),
  ).toThrow(RangeError);
  expect(() => compileWorldPack({ ...pack, landmarkFallback: missing })).toThrow(
    /Unknown variant.*fallback/,
  );
  expect(() => compileWorldPack({ ...pack, landmarks: { incomplete: missing } })).toThrow(
    /Unknown variant.*incomplete/,
  );
  expect(() =>
    compileWorldPack({
      ...pack,
      landmarks: 123 as unknown as NonNullable<WorldPack['landmarks']>,
    }),
  ).toThrow(RangeError);
  expect(() =>
    compileWorldPack({
      ...pack,
      palettes: {
        ...pack.palettes,
        dark: { ...pack.palettes.dark, hairline: [1, 1, 1, 0.5] },
      },
    }),
  ).toThrow(/alpha must be 1/);
  expect(() =>
    compileWorldPack({
      ...pack,
      palettes: Object.create(pack.palettes) as WorldPack['palettes'],
    }),
  ).toThrow(RangeError);
  expect(() =>
    compileWorldPack({
      ...pack,
      field: {
        ...pack.field,
        hairline: { ...pack.field.hairline, modes: null as unknown as readonly ['isometric'] },
      },
    }),
  ).toThrow(RangeError);
  expect(() =>
    compileWorldPack({
      ...pack,
      field: { ...pack.field, contact: { widthCss: 1, radiusWorld: 0 } },
    }),
  ).toThrow(/radiusWorld/);
  expect(() =>
    compileWorldPack({
      ...pack,
      materials: {
        ...pack.materials,
        tiles: [{ ...pack.materials.tiles[0]!, tintSource: 'bogus' as 'accent' }],
      },
    }),
  ).toThrow(/tintSource/);

  // Internal createMaterialAtlas validation.
  expect(() =>
    createMaterialAtlas({
      tileWidth: 1,
      tileHeight: 1,
      tiles: [{ id: 'a', albedo: Uint8Array.of(255, 255, 255, 254), masks: Uint8Array.of(0, 0) }],
    }),
  ).toThrow(/opaque/);
  expect(() =>
    createMaterialAtlas({
      tileWidth: 1,
      tileHeight: 1,
      tiles: [
        {
          id: 'a',
          albedo: new Uint8ClampedArray(4) as unknown as Uint8Array,
          masks: Uint8Array.of(0, 0),
        },
      ],
    }),
  ).toThrow(RangeError);
  expect(() => createMaterialAtlas({ tileWidth: 0, tileHeight: 1, tiles: [] })).toThrow(RangeError);

  // Runtime resolve() and fieldStyle() validation.
  const world = compileWorldPack(pack);
  expect(() =>
    world.resolve({ source: { type: 'specimen', id: 'missing' }, view: { mode: 'plan' } }),
  ).toThrow(/Unknown specimen/);
  expect(() =>
    world.resolve({
      source: { type: 'specimen', id: world.specimens[0]!.id, lit: 'yes' as unknown as boolean },
      view: { mode: 'plan' },
    }),
  ).toThrow(/lit/);
  expect(() => world.resolve({ source: SOURCE, view: { mode: 'bogus' as 'plan' } })).toThrow(
    /view mode/,
  );
  expect(() =>
    world.resolve({ source: SOURCE, view: { mode: 'plan', theme: 'toString' as 'dark' } }),
  ).toThrow(/view theme/);
  expect(() =>
    world.resolve({
      source: SOURCE,
      view: { mode: 'plan', monochrome: 'yes' as unknown as boolean },
    }),
  ).toThrow(/monochrome/);
  expect(() => world.fieldStyle({ mode: 'isometric', cellPitchCss: Number.NaN })).toThrow(
    /cellPitchCss/,
  );
  expect(() => world.fieldStyle({ mode: 'isometric', cellPitchCss: -1 })).toThrow(/cellPitchCss/);
  expect(() =>
    world.resolve({
      source: { ...SOURCE, type: 'bogus' as 'node' },
      view: { mode: 'plan' },
    }),
  ).toThrow(/source type/);
  expect(() =>
    world.resolve({
      source: { type: 'landmark', kind: '', footprint: [1, 1], heightEnvelope: 1 },
      view: { mode: 'plan' },
    }),
  ).toThrow(/landmark kind/);
  expect(() =>
    world.resolve({ source: SOURCE, view: { mode: 'plan' }, detail: 'bogus' as 'full' }),
  ).toThrow(/detail/);
  expect(() =>
    world.resolve({
      source: SOURCE,
      view: { mode: 'plan' },
      attributes: null as unknown as Record<string, number>,
    }),
  ).toThrow(/attributes/);
  for (const nonPlain of [[], new Date(), new Map()]) {
    expect(() =>
      world.resolve({
        source: SOURCE,
        view: { mode: 'plan' },
        attributes: nonPlain as unknown as Record<string, number>,
      }),
    ).toThrow(RangeError);
  }
  const dateView = Object.assign(new Date(), { mode: 'plan' as const });
  expect(() => world.resolve({ source: SOURCE, view: dateView })).toThrow(RangeError);
  expect(() => world.fieldStyle(dateView)).toThrow(RangeError);
  for (const badAppearance of ['#ff0000', null, []]) {
    expect(() =>
      world.resolve({
        source: SOURCE,
        view: { mode: 'plan' },
        appearance: badAppearance as unknown as NonNullable<AssemblyRequest['appearance']>,
      }),
    ).toThrow(RangeError);
  }
  const nullProto = Object.create(null) as unknown;
  expect(() => compileWorldPack({ ...pack, id: nullProto as string })).toThrow(RangeError);
  expect(() => world.resolve({ source: SOURCE, view: { mode: nullProto as 'plan' } })).toThrow(
    RangeError,
  );
  expect(() =>
    world.resolve({ source: SOURCE, view: { mode: 'plan' }, detail: nullProto as 'full' }),
  ).toThrow(RangeError);
  expect(() => world.fieldStyle({ mode: 'isometric', cellPitchCss: nullProto as number })).toThrow(
    RangeError,
  );
  expect(() =>
    world.resolve({
      source: { type: 'specimen', id: nullProto as string },
      view: { mode: 'plan' },
    }),
  ).toThrow(RangeError);

  // Single-pass material compilation: pack.materials.tiles getter is read once.
  let tileReads = 0;
  const getterPack: WorldPack = {
    ...pack,
    materials: {
      tileWidth: 1,
      tileHeight: 1,
      get tiles() {
        tileReads++;
        return [
          {
            id: 'red',
            albedo: Uint8Array.of(255, 0, 0, 255),
            masks: Uint8Array.of(0, 0),
            tintSource: tileReads === 1 ? ('outline' as const) : ('accent' as const),
          },
        ];
      },
    },
  };
  const singlePass = compileWorldPack(getterPack);
  expect(tileReads).toBe(1);
  expect(
    singlePass.resolve({
      source: SOURCE,
      view: { mode: 'plan' },
      appearance: { accent: '#00ff00' },
    }).parts[0]!.tint,
  ).toEqual(singlePass.fieldStyle({ mode: 'plan' }).outline.color.slice(0, 3));
  expect(() =>
    world.resolve({
      source: { ...SOURCE, heightEnvelope: -1 },
      view: { mode: 'isometric' },
    }),
  ).toThrow(/envelope/);
  expect(() =>
    world.resolve({
      source: { ...SOURCE, heightEnvelope: 2 ** 32 + 1 },
      view: { mode: 'isometric' },
    }),
  ).toThrow(/envelope/);

  // Negative zero is normalized to positive zero.
  const negZeroPack = compileWorldPack({
    ...pack,
    palettes: {
      dark: { ...pack.palettes.dark, background: [-0, 0, 0, 1] },
      light: pack.palettes.light,
    },
    assemblies: [
      {
        id: 'zero',
        variants: [
          {
            ...variant,
            id: 'v',
            sizes: [
              {
                footprint: [1, 1],
                heightEnvelope: 1,
                ports: [{ id: 'p', side: 'vMin', u: -0, v: -0, z: -0 }],
              },
            ],
            stages: [
              {
                id: 's',
                threshold: -0,
                boxes: [{ min: [-0, -0, -0], max: [1, 1, 1], material: 'red' }],
              },
            ],
          },
        ],
      },
    ],
    node: { assembly: 'zero', variant: 'v' },
    landmarkFallback: { assembly: 'zero', variant: 'v' },
    landmarks: {},
  });
  expect(Object.is(negZeroPack.fieldStyle({ mode: 'plan' }).background[0], 0)).toBe(true);
  expect(Object.is(negZeroPack.specimens[0]!.ports[0]!.z, 0)).toBe(true);
});

function luminanceFromSrgb(color: SrgbColor | readonly number[]): number {
  return (
    0.2126 * srgbToLinear(color[0]) +
    0.7152 * srgbToLinear(color[1]) +
    0.0722 * srgbToLinear(color[2])
  );
}

it('keeps structural faces and guides >= 3:1 against both fields using actual atlas bytes, including monochrome', () => {
  const world = compileWorldPack(Prisms);
  const { width, albedo, masks, materials } = world.atlas;
  const materialCorner = (id: string) => {
    const region = materials.find((entry) => entry.id === id)!;
    const pixel = region.y * width + region.x;
    return {
      albedoLinear: [
        srgbToLinear(albedo[pixel * 4]! / 255),
        srgbToLinear(albedo[pixel * 4 + 1]! / 255),
        srgbToLinear(albedo[pixel * 4 + 2]! / 255),
      ] as const,
      tintMask: masks[pixel * 2]! / 255,
    };
  };
  const visibleLightFactors = [0.4, 0.4 + 0.6 / Math.sqrt(6), 0.4 + 1.2 / Math.sqrt(6)];

  for (const theme of ['dark', 'light'] as const) {
    for (const monochrome of [false, true]) {
      const view = { mode: 'isometric' as const, theme, monochrome };
      const style = world.fieldStyle({ ...view, cellPitchCss: 12 });
      const full = world.resolve({
        source: SOURCE,
        view,
        detail: 'full',
        appearance: { accent: '#ff00cc' },
      });
      const coarse = world.resolve({
        source: SOURCE,
        view,
        detail: 'coarse',
        appearance: { accent: '#ff00cc' },
      });
      const structuralParts = [
        full.parts.find(({ material }) => material === 'structure')!,
        coarse.parts.find(({ material }) => material === 'indicator')!,
      ];
      for (const backdrop of [style.background, style.field]) {
        const bgLum = luminanceFromSrgb(backdrop);
        const faceLuminances = structuralParts.flatMap((part) => {
          const texel = materialCorner(part.material);
          const linearTint = part.tint.map(srgbToLinear);
          const baseLum =
            0.2126 *
              (texel.albedoLinear[0] * (1 - texel.tintMask) +
                texel.albedoLinear[0] * linearTint[0]! * texel.tintMask) +
            0.7152 *
              (texel.albedoLinear[1] * (1 - texel.tintMask) +
                texel.albedoLinear[1] * linearTint[1]! * texel.tintMask) +
            0.0722 *
              (texel.albedoLinear[2] * (1 - texel.tintMask) +
                texel.albedoLinear[2] * linearTint[2]! * texel.tintMask);
          return visibleLightFactors.map((light) => light * baseLum);
        });
        for (const brightness of [
          luminanceFromSrgb(style.outline.color),
          luminanceFromSrgb(style.hairline!.color),
          ...faceLuminances,
        ]) {
          expect(
            (Math.max(bgLum, brightness) + 0.05) / (Math.min(bgLum, brightness) + 0.05),
          ).toBeGreaterThanOrEqual(3);
        }
      }
      if (monochrome) {
        for (const [r, g, b] of [
          full.accent,
          ...full.parts.map((part) => part.tint),
          style.background,
          style.field,
          style.outline.color,
          style.hairline!.color,
          style.contact.color,
        ]) {
          expect(r).toBe(g);
          expect(r).toBe(b);
        }
      }
      expect(world.fieldStyle({ ...view, cellPitchCss: 11.999 }).hairline).toBeNull();
      expect(
        world.fieldStyle({ mode: 'plan', theme, monochrome, cellPitchCss: 32 }).hairline,
      ).toBeNull();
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
    seen.add(result.accent.join());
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
