import type { LayoutGraph } from 'strategl/layout';
import { lodPresets } from './lod-presets.js';

/** The two addresses share an entrance until the destination opens. */
export function precomputedGraph(): LayoutGraph {
  const graph = lodPresets['spatial-summaries']!.graph();
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.id !== 'n1' && node.id !== 'n13' && node.id !== 'n14') {
        return node;
      }
      const corner = node.id === 'n14';
      return {
        ...node,
        ports: [
          {
            id: 'door' + node.id.slice(1),
            side: corner ? 'uMax' : 'vMin',
            u: corner ? 1 : 0.5,
            v: 0,
            z: 0,
          },
        ],
      };
    }),
    edges: [13, 14].map((number) => ({
      id: 'e' + number,
      directed: true,
      source: { entityId: 'n1', portId: 'door1' },
      target: { entityId: 'n' + number, portId: 'door' + number },
    })),
  };
}
