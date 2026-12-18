import { expect, type Page } from '@playwright/test';
import { openPyramidPart, type LayoutGraph } from 'strategl/layout';
import { fullDelivery, limits, pyramidPage, ready } from './pyramid-fixture.js';
import { summaryGraph } from './summary-graph.js';

export function traceGraph(): LayoutGraph {
  const graph = summaryGraph();
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const n = Number(node.id.slice(1));
      if (![1, 13, 14].includes(n)) {
        return node;
      }
      return {
        ...node,
        ports: [
          {
            id: 'door' + n,
            side: n === 14 ? 'uMax' : 'vMin',
            u: n === 14 ? 1 : 0.5,
            v: 0,
            z: 0,
          },
        ],
      };
    }),
    edges: [13, 14].map((id) => ({
      id: 'e' + id,
      directed: true,
      source: { entityId: 'n1', portId: 'door1' },
      target: { entityId: 'n' + id, portId: 'door' + id },
    })),
  };
}

export function traceDelivery(data = fullDelivery(traceGraph())) {
  const root = openPyramidPart(
    Uint8Array.from(data.bytes).buffer,
    { kind: 'root', ref: data.root },
    limits,
  );
  const target = root.children.find((e) => e.summary.id === 'B')!.ref.partId;
  return { data, target };
}

export async function openTrace(
  page: Page,
  options: Parameters<typeof pyramidPage>[1] = {},
  hold = false,
) {
  const { data, target } = traceDelivery(options.initial);
  await pyramidPage(page, {
    initial: data,
    accent: true,
    ...options,
    ...(hold && { hold: [target] }),
  });
  await ready(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { step, engine } = window.runtimeLab;
        step();
        return !!engine.interaction.getTarget('n1');
      }),
    )
    .toBe(true);
  return target;
}

// Run on the page with evaluateHandle. Keep only the two accepted rows.
export async function traceRows() {
  const { engine } = window.runtimeLab;
  const map = engine.pyramid!;
  const first = await map.loadEntityEdges({ kind: 'adjacent', entityId: 'n1' });
  if (first.status !== 'page' || first.complete) {
    throw Error('Expected first edge page');
  }
  const last = await map.loadEntityEdges({ kind: 'continue', continuation: first.continuation });
  if (last.status !== 'page' || !last.complete) {
    throw Error('Expected last edge page');
  }
  return { map, first: first.edges[0]!, last: last.edges[0]!, token: first.continuation };
}
