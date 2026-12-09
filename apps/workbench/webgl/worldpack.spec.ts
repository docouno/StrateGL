import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { AssemblyPoint, WorldPack } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

function luminance(pixel: number[]): number {
  return pixel.slice(0, 3).reduce((sum, code, i) => {
    const channel = code / 255;
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
  }, 0);
}

function contrast(a: number[], b: number[]): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test('uses the same WebGL backend for an external asymmetric pack and its CPU silhouette', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const { api, backend, ready, ...lab } = window.renderLab;
    await ready;
    const { packScene, buildSpatialIndex } = await import('strategl/layout');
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
                    { min: [0.23, 0.8, 0.35], max: [0.77, 1, 0.48], material: 'red' },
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
    const specimen = pack.specimens[0]!;
    const draws = [];
    for (const [index, [view, detail]] of (
      [
        ['isometric', 'full'],
        ['isometric', 'coarse'],
        ['plan', 'full'],
      ] as const
    ).entries()) {
      const result = pack.resolve({
        source: { type: 'specimen', id: specimen.id },
        detail,
        view: { mode: view, monochrome: true },
      });
      const offset = index % 2 === 0 ? 1e6 : -1e6;
      const origin = { u: offset, v: -offset };
      const snapshot = packScene({
        origin,
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            ...origin,
            fragmentId: 'ground',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            spanU: 3,
            spanV: 1,
          },
        ],
        nodes: [{ id: 'model', containerId: 'root', footprint: specimen.footprint }],
        placements: [
          {
            ...origin,
            entityId: 'model',
            fragmentId: 'ground',
            baseZ: 0,
            heightEnvelope: specimen.heightEnvelope,
          },
        ],
        landmarks: [],
        edges: [],
        corridors: [],
        routes: [],
      });
      const spatialIndex = buildSpatialIndex(snapshot);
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
          : [
              project(1.5, 0.5, 0.6),
              project(0.35, 0.45, 0.6),
              project(0, -0.5, 0.6),
              project(1.5, 0.92, 0.6 * 0.48),
              project(1.5, 0.9, 0.03),
            ];
      const hits = points.map(
        ({ x, y }) =>
          api.pick({
            snapshot,
            index: spatialIndex,
            world: pack,
            camera,
            detail,
            xCss: x + 0.5,
            yCss: y + 0.5,
          }).kind === 'node',
      );
      draws.push({
        hits,
        colors: points.map(({ x, y }) => lab.pixel(x, y)),
        ports: specimen.ports,
      });
    }
    return draws;
  });
  expect(proof.map(({ hits }) => hits)).toEqual([
    [false, true, false, true, false],
    [true, true, false, true, true],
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

test('renders Prisms 1x1 and 3x1 nodes with stage growth, distinct three-face shading, entry port, and structural edge around extreme accents', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const { packScene, buildSpatialIndex, openSnapshot } = await import('strategl/layout');
    lab.resize(320, 320);
    const world = api.compileWorldPack(api.Prisms);
    lab.registerWorld(world);

    // 1x1 extreme accent structural rim & 3-face shading check.
    const rimChecks = (
      [
        ['dark', '#000000'],
        ['light', '#FFFFFF'],
      ] as const
    ).map(([theme, accent], geometryRevision) => {
      const view = { mode: 'isometric' as const, theme };
      const style = world.fieldStyle(view);
      const result = world.resolve({
        source: { type: 'node', footprint: [1, 1], heightEnvelope: 3 },
        view,
        attributes: { metric: 1 },
        appearance: { accent },
      });
      const camera = lab.camera('isometric', 120, -1.2, -1.2);
      backend.setChunk('roof', {
        ...lab.chunk(lab.assemblyVolumes(result, 'isometric')),
        geometryRevision,
      });
      backend.draw(lab.frame(camera, ['roof'], style.background));
      const bodyTop = Math.fround(0.945) * 3;
      const crownTop = Math.fround(0.995) * 3;
      const sample = (u: number, v: number, z: number) => {
        const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
        return lab.pixel(Math.floor(x), Math.floor(y));
      };
      return {
        theme,
        stage: result.stage,
        topFace: sample(0.82, 0.5, bodyTop),
        leftFace: sample(0.5, 0.88, bodyTop * 0.5),
        rightFace: sample(0.88, 0.5, bodyTop * 0.5),
        backdrop: lab.pixel(0, 0),
        accent: sample(0.32, 0.31, crownTop),
      };
    });

    // 3x1 Prisms node across iso/plan, full/coarse, stage-1 vs stage-6, lit on/off, and entry port.
    const wideChecks = [];
    let rev = 10;
    const wideSpecimen = world.specimens.find(
      (item) => item.roles.includes('node') && item.footprint[0] === 3 && item.stage === 'stage-6',
    )!;
    for (const mode of ['isometric', 'plan'] as const) {
      const camera = lab.camera(mode, mode === 'plan' ? 48 : 72, 1.5, 0.5);
      const view = { mode, theme: 'dark' as const };
      const style = world.fieldStyle(view);
      const stage1 = world.resolve({
        source: { type: 'node', footprint: [3, 1], heightEnvelope: 1 },
        view,
        detail: 'full',
        attributes: { metric: 0, lit: false },
      });
      const stage6Off = world.resolve({
        source: { type: 'node', footprint: [3, 1], heightEnvelope: 1 },
        view,
        detail: 'full',
        attributes: { metric: 1, lit: false },
      });
      const stage6On = world.resolve({
        source: { type: 'node', footprint: [3, 1], heightEnvelope: 1 },
        view,
        detail: 'full',
        attributes: { metric: 1, lit: true },
      });
      const coarse = world.resolve({
        source: { type: 'node', footprint: [3, 1], heightEnvelope: 1 },
        view,
        detail: 'coarse',
        attributes: { metric: 1, lit: false },
      });
      const samplePoint = (point: AssemblyPoint) => {
        const { x, y } = camera.project(point[0], point[1], point[2], { x: 0, y: 0 });
        return lab.pixel(Math.floor(x), Math.floor(y));
      };
      const drawAndSample = (resolved: typeof stage1, point: AssemblyPoint, revision: number) => {
        backend.setChunk('wide', {
          ...lab.chunk(lab.assemblyVolumes(resolved, mode)),
          geometryRevision: revision,
        });
        backend.draw(lab.frame(camera, ['wide'], style.background));
        return samplePoint(point);
      };
      const highTop = mode === 'plan' ? 0 : Math.fround(0.995);
      const origin = { u: 0, v: 0 };
      const snapshot = packScene({
        origin,
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            ...origin,
            fragmentId: 'ground',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            spanU: 3,
            spanV: 1,
          },
        ],
        nodes: [{ id: 'wide', containerId: 'root', footprint: [3, 1], attributes: { metric: 0 } }],
        placements: [
          {
            ...origin,
            entityId: 'wide',
            fragmentId: 'ground',
            baseZ: 0,
            heightEnvelope: 1,
          },
        ],
        landmarks: [],
        edges: [],
        corridors: [],
        routes: [],
      });
      const index = buildSpatialIndex(snapshot);
      const roof = camera.project(1.5, 0.5, highTop, { x: 0, y: 0 });
      const pickRoof = () =>
        api.pick({
          snapshot,
          index,
          camera,
          world,
          xCss: Math.floor(roof.x) + 0.5,
          yCss: Math.floor(roof.y) + 0.5,
        }).kind === 'node';
      const stage1Hit = pickRoof();
      openSnapshot(snapshot).patchAttribute('wide', 'metric', 1);
      const stage6Hit = pickRoof();
      const neighborU = mode === 'plan' ? 0.45 : 0.95;
      const stage1AtHigh = drawAndSample(stage1, [1.5, 0.5, highTop], rev++);
      const stage6AtHigh = drawAndSample(stage6Off, [1.5, 0.5, highTop], rev);
      const stage6NeighborBefore = samplePoint([neighborU, 0.5, highTop]);
      backend.patchInstances(
        'wide',
        lab
          .assemblyVolumes(stage6On, mode)
          .map(({ attributes }, batch) => ({ batch, offset: 0, attributes })),
      );
      backend.draw(lab.frame(camera, ['wide'], style.background));
      const stage6OnSignal = samplePoint([1.5, 0.5, highTop]);
      const stage6NeighborAfter = samplePoint([neighborU, 0.5, highTop]);
      rev++;
      const coarseCenter = drawAndSample(coarse, [1.5, 0.5, highTop], rev++);
      wideChecks.push({
        mode,
        ports: wideSpecimen.ports,
        stage1AtHigh,
        stage6AtHigh,
        stage1Hit,
        stage6Hit,
        stage6OnSignal,
        stage6NeighborBefore,
        stage6NeighborAfter,
        coarseCenter,
        bg: lab.pixel(0, 0),
      });
    }
    return { rimChecks, wideChecks, glError: lab.gl.getError() };
  });

  expect(proof.glError).toBe(0);
  for (const { theme, stage, topFace, leftFace, rightFace, backdrop, accent } of proof.rimChecks) {
    expect(stage).toBe('stage-6');
    // All 3 visible faces (+Z > +V > +U) have distinct luminance and >= 3:1 contrast vs backdrop.
    expect(luminance(topFace)).toBeGreaterThan(luminance(leftFace));
    expect(luminance(leftFace)).toBeGreaterThan(luminance(rightFace));
    for (const face of [topFace, leftFace, rightFace]) {
      expect(contrast(face, backdrop)).toBeGreaterThanOrEqual(3);
    }
    expect(accent[0]).toBe(theme === 'dark' ? 0 : 242);
  }
  for (const check of proof.wideChecks) {
    expect(check.ports).toEqual([{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }]);
    expect(check.stage1Hit).toBe(check.stage1AtHigh.some((code, i) => code !== check.bg[i]));
    expect(check.stage6Hit).toBe(true);
    expect(check.stage6AtHigh).not.toEqual(check.bg);
    if (check.mode === 'isometric') {
      // Stage-6 reaches the upper roof sample that stage-1 leaves at background.
      expect(check.stage1AtHigh).toEqual(check.bg);
      expect(check.stage6AtHigh).not.toEqual(check.bg);
    }
    expect(check.stage6OnSignal[0]! - check.stage6AtHigh[0]!).toBeGreaterThan(15);
    expect(check.stage6NeighborBefore).not.toEqual(check.bg);
    expect(check.stage6NeighborAfter).toEqual(check.stage6NeighborBefore);
    expect(check.coarseCenter).not.toEqual(check.bg);
  }
});

test('draws Prisms palettes, structural strokes, contacts and lit/off stability across extreme accents with no asset requests', async ({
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
    const port = { id: 'raised', side: 'vMin', u: 2.8, v: 0, z: 0.35 } as const;
    for (const mode of ['isometric', 'plan'] as const) {
      for (const theme of ['dark', 'light'] as const) {
        for (const monochrome of [false, true]) {
          for (const [accent, detail, ratio] of [
            ['#000000', 'full', 1],
            ['#000000', 'coarse', 1],
            ['#FFFFFF', 'full', 2],
            ['#FFFFFF', 'coarse', 2],
            ['#8d4498', 'full', 2],
          ] as const) {
            const zoom = mode === 'plan' ? 24 : 48;
            const view = { mode, theme, monochrome };
            const style = world.fieldStyle({ ...view, cellPitchCss: 24 });
            const request = {
              source: {
                type: 'landmark' as const,
                kind: 'unknown',
                footprint: [3, 2] as const,
                heightEnvelope: 0.75,
              },
              view,
              detail,
              appearance: { accent },
            };
            lab.resize(160, 160, ratio);
            const camera = lab.camera(mode, zoom, 1.4, 0.55);
            const read = ([u, v, z]: AssemblyPoint) => {
              const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
              return lab.pixel(Math.floor(x * ratio), Math.floor(y * ratio));
            };
            const off = world.resolve(request);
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
            const pz = mode === 'plan' ? 0 : port.z;
            const contact = lab.path(
              Array.from({ length: 16 }, (_, i) => {
                const angle = (2 * Math.PI * i) / 16;
                return [
                  port.u + style.contact.radiusWorld * Math.cos(angle),
                  port.v + style.contact.radiusWorld * Math.sin(angle),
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
                  port.u + (axis === 0 ? style.contact.radiusWorld : 0),
                  port.v - (axis === 1 ? style.contact.radiusWorld : 0),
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
            const top = mode === 'plan' ? 0 : Math.fround(0.61) * 0.75;
            const signal: AssemblyPoint = [1.5, 1, top];
            const adjacentTop: AssemblyPoint =
              mode === 'plan' || detail === 'coarse' ? [0.45, 1, top] : [0.85, 1, top];
            const offSignal = read(signal);
            const adjacentBefore = read(adjacentTop);
            const field = read([-1, 0, 0]);
            const bg = lab.pixel(0, 0);
            const structure = read(
              mode === 'plan'
                ? [0, 1.5, 0]
                : detail === 'full'
                  ? [0.2, 0.24, 0.195]
                  : [2.4, 0.45, top],
            );
            const rightSide =
              mode === 'isometric'
                ? read(detail === 'full' ? [3, 1.1, 0.1] : [3, 1.5, top / 2])
                : null;
            const leftSide =
              mode === 'isometric'
                ? read(detail === 'full' ? [1.5, 2, 0.1] : [1.5, 2, top / 2])
                : null;
            const outline = read([2.6, 2, 0]);
            const guideAt = camera.project(-1.3, 0.4, 0, { x: 0, y: 0 });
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
            backend.patchInstances(
              'pack',
              lab
                .assemblyVolumes(on, mode)
                .map(({ attributes }, batch) => ({ batch, offset: 0, attributes })),
            );
            backend.draw(frame);
            const onSignal = read(signal);
            const adjacentAfter = read(adjacentTop);
            const structureAfter = read(
              mode === 'plan'
                ? [0, 1.5, 0]
                : detail === 'full'
                  ? [0.2, 0.24, 0.195]
                  : [2.4, 0.45, top],
            );
            const outlineAfter = read([2.6, 2, 0]);
            const after = lab.image();
            if (theme === 'dark' && !monochrome && accent === '#8d4498' && detail === 'full') {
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
              adjacentBefore,
              adjacentAfter,
              structure,
              structureAfter,
              rightSide,
              leftSide,
              outline,
              outlineAfter,
              field,
              bg,
              guide,
              ring,
              grayscale: isGray(after),
              writes: trace.writes.map(({ path }) => path),
            });
          }
        }
      }
    }
    return { textureUploads, samples, images, err: lab.gl.getError() };
  });
  expect(proof.err).toBe(0);
  expect(proof.textureUploads).toEqual([1024, 512]);
  for (const sample of proof.samples) {
    const {
      mode,
      theme,
      detail,
      ratio,
      accent,
      mono,
      structure,
      rightSide,
      leftSide,
      outline,
      guide,
      bg,
      field,
    } = sample;
    const label = [mode, theme, detail, ratio, accent, mono].join(' ');
    for (const backdrop of [bg, field]) {
      const faces = [
        structure,
        outline,
        ...(rightSide ? [rightSide] : []),
        ...(leftSide ? [leftSide] : []),
      ];
      for (const color of faces) {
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
    // Neighboring pixels outside the signal patch must stay stable across lit/off toggles.
    expect(sample.adjacentAfter, label + ' adjacent').toEqual(sample.adjacentBefore);
    expect(sample.structureAfter, label + ' structure').toEqual(sample.structure);
    expect(sample.outlineAfter, label + ' outline').toEqual(sample.outline);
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
    const source = { type: 'node', footprint: [1, 1], heightEnvelope: 1 } as const;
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
      let template = '';
      let material = '';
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
    }).accent;
    return {
      textureUploads,
      guides,
      counts,
      invalid,
      defaultAccent: world.resolve({ source, view: { mode: 'plan' } }).accent,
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
  expect(proof.invalid).toEqual(proof.defaultAccent);
});
