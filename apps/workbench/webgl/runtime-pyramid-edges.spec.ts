import { expect, test } from '@playwright/test';
import type { AbortSignalLike, PyramidEdgeRequest, PyramidNavigation } from 'strategl';
import type { PyramidSource } from 'strategl/layout';
import { cleared, fullDelivery, readState, ready, version } from './pyramid-fixture.js';
import { openTrace, traceGraph, traceRows } from './trace-fixture.js';

test('scopes commands and addresses to one installation, even across a return to the same map', async ({
  page,
}) => {
  await openTrace(page);
  const old = await page.evaluateHandle(traceRows);
  const payloads = [
    ...Object.keys(version).map((key) =>
      fullDelivery(traceGraph(), { ...version, [key]: 'other' }),
    ),
    fullDelivery(traceGraph()),
  ];
  for (const payload of [...payloads, payloads.at(-1)!]) {
    const current = await page.evaluateHandle(traceRows);
    await page.evaluate((data) => {
      const { engine } = window.runtimeLab;
      engine.setScene(window.pyramidLab.prepare(data), { lod: { maxInstances: 32000 } });
      for (const id of ['e13', null]) {
        try {
          engine.setEdgeHighlight(id);
        } catch {
          continue;
        }
        throw Error('Accepted local highlight on loading pyramid');
      }
    }, payload);
    await ready(page);
    const proof = await current.evaluate(async ({ map, first, token }, old) => {
      const { engine, step } = window.runtimeLab;
      const { edgeReads, locates } = window.pyramidLab;
      const active = engine.pyramid!;
      const command = { kind: 'edge', edgeId: 'e14' } as const;
      const result = await active.loadEntityEdges(command);
      if (result.status !== 'found') {
        throw Error('Missing current row');
      }
      active.setEdgeHighlight(result.edge);
      const count = edgeReads.length;
      const keys = await Promise.all(
        [old.token, token, { ...token }].map((continuation) =>
          active.loadEntityEdges({ kind: 'continue', continuation }),
        ),
      );
      const invalid = await Promise.all(
        [
          active.reveal(first.source),
          active.reveal({ ...result.edge.target }),
          active.reveal(old.first.target),
          active.reveal('n13', { location: first.target } as object),
          active.reveal(
            'n13',
            Object.create({ location: first.target, signal: undefined }) as object,
          ),
          active.loadEntityEdges({
            kind: 'continue',
            continuation: 1,
          } as unknown as PyramidEdgeRequest),
        ].map((p) =>
          p.then(
            () => false,
            (e) => e instanceof TypeError,
          ),
        ),
      );
      function throws(f: () => void) {
        try {
          f();
          return false;
        } catch {
          return true;
        }
      }
      const rejected = [
        throws(() => active.setEdgeHighlight(first)),
        throws(() => active.setEdgeHighlight({ ...result.edge })),
        throws(() => engine.setEdgeHighlight('e13')),
        throws(() => engine.setEdgeHighlight(null)),
      ];
      map.setEdgeHighlight(first);
      map.setEdgeHighlight(null);
      old.map.setEdgeHighlight(old.first);
      const stale = await map.loadEntityEdges(null as unknown as PyramidEdgeRequest);
      const reveal = await map.reveal(first.target, { location: first.target } as object);
      return {
        id: engine.highlightedEdgeId,
        edge: step().edgeHighlight?.edgeId,
        keys: keys.map((r) => r.status),
        invalid,
        rejected,
        stale: stale.status,
        reveal,
        reads: edgeReads.length - count,
        locates: locates.length,
      };
    }, old);
    expect(proof).toEqual({
      id: 'e14',
      edge: 'e14',
      keys: Array(3).fill('cancelled'),
      invalid: Array(6).fill(true),
      rejected: Array(4).fill(true),
      stale: 'cancelled',
      reveal: 'cancelled',
      reads: 0,
      locates: 0,
    });
    await current.dispose();
  }
  await old.dispose();
});

test('rejects invalid scene options before replacement and incomplete suppliers after revocation', async ({
  page,
}) => {
  for (const bad of [undefined, 42]) {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const proof = await rows.evaluate(async ({ map, first, token }, bad) => {
      const { engine, step } = window.runtimeLab;
      const lab = window.pyramidLab;
      const { scene } = lab;
      const options = { lod: { maxInstances: 32000 } };
      const command = { kind: 'edge', edgeId: 'e14' } as const;
      map.setEdgeHighlight(first);
      step();
      let resume!: () => void;
      lab.onEdges = (reply) =>
        new Promise((resolve) => {
          resume = () => resolve(reply);
        });
      const pending = map.loadEntityEdges(command);
      let threw = false;
      try {
        engine.setScene(scene, { ...options, routing: true } as typeof options);
      } catch {
        threw = true;
      }
      const preserved = engine.pyramid === map && engine.highlightedEdgeId === first.id;
      const signal = lab.edgeReads.at(-1)!.signal;
      resume();
      const resolved = await pending;
      delete lab.onEdges;
      const next = await map.loadEntityEdges({ kind: 'continue', continuation: token });
      lab.onEdges = () => new Promise(() => {});
      const previous = map.loadEntityEdges(command);
      const inflight = lab.edgeReads.at(-1)!.signal;
      const reads = lab.calls.length;
      const source = { ...scene.source };
      if (bad === undefined) {
        Reflect.deleteProperty(source, 'loadEntityEdges');
      } else {
        Reflect.set(source, 'loadEntityEdges', bad);
      }
      engine.setScene({ ...scene, source }, options);
      map.setEdgeHighlight(first);
      return {
        threw,
        preserved,
        success: resolved.status,
        cancelled: signal.aborted,
        next: next.status,
        reads: lab.calls.length - reads,
        aborted: inflight.aborted,
        old: (await previous).status,
        after: (await map.loadEntityEdges({ kind: 'continue', continuation: token })).status,
        handle: engine.pyramid,
        id: engine.highlightedEdgeId,
        frame: engine.getStats().edgeHighlight,
      };
    }, bad);
    expect(proof).toEqual({
      threw: true,
      preserved: true,
      success: 'found',
      cancelled: false,
      next: 'page',
      reads: 0,
      aborted: true,
      old: 'cancelled',
      after: 'cancelled',
      handle: null,
      id: null,
      frame: null,
    });
    expect(await page.evaluate(readState)).toMatchObject({ ...cleared, status: 'error' });
    const initial = await page.evaluate(() => {
      const { scene, calls } = window.pyramidLab;
      const { mount, engine } = window.runtimeLab;
      const count = calls.length;
      engine.dispose();
      const source = { ...scene.source };
      Reflect.deleteProperty(source, 'loadEntityEdges');
      const mounted = mount({ scene: { ...scene, source }, lod: { maxInstances: 32000 } });
      return {
        state: mounted.getStats().pyramid?.state,
        reads: calls.length - count,
        handle: mounted.pyramid,
      };
    });
    expect(initial).toEqual({ state: 'error', reads: 0, handle: null });
    await rows.dispose();
    await page.unrouteAll();
  }
});

test('separates edge diagnostics, delayed outcomes and retries from the displayed map', async ({
  page,
}) => {
  await openTrace(page);
  const rows = await page.evaluateHandle(traceRows);
  const result = await rows.evaluate(async ({ map, first, token }) => {
    const { step } = window.runtimeLab;
    const lab = window.pyramidLab;
    map.setEdgeHighlight(first);
    const before = step();
    const count = lab.states.length;
    const outcomes = [];
    for (const request of [
      { kind: 'edge', edgeId: 'e14' },
      { kind: 'adjacent', entityId: 'n1' },
    ] as const) {
      for (const fail of [false, true]) {
        let late!: () => void;
        lab.onEdges = (reply) =>
          new Promise((resolve, reject) => {
            late = () => (fail ? reject(Error('Late')) : resolve(reply));
          });
        const controller = new AbortController();
        const old = map.loadEntityEdges(request, { signal: controller.signal });
        const signal = lab.edgeReads.at(-1)!.signal;
        const clone = await map.loadEntityEdges({ kind: 'continue', continuation: { ...token } });
        const untouched = !signal.aborted;
        controller.abort();
        delete lab.onEdges;
        const retry = await map.loadEntityEdges(request);
        late();
        outcomes.push([
          clone.status,
          untouched,
          (await old).status,
          signal.aborted,
          retry.status,
          lab.edgeReads.at(-1)!.signal.aborted,
        ]);
      }
    }
    const error = Object.assign(new Error('Host unavailable'), { data: lab.scene });
    lab.onEdges = () => Promise.reject(error);
    const failed = await map.loadEntityEdges({ kind: 'edge', edgeId: 'e13' });
    if (failed.status !== 'error') {
      throw Error('Missing diagnostic');
    }
    const after = step(10000);
    return {
      outcomes,
      sanitized: [
        failed.error instanceof Error,
        failed.error !== error,
        failed.error.message,
        failed.error.stack,
        'data' in failed.error,
      ],
      updates: lab.states.length - count,
      before: before.pyramid,
      after: after.pyramid,
      frames: after.frameId - before.frameId,
      edge: after.edgeHighlight,
    };
  });
  const expected = ['cancelled', true, 'cancelled', true, 'found', false];
  const next = ['cancelled', true, 'cancelled', true, 'page', false];
  expect(result).toMatchObject({
    outcomes: [expected, expected, next, next],
    sanitized: [true, true, 'Host unavailable', 'Error: Host unavailable', false],
    updates: 0,
    frames: 0,
    edge: { edgeId: 'e13', status: 'shown' },
  });
  expect(result.after).toEqual(result.before);
  await rows.dispose();
});

test('held commands, stalled work and hostile listener lists do not retain revoked sources', async ({
  page,
}) => {
  await openTrace(page);
  const proof = await page.evaluateHandle(async () => {
    const { engine, step, ticks } = window.runtimeLab;
    const { scene } = window.pyramidLab;
    const refs: WeakRef<object>[] = [];
    const held: unknown[] = [];
    const stalled = new Promise<never>(() => {});
    for (let i = 0; i < 8; i++) {
      const source: PyramidSource = {
        ...scene.source,
        loadEntityEdges(query, signal) {
          if (query.kind === 'adjacent') {
            return scene.source.loadEntityEdges(query, signal);
          }
          refs.push(new WeakRef(signal));
          return stalled;
        },
      };
      refs.push(new WeakRef(source));
      engine.setScene({ ...scene, source }, { lod: { maxInstances: 32000 } });
      await ticks(1);
      step();
      const { loadEntityEdges, setEdgeHighlight, reveal, retry }: PyramidNavigation =
        engine.pyramid!;
      const result = await loadEntityEdges({ kind: 'adjacent', entityId: 'n1' });
      if (result.status !== 'page') {
        throw Error('Missing page');
      }
      const first = result.edges[0]!;
      setEdgeHighlight(first);
      // Keep the rejection without reading its lazy stack. Inspecting the
      // stack here could itself release the installation in Chromium.
      try {
        setEdgeHighlight({ ...first });
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error;
        }
        held.push(error);
      }
      refs.push(new WeakRef(first), new WeakRef(first.target));
      const signal: AbortSignalLike = {
        aborted: false,
        addEventListener(_, listener) {
          held.push(listener);
        },
        removeEventListener() {},
      };
      refs.push(new WeakRef(signal));
      held.push(loadEntityEdges, setEdgeHighlight, reveal, retry, result.continuation);
      const pending = loadEntityEdges({ kind: 'edge', edgeId: 'e13' }, { signal });
      engine.setScene(null);
      if ((await pending).status !== 'cancelled') {
        throw Error('Pending work survived revocation');
      }
    }
    engine.dispose();
    return { refs, held, stalled };
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.detach();
  expect(
    await proof.evaluate(({ refs, held }) => [
      refs.length,
      held.length,
      refs.filter((r) => r.deref()).length,
    ]),
  ).toEqual([40, 56, 0]);
  await proof.dispose();
});
