import { errorMessage } from '../guards.js';
import { produceGraph } from '../progressive/delivery.js';
import { toWire } from '../progressive/wire.js';
import { decodeInput } from './input.js';
import { PROTOCOL, transferList, type Job } from './protocol.js';

let installed = false;

/** Call once in the entry module of a dedicated layout worker. */
export function installLayoutWorker(): void {
  if (installed || 'document' in globalThis || !('postMessage' in globalThis)) {
    throw new Error('Expected a new dedicated layout worker');
  }
  installed = true;
  const scope = globalThis as unknown as Pick<Worker, 'postMessage' | 'addEventListener'>;
  scope.addEventListener(
    'message',
    (event: MessageEvent<Job>) => {
      const { format, attempt, version, input, layout, worldPack } = event.data;
      const context = { format, attempt, version };
      try {
        if (format !== PROTOCOL) {
          throw new Error('Unknown layout worker protocol');
        }
        for (const result of produceGraph(decodeInput(input, worldPack), layout, worldPack)) {
          if (result) {
            const delivery = toWire(result);
            scope.postMessage({ ...context, delivery }, transferList(delivery));
          }
        }
      } catch (error) {
        scope.postMessage({
          ...context,
          error: errorMessage(error, 'Layout failed'),
        });
      }
    },
    { once: true },
  );
  scope.postMessage({ format: PROTOCOL, type: 'ready' });
}
