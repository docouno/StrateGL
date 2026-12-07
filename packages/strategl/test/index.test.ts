import { expect, it } from 'vitest';
import metadata from '../package.json' with { type: 'json' };

it('loads each entry point in Node', async () => {
  expect((await import('../src/index.js')).version).toBe(metadata.version);
  expect(Object.keys(await import('../src/layout.js'))).toEqual([]);
  expect(Object.keys(await import('../src/worker.js'))).toEqual([]);
});
