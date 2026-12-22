import { expect, it, vi } from 'vitest';
import {
  diagramReadingZoom,
  layoutDiagram,
  type DiagramConnection,
  type DiagramLayout,
  type DiagramSegment,
  type DiagramStep,
  type LayoutStrategy,
  type Port,
} from '../src/layout.js';
import { packDiagram } from '../src/runtime/diagram.js';
import { checkDiagram } from '../src/layout/diagram.js';
import { measureLabel } from '../src/labels/font.js';

function port(side: Port['side'], u: number, v: number, id = 'p'): Port {
  return { id, u, v, z: 0, side };
}

function step(id: string, u: number, v: number, ...ports: Port[]): DiagramStep {
  return { id, shape: 'rectangle', u, v, footprint: [3, 1], ports, text: id };
}

function line(id: string, x: number, y: number, u: number, v: number): DiagramSegment {
  return { id, from: { u: x, v: y }, to: { u, v } };
}

function link(
  id: string,
  source: string,
  target: string,
  ...segments: string[]
): DiagramConnection {
  return {
    id,
    source: { entityId: source, portId: 'p' },
    target: { entityId: target, portId: 'p' },
    segments,
    directed: true,
  };
}

function sheet(): DiagramLayout {
  return {
    containerId: 'root',
    steps: [
      step('a', -1.5, 0, port('vMax', 1.5, 1)),
      step('b', 2.5, 0, port('vMax', 1.5, 1)),
      step('c', -1.5, 5, port('vMin', 1.5, 0)),
    ],
    segments: [
      line('a', 0, 1, 0, 4),
      line('b', 4, 1, 4, 4),
      line('turn', 4, 4, 0, 4),
      line('tail', 0, 4, 0, 5),
    ],
    connections: [
      link('left', 'a', 'c', 'a', 'tail'),
      link('right', 'b', 'c', 'b', 'turn', 'tail'),
    ],
  };
}

function draw(change: Partial<DiagramLayout> = {}) {
  return layoutDiagram({ ...sheet(), ...change }, (value) => value);
}

it('calls a synchronous strategy once and owns only the diagram data', () => {
  const input = { title: 'AV Йё' };
  const data = sheet();
  const strategy = vi.fn<LayoutStrategy<typeof input>>((arg, { measure }) => {
    expect(arg).toBe(input);
    for (const text of ['AV', 'Йё', ' a  ', arg.title, 'Внесите changes в конфигурацию']) {
      const m = measureLabel(text)!;
      expect(measure(text)).toEqual([(m.right - m.left) / 3, (m.bottom - m.top) / 3]);
    }
    expect(measure(' AV ')[0]).toBeGreaterThan(measure('AV')[0]);
    return { ...data, unrelated: () => false };
  });
  const diagram = layoutDiagram(input, strategy, { geometryRevision: 23 });
  expect(strategy).toHaveBeenCalledTimes(1);
  expect(diagramReadingZoom).toBe(48);
  expect(diagram).toEqual({ kind: 'diagram', geometryRevision: 23, ...data });
  const copy = structuredClone(diagram);
  Object.assign(data.steps[0]!.ports[0]!, { v: 99 });
  Object.assign(data.segments[0]!.from, { v: 99 });
  Object.assign(data.connections[1]!.segments, { 0: 'other' });
  expect(diagram).toEqual(copy);
  expect(checkDiagram(copy).arrows).toEqual(new Set([3]));
  expect(checkDiagram(copy).paths.get('right')).toEqual([1, 2, 3]);
  Object.assign(copy.steps[0]!, { text: '😃' });
  expect(() => checkDiagram(copy)).toThrow(RangeError);
  const error = new Error('strategy failed');
  expect(() =>
    layoutDiagram(input, () => {
      throw error;
    }),
  ).toThrow(error);
});

it('permits a different layout of the same input without inferring route membership', () => {
  const straight = draw();
  const alternate = layoutDiagram(sheet(), (data) => ({
    ...data,
    steps: [{ ...data.steps[0]!, u: -2.5 }, ...data.steps.slice(1)],
    segments: [
      line('a', -1, 1, -1, 3),
      line('offset', -1, 3, 0, 3),
      line('down', 0, 3, 0, 4),
      ...data.segments.slice(1),
    ],
    connections: [link('left', 'a', 'c', 'a', 'offset', 'down', 'tail'), data.connections[1]!],
  }));
  expect(alternate.steps[0]!.u).not.toEqual(straight.steps[0]!.u);
  expect(alternate.connections[0]!.segments).toEqual(['a', 'offset', 'down', 'tail']);
  expect(draw()).toEqual(straight);
});

it('rejects invalid data fields and sparse tables without invoking getters', () => {
  for (const geometryRevision of [-1, 0.5, 2 ** 53, NaN]) {
    expect(() => layoutDiagram(sheet(), (v) => v, { geometryRevision })).toThrow(
      /geometryRevision/,
    );
  }
  const get = vi.fn(() => 0);
  const original = draw();
  const { steps, segments, connections } = original;
  const a = steps[0]!;
  const left = connections[0]!;
  function badStep(fields: object) {
    return { steps: [{ ...a, ...fields }, ...steps.slice(1)] };
  }
  function badLink(fields: object) {
    return { connections: [{ ...left, ...fields }, ...connections.slice(1)] };
  }
  const exit = { u: -0.75, v: 2, text: 'Yes' };
  const labeled = { ...left, exit };
  expect(draw({ connections: [labeled, ...connections.slice(1)] }).connections[0]!.exit).toEqual(
    exit,
  );
  const invalidCases: [object, RegExp][] = [
    [{ steps: [] }, /at least one/],
    [{ steps: [a, ...steps] }, /Duplicate step/],
    [{ containerId: 'a' }, /conflicts/],
    [{ steps: Array<DiagramStep>(2) }, /data property steps\.0/],
    [
      { steps: [Object.defineProperty({ ...a }, 'u', { get }), ...steps.slice(1)] },
      /data property a\.u/,
    ],
    [badStep({ u: NaN }), /Non-finite a\.u/],
    [badStep({ id: '' }), /nonempty ID/],
    [badStep({ shape: 'circle' }), /shape of a/],
    [badStep({ footprint: [1, Infinity] }), /footprint spanV/],
    [badStep({ ports: [...a.ports, ...a.ports] }), /Duplicate port/],
    [badStep({ ports: [{ ...a.ports[0]!, z: 1 }] }), /Port above/],
    [{ segments: [...segments, segments[0]] }, /Duplicate segment/],
    [{ segments: [...segments, line('free', 7, 8, 7, 9)] }, /Unused segment free/],
    [{ connections: [...connections, left] }, /Duplicate connection/],
    [badLink({ directed: 1 }), /directed flag/],
    [
      badLink({ segments: ['a'].concat(Array<string>(1), 'tail') }),
      /data property left\.segments\.1/,
    ],
    [badLink({ exit: { ...exit, text: 'x\ny' } }), /unsupported diagram text at left\.exit/],
    [badLink({ exit: { ...exit, text: '🙂' } }), /unsupported diagram text at left\.exit/],
    [badLink({ target: { entityId: 'c' } }), /left\.target\.portId/],
    [badLink({ source: { entityId: 'a', portId: '?' } }), /Unknown port/],
    [{ geometryRevision: undefined }, /geometryRevision/],
  ];
  for (const [invalid, reason] of invalidCases) {
    const validate = () => checkDiagram({ ...original, ...invalid });
    expect(validate).toThrow(RangeError);
    expect(validate).toThrow(reason);
  }
  for (const proto of [{ exit }, Object.defineProperty({}, 'exit', { get })]) {
    const inherited = Object.assign(Object.create(proto) as DiagramConnection, left);
    expect(() => draw({ connections: [inherited, ...connections.slice(1)] })).toThrow(
      /data property left\.exit/,
    );
  }
  expect(get).not.toHaveBeenCalled();
});

it('bounds the dense sum of references even when all strokes are shared', () => {
  const [left, right] = sheet().connections;
  // 15,997 two-stroke paths and two three-stroke paths. Changing just
  // the last path to take the longer branch consumes one more reference.
  function many(last: DiagramConnection) {
    const connections = Array.from({ length: 15_999 }, (_, i) => ({
      ...(i === 15_998 ? last : i < 2 ? right! : left!),
      id: String(i),
    }));
    return draw({ connections });
  }
  const full = many(left!);
  expect(full.connections.reduce((n, c) => n + c.segments.length, 0)).toBe(32_000);
  expect(() => many(right!)).toThrow(/budget exceeded by 15998\.segments/);
});

it('checks lengths in either step order, down to the last representable bit', () => {
  function pair(height: number, gap: number, reverse: boolean) {
    const a = {
      ...step('a', 0, -height, port('vMax', 1.5, height)),
      footprint: [3, height] as const,
    };
    const b = step('b', 0, gap, port('vMin', 1.5, 0));
    return draw({
      steps: reverse ? [b, a] : [a, b],
      segments: [line('s', 1.5, 0, 1.5, gap)],
      connections: [{ ...link('ab', 'a', 'b', 's'), directed: false }],
    });
  }
  const min = 8 / diagramReadingZoom;
  for (const reverse of [false, true]) {
    expect(() => pair(1.3, min - Number.EPSILON / 8, reverse)).toThrow(/Short segment/);
    expect(checkDiagram(pair(1.5, min, reverse)).gap).toBe(min);
    // Packing the second corner to Float32 moves it inside the clearance.
    expect(() => pair(1, min, reverse)).toThrow(/clearance/);
  }
});

it('rejects a short stroke even when subtracting its endpoints rounds up to the minimum', () => {
  const minimum = 8 / diagramReadingZoom;
  const left = -1.5 - minimum;
  const from = left + 1.5;
  const end = from + minimum;
  function across(v: number, to: number) {
    return draw({
      steps: [
        { ...step('a', left, v, port('uMax', 1.5, 0.9)), footprint: [1.5, 0.9] },
        { ...step('b', to, v + 0.9, port('uMin', 0, 0)), footprint: [1, 1] },
      ],
      segments: [line('s', from, v + 0.9, to, v + 0.9)],
      connections: [{ ...link('ab', 'a', 'b', 's'), directed: false }],
    });
  }
  const short = end - 2 ** -70;
  expect(short - from).toBe(minimum);
  for (const v of [0, 1e6]) {
    expect(() => across(v, short)).toThrow(RangeError);
    expect(across(v, end).steps).toHaveLength(2);
  }
});

it('keeps the arrow clear of the source step or preceding stroke', () => {
  function approach(px: number, bend: boolean, directed = true) {
    const end = px / diagramReadingZoom;
    const source = bend
      ? step('a', 0, -0.5, port('uMax', 1, 0.5))
      : step('a', 2.5, -1, port('vMax', 0.5, 1));
    const last = line('s', 3, 0, 3, end);
    const path = bend ? [line('i', 1, 0, 3, 0), last] : [last];
    return draw({
      steps: [
        { ...source, footprint: [1, 1] },
        { ...step('b', 2.5, end, port('vMin', 0.5, 0)), footprint: [1, 1] },
      ],
      segments: path,
      connections: [{ ...link('ab', 'a', 'b', ...path.map((s) => s.id)), directed }],
    });
  }
  for (const bend of [false, true]) {
    expect(approach(12, bend, false).steps).toHaveLength(2);
    expect(() => approach(11, bend)).toThrow(/Short segment/);
    expect(() => approach(12, bend)).toThrow(/clearance/);
    expect(approach(16, bend).steps).toHaveLength(2);
  }
});

it('rejects equal exit distances to a parallel stroke or its endpoint regardless of order', () => {
  function exits(offset: number, bottom: number, u: number, v: number, tie = true) {
    const a = step('a', -1.3, 0, port('vMax', 1.3, 1));
    const b = step('b', offset - 1.5, bottom - 1, port('vMax', 1.5, 1));
    const c = step('c', -1.5, 9, port('vMin', 1.5, 0));
    const d = step('d', offset - 1.5, 12, port('vMin', 1.5, 0));
    for (const steps of [
      [a, b, c, d],
      [d, c, b, a],
    ]) {
      const plan = (x: number) =>
        draw({
          steps,
          segments: [line('x', 0, 1, 0, 9), line('y', offset, bottom, offset, 12)],
          connections: [
            { ...link('x', 'a', 'c', 'x'), exit: { u: x, v, text: 'Yes' } },
            link('y', 'b', 'd', 'y'),
          ],
        });
      if (tie) {
        expect(() => plan(u)).toThrow(/Ambiguous exit/);
      } else {
        expect(plan(u).connections[0]!.exit?.text).toBe('Yes');
      }
      expect(() => plan(u + 1e-6)).toThrow(/Ambiguous exit/);
      expect(plan(u - 1e-6).connections[0]!.exit?.text).toBe('Yes');
    }
  }
  exits(4, 1, 2, 3);
  // The competing endpoint moves away, but 4 + 2^-60 still rounds to 4.
  exits(4, 3, 2, 3);
  exits(4, 3 + 2 ** -30, 2, 3, false);
  // 21² + 220² = 221². Both distances are exactly 221/64.
  exits(242 / 64, 540 / 64, 221 / 64, 5);
});

it('checks the same chunk-local and world footprint endpoints as the packer', () => {
  function blocks(u: number, width: number) {
    return draw({
      steps: [
        { ...step('a', u, 0), footprint: [10.5, 1], text: 'I' },
        { ...step('b', u + 5, 2), footprint: [width, 1], text: 'I' },
      ],
      segments: [],
      connections: [],
    });
  }
  for (const u of [2 ** 52 + 3, -(2 ** 52) - 13]) {
    expect(() => blocks(u, 0.5000000000000001)).toThrow(/Collapsed footprint of b/);
    expect(packDiagram(checkDiagram(blocks(u, 0.51))).nodes).toHaveLength(2);
  }
});

it('validates required glyphs, real shape padding, ports and direction', () => {
  const { steps, connections } = sheet();
  const a = steps[0]!;
  function first(changes: Partial<DiagramStep>) {
    return draw({ steps: [{ ...a, ...changes }, ...steps.slice(1)] });
  }
  for (const text of [
    '',
    '   ',
    'line\nbreak',
    '\t',
    '\ud800',
    '🙂',
    '字',
    'A very long line in a small step',
  ]) {
    expect(() => first({ text })).toThrow(RangeError);
  }
  expect(first({ text: 'Ready?' }).steps[0]!.footprint).toEqual([3, 1]);
  expect(() => first({ shape: 'diamond', text: 'Ready?' })).toThrow(/fit/);
  expect(() => first({ shape: 'diamond', ports: [port('vMax', 1, 1)] })).toThrow(/vertex/);
  expect(() => first({ shape: 'diamond', ports: [port('uMax', 3, 0.625)] })).toThrow(/vertex/);
  expect(() => first({ u: 0, ports: [port('uMin', 0, 1)] })).toThrow(/side/);
  expect(() => first({ v: 0.125 })).toThrow(/endpoint/);
  expect(() =>
    draw({ connections: [connections[0]!, { ...connections[1]!, directed: false }] }),
  ).toThrow(/marker/);
  expect(
    checkDiagram(draw({ connections: connections.map((c) => ({ ...c, directed: false })) })).arrows
      .size,
  ).toBe(0);
});

it('distinguishes authored joins from overlap, contact, gaps, cycles and wrong order', () => {
  const { segments, connections, steps } = sheet();
  const right = connections[1]!;
  for (const path of [[], ['b', '?'], ['turn', 'b', 'tail'], ['b', 'turn', 'tail', 'tail']]) {
    expect(() => draw({ connections: [connections[0]!, { ...right, segments: path }] })).toThrow(
      RangeError,
    );
  }
  // Keep the original paths so every segment still has an owner.
  expect(() =>
    draw({ connections: [...connections, link('omitted', 'b', 'c', 'b', 'tail')] }),
  ).toThrow(/Discontinuity at tail/);
  for (const turn of [
    line('turn', 0, 4, 4, 4),
    line('turn', 4, 4, 4, 4),
    line('turn', 4, 4, 0.1, 4),
    line('turn', 4, 4, 0, 4.01),
  ]) {
    expect(() => draw({ segments: [segments[0]!, segments[1]!, turn, segments[3]!] })).toThrow(
      RangeError,
    );
  }
  expect(() => draw({ segments: [...segments, line('diagonal', 1, 2, 2, 3)] })).toThrow(
    /nonzero axial/,
  );
  expect(() => draw({ segments: [...segments, line('reverse', 0, 5, 0, 4)] })).toThrow(
    /Overlapping/,
  );
  expect(() => draw({ steps: [...steps, step('block', -1.5, 2)] })).toThrow(/clearance/);
  expect(() => draw({ steps: [...steps, step('close', 1.55, 0)] })).toThrow(/clearance/);
  expect(() =>
    draw({ steps: [step('a', -1.5, 0, port('vMax', 1.500001, 1)), ...steps.slice(1)] }),
  ).toThrow(/Wrong endpoint/);
  expect(() => draw({ segments: [...segments, line('side', 0, 1, 1, 1)] })).toThrow(
    /Ambiguous endpoint/,
  );
  const alias = port('vMax', 1.5, 1, 'alias');
  expect(() =>
    draw({
      steps: [{ ...steps[0]!, ports: [...steps[0]!.ports, alias] }, ...steps.slice(1)],
      connections: [
        ...connections,
        { ...connections[0]!, id: 'alias', source: { entityId: 'a', portId: alias.id } },
      ],
    }),
  ).toThrow(/Ambiguous endpoint/);
});

it('rejects a return to a visited junction even when every turn is connected', () => {
  const segments = [
    line('in', 0, 1, 0, 4),
    line('east', 0, 4, 2, 4),
    line('south', 2, 4, 2, 6),
    line('west', 2, 6, 0, 6),
    line('back', 0, 6, 0, 4),
    line('out', 0, 4, -3, 4),
  ];
  expect(() =>
    draw({
      steps: [step('a', -1.5, 0, port('vMax', 1.5, 1)), step('b', -6, 3.5, port('uMax', 3, 0.5))],
      segments,
      connections: [
        link('direct', 'a', 'b', 'in', 'out'),
        link('loop', 'a', 'b', ...segments.map((s) => s.id)),
      ],
    }),
  ).toThrow(/Loop at back/);
});

it('requires a connected set of declared turns at a junction, including split crossings', () => {
  const steps = [
    step('n', -1.5, 0, port('vMax', 1.5, 1)),
    step('s', -1.5, 7, port('vMin', 1.5, 0)),
    step('w', -6, 3.5, port('uMax', 3, 0.5)),
    step('e', 3, 3.5, port('uMin', 0, 0.5)),
  ];
  const ns = [line('n', 0, 1, 0, 4), line('s', 0, 4, 0, 7)];
  const we = [line('w', -3, 4, 0, 4), line('e', 0, 4, 3, 4)];
  for (const vertical of [ns, [line('ns', 0, 1, 0, 7)]]) {
    for (const horizontal of [we, [line('we', -3, 4, 3, 4)]]) {
      const connections = [
        link('v', 'n', 's', ...vertical.map((s) => s.id)),
        link('h', 'w', 'e', ...horizontal.map((s) => s.id)),
      ];
      expect(() => draw({ steps, connections, segments: [...vertical, ...horizontal] })).toThrow(
        RangeError,
      );
    }
  }
  const connections = [
    link('v', 'n', 's', 'n', 's'),
    link('h', 'w', 'e', 'w', 'e'),
    link('turn', 'n', 'e', 'n', 'e'),
  ];
  expect(draw({ steps, connections, segments: [...ns, ...we] }).connections).toHaveLength(3);
  expect(() =>
    draw({
      steps,
      connections: [
        { ...connections[0]!, exit: { text: 'Yes', u: -0.75, v: 2 } },
        ...connections.slice(1),
      ],
      segments: [...ns, ...we],
    }),
  ).toThrow(/Shared/);
});

it('reserves both arrow wings without using them to set the overview threshold', () => {
  function parallel(gap: number, first: boolean, second: boolean, start = 0.25, base = 0) {
    const offsets = [start, start + gap];
    const ports = (left: boolean) =>
      offsets.map((v, i) => port(left ? 'uMax' : 'uMin', left ? 3 : 0, v, String(i)));
    return checkDiagram(
      draw({
        steps: [
          step('a', -3, base, ...ports(true)),
          step('b', 5, base, ...ports(false)),
          step('c', 10, Math.max(0, base - 32)),
        ],
        segments: offsets.map((v, i) => line(String(i), 0, base + v, 5, base + v)),
        connections: [first, second].map((directed, i) => ({
          id: String(i),
          source: { entityId: 'a', portId: String(i) },
          target: { entityId: 'b', portId: String(i) },
          directed,
          segments: [String(i)],
        })),
      }),
    ).gap;
  }
  expect(parallel(0.1875, false, false)).toBe(0.1875);
  expect(() => parallel(0.1875, true, false)).toThrow(/clearance/);
  expect(parallel(0.3125, false, true)).toBe(0.3125);
  expect(() => parallel(0.3125, true, true)).toThrow(/clearance/);
  expect(parallel(0.5, true, true)).toBe(0.5);
  for (const base of [0, 32, 1e6]) {
    expect(parallel(0.25, true, false, 0.5, base)).toBe(0.25);
    expect(parallel(0.25, false, true, 0.5, base)).toBe(0.25);
  }
  const tiny = Number.EPSILON / 8;
  expect(() => parallel(0.25 - tiny, false, true, tiny)).toThrow(/clearance/);
});

it('preserves step clearance when a distant step moves the sheet origin', () => {
  expect(() =>
    draw({
      steps: [step('a', 0, 0), step('far', 100, 0), step('b', 0.5, 0)],
      segments: [],
      connections: [],
    }),
  ).toThrow(/clearance/);
  for (const x of [16, 1024]) {
    for (const extra of [[], [step('c', 0, 0)]]) {
      const pair = (width: number) =>
        draw({
          steps: [{ ...step('a', x, 0), footprint: [width, 1] }, step('b', x + 2, 0), ...extra],
          segments: [],
          connections: [],
        });
      expect(pair(1.83333333333333).steps).toHaveLength(2 + extra.length);
      expect(() => pair(1.8333333333333335)).toThrow(/clearance/);
    }
  }
});

it('uses the same clearance on an axis and beyond its corner', () => {
  function pair(x: number, width: number, u: number, y: number) {
    return draw({
      steps: [{ ...step('a', x, -1), footprint: [width, 1], text: 'I' }, step('b', u, y)],
      segments: [],
      connections: [],
    });
  }
  for (const y of [0, 2 ** -30, 2 ** -29]) {
    expect(pair(-1.5, 1.5, 8 / diagramReadingZoom, y).steps).toHaveLength(2);
  }
  // The actual gap is 12 * 2^-60 short even though subtraction rounds up.
  expect(() => pair(0.02, 0.55, 0.7366666666666667, 0)).toThrow(/clearance/);
});

it('compares packed corners before rounding their shared chunk origin back in', () => {
  function pair(a: number, b: number, w: number, h: number) {
    return draw({
      steps: [{ ...step('a', a, a), footprint: [w, h] }, step('b', b, b)],
      segments: [],
      connections: [],
    });
  }
  // The packed anchors in both cases are (0.5, 0.5) and (1.5, 1.5).
  expect(pair(0.001, 1.0010000000000001, 0.85, 0.9273516842743221).steps).toHaveLength(2);
  expect(() => pair(0.1, 1.1, 0.99668, 0.8333664038143035)).toThrow(/clearance/);
});

it('distinguishes diagonal corner gaps on either side of eight pixels', () => {
  // Compare integer squared distances on the exact grid of these inputs.
  const scale = 2 ** 75;
  const units = (n: number) => BigInt(n * scale);
  for (const [origin, u, v, width, height] of [
    [-1, 0.00127, 0.00118, 0.9386804, 0.8467121400756203],
    [0, 1, 1, 0.99668, 0.8333664038143035],
  ] as const) {
    for (const h of [height - 2 ** -53, height, height + 2 ** -53]) {
      const plan = () =>
        draw({
          steps: [
            { ...step('a', origin, origin), footprint: [width, h] },
            { ...step('b', u, v), footprint: [1, 1] },
          ],
          segments: [],
          connections: [],
        });
      const dx = units(u) - units(origin) - units(width);
      const dy = units(v) - units(origin) - units(h);
      if (dx * dx + dy * dy < units(8 / diagramReadingZoom) ** 2n) {
        expect(plan).toThrow(/clearance/);
      } else {
        expect(plan().steps).toHaveLength(2);
      }
    }
  }
});

it('keeps eight pixels between an arrow wing and either side of a step', () => {
  function approach(above: boolean, height: number) {
    return draw({
      steps: [
        { ...step('a', 0, 0, port('uMax', 1, 1)), footprint: [1, 2] },
        { ...step('b', 5, above ? 1 : 0, port('uMin', 0, above ? 0 : 1)), footprint: [1, 1] },
        { ...step('c', 4.75, above ? 0 : 1.25), footprint: [1, height] },
      ],
      segments: [line('p', 1, 1, 5, 1)],
      connections: [link('p', 'a', 'b', 'p')],
    });
  }
  for (const above of [false, true]) {
    expect(approach(above, 0.75).steps).toHaveLength(3);
  }
  expect(approach(true, 0.75 - 2 ** -53).steps).toHaveLength(3);
  expect(() => approach(true, 0.75 + 2 ** -53)).toThrow(/clearance/);
});

it('preserves the wing clearance when the anchor difference rounds in either direction', () => {
  for (const top of [0.13, 0.14, -0.89, -0.9]) {
    const bottom = top > 0 ? 1 : 0;
    const axis = bottom + 0.25;
    const start = top > 0 ? 0 : -2.5;
    const plan = (height: number) =>
      draw({
        steps: [
          { ...step('a', 0, start, port('uMax', 1, axis - start)), footprint: [1, 3] },
          { ...step('b', 5, axis, port('uMin', 0, 0)), footprint: [1, 1] },
          { ...step('c', 4.75, top), footprint: [1, height] },
        ],
        segments: [line('p', 1, axis, 5, axis)],
        connections: [link('p', 'a', 'b', 'p')],
      });
    const exact = bottom - top;
    expect(plan(exact - 2 ** -53).steps).toHaveLength(3);
    expect(plan(exact).steps).toHaveLength(3);
    expect(() => plan(exact + 2 ** -53)).toThrow(/clearance/);
  }
});

it('includes the reach of a later arrow when sweeping past a step', () => {
  function approach(h: number, directed = true) {
    return draw({
      steps: [
        { ...step('a', 0, 0, port('uMax', 1, 1)), footprint: [1, 1] },
        step('b', 5, 1, port('uMin', 0, 0)),
        { ...step('c', 3.75, 0), footprint: [1, h] },
      ],
      segments: [line('p', 1, 1, 1.1875, 1), line('q', 1.1875, 1, 5, 1)],
      connections: [{ ...link('s', 'a', 'b', 'p', 'q'), directed }],
    });
  }
  expect(approach(0.8125, false).steps).toHaveLength(3);
  expect(() => approach(0.8125)).toThrow(/clearance/);
  expect(approach(0.75).steps).toHaveLength(3);
});

it('rejects a step that clears the axis and target but obstructs the arrow', () => {
  function approach(directed: boolean) {
    return draw({
      steps: [
        step('a', -1.5, 0, port('vMax', 1.5, 1)),
        step('b', -1.5, 5, port('vMin', 1.5, 0)),
        step('c', 0.1875, 3.8125),
      ],
      segments: [line('axis', 0, 1, 0, 5)],
      connections: [{ ...link('ab', 'a', 'b', 'axis'), directed }],
    });
  }
  expect(checkDiagram(approach(false)).gap).toBe(0.1875);
  expect(() => approach(true)).toThrow(/clearance/);
});

it('associates each exit with one unambiguous, unobstructed first stroke', () => {
  const {
    steps: [a, b, c],
  } = sheet();
  function parallel(u: number, v = 3, other: DiagramStep[] = [], second?: number) {
    return draw({
      steps: [a!, b!, c!, { ...c!, id: 'd', u: 2.5 }, ...other],
      segments: [line('x', 0, 1, 0, 5), line('y', 4, 1, 4, 5)],
      connections: [
        { ...link('x', 'a', 'c', 'x'), exit: { u, v, text: 'Yes' } },
        {
          ...link('y', 'b', 'd', 'y'),
          ...(second === undefined ? {} : { exit: { u: second, v, text: 'Yes' } }),
        },
      ],
    });
  }
  expect(parallel(0.5).connections[0]!.exit?.text).toBe('Yes');
  // The last representable position before the bisector is still closer.
  expect(parallel(2 - 2 ** -52).connections).toHaveLength(2);
  for (const u of [0, 2, 4.5]) {
    expect(() => parallel(u)).toThrow(RangeError);
  }
  expect(() => parallel(-2.5, -0.5)).toThrow(/Exit outside first segment/);
  expect(() => parallel(0.5, 5)).toThrow(/Exit outside first segment/);
  expect(parallel(1.25, 3, [], 2.75).connections).toHaveLength(2);
  expect(() => parallel(1.95, 3, [], 2.05)).toThrow(/Obstructed exit/);
  expect(() => parallel(0.38)).toThrow(/Exit intersects line/);
  expect(() => parallel(-0.9, 1.3)).toThrow(/Obstructed exit/);
  expect(() => parallel(1.9, 3, [{ ...step('x', 0.25, 2.5), footprint: [1, 1] }])).toThrow(/exit/);
});

it('separates padded exit boxes from the first stroke before rounding their edges', () => {
  function label(x: number, left: number, center: number, extra: DiagramStep[] = []) {
    return draw({
      steps: [
        { ...step('a', left, 0, port('vMax', x - left, 1)), footprint: [1, 1] },
        { ...step('b', left, 5, port('vMin', x - left, 0)), footprint: [1, 1] },
        ...extra,
      ],
      segments: [line('s', x, 1, x, 5)],
      connections: [{ ...link('s', 'a', 'b', 's'), exit: { text: 'Yes', u: center, v: 3 } }],
    });
  }
  // With this font the exact left edge of the padded title is 0.407.
  const touch = 0.8302499967018763;
  expect(() => label(0.407, 0, touch)).toThrow(/Exit intersects line/);
  expect(label(0.407, 0, touch + 2 ** -53).steps).toHaveLength(2);
  const block: DiagramStep = { ...step('i', 0, 2.5), footprint: [0.407, 1] };
  expect(() => label(2, 1.5, touch, [block])).toThrow(/Obstructed exit/);
  expect(label(2, 1.5, touch + 2 ** -53, [block]).steps).toHaveLength(3);
  const far = step('far', 0, 2.5);
  for (const extra of [[], [far]]) {
    expect(label(8, 7.5, 8.423249996701877, extra).steps).toHaveLength(2 + extra.length);
  }
  // Packing the distant corner into the same chunk can close the gap.
  const obstacle = (u: number) => label(0, -0.5, 0.5, [step('c', u, 2.5)]);
  expect(() => obstacle(0.92325)).toThrow(/Obstructed exit/);
  expect(obstacle(0.923251).steps).toHaveLength(3);
});

it('protects the exit from the arrow at a corner port independently of its target', () => {
  const corner = (directed: boolean) =>
    draw({
      steps: [step('a', -1.5, 0, port('vMax', 1.5, 1)), step('c', 0, 5, port('vMin', 0, 0))],
      segments: [line('x', 0, 1, 0, 5)],
      connections: [
        { ...link('x', 'a', 'c', 'x'), directed, exit: { text: 'Yes', u: -0.43, v: 4.52 } },
      ],
    });
  expect(corner(false).connections).toHaveLength(1);
  expect(() => corner(true)).toThrow(/Obstructed exit/);
});

it('reserves the horizontal padding of step text', () => {
  const narrow = (width: number) =>
    draw({
      steps: [{ ...step('a', 0, 0), text: 'W', footprint: [width, 1] }],
      segments: [],
      connections: [],
    });
  expect(narrow(0.75).steps).toHaveLength(1);
  expect(() => narrow(0.45)).toThrow(/Text does not fit/);
});

it('rejects a collapsed reverse section before packing', () => {
  function reverse(w: number) {
    return draw({
      steps: [
        { ...step('a', 0, 0, port('uMax', w, 0.5)), footprint: [w, 1] },
        step('b', 64, 0, port('uMin', 0, 0.5)),
      ],
      segments: [line('s', 64, 0.5, w, 0.5)],
      connections: [link('s', 'b', 'a', 's')],
    });
  }
  expect(() => reverse(15.5 - 2 ** -49)).toThrow(/Collapsed section/);
  for (const w of [15.5, 15.5 - 2 ** -47]) {
    expect(packDiagram(checkDiagram(reverse(w))).chunks).toHaveLength(5);
  }
});

it('checks physical port precision after packing at large positive and negative origins', () => {
  function shifted(u: number, v: number, width = 1.5, reverse = false) {
    const start = v + 1.375,
      end = v + 3;
    return draw({
      steps: [
        { ...step('a', u, v, port('vMax', width, 1.375)), footprint: [3, 1.375] },
        step('b', u, v + 3, port('vMin', width, 0)),
      ],
      segments: [line('s', u + width, reverse ? end : start, u + width, reverse ? start : end)],
      connections: [reverse ? link('edge', 'b', 'a', 's') : link('edge', 'a', 'b', 's')],
    });
  }
  for (const reverse of [false, true]) {
    expect(shifted(-1e6, 1e6, 1.5, reverse).steps[1]!.v).toBe(1e6 + 3);
    expect(() => shifted(0, 2 ** 50, 1.5, reverse)).toThrow(/Packed port/);
  }
  expect(() => shifted(2 ** 50, 0, 1.375)).toThrow(/Packed port/);
});

it('preserves both outer margins after splitting the field at large origins', () => {
  function field(u: number, v: number, width: number) {
    return draw({
      steps: [{ ...step('a', u, v), footprint: [width, 1] }],
      segments: [],
      connections: [],
    });
  }
  for (const sign of [-1, 1]) {
    const near = sign * 1e6;
    const valid = packDiagram(checkDiagram(field(near, -near, 19.375)));
    const last = valid.chunks.find((chunk) => chunk.cellU === 1)!;
    expect(near - valid.origin.u).toBe(0.5);
    expect(last.origin[0]! - near + last.ground.maxU[0]! - 19.375).toBe(0.5);
    // Rounding the far edge can put the ground inside an unconnected step.
    expect(() => field(sign * (2 ** 52 + 25), 0, 3.4)).toThrow(/field margin on u/);
    expect(() => field(0, sign * (2 ** 52 + 24), 3)).toThrow(/field margin on v/);
  }
});

it('keeps the same outer margin when a distant step changes the local origin', () => {
  for (const axis of ['u', 'v']) {
    for (const x of [2 ** 47 + 0.5, -(2 ** 47) + 0.5]) {
      const block = (id: string, start: number, size: number): DiagramStep =>
        axis === 'u'
          ? { ...step(id, start, 0), footprint: [size, 1] }
          : { ...step(id, 0, start), footprint: [1, size] };
      for (const [shift, excess] of [
        [16, 2 ** -49],
        [4096, 2 ** -42],
      ] as const) {
        const field = (extra: number) =>
          draw({
            steps: [block('a', x, 1.5), block('b', x + shift, 1.5 + 2 ** -16 + extra)],
            segments: [],
            connections: [],
          });
        expect(field(0).steps).toHaveLength(2);
        expect(() => field(excess)).toThrow('Lost diagram field margin on ' + axis);
      }
    }
  }
});

it('rejects a collapsed slice of the field outline even when its ground still fits', () => {
  const x = 0.5 - 2 ** -49;
  for (const vertical of [false, true]) {
    const field = (size: number) =>
      draw({
        steps: [
          {
            ...step('I', vertical ? 0 : x, vertical ? x : 0),
            footprint: vertical ? [1, size] : [size, 1],
          },
        ],
        segments: [],
        connections: [],
      });
    expect(packDiagram(checkDiagram(field(15))).chunks).toHaveLength(1);
    expect(() => field(15 + 2 ** -48)).toThrow(/Collapsed field outline/);
    expect(packDiagram(checkDiagram(field(15 + 2 ** -47))).chunks).toHaveLength(2);
  }
});

it('bounds all potential rows before expanding a huge field', () => {
  function field(width: number, text = 'a') {
    return draw({
      steps: [{ ...step('a', 0, 0), text, footprint: [width, 1] }],
      segments: [],
      connections: [],
    });
  }
  // One row of cells, two long edges, two short edges, two outlines, one glyph.
  const width = ((32000 - 2 - 8 - 1) / 3) * 16 - 1;
  expect(field(width).steps).toHaveLength(1);
  expect(() => field(width, 'ab')).toThrow(/budget/);
  expect(() => field(2 ** 32 - 1)).toThrow(RangeError);
});

it('counts every section and its highlight plus one pair of arrow wings per layer', () => {
  // 6,395 cells, 12,792 perimeter sections, 16 step strokes, 12,790 route
  // strokes and 4 arrow strokes leave room for exactly three glyphs.
  const end = 6395 * 16 - 4;
  const wide = (text: string, directed: boolean, exit?: string) =>
    draw({
      steps: [
        step('A', 0, 0, port('uMax', 3, 0.5)),
        { ...step('B', end, 0, port('uMin', 0, 0.5)), text },
      ],
      segments: [line('x', 3, 0.5, end, 0.5)],
      connections: [
        {
          ...link('x', 'A', 'B', 'x'),
          directed,
          ...(exit ? { exit: { text: exit, u: 6, v: 1.75 } } : {}),
        },
      ],
    });
  expect(wide('BB', true).segments).toHaveLength(1);
  expect(() => wide('BBB', true)).toThrow(/row budget exceeded at segment x/);
  expect(wide('B', true, 'I').segments).toHaveLength(1);
  expect(() => wide('B', true, 'II')).toThrow(/row budget exceeded at segment x/);
  expect(wide('BBB', false).segments).toHaveLength(1);
});

it('packs each stroke once and preserves the exact port and section coordinates in either direction', () => {
  const joined = packDiagram(checkDiagram(draw()));
  expect(joined.corridorIds).toEqual(['a', 'b', 'turn', 'tail']);
  expect(joined.edges.map((e) => e.id)).toEqual(['left', 'right']);
  expect(joined.edgeSpans.startU).toHaveLength(0);
  for (const sign of [-1, 1]) {
    const u = sign * 1e6,
      v = -u;
    const source = step('a', u, v, sign > 0 ? port('vMax', 1.375, 1) : port('vMin', 1.375, 0));
    const target = step(
      'b',
      u,
      v + sign * 40,
      sign > 0 ? port('vMin', 1.375, 0) : port('vMax', 1.375, 1),
    );
    const from = v + source.ports[0]!.v;
    const to = target.v + target.ports[0]!.v;
    const snapshot = packDiagram(
      checkDiagram(
        draw({
          steps: [source, target],
          segments: [line('long', u + 1.375, from, u + 1.375, to)],
          connections: [link('pair', 'a', 'b', 'long')],
        }),
      ),
    );
    const { corridorSpans: spans } = snapshot;
    expect([...spans.startV]).toEqual([from]);
    expect([...spans.endV]).toEqual([to]);
    const sections = snapshot.chunks
      .map(({ nodes, corridors, origin }) => {
        expect([...corridors.pathIndex]).toEqual([0]);
        const rank = nodes.entityIndex[0];
        if (rank !== undefined) {
          const { ports } = snapshot.nodes[rank]!;
          expect(nodes.u[0]! + ports[0]!.u).toBe(spans.startU[0]! - origin[0]!);
          expect(nodes.v[0]! + ports[0]!.v).toBe((rank === 0 ? from : to) - origin[1]!);
        }
        return [corridors.t0[0]!, corridors.t1[0]!];
      })
      .sort((a, b) => a[0]! - b[0]!);
    const cuts = sign > 0 ? [0, 14.5 / 39, 30.5 / 39, 1] : [0, 8.5 / 39, 24.5 / 39, 1];
    expect(sections).toHaveLength(3);
    for (const [index, section] of sections.entries()) {
      expect(section[0]).toBeCloseTo(cuts[index]!, 14);
      expect(section[1]).toBeCloseTo(cuts[index + 1]!, 14);
    }
  }
});
