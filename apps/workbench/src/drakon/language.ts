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

const actionKeys = ['kind', 'id', 'text'];
const questionKeys = [...actionKeys, 'predicateKey', 'downWhen', 'down', 'right'];
const addressKeys = ['kind', 'id', 'target'];

// Capture only own data fields. Drawing and execution must use the same
// values, even when the editor later changes the input in place.
function record<T extends object>(
  row: T,
  where: string,
  fields: string[] | Record<string, string[]>,
): T {
  if (!row || typeof row !== 'object' || Object.getPrototypeOf(row) !== Object.prototype) {
    fail(
      where,
      Array.isArray(fields) ? 'expected a plain record' : 'expected a kind in a plain record',
    );
  }
  const descriptors = Object.getOwnPropertyDescriptors(row);
  let keys: string[];
  if (Array.isArray(fields)) {
    keys = fields;
  } else {
    const kind: unknown = descriptors.kind?.value;
    if (typeof kind !== 'string') {
      fail(where, 'expected a kind');
    }
    if (!Object.hasOwn(fields, kind)) {
      fail(where, 'expected ' + Object.keys(fields).join(' or ') + ', got ' + kind, 'unsupported');
    }
    keys = fields[kind]!;
  }
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string' || !keys.includes(key)) {
      fail(where, 'unexpected field ' + String(key), 'unsupported');
    }
  }
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const field = descriptors[key];
    if (!field) {
      fail(where, 'missing ' + key);
    }
    if (!Object.hasOwn(field, 'value')) {
      fail(where, 'expected data property ' + key);
    }
    result[key] = field.value;
  }
  return result as T;
}

function list<T, R>(values: readonly T[], where: string, read: (item: T, at: string) => R): R[] {
  if (!Array.isArray(values) || Object.getPrototypeOf(values) !== Array.prototype) {
    fail(where, 'expected a plain list');
  }
  const items: R[] = [];
  const count = values.length;
  for (let i = 0; i < count; i++) {
    const field = Object.getOwnPropertyDescriptor(values, i);
    if (!field || !Object.hasOwn(field, 'value')) {
      fail(where, 'missing item ' + i);
    }
    items.push(read(field.value as T, where + '[' + i + ']'));
  }
  // Dense array indices precede length and any additional keys.
  const extra = Reflect.ownKeys(values)[count + 1];
  if (extra !== undefined) {
    fail(where, 'unexpected list field ' + String(extra), 'unsupported');
  }
  return items;
}

const referenceLimit = 32_000;
// Two strokes per side (base and focus). Marked pentagons add a crossbar after resolution.
const outlineRows = { action: 8, pentagon: 10, question: 12, capsule: 36 };

function reachable(start: number, graph: number[][]) {
  const seen = new Set([start]);
  for (const branch of seen) {
    for (const next of graph[branch]!) {
      seen.add(next);
    }
  }
  return seen;
}

function resolve(branches: readonly Branch[], addresses: Map<Address, number>, local: number) {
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
  // The upper rail has paths of length 2..B+1, the lower one 5..A+4.
  // Bound the return checks before walking the graph or measuring any labels.
  const b = branches.length,
    a = addresses.size;
  if ((b * (b + 3)) / 2 + (a * (a + 9)) / 2 + local > referenceLimit) {
    fail(
      'branches',
      'diagram segment reference budget exceeded by local paths and the frame',
      'unsupported',
    );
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
  const glyphs = new Map<string, number>();
  const addresses = new Map<Address, number>();
  const questions = new Map<string, Question>();

  let joins = 0;

  // Bound the text work before measuring. Layout charges the full drawing.
  let remainingRows = 32_000;
  function reserve(id: string, rows: number) {
    remainingRows -= rows;
    if (remainingRows < 0) {
      fail(id, 'diagram row budget exceeded', 'unsupported');
    }
  }

  function label(value: string, id: string) {
    // A long run of spaces costs no glyphs. Scan it once per distinct
    // caption, but reserve the visible characters at every occurrence.
    const count = glyphs.get(value);
    if (count !== undefined) {
      reserve(id, count);
      return;
    }
    if (typeof value !== 'string' || !value.trim()) {
      fail(id, 'expected a nonblank label');
    }
    if (/[^ -~\u0400-\u045F\u0490\u0491]/u.test(value)) {
      fail(id, 'expected one line in the embedded font', 'unsupported');
    }
    const before = remainingRows;
    for (const char of value) {
      if (char !== ' ') {
        reserve(id, 1);
      }
    }
    glyphs.set(value, before - remainingRows);
  }

  function identify(id: string, where: string, outline: number) {
    if (typeof id !== 'string' || !id.trim() || id.startsWith('sheet/')) {
      fail(where, 'expected a nonblank ID outside sheet/');
    }
    if (ids.has(id)) {
      fail(where, 'duplicate ID ' + id);
    }
    reserve(id, outline);
    ids.add(id);
  }

  function named<T extends Named>(item: T, where: string, outline: number): T {
    identify(item.id, where, outline);
    label(item.text, item.id);
    return item;
  }

  function action(input: Action, where: string) {
    return named(record(input, where, { action: actionKeys }), where, outlineRows.action);
  }

  function question(item: Fork | Split) {
    reserve(item.id, 'Yes'.length + 'No'.length);
    if (typeof item.downWhen !== 'boolean') {
      fail(item.id, 'expected boolean downWhen');
    }
    if (typeof item.predicateKey !== 'string') {
      fail(item.id, 'expected a predicateKey string');
    }
    if (!['retry', 'cancelled', 'current'].includes(item.predicateKey)) {
      fail(item.id, 'unknown predicate ' + item.predicateKey, 'unsupported');
    }
  }

  function bodyItem(input: Action | Fork, where: string): Action | Fork {
    const item = record(input, where, { action: actionKeys, fork: questionKeys });
    if (item.kind === 'action') {
      return named(item, where, outlineRows.action);
    }
    named(item, where, outlineRows.question);
    question(item);
    joins++;
    const arm = (side: 'down' | 'right') => {
      const actions = list(item[side], item.id + '.' + side, action);
      if (!actions.length) {
        fail(item.id, 'empty ' + side + ' arm of a fork', 'unsupported');
      }
      return actions;
    };
    const fork = { ...item, down: arm('down'), right: arm('right') };
    questions.set(fork.id, fork);
    return fork;
  }

  function readExit(input: Branch['exit'], at: string, index: number): Branch['exit'] {
    function address(item: Address, where: string) {
      identify(item.id, where, outlineRows.pentagon);
      if (typeof item.target !== 'string' || !item.target.trim()) {
        fail(item.id, 'expected target branch ID');
      }
      addresses.set(item, index);
      return item;
    }

    const exit = record(input, at, {
      address: addressKeys,
      end: ['kind', 'id'],
      split: questionKeys,
    });
    if (exit.kind === 'address') {
      return address(exit, at);
    }
    if (exit.kind === 'end') {
      identify(exit.id, at, outlineRows.capsule);
      reserve(exit.id, 'End'.length);
      return exit;
    }
    named(exit, at, outlineRows.question);
    question(exit);
    const arm = (side: 'down' | 'right') => {
      const path = exit.id + '.' + side;
      const data = record(exit[side], path, ['actions', 'address']);
      return {
        actions: list(data.actions, path + '.actions', action),
        address: address(
          record(data.address, path + '.address', { address: addressKeys }),
          path + '.address',
        ),
      };
    };
    const split = { ...exit, down: arm('down'), right: arm('right') };
    questions.set(split.id, split);
    return split;
  }

  const input = record(sheet, 'sheet', ['title', 'branches']);
  const title = named(record(input.title, 'title', ['id', 'text']), 'title', outlineRows.capsule);
  if (title.text.trim().toLowerCase() === 'start') {
    fail('title', 'replace Start with an algorithm name');
  }
  const branches = list(input.branches, 'branches', (value, where): Branch => {
    const branch = record(value, where, ['id', 'text', 'body', 'exit']);
    const { id, text } = branch;
    identify(id, where, outlineRows.pentagon);
    label(text, id);
    if (text !== text.trim() || names.has(text)) {
      fail(id, 'expected a unique, trimmed name, got ' + text);
    }
    const index = names.size;
    names.add(text);
    const body = list(branch.body, id + '.body', bodyItem);
    const exit = readExit(branch.exit, id + '.exit', index);
    if ((exit.kind === 'end') !== (index === input.branches.length - 1)) {
      fail(id + '.exit', 'only the last branch must end with End');
    }
    return { id, text, body, exit };
  });
  if (branches.length < 2) {
    fail('branches', 'a silhouette needs at least two branches');
  }
  // One incoming segment per step below a branch name. Each right exit
  // adds a turn. A fork's two approaches (2 + 3) replace one incoming run.
  const local = ids.size - branches.length - 1 + questions.size + 4 * joins;
  const resolved = resolve(branches, addresses, local);
  // One cell and its rim, then two strokes per distinct segment. Each join
  // shares one tail. Frame prefixes cost rows only once, regardless of reuse.
  const frame = 2 * (branches.length + addresses.size + 1);
  reserve('branches', 5 + 2 * (frame + local - joins) + resolved.marked.size);
  for (const [id, branch] of resolved.targets) {
    label(branch.text, id);
  }
  return { title, branches, questions, ...resolved };
}
