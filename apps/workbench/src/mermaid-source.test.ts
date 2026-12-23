// @vitest-environment node
import { expect, it } from 'vitest';
import { parseFlowchart, refundExample as a } from './mermaid-source.js';

const b = a.replace('C[Issue refund]', 'X[Check order]\n  X --> C[Issue refund]');
const separate = a.split('\n').slice(0, 4).join('\n');

it('preserves definitions, source lines and both complete routes through one merge', () => {
  const chart = parseFlowchart(a);
  expect(chart.direction).toBe('TD');
  expect(
    [...chart.steps.values()].map(({ id, text, shape, line }) => [id, text, shape, line]),
  ).toEqual([
    ['A', 'Request refund', 'rectangle', 2],
    ['B', 'Expired?', 'diamond', 2],
    ['C', 'Issue refund', 'rectangle', 3],
    ['D', 'Explain refusal', 'rectangle', 4],
    ['E', 'Notify buyer', 'rectangle', 5],
  ]);
  expect(chart.edges.map(({ id, label, line }) => [id, label, line])).toEqual([
    ['A:B', undefined, 2],
    ['B:C', 'No', 3],
    ['B:D', 'Yes', 4],
    ['C:E', undefined, 5],
    ['D:E', undefined, 6],
  ]);
  expect(chart.prefix).toEqual(['A']);
  expect(chart.decision).toBe('B');
  expect(chart.tail).toEqual(['E']);
  expect(chart.branches.map(({ path }) => path)).toEqual([
    ['A:B', 'B:C', 'C:E'],
    ['A:B', 'B:D', 'D:E'],
  ]);
  const edited = parseFlowchart(b + '\n E --> F[Finish]');
  expect(edited.tail).toEqual(['E', 'F']);
  expect(edited.edges.map(({ id }) => id)).toEqual([
    'A:B',
    'B:X',
    'X:C',
    'B:D',
    'C:E',
    'D:E',
    'E:F',
  ]);
  expect(edited.branches.map(({ path }) => path)).toEqual([
    ['A:B', 'B:X', 'X:C', 'C:E', 'E:F'],
    ['A:B', 'B:D', 'D:E', 'E:F'],
  ]);
});

it('allows separate terminals, a prefix edit, forward references and identical names', () => {
  const text =
    'flowchart TD\nA[Заявка на возврат] --> B{Срок истёк?}\nB -->|Нет| C[Оформить возврат]\nB -->|Да| D[Объяснить отказ]';
  expect(parseFlowchart(text).tail).toEqual([]);
  const chart = parseFlowchart(text.replace('B{', 'XX[Проверить заказ]\nXX --> B{'));
  expect(chart.prefix).toEqual(['A', 'XX']);
  expect(chart.branches.map(({ path }) => path)).toEqual([
    ['A:XX', 'XX:B', 'B:C'],
    ['A:XX', 'XX:B', 'B:D'],
  ]);
  const reordered = parseFlowchart(
    '\r\n\tflowchart\t TD \t\r\n\r\n AA\t-->|OK|\t ZZ\r\n AA{Direction TD} -->|OK| YY[Same]\r\nZZ[Same] --> F[End]\r\nYY --> F',
  );
  expect(reordered.steps.get('AA')).toMatchObject({ text: 'Direction TD', line: 5 });
  expect(reordered.branches.map(({ steps }) => steps)).toEqual([['ZZ'], ['YY']]);
  expect(reordered.tail).toEqual(['F']);
});

it('uses only outgoing line order to break ties and follows the actual arrow targets', () => {
  function choices(input: string) {
    return parseFlowchart(input).branches.map(({ exit, path }) => [exit.label, exit.to, path]);
  }
  expect(choices(separate.replace('|No|', '|Yes|').replace('|Yes| D', '|No| D'))).toEqual([
    ['Yes', 'C', ['A:B', 'B:C']],
    ['No', 'D', ['A:B', 'B:D']],
  ]);
  expect(choices(separate.replace('C[', 'D[').replace('D[Explain', 'C[Explain'))).toEqual([
    ['No', 'D', ['A:B', 'B:D']],
    ['Yes', 'C', ['A:B', 'B:C']],
  ]);
  expect(choices(separate.replace(/( {2}B .*)\n( {2}B .*)/, '$2\n$1'))).toEqual([
    ['Yes', 'D', ['A:B', 'B:D']],
    ['No', 'C', ['A:B', 'B:C']],
  ]);
});

it('checks the source, step and text limits inclusively without truncation', () => {
  const spaced = a.replace(' --> B', ' '.repeat(4096 - a.length + 1) + '--> B');
  expect(parseFlowchart(spaced)).toEqual(parseFlowchart(a));
  expect(() => parseFlowchart(spaced.replace('-->', '-.>'))).toThrow('Line 2.');
  const full = a.padEnd(4096, '\n');
  expect(parseFlowchart(full)).toEqual(parseFlowchart(a));
  expect(() => parseFlowchart(full + ' ')).toThrow('Line ' + full.split('\n').length + '. Limit');
  const ids = 'EFGHIJKLMNOP';
  const sixteen =
    a + [...ids.slice(1)].map((id, i) => '\n' + ids[i] + ' --> ' + id + '[Next]').join('');
  expect(parseFlowchart(sixteen).steps.size).toBe(16);
  expect(() => parseFlowchart(sixteen + '\nP --> Q[End]')).toThrow(
    'Line 18. This example supports up to 16',
  );
  const long = 'ЁёAя9? 1'.repeat(4);
  expect(parseFlowchart(a.replace('No', long)).branches[0].exit.label).toBe(long);
  expect(() => parseFlowchart(a.replace('No', long + 'x'))).toThrow('Line 3. Use 1');
});

it.each([
  ['', 1, 'Start'],
  [' \n  ', 1, 'Start'],
  ['\r\nflowchart LR', 2, 'Start'],
  ['flowchart TD\n', 1, 'Define one'],
  [a.replace('-->', '-.->'), 2, 'Expected one'],
  [a.replace('B -->|No|', 'B --> |No|'), 3, 'Expected ID'],
  [a.replace('No', ''), 3, 'Use 1'],
  [a.replace('Issue refund', 'Rückzahlung'), 3, 'Use 1–32 characters (A–Z, a–z, А–Я, а–я, Ё, ё'],
  [a.replace('No', 'direction LR'), 3, 'Direction'],
  [a.replace('Issue refund', 'direction TD'), 3, 'Direction'],
  [a.replace('Expired?', 'direction TDA'), 2, 'Direction'],
  [a.replace('A[', 'a['), 2, 'Expected ID'],
  [a.replace('A[', 'A ['), 2, 'Expected ID'],
  [a.replace('D[Explain refusal]', 'D'), 4, 'Missing definition of D'],
  [a.replace('D --> E', 'D --> E[Notify buyer]'), 6, 'Duplicate definition of E'],
  [a.replace('C[Issue refund]', 'C{Issue refund}'), 3, 'A second decision C'],
  [a.replace('B{Expired?}', 'B[Expired?]'), 1, 'Define one'],
  [a.replace('|Yes|', ''), 4, 'B needs'],
  [a.replace('C -->', 'C -->|Yes|'), 5, 'C allows'],
  [a.replace('|No| C[Issue refund]', '|No| E'), 5, 'Missing definition of C'],
  [a.replace('C --> E[Notify buyer]', 'C --> E[Notify buyer] --> F'), 5, 'Expected ID'],
  [a + '\nB -->|Other| F[Other]', 7, 'B needs'],
  [a + '\nD --> F[Other]', 7, 'D allows'],
  [a + '\nE --> E', 7, 'Unsupported loop'],
  [a + '\nD --> E', 7, 'Unsupported duplicate'],
  [a + '\nE --> A', 2, 'No starting step for decision B'],
  [a + '\nE --> B', 2, 'Cycle through B'],
  [a + '\nF[Extra] --> G[Other]', 7, 'Unexpected second'],
  [a + '\nF[Extra] --> G[Other]\nG --> F', 7, 'Unreachable arrow'],
  [separate + '\nC --> D', 4, 'Each exit'],
  [separate + '\nD --> C', 3, 'Each exit'],
])('rejects unsupported input at its original line (%#)', (input, line, reason) => {
  expect(() => parseFlowchart(input)).toThrow('Line ' + line + '. ' + reason);
});

it('consumes every line and rejects unsupported characters even in a valid prefix', () => {
  for (const separator of ['\u2028', '\u2029', '\r']) {
    const malformed = 'flowchart TD\nA -->' + ' '.repeat(4060) + 'B' + separator + 'X';
    expect(() => parseFlowchart(malformed)).toThrow('Line 2. Expected ID');
  }
  for (const name of [
    '',
    ' A',
    'A ',
    'A  B',
    'A\tB',
    '"A"',
    '<b>A</b>',
    'A-B',
    'A\nB',
    'A\u00a0B',
    'A😀',
  ]) {
    expect(() => parseFlowchart(a.replace('Issue refund', name))).toThrow('Line 3.');
  }
  for (const suffix of [
    ';',
    ' %% comment',
    ' --> E',
    '\r',
    '\n%% comment',
    '\nstyle E',
    '\nsubgraph S',
    '\nF[End]',
    '\nE--> F[Next]',
    '\nE -->F[Next]',
  ]) {
    expect(() => parseFlowchart(a + suffix)).toThrow(SyntaxError);
  }
});
