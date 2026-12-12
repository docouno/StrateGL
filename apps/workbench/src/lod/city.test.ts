import { expect, it } from 'vitest';
import { createViewportCamera, type ViewMode } from 'strategl';
import { city, cost, endpointCap, frontier, threshold } from './city.js';

const { roots, count, all } = city();
function camera(pitch: number, mode: ViewMode = 'plan', u = 202) {
  return createViewportCamera({
    mode,
    widthCss: 1280,
    heightCss: 720,
    centerU: u,
    centerV: 110,
    zoom: mode === 'plan' ? pitch : (pitch * 2) / Math.sqrt(1.25),
  });
}
it('has four nested containers over real leaves, an elongated tail and independently visible siblings', () => {
  expect(count).toBe(74772);
  for (const n of all) {
    const b = n.bounds;
    expect(
      [...n.leaves, ...n.blocks].every(
        (r) =>
          r.u >= b.minU &&
          r.v >= b.minV &&
          r.u + r.w <= b.maxU &&
          r.v + r.d <= b.maxV &&
          r.h <= b.maxHeightZ,
      ),
      n.id,
    ).toBe(true);
  }
  expect(all.find((n) => n.id === 'west.0.0.0')!.leaves.length).toBeGreaterThan(200);
  expect(roots.find((n) => n.id === 'tail1')!.columns).toBeGreaterThan(
    roots.find((n) => n.id === 'tail1')!.rows,
  );
  const tiny = roots.find((n) => n.id === 'tiny0')!;
  expect(tiny.bounds.maxU - tiny.bounds.minU).toBe(6);
  for (const mode of ['plan', 'isometric'] as const) {
    for (const format of ['blocks', 'tile'] as const) {
      const cut = frontier(roots, camera(0.5, mode), format);
      expect([...cut.open].sort()).toEqual(['east', 'west']);
      expect(cut.chunks.get(tiny.id)).toBe(tiny);
      expect(cut.chunks.size).toBe(roots.length + 6);
      expect(frontier(roots, camera(6, mode, 5000), format).chunks.size).toBe(0);
    }
  }
});
it('keeps state through oscillation at both edges of the hysteresis band', () => {
  const pitch = threshold / 200;
  for (const format of ['blocks', 'tile'] as const) {
    let history = new Set<string>();
    function step(factor: number) {
      history = frontier(roots, camera(pitch * factor), format, history, 48_000).open;
      return history.has('west');
    }
    expect(step(0.99)).toBe(false);
    expect(step(1)).toBe(true);
    for (let i = 0; i < 60; i++) {
      expect(step(i % 2 ? 0.99 : 1.01)).toBe(true);
    }
    expect(step(0.85)).toBe(true);
    expect(step(0.849)).toBe(false);
    for (let i = 0; i < 60; i++) {
      expect(step(i % 2 ? 0.86 : 0.84)).toBe(false);
    }
  }
});
it('reserves summaries first, then prioritizes screen size and proximity without splitting an expansion', () => {
  const [west, east] = roots;
  const extra = west!.children.reduce((n, c) => n + cost(c, 'blocks'), 0) - cost(west!, 'blocks');
  const base = roots.reduce((n, c) => n + cost(c, 'blocks'), 0);
  const result = frontier(
    roots,
    camera(0.5, 'plan', 310),
    'blocks',
    undefined,
    Math.ceil((base + extra) / 0.98),
  );
  expect([...result.open]).toEqual(['east']);
  expect(result.chunks.has('west')).toBe(true);
  expect(result.deferred).toBe(1);
  expect(result.instances).toBe(base + extra);
  expect(east!.children.every((n) => result.chunks.has(n.id))).toBe(true);
  expect(() => frontier(roots, camera(0.5), 'blocks', undefined, base - 1)).toThrow(/Budget/);
});
it('charges every submitted row on both sides of the detail boundary', () => {
  for (const format of ['blocks', 'tile'] as const) {
    for (const pitch of [2.94, 3.01, 4, 8, 12]) {
      const cut = frontier(roots, camera(pitch), format, undefined, 48_000);
      expect(cut.instances).toBeLessThanOrEqual(48_000);
      const actual = [...cut.chunks].reduce(
        (n, [id, node]) => n + (id === node.id ? cost(node, format) : node.leaves.length),
        0,
      );
      expect(actual).toBe(cut.instances);
      if (pitch === 3.01) {
        expect(cut.deferred).toBeGreaterThan(0);
      }
    }
  }
});

it('does not alternate equally ranked blocks around the 3 px boundary when the budget binds', () => {
  for (const mode of ['plan', 'isometric'] as const) {
    for (const format of ['blocks', 'tile'] as const) {
      const first = frontier(roots, camera(3.01, mode), format, undefined, 48_000);
      expect(first.deferred).toBeGreaterThan(0);
      let history = first.open;
      for (let i = 0; i < 20; i++) {
        history = frontier(roots, camera(i % 2 ? 3.01 : 2.99, mode), format, history, 48_000).open;
        expect(history).toEqual(first.open);
      }
    }
  }
});

it('covers the paired districts through the central transition at the proposed budget', () => {
  for (const mode of ['plan', 'isometric'] as const) {
    for (const format of ['blocks', 'tile'] as const) {
      const cut = frontier(roots, camera(3, mode), format);
      expect(cut.deferred).toBe(0);
      expect(cut.instances).toBeLessThanOrEqual(endpointCap);
      const view = camera(3, mode);
      for (const root of roots.slice(0, 2)) {
        expect(cut.open.has(root.id)).toBe(true);
        const visible = all.filter(
          (n) => n.id.startsWith(root.id) && !n.children.length && view.intersectsBounds(n.bounds),
        );
        expect(visible.length).toBeGreaterThan(60);
        for (const n of visible) {
          expect(cut.chunks.has(n.id + '/detail')).toBe(true);
        }
      }
    }
  }
});

it('holds detail as a shelf of summaries crosses the viewport edge under pressure', () => {
  function step(zoom: number, previous?: Set<string>) {
    const view = createViewportCamera({
      mode: 'plan',
      widthCss: 1440,
      heightCss: 900,
      centerU: 202,
      centerV: 150,
      zoom,
    });
    return frontier(roots, view, 'blocks', previous);
  }
  const first = step(3.01);
  expect(first.deferred).toBeGreaterThan(0);
  let current = first;
  for (let i = 0; i < 20; i++) {
    current = step(i % 2 ? 3.01 : 2.99, current.open);
    expect(current.instances).toBeLessThanOrEqual(endpointCap);
    expect(current.chunks.has('tail25')).toBe(i % 2 === 0);
    expect(current.open).toEqual(first.open);
  }
});

it('keeps already visible detail when large eligible siblings enter along one edge', () => {
  function step(zoom: number, previous?: Set<string>) {
    const view = createViewportCamera({
      mode: 'plan',
      widthCss: 1440,
      heightCss: 900,
      centerU: 202,
      centerV: 120,
      zoom,
    });
    return frontier(roots, view, 'blocks', previous);
  }
  const first = step(3.01);
  expect(first.chunks.has('west.0.0.0/detail')).toBe(true);
  let current = first;
  for (let i = 0; i < 20; i++) {
    current = step(i % 2 ? 3.01 : 2.99, current.open);
    expect(current.instances).toBeLessThanOrEqual(endpointCap);
    expect(current.chunks.has('west.0.0.0/detail')).toBe(true);
    for (const id of first.open) {
      expect(current.open.has(id)).toBe(true);
    }
    if (i % 2 === 0) {
      expect(current.deferred).toBeGreaterThan(0);
    }
  }
});

it('reserves the actual cost of entering summaries when it exceeds two percent', () => {
  for (const [widthCss, heightCss, centerU, centerV, pitch, cap] of [
    [1600, 1200, 220, 152, 4.06, 64000],
    [1280, 720, 202, 90, 3, 48000],
  ] as const) {
    const cuts = [pitch + 0.01, pitch - 0.01].map((zoom) =>
      createViewportCamera({ mode: 'plan', widthCss, heightCss, centerU, centerV, zoom }),
    );
    const first = frontier(roots, cuts[0]!, 'blocks', undefined, cap);
    let current = first;
    for (let i = 1; i <= 20; i++) {
      current = frontier(roots, cuts[i % 2]!, 'blocks', current.open, cap);
      expect(current.instances).toBeLessThanOrEqual(cap);
      expect(current.open).toEqual(first.open);
      if (i % 2 === 1) {
        expect(current.instances - first.instances).toBeGreaterThan(cap * 0.02);
      }
    }
  }
});
