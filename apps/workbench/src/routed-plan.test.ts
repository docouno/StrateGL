// @vitest-environment node
import { expect, it } from 'vitest';
import { layoutDiagram } from 'strategl/layout';
import { fork, placeFork, routedPlan } from './routed-plan.js';

it.each(['A', 'B'] as const)(
  'builds every directed stroke and label of document %s',
  (revision) => {
    const { diagram, paths } = routedPlan(revision, 7);
    const old = revision === 'A';
    const right = old ? 4 : 4.875;
    const branch = old ? 'skip' : 'hold';
    expect(diagram.geometryRevision).toBe(7);
    expect(diagram.steps.map((s) => [s.id, s.shape, s.u, s.v, ...s.footprint, s.text])).toEqual([
      ['check', 'diamond', -1.5, 0, 3, 1.5, 'Ready?'],
      [
        'apply',
        'rectangle',
        old ? -1.5 : -2.375,
        3.5,
        old ? 3 : 4.75,
        1,
        old ? 'Apply' : 'Apply the reviewed changes',
      ],
      [branch, 'rectangle', right - 1.5, 3.5, 3, 1, old ? 'Skip' : 'Hold for review'],
      ['join', 'rectangle', -1.5, 6.5, 3, 1, 'Record result'],
      ['end', 'rectangle', -1.5, 8.5, 3, 1, 'Done'],
    ]);
    expect(diagram.segments.map((s) => [s.id, s.from.u, s.from.v, s.to.u, s.to.v])).toEqual([
      ['straight', 0, 1.5, 0, 3.5],
      ['across', 1.5, 0.75, right, 0.75],
      ['drop', right, 0.75, right, 3.5],
      ['forward', 0, 4.5, 0, 5.5],
      ['back', right, 4.5, right, 5.5],
      ['return', right, 5.5, 0, 5.5],
      ['shared', 0, 5.5, 0, 6.5],
      ['continue', 0, 7.5, 0, 8.5],
    ]);
    expect(
      diagram.connections.map((c) => [
        c.id,
        c.directed,
        c.source.portId,
        c.target.portId,
        c.segments,
        c.exit,
      ]),
    ).toEqual([
      ['check-apply', true, 'down', 'in', ['straight'], { u: -0.6875, v: 2.5, text: 'Yes' }],
      [
        'check-' + branch,
        true,
        'right',
        'in',
        ['across', 'drop'],
        { u: old ? 2.75 : 3.1875, v: 0.125, text: 'No' },
      ],
      ['apply-join', true, 'down', 'in', ['forward', 'shared'], undefined],
      [branch + '-join', true, 'down', 'in', ['back', 'return', 'shared'], undefined],
      ['join-end', true, 'down', 'in', ['continue'], undefined],
    ]);
    expect(paths).toEqual([
      ['check-apply', 'apply-join', 'join-end'],
      ['check-' + branch, branch + '-join', 'join-end'],
    ]);
    const input = fork(revision, 7);
    const titles = Object.fromEntries(Object.entries(input.titles).reverse());
    expect(layoutDiagram({ ...input, titles }, placeFork, { geometryRevision: 7 })).toEqual(
      diagram,
    );
    expect(routedPlan(revision, 7).diagram).toEqual(structuredClone(diagram));
  },
);

it('reserves space before routing and keeps meaning in the input, including Cyrillic', () => {
  const input = fork('B', 0);
  const long = layoutDiagram(
    {
      ...input,
      titles: {
        ...input.titles,
        apply: 'Применить проверенные изменения',
        check: 'Результат проверки принят?',
      },
      branches: [
        { step: 'apply', exit: 'Изменения готовы к публикации' },
        { step: 'hold', exit: 'Вернуть на доработку' },
      ],
    },
    placeFork,
  );
  const [check, action, other] = long.steps;
  expect(check!.footprint[0]).toBeGreaterThan(3);
  expect(action!.footprint[0]).toBeGreaterThan(4.75);
  expect(action!.v - check!.footprint[1]).toBeGreaterThan(2);
  expect(other!.u).toBeGreaterThan(3.375);
  const swapped = layoutDiagram(
    {
      ...input,
      branches: [
        { step: 'apply', exit: 'No' },
        { step: 'hold', exit: 'Yes' },
      ],
    },
    placeFork,
  );
  expect(
    swapped.connections.slice(0, 2).map((c) => [c.exit!.text, c.source.portId, c.target.entityId]),
  ).toEqual([
    ['No', 'down', 'apply'],
    ['Yes', 'right', 'hold'],
  ]);
});
