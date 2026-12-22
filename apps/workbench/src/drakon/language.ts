interface Named {
  readonly id: string;
  readonly text: string;
}

interface Action extends Named {
  readonly kind: 'action';
}

export interface Question extends Named {
  readonly predicateKey: 'retry' | 'cancelled' | 'current';
  readonly downWhen: boolean;
}

interface Fork extends Question {
  readonly kind: 'fork';
  readonly down: readonly Action[];
  readonly right: readonly Action[];
}

export interface Address {
  readonly kind: 'address';
  readonly id: string;
  readonly target: string;
}

interface Arm {
  readonly actions: readonly Action[];
  readonly address: Address;
}

interface Split extends Question {
  readonly kind: 'split';
  readonly down: Arm;
  readonly right: Arm;
}

export interface Branch extends Named {
  readonly body: readonly (Action | Fork)[];
  readonly exit: Address | Split | { readonly kind: 'end'; readonly id: string };
}

export interface Sheet {
  readonly title: Named;
  readonly branches: readonly Branch[];
}

export interface Algorithm extends Sheet {
  readonly questions: ReadonlyMap<string, Question>;
  readonly targets: ReadonlyMap<string, Branch>;
  /** Both ends of every return, including a branch returning to itself. */
  readonly marked: ReadonlySet<string>;
}

function fail(where: string, reason: string, category = 'invalid'): never {
  throw new RangeError(category + ' at ' + where + ': ' + reason);
}

function record(row: object, where: string, keys: string[]) {
  if (!row || typeof row !== 'object' || Object.getPrototypeOf(row) !== Object.prototype) {
    fail(where, 'expected a plain record');
  }
  for (const key of Reflect.ownKeys(row)) {
    if (typeof key !== 'string' || !keys.includes(key)) {
      fail(where, 'unexpected field ' + String(key), 'unsupported');
    }
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(row, key)!, 'value')) {
      fail(where, 'expected data property ' + key);
    }
  }
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) {
      fail(where, 'missing ' + key);
    }
  }
}

function list<T>(values: readonly T[], where: string, visit: (item: T, at: string) => void) {
  if (!Array.isArray(values)) {
    fail(where, 'expected a list');
  }
  for (let i = 0; i < values.length; i++) {
    const field = Object.getOwnPropertyDescriptor(values, i);
    if (!field || !Object.hasOwn(field, 'value')) {
      fail(where, 'missing item ' + i);
    }
    visit(field.value as T, where + '[' + i + ']');
  }
  if (Reflect.ownKeys(values).length !== values.length + 1) {
    fail(where, 'unexpected list field', 'unsupported');
  }
}

function text(value: string, where: string) {
  if (typeof value !== 'string' || !value.trim()) {
    fail(where, 'expected a nonblank label');
  }
  if (/[^ -~\u0400-\u045F\u0490\u0491]/u.test(value)) {
    fail(where, 'expected one line in the embedded font', 'unsupported');
  }
}

function kind(row: { kind: string }, where: string): string {
  const descriptor = row && Object.getOwnPropertyDescriptor(row, 'kind');
  if (!descriptor || typeof descriptor.value !== 'string') {
    fail(where, 'expected a kind');
  }
  return descriptor.value;
}

function reachable(start: number, graph: number[][]) {
  const seen = new Set([start]);
  for (const branch of seen) {
    for (const next of graph[branch]!) {
      seen.add(next);
    }
  }
  return seen;
}

function resolve(branches: readonly Branch[], addresses: Map<Address, number>) {
  const indices = new Map(branches.map(({ id }, i) => [id, i]));
  const targets = new Map<string, Branch>();
  const marked = new Set<string>();
  const forward = branches.map((): number[] => []);
  const reverse = branches.map((): number[] => []);
  for (const [{ id, target }, from] of addresses) {
    const to = indices.get(target);
    if (to === undefined) {
      fail(id, 'unknown branch ' + target, 'missing-address');
    }
    targets.set(id, branches[to]!);
    forward[from]!.push(to);
    reverse[to]!.push(from);
  }
  const entered = reachable(0, forward);
  const terminating = reachable(branches.length - 1, reverse);
  for (const [i, branch] of branches.entries()) {
    if (!entered.has(i)) {
      fail(branch.id, 'unreachable branch');
    }
    if (!terminating.has(i)) {
      fail(branch.id, 'no path to End');
    }
  }
  for (const [{ id, target }, from] of addresses) {
    const to = indices.get(target)!;
    if (to > from) {
      continue;
    }
    if (to < from && !reachable(to, forward).has(from)) {
      fail(
        id,
        'branch order puts ' + target + ' before ' + branches[from]!.id + ' without a cycle',
      );
    }
    marked.add(id);
    marked.add(target);
  }
  return { targets, marked };
}

/** Check the whole document, including exits the selected case will never take. */
export function checkSheet(sheet: Sheet): Algorithm {
  const ids = new Set<string>();
  const names = new Set<string>();
  const addresses = new Map<Address, number>();
  const questions = new Map<string, Question>();

  function identify(id: string, where: string) {
    if (typeof id !== 'string' || !id.trim() || id.startsWith('sheet/')) {
      fail(where, 'expected a nonblank ID outside sheet/');
    }
    if (ids.has(id)) {
      fail(where, 'duplicate ID ' + id);
    }
    ids.add(id);
  }

  function action(item: Action, where: string) {
    if (kind(item, where) !== 'action') {
      fail(where, 'expected an action, got ' + item.kind, 'unsupported');
    }
    record(item, where, ['kind', 'id', 'text']);
    identify(item.id, where);
    text(item.text, item.id);
  }

  function question(item: Fork | Split, where: string) {
    record(item, where, ['kind', 'id', 'text', 'predicateKey', 'downWhen', 'down', 'right']);
    identify(item.id, where);
    text(item.text, item.id);
    if (typeof item.downWhen !== 'boolean') {
      fail(item.id, 'expected boolean downWhen');
    }
    if (typeof item.predicateKey !== 'string') {
      fail(item.id, 'expected a predicateKey string');
    }
    if (!['retry', 'cancelled', 'current'].includes(item.predicateKey)) {
      fail(item.id, 'unknown predicate ' + item.predicateKey, 'unsupported');
    }
    questions.set(item.id, item);
  }

  record(sheet, 'sheet', ['title', 'branches']);
  record(sheet.title, 'title', ['id', 'text']);
  identify(sheet.title.id, 'title');
  text(sheet.title.text, 'title');
  if (sheet.title.text.trim().toLowerCase() === 'start') {
    fail('title', 'replace Start with an algorithm name');
  }
  list(sheet.branches, 'branches', (branch, where) => {
    record(branch, where, ['id', 'text', 'body', 'exit']);
    identify(branch.id, where);
    text(branch.text, branch.id);
    if (branch.text !== branch.text.trim() || names.has(branch.text)) {
      fail(branch.id, 'expected a unique, trimmed name, got ' + branch.text);
    }
    const index = names.size;
    names.add(branch.text);

    list(branch.body, branch.id + '.body', (item, at) => {
      kind(item, at);
      if (item.kind === 'action') {
        action(item, at);
      } else if (item.kind === 'fork') {
        question(item, at);
        for (const side of ['down', 'right'] as const) {
          list(item[side], item.id + '.' + side, action);
          if (!item[side].length) {
            fail(item.id, 'empty ' + side + ' arm of a fork', 'unsupported');
          }
        }
      } else {
        fail(at, 'body construct ' + kind(item, at), 'unsupported');
      }
    });

    function address(item: Address, at: string) {
      if (kind(item, at) !== 'address') {
        fail(at, 'expected an address, got ' + item.kind, 'unsupported');
      }
      record(item, at, ['kind', 'id', 'target']);
      identify(item.id, at);
      if (typeof item.target !== 'string' || !item.target.trim()) {
        fail(item.id, 'expected target branch ID');
      }
      addresses.set(item, index);
    }

    const { exit } = branch;
    const at = branch.id + '.exit';
    kind(exit, at);
    if (exit.kind === 'end') {
      record(exit, at, ['kind', 'id']);
      identify(exit.id, at);
    } else if (exit.kind === 'address') {
      address(exit, at);
    } else if (exit.kind === 'split') {
      question(exit, at);
      for (const side of ['down', 'right'] as const) {
        const path = exit.id + '.' + side;
        record(exit[side], path, ['actions', 'address']);
        list(exit[side].actions, path + '.actions', action);
        address(exit[side].address, path + '.address');
      }
    } else {
      fail(at, 'exit construct ' + kind(exit, at), 'unsupported');
    }
    if ((exit.kind === 'end') !== (index === sheet.branches.length - 1)) {
      fail(at, 'only the last branch must end with End');
    }
  });
  if (sheet.branches.length < 2) {
    fail('branches', 'a silhouette needs at least two branches');
  }
  return { ...sheet, questions, ...resolve(sheet.branches, addresses) };
}
