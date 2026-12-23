import * as runtime from 'strategl';
import { layoutGraph, packScene } from 'strategl/layout';
import { beforeEach, expect, it, vi } from 'vitest';
import { PerfMonitor } from './perf-monitor';
import { specimenTargets } from './scenes';
import { openSession, type SourceState } from './session';
import { defaultSettings, parseSettings, serializeSettings } from './settings';

vi.mock(import('strategl/layout'), async (original) => {
  const layout = await original();
  return { ...layout, layoutGraph: vi.fn(layout.layoutGraph), packScene: vi.fn(layout.packScene) };
});

const engine = vi.hoisted(() => ({
  getStats: () => ({ state: 'ready' }),
  interaction: {
    subscribe: () => () => {},
    selection: [] as string[],
    focusedId: null as string | null,
    hoveredId: null as string | null,
    clearSelection: vi.fn(() => {
      engine.interaction.selection = [];
    }),
    setFocus: vi.fn((id: string | null) => {
      engine.interaction.focusedId = id;
    }),
    setHover: vi.fn((id: string | null) => {
      engine.interaction.hoveredId = id;
    }),
    installation: null as object | null,
    getTarget: vi.fn<(id: string) => { kind: 'container'; fragmentIds: string[] } | null>(),
  },
  fitBounds: vi.fn(),
  setViewMode: vi.fn(),
  setScene: vi.fn(),
  setLabels: vi.fn(),
  setLabelsVisible: vi.fn(),
  flyTo: vi.fn(),
  setGraph: vi.fn(),
  revokeGraph: vi.fn(),
  setTheme: vi.fn(),
  setReducedMotion: vi.fn(),
  dispose: vi.fn(),
}));

function present(snapshot?: runtime.SceneSnapshot | null) {
  engine.interaction.installation = null;
  engine.interaction.getTarget.mockImplementation((id) => {
    const fragment = snapshot?.fragments?.find((item) => item.logicalContainerId === id);
    return fragment ? { kind: 'container', fragmentIds: [fragment.fragmentId] } : null;
  });
}

vi.mock('strategl', async (original) => ({
  ...(await original<typeof runtime>()),
  mount: vi.fn((_: HTMLElement, options: { scene?: runtime.SceneSnapshot }) => {
    present(options.scene);
    return engine;
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  engine.setScene.mockImplementation(present);
  engine.setGraph.mockImplementation(() => {
    present(null);
    engine.interaction.installation = {};
    return engine.interaction.installation;
  });
});

it('prepares the nested preset once and reuses the same scene on projection changes', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=nested-graph');
  expect(serializeSettings(settings)).toBe('?scene=nested-graph');
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), vi.fn(), vi.fn());
  const result = vi.mocked(layoutGraph).mock.results[0]!.value as ReturnType<typeof layoutGraph>;
  const scene = result.scene;
  expect(session.specimenSource).toBe(scene);
  expect(scene.placements.map((p) => p.entityId)).toEqual(['direct', 'inside', 'peer', 'marker']);
  expect([...specimenTargets(scene).values()]).toEqual(['direct', 'inside', 'marker']);
  expect(result.leaves[0]).toMatchObject({ id: 'b:root', spanU: 5, spanV: 6 });
  const source = vi.mocked(runtime.mount).mock.calls[0]![1];
  if (!('scene' in source) || !source.scene) {
    throw new Error('Expected a snapshot');
  }
  const snapshot = source.scene;
  if (!('schemaVersion' in snapshot)) {
    throw new Error('Expected local snapshot');
  }
  const packed = vi.mocked(packScene).mock.results[0]!.value as runtime.SceneSnapshot;
  expect(snapshot.chunks).toBe(packed.chunks);
  expect(snapshot.fragments.at(-1)!.fragmentId).toBe('map/1/p:other');
  expect(packed.fragments.at(-1)!.fragmentId).toBe('p:other');
  expect(snapshot.edges).toEqual(scene.edges);
  expect(snapshot.nodes[0]).toMatchObject({ id: 'direct', containerId: 'root' });
  const { interaction } = engine;
  function select(id: string) {
    interaction.selection = [id];
    interaction.focusedId = id;
    interaction.hoveredId = id;
  }
  select('direct');
  const before = structuredClone(scene.placements);
  session.apply({ ...settings, mode: 'plan' });
  session.apply(settings);
  expect(session.specimenSource).toBe(scene);
  expect(scene.placements).toEqual(before);
  expect(engine.setViewMode.mock.calls).toEqual([['plan'], ['isometric']]);
  expect(engine.setScene).not.toHaveBeenCalled();
  expect(engine.interaction.clearSelection).not.toHaveBeenCalled();
  expect(engine.interaction.setFocus).not.toHaveBeenCalled();
  expect(engine.interaction.setHover).not.toHaveBeenCalled();
  expect(layoutGraph).toHaveBeenCalledTimes(1);
  expect(packScene).toHaveBeenCalledTimes(1);
  expect(runtime.mount).toHaveBeenCalledTimes(1);
  expect(interaction).toMatchObject({
    selection: ['direct'],
    focusedId: 'direct',
    hoveredId: 'direct',
  });
  session.apply({ ...defaultSettings, scene: 'prisms-100' });
  expect(interaction).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
  select('node-0');
  session.apply(settings);
  expect(interaction).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
  expect(engine.setScene).toHaveBeenCalledTimes(2);
  expect(engine.interaction.clearSelection).toHaveBeenCalledTimes(2);
  expect(engine.interaction.setFocus.mock.calls).toEqual([[null], [null]]);
  expect(engine.interaction.setHover.mock.calls).toEqual([[null], [null]]);
  expect(layoutGraph).toHaveBeenCalledTimes(2);
  expect(session.specimenSource).toEqual(scene);
  session.dispose();
});

it('does not trust a shared root ID if a snapshot fails before publication', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=prisms-100');
  const onSource = vi.fn();
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
  engine.setScene.mockImplementationOnce(() => {
    throw new Error('Rejected snapshot');
  });
  session.apply({ ...settings, scene: 'multi-footprint' });
  expect(engine.setScene).toHaveBeenLastCalledWith(null);
  expect(onSource).toHaveBeenLastCalledWith({
    kind: 'unavailable',
    error: 'Scene unavailable. Rejected snapshot',
  });
  expect(session.specimenSource).toBeNull();
  session.dispose();
});

it.each(['shared-corridors', 'prisms-100'] as const)(
  'recognizes an older installation of the same %s preset',
  (scene) => {
    const host = document.createElement('div');
    host.append(document.createElement('canvas'));
    const settings = parseSettings('?scene=nested-graph');
    const onSource = vi.fn<(state: SourceState) => void>();
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
    session.apply({ ...settings, scene });
    const first = engine.setScene.mock.lastCall![0] as runtime.SceneSnapshot;
    expect(onSource.mock.lastCall![0]?.kind).toBe('placed');
    session.apply(settings);
    engine.setScene.mockImplementationOnce(() => present(first));
    session.apply({ ...settings, scene });
    expect(onSource.mock.lastCall![0]?.kind).toBe('unavailable');
    expect(engine.setScene).toHaveBeenLastCalledWith(null);
    session.dispose();
  },
);

it('still applies a queued navigation after a rejected snapshot', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=nested-graph');
  const onSource = vi.fn<(state: SourceState) => void>();
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
  onSource.mockClear();
  engine.setScene.mockImplementationOnce(() => {
    session.apply({ ...settings, scene: 'labels-sparse' }, 'navigate');
    throw new Error('Rejected snapshot');
  });
  session.apply({ ...settings, scene: 'multi-footprint' });
  expect(onSource.mock.calls.flatMap(([source]) => (source ? [source.kind] : []))).toEqual([
    'placed',
  ]);
  expect(engine.setScene.mock.lastCall![1]).toHaveProperty('labels.0');
  expect(engine.flyTo).toHaveBeenLastCalledWith({ centerU: 16, centerV: 8, zoom: 48 }, 0);
  session.dispose();
});

it('rejects a graph whose token changed before setGraph returned', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=nested-graph');
  const onSource = vi.fn<(state: SourceState) => void>();
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
  engine.setGraph.mockImplementationOnce(() => {
    engine.interaction.installation = {};
    return {};
  });
  session.apply({ ...settings, scene: 'progressive-mixed' });
  expect(onSource.mock.lastCall![0]?.kind).toBe('unavailable');
  expect(session.specimenSource).toBeNull();
  session.dispose();
});

it.each(['source', 'view', 'data', 'access', 'layout'])(
  'checks the graph %s key when a notification interrupts setGraph',
  (key) => {
    const host = document.createElement('div');
    host.append(document.createElement('canvas'));
    const settings = parseSettings('?scene=nested-graph');
    const onSource = vi.fn<(state: SourceState) => void>();
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
    const installation = {} as runtime.GraphInstallation;
    engine.setGraph.mockImplementationOnce(() => {
      present(null);
      engine.interaction.installation = installation;
      throw new Error('test observer');
    });
    session.apply({ ...settings, scene: 'progressive-mixed' });
    const requested = engine.setGraph.mock.lastCall![0] as runtime.GraphSource;
    const { onGraphState } = vi.mocked(runtime.mount).mock.calls[0]![1];
    onGraphState!({
      stage: 'loading',
      execution: 'main',
      installation,
      version: { ...requested.version, [key]: 'other' },
    });
    expect(onSource.mock.lastCall![0]?.kind).toBe('unavailable');
    expect(session.specimenSource).toBeNull();
    expect(engine.setScene).toHaveBeenLastCalledWith(null);
    session.dispose();
  },
);

it.each(['progressive-mixed', 'progressive-100k'])(
  'hands %s to the engine as a fresh graph and keeps revoked data out of later UI changes',
  (preset) => {
    const host = document.createElement('div');
    host.append(document.createElement('canvas'));
    const settings = parseSettings('?scene=' + preset);
    expect(serializeSettings(settings)).toBe('?scene=' + preset);
    const onSource = vi.fn();
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
    const source = vi.mocked(runtime.mount).mock.calls[0]![1];
    if (!('graph' in source) || !source.graph) {
      throw new Error('Expected a graph');
    }
    const { graph } = source;
    const specimens = session.specimenSource!;
    expect(graph.version).toMatchObject({ view: preset, access: '1' });
    expect(source).not.toHaveProperty('scene');
    if (preset === 'progressive-100k') {
      expect(graph.input.nodes).toHaveLength(100_000);
      expect(specimens.nodes).toEqual(graph.input.nodes.slice(0, 2));
      expect([...specimenTargets(specimens).values()]).toEqual(['n0', 'n1']);
      expect(graph.workerFactory).toBeTypeOf('function');
      expect(source.lod.maxInstances).toBe(32_000);
    } else {
      expect(specimens).toBe(graph.input);
      expect(graph.workerFactory).toBeUndefined();
      expect(graph.input.edges[0]?.source.portId).toBe('entry');
      expect([...specimenTargets(graph.input).values()]).toContain('tower');
    }

    session.apply({ ...settings, mode: 'plan' });
    expect(engine.setGraph).not.toHaveBeenCalled();
    session.revoke();
    session.revoke();
    expect(engine.revokeGraph).toHaveBeenCalledOnce();
    expect(session.specimenSource).toBeNull();
    session.apply(settings, 'navigate');
    session.apply(settings, 'restore');
    expect(engine.setGraph).not.toHaveBeenCalled();
    session.apply(settings, 'reopen');
    expect(engine.setGraph).toHaveBeenCalledWith(
      expect.objectContaining({ version: { ...graph.version, access: '2' } }),
      { lod: source.lod },
    );
    expect(session.specimenSource).not.toBe(specimens);
    expect(layoutGraph).not.toHaveBeenCalled();
    expect(packScene).not.toHaveBeenCalled();
    expect(engine.fitBounds).not.toHaveBeenCalled();
    session.apply({ ...settings, scene: 'prisms-100' });
    expect(engine.setScene).toHaveBeenCalledOnce();
    expect(onSource).toHaveBeenLastCalledWith({ kind: 'placed', routes: null });
    session.apply(settings);
    expect(engine.setGraph).toHaveBeenCalledTimes(2);
    expect(runtime.mount).toHaveBeenCalledOnce();
    session.dispose();
  },
);

it('toggles names in place and respects the hidden state across scene changes', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=labels-regions&labels=0&mode=plan');
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), vi.fn(), vi.fn());
  const initial = vi.mocked(runtime.mount).mock.calls[0]![1];
  expect(initial).toHaveProperty(
    'labels',
    expect.arrayContaining([expect.objectContaining({ id: 'L', text: 'Bay' })]),
  );
  expect(initial).toMatchObject({
    labelsVisible: false,
    lod: { maxInstances: 2048 },
  });
  session.apply({ ...settings, labels: true });
  session.apply({ ...settings, names: 'multilingual', labels: true }, 'navigate');
  session.apply({ ...settings, names: 'multilingual' });
  session.apply(settings);
  expect(engine.setLabels.mock.calls).toEqual([
    [expect.arrayContaining([expect.objectContaining({ id: 'L', text: '北京' })])],
    [expect.arrayContaining([expect.objectContaining({ id: 'L', text: 'Bay' })])],
  ]);
  session.apply({ ...settings, labels: true }, 'navigate');
  expect(engine.setLabels).toHaveBeenCalledTimes(2);
  expect(engine.setLabelsVisible.mock.calls).toEqual([[true], [false], [true]]);
  expect(engine.setScene).not.toHaveBeenCalled();
  expect(engine.interaction.clearSelection).not.toHaveBeenCalled();
  expect(engine.flyTo).toHaveBeenCalledTimes(1);
  expect(packScene).toHaveBeenCalledTimes(1);
  session.apply({ ...settings, scene: 'labels-sparse' });
  expect(engine.setScene.mock.calls[0]![1]).toHaveProperty('labels.0');
  expect(engine.setLabelsVisible).toHaveBeenLastCalledWith(false);
  expect(engine.flyTo).toHaveBeenLastCalledWith({ centerU: 16, centerV: 8, zoom: 24 }, 0);
  session.dispose();
});

it('keeps routing and labels local when switching to and restoring a precomputed map', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const descriptor = document.createElement('script');
  descriptor.type = 'application/json';
  descriptor.id = 'precomputed-root';
  const root = { partId: 0, byteLength: 3 };
  const limits = { maxBytes: 32, maxRecords: 20 };
  const cache = { maxBytes: 128, maxRecords: 80 };
  const lod = { maxInstances: 64 };
  descriptor.textContent = JSON.stringify({ root, limits, cache, maxInstances: lod.maxInstances });
  document.head.append(descriptor);
  try {
    const settings = parseSettings('?scene=precomputed&labels=0');
    const onSource = vi.fn<(state: SourceState) => void>();
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource, vi.fn());
    const map = { source: { root }, limits, cache };
    const initial = vi.mocked(runtime.mount).mock.calls[0]![1];
    expect(initial).toMatchObject({ scene: map, lod, labelsVisible: false });
    expect(initial).not.toHaveProperty('labels');
    expect(initial).not.toHaveProperty('routing');

    session.apply({ ...settings, scene: 'shared-corridors' });
    const placed = onSource.mock.lastCall?.[0];
    expect(placed?.kind === 'placed' && placed.routes?.map((edge) => edge.id)).toEqual([
      'A',
      'B',
      'Blocked',
    ]);
    session.apply(settings);
    expect(onSource).toHaveBeenLastCalledWith({ kind: 'precomputed', state: 'loading' });
    const restoredMap: unknown = engine.setScene.mock.calls[1]![0];
    expect(restoredMap).toMatchObject(map);
    expect(engine.setScene).toHaveBeenLastCalledWith(restoredMap, { lod });
    engine.fitBounds.mockClear();
    session.apply({ ...settings, labels: true, names: 'multilingual' }, 'navigate');
    expect(engine.setLabelsVisible.mock.calls).toEqual([[true]]);
    expect(engine.setLabels).not.toHaveBeenCalled();
    expect(engine.fitBounds).not.toHaveBeenCalled();
    session.apply(settings, 'restore');
    expect(engine.setScene).toHaveBeenCalledTimes(3);
    expect(engine.setLabelsVisible).toHaveBeenLastCalledWith(false);
    expect(engine.setScene).toHaveBeenLastCalledWith(restoredMap, { lod });
    session.apply({ ...settings, scene: 'labels-sparse' });
    expect(engine.setScene.mock.lastCall![1]).toHaveProperty('labels.0');
    session.dispose();
  } finally {
    descriptor.remove();
  }
});
