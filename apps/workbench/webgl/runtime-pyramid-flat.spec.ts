import { expect, test } from '@playwright/test';
import type { SelectionChangeEvent } from 'strategl';
import type { LayoutGraph, PyramidSource } from 'strategl/layout';
import { descriptor, limits, ready, version } from './pyramid-fixture.js';
import { runtimePage } from './runtime-fixture.js';

function expectColor(actual: number[], rgb: number[]) {
  expect(actual[3]).toBe(255);
  for (const [i, channel] of rgb.entries()) {
    expect(
      Math.abs(actual[i]! - channel),
      `RGBA ${actual.join(',')}, expected RGB ${rgb.join(',')}`,
    ).toBeLessThan(4);
  }
}

for (const [mode, raised] of [
  ['plan', false],
  ['isometric', false],
  ['isometric', true],
] as const) {
  const name = raised ? 'isometric with an occluding block' : mode;
  test(`matches the local 100k flat overview in ${name}`, async ({ page }) => {
    test.setTimeout(180_000);
    await runtimePage(page, { manual: true });
    const revision = { ...version, source: 'flat-100000', data: raised ? '2' : '1' };
    const trial = await page.evaluateHandle(
      ({ limits, version, mode, raised, overhead }) => {
        const { layout, mount, step, pixel, area } = window.runtimeLab;
        // The flat:100000 benchmark input. Both paths consume the very same graph.
        // Raising the unit objects changes depth without moving a single footprint.
        const graph: LayoutGraph = {
          containers: [{ id: 'R', parentId: null }],
          nodes: Array.from({ length: 100_000 }, (_, i) => {
            const node = { id: 'n' + i, containerId: 'R' };
            if (i === 0) {
              return {
                ...node,
                footprint: [32, 32] as const,
                heightEnvelope: 64,
                attributes: { metric: 1 },
              };
            }
            return raised ? { ...node, heightEnvelope: 8, attributes: { metric: 1 } } : node;
          }),
          edges: [],
          landmarks: [],
        };
        let bytes!: ArrayBuffer;
        const root = layout.buildLayoutPyramid(graph, { limits, version }, (ref, buffer) => {
          if (ref.partId === 0) {
            bytes = buffer;
          }
        });
        let reads = 0;
        const source: PyramidSource = {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(ref) {
            if (++reads !== 1 || ref.partId !== root.partId) {
              throw new Error('Only one root read is available');
            }
            return Promise.resolve(bytes);
          },
        };
        const hits: SelectionChangeEvent['hit'][] = [];
        const lod = { maxInstances: 32_000 };
        const engine = mount({
          viewMode: mode,
          scene: {
            source,
            limits,
            cache: {
              maxBytes: root.byteLength + overhead.maxBytes,
              maxRecords: root.recordCount + overhead.maxRecords,
            },
          },
          lod,
          interaction: {
            selection: [],
            hover: null,
            onSelectionChange: (event) => hits.push(event.hit),
          },
        });

        // A 5.9 CSS pixel slot stays just below the first 6 px expansion.
        // The tower crosses the left edge in plan and the top edge in isometric.
        const plan = mode === 'plan';
        const pose = plan
          ? { centerU: 118, centerV: 62, zoom: 2.95 }
          : { centerU: 10, centerV: 10, zoom: 5.9 / Math.sqrt(1.25) };
        let reference: Uint32Array | undefined;
        function capture(local: boolean) {
          if (local) {
            engine.setScene(layout.packScene(layout.layoutGraph(graph).scene), { lod });
          }
          engine.flyTo(pose, 0);
          const { detail, visibleInstances, deferredExpansions, viewMode, frameId } = step();
          const project = (u: number, v: number, z: number) =>
            engine.project(u, v, z, { x: 0, y: 0 });
          const roof = project(26, 26, 64 * Math.fround(0.995));
          const field = project(65, 9, 0);
          // The ray through the tower's vMax face at z=2 reaches (27.3,40.3)
          // at z=7.96, inside the first raised block. A 0.36-high block misses it.
          const side = plan ? project(20, 30, 0) : project(20, 33, 2);
          const bottom = { x: 320.5, y: 419.5 };
          const image = new Uint32Array(Uint8Array.from(area(0, 0, 640, 420)).buffer);
          const fill = image[419 * 640 + 320]!;
          let fillPixels = 0;
          let changed = 0;
          for (let i = 0; i < image.length; i++) {
            fillPixels += Number(image[i] === fill);
            if (reference) {
              changed += Number(image[i] !== reference[i]);
            }
          }
          reference ??= image;
          return {
            frameId,
            detail,
            visibleInstances,
            deferredExpansions,
            viewMode,
            reads,
            fillPixels,
            changed,
            clicks: [roof, bottom, side],
            background: pixel(620, 5),
            field: pixel(field.x, field.y),
            roof: pixel(roof.x, roof.y),
            clippedRoof: plan ? pixel(0, 60) : pixel(320, 0),
            block: pixel(bottom.x, bottom.y),
            side: pixel(side.x, side.y),
          };
        }
        return { capture, hits };
      },
      {
        limits,
        version: revision,
        overhead: descriptor(revision),
        mode,
        raised,
      },
    );
    await ready(page);

    let previous = 0;
    for (const storage of ['pyramid', 'snapshot'] as const) {
      const frame = await trial.evaluate(
        ({ capture }, local) => capture(local),
        storage === 'snapshot',
      );
      expect(frame.frameId).toBeGreaterThan(previous);
      previous = frame.frameId;
      expect(frame).toMatchObject({
        detail: 'summary',
        visibleInstances: 1,
        deferredExpansions: 0,
        viewMode: mode,
        reads: 1,
      });
      // Chunked perimeter strokes can round differently from one continuous edge.
      expect(frame.changed).toBeLessThan(100);
      // Independent dark Prisms colors rule out matching empty frames, outlines or
      // a missing fill. The bottom cell is 1/4 occupied, away from the peak.
      const plan = mode === 'plan';
      const roof = plan ? [81, 204, 195] : [214, 221, 228];
      expectColor(frame.background, [11, 16, 24]);
      expectColor(frame.field, [21, 30, 42]);
      expectColor(frame.roof, roof);
      expectColor(frame.clippedRoof, roof);
      expectColor(frame.block, plan ? [115, 117, 159] : [109, raised ? 121 : 111, 151]);
      expect(frame.fillPixels).toBeGreaterThan(plan ? 100_000 : 25_000);
      expectColor(frame.side, plan ? roof : raised ? [120, 121, 159] : [185, 192, 198]);

      for (const { x, y } of frame.clicks) {
        await page.mouse.click(x, y);
      }
      const hits = await trial.evaluate(({ hits }) => hits.splice(0));
      expect(hits).toHaveLength(3);
      const tower = { storage, id: 'n0', kind: 'node', fragmentId: 'p:R', containerId: 'R' };
      const block = { storage, id: 'R', kind: 'container', fragmentId: 'p:R' };
      expect(hits[0]).toMatchObject(tower);
      expect(hits[1]).toMatchObject(block);
      expect(hits[2]).toMatchObject(raised ? block : tower);
      expect(hits[0]!.worldPoint.z).toBeCloseTo(plan ? 0 : 63.68, 3);
      expect(hits[1]!.worldPoint.z).toBeCloseTo(plan ? 0 : raised ? 7.96 : 0.36, 3);
      if (raised) {
        expect(hits[2]!.worldPoint.z).toBeCloseTo(7.96, 3);
      } else if (!plan) {
        expect(hits[2]).toMatchObject({ face: 'vMax' });
        expect(hits[2]!.worldPoint.z).toBeCloseTo(2, 1);
      }
    }
  });
}
