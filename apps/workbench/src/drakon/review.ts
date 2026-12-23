import type { DiagramConnection } from 'strategl/layout';
import type { Sheet } from './language.js';
import { drawSheet } from './silhouette.js';

export const revisions = ['Before', 'Guarded', 'Inverted'] as const;
export type Edition = (typeof revisions)[number];
export type Probe = 'Missing address' | 'Unsupported loop';

export function loadMap(edition: Edition, probe?: Probe): Sheet {
  const inverted = edition === 'Inverted';
  const show = { kind: 'action', id: 'show', text: 'Show A' } as const;
  const load = { kind: 'action', id: 'load', text: 'Load A' } as const;
  // Simulate an edit from outside TypeScript through the same admission path.
  if (probe === 'Unsupported loop') {
    Object.assign(load, { kind: 'loop' });
  }
  return {
    title: { id: 'title', text: 'Load map' },
    branches: [
      {
        id: 'request',
        text: 'Request',
        body: [load],
        exit: {
          kind: 'split',
          id: 'retry',
          text: 'Retry?',
          predicateKey: 'retry',
          downWhen: false,
          down: { actions: [], address: { kind: 'address', id: 'processAddr', target: 'process' } },
          right: {
            actions: [{ kind: 'action', id: 'wait', text: 'Wait' }],
            address: {
              kind: 'address',
              id: 'retryAddr',
              target: probe === 'Missing address' ? 'removed' : 'request',
            },
          },
        },
      },
      {
        id: 'process',
        text: 'Process',
        body:
          edition === 'Before'
            ? [show]
            : [
                {
                  kind: 'fork',
                  id: 'guard',
                  text: inverted ? 'Current?' : 'Cancelled?',
                  predicateKey: inverted ? 'current' : 'cancelled',
                  downWhen: inverted,
                  down: [show],
                  right: [{ kind: 'action', id: 'drop', text: 'Discard A' }],
                },
              ],
        exit: { kind: 'address', id: 'finishAddr', target: 'finish' },
      },
      {
        id: 'finish',
        text: 'Finish',
        body: [{ kind: 'action', id: 'release', text: 'Release request' }],
        exit: { kind: 'end', id: 'end' },
      },
    ],
  };
}

export function drakonPlan(revision: Edition, geometryRevision: number, probe?: Probe) {
  return {
    kind: 'diagram' as const,
    preset: 'drakon' as const,
    revision,
    ...drawSheet(loadMap(revision, probe), geometryRevision),
  };
}
export type DrakonPlan = ReturnType<typeof drakonPlan>;

export const scenarios = ['Late', 'Current', 'Retry'] as const;
export type Scenario = (typeof scenarios)[number];

const attempts = {
  Late: ['superseded'],
  Current: ['success'],
  Retry: ['temporary failure', 'success'],
} as const;

interface Visit {
  id: string;
  text: string;
  answer?: 'Yes' | 'No';
  target?: string;
}

export interface Trace {
  scenario: Scenario;
  visits: Visit[];
  transitions: { from: string; to: string; connection: string | null }[];
  highlight: string[];
  visible: 'A' | 'B';
}

/** Follow actual ports and resolved addresses. Only this fixture gives actions meaning. */
export function traceCase(
  { algorithm, diagram }: ReturnType<typeof drawSheet>,
  scenario: Scenario,
): Trace {
  const facts = attempts[scenario];
  const steps = new Map(diagram.steps.map((s) => [s.id, s]));
  const down = new Map<string, DiagramConnection>();
  const right = new Map<string, DiagramConnection>();
  for (const link of diagram.connections) {
    if (link.source.entityId !== algorithm.title.id) {
      const bySource = link.source.portId === 'right' ? right : down;
      bySource.set(link.source.entityId, link);
    }
  }
  const visits: Visit[] = [],
    transitions: Trace['transitions'] = [];
  const highlighted = new Set<string>();
  const end = algorithm.branches.at(-1)!.exit.id;
  let id = algorithm.branches[0]!.id;
  let attempt = 0;
  let visible: Trace['visible'] | undefined;
  let response: (typeof facts)[number] | undefined;
  const limit = steps.size * (facts.length + 1);
  while (visits.length < limit) {
    const step = steps.get(id);
    if (!step) {
      throw new RangeError('Missing step ' + id);
    }
    const visit: Visit = { id, text: step.text };
    visits.push(visit);
    if (id === end) {
      if (!visible) {
        throw new RangeError('No map displayed at End');
      }
      return { scenario, visits, transitions, highlight: [...highlighted], visible };
    }
    const target = algorithm.targets.get(id);
    if (target) {
      visit.target = target.id;
      transitions.push({ from: id, to: target.id, connection: null });
      id = target.id;
      continue;
    }

    if (id === 'load') {
      response = facts[attempt++];
      if (!response) {
        throw new RangeError('No response for attempt ' + attempt);
      }
      if (response === 'superseded') {
        visible = 'B';
      }
    } else if (id === 'show') {
      visible = 'A';
    }
    const question = algorithm.questions.get(id);
    let links = down;
    if (question) {
      if (!response) {
        throw new RangeError('No response at ' + id);
      }
      const cancelled = response === 'superseded';
      const answers = { retry: response === 'temporary failure', cancelled, current: !cancelled };
      const value = answers[question.predicateKey];
      visit.answer = value ? 'Yes' : 'No';
      links = value === question.downWhen ? down : right;
    }
    const link = links.get(id);
    if (!link || link.exit?.text !== visit.answer) {
      throw new RangeError('Missing or inconsistent exit at ' + id);
    }
    const to = link.target.entityId;
    transitions.push({ from: id, to, connection: link.id });
    highlighted.add(link.id);
    id = to;
  }
  throw new RangeError('Trace did not reach End within the visit limit');
}
