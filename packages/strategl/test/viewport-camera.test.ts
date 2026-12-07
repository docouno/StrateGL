import { expect, it, vi } from 'vitest';
import { createViewportCamera, type ViewMode } from '../src/index.js';

const modes: ViewMode[] = ['isometric', 'plan'];
const view = { widthCss: 800, heightCss: 600 };
const out = { x: 0, y: 0 };
const box = { minU: -15, maxU: 6, minV: 24, maxV: 33, minZ: 2, maxHeightZ: 90 };

it.each(modes)('pans and keeps an off-center anchor through both %s zoom limits', (mode) => {
  const cam = createViewportCamera({ ...view, mode, centerU: 1e6, centerV: -1e6 });
  const p = cam.unproject(125, 97, 0, { u: 0, v: 0, z: 0 });
  cam.panBy(20, -10);
  for (const factor of [2, Number.MIN_VALUE, Number.MAX_VALUE, 2]) {
    cam.zoomAt(145, 87, factor);
    cam.project(p.u, p.v, 0, out);
    expect(out.x).toBeCloseTo(145, 5);
    expect(out.y).toBeCloseTo(87, 5);
  }
  const u = cam.centerU,
    v = cam.centerV;
  cam.resize(500, 1000);
  expect([cam.centerU, cam.centerV]).toEqual([u, v]);
});

it('samples a replacement flight at command time, and interrupts direct input at the displayed pose', () => {
  let time = 0;
  const invalidate = vi.fn(),
    cam = createViewportCamera({ ...view, mode: 'plan', now: () => time, invalidate });
  cam.flyTo({ centerU: 100, centerV: -200, zoom: 128 }, 100);
  expect(cam.advance(25)).toBe(true);
  expect(cam.centerU).toBe(15.625);
  time = 50;
  cam.flyTo({ centerU: 75, centerV: 25, zoom: 16 }, 50);
  expect([cam.centerU, cam.centerV, cam.zoom]).toEqual([50, -100, 64]);
  cam.advance(75);
  expect([cam.centerU, cam.centerV, cam.zoom]).toEqual([62.5, -37.5, 32]);
  time = 100;
  cam.panBy(32, 0);
  expect(cam.centerU).toBe(61.5);
  expect(cam.advance(200)).toBe(false);
  cam.flyTo({ centerU: 0, centerV: 0, zoom: 8 }, 50);
  expect(cam.advance(180)).toBe(false);
  expect([cam.centerU, cam.centerV, cam.zoom]).toEqual([0, 0, 8]);
  cam.flyTo({ centerU: 5, centerV: 2, zoom: 64 });
  cam.setViewMode('isometric');
  expect(cam.advance(500)).toBe(false);
  expect([cam.centerU, cam.centerV, cam.zoom]).toEqual([0, 0, 16]);
  expect(invalidate).toHaveBeenCalledTimes(6);
});

it.each(modes)('fits every raised corner and uses all available space in %s', (mode) => {
  const cam = createViewportCamera({ ...view, mode });
  cam.fitBounds(box, { paddingCss: 30, durationMs: 0 });
  let gap = Infinity;
  for (const u of [box.minU, box.maxU]) {
    for (const v of [box.minV, box.maxV]) {
      for (const z of [box.minZ, box.maxHeightZ]) {
        cam.project(u, v, z, out);
        gap = Math.min(gap, out.x, out.y, view.widthCss - out.x, view.heightCss - out.y);
      }
    }
  }
  expect(gap).toBeCloseTo(30, 9);
  const zoom = cam.zoom;
  cam.fitBounds({ ...box, minU: 6, maxV: 24, maxHeightZ: 2 }, { durationMs: 0 });
  expect(cam.zoom).toBe(zoom);
  cam.project(6, 24, 2, out);
  expect(out.x).toBeCloseTo(400, 10);
  expect(out.y).toBeCloseTo(300, 10);
});

it('fits lines, clamps enormous bounds and ignores a collapsed usable surface', () => {
  const cam = createViewportCamera({ ...view, mode: 'plan' });
  cam.fitBounds({ ...box, minU: box.maxU }, { paddingCss: 30, durationMs: 0 });
  expect(cam.zoom).toBe(60);
  cam.fitBounds({ ...box, maxU: 1e10 }, { durationMs: 0 });
  expect(cam.zoom).toBe(1 / 256);
  const u = cam.centerU;
  cam.fitBounds(box, { paddingCss: 300 });
  cam.resize(0, 0);
  cam.fitBounds(box);
  cam.resize(100, 100);
  expect(cam.advance(1e6)).toBe(false);
  expect(cam.centerU).toBe(u);
});

it('rejects invalid commands before changing the displayed or pending state', () => {
  const invalidate = vi.fn(),
    cam = createViewportCamera({ ...view, now: () => 0, invalidate });
  cam.flyTo({ centerU: 1, centerV: 2, zoom: 1 });
  for (const command of [
    () => cam.resize(40, -1),
    () => cam.panBy(Infinity, 0),
    () => cam.zoomAt(0, 0, 0),
    () => cam.flyTo({ centerU: 3, centerV: NaN, zoom: 2 }),
    () => cam.fitBounds({ ...box, minZ: 99 }),
    () => cam.fitBounds(box, { paddingCss: -1 }),
    () => cam.fitBounds(box, { durationMs: -1 }),
  ]) {
    expect(command).toThrow();
  }
  expect([cam.widthCss, cam.centerU, cam.centerV, cam.zoom]).toEqual([800, 0, 0, 64]);
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(cam.advance(250)).toBe(false);
  expect([cam.centerU, cam.centerV, cam.zoom]).toEqual([1, 2, 1]);
  cam.resize(800, 600);
  cam.setViewMode('isometric');
  cam.zoomAt(20, 30, 1);
  cam.panBy(0, 0);
  cam.flyTo({ centerU: 1, centerV: 2, zoom: 1 });
  expect(invalidate).toHaveBeenCalledTimes(1);
});

it('fits a point at the sampled zoom when replacing an unsampled flight', () => {
  let time = 0;
  const cam = createViewportCamera({ ...view, mode: 'plan', now: () => time });
  cam.flyTo({ centerU: 100, centerV: -100, zoom: 128 }, 100);
  time = 50;
  cam.fitBounds(
    { minU: 5, maxU: 5, minV: 3, maxV: 3, minZ: 0, maxHeightZ: 0 },
    { durationMs: 100 },
  );
  for (const t of [50, 100, 150]) {
    cam.advance(t);
    expect(cam.zoom).toBe(64);
  }
  expect([cam.centerU, cam.centerV]).toEqual([5, 3]);
});
