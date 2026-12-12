import { expect, test } from '@playwright/test';
import type { GraphSource, GraphState } from 'strategl';
import { runtimePage } from './runtime-fixture.js';

// Keep the shipped handshake and job transfer. The second fixture holds the
// real overview until signalled so the two deadlines start far apart.
const beforeOverview = `
  self.addEventListener('message', (event) => {
    event.stopImmediatePropagation();
    self.close();
  }, { once: true });
`;
const beforeComplete = `
  const gate = new BroadcastChannel('overview');
  const send = self.postMessage.bind(self);
  self.postMessage = (message, transfer) => {
    if (!message.delivery) {
      send(message, transfer);
    } else if (message.delivery.phase === 'overview') {
      gate.onmessage = () => {
        send(message, transfer);
        self.close();
      };
      gate.postMessage('held');
    }
  };
`;

for (const missing of ['overview', 'complete']) {
  test(`recovers from a silent worker close before ${missing} only on a host retry`, async ({
    page,
  }) => {
    await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
    await runtimePage(page, { manual: true });
    await page.clock.pauseAt(new Date('2030-01-01T01:00:00Z'));
    const script = missing === 'overview' ? beforeOverview : beforeComplete;
    await page.route('https://runtime.test/close.mjs', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `import { installLayoutWorker } from '/worker.mjs';
          ${script}
          installLayoutWorker();`,
      }),
    );
    const closed = page.waitForEvent('worker').then((worker) => worker.waitForEvent('close'));
    const handle = await page.evaluateHandle(() => {
      const gate = new BroadcastChannel('overview');
      const held = new Promise<void>((resolve) => {
        gate.onmessage = () => resolve();
      });
      const source: GraphSource = {
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'peak', containerId: 'root' }],
          landmarks: [],
          edges: [],
        },
        version: { source: 'db', view: 'root', data: '1', access: 'all', layout: 'grid' },
      };
      const states: GraphState[] = [];
      const options = { lod: { maxInstances: 4096 } };
      let stops = 0;
      let replay: () => void;
      const engine = window.runtimeLab.mount({
        ...options,
        graph: {
          ...source,
          workerFactory() {
            const worker = new Worker('/close.mjs', { type: 'module' });
            worker.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
              replay = () => worker.dispatchEvent(new MessageEvent('message', { data }));
            });
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => {
              stops++;
              terminate();
            };
            return worker;
          },
        },
        onGraphState: (state) => states.push(state),
      });
      return {
        gate,
        held,
        retry() {
          engine.setGraph(structuredClone(source), options);
          queueMicrotask(() => replay());
        },
        read() {
          window.runtimeLab.step(16);
          return {
            stops,
            states: states.map((state) => state.stage),
            last: states.at(-1),
            fresh: states.at(-1)?.installation !== states[0]?.installation,
            target: engine.interaction.getTarget('peak'),
            visibility: getComputedStyle(window.runtimeLab.canvas).visibility,
          };
        },
      };
    });

    const read = () => handle.evaluate((state) => state.read());
    const afterOverview = missing === 'complete';
    if (afterOverview) {
      await handle.evaluate(({ held }) => held);
      await page.clock.fastForward(29_999);
      expect((await read()).states).toEqual(['loading']);
      await handle.evaluate(({ gate }) => gate.postMessage('send'));
    }
    expect((await closed).url()).toBe('https://runtime.test/close.mjs');
    const stages = afterOverview ? ['loading', 'overview'] : ['loading'];
    await expect.poll(async () => (await read()).states).toEqual(stages);
    await page.clock.fastForward(29_999);
    const retained = {
      target: afterOverview ? { id: 'peak', address: null } : null,
      visibility: afterOverview ? 'visible' : 'hidden',
    };
    expect(await read()).toMatchObject({ ...retained, stops: 0, states: stages });
    await page.clock.fastForward(1);
    const failure = {
      ...retained,
      stops: 1,
      states: [...stages, 'failed'],
      last: { execution: 'worker', reason: 'Layout worker timed out before ' + missing },
    };
    expect(await read()).toMatchObject(failure);
    await page.clock.fastForward(60_000);
    expect(await read()).toMatchObject(failure);

    await handle.evaluate((state) => state.retry());
    await expect.poll(async () => (await read()).last?.stage).toBe('ready');
    await page.clock.fastForward(60_000);
    const ready = await read();
    expect(ready).toMatchObject({
      fresh: true,
      last: { stage: 'ready', execution: 'worker' },
      stops: 1,
      visibility: 'visible',
      target: { id: 'peak', address: { kind: 'nodes' } },
    });
    expect(ready.states.filter((stage) => stage === 'failed')).toHaveLength(1);
  });
}
