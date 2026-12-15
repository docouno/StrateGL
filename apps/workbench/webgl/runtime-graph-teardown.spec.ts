import { expect, test } from '@playwright/test';
import type { GraphSource } from 'strategl';
import { runtimePage, startFrames } from './runtime-fixture.js';

for (const [action, stages, thrown] of [
  ['revoke', ['revoked'], undefined],
  ['abort', ['failedA'], undefined],
  ['replace with a scene', [], undefined],
  ['throw on revoke', ['revoked'], 'backend observer'],
  ['throw on replacement', ['failedB'], 'graph observer'],
] as const) {
  test('handles a GPU error during graph teardown (' + action + ')', async ({ page }) => {
    await runtimePage(page, { manual: true });
    const handle = await page.evaluateHandle((action) => {
      const lab = window.runtimeLab;
      const abort = new AbortController();
      const source: GraphSource = {
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'peak', containerId: 'root' }],
          landmarks: [],
          edges: [],
        },
        version: { source: 'A', view: 'root', data: '1', access: 'all', layout: 'grid' },
      };
      const options = { lod: { maxInstances: 4096 } };
      const events: string[] = [];
      const previous: string[] = [];
      const worker = new Worker('/layout-worker.mjs', { type: 'module' });
      let release: (() => void) | undefined;
      function hold(event: MessageEvent<{ delivery?: { phase: string } }>) {
        if (event.data.delivery?.phase === 'complete') {
          event.stopImmediatePropagation();
          worker.removeEventListener('message', hold, true);
          release = () => worker.dispatchEvent(new MessageEvent('message', { data: event.data }));
        }
      }
      worker.addEventListener('message', hold, true);
      const terminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        events.push('stop');
        terminate();
        if (action === 'throw on revoke') {
          lab.engine.revokeGraph();
        }
      };
      const engine = lab.mount({
        ...options,
        graph: { ...source, signal: abort.signal, workerFactory: () => worker },
        interaction: {
          onSelectionChange(event) {
            previous.push(...event.previous);
          },
          onFocusChange(event) {
            if (event.previous) {
              previous.push(event.previous.id);
            }
          },
        },
        onGraphState(event) {
          events.push(event.stage === 'revoked' ? event.stage : event.stage + event.version.source);
          if (event.stage === 'failed' && action === 'throw on replacement') {
            engine.dispose();
            throw new Error('graph observer');
          }
        },
        onStateChange(state) {
          if (state === 'failed') {
            events.push('backend');
            if (action === 'throw on revoke') {
              throw new Error('backend observer');
            }
          }
        },
      });
      return {
        get held() {
          return !!release;
        },
        prepare() {
          engine.interaction.select('peak');
          engine.interaction.setFocus('peak');
          lab.step();
          lab.resetTrace();
          if (action === 'revoke' || action === 'abort') {
            release!();
          }
          return engine.interaction.focusedId;
        },
        run() {
          const { gl } = lab;
          const updates: string[][] = [];
          engine.interaction.subscribe(() => updates.push([...engine.interaction.selection]));
          const getError = gl.getError.bind(gl);
          let accessible = false;
          gl.getError = () => {
            gl.getError = getError;
            accessible = !!engine.interaction.getTarget('peak');
            return gl.OUT_OF_MEMORY;
          };
          let message;
          try {
            if (action === 'abort') {
              abort.abort();
            } else if (action === 'replace with a scene') {
              engine.setScene(lab.layout.packScene(lab.scene()));
            } else if (action === 'throw on replacement') {
              engine.setGraph({ ...source, version: { ...source.version, source: 'B' } }, options);
            } else {
              engine.revokeGraph();
            }
          } catch (error) {
            message = (error as Error).message;
          }
          const target = engine.interaction.getTarget('peak');
          engine.dispose();
          let reads = 0;
          const late = new MessageEvent('message');
          Object.defineProperty(late, 'data', { get: () => ++reads });
          worker.dispatchEvent(late);
          return { events, previous, reads, message, target, accessible, updates };
        },
      };
    }, action);
    await startFrames(page);
    await expect.poll(() => handle.evaluate(({ held }) => held)).toBe(true);
    expect(await handle.evaluate((state) => state.prepare())).toBe('peak');
    if (action === 'revoke' || action === 'abort') {
      // The final binding has finished uploading, but no frame can publish it.
      await expect.poll(() => page.evaluate(() => window.runtimeLab.trace.requests)).toBe(1);
    }
    const outcome = await handle.evaluate((state) => state.run());
    expect(outcome.events).toEqual(['loadingA', 'overviewA', 'stop', ...stages, 'backend']);
    expect(outcome.message).toBe(thrown);
    if (action !== 'abort') {
      expect(outcome.accessible).toBe(false);
    }
    expect(outcome.previous).toEqual([]);
    expect(outcome.updates).toEqual([[]]);
    expect(outcome.target).toBeNull();
    expect(outcome.reads).toBe(0);
  });
}
