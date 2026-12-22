import { expect, it, vi } from 'vitest';
import { layoutDiagram, type DiagramStep, type Port } from '../src/layout.js';
import { checkDiagram } from '../src/layout/diagram.js';
import { packDiagram, prepareDiagramPages } from '../src/runtime/diagram.js';
import { buildSpatialIndex } from '../src/layout/spatial-index.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { pickScene } from '../src/interaction/pick.js';

type Shape = DiagramStep['shape'];
const shapes = [
  ['hexagon', 12],
  ['pentagon-up', 10],
  ['pentagon-down', 10],
  ['pentagon-up-marked', 11],
  ['pentagon-down-marked', 11],
  ['capsule', 36],
] as const;

function draw(shape: Shape, fields: Partial<DiagramStep> = {}) {
  return layoutDiagram(shape, () => ({
    containerId: 'diagram',
    connections: [],
    segments: [],
    steps: [{ id: 'id', text: 'I', shape, u: 0, v: 0, footprint: [6, 2], ports: [], ...fields }],
  }));
}

it.each(shapes)('checks the four midpoints, contours and packed copy of %s', (shape, cost) => {
  const ports: Port[] = [
    { id: 'top', u: 3, v: 0, side: 'vMin', z: 0 },
    { id: 'right', u: 6, v: 1, side: 'uMax', z: 0 },
    { id: 'bottom', u: 3, v: 2, side: 'vMax', z: 0 },
    { id: 'left', u: 0, v: 1, side: 'uMin', z: 0 },
  ];
  for (const p of ports) {
    const shift = p.side.startsWith('u') ? { v: 0.999 } : { u: 3.001 };
    expect(() => draw(shape, { ports: [{ ...p, ...shift }] })).toThrow(/midpoint/);
  }
  expect(() => draw(shape, { footprint: [2.999, 2] })).toThrow(/aspect/);
  const a = draw(shape, { ports, u: 2 ** 40, v: -(2 ** 40) });
  expect(structuredClone(a)).toEqual(draw(shape, { ports, u: 2 ** 40, v: -(2 ** 40) }));
  const checked = checkDiagram(a);
  expect(packDiagram(checked).nodes).toHaveLength(1);
  const { vertices, bar } = checked.contours[0]!;
  // Margin places the step's minimum corner at (.5,.5) in chunk zero.
  expect(vertices.length).toBe(Math.floor(cost / 2));
  expect(!!bar).toBe(shape.endsWith('-marked'));
  for (const { u, v } of ports) {
    expect(
      vertices.some(([x, y], i) => {
        const [a, b] = vertices[(i + 1) % vertices.length]!;
        const mid = (x + a) / 2 === u + 0.5 && (y + b) / 2 === v + 0.5;
        const side =
          x === a &&
          x === u + 0.5 &&
          Math.abs(y - v - 0.5) < 2 &&
          (y - v - 0.5) * (b - v - 0.5) <= 0;
        return (x === u + 0.5 && y === v + 0.5) || mid || side;
      }),
    ).toBe(true);
  }
  const points = vertices.map(([x, y]) => [x - 0.5, y - 0.5]);
  if (shape === 'capsule') {
    expect(points[0]).toEqual([5, 0]);
    expect(points[8]).toEqual([5, 2]);
    for (const [i, [x, y]] of points.entries()) {
      const sign = i < 9 ? 1 : -1;
      const t = (((i % 9) - 4) * Math.PI) / 8;
      expect(x).toBeCloseTo(3 + 2 * sign + sign * Math.cos(t), 12);
      expect(y).toBeCloseTo(1 + sign * Math.sin(t), 12);
    }
  } else if (shape === 'hexagon') {
    expect(points).toEqual([
      [0.5, 0],
      [5.5, 0],
      [6, 1],
      [5.5, 2],
      [0.5, 2],
      [0, 1],
    ]);
  } else {
    const up = shape.includes('-up');
    expect(points).toEqual(
      up
        ? [
            [0, 0.5],
            [3, 0],
            [6, 0.5],
            [6, 2],
            [0, 2],
          ]
        : [
            [6, 1.5],
            [3, 2],
            [0, 1.5],
            [0, 0],
            [6, 0],
          ],
    );
    if (bar) {
      expect(bar).toEqual([vertices[0], vertices[2]]);
    }
  }
  const damaged = structuredClone(a);
  Object.assign(damaged.steps[0]!, { shape: 'circle' });
  expect(() => checkDiagram(damaged)).toThrow(/shape/);
});

it.each(shapes)('reserves the padded text box on both axes for %s', (shape) => {
  const text = 'Continue reading';
  function measured(dw: number, dh: number) {
    return layoutDiagram(shape, (_, { measure }) => {
      const [width, height] = measure(text);
      const h = (height + 0.25) * (shape.startsWith('pentagon') ? 2 : 1);
      const w = width + 0.25 + (shape === 'capsule' ? h : shape === 'hexagon' ? h / 2 : 0);
      return {
        containerId: 'sheet',
        segments: [],
        connections: [],
        steps: [{ id: 'one', u: 0, v: 0, shape, text, ports: [], footprint: [w + dw, h + dh] }],
      };
    });
  }
  expect(measured(0, 0).steps).toHaveLength(1);
  expect(() => measured(-1e-8, 0)).toThrow(/Text does not fit/);
  expect(() => measured(0, -1e-8)).toThrow(/Text does not fit/);
});

it.each(shapes)('includes all %s strokes and the maximum accent in 32,000 rows', (shape, cost) => {
  // One row of cells and the root's two long plus two short sides.
  const cells = Math.floor((32000 - cost - 2 - 1) / 3);
  const count = 32000 - cost - 2 - 3 * cells;
  const wide = (glyphs: number) =>
    draw(shape, { text: 'I'.repeat(glyphs), footprint: [cells * 16 - 1, 2] });
  expect(wide(count).steps).toHaveLength(1);
  expect(() => wide(count + 1)).toThrow(/budget/);
});

it('includes exact fractional ports without extending the hit beyond the step', () => {
  const world = compileWorldPack(Prisms);
  const variants: Shape[] = ['rectangle', 'diamond', ...shapes.map(([shape]) => shape)];
  for (const shape of variants) {
    for (const [u, w, zoom] of [
      [-20.2, 20.2, 48],
      [0, 16.03, 48],
      [0, 3.52, 4096],
    ] as const) {
      const drawing = checkDiagram(
        draw(shape, {
          u,
          footprint: [w, 2],
          ports: [{ id: 'p', u: w, v: 1, z: 0, side: 'uMax' }],
        }),
      );
      const snapshot = packDiagram(drawing);
      const scene = { world, drawing, snapshot, index: buildSpatialIndex(snapshot) };
      const camera = {
        mode: 'plan' as const,
        centerU: u + w,
        centerV: 1,
        widthCss: 640,
        heightCss: 576,
        zoom,
      };
      expect(
        [-0.000001, 0, 0.000001].map((delta) => {
          const hit = pickScene(scene, camera, 320 + delta, 288, 'full');
          return hit && hit.kind !== 'background' ? hit.id : null;
        }),
        shape + ' at ' + w,
      ).toEqual(['id', 'id', 'diagram']);
    }
  }
});

it.each(shapes)(
  'reserves the full %s outline and a glyph per label before measurement',
  (shape, cost) => {
    const diagram = draw(shape);
    const count = Math.floor((32_000 - 5) / (cost + 1));
    // An unsupported first character distinguishes a measurement from
    // a structural refusal, without relying on timings or a large string.
    const steps = Array.from({ length: count + 1 }, (_, i) => ({
      ...diagram.steps[0]!,
      id: 's' + i,
      v: 3 * i,
      text: i ? 'I' : '🙂',
    }));
    const data = { ...diagram, steps };
    expect(() => layoutDiagram(data, (d) => d)).toThrow(/row budget/);
    expect(() => checkDiagram(data)).toThrow(/row budget/);
    expect(() => checkDiagram({ ...data, steps: steps.slice(0, 10) })).toThrow(
      /unsupported diagram text/,
    );
  },
);

it('counts every occurrence of repeated text toward the limit', () => {
  const diagram = draw('capsule');
  const first = { ...diagram.steps[0]!, footprint: [6000, 2] as const, text: 'I'.repeat(16_000) };
  const steps = [first, { ...first, id: 'second', v: 4 }];
  expect(() => checkDiagram({ ...diagram, steps })).toThrow(/glyph budget/);
});

it('expands one repeated caption once and draws it in both cells', () => {
  const text = 'I' + ' '.repeat(24) + 'I';
  const base = draw('capsule', { text, footprint: [10, 2] });
  const first = base.steps[0]!;
  const drawing = checkDiagram({ ...base, steps: [first, { ...first, id: 'later', v: 20 }] });
  const snapshot = packDiagram(drawing);
  const chunks = snapshot.chunks.map((_, i) => i);
  expect(chunks).toHaveLength(2);
  const scans = vi.spyOn(String.prototype, 'charCodeAt');
  try {
    const { diagram } = prepareDiagramPages(drawing, snapshot, 'test', () => {});
    function visible(centerV: number, heightCss: number) {
      const camera = {
        mode: 'plan' as const,
        centerU: 5,
        centerV,
        zoom: 48,
        widthCss: 640,
        heightCss,
      };
      return diagram.prepareText({ camera, background: [0, 0, 0, 1], chunks: [] }, chunks)
        ?.screenCount;
    }
    expect(visible(11, 1200)).toBe(4);
    expect(visible(1, 200)).toBe(2);
    expect(visible(21, 200)).toBe(2);
    expect(scans.mock.contexts.filter((line) => line === text)).toHaveLength(text.length);
  } finally {
    scans.mockRestore();
  }
});

it('stops measuring after the last affordable glyph, including across labels', () => {
  // The unsupported character after the excess glyph must never be reached.
  const text = 'I'.repeat(16_001);
  const diagram = draw('capsule');
  const first = { ...diagram.steps[0]!, footprint: [6000, 2] as const, text };
  const second = { ...first, id: 'next', v: 4, text: text + '🙂' };
  const data = { ...diagram, steps: [first, second] };
  expect(() => layoutDiagram(data, (d) => d)).toThrow(/glyph budget/);
  expect(() => checkDiagram(data)).toThrow(/glyph budget/);
  // Spaces affect layout without adding glyph rows.
  expect(
    draw('capsule', { footprint: [6000, 2], text: ' '.repeat(32_001) + 'I' }).steps,
  ).toHaveLength(1);
});
