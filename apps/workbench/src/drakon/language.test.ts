// @vitest-environment node
import { expect, it } from 'vitest';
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
  expect(skip.targets.get('AlphaDown')).toBe(bravo);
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
