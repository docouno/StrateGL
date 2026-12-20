import { expect, it } from 'vitest';
import metadata from '../package.json' with { type: 'json' };

it('loads each entry point in Node', async () => {
  expect((await import('../src/index.js')).version).toBe(metadata.version);
  expect((await import('../src/start.js')).mountAsync).toBeTypeOf('function');
  expect((await import('../src/layout.js')).packScene).toBeTypeOf('function');
  expect(typeof globalThis.Worker).toBe('undefined');
  const worker = await import('../src/worker.js');
  expect(worker.createWorkerTransport).toBeTypeOf('function');
  expect(worker.installLayoutWorker).toBeTypeOf('function');
});
