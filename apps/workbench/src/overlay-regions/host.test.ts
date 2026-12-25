import { afterEach, expect, it, vi } from 'vitest';
import { createHostClient, resolveContainerCounts } from './host.js';

const version = {
  source: 'workbench-overlay',
  view: 'prisms',
  data: '2',
  access: 'all',
  layout: '1',
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('distinguishes partial counts from complete totals in mixed vs complete modes', () => {
  const raw = {
    orders: { total: 3, capped: 3, completeness: 'complete' as const },
    warehouse: { total: 31, capped: 20, completeness: 'partial' as const },
    archive: { total: 0, capped: 0, completeness: 'complete' as const },
  };
  const mixed = resolveContainerCounts(raw, 'mixed');
  expect(mixed.get('orders')).toEqual({
    containerId: 'orders',
    count: 3,
    completeness: 'complete',
  });
  expect(mixed.get('warehouse')).toEqual({
    containerId: 'warehouse',
    count: 20,
    completeness: 'partial',
  });
  const complete = resolveContainerCounts(raw, 'complete');
  expect(complete.get('warehouse')).toEqual({
    containerId: 'warehouse',
    count: 31,
    completeness: 'complete',
  });
});

it('rejects abort-ignoring late responses and mismatched version payloads', async () => {
  const client = createHostClient(
    '/assets/overlay-regions',
    'v2',
    'all',
    'default',
    version,
    65536,
  );

  // Abort-ignoring fetch resolves after controller.abort().
  let release!: (response: Response) => void;
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
  );
  const abort = new AbortController();
  const pending = client.loadMeta(abort.signal);
  abort.abort();
  release(
    new Response(
      JSON.stringify({
        version,
        edition: 'v2',
        access: 'all',
        groups: [],
        containerOrder: [],
        containerLabels: {},
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

  // Mismatched version payload is rejected even when signal is not aborted.
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        version: { ...version, access: 'restricted' },
        edition: 'v2',
        access: 'restricted',
        groups: [],
        containerOrder: [],
        containerLabels: {},
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  await expect(client.loadMeta(new AbortController().signal)).rejects.toThrow(
    'Mismatched host overlay version',
  );

  // Non-object version payload fails with version mismatch rather than raw TypeError.
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  await expect(client.loadMeta(new AbortController().signal)).rejects.toThrow(
    'Mismatched host overlay version',
  );

  // Mismatched groupId or edition/access fields are rejected fail-closed.
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        version,
        groupId: 'tag-review',
        ids: [],
        regionCounts: {},
        membership: {},
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  await expect(client.loadGroup('tag-urgent', new AbortController().signal)).rejects.toThrow(
    'Malformed host overlay group',
  );

  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        version,
        edition: 'v1',
        access: 'all',
        groups: [],
        containerOrder: [],
        containerLabels: {},
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  await expect(client.loadMeta(new AbortController().signal)).rejects.toThrow(
    'Malformed host overlay metadata',
  );
});
