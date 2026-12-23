// @vitest-environment node
import { expect, it } from 'vitest';
import { layoutDiagram, type PlanDiagram } from 'strategl/layout';
import { mermaidPlan } from './mermaid-plan.js';
import { refundExample as a } from './mermaid-source.js';

const b = a.replace('C[Issue refund]', 'X[Check order]\n  X --> C[Issue refund]');
const other = a.replace('D[Explain refusal]', 'X[Check order]\n  X --> D[Explain refusal]');

function positions(sheet: PlanDiagram) {
  return sheet.steps.map(({ id, u, v, footprint: [width] }) => [id, u + width / 2, v]);
}

function route(sheet: PlanDiagram, id: string) {
  const edge = sheet.connections.find((c) => c.id === id)!;
  const lines = edge.segments.map((name) => sheet.segments.find((s) => s.id === name)!);
  return [lines[0]!.from, ...lines.map((s) => s.to)].map(({ u, v }) => [u, v]);
}

it('lays out complete equal-status branches, distinct merge ports and directed strokes', () => {
  const { diagram, branches, paths } = mermaidPlan(a, 7);
  expect(diagram.containerId).toBe('mermaid:7');
  expect(diagram.geometryRevision).toBe(7);
  expect(positions(diagram)).toEqual([
    ['A', 0, 0],
    ['B', 0, 2],
    ['C', -3, 4.5],
    ['D', 3, 4.5],
    ['E', 0, 6.5],
  ]);
  expect(diagram.steps.map((s) => [s.shape, ...s.footprint])).toEqual([
    ['rectangle', 3, 1],
    ['diamond', 3.25, 1.5],
    ['rectangle', 3, 1],
    ['rectangle', 3, 1],
    ['rectangle', 3, 1],
  ]);
  expect(
    diagram.connections.map(({ id, directed, source, target, exit }) => [
      id,
      directed,
      source.entityId,
      source.portId,
      target.entityId,
      target.portId,
      exit,
    ]),
  ).toEqual([
    ['A:B', true, 'A', 'out', 'B', 'in', undefined],
    ['B:C', true, 'B', 'left', 'C', 'in', { text: 'No', u: -2.3125, v: 2.125 }],
    ['B:D', true, 'B', 'right', 'D', 'in', { text: 'Yes', u: 2.3125, v: 2.125 }],
    ['C:E', true, 'C', 'out', 'E', 'left', undefined],
    ['D:E', true, 'D', 'out', 'E', 'right', undefined],
  ]);
  expect(branches).toEqual([
    { step: 'C', exit: 'No' },
    { step: 'D', exit: 'Yes' },
  ]);
  expect(paths).toEqual([
    ['A:B', 'B:C', 'C:E'],
    ['A:B', 'B:D', 'D:E'],
  ]);
  expect(route(diagram, 'A:B')).toEqual([
    [0, 1],
    [0, 2],
  ]);
  expect(route(diagram, 'B:C')).toEqual([
    [-1.625, 2.75],
    [-3, 2.75],
    [-3, 4.5],
  ]);
  expect(route(diagram, 'B:D')).toEqual([
    [1.625, 2.75],
    [3, 2.75],
    [3, 4.5],
  ]);
  expect(route(diagram, 'C:E')).toEqual([
    [-3, 5.5],
    [-3, 6],
    [-0.5, 6],
    [-0.5, 6.5],
  ]);
  expect(route(diagram, 'D:E')).toEqual([
    [3, 5.5],
    [3, 6],
    [0.5, 6],
    [0.5, 6.5],
  ]);
});

it('keeps the short side in its column until the last half-unit above the merge', () => {
  const before = mermaidPlan(a, 1).diagram;
  const { diagram, paths } = mermaidPlan(b, 2);
  expect(positions(diagram)).toEqual([
    ['A', 0, 0],
    ['B', 0, 2],
    ['X', -3, 4.5],
    ['D', 3, 4.5],
    ['C', -3, 6.5],
    ['E', 0, 8.5],
  ]);
  expect(paths).toEqual([
    ['A:B', 'B:X', 'X:C', 'C:E'],
    ['A:B', 'B:D', 'D:E'],
  ]);
  expect(route(diagram, 'X:C')).toEqual([
    [-3, 5.5],
    [-3, 6.5],
  ]);
  expect(route(diagram, 'D:E')).toEqual([
    [3, 5.5],
    [3, 8],
    [0.5, 8],
    [0.5, 8.5],
  ]);
  const right = mermaidPlan(other, 3).diagram;
  expect(positions(right).slice(2)).toEqual([
    ['C', -3, 4.5],
    ['X', 3, 4.5],
    ['D', 3, 6.5],
    ['E', 0, 8.5],
  ]);
  expect(route(right, 'C:E')).toEqual([
    [-3, 5.5],
    [-3, 8],
    [-0.5, 8],
    [-0.5, 8.5],
  ]);
  expect(mermaidPlan(b, 2).diagram).toEqual(structuredClone(diagram));
  expect(mermaidPlan(b.replace('X[Check order]\n  X --> ', ''), 1).diagram).toEqual(before);
  const reordered = a.replace('\n  D --> E', '').replace('TD', 'TD\nD --> E');
  expect(mermaidPlan(reordered, 1).diagram).toEqual(before);
});

it('uses the labels and targets from the same edge even when those disagree with the example', () => {
  const reversed = a.replace(/( {2}B .*)\n( {2}B .*)/, '$2\n$1');
  for (const [source, expected] of [
    [
      a.replace('|No|', '|Yes|').replace('|Yes| D', '|No| D'),
      [
        ['Yes', 'C'],
        ['No', 'D'],
      ],
    ],
    [
      reversed,
      [
        ['Yes', 'D'],
        ['No', 'C'],
      ],
    ],
    [
      reversed.replace('|Yes|', '|No|').replace('|No| C', '|Yes| C'),
      [
        ['No', 'D'],
        ['Yes', 'C'],
      ],
    ],
  ] as const) {
    const { diagram, paths } = mermaidPlan(source, 1);
    expect(
      diagram.connections
        .filter((edge) => edge.exit)
        .map((edge) => [edge.exit!.text, edge.target.entityId]),
    ).toEqual(expected);
    expect(diagram.steps.slice(2, 4).map(({ id }) => id)).toEqual(expected.map(([, id]) => id));
    expect(paths.map((path) => path[1])).toEqual(expected.map(([, id]) => 'B:' + id));
  }
});

it('reserves real text widths and supports a decision at the root and separate ends', () => {
  const base = 'flowchart TD\nDD{Ё?} -->|Да| Y[Сразу]\nDD -->|Нет| Z[Позже]';
  const narrow = mermaidPlan(base, 1).diagram;
  const wide = mermaidPlan(base.replace('Нет', 'Ш'.repeat(32)), 1).diagram;
  expect(narrow.steps.map(({ id }) => id)).toEqual(['DD', 'Y', 'Z']);
  expect(wide.steps[0]!.ports.map(({ side }) => side)).toEqual(['uMin', 'uMax']);
  expect(wide.steps[1]!.u).toBeLessThan(narrow.steps[1]!.u);
  expect(wide.steps[2]!.u).toBeGreaterThan(narrow.steps[2]!.u);
  expect(wide.connections.map(({ exit }) => exit!.text)).toEqual(['Да', 'Ш'.repeat(32)]);
  expect(wide.segments).toHaveLength(4);
  const longStep = mermaidPlan(base.replace('Сразу', 'W'.repeat(32)), 1).diagram;
  expect(longStep.steps[2]!.u).toBeGreaterThan(narrow.steps[2]!.u);
});

it('validates every slot of a 16-step diagram with unequal sides and one common continuation', () => {
  const word = 'Ш'.repeat(32);
  for (let split = 1; split < 12; split++) {
    const ids = [...'CDEFGHIJKLMN'];
    const rows = ['flowchart TD', 'A[' + word + '] --> B{' + word + '}'];
    for (const side of [ids.slice(0, split), ids.slice(split)]) {
      let from = 'B';
      for (const id of side) {
        rows.push(
          from + ' -->' + (from === 'B' ? '|' + word + '|' : '') + ' ' + id + '[' + word + ']',
        );
        from = id;
      }
      rows.push(from + ' --> O');
    }
    rows.push('O[Join] --> P[End]');
    const { diagram, paths } = mermaidPlan(rows.join('\n'), 4);
    expect(diagram.steps).toHaveLength(16);
    expect(diagram.steps.at(-2)!.v).toBe(4.5 + 2 * Math.max(split, 12 - split));
    expect(paths.map((p) => p.at(-1))).toEqual(['O:P', 'O:P']);
    expect(diagram.connections.filter(({ id }) => id === 'O:P')).toHaveLength(1);
    const used = diagram.connections.flatMap((c) => c.segments);
    expect(new Set(used).size).toBe(used.length);
    expect(new Set(used)).toEqual(new Set(diagram.segments.map((s) => s.id)));
    expect(new Set(paths.flat())).toEqual(new Set(diagram.connections.map((c) => c.id)));
  }
});

it('rejects a label moved to the other exit through the public validator', () => {
  const { diagram } = mermaidPlan(a, 1);
  expect(() =>
    layoutDiagram(diagram, (sheet) => ({
      ...sheet,
      connections: sheet.connections.map((edge) =>
        edge.id === 'B:C' ? { ...edge, exit: sheet.connections[2]!.exit! } : edge,
      ),
    })),
  ).toThrow(/exit/i);
});
