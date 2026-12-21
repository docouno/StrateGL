import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { createEdgeRouter, layoutGraph, openPyramidPart } from 'strategl/layout';
import { stride } from './labels-geometry.js';
import { destination, namedMap } from './packet-names.js';
import { cleared, limits, pyramidPage, readState, ready } from './pyramid-fixture.js';
import { openTrace, traceGraph, traceRows } from './trace-fixture.js';

// Draw a single district at the same pose without any ancestor titles in
// the cache. Compare the actual pointers, glyph positions and atlas UVs.
async function reference(page: Page, mode: ViewMode, index: number) {
  const graph = traceGraph();
  const node = layoutGraph(graph).scene.placements[14]!;
  const initial = namedMap(index === 5 ? destination : { B: '北'.repeat(index + 1) });
  const part = await openTrace(page, { initial, mode }, true);
  return page.evaluate(
    async ({ u, v, part, index, mode }) => {
      const { engine, resetTrace, step, ticks, trace } = window.runtimeLab;
      const draw = (zoom: number) => {
        resetTrace();
        engine.flyTo(
          { centerU: u - 0.5, centerV: v + 0.5, zoom: zoom * (mode === 'plan' ? 1 : 2) },
          0,
        );
        step();
        return trace.labelDraws.flatMap((d) => d.rows);
      };
      const title = draw(25 + index * 2);
      if (index !== 5) {
        return { title };
      }
      window.pyramidLab.release(part);
      for (let i = 0; i < 10 && !engine.interaction.getTarget('n14'); i++) {
        await ticks(1);
        step();
      }
      engine.interaction.setFocus('n14');
      return { title, terminal: draw(80) };
    },
    { u: node.u, v: node.v, part, index, mode },
  );
}

// Coincident primary rectangles have distinct owners. A change in the zoom
// factor alone cannot prove that the correct level took over the route.
function journey() {
  const graph = traceGraph();
  const levels = ['B1', 'B2', 'B3', 'B4', 'B5', 'B'];
  const branch = levels.map((id, i) => ({ id, parentId: levels[i - 1] ?? 'R' }));
  const input = {
    ...graph,
    containers: [...graph.containers.filter((c) => c.id !== 'B'), ...branch],
  };
  const names = Object.fromEntries(levels.map((id, i) => [id, '北'.repeat(i + 1)]));
  const initial = namedMap({ ...names, ...destination }, 'six', input);
  const bytes = (id: number) =>
    Uint8Array.from(initial.parts.find((p) => p.ref.partId === id)!.bytes).buffer;
  const root = openPyramidPart(
    bytes(initial.root.partId),
    { kind: 'root', ref: initial.root },
    limits,
  );
  const child = (part: typeof root, id: string) => {
    const entry = part.children.find((c) => c.summary.id === id)!;
    return openPyramidPart(bytes(entry.ref.partId), { kind: 'child', entry }, limits);
  };
  let parent = root;
  const path = levels.map((id) => {
    const from = parent.ref.partId;
    parent = child(parent, id);
    expect(parent.summary.kind).toBe('primary');
    return { id, partId: parent.ref.partId, from };
  });
  const a2 = child(child(root, 'A'), 'A2').ref;
  const cache = {
    maxBytes: initial.cache.maxBytes - a2.byteLength,
    maxRecords: initial.cache.maxRecords - a2.recordCount,
  };
  const layout = layoutGraph(input);
  const route = createEdgeRouter(layout).route('e14');
  if (route.status !== 'routed') {
    throw new Error('Missing reference route');
  }
  const end = route.route.points.at(-1)!;
  const prev = route.route.points.at(-2)!;
  const port = { u: (3 * end.u + prev.u) / 4, v: (3 * end.v + prev.v) / 4 };
  const node = layout.scene.placements[14]!;
  return { initial, cache, path, port, centerU: node.u - 0.5, centerV: node.v + 0.5 };
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'follows a named destination through six delayed levels, eviction and return in ' + mode,
    async ({ page }, info) => {
      const { initial, cache, path, ...pose } = journey();
      await pyramidPage(page, {
        initial,
        cache,
        mode,
        motion: true,
        accent: true,
        hold: path.map((p) => p.partId),
      });
      await ready(page);
      const rows = await page.evaluateHandle(traceRows);
      await page.getByRole('application').focus();
      const evidence = await rows.evaluate(
        async ({ map, last }, { path, mode, centerU, centerV, port }) => {
          const { engine, step, ticks, pixel, resetTrace, trace, canvas } = window.runtimeLab;
          const { calls, release, edgeReads, locates } = window.pyramidLab;
          const input = engine.interaction;
          function owner(id: string) {
            const target = input.getTarget(id);
            if (target?.storage !== 'pyramid') {
              throw Error('Missing map target ' + id);
            }
            return target.partId;
          }
          const near = (zoom: number) =>
            engine.flyTo({ centerU, centerV, zoom: zoom * (mode === 'plan' ? 1 : 2) }, 0);
          const far = () => near(0.1);
          const frames = [];
          async function waitFor(label: string, until: () => boolean) {
            for (let i = 0; i < 60; i++) {
              await ticks(1);
              resetTrace();
              const stats = step(40);
              const error = stats.error ?? stats.pyramid?.error;
              if (error) {
                throw error;
              }
              if (stats.idle && until()) {
                return stats;
              }
            }
            throw new Error(
              'Stalled at ' +
                label +
                ' ' +
                JSON.stringify([engine.getStats(), calls.map((c) => c.ref.partId)]),
            );
          }
          const active = () =>
            document
              .getElementById(
                document
                  .querySelector('[aria-activedescendant]')
                  ?.getAttribute('aria-activedescendant') ?? '',
              )
              ?.getAttribute('aria-label');
          async function follow(target: Parameters<typeof map.reveal>[0]) {
            let outcome: string | undefined;
            const result = map.reveal(target).then(
              (status) => {
                outcome = status;
              },
              (error: unknown) => {
                outcome = String(error);
              },
            );
            await waitFor('reveal', () => !!outcome);
            await result;
            if (outcome !== 'focused') {
              throw Error('Reveal ' + outcome);
            }
          }
          map.setEdgeHighlight(last);
          await follow('n1');
          input.select('n1');
          const terminal = path.at(-1)!.partId;
          for (const [i, level] of path.entries()) {
            near(25 + i * 2);
            const stats = await waitFor(
              level.id,
              () =>
                calls.some((c) => c.ref.partId === level.partId && !c.signal.aborted) &&
                !!input.getTarget(level.id),
            );
            frames.push({
              id: level.id,
              owner: owner(level.id),
              selection: input.selection,
              focus: input.focusedId,
              active: active(),
              missing: !input.getTarget('n14'),
              edge: stats.edgeHighlight,
              png: canvas.toDataURL().split(',')[1]!,
              rows: trace.labelDraws.flatMap((d) => d.rows),
              detail: stats.detail,
              uploads: stats.chunkUploads,
            });
            if (i === path.length - 1) {
              far();
              await waitFor('reverse', () =>
                calls.some((c) => c.ref.partId === terminal && c.signal.aborted),
              );
              near(35);
              await waitFor('retry', () =>
                calls.some((c) => c.ref.partId === terminal && !c.signal.aborted),
              );
            }
            release(level.partId);
          }
          async function destinationFrame() {
            await follow(last.target);
            near(80);
            await waitFor('destination', () => !!input.getTarget('n14'));
            const { x, y } = engine.project(port.u, port.v, 0, { x: 0, y: 0 });
            const [r, g, b] = pixel(x, y);
            const state = {
              focus: input.focusedId,
              active: active(),
              selection: input.selection,
              edge: engine.highlightedEdgeId,
              partId: owner('n14'),
              line: r! > 210 && g! < 45 && b! > 210,
              x,
              y,
              rows: trace.labelDraws.flatMap((d) => d.rows),
              png: canvas.toDataURL().split(',')[1]!,
            };
            return state;
          }
          await waitFor('open', () => !!input.getTarget('n14'));
          const first = await destinationFrame();
          const before = calls.length;
          const warm = await destinationFrame();
          const extra = calls.length - before;
          // Selection still pins n1. Move focus so B can be evicted to admit A2.
          far();
          await waitFor('away', () => true);
          await follow('n10');
          const away = await waitFor('pressure', () => !input.getTarget('n14'));
          const count = () => calls.filter((c) => c.ref.partId === terminal).length;
          const old = count();
          far();
          await waitFor('exit', () => true);
          const returned = await destinationFrame();
          const reads = calls.map(({ ref, signal }) => ({
            id: ref.partId,
            bytes: ref.byteLength,
            records: ref.recordCount,
            aborted: signal.aborted,
          }));
          let releaseReply!: () => void;
          window.pyramidLab.onEdges = (reply) =>
            new Promise((resolve) => {
              releaseReply = () => resolve(reply);
            });
          const stale = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
          engine.setScene(null);
          releaseReply();
          const result = await stale;
          await ticks(1);
          step(300);
          return {
            frames,
            first,
            warm,
            extra,
            returned,
            reloads: count() - old,
            evictions: away.pyramid?.state === 'ready' ? away.pyramid.detail.evictions : 0,
            reads,
            edges: edgeReads.length,
            locates: locates.length,
            stale: result.status,
            revoked: engine.highlightedEdgeId,
          };
        },
        { path, mode, ...pose },
      );
      const { first, warm, returned, frames: captured, ...details } = evidence;
      const frames = [];
      for (const { png, ...frame } of captured) {
        const file = 'portal-' + frame.id + '.png';
        await writeFile(info.outputPath(file), Buffer.from(png, 'base64'));
        frames.push({ ...frame, file });
      }
      for (const [label, frame] of Object.entries({ first, returned })) {
        await writeFile(info.outputPath(label + '.png'), Buffer.from(frame.png, 'base64'));
      }
      await writeFile(
        info.outputPath('journey.json'),
        JSON.stringify({ mode, path, cache, frames, terminal: first.rows, ...details }, null, 2),
      );
      expect(await page.evaluate(readState)).toMatchObject(cleared);
      expect(details.reads[0]).toMatchObject({ id: initial.root.partId, aborted: false });
      expect(details.reads.filter((r) => r.aborted && r.id === path.at(-1)!.partId)).toHaveLength(
        1,
      );
      for (const [i, f] of frames.entries()) {
        expect(f).toMatchObject({
          owner: path[i]!.from,
          missing: true,
          // Offscreen n1 falls back to its nearest presented ancestor.
          focus: mode === 'plan' ? 'R' : 'A1',
          selection: ['n1'],
          active: mode === 'plan' ? 'R' : 'A1',
          edge: { edgeId: 'e14', status: 'portal' },
        });
        const control = await reference(page, mode, i);
        expect(f.rows).toHaveLength((i < 5 ? i + 3 : 7) * stride);
        expect(f.rows).toEqual(control.title);
        if (i === 5) {
          expect(first.rows).toEqual(control.terminal);
        }
      }
      expect(first).toMatchObject({
        focus: 'n14',
        active: 'n14 in B',
        selection: ['n1'],
        partId: path.at(-1)!.partId,
        edge: 'e14',
        line: true,
      });
      expect(first.rows.length).toBeGreaterThan(0);
      expect(warm).toEqual(first);
      expect(returned).toEqual(first);
      expect(details.evictions).toBeGreaterThan(0);
      expect(details).toMatchObject({
        extra: 0,
        reloads: 1,
        edges: 3,
        stale: 'cancelled',
        revoked: null,
      });
    },
  );
}
