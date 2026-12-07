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

test('keeps the CPU-aligned top edge of high snapshot geometry at the maximum zoom', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    lab.registerWorld(world);
    const model = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 0, ports: [] },
      view: { mode: 'isometric' },
    });
    return [0, 2 ** 24, 137246539776, 2195944636416].map((baseZ, geometryRevision) => {
      const focus = -Math.sqrt(1.5) * baseZ;
      const camera = lab.camera('isometric', 8192, focus, focus);
      backend.setChunk('flat', {
        ...lab.chunk(lab.assemblyVolumes(model, 'isometric', [0, 0, baseZ])),
        geometryRevision,
      });
      const drawn = backend.draw(lab.frame(camera, ['flat']));
      const vertex = camera.project(0, 0, baseZ, { x: 0, y: 0 });
      const firstPixel = Array.from({ length: 128 }, (_, y) => lab.pixel(64, y)[0]).findIndex(
        (red) => red! > 0,
      );
      return { drawn, vertex, firstPixel, glError: lab.gl.getError() };
    });
  });
  expect(proof).toEqual(
    Array.from({ length: 4 }, () => ({
      drawn: true,
      vertex: { x: 64, y: 64 },
      firstPixel: 64,
      glError: 0,
    })),
  );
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
