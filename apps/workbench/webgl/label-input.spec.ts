import { expect, test } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';

test('preserves the hit, active descendant and held press when text changes', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const state = await page.evaluateHandle(() => {
    const { layout, mount, scene, host, step, area, resetTrace, trace, submissions } =
      window.runtimeLab;
    const snapshot = layout.packScene(scene());
    const engine = mount({
      scene: snapshot,
      viewMode: 'plan',
      accessibility: { describeTarget: ({ id }) => 'Accessible ' + id },
    });
    const { interaction } = engine;
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 40 }, 0);
    const name = { kind: 'node', id: 'test-0', text: 'محطة A 12', priority: 1 } as const;
    const surface = host.querySelector('[role="application"]')!;
    return {
      show(this: void, enabled: boolean) {
        resetTrace();
        if (enabled) {
          engine.setLabels([name]);
        } else {
          engine.setScene(snapshot);
        }
        const stats = step();
        const active = surface.getAttribute('aria-activedescendant');
        const drawn = trace.labelDraws.reduce((n, batch) => n + batch.instances, 0);
        return {
          drawn,
          underPlate: area(279, 184, 3, 3),
          geometry: {
            target: interaction.getTarget(name.id),
            position: engine.project(1.5, 1.5, 0, { x: 0, y: 0 }),
            revisions: snapshot.chunks.map(({ geometryRevision, attributeRevision }) => [
              geometryRevision,
              attributeRevision,
            ]),
            detail: stats.detail,
            visible: stats.visibleInstances,
            rows: submissions.at(-1)!.instances - drawn,
            uploads: [stats.chunkUploads, stats.attributeUploadBytes],
            // The bottom edge of the focused object is clear of the callout.
            outline: area(260, 228, 40, 4),
            active,
            accessibleName: active && document.getElementById(active)?.getAttribute('aria-label'),
            selection: interaction.selection,
            focus: interaction.focusedId,
            hover: interaction.hoveredId,
          },
        };
      },
    };
  });
  await startFrames(page);
  await page.getByRole('application').focus();
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('test-0'));
  await page.keyboard.press('Enter');
  for (const [x, y, hover] of [
    [10, 10, null],
    [280, 185, 'root'],
    [280, 210, 'test-0'],
  ] as const) {
    await page.mouse.move(x, y);
    const on = await state.evaluate(({ show }) => show(true));
    // Send a native pointer event after the callout has reached the canvas.
    await page.mouse.move(x + 1, y);
    expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe(hover);
    const off = await state.evaluate(({ show }) => show(false));
    expect(on.drawn).toBe(3);
    expect(off.drawn).toBe(0);
    expect(on.underPlate).not.toEqual(off.underPlate);
    expect(on.geometry).toEqual(off.geometry);
    expect(on.geometry.active).toBeTruthy();
    expect(on.geometry).toMatchObject({
      hover,
      accessibleName: 'Accessible test-0',
      selection: ['test-0'],
      focus: 'test-0',
      uploads: [0, 0],
      position: { x: 280, y: 210 },
      visible: 2,
    });
  }
  await page.evaluate(() => window.runtimeLab.engine.interaction.clearSelection());
  await state.evaluate(({ show }) => show(true));
  await page.mouse.down();
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.setLabels([]);
    step();
  });
  await page.mouse.up();
  const selection = () => page.evaluate(() => window.runtimeLab.engine.interaction.selection);
  expect(await selection()).toEqual(['test-0']);
  await page.evaluate(() => window.runtimeLab.engine.interaction.clearSelection());
  await state.evaluate(({ show }) => show(true));
  await page.keyboard.press('Enter');
  expect(await selection()).toEqual(['test-0']);
  await state.dispose();
});

test('rejects stale reads when label getters replace the scene or text, or dispose', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const fixture = await page.evaluateHandle(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const first = layout.packScene(scene());
    const second = layout.packScene(scene(0, 2, 1));
    const engine = mount({ scene: first, viewMode: 'plan' });
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 40 }, 0);
    return { first, second };
  });
  await startFrames(page);
  const results = await fixture.evaluate(({ first, second }) => {
    const { engine, resetTrace, step, trace } = window.runtimeLab;
    const entry = { kind: 'node', id: 'test-0', text: '東京駅', priority: 1 } as const;
    function rejected(change: () => void) {
      try {
        change();
        return false;
      } catch (error) {
        return error instanceof Error;
      }
    }
    function read() {
      resetTrace();
      const { chunkUploads } = step();
      return {
        minU: engine.interaction.getTarget(entry.id)!.bounds.minU,
        rows: trace.labelDraws.map(({ instances }) => instances),
        chunkUploads,
      };
    }
    const replaced = rejected(() =>
      engine.setLabels([
        {
          ...entry,
          get text() {
            engine.setScene(second, { labels: [{ ...entry, text: 'AB' }] });
            return 'stale';
          },
        },
      ]),
    );
    const scene = read();
    const relabelled = rejected(() =>
      engine.setScene(first, {
        get labels() {
          engine.setLabels([entry]);
          return [{ ...entry, text: 'stale' }];
        },
      }),
    );
    const labels = read();
    const invalid = rejected(() =>
      engine.setLabels([
        { ...entry, text: 'A' },
        { ...entry, id: 'missing' },
      ]),
    );
    const idle = engine.getStats().idle;
    engine.setTheme('light', true);
    const retained = read();
    const disposed = rejected(() =>
      engine.setLabels([
        {
          ...entry,
          get text() {
            engine.dispose();
            return 'stale';
          },
        },
      ]),
    );
    return {
      replaced,
      scene,
      relabelled,
      labels,
      invalid,
      idle,
      retained,
      disposed,
      state: engine.getStats().state,
    };
  });
  await fixture.dispose();
  expect(results).toMatchObject({
    replaced: true,
    scene: { minU: 2, rows: [4] },
    relabelled: true,
    labels: { minU: 2, rows: [5], chunkUploads: 0 },
    invalid: true,
    idle: true,
    retained: { minU: 2, rows: [5], chunkUploads: 0 },
    disposed: true,
    state: 'disposed',
  });
});

test('checks for reentrant changes through the last label field', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const node = { kind: 'node', id: 'test-0', text: 'Gate', priority: 1 } as const;
    const street = { kind: 'corridor', id: 'road', text: 'Way', priority: 2 } as const;
    const packed = layout.packScene({
      ...scene(),
      corridors: [
        {
          id: 'road',
          points: [
            { u: 0, v: 0 },
            { u: 15, v: 0 },
          ],
        },
      ],
    });
    const second = layout.packScene(scene(0, 2, 1));
    const first = packed;
    function lastRead(change: () => void) {
      return {
        ...street,
        get priority() {
          change();
          return street.priority;
        },
      };
    }
    const engine = mount({ scene: first });
    function attempt(change: () => void) {
      try {
        change();
        return false;
      } catch (error) {
        return error instanceof Error && error.message === 'Scene changed during preparation';
      }
    }
    const cleared = attempt(() =>
      engine.setScene(second, {
        get labels() {
          engine.setLabels([node]);
          engine.setLabels([]);
          return [node];
        },
      }),
    );
    const replaced = attempt(() => engine.setLabels([lastRead(() => engine.setScene(second))]));
    const minU = engine.interaction.getTarget(node.id)!.bounds.minU;
    const renamed = attempt(() =>
      engine.setScene(first, { labels: [lastRead(() => engine.setLabels([node]))] }),
    );
    const retained = engine.interaction.getTarget(node.id)!.bounds.minU;
    engine.setScene(first);
    const disposed = attempt(() => engine.setLabels([lastRead(() => engine.dispose())]));
    return { cleared, replaced, minU, renamed, retained, disposed, state: engine.getStats().state };
  });
  expect(result).toEqual({
    cleared: true,
    replaced: true,
    minU: 2,
    renamed: true,
    retained: 2,
    disposed: true,
    state: 'disposed',
  });
});

test('rejects a corridor renamed by a label getter before the replacement is bound', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const packed = layout.packScene({
      ...scene(),
      corridors: [
        {
          id: 'road',
          points: [
            { u: 0, v: 5 },
            { u: 15, v: 5 },
          ],
        },
      ],
    });
    const corridorIds = ['road'];
    const engine = mount({ scene: { ...packed, corridorIds } });
    try {
      engine.setLabels([
        {
          kind: 'corridor',
          id: 'road',
          get text() {
            corridorIds[0] = 'other';
            return 'Road';
          },
          priority: 1,
        },
      ]);
    } catch (error) {
      return (error as Error).message;
    }
    return 'accepted';
  });
  expect(result).toBe('Scene changed during preparation');
});

test('reads corridor keys before validating buffers and resolving geometry', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const fixture = await page.evaluateHandle(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const data = {
      ...scene(),
      corridors: [
        {
          id: 'road',
          points: [
            { u: 0, v: 0 },
            { u: 15, v: 0 },
          ],
        },
      ],
    };
    const labels = [{ kind: 'corridor', id: 'road', text: 'Way', priority: 1 }] as const;
    function candidate(onRead: () => void) {
      const packed = layout.packScene(data);
      return {
        ...packed,
        get corridorIds() {
          onRead();
          return packed.corridorIds;
        },
      };
    }
    const transferred = candidate(() => {
      structuredClone(0, { transfer: [transferred.chunks[0]!.origin.buffer] });
    });
    let reads = 0;
    const current = candidate(() => {
      if (++reads > 1) {
        throw new Error('Second corridor table read');
      }
    });
    const engine = mount({ scene: current, viewMode: 'isometric', labels });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 80 }, 0);
    return {
      transferred,
      labels,
      readCount: () => reads,
    };
  });
  await startFrames(page);
  const result = await fixture.evaluate(({ transferred, labels, readCount }) => {
    const { engine, area, step } = window.runtimeLab;
    const pixels = () => area(260, 60, 120, 160);
    const before = pixels();
    engine.patchAttribute('test-0', 'metric', 1);
    engine.setWorldPack(window.runtimeLab.api.Prisms);
    step();
    const patched = pixels();
    const repeat = engine.patchAttribute('test-0', 'metric', 1);
    engine.setWorldPack(window.runtimeLab.api.Prisms);
    step();
    const refreshed = pixels();
    let rejected = false;
    try {
      engine.setScene(transferred, { labels });
    } catch {
      rejected = true;
    }
    return {
      reads: readCount(),
      changed: before.some((v, i) => v !== patched[i]),
      stable: patched.every((v, i) => v === refreshed[i]),
      repeat,
      rejected,
      retained: engine.interaction.getTarget('test-0')?.id,
    };
  });
  await fixture.dispose();
  expect(result).toEqual({
    reads: 1,
    changed: true,
    stable: true,
    repeat: null,
    rejected: true,
    retained: 'test-0',
  });
});

for (const noFloat of [false, true]) {
  test(`restores only current text after losing the ${noFloat ? 'RGBA8' : 'float'} target before commit`, async ({
    page,
  }) => {
    await runtimePage(page, { manual: true });
    const fixture = await page.evaluateHandle((noFloat) => {
      const { faults, layout, mount, area, scene } = window.runtimeLab;
      faults.noFloat = noFloat;
      const name = { kind: 'node', id: 'test-0', text: 'gy', priority: 1 } as const;
      const engine = mount({
        scene: layout.packScene(scene()),
        viewMode: 'plan',
        labels: [name],
        theme: 'light',
        monochrome: true,
      });
      engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 40 }, 0);
      const pixels = () => area(250, 165, 60, 90);
      let reference: number[];
      return {
        name,
        capture(this: void) {
          reference = pixels();
        },
        difference: () => pixels().filter((channel, i) => channel !== reference[i]).length,
      };
    }, noFloat);
    await startFrames(page);
    const loss = await fixture.evaluate(async ({ name, capture, difference }) => {
      const { canvas, engine, gl, resetTrace, trace, step, ticks } = window.runtimeLab;
      capture();
      const float = !!gl.getExtension('EXT_color_buffer_float');
      engine.setLabels([{ ...name, text: 'AB' }]);
      const { frameId } = step();
      const different = difference();
      const ext = gl.getExtension('WEBGL_lose_context')!;
      const lost = new Promise((done) =>
        canvas.addEventListener('webglcontextlost', done, { once: true }),
      );
      // Interrupt the final resolve after the proposed mask blocked the label.
      const resolve = Object.getOwnPropertyDescriptor(gl, 'drawArrays')!;
      Object.defineProperty(gl, 'drawArrays', {
        configurable: true,
        value() {
          Object.defineProperty(gl, 'drawArrays', resolve);
          ext.loseContext();
        },
      });
      resetTrace();
      engine.setPreviews([
        {
          key: 'mask',
          specimenId: engine.specimens[0]!.id,
          mode: 'plan',
          rectCss: { x: 250, y: 165, width: 60, height: 90 },
        },
      ]);
      const aborted = step().frameId;
      const masked = trace.labelDraws.length === 0;
      await lost;
      resetTrace();
      engine.setLabels([name]);
      engine.setPreviews([]);
      await ticks(2);
      const result = {
        float,
        frameId,
        aborted,
        masked,
        different,
        state: engine.getStats().state,
        uploads: trace.labelUploads,
        requests: trace.requests,
      };
      ext.restoreContext();
      return result;
    });
    expect(loss).toMatchObject({
      float: !noFloat,
      aborted: loss.frameId,
      masked: true,
      state: 'lost',
      uploads: 0,
      requests: 0,
    });
    expect(loss.different).toBeGreaterThan(50);
    await startFrames(page, loss.frameId);
    const restored = await fixture.evaluate(async ({ difference }) => {
      const { engine, host, trace, step, ticks, resetTrace } = window.runtimeLab;
      const { frameId, idle } = engine.getStats();
      const result = {
        frameId,
        idle,
        identical: difference() === 0,
        uploads: trace.labelUploads,
        draws: trace.labelDraws.map(({ instances }) => instances),
      };
      resetTrace();
      await ticks(3);
      const stable = step(50).frameId === frameId && trace.requests === 0;
      host.style.display = 'none';
      await ticks(3);
      engine.setLabels([]);
      const hidden = step().frameId;
      host.style.removeProperty('display');
      return { ...result, stable, hidden };
    });
    expect(restored).toEqual({
      frameId: loss.frameId + 1,
      hidden: loss.frameId + 1,
      idle: true,
      stable: true,
      identical: true,
      uploads: 1,
      draws: [4],
    });
    await startFrames(page, restored.frameId);
    const cleared = await fixture.evaluate(({ difference }) => {
      const { trace } = window.runtimeLab;
      return {
        different: difference() > 0,
        draws: trace.labelDraws.length,
        uploads: trace.labelUploads,
      };
    });
    expect(cleared).toEqual({ different: true, draws: 0, uploads: 0 });
    await page.mouse.move(280, 210);
    expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe(
      'test-0',
    );
    await fixture.dispose();
  });
}

test('resolves names against the final snapshot after reading corridor IDs', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { layout, scene, mount } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()) });
    function build(id: string) {
      const placed = layout.layoutGraph({
        containers: [{ id, parentId: null }],
        nodes: [{ id: 'obj', containerId: id }],
        landmarks: [],
        edges: [],
      }).scene;
      return layout.packScene({
        ...placed,
        corridors: [
          {
            id: 'road',
            points: [
              { u: 0, v: 5 },
              { u: 15, v: 5 },
            ],
          },
        ],
      });
    }
    const before = build('P');
    const after = build('Q');
    function change(id: string, road = 'road') {
      const corridorIds = ['road'];
      const candidate = {
        ...before,
        get corridorIds() {
          const { nodes, containers, fragments } = after;
          Object.assign(candidate, { nodes, containers, fragments });
          return corridorIds;
        },
        get chunks() {
          corridorIds[0] = road;
          return before.chunks;
        },
      };
      try {
        engine.setScene(candidate, {
          labels: [
            { kind: 'corridor', id: 'road', text: 'Road', priority: 1 },
            { kind: 'container', id, text: 'Region', priority: 2 },
          ],
        });
        return engine.interaction.getTarget(id)?.id;
      } catch (error) {
        return (error as Error).message;
      }
    }
    return [
      change('P'),
      change('Q', 'other'),
      engine.interaction.getTarget('test-0')?.id,
      change('Q'),
    ];
  });
  expect(result).toEqual([
    'Unknown container label owner',
    'Scene changed during preparation',
    'test-0',
    'Q',
  ]);
});

test('uses the installing snapshot when selection refreshes its targets', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { layout, scene, mount } = window.runtimeLab;
    mount({
      scene: layout.packScene({
        ...scene(),
        corridors: [
          {
            id: 'old',
            points: [
              { u: 0, v: 0 },
              { u: 15, v: 0 },
            ],
          },
        ],
      }),
      interaction: { defaultSelection: ['test-0'] },
    });
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { api, engine, layout, scene } = window.runtimeLab;
    const next = layout.packScene(scene());
    let reads = 0;
    engine.setScene({
      ...next,
      get chunks() {
        reads++;
        return next.chunks;
      },
    });
    let outcome = 'accepted';
    try {
      engine.setLabels([{ kind: 'corridor', id: 'old', text: 'Way', priority: 1 }]);
    } catch (error) {
      outcome = (error as Error).message;
    }
    engine.setWorldPack(api.Prisms);
    return { reads, outcome, selection: engine.interaction.selection };
  });
  expect(result).toEqual({
    reads: 1,
    outcome: 'Unknown corridor label owner',
    selection: ['test-0'],
  });
});

test('a label update during camera input keeps the requested pose', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { engine, step, resetTrace, trace } = window.runtimeLab;
    resetTrace();
    engine.flyTo(
      {
        get centerU() {
          engine.setLabels([{ kind: 'node', id: 'test-0', text: 'Bay', priority: 1 }]);
          return 2.5;
        },
        centerV: 1.5,
        zoom: 40,
      },
      0,
    );
    step();
    return {
      center: engine.project(2.5, 1.5, 0, { x: 0, y: 0 }),
      labels: trace.labelDraws.map(({ instances }) => instances),
    };
  });
  expect(result).toEqual({ center: { x: 320, y: 210 }, labels: [5] });
});

test('one name does not rescan unrelated node records', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { layout, scene, mount } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()) });
    const data = layout.layoutGraph({
      containers: [{ id: 'P', parentId: null }],
      nodes: Array.from({ length: 256 }, (_, i) => ({ id: 'n' + i, containerId: 'P' })),
      landmarks: [],
      edges: [],
    }).scene;
    const labels = [{ kind: 'node', id: 'n0', text: 'Gate', priority: 1 }] as const;
    function load(named: boolean) {
      let reads = 0;
      const snapshot = layout.packScene(data);
      const nodes = snapshot.nodes.map((node) => ({
        ...node,
        get attributes() {
          if (node.id !== 'n0') {
            reads++;
          }
          return node.attributes;
        },
      }));
      engine.setScene({ ...snapshot, nodes }, named ? { labels } : {});
      return reads;
    }
    return { plain: load(false), named: load(true) };
  });
  expect(result.plain).toBeGreaterThan(0);
  expect(result.named).toBe(result.plain);
});

test('rejects renamed corridors and changed heights before publishing the candidate', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()) });
    function attempt(when: 'keys' | 'chunks' | 'heights' | 'fragment' | 'node') {
      const corridorIds = ['road', 'spur'];
      const packed = layout.packScene({
        ...scene(0, 1),
        corridors: corridorIds.map((id, i) => ({
          id,
          points: [
            { u: 0, v: 5 + i },
            { u: 15, v: 5 + i },
          ],
        })),
      });
      const editor = layout.openSnapshot(packed);
      if (when === 'keys') {
        Object.defineProperty(corridorIds, 1, {
          get() {
            throw new Error('An ID getter ran');
          },
        });
      }
      const node = packed.nodes[0]!;
      const attributes = node.attributes;
      let resolved = false;
      Object.defineProperty(node, 'attributes', {
        configurable: true,
        get() {
          if (resolved) {
            Object.defineProperty(node, 'attributes', { value: attributes, writable: true });
            if (when === 'node') {
              Object.assign(node, { id: 'other' });
            }
            if (when === 'heights') {
              editor.patchAttribute('test-0', 'metric', 1);
            }
          }
          resolved = true;
          return attributes;
        },
      });
      const next = {
        ...packed,
        corridorIds,
        get chunks() {
          if (when === 'chunks') {
            corridorIds[0] = 'other';
          }
          if (when === 'fragment') {
            Object.assign(packed.fragments[0]!, { fragmentId: 'updated' });
          }
          return packed.chunks;
        },
      };
      try {
        engine.setScene(next, {
          labels: [
            { kind: 'corridor', id: 'road', text: 'Way', priority: 2 },
            { kind: 'node', id: 'test-0', text: 'Tower', priority: 1 },
          ],
        });
      } catch (error) {
        return [(error as Error).message, engine.interaction.getTarget('test-1')?.id];
      }
      return 'accepted';
    }
    return [
      attempt('keys'),
      attempt('chunks'),
      attempt('heights'),
      attempt('fragment'),
      attempt('node'),
    ];
  });
  expect(result).toEqual([
    ['Expected a snapshot data property', 'test-1'],
    ...Array.from({ length: 4 }, () => ['Scene changed during preparation', 'test-1']),
  ]);
});

test('accepts label getters but never calls getters for snapshot IDs or revisions', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()) });
    let reads = 0;
    let labels = 0;
    const failures = [];
    for (const field of [
      'node',
      'container',
      'path',
      'attributeRevision',
      'geometryRevision',
    ] as const) {
      const packed = layout.packScene({
        ...scene(0, 1),
        corridors: [
          {
            id: 'road',
            points: [
              { u: 0, v: 5 },
              { u: 15, v: 5 },
            ],
          },
        ],
      });
      const fields = {
        node: [packed.nodes[0]!, 'id', 'test-0'],
        container: [packed.containers[0]!, 'id', 'root'],
        path: [packed.corridorIds, 0, 'road'],
        attributeRevision: [
          packed.chunks[0]!,
          'attributeRevision',
          packed.chunks[0]!.attributeRevision,
        ],
        geometryRevision: [packed, 'geometryRevision', packed.geometryRevision],
      } as const;
      const [record, key, value] = fields[field];
      Object.defineProperty(record, key, {
        get() {
          reads++;
          return value;
        },
      });
      try {
        engine.setScene(packed, {
          get labels() {
            labels++;
            return [
              {
                kind: 'node',
                id: 'test-0',
                get text() {
                  labels++;
                  return 'A';
                },
                priority: 1,
              },
            ] as const;
          },
        });
      } catch (error) {
        if (error instanceof RangeError) {
          failures.push(field);
        }
      }
    }
    return { reads, labels, failures, retained: engine.interaction.getTarget('test-1')?.id };
  });
  expect(result).toEqual({
    reads: 0,
    labels: 10,
    failures: ['node', 'container', 'path', 'attributeRevision', 'geometryRevision'],
    retained: 'test-1',
  });
});

test('rejects a late edit during initial surface attachment and releases the surface', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const result = await page.evaluate(() => {
    const { api, layout, scene, host } = window.runtimeLab;
    const packed = layout.packScene(scene());
    const editor = layout.openSnapshot(packed);
    const candidate = packed;
    const append = host.append.bind(host);
    host.append = (...children) => {
      host.append = append;
      append(...children);
      editor.patchAttribute('test-0', 'metric', 1);
    };
    const labels = [{ kind: 'node', id: 'test-0', text: 'Sky', priority: 1 }] as const;
    let message = '';
    try {
      api.mount(host, { scene: candidate, labels }).dispose();
    } catch (error) {
      message = (error as Error).message;
    }
    const clean = !host.querySelector('canvas');
    const retried = api.mount(host, { scene: candidate, labels });
    const id = retried.interaction.getTarget('test-0')?.id;
    retried.dispose();
    return { message, clean, id };
  });
  expect(result).toEqual({
    message: 'Scene changed during preparation',
    clean: true,
    id: 'test-0',
  });
});

test('uses the same object row for late names, patches and picking', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { api, engine, layout, scene, step, trace, resetTrace } = window.runtimeLab;
    const input = scene();
    const packed = layout.packScene({
      ...input,
      nodes: input.nodes.map((node, i) => ({
        ...node,
        attributes: { ...node.attributes, metric: i },
      })),
    });
    const a = packed.nodes[0]!;
    let reads = 0;
    const ports = a.ports;
    Object.defineProperty(a, 'ports', {
      get() {
        // A second host read could change identity between validation and page construction.
        if (++reads > 1) {
          throw new Error('Second source port read');
        }
        return ports;
      },
    });
    engine.setScene(packed);
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 40 }, 0);
    engine.setLabels([{ kind: 'node', id: 'test-0', text: 'Sky', priority: 1 }]);
    function draw() {
      resetTrace();
      step();
      return trace.labelDraws[0]!.rows;
    }
    const before = draw();
    const patch = engine.patchAttribute('test-0', 'metric', 1);
    engine.setWorldPack(api.Prisms);
    const after = draw();
    return {
      same:
        before.length > 0 &&
        before.length === after.length &&
        before.every((x, i) => x === after[i]),
      reads,
      row: patch?.row,
      minU: engine.interaction.getTarget('test-0')?.bounds.minU,
    };
  });
  expect(result).toEqual({ same: true, reads: 1, row: 0, minU: 1 });
});

test('uses the captured fragment for promoted hits before and after binding a container label', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await page.evaluateHandle(() => {
    const { layout, mount } = window.runtimeLab;
    const packed = layout.packScene(
      layout.layoutGraph({
        containers: [{ id: 'P', parentId: null }],
        nodes: [{ id: 'A', containerId: 'P' }],
        landmarks: [],
        edges: [],
      }).scene,
    );
    let reads = 0;
    const engine = mount({
      scene: {
        ...packed,
        get fragments() {
          if (++reads > 1) {
            Object.assign(packed.fragments[0]!, { fragmentId: 'updated' });
          }
          return packed.fragments;
        },
      },
      lod: { maxInstances: 1000 },
      viewMode: 'plan',
    });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 1.75 }, 0);
    return {
      bind(this: void) {
        engine.setLabels([{ kind: 'container', id: 'P', text: 'Sky', priority: 1 }]);
        const { detail } = window.runtimeLab.step();
        return { detail, reads };
      },
    };
  });
  await startFrames(page);
  expect(await fixture.evaluate(({ bind }) => bind())).toEqual({ detail: 'summary', reads: 1 });
  await page.mouse.move(320, 210);
  await page.mouse.click(320, 210);
  const state = await page.evaluate(() => {
    const { hoveredId, selection } = window.runtimeLab.engine.interaction;
    return { hoveredId, selection };
  });
  expect(errors).toEqual([]);
  expect(state).toEqual({ hoveredId: 'A', selection: ['A'] });
  await fixture.dispose();
});

test('abandons prepared runs if the host revokes them during rasterization', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
  });
  await startFrames(page);
  const proof = await page.evaluate(() => {
    const { engine, resetTrace, step, trace, area } = window.runtimeLab;
    const first = { kind: 'node', id: 'test-0', text: 'Gate 👩‍🚀 1', priority: 2 } as const;
    const second = { ...first, id: 'test-1', text: 'محطة A 12', priority: 1 };
    const next = { ...first, text: 'Gate 👩‍🚀 2' };
    const proto = CanvasRenderingContext2D.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'fillText')!;
    const paint = descriptor.value as CanvasRenderingContext2D['fillText'];
    const seen: string[] = [];
    let replaced = false;
    const before = engine.getStats().frameId;
    engine.setLabels([first, second]);
    resetTrace();
    let aborted;
    try {
      Object.defineProperty(proto, 'fillText', {
        configurable: true,
        value(this: CanvasRenderingContext2D, ...args: Parameters<typeof paint>) {
          paint.apply(this, args);
          seen.push(args[0]);
          if (args[0] === second.text && !replaced) {
            replaced = true;
            engine.setLabels([next]);
          }
        },
      });
      aborted = step().frameId;
    } finally {
      Object.defineProperty(proto, 'fillText', descriptor);
    }
    const stale = { uploads: trace.labelUploads, draws: trace.labelDraws.length };
    resetTrace();
    const { frameId, idle } = step();
    const current = {
      uploads: trace.labelUploads,
      rows: trace.labelDraws.map(({ instances }) => instances),
    };
    const pixels = () => area(160, 160, 320, 60);
    const actual = pixels();
    engine.setLabels([]);
    step();
    const visible = pixels().some((c, i) => c !== actual[i]);
    engine.setLabels([next]);
    step();
    const matches = pixels().every((c, i) => c === actual[i]);
    return { seen, before, aborted, stale, frameId, idle, current, visible, matches };
  });
  expect(proof.seen).toContain('Gate 👩‍🚀 1');
  expect(proof.seen).toContain('محطة A 12');
  expect(proof).toMatchObject({
    aborted: proof.before,
    stale: { uploads: 0, draws: 0 },
    frameId: proof.before + 1,
    idle: true,
    current: { uploads: 1, rows: [3] },
    visible: true,
    matches: true,
  });
});

test('remeasures an unchanged CJK name after a reentrant priority change', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { layout, mount, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
  });
  await startFrames(page);
  const proof = await page.evaluate(() => {
    const { engine, resetTrace, step, trace } = window.runtimeLab;
    const label = { kind: 'node', id: 'test-0', text: '東京', priority: 1 } as const;
    const proto = CanvasRenderingContext2D.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'fillText')!;
    const paint = descriptor.value as CanvasRenderingContext2D['fillText'];
    const before = engine.getStats().frameId;
    engine.setLabels([label]);
    let aborted;
    try {
      proto.fillText = function (...args) {
        paint.apply(this, args);
        if (args[0] === label.text) {
          proto.fillText = paint;
          engine.setLabels([{ ...label, priority: 2 }]);
        }
      };
      aborted = step().frameId;
    } finally {
      proto.fillText = paint;
    }
    resetTrace();
    const { frameId, idle } = step();
    return { before, aborted, frameId, idle, rows: trace.labelDraws.map((d) => d.instances) };
  });
  expect(proof).toMatchObject({
    aborted: proof.before,
    frameId: proof.before + 1,
    idle: true,
    rows: [4],
  });
});

for (const change of ['scene', 'selection'] as const) {
  for (const stage of ['measureText', 'fillText'] as const) {
    test(`stops using old corridor pages after a ${change} change from ${stage}`, async ({
      page,
    }) => {
      await runtimePage(page, { manual: true });
      await page.evaluate(() => {
        const { layout, mount, scene } = window.runtimeLab;
        mount({
          scene: layout.packScene({
            ...scene(),
            corridors: [
              {
                id: 'walk',
                points: [
                  { u: 1, v: 4 },
                  { u: 6, v: 4 },
                ],
              },
            ],
          }),
          viewMode: 'plan',
        }).flyTo({ centerU: 3.5, centerV: 2.5, zoom: 80 }, 0);
      });
      await startFrames(page);
      const result = await page.evaluate(
        ({ stage, change }) => {
          const { engine, layout, scene, resetTrace, step, trace } = window.runtimeLab;
          const next = layout.packScene(scene());
          const road = { kind: 'corridor', id: 'walk', text: 'Way', priority: 1 } as const;
          const first = stage === 'measureText' ? road : ({ kind: 'node', id: 'test-0' } as const);
          if (change === 'selection') {
            engine.interaction.select('test-0');
            step();
          }
          engine.setLabels([
            { ...first, text: '京', priority: 2 },
            ...(stage === 'fillText' ? [road] : []),
          ]);
          const before = engine.getStats().frameId;
          const proto = CanvasRenderingContext2D.prototype;
          const descriptor = Object.getOwnPropertyDescriptor(proto, stage)!;
          const original = descriptor.value as (...args: unknown[]) => unknown;
          let replaced = false;
          resetTrace();
          try {
            Object.defineProperty(proto, stage, {
              configurable: true,
              value(this: CanvasRenderingContext2D, ...args: unknown[]) {
                const value: unknown = Reflect.apply(original, this, args);
                if (!replaced && args[0] === '京') {
                  replaced = true;
                  if (change === 'selection') {
                    engine.interaction.clearSelection();
                  } else {
                    engine.setScene(next);
                  }
                }
                return value;
              },
            });
            step();
          } finally {
            Object.defineProperty(proto, stage, descriptor);
          }
          const aborted = engine.getStats().frameId;
          const stale = trace.labelDraws.length;
          const { frameId, idle } = step();
          return {
            before,
            replaced,
            aborted,
            stale,
            frameId,
            idle,
            draws: trace.labelDraws.length,
          };
        },
        { stage, change },
      );
      expect(result).toMatchObject({
        replaced: true,
        aborted: result.before,
        frameId: result.before + 1,
        idle: true,
        stale: 0,
        draws: change === 'scene' ? 0 : expect.any(Number),
      });
      if (change === 'selection') {
        expect(result.draws).toBeGreaterThan(0);
      }
    });
  }
}
