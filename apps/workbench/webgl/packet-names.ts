import type { LayoutGraph } from 'strategl/layout';
import { fullDelivery, version } from './pyramid-fixture.js';
import { traceGraph } from './trace-fixture.js';

// Keep the expected owner identities independent of the bundled map.
export const destination = {
  B: 'Север',
  n12: 'Spire',
  n13: 'Маяк',
  n14: 'باب A14',
};

export function namedMap(
  names: Readonly<Record<string, string>> = destination,
  data = 'named',
  graph: LayoutGraph = traceGraph(),
  revision = version,
) {
  return fullDelivery(graph, { ...revision, data }, {}, (id, kind) => {
    const text = names[id];
    if (text !== undefined) {
      return { text, priority: id === 'n14' ? 4 : id === 'n13' ? 3 : kind === 'container' ? 1 : 2 };
    }
  });
}
