// @vitest-environment node
import { expect, it } from 'vitest';
import { layoutDiagram, type PlanDiagram, type DiagramStep } from 'strategl/layout';
import type { Sheet } from './language.js';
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
  expect(step('back').text).toBe(step('work').text);
  expect(step('next').text).toBe(step('done').text);
  expect(step('end').text).toBe('End');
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
