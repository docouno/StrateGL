import * as runtime from 'strategl';
import { layoutGraph, packScene } from 'strategl/layout';
import { beforeEach, expect, it, vi } from 'vitest';
import type { WorkbenchObservation } from './observations';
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
    clearSelection: vi.fn(),
    setFocus: vi.fn(),
    setHover: vi.fn(),
    subscribe: () => () => {},
  },
  fitBounds: vi.fn(),
  highlightedEdgeId: null as string | null,
  setEdgeHighlight: vi.fn<(id: string | null) => void>(),
  setViewMode: vi.fn(),
  setScene: vi.fn<(scene: unknown, options?: unknown) => void>(),
  setLabels: vi.fn(),
  setLabelsVisible: vi.fn(),
  flyTo: vi.fn(),
  setGraph: vi.fn(),
  revokeGraph: vi.fn(),
  setTheme: vi.fn(),
  setReducedMotion: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock('strategl', async (original) => ({
  ...(await original<typeof runtime>()),
  mount: vi.fn(() => engine),
}));

beforeEach(() => {
  vi.clearAllMocks();
  engine.highlightedEdgeId = null;
  engine.setScene.mockImplementation(() => {
    engine.highlightedEdgeId = null;
  });
  engine.setEdgeHighlight.mockImplementation((id: string | null) => {
    engine.highlightedEdgeId = id;
  });
});

it('replaces only the placement, fits each fresh snapshot and reissues the active route by ID', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=placement-modes');
  const onSource = vi.fn<(state: SourceState) => void>();
  const scenes: Extract<WorkbenchObservation, { type: 'scene' }>[] = [];
  window.__observeWorkbench = (event) => {
    if (event.type === 'scene') {
      scenes.push(event);
    }
  };
  try {
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource);
    const original = session.specimenSource;
    const graph = vi.mocked(layoutGraph).mock.calls[0]![0];
    engine.highlightedEdgeId = 'Cross';
    const plan = { ...settings, mode: 'plan', night: false, drawer: 'controls' } as const;
    session.apply(plan);
    session.apply({ ...plan, drawer: 'assets' });
    expect(layoutGraph).toHaveBeenCalledOnce();
    expect(packScene).toHaveBeenCalledOnce();
    expect(engine.setScene).not.toHaveBeenCalled();
    session.apply({ ...plan, placement: 'docked' });
    expect(session.specimenSource).not.toBe(original);
    session.apply({ ...plan, placement: 'continuous' }, 'navigate');
    session.apply(settings, 'navigate');
    expect(runtime.mount).toHaveBeenCalledOnce();
    expect(layoutGraph).toHaveBeenCalledTimes(4);
    expect(vi.mocked(layoutGraph).mock.calls.every(([input]) => input === graph)).toBe(true);
    expect(packScene).toHaveBeenCalledTimes(4);
    expect(engine.setScene).toHaveBeenCalledTimes(3);
    expect(engine.fitBounds).toHaveBeenCalledTimes(4);
    expect(onSource).toHaveBeenCalledTimes(4);
    expect(scenes.map(({ placement }) => placement)).toEqual([
      'separated',
      'docked',
      'continuous',
      'separated',
    ]);
    expect(new Set(scenes.map(({ geometryRevision }) => geometryRevision)).size).toBe(4);
    for (const [i, [snapshot, options]] of engine.setScene.mock.calls.entries()) {
      expect(snapshot).toBe(vi.mocked(packScene).mock.results[i + 1]!.value);
      expect(snapshot).not.toBe(vi.mocked(packScene).mock.results[i]!.value);
      expect(options).toEqual({ routing: true, lod: { maxInstances: 512 } });
      expect(onSource.mock.calls[i + 1]![0]).toMatchObject({
        kind: 'placed',
        routes: [{ id: 'Cross' }, { id: 'Inner' }],
      });
    }
    expect(engine.interaction.clearSelection).not.toHaveBeenCalled();
    expect(engine.interaction.setFocus).not.toHaveBeenCalled();
    expect(engine.interaction.setHover.mock.calls).toEqual([[null], [null], [null]]);
    expect(engine.setEdgeHighlight.mock.calls).toEqual([['Cross'], ['Cross'], ['Cross']]);
    expect(engine.highlightedEdgeId).toBe('Cross');
    session.apply({ ...settings, scene: 'shared-corridors' });
    expect(engine.interaction.clearSelection).toHaveBeenCalledOnce();
    expect(engine.interaction.setFocus).toHaveBeenCalledWith(null);
    expect(engine.highlightedEdgeId).toBeNull();
    session.dispose();
  } finally {
    delete window.__observeWorkbench;
  }
});

it('keeps the active placement and its controls when preparation or installation fails', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=placement-modes');
  const next = { ...settings, placement: 'docked' } as const;
  const onSource = vi.fn();
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource);
  const original = session.specimenSource;
  engine.highlightedEdgeId = 'Inner';
  vi.mocked(packScene).mockImplementationOnce(() => {
    throw new Error('Pack failed');
  });
  expect(() => session.apply(next)).toThrow('Pack failed');
  expect(engine.setScene).not.toHaveBeenCalled();
  engine.setScene.mockImplementationOnce(() => {
    throw new Error('Installation failed');
  });
  expect(() => session.apply(next, 'navigate')).toThrow('Installation failed');
  expect(session.specimenSource).toBe(original);
  expect(engine.highlightedEdgeId).toBe('Inner');
  expect(engine.interaction.clearSelection).not.toHaveBeenCalled();
  expect(engine.interaction.setFocus).not.toHaveBeenCalled();
  expect(engine.interaction.setHover).not.toHaveBeenCalled();
  expect(engine.fitBounds).toHaveBeenCalledOnce();
  expect(onSource).toHaveBeenCalledOnce();
  engine.setScene.mockImplementationOnce(() => {
    expect(onSource).toHaveBeenLastCalledWith(null);
    throw new Error('Rejected preset');
  });
  expect(() => session.apply({ ...settings, scene: 'shared-corridors' })).toThrow(
    'Rejected preset',
  );
  expect(onSource.mock.lastCall).toEqual(onSource.mock.calls[0]);
  expect(session.specimenSource).toBe(original);
  engine.setGraph.mockImplementationOnce(() => {
    expect(onSource).toHaveBeenLastCalledWith(null);
    throw new Error('Rejected graph');
  });
  expect(() => session.apply({ ...settings, scene: 'progressive-mixed' })).toThrow(
    'Rejected graph',
  );
  expect(onSource.mock.lastCall?.[0]).toBe(onSource.mock.calls[0]![0]);
  expect(session.specimenSource).toBe(original);
  session.apply(next);
  expect(session.specimenSource).not.toBe(original);
  expect(engine.setEdgeHighlight).toHaveBeenCalledWith('Inner');
  session.dispose();
});

it('restores ready graph actions when a placed snapshot is rejected', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=progressive-mixed');
  const onSource = vi.fn<(state: SourceState) => void>();
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource);
  const original = session.specimenSource;
  const ready = { stage: 'ready', execution: 'main' } as runtime.GraphState;
  vi.mocked(runtime.mount).mock.calls[0]![1].onGraphState!(ready);
  engine.setScene.mockImplementationOnce(() => {
    expect(onSource).toHaveBeenLastCalledWith(null);
    throw new Error('Rejected scene');
  });
  expect(() => session.apply({ ...settings, scene: 'placement-modes' })).toThrow('Rejected scene');
  expect(onSource).toHaveBeenLastCalledWith({ kind: 'graph', state: ready });
  expect(session.specimenSource).toBe(original);
  session.dispose();
});

it('withdraws temporary benchmark data until it can restore a rejected scene', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=placement-modes&placement=docked&mode=plan');
  const onSource = vi.fn<(state: SourceState) => void>();
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource);
  const reject = () => {
    throw new Error('Rejected scene');
  };
  engine.setScene.mockImplementationOnce(reject);
  expect(() => session.apply(settings, 'restore')).toThrow('Rejected scene');
  expect(engine.setScene).toHaveBeenLastCalledWith(null);
  expect(onSource).toHaveBeenLastCalledWith({ kind: 'restore-failed', saved: null });
  const light = { ...settings, night: false };
  engine.setScene.mockImplementationOnce(reject);
  expect(() => session.apply(light)).toThrow('Rejected scene');
  expect(onSource).toHaveBeenLastCalledWith({ kind: 'restore-failed', saved: null });
  session.apply(light);
  expect(engine.setScene.mock.lastCall?.[0]).toHaveProperty('branches.0.mode', 'docked');
  expect(engine.setViewMode).toHaveBeenLastCalledWith('plan');
  expect(engine.setTheme).toHaveBeenLastCalledWith('light', false);
  expect(onSource).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'placed' }));
  session.dispose();
});

it('prepares the nested preset once and reuses the same scene on projection changes', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=nested-graph');
  expect(serializeSettings(settings)).toBe('?scene=nested-graph');
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), vi.fn());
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
  expect(snapshot).toBe(vi.mocked(packScene).mock.results[0]!.value);
  if (!('schemaVersion' in snapshot)) {
    throw new Error('Expected local snapshot');
  }
  expect(snapshot.edges).toEqual(scene.edges);
  expect(snapshot.nodes[0]).toMatchObject({ id: 'direct', containerId: 'root' });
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
  session.apply({ ...defaultSettings, scene: 'prisms-100' });
  session.apply(settings);
  expect(engine.setScene).toHaveBeenCalledTimes(2);
  expect(engine.interaction.clearSelection).toHaveBeenCalledTimes(2);
  expect(engine.interaction.setFocus.mock.calls).toEqual([[null], [null]]);
  expect(engine.interaction.setHover.mock.calls).toEqual([[null], [null]]);
  expect(layoutGraph).toHaveBeenCalledTimes(2);
  expect(session.specimenSource).toEqual(scene);
  session.dispose();
});

it.each(['progressive-mixed', 'progressive-100k'])(
  'hands %s to the engine as a fresh graph and keeps revoked data out of later UI changes',
  (preset) => {
    const host = document.createElement('div');
    host.append(document.createElement('canvas'));
    const settings = parseSettings('?scene=' + preset);
    expect(serializeSettings(settings)).toBe('?scene=' + preset);
    const onSource = vi.fn();
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource);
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
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), vi.fn());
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
    const session = openSession(host, settings, new PerfMonitor(), vi.fn(), onSource);
    const map = { source: { root }, limits, cache };
    const initial = vi.mocked(runtime.mount).mock.calls[0]![1];
    expect(initial).toMatchObject({ scene: map, lod, labelsVisible: false });
    expect(initial).not.toHaveProperty('labels');
    expect(initial).not.toHaveProperty('routing');

    initial.onPyramidStateChange!({ state: 'ready' } as runtime.PyramidState);
    const before = onSource.mock.calls.length;
    engine.setScene.mockImplementationOnce(() => {
      throw new Error('Replacement rejected');
    });
    expect(() => session.apply({ ...settings, scene: 'placement-modes' })).toThrow(
      'Replacement rejected',
    );
    // Withdrawing even briefly would discard the selection and abort live lookups.
    expect(onSource).toHaveBeenCalledTimes(before);
    expect(onSource).toHaveBeenLastCalledWith({ kind: 'precomputed', state: 'ready' });
    engine.setScene.mockClear();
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
