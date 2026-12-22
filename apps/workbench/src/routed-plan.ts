import {
  layoutDiagram,
  type DiagramStep,
  type Footprint,
  type LayoutStrategy,
  type Point,
  type Port,
} from 'strategl/layout';

export interface Fork {
  readonly containerId: string;
  readonly titles: Readonly<Record<string, string>>;
  readonly check: string;
  readonly branches: readonly [
    { readonly step: string; readonly exit: string },
    { readonly step: string; readonly exit: string },
  ];
  readonly join: string;
  readonly end: string;
}

export type Revision = 'A' | 'B';

export function fork(revision: Revision, geometryRevision: number): Fork {
  return {
    containerId: 'sheet/' + geometryRevision,
    titles:
      revision === 'A'
        ? { check: 'Ready?', apply: 'Apply', skip: 'Skip', join: 'Record result', end: 'Done' }
        : {
            end: 'Done',
            join: 'Record result',
            hold: 'Hold for review',
            apply: 'Apply the reviewed changes',
            check: 'Ready?',
          },
    check: 'check',
    branches: [
      { step: 'apply', exit: 'Yes' },
      { step: revision === 'A' ? 'skip' : 'hold', exit: 'No' },
    ],
    join: 'join',
    end: 'end',
  };
}

function roundUp(n: number) {
  return Math.ceil(n * 8) / 8;
}

function port(id: string, side: Port['side'], u: number, v: number): Port {
  return { id, side, u, v, z: 0 };
}

function edge(a: string, b: string) {
  return a + '-' + b;
}

/** Two lanes and a shared approach to the join, in the host's reading order. */
export const placeFork: LayoutStrategy<Fork> = (
  { containerId, titles, check, branches: [main, side], join, end },
  { measure },
) => {
  function padded(text: string): Footprint {
    const [w, h] = measure(text);
    return [roundUp(w + 0.25), roundUp(h + 0.25)];
  }
  function size(id: string): Footprint {
    const [w, h] = padded(titles[id]!);
    return [Math.max(3, w), Math.max(1, h)];
  }
  function action(
    id: string,
    x: number,
    top: number,
    [w, h]: Footprint,
    terminal = false,
  ): DiagramStep {
    const ports = [port('in', 'vMin', w / 2, 0)];
    if (!terminal) {
      ports.push(port('down', 'vMax', w / 2, h));
    }
    return {
      id,
      text: titles[id]!,
      u: x - w / 2,
      v: top,
      footprint: [w, h],
      shape: 'rectangle',
      ports,
    };
  }
  const [radiusU, radiusV] = padded(titles[check]!);
  const a = size(main.step),
    b = size(side.step),
    merge = size(join);
  const [yesW, yesH] = padded(main.exit);
  const [noW, noH] = padded(side.exit);
  const firstGap = Math.max(2, yesH + 1, roundUp(yesW / 2));
  const right = Math.max((a[0] + b[0]) / 2 + 1, radiusU + noW + 1);
  const top = 2 * radiusV + firstGap;
  const bottom = top + Math.max(a[1], b[1]);
  const bend = bottom + 1;
  const joinTop = bend + 1;
  const next = joinTop + merge[1];

  function line(id: string, u: number, v: number, x: number, y: number) {
    return { id, from: { u, v }, to: { u: x, v: y } };
  }
  function link(from: string, to: string, segments: string[], exit?: Point & { text: string }) {
    return {
      id: edge(from, to),
      directed: true,
      source: { entityId: from, portId: from === check && to === side.step ? 'right' : 'down' },
      target: { entityId: to, portId: 'in' },
      segments,
      ...(exit && { exit }),
    };
  }

  return {
    containerId,
    steps: [
      {
        id: check,
        text: titles[check]!,
        shape: 'diamond',
        u: -radiusU,
        v: 0,
        footprint: [2 * radiusU, 2 * radiusV],
        ports: [
          port('down', 'vMax', radiusU, 2 * radiusV),
          port('right', 'uMax', 2 * radiusU, radiusV),
        ],
      },
      action(main.step, 0, top, a),
      action(side.step, right, top, b),
      action(join, 0, joinTop, merge),
      action(end, 0, next + 1, size(end), true),
    ],
    segments: [
      line('straight', 0, 2 * radiusV, 0, top),
      line('across', radiusU, radiusV, right, radiusV),
      line('drop', right, radiusV, right, top),
      line('forward', 0, top + a[1], 0, bend),
      line('back', right, top + b[1], right, bend),
      line('return', right, bend, 0, bend),
      line('shared', 0, bend, 0, joinTop),
      line('continue', 0, next, 0, next + 1),
    ],
    connections: [
      link(check, main.step, ['straight'], {
        text: main.exit,
        u: -yesW / 2 - 0.25,
        v: top - firstGap / 2,
      }),
      link(check, side.step, ['across', 'drop'], {
        text: side.exit,
        u: (right + radiusU) / 2,
        v: radiusV - noH / 2 - 0.25,
      }),
      link(main.step, join, ['forward', 'shared']),
      link(side.step, join, ['back', 'return', 'shared']),
      link(join, end, ['continue']),
    ],
  };
};

export type RoutedPlan = ReturnType<typeof routedPlan>;

export function routedPlan(revision: Revision, geometryRevision: number) {
  const input = fork(revision, geometryRevision);
  const diagram = layoutDiagram(input, placeFork, { geometryRevision });
  const paths = input.branches.map(({ step }) => [
    edge(input.check, step),
    edge(step, input.join),
    edge(input.join, input.end),
  ]);
  return {
    kind: 'diagram' as const,
    preset: 'routed-plan' as const,
    revision,
    diagram,
    branches: input.branches,
    paths,
  };
}
