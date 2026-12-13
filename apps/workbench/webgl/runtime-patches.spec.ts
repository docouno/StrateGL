import { expect, test } from '@playwright/test';
import { rendered, runtimePage, startFrames } from './runtime-fixture.js';
import { summaryPage } from './runtime-summaries-fixture.js';

test('stops a patch when a graph replacement releases and remounts its snapshot', async ({
  page,
}) => {
  await runtimePage(page);
  const result = await page.evaluate(() => {
    const { layout, mount } = window.runtimeLab;
    const source = {
      input: {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'peak', containerId: 'root' }],
        edges: [],
        landmarks: [],
      },
      version: { source: 'next', data: '1', access: 'a', layout: 'grid', view: 'v' },
    };
    const scene = layout.packScene(layout.layoutGraph(source.input).scene);
    const engine = mount({ scene });
    const node = scene.nodes[0]!;
    const attrs = node.attributes;
    return [1, 2].map((read) => {
      let remaining = read;
      Object.defineProperty(node, 'attributes', {
        configurable: true,
        get() {
          if (--remaining === 0) {
            engine.setGraph(source, { lod: { maxInstances: 4096 } });
            engine.setScene(scene);
          }
          return attrs;
        },
      });
      let rejected = false;
      try {
        engine.patchAttribute('peak', 'metric', read);
      } catch (error) {
        rejected =
          error instanceof RangeError && error.message === 'Scene changed during preparation';
      }
      const revision = scene.chunks[0]!.attributeRevision;
      const applied = engine.patchAttribute('peak', 'metric', read);
      return { rejected, revision, applied: applied?.attributeRevision };
    });
  });
  expect(result).toEqual([
    { rejected: true, revision: 0, applied: 1 },
    { rejected: true, revision: 1, applied: 2 },
  ]);
});

const contenders = {
  containers: [{ id: 'root', parentId: null }],
  nodes: [
    { id: 'A', containerId: 'root', attributes: { metric: 1 } },
    { id: 'B', containerId: 'root', attributes: { metric: 0.5 } },
  ],
  edges: [],
  landmarks: [],
};

test('discards a stale peak when another patch changes the runner-up', async ({ page }) => {
  await runtimePage(page);
  const result = await page.evaluate((graph) => {
    const { layout, mount } = window.runtimeLab;
    const scene = layout.packScene(layout.layoutGraph(graph).scene);
    const engine = mount({ scene, lod: { maxInstances: 4096 } });
    const runner = scene.nodes[1]!;
    const attrs = runner.attributes;
    let armed = true;
    Object.defineProperty(runner, 'attributes', {
      get() {
        if (armed) {
          armed = false;
          engine.patchAttribute('B', 'metric', 0);
        }
        return attrs;
      },
    });
    let rejected = false;
    try {
      engine.patchAttribute('A', 'metric', 0.25);
    } catch (error) {
      rejected =
        error instanceof RangeError && error.message === 'Scene changed during preparation';
    }
    return {
      rejected,
      metrics: scene.nodes.map((node) => node.attributes['metric']),
      revision: scene.chunks[0]!.attributeRevision,
      retry: engine.patchAttribute('A', 'metric', 0.25)?.attributeRevision,
      repeat: engine.patchAttribute('B', 'metric', 0),
    };
  }, contenders);
  expect(result).toEqual({ rejected: true, metrics: [1, 0], revision: 1, retry: 2, repeat: null });
  await rendered(page);
});

for (const mode of ['plan', 'isometric'] as const) {
  for (const change of ['peak', 'projection', 'selection', 'focus'] as const) {
    test(`recalculates the ${mode} summary cost after a nested edit to the ${change}`, async ({
      page,
    }) => {
      await summaryPage(page, { manual: true, mode, graph: contenders, center: 'root', pitch: 1 });
      const next = mode === 'plan' ? 'isometric' : 'plan';
      const result = await page.evaluate(
        ({ change, next }) => {
          const { engine, step, submissions } = window.runtimeLab;
          const peak = window.summaryLab.scene.nodes[0]!;
          const ports = peak.ports;
          const before = submissions.length;
          engine.interaction.select('A');
          let armed = true;
          Object.defineProperty(peak, 'ports', {
            get() {
              if (armed) {
                armed = false;
                if (change === 'peak') {
                  engine.patchAttribute('A', 'metric', 0);
                } else if (change === 'projection') {
                  engine.setViewMode(next);
                } else if (change === 'selection') {
                  engine.interaction.clearSelection();
                } else {
                  engine.interaction.setFocus('root');
                }
              }
              return ports;
            },
          });
          step();
          const { detail, idle, viewMode, submittedInstances } = step();
          return {
            detail,
            viewMode,
            idle,
            submittedInstances,
            actual: submissions.slice(before).map((frame) => frame.instances),
            metric: peak.attributes['metric'],
            selection: engine.interaction.selection,
            focus: engine.interaction.focusedId,
          };
        },
        { change, next } as const,
      );
      // One field, four sides, the current peak and one block. Only visible
      // targets incur contours, in the projection that actually reached draw.
      const viewMode = change === 'projection' ? next : mode;
      const outline = viewMode === 'plan' ? 4 : 6;
      const highlighted = change === 'projection' || change === 'focus';
      const rows = 7 + (highlighted ? outline : 0) + (change === 'focus' ? 4 : 0);
      expect(result).toEqual({
        detail: 'summary',
        idle: true,
        viewMode,
        submittedInstances: rows,
        actual: [rows],
        metric: change === 'peak' ? 0 : 1,
        selection: change === 'selection' ? [] : ['A'],
        focus: change === 'focus' ? 'root' : null,
      });
    });
  }
}

for (const path of ['direct', 'lod'] as const) {
  test(`keeps the ${path} selection contour from a nested edit to the same node`, async ({
    page,
  }) => {
    await runtimePage(page, { manual: true });
    const attributes = await page.evaluateHandle((path) => {
      const { layout, mount } = window.runtimeLab;
      const scene = layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'peak', containerId: 'root', attributes: { metric: 0.5 } }],
          edges: [],
          landmarks: [],
        }).scene,
      );
      const options = path === 'lod' ? { lod: { maxInstances: 4096 } } : {};
      const engine = mount({ scene, viewMode: 'isometric', ...options });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 72 }, 0);
      return scene.nodes[0]!.attributes;
    }, path);
    await startFrames(page);
    const result = await attributes.evaluate((attrs) => {
      const { engine, step, area } = window.runtimeLab;
      const contour = () => area(280, 130, 80, 80);
      engine.interaction.select('peak');
      step();
      let armed = true;
      Object.defineProperty(attrs, 'lit', {
        enumerable: true,
        get() {
          if (armed && attrs['metric'] === 1) {
            armed = false;
            engine.patchAttribute('peak', 'metric', 0);
          }
          return false;
        },
      });
      engine.patchAttribute('peak', 'metric', 1);
      const { detail } = step();
      const edited = contour();
      // Rebuild the contour from the committed height, with the same camera and geometry.
      engine.interaction.clearSelection();
      step();
      const plain = contour();
      engine.interaction.select('peak');
      step();
      const control = contour();
      return {
        detail,
        metric: attrs['metric'],
        visible: control.some((byte, i) => byte !== plain[i]),
        matches: control.every((byte, i) => byte === edited[i]),
      };
    });
    expect(result).toEqual({ detail: 'full', metric: 0, visible: true, matches: true });
  });
}

test('patches an interior instance with the same bounded range writes at 100 and 10k rows', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const costs: number[][] = [];
  for (const count of [100, 10_000]) {
    await runtimePage(page);
    const sizes = await page.evaluate((count) => {
      const lab = window.runtimeLab;
      const scene = lab.layout.packScene(lab.scene(0, count));
      lab.mount({ scene, worldPack: lab.pack(), viewMode: 'plan' });
      return scene.chunks.map(({ nodes }) => nodes.entityIndex.length);
    }, count);
    expect(sizes).toEqual([count]);
    await rendered(page);
    let id = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 60 }, 0);
      return engine.getStats().frameId;
    });
    await rendered(page, id);
    const baseline = await page.evaluate(() => {
      const lab = window.runtimeLab;
      const a = lab.engine.project(3.5, 1.5, 0, { x: 0, y: 0 });
      const b = lab.engine.project(1.5, 1.5, 0, { x: 0, y: 0 });
      return { a, b, target: lab.pixel(a.x, a.y), neighbor: lab.pixel(b.x, b.y) };
    });

    id = await page.evaluate(() => {
      const lab = window.runtimeLab;
      lab.resetTrace();
      lab.engine.patchAttribute('test-1', 'color', '#00a020');
      return lab.engine.getStats().frameId;
    });
    await rendered(page, id);
    const recolored = await page.evaluate(({ a, b }) => {
      const lab = window.runtimeLab;
      return {
        target: lab.pixel(a.x, a.y),
        neighbor: lab.pixel(b.x, b.y),
        stats: lab.engine.getStats(),
        writes: lab.trace.writes.slice(),
        created: lab.trace.createdBuffers,
        deleted: lab.trace.deletedBuffers,
        atlas: lab.trace.atlasUploads,
      };
    }, baseline);
    expect(recolored.target).not.toEqual(baseline.target);
    expect(recolored.target[1]!).toBeGreaterThan(recolored.target[0]!);
    expect(recolored.neighbor).toEqual(baseline.neighbor);
    expect(recolored.writes.some(({ offset }) => offset > 0)).toBe(true);
    expect(recolored.writes.every(({ method }) => method === 'bufferSubData')).toBe(true);
    const colorBytes = recolored.writes.reduce((sum, write) => sum + write.bytes, 0);
    expect(colorBytes).toBeGreaterThan(0);
    expect(recolored.stats.attributeUploadBytes).toBe(colorBytes);
    expect(recolored.stats.chunkUploads).toBe(0);
    expect(recolored).toMatchObject({ created: 0, deleted: 0, atlas: 0 });

    id = await page.evaluate(() => {
      const lab = window.runtimeLab;
      lab.resetTrace();
      lab.engine.patchAttribute('test-1', 'lit', true);
      return lab.engine.getStats().frameId;
    });
    await rendered(page, id);
    const lit = await page.evaluate(({ a, b }) => {
      const lab = window.runtimeLab;
      return {
        target: lab.pixel(a.x, a.y),
        neighbor: lab.pixel(b.x, b.y),
        stats: lab.engine.getStats(),
        writes: lab.trace.writes.slice(),
      };
    }, baseline);
    expect(lit.target).not.toEqual(recolored.target);
    expect(lit.neighbor).toEqual(baseline.neighbor);
    expect(lit.stats.chunkUploads).toBe(0);
    expect(lit.writes.every(({ method }) => method === 'bufferSubData')).toBe(true);
    expect(
      lit.writes.every(({ buffer }) => recolored.writes.some((x) => x.buffer === buffer)),
    ).toBe(true);
    expect(lit.stats.attributeUploadBytes).toBe(
      lit.writes.reduce((sum, write) => sum + write.bytes, 0),
    );
    costs.push([colorBytes, lit.stats.attributeUploadBytes]);

    const stable = await page.evaluate(async () => {
      const lab = window.runtimeLab;
      lab.resetTrace();
      const before = lab.engine.getStats().frameId;
      const duplicate = lab.engine.patchAttribute('test-1', 'lit', true);
      const unbound = lab.engine.patchAttribute('test-1', 'extra', 42);
      await lab.ticks(3);
      return {
        duplicate,
        recorded: unbound?.key,
        writes: lab.trace.writes.length,
        requests: lab.trace.requests,
        after: lab.engine.getStats().frameId,
        before,
      };
    });
    expect(stable).toMatchObject({ duplicate: null, recorded: 'extra', writes: 0, requests: 0 });
    expect(stable.after).toBe(stable.before);
  }
  expect(costs[0]).toEqual(costs[1]);
});

test('reuses resident resources across a stage, zero-height and palette switch', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene(-1_000_000)), worldPack: lab.pack() });
  });
  await rendered(page);
  let id = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: -999_997, centerV: 1_000_001, zoom: 70 }, 0);
    return engine.getStats().frameId;
  });
  await rendered(page, id);
  const points = await page.evaluate(() => {
    const { engine, pixel } = window.runtimeLab;
    const top = engine.project(-999_996.5, 1_000_001.5, 3, { x: 0, y: 0 });
    const nearby = engine.project(-999_998.5, 1_000_001.5, 1.05, { x: 0, y: 0 });
    return { top, nearby, before: pixel(top.x, top.y), unchanged: pixel(nearby.x, nearby.y) };
  });
  id = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.resetTrace();
    lab.engine.patchAttribute('test-1', 'metric', 1);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, id);
  const tower = await page.evaluate(({ top, nearby }) => {
    const lab = window.runtimeLab;
    return {
      top: lab.pixel(top.x, top.y),
      neighbor: lab.pixel(nearby.x, nearby.y),
      stats: lab.engine.getStats(),
      chunks: lab.trace.writes.filter(({ method }) => method === 'bufferData').length,
      ranges: lab.trace.writes.filter(({ method }) => method === 'bufferSubData').length,
    };
  }, points);
  expect(tower.top).not.toEqual(points.before);
  expect(tower.neighbor).toEqual(points.unchanged);
  expect(tower.stats.chunkUploads).toBe(0);
  expect(tower.chunks).toBe(0);
  expect(tower.ranges).toBeGreaterThan(0);

  id = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.engine.patchAttribute('test-1', 'height', 0);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, id);
  expect(await page.evaluate(({ x, y }) => window.runtimeLab.pixel(x, y), points.top)).toEqual(
    points.before,
  );

  id = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.engine.patchAttribute('test-1', 'height', 1);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, id);
  expect(await page.evaluate(({ x, y }) => window.runtimeLab.pixel(x, y), points.top)).toEqual(
    tower.top,
  );

  id = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.resetTrace();
    lab.engine.setTheme('light', true);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, id);
  const newTheme = await page.evaluate(({ x, y }) => {
    const lab = window.runtimeLab;
    return {
      pixel: lab.pixel(x, y),
      writes: lab.trace.writes.length,
      atlas: lab.trace.atlasUploads,
      stats: lab.engine.getStats(),
    };
  }, points.top);
  expect(newTheme.pixel[0]).toBe(newTheme.pixel[1]);
  expect(newTheme.pixel[1]).toBe(newTheme.pixel[2]);
  expect(newTheme.pixel).not.toEqual(tower.top);
  expect(newTheme).toMatchObject({
    writes: 0,
    atlas: 0,
    stats: { chunkUploads: 0, attributeUploadBytes: 0 },
  });
});

test('updates selected silhouette ranges with bounded writes in a 5000-target selection', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const allWrites: number[][] = [];
  for (const selectionSize of [1, 5_000]) {
    await runtimePage(page);
    await page.evaluate((size) => {
      const lab = window.runtimeLab;
      const placed = lab.scene(0, 5_000);
      const scene = lab.layout.packScene({
        ...placed,
        nodes: placed.nodes.map((node) =>
          node.id === 'test-1' ? { ...node, attributes: { ...node.attributes, metric: 1 } } : node,
        ),
      });
      lab.mount({
        scene,
        worldPack: lab.pack(),
        interaction: {
          defaultSelection: size === 1 ? ['test-1'] : placed.nodes.map(({ id }) => id),
        },
      });
    }, selectionSize);
    await rendered(page);
    let id = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.flyTo({ centerU: 3.5, centerV: 1.5, zoom: 70 }, 0);
      return engine.getStats().frameId;
    });
    await rendered(page, id);
    const probe = await page.evaluate(() => {
      const { engine, area } = window.runtimeLab;
      const p = engine.project(3.2, 1.2, 3, { x: 0, y: 0 });
      const region = { x: p.x - 4, y: p.y - 4, width: 8, height: 8 };
      return { ...region, before: area(region.x, region.y, region.width, region.height) };
    });
    id = await page.evaluate(() => {
      const lab = window.runtimeLab;
      lab.resetTrace();
      lab.engine.patchAttribute('test-1', 'height', 0.6);
      return lab.engine.getStats().frameId;
    });
    await rendered(page, id);
    const proof = await page.evaluate(({ x, y, width, height }) => {
      const { engine, area, trace } = window.runtimeLab;
      return {
        after: area(x, y, width, height),
        selection: engine.interaction.selection.length,
        methods: trace.writes.map(({ method }) => method),
        bytes: trace.writes.map(({ bytes }) => bytes),
        created: trace.createdBuffers,
        deleted: trace.deletedBuffers,
        stats: engine.getStats(),
      };
    }, probe);
    expect(proof.selection).toBe(selectionSize);
    expect(proof.after).not.toEqual(probe.before);
    expect(proof.methods.length).toBeGreaterThan(0);
    expect(proof.methods.every((method) => method === 'bufferSubData')).toBe(true);
    expect(proof).toMatchObject({ created: 0, deleted: 0, stats: { chunkUploads: 0 } });
    allWrites.push(proof.bytes);
  }
  expect(allWrites[0]).toEqual(allWrites[1]);
});

test('resolves ordered mapped and direct container accents with transactional rebinding', async ({
  page,
}) => {
  await runtimePage(page);
  const proof = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const base = lab.scene(0, 3);
    const containers = [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
      { id: 'grandchild', parentId: 'child' },
    ];
    const scene = lab.layout.packScene({
      ...base,
      containers,
      fragments: containers.map(({ id, parentId }, index) => ({
        ...base.fragments[0]!,
        fragmentId: id,
        logicalContainerId: id,
        spatialHostId: parentId ?? id,
        u: index * 4,
        spanU: 4,
        spanV: 4,
      })),
      nodes: base.nodes.map((node, index) => ({
        ...node,
        containerId: containers[index]!.id,
        attributes: { color: index === 1 ? '#d00000' : 'invalid' },
      })),
      placements: base.placements.map((placement, index) => ({
        ...placement,
        u: index * 4 + 1,
        v: 1,
        fragmentId: containers[index]!.id,
      })),
    });
    const accents = new Map([
      ['root', '#00d000'],
      ['child', '#0000d0'],
    ]);
    let accept = () => {};
    function next(): Promise<void> {
      return new Promise((resolve) => {
        accept = resolve;
      });
    }
    const first = next();
    const engine = lab.mount({
      scene,
      viewMode: 'plan',
      worldPack: lab.pack(),
      containerAccents: accents,
      onFrame: () => accept(),
    });
    await first;
    const sample = (index: number) => {
      const { x, y } = engine.project(index * 4 + 1.5, 1.5, 0, { x: 0, y: 0 });
      return lab.pixel(x, y);
    };
    const mapped = sample(1);
    const root = sample(0);
    const palette = sample(2);
    const patch = next();
    accents.set('child', '#d000d0');
    engine.patchAttribute('test-1', 'color', 'also invalid');
    await patch;
    const copied = sample(1);

    let rejected = false;
    try {
      engine.setScene(scene, { containerAccents: new Map([['unknown', '#ffffff']]) });
    } catch {
      rejected = true;
    }
    const rebound = next();
    engine.setScene(scene, { containerAccents: accents });
    await rebound;
    const reapplied = sample(1);

    const reset = next();
    engine.setScene(scene, {});
    await reset;
    return { mapped, root, palette, copied, rejected, reapplied, cleared: sample(1) };
  });
  expect(proof.mapped.slice(1, 3)).toEqual([0, 0]);
  expect(proof.root[1]).toBeGreaterThan(100);
  expect(proof.copied.slice(0, 2)).toEqual([0, 0]);
  expect(proof.copied[2]).toBeGreaterThan(100);
  expect(proof.reapplied[0]).toBeGreaterThan(100);
  expect(proof.reapplied[2]).toBeGreaterThan(100);
  expect(proof.palette).not.toEqual(proof.root);
  expect(proof.cleared).toEqual(proof.palette);
  expect(proof.rejected).toBe(true);
});
