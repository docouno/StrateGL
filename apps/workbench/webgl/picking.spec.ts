import { expect, test } from '@playwright/test';
import type { AssemblySource, ViewMode, WorldPack } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

test('picks the nearest visible assembly at WebGL pixel centers in both projections', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const { api, backend, ready, ...lab } = window.renderLab;
    await ready;
    const { packScene, buildSpatialIndex } = await import('strategl/layout');
    const material = 'paint';
    const variant = { assembly: 'cuboid', variant: 'default' };
    const custom: WorldPack = {
      ...api.Prisms,
      materials: {
        tileWidth: 1,
        tileHeight: 1,
        tiles: [
          { id: material, albedo: Uint8Array.of(255, 255, 255, 255), masks: Uint8Array.of(255, 0) },
        ],
      },
      node: variant,
      landmarkFallback: variant,
      assemblies: [
        {
          id: variant.assembly,
          variants: [
            {
              id: variant.variant,
              sizes: [{ footprint: [1, 1], heightEnvelope: 1 }],
              coarseMaterial: material,
              planMaterial: material,
              stages: [
                {
                  id: 'body',
                  threshold: 0,
                  boxes: [{ min: [0, 0, 0], max: [1, 1, 1], material }],
                },
              ],
            },
          ],
        },
      ],
    };
    const world = api.compileWorldPack(custom);
    lab.registerWorld(world);
    const frames = [];
    let revision = 0;
    for (const offset of [1e6, -1e6]) {
      const ratio = offset > 0 ? 2 : 1;
      lab.resize(256, 200, ratio);
      const origin = { u: offset, v: -offset };
      const placements = [
        {
          entityId: 'short',
          fragmentId: 'root-ground',
          u: offset + 14.5,
          v: -offset + 14.5,
          baseZ: 0,
          heightEnvelope: 1,
        },
        {
          entityId: 'wide',
          fragmentId: 'root-ground',
          u: offset + 15.75,
          v: -offset + 15.75,
          baseZ: 0,
          heightEnvelope: 2.375,
        },
        {
          entityId: 'flat',
          fragmentId: 'root-ground',
          u: offset + 21,
          v: -offset + 16.5,
          baseZ: 1.5,
          heightEnvelope: 0,
        },
      ] as const;
      const snapshot = packScene(
        {
          origin,
          containers: [{ id: 'root', parentId: null }],
          fragments: [
            {
              ...origin,
              fragmentId: 'root-ground',
              logicalContainerId: 'root',
              spatialHostId: 'root',
              role: 'primary',
              spanU: 25,
              spanV: 20,
            },
          ],
          nodes: [
            { id: 'short', containerId: 'root' },
            { id: 'flat', containerId: 'root' },
          ],
          landmarks: [{ id: 'wide', kind: 'blueprint', containerId: 'root', footprint: [3, 2] }],
          placements,
          edges: [],
          routes: [],
          corridors: [],
        },
        { geometryRevision: ++revision },
      );
      const spatialIndex = buildSpatialIndex(snapshot);
      for (const mode of ['isometric', 'plan'] satisfies ViewMode[]) {
        const camera = lab.camera(mode, mode === 'isometric' ? 48 : 24, offset + 17, -offset + 15);
        const recipes: AssemblySource[] = [
          { type: 'node', footprint: [1, 1], heightEnvelope: placements[0].heightEnvelope },
          {
            type: 'landmark',
            kind: 'blueprint',
            footprint: [3, 2],
            heightEnvelope: placements[1].heightEnvelope,
          },
          { type: 'node', footprint: [1, 1], heightEnvelope: placements[2].heightEnvelope },
        ];
        for (const [i, placement] of placements.entries()) {
          const result = world.resolve({
            source: recipes[i]!,
            view: { mode },
            appearance: { accent: ['#ff0000', '#00ff00', '#0000ff'][i]! },
          });
          const volumes = lab.assemblyVolumes(result, mode, [
            placement.u - offset,
            placement.v + offset,
            placement.baseZ,
          ]);
          backend.setChunk(placement.entityId, {
            ...lab.chunk(volumes, offset, -offset),
            geometryRevision: ++revision,
          });
        }

        const points =
          mode === 'isometric'
            ? [
                [15, 15, 1],
                [21.5, 17, 1.5],
                [12.5, 13, 0],
                [18, 20.25, 0],
              ]
            : [
                [15, 15, 0],
                [21.5, 17, 0],
                [12.5, 13, 0],
                [16.5, 16.5, 0],
              ];
        const pixels = points.map(([u, v, z]) => {
          const p = camera.project(offset + u!, -offset + v!, z!, { x: 0, y: 0 });
          const x = Math.floor(p.x * ratio);
          const y = Math.floor(p.y * ratio);
          return { x, y, xCss: (x + 0.5) / ratio, yCss: (y + 0.5) / ratio };
        });
        backend.draw(lab.frame(camera, ['short']));
        const below = lab.pixel(pixels[0]!.x, pixels[0]!.y);
        backend.draw(lab.frame(camera, ['short', 'wide', 'flat']));
        const colors = pixels.map(({ x, y }) => lab.pixel(x, y));
        backend.draw(lab.frame(camera, ['flat', 'wide', 'short']));
        const reversed = pixels.map(({ x, y }) => lab.pixel(x, y));

        // Sampling the framebuffer is part of the oracle. During picking it must be forbidden.
        const failRead = () => {
          throw new Error('Picking attempted GPU readback');
        };
        Object.defineProperty(lab.gl, 'readPixels', { configurable: true, value: failRead });
        Object.defineProperty(lab.gl, 'getBufferSubData', { configurable: true, value: failRead });
        let hits;
        try {
          hits = pixels.map(({ xCss, yCss }) => {
            const hit = api.pick({ snapshot, index: spatialIndex, camera, world, xCss, yCss });
            return 'id' in hit ? [hit.kind, hit.id] : [hit.kind];
          });
        } finally {
          Reflect.deleteProperty(lab.gl, 'readPixels');
          Reflect.deleteProperty(lab.gl, 'getBufferSubData');
        }
        frames.push({ mode, hits, colors, below, reversed });
      }
    }
    return { frames, error: lab.gl.getError() };
  });
  expect(proof.error).toBe(0);
  for (const { mode, hits, colors, below, reversed } of proof.frames) {
    expect(hits.slice(0, 3)).toEqual([
      mode === 'isometric' ? ['landmark', 'wide'] : ['node', 'short'],
      ['node', 'flat'],
      ['container', 'root'],
    ]);
    if (mode === 'plan') {
      expect(hits[3]).toEqual(['landmark', 'wide']);
      expect(colors[3]![1]).toBeGreaterThan(100);
    } else {
      expect(hits[3]).toEqual(['background']);
      expect(colors[3]).toEqual([0, 0, 0, 255]);
    }
    expect(colors).toEqual(reversed);
    expect(below[0]).toBeGreaterThan(100);
    expect(below.slice(1, 3)).toEqual([0, 0]);
    const front = mode === 'isometric' ? 1 : 0;
    expect(colors[0]![front]).toBeGreaterThan(100);
    expect(colors[0]![1 - front]).toBe(0);
    expect(colors[1]![2]).toBeGreaterThan(100);
    expect(colors[2]).toEqual([0, 0, 0, 255]);
  }
});
