import { layoutDiagram } from 'strategl/layout';

// The host chooses the order, labels and connection. The strategy computes
// all positions, port offsets and stroke endpoints in world units.
function stack({ first, second, exit }, { measure }) {
  function block({ id, text }, v, start) {
    const [w, h] = measure(text);
    const width = Math.max(3, Math.ceil(w + 0.25));
    const height = Math.max(1, Math.ceil(h + 0.25));
    const port = start
      ? { id: 'out', side: 'vMax', u: width / 2, v: height, z: 0 }
      : { id: 'in', side: 'vMin', u: width / 2, v: 0, z: 0 };
    return {
      id,
      text,
      shape: 'rectangle',
      footprint: [width, height],
      u: -width / 2,
      v,
      ports: [port],
    };
  }

  const a = block(first, 0, true);
  const from = { u: 0, v: a.footprint[1] };
  const [width, height] = measure(exit);
  const gap = Math.max(2, Math.ceil(height + 1));
  const b = block(second, from.v + gap, false);
  return {
    containerId: 'sheet',
    steps: [a, b],
    segments: [{ id: 'down', from, to: { u: 0, v: b.v } }],
    connections: [
      {
        id: 'next',
        source: { entityId: a.id, portId: 'out' },
        target: { entityId: b.id, portId: 'in' },
        directed: true,
        segments: ['down'],
        exit: { text: exit, u: width / 2 + 0.375, v: from.v + gap / 2 },
      },
    ],
  };
}

export function drawPlan(title, geometryRevision) {
  const input = {
    first: { id: 'check', text: title },
    second: { id: 'save', text: 'Save' },
    exit: 'Ready',
  };
  return layoutDiagram(input, stack, { geometryRevision });
}

if (import.meta.main) {
  console.log(JSON.stringify(drawPlan('Check', 1), null, 2));
}
