// @vitest-environment node
import { expect, it } from 'vitest';
import { drakonPlan, loadMap, traceCase } from './review.js';
import { drawSheet } from './silhouette.js';

const p = 'request load retry processAddr process';
const r = 'request load retry wait retryAddr ' + p;
const f = 'finishAddr finish release end';
const jumps = new Map([
  ['processAddr', 'process'],
  ['retryAddr', 'request'],
  ['finishAddr', 'finish'],
]);

it.each([
  ['Before', 'Late', p + ' show ' + f, 'No', 'A'],
  ['Before', 'Current', p + ' show ' + f, 'No', 'A'],
  ['Before', 'Retry', r + ' show ' + f, 'Yes No', 'A'],
  ['Guarded', 'Late', p + ' guard drop ' + f, 'No Yes', 'B'],
  ['Guarded', 'Current', p + ' guard show ' + f, 'No No', 'A'],
  ['Guarded', 'Retry', r + ' guard show ' + f, 'Yes No No', 'A'],
  ['Inverted', 'Late', p + ' guard drop ' + f, 'No No', 'B'],
  ['Inverted', 'Current', p + ' guard show ' + f, 'No Yes', 'A'],
  ['Inverted', 'Retry', r + ' guard show ' + f, 'Yes No Yes', 'A'],
] as const)(
  '%s / %s has the expected visits, exits, jumps, highlighted union and visible map',
  (edition, scenario, expected, answers, visible) => {
    const plan = drakonPlan(edition, 7);
    const trace = traceCase(plan, scenario);
    expect(trace.visible).toBe(visible);
    const ids = expected.split(' ');
    expect(trace.visits.map((v) => v.id)).toEqual(ids);
    expect(trace.visits.map((v) => v.answer).filter(Boolean)).toEqual(answers.split(' '));
    const connections = new Set<string>();
    const transitions = ids.slice(1).map((to, i) => {
      const from = ids[i]!;
      const visit = trace.visits[i]!;
      expect(visit.target).toBe(jumps.get(from));
      if (visit.target) {
        expect(to).toBe(visit.target);
        expect(plan.diagram.connections.some((c) => c.source.entityId === from)).toBe(false);
        return { from, to, connection: null };
      }
      const matches = plan.diagram.connections.filter(
        (c) => c.source.entityId === from && c.target.entityId === to,
      );
      expect(matches).toHaveLength(1);
      const link = matches[0]!;
      expect(link.exit?.text).toBe(visit.answer);
      expect(link.source.portId).toBe(to === 'wait' || to === 'drop' ? 'right' : 'down');
      connections.add(link.id);
      return { from, to, connection: link.id };
    });
    expect(trace.transitions).toEqual(transitions);
    expect(trace.highlight).toEqual([...connections]);
    const active = new Set(
      plan.diagram.connections
        .filter((c) => trace.highlight.includes(c.id))
        .flatMap((c) => c.segments),
    );
    for (const link of plan.diagram.connections) {
      if (link.source.entityId === 'title') {
        expect(link.segments.some((s) => active.has(s))).toBe(false);
      } else if (link.target.entityId === 'finishAddr' && edition !== 'Before') {
        expect(active.has(link.segments.at(-1)!)).toBe(true);
        expect(active.has(link.segments[0]!)).toBe(ids.includes(link.source.entityId));
      }
    }
    expect(plan.diagram).toEqual(drakonPlan(edition, 7).diagram);
  },
);

it('swaps truth and both exit labels without moving the normal path to the side', () => {
  const a = drakonPlan('Guarded', 10),
    b = drakonPlan('Inverted', 11);
  const structure = (plan: typeof a) =>
    plan.diagram.connections.map(({ id, source, target, segments }) => ({
      id,
      source,
      target,
      segments,
    }));
  expect(structure(a)).toEqual(structure(b));
  const labels = (plan: typeof a) =>
    plan.diagram.connections
      .filter((c) => c.source.entityId === 'guard')
      .map((c) => [c.target.entityId, c.exit!.text]);
  expect(labels(a)).toEqual([
    ['show', 'No'],
    ['drop', 'Yes'],
  ]);
  expect(labels(b)).toEqual([
    ['show', 'Yes'],
    ['drop', 'No'],
  ]);
  expect(a.algorithm.questions.get('guard')).toMatchObject({
    text: 'Cancelled?',
    predicateKey: 'cancelled',
    downWhen: false,
  });
  expect(b.algorithm.questions.get('guard')).toMatchObject({
    text: 'Current?',
    predicateKey: 'current',
    downWhen: true,
  });
  for (const scenario of ['Late', 'Current', 'Retry'] as const) {
    expect(traceCase(a, scenario).transitions).toEqual(traceCase(b, scenario).transitions);
  }
});

it('preserves the answers when the guarded arms trade places', () => {
  const source = loadMap('Guarded');
  const original = drawSheet(source, 1);
  const guard = source.branches[1]!.body[0]!;
  if (guard.kind !== 'fork') {
    throw new Error('Expected the guard');
  }
  Object.assign(guard, { down: guard.right, right: guard.down, downWhen: !guard.downWhen });
  const swapped = drawSheet(source, 2);
  expect(swapped.diagram.connections.find((c) => c.target.entityId === 'drop')!.source.portId).toBe(
    'down',
  );
  for (const scenario of ['Late', 'Current', 'Retry'] as const) {
    expect(traceCase(swapped, scenario)).toEqual(traceCase(original, scenario));
  }
});

it('derives the visible map from the actions even when the guard is wired backwards', () => {
  const source = loadMap('Guarded');
  const guard = source.branches[1]!.body[0]!;
  if (guard.kind !== 'fork') {
    throw new Error('Expected the guard');
  }
  Object.assign(source.branches[0]!.body[0]!, { text: 'Fetch A' });
  Object.assign(guard.down[0]!, { text: 'Publish A' });
  Object.assign(guard, { downWhen: true });
  const changed = drawSheet(source, 1);
  const late = traceCase(changed, 'Late');
  expect(late.visits.map((v) => v.id)).toEqual((p + ' guard show ' + f).split(' '));
  expect(late.visible).toBe('A');
  // Discarding a current response cannot reveal B. Nobody opened it.
  expect(() => traceCase(changed, 'Current')).toThrow(/No map displayed at End/);
});

it('uses the edited target, including repeated visits to a newly inserted branch', () => {
  function build(target: string) {
    const source = loadMap('Guarded');
    const prepare = {
      id: 'prepare',
      text: 'Prepare',
      body: [{ kind: 'action', id: 'init', text: 'Init' }],
      exit: { kind: 'address', id: 'toRequest', target: 'request' },
    } as const;
    const { exit } = source.branches[0]!;
    if (exit.kind !== 'split') {
      throw new Error('Expected split');
    }
    Object.assign(exit.right.address, { target });
    return drawSheet({ ...source, branches: [prepare, ...source.branches] }, 1);
  }
  const a = build('request'),
    b = build('prepare');
  const start = 'prepare init toRequest ';
  expect(
    traceCase(a, 'Retry')
      .visits.map((v) => v.id)
      .join(' '),
  ).toBe(start + r + ' guard show ' + f);
  expect(
    traceCase(b, 'Retry')
      .visits.map((v) => v.id)
      .join(' '),
  ).toBe(start + 'request load retry wait retryAddr ' + start + p + ' guard show ' + f);
  expect([...b.algorithm.marked]).toEqual(['retryAddr', 'prepare']);
  expect(b.diagram.steps.filter((s) => s.shape.includes('marked')).map((s) => s.id)).toEqual([
    'prepare',
    'retryAddr',
  ]);
  for (const scenario of ['Late', 'Current'] as const) {
    expect(traceCase(a, scenario)).toEqual(traceCase(b, scenario));
  }
  expect(build('request')).toEqual(a);
  expect(() => build('absent')).toThrow(/missing-address at retryAddr.*absent/);
});

it('rejects invalid edits before tracing and fails closed on broken paths or missing input', () => {
  expect(() => drakonPlan('Before', 2, 'Missing address')).toThrow(/missing-address at retryAddr/);
  expect(() => drakonPlan('Before', 3, 'Unsupported loop')).toThrow(/unsupported.*request.*loop/);
  const plan = drakonPlan('Guarded', 1);
  const retry = plan.diagram.connections.find(
    (c) => c.source.entityId === 'retry' && c.source.portId === 'down',
  )!;
  Object.assign(retry.exit!, { text: 'Yes' });
  expect(() => traceCase(plan, 'Current')).toThrow(/inconsistent exit at retry/);
  Object.assign(retry.exit!, { text: 'No' });
  Object.assign(retry.target, { entityId: 'missing' });
  expect(() => traceCase(plan, 'Current')).toThrow(/Missing step/);
  Object.assign(retry.target, { entityId: 'load' });
  expect(() => traceCase(plan, 'Current')).toThrow(/No response for attempt 2/);
  const release = plan.diagram.connections.find((c) => c.source.entityId === 'release')!;
  Object.assign(retry.target, { entityId: 'processAddr' });
  Object.assign(release.target, { entityId: 'release' });
  expect(() => traceCase(plan, 'Current')).toThrow(/visit limit/);
});

it.each(['Guarded', 'Inverted'] as const)(
  'reads %s predicates and polarity independently of the wording',
  (edition) => {
    const data = loadMap(edition);
    const original = drawSheet(data, 1);
    const retry = data.branches[0]!.exit;
    const guard = data.branches[1]!.body[0]!;
    const labels = new Map([
      ['retry', 'Try again?'],
      [
        'guard',
        edition === 'Guarded' ? 'Has the request been superseded?' : 'Is this the latest request?',
      ],
    ]);
    Object.assign(retry, { text: labels.get('retry') });
    Object.assign(guard, { text: labels.get('guard') });
    const reworded = drawSheet(data, 2);
    for (const scenario of ['Late', 'Current', 'Retry'] as const) {
      const expected = traceCase(original, scenario);
      const visits = expected.visits.map((v) => ({ ...v, text: labels.get(v.id) ?? v.text }));
      expect(traceCase(reworded, scenario)).toEqual({ ...expected, visits });
    }
  },
);

it('keeps the installed sheet and trace independent of later edits to the source', () => {
  const input = loadMap('Guarded');
  const current = drawSheet(input, 1);
  const trace = traceCase(current, 'Late');
  expect(trace.visible).toBe('B');
  Object.assign(input.branches[1]!.body[0]!, { predicateKey: 'current' });
  Object.assign(input.branches[1]!, { text: 'New name' });
  const { exit } = input.branches[0]!;
  if (exit.kind !== 'split') {
    throw new Error('Expected split');
  }
  Object.assign(exit.right.address, { target: 'removed' });
  expect(() => drawSheet(input, 2)).toThrow(/missing-address at retryAddr/);
  expect(current).toEqual(drawSheet(loadMap('Guarded'), 1));
  expect(traceCase(current, 'Late')).toEqual(trace);
});
