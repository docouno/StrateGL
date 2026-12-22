import {
  diagramReadingZoom,
  layoutDiagram,
  type DiagramConnection,
  type DiagramSegment,
  type DiagramStep,
  type Footprint,
  type LayoutStrategy,
  type Port,
} from 'strategl/layout';
import { checkSheet, type Address, type Algorithm, type Sheet } from './language.js';

interface Figure {
  id: string;
  text: string;
  shape: DiagramStep['shape'];
  w: number;
  h: number;
  x: number; // Axis, relative to the branch until all its widths are known.
  top: number;
}

const bottom = (f: Figure) => f.top + f.h;
const up = (value: number) => Math.ceil(value * 8) / 8;
const answerMargin = 0.5;

type Approach = { from: Figure; side?: Figure; to: Figure };

function routes(
  title: Figure,
  heads: Figure[],
  addresses: Figure[],
  approaches: Approach[],
  questions: Algorithm['questions'],
  labels: Record<'Yes' | 'No', Footprint>,
  left: number,
) {
  const segments: DiagramSegment[] = [];
  const connections: DiagramConnection[] = [];
  function line(u: number, v: number, x: number, y: number) {
    const id = 's' + segments.length;
    segments.push({ id, from: { u, v }, to: { u: x, v: y } });
    return id;
  }
  function link(
    from: Figure,
    to: Figure,
    path: string[],
    {
      source = 'down',
      target = 'in',
      exit,
    }: {
      source?: 'right' | 'down';
      target?: 'in' | 'down';
      exit?: DiagramConnection['exit'];
    } = {},
  ) {
    connections.push({
      // The frame has one source. Key it by destination alone so a long
      // title ID is never copied into every branch and address link.
      id: JSON.stringify(from === title ? [to.id] : [from.id, to.id]),
      source: { entityId: from.id, portId: source },
      target: { entityId: to.id, portId: target },
      segments: path,
      directed: false,
      ...(exit && { exit }),
    });
  }

  for (const { from, side, to } of approaches) {
    if (side) {
      const y = to.top - 1;
      const tail = line(to.x, y, to.x, to.top);
      link(from, to, [line(from.x, bottom(from), from.x, y), tail]);
      link(side, to, [line(side.x, bottom(side), side.x, y), line(side.x, y, to.x, y), tail]);
      continue;
    }
    const question = questions.get(from.id);
    if (!question) {
      link(from, to, [line(from.x, bottom(from), to.x, to.top)]);
      continue;
    }
    const right = from.x !== to.x;
    const text = question.downWhen !== right ? 'Yes' : 'No';
    const [w, h] = labels[text];
    if (right) {
      const start = from.x + from.w / 2;
      const y = from.top + from.h / 2;
      link(from, to, [line(start, y, to.x, y), line(to.x, y, to.x, to.top)], {
        source: 'right',
        exit: { text, u: (start + to.x) / 2, v: y - h / 2 - 0.25 },
      });
    } else {
      // Aligning the addresses can stretch this line. Keep the answer
      // in the gap reserved below the question, even on a long stem.
      link(from, to, [line(from.x, bottom(from), to.x, to.top)], {
        exit: { text, u: from.x - w / 2 - 0.25, v: bottom(from) + answerMargin + h / 2 },
      });
    }
  }

  // Every frame path starts at the title. Split the two rails at their
  // junctions and reuse their prefixes, leaving End off the lower rail.
  const y = bottom(title) + 1;
  const start = line(title.x, bottom(title), title.x, y);
  const upper = [start];
  let x = title.x;
  for (const head of heads) {
    if (head.x !== x) {
      upper.push(line(x, y, head.x, y));
    }
    x = head.x;
    link(title, head, [...upper, line(x, y, x, head.top)]);
  }
  const floor = bottom(addresses[0]!) + 1;
  const lower = [start, line(title.x, y, left, y), line(left, y, left, floor)];
  x = left;
  for (const address of addresses) {
    lower.push(line(x, floor, address.x, floor));
    x = address.x;
    link(title, address, [...lower, line(x, floor, x, bottom(address))], { target: 'down' });
  }
  return { segments, connections };
}

const placeSilhouette: LayoutStrategy<Algorithm & { containerId: string }> = (
  { containerId, title, branches, marked, targets, questions },
  { measure },
) => {
  // Every address repeats a branch name, sometimes across many columns.
  const sizes = new Map<string, Footprint>();
  function padded(text: string): Footprint {
    let size = sizes.get(text);
    if (!size) {
      const [w, h] = measure(text);
      size = [up(w + 12 / diagramReadingZoom), up(h + 12 / diagramReadingZoom)];
      sizes.set(text, size);
    }
    return size;
  }
  function size({ id, text }: { id: string; text: string }, shape: DiagramStep['shape']): Figure {
    const [a, b] = padded(text);
    const h = Math.max(1, shape.startsWith('pentagon') ? 2 * b : b);
    const inset = shape === 'hexagon' ? h / 2 : shape === 'capsule' ? h : 0;
    return { id, text, shape, w: up(Math.max(1.5 * h, a + inset)), h, x: 0, top: 0 };
  }
  const action = (item: { id: string; text: string }) => size(item, 'rectangle');
  function address(item: Address) {
    return size(
      { id: item.id, text: targets.get(item.id)!.text },
      marked.has(item.id) ? 'pentagon-up-marked' : 'pentagon-up',
    );
  }
  const labels = { Yes: padded('Yes'), No: padded('No') };
  const labelWidth = Math.max(labels.Yes[0], labels.No[0]);
  const labelHeight = Math.max(labels.Yes[1], labels.No[1]);
  const firstGap = labelHeight + 2 * answerMargin;
  const heading = size(title, 'capsule');
  const figures = [heading];
  const heads: Figure[] = [],
    addresses: Figure[] = [];
  const approaches: Approach[] = [];
  let previousRight = 0,
    left = 0;
  let end!: Figure;

  for (const branch of branches) {
    const name = size(branch, marked.has(branch.id) ? 'pentagon-down-marked' : 'pentagon-down');
    name.top = bottom(heading) + 2;
    heads.push(name);
    const column = [name];
    let last = name;
    let merging: Figure | undefined;

    function append(next: Figure) {
      next.top = merging ? Math.max(bottom(last), bottom(merging)) + 2 : bottom(last) + 1;
      approaches.push(merging ? { from: last, side: merging, to: next } : { from: last, to: next });
      column.push(next);
      last = next;
      merging = undefined;
    }

    function arms(question: Figure, down: Figure[], right: Figure[]) {
      append(question);
      function radius(items: Figure[]) {
        return items.reduce((r, f) => Math.max(r, f.w / 2), 0);
      }
      const offset = Math.max(radius(down) + radius(right) + 1, question.w / 2 + labelWidth + 1);
      function chain(items: Figure[], x: number) {
        let from = question;
        for (const to of items) {
          to.x = x;
          to.top = bottom(from) + (from === question ? firstGap : 1);
          column.push(to);
          approaches.push({ from, to });
          from = to;
        }
        return from;
      }
      last = chain(down, 0);
      merging = chain(right, offset);
    }

    for (const item of branch.body) {
      if (item.kind === 'action') {
        append(action(item));
      } else {
        arms(size(item, 'hexagon'), item.down.map(action), item.right.map(action));
      }
    }
    const { exit } = branch;
    if (exit.kind === 'split') {
      const a = address(exit.down.address),
        b = address(exit.right.address);
      arms(
        size(exit, 'hexagon'),
        [...exit.down.actions.map(action), a],
        [...exit.right.actions.map(action), b],
      );
      addresses.push(a, b);
    } else if (exit.kind === 'address') {
      const a = address(exit);
      append(a);
      addresses.push(a);
    } else {
      end = size({ id: exit.id, text: 'End' }, 'capsule');
      append(end);
    }

    const first = heads.length === 1;
    let lo = first ? -heading.w / 2 : 0;
    let hi = first ? heading.w / 2 : 0;
    for (const f of column) {
      lo = Math.min(lo, f.x - f.w / 2);
      hi = Math.max(hi, f.x + f.w / 2);
      if (questions.has(f.id)) {
        lo = Math.min(lo, -labelWidth - 0.25);
      }
    }
    if (first) {
      left = lo - 1;
    }
    const axis = first ? 0 : previousRight + 1 - lo;
    for (const f of column) {
      f.x += axis;
      figures.push(f);
    }
    previousRight = axis + hi;
  }

  const baseline = addresses.reduce((y, f) => Math.max(y, bottom(f)), bottom(end));
  for (const f of addresses) {
    f.top = baseline - f.h;
  }
  end.top = baseline - end.h;
  const steps = figures.map((f): DiagramStep => {
    const { id, text, shape, x, top, w, h } = f;
    const ports: Port[] = [];
    if (f !== heading) {
      ports.push({ id: 'in', u: w / 2, v: 0, z: 0, side: 'vMin' });
    }
    if (f !== end) {
      ports.push({ id: 'down', u: w / 2, v: h, z: 0, side: 'vMax' });
    }
    if (questions.has(id)) {
      ports.push({ id: 'right', u: w, v: h / 2, z: 0, side: 'uMax' });
    }
    return { id, text, shape, u: x - w / 2, v: top, footprint: [w, h], ports };
  });
  return {
    containerId,
    steps,
    ...routes(heading, heads, addresses, approaches, questions, labels, left),
  };
};

export function drawSheet(input: Sheet, geometryRevision: number) {
  const algorithm = checkSheet(input);
  const diagram = layoutDiagram(
    { ...algorithm, containerId: 'sheet/' + geometryRevision },
    placeSilhouette,
    { geometryRevision },
  );
  return { algorithm, diagram };
}
