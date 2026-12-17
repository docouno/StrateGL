import { expect, test } from '@playwright/test';
import {
  createEdgeRouter,
  layoutGraph,
  openPyramidPart,
  type LayoutGraph,
  type PyramidPart,
} from 'strategl/layout';
import { fullDelivery, limits, pyramidPage, ready, version } from './pyramid-fixture.js';

function leaves(regroup = false) {
  const owners = ['A', 'B', 'C'];
  const graph: LayoutGraph = {
    containers: [{ id: 'R', parentId: null }, ...owners.map((id) => ({ id, parentId: 'R' }))],
    nodes: owners.flatMap((containerId) =>
      Array.from({ length: 8 }, (_, i) => ({
        id: containerId + i,
        containerId:
          regroup && containerId !== 'A' ? (containerId === 'B' ? 'C' : 'B') : containerId,
        heightEnvelope: i === 0 ? 4 : 1,
        attributes: { metric: Number(i === 0) },
        ports: [
          {
            id: 'door',
            side: i === 2 ? ('uMax' as const) : ('vMin' as const),
            u: i === 2 ? 1 : 0.5,
            v: 0,
            z: 0,
          },
        ],
      })),
    ),
    landmarks: [],
    edges: [1, 2].map((n) => ({
      id: 'e' + n,
      directed: true,
      source: { entityId: 'A1', portId: 'door' },
      target: { entityId: 'B' + n, portId: 'door' },
    })),
  };
  const options = { gap: 3 };
  const data = fullDelivery(graph, regroup ? { ...version, layout: 'changed' } : version, options);
  const local = layoutGraph(graph, options);
  const router = createEdgeRouter(local);
  const ends = graph.edges.map(({ id }) => {
    const route = router.route(id);
    if (route.status !== 'routed') {
      throw Error('Missing local reference');
    }
    const [prev, end] = route.route.points.slice(-2);
    return { u: (prev!.u + 3 * end!.u) / 4, v: (prev!.v + 3 * end!.v) / 4 };
  });
  const { root, bytes, rootCache } = data;
  const { children } = openPyramidPart(
    Uint8Array.from(bytes).buffer,
    { kind: 'root', ref: root },
    limits,
  );
  const cache = {
    maxRecords: rootCache.maxRecords + 2 * Math.max(...children.map((c) => c.ref.recordCount)),
    maxBytes: rootCache.maxBytes + 2 * Math.max(...children.map((c) => c.ref.byteLength)),
  };
  expect(cache.maxBytes).toBeLessThan(data.cache.maxBytes);
  const ids = Object.fromEntries(children.map(({ summary, ref }) => [summary.id, ref.partId]));
  const centers = Object.fromEntries(
    children.map(({ summary }) => {
      const { u, v, spanU, spanV } = summary.fragment;
      return [summary.id, { centerU: u + spanU / 2, centerV: v + spanV / 2 }];
    }),
  );
  return { data, cache, ends, ids, centers };
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'evicts the destination and returns to each precise port without rediscovering the edge in ' +
      mode,
    async ({ page }) => {
      const input = leaves();
      await pyramidPage(page, {
        initial: input.data,
        cache: input.data.rootCache,
        mode,
        accent: true,
      });
      await ready(page);
      const lab = await page.evaluateHandle(async ({ data, cache, ids, centers, ends }) => {
        const { engine, step, pixel } = window.runtimeLab;
        const source = window.pyramidLab;
        const { calls, edgeReads, locates, prepare } = source;
        const pose = { centerU: 12, centerV: 12, zoom: 15 };
        function far() {
          engine.flyTo({ ...pose, zoom: 0.2 }, 0);
          step();
        }
        far();
        const freeze = Object.freeze;
        const packets: WeakRef<PyramidPart>[] = [];
        Object.freeze = (value: unknown) => {
          const packet = value as PyramidPart;
          if (packet?.ref?.partId === ids.B && packet.objects && packet.children) {
            packets.push(new WeakRef(packet));
          }
          return freeze(value);
        };
        engine.setScene(prepare(data, cache), { lod: { maxInstances: 32000 } });
        async function settle() {
          for (let i = 0; i < 20; i++) {
            const stats = step(200);
            if (stats.pyramid?.state === 'ready' && !stats.pyramid.detail.pending && stats.idle) {
              return stats.pyramid.detail.evictions;
            }
            if (stats.error) {
              throw stats.error;
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
          throw Error('Unsettled map');
        }
        await settle();
        const map = engine.pyramid!;
        async function find(id: string) {
          const reply = await map.loadEntityEdges({ kind: 'edge', edgeId: id });
          if (reply.status !== 'found') {
            throw Error('Lookup failed');
          }
          return reply.edge;
        }
        const [a, b] = [await find('e1'), await find('e2')];
        const before = calls.length;
        map.setEdgeHighlight(a);
        const hidden = step().edgeHighlight;
        source.onEdges = (reply) =>
          Promise.resolve(
            reply.status === 'found'
              ? {
                  ...reply,
                  edge: { ...reply.edge, target: { ...reply.edge.target, portId: 'wrong' } },
                }
              : reply,
          );
        const invalid = await find('e1');
        delete source.onEdges;
        map.setEdgeHighlight(invalid);
        step();
        async function reveal() {
          const start = calls.length;
          const signal = new AbortController().signal;
          const done = map.reveal(a.target, { signal });
          for (let i = 0; i < 20; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            step(200);
            if (engine.interaction.focusedId === a.target.entityId) {
              break;
            }
          }
          const status = await done;
          const reads = calls.slice(start).map((c) => c.ref.partId);
          engine.interaction.setFocus(null);
          return { status, reads };
        }
        const cold = await reveal();
        const warm = await reveal();
        source.onEdges = (reply) =>
          Promise.resolve(
            reply.status === 'found'
              ? {
                  ...reply,
                  edge: { ...reply.edge, target: { ...reply.edge.target, portId: 'wrong' } },
                }
              : reply,
          );
        const invalidWarm = await find('e1');
        delete source.onEdges;
        map.setEdgeHighlight(invalidWarm);
        map.setEdgeHighlight(a);
        Object.freeze = freeze;
        async function visit(name: string) {
          engine.flyTo({ ...centers[name]!, zoom: 256 }, 0);
          return settle();
        }
        await visit('A');
        const count = edgeReads.length;
        const evictions = await visit('C');
        far();
        const missing = engine.interaction.getTarget('B1') === null;
        const intent = engine.highlightedEdgeId;
        return {
          a,
          b,
          map,
          packets,
          cold,
          warm,
          hidden,
          missing,
          evictions,
          intent,
          extra: calls.slice(before).map((c) => c.ref.partId),
          async recover() {
            const latched = [invalid, invalidWarm].map((row) => {
              map.setEdgeHighlight(row);
              return step().edgeHighlight?.status;
            });
            map.setEdgeHighlight(a);
            const start = calls.length;
            await visit('B');
            await visit('A');
            engine.flyTo(pose, 0);
            await settle();
            function sample(row: typeof a) {
              map.setEdgeHighlight(row);
              const { edgeHighlight } = step();
              const pixels = ends.map(({ u, v }) => {
                const p = engine.project(u, v, 0, { x: 0, y: 0 });
                const [r, g, b] = pixel(p.x, p.y);
                return r! > 210 && g! < 50 && b! > 210;
              });
              return { edgeHighlight, pixels };
            }
            return {
              latched,
              first: sample(a),
              last: sample(b),
              blocked: [sample(invalid).edgeHighlight, sample(invalidWarm).edgeHighlight],
              reads: calls.slice(start).map((c) => c.ref.partId),
              edges: edgeReads.length - count,
              locates: locates.length,
            };
          },
        };
      }, input);
      const first = await lab.evaluate(
        ({ cold, warm, hidden, missing, evictions, intent, extra, packets }) => ({
          cold,
          warm,
          hidden,
          missing,
          evictions,
          intent,
          extra,
          packets: packets.length,
        }),
      );
      expect(first).toMatchObject({
        cold: { status: 'focused', reads: [input.ids.B] },
        warm: { status: 'focused', reads: [] },
        hidden: { edgeId: 'e1', status: 'hidden' },
        missing: true,
        intent: 'e1',
        packets: 1,
      });
      expect(first.evictions).toBeGreaterThan(0);
      const session = await page.context().newCDPSession(page);
      await session.send('HeapProfiler.collectGarbage');
      await session.detach();
      expect(await lab.evaluate(({ packets }) => packets.filter((p) => p.deref()).length)).toBe(0);
      const result = await lab.evaluate((probe) => probe.recover());
      expect(result.reads.filter((id) => id === input.ids.B)).toHaveLength(1);
      expect(result).toMatchObject({
        latched: ['blocked', 'blocked'],
        edges: 0,
        locates: 0,
        first: { edgeHighlight: { status: 'shown', edgeId: 'e1' }, pixels: [true, false] },
        last: { edgeHighlight: { status: 'shown', edgeId: 'e2' }, pixels: [false, true] },
        blocked: [{ status: 'blocked' }, { status: 'blocked' }],
      });
      await lab.dispose();
    },
  );
}

test('releases both projections of an evicted terminal before switching materials', async ({
  page,
}) => {
  const { data, cache, centers } = leaves();
  await pyramidPage(page, { initial: data, cache: data.rootCache, mode: 'plan' });
  await ready(page);
  const result = await page.evaluate(
    async ({ data, cache, centers }) => {
      const { engine, gl, pack, step, ticks } = window.runtimeLab;
      const source = window.pyramidLab;
      const lod = { maxInstances: 32000 };
      async function settle() {
        for (let i = 0; i < 30; i++) {
          const stats = step(200);
          if (stats.pyramid?.state === 'ready' && !stats.pyramid.detail.pending && stats.idle) {
            return;
          }
          await ticks(1);
        }
        throw Error('Map did not settle');
      }
      engine.flyTo({ centerU: 12, centerV: 12, zoom: 0.2 }, 0);
      step();
      engine.setScene(source.prepare(data, cache), { lod });
      await settle();
      const map = engine.pyramid!;
      const edge = await map.loadEntityEdges({ kind: 'edge', edgeId: 'e1' });
      if (edge.status !== 'found') {
        throw Error('Missing edge');
      }
      map.setEdgeHighlight(edge.edge);
      for (const id of ['B', 'A']) {
        engine.flyTo({ ...centers[id]!, zoom: 256 }, 0);
        await settle();
        engine.setViewMode('isometric');
        await settle();
      }
      const remove = gl.deleteBuffer.bind(gl);
      let replaced = false;
      gl.deleteBuffer = (buffer) => {
        remove(buffer);
        const state = engine.getStats().pyramid;
        if (state?.state === 'ready' && state.detail.evictions) {
          gl.deleteBuffer = remove;
          engine.setScene(null);
          engine.setWorldPack(pack());
          replaced = true;
        }
      };
      engine.flyTo({ ...centers.C!, zoom: 256 }, 0);
      for (let i = 0; i < 30 && !replaced; i++) {
        step(200);
        await ticks(1);
      }
      return { replaced, state: engine.getStats().state, edge: engine.highlightedEdgeId };
    },
    { data, cache, centers },
  );
  expect(result).toEqual({ replaced: true, state: 'ready', edge: null });
});

test('resolves a regrouped terminal only through a fresh edge from the new map', async ({
  page,
}) => {
  const before = leaves(),
    after = leaves(true);
  const old = before.data.edges[0]!.target;
  const target = after.data.edges[0]!.target;
  expect(old.terminal).not.toBe(target.terminal);
  expect(after.data.locations.find((l) => l.id === 'C1')!.terminal).toBe(old.terminal);
  await pyramidPage(page, { initial: before.data, accent: true });
  await ready(page);
  const result = await page.evaluate(async ({ data, ends }) => {
    const { engine, step, pixel, ticks } = window.runtimeLab;
    const lab = window.pyramidLab;
    const request = { kind: 'edge', edgeId: 'e1' } as const;
    const previous = engine.pyramid!;
    const original = await previous.loadEntityEdges(request);
    if (original.status !== 'found') {
      throw Error('Missing original row');
    }
    previous.setEdgeHighlight(original.edge);
    step();
    engine.setScene(lab.prepare(data), { lod: { maxInstances: 32000 } });
    for (let i = 0; i < 20; i++) {
      await ticks(1);
      const frame = step();
      if (frame.pyramid?.state === 'ready' && !frame.pyramid.detail.pending && frame.idle) {
        break;
      }
    }
    const current = engine.pyramid!;
    let rejected = false;
    try {
      current.setEdgeHighlight(original.edge);
    } catch {
      rejected = true;
    }
    const reply = await current.loadEntityEdges(request);
    if (reply.status !== 'found') {
      throw Error('Missing current row');
    }
    current.setEdgeHighlight(reply.edge);
    previous.setEdgeHighlight(null);
    const frame = step();
    const p = engine.project(ends[0]!.u, ends[0]!.v, 0, { x: 0, y: 0 });
    const color = pixel(p.x, p.y);
    const done = current.reveal(reply.edge.target);
    await ticks(1);
    step();
    return {
      rejected,
      old: original.edge.target,
      current: reply.edge.target,
      id: engine.highlightedEdgeId,
      shown: frame.edgeHighlight,
      color,
      focused: await done,
      target: engine.interaction.focusedId,
      reads: lab.edgeReads.length,
      locates: lab.locates.length,
    };
  }, after);
  expect(result).toMatchObject({
    rejected: true,
    old,
    current: target,
    id: 'e1',
    shown: { status: 'shown', edgeId: 'e1' },
    color: [255, 0, 255, 255],
    focused: 'focused',
    target: 'B1',
    reads: 2,
    locates: 0,
  });
});
