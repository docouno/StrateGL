import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { AssemblyPoint, WorldPack } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

test('uses the same WebGL backend for an external asymmetric pack and its CPU silhouette', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const { api, backend, ready, ...lab } = window.renderLab;
    await ready;
    const variant = { assembly: 'split', variant: 'towers' };
    const custom: WorldPack = {
      ...api.Prisms,
      id: 'outside',
      materials: {
        tileWidth: 1,
        tileHeight: 1,
        tiles: [{ id: 'red', albedo: Uint8Array.of(255, 0, 0, 255), masks: Uint8Array.of(0, 0) }],
      },
      node: variant,
      landmarkFallback: variant,
      assemblies: [
        {
          id: 'split',
          variants: [
            {
              id: variant.variant,
              coarseMaterial: 'red',
              planMaterial: 'red',
              sizes: [
                {
                  footprint: [3, 1],
                  heightEnvelope: 0.6,
                  ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
                },
              ],
              stages: [
                {
                  id: 'one',
                  threshold: 0,
                  boxes: [
                    { min: [0, 0, 0], max: [0.23, 1, 1], material: 'red' },
                    { min: [0.77, 0, 0], max: [1, 0.8, 0.7], material: 'red' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const pack = api.compileWorldPack(custom);
    lab.registerWorld(pack);
    const draws = [];
    for (const [index, [view, detail]] of (
      [
        ['isometric', 'full'],
        ['isometric', 'coarse'],
        ['plan', 'full'],
      ] as const
    ).entries()) {
      const result = pack.resolve({
        source: { type: 'specimen', id: pack.specimens[0]!.id },
        detail,
        view: { mode: view, monochrome: true },
      });
      const offset = index % 2 === 0 ? 1e6 : -1e6;
      backend.setChunk('model', {
        ...lab.chunk(lab.assemblyVolumes(result, view), offset, -offset),
        geometryRevision: index,
      });
      const camera = lab.camera(view, view === 'plan' ? 32 : 48, offset + 1.5, -offset + 0.5);
      backend.draw(lab.frame(camera, ['model']));

      const project = (u: number, v: number, z: number) => {
        const p = camera.project(offset + u, -offset + v, z, { x: 0, y: 0 });
        return { x: Math.floor(p.x), y: Math.floor(p.y) };
      };
      const points =
        view === 'plan'
          ? [project(1.5, 0.5, 0), project(2.94, 0.5, 0), project(3.06, 0.5, 0)]
          : [project(1.5, 0.5, 0.6), project(0.35, 0.45, 0.6), project(0, -0.5, 0.6)];
      const hits = points.map(({ x, y }) => {
        const at = camera.unproject(x + 0.5, y + 0.5, 0, { u: 0, v: 0, z: 0 });
        const u = at.u - offset;
        const v = at.v + offset;
        if (result.silhouette.type === 'rectangle') {
          return u >= 0 && u <= result.footprint[0] && v >= 0 && v <= result.footprint[1];
        }
        const { u: alongU, v: alongV } = camera.unproject(x + 0.5, y + 0.5, 1, {
          u: 0,
          v: 0,
          z: 0,
        });
        return result.silhouette.boxes.some(({ min, max }) => {
          const enter = Math.max(
            min[2],
            (min[0] - u) / (alongU - at.u),
            (min[1] - v) / (alongV - at.v),
          );
          const exit = Math.min(
            max[2],
            (max[0] - u) / (alongU - at.u),
            (max[1] - v) / (alongV - at.v),
          );
          return enter <= exit;
        });
      });
      draws.push({ hits, colors: points.map(({ x, y }) => lab.pixel(x, y)), ports: result.ports });
    }
    return draws;
  });
  expect(proof.map(({ hits }) => hits)).toEqual([
    [false, true, false],
    [true, true, false],
    [true, true, false],
  ]);
  for (const { hits, colors, ports } of proof) {
    expect(ports).toEqual([{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }]);
    for (const [index, [r, g, b, a]] of colors.entries()) {
      expect(a).toBe(255);
      expect(g).toBe(0);
      expect(b).toBe(0);
      expect(r! > 0).toBe(hits[index]);
    }
  }
});

test('keeps a structural roof edge around extreme accent colors', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    lab.resize(480, 480);
    const world = api.compileWorldPack(api.Prisms);
    lab.registerWorld(world);
    const camera = lab.camera('isometric', 160, -1.5, -1.5);
    return (
      [
        ['dark', '#000000'],
        ['light', '#FFFFFF'],
      ] as const
    ).map(([theme, accent], geometryRevision) => {
      const result = world.resolve({
        source: { type: 'node', footprint: [1, 1], heightEnvelope: 3, ports: [] },
        view: { mode: 'isometric', theme },
        attributes: { metric: 1 },
        appearance: { accent },
      });
      backend.setChunk('roof', {
        ...lab.chunk(lab.assemblyVolumes(result, 'isometric')),
        geometryRevision,
      });
      backend.draw(lab.frame(camera, ['roof'], result.style.background));
      const height = Math.fround(0.995) * 3;
      const sample = (u: number, v: number) => {
        const { x, y } = camera.project(u, v, height, { x: 0, y: 0 });
        return lab.pixel(Math.floor(x), Math.floor(y));
      };
      return {
        theme,
        stage: result.stage,
        roof: sample(0.14, 0.14),
        backdrop: sample(0.06, 0.06),
        accent: sample(0.32, 0.31),
      };
    });
  });
  const luminance = (pixel: number[]) =>
    pixel.slice(0, 3).reduce((sum, code, i) => {
      const channel = code / 255;
      const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
    }, 0);
  for (const { theme, stage, roof, backdrop, accent } of proof) {
    const a = luminance(roof),
      b = luminance(backdrop);
    expect(stage).toBe('stage-6');
    expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3);
    expect(accent[0]).toBe(theme === 'dark' ? 0 : 242);
  }
});

test('draws Prisms palettes, structural strokes, contacts and the lit fallback with no asset requests', async ({
  page,
}, testInfo) => {
  const files = new Set(['index.mjs']);
  for (const file of files) {
    const source = readFileSync('../../packages/strategl/dist/' + file, 'utf8');
    // Admit the same-origin JS modules referenced by the emitted entry, including shared chunks.
    for (const [, dependency] of source.matchAll(
      /^import (?:[^'"\n]+ from )?["']\.\/([\w-]+\.mjs)["']/gm,
    )) {
      files.add(dependency!);
    }
  }
  const allowed = new Set([
    'https://renderer.test/',
    ...Array.from(files, (file) => 'https://renderer.test/' + file),
  ]);
  const requests: string[] = [];
  page.context().on('request', (request) => requests.push(request.url()));
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend, trace } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    lab.reset();
    lab.registerWorld(world);
    const textureUploads = trace.writes
      .filter(({ path }) => path === 'texImage2D')
      .map(({ bytes }) => bytes);
    const samples = [];
    const images = [];
    let geometryRevision = 0;
    for (const mode of ['isometric', 'plan'] as const) {
      for (const theme of ['dark', 'light'] as const) {
        for (const monochrome of [false, true]) {
          for (const [accent, detail, ratio] of [
            ['#000000', 'full', 1],
            ['#FFFFFF', 'coarse', 2],
            ['#8d4498', 'full', 2],
          ] as const) {
            const zoom = mode === 'plan' ? 24 : 48;
            const view = { mode, theme, monochrome, cellPitchCss: 24 };
            const request = {
              source: {
                type: 'landmark',
                kind: 'unknown',
                footprint: [3, 2],
                heightEnvelope: 0.75,
                ports: [{ id: 'raised', side: 'vMin', u: 2.8, v: 0, z: 0.35 }],
              },
              view,
              detail,
              appearance: { accent },
            } as const;
            lab.resize(160, 160, ratio);
            const camera = lab.camera(mode, zoom, 1.4, 0.55);
            const read = ([u, v, z]: AssemblyPoint) => {
              const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
              return lab.pixel(Math.floor(x * ratio), Math.floor(y * ratio));
            };
            const off = world.resolve(request);
            const style = off.style;
            const geom = lab.assemblyVolumes(off, mode);
            const revision = ++geometryRevision;
            const ground = [
              { rectangles: new Float32Array([-1.6, -0.6, 5.2, 3.2]), color: style.field },
            ];
            const border = lab.path(
              [
                [0, 0, 0],
                [3, 0, 0],
                [3, 2, 0],
                [0, 2, 0],
              ],
              style.outline,
              true,
            );
            const line =
              style.hairline &&
              lab.path(
                [
                  [-1.3, -0.2, 0],
                  [-1.3, 1.0, 0],
                ],
                style.hairline,
              );
            const { u, v, z } = off.ports[0]!;
            const pz = mode === 'plan' ? 0 : z;
            const contact = lab.path(
              Array.from({ length: 16 }, (_, i) => {
                const angle = (2 * Math.PI * i) / 16;
                return [
                  u + style.contact.radius * Math.cos(angle),
                  v + style.contact.radius * Math.sin(angle),
                  pz,
                ];
              }),
              style.contact,
              true,
            );
            backend.setChunk('pack', {
              ...lab.chunk(geom),
              geometryRevision: revision,
              ground,
              polylines: line ? [line] : [],
            });
            const frame = lab.frame(camera, ['pack'], style.background);
            backend.setOverlay('pack', { revision: revision * 2 - 1, polylines: [border] });
            backend.draw(frame);
            const ringSections = () =>
              Array.from({ length: 2 }, (_, axis) => {
                const edge = camera.project(
                  u + (axis === 0 ? style.contact.radius : 0),
                  v - (axis === 1 ? style.contact.radius : 0),
                  pz,
                  { x: 0, y: 0 },
                );
                const rx = Math.round(edge.x * ratio);
                const ry = Math.round(edge.y * ratio);
                return Array.from({ length: 9 }, (_, i) =>
                  lab.pixel(rx + (i % 3) - 1, ry + Math.floor(i / 3) - 1),
                );
              });
            const beforeContact = ringSections();
            backend.setOverlay('pack', { revision: revision * 2, polylines: [border, contact] });
            backend.draw(frame);
            const before = lab.image();
            const top = mode === 'plan' ? 0 : Math.fround(0.61) * 0.75;
            const signal: AssemblyPoint = [1.5, 1, top];
            const offSignal = read(signal);
            const field = read([-1, 0, 0]);
            const bg = lab.pixel(0, 0);
            const structure = read(
              mode === 'plan'
                ? [0, 1.5, 0]
                : detail === 'full'
                  ? [0.2, 0.24, 0.195]
                  : [2.4, 0.45, top],
            );
            const side =
              mode === 'isometric'
                ? read(detail === 'full' ? [3, 1.1, 0.1] : [3, 1.5, top / 2])
                : null;
            const outline = read([2.6, 2, 0]);
            const guideAt = camera.project(-1.3, 0.4, 0, { x: 0, y: 0 });
            // A 1 CSS px antialiased stroke can straddle pixel centers. Measure its strongest sample.
            const gx = Math.floor(guideAt.x * ratio);
            const gy = Math.floor(guideAt.y * ratio);
            const guide = Array.from({ length: 9 }, (_, i) =>
              lab.pixel(gx + (i % 3) - 1, gy + Math.floor(i / 3) - 1),
            );
            const ring = ringSections().map((pixels, axis) =>
              pixels.some((pixel, i) =>
                pixel
                  .slice(0, 3)
                  .some((code, channel) => Math.abs(code - beforeContact[axis]![i]![channel]!) > 8),
              ),
            );
            lab.reset();
            const on = world.resolve({ ...request, attributes: { lit: true } });
            backend.setChunk('pack', {
              ...lab.chunk(lab.assemblyVolumes(on, mode)),
              geometryRevision: revision,
              attributeRevision: 1,
            });
            backend.draw(frame);
            const onSignal = read(signal);
            const after = lab.image();
            if (theme === 'dark' && !monochrome && accent === '#8d4498') {
              images.push({ mode, png: lab.canvas.toDataURL('image/png').split(',')[1]! });
            }
            const isGray = (pixels: number[]) =>
              pixels.every(
                (value, i) =>
                  i % 4 !== 0 ||
                  (Math.abs(value - pixels[i + 1]!) <= 1 && Math.abs(value - pixels[i + 2]!) <= 1),
              );
            samples.push({
              mode,
              theme,
              detail,
              accent,
              ratio,
              mono: monochrome,
              offSignal,
              onSignal,
              field,
              bg,
              structure,
              side,
              outline,
              guide,
              ring,
              grayscale: isGray(after),
              changed: before.some((value, i) => value !== after[i]),
              writes: trace.writes.map(({ path }) => path),
            });
          }
        }
      }
    }
    return { textureUploads, samples, images, err: lab.gl.getError() };
  });
  const luminance = (pixel: number[]) =>
    pixel.slice(0, 3).reduce((sum, code, i) => {
      const c = code / 255;
      const linear = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
    }, 0);
  const contrast = (a: number[], b: number[]) => {
    const x = luminance(a),
      y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  expect(proof.err).toBe(0);
  expect(proof.textureUploads).toEqual([1024, 512]);
  for (const sample of proof.samples) {
    const { mode, theme, detail, ratio, accent, mono, structure, side, outline, guide, bg, field } =
      sample;
    const label = [mode, theme, detail, ratio, accent, mono].join(' ');
    for (const backdrop of [bg, field]) {
      for (const color of [structure, outline, ...(side ? [side] : [])]) {
        expect(
          contrast(color, backdrop),
          label + ' ' + JSON.stringify({ color, backdrop }),
        ).toBeGreaterThanOrEqual(3);
      }
      if (mode === 'isometric') {
        expect(
          Math.max(...guide.map((p) => contrast(p, backdrop))),
          label + ' guide',
        ).toBeGreaterThanOrEqual(3);
      }
    }
    expect(sample.onSignal[0]! - sample.offSignal[0]!, label + ' indicator').toBeGreaterThan(15);
    expect(sample.changed).toBe(true);
    expect(sample.ring, label + ' contact').toEqual([true, true]);
    expect(sample.writes.every((path) => path === 'bufferSubData')).toBe(true);
    if (mono) {
      expect(sample.grayscale, label).toBe(true);
    }
  }
  expect(requests.filter((url) => !allowed.has(url))).toEqual([]);
  expect(requests).toContain('https://renderer.test/index.mjs');
  for (const { mode, png } of proof.images) {
    writeFileSync(testInfo.outputPath('prisms-' + mode + '.png'), Buffer.from(png, 'base64'));
  }

  // Exercise the same observer with an attempted request before the fixture import/first frame.
  const control = await page.context().newPage();
  await control.route('https://renderer.test/', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<script>fetch("/unexpected.bin")</script>' }),
  );
  await control.route('https://renderer.test/unexpected.bin', (route) => route.abort());
  await control.goto('https://renderer.test/');
  await expect
    .poll(() => requests.filter((url) => !allowed.has(url)))
    .toEqual(['https://renderer.test/unexpected.bin']);
  await control.close();
});

test('shares the atlas across 5 and 500 visible container accents and gates guides in CSS pixels', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend, trace } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const source = { type: 'node', footprint: [1, 1], heightEnvelope: 1, ports: [] } as const;
    const baseAlbedo = world.atlas.albedo.slice();
    const baseMasks = world.atlas.masks.slice();
    lab.resize(340, 220);
    lab.reset();
    lab.registerWorld(world);
    const textureUploads = trace.writes
      .filter(({ path }) => path === 'texImage2D')
      .map(({ bytes }) => bytes);
    const counts = [];
    for (const [geometryRevision, count] of [5, 500].entries()) {
      const geometry: number[] = [];
      const attributes: number[] = [];
      let template = '',
        material = '';
      for (let i = 0; i < count; i++) {
        const accent = '#' + (i * 5911 + 1).toString(16).padStart(6, '0');
        const result = world.resolve({
          source,
          view: { mode: 'plan' },
          appearance: { accent },
        });
        const [part] = result.parts;
        ({ template, material } = part!);
        geometry.push(i % 30, Math.floor(i / 30), 0, ...result.scale);
        attributes.push(...part!.tint, result.emissive);
      }
      lab.reset();
      backend.setChunk('instances', {
        ...lab.chunk([
          {
            template,
            material,
            geometry: new Float64Array(geometry),
            attributes: new Float32Array(attributes),
          },
        ]),
        geometryRevision,
      });
      const camera = lab.camera('plan', 10, 15, 8.5);
      backend.draw(lab.frame(camera, ['instances']));
      const colors = new Set<string>();
      for (let i = 0; i < count; i++) {
        const { x, y } = camera.project((i % 30) + 0.15, Math.floor(i / 30) + 0.15, 0, {
          x: 0,
          y: 0,
        });
        colors.add(lab.pixel(Math.floor(x), Math.floor(y)).join());
      }
      counts.push({
        distinct: colors.size,
        instances: trace.instances.slice(),
        textureWrites: trace.writes.filter(
          ({ path }) => path === 'texImage2D' || path === 'texSubImage2D',
        ),
      });
    }

    const guides = [];
    let revision = 0;
    for (const ratio of [1, 2]) {
      lab.resize(128, 128, ratio);
      for (const pitch of [10, 20]) {
        const camera = lab.camera('isometric', (2 * pitch) / Math.sqrt(1.25));
        const style = world.fieldStyle({ mode: camera.mode, cellPitchCss: camera.cellPitchCss() });
        backend.setChunk('guides', {
          ...lab.chunk(),
          geometryRevision: revision++,
          polylines: style.hairline
            ? [
                lab.path(
                  [
                    [-1, 0, 0],
                    [1, 0, 0],
                  ],
                  style.hairline,
                ),
              ]
            : [],
        });
        backend.draw(lab.frame(camera, ['guides']));
        guides.push(lab.image().some((value, i) => i % 4 === 0 && value > 32));
      }
    }
    const invalid = world.resolve({
      source,
      view: { mode: 'plan' },
      appearance: { accent: '#aabbcc\n' },
    }).tint;
    return {
      textureUploads,
      guides,
      counts,
      invalid,
      defaultTint: world.resolve({ source, view: { mode: 'plan' } }).tint,
      sameAlbedo: baseAlbedo.every((value, i) => world.atlas.albedo[i] === value),
      sameMasks: baseMasks.every((value, i) => world.atlas.masks[i] === value),
    };
  });
  expect(proof).toMatchObject({
    textureUploads: [1024, 512],
    guides: [false, true, false, true],
    sameAlbedo: true,
    sameMasks: true,
    counts: [
      { distinct: 5, instances: [5], textureWrites: [] },
      { distinct: 500, instances: [500], textureWrites: [] },
    ],
  });
  expect(proof.invalid).toEqual(proof.defaultTint);
});
