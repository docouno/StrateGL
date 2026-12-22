export const refundExample = `flowchart TD
  A[Request refund] --> B{Expired?}
  B -->|No| C[Issue refund]
  B -->|Yes| D[Explain refusal]
  C --> E[Notify buyer]
  D --> E`;

interface Step {
  id: string;
  text: string;
  shape: 'rectangle' | 'diamond';
  line: number;
}

interface Edge {
  id: string;
  from: string;
  to: string;
  label: string | undefined;
  line: number;
}

type Exit = Edge & { label: string };

interface Branch {
  exit: Exit;
  steps: string[];
  path: string[];
}

export interface Flowchart {
  direction: 'TD';
  steps: ReadonlyMap<string, Step>;
  edges: readonly Edge[];
  prefix: string[];
  decision: string;
  branches: [Branch, Branch];
  tail: string[];
}

function reject(line: number, reason: string): never {
  throw new SyntaxError('Line ' + line + '. ' + reason);
}

function checkText(text: string, line: number) {
  if (
    !text ||
    text.length > 32 ||
    !/^[A-Za-zА-Яа-яЁё0-9?]+(?: [A-Za-zА-Яа-яЁё0-9?]+)*$/.test(text)
  ) {
    reject(
      line,
      'Use 1–32 characters (A–Z, a–z, А–Я, а–я, Ё, ё, 0–9 or ?) with single spaces between words.',
    );
  }
  if (/direction (TB|BT|RL|LR|TD)/.test(text)) {
    reject(line, 'Direction directives in names and labels are unsupported.');
  }
}

/** Read the entire example language before following any references. */
export function parseFlowchart(source: string): Flowchart {
  if (source.length > 4096) {
    reject(source.slice(0, 4096).split('\n').length, 'Limit the source to 4096 UTF-16 units.');
  }
  const steps = new Map<string, Step>();
  const references = new Map<string, number>();
  const edges = new Map<string, Edge>();
  function term(value: string, line: number) {
    const match = /^[ \t]*([A-Z]+)(?:\[([^\]]*)\]|\{([^}]*)\})?[ \t]*$/.exec(value);
    if (!match) {
      reject(line, 'Expected ID, ID[text] or ID{text} with an uppercase A–Z ID.');
    }
    const id = match[1]!;
    if (!references.has(id)) {
      if (references.size === 16) {
        reject(line, 'This example supports up to 16 steps.');
      }
      references.set(id, line);
    }
    const text = match[2] ?? match[3];
    if (text !== undefined) {
      if (steps.has(id)) {
        reject(line, 'Duplicate definition of ' + id + '.');
      }
      checkText(text, line);
      steps.set(id, { id, text, line, shape: match[2] === undefined ? 'diamond' : 'rectangle' });
    }
    return id;
  }

  let header = 0;
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = index + 1;
    if (/^[ \t]*$/.test(raw)) {
      continue;
    }
    if (!header) {
      if (!/^[ \t]*flowchart[ \t]+TD[ \t]*$/.test(raw)) {
        reject(line, 'Start with flowchart TD. Only top-down flowcharts are supported.');
      }
      header = line;
      continue;
    }
    // Match only the operator. Each term consumes its own text exactly once.
    const arrow = raw.indexOf('-->');
    const operator =
      arrow > 0 &&
      /[ \t]/.test(raw[arrow - 1]!) &&
      /^(?:\|([^|]*)\|)?[ \t]+/.exec(raw.slice(arrow + 3));
    if (!operator) {
      reject(line, 'Expected one arrow per line using A --> B or A -->|label| B.');
    }
    const from = term(raw.slice(0, arrow), line);
    const label = operator[1];
    if (label !== undefined) {
      checkText(label, line);
    }
    const to = term(raw.slice(arrow + 3 + operator[0].length), line);
    const id = from + ':' + to;
    if (from === to || edges.has(id)) {
      reject(line, 'Unsupported ' + (from === to ? 'loop ' : 'duplicate arrow ') + id + '.');
    }
    edges.set(id, { id, from, to, label, line });
  }
  if (!header) {
    reject(1, 'Start with flowchart TD.');
  }
  for (const [id, line] of references) {
    if (!steps.has(id)) {
      reject(line, 'Missing definition of ' + id + '.');
    }
  }
  return decompose(steps, [...edges.values()], header);
}

function decompose(steps: Map<string, Step>, edges: Edge[], header: number): Flowchart {
  const [check, extra] = [...steps.values()].filter((step) => step.shape === 'diamond');
  if (!check) {
    reject(header, 'Define one decision with ID{text}.');
  }
  if (extra) {
    reject(extra.line, 'A second decision ' + extra.id + ' is unsupported.');
  }
  const decision = check.id;
  const incoming = new Set<string>();
  const next = new Map<string, Edge>();
  const exits: Exit[] = [];
  for (const edge of edges) {
    incoming.add(edge.to);
    if (edge.from === decision) {
      if (!edge.label || exits.length === 2) {
        reject(edge.line, decision + ' needs exactly two labeled exits.');
      }
      exits.push({ ...edge, label: edge.label });
    } else {
      if (edge.label || next.has(edge.from)) {
        reject(edge.line, edge.from + ' allows only one unlabeled outgoing arrow.');
      }
      next.set(edge.from, edge);
    }
  }
  if (exits.length !== 2) {
    reject(check.line, decision + ' needs exactly two labeled exits.');
  }
  const [start, other] = [...steps.values()].filter((step) => !incoming.has(step.id));
  if (!start) {
    reject(check.line, 'No starting step for decision ' + decision + '. Check for cycles.');
  }
  if (other) {
    reject(other.line, 'Unexpected second starting step ' + other.id + '.');
  }

  // With one fork and at most one successor elsewhere, two complete walks
  // determine the common prefix, the private steps and any shared suffix.
  const used = new Set<string>();
  const root = start.id;
  function follow(exit: Exit): Branch {
    const visited = new Set<string>();
    const path: string[] = [];
    let id = root;
    for (;;) {
      if (visited.has(id)) {
        reject(steps.get(id)!.line, 'Cycle through ' + id + '.');
      }
      visited.add(id);
      const edge = id === decision ? exit : next.get(id);
      if (!edge) {
        break;
      }
      used.add(edge.id);
      path.push(edge.id);
      id = edge.to;
    }
    return { exit, steps: [...visited], path };
  }
  const left = follow(exits[0]!);
  const right = follow(exits[1]!);
  const unused = edges.find((edge) => !used.has(edge.id));
  if (unused) {
    reject(unused.line, 'Unreachable arrow ' + unused.id + '. Check for disconnected cycles.');
  }
  const fork = left.steps.indexOf(decision);
  const prefix = left.steps.slice(0, fork);
  left.steps = left.steps.slice(fork + 1);
  right.steps = right.steps.slice(fork + 1);
  const join = left.steps.find((id) => right.steps.includes(id));
  const tail = join ? left.steps.splice(left.steps.indexOf(join)) : [];
  if (join) {
    right.steps.splice(right.steps.indexOf(join));
  }
  for (const { steps, exit } of [left, right]) {
    if (!steps.length) {
      reject(exit.line, 'Each exit needs a separate step before merging at ' + exit.to + '.');
    }
  }
  return { direction: 'TD', steps, edges, prefix, decision, branches: [left, right], tail };
}
