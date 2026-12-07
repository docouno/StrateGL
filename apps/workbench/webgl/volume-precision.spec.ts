import { expect, test } from '@playwright/test';
import type { AssemblyPoint } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

test('preserves Uint32 footprint edges, fractional scale, context restore, and atomic TypedArray/domain validation', async ({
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
        for (const span of [2 ** 24 + 1, 2 ** 24 + 3, 0xffffffff]) {
          const footprint = axis === 0 ? ([span, 1] as const) : ([1, span] as const);
          const heightEnvelope = 0.25;
          const port = {
            u: axis === 0 ? span : 0.5,
            v: axis === 1 ? span : 0.5,
            z: Math.fround(0.36) * heightEnvelope,
          };
          const result = world.resolve({
            source: { type: 'node', footprint, heightEnvelope },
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
          const originalTemplate = world.templates.get(parts[0]!.template)!;
          const shifted = originalTemplate.vertices.slice();
          for (let i = axis; i < shifted.length; i += 8) {
            shifted[i] = shifted[i]! * 0.5;
          }
          backend.setTemplate(parts[0]!.template, { ...originalTemplate, vertices: shifted });
          backend.draw(frame);
          const afterReplacement = read(-0.5);
          backend.setTemplate(parts[0]!.template, originalTemplate);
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

    // Reject out-of-domain inputs and wrong TypedArrays atomically without mutating live GPU state.
    lab.reset();
    const invalidCalls: (() => void)[] = [
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          geometryRevision: 1,
          volumes: [
            {
              ...chunk.volumes![0]!,
              geometry: new Float32Array(geometry) as unknown as Float64Array,
            },
          ],
        }),
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          geometryRevision: 1,
          volumes: [{ ...chunk.volumes![0]!, geometry: new Float64Array([0, 0, 0, 1e-50, 1, 1]) }],
        }),
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          geometryRevision: 1,
          volumes: [
            { ...chunk.volumes![0]!, geometry: new Float64Array([0, 0, 0, 2 ** 32 + 1, 1, 1]) },
          ],
        }),
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          geometryRevision: 1,
          volumes: [
            { ...chunk.volumes![0]!, geometry: new Float64Array([2 ** 32 + 1, 0, 0, 1, 1, 1]) },
          ],
        }),
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          originU: 2 ** 54,
          geometryRevision: 1,
        }),
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          attributeRevision: 1,
          volumes: [
            {
              ...chunk.volumes![0]!,
              attributes: new Float64Array([1, 1, 1, 0]) as unknown as Float32Array,
            },
          ],
        }),
      () =>
        backend.setChunk('fractional', {
          ...chunk,
          geometryRevision: 1,
          ground: [
            {
              rectangles: new Float64Array([0, 0, 1, 1]) as unknown as Float32Array,
              color: [1, 1, 1, 1],
            },
          ],
        }),
      () =>
        backend.setTemplate('box', {
          vertices: new Float64Array(24) as unknown as Float32Array,
          indices: new Uint16Array([0, 1, 2]),
        }),
      () =>
        backend.setTemplate('bad-verts', {
          vertices: new Float64Array(24) as unknown as Float32Array,
          indices: new Uint16Array([0, 1, 2]),
        }),
      () =>
        backend.setTemplate('bad-idx', {
          vertices: lab.box().vertices,
          indices: new Int16Array([-1, 0, 1]) as unknown as Uint16Array,
        }),
      () =>
        backend.setMaterialAtlas({
          ...lab.atlas(),
          albedo: new Uint8ClampedArray(12) as unknown as Uint8Array,
        }),
    ];
    const rejected = invalidCalls.map((call) => {
      try {
        call();
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    const invalidMutations =
      lab.trace.writes.length + lab.trace.created.length + lab.trace.deleted.length;
    const stateAfterInvalid = backend.state;
    const drewAfterInvalid = backend.draw(frame);
    const pixelsAfterInvalid = [lab.pixel(60, 64)[0], lab.pixel(68, 64)[0]];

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
      rejected,
      invalidMutations,
      stateAfterInvalid,
      drewAfterInvalid,
      pixelsAfterInvalid,
      afterContextRestore: [lab.pixel(60, 64)[0], lab.pixel(68, 64)[0]],
      state: backend.state,
      gl: lab.gl.getError(),
    };
  });
  for (const item of proof.cases) {
    const label = JSON.stringify(item);
    expect(item.boundary, label).toBe(item.span);
    expect(item.center.x, label).toBeCloseTo(64, 4);
    expect(item.center.y, label).toBeCloseTo(64, 4);
    expect(item.inner, label).toBeGreaterThan(80);
    expect(item.outer, label).toBe(0);
    expect(item.afterReplacement, label).toBe(0);
    expect(item.afterRestore, label).toBe(item.inner);
  }
  expect(proof.rejected.every(Boolean)).toBe(true);
  expect(proof.invalidMutations).toBe(0);
  expect(proof.stateAfterInvalid).toBe('ready');
  expect(proof.drewAfterInvalid).toBe(true);
  expect(proof.pixelsAfterInvalid).toEqual(proof.fractional);
  expect(proof.fractional).toEqual([255, 0]);
  expect(proof.afterContextRestore).toEqual(proof.fractional);
  expect(proof.state).toBe('ready');
  expect(proof.gl).toBe(0);
});

test('keeps a raised flat silhouette and real overlapping depth order across baseZ up to 2^32', async ({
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
    for (const baseZ of [0, 2 ** 24, 2 ** 32 - 1]) {
      const lifted = H * baseZ;
      const camera = lab.camera('isometric', 64, -lifted, -lifted);
      const flat = world.resolve({
        source: {
          type: 'node',
          footprint: [1, 1],
          heightEnvelope: revision ? 0 : 1e-50,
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

      const ring = Array.from({ length: 16 }, (_, i): AssemblyPoint => {
        const a = (i * Math.PI) / 8;
        return [1 + 0.15 * Math.cos(a), 0.15 * Math.sin(a), baseZ];
      });
      backend.setOverlay('flat', {
        revision,
        polylines: [lab.path(ring, { color: [0, 1, 0, 1], widthCss: 2 }, true)],
      });
      backend.draw(frame);
      const greenRing = lab.image().filter((value, i) => i % 4 === 1 && value > 135).length;
      backend.setOverlay('flat', null);

      // Overlapping higher plane along the isometric camera ray: verify actual color of winner.
      const dz = 0.25;
      const delta = H * dz;
      const green = lab
        .assemblyVolumes(flat, 'isometric', [delta, delta, baseZ + dz])
        .map((batch) => ({
          ...batch,
          attributes: new Float32Array([0, 1, 0, 0]),
        }));
      backend.setChunk('higher', { ...lab.chunk(green), geometryRevision: revision });
      const pixel = (ids: string[]) => {
        backend.draw(lab.frame(camera, ids));
        return lab.pixel(60, 74);
      };
      const lowOnly = pixel(['flat']);
      const highOnly = pixel(['higher']);
      const over = pixel(['flat', 'higher']);
      const reversed = pixel(['higher', 'flat']);
      results.push({
        baseZ,
        inside,
        outside,
        positions,
        greenRing,
        lowOnly,
        highOnly,
        over,
        reversed,
        mask,
      });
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
      expect(result.positions[index]!.x).toBeCloseTo(x!, 3);
      expect(result.positions[index]!.y).toBeCloseTo(y!, 3);
    }
    expect(result.lowOnly[0]).toBeGreaterThan(100);
    expect(result.lowOnly[1]).toBe(0);
    expect(result.highOnly[1]).toBeGreaterThan(100);
    expect(result.highOnly[0]).toBe(0);
    expect(result.over).toEqual(result.highOnly);
    expect(result.reversed).toEqual(result.highOnly);
  }
  for (const raised of proof.slice(1)) {
    expect(raised.greenRing).toBe(proof[0]!.greenRing);
    expect(raised.mask).toEqual(proof[0]!.mask);
  }
});

test('keeps Floating Origin parity and camera-independent depth across chunks up to +-2^50', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    let revision = 0;
    const modes = [];
    for (const mode of ['plan', 'isometric'] as const) {
      const images = [];
      for (const origin of [0, 1e6, -1e6, 2 ** 50, -(2 ** 50)]) {
        const chunkA = lab.chunk(
          [lab.volume([0.75, 0.25, 0, 1, 1, 1], [1, 0, 0, 0])],
          origin,
          -origin,
        );
        const chunkB = lab.chunk(
          [lab.volume([0.85, 0.35, 0.5, 0.8, 0.8, 1], [0, 1, 0, 0])],
          origin,
          -origin,
        );
        backend.setChunk('a', { ...chunkA, geometryRevision: ++revision });
        backend.setChunk('b', { ...chunkB, geometryRevision: revision });
        const camera = lab.camera(mode, 48, origin + 1.25, -origin + 0.75);
        const topSample = camera.project(origin + 1.25, -origin + 0.75, 1.5, { x: 0, y: 0 });
        backend.draw(lab.frame(camera, ['a', 'b']));
        const forward = lab.image();
        const center = lab.pixel(Math.floor(topSample.x), Math.floor(topSample.y));
        backend.draw(lab.frame(camera, ['b', 'a']));
        const reverse = lab.image();
        images.push({
          origin,
          sameOrder: forward.every((v, i) => v === reverse[i]),
          center,
          image: forward,
        });
      }
      const baseline = images[0]!;
      modes.push({
        mode,
        center: baseline.center,
        allSameOrder: images.every((item) => item.sameOrder),
        allMatchBaseline: images.every((item) =>
          item.image.every((v, i) => v === baseline.image[i]),
        ),
      });
    }
    return { modes, glError: lab.gl.getError() };
  });
  expect(proof.glError).toBe(0);
  for (const item of proof.modes) {
    expect(item.center[1]).toBeGreaterThan(150);
    expect(item.center[0]).toBe(0);
    expect(item.allSameOrder).toBe(true);
    expect(item.allMatchBaseline).toBe(true);
  }
});

test('lights near-flat axial normals, inclined 2/3-component normals, and preserves front-face ties on thin boxes', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend } = lab;
    await lab.ready;
    const world = api.compileWorldPack(api.Prisms);
    const coarse = world.resolve({
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 1 },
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
        0.6 * Math.max(0, (-normal[0]! + normal[1]! + 2 * normal[2]!) / (Math.sqrt(6) * length));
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

    // Thin vertical walls: +V (mid-lit) must beat -V, and +U (shaded) must beat -U on depth tie.
    // Stage-1 coarse shell height is Math.fround(0.36); sample at mid-wall z = 0.18.
    backend.setChunk('beam', {
      ...lab.chunk([lab.volume([0, 0, 0, 1e-8, 1, 1], [1, 1, 1, 0])]),
      geometryRevision: 10,
    });
    const wallCam = lab.camera('isometric', 64, 0.2, 0.2);
    backend.draw(lab.frame(wallCam, ['beam']));
    const uPoint = wallCam.project(0, 0.5, 0.18, { x: 0, y: 0 });
    const thinU = lab.pixel(Math.floor(uPoint.x), Math.floor(uPoint.y))[0];

    backend.setChunk('beam', {
      ...lab.chunk([lab.volume([0, 0, 0, 1, 1e-8, 1], [1, 1, 1, 0])]),
      geometryRevision: 11,
    });
    backend.draw(lab.frame(wallCam, ['beam']));
    const vPoint = wallCam.project(0.5, 0, 0.18, { x: 0, y: 0 });
    const thinV = lab.pixel(Math.floor(vPoint.x), Math.floor(vPoint.y))[0];

    // 2-component wedge normal (-1, 0, 1) must not trigger log2(0.0) UB.
    backend.setTemplate('box', {
      vertices: new Float32Array([
        0, 0, 0, -1, 0, 1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0, -1, 0, 1, 0, 1, 1, 1, 1, -1, 0,
        1, 1, 1,
      ]),
      indices: new Uint16Array([0, 1, 2, 1, 3, 2]),
    });
    const wedgeScale = [1.5, 1, 0.75];
    backend.setChunk('beam', {
      ...lab.chunk([lab.volume([0, 0, 0, ...wedgeScale], [1, 1, 1, 0])]),
      geometryRevision: 12,
    });
    const wedgeCam = lab.camera('isometric', 64, 0.5, 0.5);
    backend.draw(lab.frame(wedgeCam, ['beam']));
    const wedgePos = wedgeCam.project(0.75, 0.5, 0.375, { x: 0, y: 0 });
    const wedge = lab.pixel(Math.floor(wedgePos.x), Math.floor(wedgePos.y))[0];
    const wedgeReference = light([-1 / wedgeScale[0]!, 0, 1 / wedgeScale[2]!]);

    // 3-component interpolated inclined normal.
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
      geometryRevision: 13,
    });
    backend.draw(frame);
    const a = camera.project(0, 0, 0, { x: 0, y: 0 });
    const b = camera.project(scale[0]!, 0, 0.5 * scale[2]!, { x: 0, y: 0 });
    const c = camera.project(0, scale[1]!, 0.25 * scale[2]!, { x: 0, y: 0 });
    const x = Math.floor((a.x + b.x + c.x) / 3);
    const y = Math.floor((a.y + b.y + c.y) / 3);
    const u = x + 0.5 - a.x;
    const v = y + 0.5 - a.y;
    const bx = b.x - a.x;
    const by = b.y - a.y;
    const cx = c.x - a.x;
    const cy = c.y - a.y;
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
      thinU,
      thinUReference: light([1, 0, 0]),
      thinV,
      thinVReference: light([0, 1, 0]),
      wedge,
      wedgeReference,
      mixed: lab.pixel(x, y)[0],
      mixedReference: light(mixed),
    };
  });
  for (const actual of proof.axial) {
    expect(Math.abs(actual! - proof.axialReference)).toBeLessThanOrEqual(2);
  }
  expect(Math.abs(proof.thinU! - proof.thinUReference)).toBeLessThanOrEqual(2);
  expect(Math.abs(proof.thinV! - proof.thinVReference)).toBeLessThanOrEqual(2);
  expect(Math.abs(proof.wedge! - proof.wedgeReference)).toBeLessThanOrEqual(2);
  expect(Math.abs(proof.mixed! - proof.mixedReference)).toBeLessThanOrEqual(2);
});
