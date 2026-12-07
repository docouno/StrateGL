import { expect, it } from 'vitest';
import { createViewportCamera, type Bounds, type ViewMode } from '../src/index.js';
import { packScene } from '../src/layout.js';
import { sampleScene } from './scene-fixture.js';

const viewport = { widthCss: 800, heightCss: 600 };
const screen = { x: 0, y: 0 };
const world = { u: 0, v: 0, z: 0 };
const modes: ViewMode[] = ['isometric', 'plan'];

it.each(modes)('projects the independent %s basis near all four distant origins', (mode) => {
  for (const centerU of [-1_000_000, 1_000_000]) {
    for (const centerV of [-1_000_000, 1_000_000]) {
      const cam = createViewportCamera({ ...viewport, mode, centerU, centerV });
      for (const [a, b] of [
        [1, 0],
        [0, 1],
        [1 / 64, -3 / 64],
      ] as const) {
        for (const z of [0, 1, 1.25, 4]) {
          const u = centerU + a,
            v = centerV + b;
          const x = 400 + (mode === 'plan' ? 32 * a : 32 * a - 32 * b);
          const y = 300 + (mode === 'plan' ? 32 * b : 16 * a + 16 * b - 39.191835884530846 * z);
          expect(cam.project(u, v, z, screen)).toBe(screen);
          expect(Math.abs(screen.x - x)).toBeLessThan(1e-6);
          expect(Math.abs(screen.y - y)).toBeLessThan(1e-6);
          expect(cam.unproject(x, y, z, world)).toBe(world);
          expect(Math.abs(world.u - u)).toBeLessThan(1e-8);
          expect(Math.abs(world.v - v)).toBeLessThan(1e-8);
          expect(world.z).toBe(mode === 'plan' ? 0 : z);
        }
      }
    }
  }
});

it.each([1e-8, 63.5, 1e9])(
  'preserves the central ground point and cell area at zoom %i',
  (zoom) => {
    const cam = createViewportCamera({ ...viewport, centerU: 123.75, centerV: -456.25, zoom });
    const iso = cam.zoom;
    expect(cam.cellPitchCss(2)).toBeCloseTo((iso * Math.sqrt(5)) / 2, 10);
    for (let i = 0; i < 10; i++) {
      cam.setViewMode('plan');
      expect(cam.zoom).toBe(iso * 0.5);
      expect(cam.cellPitchCss()).toBe(iso / 2);
      expect(cam.unproject(400, 300, 7, world)).toEqual({ u: 123.75, v: -456.25, z: 0 });
      cam.setViewMode('isometric');
      expect(cam.zoom).toBe(iso);
    }
    expect(iso).toBe(Math.max(1 / 128, Math.min(8192, zoom)));
  },
);

function column(u: number, v: number, z = 0, top = z): Bounds {
  return { minU: u, maxU: u, minV: v, maxV: v, minZ: z, maxHeightZ: top };
}

it('tests closed projected solids, including lifted and degenerate bounds', () => {
  const cam = createViewportCamera(viewport);
  expect(cam.intersectsBounds(column(10, 10, 0, 1))).toBe(true);
  expect(cam.intersectsBounds(column(10, 10))).toBe(false);
  expect(cam.intersectsBounds(column(0, 0, 10, 11))).toBe(false);
  expect(cam.intersectsBounds(column(6.25, -6.25))).toBe(true);
  expect(cam.intersectsBounds(column(6.26, -6.26))).toBe(false);
  expect(cam.intersectsBounds(column(6.26, -6.26), 1)).toBe(true);
  // A diagonal segment crosses both extended edge lines beyond the bottom right corner.
  expect(cam.intersectsBounds({ ...column(16, 0), minV: 1, maxV: 5 })).toBe(false);
  expect(cam.intersectsBounds({ ...column(15, 0), minV: 1, maxV: 5 })).toBe(true);
  cam.setViewMode('plan');
  expect(cam.intersectsBounds(column(10, 10, 0, 1))).toBe(false);
  expect(cam.intersectsBounds(column(0, 0, 10, 11))).toBe(true);
  cam.resize(0, 1);
  expect(cam.intersectsBounds(column(0, 0), 5)).toBe(false);
});

it('retains the visible end of a packed landmark outside its owner cell', () => {
  const owner = packScene(sampleScene()).chunks.find((chunk) => chunk.landmarks.u.length)!;
  const cam = createViewportCamera({
    mode: 'plan',
    widthCss: 16,
    heightCss: 16,
    centerU: 2,
    centerV: 17,
  });
  expect(cam.intersectsBounds(owner.bounds)).toBe(true);
  expect(cam.intersectsBounds({ ...owner.bounds, maxU: 0, maxV: 16 })).toBe(false);
});

it('preserves a closed edge contact under a fractional focus translation', () => {
  const b = { minU: 52, maxU: 53, minV: 38.5, maxV: 39.5, minZ: 0, maxHeightZ: 80 };
  for (const center of [-16.3, -16.4]) {
    const cam = createViewportCamera({ ...viewport, centerU: center, centerV: center });
    // minU - maxV = 12.5 exactly, and the focus has zero horizontal component.
    expect(cam.intersectsBounds(b)).toBe(true);
    expect(cam.intersectsBounds({ ...b, minU: b.minU + 1e-10 })).toBe(false);
  }
});

it('includes an exact plan contact with a fractional CSS margin', () => {
  const cam = createViewportCamera({
    mode: 'plan',
    centerU: -6.508,
    centerV: 39,
    widthCss: 320,
    heightCss: 240,
    zoom: 25,
  });
  const b = { minU: 0, maxU: 1, minV: 38.5, maxV: 39.5, minZ: 0, maxHeightZ: 2 };
  expect(cam.project(0, 39, 0, screen).x).toBe(322.7);
  expect(cam.intersectsBounds(b, 2.7)).toBe(true);
  expect(cam.intersectsBounds(b, 2.7 - 1e-10)).toBe(false);
});
