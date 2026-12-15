import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

for (const dpr of [1, 2]) {
  test.describe('Shared corridor seam at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test('matches an unsplit stroke in both directions in ' + mode, async ({ page }) => {
        const pose = { centerU: 11, centerV: 2.5, zoom: mode === 'plan' ? 20.25 : 40.5 };
        await mountRenderer(page);
        const reference = await page.evaluate(
          async ({ mode, pose, dpr }) => {
            const lab = window.renderLab;
            await lab.ready;
            lab.resize(640, 420, dpr);
            const camera = lab.camera(mode, pose.zoom, pose.centerU, pose.centerV);
            const palette = lab.api.Prisms.palettes.dark;
            const line = lab.line(
              [[20.5, 0.5, 0, 0.5, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]],
              3,
              palette.accent,
            );
            lab.backend.setChunk('whole', { ...lab.chunk(), polylines: line.polylines });
            lab.backend.draw(lab.frame(camera, ['whole'], palette.field));
            const seam = camera.project(16, 0.5, 0, { x: 0, y: 0 });
            const samples = [];
            // Every device pixel in a 6 CSS px square across the cut, including AA edges.
            for (let dy = -3 * dpr; dy <= 3 * dpr; dy++) {
              for (let dx = -3 * dpr; dx <= 3 * dpr; dx++) {
                const x = Math.floor(seam.x * dpr) + dx;
                const y = Math.floor(seam.y * dpr) + dy;
                samples.push({ x: (x + 0.5) / dpr, y: (y + 0.5) / dpr, rgb: lab.pixel(x, y) });
              }
            }
            return samples;
          },
          { mode, pose, dpr },
        );
        expect(reference.some((sample) => sample.rgb[1]! > 190)).toBe(true);
        await runtimePage(page, { manual: true });
        await page.evaluate(
          ({ mode, pose }) => {
            const { layout, mount, api } = window.runtimeLab;
            const offset = 1_000_000;
            const source = { entityId: 'wide', portId: 'exit' };
            const target = { entityId: 'unit' };
            const routing = layout.layoutGraph(
              {
                containers: [{ id: 'root', parentId: null }],
                nodes: [
                  {
                    id: 'wide',
                    containerId: 'root',
                    footprint: [20, 1],
                    ports: [{ id: 'exit', side: 'vMin', u: 19.5, v: 0, z: 0 }],
                  },
                  { id: 'unit', containerId: 'root' },
                ],
                edges: [
                  { id: 'A', source, target, directed: true },
                  { id: 'B', source: target, target: source, directed: true },
                  { id: 'Blocked', source: { entityId: 'root' }, target, directed: true },
                ],
                landmarks: [],
              },
              { origin: { u: offset, v: -offset } },
            );
            const { field } = api.Prisms;
            const engine = mount({
              routing: true,
              scene: layout.packScene(routing),
              viewMode: mode,
              // Isolate stroke coverage from the isometric grid underneath.
              worldPack: {
                ...api.Prisms,
                field: { ...field, hairline: { ...field.hairline, modes: [] } },
              },
            });
            engine.flyTo(
              { ...pose, centerU: offset + pose.centerU, centerV: pose.centerV - offset },
              0,
            );
            engine.interaction.select('unit');
            engine.interaction.setFocus('unit');
          },
          { mode, pose },
        );
        await startFrames(page);
        const proof = await page.evaluate((reference) => {
          const { engine, pixel, resetTrace, step, trace } = window.runtimeLab;
          const resident = new Set(trace.writes.map((w) => w.buffer));
          resetTrace();
          const off = reference.map(({ x, y }) => pixel(x, y));
          return ['A', 'B', 'Blocked', 'A', null].map((id) => {
            engine.setEdgeHighlight(id);
            const stats = step();
            const shown = stats.edgeHighlight?.status === 'shown';
            let error = 0;
            reference.forEach(({ x, y, rgb }, i) => {
              const expected = shown ? rgb : off[i]!;
              pixel(x, y).forEach((value, k) => {
                error = Math.max(error, Math.abs(value - expected[k]!));
              });
            });
            return {
              status: stats.edgeHighlight?.status,
              selection: engine.interaction.selection,
              focus: engine.interaction.focusedId,
              modified: trace.writes.some((w) => resident.has(w.buffer)),
              error,
            };
          });
        }, reference);
        expect(proof.map((row) => row.status)).toEqual([
          'shown',
          'shown',
          'blocked',
          'shown',
          undefined,
        ]);
        for (const row of proof) {
          expect(row).toMatchObject({ selection: ['unit'], focus: 'unit', modified: false });
          expect(row.error).toBeLessThanOrEqual(1);
        }
      });
    }
  });
}
