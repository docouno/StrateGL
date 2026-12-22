import type { Page } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';
import type { DiagramLayout, DiagramStep, PlanDiagram, Port } from 'strategl';
import { layoutDiagram } from 'strategl/layout';
export function step(id: string, u: number, v: number, ports: Port[] = []): DiagramStep {
  return { id, u: u - 1.5, v, footprint: [3, 1], shape: 'rectangle', text: id, ports };
}
export function top(): Port {
  return { id: 'in', u: 1.5, v: 0, side: 'vMin', z: 0 };
}
export function down(v = 1): Port {
  return { id: 'down', u: 1.5, v, side: 'vMax', z: 0 };
}
export function connection(a: string, b: string, ...segments: string[]) {
  return {
    id: a + '-' + b,
    source: { entityId: a, portId: 'down' },
    target: { entityId: b, portId: 'in' },
    segments,
    directed: true,
  };
}
export function segment(id: string, x: number, y: number, u: number, v: number) {
  return { id, from: { u: x, v: y }, to: { u, v } };
}

export function fork(): DiagramLayout {
  return {
    containerId: 'sheet',
    steps: [
      {
        ...step('check', 0, 0, [down(1.5), { id: 'right', u: 3, v: 0.75, z: 0, side: 'uMax' }]),
        shape: 'diamond',
        text: 'AV Йё',
        footprint: [3, 1.5],
      },
      step('one', 0, 3.5, [top(), down()]),
      step('two', 4, 3.5, [top(), down()]),
      step('join', 0, 6.5, [top(), down()]),
      step('end', 0, 8.5, [top()]),
    ],
    segments: [
      segment('a', 0, 1.5, 0, 3.5),
      segment('b', 1.5, 0.75, 4, 0.75),
      segment('c', 4, 0.75, 4, 3.5),
      segment('d', 0, 4.5, 0, 5.5),
      segment('e', 4, 4.5, 4, 5.5),
      segment('f', 4, 5.5, 0, 5.5),
      segment('g', 0, 5.5, 0, 6.5),
      segment('h', 0, 7.5, 0, 8.5),
    ],
    connections: [
      { ...connection('check', 'one', 'a'), exit: { u: -0.75, v: 2.5, text: 'Да' } },
      {
        ...connection('check', 'two', 'b', 'c'),
        source: { entityId: 'check', portId: 'right' },
        exit: { u: 2.75, v: 0.125, text: 'Нет' },
      },
      connection('one', 'join', 'd', 'g'),
      connection('two', 'join', 'e', 'f', 'g'),
      connection('join', 'end', 'h'),
    ],
  };
}

export function draw(layout: DiagramLayout): PlanDiagram {
  return layoutDiagram(layout, (d) => d);
}

export async function openDiagram(page: Page, diagram = draw(fork()), centerU = 2, centerV = 4.75) {
  await runtimePage(page, { manual: true });
  await page.evaluate(
    ({ diagram, centerU, centerV }) => {
      const { host, mount } = window.runtimeLab;
      host.style.height = '576px';
      const engine = mount({ scene: diagram, labelsVisible: false });
      engine.flyTo({ centerU, centerV, zoom: 48 }, 0);
    },
    { diagram, centerU, centerV },
  );
  await startFrames(page);
}
