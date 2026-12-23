// @vitest-environment node
import { expect, it } from 'vitest';
import { layoutDiagram, type PlanDiagram, type DiagramStep } from 'strategl/layout';
import { checkSheet, type Sheet } from './language.js';
import { drawSheet } from './silhouette.js';

const action = (id: string, text = id) => ({ id, kind: 'action' as const, text });
const address = (id: string, target: string) => ({ kind: 'address' as const, id, target });
const question = { text: 'Publish?', predicateKey: 'current', downWhen: true } as const;
const fork = {
  id: 'q',
  kind: 'fork',
  ...question,
  down: [action('send')],
  right: [action('skip')],
} as const;
const loop = {
  id: 'more',
  kind: 'split',
  ...question,
  text: 'Another item?',
  down: { actions: [], address: address('back', 'work') },
  right: { actions: [], address: address('next', 'done') },
} as const;
const first = { id: 'work', text: 'Send', body: [fork], exit: loop };
const done = { id: 'done', text: 'Finish', body: [], exit: { id: 'end', kind: 'end' } } as const;
const title = { id: 'title', text: 'Deliver orders' };
const source = { title, branches: [first, done] } satisfies Sheet;
const center = (s: DiagramStep) => s.u + s.footprint[0] / 2;
const bottom = (s: DiagramStep) => s.v + s.footprint[1];

function audit(d: PlanDiagram) {
  const step = (id: string) => d.steps.find((s) => s.id === id)!;
  const owners = new Map(d.segments.map((s) => [s.id, [] as string[]]));
  const names = ['title', 'work', 'q', 'send', 'skip', 'more', 'back', 'next', 'done', 'end'];
  expect(d.steps.map((s) => s.id)).toEqual(names);
  expect(d.steps.map((s) => s.shape)).toEqual([
    'capsule',
    'pentagon-down-marked',
    'hexagon',
    'rectangle',
    'rectangle',
    'hexagon',
    'pentagon-up-marked',
    'pentagon-up',
    'pentagon-down',
    'capsule',
  ]);
  expect(d.steps.map((s) => s.text)).toEqual([
    'Deliver orders',
    'Send',
    'Publish?',
    'send',
    'skip',
    'Another item?',
    'Send',
    'Finish',
    'Finish',
    'End',
  ]);
  for (const {
    id,
    footprint: [w, h],
    ports,
  } of d.steps) {
    const expected = [];
    if (id !== 'title') {
      expected.push({ id: 'in', side: 'vMin', u: w / 2, v: 0, z: 0 });
    }
    if (id !== 'end') {
      expected.push({ id: 'down', side: 'vMax', u: w / 2, v: h, z: 0 });
    }
    if (id === 'q' || id === 'more') {
      expected.push({ id: 'right', side: 'uMax', u: w, v: h / 2, z: 0 });
    }
    expect(ports, id + ' ports').toEqual(expected);
  }
  expect(step('done').v).toBe(step('work').v);
  expect(bottom(step('back'))).toBe(bottom(step('next')));
  const axis = center(step('work'));
  for (const id of ['title', 'q', 'send', 'more', 'back']) {
    expect(center(step(id)), id).toBe(axis);
  }
  expect(center(step('done'))).toBe(center(step('end')));
  for (const id of ['skip', 'next']) {
    expect(center(step(id))).toBeGreaterThan(axis);
    expect(center(step(id))).toBeLessThan(center(step('done')));
  }
  expect(d.connections).toHaveLength(12);
  const directions = new Map<string, string>();
  for (const c of d.connections) {
    expect(c.directed).toBe(false);
    const from = c.source.entityId,
      to = c.target.entityId;
    const question = from === 'q' || from === 'more';
    const right = to === 'skip' || (from === 'more' && to === 'next');
    expect(c.source.portId).toBe(right ? 'right' : 'down');
    expect(c.target.portId).toBe(from === 'title' && ['back', 'next'].includes(to) ? 'down' : 'in');
    expect(c.exit?.text).toBe(question ? (right ? 'No' : 'Yes') : undefined);
    for (const id of c.segments) {
      owners.get(id)!.push(from + '>' + to);
    }
    const parts = c.segments.map((id) => d.segments.find((s) => s.id === id)!);
    directions.set(
      from + '>' + to,
      parts
        .map(({ from: a, to: b }) => {
          if (a.u === b.u) {
            return b.v > a.v ? 'down' : 'up';
          }
          return b.u > a.u ? 'right' : 'left';
        })
        .join(' '),
    );
    const start = parts[0]!;
    if (right) {
      expect(start.to.u).toBeGreaterThan(start.from.u);
      expect(c.exit!.v).toBeLessThan(start.from.v);
    } else if (question) {
      expect(start.to.v).toBeGreaterThan(start.from.v);
      expect(c.exit!.u).toBeLessThan(start.from.u);
    }
    if (from !== 'title') {
      expect(parts.every((s) => s.to.v >= s.from.v)).toBe(true);
      expect(parts.every((s) => s.from.u >= axis && s.to.u <= center(step('done')))).toBe(true);
    }
  }
  expect(Object.fromEntries(directions)).toEqual({
    'work>q': 'down',
    'q>send': 'down',
    'q>skip': 'right down',
    'send>more': 'down down',
    'skip>more': 'down left down',
    'more>back': 'down',
    'more>next': 'right down',
    'done>end': 'down',
    'title>work': 'down down',
    'title>done': 'down right down',
    'title>back': 'down left down right up',
    'title>next': 'down left down right right up',
  });
  // Multiset, including every shared prefix, the merge and all private runs.
  expect([...owners.values()].map((group) => group.sort().join()).sort()).toEqual(
    [
      'work>q',
      'q>send',
      'q>skip',
      'q>skip',
      'send>more',
      'skip>more',
      'skip>more',
      'send>more,skip>more',
      'more>back',
      'more>next',
      'more>next',
      'done>end',
      'title>back,title>done,title>next,title>work',
      'title>work',
      'title>done',
      'title>done',
      'title>back,title>next',
      'title>back,title>next',
      'title>back,title>next',
      'title>back',
      'title>next',
      'title>next',
    ].sort(),
  );
  layoutDiagram(d, (layout) => layout);
}

it('constructs the stem, side, T, frame and a loop on the lower exit', () => {
  const { diagram } = drawSheet(source, 4);
  audit(diagram);
  const reordered = {
    branches: source.branches.map(({ body, id, exit, text }) => ({ exit, body, text, id })),
    title,
  };
  expect(drawSheet(reordered, 4).diagram).toEqual(diagram);
  const other = drawSheet(source, 5).diagram;
  expect(other).toEqual({ ...diagram, geometryRevision: 5, containerId: 'sheet/5' });
  expect(drawSheet(structuredClone(source), 4).diagram).toEqual(diagram);
});

it('keeps the lower answer beside its question when the other arm grows', () => {
  const short = drawSheet(source, 1).diagram;
  const right = { ...loop.right, actions: [action('check'), action('wait')] };
  const longer = { ...first, exit: { ...loop, right } };
  const tall = drawSheet({ title, branches: [longer, done] }, 2).diagram;
  const addressTop = (d: PlanDiagram) => d.steps.find((s) => s.id === 'back')!.v;
  const answer = (d: PlanDiagram) =>
    d.connections.find((c) => c.source.entityId === 'more' && c.source.portId === 'down')!.exit!;
  expect(addressTop(tall)).toBeGreaterThan(addressTop(short));
  expect(answer(tall)).toEqual(answer(short));
});

it.each(['down', 'right'] as const)(
  'measures modified %s arms, sequential forks and more branches',
  (side) => {
    const long = action('check', 'Check the destination before sending any of the orders');
    const wider = { ...fork, [side]: [long, ...fork[side]] };
    const again = {
      ...fork,
      id: 'other',
      down: [action('check/one')],
      right: [action('check/two')],
    };
    const prepare = { id: 'init', text: 'Load', body: [], exit: address('toWork', 'work') };
    const { diagram: d } = drawSheet(
      {
        title,
        branches: [
          prepare,
          {
            ...first,
            body: [wider, again],
            exit: {
              ...loop,
              down: { actions: [action('pause')], address: address('back', 'init') },
            },
          },
          done,
        ],
      },
      1,
    );
    const s = (id: string) => d.steps.find((f) => f.id === id)!;
    expect(d.steps.map((f) => f.id)).toEqual([
      'title',
      'init',
      'toWork',
      'work',
      'q',
      ...(side === 'down' ? ['check', 'send', 'skip'] : ['send', 'check', 'skip']),
      'other',
      'check/one',
      'check/two',
      'more',
      'pause',
      'back',
      'next',
      'done',
      'end',
    ]);
    expect(s('check').footprint[0]).toBeGreaterThan(7);
    expect(s('other').v).toBeGreaterThan(Math.max(bottom(s('send')), bottom(s('skip'))));
    expect(d.steps.filter((f) => f.shape.endsWith('marked')).map((f) => f.id)).toEqual([
      'init',
      'back',
    ]);
    expect(s('back').text).toBe('Load');
    expect(center(s('work'))).toBe(center(s('back')));
    expect(center(s('done'))).toBeGreaterThan(center(s('skip')));
    expect(s('pause').v).toBeGreaterThan(bottom(s('more')));
  },
);

it('supports arbitrary IDs and repeated labels without merging independent connections', () => {
  const a = {
    ...first,
    id: 'a/b',
    text: 'Updated branch name',
    body: [action('c', 'Step')],
    exit: { ...loop, down: { actions: [action('a', 'Step')], address: address('b/c', 'a/b') } },
  };
  const d = drawSheet({ title, branches: [a, done] }, 1).diagram;
  expect(d.steps.find((s) => s.id === 'back')).toBeUndefined();
  expect(d.steps.find((s) => s.id === 'b/c')!.text).toBe(a.text);
  expect(new Set(d.connections.map((c) => c.id)).size).toBe(d.connections.length);
});

it('keeps frame keys independent of the length of the common title ID', () => {
  const id = 'x'.repeat(4096);
  const { diagram } = drawSheet({ ...source, title: { ...title, id } }, 1);
  const frame = diagram.connections.filter((c) => c.source.entityId === id);
  expect(frame).toHaveLength(4);
  expect(frame.reduce((n, c) => n + c.id.length, 0)).toBeLessThan(id.length);
});

it('rejects broken ownership and notation even where generic geometry could still render', () => {
  function damaged(change: (d: PlanDiagram) => void) {
    const { diagram } = drawSheet(source, 1);
    change(diagram);
    return () => audit(diagram);
  }
  expect(damaged((d) => Object.assign(d.steps[3]!, { u: 10 }))).toThrow(/send/);
  expect(damaged((d) => Object.assign(d.steps[6]!, { text: 'Finish' }))).toThrow();
  expect(damaged((d) => Object.assign(d.steps[6]!, { shape: 'pentagon-up' }))).toThrow();
  expect(
    damaged((d) => Object.assign(d.connections.find((c) => c.exit)!.exit!, { text: 'No' })),
  ).toThrow();
  expect(
    damaged((d) => Object.assign(d.connections.at(-1)!.target, { entityId: 'end' })),
  ).toThrow();
  expect(
    damaged((d) => Object.assign(d.connections[2]!, { segments: d.connections[0]!.segments })),
  ).toThrow();
  expect(
    damaged((d) =>
      Object.assign(d.connections[3]!, { segments: d.connections[3]!.segments.slice(0, 1) }),
    ),
  ).toThrow();
  expect(damaged((d) => Object.assign(d.segments[0]!.to, { u: 100 }))).toThrow();
  expect(damaged((d) => Object.assign(d.segments[0]!.to, { v: 0 }))).toThrow();
  expect(
    damaged((d) => Object.assign(d.segments[2]!.to, { u: center(d.steps[8]!) + 1 })),
  ).toThrow();
});

it('distinguishes a legal rectangular side port from an allowed approach to an action', () => {
  const { diagram } = drawSheet(source, 1);
  const skip = diagram.steps.find((s) => s.id === 'skip')!;
  const q = diagram.steps.find((s) => s.id === 'q')!;
  const out = diagram.segments[2]!,
    turn = diagram.segments[3]!;
  const down = diagram.segments[6]!,
    join = diagram.segments[7]!;
  // Keep the action on the question row and turn the two runs into a straight line.
  Object.assign(skip, { u: 3.125, v: q.v });
  Object.assign(skip.ports[0]!, { u: 0, v: 0.5, side: 'uMin' });
  Object.assign(out.to, { u: 2.75 });
  Object.assign(turn.from, { u: 2.75 });
  Object.assign(turn.to, { u: skip.u, v: out.from.v });
  Object.assign(diagram.connections[2]!.exit!, { u: (out.from.u + out.to.u) / 2 });
  Object.assign(down.from, { u: center(skip), v: bottom(skip) });
  Object.assign(down.to, { u: center(skip) });
  Object.assign(join.from, { u: center(skip) });
  layoutDiagram(diagram, (d) => d);
  expect(() => audit(diagram)).toThrow(/skip ports/);
});

it('accounts for mandatory strokes and glyphs before measuring text', () => {
  // 152 outline rows, two crossbars, 22 segments drawn twice, five field rows
  // and 61 non-space glyphs outside the title, including both answers and addresses.
  const read = (n: number) =>
    checkSheet({
      ...source,
      title: { ...title, text: 'I'.repeat(n) },
    });
  const available = 32_000 - (152 + 2 + 44 + 5 + 61);
  expect(() => read(available)).not.toThrow();
  expect(() => read(available + 1)).toThrow(/unsupported at next.*row budget/);
});

it('bounds the frame before return searches and accepts the last linear sheet that fits', () => {
  function sheet(count: number, repeat = false) {
    const branches = Array.from({ length: count - 1 }, (_, i) => {
      const id = 'b' + i;
      const to = i === count - 2 ? 'done' : 'b' + (i + 1);
      const next = address('a' + i, to);
      const exit = repeat
        ? {
            ...loop,
            id: 'q' + i,
            down: { actions: [], address: next },
            right: { actions: [], address: address('r' + i, 'b0') },
          }
        : next;
      return { id, text: id, body: [], exit };
    });
    return { title, branches: [...branches, done] };
  }
  const { diagram } = drawSheet(sheet(175), 1);
  expect(diagram.connections.reduce((sum, c) => sum + c.segments.length, 0)).toBe(31_671);
  const repeated = sheet(111, true);
  const actions = Array.from({ length: 34 }, (_, i) => action('x' + i));
  const body = [fork, ...actions];
  const input = {
    title,
    branches: [{ ...repeated.branches[0]!, body }, ...repeated.branches.slice(1)],
  };
  const full = drawSheet(input, 2).diagram;
  expect(full.connections.reduce((sum, c) => sum + c.segments.length, 0)).toBe(32_000);
  body.push(action('extra'));
  expect(() => checkSheet(input)).toThrow(/branches.*reference budget.*frame/);
  expect(() => drawSheet(sheet(176), 1)).toThrow(/branches.*reference budget.*frame/);
  expect(() => drawSheet(sheet(352, true), 1)).toThrow(/branches.*reference budget.*frame/);
  expect(() => drawSheet(sheet(2000, true), 1)).toThrow(/unsupported at .*row budget/);
});
