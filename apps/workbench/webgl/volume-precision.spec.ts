import { expect, test } from '@playwright/test';
import type { AssemblyPoint } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

test('preserves both rounding directions of Uint32 footprint edges and a fractional template scale', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    lab.registerWorld(world);
    const cases = [];
    let revision = 0;
    for (const mode of ['plan', 'isometric'] as const) {
      for (const axis of [0, 1] as const) {
        for (const span of [2 ** 24 + 1, 2 ** 24 + 3]) {
          const footprint = axis === 0 ? ([span, 1] as const) : ([1, span] as const);
          const heightEnvelope = 0.25;
          const port = {
            id: 'far',
            side: axis === 0 ? ('uMax' as const) : ('vMax' as const),
            u: axis === 0 ? span : 0.5,
            v: axis === 1 ? span : 0.5,
            z: Math.fround(0.36) * heightEnvelope,
          };
          const result = world.resolve({
            source: { type: 'node', footprint, heightEnvelope, ports: [port] },
            view: { mode },
            detail: 'coarse',
          });
          const lift = mode === 'plan' ? 0 : Math.sqrt(1.5) * port.z;
          const camera = lab.camera(mode, mode === 'plan' ? 32 : 64, port.u - lift, port.v - lift);
          const parts = lab.assemblyVolumes(result, mode);
          backend.setChunk('wide', { ...lab.chunk(parts), geometryRevision: ++revision });
          const frame = lab.frame(camera, ['wide']);
          backend.draw(frame);
          const read = (offset: number) => {
            const point = camera.project(
              port.u + (axis === 0 ? offset : 0),
              port.v + (axis === 1 ? offset : 0),
              port.z,
              { x: 0, y: 0 },
            );
            return lab.pixel(Math.floor(point.x), Math.floor(point.y))[0] ?? 0;
          };
          const inner = read(-0.5);
          const outer = read(0.5);
          const center = camera.project(port.u, port.v, port.z, { x: 0, y: 0 });
          const wrongTemplate = world.templates.get(parts[0]!.template)!;
          const shifted = wrongTemplate.vertices.slice();
          for (let i = axis; i < shifted.length; i += 8) {
            shifted[i] = shifted[i]! * 0.5;
          }
          backend.setTemplate(parts[0]!.template, { ...wrongTemplate, vertices: shifted });
          backend.draw(frame);
          const afterReplacement = read(-0.5);
          backend.setTemplate(parts[0]!.template, wrongTemplate);
          backend.draw(frame);
          const afterRestore = read(-0.5);
          const boundary =
            result.silhouette.type === 'boxes'
              ? result.silhouette.boxes[0]!.max[axis]
              : result.footprint[axis];
          cases.push({
            mode,
            axis,
            span,
            inner,
            outer,
            boundary,
            center,
            afterReplacement,
            afterRestore,
          });
        }
      }
    }

    backend.setChunk('wide', null);
    backend.setMaterialAtlas(lab.atlas());
    backend.setTemplate('box', lab.box());
    const geometry = [0, 0, 0, 2 ** 24 + 0.375, 1, 1];
    const chunk = lab.chunk([lab.volume(geometry, [1, 1, 1, 0])]);
    backend.setChunk('fractional', chunk);
    const camera = lab.camera('plan', 64, geometry[3], 0.5);
    const frame = lab.frame(camera, ['fractional']);
    backend.draw(frame);
    const fractional = [lab.pixel(60, 64)[0], lab.pixel(68, 64)[0]];
    const errors: string[] = [];
    for (const bad of [
      new Float32Array(geometry),
      new Float64Array([0, 0, 0, 1e-50, 1, 1]),
      new Float64Array([0, 0, 0, 2 ** 128, 1, 1]),
    ]) {
      try {
        const batch = { ...chunk.volumes![0]!, geometry: bad as Float64Array };
        backend.setChunk('fractional', { ...chunk, geometryRevision: 1, volumes: [batch] });
      } catch (error) {
        errors.push(String(error));
      }
    }
    const anchor = 2 ** 127 - 2 ** 100;
    const span = 2 ** 127 - 2 ** 103;
    try {
      backend.setChunk('fractional', {
        ...lab.chunk([lab.volume([anchor, -8192, 0, span, 16384, 1], [1, 1, 1, 0])]),
        geometryRevision: 1,
      });
    } catch (error) {
      errors.push(String(error));
    }
    const ext = lab.gl.getExtension('WEBGL_lose_context')!;
    const event = (name: string) =>
      new Promise<void>((resolve) =>
        lab.canvas.addEventListener(name, () => resolve(), { once: true }),
      );
    const lost = event('webglcontextlost');
    ext.loseContext();
    await lost;
    const restored = event('webglcontextrestored');
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
    await restored;
    while (backend.state === 'pending') {
      await new Promise(requestAnimationFrame);
    }
    backend.draw(frame);
    return {
      cases,
      fractional,
      errors,
      afterContextRestore: [lab.pixel(60, 64)[0], lab.pixel(68, 64)[0]],
      state: backend.state,
      gl: lab.gl.getError(),
    };
  });
  for (const item of proof.cases) {
    const label = JSON.stringify(item);
    expect(item.boundary, label).toBe(item.span);
    expect(item.center.x, label).toBeCloseTo(64, 5);
    expect(item.center.y, label).toBeCloseTo(64, 5);
    expect(item.inner, label).toBeGreaterThan(80);
    expect(item.outer, label).toBe(0);
    expect(item.afterReplacement, label).toBe(0);
    expect(item.afterRestore, label).toBe(item.inner);
  }
  expect(proof.errors).toHaveLength(4);
  expect(proof.errors[0]).toMatch(/Float64 instance/);
  expect(proof.errors.slice(1, 3).every((error) => /instance scale/.test(error))).toBe(true);
  expect(proof.errors[3]).toMatch(/template or instance anchor exceeds local Float32/);
  expect(proof.fractional).toEqual([255, 0]);
  expect(proof.afterContextRestore).toEqual(proof.fractional);
  expect(proof.state).toBe('ready');
  expect(proof.gl).toBe(0);
});

test('keeps a raised flat silhouette and a distinguishable depth order after height cancellation', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    lab.registerWorld(world);
    const H = Math.sqrt(1.5);
    const results = [];
    let revision = 0;
    for (const baseZ of [0, 2 ** 24]) {
      const lifted = H * baseZ;
      const camera = lab.camera('isometric', 64, -lifted, -lifted);
      const flat = world.resolve({
        source: {
          type: 'node',
          footprint: [1, 1],
          heightEnvelope: revision ? 0 : 1e-50,
          ports: [{ id: 'corner', side: 'vMin', u: 1, v: 0, z: 0 }],
        },
        view: { mode: 'isometric' },
        appearance: { accent: '#FF0000' },
      });
      const corners: readonly AssemblyPoint[] = [
        [0, 0, baseZ],
        [1, 0, baseZ],
        [0, 1, baseZ],
        [1, 1, baseZ],
      ];
      const project = ([u, v, z]: AssemblyPoint) => camera.project(u, v, z, { x: 0, y: 0 });
      const positions = corners.map(project);
      const volumes = lab.assemblyVolumes(flat, 'isometric', [0, 0, baseZ]);
      backend.setChunk('flat', { ...lab.chunk(volumes), geometryRevision: ++revision });
      const frame = lab.frame(camera, ['flat']);
      backend.draw(frame);
      const inside = lab.pixel(64, 80);
      const outside = lab.pixel(64, 99);
      const mask = lab
        .image()
        .filter((_, i) => i % 4 === 0)
        .map((value) => Number(value > 0));
      const { u, v, z } = flat.ports[0]!;
      const ring = Array.from({ length: 16 }, (_, i): AssemblyPoint => {
        const a = (i * Math.PI) / 8;
        return [u + 0.15 * Math.cos(a), v + 0.15 * Math.sin(a), z + baseZ];
      });
      backend.setOverlay('flat', {
        revision,
        polylines: [lab.path(ring, { color: [0, 1, 0, 1], widthCss: 2 }, true)],
      });
      backend.draw(frame);
      const greenRing = lab.image().filter((value, i) => i % 4 === 1 && value > 135).length;
      backend.setOverlay('flat', null);
      const higher = baseZ + 0.125;
      const delta = H * (higher - baseZ);
      const green = lab.assemblyVolumes(flat, 'isometric', [delta, delta, higher]).map((batch) => ({
        ...batch,
        attributes: new Float32Array([0, 1, 0, 0]),
      }));
      backend.setChunk('higher', { ...lab.chunk(green), geometryRevision: revision });
      const pixel = (ids: string[]) => {
        backend.draw(lab.frame(camera, ids));
        return lab.pixel(60, 74);
      };
      const over = pixel(['flat', 'higher']);
      const reversed = pixel(['higher', 'flat']);
      results.push({ inside, outside, positions, greenRing, over, reversed, mask });
    }
    return results;
  });
  for (const result of proof) {
    expect(result.inside[0]).toBeGreaterThan(20);
    expect(result.outside).toEqual([0, 0, 0, 255]);
    expect(result.greenRing).toBeGreaterThan(10);
    for (const [index, [x, y]] of [
      [64, 64],
      [96, 80],
      [32, 80],
      [64, 96],
    ].entries()) {
      expect(result.positions[index]!.x).toBeCloseTo(x!, 5);
      expect(result.positions[index]!.y).toBeCloseTo(y!, 5);
    }
    expect(result.over[1]).toBeGreaterThan(100);
    expect(result.over[0]).toBe(0);
    expect(result.over).toEqual(result.reversed);
  }
  expect(proof[0]!.greenRing).toBe(proof[1]!.greenRing);
  const differences = proof[0]!.mask.flatMap((pixel, i) =>
    pixel === proof[1]!.mask[i]
      ? []
      : [{ x: i % 128, y: 127 - Math.floor(i / 128), pixel, raised: proof[1]!.mask[i] }],
  );
  expect(differences).toEqual([]);
});

test('keeps the CPU-aligned edge and depth of high snapshots when the camera moves', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const { buildFlatScene, packScene } = await import('strategl/layout');
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    lab.registerWorld(world);
    const origin = { u: 0.125, v: 0.125 };
    const scene = buildFlatScene({ origin });
    const cases = [
      [2 ** 24, 2 ** -10],
      [137246539776, 0],
      [2195944636416, 0],
      [2 ** 40, 2 ** -10],
      [2 ** 50, 0],
    ];
    return cases.map(([baseZ, pan], geometryRevision) => {
      const snapshot = packScene({
        ...scene,
        nodes: [{ ...scene.nodes[0]!, footprint: [1, 1], ports: [] }],
        landmarks: [],
        edges: [],
        corridors: [],
        routes: [],
        placements: [{ ...scene.placements[0]!, ...origin, baseZ: baseZ!, heightEnvelope: 0 }],
      });
      const chunk = snapshot.chunks[0]!;
      const { nodes: row } = chunk;
      const u = chunk.origin[0]! + row.u[0]!;
      const v = chunk.origin[1]! + row.v[0]!;
      const z = row.baseZ[0]!;
      const lift = Math.sqrt(1.5) * z;
      const camera = lab.camera('isometric', 8192, u - lift + pan!, v - lift + pan!);
      const model = world.resolve({
        source: {
          type: 'node',
          footprint: [row.spanU[0]!, row.spanV[0]!],
          heightEnvelope: row.heightEnvelope[0]!,
          ports: snapshot.nodes[0]!.ports,
        },
        view: { mode: 'isometric' },
      });
      backend.setChunk('flat', {
        ...lab.chunk(
          lab.assemblyVolumes(model, 'isometric', [row.u[0]!, row.v[0]!, z]),
          chunk.origin[0],
          chunk.origin[1],
        ),
        geometryRevision,
      });
      const drawn = backend.draw(lab.frame(camera, ['flat']));
      const vertex = camera.project(u, v, z, { x: 0, y: 0 });
      const firstPixel = Array.from({ length: 128 }, (_, y) => lab.pixel(64, y)[0]).findIndex(
        (red) => red! > 0,
      );
      return { drawn, vertex, firstPixel, glError: lab.gl.getError() };
    });
  });
  expect(proof).toEqual(
    [60, 64, 64, 60, 64].map((y) => ({
      drawn: true,
      vertex: { x: 64, y },
      firstPixel: y,
      glError: 0,
    })),
  );
});

test('keeps projected positions and depth continuous across adjacent Float32 high words', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const model = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 0, ports: [] },
      view: { mode: 'isometric' },
    });
    lab.registerWorld(world);
    const H = Math.sqrt(1.5);
    const origin = 0.125;
    const positions = [];
    let revision = 0;
    for (const [boundary, step, zoom] of [
      [2 ** 40 + 2 ** 16, 2 ** -10, 8192],
      [2 ** 50 + 2 ** 26, 0.25, 32],
    ] as const) {
      // Use physical Float64 rows to exercise the exact projected midpoint.
      const base = boundary / H;
      for (const pan of [-step, step]) {
        const focus = -H * base + origin + pan;
        const camera = lab.camera('isometric', zoom, focus, focus);
        backend.setChunk('one', {
          ...lab.chunk(lab.assemblyVolumes(model, 'isometric', [0, 0, base]), origin, origin),
          geometryRevision: revision++,
        });
        const drawn = backend.draw(lab.frame(camera, ['one']));
        const cpu = camera.project(origin, origin, base, { x: 0, y: 0 });
        const gpu = Array.from({ length: 128 }, (_, y) => lab.pixel(64, y)[0]).findIndex(
          (red) => red! > 0,
        );
        positions.push({ drawn, cpu: cpu.y, gpu });
      }
    }

    backend.setChunk('one', null);
    backend.setMaterialAtlas(lab.atlas());
    const flat = world.templates.get(model.parts[0]!.template)!;
    for (const [id, height] of [
      ['low', 0.25],
      ['high', 0.5],
    ] as const) {
      backend.setTemplate(id, {
        ...flat,
        vertices: flat.vertices.map((value, i) => (i % 8 === 2 ? height : value)),
      });
    }
    const depths = [];
    for (const base of [
      0,
      2 ** 40 + 2 ** 16,
      2 ** 50 + 2 ** 26 - 0.25,
      2 ** 50 + 2 ** 26,
      2 ** 50 + 2 ** 26 + 0.25,
    ]) {
      const row = [0, 0, base, 1, 1, 1];
      const low = { ...lab.volume(row, [1, 1, 1, 0]), template: 'low' };
      const high = { ...lab.volume(row, [0.25, 0.25, 0.25, 0]), template: 'high' };
      for (const mode of ['plan', 'isometric'] as const) {
        const focus = mode === 'plan' ? 0.5 : 0.25 - H * base;
        const camera = lab.camera(mode, 32, focus, focus);
        const frame = lab.frame(camera, ['one']);
        const pixels = [[low], [high], [low, high], [high, low]].map((batches) => {
          backend.setChunk('one', { ...lab.chunk(batches), geometryRevision: revision++ });
          backend.draw(frame);
          return lab.pixel(64, 62)[0]!;
        });
        depths.push({ base, mode, pixels });
      }
    }
    return { positions, depths, glError: lab.gl.getError() };
  });
  const expected = [68, 60, 72, 64];
  for (const [i, result] of proof.positions.entries()) {
    expect(result.drawn).toBe(true);
    expect(result.cpu).toBe(expected[i]);
    expect(result.gpu).toBe(result.cpu);
  }
  for (const {
    base,
    mode,
    pixels: [low, high, forward, reverse],
  } of proof.depths) {
    const label = mode + ' at base Z ' + base;
    expect(low, label).toBeGreaterThan(high!);
    expect(high, label).toBeGreaterThan(0);
    expect([forward, reverse], label).toEqual([high, high]);
  }
  expect(proof.glError).toBe(0);
});

test('retains the depth interval when local heights are smaller than the absolute Float64 step', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const flat = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 0, ports: [] },
      view: { mode: 'plan' },
    });
    const template = world.templates.get(flat.parts[0]!.template)!;
    for (const [id, height] of [
      ['low', 0.25],
      ['high', 0.875],
    ] as const) {
      backend.setTemplate(id, {
        ...template,
        vertices: template.vertices.map((value, i) => (i % 8 === 2 ? height : value)),
      });
    }
    backend.setMaterialAtlas(lab.atlas());
    let revision = 0;
    const result = [];
    for (const mode of ['plan', 'isometric'] as const) {
      const probe = [];
      for (const baseZ of [0, 2 ** 50, 2 ** 53, 2 ** 54]) {
        const focus = mode === 'plan' ? 0.125 : -Math.sqrt(1.5) * baseZ;
        const camera = lab.camera(mode, mode === 'plan' ? 64 : 32, focus, focus);
        const row = [0, 0, baseZ, 0.25, 0.25, 1];
        const high = { ...lab.volume(row, [0.25, 0.25, 0.25, 0]), template: 'high' };
        const low = { ...lab.volume(row, [1, 1, 1, 0]), template: 'low' };
        const frame = lab.frame(camera, ['object']);
        probe.push(
          [[high], [low, high], [high, low]].map((batches) => {
            backend.setChunk('object', { ...lab.chunk(batches), geometryRevision: revision++ });
            backend.draw(frame);
            return lab.image().filter((value, i) => i % 4 === 0 && value > 0).length;
          }),
        );
      }
      result.push(probe);
    }
    return result;
  });
  for (const [mode, samples] of proof.entries()) {
    const control = samples[0]!;
    expect(control[0]).toBe(mode === 0 ? 256 : 16);
    expect(samples).toEqual(Array.from({ length: 4 }, () => control));
  }
});

test('keeps depth representable across opposing anchors independent of chunk ownership', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const plan = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 0, ports: [] },
      view: { mode: 'plan' },
    });
    const template = world.templates.get(plan.parts[0]!.template)!;
    backend.setTemplate('upper', template);
    backend.setTemplate('raised', {
      ...template,
      vertices: template.vertices.map((value, i) => (i % 8 === 2 ? 1 : value)),
    });
    backend.setMaterialAtlas(lab.atlas());
    const limit = 2 ** 127;
    const low = { ...lab.volume([-1, 0, -limit, 1, 1, limit], [1, 1, 1, 0]), template: 'raised' };
    const high = { ...lab.volume([0, 0, limit, 1, 1, 1], [1, 1, 1, 0]), template: 'upper' };
    const camera = lab.camera('plan', 32, 0, 0.5);
    function draw(ids: string[]) {
      const drawn = backend.draw(lab.frame(camera, ids));
      return {
        drawn,
        pixels: [lab.pixel(48, 64)[0], lab.pixel(80, 64)[0]],
        error: lab.gl.getError(),
      };
    }
    const result = [
      [low, high],
      [high, low],
    ].map((batches, geometryRevision) => {
      backend.setChunk('together', { ...lab.chunk(batches), geometryRevision });
      return draw(['together']);
    });
    backend.setChunk('low', lab.chunk([low]));
    backend.setChunk('high', lab.chunk([high]));
    result.push(draw(['low', 'high']));
    const isolated = [];
    let revision = 2;
    for (const height of [1e37, 2.7e38]) {
      const byHeight = { ...lab.volume([0, 0, 0, 1, 1, height], [1, 1, 1, 0]), template: 'raised' };
      const byBase = { ...lab.volume([0, 0, height, 1, 1, 1], [1, 1, 1, 0]), template: 'upper' };
      for (const layer of [byHeight, byBase]) {
        backend.setChunk('together', { ...lab.chunk([layer]), geometryRevision: revision++ });
        isolated.push(draw(['together']));
      }
    }
    return { result, isolated };
  });
  expect(proof.result).toEqual(
    Array.from({ length: 3 }, () => ({
      drawn: true,
      pixels: [255, 255],
      error: 0,
    })),
  );
  expect(proof.isolated).toEqual(
    Array.from({ length: 4 }, () => ({
      drawn: true,
      pixels: [0, 255],
      error: 0,
    })),
  );
});

test('keeps planar edges and isometric depth independent of chunk anchoring', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const plan = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 0, ports: [] },
      view: { mode: 'plan' },
    });
    backend.setTemplate('plane', world.templates.get(plan.parts[0]!.template)!);
    backend.setMaterialAtlas(lab.atlas());
    let revision = 0;
    function compare(
      mode: 'plan' | 'isometric',
      axis: 0 | 1,
      offset: number,
      span: number,
      zoom: number,
    ) {
      const u = axis === 0 ? offset : 0;
      const v = axis === 1 ? offset : 0;
      const centerU = u + (mode === 'plan' && axis === 0 ? 0 : span / 2);
      const centerV = v + (mode === 'plan' && axis === 1 ? 0 : span / 2);
      const camera = lab.camera(mode, zoom, centerU, centerV);
      const frame = lab.frame(camera, ['object']);
      const images = [false, true].map((rebase) => {
        const batch = lab.volume([rebase ? 0 : u, rebase ? 0 : v, 0, span, span, 1], [1, 1, 1, 0]);
        backend.setChunk('object', {
          ...lab.chunk([{ ...batch, template: 'plane' }], rebase ? u : 0, rebase ? v : 0),
          geometryRevision: ++revision,
        });
        if (!backend.draw(frame)) {
          throw new Error('Expected rendered volume');
        }
        return lab.image();
      });
      const edge = Array.from(
        { length: 128 },
        (_, coordinate) => (axis === 0 ? lab.pixel(coordinate, 64) : lab.pixel(64, coordinate))[0]!,
      ).findIndex((pixel) => pixel > 0);
      const same = images[0]!.every((value, i) => value === images[1]![i]);
      let mixed = true;
      if (mode === 'isometric') {
        const batch = lab.volume([u, v, -1, span, span, 1], [1, 0, 0, 0]);
        backend.setChunk('lower', lab.chunk([{ ...batch, template: 'plane' }]));
        for (const ids of [
          ['lower', 'object'],
          ['object', 'lower'],
        ]) {
          backend.draw(lab.frame(camera, ids));
          mixed &&= lab.image().every((value, i) => value === images[1]![i]);
        }
      }
      return {
        edge,
        coverage: images[1]!.filter((value, i) => i % 4 === 0 && value > 0).length,
        same,
        mixed,
      };
    }
    const planCases = ([0, 1] as const).flatMap((axis) => [
      compare('plan', axis, 2 ** 40 + 2 ** 15 + 1 / 1024, 1, 4096),
      compare('plan', axis, 2 ** 45 + 2 ** 20 + 1 / 32, 1, 64),
    ]);
    const iso = compare('isometric', 0, 2 ** 62, 2048, 1 / 16);
    const close = lab.camera('isometric', 4);
    const lower = lab.volume([-8, 0, -1, 32, 32, 1], [1, 0, 0, 0]);
    backend.setChunk('lower', {
      ...lab.chunk([{ ...lower, template: 'plane' }]),
      geometryRevision: ++revision,
    });
    const overlap = [0, 2 ** 62].flatMap((origin) => {
      const upper = lab.volume([origin, 0, 0, 32, 32, 1], [1, 1, 1, 0]);
      backend.setChunk('object', {
        ...lab.chunk([{ ...upper, template: 'plane' }], -origin),
        geometryRevision: ++revision,
      });
      return [
        ['lower', 'object'],
        ['object', 'lower'],
      ].map((ids) => {
        backend.draw(lab.frame(close, ids));
        return lab.pixel(64, 96);
      });
    });
    const near = lab.volume([0, 0, 0, 32, 32, 1], [1, 1, 1, 0]);
    const distant = lab.volume([0, 0, 0, 1, 1, 1], [1, 0, 0, 0]);
    backend.setChunk('object', {
      ...lab.chunk([{ ...near, template: 'plane' }]),
      geometryRevision: ++revision,
    });
    backend.setChunk(
      'distant',
      lab.chunk([{ ...distant, template: 'plane' }], -(2 ** 60), 2 ** 60),
    );
    const withDistant = [['object'], ['object', 'distant'], ['distant', 'object']].map((ids) => {
      backend.draw(lab.frame(close, ids));
      return lab.image().filter((value, i) => i % 4 === 0 && value > 0).length;
    });
    const pan = (['plan', 'isometric'] as const).map((mode) => {
      const camera = lab.camera(mode, 64, 0.125, 0.5);
      const frame = lab.frame(camera, ['object']);
      const images = [0, 2 ** 62].map((origin) => {
        const batch = lab.volume([-origin, 0, 0, 1, 1, 1], [1, 1, 1, 0]);
        backend.setChunk('object', {
          ...lab.chunk([{ ...batch, template: 'plane' }], origin),
          geometryRevision: ++revision,
        });
        backend.draw(frame);
        return lab.image();
      });
      return images[0]!.every((value, i) => value === images[1]![i]);
    });
    const fractional = (['plan', 'isometric'] as const).flatMap((mode) =>
      (
        [
          [2 ** 53, 0],
          [0, 2 ** 53],
          [1e308, 1e308],
        ] as const
      ).map((origin) => {
        const batch = lab.volume([0.75, 0.75, 0, 1, 1, 1], [1, 1, 1, 0]);
        const images = ([[0, 0], origin] as const).map(([u, v]) => {
          const camera = lab.camera(mode, 64, u, v);
          backend.setChunk('object', {
            ...lab.chunk([{ ...batch, template: 'plane' }], u, v),
            geometryRevision: ++revision,
          });
          backend.draw(lab.frame(camera, ['object']));
          return lab.image();
        });
        return images[0]!.every((value, i) => value === images[1]![i]);
      }),
    );
    return {
      planCases,
      iso,
      overlap,
      withDistant,
      pan,
      fractional,
      error: lab.gl.getError(),
    };
  });
  for (const result of proof.planCases) {
    expect(result.edge).toBe(64);
    expect(result.coverage).toBeGreaterThan(0);
    expect(result.same).toBe(true);
  }
  expect(proof.iso).toMatchObject({ coverage: 4096, same: true, mixed: true });
  const control = proof.overlap[0]!;
  expect(control[1]).toBeGreaterThan(200);
  expect(proof.overlap).toEqual([control, control, control, control]);
  expect(proof.withDistant).toEqual([4096, 4096, 4096]);
  expect(proof.pan).toEqual([true, true]);
  expect(proof.fractional).toEqual([true, true, true, true, true, true]);
  expect(proof.error).toBe(0);
});

test('clips visible portions of very large registered volumes in both projections', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const assignment = { assembly: 'fixture', variant: 'tall' };
    const roofProfiles = [
      0.5,
      0.3,
      0.625,
      0.75,
      0.013182959519326687,
      10.5 / 2 ** 30,
      10.5 / 2 ** 32,
    ];
    const world = api.compileWorldPack({
      ...api.Prisms,
      materials: {
        tileWidth: 1,
        tileHeight: 1,
        tiles: [
          { id: 'plain', albedo: Uint8Array.of(255, 255, 255, 255), masks: Uint8Array.of(0, 0) },
        ],
      },
      node: assignment,
      landmarkFallback: assignment,
      assemblies: [
        {
          id: 'fixture',
          variants: [
            {
              id: 'tall',
              coarseMaterial: 'plain',
              planMaterial: 'plain',
              sizes: [{ footprint: [1, 1], heightEnvelope: 3e38 }],
              channels: [{ channel: 'stage', attribute: 'profile' }],
              stages: roofProfiles.map((maxZ, threshold) => ({
                id: String(threshold),
                threshold,
                boxes: [{ min: [0, 0, 0], max: [1, 1, maxZ], material: 'plain' }],
              })),
            },
          ],
        },
      ],
    });
    lab.registerWorld(world);
    const id = world.specimens[0]!.id;
    const planar = world.resolve({ source: { type: 'specimen', id }, view: { mode: 'plan' } });
    const volumes = lab.assemblyVolumes(planar, 'plan');
    const flat = { ...volumes[0]!, geometry: new Float64Array([0, 0, 0, 2 ** 121, 1, 1]) };
    backend.setChunk('object', lab.chunk([flat]));
    const plan = lab.camera('plan', 64, 0, 0.5);
    const planDrawn = backend.draw(lab.frame(plan, ['object']));
    const planPixels = [lab.pixel(48, 64)[0], lab.pixel(80, 64)[0]];

    const iso = lab.camera('isometric', 64);
    const isoPixels = [];
    let revision = 0;
    for (const heightEnvelope of [1e30, 3e38]) {
      const result = world.resolve({
        view: { mode: 'isometric' },
        source:
          heightEnvelope === 3e38
            ? { type: 'specimen', id }
            : { type: 'node', footprint: [1, 1], ports: [], heightEnvelope },
      });
      backend.setChunk('object', {
        ...lab.chunk(lab.assemblyVolumes(result, 'isometric')),
        geometryRevision: ++revision,
      });
      const drawn = backend.draw(lab.frame(iso, ['object']));
      isoPixels.push({ drawn, pixels: [lab.pixel(64, 10), lab.pixel(64, 68)] });
    }
    const roofs = [];
    for (const [heightEnvelope, profile, anchorZ = 0] of [
      [2 ** 51, 0],
      [2 ** 51, 1],
      [2 ** 51, 2],
      [2 ** 51, 2, 0.125],
      [2 ** 51, 2, 2 ** 50],
      [2 ** 53, 2],
      [1e24, 3],
      [1e24, 3, 3],
      [20401094656, 4, 6356541397532672],
      [40802189312, 4, 12713082795065344],
      [2 ** 30, 5, 2 ** 52],
      [2 ** 32, 6, 2 ** 54],
      [3e38, 0],
      [3e38, 3],
      [3e38, 3, 3],
    ] as const) {
      const sample = world.specimens.find((item) => item.stage === String(profile))!;
      const result = world.resolve({
        view: { mode: 'isometric' },
        source:
          heightEnvelope === 3e38
            ? { type: 'specimen', id: sample.id }
            : { type: 'node', footprint: [1, 1], ports: [], heightEnvelope },
        attributes: { profile },
      });
      if (result.silhouette.type !== 'boxes') {
        throw new Error('Expected volumetric roof');
      }
      const base = anchorZ + result.silhouette.boxes[0]!.max[2];
      const focus = 0.5 - Math.sqrt(1.5) * base;
      const camera = lab.camera('isometric', 64, focus, focus);
      const frame = lab.frame(camera, ['object']);
      const shape = lab.assemblyVolumes(result, 'isometric', [0, 0, anchorZ]);
      const elevatedPlan = lab.assemblyVolumes(planar, 'isometric', [0, 0, base]);
      const samples = [elevatedPlan, shape].map((current) => {
        backend.setChunk('object', { ...lab.chunk(current), geometryRevision: ++revision });
        backend.draw(frame);
        return {
          pixels: [56, 64, 72].map((x) => lab.pixel(x, 72)[0]!),
          firstRow: Array.from({ length: 128 }, (_, y) => lab.pixel(64, y)[0]!).findIndex(
            (pixel) => pixel > 0,
          ),
        };
      });
      roofs.push({ heightEnvelope, profile, anchorZ, samples });
    }
    return { planDrawn, planPixels, isoPixels, roofs, glError: lab.gl.getError() };
  });
  expect(proof.planDrawn).toBe(true);
  expect(proof.planPixels).toEqual([0, 255]);
  expect(proof.isoPixels[0]!.pixels[0]![0]).toBeGreaterThan(100);
  expect(proof.isoPixels[1]).toEqual(proof.isoPixels[0]);
  for (const {
    heightEnvelope,
    profile,
    anchorZ,
    samples: [baseline, roof],
  } of proof.roofs) {
    const label = `envelope ${heightEnvelope}, profile ${profile}, anchor Z ${anchorZ}`;
    expect(
      baseline!.pixels.every((pixel) => pixel >= 225),
      label,
    ).toBe(true);
    expect(roof!.pixels, label).toEqual(baseline!.pixels);
    expect(roof!.firstRow, label).toBe(baseline!.firstRow);
  }
  expect(proof.glError).toBe(0);
});

test('lights near-flat axial normals and an interpolated inclined surface', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const coarse = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 1, ports: [] },
      detail: 'coarse',
      view: { mode: 'isometric' },
    });
    const template = world.templates.get(coarse.parts[0]!.template)!;
    backend.setTemplate('box', template);
    backend.setMaterialAtlas(lab.atlas());
    const light = (normal: number[]) => {
      const length = Math.hypot(...normal);
      const factor =
        0.4 +
        0.6 * Math.max(0, (-normal[0]! - normal[1]! + 2 * normal[2]!) / (Math.sqrt(6) * length));
      return Math.round(255 * (1.055 * factor ** (1 / 2.4) - 0.055));
    };
    const camera = lab.camera('isometric', 64, 0.5, 0.5);
    const frame = lab.frame(camera, ['beam']);
    const heights = [1e-3, 1e-20, 1e-38];
    const axial = heights.map((h, geometryRevision) => {
      backend.setChunk('beam', {
        ...lab.chunk([lab.volume([0, 0, 0, 1, 1, h], [1, 1, 1, 0])]),
        geometryRevision,
      });
      backend.draw(frame);
      return lab.pixel(64, 64)[0];
    });
    const normals = [
      [-0.8, 0.1, 0.4],
      [0.7, -0.5, 1],
      [-0.5, -0.2, 0.7],
    ];
    const scale = [1.25, 0.75, 0.45];
    backend.setTemplate('box', {
      vertices: new Float32Array([
        0,
        0,
        0,
        ...normals[0]!,
        0,
        0,
        1,
        0,
        0.5,
        ...normals[1]!,
        1,
        0,
        0,
        1,
        0.25,
        ...normals[2]!,
        0,
        1,
      ]),
      indices: new Uint16Array([0, 1, 2]),
    });
    backend.setChunk('beam', {
      ...lab.chunk([lab.volume([0, 0, 0, ...scale], [1, 1, 1, 0])]),
      geometryRevision: 3,
    });
    backend.draw(frame);
    const a = camera.project(0, 0, 0, { x: 0, y: 0 });
    const b = camera.project(scale[0]!, 0, 0.5 * scale[2]!, { x: 0, y: 0 });
    const c = camera.project(0, scale[1]!, 0.25 * scale[2]!, { x: 0, y: 0 });
    const x = Math.floor((a.x + b.x + c.x) / 3),
      y = Math.floor((a.y + b.y + c.y) / 3);
    const u = x + 0.5 - a.x,
      v = y + 0.5 - a.y;
    const bx = b.x - a.x,
      by = b.y - a.y,
      cx = c.x - a.x,
      cy = c.y - a.y;
    const s = (u * cy - v * cx) / (bx * cy - by * cx);
    const t = (v * bx - u * by) / (bx * cy - by * cx);
    const mixed = scale.map(
      (factor, axis) =>
        ((1 - s - t) * normals[0]![axis]! + s * normals[1]![axis]! + t * normals[2]![axis]!) /
        factor,
    );
    return {
      axial,
      axialReference: light([0, 0, 1]),
      mixed: lab.pixel(x, y)[0],
      mixedReference: light(mixed),
    };
  });
  for (const actual of proof.axial) {
    expect(Math.abs(actual! - proof.axialReference)).toBeLessThanOrEqual(2);
  }
  expect(Math.abs(proof.mixed! - proof.mixedReference)).toBeLessThanOrEqual(2);
});
