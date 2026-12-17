import { openPyramidPart, type LayoutGraph } from 'strategl/layout';
import { fullDelivery, limits, version } from './pyramid-fixture.js';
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

export function destinationAnchors(initial: ReturnType<typeof namedMap>, target: number) {
  const overview = openPyramidPart(
    Uint8Array.from(initial.bytes).buffer,
    { kind: 'root', ref: initial.root },
    limits,
  );
  const entry = overview.children.find((c) => c.ref.partId === target)!;
  const bytes = initial.parts.find((p) => p.ref.partId === target)!.bytes;
  const leaf = openPyramidPart(Uint8Array.from(bytes).buffer, { kind: 'child', entry }, limits);
  return [
    entry.summary.fragment,
    ...['n14', 'n13', 'n12'].map((id) => leaf.objects.find((o) => o.id === id)!),
  ].map((row) => ({
    u: row.u + row.spanU / 2,
    v: row.v + row.spanV / 2,
    z: 'height' in row ? row.height : 0,
  }));
}
