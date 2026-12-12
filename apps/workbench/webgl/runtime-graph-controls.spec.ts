import { expect, test } from '@playwright/test';
import type { GraphState } from 'strategl';
import { runtimePage } from './runtime-fixture.js';

test('preserves inherited and non-enumerable graph controls through mount and sync', async ({
  page,
}) => {
  await runtimePage(page);
  const handle = await page.evaluateHandle(() => {
    const proposals: string[] = [];
    class Controls {
      get selection() {
        return [];
      }
      onSelectionChange() {
        proposals.push('selection');
      }
      onHoverChange() {
        proposals.push('hover');
      }
    }
    const controls = new Controls();
    Object.defineProperty(controls, 'hover', { value: null });
    let state: GraphState;
    const { interaction } = window.runtimeLab.mount({
      graph: {
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'top', containerId: 'root' }],
          landmarks: [],
          edges: [],
        },
        version: { source: 'db', view: 'all', data: 'v1', access: 'a', layout: 'grid' },
      },
      lod: { maxInstances: 4096 },
      interaction: controls,
      onGraphState(event) {
        state = event;
      },
    });
    return {
      interaction,
      proposals,
      get state() {
        return state;
      },
    };
  });
  await expect.poll(() => handle.evaluate(({ state }) => state?.stage)).toBe('ready');
  const result = await handle.evaluate(({ interaction, proposals, state }) => {
    interaction.select('top');
    interaction.setHover('top');
    const before = [interaction.selection, interaction.hoveredId];
    class Confirmation {
      get installation() {
        return state.installation;
      }
      get selection() {
        return ['top'];
      }
      get hover() {
        return 'top';
      }
    }
    interaction.sync(new Confirmation());
    return { before, after: [interaction.selection, interaction.hoveredId], proposals };
  });
  expect(result).toEqual({
    before: [[], null],
    after: [['top'], 'top'],
    proposals: ['selection', 'hover'],
  });
});
