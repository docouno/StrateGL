// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { checkSheet, type Sheet } from './language.js';

const title = { id: 'title', text: 'Place an order' };
const action = { id: 'check', text: 'Check', kind: 'action' } as const;
const question = { text: 'Again?', predicateKey: 'retry', downWhen: true } as const;
const address = (id: string, target: string) => ({ kind: 'address' as const, id, target });
const branch = (id: string, target: string) => ({
  id,
  text: id,
  body: [],
  exit: address(id + 'Next', target),
});
function split(id: string, down: string, right: string) {
  return {
    ...branch(id, down),
    exit: {
      ...question,
      id: id + 'Question',
      kind: 'split' as const,
      down: { actions: [], address: address(id + 'Down', down) },
      right: { actions: [], address: address(id + 'Right', right) },
    },
  };
}
const end = { kind: 'end', id: 'end' } as const;
const done = { id: 'Done', text: 'Done', body: [], exit: end };
const alpha = split('Alpha', 'Bravo', 'Charlie');
const bravo = branch('Bravo', 'Done');
const charlie = branch('Charlie', 'Bravo');
const fork = {
  ...question,
  id: 'fork',
  kind: 'fork' as const,
  down: [action],
  right: [{ ...action, id: 'other' }],
};

it('separates forward skips, false returns, true cycles and self returns', () => {
  expect(() => checkSheet({ title, branches: [alpha, bravo, charlie, done] })).toThrow(
    /invalid at CharlieNext.*Bravo before Charlie/,
  );
  const skip = checkSheet({ title, branches: [alpha, charlie, bravo, done] });
  expect(skip.marked.size).toBe(0);
  expect(skip.targets.get('AlphaDown')).toBe(skip.branches[2]);
  expect(skip.branches[2]).toEqual(bravo);
  expect(skip.branches[2]).not.toBe(bravo);
  const cycle = checkSheet({
    title,
    branches: [alpha, split('Bravo', 'Done', 'Charlie'), charlie, done],
  });
  expect([...cycle.marked]).toEqual(['CharlieNext', 'Bravo']);
  const self = checkSheet({ title, branches: [split('Alpha', 'Alpha', 'Done'), done] });
  expect([...self.marked]).toEqual(['AlphaDown', 'Alpha']);
});

it('resolves every address before checking reachability or marking returns', () => {
  const build = (branches: Sheet['branches']) => () => checkSheet({ title, branches });
  expect(build([bravo, charlie, done])).toThrow(/Charlie.*unreachable/);
  expect(build([bravo, branch('Charlie', 'check'), { ...done, body: [action] }])).toThrow(
    /missing-address at CharlieNext.*check/,
  );
  expect(build([alpha, bravo, branch('Charlie', 'Charlie'), done])).toThrow(
    /Charlie.*no path to End/,
  );
  expect(build([alpha, branch('Bravo', 'Charlie'), charlie, done])).toThrow(/no path to End/);
  expect(build([alpha, bravo, charlie, { ...done, exit: bravo.exit }])).toThrow(/duplicate ID/);
});

it('accepts empty bodies, nonempty forks and independent split addresses with the same target', () => {
  const first = { ...split('start', 'Done', 'Done'), body: [fork] };
  const sheet = checkSheet({ title, branches: [first, done] });
  expect([...sheet.questions.keys()]).toEqual(['fork', 'startQuestion']);
  expect([...sheet.targets.keys()]).toEqual(['startDown', 'startRight']);
});

it('rejects unaffordable steps and labels by ID before measuring or reading the next action', () => {
  const text = 'I'.repeat(16_000);
  const read = (body: Sheet['branches'][number]['body']) =>
    checkSheet({ title, branches: [{ ...bravo, body }, done] });
  expect(() => read([{ ...action, text: 'I'.repeat(32_001) }])).toThrow(
    /unsupported at check.*row budget/,
  );
  expect(() =>
    read([
      { ...action, text },
      { ...action, id: 'later', text },
      { ...action, id: '' },
    ]),
  ).toThrow(/unsupported at later.*row budget/);
  const actions = Array.from({ length: 4_000 }, (_, i) => ({ ...action, id: 'a' + i, text: 'I' }));
  expect(() => read(actions)).toThrow(/unsupported at a\d+.*row budget/);
  expect(() => read([{ ...action, text: 'I' + ' '.repeat(32_000) + 'I' }])).not.toThrow();
});

it('scans a repeated sparse label once per sheet, even across branches', () => {
  const text = 'I' + ' '.repeat(2_000) + 'I';
  const actions = (prefix: string) =>
    Array.from({ length: 10 }, (_, i) => ({ ...action, id: prefix + i, text }));
  const sheet = {
    title,
    branches: [
      { ...bravo, body: actions('a') },
      { ...done, body: actions('b') },
    ],
  };
  const scans = vi.spyOn(String.prototype, Symbol.iterator);
  try {
    checkSheet(sheet);
    expect(scans.mock.contexts.filter((line) => line === text)).toHaveLength(1);
  } finally {
    scans.mockRestore();
  }
});

it('charges a branch caption at every resolved address', () => {
  const first = split('start', 'Done', 'Done');
  const last = { ...done, text: 'I'.repeat(11_000) };
  expect(() => checkSheet({ title, branches: [first, last] })).toThrow(
    /unsupported at startRight.*row budget/,
  );
});

it('charges every outline before expanding a name across many returns', () => {
  const starts = Array.from({ length: 110 }, (_, i) => split('b' + i, 'b' + (i + 1), 'b0'));
  starts[0]!.text = 'I'.repeat(227) + ' '.repeat(31_772) + 'I';
  const branches = [...starts, { ...done, id: 'b110', text: 'b110' }];
  expect(() => checkSheet({ title: { ...title, text: 'Ttl' }, branches })).toThrow(
    /unsupported at b\d+Right.*row budget/,
  );
});

it('captures own data fields and reads dense, plain lists only', () => {
  const input = { title, branches: [bravo, done] };
  Object.defineProperty(input, 'title', { enumerable: false });
  Object.defineProperty(input, 'branches', { enumerable: false });
  expect(checkSheet(input)).toMatchObject({ title, branches: [bravo, done] });

  const body = [fork];
  Object.setPrototypeOf(body, { [Symbol.iterator]: () => [][Symbol.iterator]() });
  expect(() => checkSheet({ title, branches: [{ ...bravo, body }, done] })).toThrow(
    /Bravo.body.*plain list/,
  );
  const branches = [bravo, done];
  Object.setPrototypeOf(branches, null);
  expect(() => checkSheet({ title, branches })).toThrow(/branches.*plain list/);
  const extra = Object.assign([action], { zoom: 1 });
  expect(() => checkSheet({ title, branches: [{ ...bravo, body: extra }, done] })).toThrow(
    /unsupported at Bravo.body.*zoom/,
  );
  const unreadable = Object.defineProperty({ ...action }, 'text', {
    get: () => {
      throw new Error('read accessor');
    },
  });
  expect(() => checkSheet({ title, branches: [{ ...bravo, body: [unreadable] }, done] })).toThrow(
    /Bravo.body\[0\].*data property text/,
  );
});

it.each([
  [{ title: { ...title, text: ' sTaRt ' } }, /replace Start/],
  [{ title: { ...title, id: ' ' } }, /nonblank ID/],
  [{ title: { ...title, id: 'sheet/2' } }, /outside sheet/],
  [{ title: { ...title, text: 'A\nB' } }, /unsupported.*title/],
  [{ title: { ...title, text: 'A🙂' } }, /embedded font/],
  [{ branches: [done] }, /at least two/],
  [{ branches: new Array<unknown>(2) }, /missing item/],
  [{ branches: [bravo, { ...done, text: 'Bravo' }] }, /unique/],
  [{ branches: [bravo, { ...done, text: ' Done ' }] }, /trimmed/],
  [{ branches: [bravo, { ...done, text: '' }] }, /nonblank label/],
  [{ branches: [bravo, { ...done, exit: address('toDone', 'Done') }] }, /last branch/],
  [{ branches: [done, bravo] }, /last branch/],
  [{ branches: [bravo, { ...done, exit: { ...end, text: 'Stop' } }] }, /unexpected field text/],
  [{ branches: [{ ...bravo, exit: { ...bravo.exit, target: '' } }, done] }, /target branch/],
  [
    { branches: [{ ...bravo, exit: { ...bravo.exit, text: 'Wrong' } }, done] },
    /unexpected field text/,
  ],
  [
    { branches: [{ ...bravo, exit: { ...bravo.exit, next: action } }, done] },
    /unexpected field next/,
  ],
  [
    { branches: [{ ...alpha, exit: { ...alpha.exit, right: { actions: [] } } }, done] },
    /missing address/,
  ],
  [{ branches: [{ ...bravo, exit: { kind: 'jump', u: 1 } }, done] }, /unsupported.*jump/],
  [{ branches: [{ ...bravo, exit: null }, done] }, /expected a kind/],
  [{ branches: [{ ...bravo, body: [{ kind: 'loop' }] }, done] }, /unsupported.*loop/],
  [{ branches: [{ ...bravo, body: [bravo.exit, action] }, done] }, /unsupported.*address/],
  [{ branches: [{ ...bravo, body: [{ ...action, u: 0 }] }, done] }, /unexpected field u/],
  [{ branches: [{ ...bravo, body: [action, action] }, done] }, /duplicate ID check/],
  [{ branches: [{ ...bravo, body: [{ ...fork, down: [] }] }, done] }, /unsupported.*empty down/],
  [{ branches: [{ ...bravo, body: [{ ...fork, right: [fork] }] }, done] }, /unsupported.*action/],
  [{ branches: [{ ...bravo, body: [{ ...fork, downWhen: 1 }] }, done] }, /boolean downWhen/],
  [
    { branches: [{ ...bravo, body: [{ ...fork, predicateKey: { toString: 1 } }] }, done] },
    /invalid at fork.*predicateKey string/,
  ],
  [
    { branches: [{ ...bravo, body: [{ ...fork, predicateKey: 'wait' }] }, done] },
    /unknown predicate wait/,
  ],
  [
    { branches: [{ ...bravo, body: [{ ...fork, exits: ['Yes', 'Yes'] }] }, done] },
    /unexpected field exits/,
  ],
] as const)('rejects malformed or unsupported input %#', (fields, reason) => {
  expect(() =>
    checkSheet({ title, branches: [bravo, done], ...fields } as unknown as Sheet),
  ).toThrow(reason);
});
